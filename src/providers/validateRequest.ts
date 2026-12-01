/** Structural checks for the model-call fields a client controls. Anything a provider would receive must pass here. */

import type { BrainTurnRequest } from "./types.js";

export const MAX_HISTORY_MESSAGES = 500;
export const MAX_TOOLS = 64;
export const MAX_TOOL_CALLS_PER_MESSAGE = 32;
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
// Clients may speak as the user, the model, or a tool result. "system" is reserved for the gateway.
const CLIENT_ROLES = new Set(["user", "assistant", "tool"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Returns a message describing the first problem, or null when the request is acceptable. */
export function validateBrainRequest(body: BrainTurnRequest): string | null {
  if (!isObject(body)) return "request body must be a JSON object";
  const request = body as unknown as Record<string, unknown>;

  if (request.history !== undefined) {
    if (!Array.isArray(request.history)) return "history must be an array";
    if (request.history.length > MAX_HISTORY_MESSAGES) return `history may hold at most ${MAX_HISTORY_MESSAGES} messages`;
    for (const [i, m] of request.history.entries()) {
      if (!isObject(m)) return `history[${i}] must be an object`;
      if (typeof m.role !== "string" || !CLIENT_ROLES.has(m.role)) return `history[${i}].role must be user, assistant or tool`;
      if (!(m.content === null || typeof m.content === "string" || Array.isArray(m.content))) return `history[${i}].content must be a string, an array or null`;
      if (m.role === "tool" && (typeof m.tool_call_id !== "string" || !CALL_ID.test(m.tool_call_id))) return `history[${i}].tool_call_id is required for tool messages`;
      if (m.tool_calls !== undefined) {
        if (m.role !== "assistant") return `history[${i}].tool_calls is only valid on assistant messages`;
        if (!Array.isArray(m.tool_calls) || m.tool_calls.length > MAX_TOOL_CALLS_PER_MESSAGE) return `history[${i}].tool_calls is invalid`;
        for (const [j, c] of m.tool_calls.entries()) {
          if (!isObject(c) || typeof c.id !== "string" || !CALL_ID.test(c.id)) return `history[${i}].tool_calls[${j}].id is invalid`;
          if (typeof c.name !== "string" || !TOOL_NAME.test(c.name)) return `history[${i}].tool_calls[${j}].name is invalid`;
          if (!isObject(c.arguments)) return `history[${i}].tool_calls[${j}].arguments must be an object`;
          if (c.thought_signature !== undefined && (typeof c.thought_signature !== "string" || c.thought_signature.length > 16384)) return `history[${i}].tool_calls[${j}].thought_signature is invalid`;
        }
      }
    }
  }

  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) return "tools must be an array";
    if (request.tools.length > MAX_TOOLS) return `at most ${MAX_TOOLS} tools may be offered`;
    for (const [i, t] of request.tools.entries()) {
      if (!isObject(t) || typeof t.name !== "string" || !TOOL_NAME.test(t.name)) return `tools[${i}].name is invalid`;
      if (typeof t.description !== "string") return `tools[${i}].description must be a string`;
      if (!isObject(t.parameters)) return `tools[${i}].parameters must be an object`;
    }
  }
  return null;
}
