import { GatewayDb } from "../db.js";
import type { SkillManifest, SkillTriggers, SkillVariable } from "./manifest.js";
import { PgSkillStore } from "./pgSkillStore.js";

export type CreationStatus = "draft" | "saved" | "learned" | "muted";
export type CreationOrigin = "user" | "learned" | "imported";

export interface Creation {
  id: string;
  manifest: SkillManifest;
  status: CreationStatus;
  updatedAt: number;
  origin?: CreationOrigin;
  variables?: SkillVariable[];
  triggers?: SkillTriggers;
  occurrences?: number;
  confidence?: number;
  muted?: boolean;
  lastOfferedAt?: number | null;
}

export interface ActivationItem {
  name: string;
  active: boolean;
  updatedAt: number;
}

export const MAX_CREATIONS = 25;

export interface SkillStore {
  listCreations(userId: string): Promise<Creation[]>;
  getCreation(userId: string, id: string): Promise<Creation | undefined>;
  getCreationByName(userId: string, name: string): Promise<Creation | undefined>;
  putCreation(userId: string, creation: Creation): Promise<Creation>;
  deleteCreation(userId: string, id: string): Promise<boolean>;
  listActivations(userId: string): Promise<ActivationItem[]>;
  /** Last-writer-wins by timestamp; returns the merged server state. */
  syncActivations(userId: string, incoming: ActivationItem[]): Promise<ActivationItem[]>;
  purgeUser(userId: string): Promise<void>;
}

export class InMemorySkillStore implements SkillStore {
  private readonly creations = new Map<string, Map<string, Creation>>();
  private readonly activations = new Map<string, Map<string, { active: boolean; updatedAt: number }>>();

  private userMap<T>(m: Map<string, Map<string, T>>, userId: string): Map<string, T> {
    let u = m.get(userId);
    if (!u) m.set(userId, (u = new Map()));
    return u;
  }

  async listCreations(userId: string): Promise<Creation[]> {
    return [...this.userMap(this.creations, userId).values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getCreation(userId: string, id: string): Promise<Creation | undefined> {
    return this.userMap(this.creations, userId).get(id);
  }

  async getCreationByName(userId: string, name: string): Promise<Creation | undefined> {
    for (const c of this.userMap(this.creations, userId).values()) {
      if (c.manifest.name === name) return c;
    }
    return undefined;
  }

  async putCreation(userId: string, creation: Creation): Promise<Creation> {
    const normalized: Creation = {
      ...creation,
      origin: creation.origin ?? "user",
      variables: creation.variables ?? creation.manifest.variables ?? [],
      triggers: creation.triggers ?? creation.manifest.triggers,
      occurrences: creation.occurrences ?? 1,
      confidence: creation.confidence ?? 1.0,
      muted: creation.muted ?? (creation.status === "muted"),
      lastOfferedAt: creation.lastOfferedAt ?? null,
    };
    this.userMap(this.creations, userId).set(normalized.id, normalized);
    return normalized;
  }

  async deleteCreation(userId: string, id: string): Promise<boolean> {
    return this.userMap(this.creations, userId).delete(id);
  }

  async listActivations(userId: string): Promise<ActivationItem[]> {
    return [...this.userMap(this.activations, userId)]
      .map(([name, a]) => ({ name, ...a }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async syncActivations(userId: string, incoming: ActivationItem[]): Promise<ActivationItem[]> {
    const u = this.userMap(this.activations, userId);
    for (const i of incoming) {
      const cur = u.get(i.name);
      if (!cur || i.updatedAt > cur.updatedAt) {
        u.set(i.name, { active: i.active, updatedAt: Math.trunc(i.updatedAt) });
      }
    }
    return this.listActivations(userId);
  }

  async purgeUser(userId: string): Promise<void> {
    this.creations.delete(userId);
    this.activations.delete(userId);
  }
}

function createSharedSkillStore(): SkillStore {
  const usePg = process.env.NODE_ENV === "production" || Boolean(process.env.HOOK_DB_HOST || process.env.DATABASE_URL);
  if (usePg && GatewayDb.shared.pgPool) {
    return new PgSkillStore(GatewayDb.shared.pgPool);
  }
  return new InMemorySkillStore();
}

export const sharedSkillStore: SkillStore = createSharedSkillStore();

export const listCreations = (userId: string) => sharedSkillStore.listCreations(userId);
export const getCreation = (userId: string, id: string) => sharedSkillStore.getCreation(userId, id);
export const getCreationByName = (userId: string, name: string) => sharedSkillStore.getCreationByName(userId, name);
export const putCreation = (userId: string, c: Creation) => sharedSkillStore.putCreation(userId, c);
export const deleteCreation = (userId: string, id: string) => sharedSkillStore.deleteCreation(userId, id);
export const listActivations = (userId: string) => sharedSkillStore.listActivations(userId);
export const syncActivations = (userId: string, incoming: ActivationItem[]) => sharedSkillStore.syncActivations(userId, incoming);
export const purgeUserSkills = (userId: string) => sharedSkillStore.purgeUser(userId);
