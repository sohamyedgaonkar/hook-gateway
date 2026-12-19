/**
 * Auto-update release metadata for macOS (Sparkle 2 appcast) and Windows (background installer/zip feed).
 * Sources metadata from HOOK_UPDATES_FILE (hot-reloaded), explicit HOOK_UPDATE_* env vars, or optionally
 * the latest GitHub Release of HOOK_UPDATE_GITHUB_REPO (cached in memory).
 */

import { HotFile, PolicyError } from "./hotFile.js";
import { compareVersions } from "./appConfig.js";

export type PlatformName = "macos" | "windows";
export type InstallerType = "dmg" | "zip" | "inno";

export interface PlatformRelease {
  version: string;
  build?: string;
  url: string;
  sha256?: string;
  ed_signature?: string;
  length?: number;
  installer_type?: InstallerType;
  release_notes?: string;
  release_notes_url?: string;
  pub_date?: string;
  min_system_version?: string;
  proxy_download?: boolean;
}

export interface UpdatesConfig {
  macos: PlatformRelease | null;
  windows: PlatformRelease | null;
}

export const DEFAULT_UPDATES_CONFIG: UpdatesConfig = {
  macos: null,
  windows: null,
};

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const GITHUB_CACHE_TTL_MS = 5 * 60 * 1000;

export function isValidUpdateUrl(raw: string, allowLoopbackHttp = process.env.NODE_ENV !== "production"): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    if (allowLoopbackHttp && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function validatePlatformRelease(raw: unknown, platform: PlatformName): PlatformRelease | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyError(`${platform} release must be an object or null`);
  }
  const r = raw as Partial<PlatformRelease>;
  if (typeof r.version !== "string" || !VERSION_RE.test(r.version.trim())) {
    throw new PolicyError(`${platform}.version must be a dotted version like 1.0.1`);
  }
  if (typeof r.url !== "string" || !isValidUpdateUrl(r.url)) {
    throw new PolicyError(`${platform}.url must be a valid https:// URL`);
  }
  if (r.sha256 !== undefined && (typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256.trim()))) {
    throw new PolicyError(`${platform}.sha256 must be a 64-char hex digest`);
  }
  if (r.length !== undefined && (typeof r.length !== "number" || !Number.isFinite(r.length) || r.length < 0)) {
    throw new PolicyError(`${platform}.length must be a non-negative number`);
  }
  if (r.installer_type !== undefined && r.installer_type !== "dmg" && r.installer_type !== "zip" && r.installer_type !== "inno") {
    throw new PolicyError(`${platform}.installer_type must be dmg, zip, or inno`);
  }
  return {
    version: r.version.trim().replace(/^v/, ""),
    build: typeof r.build === "string" && r.build.trim() ? r.build.trim() : undefined,
    url: r.url.trim(),
    sha256: typeof r.sha256 === "string" ? r.sha256.trim().toLowerCase() : undefined,
    ed_signature: typeof r.ed_signature === "string" && r.ed_signature.trim() ? r.ed_signature.trim() : undefined,
    length: r.length,
    installer_type: r.installer_type,
    release_notes: typeof r.release_notes === "string" ? r.release_notes : undefined,
    release_notes_url: typeof r.release_notes_url === "string" && isValidUpdateUrl(r.release_notes_url) ? r.release_notes_url : undefined,
    pub_date: typeof r.pub_date === "string" && r.pub_date.trim() ? r.pub_date.trim() : undefined,
    min_system_version: typeof r.min_system_version === "string" && r.min_system_version.trim() ? r.min_system_version.trim() : undefined,
    proxy_download: r.proxy_download === true,
  };
}

export function validateUpdatesConfig(raw: unknown): UpdatesConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyError("updates config must be an object");
  }
  const r = raw as Partial<UpdatesConfig>;
  return {
    macos: validatePlatformRelease(r.macos, "macos"),
    windows: validatePlatformRelease(r.windows, "windows"),
  };
}

function readEnvRelease(prefix: string, platform: PlatformName): PlatformRelease | null {
  const version = process.env[`${prefix}_VERSION`]?.trim();
  const url = process.env[`${prefix}_URL`]?.trim();
  if (!version || !url) return null;
  const rawLength = process.env[`${prefix}_LENGTH`]?.trim();
  const length = rawLength ? Number(rawLength) : undefined;
  const installerRaw = process.env[`${prefix}_INSTALLER_TYPE`]?.trim();
  return validatePlatformRelease(
    {
      version,
      build: process.env[`${prefix}_BUILD`]?.trim(),
      url,
      sha256: process.env[`${prefix}_SHA256`]?.trim(),
      ed_signature: process.env[`${prefix}_ED_SIGNATURE`]?.trim(),
      length: Number.isFinite(length) ? length : undefined,
      installer_type: installerRaw === "dmg" || installerRaw === "zip" || installerRaw === "inno" ? installerRaw : undefined,
      release_notes: process.env[`${prefix}_NOTES`],
      release_notes_url: process.env[`${prefix}_NOTES_URL`]?.trim(),
      pub_date: process.env[`${prefix}_PUB_DATE`]?.trim(),
      min_system_version: process.env[`${prefix}_MIN_SYSTEM_VERSION`]?.trim(),
      proxy_download: process.env[`${prefix}_PROXY_DOWNLOAD`] === "true",
    },
    platform
  );
}

interface GitHubAsset {
  name: string;
  size: number;
  url: string;
  browser_download_url: string;
}

interface GitHubReleasePayload {
  tag_name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  assets?: GitHubAsset[];
}

export class UpdatesStore {
  readonly hot: HotFile<UpdatesConfig>;
  private githubCache: { fetchedAt: number; repo: string; config: UpdatesConfig } | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(
    file: string | undefined = process.env.HOOK_UPDATES_FILE,
    intervalMs = 1000,
    fetchImpl: typeof fetch = globalThis.fetch,
    now: () => number = Date.now
  ) {
    this.hot = new HotFile(file, DEFAULT_UPDATES_CONFIG, validateUpdatesConfig, intervalMs, now);
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  async get(): Promise<UpdatesConfig> {
    if (process.env.HOOK_UPDATES_FILE) {
      return this.hot.get();
    }
    const fromEnv: UpdatesConfig = {
      macos: readEnvRelease("HOOK_UPDATE_MACOS", "macos"),
      windows: readEnvRelease("HOOK_UPDATE_WINDOWS", "windows"),
    };
    if (fromEnv.macos || fromEnv.windows) {
      return fromEnv;
    }
    const repo = process.env.HOOK_UPDATE_GITHUB_REPO?.trim();
    if (repo) {
      const gh = await this.fetchGitHubLatest(repo);
      if (gh) return gh;
    }
    return this.hot.get();
  }

  private async fetchGitHubLatest(repo: string): Promise<UpdatesConfig | null> {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
    if (this.githubCache && this.githubCache.repo === repo && this.now() - this.githubCache.fetchedAt < GITHUB_CACHE_TTL_MS) {
      return this.githubCache.config;
    }
    try {
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "hook-gateway-updater",
      };
      const token = process.env.HOOK_UPDATE_GITHUB_TOKEN?.trim();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await this.fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
      if (!res.ok) return this.githubCache?.config ?? null;
      const data = (await res.json()) as GitHubReleasePayload;
      const rawTag = (data.tag_name ?? "").trim();
      if (!VERSION_RE.test(rawTag)) return null;
      const version = rawTag.replace(/^v/, "");
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const macAsset =
        assets.find((a) => /\.zip$/i.test(a.name) && /mac|darwin|hook\.app/i.test(a.name)) ??
        assets.find((a) => /\.dmg$/i.test(a.name));
      const winAsset =
        assets.find((a) => /HookSetup.*\.exe$/i.test(a.name)) ??
        assets.find((a) => /\.zip$/i.test(a.name) && /win|windows/i.test(a.name));
      const useProxy = Boolean(token);
      const config: UpdatesConfig = {
        macos: macAsset
          ? {
              version,
              url: useProxy ? macAsset.url : macAsset.browser_download_url,
              length: macAsset.size,
              installer_type: macAsset.name.toLowerCase().endsWith(".dmg") ? "dmg" : "zip",
              release_notes: data.body ?? undefined,
              release_notes_url: data.html_url,
              pub_date: data.published_at,
              min_system_version: "14.2",
              proxy_download: useProxy,
            }
          : null,
        windows: winAsset
          ? {
              version,
              url: useProxy ? winAsset.url : winAsset.browser_download_url,
              length: winAsset.size,
              installer_type: winAsset.name.toLowerCase().endsWith(".exe") ? "inno" : "zip",
              release_notes: data.body ?? undefined,
              release_notes_url: data.html_url,
              pub_date: data.published_at,
              proxy_download: useProxy,
            }
          : null,
      };
      this.githubCache = { fetchedAt: this.now(), repo, config };
      return config;
    } catch {
      return this.githubCache?.config ?? null;
    }
  }
}

export const updatesStore = new UpdatesStore();

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toRfc2822(raw?: string): string {
  if (!raw) return new Date().toUTCString();
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? raw : new Date(parsed).toUTCString();
}

export function resolveDownloadUrl(release: PlatformRelease, platform: PlatformName, publicBaseUrl: string): string {
  if (release.proxy_download) {
    return `${publicBaseUrl.replace(/\/$/, "")}/updates/download/${platform}`;
  }
  return release.url;
}

export function buildAppcastXml(
  release: PlatformRelease | null,
  opts: { publicBaseUrl: string; minSupportedVersion?: string | null }
): string {
  const base = opts.publicBaseUrl.replace(/\/$/, "");
  const items: string[] = [];
  if (release) {
    const effectiveMin = opts.minSupportedVersion && compareVersions(release.version, opts.minSupportedVersion) !== null
      ? opts.minSupportedVersion
      : null;
    const downloadUrl = resolveDownloadUrl(release, "macos", base);
    const sparkleVersion = release.build || release.version;
    const attrs = [
      `url="${escapeXml(downloadUrl)}"`,
      `sparkle:version="${escapeXml(sparkleVersion)}"`,
      `sparkle:shortVersionString="${escapeXml(release.version)}"`,
      `type="application/octet-stream"`,
    ];
    if (release.length !== undefined) attrs.push(`length="${Math.trunc(release.length)}"`);
    if (release.ed_signature) attrs.push(`sparkle:edSignature="${escapeXml(release.ed_signature)}"`);

    const lines = [
      `    <item>`,
      `      <title>Hook ${escapeXml(release.version)}</title>`,
      `      <pubDate>${escapeXml(toRfc2822(release.pub_date))}</pubDate>`,
    ];
    if (release.release_notes_url) {
      lines.push(`      <sparkle:releaseNotesLink>${escapeXml(release.release_notes_url)}</sparkle:releaseNotesLink>`);
    }
    if (release.release_notes) {
      lines.push(`      <description>${escapeXml(release.release_notes)}</description>`);
    }
    if (release.min_system_version) {
      lines.push(`      <sparkle:minimumSystemVersion>${escapeXml(release.min_system_version)}</sparkle:minimumSystemVersion>`);
    }
    if (effectiveMin && compareVersions(release.version, effectiveMin) === 0) {
      lines.push(`      <sparkle:criticalUpdate />`);
    }
    lines.push(`      <enclosure ${attrs.join(" ")} />`);
    lines.push(`    </item>`);
    items.push(lines.join("\n"));
  }

  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" xmlns:dc="http://purl.org/dc/elements/1.1/">`,
    `  <channel>`,
    `    <title>Hook macOS Updates</title>`,
    `    <link>${escapeXml(base)}/updates/macos/appcast.xml</link>`,
    `    <description>Official updates for Hook on macOS.</description>`,
    `    <language>en</language>`,
    ...items,
    `  </channel>`,
    `</rss>`,
    ``,
  ].join("\n");
}

export function buildWindowsManifest(
  release: PlatformRelease | null,
  opts: { publicBaseUrl: string; minSupportedVersion: string | null }
) {
  if (!release) {
    return {
      platform: "windows" as const,
      available: false,
      latest_version: null,
      url: null,
      sha256: null,
      length: null,
      installer_type: null,
      release_notes: null,
      release_notes_url: null,
      pub_date: null,
      min_supported_version: opts.minSupportedVersion,
    };
  }
  return {
    platform: "windows" as const,
    available: true,
    latest_version: release.version,
    url: resolveDownloadUrl(release, "windows", opts.publicBaseUrl),
    sha256: release.sha256 ?? null,
    length: release.length ?? null,
    installer_type: release.installer_type ?? (release.url.toLowerCase().endsWith(".exe") ? "inno" : "zip"),
    release_notes: release.release_notes ?? null,
    release_notes_url: release.release_notes_url ?? null,
    pub_date: release.pub_date ?? null,
    min_supported_version: opts.minSupportedVersion,
  };
}
