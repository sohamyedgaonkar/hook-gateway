import { Hono, type Context } from "hono";
import { subscriptionStore, toPlanSubscription } from "../billing/subscriptions.js";
import { ReferralError, referralStore } from "../billing/referrals.js";
import { sharedLeaseService } from "../agent/leaseService.js";
import { AuthError } from "../auth/authService.js";
import { sharedAuthService } from "../auth/sharedAuth.js";
import { agentsCapFor, buildPlanSnapshot, messagesCapFor } from "../billing/plans.js";
import { tierSource } from "../billing/tiers.js";
import { sharedUsageService } from "../usage/usageService.js";
import type { GatewayEnv } from "../types.js";
import { authErrorResponse } from "./auth.js";
import { listConnections } from "../connectors/store.js";
import { runConnectorTool } from "../connectors/tools.js";

export const meRouter = new Hono<GatewayEnv>();

meRouter.get("/", async (c) => {
  try {
    return c.json(await sharedAuthService.profile(c.get("userId")));
  } catch (err) {
    return authErrorResponse(c, err);
  }
});

meRouter.get("/devices", async (c) => {
  const devices = await sharedAuthService.devices(c.get("userId"), c.get("deviceId"));
  return c.json({ devices });
});

meRouter.get("/session", (c) => c.json({ user_id: c.get("userId"), device_id: c.get("deviceId") ?? null }));

meRouter.get("/sessions", async (c) => {
  const devices = await sharedAuthService.devices(c.get("userId"), c.get("deviceId"));
  return c.json({ sessions: devices });
});

meRouter.delete("/devices/:id", async (c) => {
  try {
    await sharedAuthService.revokeDevice(c.get("userId"), c.req.param("id"));
    return c.json({ ok: true });
  } catch (err) {
    return authErrorResponse(c, err);
  }
});

meRouter.post("/account/delete", async (c) => {
  try {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") throw new AuthError(400, "INVALID_BODY", "Expected a JSON object body.");
    await sharedAuthService.deleteAccount(c.get("userId"), { confirmEmail: body.confirm_email, password: body.password });
    return c.json({ ok: true });
  } catch (err) {
    return authErrorResponse(c, err);
  }
});

function subOf(userId: string) {
  const r = subscriptionStore.get(userId);
  return r ? toPlanSubscription(r) : undefined;
}

function referralError(c: Context<GatewayEnv>, err: unknown) {
  if (err instanceof ReferralError) return c.json({ error: err.message }, err.status as 400);
  throw err;
}

meRouter.get("/referral", (c) => c.json(referralStore.summary(c.get("userId"))));

meRouter.post("/referral/claim", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { code?: string };
  try {
    return c.json(referralStore.claim(c.get("userId"), String(body.code ?? "")));
  } catch (err) {
    return referralError(c, err);
  }
});

meRouter.post("/referral/code", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { code?: string };
  try {
    return c.json(referralStore.setCode(c.get("userId"), String(body.code ?? "")));
  } catch (err) {
    return referralError(c, err);
  }
});

meRouter.get("/plan", async (c) => {
  const userId = c.get("userId");
  const now = new Date();
  const windowResetsAt = sharedLeaseService.windowResetsAt(now);
  try {
    const tier = await tierSource.resolve(userId);
    const [messagesUsed, agentsUsed] = await Promise.all([sharedUsageService.messagesUsed(userId, now), sharedLeaseService.agentsUsed(userId, now)]);
    return c.json(
      buildPlanSnapshot({
        tier,
        subscription: subOf(userId),
        usage: {
          messages: { used: messagesUsed, cap: messagesCapFor(tier) },
          agents: { used: agentsUsed, cap: agentsCapFor(tier) },
          window_resets_at: windowResetsAt,
        },
      })
    );
  } catch (err) {
    // Fail open: a billing outage must not lock users out of the app.
    console.warn("plan lookup failed, returning fail-open snapshot", err);
    return c.json(
      buildPlanSnapshot({
        tier: "free",
        failOpen: true,
        subscription: subOf(userId),
        usage: { messages: { used: 0, cap: messagesCapFor("free") }, agents: { used: 0, cap: agentsCapFor("free") }, window_resets_at: windowResetsAt },
      })
    );
  }
});

// Calendar and Spotify ride on the connected Google and Spotify accounts; tokens never leave the gateway.
async function viaConnection(c: Context<GatewayEnv>, provider: string, tool: string, args: Record<string, unknown>, approved: boolean) {
  const conn = listConnections(c.get("userId")).find((x) => x.provider === provider && x.status === "connected");
  if (!conn) return c.json({ error: "not_connected", provider }, 409);
  try {
    return c.json({ result: await runConnectorTool(c.get("userId"), conn.id, tool, args, approved) });
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg === "approval_required" ? msg : "tool_failed" }, msg === "approval_required" ? 403 : 502);
  }
}

meRouter.get("/google-calendar/events", (c) =>
  viaConnection(c, "gmail", "calendar_list", { from: c.req.query("from"), to: c.req.query("to") }, false));

meRouter.post("/google-calendar/events/create", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return viaConnection(c, "gmail", "calendar_create", b, b.approved === true);
});

meRouter.get("/spotify/search", (c) => viaConnection(c, "spotify", "spotify_search", { query: c.req.query("q"), type: c.req.query("type") }, false));
