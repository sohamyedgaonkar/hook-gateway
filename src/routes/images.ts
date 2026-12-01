/**
 * POST /agent/images/generate: one image from a prompt plus optional reference images.
 * Used to generate and edit the Hook mascot. The provider key never leaves the gateway.
 */

import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { GeminiImageProvider, type ImagePart, type ImageProvider } from "../images/geminiImage.js";
import { UpstreamError } from "../security/redact.js";

export const imagesRouter = new Hono<GatewayEnv>();

export const imageDeps = {
  provider: new GeminiImageProvider() as ImageProvider,
};

export const IMAGE_MAX_REFERENCES = 3;
export const IMAGE_MAX_REFERENCE_BYTES = 4 * 1024 * 1024;
export const IMAGE_MAX_PROMPT_CHARS = 4000;
const MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const ASPECTS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]);
// A 1x1 transparent PNG, returned when upstream calls are mocked so tests and local runs need no key.
const MOCK_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==";

const fail = (c: import("hono").Context<GatewayEnv>, status: 400 | 413 | 422 | 502 | 503, code: string, message: string) =>
  c.json({ code, message }, status);

// Image calls are not part of the message quota, so cap them per user to bound provider spend.
const IMAGE_CAP_PER_HOUR = 30;
const imageHits = new Map<string, number[]>();
export function resetImageLimits() { imageHits.clear(); }
function overImageCap(userId: string): boolean {
  const now = Date.now();
  const recent = (imageHits.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= IMAGE_CAP_PER_HOUR) { imageHits.set(userId, recent); return true; }
  recent.push(now);
  imageHits.set(userId, recent);
  return false;
}

imagesRouter.post("/generate", async (c) => {
  if (overImageCap(String(c.get("userId") ?? "anonymous"))) return c.json({ code: "image_rate_limited", message: "Too many images this hour" }, 429);
  const body = await c.req.json().catch(() => null);
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return fail(c, 400, "invalid_request", "prompt is required");
  if (prompt.length > IMAGE_MAX_PROMPT_CHARS) return fail(c, 400, "invalid_request", `prompt must be at most ${IMAGE_MAX_PROMPT_CHARS} characters`);
  const aspect = body?.aspect_ratio;
  if (aspect !== undefined && !(typeof aspect === "string" && ASPECTS.has(aspect))) {
    return fail(c, 400, "invalid_request", `aspect_ratio must be one of ${[...ASPECTS].join(", ")}`);
  }
  const rawRefs: unknown = body?.references ?? [];
  if (!Array.isArray(rawRefs) || rawRefs.length > IMAGE_MAX_REFERENCES) {
    return fail(c, 400, "invalid_request", `references must be a list of at most ${IMAGE_MAX_REFERENCES} images`);
  }
  const references: ImagePart[] = [];
  for (const r of rawRefs as any[]) {
    if (typeof r?.mime !== "string" || !MIME.has(r.mime) || typeof r?.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.data)) {
      return fail(c, 400, "invalid_request", "each reference needs a png, jpeg or webp mime and base64 data");
    }
    if (Math.floor((r.data.length * 3) / 4) > IMAGE_MAX_REFERENCE_BYTES) return fail(c, 413, "reference_too_large", "a reference image is over 4 MB");
    references.push({ mime: r.mime, data: r.data });
  }

  if (process.env.HOOK_MOCK_UPSTREAM === "true") {
    return c.json({ mime: "image/png", data: MOCK_PNG, model: "mock-image" });
  }
  if (!imageDeps.provider.isConfigured()) return fail(c, 503, "image_provider_unavailable", "Image generation is not configured on this server");

  try {
    const image = await imageDeps.provider.generate(prompt, references, aspect);
    return c.json({ mime: image.mime, data: image.data, model: image.model, note: image.note });
  } catch (err) {
    if (err instanceof UpstreamError) return fail(c, 502, "upstream_error", `Image provider error (${err.status})`);
    console.warn("image generation failed", err instanceof Error ? err.message : err);
    return fail(c, 422, "no_image", err instanceof Error ? err.message : "Image generation failed");
  }
});
