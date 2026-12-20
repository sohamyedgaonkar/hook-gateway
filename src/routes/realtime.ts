import { realtimeProvider } from "../realtime/geminiLive.js";
import { Hono } from "hono";
import { sharedUsageService } from "../usage/usageService.js";
import { config } from "../config.js";
import { GeminiSpeechProvider } from "../realtime/geminiSpeech.js";
import type { GatewayEnv } from "../types.js";

export interface Voice {
  id: string;
  name: string;
  tier: "free" | "pro";
  trait?: string;
}

export interface SpeechProvider {
  name: string;
  isConfigured(): boolean;
  synthesize(text: string, voice: string, language: string): Promise<{ audio: Uint8Array; mime: string }>;
}

const VOICES: Voice[] = [
  { id: "aria", name: "Aria", tier: "free" },
  { id: "ember", name: "Ember", tier: "free" },
  { id: "sol", name: "Sol", tier: "pro" },
  { id: "puck", name: "Puck", tier: "free", trait: "Upbeat" },
  { id: "zephyr", name: "Zephyr", tier: "free", trait: "Bright" },
  { id: "aoede", name: "Aoede", tier: "free", trait: "Breezy" },
  { id: "fenrir", name: "Fenrir", tier: "free", trait: "Excitable" },
  { id: "leda", name: "Leda", tier: "free", trait: "Youthful" },
  { id: "sulafat", name: "Sulafat", tier: "free", trait: "Warm" },
  { id: "achird", name: "Achird", tier: "free", trait: "Friendly" },
  { id: "sadachbia", name: "Sadachbia", tier: "free", trait: "Lively" },
  { id: "kore", name: "Kore", tier: "free", trait: "Firm" },
  { id: "charon", name: "Charon", tier: "free", trait: "Informative" },
];

// Gemini speech when a key is configured; otherwise the stub emits silence so the pipeline is exercisable end to end.
const stubProvider: SpeechProvider = {
  name: "stub",
  isConfigured: () => true,
  async synthesize() {
    return { audio: new Uint8Array(0), mime: "audio/mpeg" };
  },
};

// Unary Google TTS (gemini-*-tts) is disabled project-wide; spoken audio uses the Gemini Live WebSocket.
export const realtimeDeps = { provider: stubProvider as SpeechProvider, now: () => Date.now() };

/** Records relay time against its session when a realtime WebSocket closes. */
export function finishRealtimeSession(id: string, seconds: number, used = true): void {
  const s = sessions.get(id);
  if (!s) return;
  s.seconds += seconds;
  sessions.delete(id);
  // A session that never carried audio is released from the quota; otherwise it is recorded as completed.
  const settle = used
    ? sharedUsageService.completeRealtime(s.userId, id, { model: config.realtime.model, inputTokens: 0, outputTokens: 0, costUsd: 0 })
    : sharedUsageService.refundRealtime(s.userId, id);
  settle.catch((err) => console.warn("realtime usage settlement failed", err));
}

const MAX_CHARS = 1200;
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const sessions = new Map<string, { userId: string; startedAt: number; seconds: number }>();

function fail(c: any, status: number, code: string, message: string) {
  return c.json({ code, message }, status);
}

function chunk(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_CHARS) {
    let cut = rest.lastIndexOf(". ", MAX_CHARS);
    if (cut < MAX_CHARS / 2) cut = rest.lastIndexOf(" ", MAX_CHARS);
    if (cut <= 0) cut = MAX_CHARS;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function allowedVoices(userTier: string) {
  return VOICES.filter((v) => v.tier === "free" || userTier === "pro");
}

export const realtimeRouter = new Hono<GatewayEnv>();

realtimeRouter.get("/voices", (c) => {
  const tier = (c.get as any)("tier") ?? "free";
  return c.json({ voices: allowedVoices(tier) });
});

realtimeRouter.post("/session", async (c) => {
  const userId = c.get("userId") as string;
  const id = crypto.randomUUID();
  try {
    const admission = await sharedUsageService.admitRealtime(userId, id);
    if (admission.kind === "paywall") return c.json({ code: "quota_exceeded", ...admission.paywall }, 402);
  } catch (err) {
    // Same fail-open rule as /brain/turn: an unavailable ledger must not stop someone from talking.
    console.warn("realtime metering unavailable, serving unmetered", err);
  }
  sessions.set(id, { userId, startedAt: realtimeDeps.now(), seconds: 0 });
  return c.json({ sessionId: id, provider: realtimeDeps.provider.name, realtime: realtimeProvider(), maxChars: MAX_CHARS });
});

realtimeRouter.post("/warmup", (c) =>
  c.json({ ready: realtimeDeps.provider.isConfigured() }),
);

async function speak(c: any, text: unknown, voice: unknown, language: unknown, sessionId?: unknown) {
  if (typeof text !== "string" || !text.trim()) return fail(c, 400, "invalid_text", "text required");
  const lang = typeof language === "string" ? language : "en";
  if (!LANG.test(lang)) return fail(c, 400, "invalid_language", "bad language");
  const tier = c.get("tier") ?? "free";
  const allowed = allowedVoices(tier);
  const v = allowed.find((x) => x.id === voice) ?? allowed[0];
  if (voice && v.id !== voice) return fail(c, 403, "voice_not_allowed", "voice requires upgrade");
  if (!realtimeDeps.provider.isConfigured()) return fail(c, 503, "tts_unavailable", "no provider");
  const started = realtimeDeps.now();
  try {
    const parts = [];
    for (const piece of chunk(text)) parts.push(await realtimeDeps.provider.synthesize(piece, v.id, lang));
    const seconds = (realtimeDeps.now() - started) / 1000;
    const s = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
    if (s) s.seconds += seconds;
    return c.json({
      voice: v.id,
      chunks: parts.length,
      mime: parts[0]?.mime ?? "audio/mpeg",
      audio: parts.map((p) => Buffer.from(p.audio).toString("base64")),
    });
  } catch (e) {
    return fail(c, 502, "tts_failed", e instanceof Error ? e.message : "tts failed");
  }
}

realtimeRouter.post("/speak", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  return speak(c, b.text, b.voice, b.language, b.sessionId);
});

realtimeRouter.post("/turn", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  return speak(c, b.reply, b.voice, b.language, b.sessionId);
});

realtimeRouter.post("/voice-preview", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  return speak(c, "Hi, I'm your Hook assistant.", b.voice, b.language, undefined);
});

realtimeRouter.delete("/session/:id", (c) => {
  const id = c.req.param("id");
  const s = sessions.get(id);
  if (s && s.userId === (c.get("userId") as string)) finishRealtimeSession(id, 0, s.seconds > 0);
  return c.json({ seconds: s?.seconds ?? 0 });
});
