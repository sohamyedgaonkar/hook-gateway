import { randomUUID } from "node:crypto";
import { open, seal, type SealedSecret } from "./vault.js";
import type { ProviderId } from "./providers.js";
import { persistDelete, persistLoad, persistSave } from "../persist.js";

export interface Connection {
  id: string;
  userId: string;
  provider: ProviderId | "custom";
  label: string;
  status: "connected" | "revoked";
  access: SealedSecret;
  refresh?: SealedSecret;
  expiresAt: number;
  scopes: string[];
  cloudId?: string;
  baseUrl?: string;
}

const byUser = new Map<string, Map<string, Connection>>();

const persist = (c: Connection) => persistSave("connections", c.userId, c.id, c);

/** Reloads saved connections at startup. Secrets stay sealed, exactly as stored. */
export async function hydrateConnections(): Promise<void> {
  for (const { userId, value } of await persistLoad("connections")) {
    if (!byUser.has(userId)) byUser.set(userId, new Map());
    byUser.get(userId)!.set(value.id, value as Connection);
  }
}

export function listConnections(userId: string): Connection[] {
  return [...(byUser.get(userId)?.values() ?? [])];
}

export function getConnection(userId: string, id: string): Connection | undefined {
  return byUser.get(userId)?.get(id);
}

export function saveConnection(
  userId: string,
  c: Omit<Connection, "id" | "userId" | "access" | "refresh" | "status"> & { access: string; refresh?: string },
): Connection {
  const conn: Connection = {
    ...c,
    id: randomUUID(),
    userId,
    status: "connected",
    access: seal(c.access),
    refresh: c.refresh ? seal(c.refresh) : undefined,
  };
  if (!byUser.has(userId)) byUser.set(userId, new Map());
  const userConns = byUser.get(userId)!;
  if (c.provider !== "custom") {
    for (const existing of [...userConns.values()]) {
      if (existing.provider === c.provider) {
        userConns.delete(existing.id);
        persistDelete("connections", userId, existing.id);
      }
    }
  }
  userConns.set(conn.id, conn);
  persist(conn);
  return conn;
}

export function deleteConnection(userId: string, id: string): boolean {
  const removed = byUser.get(userId)?.delete(id) ?? false;
  if (removed) persistDelete("connections", userId, id);
  return removed;
}

export function accessToken(c: Connection): string {
  return open(c.access);
}

export function updateTokens(c: Connection, access: string, refresh: string | undefined, expiresIn: number): void {
  c.access = seal(access);
  if (refresh) c.refresh = seal(refresh);
  c.expiresAt = Date.now() + expiresIn * 1000;
  c.status = "connected";
  persist(c);
}

export function publicView(c: Connection) {
  return { id: c.id, provider: c.provider, label: c.label, status: c.status, scopes: c.scopes, expires_at: c.expiresAt };
}
