/**
 * Serves the Codex agent harness's Responses API calls from Gemini. The request is translated to Gemini's
 * OpenAI-compatible chat endpoint (AI Studio with a key, otherwise Vertex with a service-account token) and the
 * chat stream is translated back into Responses events, so the harness needs no change to run on Gemini.
 */

import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { googleTokens, vertexOpenAiBaseUrl, vertexSettings } from "../providers/googleAuth.js";
import { redactSecrets } from "../security/redact.js";

const AI_STUDIO_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

type Json = Record<string, any>;

export interface GeminiUsage {
  input_tokens: number;
  output_tokens: number;
}

const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
};

/** Responses `input` + `instructions` -> chat `messages`. Reasoning items and hosted tools have no Gemini equivalent and are dropped. */
export function toChatMessages(body: Json): Json[] {
  const messages: Json[] = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) messages.push({ role: "system", content: body.instructions });
  const input = typeof body.input === "string" ? [{ type: "message", role: "user", content: body.input }] : Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    if (item?.type === "function_call") {
      const call = { id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments ?? "{}" } };
      const last = messages.at(-1);
      if (last?.role === "assistant" && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (item?.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "") });
    } else if (item?.type === "message" || (item?.role && item.content !== undefined)) {
      const role = item.role === "developer" || item.role === "system" ? "system" : item.role === "assistant" ? "assistant" : "user";
      messages.push({ role, content: contentText(item.content) });
    }
  }
  return messages;
}

export function toChatTools(tools: unknown): Json[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const fns = tools
    .filter((t: any) => t?.type === "function" && typeof t.name === "string")
    .map((t: any) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } } }));
  return fns.length ? fns : undefined;
}

export function buildChatRequest(body: Json, upstreamModel: string): Json {
  const req: Json = { model: upstreamModel, messages: toChatMessages(body), stream: true, stream_options: { include_usage: true } };
  const tools = toChatTools(body.tools);
  if (tools) req.tools = tools;
  if (typeof body.temperature === "number") req.temperature = body.temperature;
  if (typeof body.max_output_tokens === "number") req.max_tokens = body.max_output_tokens;
  const effort = body.reasoning?.effort;
  if (effort === "low" || effort === "medium" || effort === "high") req.reasoning_effort = effort;
  return req;
}

interface ToolAcc {
  id: string;
  callId: string;
  name: string;
  args: string;
}

/** Turns chat-completion stream chunks into Responses events; `emit` receives each event and `finish` the final response. */
export class ResponsesAssembler {
  readonly id = `resp_${randomUUID().replace(/-/g, "")}`;
  private text = "";
  private messageId = `msg_${randomUUID().replace(/-/g, "")}`;
  private textOpen = false;
  private tools = new Map<number, ToolAcc>();
  private order: Array<{ kind: "text" } | { kind: "tool"; index: number }> = [];
  usage: GeminiUsage = { input_tokens: 0, output_tokens: 0 };

  constructor(private readonly model: string, private readonly emit: (event: Json) => void) {}

  start() {
    this.emit({ type: "response.created", response: { id: this.id, object: "response", status: "in_progress", model: this.model, output: [] } });
  }

  private outputIndex(entry: { kind: "text" } | { kind: "tool"; index: number }): number {
    return this.order.findIndex((o) => o.kind === entry.kind && (o.kind === "text" || (entry.kind === "tool" && o.index === entry.index)));
  }

  push(chunk: Json) {
    if (chunk?.usage) {
      this.usage = { input_tokens: Number(chunk.usage.prompt_tokens) || 0, output_tokens: Number(chunk.usage.completion_tokens) || 0 };
    }
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content) {
      if (!this.textOpen) {
        this.textOpen = true;
        this.order.push({ kind: "text" });
        const output_index = this.outputIndex({ kind: "text" });
        this.emit({ type: "response.output_item.added", output_index, item: { type: "message", id: this.messageId, status: "in_progress", role: "assistant", content: [] } });
        this.emit({ type: "response.content_part.added", output_index, item_id: this.messageId, content_index: 0, part: { type: "output_text", text: "" } });
      }
      this.text += delta.content;
      this.emit({ type: "response.output_text.delta", output_index: this.outputIndex({ kind: "text" }), item_id: this.messageId, content_index: 0, delta: delta.content });
    }
    for (const tc of delta.tool_calls ?? []) {
      const index = Number(tc.index ?? 0);
      let acc = this.tools.get(index);
      if (!acc) {
        acc = { id: `fc_${randomUUID().replace(/-/g, "")}`, callId: tc.id || `call_${randomUUID().replace(/-/g, "")}`, name: tc.function?.name ?? "", args: "" };
        this.tools.set(index, acc);
        this.order.push({ kind: "tool", index });
        this.emit({
          type: "response.output_item.added",
          output_index: this.outputIndex({ kind: "tool", index }),
          item: { type: "function_call", id: acc.id, call_id: acc.callId, name: acc.name, arguments: "", status: "in_progress" },
        });
      } else if (tc.function?.name && !acc.name) acc.name = tc.function.name;
      const piece = tc.function?.arguments;
      if (typeof piece === "string" && piece) {
        acc.args += piece;
        this.emit({ type: "response.function_call_arguments.delta", output_index: this.outputIndex({ kind: "tool", index }), item_id: acc.id, delta: piece });
      }
    }
  }

  /** Closes open items and returns the completed response object. */
  finish(): Json {
    const output: Json[] = [];
    this.order.forEach((entry, output_index) => {
      if (entry.kind === "text") {
        const item = { type: "message", id: this.messageId, status: "completed", role: "assistant", content: [{ type: "output_text", text: this.text, annotations: [] }] };
        this.emit({ type: "response.output_text.done", output_index, item_id: this.messageId, content_index: 0, text: this.text });
        this.emit({ type: "response.content_part.done", output_index, item_id: this.messageId, content_index: 0, part: item.content[0] });
        this.emit({ type: "response.output_item.done", output_index, item });
        output.push(item);
      } else {
        const acc = this.tools.get(entry.index)!;
        const args = acc.args || "{}";
        const item = { type: "function_call", id: acc.id, call_id: acc.callId, name: acc.name, arguments: args, status: "completed" };
        this.emit({ type: "response.function_call_arguments.done", output_index, item_id: acc.id, arguments: args });
        this.emit({ type: "response.output_item.done", output_index, item });
        output.push(item);
      }
    });
    const response = {
      id: this.id,
      object: "response",
      status: "completed",
      model: this.model,
      output,
      usage: { ...this.usage, total_tokens: this.usage.input_tokens + this.usage.output_tokens },
    };
    this.emit({ type: "response.completed", response });
    return response;
  }
}

async function upstreamTarget(): Promise<{ url: string; headers: Record<string, string>; prefix: string }> {
  const { apiKey } = config.providers.gemini;
  if (apiKey) {
    const base = process.env.GEMINI_BASE_URL || AI_STUDIO_BASE;
    return { url: `${base}/chat/completions`, headers: { authorization: `Bearer ${apiKey}` }, prefix: "" };
  }
  const v = vertexSettings();
  if (!v || !googleTokens.isConfigured()) throw new Error("No Gemini credential is configured on the gateway.");
  return { url: `${vertexOpenAiBaseUrl(v)}/chat/completions`, headers: await googleTokens.authHeaders(), prefix: "google/" };
}

export function geminiConfigured(): boolean {
  return Boolean(config.providers.gemini.apiKey) || (vertexSettings() !== null && googleTokens.isConfigured());
}

/** Calls Gemini for a Responses request. Returns an SSE Response when `stream`, otherwise the final response as JSON. */
export async function serveGeminiResponses(
  body: Json,
  record: (usage: GeminiUsage) => Promise<void>
): Promise<Response> {
  const model = String(body.model);
  const fail = (status: number, message: string) =>
    new Response(JSON.stringify({ error: { message: redactSecrets(message), type: "server_error" } }), { status, headers: { "content-type": "application/json" } });

  let upstream: Response;
  try {
    const target = await upstreamTarget();
    upstream = await fetch(target.url, {
      method: "POST",
      headers: { ...target.headers, "content-type": "application/json" },
      body: JSON.stringify(buildChatRequest(body, `${target.prefix}${model}`)),
      signal: AbortSignal.timeout(600_000),
    });
  } catch (err) {
    return fail(502, String((err as Error)?.message ?? err));
  }
  if (!upstream.ok || !upstream.body) return fail(upstream.status || 502, await upstream.text().catch(() => "Gemini request failed"));

  const streaming = body.stream === true;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  if (!streaming) {
    const events: Json[] = [];
    const asm = new ResponsesAssembler(model, (e) => events.push(e));
    await consume(upstream.body, decoder, (chunk) => asm.push(chunk));
    const response = asm.finish();
    await record(asm.usage);
    return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: Json) => controller.enqueue(encoder.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
      const asm = new ResponsesAssembler(model, send);
      asm.start();
      try {
        await consume(upstream.body!, decoder, (chunk) => asm.push(chunk));
        asm.finish();
        await record(asm.usage);
      } catch (err) {
        send({ type: "response.failed", response: { id: asm.id, status: "failed", error: { message: redactSecrets(String((err as Error)?.message ?? err)) } } });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } });
}

async function consume(stream: ReadableStream<Uint8Array>, decoder: TextDecoder, onChunk: (chunk: Json) => void): Promise<void> {
  let pending = "";
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      onChunk(JSON.parse(data));
    } catch {
      // A malformed chunk is skipped rather than failing the whole turn.
    }
  };
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(part, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    lines.forEach(handle);
  }
  handle(pending);
}
