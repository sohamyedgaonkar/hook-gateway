/** Google OpenID Connect (authorization code + PKCE). The fetch function is injectable for tests. */

import crypto from "node:crypto";

export interface GoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
}

export class GoogleError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface GoogleProvider {
  enabled(): boolean;
  authUrl(p: { state: string; nonce: string; codeChallenge: string; redirectUri: string }): string;
  completeSignIn(p: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<GoogleProfile>;
}

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const JWKS_ENDPOINT = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const JWKS_TTL_MS = 3600_000;

export class GoogleOidc implements GoogleProvider {
  private jwks: { keys: Record<string, any>[]; fetchedAt: number } | null = null;

  constructor(
    private readonly cfg: { clientId: string; clientSecret: string },
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date()
  ) {}

  enabled(): boolean {
    return Boolean(this.cfg.clientId && this.cfg.clientSecret);
  }

  authUrl(p: { state: string; nonce: string; codeChallenge: string; redirectUri: string }): string {
    const q = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: p.redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state: p.state,
      nonce: p.nonce,
      code_challenge: p.codeChallenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    return `${AUTH_ENDPOINT}?${q}`;
  }

  async completeSignIn(p: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<GoogleProfile> {
    const res = await this.fetchFn(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: p.code,
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        redirect_uri: p.redirectUri,
        grant_type: "authorization_code",
        code_verifier: p.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new GoogleError(`token exchange failed (${res.status})`);
    const body = (await res.json()) as { id_token?: string };
    if (!body.id_token) throw new GoogleError("no id_token in response");
    return this.verifyIdToken(body.id_token, p.nonce);
  }

  private async keyFor(kid: string): Promise<crypto.KeyObject> {
    for (const forceRefresh of [false, true]) {
      if (forceRefresh || !this.jwks || this.now().getTime() - this.jwks.fetchedAt > JWKS_TTL_MS) {
        const res = await this.fetchFn(JWKS_ENDPOINT, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new GoogleError(`jwks fetch failed (${res.status})`);
        this.jwks = { keys: ((await res.json()) as { keys: Record<string, any>[] }).keys ?? [], fetchedAt: this.now().getTime() };
      }
      const jwk = this.jwks.keys.find((k) => k.kid === kid);
      if (jwk) return crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: "jwk" });
    }
    throw new GoogleError("unknown signing key");
  }

  async verifyIdToken(idToken: string, nonce: string): Promise<GoogleProfile> {
    const parts = idToken.split(".");
    if (parts.length !== 3) throw new GoogleError("malformed id_token");
    let header: any;
    let claims: any;
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
      throw new GoogleError("malformed id_token");
    }
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw new GoogleError("unsupported id_token algorithm");
    const key = await this.keyFor(header.kid);
    const ok = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
    if (!ok) throw new GoogleError("bad id_token signature");

    const nowSec = Math.floor(this.now().getTime() / 1000);
    if (!ISSUERS.has(claims.iss)) throw new GoogleError("wrong issuer");
    if (claims.aud !== this.cfg.clientId) throw new GoogleError("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp + 30 < nowSec) throw new GoogleError("id_token expired");
    if (claims.nonce !== nonce) throw new GoogleError("nonce mismatch");
    if (typeof claims.sub !== "string" || typeof claims.email !== "string") throw new GoogleError("missing claims");
    return {
      sub: claims.sub,
      email: claims.email.toLowerCase(),
      emailVerified: claims.email_verified === true || claims.email_verified === "true",
      name: typeof claims.name === "string" ? claims.name : null,
      picture: typeof claims.picture === "string" ? claims.picture : null,
    };
  }
}
