/**
 * Access tokens: HS256 JWTs with a key id so keys can rotate.
 * Keys come from HOOK_JWT_KEYS (JSON {kid: secret}) with HOOK_JWT_ACTIVE_KID selecting the signer,
 * or from the single HOOK_JWT_SECRET (kid "k1").
 */

import crypto from "node:crypto";

export const ACCESS_TTL_SECONDS = 900;
export const ISSUER = "hook-gateway";
export const AUDIENCE = "hook-app";
const LEEWAY_SECONDS = 30;

export interface KeyRing {
  activeKid: string;
  keys: Record<string, string>;
}

export function keyRingFromEnv(env: NodeJS.ProcessEnv, fallbackSecret: string): KeyRing {
  if (env.HOOK_JWT_KEYS) {
    const keys = JSON.parse(env.HOOK_JWT_KEYS) as Record<string, string>;
    const activeKid = env.HOOK_JWT_ACTIVE_KID ?? Object.keys(keys)[0];
    if (!activeKid || !keys[activeKid]) throw new Error("HOOK_JWT_ACTIVE_KID is not in HOOK_JWT_KEYS");
    return { activeKid, keys };
  }
  return { activeKid: "k1", keys: { k1: fallbackSecret } };
}

export interface AccessClaims {
  sub: string;
  sid: string;
  iat: number;
  exp: number;
  kid: string;
}

export type VerifyResult =
  | { ok: true; claims: AccessClaims }
  | { ok: false; code: "MALFORMED" | "BAD_ALG" | "UNKNOWN_KID" | "BAD_SIGNATURE" | "EXPIRED" | "BAD_CLAIMS" };

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const sign = (secret: string, data: string) => crypto.createHmac("sha256", secret).update(data).digest("base64url");

export function issueAccessToken(
  ring: KeyRing,
  params: { userId: string; deviceId: string; now?: Date; ttlSeconds?: number }
): { token: string; expiresIn: number } {
  const iat = Math.floor((params.now ?? new Date()).getTime() / 1000);
  const expiresIn = params.ttlSeconds ?? ACCESS_TTL_SECONDS;
  const header = b64({ alg: "HS256", typ: "JWT", kid: ring.activeKid });
  const payload = b64({
    iss: ISSUER,
    aud: AUDIENCE,
    sub: params.userId,
    sid: params.deviceId,
    typ: "access",
    iat,
    exp: iat + expiresIn,
  });
  const data = `${header}.${payload}`;
  return { token: `${data}.${sign(ring.keys[ring.activeKid], data)}`, expiresIn };
}

export function verifyAccessToken(ring: KeyRing, token: string, now: Date = new Date()): VerifyResult {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, code: "MALFORMED" };
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, code: "MALFORMED" };
  }
  if (header?.alg !== "HS256") return { ok: false, code: "BAD_ALG" };
  const secret = typeof header.kid === "string" ? ring.keys[header.kid] : undefined;
  if (!secret) return { ok: false, code: "UNKNOWN_KID" };

  const expected = Buffer.from(sign(secret, `${parts[0]}.${parts[1]}`));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { ok: false, code: "BAD_SIGNATURE" };
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  if (typeof payload.exp !== "number" || payload.exp + LEEWAY_SECONDS < nowSec) return { ok: false, code: "EXPIRED" };
  const valid =
    payload.iss === ISSUER &&
    payload.aud === AUDIENCE &&
    payload.typ === "access" &&
    typeof payload.sub === "string" &&
    payload.sub.length > 0 &&
    typeof payload.sid === "string" &&
    typeof payload.iat === "number" &&
    payload.iat - LEEWAY_SECONDS <= nowSec;
  if (!valid) return { ok: false, code: "BAD_CLAIMS" };
  return { ok: true, claims: { sub: payload.sub, sid: payload.sid, iat: payload.iat, exp: payload.exp, kid: header.kid } };
}

export const REFRESH_TTL_SECONDS = 60 * 24 * 3600;

export function newOpaqueToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString("base64url")}`;
}

export const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
