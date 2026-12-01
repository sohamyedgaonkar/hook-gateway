import type { MiddlewareHandler } from "hono";
import { redactSecrets } from "../security/redact.js";

/** Verbose request/response logging for local development. Disabled with HOOK_DEV_LOG=0. */
export const devLogEnabled = process.env.HOOK_DEV_LOG !== "0";

const stamp = () => new Date().toISOString().slice(11, 23);

export function devLog(scope: string, message: string, extra?: unknown): void {
  if (!devLogEnabled) return;
  const tail = extra === undefined ? "" : ` ${redactSecrets(typeof extra === "string" ? extra : JSON.stringify(extra))}`;
  console.log(`${stamp()} [${scope}] ${redactSecrets(message)}${tail}`);
}

const safeUrl = (raw: string): string => {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return raw;
  }
};

let counter = 0;

/** Logs every inbound API call: method, path, user, status and duration. */
export const requestLogger: MiddlewareHandler = async (c, next) => {
  if (!devLogEnabled) return next();
  const id = ++counter;
  const started = Date.now();
  const len = c.req.header("content-length");
  devLog("http", `#${id} → ${c.req.method} ${c.req.path}`, `auth=${c.req.header("authorization") ? "bearer" : "none"}${len ? ` body=${len}B` : ""}`);
  try {
    await next();
  } catch (err) {
    devLog("http", `#${id} ✗ ${c.req.method} ${c.req.path} threw`, String((err as Error)?.message ?? err));
    throw err;
  }
  const user = (c.get as (k: string) => unknown)("userId");
  devLog("http", `#${id} ← ${c.res.status} ${c.req.method} ${c.req.path} ${Date.now() - started}ms`, user ? `user=${String(user)}` : undefined);
};

/** Logs every outbound call the gateway makes to model providers and other APIs. */
export function installOutboundLogging(): void {
  if (!devLogEnabled) return;
  const original = globalThis.fetch;
  if ((original as unknown as { __devLogged?: boolean }).__devLogged) return;
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
    const started = Date.now();
    devLog("upstream", `→ ${method} ${safeUrl(url)}`);
    try {
      const res = await original(input as RequestInfo, init);
      devLog("upstream", `← ${res.status} ${method} ${safeUrl(url)} ${Date.now() - started}ms`);
      return res;
    } catch (err) {
      devLog("upstream", `✗ ${method} ${safeUrl(url)} ${Date.now() - started}ms`, String((err as Error)?.message ?? err));
      throw err;
    }
  }) as typeof fetch;
  (wrapped as unknown as { __devLogged: boolean }).__devLogged = true;
  globalThis.fetch = wrapped;
}
