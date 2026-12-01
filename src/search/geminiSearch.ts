/**
 * Web search grounded by Google Search through the Gemini API. One call returns a written answer plus the sources
 * behind it, so the agent and the voice model never have to fetch and read pages themselves. The key stays in the gateway.
 */

import { config } from "../config.js";
import { redactSecrets, UpstreamError } from "../security/redact.js";

export const SEARCH_MODEL = process.env.HOOK_SEARCH_MODEL || "gemini-3-flash-preview";
/** Used when the primary model is unavailable to this key or rejects the request. */
export const SEARCH_FALLBACK_MODEL = process.env.HOOK_SEARCH_FALLBACK_MODEL || "gemini-3.8-flash";

export const SEARCH_MAX_QUERY_CHARS = 1000;

export interface SearchSource {
  title: string;
  url: string;
}

export interface SearchResult {
  answer: string;
  sources: SearchSource[];
  /** The queries Google Search actually ran for this request. */
  queries: string[];
  model: string;
}

export interface SearchProvider {
  readonly name: string;
  isConfigured(): boolean;
  search(query: string): Promise<SearchResult>;
}

const SYSTEM_PROMPT =
  "Answer the question using Google Search. Be accurate and concise, and include the concrete facts asked for " +
  "(names, numbers, dates, places). If sources disagree or something is uncertain, say so briefly.";

export class GeminiSearchProvider implements SearchProvider {
  readonly name = "gemini";

  constructor(
    private readonly settings: { apiKey?: string; baseUrl: string; model: string; timeoutMs: number; fetchImpl?: typeof fetch } = {
      baseUrl: process.env.HOOK_SEARCH_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
      model: SEARCH_MODEL,
      timeoutMs: 45_000,
    }
  ) {}

  private get apiKey(): string {
    return this.settings.apiKey ?? config.providers.gemini.apiKey ?? "";
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string): Promise<SearchResult> {
    try {
      return await this.searchWith(this.settings.model, query);
    } catch (err) {
      const status = err instanceof UpstreamError ? err.status : 0;
      if ((status === 400 || status === 404) && SEARCH_FALLBACK_MODEL !== this.settings.model) return this.searchWith(SEARCH_FALLBACK_MODEL, query);
      throw err;
    }
  }

  private async searchWith(model: string, query: string): Promise<SearchResult> {
    const fetchImpl = this.settings.fetchImpl ?? fetch;
    const res = await fetchImpl(`${this.settings.baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      signal: AbortSignal.timeout(this.settings.timeoutMs),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: query }] }],
        tools: [{ google_search: {} }],
      }),
    });
    if (!res.ok) throw new UpstreamError("Gemini", res.status, redactSecrets(await res.text().catch(() => "")));
    return parseSearchResponse(await res.json().catch(() => null), model);
  }
}

export function parseSearchResponse(body: any, model: string): SearchResult {
  const candidate = body?.candidates?.[0];
  const answer = (candidate?.content?.parts ?? [])
    .map((p: any) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();
  if (!answer) throw new Error("The search returned no answer");
  const meta = candidate?.groundingMetadata ?? {};
  const seen = new Set<string>();
  const sources: SearchSource[] = [];
  for (const chunk of meta.groundingChunks ?? []) {
    const url = chunk?.web?.uri;
    if (typeof url !== "string" || seen.has(url)) continue;
    seen.add(url);
    sources.push({ title: String(chunk.web.title ?? url), url });
  }
  const queries = Array.isArray(meta.webSearchQueries) ? meta.webSearchQueries.filter((q: unknown) => typeof q === "string") : [];
  return { answer, sources: sources.slice(0, 8), queries, model };
}

/** The result as plain text for a model to read: the answer, then the sources. */
export function formatSearchText(r: SearchResult, withUrls = true): string {
  if (r.sources.length === 0) return r.answer;
  const list = r.sources.map((s) => (withUrls ? `- ${s.title}: ${s.url}` : s.title));
  return withUrls ? `${r.answer}\n\nSources:\n${list.join("\n")}` : `${r.answer}\n\nSources: ${list.slice(0, 4).join(", ")}`;
}

export const MOCK_SEARCH_RESULT: SearchResult = {
  answer: "Mock web search answer.",
  sources: [{ title: "example.com", url: "https://example.com/" }],
  queries: ["mock query"],
  model: "mock-search",
};

export const searchDeps = {
  provider: new GeminiSearchProvider() as SearchProvider,
};

/** One search, honouring mock mode. */
export async function runSearch(query: string): Promise<SearchResult> {
  if (process.env.HOOK_MOCK_UPSTREAM === "true") return MOCK_SEARCH_RESULT;
  if (!searchDeps.provider.isConfigured()) throw new Error("Web search is not configured on this server");
  return searchDeps.provider.search(query);
}
