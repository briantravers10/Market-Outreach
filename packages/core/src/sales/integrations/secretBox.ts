import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Encryption for OAuth tokens at rest, and signed OAuth `state` values.
 *
 * Tokens for Instagram, Gmail and Outlook are stored only as AES-256-GCM
 * ciphertext under SALES_TOKEN_ENCRYPTION_KEY, which lives in the deployment's
 * environment and never in the database — so a leaked database backup does not
 * leak mailbox access. Without the key, connecting an account is refused
 * rather than storing tokens in the clear.
 */

export const TOKEN_KEY_ENV = "SALES_TOKEN_ENCRYPTION_KEY";

/** Accepts 32 bytes as 64 hex characters or base64. */
export function parseEncryptionKey(raw: string | undefined): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  try {
    const decoded = Buffer.from(value, "base64");
    return decoded.length === 32 ? decoded : null;
  } catch {
    return null;
  }
}

export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("The token encryption key must be 32 bytes.");
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): SecretBox | null {
    const key = parseEncryptionKey(env[TOKEN_KEY_ENV]);
    return key ? new SecretBox(key) : null;
  }

  /** Format: v1.<iv>.<tag>.<ciphertext>, each base64url. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
  }

  decrypt(sealed: string): string {
    const [version, iv, tag, data] = sealed.split(".");
    if (version !== "v1" || !iv || !tag || data === undefined) throw new Error("Unrecognised token format.");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  }
}

/**
 * OAuth state: provider, a nonce (also set as a cookie) and an expiry, signed
 * with HMAC. The callback accepts it only if the signature, the expiry and the
 * cookie nonce all match, which stops a forged callback from attaching
 * someone else's account.
 */
export function signState(secret: string, payload: { provider: string; nonce: string; expiresAt: number }): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyState(
  secret: string,
  state: string | null | undefined,
  expected: { provider: string; nonce: string | undefined },
  now = Date.now()
): boolean {
  if (!state || !expected.nonce) return false;
  const [body, sig] = state.split(".");
  if (!body || !sig) return false;
  const good = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== good.length || !timingSafeEqual(given, good)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { provider: string; nonce: string; expiresAt: number };
    return payload.provider === expected.provider && payload.nonce === expected.nonce && payload.expiresAt > now;
  } catch {
    return false;
  }
}

export function newNonce(): string {
  return randomBytes(18).toString("base64url");
}
