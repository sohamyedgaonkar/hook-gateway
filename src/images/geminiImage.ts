/**
 * Gemini image generation and editing (the "Nano Banana" model). The key comes from gateway configuration only.
 * Reference images are sent as inline parts so the model can keep a character consistent across calls.
 */

import { config } from "../config.js";
import { googleTokens, vertexGenerateContentUrl, vertexSettings } from "../providers/googleAuth.js";
import { redactSecrets, UpstreamError } from "../security/redact.js";

export const GEMINI_IMAGE_MODEL = process.env.HOOK_IMAGE_MODEL || "gemini-3.1-flash-lite-image";
/** Used when the primary image model is unavailable to this key or rejects the request shape. */
export const GEMINI_IMAGE_FALLBACK_MODEL = process.env.HOOK_IMAGE_FALLBACK_MODEL || "gemini-2.5-flash-image";

export interface ImagePart {
  mime: string;
  /** Base64 image bytes. */
  data: string;
}

export interface ImageResult {
  mime: string;
  data: string;
  model: string;
  /** Any text the model returned alongside the image, such as a refusal reason. */
  note?: string;
}

export interface ImageProvider {
  readonly name: string;
  isConfigured(): boolean;
  generate(prompt: string, references: ImagePart[], aspectRatio?: string): Promise<ImageResult>;
}

export class GeminiImageProvider implements ImageProvider {
  readonly name = "gemini";

  constructor(
    private readonly settings: { apiKey?: string; baseUrl: string; model: string; timeoutMs: number; fetchImpl?: typeof fetch } = {
      baseUrl: process.env.HOOK_IMAGE_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
      model: GEMINI_IMAGE_MODEL,
      timeoutMs: 90_000,
    }
  ) {}

  private get apiKey(): string {
    return this.settings.apiKey ?? config.providers.gemini.apiKey ?? "";
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async generate(prompt: string, references: ImagePart[], aspectRatio?: string): Promise<ImageResult> {
    try {
      return await this.generateWith(this.settings.model, prompt, references, aspectRatio);
    } catch (err) {
      const status = err instanceof UpstreamError ? (err as UpstreamError).status : 0;
      if ((status === 400 || status === 404) && GEMINI_IMAGE_FALLBACK_MODEL !== this.settings.model) {
        return this.generateWith(GEMINI_IMAGE_FALLBACK_MODEL, prompt, references, aspectRatio);
      }
      throw err;
    }
  }

  private async generateWith(model: string, prompt: string, references: ImagePart[], aspectRatio?: string): Promise<ImageResult> {
    const fetchImpl = this.settings.fetchImpl ?? fetch;
    const url = `${this.settings.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const parts: unknown[] = [
      ...references.map((r) => ({ inlineData: { mimeType: r.mime, data: r.data } })),
      { text: prompt },
    ];
    const generationConfig: Record<string, unknown> = { responseModalities: ["IMAGE"] };
    if (aspectRatio) generationConfig.imageConfig = { aspectRatio };
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      signal: AbortSignal.timeout(this.settings.timeoutMs),
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
    });
    if (!res.ok) throw new UpstreamError("Gemini", res.status, redactSecrets(await res.text().catch(() => "")));
    const body = (await res.json()) as any;
    const out: any[] = body?.candidates?.[0]?.content?.parts ?? [];
    const inline = out.find((p) => p?.inlineData?.data)?.inlineData;
    const note = out.filter((p) => typeof p?.text === "string").map((p) => p.text).join(" ").trim() || undefined;
    if (!inline) throw new Error(note ? `The image model returned no image: ${note}` : "The image model returned no image");
    return { mime: String(inline.mimeType || "image/png"), data: String(inline.data), model, note };
  }
}
