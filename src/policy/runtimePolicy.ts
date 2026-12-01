/**
 * Per-tier runtime policy: which agent models, harnesses, places and tool capabilities a tier may use.
 * The catalogs (harnesses, places, models) are the observed HeyClicky enums; which tier gets what is a Hook
 * design choice, overridable at runtime through HOOK_POLICY_FILE (hot-reloaded, validated).
 */

import { createHash } from "node:crypto";
import type { Tier } from "../billing/plans.js";
import { HotFile, PolicyError } from "./hotFile.js";

export { PolicyError };

export const AGENT_HARNESSES = ["codex", "pi", "h1"] as const;
export const AGENT_PLACES = ["mac", "cloud"] as const;
export const AGENT_MODELS = ["standard", "astra", "sol", "terra", "luna", "fable", "opus", "sonnet", "haiku", "gemini-pro", "gemini-flash"] as const;
/** Capability ids are Hook's own vocabulary; the daemon maps its tools onto them. */
export const TOOL_CAPABILITIES = ["mac_step", "screen_capture", "web_browse", "file_access", "shell", "integrations"] as const;

export type AgentModel = (typeof AGENT_MODELS)[number];
type Place = (typeof AGENT_PLACES)[number];

export interface TierPolicy {
  models: { allowed: string[]; default: string };
  harnesses: string[];
  places: string[];
  tools: Record<Place, string[]>;
  approval_required: string[];
}

export interface PolicyConfig {
  tiers: Record<Tier, TierPolicy>;
}

/** With no OpenAI key but a Gemini credential, agents default to Gemini so a Gemini-only deployment works unconfigured. */
const geminiOnly = !process.env.OPENAI_API_KEY && Boolean(process.env.GEMINI_API_KEY || process.env.VERTEX_PROJECT);

const TIERS: Tier[] = ["free", "pro", "max"];

export const DEFAULT_POLICY: PolicyConfig = {
  tiers: {
    free: {
      models: { allowed: ["standard"], default: "standard" },
      harnesses: ["codex"],
      places: ["mac"],
      tools: { mac: ["mac_step", "screen_capture", "web_browse"], cloud: [] },
      approval_required: [],
    },
    pro: {
      models: { allowed: ["standard", "astra", "luna", "haiku", "sonnet", "gemini-flash"], default: geminiOnly ? "gemini-flash" : "astra" },
      harnesses: ["codex", "pi", "h1"],
      places: ["mac", "cloud"],
      tools: { mac: ["mac_step", "screen_capture", "web_browse", "file_access", "shell", "integrations"], cloud: ["web_browse", "integrations"] },
      approval_required: ["shell", "file_access"],
    },
    max: {
      models: { allowed: [...AGENT_MODELS], default: geminiOnly ? "gemini-pro" : "sol" },
      harnesses: ["codex", "pi", "h1"],
      places: ["mac", "cloud"],
      tools: { mac: ["mac_step", "screen_capture", "web_browse", "file_access", "shell", "integrations"], cloud: ["web_browse", "file_access", "shell", "integrations"] },
      approval_required: ["shell", "file_access"],
    },
  },
};

function stringList(value: unknown, where: string, catalog: readonly string[], noun: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new PolicyError(`${where} must be a list of strings`);
  if (!allowEmpty && value.length === 0) throw new PolicyError(`${where} must not be empty`);
  for (const v of value) if (!catalog.includes(v)) throw new PolicyError(`${where}: unknown ${noun} "${v}"`);
  return [...new Set(value as string[])];
}

export function validatePolicy(raw: unknown): PolicyConfig {
  const tiers = (raw as { tiers?: Record<string, any> } | null)?.tiers;
  if (!tiers || typeof tiers !== "object") throw new PolicyError("policy must be an object with a tiers map");
  const out = {} as Record<Tier, TierPolicy>;
  for (const tier of TIERS) {
    const t = tiers[tier];
    if (!t || typeof t !== "object") throw new PolicyError(`missing tier "${tier}"`);
    const allowed = stringList(t.models?.allowed, `${tier}.models.allowed`, AGENT_MODELS, "model");
    const def = t.models?.default;
    if (typeof def !== "string" || !allowed.includes(def)) throw new PolicyError(`${tier}.models.default must be one of its allowed models`);
    const harnesses = stringList(t.harnesses, `${tier}.harnesses`, AGENT_HARNESSES, "harness");
    const places = stringList(t.places, `${tier}.places`, AGENT_PLACES, "place");
    const tools = {} as Record<Place, string[]>;
    for (const place of AGENT_PLACES) {
      tools[place] = stringList(t.tools?.[place] ?? [], `${tier}.tools.${place}`, TOOL_CAPABILITIES, "capability", true);
      if (tools[place].length > 0 && !places.includes(place)) throw new PolicyError(`${tier}.tools.${place}: place "${place}" is not allowed for this tier`);
    }
    const approval = stringList(t.approval_required ?? [], `${tier}.approval_required`, TOOL_CAPABILITIES, "capability", true);
    out[tier] = { models: { allowed, default: def }, harnesses, places, tools, approval_required: approval };
  }
  return { tiers: out };
}

/** The requested model if the tier allows it, otherwise the tier default (e.g. a model removed from policy mid-use). */
export function resolveAgentModel(policy: PolicyConfig, tier: Tier, requested?: string | null): { model: string; substituted: boolean } {
  const { allowed, default: def } = policy.tiers[tier].models;
  if (!requested) return { model: def, substituted: false };
  return allowed.includes(requested) ? { model: requested, substituted: false } : { model: def, substituted: true };
}

export class PolicyStore {
  private readonly hot: HotFile<PolicyConfig>;

  constructor(file: string | undefined = process.env.HOOK_POLICY_FILE, intervalMs = 1000) {
    this.hot = new HotFile(file, DEFAULT_POLICY, validatePolicy, intervalMs);
  }

  get(): PolicyConfig {
    return this.hot.get();
  }

  get lastError(): string | null {
    return this.hot.lastError;
  }

  /** Short content hash so clients and tests can tell when the policy changed. */
  version(): string {
    return createHash("sha256").update(JSON.stringify(this.get())).digest("hex").slice(0, 12);
  }
}

export const policyStore = new PolicyStore();
