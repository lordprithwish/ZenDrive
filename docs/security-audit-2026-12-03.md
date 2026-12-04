# DarkDrive security audit — 2026-12-03

Scope: `apps/api` (read in full: every route, auth, storage, socket), `apps/web`, `apps/desktop`, `apps/sync`, mobile token storage, git history for secrets.
Verification legend: **LIVE** = observed on prod · **RAN** = reproduced locally · **CODE** = traced end to end in source, not exploited.

> Contains exploit detail for a live service. Keep this file out of any public repo.

## Status (2026-12-04)
- **Fixed in code, verified in an isolated API run:** #1–#17 and all Low items except the Office-preview note. Commits: `25b6674` (critical), `e52bde9` (env defaults), `cf69dcc` (high), plus the medium/low commit after it.
- **#12** was changed in behaviour: partial user search now only matches people you already share a space or synced folder with. Anyone else is found by their exact email.
- **#15:** ImageMagick input is now pinned to sniffed raster formats, so SVG files no longer get thumbnails. This machine's ImageMagick policy already refused the MVG test file, so the pinning is defence in depth.
- **Still open, not code:** #18 (firewall Postgres :5433 / Redis :6379 on the server). The Office preview sending a signed link to Google/Microsoft is by design.
- **Prod follow-ups:** deploy, then confirm `/api/auth/dev-login/status` returns 404. Run the logo-key query from the high-fix notes once.
  - 2026-12-04: `scripts/logo-key-cleanup.sql` dry-run against prod (`darkdrive`) and `darkdrive-dev`: **0 cleared** in both. None of the spaces has a `logoKey` set (0 of 17 in prod, 0 of 9 in dev), so the bug was never used.
  - 2026-12-04: deployed; `/api/auth/dev-login/status` → 404. An orphan API process had held :4400 since 2026-11-28, so no deploy in that window had gone live.

---

## Critical

### 1. Uploaded files execute as web pages on the API origin (stored XSS → account takeover) — CODE + RAN
- `files.ts:224` stores the client's `mimeType`; `fileType.ts:32` lets it win (`resolveMime("notes.txt","text/html")` → `text/html`, RAN).
- `stream.ts:37` serves it back with that type; `?inline=1` makes it render (`files.ts:821`, `shares.ts:427`, the share route needs no login).
- Helmet's CSP blocks inline `<script>` but allows `script-src 'self'`. A second uploaded `.js` file, served from `/api/shares/<token>/download?inline=1`, is "self". So an HTML file runs JS at `api.darkdrive.zenux.live` with the victim's session cookie: it can call `POST /api/devices` and mint a permanent token.
- **Fix:** serve `inline` only for an allowlist (raster images, audio, video, PDF, `text/plain`). Everything else goes out as `attachment` + `application/octet-stream`. Add `Content-Security-Policy: sandbox` to every user-content response. Long term, serve file bytes from a separate cookieless domain.

### 2. Prod is running with `NODE_ENV=development` — LIVE
- `GET https://api.darkdrive.zenux.live/api/auth/dev-login/status` → `200 {"enabled":false}`. That route only exists in development mode.
- Consequences right now:
  - **Password-protected share links download without the password**: `shares.ts:403` skips the check in development.
  - The session cookie is not `Secure`.
  - The global Prisma cache and dev logging are on.
  - Password-less login as any user (admin included) is one env var (`ENABLE_DEV_LOGIN=true`) away. `.env.example` ships with both of these dev values.
- **Fix:** set `NODE_ENV=production` in the prod `.env`/pm2 env. Change the zod default from `"development"` to required. Delete the dev bypass at `shares.ts:403`. Before flipping, read #9: production mode turns on `SameSite=None`.

### 3. One malformed request crashes the whole API — RAN
- Express 4 doesn't catch async rejections. There are 40 `.parse(...)` calls inside async handlers; only `devices.ts` wraps them.
- Reproduced with the repo's express+zod on Node 24: `{"password":123}` → process exit.
- An unauthenticated trigger exists: `POST /api/shares/resolve/<token>` on any password-protected share (`shares.ts:333`).
- Any logged-in user can trigger it on most routes, including the socket's `space:join` with a non-string id (`socket.ts:85`).
- **Fix:** upgrade to Express 5, which forwards rejected promises to the error handler. Note: `/:fileId?` must become `{/:fileId}` there. Or wrap every async handler the way `devices.ts:25` does.

## High

### 4. Space `logoKey` is a raw storage key the client chooses — CODE
- `PATCH/POST /api/spaces` accept any `logoKey` (`spaces.ts:314,347`).
- `GET /:id/logo` streams that key (`:300`), and replacing the logo **deletes** the old key's blob (`:335`).
- `storageKey` appears in every file listing: folder contents, the anonymous share `/resolve`, and `/me/recent`.
- Net effect: anyone who has seen a file once can keep reading it after access is revoked, and can destroy its bytes.
- **Fix:** accept only keys minted by `POST /logo` for that user (store them in a table, or key logos by space id). Strip `storageKey`/`thumbnailKey` from every JSON response.

### 5. `POST /api/me/access` takes any file id, then `/me/recent` returns the full row — CODE
- `me.ts:500` checks only that the file exists. `/me/recent` and `/me/suggestions` then return `include: { file: true }`, which carries the name, size and `storageKey`.
- Chained with #4, that gives read access to any file whose id you know.
- **Fix:** `getFileWithAccess(user.id, fileId, "read")` before logging. Re-check access (or `select` safe fields) in `/recent` and `/suggestions`.

### 6. Socket lets anyone broadcast into any space — CODE
- `space:cursor` and `space:fs` (`socket.ts:101-108`) emit to `space:<id>` without checking that the sender joined it. In Socket.IO, `socket.to(room)` works from outside the room.
- Any user can push fake file-change events into any space.
- **Fix:** `if (!socket.rooms.has(\`space:${spaceId}\`)) return`.

### 7. Upload chunks can fill the disk — CODE
- `chunkIndex` is unbounded (`files.ts:327`), and each chunk can be up to 32 MB. Quota is only checked at `/complete`.
- **Fix:** reject `chunkIndex >= ceil(size / CHUNK_SIZE)`.

### 8. Zip extraction trusts the declared size (zip bomb) — CODE
- Already marked with a `ponytail:` comment at `files.ts:1068`. A crafted zip under-reports its size, which bypasses quota and fills the disk.
- **Fix:** count bytes actually written and abort over quota.

## Medium

9. **`SameSite=None` in the production config** (`session.ts:19`). With it, any website can make the browser send multipart or no-body POSTs with your cookie (cross-site request forgery). Exposed: avatar/logo/folder-thumbnail uploads, `/me/trash/empty`, `/auth/logout`. This is masked today only because prod is in development mode (#2). Web, API and gallery are all on `zenux.live`, which is the same *site*, so `Lax` works everywhere. Use `lax` in prod too.
10. **`PATCH /api/files/:id/owner`** (`files.ts:1602`): `spaceId` isn't tied to the file, so an owner can hand a file to anyone in any space. That lets them dump storage onto another user's quota. **Fix:** require the file to be in, or linked into, that space.
11. **Share passwords travel in query strings** (`SharePage.tsx:84,92` → `shares.ts:404`), where they land in history and proxy logs. Nothing rate-limits password guesses on `/resolve` or `/download` either.
12. **Email directory is enumerable**: `/me/user-search?q=ab` returns 50 users' emails to any account, temp sessions included. A public space's `/overview` also lists every member's email.
13. **`POST /folders/:id/mirror`** (`folders.ts:346`) ignores `visibleTo`. A member can link other members' not-yet-approved files and then read them.
14. **Telegram `StringSession` is stored in plaintext** in Postgres. It is a full login to the user's Telegram account. Encrypt it with a key kept outside the DB.
15. **ImageMagick `convert` runs with no format pinned** (`thumbnails.ts:215`), so a `.jpg` containing MVG/MSL is parsed as that format (ImageTragick-style local file read). LibreOffice converts untrusted documents too. Memory says prod has no thumbnail binaries, so this isn't live yet; it becomes live once they're installed. **Fix:** prefix the input with `jpeg:`/`png:` from a sniffed allowlist and ship a restrictive `policy.xml`.
16. **The error handler returns `err.message`** to clients (`index.ts:116`), which leaks Prisma and internal error text.
17. **Login IP logs trust the first `X-Forwarded-For` value** (`auth.ts:33`), which is spoofable. Use `req.ip`; `trust proxy` is already set.
18. **Infra (not tested):** the dev Postgres `:5433` and Redis `:6379` are on a public IP. Redis is the session store. Firewall both to known IPs.

## Low
- `breadcrumbs`/`isDescendant` (`folders.ts:166,389`) loop with no depth cap. Two concurrent moves can create a parent cycle and spin forever.
- The invite `maxUses` check-then-increment is racy (`spaces.ts:714`).
- `includeTrashed=1` / `includeHidden=1` work for non-owners reading a public space.
- Office preview sends a signed one-hour file URL to Google/Microsoft viewers (`FilePreview.tsx:1159`). That is by design, but users should know.

## Checked and fine
- Device tokens (sha256 lookup), temp-session codes (49 bits, rate-limited, atomic claim), pairing codes (256 bits, single-use, `MULTI` GET+DEL).
- OAuth `return`/`state` checked against the allowlist. Avatar fetch locked to Google's host.
- Local storage path containment. Sync daemon path containment (`sync/index.ts:142`).
- Prisma tagged-template raw SQL only. `spawn` with argument arrays, never a shell.
- Admin router role gate. Temp-session deny list.
- Web: no `dangerouslySetInnerHTML`, text previews render in `<pre>`, `returnTo` stays internal, the pair page validates port and state.
- Desktop: navigation and window-open guards, protocol path fence, IPC origin check, config written `0600`, loopback bound to 127.0.0.1.
- Mobile tokens in SecureStore.
- No secrets tracked in git.
