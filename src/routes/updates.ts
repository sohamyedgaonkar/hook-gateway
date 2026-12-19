import { Hono } from "hono";
import { config } from "../config.js";
import { GatewayDb } from "../db.js";
import { appConfigStore } from "../policy/appConfig.js";
import {
  buildAppcastXml,
  buildWindowsManifest,
  isValidUpdateUrl,
  resolveDownloadUrl,
  updatesStore,
  type PlatformName,
} from "../policy/updates.js";
import type { GatewayEnv } from "../types.js";

export const updatesRouter = new Hono<GatewayEnv>();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const inMemoryNotify = new Set<string>();
const inMemoryDownloads: Record<PlatformName, number> = { macos: 0, windows: 0 };

function normalizePlatform(raw: string): PlatformName | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "macos" || lower === "mac") return "macos";
  if (lower === "windows" || lower === "win") return "windows";
  return null;
}

function defaultFilenameFor(platform: PlatformName, version?: string): string {
  const safeVer = version && /^[0-9A-Za-z._-]+$/.test(version) ? `-${version}` : "";
  return platform === "macos" ? `Hook${safeVer}.dmg` : `HookSetup${safeVer}_x64.exe`;
}

async function recordDownload(platform: PlatformName, version?: string): Promise<void> {
  inMemoryDownloads[platform] += 1;
  const pool = GatewayDb.shared.pgPool;
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO public.download_events (platform, version) VALUES ($1, $2)`,
      [platform, version ?? null]
    );
  } catch {
    // Telemetry is best-effort and must never fail an installer download
  }
}

async function saveReleaseNotification(email: string, platform: "macos" | "windows" | "all"): Promise<void> {
  inMemoryNotify.add(`${email}|${platform}`);
  const pool = GatewayDb.shared.pgPool;
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO public.release_notifications (email, platform) VALUES ($1, $2) ON CONFLICT (email, platform) DO NOTHING`,
      [email, platform]
    );
  } catch {
    // In-memory store retains signup when PostgreSQL is unavailable (e.g. test/dev mode)
  }
}

// Public CORS headers so the Hook marketing website on any origin can read releases and subscribe
updatesRouter.use("*", async (c, next) => {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type");
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }
  await next();
});

function publicBaseUrlFromRequest(c: { req: { header: (name: string) => string | undefined; url: string } }): string {
  const configured = process.env.HOOK_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() ?? c.req.header("host")?.trim();
  if (host) {
    const scheme = proto === "https" || proto === "http" ? proto : host.startsWith("127.0.0.1") || host.startsWith("localhost") ? "http" : "https";
    return `${scheme}://${host}`;
  }
  return config.auth.publicUrl.replace(/\/$/, "");
}

updatesRouter.get("/manifest", async (c) => {
  const releases = await updatesStore.get();
  const appCfg = appConfigStore.get();
  const publicBaseUrl = publicBaseUrlFromRequest(c);
  return c.json({
    macos: releases.macos
      ? {
          available: true,
          latest_version: releases.macos.version,
          build: releases.macos.build ?? releases.macos.version,
          appcast_url: `${publicBaseUrl}/updates/macos/appcast.xml`,
          url: resolveDownloadUrl(releases.macos, "macos", publicBaseUrl),
          sha256: releases.macos.sha256 ?? null,
          ed_signature: releases.macos.ed_signature ?? null,
          length: releases.macos.length ?? null,
          installer_type: releases.macos.installer_type ?? "dmg",
          release_notes: releases.macos.release_notes ?? null,
          release_notes_url: releases.macos.release_notes_url ?? null,
          pub_date: releases.macos.pub_date ?? null,
        }
      : { available: false, latest_version: null, appcast_url: `${publicBaseUrl}/updates/macos/appcast.xml` },
    windows: buildWindowsManifest(releases.windows, {
      publicBaseUrl,
      minSupportedVersion: appCfg.min_supported_version,
    }),
    min_supported_version: appCfg.min_supported_version,
    changelog_url: appCfg.links.changelog || null,
  });
});

updatesRouter.post("/notify", async (c) => {
  let body: { email?: unknown; platform?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body.", code: "BAD_REQUEST" }, 400);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return c.json({ error: "Please enter a valid email address.", code: "INVALID_EMAIL" }, 400);
  }
  const rawPlat = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "all";
  let platform: "macos" | "windows" | "all";
  if (rawPlat === "all" || rawPlat === "") platform = "all";
  else if (rawPlat === "macos" || rawPlat === "mac") platform = "macos";
  else if (rawPlat === "windows" || rawPlat === "win") platform = "windows";
  else return c.json({ error: "Unknown platform.", code: "INVALID_PLATFORM" }, 400);

  await saveReleaseNotification(email, platform);
  return c.json({ ok: true, subscribed: true, platform });
});

updatesRouter.get("/macos/appcast.xml", async (c) => {
  const releases = await updatesStore.get();
  const appCfg = appConfigStore.get();
  const xml = buildAppcastXml(releases.macos, {
    publicBaseUrl: publicBaseUrlFromRequest(c),
    minSupportedVersion: appCfg.min_supported_version,
  });
  return c.body(xml, 200, { "Content-Type": "application/rss+xml; charset=utf-8" });
});

updatesRouter.get("/windows/manifest.json", async (c) => {
  const releases = await updatesStore.get();
  const appCfg = appConfigStore.get();
  return c.json(
    buildWindowsManifest(releases.windows, {
      publicBaseUrl: publicBaseUrlFromRequest(c),
      minSupportedVersion: appCfg.min_supported_version,
    })
  );
});

updatesRouter.get("/download/:platform", async (c) => {
  const platform = normalizePlatform(c.req.param("platform") ?? "");
  if (!platform) {
    return c.json({ error: "Unknown platform", code: "INVALID_PLATFORM" }, 400);
  }
  const releases = await updatesStore.get();
  const release = releases[platform];
  if (!release || !isValidUpdateUrl(release.url)) {
    return c.json({ error: "No update artifact configured for this platform.", code: "UPDATE_NOT_AVAILABLE" }, 404);
  }

  void recordDownload(platform, release.version);

  if (!release.proxy_download) {
    return c.redirect(release.url, 302);
  }

  const headers: Record<string, string> = { "User-Agent": "hook-gateway-updater" };
  const target = new URL(release.url);
  const ghToken = process.env.HOOK_UPDATE_GITHUB_TOKEN?.trim();
  if (ghToken && (target.hostname === "api.github.com" || target.hostname === "github.com")) {
    headers.Authorization = `Bearer ${ghToken}`;
    headers.Accept = "application/octet-stream";
  }

  let upstream: Response;
  try {
    upstream = await fetch(release.url, { headers, redirect: "follow" });
  } catch {
    return c.json({ error: "Failed to reach upstream update artifact.", code: "UPSTREAM_UNAVAILABLE" }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    return c.json({ error: "Upstream update artifact unavailable.", code: "UPSTREAM_ERROR" }, 502);
  }

  const outHeaders: Record<string, string> = {
    "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
    "Access-Control-Allow-Origin": "*",
  };
  const len = upstream.headers.get("content-length");
  if (len) outHeaders["Content-Length"] = len;
  const disposition =
    upstream.headers.get("content-disposition") ||
    `attachment; filename="${defaultFilenameFor(platform, release.version)}"`;
  outHeaders["Content-Disposition"] = disposition;

  return new Response(upstream.body, { status: 200, headers: outHeaders });
});
