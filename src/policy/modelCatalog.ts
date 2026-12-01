/**
 * Maps the agent model aliases in runtimePolicy to concrete upstream model ids and reasoning levels.
 * Ids are the ones observed in HeyClicky's bundled model catalog and UI. An alias with no observed id
 * (`standard`) resolves to null until its id is confirmed; callers then use the provider default.
 */

import type { AgentModel } from "./runtimePolicy.js";

export const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export type ServiceTier = "fast" | "ultrafast";

export interface CatalogModel {
  /** Upstream model id, or null when not yet confirmed. */
  id: string | null;
  provider: "openai" | "anthropic" | "openrouter" | "gemini" | null;
  defaultReasoning: ReasoningLevel;
  /** OpenAI processing tier the picker entry selects (HeyClicky's "fast" and "Ultrafast"). */
  serviceTier?: ServiceTier;
}

export const MODEL_CATALOG: Record<AgentModel, CatalogModel> = {
  standard: { id: null, provider: null, defaultReasoning: "medium" },
  astra: { id: "gpt-6-astra", provider: "openai", defaultReasoning: "low" },
  sol: { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "medium" },
  terra: { id: "gpt-6.1-terra", provider: "openai", defaultReasoning: "medium" },
  luna: { id: "gpt-6-luna", provider: "openai", defaultReasoning: "medium" },
  fable: { id: "claude-fable-5-1", provider: "anthropic", defaultReasoning: "medium" },
  opus: { id: "claude-opus-5-5", provider: "anthropic", defaultReasoning: "medium" },
  sonnet: { id: "claude-sonnet-5-5", provider: "anthropic", defaultReasoning: "medium" },
  haiku: { id: "claude-haiku-5-5", provider: "anthropic", defaultReasoning: "medium" },
  "gemini-pro": { id: process.env.HOOK_GEMINI_PRO_MODEL || "gemini-3.5-flash", provider: "gemini", defaultReasoning: "medium" },
  "gemini-flash": { id: process.env.HOOK_GEMINI_FLASH_MODEL || "gemini-3.5-flash-lite", provider: "gemini", defaultReasoning: "medium" },
};

const deepseek = process.env.HOOK_DEEPSEEK_MODEL || "deepseek/deepseek-v4.1-flash";

/** Conversational-only picker entries, named after the selections observed in HeyClicky's one-brain model picker. */
export const BRAIN_MODELS: Record<string, CatalogModel> = {
  "deepseek-flash": { id: deepseek, provider: "openrouter", defaultReasoning: "medium" },
  "deepseek-flash-high": { id: deepseek, provider: "openrouter", defaultReasoning: "high" },
  "deepseek-v4.1-flash-medium": { id: deepseek, provider: "openrouter", defaultReasoning: "medium" },
  "deepseek-v4.1-flash-high": { id: deepseek, provider: "openrouter", defaultReasoning: "high" },
  "gpt-6.1-terra-fast-medium": { id: "gpt-6.1-terra", provider: "openai", defaultReasoning: "medium", serviceTier: "fast" },
  "gpt-6.1-sol-medium": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "medium" },
  "gpt-6.1-sol-fast": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "low", serviceTier: "fast" },
  "gpt-6.1-sol-fast-medium": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "medium", serviceTier: "fast" },
  "gpt-6.1-sol-ultrafast": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "low", serviceTier: "ultrafast" },
  "gpt-6.1-sol-ultrafast-medium": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "medium", serviceTier: "ultrafast" },
  "gpt-6.1-sol-ultrafast-high": { id: "gpt-6.1-sol", provider: "openai", defaultReasoning: "high", serviceTier: "ultrafast" },
  "claude-opus-5-5-low": { id: "claude-opus-5-5", provider: "anthropic", defaultReasoning: "low" },
  "claude-sonnet-5-5-low": { id: "claude-sonnet-5-5", provider: "anthropic", defaultReasoning: "low" },
  "claude-haiku-5-5-low": { id: "claude-haiku-5-5", provider: "anthropic", defaultReasoning: "low" },
};

/** The conversational default: GPT-6.1 Sol at medium effort on fast processing (the entry HeyClicky labels "The default"). */
export const DEFAULT_BRAIN_MODEL = process.env.HOOK_DEFAULT_BRAIN_MODEL || "gpt-6.1-sol-fast-medium";

export function resolveModelId(alias: string): CatalogModel | undefined {
  return (MODEL_CATALOG as Record<string, CatalogModel>)[alias] ?? BRAIN_MODELS[alias];
}
