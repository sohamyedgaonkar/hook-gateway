/**
 * OpenAI-compatible proxy for the bundled Codex agent harness: /agent/openai/v1.
 * The harness is pointed here instead of at OpenAI, so the provider key stays in the gateway and every model call
 * is checked against the caller's tier policy and charged to the agent turn lease. Only `responses` and `models`
 * are served; the upstream URL and credential are fixed server-side.
 */

import { Hono } from "hono";
import { tierSource } from "../billing/tiers.js";
import type { Tier } from "../billing/plans.js";
import { config } from "../config.js";
import { LeaseError, sharedLeaseService } from "../agent/leaseService.js";
import { geminiConfigured, serveGeminiResponses } from "../agent/geminiResponses.js";
import { MODEL_CATALOG } from "../policy/modelCatalog.js";
import { policyStore, type AgentModel } from "../policy/runtimePolicy.js";
import { calculateTurnCostUsd } from "../pricing/modelPricing.js";
import { redactSecrets } from "../security/redact.js";
import type { GatewayEnv } from "../types.js";

export const openaiProxyRouter = new Hono<GatewayEnv>();

const PROXY_ALIASES = (Object.keys(MODEL_CATALOG) as AgentModel[]).filter((alias) => ["openai", "gemini"].includes(MODEL_CATALOG[alias].provider ?? ""));

async function tierOf(userId: string): Promise<Tier> {
  try {
    return await tierSource.resolve(userId);
  } catch (error) {
    console.warn("tier lookup failed for the OpenAI proxy, using free", error);
    return "free";
  }
}

function allowedAliases(tier: Tier): AgentModel[] {
  const allowed = policyStore.get().tiers[tier].models.allowed;
  return PROXY_ALIASES.filter((alias) => allowed.includes(alias));
}

openaiProxyRouter.get("/models", async (c) => {
  const tier = await tierOf(c.get("userId"));
  const data = allowedAliases(tier).map((alias) => ({ id: MODEL_CATALOG[alias].id, object: "model", owned_by: MODEL_CATALOG[alias].provider }));
  return c.json({ object: "list", data });
});

openaiProxyRouter.post("/responses", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || typeof body.model !== "string") {
    return c.json({ error: { message: "A JSON body with a model is required.", type: "invalid_request_error" } }, 400);
  }

  const tier = await tierOf(userId);
  const alias = allowedAliases(tier).find((candidate) => MODEL_CATALOG[candidate].id === body.model);
  if (!alias) {
    return c.json({ error: { message: `The model ${body.model} is not available on your plan.`, type: "invalid_request_error", code: "model_not_allowed" } }, 403);
  }

  const leaseId = c.req.header("X-Hook-Lease-ID");
  if (!leaseId) return c.json({ code: "agent_turn_lease_required", message: "Model calls need an agent turn lease." }, 402);
  try {
    await sharedLeaseService.authorizeTurn(userId, leaseId);
  } catch (err) {
    if (err instanceof LeaseError) return c.json({ code: err.code, ...err.payload }, err.status as 402 | 404 | 409);
    throw err;
  }

  const model = body.model;
  const streaming = body.stream === true;
  const tierName = body.service_tier === "ultrafast" ? "ultrafast" : body.service_tier === "priority" ? "fast" : undefined;
  const record = async (usage: { input_tokens?: number; output_tokens?: number } | undefined) => {
    if (!usage) return;
    const inputTokens = usage.input_tokens ?? 0;
    const outputTokens = usage.output_tokens ?? 0;
    await sharedLeaseService
      .recordCost(userId, leaseId, { model, inputTokens, outputTokens, costUsd: calculateTurnCostUsd(model, { inputTokens, outputTokens }, tierName) })
      .catch((error) => console.warn("lease cost recording failed", error));
  };

  if (config.mockUpstream) {
    const usage = { input_tokens: 80, output_tokens: 25 };
    await record(usage);
    const completed = { type: "response.completed", response: { id: "resp_mock", model, status: "completed", usage } };
    if (!streaming) return c.json(completed.response);
    return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  }

  if (MODEL_CATALOG[alias].provider === "gemini") {
    if (!geminiConfigured()) return c.json({ error: { message: "No Gemini credential is configured on the gateway.", type: "server_error" } }, 503);
    return serveGeminiResponses(body, record);
  }

  if (!config.providers.openai.apiKey) return c.json({ error: { message: "No OpenAI credential is configured on the gateway.", type: "server_error" } }, 503);

  let upstream: Response;
  try {
    upstream = await fetch(`${config.providers.openai.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.providers.openai.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
    });
  } catch (err) {
    return c.json({ error: { message: redactSecrets(String((err as Error)?.message ?? err)), type: "server_error" } }, 502);
  }

  const headers = new Headers({ "Content-Type": upstream.headers.get("content-type") ?? "application/json", "Cache-Control": "no-cache, no-transform" });
  if (!upstream.ok || !upstream.body) return new Response(upstream.body, { status: upstream.status, headers });

  if (!streaming) {
    const text = await upstream.text();
    try {
      await record(JSON.parse(text)?.usage);
    } catch {
      // An unreadable body is still returned to the caller; its cost is simply not recorded.
    }
    return new Response(text, { status: upstream.status, headers });
  }

  // Pass the stream through untouched while watching for the final usage event.
  const decoder = new TextDecoder();
  let pending = "";
  let usage: { input_tokens?: number; output_tokens?: number } | undefined;
  const scan = (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:") || !line.includes("response.completed")) continue;
      try {
        usage = JSON.parse(line.slice(5))?.response?.usage ?? usage;
      } catch {
        // Not the event we are looking for.
      }
    }
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      scan(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    async flush() {
      scan("\n");
      await record(usage);
    },
  });
  return new Response(upstream.body.pipeThrough(transform), { status: upstream.status, headers });
});

openaiProxyRouter.all("*", (c) => c.json({ error: { message: "This endpoint is not served by the gateway.", type: "invalid_request_error" } }, 404));
