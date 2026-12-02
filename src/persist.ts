import { GatewayDb } from "./db.js";

// Write-behind mirror for stores that serve from memory. Reads stay synchronous; writes are queued to Postgres
// when it is configured, and everything is reloaded once at startup.
const enabled = () => process.env.NODE_ENV === "production" || Boolean(process.env.HOOK_DB_HOST);
const pool = () => (enabled() ? GatewayDb.shared.pgPool : null);

let ready: Promise<void> | null = null;
function ensure(): Promise<void> {
  const p = pool();
  if (!p) return Promise.resolve();
  ready ??= p
    .query(
      `CREATE TABLE IF NOT EXISTS hook_user_state (
         scope TEXT NOT NULL, user_id TEXT NOT NULL, key TEXT NOT NULL DEFAULT '', value JSONB NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (scope, user_id, key))`,
    )
    .then(() => undefined);
  return ready;
}

export function persistSave(scope: string, userId: string, key: string, value: unknown): void {
  const p = pool();
  if (!p) return;
  void ensure()
    .then(() =>
      p.query(
        `INSERT INTO hook_user_state (scope, user_id, key, value) VALUES ($1,$2,$3,$4::jsonb)
         ON CONFLICT (scope, user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [scope, userId, key, JSON.stringify(value)],
      ),
    )
    .catch((err) => console.error(`[persist] save ${scope} failed:`, (err as Error).message));
}

export function persistDelete(scope: string, userId: string, key: string): void {
  const p = pool();
  if (!p) return;
  void ensure()
    .then(() => p.query("DELETE FROM hook_user_state WHERE scope=$1 AND user_id=$2 AND key=$3", [scope, userId, key]))
    .catch((err) => console.error(`[persist] delete ${scope} failed:`, (err as Error).message));
}

export async function persistLoad(scope: string): Promise<{ userId: string; key: string; value: any }[]> {
  const p = pool();
  if (!p) return [];
  await ensure();
  const res = await p.query("SELECT user_id, key, value FROM hook_user_state WHERE scope = $1", [scope]);
  return res.rows.map((r) => ({ userId: r.user_id, key: r.key, value: r.value }));
}
