/**
 * Gateway LLM Provider Type Definitions & Unified SSE Chunk Schemas
 * Aligned 1:1 with HeyClicky /brain/turn streaming protocol.
 */

export interface VisualContext {
  frontmost_app?: {
    name?: string;
    bundle_id?: string;
    pid?: number;
  };
  window_title?: string;
  window_bounds?: { x: number; y: number; width: number; height: number };
  ocr_extracted_text?: Array<{ text: string; box?: number[] }>;
  ax_tree_summary?: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, any>;
  /** Gemini's opaque reasoning token for this call; it must be echoed back with the call on the next request. */
  thought_signature?: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string | Array<Record<string, any>> | null;
  /** On an assistant message: the tool calls it made. */
  tool_calls?: ToolCallRecord[];
  /** On a tool message: which call it answers. */
  tool_call_id?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface BrainTurnRequest {
  /** Agent turn lease this model call is charged to. */
  lease_id?: string;
  prompt?: string;
  model?: string;
  /** Set by the router from the model catalog; clients cannot choose them. */
  reasoning_effort?: string;
  service_tier?: "fast" | "ultrafast";
  prewarm_cache?: boolean;
  visual_context?: VisualContext;
  screenshot_base64?: string;
  history?: ChatMessage[];
  tools?: ToolDefinition[];
}

export type StreamChunk =
  | {
      event: "prewarm";
      data: {
        cache_hit: boolean;
        tokens_saved: number;
        cache_read_input_tokens?: number;
      };
    }
  | {
      event: "delta";
      data: {
        type: "text_delta";
        text: string;
      };
    }
  | {
      event: "tool_call";
      data: {
        tool: string;
        call_id: string;
        parameters: Record<string, any>;
        thought_signature?: string;
      };
    }
  | {
      event: "done";
      data: {
        finish_reason: "end_turn" | "tool_use" | "stop" | "length";
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens?: number;
          total_cost_usd: number;
        };
      };
    }
  | {
      event: "error";
      data: {
        error: string;
        code?: string;
      };
    };

export interface LLMProvider {
  name: string;
  /** False when this provider has no credentials. Optional so test doubles stay small. */
  isConfigured?(): boolean;
  streamTurn(request: BrainTurnRequest): AsyncGenerator<StreamChunk, void, unknown>;
}

/**
 * Shared SSE line reader that decodes a streaming byte response and yields individual `data:` payloads.
 */
export async function* readSsePayloads(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        yield trimmed.substring(6).trim();
      }
    }
  }
}


