/**
 * Google Cloud credentials for Vertex AI, held only in the gateway process.
 * Sources, in order: a service-account or authorized-user JSON (GOOGLE_APPLICATION_CREDENTIALS, then the gcloud
 * application-default file), then the metadata server when running on Google Cloud. Tokens are cached until a
 * minute before they expire.
 */

import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const METADATA_TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

type Credentials =
  | { type: "service_account"; client_email: string; private_key: string; token_uri?: string }
  | { type: "authorized_user"; client_id: string; client_secret: string; refresh_token: string }
  | { type: "metadata" };

export interface VertexSettings {
  project: string;
  region: string;
}

export function vertexSettings(env: NodeJS.ProcessEnv = process.env): VertexSettings | null {
  const project = env.VERTEX_PROJECT?.trim();
  if (!project) return null;
  return { project, region: env.VERTEX_REGION?.trim() || "us-central1" };
}

function vertexHost(region: string): string {
  return region === "global" ? "aiplatform.googleapis.com" : `${region}-aiplatform.googleapis.com`;
}

/** Native Gemini `generateContent` URL for a model published on Vertex AI. */
export function vertexGenerateContentUrl(v: VertexSettings, model: string): string {
  return `https://${vertexHost(v.region)}/v1/projects/${v.project}/locations/${v.region}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

/** OpenAI-compatible chat endpoint on Vertex AI. */
export function vertexOpenAiBaseUrl(v: VertexSettings): string {
  return `https://${vertexHost(v.region)}/v1/projects/${v.project}/locations/${v.region}/endpoints/openapi`;
}

function credentialsFile(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (explicit) return explicit;
  const adc = join(env.CLOUDSDK_CONFIG || join(homedir(), ".config", "gcloud"), "application_default_credentials.json");
  return existsSync(adc) ? adc : null;
}

function loadCredentials(env: NodeJS.ProcessEnv): Credentials | null {
  const file = credentialsFile(env);
  if (file) {
    try {
      const json = JSON.parse(readFileSync(file, "utf8"));
      if (json?.type === "service_account" && json.client_email && json.private_key) return json;
      if (json?.type === "authorized_user" && json.refresh_token) return json;
    } catch {
      return null;
    }
    return null;
  }
  // Cloud Run, GKE and Compute Engine expose these; there is nothing to probe synchronously otherwise.
  if (env.K_SERVICE || env.GCE_METADATA_HOST || env.HOOK_VERTEX_METADATA === "1") return { type: "metadata" };
  return null;
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

export class GoogleTokenSource {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now()
  ) {}

  isConfigured(): boolean {
    return loadCredentials(this.env) !== null;
  }

  async getToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 60_000 > this.now()) return this.cached.token;
    this.inflight ??= this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async authHeaders(): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.getToken()}` };
  }

  private async refresh(): Promise<string> {
    const creds = loadCredentials(this.env);
    if (!creds) throw new Error("No Google Cloud credentials found. Set GOOGLE_APPLICATION_CREDENTIALS to a service-account key file.");
    let response: Response;
    if (creds.type === "metadata") {
      response = await this.fetchImpl(METADATA_TOKEN_URL, { headers: { "metadata-flavor": "Google" }, signal: AbortSignal.timeout(3000) });
    } else if (creds.type === "authorized_user") {
      response = await this.fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: creds.client_id, client_secret: creds.client_secret, refresh_token: creds.refresh_token }),
        signal: AbortSignal.timeout(10_000),
      });
    } else {
      const iat = Math.floor(this.now() / 1000);
      const audience = creds.token_uri || TOKEN_URL;
      const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: creds.client_email, scope: SCOPE, aud: audience, iat, exp: iat + 3600 }))}`;
      const signature = createSign("RSA-SHA256").update(unsigned).sign(creds.private_key);
      response = await this.fetchImpl(audience, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(signature)}` }),
        signal: AbortSignal.timeout(10_000),
      });
    }
    if (!response.ok) throw new Error(`Google token request failed with status ${response.status}`);
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error("Google token response had no access_token");
    this.cached = { token: body.access_token, expiresAt: this.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }
}

export const googleTokens = new GoogleTokenSource();
