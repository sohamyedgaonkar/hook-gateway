/**
 * POST /agent/search: a Google-grounded web search for the agent. Returns an answer and its sources so the agent
 * does not have to fetch pages itself. The provider key never leaves the gateway.
 */

import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { formatSearchText, runSearch, searchDeps, SEARCH_MAX_QUERY_CHARS } from "../search/geminiSearch.js";
import { UpstreamError } from "../security/redact.js";

export const searchRouter = new Hono<GatewayEnv>();

// Searches are not part of the message quota, so cap them per user to bound provider spend.
const SEARCH_CAP_PER_HOUR = 200;
const searchHits = new Map<string, number[]>();
export function resetSearchLimits() { searchHits.clear(); }
function overSearchCap(userId: string): boolean {
  const now = Date.now();
  const recent = (searchHits.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= SEARCH_CAP_PER_HOUR) { searchHits.set(userId, recent); return true; }
  recent.push(now);
  searchHits.set(userId, recent);
  return false;
}

searchRouter.post("/", async (c) => {
  if (overSearchCap(String(c.get("userId") ?? "anonymous"))) return c.json({ code: "search_rate_limited", message: "Too many searches this hour" }, 429);
  const body = await c.req.json().catch(() => null);
  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (!query) return c.json({ code: "invalid_request", message: "query is required" }, 400);
  if (query.length > SEARCH_MAX_QUERY_CHARS) return c.json({ code: "invalid_request", message: `query must be at most ${SEARCH_MAX_QUERY_CHARS} characters` }, 400);
  if (process.env.HOOK_MOCK_UPSTREAM !== "true" && !searchDeps.provider.isConfigured()) {
    return c.json({ code: "search_unavailable", message: "Web search is not configured on this server" }, 503);
  }
  try {
    const result = await runSearch(query);
    return c.json({ ...result, text: formatSearchText(result) });
  } catch (err) {
    if (err instanceof UpstreamError) return c.json({ code: "upstream_error", message: `Search provider error (${err.status})` }, 502);
    console.warn("web search failed", err instanceof Error ? err.message : err);
    return c.json({ code: "no_answer", message: err instanceof Error ? err.message : "Search failed" }, 422);
  }
});
