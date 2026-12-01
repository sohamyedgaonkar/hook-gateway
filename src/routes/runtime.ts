import { Hono } from "hono";
import type { Tier } from "../billing/plans.js";
import { tierSource } from "../billing/tiers.js";
import { AGENT_HARNESSES, AGENT_MODELS, AGENT_PLACES, policyStore, resolveAgentModel } from "../policy/runtimePolicy.js";
import type { GatewayEnv } from "../types.js";

export { AGENT_HARNESSES, AGENT_MODELS, AGENT_PLACES };

export const runtimeRouter = new Hono<GatewayEnv>();

/** A tier lookup failure must not break the app; serve the most restrictive policy. */
async function tierOf(userId: string): Promise<Tier> {
  try {
    return await tierSource.resolve(userId);
  } catch (error) {
    console.warn("tier lookup failed for runtime policy, using free", error);
    return "free";
  }
}

runtimeRouter.get("/model-policy", async (c) => {
  const policy = policyStore.get();
  const tier = await tierOf(c.get("userId"));
  const mine = policy.tiers[tier];
  return c.json({
    tier,
    harnesses: AGENT_HARNESSES,
    places: AGENT_PLACES,
    models: AGENT_MODELS,
    default_model: { free: policy.tiers.free.models.default, pro: policy.tiers.pro.models.default, max: policy.tiers.max.models.default },
    allowed: { harnesses: mine.harnesses, places: mine.places, models: mine.models.allowed },
    effective_default_model: resolveAgentModel(policy, tier).model,
    policy_version: policyStore.version(),
  });
});

runtimeRouter.get("/tool-policy", async (c) => {
  const policy = policyStore.get();
  const tier = await tierOf(c.get("userId"));
  const mine = policy.tiers[tier];
  return c.json({ tier, places: mine.tools, approval_required: mine.approval_required, policy_version: policyStore.version() });
});
