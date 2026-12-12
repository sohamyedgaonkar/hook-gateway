/**
 * Realtime voice relay: the client never talks to the model provider. It opens a WebSocket to the gateway, which
 * authenticates it and relays frames to the provider's Realtime API using the gateway-held key. The upstream URL and
 * model are fixed server-side, so a client cannot choose them.
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { redactSecrets } from "../security/redact.js";
import { devLog } from "../middleware/devLog.js";

export interface AdapterIo {
  toUpstream: (frame: string) => void;
  toClient: (frame: string) => void;
  canSendGuideFrame: () => boolean;
}

export interface UpstreamConnection {
  ws: WebSocket;
  /** Translates frames between the client protocol and the provider's; absent means a raw pipe. */
  adapter?: (io: AdapterIo) => { fromClient: (text: string) => void; fromUpstream: (text: string) => void };
}

export interface RelayOptions {
  /** Opens the upstream provider connection. Injected so tests never reach a real provider. */
  connectUpstream: () => WebSocket | UpstreamConnection | Promise<WebSocket | UpstreamConnection>;
  maxSessionSeconds: number;
  maxMessageBytes: number;
  onClose?: (summary: { seconds: number; clientBytes: number; upstreamBytes: number }) => void;
}

const CLOSE_GOING_AWAY = 1001;
const CLOSE_TOO_BIG = 1009;
const CLOSE_UPSTREAM = 1011;
const CLOSE_POLICY = 1008;

const size = (data: RawData) =>
  Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data instanceof ArrayBuffer ? data.byteLength : data.length;

/** Pipes frames both ways, queueing client frames until the upstream is open. */
export function relay(client: WebSocket, opts: RelayOptions): void {
  const started = Date.now();
  let clientBytes = 0;
  let upstreamBytes = 0;
  let finished = false;
  const queue: Array<{ data: RawData; binary: boolean }> = [];

  let upstream: WebSocket | null = null;
  let adapter: ReturnType<NonNullable<UpstreamConnection["adapter"]>> | null = null;

  const fail = (err: unknown) => {
    console.warn("[Realtime] upstream connect failed:", redactSecrets(String((err as Error)?.message ?? err)));
    finish(CLOSE_UPSTREAM, "upstream unavailable");
  };

  const finish = (code: number, reason: string) => {
    if (finished) return;
    finished = true;
    devLog("realtime", `session closing: ${reason} (code ${code}); client→up ${clientBytes}B, up→client ${upstreamBytes}B, ${((Date.now() - started) / 1000).toFixed(1)}s`);
    clearTimeout(limit);
    for (const ws of [client, upstream]) {
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close(code, reason);
        } catch {
          ws.terminate();
        }
      }
    }
    opts.onClose?.({ seconds: (Date.now() - started) / 1000, clientBytes, upstreamBytes });
  };

  const limit = setTimeout(() => finish(CLOSE_POLICY, "session time limit"), opts.maxSessionSeconds * 1000);

  const sendUp = (data: RawData | string, binary: boolean) => {
    if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
    else queue.push({ data: data as RawData, binary });
  };

  let clientFrames = 0;
  let upstreamFrames = 0;
  client.on("message", (data, binary) => {
    const n = size(data);
    clientFrames++;
    if (clientFrames <= 3 && !binary) devLog("realtime", `client frame #${clientFrames}: ${n} bytes`);
    if (n > opts.maxMessageBytes) return finish(CLOSE_TOO_BIG, "message too large");
    clientBytes += n;
    if (adapter) adapter.fromClient(data.toString());
    else {
      // Private display messages never enter a pre-connect queue or a raw provider socket.
      const text = data.toString();
      try { if (JSON.parse(text)?.type?.startsWith("guide.display.")) return; } catch { /* raw pipe */ }
      if (upstreamAdapterPending) pendingClient.push(text);
      else sendUp(data, binary);
    }
  });
  let upstreamAdapterPending = true;
  const pendingClient: string[] = [];

  client.on("close", () => finish(CLOSE_GOING_AWAY, "client closed"));
  client.on("error", () => finish(CLOSE_GOING_AWAY, "client error"));

  Promise.resolve()
    .then(() => opts.connectUpstream())
    .then((conn) => {
      if (finished) {
        (conn instanceof WebSocket ? conn : conn.ws).terminate();
        return;
      }
      const raw = conn instanceof WebSocket;
      upstream = raw ? conn : conn.ws;
      const up = upstream;
      if (!raw && conn.adapter) {
        adapter = conn.adapter({
          canSendGuideFrame: () => !finished && up.readyState === WebSocket.OPEN && up.bufferedAmount === 0,
          toUpstream: (frame) => sendUp(frame, false),
          toClient: (frame) => {
            if (client.readyState === WebSocket.OPEN) client.send(frame);
          },
        });
      }
      upstreamAdapterPending = false;
      // Frames that arrived while connecting go through the same path as live ones.
      for (const text of pendingClient.splice(0)) {
        if (adapter) adapter.fromClient(text);
        else sendUp(text, false);
      }
      up.on("open", () => {
        devLog("realtime", "upstream connected");
        for (const m of queue.splice(0)) up.send(m.data, { binary: m.binary });
      });
      up.on("message", (data, binary) => {
        upstreamBytes += size(data);
        upstreamFrames++;
        if (upstreamFrames <= 5) devLog("realtime", `upstream frame #${upstreamFrames}: ${size(data)} bytes`);
        if (adapter) adapter.fromUpstream(data.toString());
        else if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
      });
      up.on("close", (code) => finish(1000, `upstream closed (${code})`));
      up.on("error", (err) => {
        console.warn("[Realtime] upstream error:", redactSecrets(String(err?.message ?? err)));
        finish(CLOSE_UPSTREAM, "upstream error");
      });
    })
    .catch(fail);
}

export interface UpgradeOptions extends Omit<RelayOptions, "onClose"> {
  path: string;
  /** Runs the request through the gateway's normal auth chain; returns the session id or null when rejected. */
  admit: (req: IncomingMessage) => Promise<{ sessionId: string } | null>;
  onSessionClose?: (sessionId: string, seconds: number, used: boolean) => void;
}

/** Handles `Upgrade: websocket` requests for one path on an existing HTTP server. */
export function createRealtimeUpgradeHandler(opts: UpgradeOptions) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxMessageBytes });
  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> => {
    if (new URL(req.url ?? "/", "http://x").pathname !== opts.path) return false;
    const reject = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    let admitted: { sessionId: string } | null = null;
    try {
      admitted = await opts.admit(req);
    } catch {
      reject("500 Internal Server Error");
      return true;
    }
    if (!admitted) {
      reject("401 Unauthorized");
      return true;
    }
    const { sessionId } = admitted;
    devLog("realtime", `client admitted, session ${sessionId}`);
    wss.handleUpgrade(req, socket, head, (client) => {
      relay(client, { ...opts, onClose: (s) => opts.onSessionClose?.(sessionId, s.seconds, s.clientBytes > 0) });
    });
    return true;
  };
}
