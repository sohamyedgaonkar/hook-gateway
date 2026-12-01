import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

export interface EarsClaims {
  /** User the token was issued to. */
  sub: string;
  /** Usage request id: one dictation, charged once however many times the token is replayed. */
  rid: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
  /** Largest audio accepted, in seconds. */
  max: number;
}

const PREFIX = "ears_";

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`ears:${payload}`).digest("base64url");
}

/** A short-lived, user-bound permission to upload one recording. Signed, so nothing is stored per token. */
export function issueEarsToken(claims: EarsClaims, secret: string = config.auth.jwtSecret): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${PREFIX}${payload}.${sign(payload, secret)}`;
}

export type EarsTokenCheck = { ok: true; claims: EarsClaims } | { ok: false; code: "invalid_token" | "token_expired" };

export function verifyEarsToken(token: string | undefined, userId: string, now: Date = new Date(), secret: string = config.auth.jwtSecret): EarsTokenCheck {
  if (!token || !token.startsWith(PREFIX)) return { ok: false, code: "invalid_token" };
  const [payload, signature, ...rest] = token.slice(PREFIX.length).split(".");
  if (!payload || !signature || rest.length > 0) return { ok: false, code: "invalid_token" };
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, code: "invalid_token" };
  let claims: EarsClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, code: "invalid_token" };
  }
  if (typeof claims.sub !== "string" || typeof claims.rid !== "string" || typeof claims.exp !== "number" || typeof claims.max !== "number") {
    return { ok: false, code: "invalid_token" };
  }
  // A token for someone else is indistinguishable from a bad one.
  if (claims.sub !== userId) return { ok: false, code: "invalid_token" };
  if (claims.exp * 1000 <= now.getTime()) return { ok: false, code: "token_expired" };
  return { ok: true, claims };
}
