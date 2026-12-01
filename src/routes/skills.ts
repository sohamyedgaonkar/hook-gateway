import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";
import { CATALOG } from "../skills/catalog.js";
import { validateManifest } from "../skills/manifest.js";
import {
  deleteCreation, getCreation, listActivations, listCreations, MAX_CREATIONS, putCreation, syncActivations,
} from "../skills/store.js";

export const skillsRouter = new Hono<GatewayEnv>();

skillsRouter.get("/library", (c) => {
  const userId = c.get("userId");
  const mine = listCreations(userId).filter((x) => x.status === "saved").map((x) => x.manifest);
  const known = new Set([...CATALOG, ...mine].map((s) => s.name));
  const activations = listActivations(userId).map((a) => ({ ...a, removed: !known.has(a.name) }));
  return c.json({ skills: CATALOG.map((s) => ({ ...s, source: "catalog" })), custom: mine, activations });
});

skillsRouter.get("/creations", (c) => c.json({ creations: listCreations(c.get("userId")) }));

/** Draft or save. Body: { id?, manifest, save? }. Drafts are reviewed by the user before save:true. */
skillsRouter.post("/create", async (c) => {
  const userId = c.get("userId");
  const body = (await c.req.json().catch(() => ({}))) as { id?: string; manifest?: unknown; save?: boolean };
  const v = validateManifest(body.manifest);
  if (!v.ok) return c.json({ error: "invalid_skill", errors: v.errors }, 400);
  const taken = CATALOG.some((s) => s.name === v.manifest.name) ||
    listCreations(userId).some((x) => x.manifest.name === v.manifest.name && x.id !== body.id);
  if (taken) return c.json({ error: "name_collision" }, 409);
  const existing = body.id ? getCreation(userId, body.id) : undefined;
  if (!existing && listCreations(userId).length >= MAX_CREATIONS) return c.json({ error: "limit_reached" }, 403);
  const creation = {
    id: existing?.id ?? randomUUID(),
    manifest: v.manifest,
    status: body.save ? ("saved" as const) : ("draft" as const),
    updatedAt: Date.now(),
  };
  putCreation(userId, creation);
  return c.json(creation, existing ? 200 : 201);
});

skillsRouter.delete("/creations/:id", (c) =>
  deleteCreation(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404));

skillsRouter.post("/activations/sync", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { activations?: { name: string; active: boolean; updatedAt: number }[] };
  const items = (body.activations ?? []).filter(
    (a) => typeof a?.name === "string" && typeof a.active === "boolean" && Number.isFinite(a.updatedAt));
  return c.json({ activations: syncActivations(c.get("userId"), items) });
});
