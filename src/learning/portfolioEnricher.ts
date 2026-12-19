import crypto from "node:crypto";
import { formatSearchText, runSearch, searchDeps } from "../search/geminiSearch.js";
import { sharedLearningStore, type LearningStore, type PortfolioSource } from "./learningStore.js";
import { reconcileUserLearning } from "./distiller.js";

const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.|\[::1\]|0\.0\.0\.0)/i;

function isSafePublicHttpsUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    if (PRIVATE_HOST_RE.test(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchPublicSummary(url: URL): Promise<string | null> {
  if (process.env.HOOK_MOCK_UPSTREAM === "true") {
    return `Public portfolio profile at ${url.hostname}${url.pathname}`;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url.toString(), {
      signal: ctrl.signal,
      headers: { "User-Agent": "HookProfileEnricher/1.0", Accept: "text/html,application/json,text/plain" },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const text = (await res.text()).slice(0, 32_768);
    const cleaned = stripHtml(text).slice(0, 600);
    return cleaned || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function searchOnlineProfile(query: string): Promise<string | null> {
  if (process.env.HOOK_MOCK_UPSTREAM === "true") {
    return `Online search highlights for ${query}: active developer portfolio and public projects.`;
  }
  if (!searchDeps.provider.isConfigured()) return null;
  try {
    const result = await runSearch(query);
    return formatSearchText(result).slice(0, 600);
  } catch {
    return null;
  }
}

/**
 * Enriches the user's portfolio sources: fetches public profile URLs (GitHub, LinkedIn, personal site),
 * searches public online activity when requested, appends compact learning signals, and reconciles the user profile.
 */
export async function enrichUserPortfolio(
  userId: string,
  options: { webQuery?: string; includeWebSearch?: boolean } = {},
  store: LearningStore = sharedLearningStore,
): Promise<{ enrichedSources: number; webHighlightsAdded: boolean; profileVersion: number }> {
  const sources = await store.listPortfolioSources(userId);
  let enrichedSources = 0;
  let webHighlightsAdded = false;
  const now = Date.now();
  const signalsToAdd: {
    id: string;
    kind: "portfolio" | "web_enrichment";
    summary: string;
    domain?: string | null;
    entities: Record<string, unknown>;
    inferred: boolean;
    createdAt: number;
  }[] = [];

  for (const src of sources) {
    if (src.kind === "url") {
      const safe = isSafePublicHttpsUrl(src.value);
      if (!safe) continue;
      const summary = await fetchPublicSummary(safe);
      if (summary) {
        const updated: PortfolioSource = { ...src, digestSummary: summary, lastSyncedAt: now, updatedAt: now };
        await store.putPortfolioSource(userId, updated);
        signalsToAdd.push({
          id: crypto.randomUUID(),
          kind: "portfolio",
          summary: `${src.label || safe.hostname}: ${summary.slice(0, 360)}`,
          domain: safe.hostname,
          entities: { source_id: src.id, url: safe.toString() },
          inferred: false,
          createdAt: now,
        });
        enrichedSources++;
      }
    } else if (src.kind === "local_folder" && src.digestSummary) {
      signalsToAdd.push({
        id: crypto.randomUUID(),
        kind: "portfolio",
        summary: `Local workspace ${src.label}: ${src.digestSummary.slice(0, 360)}`,
        entities: { source_id: src.id, project: src.label },
        inferred: false,
        createdAt: now,
      });
      enrichedSources++;
    } else if (src.kind === "web_query") {
      const found = await searchOnlineProfile(src.value);
      if (found) {
        await store.putPortfolioSource(userId, { ...src, digestSummary: found, lastSyncedAt: now, updatedAt: now });
        signalsToAdd.push({
          id: crypto.randomUUID(),
          kind: "web_enrichment",
          summary: found.slice(0, 400),
          entities: { query: src.value },
          inferred: false,
          createdAt: now,
        });
        webHighlightsAdded = true;
        enrichedSources++;
      }
    }
  }

  if (options.includeWebSearch !== false && options.webQuery?.trim()) {
    const q = options.webQuery.trim().slice(0, 200);
    const found = await searchOnlineProfile(q);
    if (found) {
      signalsToAdd.push({
        id: crypto.randomUUID(),
        kind: "web_enrichment",
        summary: found.slice(0, 400),
        entities: { query: q },
        inferred: false,
        createdAt: now,
      });
      webHighlightsAdded = true;
    }
  }

  if (signalsToAdd.length > 0) {
    await store.addSignals(userId, signalsToAdd);
  }
  const reconciled = await reconcileUserLearning(userId, store);
  return { enrichedSources, webHighlightsAdded, profileVersion: reconciled.profile.version };
}
