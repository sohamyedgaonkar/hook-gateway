/**
 * Database Persistence Layer for Hook Gateway
 * Manages harness token minting, lease heartbeat renewals, and turn telemetry in PostgreSQL.
 */

import crypto from "node:crypto";
import pg from "pg";
import { config, isPostgresConfigured } from "./config.js";

const { Pool } = pg;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_USER_ID = "11111111-1111-1111-1111-111111111111";
const isTestMode = () => process.env.HOOK_TEST_MODE === "1";

/** Stable per-user job id for conversational turns that are not tied to a harness job. */
const sessionJobId = (userId: string) => {
  const h = crypto.createHash("sha256").update(`brain-session:${userId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** Maps a non-UUID job identifier (such as "job-<uuid>") to a deterministic UUID for Postgres columns. */
const normalizeJobId = (jobId: string): string => {
  if (UUID_RE.test(jobId)) return jobId;
  const h = crypto.createHash("sha256").update(`job:${jobId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export class JobOwnershipError extends Error {
  constructor() {
    super("job belongs to another user");
  }
}

/** Creates the job when missing and confirms it is owned by this user. */
async function ensureOwnedJob(pool: pg.Pool, jobId: string, userId: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO jobs (id, user_id, title, prompt) VALUES ($1, $2, $3, 'Desktop Turn') ON CONFLICT (id) DO NOTHING`,
    [jobId, userId, title]
  );
  const owner = await pool.query(`SELECT user_id FROM jobs WHERE id = $1`, [jobId]);
  if (owner.rows[0]?.user_id !== userId) throw new JobOwnershipError();
}

/** Builds pg Pool options from DATABASE_URL when set, otherwise discrete HOOK_DB_* config fields. */
export function buildPgPoolConfig(dbConfig: typeof config.db = config.db): pg.PoolConfig {
  const limits = {
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 3000,
  };
  return dbConfig.connectionString
    ? { connectionString: dbConfig.connectionString, ...limits }
    : {
        host: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        password: dbConfig.password,
        database: dbConfig.database,
        ...limits,
      };
}

/** Returns the shared pg Pool when Postgres is configured for the given environment, otherwise null. */
export function postgresPoolForEnv(env: NodeJS.ProcessEnv = process.env): pg.Pool | null {
  return isPostgresConfigured(env) ? GatewayDb.shared.pgPool : null;
}

export class GatewayDb {
  private static instance: GatewayDb;
  private pool: pg.Pool | null = null;
  private inMemoryTokens = new Map<string, { userId: string; jobId: string; expiresAt: Date }>();

  private constructor() {
    try {
      this.pool = new Pool(buildPgPoolConfig(config.db));

      this.pool.on("error", (err) => {
        console.error("[GatewayDb] Unexpected PostgreSQL client error:", err.message);
      });
    } catch (err: any) {
      console.warn("[GatewayDb] Pool creation notice:", err.message);
    }
  }

  /** Shared pool for stores that run their own queries; null when pool creation failed. */
  public get pgPool(): pg.Pool | null {
    return this.pool;
  }

  public static get shared(): GatewayDb {
    if (!GatewayDb.instance) {
      GatewayDb.instance = new GatewayDb();
    }
    return GatewayDb.instance;
  }

  /**
   * Mints a short-lived harness token and saves it in harness_tokens table.
   * Auto-purge trigger cleans expired entries on insert.
   */
  public async mintHarnessToken(
    userId: string,
    jobId: string,
    requestedTtlSeconds: number = config.auth.tokenTtlSeconds
  ): Promise<{ token: string; expiresAt: Date; expiresIn: number }> {
    const token = `tok_${crypto.randomUUID()}`;
    const expiresIn = Math.max(60, Math.min(requestedTtlSeconds, 86400));
    const expiresAt = new Date(Date.now() + expiresIn * 1000);

    if (!UUID_RE.test(userId) && !isTestMode()) throw new Error("mintHarnessToken requires an authenticated user id");
    const validUserId = UUID_RE.test(userId) ? userId : TEST_USER_ID;
    const validJobId = normalizeJobId(jobId);

    if (this.pool) {
      try {
        // Test mode only: accounts are normally created by /auth/signup, never implicitly here.
        if (isTestMode()) {
          await this.pool.query(
            `INSERT INTO users (id, email, password_hash)
             VALUES ($1, $2, $3)
             ON CONFLICT (id) DO NOTHING`,
            [validUserId, `user_${validUserId.substring(0, 8)}@hook.ai`, "placeholder_hash"]
          );
        }

        await ensureOwnedJob(this.pool, validJobId, validUserId, "Autonomous Turn Session");

        await this.pool.query(
          `INSERT INTO harness_tokens (token, user_id, job_id, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [token, validUserId, validJobId, expiresAt]
        );
      } catch (err: any) {
        if (err instanceof JobOwnershipError) throw err;
        console.warn(`[GatewayDb] Failed to persist harness token to DB: ${err.message}. Using in-memory fallback.`);
      }
    }

    this.inMemoryTokens.set(token, { userId: validUserId, jobId: validJobId, expiresAt });
    return { token, expiresAt, expiresIn };
  }

  /**
   * Validates a harness token from harness_tokens table.
   */
  public async verifyHarnessToken(token: string): Promise<{ valid: boolean; userId?: string; jobId?: string }> {
    if (!token.startsWith("tok_")) {
      return { valid: false };
    }

    const inMem = this.inMemoryTokens.get(token);
    if (inMem) {
      if (inMem.expiresAt > new Date()) {
        return { valid: true, userId: inMem.userId, jobId: inMem.jobId };
      }
      return { valid: false };
    }

    if (this.pool) {
      try {
        const res = await this.pool.query(
          `SELECT user_id, job_id, expires_at FROM harness_tokens
           WHERE token = $1 AND expires_at > NOW()`,
          [token]
        );

        if (res.rows.length > 0) {
          return {
            valid: true,
            userId: res.rows[0].user_id,
            jobId: res.rows[0].job_id,
          };
        } else {
          return { valid: false };
        }
      } catch (err: any) {
        console.warn(`[GatewayDb] verifyHarnessToken DB lookup failed: ${err.message}.`);
      }
    }

    // Fallback: If DB query fails or during offline mock mode, validate format
    if (isTestMode()) {
      return {
        valid: true,
        userId: TEST_USER_ID,
        jobId: "00000000-0000-0000-0000-000000000000",
      };
    }

    return { valid: false };
  }

  /**
   * Renews the active turn lease on a job.
   */
  public async renewLease(jobId: string, userId: string, ttlSeconds: number = 60): Promise<{ renewed: boolean; expiresAt: Date }> {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const validJobId = normalizeJobId(jobId);

    if (this.pool) {
      try {
        const res = await this.pool.query(
          `UPDATE jobs SET updated_at = NOW() WHERE id = $1 AND user_id = $2`,
          [validJobId, userId]
        );
        return { renewed: (res.rowCount ?? 0) > 0, expiresAt };
      } catch (err: any) {
        console.warn(`[GatewayDb] renewLease DB update notice: ${err.message}`);
      }
    }

    return { renewed: true, expiresAt };
  }

  /**
   * Records completed turn token usage in job_turns.
   */
  public async recordTurnUsage(params: {
    userId: string;
    jobId: string;
    turnNumber: number;
    model: string;
    inputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
    content?: string;
  }): Promise<void> {
    if (!this.pool) return;
    if (!UUID_RE.test(params.userId)) return;
    const validJobId = UUID_RE.test(params.jobId) ? params.jobId : sessionJobId(params.userId);

    try {
      // Test mode only: accounts are normally created by /auth/signup, never implicitly here.
      if (isTestMode()) {
        await this.pool.query(
          `INSERT INTO users (id, email, password_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO NOTHING`,
          [params.userId, `user_${params.userId.substring(0, 8)}@hook.ai`, "placeholder_hash"]
        );
      }

      await ensureOwnedJob(this.pool, validJobId, params.userId, "OneBrain Turn Session");

      await this.pool.query(
        `INSERT INTO job_turns (job_id, turn_index, role, content, model, tokens_in, tokens_out)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          validJobId,
          params.turnNumber,
          "assistant",
          params.content || "Turn completed",
          params.model,
          params.inputTokens,
          params.outputTokens,
        ]
      );
    } catch (err: any) {
      console.warn(`[GatewayDb] recordTurnUsage query notice: ${err.message}`);
    }
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
