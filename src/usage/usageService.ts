import { GatewayDb } from "../db.js";
import { windowResetsAt } from "../agent/leaseStore.js";
import { buildPaywall, dictationsCapFor, messagesCapFor, realtimeSessionsCapFor, type PaywallPayload, type Tier } from "../billing/plans.js";
import { tierSource } from "../billing/tiers.js";
import { MemoryUsageStore, type UsageDelta, type UsageStore } from "./usageStore.js";
import { PgUsageStore } from "./pgUsageStore.js";

export type MessageAdmission =
  | { kind: "allowed"; tier: Tier; duplicate: boolean }
  | { kind: "paywall"; tier: Tier; paywall: PaywallPayload };

export class UsageService {
  constructor(
    readonly store: UsageStore,
    private readonly tierFor: (userId: string) => Promise<Tier> = (userId) => tierSource.resolve(userId)
  ) {}

  /** Reserves one message for the current month, or returns the paywall when the tier's allowance is used up. */
  async admitMessage(userId: string, requestId: string, now: Date = new Date()): Promise<MessageAdmission> {
    const tier = await this.tierFor(userId);
    const cap = messagesCapFor(tier);
    const outcome = await this.store.reserveWithinCap(userId, "message", requestId, cap, false, now);
    if (outcome.kind === "over_cap") {
      return {
        kind: "paywall",
        tier,
        paywall: buildPaywall({ surface: "messages", tier, used: outcome.used, limit: cap, resetAt: windowResetsAt(now) }),
      };
    }
    return { kind: "allowed", tier, duplicate: outcome.kind === "existing" };
  }

  /** Reserves one dictation for the current month, or returns the paywall when the tier's allowance is used up. */
  async admitDictation(userId: string, requestId: string, now: Date = new Date()): Promise<MessageAdmission> {
    const tier = await this.tierFor(userId);
    const cap = dictationsCapFor(tier);
    const outcome = await this.store.reserveWithinCap(userId, "dictation", requestId, cap, false, now);
    if (outcome.kind === "over_cap") {
      return {
        kind: "paywall",
        tier,
        paywall: buildPaywall({ surface: "dictation", tier, used: outcome.used, limit: cap, resetAt: windowResetsAt(now) }),
      };
    }
    return { kind: "allowed", tier, duplicate: outcome.kind === "existing" };
  }

  /** Reserves one realtime voice session for the current month, or returns the paywall when the allowance is used up. */
  async admitRealtime(userId: string, sessionId: string, now: Date = new Date()): Promise<MessageAdmission> {
    const tier = await this.tierFor(userId);
    const cap = realtimeSessionsCapFor(tier);
    const outcome = await this.store.reserveWithinCap(userId, "realtime", sessionId, cap, false, now);
    if (outcome.kind === "over_cap") {
      return {
        kind: "paywall",
        tier,
        paywall: buildPaywall({ surface: "realtime", tier, used: outcome.used, limit: cap, resetAt: windowResetsAt(now) }),
      };
    }
    return { kind: "allowed", tier, duplicate: outcome.kind === "existing" };
  }

  completeRealtime(userId: string, sessionId: string, usage: UsageDelta): Promise<boolean> {
    return this.store.complete(userId, "realtime", sessionId, usage);
  }

  refundRealtime(userId: string, sessionId: string): Promise<boolean> {
    return this.store.refund(userId, "realtime", sessionId);
  }

  completeDictation(userId: string, requestId: string, usage: UsageDelta): Promise<boolean> {
    return this.store.complete(userId, "dictation", requestId, usage);
  }

  refundDictation(userId: string, requestId: string): Promise<boolean> {
    return this.store.refund(userId, "dictation", requestId);
  }

  completeMessage(userId: string, requestId: string, usage: UsageDelta): Promise<boolean> {
    return this.store.complete(userId, "message", requestId, usage);
  }

  refundMessage(userId: string, requestId: string): Promise<boolean> {
    return this.store.refund(userId, "message", requestId);
  }

  async messagesUsed(userId: string, now: Date = new Date()): Promise<number> {
    return this.store.countedInMonth(userId, "message", now);
  }

  purgeUser(userId: string): Promise<void> {
    return this.store.purgeUser(userId);
  }
}

/** Postgres when a database host is configured or in production; in-memory otherwise (tests, local dev). */
export function createDefaultUsageStore(env: NodeJS.ProcessEnv = process.env): UsageStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgUsageStore(pool) : new MemoryUsageStore();
}

export const sharedUsageStore = createDefaultUsageStore();
export const sharedUsageService = new UsageService(sharedUsageStore);
