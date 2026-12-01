/**
 * Remote app configuration. The four links are the observed AppRemoteConfig.links fields; feature flags and
 * min_supported_version are Hook additions. Overridable through HOOK_APP_CONFIG_FILE (hot-reloaded, validated).
 */

import { HotFile, PolicyError } from "./hotFile.js";

export interface AppConfig {
  links: { feature_request: string; community_reddit: string; community_whatsapp: string; changelog: string };
  feature_flags: Record<string, boolean>;
  /** Apps reporting an older X-Hook-App-Version get 426 app_update_required. null disables the gate. */
  min_supported_version: string | null;
  disabled_versions: string[];
  /** When true every non-exempt request gets 503 service_unavailable. */
  kill_switch: boolean;
}

const LINK_KEYS = ["feature_request", "community_reddit", "community_whatsapp", "changelog"] as const;

/** Link targets are deployment specific; configure them in HOOK_APP_CONFIG_FILE. */
export const DEFAULT_APP_CONFIG: AppConfig = {
  links: { feature_request: "", community_reddit: "", community_whatsapp: "", changelog: "" },
  feature_flags: {},
  min_supported_version: null,
  disabled_versions: [],
  kill_switch: false,
};

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/;

/** Numeric dotted-version comparison; pre-release suffixes are ignored. null when either side is unparseable. */
export function compareVersions(a: string, b: string): number | null {
  const ma = VERSION_RE.exec(a.trim());
  const mb = VERSION_RE.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i] ?? 0) - Number(mb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function validateAppConfig(raw: unknown): AppConfig {
  const r = raw as Partial<AppConfig> | null;
  if (!r || typeof r !== "object") throw new PolicyError("app config must be an object");
  const links = {} as AppConfig["links"];
  for (const key of LINK_KEYS) {
    const value = r.links?.[key];
    if (typeof value !== "string") throw new PolicyError(`links.${key} must be a string`);
    links[key] = value;
  }
  const flags = r.feature_flags ?? {};
  if (typeof flags !== "object" || Array.isArray(flags) || Object.values(flags).some((v) => typeof v !== "boolean")) {
    throw new PolicyError("feature_flags must map names to booleans");
  }
  const min = r.min_supported_version ?? null;
  if (min !== null && (typeof min !== "string" || !VERSION_RE.test(min))) throw new PolicyError("min_supported_version must be a dotted version like 1.2.0");
  const disabled = r.disabled_versions ?? [];
  if (!Array.isArray(disabled) || disabled.some((v: unknown) => typeof v !== "string" || !VERSION_RE.test(v))) throw new PolicyError("disabled_versions must be dotted versions");
  if (r.kill_switch !== undefined && typeof r.kill_switch !== "boolean") throw new PolicyError("kill_switch must be a boolean");
  return { links, feature_flags: { ...flags }, min_supported_version: min, disabled_versions: [...disabled], kill_switch: r.kill_switch ?? false };
}

export class AppConfigStore {
  readonly hot: HotFile<AppConfig>;

  constructor(file: string | undefined = process.env.HOOK_APP_CONFIG_FILE, intervalMs = 1000) {
    this.hot = new HotFile(file, DEFAULT_APP_CONFIG, validateAppConfig, intervalMs);
  }

  get(): AppConfig {
    return this.hot.get();
  }
}

export const appConfigStore = new AppConfigStore();
