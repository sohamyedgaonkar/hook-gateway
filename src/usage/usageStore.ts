/**
 * Usage ledger: one row per metered LLM request. Message quota is counted from these rows;
 * agent rows are ledger-only because agent quota is owned by agent_turn_leases.
 */

import { monthStart, windowResetsAt } from "../agent/leaseStore.js";

export type UsageKind = "message" | "agent" | "dictation" | "realtime";
export type UsageStatus = "reserved" | "completed" | "refunded";

export interface UsageEvent {
  id: string;
  userId: string;
  kind: UsageKind;
  requestId: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  status: UsageStatus;
  countedForQuota: boolean;
  createdAt: Date;
}

export interface UsageDelta {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export type ReserveOutcome =
  | { kind: "created"; event: UsageEvent }
  | { kind: "existing"; event: UsageEvent }
  | { kind: "over_cap"; used: number };

export interface RollupRow {
  kind: UsageKind;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageStore {
  /**
   * Atomically counts the user's quota rows for the month of `now` and inserts unless they are at `cap`.
   * The same (user, kind, requestId) is never counted twice; a refunded row is re-counted under the same cap check.
   */
  reserveWithinCap(userId: string, kind: UsageKind, requestId: string, cap: number, allowOverCap: boolean, now: Date): Promise<ReserveOutcome>;
  /** Sets final tokens and cost on a reserved row. A refunded or missing row is left alone. */
  complete(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta): Promise<boolean>;
  /** Releases a reserved row from the quota (cancelled or failed turn). Completed rows are never refunded. */
  refund(userId: string, kind: UsageKind, requestId: string): Promise<boolean>;
  /** Ledger-only accumulation (no quota): creates the row on first use and adds tokens and cost afterwards. */
  addUsage(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta, now: Date): Promise<void>;
  countedInMonth(userId: string, kind: UsageKind, now: Date): Promise<number>;
  rollup(userId: string, now: Date): Promise<RollupRow[]>;
  list(userId: string): Promise<UsageEvent[]>;
  purgeUser(userId: string): Promise<void>;
}

export const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

export function inMonth(date: Date, now: Date): boolean {
  const start = monthStart(now).getTime();
  return date.getTime() >= start && date.getTime() < Date.parse(windowResetsAt(now));
}

export class MemoryUsageStore implements UsageStore {
  private rows = new Map<string, UsageEvent>();
  /** Serialises reserve calls per user like the Postgres advisory lock does. */
  private chains = new Map<string, Promise<unknown>>();

  private key(userId: string, kind: UsageKind, requestId: string): string {
    return `${userId}\u0000${kind}\u0000${requestId}`;
  }

  private serial<T>(userId: string, work: () => T): Promise<T> {
    const previous = this.chains.get(userId) ?? Promise.resolve();
    const next = previous.then(work);
    this.chains.set(userId, next.catch(() => undefined));
    return next;
  }

  private counted(userId: string, kind: UsageKind, now: Date): number {
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.userId === userId && row.kind === kind && row.countedForQuota && inMonth(row.createdAt, now)) n++;
    }
    return n;
  }

  reserveWithinCap(userId: string, kind: UsageKind, requestId: string, cap: number, allowOverCap: boolean, now: Date): Promise<ReserveOutcome> {
    return this.serial(userId, (): ReserveOutcome => {
      const existing = this.rows.get(this.key(userId, kind, requestId));
      if (existing && existing.status !== "refunded") return { kind: "existing", event: { ...existing } };

      const used = this.counted(userId, kind, now);
      if (used >= cap && !allowOverCap) return { kind: "over_cap", used };

      if (existing) {
        existing.status = "reserved";
        existing.countedForQuota = true;
        existing.createdAt = now;
        return { kind: "created", event: { ...existing } };
      }
      const event: UsageEvent = {
        id: crypto.randomUUID(), userId, kind, requestId, model: null, inputTokens: 0, outputTokens: 0,
        costUsd: 0, status: "reserved", countedForQuota: true, createdAt: now,
      };
      this.rows.set(this.key(userId, kind, requestId), event);
      return { kind: "created", event: { ...event } };
    });
  }

  async complete(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta): Promise<boolean> {
    const row = this.rows.get(this.key(userId, kind, requestId));
    if (!row || row.status !== "reserved") return false;
    row.status = "completed";
    row.model = usage.model;
    row.inputTokens = usage.inputTokens;
    row.outputTokens = usage.outputTokens;
    row.costUsd = roundUsd(usage.costUsd);
    return true;
  }

  async refund(userId: string, kind: UsageKind, requestId: string): Promise<boolean> {
    const row = this.rows.get(this.key(userId, kind, requestId));
    if (!row || row.status !== "reserved") return false;
    row.status = "refunded";
    row.countedForQuota = false;
    return true;
  }

  async addUsage(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta, now: Date): Promise<void> {
    await this.serial(userId, () => {
      const key = this.key(userId, kind, requestId);
      const row = this.rows.get(key);
      if (row) {
        row.model = usage.model;
        row.inputTokens += usage.inputTokens;
        row.outputTokens += usage.outputTokens;
        row.costUsd = roundUsd(row.costUsd + usage.costUsd);
        return;
      }
      this.rows.set(key, {
        id: crypto.randomUUID(), userId, kind, requestId, model: usage.model, inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens, costUsd: roundUsd(usage.costUsd), status: "completed", countedForQuota: false, createdAt: now,
      });
    });
  }

  async countedInMonth(userId: string, kind: UsageKind, now: Date): Promise<number> {
    return this.counted(userId, kind, now);
  }

  async rollup(userId: string, now: Date): Promise<RollupRow[]> {
    const byKind = new Map<UsageKind, RollupRow>();
    for (const row of this.rows.values()) {
      if (row.userId !== userId || row.status === "refunded" || !inMonth(row.createdAt, now)) continue;
      const acc = byKind.get(row.kind) ?? { kind: row.kind, requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      acc.requests += 1;
      acc.inputTokens += row.inputTokens;
      acc.outputTokens += row.outputTokens;
      acc.costUsd = roundUsd(acc.costUsd + row.costUsd);
      byKind.set(row.kind, acc);
    }
    return [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
  }

  async list(userId: string): Promise<UsageEvent[]> {
    return [...this.rows.values()].filter((r) => r.userId === userId).map((r) => ({ ...r }));
  }

  async purgeUser(userId: string): Promise<void> {
    for (const [key, row] of this.rows) if (row.userId === userId) this.rows.delete(key);
  }
}
