/** Per-user log of agent conversation messages (the body HC posts to its agent-messages endpoint, plus a replay key). */

export type AgentMessageRole = "user" | "assistant" | "system";

export interface AgentMessageInput {
  threadId: string | null;
  role: AgentMessageRole;
  content: string;
  isFollowUp: boolean;
  isDemo: boolean;
  isProactive: boolean | null;
  proactiveSuggestionId: number | null;
  clientMessageId: string | null;
}

export interface AgentMessage extends AgentMessageInput {
  id: string;
  /** Monotonic across the store; the paging cursor. */
  seq: number;
  userId: string;
  createdAt: Date;
}

export interface ListOptions {
  /** undefined = every thread, null = messages with no thread, string = that thread. */
  threadId?: string | null;
  limit: number;
  /** Only messages with a smaller seq than this. */
  beforeSeq?: number;
}

export interface AgentMessagePage {
  /** Oldest first. */
  messages: AgentMessage[];
  hasMore: boolean;
}

export interface AgentMessageStore {
  append(userId: string, input: AgentMessageInput, now: Date): Promise<{ message: AgentMessage; duplicate: boolean }>;
  findByClientId(userId: string, clientMessageId: string): Promise<AgentMessage | null>;
  list(userId: string, options: ListOptions): Promise<AgentMessagePage>;
  countSince(userId: string, since: Date): Promise<number>;
  purgeUser(userId: string): Promise<void>;
}

export class MemoryAgentMessageStore implements AgentMessageStore {
  private rows: AgentMessage[] = [];
  private nextSeq = 1;

  async append(userId: string, input: AgentMessageInput, now: Date) {
    if (input.clientMessageId) {
      const prior = await this.findByClientId(userId, input.clientMessageId);
      if (prior) return { message: prior, duplicate: true };
    }
    const message: AgentMessage = { ...input, id: crypto.randomUUID(), seq: this.nextSeq++, userId, createdAt: now };
    this.rows.push(message);
    return { message, duplicate: false };
  }

  async findByClientId(userId: string, clientMessageId: string) {
    return this.rows.find((r) => r.userId === userId && r.clientMessageId === clientMessageId) ?? null;
  }

  async list(userId: string, { threadId, limit, beforeSeq }: ListOptions): Promise<AgentMessagePage> {
    const matching = this.rows.filter(
      (r) => r.userId === userId && (threadId === undefined || r.threadId === threadId) && (beforeSeq === undefined || r.seq < beforeSeq)
    );
    const page = matching.slice(-limit);
    return { messages: page, hasMore: matching.length > page.length };
  }

  async countSince(userId: string, since: Date) {
    return this.rows.filter((r) => r.userId === userId && r.createdAt >= since).length;
  }

  async purgeUser(userId: string) {
    this.rows = this.rows.filter((r) => r.userId !== userId);
  }
}
