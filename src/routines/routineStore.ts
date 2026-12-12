import type pg from "pg";
import { GatewayDb } from "../db.js";

export type RoutineTrigger = "cron" | "first_online_daily";

export interface Routine {
  id: string;
  name: string;
  cron: string;
  timezone: string;
  task: string;
  enabled: boolean;
  trigger: RoutineTrigger;
  topic: string | null;
  createdAt: string;
  updatedAt: string;
}
export type RoutineInput = Pick<Routine, "name" | "cron" | "timezone" | "task" | "enabled" | "trigger" | "topic">;
export interface RoutineRun {
  id: string;
  routineId: string;
  status: "completed" | "failed" | "skipped";
  detail: string | null;
  ranAt: string;
}

export interface RoutineStore {
  list(userId: string): Promise<Routine[]>;
  count(userId: string): Promise<number>;
  countDaily(userId: string): Promise<number>;
  create(userId: string, input: RoutineInput): Promise<Routine>;
  update(userId: string, id: string, patch: Partial<RoutineInput>): Promise<Routine | null>;
  remove(userId: string, id: string): Promise<boolean>;
  addRun(userId: string, routineId: string, status: RoutineRun["status"], detail: string | null): Promise<RoutineRun | null>;
  runs(userId: string, routineId: string, limit: number): Promise<RoutineRun[]>;
}

type Owned<T> = T & { userId: string };
const strip = <T extends { userId: string }>({ userId: _u, ...r }: T): Omit<T, "userId"> => r;

export class MemoryRoutineStore implements RoutineStore {
  private routines = new Map<string, Owned<Routine>>();
  private runLog: Owned<RoutineRun>[] = [];

  async list(userId: string) { return [...this.routines.values()].filter((r) => r.userId === userId).map(strip); }
  async count(userId: string) { return (await this.list(userId)).length; }
  async countDaily(userId: string) { return (await this.list(userId)).filter((r) => r.trigger === "first_online_daily").length; }
  async create(userId: string, input: RoutineInput) {
    const now = new Date().toISOString();
    const r = { ...input, id: crypto.randomUUID(), userId, createdAt: now, updatedAt: now };
    this.routines.set(r.id, r);
    return strip(r);
  }
  async update(userId: string, id: string, patch: Partial<RoutineInput>) {
    const r = this.routines.get(id);
    if (!r || r.userId !== userId) return null;
    Object.assign(r, patch, { updatedAt: new Date().toISOString() });
    return strip(r);
  }
  async remove(userId: string, id: string) {
    const r = this.routines.get(id);
    if (!r || r.userId !== userId) return false;
    this.routines.delete(id);
    this.runLog = this.runLog.filter((x) => x.routineId !== id);
    return true;
  }
  async addRun(userId: string, routineId: string, status: RoutineRun["status"], detail: string | null) {
    const r = this.routines.get(routineId);
    if (!r || r.userId !== userId) return null;
    const run = { id: crypto.randomUUID(), routineId, userId, status, detail, ranAt: new Date().toISOString() };
    this.runLog.push(run);
    return strip(run);
  }
  async runs(userId: string, routineId: string, limit: number) {
    return this.runLog.filter((x) => x.userId === userId && x.routineId === routineId).slice(-limit).reverse().map(strip);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLS = "id, name, cron, timezone, task, enabled, trigger_kind, topic, created_at, updated_at";
const row = (r: Record<string, any>): Routine => ({
  id: r.id, name: r.name, cron: r.cron, timezone: r.timezone, task: r.task, enabled: r.enabled,
  trigger: r.trigger_kind, topic: r.topic ?? null,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});
const runRow = (r: Record<string, any>): RoutineRun => ({
  id: r.id, routineId: r.routine_id, status: r.status, detail: r.detail, ranAt: new Date(r.ran_at).toISOString(),
});

export class PgRoutineStore implements RoutineStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(userId: string) {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await this.pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`]
    );
  }

  async list(userId: string) {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(`SELECT ${COLS} FROM agent_routines WHERE user_id = $1 ORDER BY created_at`, [userId]);
    return res.rows.map(row);
  }
  async count(userId: string) {
    if (!UUID_RE.test(userId)) return 0;
    const res = await this.pool.query("SELECT COUNT(*)::int AS n FROM agent_routines WHERE user_id = $1", [userId]);
    return res.rows[0].n;
  }
  async countDaily(userId: string) {
    if (!UUID_RE.test(userId)) return 0;
    const res = await this.pool.query("SELECT COUNT(*)::int AS n FROM agent_routines WHERE user_id = $1 AND trigger_kind = 'first_online_daily'", [userId]);
    return res.rows[0].n;
  }
  async create(userId: string, i: RoutineInput) {
    await this.ensureTestUser(userId);
    const res = await this.pool.query(
      `INSERT INTO agent_routines (user_id, name, cron, timezone, task, enabled, trigger_kind, topic) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLS}`,
      [userId, i.name, i.cron, i.timezone, i.task, i.enabled, i.trigger, i.topic]
    );
    return row(res.rows[0]);
  }
  async update(userId: string, id: string, p: Partial<RoutineInput>) {
    if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return null;
    const sets: string[] = [];
    const params: unknown[] = [id, userId];
    for (const k of ["name", "cron", "timezone", "task", "enabled", "topic"] as const) {
      if (p[k] !== undefined) sets.push(`${k} = $${params.push(p[k])}`);
    }
    const sql = sets.length
      ? `UPDATE agent_routines SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING ${COLS}`
      : `SELECT ${COLS} FROM agent_routines WHERE id = $1 AND user_id = $2`;
    const res = await this.pool.query(sql, params);
    return res.rows[0] ? row(res.rows[0]) : null;
  }
  async remove(userId: string, id: string) {
    if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return false;
    const res = await this.pool.query("DELETE FROM agent_routines WHERE id = $1 AND user_id = $2", [id, userId]);
    return (res.rowCount ?? 0) > 0;
  }
  async addRun(userId: string, routineId: string, status: RoutineRun["status"], detail: string | null) {
    if (!UUID_RE.test(userId) || !UUID_RE.test(routineId)) return null;
    const res = await this.pool.query(
      `INSERT INTO agent_routine_runs (routine_id, user_id, status, detail)
       SELECT id, user_id, $3, $4 FROM agent_routines WHERE id = $1 AND user_id = $2
       RETURNING id, routine_id, status, detail, ran_at`,
      [routineId, userId, status, detail]
    );
    return res.rows[0] ? runRow(res.rows[0]) : null;
  }
  async runs(userId: string, routineId: string, limit: number) {
    if (!UUID_RE.test(userId) || !UUID_RE.test(routineId)) return [];
    const res = await this.pool.query(
      "SELECT id, routine_id, status, detail, ran_at FROM agent_routine_runs WHERE user_id = $1 AND routine_id = $2 ORDER BY ran_at DESC LIMIT $3",
      [userId, routineId, limit]
    );
    return res.rows.map(runRow);
  }
}

export function createDefaultRoutineStore(env: NodeJS.ProcessEnv = process.env): RoutineStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgRoutineStore(pool) : new MemoryRoutineStore();
}

export const sharedRoutineStore: RoutineStore = createDefaultRoutineStore();
