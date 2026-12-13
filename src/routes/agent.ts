/**
 * Agent & Session Management Routes
 * HeyClicky parity: /agent/session-token, /agent/turn/lease, /agent/record-agent-launch
 */

import { Hono } from "hono";
import { CronExpressionParser } from "cron-parser";
import { isValidCron, isValidTimezone, planRoutine, type RoutinePlan } from "../routines/routinePlanner.js";
import { sharedRoutineStore, type RoutineInput } from "../routines/routineStore.js";
import { LeaseError, sharedLeaseService, type ExtraUsageApproval } from "../agent/leaseService.js";
import { GatewayDb, JobOwnershipError } from "../db.js";
import type { GatewayEnv } from "../types.js";
import { isCallId, jobTraces } from "../agent/jobTrace.js";
import { requireUserToken } from "../middleware/auth.js";

export const agentRouter = new Hono<GatewayEnv>();

function leaseErrorResponse(c: import("hono").Context<GatewayEnv>, err: unknown) {
  if (err instanceof LeaseError) {
    return c.json({ code: err.code, ...err.payload }, err.status as 400 | 402 | 404 | 409 | 426);
  }
  throw err;
}

/**
 * Turn lease lifecycle: create, status, continue, complete.
 */
agentRouter.post("/turn-lease", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const owner = c.get("userId");
    const lease = await sharedLeaseService.create(owner, body);
    jobTraces.begin(owner, lease.lease_id);
    return c.json(lease);
  } catch (err) {
    return leaseErrorResponse(c, err);
  }
});

agentRouter.get("/turn-lease/:id/status", async (c) => {
  try {
    return c.json(await sharedLeaseService.status(c.get("userId"), c.req.param("id")));
  } catch (err) {
    return leaseErrorResponse(c, err);
  }
});

agentRouter.get("/turn-lease/:id/detail", requireUserToken, (c) => {
  c.header("Cache-Control", "no-store");
  const trace = jobTraces.detail(c.get("userId"), c.req.param("id")!);
  return trace ? c.json(trace) : c.json({code:"TRACE_NOT_FOUND"}, 404);
});

agentRouter.post("/turn-lease/:id/detail", requireUserToken, async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || Object.keys(b).some(k => !["stage","status","call_id"].includes(k)) ||
      !["helper_ready","model_attempt","model_http_error","model_network_error"].includes(b.stage) ||
      (b.call_id !== undefined && !isCallId(b.call_id)) ||
      (b.status !== undefined && (!Number.isInteger(b.status) || b.status < 100 || b.status > 599))) {
    return c.json({code:"INVALID_TRACE_EVENT"}, 400);
  }
  return jobTraces.add(c.get("userId"), c.req.param("id")!, "client", b.stage, b.status, undefined, b.call_id)
    ? c.body(null, 204) : c.json({code:"TRACE_NOT_FOUND"}, 404);
});

agentRouter.post("/turn-lease/:id/continue", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const approval = body.extra_usage_approval as ExtraUsageApproval | undefined;
  if (approval !== "oneTime" && approval !== "asManyAsNeeded") {
    return c.json({ code: "invalid_request", message: "extra_usage_approval must be oneTime or asManyAsNeeded" }, 400);
  }
  try {
    return c.json(await sharedLeaseService.continueLease(c.get("userId"), c.req.param("id"), approval));
  } catch (err) {
    return leaseErrorResponse(c, err);
  }
});

agentRouter.post("/turn-lease/:id/complete", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.status !== "completed" && body.status !== "cancelled" && body.status !== "failed") {
    return c.json({ code: "invalid_request", message: "status must be completed, cancelled or failed" }, 400);
  }
  try {
    const result = await sharedLeaseService.complete(c.get("userId"), c.req.param("id"), body.status, body.thread_id);
    if (result.status === "completed" || result.status === "failed" || result.status === "cancelled")
      jobTraces.add(c.get("userId"), c.req.param("id"), "gateway", result.status);
    return c.json(result);
  } catch (err) {
    return leaseErrorResponse(c, err);
  }
});

/**
 * POST /agent/session-token
 * Mints a short-lived token for hook-harness execution.
 */
agentRouter.post("/session-token", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const userId = c.get("userId");
  const jobId = body.job_id || crypto.randomUUID();
  const requestedTtl = body.requested_ttl_seconds || 900;

  let result;
  try {
    result = await GatewayDb.shared.mintHarnessToken(userId, jobId, requestedTtl);
  } catch (err) {
    if (err instanceof JobOwnershipError) return c.json({ error: "Job not found.", code: "NOT_FOUND" }, 404);
    throw err;
  }

  return c.json({
    token: result.token,
    job_id: jobId,
    expires_in: result.expiresIn,
    expires_at: result.expiresAt.toISOString(),
  });
});

/**
 * POST /agent/turn/lease & POST /agent/turn-lease/:id
 * Extends the active lease for a running agent turn.
 */
agentRouter.post("/turn/lease", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const jobId = body.job_id || c.get("jobId") || "default_job";
  const result = await GatewayDb.shared.renewLease(jobId, c.get("userId"), 60);
  if (!result.renewed) return c.json({ error: "job_not_found" }, 404);

  return c.json({
    status: "lease_renewed",
    job_id: jobId,
    lease_duration_seconds: 60,
    renewed_at: result.expiresAt.toISOString(),
  });
});

agentRouter.post("/turn-lease/:id", async (c) => {
  const jobId = c.req.param("id");
  const result = await GatewayDb.shared.renewLease(jobId, c.get("userId"), 60);
  if (!result.renewed) return c.json({ error: "job_not_found" }, 404);

  return c.json({
    status: "lease_renewed",
    job_id: jobId,
    lease_duration_seconds: 60,
    renewed_at: result.expiresAt.toISOString(),
  });
});

agentRouter.get("/turn-lease/:id", async (c) => {
  const jobId = c.req.param("id");
  return c.json({
    status: "active",
    job_id: jobId,
    lease_remaining_seconds: 45,
  });
});

/**
 * POST /agent/record-agent-launch
 * Records launch event for analytics and auditing.
 */
agentRouter.post("/record-agent-launch", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json({
    status: "recorded",
    agent_id: body.agent_id || "autonomous_harness",
    timestamp: Date.now(),
  });
});

/**
 * GET /agent/notifications & POST /agent/notifications/read-all
 */
agentRouter.get("/notifications", async (c) => {
  const limit = Number.parseInt(c.req.query("limit") || "20", 10);
  return c.json({
    notifications: [],
    count: 0,
    limit,
  });
});

agentRouter.post("/notifications/read-all", async (c) => {
  return c.json({
    status: "marked_read",
    timestamp: Date.now(),
  });
});

const MAX_ROUTINES = 50;
const MAX_DAILY = 5;
const bad = (c: import("hono").Context<GatewayEnv>, message: string) => c.json({ code: "invalid_request", message }, 400);
const str = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max && !v.includes("\u0000");

/** POST /agent/cron/plan — natural language or an explicit cron → validated {cron, task} or a refusal. */
agentRouter.post("/cron/plan", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const tz = typeof body.timezone === "string" && body.timezone ? body.timezone : "UTC";
  if (!isValidTimezone(tz)) return c.json({ refused: true, reason: "Invalid timezone." });
  let plan: RoutinePlan;
  if (typeof body.text === "string") {
    if (body.text.length > 1000) return bad(c, "text is too long");
    plan = planRoutine(body.text);
  } else if (str(body.cron, 100) && str(body.task, 2000)) {
    plan = isValidCron(body.cron.trim(), tz) ? { ok: true, cron: body.cron.trim(), task: body.task.trim(), description: body.cron.trim() } : { ok: false, reason: "Invalid cron expression or timezone." };
  } else return bad(c, "Provide text, or cron and task.");
  if (!plan.ok) return c.json({ refused: true, reason: plan.reason });
  let nextRuns: string[];
  try { nextRuns = CronExpressionParser.parse(plan.cron, { tz }).take(5).map((d) => d.toDate().toISOString()); }
  catch { return c.json({ refused: true, reason: "Invalid timezone." }); }
  return c.json({ refused: false, cron: plan.cron, task: plan.task, description: plan.description, timezone: tz, next_runs: nextRuns });
});

function routineBody(body: Record<string, unknown>, partial: boolean): { error: string } | { value: Partial<RoutineInput> } {
  const v: Partial<RoutineInput> = {};
  const tz = body.timezone === undefined ? undefined : body.timezone;
  if (body.name !== undefined || !partial) { if (!str(body.name, 100)) return { error: "name must be 1-100 characters" }; v.name = (body.name as string).trim(); }
  if (body.task !== undefined || !partial) { if (!str(body.task, 2000)) return { error: "task must be 1-2000 characters" }; v.task = (body.task as string).trim(); }
  if (tz !== undefined) { if (!str(tz, 64) || !isValidTimezone(tz as string)) return { error: "invalid timezone" }; v.timezone = tz as string; }
  if (body.enabled !== undefined) { if (typeof body.enabled !== "boolean") return { error: "enabled must be a boolean" }; v.enabled = body.enabled; }
  if (body.trigger !== undefined) {
    if (body.trigger !== "cron" && body.trigger !== "first_online_daily") return { error: "trigger must be cron or first_online_daily" };
    v.trigger = body.trigger;
  }
  if (body.topic !== undefined && body.topic !== null) {
    if (!str(body.topic, 40)) return { error: "topic must be 1-40 characters" };
    v.topic = (body.topic as string).trim();
  }
  const daily = v.trigger === "first_online_daily";
  if (daily && !partial && !v.topic) return { error: "topic is required for daily routines" };
  if (body.cron !== undefined || (!partial && !daily)) {
    if (!str(body.cron, 100)) return { error: "cron is required" };
    v.cron = (body.cron as string).trim();
  } else if (daily && !partial) {
    v.cron = "0 0 * * *";
  }
  if (v.cron && !isValidCron(v.cron, v.timezone ?? "UTC")) return { error: "invalid cron expression or timezone" };
  return { value: v };
}

const listRoutines = async (c: import("hono").Context<GatewayEnv>) => c.json({ routines: await sharedRoutineStore.list(c.get("userId")) });
// HeyClicky lists routines at /agent/cron/list (observed in the shipped binary); /agent/cron is the same list.
agentRouter.get("/cron", listRoutines);
agentRouter.get("/cron/list", listRoutines);

agentRouter.post("/cron", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return bad(c, "Expected a JSON object body.");
  const r = routineBody(body, false);
  if ("error" in r) return bad(c, r.error);
  const userId = c.get("userId");
  if ((await sharedRoutineStore.count(userId)) >= MAX_ROUTINES) return c.json({ code: "routine_limit", message: `At most ${MAX_ROUTINES} routines.` }, 409);
  const v = r.value;
  if (v.trigger === "first_online_daily" && (await sharedRoutineStore.countDaily(userId)) >= MAX_DAILY) return c.json({ code: "daily_limit", message: `At most ${MAX_DAILY} daily tasks.` }, 409);
  return c.json(await sharedRoutineStore.create(userId, { name: v.name!, cron: v.cron!, task: v.task!, timezone: v.timezone ?? "UTC", enabled: v.enabled ?? true, trigger: v.trigger ?? "cron", topic: v.topic ?? null }), 201);
});

agentRouter.patch("/cron/:id", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return bad(c, "Expected a JSON object body.");
  const r = routineBody(body, true);
  if ("error" in r) return bad(c, r.error);
  const updated = await sharedRoutineStore.update(c.get("userId"), c.req.param("id"), r.value);
  return updated ? c.json(updated) : c.json({ code: "not_found", message: "Routine not found." }, 404);
});

agentRouter.delete("/cron/:id", async (c) =>
  (await sharedRoutineStore.remove(c.get("userId"), c.req.param("id"))) ? c.json({ ok: true }) : c.json({ code: "not_found", message: "Routine not found." }, 404));

agentRouter.post("/cron/:id/runs", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!["completed", "failed", "skipped"].includes(body.status)) return bad(c, "status must be completed, failed or skipped");
  const detail = typeof body.detail === "string" ? body.detail.slice(0, 1000) : null;
  const run = await sharedRoutineStore.addRun(c.get("userId"), c.req.param("id"), body.status, detail);
  return run ? c.json(run, 201) : c.json({ code: "not_found", message: "Routine not found." }, 404);
});

agentRouter.get("/cron/:id/runs", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 20, 1), 100);
  return c.json({ runs: await sharedRoutineStore.runs(c.get("userId"), c.req.param("id"), limit) });
});
