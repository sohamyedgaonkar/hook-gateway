import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import {
  addNotification, addSuggestion, listNotifications, listSuggestions, markRead,
  resolveSuggestions, snoozeSuggestions, suggestionStatuses, type CheckReason, type Resolution,
} from "../proactive/store.js";
import { buildMorningBrief } from "../proactive/brief.js";

export const proactiveRouter = new Hono<GatewayEnv>();

proactiveRouter.get("/", (c) => c.json({ suggestions: listSuggestions(c.get("userId")) }));

proactiveRouter.post("/", async (c) => {
  const b = await c.req.json().catch(() => null) as { title?: string; prompt?: string; reason?: CheckReason; tzOffsetMinutes?: number } | null;
  if (!b?.title || !b.prompt || !b.reason) return c.json({ error: "invalid_body" }, 400);
  const r = addSuggestion(c.get("userId"), { title: b.title, prompt: b.prompt, reason: b.reason }, { tzOffsetMinutes: b.tzOffsetMinutes });
  return r.ok ? c.json(r.suggestion, 201) : c.json({ error: r.error }, 429);
});

proactiveRouter.post("/resolve", async (c) => {
  const b = await c.req.json().catch(() => null) as { ids?: string[]; resolution?: Resolution; denyReason?: string } | null;
  if (!b?.ids || !b.resolution) return c.json({ error: "invalid_body" }, 400);
  return c.json({ resolved: resolveSuggestions(c.get("userId"), b.ids, b.resolution, b.denyReason) });
});

proactiveRouter.post("/statuses", async (c) => {
  const b = await c.req.json().catch(() => null) as { ids?: string[] } | null;
  if (!b?.ids) return c.json({ error: "invalid_body" }, 400);
  return c.json({ statuses: suggestionStatuses(c.get("userId"), b.ids) });
});

proactiveRouter.post("/claim", async (c) => {
  const b = await c.req.json().catch(() => null) as { ids?: string[] } | null;
  if (!b?.ids) return c.json({ error: "invalid_body" }, 400);
  const pending = Object.entries(suggestionStatuses(c.get("userId"), b.ids)).filter(([, v]) => v === "pending").map(([k]) => k);
  return c.json({ claimed: pending });
});

proactiveRouter.post("/snooze", async (c) => {
  const b = await c.req.json().catch(() => null) as { ids?: string[]; minutes?: number } | null;
  if (!b?.ids) return c.json({ error: "invalid_body" }, 400);
  const until = Date.now() + (b.minutes ?? 60) * 60_000;
  return c.json({ snoozed: snoozeSuggestions(c.get("userId"), b.ids, until) });
});

export const notificationsRouter = new Hono<GatewayEnv>();

notificationsRouter.get("/", (c) => c.json({ notifications: listNotifications(c.get("userId")) }));

notificationsRouter.post("/", async (c) => {
  const b = await c.req.json().catch(() => null) as { title?: string; body?: string; threadId?: string } | null;
  if (!b?.title) return c.json({ error: "invalid_body" }, 400);
  return c.json(addNotification(c.get("userId"), { title: b.title, body: b.body ?? "", threadId: b.threadId }), 201);
});

notificationsRouter.post("/read-all", (c) => c.json({ marked: markRead(c.get("userId")) }));

notificationsRouter.post("/:id/read", (c) => c.json({ marked: markRead(c.get("userId"), [c.req.param("id")]) }));

export const calendarRouter = new Hono<GatewayEnv>();

calendarRouter.get("/upcoming", (c) => c.json({ events: [], source: "unavailable" }));

calendarRouter.post("/brief", async (c) => {
  const b = await c.req.json().catch(() => ({})) as Parameters<typeof buildMorningBrief>[0];
  return c.json(buildMorningBrief(b ?? {}));
});
