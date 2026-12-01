/** Sign-up, sign-in (password and Google), refresh rotation, devices and account deletion. */

import crypto from "node:crypto";
import { burnPasswordCheck, hashPassword, normalizeEmail, passwordProblem, verifyPassword } from "./password.js";
import {
  hashToken,
  issueAccessToken,
  newOpaqueToken,
  REFRESH_TTL_SECONDS,
  verifyAccessToken,
  type KeyRing,
} from "./tokens.js";
import { GoogleError, type GoogleProvider } from "./google.js";
import { EmailTakenError, type AuthStore, type DeviceRecord, type UserRecord } from "./types.js";

export class AuthError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
  }
}

export type AuthResult =
  | { ok: true; userId: string; deviceId: string }
  | { ok: false; code: "TOKEN_EXPIRED" | "INVALID_TOKEN" | "SESSION_REVOKED" };

export interface DeviceInput {
  deviceId: string;
  deviceName: string | null;
  platform: string | null;
}

export interface SessionResponse {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  device_id: string;
  user: PublicUser;
}

export interface PublicUser {
  id: string;
  email: string;
  full_name: string | null;
  avatar_url: string | null;
  email_verified: boolean;
  tier: string;
  created_at: string;
  providers: string[];
}

export const publicUser = (u: UserRecord): PublicUser => ({
  id: u.id,
  email: u.email,
  full_name: u.fullName,
  avatar_url: u.avatarUrl,
  email_verified: u.emailVerified,
  tier: u.tier,
  created_at: u.createdAt.toISOString(),
  providers: [u.passwordHash ? "password" : null, u.googleSub ? "google" : null].filter((p): p is string => p !== null),
});

const FLOW_TTL_MS = 10 * 60_000;
const MAX_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60_000;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

/** Failed-login counter per email. Single-process; move to shared storage when running several instances. */
export class LoginLimiter {
  private failures = new Map<string, { count: number; first: number }>();

  retryAfter(key: string, now: number): number {
    const f = this.failures.get(key);
    if (!f) return 0;
    if (now - f.first > LOCK_WINDOW_MS) {
      this.failures.delete(key);
      return 0;
    }
    return f.count >= MAX_FAILURES ? Math.ceil((f.first + LOCK_WINDOW_MS - now) / 1000) : 0;
  }

  fail(key: string, now: number) {
    const f = this.failures.get(key);
    if (!f || now - f.first > LOCK_WINDOW_MS) this.failures.set(key, { count: 1, first: now });
    else f.count += 1;
  }

  reset(key: string) {
    this.failures.delete(key);
  }
}

export interface AuthDeps {
  store: AuthStore;
  ring: KeyRing;
  google: GoogleProvider;
  publicUrl: string;
  appRedirect?: string;
  now?: () => Date;
  onUserDeleted?: (userId: string) => Promise<void> | void;
}

export class AuthService {
  private readonly limiter = new LoginLimiter();
  private readonly now: () => Date;

  constructor(private deps: AuthDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  setGoogle(google: GoogleProvider) {
    this.deps.google = google;
  }

  setStore(store: AuthStore) {
    this.deps.store = store;
  }

  get store(): AuthStore {
    return this.deps.store;
  }

  static parseDevice(body: Record<string, unknown>): DeviceInput {
    const id = body.device_id;
    if (typeof id !== "string" || !DEVICE_ID_RE.test(id)) {
      throw new AuthError(400, "INVALID_DEVICE", "device_id must be 8-128 characters of [A-Za-z0-9._:-]");
    }
    const clip = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 100) : null);
    return { deviceId: id, deviceName: clip(body.device_name), platform: clip(body.platform) };
  }

  async signup(input: { email: unknown; password: unknown; fullName?: unknown; device: DeviceInput }): Promise<SessionResponse> {
    const email = normalizeEmail(input.email);
    if (!email) throw new AuthError(400, "INVALID_EMAIL", "A valid email address is required.");
    const problem = passwordProblem(input.password, email);
    if (problem) throw new AuthError(400, "WEAK_PASSWORD", problem);

    const passwordHash = await hashPassword(input.password as string);
    const fullName = typeof input.fullName === "string" && input.fullName.trim() ? input.fullName.trim().slice(0, 100) : null;
    let user: UserRecord;
    try {
      user = await this.deps.store.createUser({ email, passwordHash, googleSub: null, fullName, avatarUrl: null, emailVerified: false });
    } catch (err) {
      if (err instanceof EmailTakenError) throw new AuthError(409, "EMAIL_TAKEN", "An account with this email already exists.");
      throw err;
    }
    return this.issueSession(user, input.device);
  }

  async login(input: { email: unknown; password: unknown; device: DeviceInput }): Promise<SessionResponse> {
    const email = normalizeEmail(input.email);
    const password = typeof input.password === "string" ? input.password : "";
    const invalid = new AuthError(401, "INVALID_CREDENTIALS", "Incorrect email or password.");
    if (!email || !password || password.length > 1024) throw invalid;

    const nowMs = this.now().getTime();
    const wait = this.limiter.retryAfter(email, nowMs);
    if (wait > 0) throw new AuthError(429, "TOO_MANY_ATTEMPTS", "Too many failed attempts. Try again later.", wait);

    const user = await this.deps.store.findUserByEmail(email);
    if (!user?.passwordHash) {
      await burnPasswordCheck(password);
      this.limiter.fail(email, nowMs);
      throw invalid;
    }
    if (!(await verifyPassword(password, user.passwordHash))) {
      this.limiter.fail(email, nowMs);
      throw invalid;
    }
    this.limiter.reset(email);
    return this.issueSession(user, input.device);
  }

  async refresh(refreshToken: unknown): Promise<SessionResponse> {
    if (typeof refreshToken !== "string" || !refreshToken.startsWith("rt_")) {
      throw new AuthError(401, "INVALID_REFRESH_TOKEN", "Refresh token is invalid.");
    }
    const now = this.now();
    const next = newOpaqueToken("rt_");
    const outcome = await this.deps.store.rotateRefresh(
      hashToken(refreshToken),
      { tokenHash: hashToken(next), expiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000), createdAt: now },
      now
    );
    if (outcome.kind === "reuse") {
      throw new AuthError(401, "REFRESH_TOKEN_REUSED", "Refresh token was already used; sign in again.");
    }
    if (outcome.kind === "invalid") throw new AuthError(401, "INVALID_REFRESH_TOKEN", "Refresh token is invalid.");

    const user = await this.deps.store.findUserById(outcome.userId);
    if (!user) throw new AuthError(401, "INVALID_REFRESH_TOKEN", "Refresh token is invalid.");
    const access = issueAccessToken(this.deps.ring, { userId: user.id, deviceId: outcome.deviceId, now });
    return {
      access_token: access.token,
      refresh_token: next,
      token_type: "Bearer",
      expires_in: access.expiresIn,
      device_id: outcome.deviceId,
      user: publicUser(user),
    };
  }

  async logout(refreshToken: unknown): Promise<void> {
    if (typeof refreshToken === "string" && refreshToken.startsWith("rt_")) {
      await this.deps.store.revokeFamilyByHash(hashToken(refreshToken));
    }
  }

  /** Validates an access token and that its device session is still active. */
  async authenticate(token: string): Promise<AuthResult> {
    const result = verifyAccessToken(this.deps.ring, token, this.now());
    if (!result.ok) return { ok: false, code: result.code === "EXPIRED" ? "TOKEN_EXPIRED" : "INVALID_TOKEN" };
    const { sub, sid } = result.claims;
    if (!(await this.deps.store.isDeviceActive(sub, sid))) return { ok: false, code: "SESSION_REVOKED" };
    return { ok: true, userId: sub, deviceId: sid };
  }

  // ---- Google ----

  async startGoogle(input: { codeChallenge: unknown; method: unknown; device: DeviceInput }) {
    if (!this.deps.google.enabled()) throw new AuthError(503, "PROVIDER_UNAVAILABLE", "Google sign-in is not configured.");
    if (typeof input.codeChallenge !== "string" || !CHALLENGE_RE.test(input.codeChallenge) || input.method !== "S256") {
      throw new AuthError(400, "INVALID_PKCE", "code_challenge (S256) is required.");
    }
    const googleVerifier = crypto.randomBytes(32).toString("base64url");
    const state = crypto.randomBytes(24).toString("base64url");
    const nonce = crypto.randomBytes(16).toString("base64url");
    const now = this.now();
    await this.deps.store.saveFlow({
      state,
      appChallenge: input.codeChallenge,
      googleVerifier,
      nonce,
      clientDeviceId: input.device.deviceId,
      deviceName: input.device.deviceName,
      platform: input.device.platform,
      expiresAt: new Date(now.getTime() + FLOW_TTL_MS),
      userId: null,
      exchangeHash: null,
      consumedAt: null,
    });
    const authUrl = this.deps.google.authUrl({
      state,
      nonce,
      codeChallenge: crypto.createHash("sha256").update(googleVerifier).digest("base64url"),
      redirectUri: this.callbackUrl(),
    });
    return { auth_url: authUrl, state, expires_in: FLOW_TTL_MS / 1000 };
  }

  private callbackUrl() {
    return `${this.deps.publicUrl.replace(/\/$/, "")}/auth/google/callback`;
  }

  private appUrl(params: Record<string, string>) {
    return `${this.deps.appRedirect ?? "hook://auth"}?${new URLSearchParams(params)}`;
  }

  /** Handles the browser redirect from Google; always yields a URL for the app to open. */
  async googleCallback(q: { code?: string; state?: string; error?: string }): Promise<string> {
    const state = q.state ?? "";
    const fail = (error: string) => this.appUrl({ error, state });
    const now = this.now();
    const flow = state ? await this.deps.store.getFlow(state, now) : null;
    if (!flow) return this.appUrl({ error: "invalid_state" });
    if (q.error || !q.code) return fail(q.error === "access_denied" ? "access_denied" : "sign_in_failed");

    try {
      const profile = await this.deps.google.completeSignIn({
        code: q.code,
        verifier: flow.googleVerifier,
        redirectUri: this.callbackUrl(),
        nonce: flow.nonce,
      });
      if (!profile.emailVerified) return fail("email_not_verified");

      let user = await this.deps.store.findUserByGoogleSub(profile.sub);
      if (!user) {
        const existing = await this.deps.store.findUserByEmail(profile.email);
        user = existing
          ? await this.deps.store.linkGoogle(existing.id, profile.sub, { fullName: profile.name, avatarUrl: profile.picture })
          : await this.deps.store.createUser({
              email: profile.email,
              passwordHash: null,
              googleSub: profile.sub,
              fullName: profile.name,
              avatarUrl: profile.picture,
              emailVerified: true,
            });
      }
      const exchange = newOpaqueToken("ex_");
      if (!(await this.deps.store.completeFlow(state, user.id, hashToken(exchange)))) return fail("invalid_state");
      return this.appUrl({ code: exchange, state });
    } catch (err) {
      if (!(err instanceof GoogleError)) console.error("[auth] google callback failed:", (err as Error).message);
      return fail("sign_in_failed");
    }
  }

  async exchange(input: { code: unknown; codeVerifier: unknown }): Promise<SessionResponse> {
    const bad = new AuthError(400, "INVALID_GRANT", "Exchange code is invalid or expired.");
    if (typeof input.code !== "string" || !input.code.startsWith("ex_") || typeof input.codeVerifier !== "string") throw bad;
    const flow = await this.deps.store.consumeExchange(hashToken(input.code), this.now());
    if (!flow?.userId) throw bad;
    const challenge = Buffer.from(crypto.createHash("sha256").update(input.codeVerifier).digest("base64url"));
    const expected = Buffer.from(flow.appChallenge);
    if (challenge.length !== expected.length || !crypto.timingSafeEqual(challenge, expected)) throw bad;
    const user = await this.deps.store.findUserById(flow.userId);
    if (!user) throw bad;
    return this.issueSession(user, { deviceId: flow.clientDeviceId, deviceName: flow.deviceName, platform: flow.platform });
  }

  // ---- account ----

  async profile(userId: string): Promise<PublicUser> {
    const user = await this.deps.store.findUserById(userId);
    if (!user) throw new AuthError(401, "UNAUTHORIZED", "Account no longer exists.");
    return publicUser(user);
  }

  async devices(userId: string, currentDeviceId: string | undefined) {
    const list = await this.deps.store.listDevices(userId);
    return list.map((d: DeviceRecord) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      created_at: d.createdAt.toISOString(),
      last_seen_at: d.lastSeenAt.toISOString(),
      current: d.id === currentDeviceId,
    }));
  }

  async revokeDevice(userId: string, deviceId: string): Promise<void> {
    if (!(await this.deps.store.revokeDevice(userId, deviceId))) {
      throw new AuthError(404, "NOT_FOUND", "Device not found.");
    }
  }

  async deleteAccount(userId: string, input: { confirmEmail: unknown; password: unknown }): Promise<void> {
    const user = await this.deps.store.findUserById(userId);
    if (!user) throw new AuthError(401, "UNAUTHORIZED", "Account no longer exists.");
    if (normalizeEmail(input.confirmEmail) !== user.email) {
      throw new AuthError(400, "CONFIRMATION_MISMATCH", "confirm_email must match the account email.");
    }
    if (user.passwordHash && !(typeof input.password === "string" && (await verifyPassword(input.password, user.passwordHash)))) {
      throw new AuthError(403, "REAUTH_REQUIRED", "Password is required to delete this account.");
    }
    await this.deps.store.deleteUser(userId);
    await this.deps.onUserDeleted?.(userId);
  }

  private async issueSession(user: UserRecord, device: DeviceInput): Promise<SessionResponse> {
    const now = this.now();
    const dev = await this.deps.store.upsertDevice(user.id, device.deviceId, { name: device.deviceName, platform: device.platform });
    const refresh = newOpaqueToken("rt_");
    await this.deps.store.insertRefresh({
      tokenHash: hashToken(refresh),
      familyId: crypto.randomUUID(),
      userId: user.id,
      deviceId: dev.id,
      expiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000),
      createdAt: now,
    });
    const access = issueAccessToken(this.deps.ring, { userId: user.id, deviceId: dev.id, now });
    return {
      access_token: access.token,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: access.expiresIn,
      device_id: dev.id,
      user: publicUser(user),
    };
  }
}
