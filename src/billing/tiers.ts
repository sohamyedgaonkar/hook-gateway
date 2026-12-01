import { normalizeTier, type Tier } from "./plans.js";

/**
 * Local development (`./run.sh --dev`) runs every user on a paid tier so nobody hits a Free-plan limit mid-test. This only
 * applies in the unsigned-token test mode, which the gateway refuses to start with in production.
 */
function devTier(): Tier | null {
  if (process.env.HOOK_TEST_MODE !== "1" || process.env.HOOK_SKIP_TOKEN_VERIFY !== "1") return null;
  const raw = process.env.HOOK_DEV_TIER;
  return raw ? normalizeTier(raw) : null;
}

let lookupUser: (userId: string) => Promise<string | null | undefined> = async () => "free";

/**
 * Resolves a user's current tier. The auth module binds this to the user store at startup, which keeps
 * billing code free of an import cycle with auth. Unbound (or in unit tests) every user is Free.
 */
export const tierSource: { resolve: (userId: string) => Promise<Tier> } = {
  resolve: async (userId) => devTier() ?? normalizeTier(await lookupUser(userId)),
};

export function bindTierSource(lookup: (userId: string) => Promise<string | null | undefined>): void {
  lookupUser = lookup;
}
