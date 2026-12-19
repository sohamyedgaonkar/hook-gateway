import { Hono } from "hono";
import { config } from "../config.js";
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
  const rawPlatform = c.req.param("platform");
  if (rawPlatform !== "macos" && rawPlatform !== "windows") {
    return c.json({ error: "Unknown platform", code: "INVALID_PLATFORM" }, 400);
  }
  const platform: PlatformName = rawPlatform;
  const releases = await updatesStore.get();
  const release = releases[platform];
  if (!release || !isValidUpdateUrl(release.url)) {
    return c.json({ error: "No update artifact configured for this platform.", code: "UPDATE_NOT_AVAILABLE" }, 404);
  }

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
  };
  const len = upstream.headers.get("content-length");
  if (len) outHeaders["Content-Length"] = len;
  const disposition = upstream.headers.get("content-disposition");
  if (disposition) outHeaders["Content-Disposition"] = disposition;

  return new Response(upstream.body, { status: 200, headers: outHeaders });
});
