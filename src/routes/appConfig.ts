import { Hono } from "hono";
import { appConfigStore } from "../policy/appConfig.js";
import type { GatewayEnv } from "../types.js";

export const appConfigRouter = new Hono<GatewayEnv>();

/** Public: the app reads it before sign-in (links, flags, minimum supported version). */
appConfigRouter.get("/config", (c) => c.json({ app_config: appConfigStore.get() }));
