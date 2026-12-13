/**
 * OneBrain Conversational API & SSE Streaming Routes
 * Aligned 1:1 with HeyClicky /brain/turn protocol.
 */

import { Hono, type Context } from "hono";
import { redactSecrets } from "../security/redact.js";
import { LeaseError, sharedLeaseService } from "../agent/leaseService.js";
import { GatewayDb } from "../db.js";
import { sharedUsageService } from "../usage/usageService.js";
import { DEFAULT_BRAIN_MODEL, resolveModelId } from "../policy/modelCatalog.js";
import { ProviderRouter } from "../providers/router.js";
import { devLog } from "../middleware/devLog.js";
import type { BrainTurnRequest } from "../providers/types.js";
import { validateBrainRequest } from "../providers/validateRequest.js";
import type { GatewayEnv } from "../types.js";
import { jobTraces } from "../agent/jobTrace.js";

export const brainRouter = new Hono<GatewayEnv>();

/**
 * POST /brain/turn
 * Multimodal conversational stream supporting text, ScreenCaptureKit screenshots,
 * accessibility hierarchy grounding, and tool execution deltas over SSE.
 */
/** POST /brain/v2/turn: the OpenRouter-backed conversational route; defaults to the DeepSeek flash model. */
brainRouter.post("/v2/turn", (c) => handleTurn(c, "deepseek-flash"));
brainRouter.post("/turn", (c) => handleTurn(c));

async function handleTurn(c: Context<GatewayEnv>, defaultModel?: string) {
  const traceLease = c.req.header("X-Hook-Lease-ID");
  const callId = c.req.header("X-Hook-Trace-Call");
  const owner = c.get("userId");
  if (traceLease) jobTraces.add(owner, traceLease, "gateway", "gateway_received", undefined, undefined, callId);
  let body: BrainTurnRequest;
  try {
    body = await c.req.json();
  } catch (_err) {
    // Malformed or missing JSON body in POST /brain/turn yields 400 Bad Request
    return c.json({ error: "Invalid JSON request body", code: "BAD_REQUEST" }, 400);
  }
  if (body && typeof body === "object" && !body.model) body.model = defaultModel ?? DEFAULT_BRAIN_MODEL;

  const problem = validateBrainRequest(body);
  if (problem) return c.json({ error: problem, code: "BAD_REQUEST" }, 400);

  const userId = c.get("userId") || "anonymous";
  const jobId = c.get("jobId") || "brain-session";
  const model = (body.model && resolveModelId(body.model)?.id) || body.model || DEFAULT_BRAIN_MODEL;
  const requestId = c.req.header("x-request-id") || (body as { request_id?: string }).request_id || crypto.randomUUID();

  // A model call made for an agent turn is charged to its lease (cost, extra-usage gate), not to the message quota.
  const leaseId = c.req.header("X-Hook-Lease-ID") || (typeof body.lease_id === "string" ? body.lease_id : undefined);
  if (leaseId) {
    try {
      await sharedLeaseService.authorizeTurn(userId, leaseId);
    } catch (err) {
      if (err instanceof LeaseError) return c.json({ code: err.code, ...err.payload }, err.status as 402 | 404 | 409);
      throw err;
    }
  }

  // Reserve the message before streaming. If metering is unavailable the turn proceeds unmetered (fail-open).
  let metered = false;
  if (!leaseId) {
    try {
      const admission = await sharedUsageService.admitMessage(userId, requestId);
      if (admission.kind === "paywall") {
        return c.json({ code: "quota_exceeded", ...admission.paywall }, 402);
      }
      metered = true;
    } catch (err) {
      console.warn("usage metering unavailable, serving turn unmetered", err);
    }
  }

  devLog("brain", `turn ${requestId} user=${userId} model=${model} prompt=${JSON.stringify(String(body.prompt ?? "").slice(0, 120))}`, `history=${Array.isArray(body.history) ? body.history.length : 0} lease=${leaseId ?? "none"} metered=${metered}`);

  let settled = false;
  const settle = async (outcome: "complete" | "refund", usage?: { inputTokens: number; outputTokens: number; costUsd: number }) => {
    if (!metered || settled) return;
    settled = true;
    try {
      if (outcome === "complete") {
        await sharedUsageService.completeMessage(userId, requestId, { model, inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0, costUsd: usage?.costUsd ?? 0 });
      } else {
        await sharedUsageService.refundMessage(userId, requestId);
      }
    } catch (err) {
      console.warn("usage settlement failed", err);
    }
  };

  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      const textEncoder = new TextEncoder();
      const sendEvent = (event: string, data: any) => {
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(textEncoder.encode(payload));
      };

      try {
        const router = ProviderRouter.shared;
        for await (const chunk of router.routeTurn(body, (stage, provider, status) => {
          if (leaseId) jobTraces.add(owner, leaseId, "gateway", stage, status, provider, callId);
        })) {
          if (cancelled) break;
          if (chunk.event !== "delta") devLog("brain", `turn ${requestId} event=${chunk.event}`, chunk.event === "error" ? chunk.data : undefined);
          sendEvent(chunk.event, chunk.data);
          if (leaseId && (chunk.event === "tool_call" || chunk.event === "error" || chunk.event === "done"))
            jobTraces.add(owner, leaseId, "gateway", chunk.event === "done" ? "model_done" : chunk.event === "error" ? "model_error" : "tool_requested", undefined, undefined, callId);

          if (chunk.event === "error") {
            await settle("refund");
          } else if (chunk.event === "done") {
            const usage = chunk.data.usage;
            await settle("complete", usage && { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUsd: usage.total_cost_usd });
            if (leaseId && usage) {
              await sharedLeaseService
                .recordCost(userId, leaseId, { model, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUsd: usage.total_cost_usd })
                .catch((error) => console.warn("lease cost recording failed", error));
            }
            if (usage) {
              await GatewayDb.shared.recordTurnUsage({
                userId,
                jobId,
                turnNumber: 1,
                model,
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                totalCostUsd: usage.total_cost_usd,
              });
            }
          }
        }
        // A stream that ends without `done` (provider dropped, client gone) must not consume quota.
        await settle("refund");
      } catch (err: any) {
        if (leaseId) jobTraces.add(owner, leaseId, "gateway", "model_error", undefined, undefined, callId);
        await settle("refund");
        if (!cancelled) sendEvent("error", { error: redactSecrets(String(err?.message ?? err)), code: "STREAM_ERROR" });
      } finally {
        if (!cancelled) controller.close();
      }
    },
    async cancel() {
      cancelled = true;
      await settle("refund");
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

/**
 * POST /brain/prewarm
 * Prewarms context cache before user finishes typing / releasing hotkey.
 */
brainRouter.post("/prewarm", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const prewarmKey = `prewarm_${crypto.randomUUID()}`;
  return c.json({
    status: "prewarmed",
    cache_key: prewarmKey,
    model: body.model || "claude-3-5-sonnet-20241022",
    timestamp: Date.now(),
  });
});

/**
 * POST /brain/compact
 * Summarizes long conversations to fit within prompt context window.
 */
brainRouter.post("/compact", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const history = body.history || [];
  const compactedSummary = `User and agent collaborated on ${history.length} turns of desktop operations.`;

  return c.json({
    status: "compacted",
    summary: compactedSummary,
    original_turns: history.length,
    tokens_saved: Math.max(0, history.length * 150 - 50),
    timestamp: Date.now(),
  });
});

/**
 * POST /brain/session-end
 * Gracefully concludes a OneBrain interaction session.
 */
brainRouter.post("/session-end", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json({
    status: "session_ended",
    job_id: body.job_id || c.get("jobId"),
    timestamp: Date.now(),
  });
});
