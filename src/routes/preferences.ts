/**
 * Per-user settings and preferences, stored on the server so they follow the user to any device.
 *
 * GET/PUT /me/preferences: a flat map of `hook.*` keys. Each key keeps its own client timestamp and the newest write
 * wins per key, so two devices editing different settings never overwrite each other.
 * GET/PUT/DELETE /me/mascot: the user's personal mascot frames (the cartoon only, never the source photo).
 */

import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { persistDelete, persistLoad, persistSave } from "../persist.js";

interface PrefEntry {
  value: unknown;
  updated_at: number;
}

interface MascotRecord {
  frames: Record<MascotFrame, string>;
  updated_at: number;
}

const FRAMES = ["idle", "happy", "talking"] as const;
type MascotFrame = (typeof FRAMES)[number];

export const MAX_PREF_KEYS = 300;
export const MAX_PREF_VALUE_BYTES = 16 * 1024;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const KEY_RE = /^hook\.[A-Za-z0-9_.-]{1,100}$/;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const prefs = new Map<string, Record<string, PrefEntry>>();
const mascots = new Map<string, MascotRecord>();

/** Reloads saved preferences at startup. */
export async function hydratePreferences(): Promise<void> {
  for (const { userId, value } of await persistLoad("prefs")) prefs.set(userId, value as Record<string, PrefEntry>);
  for (const { userId, value } of await persistLoad("mascot")) mascots.set(userId, value as MascotRecord);
}

/** Removes everything stored for a deleted account. */
export function purgeUserPreferences(userId: string): void {
  prefs.delete(userId);
  mascots.delete(userId);
  persistDelete("prefs", userId, "");
  persistDelete("mascot", userId, "");
}

export function exportUserPreferences(userId: string) {
  const m = mascots.get(userId);
  return { preferences: prefs.get(userId) ?? {}, personal_mascot: m ? { updated_at: m.updated_at, frames: FRAMES.filter((f) => m.frames[f]) } : null };
}

export const preferencesRouter = new Hono<GatewayEnv>();

preferencesRouter.get("/preferences", (c) => c.json({ prefs: prefs.get(c.get("userId")) ?? {} }));

preferencesRouter.put("/preferences", async (c) => {
  const body = await c.req.json().catch(() => null);
  const incoming = body?.prefs;
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return c.json({ code: "INVALID_BODY", message: "prefs must be an object of key to {value, updated_at}." }, 400);
  }
  const userId = c.get("userId");
  const current = { ...(prefs.get(userId) ?? {}) };
  const now = Date.now();
  const rejected: string[] = [];
  for (const [key, raw] of Object.entries(incoming as Record<string, any>)) {
    const t = raw?.updated_at;
    const json = JSON.stringify(raw?.value ?? null);
    if (!KEY_RE.test(key) || typeof t !== "number" || !Number.isFinite(t) || raw?.value === undefined || Buffer.byteLength(json) > MAX_PREF_VALUE_BYTES) {
      rejected.push(key);
      continue;
    }
    if (!(key in current) && Object.keys(current).length >= MAX_PREF_KEYS) {
      rejected.push(key);
      continue;
    }
    const stamp = Math.min(t, now + CLOCK_SKEW_MS);
    // An older write from a slow device must not undo a newer change.
    if (current[key] && current[key].updated_at > stamp) continue;
    current[key] = { value: raw.value, updated_at: stamp };
  }
  prefs.set(userId, current);
  persistSave("prefs", userId, "", current);
  return c.json({ prefs: current, rejected });
});

const decodeFrame = (b64: unknown): Buffer | null => {
  if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  return buf.length > PNG_MAGIC.length && buf.length <= MAX_FRAME_BYTES && buf.subarray(0, 8).equals(PNG_MAGIC) ? buf : null;
};

preferencesRouter.get("/mascot", (c) => {
  const m = mascots.get(c.get("userId"));
  return c.json(m ? { present: true, updated_at: m.updated_at, frames: m.frames } : { present: false });
});

preferencesRouter.put("/mascot", async (c) => {
  const body = await c.req.json().catch(() => null);
  const frames: Partial<Record<MascotFrame, string>> = {};
  for (const f of FRAMES) {
    if (!decodeFrame(body?.frames?.[f])) {
      return c.json({ code: "INVALID_FRAME", message: `frames.${f} must be a PNG of at most 2 MB, base64 encoded.` }, 400);
    }
    frames[f] = body.frames[f];
  }
  // All three frames are replaced together so another device never downloads a mixed set.
  const record: MascotRecord = { frames: frames as Record<MascotFrame, string>, updated_at: Date.now() };
  const userId = c.get("userId");
  mascots.set(userId, record);
  persistSave("mascot", userId, "", record);
  return c.json({ ok: true, updated_at: record.updated_at });
});

preferencesRouter.delete("/mascot", (c) => {
  const userId = c.get("userId");
  mascots.delete(userId);
  persistDelete("mascot", userId, "");
  return c.json({ ok: true });
});
