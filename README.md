# DarkDrive

Self-hosted Drive clone — folders, files, sharing, collaborative spaces.

- **Frontend** (`apps/web`) — Vite + React 19 + Tailwind 4 + shadcn/ui + **Zustand** + React Router + Socket.IO client
- **Backend** (`apps/api`) — Express + TypeScript, Prisma (**Postgres**), **Redis** sessions, **Google OAuth** via Passport, Socket.IO for realtime collab, pluggable storage (local disk with sharded keys, or S3-compatible)
- **DarkGallery web** (`apps/gallery`) — separate Vite + React app, its own look, same account and storage
- **DarkGallery mobile** (`apps/gallery-mobile`) — Expo app that backs up the camera roll
- **Desktop sync** (`apps/sync`) — zero-dependency Node daemon, two-way folder sync
- **Desktop app** (`apps/desktop`) — Electron tray app that runs that daemon, starts at login and auto-updates from GitHub Releases. Dev: `pnpm --filter desktop... build && pnpm --filter desktop start`; installer for this OS: `pnpm --filter desktop dist`; ship: bump `version` in its package.json, push tag `v<version>`. Beyond the tray and sync it: answers `darkdrive://file|folder|share/<id>` links; adds right-click actions and sync-status emblems to GNOME Files (needs `python3-nautilus`; restart Files once with `nautilus -q`) and right-click actions to Explorer; pauses sync for a while or keeps it to set hours; has a drop zone window that uploads to My Drive; is a file manager for this computer's own files (This computer, beside its sync settings): opens, renames, bins and makes folders, measures what's taking the room (biggest first, with each one's share of its folder), marks what's already in DarkDrive and offers to sync what isn't; and fetches files from the account's other computers on the same network instead of the server when it can (LAN sync)
- **Mobile** (`apps/mobile`) — Expo / React Native app, same sync engine
- **Sync core** (`packages/sync-core`) — the conflict rules both clients share
- **Shared UI** (`packages/ui`) — shadcn components

> Proof of concept. Files are stored on the server's local disk (cheap on a 1 TB VPS). Not hardened for public untrusted sharing at scale — acknowledged.

## Features

- Google OAuth sign-in (sessions backed by Redis)
- Linux-style filesystem tree: nested folders, files, rename, move, star, hide/show, trash & restore, permanent delete
- Multi-file drag-and-drop upload with progress toasts
- Grid and list views, inline rename, breadcrumbs
- Shareable links per file/folder with permission, expiry, optional password
- **Collaborative Spaces**: create a space, invite members by email (VIEWER/EDITOR/ADMIN), shared folder tree inside, realtime presence + filesystem change broadcasts over Socket.IO

## DarkGallery

Google Photos to DarkDrive's Google Drive. A separate frontend (web + mobile),
but not a separate product: every photo is an ordinary DarkDrive `File` owned
by the same user, so **it draws on the same storage quota**. The only
difference is where it lives — a second root folder, `My Photos`, sitting
beside `My Drive` rather than inside it. Nothing in the gallery shows up in
the drive's folder tree, and the desktop/mobile folder sync ignores it, so
pairing a laptop doesn't drag the camera roll onto its disk.

What it does: capture-date timeline grouped by month, albums, favorites,
bin, drag-and-drop upload, full-screen viewer with keyboard navigation, and
phone camera-roll backup with de-duplication.

**Albums are folders.** An album is a `Folder` under the photos root, and
membership is a `FileShortcut` into it — the same mechanism that surfaces a
file inside a shared space. So a photo lives in exactly one place, sits in as
many albums as you like, and album sharing is the folder sharing that already
exists.

**Capture dates.** The API reads `DateTimeOriginal` out of a JPEG's EXIF at
upload (`apps/api/src/lib/exif.ts` — no exiftool needed). For HEIC and video it
falls back to the date the client supplied; the mobile app reads that from the
device's media library, which knows it exactly. Failing both, upload time.
Times are stored and rendered as the wall clock the camera recorded, so a photo
always lands on the day it was taken regardless of where it's viewed.

### Run it

```bash
# apps/api/.env — the gallery is a separate origin, so it needs trusting
GALLERY_URL=http://localhost:4300

# User.photosRootFolderId + File.takenAt are in the baseline migration
cd apps/api && pnpm db:deploy
pnpm --filter gallery dev     # http://localhost:4300
pnpm --filter gallery-mobile dev
```

Sign-in is the same Google account as DarkDrive — `/api/auth/google?return=<origin>`
sends the user back to whichever frontend they started from, validated against
the same allowlist that bounds CORS.

The mobile app pairs with a device token from `/api/devices/pair`, exactly like
the DarkDrive app; a token minted for either works for both. Backup is one-way
and additive: nothing on the phone is ever deleted or modified. Each asset is
hashed once and checked against the server before uploading, so a reinstall or a
second phone holding the same photos re-uploads nothing. Background scheduling
is a hint on both platforms, so it also backs up on every foreground.

### Gallery endpoints

| Method | Path | Notes |
| --- | --- | --- |
| `GET`  | `/api/gallery/timeline` | `?filter=all\|favorites\|trash&offset=&limit=` — also returns `photosRootId` |
| `POST` | `/api/gallery/have` | `{ sha256[] }` → which are already backed up |
| `GET/POST` | `/api/gallery/albums` | list (with covers + counts) / create |
| `GET/PATCH/DELETE` | `/api/gallery/albums/:id` | contents / rename / delete |
| `POST/DELETE` | `/api/gallery/albums/:id/items` | `{ fileIds }` add / remove |
| `PATCH` | `/api/gallery/items` | `{ ids, isStarred?, isTrashed? }` bulk edit |

Uploads reuse `/api/files/upload/*` with `folderId` = the photos root (plus an
optional `takenAt`), and single-item edits reuse `PATCH /api/files/:id`.

## Setup

### 1. Install

```bash
pnpm install
```

Thumbnails shell out to system binaries — optional, but without them every
preview falls back to a file-type icon:

```bash
sudo apt install imagemagick ffmpeg poppler-utils libreoffice
```

| Tool | Package | Covers |
|---|---|---|
| `convert` | imagemagick | images |
| `ffmpeg` + `ffprobe` | ffmpeg | video posters, seek-bar storyboards |
| `pdftoppm` | poppler-utils | PDFs |
| `libreoffice` | libreoffice | doc/xls/ppt/odf (converted to PDF first) |

Admin → Thumbnails lists which are missing. After installing, hit **Generate
missing thumbnails** there — the backfill retries previously-failed files.

### 2. Backend env

```bash
cp apps/api/.env.example apps/api/.env
# then edit:
# - DATABASE_URL  (your Postgres on VPS)
# - REDIS_URL     (your Redis on VPS)
# - SESSION_SECRET
# - GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
#     Create OAuth client at https://console.cloud.google.com/apis/credentials
#     Authorized redirect URI: http://localhost:4000/api/auth/google/callback
```

### 3. DB

```bash
cd apps/api
pnpm db:deploy   # applies prisma/migrations
pnpm db:generate # regen client
```

Schema changes: edit `schema.prisma`, run `pnpm db:migrate --name <what>`
(creates a migration in `prisma/migrations/` and applies it locally), commit
the migration, and `pnpm db:deploy` on prod. No more `db push`.

A database that was built with `db push` before migrations existed (prod) is
marked as already at the baseline once, instead of re-creating its tables:

```bash
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma  # expect "No difference detected"
npx prisma migrate resolve --applied 0_init
```

### 4. Run

Two terminals (or `pnpm dev` from root — turbo runs both):

```bash
# terminal 1
pnpm --filter api dev      # http://localhost:4000

# terminal 2
pnpm --filter web dev      # http://localhost:5173
```

Vite proxies `/api` and `/socket.io` to the API.

## Key endpoints

| Method | Path | Notes |
| --- | --- | --- |
| `GET`  | `/api/auth/google` → `/callback` | OAuth flow |
| `GET`  | `/api/auth/me` | current user |
| `POST` | `/api/auth/logout` | |
| `GET`  | `/api/folders/:id/contents` | `?includeHidden=1&includeTrashed=1` |
| `POST` | `/api/folders` | `{ name, parentId }` |
| `PATCH`| `/api/folders/:id` | rename / move / hide / trash / star |
| `DELETE`| `/api/folders/:id` | permanent delete |
| `POST` | `/api/files/upload` | multipart, field `files[]`, body `folderId` |
| `GET`  | `/api/files/:id` | `{ id, name, folderId }` — what `darkdrive://file/<id>` links resolve through |
| `GET`  | `/api/files/:id/download` | `?inline=1` |
| `PATCH`| `/api/files/:id` | rename / move / hide / trash / star |
| `DELETE`| `/api/files/:id` | permanent delete |
| `POST` | `/api/shares` | create link |
| `POST` | `/api/shares/resolve/:token` | public resolve (password body optional) |
| `GET`  | `/api/shares/:token/download[/:fileId]` | public download |
| `GET/POST/DELETE` | `/api/spaces` | create / list / delete |
| `POST/PATCH/DELETE` | `/api/spaces/:id/members[/:userId]` | add / change `{ role? , canUpload?, canDelete? }` / remove |
| `GET/POST` | `/api/spaces/:id/requests` | what members who have to ask are waiting on / answer `{ ids, approve }` |
| `GET`  | `/api/devices/pair` | HTML page to mint a device token |
| `GET/POST/DELETE` | `/api/devices[/:id]` | list / create / revoke device tokens |
| `GET`  | `/api/sync/changes` | `?since=<ISO>` — delta feed for sync clients |
| `POST` | `/api/sync/folder` | `{ path }` → folder id, creating missing segments |
| `GET/POST` | `/api/sync/folders` | the synced folders, own and shared with you (`sharedBy`) / start a new one |
| `GET/POST/DELETE` | `/api/sync/folders/:id/members[/:userId]` | who a synced folder is shared with / share by `{ email, canUpload?, canDelete? }`, or change those / stop |
| `GET/POST` | `/api/sync/folders/:id/requests` | what members who have to ask are waiting on / answer `{ ids, approve }` |
| `GET`  | `/api/sync/lan-key` | the account's key for LAN sync between its own computers; a new one each UTC day |

## Desktop app (`apps/desktop`)

The desktop app has no UI of its own: its build copies `apps/web/dist` into
`dist/web` and serves it from `darkdrive://app`, so it always has exactly the
web app's features at the commit it was built from. A web change reaches the
desktop only through a rebuild. `pnpm --filter desktop... build` builds web
first; a bare `pnpm --filter desktop build` re-copies whatever web `dist`
already exists.

```bash
# run from source
pnpm --filter "desktop..." build && pnpm --filter desktop start

# installer for this OS -> apps/desktop/release/ (builds web first, publishes nothing)
pnpm --filter desktop dist
pnpm --filter desktop exec electron-builder --win --publish never   # .exe from Linux; needs wine
```

Install by hand: `sudo apt install ./apps/desktop/release/darkdrive_<version>_amd64.deb`
on Linux, or run `DarkDrive-Setup-<version>.exe` on Windows (per-user, no admin).

### Shipping an update

1. Bump `version` in `apps/desktop/package.json` and commit. Installed apps
   only update to a *newer* version, so re-tagging the same one reaches nobody.
2. Push a matching tag: `git tag v<version> && git push origin v<version>`.

[`desktop-release.yml`](.github/workflows/desktop-release.yml) then builds the
`.deb` (Linux runner) and the NSIS `.exe` (Windows runner) and publishes both,
with `latest-linux.yml` / `latest.yml`, as a GitHub release. It fails if the
tag and `package.json` version disagree. Installed apps poll that release:
Windows updates silently and relaunches; Linux shows "restart to install" in
the tray and asks for a password through `pkexec`.

## Folder sync (`apps/sync`)

Two-way sync between a local folder and your DarkDrive, Dropbox-style. No
dependencies — Node 20+ only.

```bash
# 1. mint a token in a browser you're already signed into
open http://localhost:4400/api/devices/pair

# 2. point the daemon at a folder (settings are saved to ~/.darkdrive)
pnpm --filter sync dev -- --token=dd_... --dir=~/DarkDrive --api=http://localhost:4400

# later runs need no flags; --once reconciles a single time and exits (cron/systemd)
pnpm --filter sync dev
```

How it works: every mutation already bumps `updatedAt`, so `/api/sync/changes`
serves as the delta feed with no change journal. `File.sha256` (computed while
the upload is assembled) decides what actually changed, so a folder rename
becomes a metadata `PATCH` rather than a re-upload. Uploads reuse the existing
chunked endpoints.

**Conflicts never lose bytes.** If two devices edit the same file, the loser is
kept as `name (conflict from <device> <time>).ext` and both end up on every
device. `/api/files/upload/init` takes an `expectedSha256` and answers `409` if
the server moved on underneath, which is what triggers it.

**Shared folders.** A synced folder can be shared with other accounts (Share…
on it in Synced Folders → Sync with people). Each of them then finds it under
"Keep a synced folder here…" in the desktop app and syncs it like one of their
own: the daemon is the same, the server just resolves the folder against its
owner's tree. A file stays its uploader's, and on their quota. Only the owner
can rename, bin or share the folder itself, or delete for good.

What a member may change is two settings, each Yes / Ask me first / No: one
for adding and editing, one for deleting. Both No is read-only: the folder on
their computer is a mirror, what they delete comes back and what they add
stays local. With "Ask me first":

- a file they add goes up but waits, unseen by everyone else, until the owner
  agrees (Share… lists what's waiting); declined, it goes to their bin
- an edit to an existing file doesn't land: their version is kept as a
  conflict copy, which waits like any added file, and the original returns
- a file they delete stays for everyone, and comes back to them, until the
  owner agrees
- renaming, moving and deleting folders need a plain Yes

**A space's members have the same two settings** (Manage on the space), and
the server decides with the same code (`memberMay` in `lib/access.ts`). The
old roles are the coarse way to say it: a viewer is No to both, an editor Yes.
The two things stay apart all the same: separate members (`SpaceMember`,
`FolderMember`), separate routes, a space is never synced, and what "adding a
file" means differs. In a space it is a link to a file in your own drive, so
it is the link that waits for the owner, and a declined one is simply dropped.

`/api/sync/changes` tells each client its settings (`can`), since a sync
client can't be refused after the fact: the change is already on its disk.
Two people editing one file is the same conflict as two devices.

Environment: `DD_HOME` relocates the config/state dir (run several syncs on one
machine), `DD_POLL_MS` changes the 5s poll interval, `DD_API` sets the server
for a first run with no `--api=` and no saved config (otherwise
`https://api.darkdrive.zenux.live`).

## Mobile (`apps/mobile`)

Expo app that syncs the **DarkDrive** folder inside the app's own storage. On
iOS that folder is exposed to Files.app (`UIFileSharingEnabled` +
`LSSupportsOpeningDocumentsInPlace`); on Android it shows up in the file
browser. Drop a file in from either and it lands on every device.

```bash
pnpm --filter mobile dev          # Expo dev server
pnpm --filter mobile android      # or ios — needs a native build, not Expo Go
```

Pair by opening `/api/devices/pair` from the app and pasting the token back.

**Background sync is a hint, not a guarantee.** `expo-background-task` maps to
WorkManager on Android and BGTaskScheduler on iOS, and both decide the real
cadence themselves — iOS may run it rarely or not at all while the app goes
unused. The app therefore also syncs on every foreground, which is what makes
it feel current when opened. Syncing an *arbitrary* folder outside the app is
possible on Android (SAF) and impossible on iOS; that's a platform limit, not a
missing feature.

The conflict rules live in `packages/sync-core` and are shared verbatim with
the desktop daemon, so the two clients can't drift on the one decision that can
lose data. Everything else (filesystem, chunking) is per-platform: Node streams
on desktop, `File`/`FileHandle` on mobile.

## Socket.IO events

Join space: `space:join(spaceId, ack)` · leave: `space:leave(spaceId)`
Broadcast: `space:cursor({ spaceId, payload })`, `space:fs({ spaceId, event })`
Presence: `presence:join`, `presence:leave`

## Zustand stores

- `useAuth` — current user, fetchMe, logout
- `useDrive` — current folder contents, uploads, CRUD actions, spaces

## Storage layout

Uploads are placed under `apps/api/storage/<2-char-shard>/<nanoid><ext>`. The DB `File.storageKey` is the relative path, prefixed with which backend wrote it (`local:...` or `s3:...` — see below). Deleting a DB record unlinks the blob (`apps/api/src/storage/`).

Two interchangeable backends:

- **`local`** (default) — files live under `STORAGE_DIR` on the server's own disk.
- **`s3`** — files are pushed to an S3-compatible bucket (Vultr Object Storage, AWS S3, R2, ...). `STORAGE_DIR` is still used as local scratch space either way: chunked-upload assembly, ffmpeg/libreoffice temp files, and (for the S3 driver) a working copy when a tool needs a real file path.

Which one **new uploads** go to is switched live from **Admin → Server → Storage backend** — no restart needed. `S3_*` credentials (`apps/api/.env.example`) still have to be set for the S3 option to be selectable there; the panel only lets you flip between backends that are actually configured. Switching never touches files that already exist: every stored key carries its own backend as a prefix, so a file written under `local` keeps loading from local disk even after an admin switches new uploads to `s3`, and vice versa. There's no bulk-migration step — moving old files to the new backend, if you want that, is a manual copy.

### Growing local storage: Vultr Block Storage

If you're staying on `STORAGE_DRIVER=local` and the boot disk is filling up, attach a [Vultr Block Storage](https://my.vultr.com/blockstorage/) volume and point `STORAGE_DIR` at its mount — no code change needed, `STORAGE_DIR` already just points at a directory.

```bash
# 1. Create the volume in the Vultr control panel (Block Storage → Add),
#    same region as the server, then attach it to the instance. It shows
#    up as a new block device — confirm the name:
lsblk

# 2. Format it (once — skip this on a volume that already has data):
sudo mkfs.ext4 /dev/vdb

# 3. Mount it:
sudo mkdir -p /mnt/darkdrive-storage
sudo mount /dev/vdb /mnt/darkdrive-storage

# 4. Persist the mount across reboots — add to /etc/fstab:
echo '/dev/vdb /mnt/darkdrive-storage ext4 defaults,nofail,discard 0 0' | sudo tee -a /etc/fstab

# 5. Point the API at it and restart:
#    STORAGE_DIR=/mnt/darkdrive-storage   (apps/api/.env)
```

If you're migrating an existing deployment (not a fresh volume), copy the current `STORAGE_DIR` contents over first (`rsync -a old-storage/ /mnt/darkdrive-storage/`) before switching the env var, so existing `File.storageKey` paths keep resolving.
