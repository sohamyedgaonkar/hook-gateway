/**
 * Authentication Middleware for Hook Gateway
 * Verifies user access tokens (HS256 JWT with kid/exp, device session must be active)
 * and ephemeral Harness tokens (tok_...). /health and /auth/* are public.
 */

import type { Context, Next } from "hono";
import { sharedAuthService } from "../auth/sharedAuth.js";
import { GatewayDb } from "../db.js";
import type { GatewayEnv } from "../types.js";

const unauthorized = (c: Context, error: string, code: string) => c.json({ error, code }, 401);

export async function authMiddleware(c: Context<GatewayEnv>, next: Next) {
  if (
    c.req.path === "/" ||
    c.req.path === "/privacy" ||
    c.req.path === "/terms" ||
    c.req.path === "/googleb859412994160a56.html" ||
    c.req.path === "/health" ||
    c.req.path === "/app/config" ||
    c.req.path.startsWith("/updates/") ||
    c.req.path === "/swagger" ||
    c.req.path === "/swagger/" ||
    c.req.path === "/docs" ||
    c.req.path === "/openapi.json" ||
    c.req.path === "/auth" ||
    c.req.path.startsWith("/auth/") ||
    c.req.path === "/admin" ||
    c.req.path.startsWith("/admin/") ||
    c.req.path === "/connectors/callback"
  ) {
    return await next();
  }

  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return unauthorized(c, "Missing or invalid Authorization header. Expected 'Bearer <token>'.", "UNAUTHORIZED");
  }
  const token = authHeader.substring(7).trim();
  const deviceHeader = c.req.header("X-Hook-Device-ID");

  // Harness ephemeral tokens
  if (token.startsWith("tok_")) {
    const verification = await GatewayDb.shared.verifyHarnessToken(token);
    if (!verification.valid) return unauthorized(c, "Harness token has expired or is invalid.", "TOKEN_EXPIRED");
    c.set("userId", verification.userId || "anonymous");
    c.set("jobId", verification.jobId);
    c.set("deviceId", deviceHeader);
    c.set("authType", "harness");
    return await next();
  }

  // Test-only unsigned tokens: never honoured unless HOOK_TEST_MODE=1 (refused at production startup).
  if (process.env.HOOK_TEST_MODE === "1") {
    const parts = token.split(".");
    if (parts.length === 3 && (parts[2].startsWith("test_mock_sig") || parts[2] === "sig")) {
      try {
        const sub = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8")).sub;
        if (typeof sub === "string" && sub.length > 0) {
          c.set("userId", sub);
          c.set("deviceId", deviceHeader);
          c.set("authType", "user_jwt");
          return await next();
        }
      } catch {
        // fall through to normal verification
      }
    }
  }

  // Test mode (HOOK_TEST_MODE=1, e.g. `./run.sh --dev`) skips signature checks entirely: the token's `sub` becomes the
  // user, falling back to a fixed dev user. Never honoured in production (refused at startup).
  if (process.env.HOOK_TEST_MODE === "1" && process.env.HOOK_SKIP_TOKEN_VERIFY === "1") {
    let sub = "11111111-1111-1111-1111-111111111111";
    try {
      const claimed = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8")).sub;
      if (typeof claimed === "string" && claimed.length > 0) sub = claimed;
    } catch {
      // not a JWT: use the dev user
    }
    c.set("userId", sub);
    c.set("deviceId", deviceHeader);
    c.set("authType", "user_jwt");
    return await next();
  }

  const result = await sharedAuthService.authenticate(token);
  if (!result.ok) {
    const message =
      result.code === "TOKEN_EXPIRED" ? "Access token expired." : result.code === "SESSION_REVOKED" ? "Session was revoked." : "Invalid access token.";
    return unauthorized(c, message, result.code);
  }
  c.set("userId", result.userId);
  c.set("deviceId", result.deviceId);
  c.set("authType", "user_jwt");
  return await next();
}

/** Rejects harness tokens on routes that only the signed-in user may call. */
export async function requireUserToken(c: Context<GatewayEnv>, next: Next) {
  if (c.get("authType") !== "user_jwt") {
    return c.json({ error: "This endpoint requires a user session.", code: "FORBIDDEN_SCOPE" }, 403);
  }
  return await next();
}
