/**
 * Conversions from the gateway's provider-neutral conversation shape to each upstream's wire format.
 *
 * Neutral shape: an assistant message may carry `tool_calls: [{id, name, arguments}]`; a `tool` message answers one
 * call through `tool_call_id`. This is what lets the harness run a multi-step tool loop against any provider.
 */

import type { ChatMessage, ToolDefinition } from "./types.js";

export function toOpenAITools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function toOpenAIMessages(history: ChatMessage[], opts: { geminiThoughtSignatures?: boolean } = {}): Array<Record<string, unknown>> {
  return history.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: textOf(m.content) };
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: m.content ?? null,
        tool_calls: m.tool_calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
          ...(opts.geminiThoughtSignatures && typeof c.thought_signature === "string" && c.thought_signature
            ? { extra_content: { google: { thought_signature: c.thought_signature } } }
            : {}),
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export function toAnthropicTools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

/** Anthropic wants every tool result for one assistant turn in a single user message, so consecutive results merge. */
export function toAnthropicMessages(history: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<{ role: string; content: unknown }> = [];
  for (const m of history) {
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) };
      const last = out[out.length - 1];
      if (last && last.role === "user" && Array.isArray(last.content) && last.content.every((b: any) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.tool_calls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      const text = textOf(m.content);
      if (text) blocks.push({ type: "text", text });
      for (const c of m.tool_calls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments ?? {} });
      out.push({ role: "assistant", content: blocks });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

function textOf(content: ChatMessage["content"]): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  return content.map((b) => (typeof b.text === "string" ? b.text : "")).join("");
}
