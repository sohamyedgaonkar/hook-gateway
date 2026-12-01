import type pg from "pg";
import type { AgentMessage, AgentMessageInput, AgentMessagePage, AgentMessageStore, AgentMessageRole, ListOptions } from "./agentMessageStore.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS =
  "id, seq, user_id, thread_id, role, content, is_follow_up, is_demo, is_proactive, proactive_suggestion_id, client_message_id, created_at";

function fromRow(r: Record<string, any>): AgentMessage {
  return {
    id: r.id,
    seq: Number(r.seq),
    userId: r.user_id,
    threadId: r.thread_id,
    role: r.role as AgentMessageRole,
    content: r.content,
    isFollowUp: r.is_follow_up,
    isDemo: r.is_demo,
    isProactive: r.is_proactive,
    proactiveSuggestionId: r.proactive_suggestion_id === null ? null : Number(r.proactive_suggestion_id),
    clientMessageId: r.client_message_id,
    createdAt: new Date(r.created_at),
  };
}

export class PgAgentMessageStore implements AgentMessageStore {
  constructor(private readonly pool: pg.Pool) {}

  private async ensureTestUser(userId: string): Promise<void> {
    if (process.env.HOOK_TEST_MODE !== "1") return;
    await this.pool.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'placeholder_hash') ON CONFLICT (id) DO NOTHING`,
      [userId, `user_${userId.replace(/-/g, "")}@hook.ai`]
    );
  }

  async append(userId: string, input: AgentMessageInput, now: Date) {
    if (!UUID_RE.test(userId)) throw new Error("invalid user id");
    await this.ensureTestUser(userId);
    const inserted = await this.pool.query(
      `INSERT INTO agent_thread_messages
         (user_id, thread_id, role, content, is_follow_up, is_demo, is_proactive, proactive_suggestion_id, client_message_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (user_id, client_message_id) DO NOTHING
       RETURNING ${COLUMNS}`,
      [userId, input.threadId, input.role, input.content, input.isFollowUp, input.isDemo, input.isProactive, input.proactiveSuggestionId, input.clientMessageId, now]
    );
    if (inserted.rows[0]) return { message: fromRow(inserted.rows[0]), duplicate: false };
    // Only a client-id conflict inserts nothing, so the prior row exists.
    const prior = await this.findByClientId(userId, input.clientMessageId!);
    return { message: prior!, duplicate: true };
  }

  async findByClientId(userId: string, clientMessageId: string) {
    if (!UUID_RE.test(userId)) return null;
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM agent_thread_messages WHERE user_id = $1 AND client_message_id = $2`, [userId, clientMessageId]);
    return res.rows[0] ? fromRow(res.rows[0]) : null;
  }

  async list(userId: string, { threadId, limit, beforeSeq }: ListOptions): Promise<AgentMessagePage> {
    if (!UUID_RE.test(userId)) return { messages: [], hasMore: false };
    const params: unknown[] = [userId];
    const where = ["user_id = $1"];
    if (threadId === null) where.push("thread_id IS NULL");
    else if (threadId !== undefined) where.push(`thread_id = $${params.push(threadId)}`);
    if (beforeSeq !== undefined) where.push(`seq < $${params.push(beforeSeq)}`);
    const res = await this.pool.query(
      `SELECT ${COLUMNS} FROM agent_thread_messages WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${params.push(limit + 1)}`,
      params
    );
    const hasMore = res.rows.length > limit;
    return { messages: res.rows.slice(0, limit).map(fromRow).reverse(), hasMore };
  }

  async countSince(userId: string, since: Date) {
    if (!UUID_RE.test(userId)) return 0;
    const res = await this.pool.query("SELECT COUNT(*)::int AS n FROM agent_thread_messages WHERE user_id = $1 AND created_at >= $2", [userId, since]);
    return res.rows[0].n;
  }

  async purgeUser(userId: string) {
    if (!UUID_RE.test(userId)) return;
    await this.pool.query("DELETE FROM agent_thread_messages WHERE user_id = $1", [userId]);
  }
}
