/**
 * Model Pricing Ledger & Cost Calculation Engine
 * HeyClicky parity: ClickyOpenAIModelPricing & ClickyAgentTurnCostLedger
 */

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd?: number;
  cacheWritePerMillionUsd?: number;
}

export const MODEL_PRICING_TABLE: Record<string, ModelPricing> = {
  // Anthropic Claude Models
  "claude-3-5-sonnet-20241022": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cacheReadPerMillionUsd: 0.3,
    cacheWritePerMillionUsd: 3.75,
  },
  "claude-3-7-sonnet": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cacheReadPerMillionUsd: 0.3,
    cacheWritePerMillionUsd: 3.75,
  },
  "claude-opus-4-5": {
    inputPerMillionUsd: 15.0,
    outputPerMillionUsd: 75.0,
    cacheReadPerMillionUsd: 1.5,
    cacheWritePerMillionUsd: 18.75,
  },
  "claude-3-haiku-20240307": {
    inputPerMillionUsd: 0.25,
    outputPerMillionUsd: 1.25,
    cacheReadPerMillionUsd: 0.025,
    cacheWritePerMillionUsd: 0.3,
  },

  // Rates shown in HeyClicky's model picker; cache rates unknown.
  "claude-opus-5-5": { inputPerMillionUsd: 4.0, outputPerMillionUsd: 20.0 },
  "gpt-6.1-sol": { inputPerMillionUsd: 2.0, outputPerMillionUsd: 10.0 },
  "gpt-6.1-terra": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },
  "deepseek-v4.1-flash": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },

  // Google Gemini (list prices as of writing; verify before billing real users)
  "gemini-helium": { inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5, cacheReadPerMillionUsd: 0.075 },
  "gemini-4-neon": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cacheReadPerMillionUsd: 0.15 },
  "gemini-4-carbon": { inputPerMillionUsd: 4.0, outputPerMillionUsd: 20.0, cacheReadPerMillionUsd: 0.2 },
  "gemini-3.5-flash-lite": { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  "gemini-3.5-flash": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  "gemini-2.5-flash": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  "gemini-2.5-pro": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },

  // OpenAI Models
  "gpt-4o": {
    inputPerMillionUsd: 2.5,
    outputPerMillionUsd: 10.0,
    cacheReadPerMillionUsd: 1.25,
  },
  "gpt-4o-mini": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cacheReadPerMillionUsd: 0.075,
  },
  "o3-mini": {
    inputPerMillionUsd: 1.1,
    outputPerMillionUsd: 4.4,
    cacheReadPerMillionUsd: 0.55,
  },
  "gpt-4.5-preview": {
    inputPerMillionUsd: 75.0,
    outputPerMillionUsd: 150.0,
    cacheReadPerMillionUsd: 37.5,
  },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

const FALLBACK_PRICING: ModelPricing = {
  inputPerMillionUsd: 3.0,
  outputPerMillionUsd: 15.0,
  cacheReadPerMillionUsd: 0.3,
};

export interface ResolvedPricing {
  pricing: ModelPricing;
  match: "exact" | "prefix" | "fallback";
}

/** Exact model id, then the longest table key that prefixes it (dated snapshots), else a flagged fallback. */
export function resolvePricing(model: string): ResolvedPricing {
  const normalized = model.replace(/^google\//, "");
  const exact = MODEL_PRICING_TABLE[model] || MODEL_PRICING_TABLE[normalized];
  if (exact) return { pricing: exact, match: "exact" };
  const prefix = Object.keys(MODEL_PRICING_TABLE)
    .filter((key) => normalized.startsWith(key) || model.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix) return { pricing: MODEL_PRICING_TABLE[prefix], match: "prefix" };
  return { pricing: FALLBACK_PRICING, match: "fallback" };
}

const warnedModels = new Set<string>();

/** HeyClicky's picker prices OpenAI "fast" processing at twice standard and "Ultrafast" at six times. */
export const SERVICE_TIER_MULTIPLIER = { fast: 2, ultrafast: 6 } as const;

export function calculateTurnCostUsd(model: string, usage: TokenUsage, serviceTier?: keyof typeof SERVICE_TIER_MULTIPLIER): number {
  const { pricing, match } = resolvePricing(model);
  if (match === "fallback" && !warnedModels.has(model)) {
    warnedModels.add(model);
    console.warn(`pricing: no price for model "${model}", using fallback rates`);
  }

  const inputCost = (usage.inputTokens / 1_000_000) * pricing.inputPerMillionUsd;
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  const cacheReadCost = ((usage.cacheReadTokens || 0) / 1_000_000) * (pricing.cacheReadPerMillionUsd || 0);
  const cacheWriteCost = ((usage.cacheWriteTokens || 0) / 1_000_000) * (pricing.cacheWritePerMillionUsd || 0);

  const total = (inputCost + outputCost + cacheReadCost + cacheWriteCost) * (serviceTier ? SERVICE_TIER_MULTIPLIER[serviceTier] : 1);
  return Math.round(total * 1_000_000) / 1_000_000; // 6 decimal precision ($0.000001)
}

