/**
 * OpenAI-compatible chat-completions provider (OpenAI, OpenRouter, GitHub Models, Vertex's OpenAI endpoint, ...).
 * The credential comes from gateway configuration only and never appears in a response, log line or error.
 */

import { config } from "../config.js";
import { calculateTurnCostUsd } from "../pricing/modelPricing.js";
import { UpstreamError } from "../security/redact.js";
import { CircuitBreaker } from "./circuitBreaker.js";
import type { BrainTurnRequest, LLMProvider, StreamChunk, ToolDefinition } from "./types.js";
import { readSsePayloads } from "./types.js";
import { toOpenAIMessages, toOpenAITools } from "./wireFormat.js";

export interface CompatSettings {
  name: string;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  /** Serve a canned answer instead of calling upstream. Defaults to the gateway's mock mode. */
  mock?: boolean;
  timeoutMs?: number;
  /** Per-request auth headers for providers that use short-lived tokens (Vertex AI) instead of a static key. */
  authHeaders?: () => Promise<Record<string, string>>;
  /** Whether `authHeaders` has credentials to use. */
  authConfigured?: () => boolean;
}

const DEFAULT_TOOLS: ToolDefinition[] = [
  {
    name: "mac_step",
    description: "Executes macOS UI step via Accessibility or mouse/keyboard.",
    parameters: {
      type: "object",
      properties: { action: { type: "string" }, ref_id: { type: "string" }, text: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
      required: ["action"],
    },
  },
];

type PendingCall = { id: string; name: string; args: string; signature: string };

export class OpenAICompatProvider implements LLMProvider {
  public readonly name: string;
  private readonly settings: CompatSettings;

  constructor(settings: CompatSettings) {
    this.settings = settings;
    this.name = settings.name;
  }

  public isConfigured(): boolean {
    return Boolean(this.settings.apiKey) || Boolean(this.settings.authConfigured?.()) || this.useMock();
  }

  private useMock(): boolean {
    return this.settings.mock ?? config.mockUpstream;
  }

  public async *streamTurn(request: BrainTurnRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const model = request.model || this.settings.defaultModel;
    if (this.useMock()) {
      yield* this.mockStream(request, model);
      return;
    }

    const messages: Array<Record<string, unknown>> = [{ role: "system", content: this.buildSystemPrompt(request) }, ...toOpenAIMessages(request.history ?? [], { geminiThoughtSignatures: this.name === "gemini" })];
    const userContents: Array<Record<string, unknown>> = [];
    if (request.screenshot_base64) {
      userContents.push({ type: "image_url", image_url: { url: `data:image/png;base64,${request.screenshot_base64}` } });
    }
    if (request.prompt) userContents.push({ type: "text", text: request.prompt });
    if (userContents.length > 0) messages.push({ role: "user", content: userContents });

    let response: Response;
    try {
      const auth = this.settings.authHeaders ? await this.settings.authHeaders() : { authorization: `Bearer ${this.settings.apiKey}` };
      response = await fetch(`${this.settings.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          tools: toOpenAITools(request.tools ?? DEFAULT_TOOLS),
          stream: true,
          stream_options: { include_usage: true },
          ...(this.name === "openai" && request.reasoning_effort ? { reasoning_effort: request.reasoning_effort } : {}),
          ...(this.name === "openai" && request.service_tier ? { service_tier: request.service_tier === "fast" ? "priority" : request.service_tier } : {}),
        }),
        signal: AbortSignal.timeout(this.settings.timeoutMs ?? 300_000),
      });
    } catch (err) {
      CircuitBreaker.shared.recordFailure(this.name);
      throw err;
    }

    if (!response.ok) {
      CircuitBreaker.shared.recordFailure(this.name, response.status);
      throw new UpstreamError(this.name, response.status, await response.text());
    }
    if (!response.body) {
      CircuitBreaker.shared.recordFailure(this.name);
      throw new Error(`No response body received from ${this.name} upstream`);
    }
    CircuitBreaker.shared.recordSuccess(this.name);

    const pending = new Map<number, PendingCall>();
    let finish: string | null = null;
    let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
    let streamedChars = 0;
    let sawEnd = false;

    for await (const payload of readSsePayloads(response.body)) {
      if (payload === "[DONE]") {
        sawEnd = true;
        break;
      }
      let chunk: any;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue; // partial or non-JSON keep-alive line
      }
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) {
        streamedChars += delta.content.length;
        yield { event: "delta", data: { type: "text_delta", text: delta.content } };
      }
      for (const tc of delta?.tool_calls ?? []) {
        const index = typeof tc.index === "number" ? tc.index : 0;
        const entry = pending.get(index) ?? { id: "", name: "", args: "", signature: "" };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name = tc.function.name;
        if (tc.function?.arguments) entry.args += tc.function.arguments;
        const signature = tc.extra_content?.google?.thought_signature;
        if (typeof signature === "string" && signature) entry.signature = signature;
        pending.set(index, entry);
      }
    }

    if (!sawEnd && finish === null) throw new Error(`${this.name} stream ended before completion`);

    const calls = [...pending.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
    for (const call of calls) {
      let parameters: Record<string, any> = {};
      try {
        parameters = call.args ? JSON.parse(call.args) : {};
      } catch {
        parameters = { raw: call.args };
      }
      yield { event: "tool_call", data: { tool: call.name, call_id: call.id || `call_${crypto.randomUUID()}`, parameters, ...(call.signature ? { thought_signature: call.signature } : {}) } };
    }

    const inputTokens = usage?.prompt_tokens ?? Math.ceil(JSON.stringify(messages).length / 4);
    const outputTokens = usage?.completion_tokens ?? Math.ceil(streamedChars / 4);
    yield {
      event: "done",
      data: {
        finish_reason: calls.length > 0 || finish === "tool_calls" ? "tool_use" : finish === "length" ? "length" : "end_turn",
        usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_cost_usd: calculateTurnCostUsd(model, { inputTokens, outputTokens }, request.service_tier) },
      },
    };
  }

  private buildSystemPrompt(request: BrainTurnRequest): string {
    return `You are Hook, an ambient macOS desktop companion. Visual context: ${JSON.stringify(request.visual_context || {})}`;
  }

  private async *mockStream(request: BrainTurnRequest, model: string): AsyncGenerator<StreamChunk, void, unknown> {
    const label = this.name === "openai" ? "OpenAI" : this.name;
    const text = `[${label} Fallback] Processing request through secondary model path.`;
    yield {
      event: "delta",
      data: {
        type: "text_delta",
        text,
      },
    };

    const cost = calculateTurnCostUsd(model, {
      inputTokens: 80,
      outputTokens: 25,
    });

    yield {
      event: "done",
      data: {
        finish_reason: "stop",
        usage: {
          input_tokens: 80,
          output_tokens: 25,
          total_cost_usd: cost,
        },
      },
    };
  }
}

/** The original OpenAI provider, configured from the environment. */
export class OpenAIProvider extends OpenAICompatProvider {
  constructor() {
    super({ name: "openai", ...config.providers.openai });
  }
}
