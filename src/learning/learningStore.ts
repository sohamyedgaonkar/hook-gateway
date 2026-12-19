import { GatewayDb } from "../db.js";
import { PgLearningStore } from "./pgLearningStore.js";

export type LearningSignalKind = "interaction" | "activity" | "portfolio" | "web_enrichment";
export type PortfolioSourceKind = "url" | "local_folder" | "connector" | "web_query";

export interface UserProfileData {
  name?: string;
  role?: string;
  company?: string;
  bio?: string;
  skills_and_stack: string[];
  projects: string[];
  top_apps: string[];
  communication_style: string[];
  recurring_workflows: string[];
  public_highlights: string[];
}

export interface UserProfileRecord {
  userId: string;
  profileJson: UserProfileData;
  profileMarkdown: string;
  version: number;
  updatedAt: string;
}

export interface PortfolioSource {
  id: string;
  kind: PortfolioSourceKind;
  value: string;
  label: string;
  digestSummary: string;
  lastSyncedAt: number | null;
  updatedAt: number;
}

export interface LearningSignal {
  id: string;
  kind: LearningSignalKind;
  summary: string;
  appBundleId?: string | null;
  domain?: string | null;
  entities: Record<string, unknown>;
  inferred: boolean;
  createdAt: number;
}

export function emptyProfileData(): UserProfileData {
  return {
    skills_and_stack: [],
    projects: [],
    top_apps: [],
    communication_style: [],
    recurring_workflows: [],
    public_highlights: [],
  };
}

export interface LearningStore {
  getProfile(userId: string): Promise<UserProfileRecord | null>;
  saveProfile(userId: string, data: UserProfileData, markdown: string): Promise<UserProfileRecord>;

  listPortfolioSources(userId: string): Promise<PortfolioSource[]>;
  putPortfolioSource(userId: string, source: PortfolioSource): Promise<PortfolioSource>;
  deletePortfolioSource(userId: string, id: string): Promise<boolean>;

  addSignals(userId: string, signals: LearningSignal[]): Promise<number>;
  listPendingSignals(userId: string, limit?: number): Promise<LearningSignal[]>;
  listUsersWithPendingSignals(limit?: number): Promise<string[]>;
  /** Marks distilled signals as inferred and prunes older inferred signals to keep storage bounded. */
  markSignalsInferredAndTruncate(userId: string, signalIds: string[], keepInferred?: number): Promise<void>;

  purgeUser(userId: string): Promise<void>;
}

export class InMemoryLearningStore implements LearningStore {
  private readonly profiles = new Map<string, UserProfileRecord>();
  private readonly portfolio = new Map<string, Map<string, PortfolioSource>>();
  private readonly signals = new Map<string, LearningSignal[]>();

  private userPortfolio(userId: string): Map<string, PortfolioSource> {
    let m = this.portfolio.get(userId);
    if (!m) this.portfolio.set(userId, (m = new Map()));
    return m;
  }

  async getProfile(userId: string): Promise<UserProfileRecord | null> {
    return this.profiles.get(userId) ?? null;
  }

  async saveProfile(userId: string, data: UserProfileData, markdown: string): Promise<UserProfileRecord> {
    const prev = this.profiles.get(userId);
    const rec: UserProfileRecord = {
      userId,
      profileJson: data,
      profileMarkdown: markdown,
      version: (prev?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this.profiles.set(userId, rec);
    return rec;
  }

  async listPortfolioSources(userId: string): Promise<PortfolioSource[]> {
    return [...this.userPortfolio(userId).values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async putPortfolioSource(userId: string, source: PortfolioSource): Promise<PortfolioSource> {
    this.userPortfolio(userId).set(source.id, source);
    return source;
  }

  async deletePortfolioSource(userId: string, id: string): Promise<boolean> {
    return this.userPortfolio(userId).delete(id);
  }

  async addSignals(userId: string, incoming: LearningSignal[]): Promise<number> {
    if (incoming.length === 0) return 0;
    const list = this.signals.get(userId) ?? [];
    list.push(...incoming);
    // Keep at most 400 recent signals per user in memory.
    if (list.length > 400) list.splice(0, list.length - 400);
    this.signals.set(userId, list);
    return incoming.length;
  }

  async listPendingSignals(userId: string, limit = 100): Promise<LearningSignal[]> {
    const list = this.signals.get(userId) ?? [];
    return list.filter((s) => !s.inferred).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async listUsersWithPendingSignals(limit = 50): Promise<string[]> {
    const out: string[] = [];
    for (const [uid, list] of this.signals.entries()) {
      if (list.some((s) => !s.inferred)) {
        out.push(uid);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async markSignalsInferredAndTruncate(userId: string, signalIds: string[], keepInferred = 25): Promise<void> {
    const list = this.signals.get(userId);
    if (!list) return;
    const set = new Set(signalIds);
    for (const s of list) {
      if (set.has(s.id)) {
        s.inferred = true;
        // Truncate raw summary once inferred.
        s.summary = s.summary.slice(0, 140);
      }
    }
    const pending = list.filter((s) => !s.inferred);
    const inferred = list.filter((s) => s.inferred).sort((a, b) => b.createdAt - a.createdAt).slice(0, keepInferred);
    this.signals.set(userId, [...pending, ...inferred]);
  }

  async purgeUser(userId: string): Promise<void> {
    this.profiles.delete(userId);
    this.portfolio.delete(userId);
    this.signals.delete(userId);
  }
}

function createSharedLearningStore(): LearningStore {
  const usePg = process.env.NODE_ENV === "production" || Boolean(process.env.HOOK_DB_HOST || process.env.DATABASE_URL);
  if (usePg && GatewayDb.shared.pgPool) {
    return new PgLearningStore(GatewayDb.shared.pgPool);
  }
  return new InMemoryLearningStore();
}

export const sharedLearningStore: LearningStore = createSharedLearningStore();
export const purgeUserLearning = (userId: string) => sharedLearningStore.purgeUser(userId);
