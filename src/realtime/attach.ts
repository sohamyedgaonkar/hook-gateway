import type { Server } from "node:http";
import { WebSocket } from "ws";
import type { Hono } from "hono";
import { config } from "../config.js";
import { finishRealtimeSession } from "../routes/realtime.js";
import type { GatewayEnv } from "../types.js";
import { connectGeminiLive, createGeminiLiveAdapter, realtimeProvider } from "./geminiLive.js";
import { createRealtimeUpgradeHandler, type UpstreamConnection } from "./relay.js";

/** Serves the realtime WebSocket relay on the gateway's HTTP server. */
export function attachRealtimeRelay(server: Server, app: Hono<GatewayEnv>): void {
  const { realtime } = config;
  const handle = createRealtimeUpgradeHandler({
    path: realtime.path,
    maxSessionSeconds: realtime.maxSessionSeconds,
    maxMessageBytes: realtime.maxMessageBytes,
    // Opening a session through the normal HTTP stack applies auth, user-only scope, the version gate and rate limits.
    admit: async (req) => {
      const headers = new Headers();
      for (const name of ["authorization", "x-hook-device-id", "x-hook-app-version", "x-forwarded-for"]) {
        const v = req.headers[name];
        if (typeof v === "string") headers.set(name, v);
      }
      if (!headers.has("x-forwarded-for") && req.socket.remoteAddress) headers.set("x-forwarded-for", req.socket.remoteAddress);
      const res = await app.fetch(new Request("http://gateway/agent/realtime/session", { method: "POST", headers }));
      if (!res.ok) return null;
      const body = (await res.json()) as { sessionId?: string };
      return body.sessionId ? { sessionId: body.sessionId } : null;
    },
    connectUpstream: async (): Promise<WebSocket | UpstreamConnection> => {
      if (realtimeProvider() === "gemini") {
        const { ws, settings } = await connectGeminiLive();
        return { ws, adapter: (io) => createGeminiLiveAdapter(io, settings) };
      }
      const apiKey = config.providers.openai.apiKey;
      if (!apiKey) throw new Error("realtime provider is not configured");
      return new WebSocket(`${realtime.upstreamUrl}?model=${encodeURIComponent(realtime.model)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    },
    onSessionClose: finishRealtimeSession,
  });

  server.on("upgrade", (req, socket, head) => {
    handle(req, socket, head)
      .then((handled) => {
        if (!handled) socket.destroy();
      })
      .catch(() => socket.destroy());
  });
}
