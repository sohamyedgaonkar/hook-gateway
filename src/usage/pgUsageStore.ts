/** PostgreSQL usage store. Reservations take a per-user advisory lock so the cap check and insert cannot race. */

import type pg from "pg";
import { monthStart, windowResetsAt } from "../agent/leaseStore.js";
import {
  roundUsd,
  type ReserveOutcome,
  type RollupRow,
  type UsageDelta,
  type UsageEvent,
  type UsageKind,
  type UsageStatus,
  type UsageStore,
} from "./usageStore.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS = "id, user_id, kind, request_id, model, input_tokens, output_tokens, cost_usd, status, counted_for_quota, created_at";

function fromRow(r: Record<string, any>): UsageEvent {
  return {
    id: r.id,
    userId: r.user_id,
    kind: r.kind as UsageKind,
    requestId: r.request_id,
    model: r.model,
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    costUsd: Number(r.cost_usd),
    status: r.status as UsageStatus,
    countedForQuota: r.counted_for_quota,
    createdAt: new Date(r.created_at),
  };
}

export class PgUsageStore implements UsageStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(client: pg.PoolClient, userId: string): Promise<void> {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await client.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`]
    );
  }

  async reserveWithinCap(userId: string, kind: UsageKind, requestId: string, cap: number, allowOverCap: boolean, now: Date): Promise<ReserveOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`usage:${userId}:${kind}`]);
      await this.ensureTestUser(client, userId);

      const existing = await client.query(`SELECT ${COLUMNS} FROM usage_events WHERE user_id = $1 AND kind = $2 AND request_id = $3`, [userId, kind, requestId]);
      const prior = existing.rows[0];
      if (prior && prior.status !== "refunded") {
        await client.query("COMMIT");
        return { kind: "existing", event: fromRow(prior) };
      }

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS n FROM usage_events
         WHERE user_id = $1 AND kind = $2 AND counted_for_quota AND created_at >= $3 AND created_at < $4`,
        [userId, kind, monthStart(now), new Date(windowResetsAt(now))]
      );
      const used: number = countRes.rows[0].n;
      if (used >= cap && !allowOverCap) {
        await client.query("ROLLBACK");
        return { kind: "over_cap", used };
      }

      const result = prior
        ? await client.query(
            `UPDATE usage_events SET status = 'reserved', counted_for_quota = TRUE, created_at = $4, updated_at = NOW()
             WHERE user_id = $1 AND kind = $2 AND request_id = $3 RETURNING ${COLUMNS}`,
            [userId, kind, requestId, now]
          )
        : await client.query(
            `INSERT INTO usage_events (user_id, kind, request_id, status, counted_for_quota, created_at)
             VALUES ($1, $2, $3, 'reserved', TRUE, $4) RETURNING ${COLUMNS}`,
            [userId, kind, requestId, now]
          );
      await client.query("COMMIT");
      return { kind: "created", event: fromRow(result.rows[0]) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async complete(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE usage_events SET status = 'completed', model = $4, input_tokens = $5, output_tokens = $6, cost_usd = $7, updated_at = NOW()
       WHERE user_id = $1 AND kind = $2 AND request_id = $3 AND status = 'reserved'`,
      [userId, kind, requestId, usage.model, usage.inputTokens, usage.outputTokens, roundUsd(usage.costUsd)]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async refund(userId: string, kind: UsageKind, requestId: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE usage_events SET status = 'refunded', counted_for_quota = FALSE, updated_at = NOW()
       WHERE user_id = $1 AND kind = $2 AND request_id = $3 AND status = 'reserved'`,
      [userId, kind, requestId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async addUsage(userId: string, kind: UsageKind, requestId: string, usage: UsageDelta, now: Date): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.ensureTestUser(client, userId);
      await client.query(
        `INSERT INTO usage_events (user_id, kind, request_id, model, input_tokens, output_tokens, cost_usd, status, counted_for_quota, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', FALSE, $8)
         ON CONFLICT (user_id, kind, request_id) DO UPDATE SET
           model = EXCLUDED.model,
           input_tokens = usage_events.input_tokens + EXCLUDED.input_tokens,
           output_tokens = usage_events.output_tokens + EXCLUDED.output_tokens,
           cost_usd = ROUND(usage_events.cost_usd + EXCLUDED.cost_usd, 6),
           updated_at = NOW()`,
        [userId, kind, requestId, usage.model, usage.inputTokens, usage.outputTokens, roundUsd(usage.costUsd), now]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async countedInMonth(userId: string, kind: UsageKind, now: Date): Promise<number> {
    if (!UUID_RE.test(userId)) return 0;
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM usage_events
       WHERE user_id = $1 AND kind = $2 AND counted_for_quota AND created_at >= $3 AND created_at < $4`,
      [userId, kind, monthStart(now), new Date(windowResetsAt(now))]
    );
    return res.rows[0].n;
  }

  async rollup(userId: string, now: Date): Promise<RollupRow[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(
      `SELECT kind, COUNT(*)::int AS requests, COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens, COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM usage_events WHERE user_id = $1 AND status <> 'refunded' AND created_at >= $2 AND created_at < $3
       GROUP BY kind ORDER BY kind`,
      [userId, monthStart(now), new Date(windowResetsAt(now))]
    );
    return res.rows.map((r) => ({
      kind: r.kind as UsageKind,
      requests: r.requests,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: roundUsd(Number(r.cost_usd)),
    }));
  }

  async list(userId: string): Promise<UsageEvent[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM usage_events WHERE user_id = $1 ORDER BY created_at`, [userId]);
    return res.rows.map(fromRow);
  }

  async purgeUser(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query("DELETE FROM usage_events WHERE user_id = $1", [userId]);
  }
}
