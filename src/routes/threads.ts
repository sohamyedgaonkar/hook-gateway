import { Hono } from "hono";
import type { Context } from "hono";
import { AgentMessageRateLimitedError, sharedAgentMessageService } from "../threads/agentMessageService.js";
import type { AgentMessage, AgentMessageInput } from "../threads/agentMessageStore.js";
import { HeuristicThreadLabeler, titleFromPrompt, type LaunchResult, type ThreadLabeler } from "../threads/threadLabeler.js";
import type { GatewayEnv } from "../types.js";

/** Swappable in tests; a future model-backed labeler plugs in here. */
export const threadDeps = {
  labeler: new HeuristicThreadLabeler() as ThreadLabeler,
  messages: sharedAgentMessageService,
};

export const threadsRouter = new Hono<GatewayEnv>();

const MAX_PROMPT = 20000;
const MAX_CONTENT = 100000;
const MAX_ID = 128;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

const invalid = (c: Context, message: string) => c.json({ code: "invalid_request", message }, 400);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyString = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\u0000");
const isOptionalString = (v: unknown, max: number) => v === undefined || v === null || nonEmptyString(v, max);

async function readObject(c: Context): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  return isObject(body) ? body : null;
}

threadsRouter.post("/codex-thread-launch", async (c) => {
  const body = await readObject(c);
  if (!body) return invalid(c, "Expected a JSON object body.");
  const { user_prompt, is_fresh_thread, launch_source } = body;
  if (!nonEmptyString(user_prompt, MAX_PROMPT) || !user_prompt.trim()) return invalid(c, `user_prompt must be 1-${MAX_PROMPT} characters.`);
  if (typeof is_fresh_thread !== "boolean") return invalid(c, "is_fresh_thread must be a boolean.");
  if (launch_source !== "voice" && launch_source !== "text") return invalid(c, "launch_source must be voice or text.");

  const request = { userPrompt: user_prompt, isFreshThread: is_fresh_thread, launchSource: launch_source } as const;
  let result: LaunchResult;
  try {
    result = await threadDeps.labeler.launch(request);
  } catch {
    result = await new HeuristicThreadLabeler().launch(request);
  }
  return c.json({ spoken_start_cue: result.spokenStartCue, text_start_cue: result.textStartCue, title: result.title });
});

threadsRouter.post("/codex-thread-title", async (c) => {
  const body = await readObject(c);
  if (!body) return invalid(c, "Expected a JSON object body.");
  if (!nonEmptyString(body.thread_id, MAX_ID)) return invalid(c, `thread_id must be 1-${MAX_ID} characters.`);

  let text: string | null = null;
  if (body.prompt !== undefined) {
    text = nonEmptyString(body.prompt, MAX_PROMPT) && body.prompt.trim() ? body.prompt : null;
  } else if (Array.isArray(body.messages)) {
    const firstUser = body.messages.find((m) => isObject(m) && m.role === "user" && nonEmptyString(m.content, MAX_PROMPT) && m.content.trim());
    text = firstUser ? (firstUser as { content: string }).content : null;
  }
  if (!text) return invalid(c, "Provide prompt or a messages array containing a user message.");

  let title: string;
  try {
    title = await threadDeps.labeler.title(text);
  } catch {
    title = titleFromPrompt(text);
  }
  return c.json({ thread_id: body.thread_id, title });
});

const toWire = (m: AgentMessage) => ({
  id: m.id,
  seq: m.seq,
  thread_id: m.threadId,
  role: m.role,
  content: m.content,
  is_follow_up: m.isFollowUp,
  is_demo: m.isDemo,
  is_proactive: m.isProactive,
  proactive_suggestion_id: m.proactiveSuggestionId,
  created_at: m.createdAt.toISOString(),
});

threadsRouter.post("/agent-messages", async (c) => {
  const body = await readObject(c);
  if (!body) return invalid(c, "Expected a JSON object body.");
  if (body.role !== "user" && body.role !== "assistant" && body.role !== "system") return invalid(c, "role must be user, assistant or system.");
  if (!nonEmptyString(body.content, MAX_CONTENT)) return invalid(c, `content must be 1-${MAX_CONTENT} characters without NUL.`);
  if (typeof body.is_follow_up !== "boolean" || typeof body.is_demo !== "boolean") return invalid(c, "is_follow_up and is_demo must be booleans.");
  if (!isOptionalString(body.thread_id, MAX_ID)) return invalid(c, `thread_id must be 1-${MAX_ID} characters.`);
  if (!isOptionalString(body.client_message_id, MAX_ID)) return invalid(c, `client_message_id must be 1-${MAX_ID} characters.`);
  if (body.is_proactive !== undefined && body.is_proactive !== null && typeof body.is_proactive !== "boolean") return invalid(c, "is_proactive must be a boolean.");
  const suggestion = body.proactive_suggestion_id;
  if (suggestion !== undefined && suggestion !== null && !(typeof suggestion === "number" && Number.isSafeInteger(suggestion))) {
    return invalid(c, "proactive_suggestion_id must be an integer.");
  }

  const input: AgentMessageInput = {
    threadId: (body.thread_id as string | null | undefined) ?? null,
    role: body.role,
    content: body.content,
    isFollowUp: body.is_follow_up,
    isDemo: body.is_demo,
    isProactive: (body.is_proactive as boolean | null | undefined) ?? null,
    proactiveSuggestionId: (suggestion as number | null | undefined) ?? null,
    clientMessageId: (body.client_message_id as string | null | undefined) ?? null,
  };
  try {
    const { message, duplicate } = await threadDeps.messages.log(c.get("userId"), input);
    return c.json({ id: message.id, thread_id: message.threadId, created_at: message.createdAt.toISOString(), duplicate });
  } catch (err) {
    if (err instanceof AgentMessageRateLimitedError) {
      return c.json({ code: "agent_messages_rate_limited", message: err.message }, 429, { "Retry-After": "3600" });
    }
    throw err;
  }
});

threadsRouter.get("/agent-messages", async (c) => {
  const limitParam = c.req.query("limit");
  let limit = DEFAULT_PAGE;
  if (limitParam !== undefined) {
    if (!/^\d+$/.test(limitParam) || Number(limitParam) < 1) return invalid(c, "limit must be a positive integer.");
    limit = Math.min(Number(limitParam), MAX_PAGE);
  }
  const beforeParam = c.req.query("before");
  if (beforeParam !== undefined && (!/^\d+$/.test(beforeParam) || Number(beforeParam) < 1)) return invalid(c, "before must be a positive integer.");
  const threadId = c.req.query("thread_id");
  if (threadId !== undefined && !nonEmptyString(threadId, MAX_ID)) return invalid(c, `thread_id must be 1-${MAX_ID} characters.`);

  const page = await threadDeps.messages.list(c.get("userId"), {
    threadId,
    limit,
    beforeSeq: beforeParam === undefined ? undefined : Number(beforeParam),
  });
  return c.json({
    messages: page.messages.map(toWire),
    next_before: page.hasMore ? page.messages[0].seq : null,
  });
});
