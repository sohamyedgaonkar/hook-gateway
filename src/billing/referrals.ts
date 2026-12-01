import { randomBytes } from "node:crypto";

const CLAIM_WINDOW_MS = 60 * 60 * 1000;
const MAX_CLAIM_ATTEMPTS = 5;

export class ReferralError extends Error {
  constructor(readonly code: string, readonly status = 400) {
    super(code);
  }
}

class ReferralStore {
  private codeByUser = new Map<string, string>();
  private ownerByCode = new Map<string, string>();
  private claimedBy = new Map<string, string>();
  private attempts = new Map<string, number[]>();

  codeFor(userId: string): string {
    let code = this.codeByUser.get(userId);
    if (!code) code = this.setCode(userId, randomBytes(4).toString("hex"));
    return code;
  }

  setCode(userId: string, raw: string): string {
    const code = raw.trim().toLowerCase();
    if (!/^[a-z0-9]{4,20}$/.test(code)) throw new ReferralError("invalid_referral_code");
    const owner = this.ownerByCode.get(code);
    if (owner && owner !== userId) throw new ReferralError("referral_code_taken", 409);
    const old = this.codeByUser.get(userId);
    if (old) this.ownerByCode.delete(old);
    this.codeByUser.set(userId, code);
    this.ownerByCode.set(code, userId);
    return code;
  }

  claim(userId: string, raw: string, now = Date.now()): string {
    const recent = (this.attempts.get(userId) ?? []).filter((t) => now - t < CLAIM_WINDOW_MS);
    if (recent.length >= MAX_CLAIM_ATTEMPTS) throw new ReferralError("rate_limited", 429);
    recent.push(now);
    this.attempts.set(userId, recent);
    if (this.claimedBy.has(userId)) throw new ReferralError("already_claimed", 409);
    const owner = this.ownerByCode.get(raw.trim().toLowerCase());
    if (!owner) throw new ReferralError("invalid_referral_code", 404);
    if (owner === userId) throw new ReferralError("self_referral");
    this.claimedBy.set(userId, owner);
    return owner;
  }

  summary(userId: string) {
    let referred = 0;
    for (const o of this.claimedBy.values()) if (o === userId) referred++;
    const reward = Number(process.env.HOOK_REFERRAL_REWARD_CENTS ?? 500);
    return { code: this.codeFor(userId), referred_count: referred, claimed: this.claimedBy.has(userId), estimated_reward_cents: referred * (Number.isFinite(reward) ? reward : 500) };
  }

  purge(userId: string): void {
    const code = this.codeByUser.get(userId);
    if (code) this.ownerByCode.delete(code);
    this.codeByUser.delete(userId);
    this.claimedBy.delete(userId);
    this.attempts.delete(userId);
  }
}

export const referralStore = new ReferralStore();
