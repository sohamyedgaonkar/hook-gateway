import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { persistLoad, persistSave } from "../persist.js";
import { exportUserPreferences } from "./preferences.js";

interface MemoryVersion {
  version: number;
  markdown: string;
  updated_at: string;
  device_id: string | null;
}

interface UserMemory {
  versions: MemoryVersion[];
  history: { at: string; kind: string; summary: string }[];
  discovery: string | null;
}

const MAX_BYTES = 64 * 1024;
const MAX_VERSIONS = 50;
const users = new Map<string, UserMemory>();

const save = (userId: string) => persistSave("memory", userId, "", users.get(userId));

/** Reloads saved memory at startup. */
export async function hydrateMemory(): Promise<void> {
  for (const { userId, value } of await persistLoad("memory")) users.set(userId, value as UserMemory);
}

function entry(userId: string): UserMemory {
  let m = users.get(userId);
  if (!m) {
    m = { versions: [], history: [], discovery: null };
    users.set(userId, m);
  }
  return m;
}

/** Updates the user's synced memory markdown from background profile distillation. */
export function syncUserMemoryMarkdown(userId: string, markdown: string): number {
  const clipped = markdown.slice(0, MAX_BYTES);
  const m = entry(userId);
  const current = m.versions[m.versions.length - 1]?.version ?? 0;
  const version = current + 1;
  m.versions.push({ version, markdown: clipped, updated_at: new Date().toISOString(), device_id: "learning-distiller" });
  if (m.versions.length > MAX_VERSIONS) m.versions.shift();
  save(userId);
  return version;
}

export const memoryRouter = new Hono<GatewayEnv>();

memoryRouter.get("/memory", (c) => {
  const m = entry(c.get("userId"));
  const latest = m.versions[m.versions.length - 1];
  return c.json({
    has_profile: !!latest && latest.markdown.trim().length > 0,
    markdown: latest?.markdown ?? "",
    version: latest?.version ?? 0,
    updated_at: latest?.updated_at ?? null,
    history: m.versions.slice(-10).map((v) => ({ version: v.version, updated_at: v.updated_at, device_id: v.device_id })),
  });
});

// Last-writer-wins; base_version lets the client detect it overwrote a newer edit.
memoryRouter.post("/memory/save", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.markdown !== "string") return c.json({ code: "INVALID_BODY", message: "markdown is required." }, 400);
  if (Buffer.byteLength(body.markdown, "utf8") > MAX_BYTES) return c.json({ code: "TOO_LARGE", message: "Memory exceeds 64 KB." }, 413);
  const m = entry(c.get("userId"));
  const current = m.versions[m.versions.length - 1]?.version ?? 0;
  const base = typeof body.base_version === "number" ? body.base_version : current;
  const version = current + 1;
  m.versions.push({ version, markdown: body.markdown, updated_at: new Date().toISOString(), device_id: c.get("deviceId") ?? null });
  if (m.versions.length > MAX_VERSIONS) m.versions.shift();
  save(c.get("userId"));
  return c.json({ ok: true, version, overwrote_newer: base < current });
});

memoryRouter.get("/companion-history", (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
  return c.json({ items: entry(c.get("userId")).history.slice(-limit).reverse() });
});

memoryRouter.post("/companion-history", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.kind !== "string" || typeof body.summary !== "string") return c.json({ code: "INVALID_BODY", message: "kind and summary required." }, 400);
  const m = entry(c.get("userId"));
  m.history.push({ at: new Date().toISOString(), kind: body.kind.slice(0, 40), summary: body.summary.slice(0, 500) });
  if (m.history.length > 500) m.history.shift();
  save(c.get("userId"));
  return c.json({ ok: true });
});

memoryRouter.get("/discovery-channel", (c) => c.json({ channel: entry(c.get("userId")).discovery }));

memoryRouter.post("/discovery-channel", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.channel !== "string") return c.json({ code: "INVALID_BODY", message: "channel required." }, 400);
  entry(c.get("userId")).discovery = body.channel.slice(0, 80);
  save(c.get("userId"));
  return c.json({ ok: true });
});

memoryRouter.get("/export", (c) => {
  const m = entry(c.get("userId"));
  return c.json({ exported_at: new Date().toISOString(), memory: m.versions[m.versions.length - 1] ?? null, history: m.history, discovery_channel: m.discovery, ...exportUserPreferences(c.get("userId")) });
});
