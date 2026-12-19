import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { config } from "../config.js";
import type { GatewayEnv } from "../types.js";
import { isProvider, PROVIDERS, type ProviderId } from "../connectors/providers.js";
import { providerFetch } from "../connectors/http.js";
import { deleteConnection, getConnection, listConnections, publicView, saveConnection, updateTokens, accessToken } from "../connectors/store.js";
import { open } from "../connectors/vault.js";
import { mcpCall } from "../connectors/custom.js";
import { assertSafeBaseUrl } from "../connectors/providers.js";
import { CONNECTOR_TOOLS, runConnectorTool } from "../connectors/tools.js";

interface Pending {
  userId: string;
  provider: ProviderId;
  verifier: string;
  expires: number;
}
const pending = new Map<string, Pending>();
const b64u = (b: Buffer) => b.toString("base64url");
function redirectUri(): string {
  if (process.env.HOOK_CONNECTOR_REDIRECT_URI) return process.env.HOOK_CONNECTOR_REDIRECT_URI;
  const publicUrl = process.env.HOOK_PUBLIC_URL;
  if (publicUrl) return `${publicUrl.replace(/\/+$/, "")}/connectors/callback`;
  const envPort = process.env.HOOK_GATEWAY_PORT || process.env.PORT;
  const base = envPort ? `http://localhost:${envPort}` : config.auth.publicUrl;
  return `${base.replace(/\/+$/, "")}/connectors/callback`;
}

async function tokenRequest(provider: ProviderId, params: Record<string, string>) {
  const spec = PROVIDERS[provider];
  const body = new URLSearchParams({
    ...params,
    client_id: process.env[spec.clientIdEnv] ?? "",
    client_secret: process.env[spec.clientSecretEnv] ?? "",
  });
  const res = await providerFetch(spec.tokenUrl, {
    method: "POST",
    // GitHub answers with form-encoded text unless JSON is asked for; the others always send JSON.
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  if (!res.ok) throw new Error(`Token endpoint returned ${res.status}`);
  return (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
}

/** Authenticated routes (mounted behind requireUserToken). */
export const connectorsRouter = new Hono<GatewayEnv>();

connectorsRouter.get("/", (c) => c.json({ integrations: listConnections(c.get("userId")).map(publicView) }));

connectorsRouter.get("/tools", (c) => {
  const connected = new Set(listConnections(c.get("userId")).filter((x) => x.status === "connected").map((x) => x.provider));
  return c.json({
    tools: CONNECTOR_TOOLS.map((t) => ({ name: t.name, provider: t.provider, description: t.description, requires_approval: t.requiresApproval, connected: connected.has(t.provider) })),
  });
});

// The daemon only sets approved:true after the user allowed the action; write tools refuse without it.
connectorsRouter.post("/tools/run", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { tool?: string; args?: Record<string, unknown>; approved?: boolean } | null;
  const tool = CONNECTOR_TOOLS.find((t) => t.name === body?.tool);
  if (!body || !tool) return c.json({ error: "unknown_tool" }, 404);
  const conn = listConnections(c.get("userId")).find((x) => x.provider === tool.provider && x.status === "connected");
  if (!conn) return c.json({ error: "not_connected", provider: tool.provider }, 409);
  try {
    return c.json({ result: await runConnectorTool(c.get("userId"), conn.id, tool.name, body.args ?? {}, body.approved === true) });
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg === "approval_required" ? msg : "tool_failed" }, msg === "approval_required" ? 403 : 502);
  }
});

// User-added MCP servers. The bearer token is sealed in the vault and never returned.
connectorsRouter.post("/custom", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { name?: string; url?: string; token?: string } | null;
  if (!b?.name?.trim() || !b.url) return c.json({ error: "invalid_body" }, 400);
  try {
    await assertSafeBaseUrl(b.url);
  } catch (e) {
    return c.json({ error: "unsafe_url", message: (e as Error).message }, 400);
  }
  const conn = saveConnection(c.get("userId"), { provider: "custom", label: b.name.trim().slice(0, 60), access: b.token ?? "", expiresAt: Number.MAX_SAFE_INTEGER, scopes: [], baseUrl: b.url });
  return c.json(publicView(conn), 201);
});

const customConn = (userId: string, id: string) => {
  const conn = getConnection(userId, id);
  return conn?.provider === "custom" ? conn : undefined;
};

connectorsRouter.get("/custom/:id/tools", async (c) => {
  const conn = customConn(c.get("userId"), c.req.param("id"));
  if (!conn) return c.json({ error: "not_found" }, 404);
  try {
    return c.json({ tools: (await mcpCall(conn, "tools/list")).tools ?? [] });
  } catch (e) {
    return c.json({ error: "tool_failed", message: (e as Error).message }, 502);
  }
});

// Unknown third-party tools always need the user's approval first.
connectorsRouter.post("/custom/:id/call", async (c) => {
  const conn = customConn(c.get("userId"), c.req.param("id"));
  const b = (await c.req.json().catch(() => null)) as { name?: string; args?: Record<string, unknown>; approved?: boolean } | null;
  if (!conn || !b?.name) return c.json({ error: "not_found" }, 404);
  if (b.approved !== true) return c.json({ error: "approval_required" }, 403);
  try {
    return c.json({ result: await mcpCall(conn, "tools/call", { name: b.name, arguments: b.args ?? {} }) });
  } catch (e) {
    return c.json({ error: "tool_failed", message: (e as Error).message }, 502);
  }
});

connectorsRouter.post("/:provider/connect", (c) => {
  const provider = c.req.param("provider");
  if (!isProvider(provider)) return c.json({ error: "unknown_provider" }, 404);
  const spec = PROVIDERS[provider];
  if (!process.env[spec.clientIdEnv] || !process.env[spec.clientSecretEnv]) {
    return c.json({ error: "provider_not_configured", message: `${provider} sign-in is not set up on this server yet.` }, 503);
  }
  const state = b64u(randomBytes(24));
  const verifier = b64u(randomBytes(32));
  pending.set(state, { userId: c.get("userId"), provider, verifier, expires: Date.now() + 10 * 60_000 });
  const url = new URL(spec.authUrl);
  const requestedScopes = [...spec.scopes, ...spec.writeScopes];
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: process.env[spec.clientIdEnv] ?? "",
    redirect_uri: redirectUri(),
    scope: requestedScopes.join(" "),
    state,
    code_challenge: b64u(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    ...spec.extraAuthParams,
  }).toString();
  return c.json({ redirect_url: url.toString(), connection_request_id: state });
});

connectorsRouter.post("/:id/refresh", async (c) => {
  const conn = getConnection(c.get("userId"), c.req.param("id"));
  if (!conn) return c.json({ error: "not_found" }, 404);
  if (conn.provider === "custom" || !conn.refresh) return c.json({ error: "no_refresh_token" }, 400);
  try {
    const t = await tokenRequest(conn.provider, { grant_type: "refresh_token", refresh_token: open(conn.refresh) });
    updateTokens(conn, t.access_token, t.refresh_token, t.expires_in ?? 3600);
    return c.json(publicView(conn));
  } catch {
    conn.status = "revoked";
    return c.json({ error: "refresh_failed", integration: publicView(conn) }, 502);
  }
});

connectorsRouter.delete("/:id", (c) =>
  deleteConnection(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404),
);

/** Public callback: identity comes from the stored `state`, not a bearer token. */
export const connectorsCallbackRouter = new Hono<GatewayEnv>();

connectorsCallbackRouter.get("/callback", async (c) => {
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code");
  const p = pending.get(state);
  pending.delete(state);
  if (!p || p.expires < Date.now() || !code) return c.json({ error: "invalid_state" }, 400);
  try {
    const t = await tokenRequest(p.provider, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(),
      code_verifier: p.verifier,
    });
    let cloudId: string | undefined;
    let label: string = p.provider;
    if (p.provider === "jira") {
      const r = await providerFetch("https://api.atlassian.com/oauth/token/accessible-resources", {
        headers: { authorization: `Bearer ${t.access_token}` },
      });
      const sites = (await r.json()) as { id: string; name: string }[];
      cloudId = sites[0]?.id;
      label = sites[0]?.name ?? label;
    }
    saveConnection(p.userId, {
      provider: p.provider,
      label,
      access: t.access_token,
      refresh: t.refresh_token,
      expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
      scopes: (t.scope ?? [...PROVIDERS[p.provider].scopes, ...PROVIDERS[p.provider].writeScopes].join(" ")).split(" "),
      cloudId,
    });
    return c.html("<p>Connected. You can return to Hook.</p>");
  } catch {
    return c.json({ error: "exchange_failed" }, 502);
  }
});

export { accessToken };
