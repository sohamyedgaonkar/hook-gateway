import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";

export const browserRouter = new Hono<GatewayEnv>();

interface Usage { calls: number; failures: number; totalMs: number; updatedAt: number }
const usageByUser = new Map<string, Usage>();

browserRouter.get("/status", (c) => {
  const u = usageByUser.get(c.get("userId"));
  return c.json({ supported: ["chrome", "brave", "edge", "arc"], usage: u ?? null });
});

browserRouter.post("/usage", async (c) => {
  const body = await c.req.json().catch(() => null) as { durationMs?: number; failed?: boolean } | null;
  if (!body) return c.json({ error: "invalid_body" }, 400);
  const id = c.get("userId");
  const u = usageByUser.get(id) ?? { calls: 0, failures: 0, totalMs: 0, updatedAt: 0 };
  u.calls += 1;
  if (body.failed) u.failures += 1;
  u.totalMs += Math.max(0, Number(body.durationMs) || 0);
  u.updatedAt = Date.now();
  usageByUser.set(id, u);
  return c.json(u);
});

browserRouter.get("/usage", (c) => c.json(usageByUser.get(c.get("userId")) ?? { calls: 0, failures: 0, totalMs: 0, updatedAt: 0 }));
