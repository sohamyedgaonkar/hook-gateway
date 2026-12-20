import { installOutboundLogging, requestLogger } from "./middleware/devLog.js";
import { securityHeaders, bodyLimit, rateLimit } from "./middleware/hardening.js";
/**
 * Hook Cloud & Local LLM Gateway
 * Server-Sent Events (SSE) Streaming, Token Accounting & Autonomous Agent Dispatch
 */

import { proactiveRouter, notificationsRouter, calendarRouter } from "./routes/proactive.js";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { assertProductionConfig, config } from "./config.js";
import { appVersionGate } from "./middleware/appVersion.js";
import { authMiddleware, requireUserToken } from "./middleware/auth.js";
import { appConfigRouter } from "./routes/appConfig.js";
import { updatesRouter } from "./routes/updates.js";
import { authRouter } from "./routes/auth.js";
import { agentRouter } from "./routes/agent.js";
import { attachRealtimeRelay } from "./realtime/attach.js";
import { realtimeRouter } from "./routes/realtime.js";
import { openaiProxyRouter } from "./routes/openaiProxy.js";
import { hydrateMemory } from "./routes/memory.js";
import { hydratePreferences, preferencesRouter } from "./routes/preferences.js";
import { hydrateConnections } from "./connectors/store.js";
import { brainRouter } from "./routes/brain.js";
import { earsRouter } from "./routes/ears.js";
import { imagesRouter } from "./routes/images.js";
import { searchRouter } from "./routes/search.js";
import { meRouter } from "./routes/me.js";
import { memoryRouter } from "./routes/memory.js";
import { connectorsCallbackRouter, connectorsRouter } from "./routes/connectors.js";
import { skillsRouter } from "./routes/skills.js";
import { learningRouter } from "./routes/learning.js";
import { startLearningCron } from "./learning/distiller.js";
import { browserRouter } from "./routes/browser.js";
import { billingRouter } from "./routes/billing.js";
import { adminRouter } from "./routes/admin.js";
import { runtimeRouter } from "./routes/runtime.js";
import { threadsRouter } from "./routes/threads.js";
import { agentRunsRouter } from "./routes/agentRuns.js";
import { swaggerRouter } from "./routes/swagger.js";
import { websiteRouter } from "./routes/website.js";
import type { GatewayEnv } from "./types.js";

export const app = new Hono<GatewayEnv>();
installOutboundLogging();
app.use("*", requestLogger);

// Healthcheck (public, no auth required)
app.get("/health", (c) =>
  c.json({
    status: "healthy",
    service: "hook-gateway",
    uptime: process.uptime(),
    timestamp: Date.now(),
  })
);

app.use("*", securityHeaders);
app.use("*", bodyLimit);
app.use("*", rateLimit);

// Outdated apps are told to update before anything else runs
app.use("*", appVersionGate);

// Global Authentication Middleware
app.use("*", authMiddleware);

// Subsystem Routers
app.use("/me/*", requireUserToken);
app.use("/agent/session-token", requireUserToken);
app.use("/brain/ears/*", requireUserToken);
app.use("/agent/realtime/*", requireUserToken);
app.route("/agent/realtime", realtimeRouter);
app.route("/agent/images", imagesRouter);
app.route("/agent/search", searchRouter);
// Starting, extending past the cost limit, or ending a turn are the user's decisions. The harness only makes model
// calls under a lease it was handed, so it must never be able to approve its own extra usage.
app.post("/agent/turn-lease", requireUserToken);
app.post("/agent/turn-lease/:id/continue", requireUserToken);
app.post("/agent/turn-lease/:id/complete", requireUserToken);
app.use("/agent/cron/*", requireUserToken);
app.use("/codex-thread-launch", requireUserToken);
app.use("/codex-thread-title", requireUserToken);
app.use("/agent-messages", requireUserToken);
app.use("/agent-runs/*", requireUserToken);
app.use("/agent-runs", requireUserToken);
app.route("/app", appConfigRouter);
app.route("/updates", updatesRouter);
app.route("/auth", authRouter);
app.route("/brain/ears", earsRouter);
app.route("/brain", brainRouter);
app.use("/proactive-agents/*", requireUserToken);
app.use("/agent/notifications/*", requireUserToken);
app.use("/me/calendar/*", requireUserToken);
app.route("/proactive-agents", proactiveRouter);
app.route("/agent/notifications", notificationsRouter);
app.route("/me/calendar", calendarRouter);
app.route("/agent/openai/v1", openaiProxyRouter);
app.route("/agent", agentRouter);
app.route("/me", meRouter);
app.route("/me", memoryRouter);
app.route("/me", preferencesRouter);
app.use("/connectors/*", async (c, next) => (c.req.path === "/connectors/callback" ? next() : requireUserToken(c, next)));
app.route("/connectors", connectorsCallbackRouter);
app.route("/connectors", connectorsRouter);
app.use("/skills/*", requireUserToken);
app.route("/skills", skillsRouter);
app.use("/learning/*", requireUserToken);
app.route("/learning", learningRouter);
app.use("/browser/*", requireUserToken);
app.route("/browser", browserRouter);
app.use("/billing/*", async (c, next) => (c.req.path === "/billing/webhook" ? next() : requireUserToken(c, next)));
app.route("/billing", billingRouter);
app.route("/admin", adminRouter);
app.route("/runtime", runtimeRouter);
app.route("/", threadsRouter);
app.route("/agent-runs", agentRunsRouter);
app.route("/", swaggerRouter);
app.route("/", websiteRouter);

// Start HTTP server when executed directly as entrypoint (cross-platform / and \ paths)
const entryPath = process.argv[1]?.replace(/\\/g, "/");
const isDirectExecution = Boolean(
  entryPath?.endsWith("/index.js") || entryPath?.endsWith("/index.ts")
);

if (isDirectExecution && process.env.NODE_ENV !== "test") {
  assertProductionConfig();
  await Promise.all([hydrateMemory(), hydrateConnections(), hydratePreferences()]).catch((err) => console.error("[HookGateway] hydrate failed:", err));
  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(`[HookGateway] Listening on http://${info.address}:${info.port}`);
    }
  );

  attachRealtimeRelay(server as import("node:http").Server, app);
  const learningCron = startLearningCron();

  const shutdown = () => {
    console.log("[HookGateway] Gracefully shutting down...");
    clearInterval(learningCron);
    server.close();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export default app;
