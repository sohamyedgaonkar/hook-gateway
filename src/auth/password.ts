/** Password hashing (scrypt, async so it never blocks the event loop) and input policy. */

import crypto from "node:crypto";

const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 128 * N * R * 2;

function scrypt(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password.normalize("NFKC"), salt, KEYLEN, { N: n, r, p, maxmem: MAXMEM }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await scrypt(password, Buffer.from(salt, "base64url"), Number(n), Number(r), Number(p));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

let dummyHash: Promise<string> | null = null;
/** Spends the same time as a real check so unknown emails are not distinguishable by latency. */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword("hook-dummy-password");
  await verifyPassword(password, await dummyHash);
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  return email;
}

const COMMON = new Set([
  "password123",
  "1234567890",
  "qwertyuiop",
  "passwordpassword",
  "iloveyou123",
  "letmein1234",
  "welcome1234",
  "adminadmin1",
]);

/** Returns a reason when the password is unacceptable. */
export function passwordProblem(password: unknown, email: string): string | null {
  if (typeof password !== "string") return "password is required";
  if (password.length < 10) return "password must be at least 10 characters";
  if (password.length > 128) return "password must be at most 128 characters";
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || lower === email || /^(.)\1+$/.test(password)) return "password is too easy to guess";
  return null;
}
