import { GatewayDb } from "../db.js";
import { PgAgentRunStore } from "./pgAgentRunStore.js";

export type AgentRunStatus = "running" | "completed" | "failed" | "cancelled";

export interface AgentRunStep {
  tool: string;
  ok: boolean | null;
  summary: string;
  at: string;
}

export interface AgentRunArtifact {
  kind: "image" | "file" | "link";
  value: string;
  title: string | null;
}

export interface AgentRunHeadline {
  title: string;
  summary: string;
  url: string | null;
}

export interface AgentRunInput {
  runId: string;
  threadId: string | null;
  task: string;
  source: string;
  status: AgentRunStatus;
  resultText: string | null;
  error: string | null;
  steps: AgentRunStep[];
  artifacts: AgentRunArtifact[];
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number | null;
  routineId: string | null;
  dayKey: string | null;
  headlines: AgentRunHeadline[];
}

export interface AgentRun extends AgentRunInput {
  userId: string;
  updatedAt: Date;
}

export interface AgentRunPage {
  runs: AgentRun[];
  hasMore: boolean;
}

export interface AgentRunStore {
  upsert(userId: string, input: AgentRunInput, now: Date): Promise<AgentRun>;
  get(userId: string, runId: string): Promise<AgentRun | null>;
  /** Newest first; `before` is an exclusive startedAt cursor. */
  list(userId: string, limit: number, before?: Date, routineId?: string): Promise<AgentRunPage>;
  purgeUser(userId: string): Promise<void>;
}

export class MemoryAgentRunStore implements AgentRunStore {
  private readonly rows = new Map<string, AgentRun>();

  private key(userId: string, runId: string) {
    return `${userId}:${runId}`;
  }

  async upsert(userId: string, input: AgentRunInput, now: Date): Promise<AgentRun> {
    const row: AgentRun = { ...input, userId, updatedAt: now };
    this.rows.set(this.key(userId, input.runId), row);
    return row;
  }

  async get(userId: string, runId: string): Promise<AgentRun | null> {
    return this.rows.get(this.key(userId, runId)) ?? null;
  }

  async list(userId: string, limit: number, before?: Date, routineId?: string): Promise<AgentRunPage> {
    const mine = [...this.rows.values()]
      .filter((r) => r.userId === userId && (!before || r.startedAt < before) && (!routineId || r.routineId === routineId))
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
    return { runs: mine.slice(0, limit), hasMore: mine.length > limit };
  }

  async purgeUser(userId: string): Promise<void> {
    for (const [k, r] of this.rows) if (r.userId === userId) this.rows.delete(k);
  }
}

export function createDefaultAgentRunStore(env: NodeJS.ProcessEnv = process.env): AgentRunStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgAgentRunStore(pool) : new MemoryAgentRunStore();
}

export const sharedAgentRunStore: AgentRunStore = createDefaultAgentRunStore();
