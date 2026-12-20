/**
 * Housekeeping & Admin APIs for Hook Gateway.
 * Protected exclusively by HOOK_ADMIN_KEY (constant-time comparison); disabled (503) when unset.
 */

import crypto from "node:crypto";
import { Hono, type Context, type Next } from "hono";
import { sharedAuthStore } from "../auth/sharedAuth.js";
import type { UserRecord } from "../auth/types.js";
import { sharedLeaseService } from "../agent/leaseService.js";
import {
  PLAN_CATALOG,
  agentsCapFor,
  dictationsCapFor,
  messagesCapFor,
  normalizeTier,
  realtimeSessionsCapFor,
  type Tier,
} from "../billing/plans.js";
import { sharedUsageService, sharedUsageStore } from "../usage/usageService.js";
import type { GatewayEnv } from "../types.js";

const VALID_TIERS = new Set<Tier>(["free", "pro", "max"]);

function timingSafeEqualString(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function requireAdminKey(c: Context<GatewayEnv>, next: Next) {
  const expected = process.env.HOOK_ADMIN_KEY?.trim() ?? "";
  if (expected.length < 16) {
    return c.json(
      { error: "Admin housekeeping API is disabled (HOOK_ADMIN_KEY not configured).", code: "ADMIN_DISABLED" },
      503
    );
  }
  const auth = c.req.header("Authorization");
  const supplied = auth?.startsWith("Bearer ")
    ? auth.slice(7).trim()
    : (c.req.header("X-Admin-Key") ?? "").trim();

  if (!supplied || !timingSafeEqualString(supplied, expected)) {
    return c.json({ error: "Invalid or missing admin key.", code: "ADMIN_UNAUTHORIZED" }, 401);
  }
  return await next();
}

async function resolveUser(input: { email?: unknown; user_id?: unknown }): Promise<UserRecord | null> {
  const userId = typeof input.user_id === "string" ? input.user_id.trim() : "";
  if (userId) return await sharedAuthStore.findUserById(userId);
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (email) return await sharedAuthStore.findUserByEmail(email);
  return null;
}

async function userSummary(user: UserRecord, now = new Date()) {
  const tier = normalizeTier(user.tier);
  const [agentsUsed, messagesUsed, dictationsUsed, realtimeUsed] = await Promise.all([
    sharedLeaseService.agentsUsed(user.id, now),
    sharedUsageService.messagesUsed(user.id, now),
    sharedUsageStore.countedInMonth(user.id, "dictation", now),
    sharedUsageStore.countedInMonth(user.id, "realtime", now),
  ]);
  return {
    id: user.id,
    email: user.email,
    full_name: user.fullName,
    tier,
    created_at: user.createdAt.toISOString(),
    usage: {
      agents: { used: agentsUsed, limit: agentsCapFor(tier) },
      messages: { used: messagesUsed, limit: messagesCapFor(tier) },
      dictation: { used: dictationsUsed, limit: dictationsCapFor(tier) },
      realtime: { used: realtimeUsed, limit: realtimeSessionsCapFor(tier) },
      resets_at: sharedLeaseService.windowResetsAt(now),
    },
  };
}

export const adminRouter = new Hono<GatewayEnv>();

adminRouter.use("*", requireAdminKey);

/** GET /admin/plans — lists configured plan tiers and monthly caps. */
adminRouter.get("/plans", (c) => {
  return c.json({ plans: PLAN_CATALOG });
});

/** GET /admin/users/lookup?email=... | ?user_id=... — inspect a user's tier and current monthly usage. */
adminRouter.get("/users/lookup", async (c) => {
  const email = c.req.query("email");
  const userId = c.req.query("user_id") ?? c.req.query("id");
  if (!email && !userId) {
    return c.json({ error: "Provide ?email= or ?user_id=.", code: "BAD_REQUEST" }, 400);
  }
  const user = await resolveUser({ email, user_id: userId });
  if (!user) return c.json({ error: "User not found.", code: "NOT_FOUND" }, 404);
  return c.json({ user: await userSummary(user) });
});

/** POST /admin/users/tier — change a user's plan tier (free | pro | max). */
adminRouter.post("/users/tier", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ error: "Invalid JSON body.", code: "BAD_REQUEST" }, 400);
  }
  const rawTier = typeof body.tier === "string" ? body.tier.trim().toLowerCase() : "";
  if (!VALID_TIERS.has(rawTier as Tier)) {
    return c.json({ error: "tier must be one of: free, pro, max.", code: "BAD_REQUEST" }, 400);
  }
  const user = await resolveUser({ email: body.email, user_id: body.user_id });
  if (!user) return c.json({ error: "User not found.", code: "NOT_FOUND" }, 404);

  const updated = await sharedAuthStore.setUserTier(user.id, rawTier);
  if (!updated) return c.json({ error: "Failed to update user tier.", code: "NOT_FOUND" }, 404);

  const fresh = (await sharedAuthStore.findUserById(user.id)) ?? { ...user, tier: rawTier };
  return c.json({ updated: true, previous_tier: normalizeTier(user.tier), user: await userSummary(fresh) });
});

/** POST /admin/users/reset-usage — reset a user's agent leases and/or monthly usage counters. */
adminRouter.post("/users/reset-usage", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ error: "Invalid JSON body.", code: "BAD_REQUEST" }, 400);
  }
  const scope = typeof body.scope === "string" ? body.scope.trim().toLowerCase() : "all";
  if (scope !== "all" && scope !== "agents" && scope !== "usage") {
    return c.json({ error: "scope must be one of: all, agents, usage.", code: "BAD_REQUEST" }, 400);
  }
  const user = await resolveUser({ email: body.email, user_id: body.user_id });
  if (!user) return c.json({ error: "User not found.", code: "NOT_FOUND" }, 404);

  if (scope === "all" || scope === "agents") {
    await sharedLeaseService.purgeUser(user.id);
  }
  if (scope === "all" || scope === "usage") {
    await sharedUsageService.purgeUser(user.id);
  }

  return c.json({ reset: true, scope, user: await userSummary(user) });
});
