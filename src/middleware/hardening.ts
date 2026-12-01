import type { MiddlewareHandler } from "hono";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 300;
const hits = new Map<string, { count: number; resetAt: number }>();

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  c.header("Cache-Control", "no-store");
};

export const bodyLimit: MiddlewareHandler = async (c, next) => {
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > MAX_BODY_BYTES) return c.json({ error: "payload_too_large" }, 413);
  await next();
};

export const rateLimit: MiddlewareHandler = async (c, next) => {
  const key = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const now = Date.now();
  let entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + WINDOW_MS };
    hits.set(key, entry);
  }
  entry.count += 1;
  if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
  if (entry.count > MAX_PER_WINDOW) {
    c.header("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
    return c.json({ error: "rate_limited" }, 429);
  }
  await next();
};
