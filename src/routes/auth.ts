/** Public authentication routes: /auth/* */

import { Hono, type Context } from "hono";
import { AuthError, AuthService } from "../auth/authService.js";
import { sharedAuthService } from "../auth/sharedAuth.js";
import type { GatewayEnv } from "../types.js";

export function authErrorResponse(c: Context, err: unknown) {
  if (err instanceof AuthError) {
    if (err.retryAfterSeconds) c.header("Retry-After", String(err.retryAfterSeconds));
    return c.json({ error: err.message, code: err.code }, err.status as 400);
  }
  console.error("[auth] unexpected error:", (err as Error)?.message);
  return c.json({ error: "Internal error.", code: "INTERNAL" }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError(400, "INVALID_BODY", "Expected a JSON object body.");
  }
  return body as Record<string, unknown>;
}

export function createAuthRouter(service: () => AuthService = () => sharedAuthService) {
  const router = new Hono<GatewayEnv>();
  router.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  router.post("/signup", async (c) => {
    try {
      const body = await jsonBody(c);
      const session = await service().signup({
        email: body.email,
        password: body.password,
        fullName: body.full_name,
        device: AuthService.parseDevice(body),
      });
      return c.json(session, 201);
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  router.post("/login", async (c) => {
    try {
      const body = await jsonBody(c);
      return c.json(await service().login({ email: body.email, password: body.password, device: AuthService.parseDevice(body) }));
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  router.post("/refresh", async (c) => {
    try {
      const body = await jsonBody(c);
      return c.json(await service().refresh(body.refresh_token));
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  router.post("/logout", async (c) => {
    try {
      const body = await jsonBody(c);
      await service().logout(body.refresh_token);
      return c.json({ ok: true });
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  router.post("/start", async (c) => {
    try {
      const body = await jsonBody(c);
      if (body.provider !== "google") throw new AuthError(400, "INVALID_PROVIDER", "provider must be 'google'.");
      return c.json(
        await service().startGoogle({
          codeChallenge: body.code_challenge,
          method: body.code_challenge_method,
          device: AuthService.parseDevice(body),
        })
      );
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  router.get("/google/callback", async (c) => {
    const url = await service().googleCallback({
      code: c.req.query("code"),
      state: c.req.query("state"),
      error: c.req.query("error"),
    });
    // A 302 to a custom scheme leaves the browser tab spinning; real browsers get a page that hands off to the app.
    if ((c.req.header("accept") || "").includes("text/html")) return c.html(handoffPage(url));
    return c.redirect(url, 302);
  });

  router.post("/exchange", async (c) => {
    try {
      const body = await jsonBody(c);
      return c.json(await service().exchange({ code: body.code, codeVerifier: body.code_verifier }));
    } catch (err) {
      return authErrorResponse(c, err);
    }
  });

  return router;
}

export const authRouter = createAuthRouter();

function escapeHtml(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function handoffPage(appUrl: string): string {
  const href = escapeHtml(appUrl);
  const failed = /[?&]error=/.test(appUrl);
  const heading = failed ? "Sign-in did not finish" : "You're signed in";
  const js = JSON.stringify(appUrl).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${heading} - Hook</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px -apple-system,system-ui,sans-serif;background:#111;color:#f4f4f4;display:grid;place-items:center;height:100vh;margin:0}
.card{text-align:center;max-width:360px}h1{font-size:20px}p{color:#aaa}a{display:inline-block;margin-top:12px;padding:10px 18px;border-radius:999px;background:#ff8040;color:#fff;text-decoration:none}</style></head>
<body><div class="card"><h1>${heading}</h1><p>Returning to Hook. You can close this tab.</p><a href="${href}">Open Hook</a></div>
<script>setTimeout(function(){location.href=${js}},150);setTimeout(function(){window.close()},1500);</script></body></html>`;
}
