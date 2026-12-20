import type { Context, Next } from "hono";
import { appConfigStore, compareVersions } from "../policy/appConfig.js";
import type { GatewayEnv } from "../types.js";

/** Reachable by an outdated app so it can learn it must update, and so health checks keep working. */
const EXEMPT = new Set(["/", "/privacy", "/terms", "/googleb859412994160a56.html", "/health", "/app/config", "/auth/logout", "/swagger", "/swagger/", "/docs", "/openapi.json"]);

function isExempt(path: string): boolean {
  return EXEMPT.has(path) || path.startsWith("/updates/");
}

/**
 * Rejects apps older than the configured minimum with 426 app_update_required.
 * This is upgrade UX, not security: requests without a parseable X-Hook-App-Version are let through.
 */
export async function appVersionGate(c: Context<GatewayEnv>, next: Next) {
  const reported = c.req.header("X-Hook-App-Version");
  const cfg = appConfigStore.get();
  const min = cfg.min_supported_version;
  const exempt = isExempt(c.req.path);
  if (cfg.kill_switch && !exempt) {
    return c.json({ code: "service_unavailable", message: "Hook is temporarily unavailable." }, 503);
  }
  if (reported && !exempt && cfg.disabled_versions.some((v) => compareVersions(reported, v) === 0)) {
    return c.json({ code: "app_version_disabled", message: "This version of Hook has been disabled. Please update.", current_version: reported }, 426);
  }
  if (reported && min && !exempt) {
    const cmp = compareVersions(reported, min);
    if (cmp !== null && cmp < 0) {
      return c.json(
        { code: "app_update_required", message: "Please update Hook to keep using it.", min_supported_version: min, current_version: reported },
        426
      );
    }
  }
  return await next();
}
