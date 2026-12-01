export type CheckReason = "morning" | "debug" | "homeSpace" | "onboarding" | "conversation";
export type Resolution = "approved" | "denied" | "expired" | "replaced";

export interface SuggestedAgent {
  id: string;
  title: string;
  prompt: string;
  reason: CheckReason;
  createdAt: number;
  snoozedUntil?: number;
  resolution?: Resolution;
  denyReason?: string;
}

export interface Notification {
  id: string;
  title: string;
  body: string;
  threadId?: string;
  createdAt: number;
  read: boolean;
}

export const DAILY_SUGGESTION_CAP = 3;
export const QUIET_START_HOUR = 22;
export const QUIET_END_HOUR = 8;
const SUGGESTION_TTL_MS = 24 * 3600_000;

const suggestions = new Map<string, SuggestedAgent[]>();
const notifications = new Map<string, Notification[]>();

export function inQuietHours(now: Date, tzOffsetMinutes = 0): boolean {
  const local = new Date(now.getTime() + tzOffsetMinutes * 60_000);
  const h = local.getUTCHours();
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

export function listSuggestions(userId: string, now = Date.now()): SuggestedAgent[] {
  const list = suggestions.get(userId) ?? [];
  for (const s of list) {
    if (!s.resolution && now - s.createdAt > SUGGESTION_TTL_MS) s.resolution = "expired";
  }
  return list.filter((s) => !s.resolution && (!s.snoozedUntil || s.snoozedUntil <= now));
}

export function addSuggestion(
  userId: string,
  input: { title: string; prompt: string; reason: CheckReason },
  opts: { now?: number; tzOffsetMinutes?: number } = {},
): { ok: true; suggestion: SuggestedAgent } | { ok: false; error: string } {
  const now = opts.now ?? Date.now();
  if (inQuietHours(new Date(now), opts.tzOffsetMinutes ?? 0)) return { ok: false, error: "quiet_hours" };
  const list = suggestions.get(userId) ?? [];
  const dayAgo = now - 24 * 3600_000;
  if (list.filter((s) => s.createdAt > dayAgo).length >= DAILY_SUGGESTION_CAP) return { ok: false, error: "daily_cap" };
  for (const s of list) {
    if (!s.resolution && s.title === input.title) s.resolution = "replaced";
  }
  const suggestion: SuggestedAgent = { id: crypto.randomUUID(), createdAt: now, ...input };
  suggestions.set(userId, [...list, suggestion]);
  return { ok: true, suggestion };
}

export function resolveSuggestions(userId: string, ids: string[], resolution: Resolution, denyReason?: string): number {
  let n = 0;
  for (const s of suggestions.get(userId) ?? []) {
    if (ids.includes(s.id) && !s.resolution) { s.resolution = resolution; if (denyReason) s.denyReason = denyReason; n++; }
  }
  return n;
}

export function snoozeSuggestions(userId: string, ids: string[], untilMs: number): number {
  let n = 0;
  for (const s of suggestions.get(userId) ?? []) {
    if (ids.includes(s.id) && !s.resolution) { s.snoozedUntil = untilMs; n++; }
  }
  return n;
}

const SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

export function scrub(text: string): string {
  return text.replace(SECRET_RE, "[redacted]");
}

export function addNotification(userId: string, input: { title: string; body: string; threadId?: string }): Notification {
  const n: Notification = {
    id: crypto.randomUUID(),
    title: scrub(input.title),
    body: scrub(input.body),
    threadId: input.threadId && /^[A-Za-z0-9_-]{1,64}$/.test(input.threadId) ? input.threadId : undefined,
    createdAt: Date.now(),
    read: false,
  };
  notifications.set(userId, [n, ...(notifications.get(userId) ?? [])].slice(0, 200));
  return n;
}

export function listNotifications(userId: string): Notification[] {
  return notifications.get(userId) ?? [];
}

export function markRead(userId: string, ids?: string[]): number {
  let n = 0;
  for (const x of notifications.get(userId) ?? []) {
    if (!x.read && (!ids || ids.includes(x.id))) { x.read = true; n++; }
  }
  return n;
}

export function suggestionStatuses(userId: string, ids: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of suggestions.get(userId) ?? []) {
    if (ids.includes(s.id)) out[s.id] = s.resolution ?? (s.snoozedUntil && s.snoozedUntil > Date.now() ? "snoozed" : "pending");
  }
  return out;
}
