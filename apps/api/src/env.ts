import "dotenv/config"
import { z } from "zod"

const schema = z.object({
  // Fails safe: unset means production. Dev mode (dev-login, non-Secure
  // cookie) has to be asked for with NODE_ENV=development — a missing value
  // used to default to it, which is how prod ended up running in dev mode.
  // A blank `NODE_ENV=` line counts as unset.
  NODE_ENV: z.preprocess((v) => v || undefined, z.enum(["development", "production", "test"]).default("production")),
  PORT: z.coerce.number().default(4000),
  APP_URL: z.string().url(),
  // Trailing slash dropped: it's joined as `${WEB_URL}/pair`, and the web
  // app's router matches nothing for "//pair".
  WEB_URL: z.string().url().transform((s) => s.replace(/\/+$/, "")),
  // Origin of the DarkGallery frontend, if it's deployed. Trusted for CORS and
  // as a post-login redirect target, same as WEB_URL.
  GALLERY_URL: z.string().url().optional(),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(10),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_CALLBACK_URL: z.string().url(),
  STORAGE_DIR: z.string().default("./storage"),
  MAX_UPLOAD_MB: z.coerce.number().default(2048),
  // "local" keeps files on STORAGE_DIR (a plain disk, or a mounted block
  // storage volume for more room). "s3" pushes the same bytes to an
  // S3-compatible bucket (Vultr Object Storage, AWS S3, R2, ...) instead —
  // STORAGE_DIR is still used as local scratch space either way (chunked
  // upload assembly, ffmpeg/libreoffice temp files).
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  // Path-style URLs (https://endpoint/bucket/key) instead of virtual-hosted
  // (https://bucket.endpoint/key) — required by most non-AWS S3-compatible
  // providers, including Vultr Object Storage.
  // The default sits inside the preprocess: outside it, zod fed the default
  // (boolean true) through the string check, so unset silently meant false.
  S3_FORCE_PATH_STYLE: z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : v === "true" || v === "1"),
    z.boolean().default(true)
  ),
  // Optional — set to `.your-domain.tld` in production so the session cookie
  // is valid across subdomains (e.g. darkdrive.zenux.live + api.darkdrive.zenux.live).
  COOKIE_DOMAIN: z.string().optional(),
  // Extra origins (comma-separated) the API should accept on top of WEB_URL.
  // Handy for staging + prod on the same box, or www + apex variants.
  ALLOWED_ORIGINS: z.string().optional(),
  // Enables POST /api/auth/dev-login, a password-less login-by-email route
  // for local development when you don't want to wire up Google OAuth.
  // Ignored outside NODE_ENV=development regardless of this flag.
  // z.coerce.boolean() is deliberately NOT used here: it's just Boolean(x),
  // so ENABLE_DEV_LOGIN=false would coerce to `true` — only the literal
  // strings "true"/"1" count as enabled, everything else (including "false")
  // is disabled.
  ENABLE_DEV_LOGIN: z
    .preprocess((v) => v === "true" || v === "1", z.boolean())
    .default(false),
  // From https://my.telegram.org/apps — identifies this app to Telegram, not
  // any individual user. Optional: the Telegram import feature (routes/
  // telegram.ts) 400s with a clear error if these aren't set, rather than
  // being a hard requirement for every deployment.
  TELEGRAM_API_ID: z.coerce.number().optional(),
  TELEGRAM_API_HASH: z.string().optional(),
  // From @BotFather. Optional, on top of the two above — enables the
  // forward-to-bot import instead of (or alongside) the Saved-Messages pull.
  TELEGRAM_BOT_TOKEN: z.string().optional(),
})

export const env = schema.parse(process.env)
export type Env = z.infer<typeof schema>
