import crypto from "node:crypto"
import { env } from "../env.js"

// Encrypts secrets kept in Postgres (a linked Telegram account's session is a
// full login to that account), so a leaked database alone gives nothing
// usable. AES-256-GCM, key derived from SESSION_SECRET with HKDF: no new
// config. Rotating SESSION_SECRET makes old values unreadable, which for a
// Telegram link just means linking it again.
const KEY = Buffer.from(crypto.hkdfSync("sha256", env.SESSION_SECRET, "", "darkdrive:secret-box:v1", 32))
const PREFIX = "enc1:"

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv)
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()])
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url")
}

/** The plaintext, or null if it can't be decrypted (wrong key, tampered). */
export function open(stored: string): string | null {
  // Written before encryption existed: still plaintext.
  if (!stored.startsWith(PREFIX)) return stored
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64url")
    const d = crypto.createDecipheriv("aes-256-gcm", KEY, raw.subarray(0, 12))
    d.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")
  } catch {
    return null
  }
}

export const isSealed = (stored: string) => stored.startsWith(PREFIX)

// Self-check: `npx tsx src/lib/secretBox.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  const s = seal("1BQANOTE...session")
  console.assert(isSealed(s) && open(s) === "1BQANOTE...session", "round trip")
  console.assert(open("legacy-plain") === "legacy-plain", "plaintext passes through")
  console.assert(open(s.slice(0, -2) + (s.endsWith("A") ? "B" : "A") + s.slice(-1)) === null, "tamper detected")
  console.log("secretBox ok")
}
