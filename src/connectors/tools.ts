import { providerFetch } from "./http.js";
import { assertSafeBaseUrl, type ProviderId } from "./providers.js";
import { accessToken, getConnection, updateTokens, type Connection } from "./store.js";
import { open } from "./vault.js";
import { PROVIDERS } from "./providers.js";

export interface ConnectorTool {
  name: string;
  provider: ProviderId;
  description: string;
  requiresApproval: boolean;
  run(conn: Connection, args: Record<string, unknown>): Promise<unknown>;
}

async function refreshIfNeeded(conn: Connection): Promise<void> {
  if (conn.expiresAt - Date.now() > 60_000 || !conn.refresh) return;
  if (conn.provider === "custom") return;
  const spec = PROVIDERS[conn.provider];
  const res = await providerFetch(spec.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: open(conn.refresh),
      client_id: process.env[spec.clientIdEnv] ?? "",
      client_secret: process.env[spec.clientSecretEnv] ?? "",
    }),
  });
  if (!res.ok) {
    conn.status = "revoked";
    throw new Error("connection_revoked");
  }
  const t = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  updateTokens(conn, t.access_token, t.refresh_token, t.expires_in ?? 3600);
}

async function api(conn: Connection, url: string, init: RequestInit = {}): Promise<unknown> {
  if (conn.status !== "connected") throw new Error("connection_revoked");
  await refreshIfNeeded(conn);
  const call = () =>
    providerFetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${accessToken(conn)}`, accept: "application/json" },
    });
  let res = await call();
  if (res.status === 401 && conn.refresh) {
    conn.expiresAt = 0;
    await refreshIfNeeded(conn);
    res = await call();
  }
  if (res.status === 401) {
    conn.status = "revoked";
    throw new Error("connection_revoked");
  }
  if (!res.ok) throw new Error(`provider_error_${res.status}`);
  return res.status === 204 ? {} : res.json();
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const s = (v: unknown) => String(v ?? "");
const raw = (to: string, subject: string, body: string) =>
  Buffer.from(`To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`).toString("base64url");

const G = "https://gmail.googleapis.com/gmail/v1/users/me";
const M = "https://graph.microsoft.com/v1.0/me";
const jira = async (conn: Connection, path: string, init?: RequestInit) => {
  if (!conn.cloudId) throw new Error("no_jira_site");
  const base = `https://api.atlassian.com/ex/jira/${encodeURIComponent(conn.cloudId)}`;
  await assertSafeBaseUrl(base);
  return api(conn, `${base}/rest/api/3${path}`, init);
};

const send = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const GH = "https://api.github.com";
const gh = (c: Connection, path: string, init: RequestInit = {}) =>
  api(c, `${GH}${path}`, { ...init, headers: { "user-agent": "Hook", ...(init.headers as Record<string, string>) } });
const repo = (a: Record<string, unknown>) => {
  const r = s(a.repo);
  if (!/^[\w.-]+\/[\w.-]+$/.test(r)) throw new Error("invalid_repo");
  return r;
};
const DRIVE = "https://www.googleapis.com/drive/v3";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const GRAPH = "https://graph.microsoft.com/v1.0/me/drive";
const enc = encodeURIComponent;
const quote = (q: string) => q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const CAL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export const CONNECTOR_TOOLS: ConnectorTool[] = [
  { name: "calendar_list", provider: "gmail", description: "List Google Calendar events", requiresApproval: false,
    run: (c, a) => {
      const from = a.from ? new Date(s(a.from)) : new Date();
      const to = a.to ? new Date(s(a.to)) : new Date(from.getTime() + 7 * 86_400_000);
      return api(c, `${CAL}?singleEvents=true&orderBy=startTime&maxResults=25&timeMin=${encodeURIComponent(from.toISOString())}&timeMax=${encodeURIComponent(to.toISOString())}`);
    } },
  { name: "calendar_create", provider: "gmail", description: "Create a Google Calendar event", requiresApproval: true,
    run: (c, a) => api(c, CAL, json({ summary: s(a.summary), description: s(a.description), start: { dateTime: s(a.start) }, end: { dateTime: s(a.end) } })) },
  { name: "spotify_search", provider: "spotify", description: "Search Spotify", requiresApproval: false,
    run: (c, a) => api(c, `https://api.spotify.com/v1/search?limit=10&type=${encodeURIComponent(s(a.type || "track"))}&q=${encodeURIComponent(s(a.query))}`) },
  { name: "gmail_search", provider: "gmail", description: "Search Gmail messages", requiresApproval: false,
    run: (c, a) => api(c, `${G}/messages?maxResults=10&q=${encodeURIComponent(s(a.query))}`) },
  { name: "gmail_read", provider: "gmail", description: "Read a Gmail message", requiresApproval: false,
    run: (c, a) => api(c, `${G}/messages/${encodeURIComponent(s(a.id))}?format=full`) },
  { name: "gmail_draft", provider: "gmail", description: "Create a Gmail draft", requiresApproval: false,
    run: (c, a) => api(c, `${G}/drafts`, json({ message: { raw: raw(s(a.to), s(a.subject), s(a.body)) } })) },
  { name: "gmail_send", provider: "gmail", description: "Send an email via Gmail", requiresApproval: true,
    run: (c, a) => api(c, `${G}/messages/send`, json({ raw: raw(s(a.to), s(a.subject), s(a.body)) })) },
  { name: "outlook_search", provider: "outlook", description: "Search Outlook mail", requiresApproval: false,
    run: (c, a) => api(c, `${M}/messages?$top=10&$search=${encodeURIComponent(`"${s(a.query)}"`)}`) },
  { name: "outlook_read", provider: "outlook", description: "Read an Outlook message", requiresApproval: false,
    run: (c, a) => api(c, `${M}/messages/${encodeURIComponent(s(a.id))}`) },
  { name: "outlook_send", provider: "outlook", description: "Send an email via Outlook", requiresApproval: true,
    run: (c, a) => api(c, `${M}/sendMail`, json({ message: { subject: s(a.subject), body: { contentType: "Text", content: s(a.body) }, toRecipients: [{ emailAddress: { address: s(a.to) } }] } })) },
  { name: "jira_search", provider: "jira", description: "Search Jira issues with JQL", requiresApproval: false,
    run: (c, a) => jira(c, `/search/jql?maxResults=10&jql=${encodeURIComponent(s(a.jql))}`) },
  { name: "jira_get_issue", provider: "jira", description: "Get a Jira issue", requiresApproval: false,
    run: (c, a) => jira(c, `/issue/${encodeURIComponent(s(a.key))}`) },
  { name: "jira_comment", provider: "jira", description: "Comment on a Jira issue", requiresApproval: true,
    run: (c, a) => jira(c, `/issue/${encodeURIComponent(s(a.key))}/comment`, json({ body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: s(a.text) }] }] } })) },
  { name: "jira_create_issue", provider: "jira", description: "Create a Jira issue", requiresApproval: true,
    run: (c, a) => jira(c, `/issue`, json({ fields: { project: { key: s(a.project) }, summary: s(a.summary), issuetype: { name: s(a.type || "Task") } } })) },
  { name: "drive_search", provider: "gdrive", description: "Search Google Drive files by name or text", requiresApproval: false,
    run: (c, a) => api(c, `${DRIVE}/files?pageSize=15&fields=${enc("files(id,name,mimeType,modifiedTime,webViewLink)")}&q=${enc(`fullText contains '${quote(s(a.query))}' and trashed = false`)}`) },
  { name: "docs_read", provider: "gdrive", description: "Read a Google Doc by id", requiresApproval: false,
    run: (c, a) => api(c, `${DOCS}/${enc(s(a.id))}`) },
  { name: "docs_append", provider: "gdrive", description: "Append text to the end of a Google Doc", requiresApproval: true,
    run: (c, a) => api(c, `${DOCS}/${enc(s(a.id))}:batchUpdate`, json({ requests: [{ insertText: { endOfSegmentLocation: {}, text: s(a.text) } }] })) },
  { name: "sheets_read", provider: "gdrive", description: "Read a range from a Google Sheet (A1 notation)", requiresApproval: false,
    run: (c, a) => api(c, `${SHEETS}/${enc(s(a.id))}/values/${enc(s(a.range))}`) },
  { name: "sheets_update", provider: "gdrive", description: "Write values to a range in a Google Sheet", requiresApproval: true,
    run: (c, a) => api(c, `${SHEETS}/${enc(s(a.id))}/values/${enc(s(a.range))}?valueInputOption=USER_ENTERED`, send("PUT", { values: a.values ?? [] })) },
  { name: "sheets_append", provider: "gdrive", description: "Append rows to a Google Sheet", requiresApproval: true,
    run: (c, a) => api(c, `${SHEETS}/${enc(s(a.id))}/values/${enc(s(a.range))}:append?valueInputOption=USER_ENTERED`, json({ values: a.values ?? [] })) },
  { name: "onedrive_search", provider: "onedrive", description: "Search OneDrive files (Excel, Word, PowerPoint)", requiresApproval: false,
    run: (c, a) => api(c, `${GRAPH}/root/search(q='${enc(quote(s(a.query)))}')?$top=15`) },
  { name: "excel_read", provider: "onedrive", description: "Read a range from an Excel workbook in OneDrive", requiresApproval: false,
    run: (c, a) => api(c, `${GRAPH}/items/${enc(s(a.id))}/workbook/worksheets/${enc(s(a.sheet || "Sheet1"))}/range(address='${enc(s(a.range))}')`) },
  { name: "excel_write", provider: "onedrive", description: "Write values to a range in an Excel workbook", requiresApproval: true,
    run: (c, a) => api(c, `${GRAPH}/items/${enc(s(a.id))}/workbook/worksheets/${enc(s(a.sheet || "Sheet1"))}/range(address='${enc(s(a.range))}')`, send("PATCH", { values: a.values ?? [] })) },
  { name: "github_repos", provider: "github", description: "List the user's GitHub repositories", requiresApproval: false,
    run: (c) => gh(c, "/user/repos?per_page=30&sort=pushed") },
  { name: "github_search", provider: "github", description: "Search GitHub issues and pull requests", requiresApproval: false,
    run: (c, a) => gh(c, `/search/issues?per_page=15&q=${enc(s(a.query))}`) },
  { name: "github_get_issue", provider: "github", description: "Get a GitHub issue or pull request", requiresApproval: false,
    run: (c, a) => gh(c, `/repos/${repo(a)}/issues/${enc(s(a.number))}`) },
  { name: "github_read_file", provider: "github", description: "Read a file or directory from a GitHub repository", requiresApproval: false,
    run: (c, a) => gh(c, `/repos/${repo(a)}/contents/${s(a.path).split("/").map(enc).join("/")}`) },
  { name: "github_comment", provider: "github", description: "Comment on a GitHub issue or pull request", requiresApproval: true,
    run: (c, a) => gh(c, `/repos/${repo(a)}/issues/${enc(s(a.number))}/comments`, json({ body: s(a.text) })) },
  { name: "github_create_issue", provider: "github", description: "Create a GitHub issue", requiresApproval: true,
    run: (c, a) => gh(c, `/repos/${repo(a)}/issues`, json({ title: s(a.title), body: s(a.body) })) },
];

/** Executes a tool for the caller; `approved` must come from the approval broker for write tools. */
export async function runConnectorTool(userId: string, connectionId: string, name: string, args: Record<string, unknown>, approved: boolean) {
  const conn = getConnection(userId, connectionId);
  const tool = CONNECTOR_TOOLS.find((t) => t.name === name);
  if (!conn || !tool || tool.provider !== conn.provider) throw new Error("not_found");
  if (tool.requiresApproval && !approved) throw new Error("approval_required");
  return tool.run(conn, args);
}
