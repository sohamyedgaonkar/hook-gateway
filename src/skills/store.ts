import type { SkillManifest } from "./manifest.js";

export interface Creation {
  id: string;
  manifest: SkillManifest;
  status: "draft" | "saved";
  updatedAt: number;
}
interface Activation {
  active: boolean;
  updatedAt: number;
}

export const MAX_CREATIONS = 25;
const creations = new Map<string, Map<string, Creation>>();
const activations = new Map<string, Map<string, Activation>>();

const userMap = <T>(m: Map<string, Map<string, T>>, userId: string) => {
  let u = m.get(userId);
  if (!u) m.set(userId, (u = new Map()));
  return u;
};

export const listCreations = (userId: string) => [...userMap(creations, userId).values()];
export const getCreation = (userId: string, id: string) => userMap(creations, userId).get(id);
export const putCreation = (userId: string, c: Creation) => userMap(creations, userId).set(c.id, c);
export const deleteCreation = (userId: string, id: string) => userMap(creations, userId).delete(id);

export const listActivations = (userId: string) =>
  [...userMap(activations, userId)].map(([name, a]) => ({ name, ...a }));

/** Last-writer-wins by timestamp; returns the merged server state. */
export function syncActivations(userId: string, incoming: { name: string; active: boolean; updatedAt: number }[]) {
  const u = userMap(activations, userId);
  for (const i of incoming) {
    const cur = u.get(i.name);
    if (!cur || i.updatedAt > cur.updatedAt) u.set(i.name, { active: i.active, updatedAt: i.updatedAt });
  }
  return listActivations(userId);
}
