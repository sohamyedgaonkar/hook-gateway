import type pg from "pg";
import type { AgentRun, AgentRunInput, AgentRunPage, AgentRunStatus, AgentRunStore } from "./agentRunStore.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS =
  "user_id, run_id, thread_id, task, source, status, result_text, error, steps, artifacts, started_at, ended_at, duration_ms, updated_at, routine_id, day_key, headlines";

function fromRow(r: Record<string, any>): AgentRun {
  return {
    userId: r.user_id,
    runId: r.run_id,
    threadId: r.thread_id,
    task: r.task,
    source: r.source,
    status: r.status as AgentRunStatus,
    resultText: r.result_text,
    error: r.error,
    steps: r.steps ?? [],
    artifacts: r.artifacts ?? [],
    startedAt: new Date(r.started_at),
    endedAt: r.ended_at ? new Date(r.ended_at) : null,
    durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
    updatedAt: new Date(r.updated_at),
    routineId: r.routine_id ?? null,
    dayKey: r.day_key ?? null,
    headlines: r.headlines ?? [],
  };
}

export class PgAgentRunStore implements AgentRunStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(userId: string): Promise<void> {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await this.pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`]
    );
  }

  async upsert(userId: string, input: AgentRunInput, now: Date): Promise<AgentRun> {
    if (!UUID_RE.test(userId)) throw new Error("invalid user id");
    await this.ensureTestUser(userId);
    const res = await this.pool.query(
      `INSERT INTO agent_runs
         (user_id, run_id, thread_id, task, source, status, result_text, error, steps, artifacts, started_at, ended_at, duration_ms, updated_at, routine_id, day_key, headlines)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17::jsonb)
       ON CONFLICT (user_id, run_id) DO UPDATE SET
         thread_id = EXCLUDED.thread_id, task = EXCLUDED.task, source = EXCLUDED.source, status = EXCLUDED.status,
         result_text = EXCLUDED.result_text, error = EXCLUDED.error, steps = EXCLUDED.steps, artifacts = EXCLUDED.artifacts,
         started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, duration_ms = EXCLUDED.duration_ms, updated_at = EXCLUDED.updated_at,
         routine_id = EXCLUDED.routine_id, day_key = EXCLUDED.day_key, headlines = EXCLUDED.headlines
       RETURNING ${COLUMNS}`,
      [
        userId, input.runId, input.threadId, input.task, input.source, input.status, input.resultText, input.error,
        JSON.stringify(input.steps), JSON.stringify(input.artifacts), input.startedAt, input.endedAt, input.durationMs, now,
        input.routineId, input.dayKey, JSON.stringify(input.headlines),
      ]
    );
    return fromRow(res.rows[0]);
  }

  async get(userId: string, runId: string): Promise<AgentRun | null> {
    if (!UUID_RE.test(userId)) return null;
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM agent_runs WHERE user_id = $1 AND run_id = $2`, [userId, runId]);
    return res.rows[0] ? fromRow(res.rows[0]) : null;
  }

  async list(userId: string, limit: number, before?: Date, routineId?: string): Promise<AgentRunPage> {
    if (!UUID_RE.test(userId)) return { runs: [], hasMore: false };
    const params: unknown[] = [userId];
    let where = "user_id = $1";
    if (before) where += ` AND started_at < $${params.push(before)}`;
    if (routineId) where += ` AND routine_id = $${params.push(routineId)}`;
    params.push(limit + 1);
    const res = await this.pool.query(
      `SELECT ${COLUMNS} FROM agent_runs WHERE ${where} ORDER BY started_at DESC LIMIT $${params.length}`,
      params
    );
    const rows = res.rows.map(fromRow);
    return { runs: rows.slice(0, limit), hasMore: rows.length > limit };
  }

  async purgeUser(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query(`DELETE FROM agent_runs WHERE user_id = $1`, [userId]);
  }
}
