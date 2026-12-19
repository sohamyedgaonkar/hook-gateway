import { config } from "../config.js";
import { GatewayDb } from "../db.js";
import { sharedLeaseService } from "../agent/leaseService.js";
import { bindTierSource } from "../billing/tiers.js";
import { cancelStripeSubscription } from "../billing/stripe.js";
import { subscriptionStore } from "../billing/subscriptions.js";
import { referralStore } from "../billing/referrals.js";
import { sharedAgentMessageService } from "../threads/agentMessageService.js";
import { sharedAgentRunStore } from "../agentRuns/agentRunStore.js";
import { purgeUserSkills } from "../skills/store.js";
import { purgeUserLearning } from "../learning/learningStore.js";
import { purgeUserPreferences } from "../routes/preferences.js";
import { sharedUsageService } from "../usage/usageService.js";
import { AuthService } from "./authService.js";
import { GoogleOidc } from "./google.js";
import { MemoryAuthStore } from "./memoryAuthStore.js";
import { PgAuthStore } from "./pgAuthStore.js";
import { keyRingFromEnv } from "./tokens.js";
import type { AuthStore } from "./types.js";

/** Postgres when a database host is configured or in production; in-memory otherwise (tests, local dev). */
export function createDefaultAuthStore(env: NodeJS.ProcessEnv = process.env): AuthStore {
  const usePostgres = env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST);
  const pool = usePostgres ? GatewayDb.shared.pgPool : null;
  return pool ? new PgAuthStore(pool) : new MemoryAuthStore();
}

export const sharedAuthStore = createDefaultAuthStore();

export const sharedAuthService = new AuthService({
  store: sharedAuthStore,
  ring: keyRingFromEnv(process.env, config.auth.jwtSecret),
  google: new GoogleOidc(config.auth.google),
  publicUrl: config.auth.publicUrl,
  appRedirect: config.auth.appRedirect,
  onUserDeleted: async (userId) => {
    await sharedLeaseService.purgeUser(userId);
    await sharedUsageService.purgeUser(userId);
    await sharedAgentMessageService.purgeUser(userId);
    await sharedAgentRunStore.purgeUser(userId);
    await purgeUserSkills(userId);
    await purgeUserLearning(userId);
    const sub = subscriptionStore.get(userId);
    if (sub?.subscriptionId) await cancelStripeSubscription(sub.subscriptionId).catch(() => undefined);
    subscriptionStore.remove(userId);
    referralStore.purge(userId);
    purgeUserPreferences(userId);
  },
});

bindTierSource(async (userId) => (await sharedAuthStore.findUserById(userId))?.tier);
