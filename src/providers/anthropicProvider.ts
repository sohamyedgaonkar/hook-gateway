/**
 * Anthropic Claude Provider with Prompt Caching & SSE Stream Normalization
 * HeyClicky parity: ClaudeSSEFormat, ClaudeProxyChatRequest, ClaudePromptProfile
 */

import { config } from "../config.js";
import { calculateTurnCostUsd } from "../pricing/modelPricing.js";
import { UpstreamError } from "../security/redact.js";
import { CircuitBreaker } from "./circuitBreaker.js";
import type { BrainTurnRequest, LLMProvider, StreamChunk } from "./types.js";
import { readSsePayloads } from "./types.js";
import { toAnthropicMessages, toAnthropicTools } from "./wireFormat.js";

export class AnthropicProvider implements LLMProvider {
  public readonly name = "anthropic";

  public isConfigured(): boolean {
    return Boolean(config.providers.anthropic.apiKey);
  }

  public async *streamTurn(request: BrainTurnRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const model = request.model || config.providers.anthropic.defaultModel;
    const apiKey = config.providers.anthropic.apiKey;

    // If in test/mock mode or no API key configured, yield simulated Anthropic stream
    if (config.mockUpstream || !apiKey) {
      yield* this.mockStream(request, model);
      return;
    }

    // Build system prompt with visual and desktop context
    const systemBlocks: Array<Record<string, any>> = [
      {
        type: "text",
        text: this.buildSystemPrompt(request),
        cache_control: request.prewarm_cache ? { type: "ephemeral" } : undefined,
      },
    ];

    // Build message contents
    const messages: Array<Record<string, any>> = toAnthropicMessages(request.history ?? []);

    const currentTurnContent: Array<Record<string, any>> = [];
    if (request.screenshot_base64) {
      currentTurnContent.push({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: request.screenshot_base64,
        },
      });
    }

    if (request.prompt) {
      currentTurnContent.push({
        type: "text",
        text: request.prompt,
      });
    }

    if (currentTurnContent.length > 0) {
      messages.push({ role: "user", content: currentTurnContent });
    }

    // Tools definition
    const tools = request.tools ? toAnthropicTools(request.tools) : this.defaultTools();

    const requestBody = {
      model,
      max_tokens: 4096,
      system: systemBlocks,
      messages,
      tools,
      stream: true,
    };

    try {
      const response = await fetch(`${config.providers.anthropic.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "prompt-caching-2024-07-31",
          "content-type": "application/json",
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        CircuitBreaker.shared.recordFailure(this.name, response.status);
        const errText = await response.text();
        throw new UpstreamError("Anthropic", response.status, errText);
      }

      CircuitBreaker.shared.recordSuccess(this.name);

      if (!response.body) {
        throw new Error("No response body received from Anthropic upstream");
      }

      let currentToolCall: { id: string; name: string; inputBuffer: string } | null = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;

      for await (const jsonStr of readSsePayloads(response.body)) {
        if (jsonStr === "[DONE]") continue;

        try {
          const event = JSON.parse(jsonStr);

            switch (event.type) {
              case "message_start":
                if (event.message?.usage) {
                  inputTokens = event.message.usage.input_tokens || 0;
                  cacheReadTokens = event.message.usage.cache_read_input_tokens || 0;
                  if (cacheReadTokens > 0) {
                    yield {
                      event: "prewarm",
                      data: {
                        cache_hit: true,
                        tokens_saved: cacheReadTokens,
                        cache_read_input_tokens: cacheReadTokens,
                      },
                    };
                  }
                }
                break;

              case "content_block_start":
                if (event.content_block?.type === "tool_use") {
                  currentToolCall = {
                    id: event.content_block.id,
                    name: event.content_block.name,
                    inputBuffer: "",
                  };
                }
                break;

              case "content_block_delta":
                if (event.delta?.type === "text_delta" && event.delta.text) {
                  yield {
                    event: "delta",
                    data: {
                      type: "text_delta",
                      text: event.delta.text,
                    },
                  };
                } else if (event.delta?.type === "input_json_delta" && currentToolCall) {
                  currentToolCall.inputBuffer += event.delta.partial_json;
                }
                break;

              case "content_block_stop":
                if (currentToolCall) {
                  let parsedParams: Record<string, any> = {};
                  try {
                    parsedParams = JSON.parse(currentToolCall.inputBuffer);
                  } catch (_err) {
                    // Fallback to raw buffer string when JSON decoding fails
                    parsedParams = { raw: currentToolCall.inputBuffer };
                  }
                  yield {
                    event: "tool_call",
                    data: {
                      tool: currentToolCall.name,
                      call_id: currentToolCall.id,
                      parameters: parsedParams,
                    },
                  };
                  currentToolCall = null;
                }
                break;

              case "message_delta":
                if (event.usage) {
                  outputTokens = event.usage.output_tokens || 0;
                }
                const stopReason = event.delta?.stop_reason || "end_turn";
                const totalCostUsd = calculateTurnCostUsd(model, {
                  inputTokens,
                  outputTokens,
                  cacheReadTokens,
                });

                yield {
                  event: "done",
                  data: {
                    finish_reason: stopReason,
                    usage: {
                      input_tokens: inputTokens,
                      output_tokens: outputTokens,
                      cache_read_input_tokens: cacheReadTokens,
                      total_cost_usd: totalCostUsd,
                    },
                  },
                };
                break;
            }
          } catch (_err) {
            // Non-JSON line ignored
          }
        }
    } catch (err: any) {
      CircuitBreaker.shared.recordFailure(this.name);
      throw err;
    }
  }

  private buildSystemPrompt(request: BrainTurnRequest): string {
    let prompt = "You are Hook, an ambient macOS desktop AI assistant paired directly with the user.\n";
    if (request.visual_context) {
      const vc = request.visual_context;
      prompt += "\n## Desktop Visual & Accessibility Context\n";
      if (vc.frontmost_app) {
        prompt += `- Active Application: ${vc.frontmost_app.name ?? "unknown"} (bundle: ${vc.frontmost_app.bundle_id ?? "unknown"}, PID: ${vc.frontmost_app.pid ?? 0})\n`;
      }
      if (vc.window_title) {
        prompt += `- Focused Window: "${vc.window_title}"\n`;
      }
      if (vc.window_bounds) {
        prompt += `- Window Bounds: {x: ${vc.window_bounds.x}, y: ${vc.window_bounds.y}, w: ${vc.window_bounds.width}, h: ${vc.window_bounds.height}}\n`;
      }
      if (vc.ax_tree_summary) {
        prompt += `- Accessibility Hierarchy: ${vc.ax_tree_summary}\n`;
      }
      if ((vc.ocr_extracted_text?.length ?? 0) > 0) {
        prompt += `- On-Screen Visible Text: ${vc.ocr_extracted_text?.map((t) => t.text).join(" | ") ?? ""}\n`;
      }
    }
    return prompt;
  }

  private defaultTools(): Array<Record<string, any>> {
    return [
      {
        name: "mac_step",
        description: "Controls the macOS screen via Accessibility reference or coordinate dispatch.",
        input_schema: {
          type: "object",
          properties: {
            action: { type: "string", description: "Action type: click, type_text, snapshot, get_active_app" },
            ref_id: { type: "string", description: "Element reference like @button_12" },
            text: { type: "string", description: "Text value to type" },
            x: { type: "number", description: "Screen X coordinate" },
            y: { type: "number", description: "Screen Y coordinate" },
          },
          required: ["action"],
        },
      },
    ];
  }

  private async *mockStream(request: BrainTurnRequest, model: string): AsyncGenerator<StreamChunk, void, unknown> {
    // 1. Prewarm event
    if (request.prewarm_cache) {
      yield {
        event: "prewarm",
        data: {
          cache_hit: true,
          tokens_saved: 4120,
          cache_read_input_tokens: 4120,
        },
      };
    }

    // 2. Text Delta stream
    const chunks = [
      "I have analyzed the current screen. ",
      "I will execute the requested desktop step.",
    ];

    for (const chunk of chunks) {
      yield {
        event: "delta",
        data: {
          type: "text_delta",
          text: chunk,
        },
      };
    }

    // 3. Tool call, unless the agent loop already ran one: with a tool result in the history the mock answers
    // in text, so a scripted turn ends instead of looping until the harness gives up.
    const hasToolResult = (request.history ?? []).some((m) => m.role === "tool");
    if (!hasToolResult) {
      yield {
        event: "tool_call",
        data: {
          tool: "mac_step",
          call_id: `call_${crypto.randomUUID().substring(0, 8)}`,
          parameters: {
            action: "click",
            x: request.visual_context?.window_bounds?.x ?? 200,
            y: request.visual_context?.window_bounds?.y ?? 200,
          },
        },
      };
    } else {
      yield { event: "delta", data: { type: "text_delta", text: " Done." } };
    }

    // 4. Done event with token accounting
    const inputTokens = 128;
    const outputTokens = 46;
    const cacheTokens = request.prewarm_cache ? 4120 : 0;
    const cost = calculateTurnCostUsd(model, {
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheTokens,
    });

    yield {
      event: "done",
      data: {
        finish_reason: "end_turn",
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheTokens,
          total_cost_usd: cost,
        },
      },
    };
  }
}
