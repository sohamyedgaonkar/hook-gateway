import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface SealedSecret {
  keyId: string;
  nonce: string;
  tag: string;
  data: string;
}

function keyring(): Map<string, Buffer> {
  const ring = new Map<string, Buffer>();
  const raw = process.env.HOOK_VAULT_KEYS || process.env.HOOK_VAULT_KEY || "dev-only-vault-key";
  // Format: "id1:secret1,id2:secret2" (first is the active key) or a single secret.
  const parts = raw.includes(":") ? raw.split(",") : [`k0:${raw}`];
  for (const p of parts) {
    const i = p.indexOf(":");
    ring.set(p.slice(0, i), createHash("sha256").update(p.slice(i + 1)).digest());
  }
  return ring;
}

export function seal(plain: string): SealedSecret {
  const ring = keyring();
  const [keyId, key] = ring.entries().next().value as [string, Buffer];
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return { keyId, nonce: nonce.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function open(s: SealedSecret): string {
  const key = keyring().get(s.keyId);
  if (!key) throw new Error("Unknown vault key id");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.nonce, "base64"));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
}

/** Re-seals under the active key; used after key rotation. */
export function rotate(s: SealedSecret): SealedSecret {
  return seal(open(s));
}
