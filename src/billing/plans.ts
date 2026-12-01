/**
 * Plan catalog, plan snapshot and paywall payload.
 * Field names follow the HeyClicky wire contract (decoded PlanSnapshot, Usage, Bucket,
 * PaywallPayload, PaywallPlanOption). Caps and prices are Hook design choices and live only here.
 */

export type Tier = "free" | "pro" | "max";
export type PaywallSurface = "messages" | "agents" | "dictation" | "realtime";

export interface PlanDefinition {
  key: Tier;
  name: string;
  monthlyPriceUsdCents: number;
  yearlyPriceUsdCents: number;
  agentsCap: number;
  messagesCap: number;
  /** Dictations (one recording sent for transcription) per month. */
  dictationsCap: number;
  /** Realtime voice sessions per month. */
  realtimeSessionsCap: number;
  tagline: string;
}

export const PLAN_CATALOG: Record<Tier, PlanDefinition> = {
  free: { key: "free", name: "Free", monthlyPriceUsdCents: 0, yearlyPriceUsdCents: 0, agentsCap: 5, messagesCap: 100, dictationsCap: 200, realtimeSessionsCap: 50, tagline: "Try Hook" },
  pro: { key: "pro", name: "Pro", monthlyPriceUsdCents: 2000, yearlyPriceUsdCents: 20000, agentsCap: 100, messagesCap: 5000, dictationsCap: 10000, realtimeSessionsCap: 2000, tagline: "For everyday work" },
  max: { key: "max", name: "Max", monthlyPriceUsdCents: 10000, yearlyPriceUsdCents: 100000, agentsCap: 500, messagesCap: 20000, dictationsCap: 50000, realtimeSessionsCap: 10000, tagline: "For heavy use" },
};

const TIER_ORDER: Tier[] = ["free", "pro", "max"];

/** Stored tiers outside the catalog map explicitly: 'enterprise' gets Max limits, anything unknown is Free. */
export function normalizeTier(raw: string | null | undefined): Tier {
  if (raw === "pro" || raw === "max" || raw === "free") return raw;
  if (raw === "enterprise") return "max";
  return "free";
}

export function agentsCapFor(tier: Tier): number {
  return PLAN_CATALOG[tier].agentsCap;
}

export function messagesCapFor(tier: Tier): number {
  return PLAN_CATALOG[tier].messagesCap;
}

export function dictationsCapFor(tier: Tier): number {
  return PLAN_CATALOG[tier].dictationsCap;
}

export function realtimeSessionsCapFor(tier: Tier): number {
  return PLAN_CATALOG[tier].realtimeSessionsCap;
}

export interface Bucket {
  used: number;
  cap: number;
}

export interface PlanUsage {
  messages: Bucket;
  agents: Bucket;
  window_resets_at: string | null;
}

export interface PlanSubscription {
  status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  product_id: string | null;
  cancel_at_period_end: boolean;
  cancel_at: string | null;
  billing_interval: "month" | "year" | null;
}

export interface PlanSnapshot {
  plan: "free" | "unlimited";
  tier: Tier;
  subscription: PlanSubscription | null;
  usage: PlanUsage;
  billing_enforcement: "on" | "off";
  unlimited_agents_cap: number;
  pro_agents_cap: number;
  max_agents_cap: number;
  pro_yearly_available: boolean;
  max_yearly_available: boolean;
  is_fail_open_fallback: boolean;
  tier_source: string;
  team_name: string | null;
}

export function buildPlanSnapshot(params: {
  tier: Tier;
  usage: PlanUsage;
  subscription?: PlanSubscription | null;
  failOpen?: boolean;
}): PlanSnapshot {
  const failOpen = params.failOpen === true;
  return {
    plan: params.tier === "free" ? "free" : "unlimited",
    tier: params.tier,
    subscription: params.subscription ?? null,
    usage: params.usage,
    billing_enforcement: failOpen ? "off" : "on",
    unlimited_agents_cap: PLAN_CATALOG.pro.agentsCap,
    pro_agents_cap: PLAN_CATALOG.pro.agentsCap,
    max_agents_cap: PLAN_CATALOG.max.agentsCap,
    pro_yearly_available: PLAN_CATALOG.pro.yearlyPriceUsdCents > 0,
    max_yearly_available: PLAN_CATALOG.max.yearlyPriceUsdCents > 0,
    is_fail_open_fallback: failOpen,
    tier_source: failOpen ? "fallback" : "gateway",
    team_name: null,
  };
}

function dollars(cents: number): string {
  const value = cents / 100;
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

export interface PaywallPlanOption {
  key: "pro" | "max";
  name: string;
  price_display: string;
  agents_cap: number;
  tagline: string;
  cta_label: string;
  recommended: boolean;
  yearly_price_display: string;
  yearly_billed_summary: string;
}

export interface PaywallPayload {
  reason: "quota_exceeded" | "payment_problem";
  surface: PaywallSurface;
  title: string;
  body: string;
  cta_label: string;
  price_display: string;
  current_usage: number;
  limit: number;
  reset_at: string | null;
  plans: PaywallPlanOption[];
  yearly_savings_label: string | null;
  default_interval: "month" | "year";
}

const SURFACE_COPY: Record<PaywallSurface, { title: string; unit: string }> = {
  messages: { title: "You've used all your messages", unit: "messages" },
  agents: { title: "You've used all your agent runs", unit: "agent runs" },
  dictation: { title: "You've used all your dictation", unit: "dictations" },
  realtime: { title: "You've used all your voice conversations", unit: "voice conversations" },
};

/** Paywall shown when `tier` has exhausted its allowance. Offers the tiers above it. */
export function buildPaywall(params: {
  surface: PaywallSurface;
  tier: Tier;
  used: number;
  limit: number;
  resetAt: string | null;
}): PaywallPayload {
  const copy = SURFACE_COPY[params.surface];
  const upgrades = TIER_ORDER.slice(TIER_ORDER.indexOf(params.tier) + 1) as Array<"pro" | "max">;
  const plans: PaywallPlanOption[] = upgrades.map((key, index) => {
    const plan = PLAN_CATALOG[key];
    const yearlySaved = plan.monthlyPriceUsdCents * 12 - plan.yearlyPriceUsdCents;
    return {
      key,
      name: plan.name,
      price_display: `${dollars(plan.monthlyPriceUsdCents)}/mo`,
      agents_cap: plan.agentsCap,
      tagline: plan.tagline,
      cta_label: `Upgrade to ${plan.name}`,
      recommended: index === 0,
      yearly_price_display: `${dollars(plan.yearlyPriceUsdCents / 12)}/mo`,
      yearly_billed_summary: `Billed ${dollars(plan.yearlyPriceUsdCents)} per year (save ${dollars(yearlySaved)})`,
    };
  });
  const recommended = plans[0];
  return {
    reason: "quota_exceeded",
    surface: params.surface,
    title: copy.title,
    body: `The ${PLAN_CATALOG[params.tier].name} plan includes ${params.limit} ${copy.unit} per month.`,
    cta_label: recommended ? recommended.cta_label : "Contact us",
    price_display: recommended ? recommended.price_display : "",
    current_usage: params.used,
    limit: params.limit,
    reset_at: params.resetAt,
    plans,
    yearly_savings_label: recommended ? "Save 2 months with yearly billing" : null,
    default_interval: "month",
  };
}
