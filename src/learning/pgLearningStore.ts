import type pg from "pg";
import {
  emptyProfileData,
  type LearningSignal,
  type LearningSignalKind,
  type LearningStore,
  type PortfolioSource,
  type PortfolioSourceKind,
  type UserProfileData,
  type UserProfileRecord,
} from "./learningStore.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgLearningStore implements LearningStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(userId: string): Promise<void> {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await this.pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`],
    );
  }

  async getProfile(userId: string): Promise<UserProfileRecord | null> {
    if (!UUID_RE.test(userId)) return null;
    const res = await this.pool.query(
      `SELECT user_id, profile_json, profile_markdown, version, updated_at FROM user_profiles WHERE user_id = $1`,
      [userId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      userId: r.user_id,
      profileJson: { ...emptyProfileData(), ...(r.profile_json ?? {}) } as UserProfileData,
      profileMarkdown: r.profile_markdown ?? "",
      version: Number(r.version ?? 1),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async saveProfile(userId: string, data: UserProfileData, markdown: string): Promise<UserProfileRecord> {
    if (!UUID_RE.test(userId)) throw new Error("invalid user id");
    await this.ensureTestUser(userId);
    const res = await this.pool.query(
      `INSERT INTO user_profiles (user_id, profile_json, profile_markdown, version, updated_at)
       VALUES ($1, $2::jsonb, $3, 1, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         profile_json = EXCLUDED.profile_json,
         profile_markdown = EXCLUDED.profile_markdown,
         version = user_profiles.version + 1,
         updated_at = NOW()
       RETURNING user_id, profile_json, profile_markdown, version, updated_at`,
      [userId, JSON.stringify(data), markdown],
    );
    const r = res.rows[0];
    return {
      userId: r.user_id,
      profileJson: { ...emptyProfileData(), ...(r.profile_json ?? {}) } as UserProfileData,
      profileMarkdown: r.profile_markdown ?? "",
      version: Number(r.version ?? 1),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async listPortfolioSources(userId: string): Promise<PortfolioSource[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(
      `SELECT id, kind, value, label, digest_summary, last_synced_at, updated_at
       FROM user_portfolio_sources WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      kind: r.kind as PortfolioSourceKind,
      value: r.value,
      label: r.label ?? "",
      digestSummary: r.digest_summary ?? "",
      lastSyncedAt: r.last_synced_at === null || r.last_synced_at === undefined ? null : Number(r.last_synced_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  async putPortfolioSource(userId: string, source: PortfolioSource): Promise<PortfolioSource> {
    if (!UUID_RE.test(userId)) throw new Error("invalid user id");
    await this.ensureTestUser(userId);
    await this.pool.query(
      `INSERT INTO user_portfolio_sources (user_id, id, kind, value, label, digest_summary, last_synced_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, id) DO UPDATE SET
         kind = EXCLUDED.kind,
         value = EXCLUDED.value,
         label = EXCLUDED.label,
         digest_summary = EXCLUDED.digest_summary,
         last_synced_at = EXCLUDED.last_synced_at,
         updated_at = EXCLUDED.updated_at`,
      [userId, source.id, source.kind, source.value, source.label, source.digestSummary, source.lastSyncedAt, source.updatedAt],
    );
    return source;
  }

  async deletePortfolioSource(userId: string, id: string): Promise<boolean> {
    if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return false;
    const res = await this.pool.query(`DELETE FROM user_portfolio_sources WHERE user_id = $1 AND id = $2`, [userId, id]);
    return (res.rowCount ?? 0) > 0;
  }

  async addSignals(userId: string, signals: LearningSignal[]): Promise<number> {
    if (!UUID_RE.test(userId) || signals.length === 0) return 0;
    await this.ensureTestUser(userId);
    for (const s of signals) {
      await this.pool.query(
        `INSERT INTO user_learning_signals (user_id, id, kind, summary, app_bundle_id, domain, entities, inferred, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         ON CONFLICT (user_id, id) DO NOTHING`,
        [
          userId,
          s.id,
          s.kind,
          s.summary.slice(0, 600),
          s.appBundleId ?? null,
          s.domain ?? null,
          JSON.stringify(s.entities ?? {}),
          s.inferred,
          Math.trunc(s.createdAt),
        ],
      );
    }
    return signals.length;
  }

  async listPendingSignals(userId: string, limit = 100): Promise<LearningSignal[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(
      `SELECT id, kind, summary, app_bundle_id, domain, entities, inferred, created_at
       FROM user_learning_signals
       WHERE user_id = $1 AND inferred = FALSE
       ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      kind: r.kind as LearningSignalKind,
      summary: r.summary,
      appBundleId: r.app_bundle_id ?? null,
      domain: r.domain ?? null,
      entities: (r.entities ?? {}) as Record<string, unknown>,
      inferred: Boolean(r.inferred),
      createdAt: Number(r.created_at),
    }));
  }

  async listUsersWithPendingSignals(limit = 50): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT DISTINCT user_id FROM user_learning_signals WHERE inferred = FALSE LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => r.user_id as string);
  }

  async markSignalsInferredAndTruncate(userId: string, signalIds: string[], keepInferred = 25): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    if (signalIds.length > 0) {
      await this.pool.query(
        `UPDATE user_learning_signals
         SET inferred = TRUE, summary = LEFT(summary, 140)
         WHERE user_id = $1 AND id = ANY($2::uuid[])`,
        [userId, signalIds],
      );
    }
    await this.pool.query(
      `DELETE FROM user_learning_signals
       WHERE user_id = $1 AND inferred = TRUE AND id NOT IN (
         SELECT id FROM user_learning_signals
         WHERE user_id = $1 AND inferred = TRUE
         ORDER BY created_at DESC LIMIT $2
       )`,
      [userId, keepInferred],
    );
  }

  async purgeUser(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query(`DELETE FROM user_learning_signals WHERE user_id = $1`, [userId]);
    await this.pool.query(`DELETE FROM user_portfolio_sources WHERE user_id = $1`, [userId]);
    await this.pool.query(`DELETE FROM user_profiles WHERE user_id = $1`, [userId]);
  }
}
