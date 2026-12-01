/** PostgreSQL auth store. Token rotation and flow consumption are single-statement or row-locked. */

import crypto from "node:crypto";
import type pg from "pg";
import {
  EmailTakenError,
  type AuthFlow,
  type AuthStore,
  type DeviceRecord,
  type NewUser,
  type RefreshRecord,
  type RotateOutcome,
  type UserRecord,
} from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USER_COLS = "id, email, password_hash, google_sub, full_name, avatar_url, email_verified, tier, created_at";
const DEVICE_COLS = "id, user_id, client_device_id, name, platform, created_at, last_seen_at, revoked_at";
const FLOW_COLS =
  "state, app_challenge, google_verifier, nonce, client_device_id, device_name, platform, expires_at, user_id, exchange_hash, consumed_at";

const userFrom = (r: Record<string, any>): UserRecord => ({
  id: r.id,
  email: r.email,
  passwordHash: r.password_hash,
  googleSub: r.google_sub,
  fullName: r.full_name,
  avatarUrl: r.avatar_url,
  emailVerified: r.email_verified,
  tier: r.tier,
  createdAt: new Date(r.created_at),
});

const deviceFrom = (r: Record<string, any>): DeviceRecord => ({
  id: r.id,
  userId: r.user_id,
  clientDeviceId: r.client_device_id,
  name: r.name,
  platform: r.platform,
  createdAt: new Date(r.created_at),
  lastSeenAt: new Date(r.last_seen_at),
  revokedAt: r.revoked_at ? new Date(r.revoked_at) : null,
});

const flowFrom = (r: Record<string, any>): AuthFlow => ({
  state: r.state,
  appChallenge: r.app_challenge,
  googleVerifier: r.google_verifier,
  nonce: r.nonce,
  clientDeviceId: r.client_device_id,
  deviceName: r.device_name,
  platform: r.platform,
  expiresAt: new Date(r.expires_at),
  userId: r.user_id,
  exchangeHash: r.exchange_hash,
  consumedAt: r.consumed_at ? new Date(r.consumed_at) : null,
});

export class PgAuthStore implements AuthStore {
  constructor(private readonly pool: pg.Pool) {}

  async createUser(u: NewUser): Promise<UserRecord> {
    try {
      const res = await this.pool.query(
        `INSERT INTO users (email, password_hash, google_sub, full_name, avatar_url, email_verified)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${USER_COLS}`,
        [u.email, u.passwordHash, u.googleSub, u.fullName, u.avatarUrl, u.emailVerified]
      );
      return userFrom(res.rows[0]);
    } catch (err: any) {
      if (err.code === "23505") throw new EmailTakenError();
      throw err;
    }
  }

  async findUserById(id: string) {
    if (!UUID_RE.test(id)) return null;
    const res = await this.pool.query(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [id]);
    return res.rows[0] ? userFrom(res.rows[0]) : null;
  }

  async setUserTier(userId: string, tier: string) {
    if (!UUID_RE.test(userId)) return false;
    const res = await this.pool.query(`UPDATE users SET tier = $2 WHERE id = $1`, [userId, tier]);
    return (res.rowCount ?? 0) > 0;
  }

  async findUserByEmail(email: string) {
    const res = await this.pool.query(`SELECT ${USER_COLS} FROM users WHERE lower(email) = $1`, [email]);
    return res.rows[0] ? userFrom(res.rows[0]) : null;
  }

  async findUserByGoogleSub(sub: string) {
    const res = await this.pool.query(`SELECT ${USER_COLS} FROM users WHERE google_sub = $1`, [sub]);
    return res.rows[0] ? userFrom(res.rows[0]) : null;
  }

  async linkGoogle(userId: string, sub: string, profile: { fullName: string | null; avatarUrl: string | null }) {
    const res = await this.pool.query(
      `UPDATE users SET
         password_hash = CASE WHEN email_verified THEN password_hash ELSE NULL END,
         google_sub = $2, email_verified = TRUE,
         full_name = COALESCE(full_name, $3), avatar_url = COALESCE(avatar_url, $4), updated_at = NOW()
       WHERE id = $1 RETURNING ${USER_COLS}`,
      [userId, sub, profile.fullName, profile.avatarUrl]
    );
    if (!res.rows[0]) throw new Error("user not found");
    return userFrom(res.rows[0]);
  }

  async upsertDevice(userId: string, clientDeviceId: string, meta: { name: string | null; platform: string | null }) {
    const res = await this.pool.query(
      `INSERT INTO devices (user_id, client_device_id, name, platform) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, client_device_id) DO UPDATE SET
         last_seen_at = NOW(), revoked_at = NULL,
         name = COALESCE(EXCLUDED.name, devices.name), platform = COALESCE(EXCLUDED.platform, devices.platform)
       RETURNING ${DEVICE_COLS}`,
      [userId, clientDeviceId, meta.name, meta.platform]
    );
    return deviceFrom(res.rows[0]);
  }

  async listDevices(userId: string) {
    const res = await this.pool.query(
      `SELECT ${DEVICE_COLS} FROM devices WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at`,
      [userId]
    );
    return res.rows.map(deviceFrom);
  }

  async revokeDevice(userId: string, deviceId: string) {
    if (!UUID_RE.test(deviceId)) return false;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `UPDATE devices SET revoked_at = NOW() WHERE id = $1 AND user_id = $2`,
        [deviceId, userId]
      );
      if (res.rowCount === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query(`UPDATE refresh_tokens SET revoked_at = NOW() WHERE device_id = $1`, [deviceId]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async isDeviceActive(userId: string, deviceId: string) {
    if (!UUID_RE.test(deviceId) || !UUID_RE.test(userId)) return false;
    const res = await this.pool.query(
      `SELECT 1 FROM devices WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [deviceId, userId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async insertRefresh(r: RefreshRecord) {
    await this.pool.query(
      `INSERT INTO refresh_tokens (token_hash, family_id, user_id, device_id, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [r.tokenHash, r.familyId, r.userId, r.deviceId, r.expiresAt, r.createdAt]
    );
  }

  async rotateRefresh(oldHash: string, next: Pick<RefreshRecord, "tokenHash" | "expiresAt" | "createdAt">, now: Date): Promise<RotateOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT t.family_id, t.user_id, t.device_id, t.expires_at, t.used_at, t.revoked_at, d.revoked_at AS device_revoked
           FROM refresh_tokens t JOIN devices d ON d.id = t.device_id
          WHERE t.token_hash = $1 FOR UPDATE OF t`,
        [oldHash]
      );
      const row = found.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return { kind: "invalid" };
      }
      if (row.used_at) {
        await client.query(`UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = $1`, [row.family_id]);
        await client.query("COMMIT");
        return { kind: "reuse", userId: row.user_id, familyId: row.family_id };
      }
      if (row.revoked_at || row.device_revoked || new Date(row.expires_at) <= now) {
        await client.query("ROLLBACK");
        return { kind: "invalid" };
      }
      await client.query(`UPDATE refresh_tokens SET used_at = $2 WHERE token_hash = $1`, [oldHash, now]);
      await client.query(
        `INSERT INTO refresh_tokens (token_hash, family_id, user_id, device_id, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [next.tokenHash, row.family_id, row.user_id, row.device_id, next.expiresAt, next.createdAt]
      );
      await client.query(`UPDATE devices SET last_seen_at = $2 WHERE id = $1`, [row.device_id, now]);
      await client.query("COMMIT");
      return { kind: "rotated", userId: row.user_id, deviceId: row.device_id, familyId: row.family_id };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeFamilyByHash(tokenHash: string) {
    await this.pool.query(
      `UPDATE refresh_tokens SET revoked_at = NOW()
        WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
      [tokenHash]
    );
  }

  async saveFlow(f: AuthFlow) {
    await this.pool.query(
      `INSERT INTO auth_flows (${FLOW_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [f.state, f.appChallenge, f.googleVerifier, f.nonce, f.clientDeviceId, f.deviceName, f.platform, f.expiresAt, f.userId, f.exchangeHash, f.consumedAt]
    );
  }

  async getFlow(state: string, now: Date) {
    const res = await this.pool.query(
      `SELECT ${FLOW_COLS} FROM auth_flows WHERE state = $1 AND expires_at > $2 AND consumed_at IS NULL AND user_id IS NULL`,
      [state, now]
    );
    return res.rows[0] ? flowFrom(res.rows[0]) : null;
  }

  async completeFlow(state: string, userId: string, exchangeHash: string) {
    const res = await this.pool.query(
      `UPDATE auth_flows SET user_id = $2, exchange_hash = $3 WHERE state = $1 AND user_id IS NULL`,
      [state, userId, exchangeHash]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async consumeExchange(exchangeHash: string, now: Date) {
    const res = await this.pool.query(
      `UPDATE auth_flows SET consumed_at = $2
        WHERE exchange_hash = $1 AND consumed_at IS NULL AND expires_at > $2 RETURNING ${FLOW_COLS}`,
      [exchangeHash, now]
    );
    return res.rows[0] ? flowFrom(res.rows[0]) : null;
  }

  async deleteUser(userId: string) {
    const hash = crypto.createHash("sha256").update(userId).digest("hex");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await client.query(`INSERT INTO account_deletions (user_hash) VALUES ($1) ON CONFLICT DO NOTHING`, [hash]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
