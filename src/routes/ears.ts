/**
 * Dictation: POST /brain/ears/token reserves one dictation and returns a short-lived upload token;
 * POST /brain/ears/transcribe takes one WAV recording and returns its text.
 * The wire shape and the dictation caps are Hook design choices (the shipped app's server side is not observable).
 */

import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { sharedUsageService } from "../usage/usageService.js";
import { issueEarsToken, verifyEarsToken } from "../ears/earsToken.js";
import { inspectWav } from "../ears/wav.js";
import { defaultTranscriptionProviders, TranscriptionError, type TranscriptionProvider } from "../ears/transcriptionProvider.js";

export const earsRouter = new Hono<GatewayEnv>();

export const earsDeps = {
  providers: defaultTranscriptionProviders() as TranscriptionProvider[],
  usage: sharedUsageService,
  now: () => new Date(),
};

export const EARS_TOKEN_TTL_SECONDS = 120;
export const EARS_MAX_SECONDS = 120;
export const EARS_MAX_BYTES = 6 * 1024 * 1024;
const MAX_VOCABULARY = 50;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
/** Design: roughly the list price of a hosted speech-to-text model, so the cost ledger is the right order of magnitude. */
const COST_USD_PER_SECOND = 0.0001;

const fail = (c: import("hono").Context<GatewayEnv>, status: 400 | 401 | 413 | 415 | 422 | 429 | 502 | 503, code: string, message: string) =>
  c.json({ code, message }, status);

earsRouter.post("/token", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const userId = c.get("userId");
  const requestId = typeof body?.request_id === "string" ? body.request_id : crypto.randomUUID();
  if (!REQUEST_ID.test(requestId)) return fail(c, 400, "invalid_request", "request_id must be 1-128 letters, digits or . _ : -");
  if (body?.language !== undefined && !(typeof body.language === "string" && LANGUAGE.test(body.language))) {
    return fail(c, 400, "invalid_request", "language must be a language code such as en or pt-BR");
  }

  const now = earsDeps.now();
  try {
    const admission = await earsDeps.usage.admitDictation(userId, requestId, now);
    if (admission.kind === "paywall") return c.json({ code: "quota_exceeded", ...admission.paywall }, 402);
  } catch (err) {
    // Same fail-open rule as /brain/turn: an unavailable ledger must not stop someone from talking.
    console.warn("dictation metering unavailable, serving unmetered", err);
  }

  const exp = Math.floor(now.getTime() / 1000) + EARS_TOKEN_TTL_SECONDS;
  return c.json({
    token: issueEarsToken({ sub: userId, rid: requestId, exp, max: EARS_MAX_SECONDS }),
    request_id: requestId,
    expires_at: new Date(exp * 1000).toISOString(),
    max_seconds: EARS_MAX_SECONDS,
    max_bytes: EARS_MAX_BYTES,
  });
});

function parseVocabulary(header: string | undefined): string[] | null {
  if (!header) return [];
  let list: unknown;
  try {
    list = JSON.parse(decodeURIComponent(header));
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length > MAX_VOCABULARY) return null;
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") return null;
    // eslint-disable-next-line no-control-regex
    const clean = item.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (clean.length > 0 && clean.length <= 40) out.push(clean);
  }
  return out;
}

earsRouter.post("/transcribe", async (c) => {
  const userId = c.get("userId");
  const check = verifyEarsToken(c.req.header("x-hook-ears-token"), userId, earsDeps.now());
  if (!check.ok) return fail(c, 401, check.code, check.code === "token_expired" ? "This recording took too long to upload. Try again." : "Invalid dictation token.");
  const { rid, max } = check.claims;

  const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "audio/wav" && type !== "audio/x-wav" && type !== "audio/wave") return fail(c, 415, "unsupported_media_type", "Send the recording as audio/wav.");
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > EARS_MAX_BYTES) return fail(c, 413, "audio_too_large", "That recording is too large.");
  const audio = new Uint8Array(await c.req.arrayBuffer());
  if (audio.length > EARS_MAX_BYTES) return fail(c, 413, "audio_too_large", "That recording is too large.");

  const info = inspectWav(audio);
  if (typeof info === "string") return fail(c, 422, "invalid_audio", info);
  if (info.durationSeconds < 0.1) return fail(c, 422, "no_audio", "There was no audio to transcribe.");
  if (info.durationSeconds > max + 1) return fail(c, 413, "audio_too_long", `Recordings can be at most ${max} seconds.`);

  const language = c.req.header("x-hook-language");
  if (language !== undefined && !LANGUAGE.test(language)) return fail(c, 400, "invalid_request", "Invalid X-Hook-Language.");
  const vocabulary = parseVocabulary(c.req.header("x-hook-vocabulary"));
  if (!vocabulary) return fail(c, 400, "invalid_request", `X-Hook-Vocabulary must be a URL-encoded JSON array of at most ${MAX_VOCABULARY} short strings.`);

  const refund = async () => {
    try {
      await earsDeps.usage.refundDictation(userId, rid);
    } catch (err) {
      console.warn("dictation refund failed", err);
    }
  };

  const provider = earsDeps.providers.find((p) => p.isConfigured());
  if (!provider) {
    await refund();
    return fail(c, 503, "transcription_unavailable", "Cloud transcription is not available right now.");
  }
  try {
    const result = await provider.transcribe({ audio, language, vocabulary }, c.req.raw.signal);
    try {
      await earsDeps.usage.completeDictation(userId, rid, { model: provider.name, inputTokens: 0, outputTokens: 0, costUsd: Math.round(info.durationSeconds * COST_USD_PER_SECOND * 1e6) / 1e6 });
    } catch (err) {
      console.warn("dictation settlement failed", err);
    }
    return c.json({ text: result.text, language: result.language ?? language ?? null, duration_seconds: Math.round(info.durationSeconds * 100) / 100, request_id: rid });
  } catch (err) {
    await refund();
    if (err instanceof TranscriptionError) return fail(c, err.status === 429 ? 429 : 502, "transcription_failed", err.message);
    return fail(c, 502, "transcription_failed", "Transcription failed.");
  }
});
