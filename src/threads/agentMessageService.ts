import { GatewayDb } from "../db.js";
import { MemoryAgentMessageStore, type AgentMessage, type AgentMessageInput, type AgentMessagePage, type AgentMessageStore, type ListOptions } from "./agentMessageStore.js";
import { PgAgentMessageStore } from "./pgAgentMessageStore.js";

export const DEFAULT_DAILY_MESSAGE_CAP = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class AgentMessageRateLimitedError extends Error {
  constructor(readonly limit: number) {
    super(`More than ${limit} agent messages were logged in the last 24 hours.`);
  }
}

export class AgentMessageService {
  constructor(
    private readonly store: AgentMessageStore,
    private readonly dailyCap: number = DEFAULT_DAILY_MESSAGE_CAP
  ) {}

  /** Replays of a known client message id always succeed; only new writes count against the daily cap. */
  async log(userId: string, input: AgentMessageInput, now: Date = new Date()): Promise<{ message: AgentMessage; duplicate: boolean }> {
    if (input.clientMessageId) {
      const prior = await this.store.findByClientId(userId, input.clientMessageId);
      if (prior) return { message: prior, duplicate: true };
    }
    if ((await this.store.countSince(userId, new Date(now.getTime() - DAY_MS))) >= this.dailyCap) {
      throw new AgentMessageRateLimitedError(this.dailyCap);
    }
    return this.store.append(userId, input, now);
  }

  list(userId: string, options: ListOptions): Promise<AgentMessagePage> {
    return this.store.list(userId, options);
  }

  purgeUser(userId: string): Promise<void> {
    return this.store.purgeUser(userId);
  }
}

export function createDefaultAgentMessageStore(env: NodeJS.ProcessEnv = process.env): AgentMessageStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgAgentMessageStore(pool) : new MemoryAgentMessageStore();
}

export const sharedAgentMessageService = new AgentMessageService(createDefaultAgentMessageStore());
