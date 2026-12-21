import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM helpers for the password vault.
 * Key: PASSWORD_VAULT_KEY — 32 raw bytes, base64-encoded in the env.
 * Never log plaintext or the key.
 */

const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

function vaultKey(): Buffer {
  const raw = process.env.PASSWORD_VAULT_KEY?.trim();
  if (!raw) {
    throw new Error("PASSWORD_VAULT_KEY is not configured");
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("PASSWORD_VAULT_KEY must be 32 bytes (base64-encoded)");
  }
  return key;
}

/** True when the server can encrypt/decrypt vault entries. */
export function isPasswordVaultConfigured(): boolean {
  try {
    vaultKey();
    return true;
  } catch {
    return false;
  }
}

/** Encrypt a password. Returns a single base64 blob: iv || ciphertext || tag. */
export function encryptPassword(plaintext: string): string {
  const key = vaultKey();
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, enc, tag]).toString("base64");
}

/** Decrypt a vault blob. Throws if the key/ciphertext is wrong. */
export function decryptPassword(blob: string): string {
  const key = vaultKey();
  const buf = Buffer.from(blob, "base64");
  if (buf.length < IV_LEN + TAG_LEN + 1) {
    throw new Error("Invalid vault ciphertext");
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const data = buf.subarray(IV_LEN, buf.length - TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    "utf8",
  );
}
