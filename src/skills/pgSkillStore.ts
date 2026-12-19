import type pg from "pg";
import type { ActivationItem, Creation, SkillStore } from "./store.js";
import type { SkillManifest } from "./manifest.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rowToCreation(r: Record<string, any>): Creation {
  return {
    id: r.id,
    manifest: r.manifest as SkillManifest,
    status: r.status as "draft" | "saved",
    updatedAt: Number(r.updated_at),
  };
}

export class PgSkillStore implements SkillStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(userId: string): Promise<void> {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await this.pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`],
    );
  }

  async listCreations(userId: string): Promise<Creation[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(
      `SELECT id, manifest, status, updated_at FROM user_skills WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId],
    );
    return res.rows.map(rowToCreation);
  }

  async getCreation(userId: string, id: string): Promise<Creation | undefined> {
    if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return undefined;
    const res = await this.pool.query(
      `SELECT id, manifest, status, updated_at FROM user_skills WHERE user_id = $1 AND id = $2`,
      [userId, id],
    );
    return res.rows[0] ? rowToCreation(res.rows[0]) : undefined;
  }

  async putCreation(userId: string, creation: Creation): Promise<Creation> {
    if (!UUID_RE.test(userId)) throw new Error("invalid user id");
    await this.ensureTestUser(userId);
    const res = await this.pool.query(
      `INSERT INTO user_skills (user_id, id, name, manifest, status, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (user_id, id) DO UPDATE SET
         name = EXCLUDED.name,
         manifest = EXCLUDED.manifest,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at
       RETURNING id, manifest, status, updated_at`,
      [userId, creation.id, creation.manifest.name, JSON.stringify(creation.manifest), creation.status, creation.updatedAt],
    );
    return rowToCreation(res.rows[0]);
  }

  async deleteCreation(userId: string, id: string): Promise<boolean> {
    if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return false;
    const res = await this.pool.query(`DELETE FROM user_skills WHERE user_id = $1 AND id = $2`, [userId, id]);
    return (res.rowCount ?? 0) > 0;
  }

  async listActivations(userId: string): Promise<ActivationItem[]> {
    if (!UUID_RE.test(userId)) return [];
    const res = await this.pool.query(
      `SELECT name, active, updated_at FROM user_skill_activations WHERE user_id = $1 ORDER BY name ASC`,
      [userId],
    );
    return res.rows.map((r) => ({ name: r.name, active: Boolean(r.active), updatedAt: Number(r.updated_at) }));
  }

  async syncActivations(userId: string, incoming: ActivationItem[]): Promise<ActivationItem[]> {
    if (!UUID_RE.test(userId)) return [];
    if (incoming.length > 0) {
      await this.ensureTestUser(userId);
      for (const item of incoming) {
        await this.pool.query(
          `INSERT INTO user_skill_activations (user_id, name, active, updated_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, name) DO UPDATE SET
             active = CASE WHEN EXCLUDED.updated_at > user_skill_activations.updated_at THEN EXCLUDED.active ELSE user_skill_activations.active END,
             updated_at = GREATEST(user_skill_activations.updated_at, EXCLUDED.updated_at)`,
          [userId, item.name, item.active, Math.trunc(item.updatedAt)],
        );
      }
    }
    return this.listActivations(userId);
  }

  async purgeUser(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query(`DELETE FROM user_skills WHERE user_id = $1`, [userId]);
    await this.pool.query(`DELETE FROM user_skill_activations WHERE user_id = $1`, [userId]);
  }
}
