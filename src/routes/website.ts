import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cache = new Map<string, string>();

function loadPage(fileName: string): string | null {
  const hit = cache.get(fileName);
  if (hit !== undefined) return hit;
  const candidates = [
    path.resolve(here, "../../public", fileName),
    path.resolve(here, "../../../../website", fileName),
    path.resolve(process.cwd(), "public", fileName),
    path.resolve(process.cwd(), "../../website", fileName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const html = readFileSync(candidate, "utf8");
      cache.set(fileName, html);
      return html;
    }
  }
  return null;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function injectApiBase(html: string): string {
  const apiBase = (process.env.HOOK_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (!apiBase) return html;
  return html.replace(
    '<meta name="hook-api-base" content="" />',
    `<meta name="hook-api-base" content="${escapeAttr(apiBase)}" />`,
  );
}

export const websiteRouter = new Hono<GatewayEnv>();

for (const [route, file] of [
  ["/", "index.html"],
  ["/privacy", "privacy.html"],
  ["/terms", "terms.html"],
  ["/googleb859412994160a56.html", "googleb859412994160a56.html"],
] as const) {
  websiteRouter.get(route, (c) => {
    const html = loadPage(file);
    if (!html) return c.text("Not found", 404);
    return c.html(file === "index.html" ? injectApiBase(html) : html);
  });
}
