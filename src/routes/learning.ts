import crypto from "node:crypto";
import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { getCreation, listCreations, putCreation } from "../skills/store.js";
import { syncUserMemoryMarkdown } from "./memory.js";
import {
  emptyProfileData,
  sharedLearningStore,
  type LearningSignal,
  type LearningSignalKind,
  type PortfolioSource,
  type PortfolioSourceKind,
  type UserProfileData,
} from "../learning/learningStore.js";
import { mergeProfileData, reconcileUserLearning, renderProfileMarkdown, scheduleUserReconcile } from "../learning/distiller.js";
import { enrichUserPortfolio } from "../learning/portfolioEnricher.js";

const VALID_SIGNAL_KINDS = new Set<LearningSignalKind>(["interaction", "activity", "portfolio", "web_enrichment"]);
const VALID_PORTFOLIO_KINDS = new Set<PortfolioSourceKind>(["url", "local_folder", "connector", "web_query"]);

export const learningRouter = new Hono<GatewayEnv>();

/** Batch-ingest observations from the desktop daemon and schedule background distillation when pending signals grow. */
learningRouter.post("/signals", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => null)) as { signals?: unknown[]; reconcile?: boolean } | null;
  if (!body || !Array.isArray(body.signals)) {
    return c.json({ error: "invalid_request", message: "signals array required" }, 400);
  }
  const now = Date.now();
  const normalized: LearningSignal[] = [];
  for (const raw of body.signals.slice(0, 50)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const kind = typeof item.kind === "string" && VALID_SIGNAL_KINDS.has(item.kind as LearningSignalKind)
      ? (item.kind as LearningSignalKind)
      : "activity";
    const summary = typeof item.summary === "string" ? item.summary.trim().slice(0, 600) : "";
    if (!summary) continue;
    normalized.push({
      id: typeof item.id === "string" && /^[0-9a-f-]{36}$/i.test(item.id) ? item.id : crypto.randomUUID(),
      kind,
      summary,
      appBundleId: typeof item.app_bundle_id === "string" ? item.app_bundle_id.trim().slice(0, 120) : null,
      domain: typeof item.domain === "string" ? item.domain.trim().toLowerCase().slice(0, 120) : null,
      entities: item.entities && typeof item.entities === "object" && !Array.isArray(item.entities)
        ? (item.entities as Record<string, unknown>)
        : {},
      inferred: false,
      createdAt: typeof item.created_at === "number" && Number.isFinite(item.created_at) ? item.created_at : now,
    });
  }
  const accepted = await sharedLearningStore.addSignals(userId, normalized);
  const pending = await sharedLearningStore.listPendingSignals(userId, 50);
  const triggered = Boolean(body.reconcile) || pending.length >= 5;
  if (body.reconcile) {
    const res = await reconcileUserLearning(userId);
    return c.json({ accepted, pending: 0, reconciled: true, learned_count: res.learnedSkills.length, profile_version: res.profile.version });
  }
  if (triggered) scheduleUserReconcile(userId);
  return c.json({ accepted, pending: pending.length, scheduled: triggered });
});

/** Trigger background distillation/reconciliation immediately. */
learningRouter.post("/reconcile", async (c) => {
  const userId = c.get("userId");
  const res = await reconcileUserLearning(userId);
  return c.json({
    ok: true,
    processed_signals: res.processedSignals,
    learned_count: res.learnedSkills.length,
    profile: res.profile,
  });
});

/** Read the user's continuously synced profile. */
learningRouter.get("/profile", async (c) => {
  const userId = c.get("userId");
  const profile = await sharedLearningStore.getProfile(userId);
  if (!profile) {
    const empty = emptyProfileData();
    return c.json({ profile_json: empty, profile_markdown: "", version: 0, updated_at: null });
  }
  return c.json({
    profile_json: profile.profileJson,
    profile_markdown: profile.profileMarkdown,
    version: profile.version,
    updated_at: profile.updatedAt,
  });
});

/** User edits their synced profile directly; mirrors immediately into /me/memory. */
learningRouter.put("/profile", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => null)) as { profile_json?: Partial<UserProfileData>; profile_markdown?: string } | null;
  if (!body) return c.json({ error: "invalid_request" }, 400);
  const existing = (await sharedLearningStore.getProfile(userId))?.profileJson ?? emptyProfileData();
  const nextData = body.profile_json ? mergeProfileData(existing, body.profile_json) : existing;
  const nextMarkdown = typeof body.profile_markdown === "string" && body.profile_markdown.trim()
    ? body.profile_markdown.trim().slice(0, 64 * 1024)
    : renderProfileMarkdown(nextData);
  const saved = await sharedLearningStore.saveProfile(userId, nextData, nextMarkdown);
  syncUserMemoryMarkdown(userId, nextMarkdown);
  return c.json({
    ok: true,
    profile_json: saved.profileJson,
    profile_markdown: saved.profileMarkdown,
    version: saved.version,
    updated_at: saved.updatedAt,
  });
});

/** List user portfolio sources (URLs, local folder digests, connectors, web queries). */
learningRouter.get("/portfolio", async (c) => {
  const sources = await sharedLearningStore.listPortfolioSources(c.get("userId"));
  return c.json({ sources });
});

/** Add or update a portfolio source. */
learningRouter.post("/portfolio", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "invalid_request" }, 400);
  const kind = typeof body.kind === "string" && VALID_PORTFOLIO_KINDS.has(body.kind as PortfolioSourceKind)
    ? (body.kind as PortfolioSourceKind)
    : null;
  const value = typeof body.value === "string" ? body.value.trim().slice(0, 500) : "";
  if (!kind || !value) return c.json({ error: "invalid_request", message: "kind and value are required" }, 400);
  const now = Date.now();
  const source: PortfolioSource = {
    id: typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id : crypto.randomUUID(),
    kind,
    value,
    label: typeof body.label === "string" ? body.label.trim().slice(0, 120) : value.slice(0, 60),
    digestSummary: typeof body.digest_summary === "string" ? body.digest_summary.trim().slice(0, 2000) : "",
    lastSyncedAt: typeof body.digest_summary === "string" && body.digest_summary.trim() ? now : null,
    updatedAt: now,
  };
  await sharedLearningStore.putPortfolioSource(userId, source);
  return c.json({ source }, 201);
});

learningRouter.delete("/portfolio/:id", async (c) =>
  (await sharedLearningStore.deletePortfolioSource(c.get("userId"), c.req.param("id")))
    ? c.json({ ok: true })
    : c.json({ error: "not_found" }, 404));

/** Fetch public profile URLs + search online activity to enrich the synced user profile. */
learningRouter.post("/portfolio/enrich", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => ({}))) as { web_query?: string; include_web_search?: boolean };
  const result = await enrichUserPortfolio(userId, {
    webQuery: typeof body.web_query === "string" ? body.web_query : undefined,
    includeWebSearch: body.include_web_search !== false,
  });
  return c.json({ ok: true, ...result });
});

/** List auto-learned skills with their variables, triggers, confidence, and mute status. */
learningRouter.get("/learned-skills", async (c) => {
  const all = await listCreations(c.get("userId"));
  const learned = all
    .filter((x) => x.origin === "learned")
    .map((x) => ({
      ...x.manifest,
      id: x.id,
      status: x.status,
      origin: x.origin,
      variables: x.variables ?? x.manifest.variables ?? [],
      triggers: x.triggers ?? x.manifest.triggers ?? {},
      occurrences: x.occurrences ?? 1,
      confidence: x.confidence ?? 0.7,
      muted: Boolean(x.muted),
      last_offered_at: x.lastOfferedAt ?? null,
      updatedAt: x.updatedAt,
    }));
  return c.json({ skills: learned });
});

/** Record user feedback on a proactive learned-skill offer: accept | dismiss | mute | unmute. */
learningRouter.post("/skills/:id/feedback", async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { action?: string };
  const action = body.action;
  if (!action || !["accept", "dismiss", "mute", "unmute"].includes(action)) {
    return c.json({ error: "invalid_request", message: "action must be accept, dismiss, mute, or unmute" }, 400);
  }
  const existing = await getCreation(userId, id);
  if (!existing) return c.json({ error: "not_found" }, 404);
  const now = Date.now();
  const updated = { ...existing, updatedAt: now, lastOfferedAt: now };
  if (action === "accept") {
    updated.status = "saved";
    updated.muted = false;
    updated.occurrences = (existing.occurrences ?? 1) + 1;
    updated.confidence = Math.min(1.0, (existing.confidence ?? 0.7) + 0.15);
  } else if (action === "mute") {
    updated.status = "muted";
    updated.muted = true;
  } else if (action === "unmute") {
    updated.status = "learned";
    updated.muted = false;
  }
  const saved = await putCreation(userId, updated);
  return c.json({ ok: true, skill: saved });
});
