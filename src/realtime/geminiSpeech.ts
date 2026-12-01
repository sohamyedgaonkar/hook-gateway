/**
 * Gemini text-to-speech provider. The key comes from gateway configuration only. Gemini returns raw PCM16 mono,
 * which is wrapped in a WAV header so clients can play it directly.
 */

import { config } from "../config.js";
import { googleTokens, vertexGenerateContentUrl, vertexSettings } from "../providers/googleAuth.js";
import { redactSecrets, UpstreamError } from "../security/redact.js";
import type { SpeechProvider } from "../routes/realtime.js";

/** Hook voice id -> Gemini prebuilt voice name. */
export const GEMINI_VOICES: Record<string, string> = {
  aria: "Kore", ember: "Puck", sol: "Charon",
  puck: "Puck", zephyr: "Zephyr", aoede: "Aoede", fenrir: "Fenrir", leda: "Leda",
  sulafat: "Sulafat", achird: "Achird", sadachbia: "Sadachbia", kore: "Kore", charon: "Charon",
};

export const GEMINI_TTS_MODEL = process.env.HOOK_TTS_MODEL || "gemini-3.8-flash-lite-tts";

export function pcm16ToWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = Buffer.alloc(44 + pcm.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + pcm.length, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(pcm.length, 40);
  Buffer.from(pcm).copy(out, 44);
  return new Uint8Array(out);
}

export class GeminiSpeechProvider implements SpeechProvider {
  readonly name = "gemini";

  constructor(
    private readonly settings: { apiKey: string; baseUrl: string; model: string; timeoutMs: number; fetchImpl?: typeof fetch; vertex?: boolean } = {
      apiKey: config.providers.gemini.apiKey,
      baseUrl: process.env.HOOK_TTS_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
      model: GEMINI_TTS_MODEL,
      timeoutMs: 30_000,
    }
  ) {}

  private get vertex() {
    return this.settings.vertex === false || this.settings.apiKey ? null : vertexSettings();
  }

  isConfigured(): boolean {
    return Boolean(this.settings.apiKey) || (this.vertex !== null && googleTokens.isConfigured());
  }

  async synthesize(text: string, voice: string, language: string): Promise<{ audio: Uint8Array; mime: string }> {
    const fetchImpl = this.settings.fetchImpl ?? fetch;
    const vertex = this.vertex;
    const url = vertex ? vertexGenerateContentUrl(vertex, this.settings.model) : `${this.settings.baseUrl}/models/${encodeURIComponent(this.settings.model)}:generateContent`;
    const auth = vertex ? await googleTokens.authHeaders() : { "x-goog-api-key": this.settings.apiKey };
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      signal: AbortSignal.timeout(this.settings.timeoutMs),
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { languageCode: language, voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICES[voice] ?? GEMINI_VOICES.aria } } },
        },
      }),
    });
    if (!res.ok) {
      throw new UpstreamError("Gemini", res.status, redactSecrets(await res.text().catch(() => "")));
    }
    const body = (await res.json()) as any;
    const inline = body?.candidates?.[0]?.content?.parts?.find((p: any) => p?.inlineData?.data)?.inlineData;
    if (!inline) throw new Error("Gemini returned no audio");
    const rate = Number(/rate=(\d+)/.exec(String(inline.mimeType ?? ""))?.[1]) || 24000;
    return { audio: pcm16ToWav(Buffer.from(inline.data, "base64"), rate), mime: "audio/wav" };
  }
}
