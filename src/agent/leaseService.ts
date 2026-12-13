/**
 * Agent turn lease lifecycle.
 * Wire field names follow the HeyClicky contract; status strings, TTL, the cost
 * limit and HTTP statuses are Hook design choices (see the WS11/WS1 plan).
 */

import { agentsCapFor, buildPaywall, type Tier } from "../billing/plans.js";
import { tierSource } from "../billing/tiers.js";
import { sharedUsageStore } from "../usage/usageService.js";
import type { UsageStore } from "../usage/usageStore.js";
import { calculateTurnCostUsd } from "../pricing/modelPricing.js";
import { GatewayDb } from "../db.js";
import {
  MemoryLeaseStore,
  windowResetsAt,
  type ExtraUsageApproval,
  type LeaseRecord,
  type LeaseStatus,
  type LeaseStore,
} from "./leaseStore.js";
import { PgLeaseStore } from "./pgLeaseStore.js";

export type { ExtraUsageApproval, LeaseStatus } from "./leaseStore.js";

export interface LeaseCreateRequest {
  supports_agent_turn_lease?: boolean;
  thread_id?: string | null;
  turn_id?: string;
  task_id?: string;
  is_follow_up?: boolean;
  launch_source?: string;
  idempotency_key?: string;
  extra_usage_auto_approve?: boolean;
}

export interface LeaseResponse {
  lease_id: string;
  turn_id: string;
  expires_at: string;
  credits_used: number;
  included_credits: number;
  cost_usd: string;
  cost_limit_usd: string;
  requires_extra_effort: boolean;
  status: LeaseStatus;
}

export class LeaseError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly payload: Record<string, unknown> = {}
  ) {
    super(code);
  }
}

export interface LeaseServiceOptions {
  costLimitUsd: number;
  ttlSeconds: number;
}

const DEFAULT_OPTIONS: LeaseServiceOptions = { costLimitUsd: 2, ttlSeconds: 900 };

import { jobTraces } from "./jobTrace.js";

export class LeaseService {
  /** Called when an account is deleted. */
  async purgeUser(userId: string): Promise<void> {
    await this.store.purgeUser(userId);
    jobTraces.purge(userId);
  }

  private readonly options: LeaseServiceOptions;

  constructor(
    private readonly store: LeaseStore,
    options: Partial<LeaseServiceOptions> = {},
    private readonly tierFor: (userId: string) => Tier | Promise<Tier> = (userId) => tierSource.resolve(userId),
    private readonly ledger: Pick<UsageStore, "addUsage"> | null = null
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  agentsUsed(userId: string, now: Date = new Date()): Promise<number> {
    return this.store.countedAgents(userId, now);
  }

  windowResetsAt(now: Date = new Date()): string {
    return windowResetsAt(now);
  }

  async create(userId: string, req: LeaseCreateRequest, now: Date = new Date()): Promise<LeaseResponse> {
    if (!req.supports_agent_turn_lease) {
      throw new LeaseError(426, "app_update_required", { message: "Please update to keep using Agent Mode." });
    }
    if (!req.turn_id || !req.task_id || !req.idempotency_key) {
      throw new LeaseError(400, "invalid_request", { message: "turn_id, task_id and idempotency_key are required" });
    }

    const tier = await this.tierFor(userId);
    const cap = agentsCapFor(tier);
    const autoApprove = req.extra_usage_auto_approve === true;
    const candidate: LeaseRecord = {
      leaseId: crypto.randomUUID(),
      userId,
      turnId: req.turn_id,
      taskId: req.task_id,
      threadId: req.thread_id ?? null,
      idempotencyKey: req.idempotency_key,
      expiresAt: new Date(now.getTime() + this.options.ttlSeconds * 1000),
      costUsd: 0,
      limitUsd: this.options.costLimitUsd,
      creditsUsed: 0,
      includedCredits: cap,
      approval: autoApprove ? "asManyAsNeeded" : null,
      status: "active",
      countedForQuota: true,
      createdAt: now,
    };

    const outcome = await this.store.createWithinCap(candidate, cap, autoApprove);
    if (outcome.kind === "over_cap") {
      throw new LeaseError(
        402,
        "quota_exceeded",
        buildPaywall({ surface: "agents", tier, used: outcome.used, limit: cap, resetAt: windowResetsAt(now) }) as unknown as Record<string, unknown>
      );
    }
    return this.toResponse(outcome.lease, now);
  }

  async status(userId: string, leaseId: string, now: Date = new Date()): Promise<LeaseResponse> {
    return this.toResponse(await this.owned(userId, leaseId), now);
  }

  async continueLease(
    userId: string,
    leaseId: string,
    approval: ExtraUsageApproval,
    now: Date = new Date()
  ): Promise<LeaseResponse> {
    const lease = await this.owned(userId, leaseId);
    const state = this.effectiveStatus(lease, now);
    if (state !== "active") {
      throw new LeaseError(409, "lease_not_active", { status: state });
    }
    lease.approval = approval;
    // One-time approval buys one more limit-sized budget on top of what is already spent.
    if (approval === "oneTime") lease.limitUsd = Math.max(lease.limitUsd, lease.costUsd) + this.options.costLimitUsd;
    lease.expiresAt = new Date(now.getTime() + this.options.ttlSeconds * 1000);
    await this.store.update(lease);
    return this.toResponse(lease, now);
  }

  async complete(
    userId: string,
    leaseId: string,
    status: Exclude<LeaseStatus, "active" | "expired">,
    threadId?: string | null,
    now: Date = new Date()
  ): Promise<LeaseResponse> {
    const lease = await this.owned(userId, leaseId);
    if (lease.status === "active") {
      lease.status = status;
      if (threadId) lease.threadId = threadId;
      // Cancelling before any model cost is a free abort; cancelling after real work still uses the quota.
      if (status === "cancelled" && lease.costUsd === 0) lease.countedForQuota = false;
      await this.store.update(lease);
    }
    return this.toResponse(lease, now);
  }

  /** Gate for a model call made under a lease: it must be the caller's, still active, and within its cost limit. */
  async authorizeTurn(userId: string, leaseId: string, now: Date = new Date()): Promise<LeaseResponse> {
    const lease = await this.owned(userId, leaseId);
    const state = this.effectiveStatus(lease, now);
    if (state !== "active") throw new LeaseError(409, "lease_not_active", { status: state });
    const response = this.toResponse(lease, now);
    if (response.requires_extra_effort) {
      throw new LeaseError(402, "extra_usage_required", { message: "This agent turn reached its cost limit. Approve extra usage to continue.", lease: response });
    }
    // A lease lives as long as the agent keeps working: every authorised model call pushes the expiry out.
    const expiresAt = new Date(now.getTime() + this.options.ttlSeconds * 1000);
    await this.store.extendExpiry(leaseId, expiresAt);
    return { ...response, expires_at: expiresAt.toISOString() };
  }

  async recordCost(
    userId: string,
    leaseId: string,
    usage: { model: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number },
    now: Date = new Date()
  ): Promise<LeaseResponse> {
    const lease = await this.owned(userId, leaseId);
    // A provider-reported cost is exact; otherwise price the tokens from the catalog.
    const costUsd = usage.costUsd ?? calculateTurnCostUsd(usage.model, usage);
    const updated = await this.store.addCost(leaseId, costUsd, 1);
    if (!updated) throw new LeaseError(404, "agent_turn_lease_required");
    // The ledger is best-effort: a failure must not lose the lease's own cost accounting.
    await this.ledger
      ?.addUsage(userId, "agent", lease.idempotencyKey, { model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd }, now)
      .catch((error) => console.warn("usage ledger write failed", error));
    return this.toResponse(updated, now);
  }

  private async owned(userId: string, leaseId: string): Promise<LeaseRecord> {
    const lease = await this.store.get(leaseId);
    if (!lease || lease.userId !== userId) {
      throw new LeaseError(404, "agent_turn_lease_required");
    }
    return lease;
  }

  private effectiveStatus(lease: LeaseRecord, now: Date): LeaseStatus {
    return lease.status === "active" && now > lease.expiresAt ? "expired" : lease.status;
  }

  private toResponse(lease: LeaseRecord, now: Date): LeaseResponse {
    return {
      lease_id: lease.leaseId,
      turn_id: lease.turnId,
      expires_at: lease.expiresAt.toISOString(),
      credits_used: lease.creditsUsed,
      included_credits: lease.includedCredits,
      cost_usd: lease.costUsd.toFixed(6),
      cost_limit_usd: lease.limitUsd.toFixed(6),
      requires_extra_effort: lease.costUsd > lease.limitUsd && lease.approval !== "asManyAsNeeded",
      status: this.effectiveStatus(lease, now),
    };
  }
}

/** Postgres when a database host is configured or in production; in-memory otherwise (tests, local dev). */
export function createDefaultLeaseStore(env: NodeJS.ProcessEnv = process.env): LeaseStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgLeaseStore(pool) : new MemoryLeaseStore();
}

export const sharedLeaseService = new LeaseService(createDefaultLeaseStore(), {}, undefined, sharedUsageStore);
