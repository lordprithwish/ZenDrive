# DarkDrive improvement plan — 2026-12-04

Written after the security audit fixes landed (`25b6674`, `e52bde9`, `cf69dcc`, `daec6b3`).
Ordered by value for the effort. Each phase can ship on its own.

**Already done, so not in this plan:** 30-day bin auto-purge (`me.ts:368`), restoring a version (`files.ts:1451`), the share-password rate limit (`shares.ts:41`), the async crash (Express 5).

---

## Phase 0 — Finish the security work (days, not weeks)

| # | Task | Where | Done when |
|---|------|-------|-----------|
| 0.1 | Deploy the four fix commits to prod | pm2 on :4400 | `GET /api/auth/dev-login/status` → 404 on prod |
| 0.2 | Run the one-off logo-key cleanup query from the high-severity fix notes | prod DB | Query run, count noted in the audit doc |
| 0.3 | Firewall Postgres :5433 and Redis :6379 (audit #18) | VPS `ufw` / Vultr firewall | `nc -zv <ip> 6379` from outside times out |
| 0.4 | **Database backups**: nightly `pg_dump` sent off the server (S3 bucket or a second box), keeping 14 copies | cron on VPS | One test restore into a scratch DB succeeds |

0.4 is the most important item in this plan. Every file's metadata, version history and sharing rules live only in Postgres. If you lose that database, the blobs on disk become anonymous sharded keys you can't map back to files.

---

## Phase 1 — Reliability groundwork (≈1 week)

| # | Task | Why |
|---|------|-----|
| 1.1 | **CI workflow** next to `desktop-release.yml`: `pnpm typecheck` (web through `-p tsconfig.app.json`) + `pnpm test` on every push | Only the desktop release workflow runs today, so the API's `*.test.ts` files never run automatically |
| 1.2 | **Prisma migrations** instead of `db push` | `db push --accept-data-loss` against prod has no history and no review step. Baseline the current schema with `migrate diff`, then use `migrate deploy` from then on |
| 1.3 | **Uptime check** on `/api/health` (Uptime Kuma or a cron+curl that alerts via the Telegram bot you already have) | Today you only find out it's down when you use it |
| 1.4 | Health check also pings DB and Redis | `/api/health` returns `{ok:true}` even when Postgres is down |
| 1.5 | Split `routes/files.ts` (1673 lines) into upload / versions / content / ownership | It's the file every feature below touches. Split it along those seams, not into a deeper structure |

---

## Phase 2 — Find things (≈1–2 weeks)

### 2.1 Full-text search
- **Schema:** `File.contentText String?` plus a generated `tsvector` column with a GIN index (raw SQL in a migration, because Prisma can't express a generated column).
- **Extraction:** in the thumbnail job (`lib/thumbnails.ts`), which already has the file on local disk:
  - PDF: `pdftotext -l 50` (poppler, already a dependency)
  - Office: run `pdftotext` on the PDF that `libreoffice` already produces
  - text, md, code: read the first 1 MB as UTF-8
  - Cap the stored text at ~200 KB per file
- **Query:** `search.ts` runs `websearch_to_tsquery` alongside the current name match. Name hits rank first. Show a `ts_headline` snippet under each content hit.
- **Backfill:** reuse `backfillThumbnails`' progress pattern and add an admin-panel button.
- **Prod caveat:** prod has none of the thumbnail binaries (see memory). Install `poppler-utils` there at least, or text extraction only ever runs on dev.

### 2.2 Command palette (Ctrl+K)
- A native `<dialog>` with one input that hits the existing search endpoint, plus static actions (upload, new folder, go to Starred/Recent/Bin/Storage).
- Fold `ShortcutsDialog` into it so the app doesn't have two keyboard surfaces.

### 2.3 Duplicate finder
- `GROUP BY sha256 HAVING count(*) > 1` over the user's files (`sha256` is already stored).
- A section on the Storage page: "N duplicate sets, X GB reclaimable", with each set sent to the bin by keeping one copy.
- Files without a `sha256` (older uploads, URL imports) are skipped. Note that on the page.

---

## Phase 3 — Getting files in from other people (≈1–2 weeks)

### 3.1 File requests (upload-only links)
- Add `UPLOAD_ONLY` to `SharePermission`.
- `/resolve` returns the folder name and nothing else. A public upload route goes through the existing chunked-upload path.
- Uploads count against the **owner's** quota. Add a per-link byte cap and expiry, and require one or the other.
- New uploads arrive hidden-until-approved through the existing approval queue (the `visibleTo` mechanism spaces already use).
- Rate-limit per IP with the same Redis `incr` pattern as `shares.ts:41`.
- This is the first unauthenticated *write* path, so get it reviewed (`/code-review high`) before it ships.

### 3.2 Inline text / Markdown editor
- `PUT /api/files/:id/content`: writes new bytes, pushes the old ones into `FileVersion` (the cap logic exists), and updates `sha256` so the sync clients pick up the change.
- In `FilePreview`: an Edit button for text-ish files under 2 MB, a plain `<textarea>`, and a Markdown preview toggle.
- Reject the save with 409 if `updatedAt` changed since the file was opened (someone else, or a synced machine, edited it).

---

## Phase 4 — Account security (≈1 week)

### 4.1 Passkeys or TOTP for admin
- Admins currently depend only on Google. Add a second factor required for `/admin` and for minting device tokens.
- TOTP is less code (`otpauth` plus a QR code). Passkeys (`@simplewebauthn/server`) are a better experience. Pick one, not both.

### 4.2 Sessions & devices page
- `LoginEvent` and `DeviceToken` already exist. Show them together on Profile with a "sign out everywhere" button (delete the user's Redis sessions and revoke all tokens).

---

## Phase 5 — Reach (only if you want it)

| # | Feature | Notes |
|---|---------|-------|
| 5.1 | **WebDAV** at `/dav`, authenticated with device tokens over Basic auth | Mount DarkDrive in any file manager or phone app. Read-only first, then write. Must respect the same `getFileWithAccess` checks |
| 5.2 | **OCR** (`tesseract`) for images and scanned PDFs, feeding 2.1's `contentText` | Makes gallery screenshots and receipts searchable. CPU-heavy, so it goes through the same serialized job queue |
| 5.3 | **Comments on files**, broadcast through the space's Socket.IO room | New `Comment` model. Socket handlers must check room membership the same way the #6 fix does |
| 5.4 | **Vault folder** with client-side encryption | No thumbnails, search or previews inside it. Only worth building if you actually store things you'd want hidden from the server |
| 5.5 | **Cookieless file domain** (e.g. `files.zenux.live`) | The long-term fix from audit #1. Sandbox CSP covers the risk for now |

---

## Deliberately not planned
- AI tagging or summaries, real-time office co-editing, public photo galleries: high cost, and they don't fit how the drive is used day to day.
- Swapping Postgres search for Elasticsearch/Meilisearch: `tsvector` is enough at single-VPS scale. Revisit if search gets slow with more than ~1M files.

## Suggested order
0 → 1.1–1.4 → 2.1 → 3.1 → 2.2 → 2.3 → 3.2 → 4 → 1.5 whenever `files.ts` next gets in the way → 5 as interest dictates.
