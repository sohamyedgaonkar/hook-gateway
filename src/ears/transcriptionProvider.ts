import { config } from "../config.js";
import { googleTokens, vertexGenerateContentUrl, vertexSettings } from "../providers/googleAuth.js";

export interface TranscribeRequest {
  audio: Uint8Array;
  language?: string;
  /** Names and terms the user's own corrections taught us; passed as a hint to the recognizer. */
  vocabulary: string[];
}

export interface TranscribeResult {
  text: string;
  language?: string;
}

export interface TranscriptionProvider {
  readonly name: string;
  isConfigured(): boolean;
  transcribe(request: TranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult>;
}

export class TranscriptionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** A deterministic stand-in used when the gateway runs with the mock upstream (tests, local development). */
export class MockTranscriptionProvider implements TranscriptionProvider {
  readonly name = "mock";
  isConfigured(): boolean {
    return config.mockUpstream;
  }
  async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    const fixed = process.env.HOOK_MOCK_TRANSCRIPT;
    const words = request.vocabulary.slice(0, 2).join(" ");
    return { text: fixed ?? `This is a mock transcript of ${request.audio.length} bytes${words ? ` about ${words}` : ""}.`, language: request.language ?? "en" };
  }
}

/** Any OpenAI-compatible `/audio/transcriptions` endpoint. The key stays in the gateway process. */
export class OpenAITranscriptionProvider implements TranscriptionProvider {
  readonly name = "openai";
  constructor(
    private readonly settings: { apiKey: string; baseUrl: string; model: string; timeoutMs?: number } = {
      apiKey: config.providers.openai.apiKey,
      baseUrl: config.providers.openai.baseUrl,
      model: process.env.HOOK_TRANSCRIBE_MODEL || "whisper-1",
    }
  ) {}

  isConfigured(): boolean {
    return Boolean(this.settings.apiKey);
  }

  async transcribe(request: TranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult> {
    const form = new FormData();
    form.set("file", new Blob([request.audio as BlobPart], { type: "audio/wav" }), "audio.wav");
    form.set("model", this.settings.model);
    form.set("response_format", "json");
    if (request.language) form.set("language", request.language);
    if (request.vocabulary.length > 0) form.set("prompt", request.vocabulary.join(", ").slice(0, 800));
    let response: Response;
    try {
      response = await fetch(`${this.settings.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.settings.apiKey}` },
        body: form,
        signal: signal ?? AbortSignal.timeout(this.settings.timeoutMs ?? 30_000),
      });
    } catch {
      throw new TranscriptionError(502, "The transcription service could not be reached.");
    }
    if (!response.ok) throw new TranscriptionError(response.status === 429 ? 429 : 502, `The transcription service answered ${response.status}.`);
    const json = (await response.json().catch(() => null)) as { text?: unknown; language?: unknown } | null;
    if (!json || typeof json.text !== "string") throw new TranscriptionError(502, "The transcription service sent an unreadable answer.");
    return { text: json.text.trim(), language: typeof json.language === "string" ? json.language : request.language };
  }
}

/** Gemini audio understanding via generateContent: dictation audio goes in as inline WAV, the transcript comes back as text. */
export class GeminiTranscriptionProvider implements TranscriptionProvider {
  readonly name = "gemini";
  constructor(
    private readonly settings: { apiKey: string; baseUrl: string; model: string; timeoutMs?: number; fetchImpl?: typeof fetch; vertex?: boolean } = {
      apiKey: config.providers.gemini.apiKey,
      baseUrl: process.env.HOOK_TRANSCRIBE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
      model: process.env.HOOK_TRANSCRIBE_GEMINI_MODEL || "gemini-3.8-flash-lite",
    }
  ) {}

  private get vertex() {
    return this.settings.vertex === false || this.settings.apiKey ? null : vertexSettings();
  }

  isConfigured(): boolean {
    return Boolean(this.settings.apiKey) || (this.vertex !== null && googleTokens.isConfigured());
  }

  async transcribe(request: TranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult> {
    const hint = request.vocabulary.length > 0 ? ` These names and terms may appear: ${request.vocabulary.join(", ").slice(0, 800)}.` : "";
    const lang = request.language ? ` The speaker uses language code ${request.language}.` : "";
    let response: Response;
    try {
      const vertex = this.vertex;
      const url = vertex ? vertexGenerateContentUrl(vertex, this.settings.model) : `${this.settings.baseUrl}/models/${encodeURIComponent(this.settings.model)}:generateContent`;
      const auth = vertex ? await googleTokens.authHeaders() : { "x-goog-api-key": this.settings.apiKey };
      response = await (this.settings.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        signal: signal ?? AbortSignal.timeout(this.settings.timeoutMs ?? 30_000),
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: `Transcribe this audio verbatim. Reply with only the transcript, no commentary.${lang}${hint}` },
              { inlineData: { mimeType: "audio/wav", data: Buffer.from(request.audio).toString("base64") } },
            ],
          }],
        }),
      });
    } catch {
      throw new TranscriptionError(502, "The transcription service could not be reached.");
    }
    if (!response.ok) throw new TranscriptionError(response.status === 429 ? 429 : 502, `The transcription service answered ${response.status}.`);
    const json = (await response.json().catch(() => null)) as any;
    const text = json?.candidates?.[0]?.content?.parts?.map((p: any) => p?.text ?? "").join("");
    if (typeof text !== "string") throw new TranscriptionError(502, "The transcription service sent an unreadable answer.");
    return { text: text.trim(), language: request.language };
  }
}

/** Gemini first (HeyClicky's dictation provider), then OpenAI, then the mock. The first configured one is used. */
export function defaultTranscriptionProviders(): TranscriptionProvider[] {
  return [new GeminiTranscriptionProvider(), new OpenAITranscriptionProvider(), new MockTranscriptionProvider()];
}
