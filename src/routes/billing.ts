import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { config } from "../config.js";
import { sharedAuthStore } from "../auth/sharedAuth.js";
import { sharedLeaseService } from "../agent/leaseService.js";
import { sharedUsageService } from "../usage/usageService.js";
import { tierSource } from "../billing/tiers.js";
import { agentsCapFor, buildPaywall, messagesCapFor, dictationsCapFor, realtimeSessionsCapFor, type PaywallSurface, type Tier } from "../billing/plans.js";
import { BillingError, createCheckoutSession, createPortalSession, verifyStripeSignature } from "../billing/stripe.js";
import { entitledTier, planFromPriceId, subscriptionStore, type StripeStatus } from "../billing/subscriptions.js";

export const billingRouter = new Hono<GatewayEnv>();

function fail(c: any, err: unknown) {
  if (err instanceof BillingError) return c.json({ error: err.code }, err.status);
  console.warn("billing error", err);
  return c.json({ error: "billing_failed" }, 502);
}

billingRouter.post("/checkout", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => ({}))) as { plan?: string; interval?: string; discount_code?: string };
  if ((body.plan !== "pro" && body.plan !== "max") || (body.interval !== "month" && body.interval !== "year")) {
    return c.json({ error: "invalid_request" }, 400);
  }
  try {
    const user = await sharedAuthStore.findUserById(userId);
    const out = await createCheckoutSession({
      userId,
      email: user?.email,
      plan: body.plan,
      interval: body.interval,
      customerId: subscriptionStore.get(userId)?.customerId,
      discountCode: body.discount_code,
    });
    return c.json(out);
  } catch (err) {
    return fail(c, err);
  }
});

billingRouter.post("/portal", async (c) => {
  const customerId = subscriptionStore.get(c.get("userId"))?.customerId;
  if (!customerId) return c.json({ error: "no_subscription" }, 404);
  try {
    return c.json(await createPortalSession(customerId));
  } catch (err) {
    return fail(c, err);
  }
});

// Which usage meters are close to their cap, so the app can warn before the paywall appears.
billingRouter.get("/limits-alerts", async (c) => {
  const userId = c.get("userId");
  const now = new Date();
  const tier = await tierSource.resolve(userId);
  const meters = [
    { surface: "messages", used: await sharedUsageService.messagesUsed(userId, now), limit: messagesCapFor(tier) },
    { surface: "agents", used: await sharedLeaseService.agentsUsed(userId, now), limit: agentsCapFor(tier) },
  ];
  const alerts = meters
    .filter((m) => m.limit > 0 && m.used / m.limit >= 0.8)
    .map((m) => ({ surface: m.surface, used: m.used, limit: m.limit, level: m.used >= m.limit ? "reached" : "near" }));
  return c.json({ alerts, resets_at: sharedLeaseService.windowResetsAt(now) });
});

billingRouter.get("/paywall", async (c) => {
  const surface = c.req.query("surface") as PaywallSurface;
  if (!["messages", "agents", "dictation", "realtime"].includes(surface)) return c.json({ error: "invalid_surface" }, 400);
  const userId = c.get("userId");
  const now = new Date();
  const tier = await tierSource.resolve(userId);
  let used = 0;
  let limit = 0;
  if (surface === "messages") {
    used = await sharedUsageService.messagesUsed(userId, now);
    limit = messagesCapFor(tier);
  } else if (surface === "agents") {
    used = await sharedLeaseService.agentsUsed(userId, now);
    limit = agentsCapFor(tier);
  } else if (surface === "realtime") {
    limit = realtimeSessionsCapFor(tier);
  } else {
    limit = dictationsCapFor(tier);
  }
  return c.json(buildPaywall({ surface, tier, used, limit, resetAt: sharedLeaseService.windowResetsAt(now) }));
});

billingRouter.post("/webhook", async (c) => {
  const raw = await c.req.text();
  if (!verifyStripeSignature(raw, c.req.header("stripe-signature") ?? "", config.stripe.webhookSecret)) {
    return c.json({ error: "invalid_signature" }, 400);
  }
  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ error: "invalid_payload" }, 400);
  }
  if (!subscriptionStore.claimEvent(event.id)) return c.json({ received: true, duplicate: true });

  const obj = event.data?.object ?? {};
  if (event.type === "checkout.session.completed") {
    // The subscription.* events carry full state; remember the customer link only.
    const userId = obj.metadata?.user_id ?? obj.client_reference_id;
    if (userId && obj.customer && !subscriptionStore.get(userId)) {
      subscriptionStore.upsert({
        userId,
        customerId: obj.customer,
        subscriptionId: obj.subscription ?? "",
        status: "incomplete",
        plan: "free",
        interval: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        cancelAt: null,
      });
    }
  } else if (event.type?.startsWith("customer.subscription.")) {
    const userId: string | undefined = obj.metadata?.user_id ?? subscriptionStore.userForCustomer(obj.customer);
    if (userId) {
      const deleted = event.type === "customer.subscription.deleted";
      const status: StripeStatus = deleted ? "canceled" : obj.status;
      const mapped = planFromPriceId(obj.items?.data?.[0]?.price?.id);
      const plan: Tier = mapped?.plan ?? "free";
      subscriptionStore.upsert({
        userId,
        customerId: obj.customer,
        subscriptionId: obj.id,
        status,
        plan,
        interval: mapped?.interval ?? null,
        currentPeriodStart: obj.current_period_start ?? null,
        currentPeriodEnd: obj.current_period_end ?? null,
        cancelAtPeriodEnd: !!obj.cancel_at_period_end,
        cancelAt: obj.cancel_at ?? null,
      });
      await sharedAuthStore.setUserTier(userId, deleted ? "free" : entitledTier(status, plan));
    }
  }
  return c.json({ received: true });
});
