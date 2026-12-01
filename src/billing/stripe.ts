import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

const TOLERANCE_SECONDS = 300;

/** Verifies a `Stripe-Signature` header (`t=...,v1=...`) over the raw body. */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.split("=", 2) as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0) return false;
  if (Math.abs(nowSeconds - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return sigs.some((s) => {
    const given = Buffer.from(s, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export class BillingError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

async function stripePost(path: string, form: Record<string, string>): Promise<any> {
  if (!config.stripe.secretKey) throw new BillingError("billing_not_configured", "Stripe is not configured", 503);
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.stripe.secretKey}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg: string = json?.error?.message ?? "stripe error";
    if (/coupon|promotion|discount/i.test(msg)) throw new BillingError("invalid_discount_code", msg);
    throw new BillingError("stripe_error", msg, 502);
  }
  return json;
}

export async function createCheckoutSession(input: {
  userId: string;
  email?: string;
  plan: "pro" | "max";
  interval: "month" | "year";
  customerId?: string;
  discountCode?: string;
}): Promise<{ url: string }> {
  const price = config.stripe.prices[`${input.plan}_${input.interval}`];
  if (!price) throw new BillingError("price_not_configured", "No price for that plan", 503);
  const form: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: config.stripe.successUrl,
    cancel_url: config.stripe.cancelUrl,
    client_reference_id: input.userId,
    "subscription_data[metadata][user_id]": input.userId,
    "subscription_data[metadata][plan]": input.plan,
  };
  if (input.customerId) form.customer = input.customerId;
  else if (input.email) form.customer_email = input.email;
  if (input.discountCode) form["discounts[0][promotion_code]"] = input.discountCode;
  const session = await stripePost("checkout/sessions", form);
  return { url: session.url };
}

export async function createPortalSession(customerId: string): Promise<{ url: string }> {
  const session = await stripePost("billing_portal/sessions", { customer: customerId, return_url: config.stripe.successUrl });
  return { url: session.url };
}

export async function cancelStripeSubscription(subscriptionId: string): Promise<void> {
  if (!config.stripe.secretKey) return;
  await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${config.stripe.secretKey}` },
  }).catch(() => undefined);
}
