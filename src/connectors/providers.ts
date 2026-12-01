import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type ProviderId = "gmail" | "outlook" | "jira" | "spotify" | "gdrive" | "onedrive" | "github";

export interface ProviderSpec {
  id: ProviderId;
  authUrl: string;
  tokenUrl: string;
  scopes: string[]; // minimal, read-first
  writeScopes: string[];
  clientIdEnv: string;
  clientSecretEnv: string;
  extraAuthParams?: Record<string, string>;
}

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  gmail: {
    id: "gmail",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose", "https://www.googleapis.com/auth/calendar.events"],
    writeScopes: ["https://www.googleapis.com/auth/gmail.send"],
    clientIdEnv: "HOOK_GOOGLE_CLIENT_ID",
    clientSecretEnv: "HOOK_GOOGLE_CLIENT_SECRET",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
  },
  outlook: {
    id: "outlook",
    authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.ReadWrite"],
    writeScopes: ["Mail.Send"],
    clientIdEnv: "HOOK_MS_CLIENT_ID",
    clientSecretEnv: "HOOK_MS_CLIENT_SECRET",
  },
  jira: {
    id: "jira",
    authUrl: "https://auth.atlassian.com/authorize",
    tokenUrl: "https://auth.atlassian.com/oauth/token",
    scopes: ["offline_access", "read:jira-work", "read:jira-user"],
    writeScopes: ["write:jira-work"],
    clientIdEnv: "HOOK_ATLASSIAN_CLIENT_ID",
    clientSecretEnv: "HOOK_ATLASSIAN_CLIENT_SECRET",
    extraAuthParams: { audience: "api.atlassian.com", prompt: "consent" },
  },
  // Google Drive, Docs and Sheets share one consent and the same Google OAuth client as Gmail.
  gdrive: {
    id: "gdrive",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents",
      "https://www.googleapis.com/auth/spreadsheets",
    ],
    writeScopes: [],
    clientIdEnv: "HOOK_GOOGLE_CLIENT_ID",
    clientSecretEnv: "HOOK_GOOGLE_CLIENT_SECRET",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
  },
  // OneDrive files and Excel workbooks (also Word and PowerPoint files) through Microsoft Graph, same Microsoft client as Outlook.
  onedrive: {
    id: "onedrive",
    authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes: ["offline_access", "User.Read", "Files.ReadWrite"],
    writeScopes: [],
    clientIdEnv: "HOOK_MS_CLIENT_ID",
    clientSecretEnv: "HOOK_MS_CLIENT_SECRET",
  },
  github: {
    id: "github",
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["read:user", "repo"],
    writeScopes: [],
    clientIdEnv: "HOOK_GITHUB_CLIENT_ID",
    clientSecretEnv: "HOOK_GITHUB_CLIENT_SECRET",
  },
  spotify: {
    id: "spotify",
    authUrl: "https://accounts.spotify.com/authorize",
    tokenUrl: "https://accounts.spotify.com/api/token",
    scopes: ["user-read-private"],
    writeScopes: [],
    clientIdEnv: "HOOK_SPOTIFY_CLIENT_ID",
    clientSecretEnv: "HOOK_SPOTIFY_CLIENT_SECRET",
  },
};

export function isProvider(v: string): v is ProviderId {
  return v in PROVIDERS;
}

function privateIp(ip: string): boolean {
  if (ip.includes(":")) return ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80");
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Jira base URLs must be https, a hostname (not an IP), and resolve to public addresses. */
export async function assertSafeBaseUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("Base URL must be https without credentials.");
  if (isIP(u.hostname)) throw new Error("Base URL must be a hostname.");
  const addrs = await lookup(u.hostname, { all: true });
  if (addrs.length === 0 || addrs.some((a) => privateIp(a.address))) throw new Error("Base URL resolves to a private address.");
  return u;
}
