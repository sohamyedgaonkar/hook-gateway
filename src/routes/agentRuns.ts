import { Hono } from "hono";
import type { Context } from "hono";
import { sharedAgentRunStore, type AgentRun, type AgentRunArtifact, type AgentRunHeadline, type AgentRunInput, type AgentRunStatus, type AgentRunStep, type AgentRunStore } from "../agentRuns/agentRunStore.js";
import type { GatewayEnv } from "../types.js";

/** Swappable in tests. */
export const agentRunDeps = { store: sharedAgentRunStore as AgentRunStore };

export const agentRunsRouter = new Hono<GatewayEnv>();

const MAX_ID = 128;
const MAX_TASK = 20000;
const MAX_RESULT = 100000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HEADLINES = 8;
const MAX_STEPS = 200;
const MAX_ARTIFACTS = 50;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 100;
const STATUSES: readonly AgentRunStatus[] = ["running", "completed", "failed", "cancelled"];

const invalid = (c: Context, message: string) => c.json({ code: "invalid_request", message }, 400);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clean = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\u0000") ? v : null);
const optString = (v: unknown, max: number): string | null | undefined =>
  v === undefined || v === null ? null : clean(v, max) ?? undefined;
const parseDate = (v: unknown): Date | null => {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

function parseSteps(v: unknown): AgentRunStep[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_STEPS) return null;
  const out: AgentRunStep[] = [];
  for (const s of v) {
    if (!isObject(s)) return null;
    const tool = clean(s.tool, MAX_ID);
    if (!tool || typeof s.summary !== "string" || s.summary.length > 2000) return null;
    out.push({ tool, ok: typeof s.ok === "boolean" ? s.ok : null, summary: s.summary, at: typeof s.at === "string" ? s.at.slice(0, 40) : "" });
  }
  return out;
}

function parseArtifacts(v: unknown): AgentRunArtifact[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_ARTIFACTS) return null;
  const out: AgentRunArtifact[] = [];
  for (const a of v) {
    if (!isObject(a) || (a.kind !== "image" && a.kind !== "file" && a.kind !== "link")) return null;
    const value = clean(a.value, 2000);
    if (!value) return null;
    out.push({ kind: a.kind, value, title: clean(a.title, 300) });
  }
  return out;
}

function parseHeadlines(v: unknown): AgentRunHeadline[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_HEADLINES) return null;
  const out: AgentRunHeadline[] = [];
  for (const h of v) {
    if (!isObject(h)) return null;
    const title = clean(h.title, 200);
    if (!title) return null;
    const summary = h.summary === undefined || h.summary === null ? "" : typeof h.summary === "string" && h.summary.length <= 500 && !h.summary.includes("\u0000") ? h.summary : null;
    if (summary === null) return null;
    let url: string | null = null;
    if (h.url !== undefined && h.url !== null) {
      const u = clean(h.url, 2000);
      if (!u || !/^https?:\/\//i.test(u)) return null;
      url = u;
    }
    out.push({ title, summary, url });
  }
  return out;
}

const toWire = (r: AgentRun) => ({
  run_id: r.runId,
  thread_id: r.threadId,
  task: r.task,
  source: r.source,
  status: r.status,
  result_text: r.resultText,
  error: r.error,
  steps: r.steps,
  artifacts: r.artifacts,
  started_at: r.startedAt.toISOString(),
  ended_at: r.endedAt ? r.endedAt.toISOString() : null,
  duration_ms: r.durationMs,
  updated_at: r.updatedAt.toISOString(),
  routine_id: r.routineId,
  day_key: r.dayKey,
  headlines: r.headlines,
});

agentRunsRouter.put("/:id", async (c) => {
  const runId = c.req.param("id");
  if (!clean(runId, MAX_ID)) return invalid(c, `run id must be 1-${MAX_ID} characters.`);
  const body = await c.req.json().catch(() => null);
  if (!isObject(body)) return invalid(c, "Expected a JSON object body.");

  const task = clean(body.task, MAX_TASK);
  if (!task) return invalid(c, `task must be 1-${MAX_TASK} characters.`);
  if (typeof body.status !== "string" || !STATUSES.includes(body.status as AgentRunStatus)) return invalid(c, "status must be running, completed, failed or cancelled.");
  const startedAt = parseDate(body.started_at);
  if (!startedAt) return invalid(c, "started_at must be an ISO date.");
  const endedAt = body.ended_at === undefined || body.ended_at === null ? null : parseDate(body.ended_at);
  if (body.ended_at != null && !endedAt) return invalid(c, "ended_at must be an ISO date.");
  const resultText = optString(body.result_text, MAX_RESULT);
  const error = optString(body.error, 2000);
  const threadId = optString(body.thread_id, MAX_ID);
  const source = optString(body.source, 32) ?? "text";
  if (resultText === undefined || error === undefined || threadId === undefined) return invalid(c, "result_text, error or thread_id is invalid.");
  const steps = parseSteps(body.steps);
  if (!steps) return invalid(c, `steps must be an array of at most ${MAX_STEPS} {tool, ok, summary, at} objects.`);
  const artifacts = parseArtifacts(body.artifacts);
  if (!artifacts) return invalid(c, `artifacts must be an array of at most ${MAX_ARTIFACTS} {kind, value, title} objects.`);
  const durationMs = typeof body.duration_ms === "number" && Number.isFinite(body.duration_ms) && body.duration_ms >= 0 ? Math.round(body.duration_ms) : null;

  const routineId = body.routine_id === undefined || body.routine_id === null ? null : typeof body.routine_id === "string" && UUID_RE.test(body.routine_id) ? body.routine_id : undefined;
  if (routineId === undefined) return invalid(c, "routine_id must be a UUID.");
  const dayKey = body.day_key === undefined || body.day_key === null ? null : typeof body.day_key === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.day_key) ? body.day_key : undefined;
  if (dayKey === undefined) return invalid(c, "day_key must be YYYY-MM-DD.");
  const headlines = parseHeadlines(body.headlines);
  if (!headlines) return invalid(c, `headlines must be at most ${MAX_HEADLINES} {title, summary, url?} objects with http(s) links.`);

  const input: AgentRunInput = {
    runId, threadId, task, source, status: body.status as AgentRunStatus, resultText, error, steps, artifacts, startedAt, endedAt, durationMs,
    routineId, dayKey, headlines,
  };
  const run = await agentRunDeps.store.upsert(c.get("userId"), input, new Date());
  return c.json(toWire(run));
});

agentRunsRouter.get("/", async (c) => {
  const limitParam = c.req.query("limit");
  let limit = DEFAULT_PAGE;
  if (limitParam !== undefined) {
    if (!/^\d+$/.test(limitParam) || Number(limitParam) < 1) return invalid(c, "limit must be a positive integer.");
    limit = Math.min(Number(limitParam), MAX_PAGE);
  }
  const beforeParam = c.req.query("before");
  const before = beforeParam === undefined ? undefined : parseDate(beforeParam) ?? undefined;
  if (beforeParam !== undefined && !before) return invalid(c, "before must be an ISO date.");
  const routineParam = c.req.query("routine_id");
  if (routineParam !== undefined && !UUID_RE.test(routineParam)) return invalid(c, "routine_id must be a UUID.");
  const page = await agentRunDeps.store.list(c.get("userId"), limit, before, routineParam);
  const last = page.runs[page.runs.length - 1];
  return c.json({ runs: page.runs.map(toWire), next_before: page.hasMore && last ? last.startedAt.toISOString() : null });
});

agentRunsRouter.get("/:id", async (c) => {
  const run = await agentRunDeps.store.get(c.get("userId"), c.req.param("id"));
  if (!run) return c.json({ code: "not_found", message: "No such agent run." }, 404);
  return c.json(toWire(run));
});
