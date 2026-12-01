import { assertSafeBaseUrl } from "./providers.js";
import { providerFetch } from "./http.js";
import { accessToken, type Connection } from "./store.js";

let nextId = 1;

/** Reads a streamable-HTTP MCP reply, which is either plain JSON or a single SSE `data:` event. */
async function readRpc(res: Response): Promise<any> {
  const text = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5)) : {};
  }
  return text ? JSON.parse(text) : {};
}

/** One JSON-RPC call to a user-added MCP server. The URL is re-checked every time so DNS changes cannot reach private hosts. */
export async function mcpCall(conn: Connection, method: string, params: Record<string, unknown> = {}): Promise<any> {
  if (!conn.baseUrl) throw new Error("not_found");
  const url = await assertSafeBaseUrl(conn.baseUrl);
  const token = accessToken(conn);
  const res = await providerFetch(url.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`mcp_http_${res.status}`);
  const rpc = await readRpc(res);
  if (rpc.error) throw new Error(`mcp_error: ${String(rpc.error.message ?? "failed")}`);
  return rpc.result;
}
