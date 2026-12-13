/**
 * Multi-provider LLM router with circuit-breaker failover.
 * Providers are tried in configured order (HOOK_PROVIDER_ORDER). Failover only happens before the first chunk is
 * streamed; after that a failure ends the turn with an error, so a client never receives two answers spliced together.
 */

import { googleTokens, vertexSettings } from "./googleAuth.js";
import { config } from "../config.js";
import { redactSecrets, UpstreamError } from "../security/redact.js";
import { resolveModelId } from "../policy/modelCatalog.js";
import { AnthropicProvider } from "./anthropicProvider.js";
import { CircuitBreaker } from "./circuitBreaker.js";
import { OpenAICompatProvider } from "./openaiProvider.js";
import type { BrainTurnRequest, LLMProvider, StreamChunk } from "./types.js";

export interface RouterOptions {
  /** Treat every provider as usable (it serves canned answers). Defaults to the gateway's mock mode. */
  mock?: boolean;
}

export class ProviderRouter {
  private static instance: ProviderRouter;
  private readonly providers: LLMProvider[];
  private readonly mock: boolean;

  constructor(providers: LLMProvider[], options: RouterOptions = {}) {
    this.providers = providers;
    this.mock = options.mock ?? config.mockUpstream;
  }

  public static get shared(): ProviderRouter {
    if (!ProviderRouter.instance) {
      ProviderRouter.instance = new ProviderRouter(providersFromConfig());
    }
    return ProviderRouter.instance;
  }

  public async *routeTurn(request: BrainTurnRequest, observe?: (stage: "provider_selected" | "provider_failed", provider: string, status?: number) => void): AsyncGenerator<StreamChunk, void, unknown> {
    const breaker = CircuitBreaker.shared;
    const usable = this.providers.filter((p) => this.mock || p.isConfigured?.() !== false);
    if (usable.length === 0) {
      yield { event: "error", data: { error: "No model provider is configured on the gateway.", code: "NO_PROVIDER_CONFIGURED" } };
      return;
    }

    // An agent-model alias selects its catalog provider first; other providers fall back to their own default model.
    const entry = request.model ? resolveModelId(request.model) : undefined;
    const ordered = entry?.provider ? [...usable].sort((a, b) => Number(b.name === entry.provider) - Number(a.name === entry.provider)) : usable;

    let lastError = "no provider available";
    for (const provider of ordered) {
      const call: BrainTurnRequest = entry
        ? provider.name === entry.provider
          ? { ...request, model: entry.id ?? undefined, reasoning_effort: entry.defaultReasoning, service_tier: entry.serviceTier }
          : { ...request, model: undefined }
        : request;
      if (!breaker.isAvailable(provider.name)) {
        console.warn(`[ProviderRouter] ${provider.name} circuit is OPEN; skipping.`);
        continue;
      }
      let streamed = false;
      observe?.("provider_selected", provider.name);
      try {
        for await (const chunk of provider.streamTurn(call)) {
          streamed = true;
          yield chunk;
        }
        return;
      } catch (err: any) {
        observe?.("provider_failed", provider.name, err instanceof UpstreamError ? err.status : undefined);
        const message = redactSecrets(String(err?.message ?? err));
        lastError = message;
        console.warn(`[ProviderRouter] ${provider.name} failed (${message}${err instanceof UpstreamError ? `: ${err.detail}` : ""}).`);
        if (streamed) {
          yield { event: "error", data: { error: `The model connection was interrupted: ${message}`, code: "UPSTREAM_INTERRUPTED" } };
          return;
        }
      }
    }

    yield { event: "error", data: { error: `All upstream LLM providers failed: ${lastError}`, code: "UPSTREAM_EXHAUSTED" } };
  }
}

export function createProviderRouter(providers: LLMProvider[], options?: RouterOptions): ProviderRouter {
  return new ProviderRouter(providers, options);
}

/** Builds the provider chain named by HOOK_PROVIDER_ORDER; unknown names are ignored with a warning. */
export function providersFromConfig(order: string[] = config.providerOrder): LLMProvider[] {
  const chain: LLMProvider[] = [];
  for (const name of order) {
    if (name === "anthropic") chain.push(new AnthropicProvider());
    else if (name === "openai" || name === "github" || name === "openrouter" || name === "gemini") {
      const settings = { name, ...config.providers[name] };
      // Vertex AI uses short-lived Google tokens rather than a static key.
      if (name === "gemini" && vertexSettings() && !settings.apiKey) {
        chain.push(new OpenAICompatProvider({ ...settings, authHeaders: () => googleTokens.authHeaders(), authConfigured: () => googleTokens.isConfigured() }));
      } else {
        chain.push(new OpenAICompatProvider(settings));
      }
    } else {
      console.warn(`[ProviderRouter] Unknown provider "${name}" in HOOK_PROVIDER_ORDER; ignoring.`);
    }
  }
  return chain;
}
