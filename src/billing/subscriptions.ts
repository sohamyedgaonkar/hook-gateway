import type { PlanSubscription, Tier } from "./plans.js";
import { config } from "../config.js";

export type StripeStatus = "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "incomplete" | "incomplete_expired" | "paused";

export interface SubscriptionRecord {
  userId: string;
  customerId: string;
  subscriptionId: string;
  status: StripeStatus;
  plan: Tier;
  interval: "month" | "year" | null;
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: number | null;
}

/** Tier granted for a Stripe status. past_due keeps access during Stripe's retry window. */
export function entitledTier(status: StripeStatus, plan: Tier): Tier {
  return status === "active" || status === "trialing" || status === "past_due" ? plan : "free";
}

export function planFromPriceId(priceId: string | undefined): { plan: Tier; interval: "month" | "year" } | null {
  for (const [key, id] of Object.entries(config.stripe.prices)) {
    if (id && id === priceId) {
      const [plan, interval] = key.split("_");
      return { plan: plan as Tier, interval: interval as "month" | "year" };
    }
  }
  return null;
}

export function toPlanSubscription(r: SubscriptionRecord): PlanSubscription {
  const iso = (s: number | null) => (s ? new Date(s * 1000).toISOString() : null);
  return {
    status: r.status,
    current_period_start: iso(r.currentPeriodStart),
    current_period_end: iso(r.currentPeriodEnd),
    product_id: r.plan,
    cancel_at_period_end: r.cancelAtPeriodEnd,
    cancel_at: iso(r.cancelAt),
    billing_interval: r.interval,
  } as unknown as PlanSubscription;
}

class SubscriptionStore {
  private byUser = new Map<string, SubscriptionRecord>();
  private customers = new Map<string, string>();
  private events = new Set<string>();

  /** Returns false when the event id was already processed. */
  claimEvent(id: string): boolean {
    if (this.events.has(id)) return false;
    this.events.add(id);
    return true;
  }
  upsert(r: SubscriptionRecord): void {
    this.byUser.set(r.userId, r);
    this.customers.set(r.customerId, r.userId);
  }
  get(userId: string): SubscriptionRecord | undefined {
    return this.byUser.get(userId);
  }
  userForCustomer(customerId: string): string | undefined {
    return this.customers.get(customerId);
  }
  remove(userId: string): SubscriptionRecord | undefined {
    const r = this.byUser.get(userId);
    this.byUser.delete(userId);
    return r;
  }
}

export const subscriptionStore = new SubscriptionStore();
