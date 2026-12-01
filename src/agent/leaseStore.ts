/**
 * Lease persistence interface and in-memory implementation.
 * Quota usage is derived from lease rows, so there is no separate usage table.
 */

export type LeaseStatus = "active" | "completed" | "cancelled" | "failed" | "expired";
export type ExtraUsageApproval = "oneTime" | "asManyAsNeeded";

export interface LeaseRecord {
  leaseId: string;
  userId: string;
  turnId: string;
  taskId: string;
  threadId: string | null;
  idempotencyKey: string;
  expiresAt: Date;
  costUsd: number;
  limitUsd: number;
  creditsUsed: number;
  includedCredits: number;
  approval: ExtraUsageApproval | null;
  status: LeaseStatus;
  countedForQuota: boolean;
  createdAt: Date;
}

export type CreateOutcome =
  | { kind: "created"; lease: LeaseRecord }
  | { kind: "existing"; lease: LeaseRecord }
  | { kind: "over_cap"; used: number };

export interface LeaseStore {
  /** Atomically returns the existing lease for the idempotency key, or inserts unless the user is at `cap`. */
  createWithinCap(lease: LeaseRecord, cap: number, allowOverCap: boolean): Promise<CreateOutcome>;
  get(leaseId: string): Promise<LeaseRecord | null>;
  /** Persists status, thread, approval, limit and quota flag. Cost is changed only through addCost. */
  update(lease: LeaseRecord): Promise<void>;
  /** Moves the expiry of a lease that is still active; a no-op otherwise. */
  extendExpiry(leaseId: string, expiresAt: Date): Promise<void>;
  /** Atomic increment; returns the updated record. */
  addCost(leaseId: string, deltaUsd: number, deltaCredits: number): Promise<LeaseRecord | null>;
  countedAgents(userId: string, now: Date): Promise<number>;
  /** Drops every lease of a deleted account. */
  purgeUser(userId: string): Promise<void>;
}

export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function windowResetsAt(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export class MemoryLeaseStore implements LeaseStore {
  private leases = new Map<string, LeaseRecord>();

  async createWithinCap(lease: LeaseRecord, cap: number, allowOverCap: boolean): Promise<CreateOutcome> {
    for (const existing of this.leases.values()) {
      if (existing.userId === lease.userId && existing.idempotencyKey === lease.idempotencyKey) {
        return { kind: "existing", lease: { ...existing } };
      }
    }
    const used = this.countSync(lease.userId, lease.createdAt);
    if (used >= cap && !allowOverCap) return { kind: "over_cap", used };
    this.leases.set(lease.leaseId, { ...lease });
    return { kind: "created", lease: { ...lease } };
  }

  async get(leaseId: string): Promise<LeaseRecord | null> {
    const found = this.leases.get(leaseId);
    return found ? { ...found } : null;
  }

  async update(lease: LeaseRecord): Promise<void> {
    const current = this.leases.get(lease.leaseId);
    if (!current) return;
    this.leases.set(lease.leaseId, { ...lease, costUsd: current.costUsd, creditsUsed: current.creditsUsed });
  }

  async addCost(leaseId: string, deltaUsd: number, deltaCredits: number): Promise<LeaseRecord | null> {
    const current = this.leases.get(leaseId);
    if (!current) return null;
    current.costUsd += deltaUsd;
    current.creditsUsed += deltaCredits;
    return { ...current };
  }

  async extendExpiry(leaseId: string, expiresAt: Date): Promise<void> {
    const current = this.leases.get(leaseId);
    if (current && current.status === "active") current.expiresAt = expiresAt;
  }

  async purgeUser(userId: string): Promise<void> {
    for (const [id, l] of this.leases) if (l.userId === userId) this.leases.delete(id);
  }

  async countedAgents(userId: string, now: Date): Promise<number> {
    return this.countSync(userId, now);
  }

  private countSync(userId: string, now: Date): number {
    const start = monthStart(now).getTime();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).getTime();
    let count = 0;
    for (const l of this.leases.values()) {
      const t = l.createdAt.getTime();
      if (l.userId === userId && l.countedForQuota && t >= start && t < end) count++;
    }
    return count;
  }
}
