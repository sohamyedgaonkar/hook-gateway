/**
 * PostgreSQL lease store. Creation takes a per-user advisory lock so the cap
 * check and insert cannot race across gateway instances.
 */

import type pg from "pg";
import {
  monthStart,
  type CreateOutcome,
  type ExtraUsageApproval,
  type LeaseRecord,
  type LeaseStatus,
  type LeaseStore,
} from "./leaseStore.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = `id, user_id, turn_id, task_id, thread_id, idempotency_key, status, expires_at,
  cost_usd, cost_limit_usd, credits_used, included_credits, approval, counted_for_quota, created_at`;

function fromRow(r: Record<string, any>): LeaseRecord {
  return {
    leaseId: r.id,
    userId: r.user_id,
    turnId: r.turn_id,
    taskId: r.task_id,
    threadId: r.thread_id,
    idempotencyKey: r.idempotency_key,
    expiresAt: new Date(r.expires_at),
    costUsd: Number(r.cost_usd),
    limitUsd: Number(r.cost_limit_usd),
    creditsUsed: r.credits_used,
    includedCredits: r.included_credits,
    approval: r.approval as ExtraUsageApproval | null,
    status: r.status as LeaseStatus,
    countedForQuota: r.counted_for_quota,
    createdAt: new Date(r.created_at),
  };
}

export class PgLeaseStore implements LeaseStore {
  constructor(private readonly pool: pg.Pool) {}

  async createWithinCap(lease: LeaseRecord, cap: number, allowOverCap: boolean): Promise<CreateOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lease.userId]);
      if (process.env.HOOK_TEST_MODE === "1") {
        await client.query(
          `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
          [lease.userId, `user_${lease.userId.replace(/-/g, "")}@hook.ai`]
        );
      }

      const existing = await client.query(
        `SELECT ${COLUMNS} FROM agent_turn_leases WHERE user_id = $1 AND idempotency_key = $2`,
        [lease.userId, lease.idempotencyKey]
      );
      if (existing.rows.length > 0) {
        await client.query("COMMIT");
        return { kind: "existing", lease: fromRow(existing.rows[0]) };
      }

      const start = monthStart(lease.createdAt);
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS n FROM agent_turn_leases
         WHERE user_id = $1 AND counted_for_quota AND created_at >= $2 AND created_at < $3`,
        [lease.userId, start, end]
      );
      const used: number = countRes.rows[0].n;
      if (used >= cap && !allowOverCap) {
        await client.query("ROLLBACK");
        return { kind: "over_cap", used };
      }

      await client.query(
        `INSERT INTO agent_turn_leases
           (id, user_id, turn_id, task_id, thread_id, idempotency_key, status, expires_at,
            cost_usd, cost_limit_usd, credits_used, included_credits, approval, counted_for_quota, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          lease.leaseId, lease.userId, lease.turnId, lease.taskId, lease.threadId, lease.idempotencyKey,
          lease.status, lease.expiresAt, lease.costUsd, lease.limitUsd, lease.creditsUsed,
          lease.includedCredits, lease.approval, lease.countedForQuota, lease.createdAt,
        ]
      );
      await client.query("COMMIT");
      return { kind: "created", lease };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async get(leaseId: string): Promise<LeaseRecord | null> {
    if (!UUID_RE.test(leaseId)) return null;
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM agent_turn_leases WHERE id = $1`, [leaseId]);
    return res.rows.length > 0 ? fromRow(res.rows[0]) : null;
  }

  async update(lease: LeaseRecord): Promise<void> {
    await this.pool.query(
      `UPDATE agent_turn_leases
       SET status = $2, thread_id = $3, approval = $4, cost_limit_usd = $5,
           counted_for_quota = $6, expires_at = $7, updated_at = NOW()
       WHERE id = $1`,
      [
        lease.leaseId,
        lease.status === "expired" ? "active" : lease.status,
        lease.threadId,
        lease.approval,
        lease.limitUsd,
        lease.countedForQuota,
        lease.expiresAt,
      ]
    );
  }

  async extendExpiry(leaseId: string, expiresAt: Date): Promise<void> {
    if (!UUID_RE.test(leaseId)) return;
    await this.pool.query(`UPDATE agent_turn_leases SET expires_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'active'`, [leaseId, expiresAt]);
  }

  async addCost(leaseId: string, deltaUsd: number, deltaCredits: number): Promise<LeaseRecord | null> {
    if (!UUID_RE.test(leaseId)) return null;
    const res = await this.pool.query(
      `UPDATE agent_turn_leases
       SET cost_usd = cost_usd + $2, credits_used = credits_used + $3, updated_at = NOW()
       WHERE id = $1 RETURNING ${COLUMNS}`,
      [leaseId, deltaUsd, deltaCredits]
    );
    return res.rows.length > 0 ? fromRow(res.rows[0]) : null;
  }

  async countedAgents(userId: string, now: Date): Promise<number> {
    const start = monthStart(now);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM agent_turn_leases
       WHERE user_id = $1 AND counted_for_quota AND created_at >= $2 AND created_at < $3`,
      [userId, start, end]
    );
    return res.rows[0].n;
  }

  async purgeUser(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query(`DELETE FROM agent_turn_leases WHERE user_id = $1`, [userId]);
  }
}
