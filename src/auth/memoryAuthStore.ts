/** In-memory auth store for tests and single-process development. */

import {
  EmailTakenError,
  type AuthFlow,
  type AuthStore,
  type DeviceRecord,
  type NewUser,
  type RefreshRecord,
  type RotateOutcome,
  type UserRecord,
} from "./types.js";

interface StoredRefresh extends RefreshRecord {
  usedAt: Date | null;
  revoked: boolean;
}

export class MemoryAuthStore implements AuthStore {
  private users = new Map<string, UserRecord>();
  private devices = new Map<string, DeviceRecord>();
  private refresh = new Map<string, StoredRefresh>();
  private flows = new Map<string, AuthFlow>();

  async createUser(u: NewUser): Promise<UserRecord> {
    if ([...this.users.values()].some((x) => x.email === u.email || (u.googleSub && x.googleSub === u.googleSub))) {
      throw new EmailTakenError();
    }
    const user: UserRecord = { ...u, id: crypto.randomUUID(), tier: "free", createdAt: new Date() };
    this.users.set(user.id, user);
    return { ...user };
  }

  async findUserById(id: string) {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }

  async setUserTier(userId: string, tier: string) {
    const u = this.users.get(userId);
    if (!u) return false;
    u.tier = tier;
    return true;
  }

  async findUserByEmail(email: string) {
    const u = [...this.users.values()].find((x) => x.email === email);
    return u ? { ...u } : null;
  }

  async findUserByGoogleSub(sub: string) {
    const u = [...this.users.values()].find((x) => x.googleSub === sub);
    return u ? { ...u } : null;
  }

  async linkGoogle(userId: string, sub: string, profile: { fullName: string | null; avatarUrl: string | null }) {
    const u = this.users.get(userId);
    if (!u) throw new Error("user not found");
    if (!u.emailVerified) u.passwordHash = null;
    u.googleSub = sub;
    u.emailVerified = true;
    u.fullName = u.fullName ?? profile.fullName;
    u.avatarUrl = u.avatarUrl ?? profile.avatarUrl;
    return { ...u };
  }

  async upsertDevice(userId: string, clientDeviceId: string, meta: { name: string | null; platform: string | null }) {
    const existing = [...this.devices.values()].find((d) => d.userId === userId && d.clientDeviceId === clientDeviceId);
    if (existing) {
      existing.lastSeenAt = new Date();
      existing.revokedAt = null;
      existing.name = meta.name ?? existing.name;
      existing.platform = meta.platform ?? existing.platform;
      return { ...existing };
    }
    const now = new Date();
    const d: DeviceRecord = {
      id: crypto.randomUUID(),
      userId,
      clientDeviceId,
      name: meta.name,
      platform: meta.platform,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    this.devices.set(d.id, d);
    return { ...d };
  }

  async listDevices(userId: string) {
    return [...this.devices.values()]
      .filter((d) => d.userId === userId && !d.revokedAt)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((d) => ({ ...d }));
  }

  async revokeDevice(userId: string, deviceId: string) {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId) return false;
    d.revokedAt = new Date();
    for (const r of this.refresh.values()) if (r.deviceId === deviceId) r.revoked = true;
    return true;
  }

  async isDeviceActive(userId: string, deviceId: string) {
    const d = this.devices.get(deviceId);
    return Boolean(d && d.userId === userId && !d.revokedAt && this.users.has(userId));
  }

  async insertRefresh(r: RefreshRecord) {
    this.refresh.set(r.tokenHash, { ...r, usedAt: null, revoked: false });
  }

  async rotateRefresh(oldHash: string, next: Pick<RefreshRecord, "tokenHash" | "expiresAt" | "createdAt">, now: Date): Promise<RotateOutcome> {
    const old = this.refresh.get(oldHash);
    if (!old) return { kind: "invalid" };
    if (old.usedAt) {
      this.revokeFamily(old.familyId);
      return { kind: "reuse", userId: old.userId, familyId: old.familyId };
    }
    const device = this.devices.get(old.deviceId);
    if (old.revoked || old.expiresAt <= now || !device || device.revokedAt) return { kind: "invalid" };
    old.usedAt = now;
    this.refresh.set(next.tokenHash, {
      ...next,
      userId: old.userId,
      deviceId: old.deviceId,
      familyId: old.familyId,
      usedAt: null,
      revoked: false,
    });
    device.lastSeenAt = now;
    return { kind: "rotated", userId: old.userId, deviceId: old.deviceId, familyId: old.familyId };
  }

  async revokeFamilyByHash(tokenHash: string) {
    const r = this.refresh.get(tokenHash);
    if (r) this.revokeFamily(r.familyId);
  }

  private revokeFamily(familyId: string) {
    for (const r of this.refresh.values()) if (r.familyId === familyId) r.revoked = true;
  }

  async saveFlow(flow: AuthFlow) {
    this.flows.set(flow.state, { ...flow });
  }

  async getFlow(state: string, now: Date) {
    const f = this.flows.get(state);
    return f && f.expiresAt > now && !f.consumedAt && !f.userId ? { ...f } : null;
  }

  async completeFlow(state: string, userId: string, exchangeHash: string) {
    const f = this.flows.get(state);
    if (!f || f.userId) return false;
    f.userId = userId;
    f.exchangeHash = exchangeHash;
    return true;
  }

  async consumeExchange(exchangeHash: string, now: Date) {
    const f = [...this.flows.values()].find((x) => x.exchangeHash === exchangeHash);
    if (!f || f.consumedAt || f.expiresAt <= now) return null;
    f.consumedAt = now;
    return { ...f };
  }

  async deleteUser(userId: string) {
    this.users.delete(userId);
    for (const [id, d] of this.devices) if (d.userId === userId) this.devices.delete(id);
    for (const [h, r] of this.refresh) if (r.userId === userId) this.refresh.delete(h);
    for (const [s, f] of this.flows) if (f.userId === userId) this.flows.delete(s);
  }
}
