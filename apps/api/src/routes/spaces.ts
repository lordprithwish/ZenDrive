import { Router } from "express"
import { z } from "zod"
import fs from "node:fs"
import path from "node:path"
import multer from "multer"
import { nanoid } from "nanoid"
import type { MemberCan as MemberCanSetting, SpaceRole } from "@prisma/client"
import mime from "mime-types"
import { prisma } from "../db/prisma.js"
import { redis } from "../db/redis.js"
import { currentUser, denyTempSession, requireAuth } from "../middleware/auth.js"
import { notify } from "../lib/notify.js"
import { spaceCan, visibleTo } from "../lib/access.js"
import { storage, newStorageKey, newScratchPath, SCRATCH_ROOT } from "../storage/index.js"

export const spacesRouter = Router()
spacesRouter.use(requireAuth)

// Logo uploads are small — 2 MB is plenty for an avatar / square logo.
const logoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const tmp = path.join(SCRATCH_ROOT, ".tmp")
      fs.mkdirSync(tmp, { recursive: true })
      cb(null, tmp)
    },
    filename: (_req, file, cb) =>
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}-${file.originalname}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true)
    else cb(new Error("only_images_allowed"))
  },
})

// A space has one implicit "admin" — the creator (Space.ownerId). Everyone
// else is either a VIEWER (read-only) or an EDITOR (read + write). There is
// no separate ADMIN member role.
const MemberRole = z.enum(["VIEWER", "EDITOR"])
// What a member may do is the two settings a shared synced folder's members
// have too (lib/access.ts): adding and changing, and deleting, each NO, ASK
// or YES. The roles are the coarse way to say it, and still how joining, an
// invite link and "ask to upload" do: a viewer is NO to both, an editor YES.
const MemberCan = z.enum(["NO", "ASK", "YES"])
const MemberSettings = { role: MemberRole.optional(), canUpload: MemberCan.optional(), canDelete: MemberCan.optional() }

// What to store for a request that names a role, the settings, or both (the
// settings win). A setting neither names is left as it is; `role` follows
// canUpload, so a member who may add, even by asking, counts as an editor.
function memberData(b: { role?: "VIEWER" | "EDITOR"; canUpload?: "NO" | "ASK" | "YES"; canDelete?: "NO" | "ASK" | "YES" }) {
  const fromRole = b.role && (b.role === "VIEWER" ? "NO" : "YES")
  const canUpload = b.canUpload ?? fromRole
  const canDelete = b.canDelete ?? fromRole
  return {
    canUpload,
    canDelete,
    ...(canUpload && { role: canUpload === "NO" ? ("VIEWER" as const) : ("EDITOR" as const) }),
  }
}

// Settings/membership actions (rename, delete, invites, roster) are
// owner-only — except system admins, who get the same override here as
// they get for moderation elsewhere (recycle bin, user accounts).
function canManageSpace(space: { ownerId: string }, user: { id: string; role: string }) {
  return space.ownerId === user.id || user.role === "ADMIN"
}

// Owners aren't stored in SpaceMember — they're identified by Space.ownerId.
// For the UI we synthesize a member row at response time so the list renders
// cleanly.
function projectMembers(
  space: {
    ownerId: string
    members: {
      userId: string
      role: SpaceRole
      canUpload: MemberCanSetting | null
      canDelete: MemberCanSetting | null
      editorRequestedAt: Date | null
      user: {
        name: string
        email: string
        avatarUrl: string | null
      }
    }[]
    owner?: { name: string; email: string; avatarUrl: string | null } | null
  }
) {
  const members = space.members
    .filter((m) => m.userId !== space.ownerId)
    .map((m) => ({
      userId: m.userId,
      // Any stale ADMIN rows are surfaced as EDITOR — the data model no
      // longer supports a separate admin role.
      role: m.role === "ADMIN" ? "EDITOR" : (m.role as "VIEWER" | "EDITOR"),
      canUpload: spaceCan(m).upload,
      canDelete: spaceCan(m).delete,
      name: m.user.name,
      email: m.user.email,
      avatarUrl: m.user.avatarUrl,
      editorRequestedAt: m.editorRequestedAt,
    }))
  if (space.owner) {
    members.unshift({
      userId: space.ownerId,
      role: "EDITOR",
      canUpload: "YES",
      canDelete: "YES",
      name: space.owner.name,
      email: space.owner.email,
      avatarUrl: space.owner.avatarUrl,
      editorRequestedAt: null,
    })
  }
  return members
}

// The current viewer's own pin state for a space — Space.pinned for the
// owner (who has no SpaceMember row), otherwise their own membership's flag.
function viewerPinned(
  space: { ownerId: string; pinned: boolean; members: { userId: string; pinned: boolean }[] },
  userId: string
) {
  if (space.ownerId === userId) return space.pinned
  return space.members.find((m) => m.userId === userId)?.pinned ?? false
}

spacesRouter.get("/", async (req, res) => {
  const user = currentUser(req)
  const spaces = await prisma.space.findMany({
    where: {
      OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }],
    },
    include: {
      owner: true,
      members: { include: { user: true } },
    },
    orderBy: { createdAt: "desc" },
  })
  res.json({
    spaces: spaces.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      logoKey: s.logoKey,
      icon: s.icon,
      rootFolderId: s.rootFolderId,
      ownerId: s.ownerId,
      isPublic: s.isPublic,
      createdAt: s.createdAt,
      members: projectMembers(s),
      pinned: viewerPinned(s, user.id),
    })),
  })
})

// Discover public spaces the user isn't already in. Surfaced in the sidebar
// under a "Public" section so authenticated users can browse them.
spacesRouter.get("/public", async (req, res) => {
  const user = currentUser(req)
  const spaces = await prisma.space.findMany({
    where: {
      isPublic: true,
      ownerId: { not: user.id },
      members: { none: { userId: user.id } },
    },
    include: { owner: true },
    orderBy: { createdAt: "desc" },
  })
  res.json({
    spaces: spaces.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      logoKey: s.logoKey,
      icon: s.icon,
      rootFolderId: s.rootFolderId,
      ownerId: s.ownerId,
      isPublic: s.isPublic,
      createdAt: s.createdAt,
      ownerName: s.owner?.name ?? null,
    })),
  })
})

// Space "home" — everything needed to render the overview page: the space
// itself, its member roster, aggregate stats, and the most recently added
// content. Readable by owners, members, and (for public spaces) any
// authenticated user — same visibility rule the drive listing enforces.
spacesRouter.get("/:id/overview", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({
    where: { id: req.params.id },
    include: { owner: true, members: { include: { user: true } } },
  })
  if (!space) return res.status(404).json({ error: "not_found" })
  const isOwner = space.ownerId === user.id
  const isMember = space.members.some((m) => m.userId === user.id)
  // System admins can view any space, same read-only bypass as folders/files.
  if (!isOwner && !isMember && !space.isPublic && user.role !== "ADMIN")
    return res.status(403).json({ error: "forbidden" })

  // Folders that belong to the space (root included — filtered out of the
  // count below). Used both for the folder count and to find shortcuts that
  // surface files into the space.
  const spaceFolders = await prisma.folder.findMany({
    where: { spaceId: space.id, isTrashed: false, isHidden: false },
    select: { id: true, updatedAt: true },
  })
  const folderIds = spaceFolders.map((f) => f.id)

  // Content in a space arrives two ways: files whose home is the space
  // (spaceId set, e.g. a folder moved in) and files surfaced via a shortcut
  // into one of the space's folders (the common case — see FileShortcut).
  // Union them, deduped by file id, so a file that is both counts once.
  const [directFiles, shortcuts] = await Promise.all([
    prisma.file.findMany({
      where: { spaceId: space.id, isTrashed: false, isHidden: false },
      orderBy: { createdAt: "desc" },
    }),
    folderIds.length
      ? prisma.fileShortcut.findMany({
          where: {
            folderId: { in: folderIds },
            // Not a link another member added that the owner hasn't agreed to.
            ...(isOwner ? {} : visibleTo(user.id)),
            file: { isTrashed: false, isHidden: false },
          },
          include: { file: true },
        })
      : Promise.resolve([]),
  ])

  const byId = new Map<string, { rec: (typeof directFiles)[number]; shortcutId?: string }>()
  for (const f of directFiles) byId.set(f.id, { rec: f })
  for (const s of shortcuts) {
    if (!byId.has(s.file.id)) byId.set(s.file.id, { rec: s.file, shortcutId: s.id })
  }

  const files = Array.from(byId.values()).map(({ rec, shortcutId }) => ({
    ...rec,
    size: Number(rec.size),
    ...(shortcutId ? { isShortcut: true as const, shortcutId } : {}),
  }))
  files.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  const folderCount = folderIds.filter((id) => id !== space.rootFolderId).length

  // Last activity = the newest touch across the space's files and folders,
  // never earlier than the space's own creation.
  let lastActivityMs = space.createdAt.getTime()
  for (const f of files)
    lastActivityMs = Math.max(lastActivityMs, f.updatedAt.getTime(), f.createdAt.getTime())
  for (const f of spaceFolders)
    lastActivityMs = Math.max(lastActivityMs, f.updatedAt.getTime())

  // Anyone signed in can open a public space; its members' email addresses
  // are for the people in it, not for every passer-by.
  const insider = isOwner || isMember || user.role === "ADMIN"
  const members = projectMembers(space).map((m) => (insider ? m : { ...m, email: "" }))
  res.json({
    space: {
      id: space.id,
      name: space.name,
      color: space.color,
      logoKey: space.logoKey,
      icon: space.icon,
      rootFolderId: space.rootFolderId,
      ownerId: space.ownerId,
      isPublic: space.isPublic,
      createdAt: space.createdAt,
      members,
      pinned: viewerPinned(space, user.id),
    },
    stats: {
      fileCount: files.length,
      folderCount,
      totalBytes,
      memberCount: members.length,
      lastActivityAt: new Date(lastActivityMs).toISOString(),
    },
    recentFiles: files.slice(0, 12),
  })
})

// Upload (or replace) a space logo image. Returns a storage key the client
// can hand back via PATCH or POST to persist it on the space.
spacesRouter.post("/logo", logoUpload.single("logo"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "no_file" })
  const key = newStorageKey(req.file.originalname)
  await storage.putFile(key, req.file.path)
  await redis.set(`${LOGO_GRANT}${key}`, currentUser(req).id, "EX", 24 * 60 * 60)
  res.status(201).json({ logoKey: key })
})

// A logoKey is a raw storage key, and the space routes read (GET /:id/logo)
// and delete (on replace) whatever key a space holds. So a space may only take
// a key this same user just got back from POST /logo — never one lifted from
// a file listing. Single use: claiming it drops the grant.
const LOGO_GRANT = "dd:logo:"
async function claimLogo(userId: string, key: string): Promise<boolean> {
  const [[, owner]] = await redis.multi().get(`${LOGO_GRANT}${key}`).del(`${LOGO_GRANT}${key}`).exec()
  return owner === userId
}

// Serve a space logo. Public so it can render on share pages / public-space
// sidebars even before the viewer is a member.
spacesRouter.get("/:id/logo", async (req, res) => {
  const s = await prisma.space.findUnique({
    where: { id: req.params.id },
    select: { logoKey: true },
  })
  if (!s?.logoKey) return res.status(404).json({ error: "no_logo" })
  const result = await storage.readStream(s.logoKey)
  if (!result) return res.status(410).json({ error: "gone" })
  // Logos rarely change (rewrites get a new key) — let the browser cache them.
  res.setHeader("Cache-Control", "public, max-age=86400")
  // The upload filter only trusts the client's mimetype, so the bytes may not
  // be an image: type from the key's extension, images only, and sandboxed.
  const type = mime.lookup(s.logoKey)
  res.setHeader("Content-Type", type && type.startsWith("image/") ? type : "application/octet-stream")
  res.setHeader("Content-Security-Policy", "sandbox")
  result.stream.pipe(res)
})

// Owner-only: update space attributes.
spacesRouter.patch("/:id", async (req, res) => {
  const user = currentUser(req)
  const body = z
    .object({
      name: z.string().min(1).max(120).optional(),
      color: z.string().max(32).nullable().optional(),
      logoKey: z.string().max(255).nullable().optional(),
      icon: z.string().max(64).nullable().optional(),
      isPublic: z.boolean().optional(),
    })
    .parse(req.body)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user))
    return res.status(403).json({ error: "forbidden" })
  if (body.logoKey && body.logoKey !== space.logoKey && !(await claimLogo(user.id, body.logoKey)))
    return res.status(400).json({ error: "invalid_logo" })
  const updated = await prisma.space.update({
    where: { id: space.id },
    data: body,
  })
  // If the logo was replaced or cleared, best-effort delete the old blob so
  // storage doesn't accumulate orphans.
  if (
    body.logoKey !== undefined &&
    space.logoKey &&
    space.logoKey !== updated.logoKey
  ) {
    try {
      await storage.remove(space.logoKey)
    } catch {}
  }
  res.json(updated)
})

spacesRouter.post("/", async (req, res) => {
  const user = currentUser(req)
  const body = z
    .object({
      name: z.string().min(1).max(120),
      color: z.string().max(32).nullable().optional(),
      logoKey: z.string().max(255).nullable().optional(),
      icon: z.string().max(64).nullable().optional(),
    })
    .parse(req.body)
  if (body.logoKey && !(await claimLogo(user.id, body.logoKey)))
    return res.status(400).json({ error: "invalid_logo" })
  const space = await prisma.$transaction(async (tx) => {
    const root = await tx.folder.create({ data: { name: body.name, ownerId: user.id } })
    const s = await tx.space.create({
      data: {
        name: body.name,
        color: body.color ?? null,
        logoKey: body.logoKey ?? null,
        icon: body.icon ?? null,
        ownerId: user.id,
        rootFolderId: root.id,
        // A space you just created should show up where you'd look for it —
        // in the sidebar — without an extra pin step.
        pinned: true,
      },
    })
    await tx.folder.update({ where: { id: root.id }, data: { spaceId: s.id } })
    return s
  })
  res.status(201).json(space)
})

// Self-service join for public spaces — anyone can already read a public
// space's contents, but joining creates a real membership so it shows up in
// the joiner's own space list and (once pinned) their sidebar.
spacesRouter.post("/:id/join", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!space.isPublic) return res.status(403).json({ error: "not_public" })
  if (space.ownerId === user.id)
    return res.status(400).json({ error: "already_owner" })
  const member = await prisma.spaceMember.upsert({
    where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
    update: {},
    create: { spaceId: space.id, userId: user.id, role: "VIEWER" },
  })
  res.status(201).json(member)
})

// Self-service leave — removes the caller's own membership. Owners can't
// leave their own space (they'd delete it instead).
spacesRouter.post("/:id/leave", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (space.ownerId === user.id)
    return res.status(400).json({ error: "owner_cannot_leave" })
  await prisma.spaceMember.deleteMany({
    where: { spaceId: space.id, userId: user.id },
  })
  res.json({ ok: true })
})

// Self-service sidebar pin toggle. Only pinned spaces show in the sidebar —
// for the owner that's Space.pinned (they have no SpaceMember row); for a
// joined member it's their own membership row.
spacesRouter.patch("/:id/pin", async (req, res) => {
  const user = currentUser(req)
  const { pinned } = z.object({ pinned: z.boolean() }).parse(req.body)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (space.ownerId === user.id) {
    const updated = await prisma.space.update({
      where: { id: space.id },
      data: { pinned },
    })
    return res.json(updated)
  }
  const member = await prisma.spaceMember
    .update({
      where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
      data: { pinned },
    })
    .catch(() => null)
  if (!member) return res.status(404).json({ error: "not_a_member" })
  res.json(member)
})

// Self-service — a VIEWER asks the owner to be promoted to EDITOR (upload
// rights). Notifies the owner; see approve/deny-editor below for the
// owner's side.
spacesRouter.post("/:id/request-editor", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (space.ownerId === user.id) return res.status(400).json({ error: "already_owner" })
  const member = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
  })
  if (!member) return res.status(403).json({ error: "not_a_member" })
  if (member.role === "EDITOR") return res.status(400).json({ error: "already_editor" })
  const updated = await prisma.spaceMember.update({
    where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
    data: { editorRequestedAt: new Date() },
  })
  void notify(space.ownerId, {
    type: "space_access_requested",
    title: `${user.name} requested upload access to "${space.name}"`,
    link: `/spaces/${space.id}`,
  })
  res.json(updated)
})

spacesRouter.post("/:id/members", async (req, res) => {
  const user = currentUser(req)
  const { email, ...settings } = z.object({ email: z.string().email(), ...MemberSettings }).parse(req.body)
  // Named neither way, a new member is an editor, as before.
  const data = memberData(settings.role || settings.canUpload ? settings : { ...settings, role: "EDITOR" })
  const role = data.role!
  const space = await prisma.space.findUnique({
    where: { id: req.params.id },
  })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user))
    return res.status(403).json({ error: "forbidden" })
  const target = await prisma.user.findUnique({ where: { email } })
  if (!target) return res.status(404).json({ error: "user_not_found" })
  if (target.id === space.ownerId)
    return res.status(400).json({ error: "cannot_invite_owner" })
  const existing = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: space.id, userId: target.id } },
  })
  const member = await prisma.spaceMember.upsert({
    where: { spaceId_userId: { spaceId: space.id, userId: target.id } },
    update: data,
    create: { spaceId: space.id, userId: target.id, ...data },
  })
  if (!existing) {
    void notify(target.id, {
      type: "space_invite",
      title: `${user.name} added you to "${space.name}"`,
      body: `Role: ${role}`,
      link: `/drive/${space.rootFolderId}`,
    })
  } else if (existing.role !== role) {
    void notify(target.id, {
      type: "space_role_changed",
      title: `Your role in "${space.name}" changed to ${role}`,
      link: `/drive/${space.rootFolderId}`,
    })
  }
  res.status(201).json(member)
})

spacesRouter.patch("/:id/members/:userId", async (req, res) => {
  const user = currentUser(req)
  const data = memberData(z.object(MemberSettings).parse(req.body))
  const space = await prisma.space.findUnique({
    where: { id: req.params.id },
  })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user))
    return res.status(403).json({ error: "forbidden" })
  if (req.params.userId === space.ownerId)
    return res.status(400).json({ error: "cannot_modify_owner" })
  const had = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: space.id, userId: req.params.userId } },
  })
  if (!had) return res.status(404).json({ error: "not_found" })
  const m = await prisma.spaceMember.update({
    where: { id: had.id },
    // Any change of what they may do (including approving an upload-access
    // request via the dedicated button, which just calls this same endpoint)
    // resolves a pending request, so it's always safe to clear it here.
    data: { ...data, editorRequestedAt: null },
  })
  void notify(req.params.userId, {
    type: "space_role_changed",
    title:
      spaceCan(had).upload === "NO" && spaceCan(m).upload !== "NO"
        ? `You can now upload to "${space.name}"`
        : `What you can do in "${space.name}" changed`,
    link: `/drive/${space.rootFolderId}`,
  })
  res.json(m)
})

// Deny a pending upload-access request (owner-only) — clears the flag
// without changing the member's role. Approving is just the role-PATCH
// above with role: "EDITOR", which also clears it.
spacesRouter.post("/:id/members/:userId/deny-editor", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  const m = await prisma.spaceMember
    .update({
      where: { spaceId_userId: { spaceId: space.id, userId: req.params.userId } },
      data: { editorRequestedAt: null },
    })
    .catch(() => null)
  if (!m) return res.status(404).json({ error: "not_found" })
  void notify(req.params.userId, {
    type: "space_access_denied",
    title: `Your upload request for "${space.name}" was denied`,
  })
  res.json(m)
})

spacesRouter.delete("/:id/members/:userId", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({
    where: { id: req.params.id },
  })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user))
    return res.status(403).json({ error: "forbidden" })
  if (req.params.userId === space.ownerId)
    return res.status(400).json({ error: "cannot_remove_owner" })
  await prisma.spaceMember.delete({
    where: { spaceId_userId: { spaceId: space.id, userId: req.params.userId } },
  })
  void notify(req.params.userId, {
    type: "space_removed",
    title: `You were removed from "${space.name}"`,
  })
  res.json({ ok: true })
})

// What waits on the owner: links that members who have to ask have added to
// the space, or want removed (FileShortcut.pending), and files of the space
// itself they want binned (File.pending). The same asking as in a shared
// synced folder (routes/sync.ts), over what a space is made of.
async function requestsIn(spaceId: string) {
  const [links, files] = await Promise.all([
    prisma.fileShortcut.findMany({
      where: { pending: { not: null }, folder: { spaceId }, file: { isTrashed: false } },
      select: { id: true, pending: true, pendingById: true, file: { select: { name: true, size: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.file.findMany({
      where: { pending: { not: null }, spaceId, isTrashed: false },
      select: { id: true, name: true, size: true, pending: true, pendingById: true },
      orderBy: { updatedAt: "asc" },
    }),
  ])
  const rows = [
    ...links.map((l) => ({ ...l, ...l.file, link: true })),
    ...files.map((f) => ({ ...f, link: false })),
  ]
  const askers = await prisma.user.findMany({
    where: { id: { in: rows.flatMap((r) => r.pendingById ?? []) } },
    select: { id: true, name: true },
  })
  const names = new Map(askers.map((u) => [u.id, u.name]))
  return rows.map((r) => ({
    id: r.id,
    link: r.link,
    path: r.name,
    size: Number(r.size),
    kind: r.pending as "upload" | "delete",
    byId: r.pendingById,
    by: names.get(r.pendingById ?? "") ?? "Someone",
  }))
}

spacesRouter.get("/:id/requests", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  res.json({ requests: await requestsIn(space.id) })
})

// The owner's answer to some of them. An added link is shown to everyone on
// yes and dropped on no (the file stays where it is, in its uploader's
// drive). On yes to a removal the link goes, or the space's own file is
// binned; on no it stays as it was.
spacesRouter.post("/:id/requests", async (req, res) => {
  const user = currentUser(req)
  const body = z
    .object({ ids: z.array(z.string()).min(1).max(1000), approve: z.boolean() })
    .safeParse(req.body)
  if (!body.success) return res.status(400).json({ error: "invalid" })
  const { approve } = body.data
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  // Through the same listing, so an id is only ever one waiting in this space.
  const ids = new Set(body.data.ids)
  const rows = (await requestsIn(space.id)).filter((r) => ids.has(r.id))
  const of = (link: boolean, gone: boolean) =>
    rows.filter((r) => r.link === link && ((r.kind === "upload") !== approve) === gone).map((r) => r.id)
  const settled = { pending: null, pendingById: null }
  await prisma.$transaction([
    prisma.fileShortcut.deleteMany({ where: { id: { in: of(true, true) } } }),
    prisma.fileShortcut.updateMany({ where: { id: { in: of(true, false) } }, data: settled }),
    prisma.file.updateMany({ where: { id: { in: of(false, true) } }, data: { ...settled, isTrashed: true } }),
    prisma.file.updateMany({ where: { id: { in: of(false, false) } }, data: settled }),
  ])
  const askers = new Map<string, number>()
  for (const r of rows) if (r.byId) askers.set(r.byId, (askers.get(r.byId) ?? 0) + 1)
  for (const [to, n] of askers)
    void notify(to, {
      type: "space_role_changed",
      title: `${user.name} ${approve ? "agreed to" : "declined"} ${n} ${n === 1 ? "change" : "changes"} of yours in "${space.name}"`,
      link: `/spaces/${space.id}`,
    })
  res.json({ ok: true, count: rows.length })
})

// Create an invite link (owner-only). expiresAt/maxUses are both optional —
// omit either for "never expires" / "unlimited uses".
// Invite links always grant VIEWER — upload rights (EDITOR) can only be
// gained by request, approved by the owner. See /:id/request-editor below.
spacesRouter.post("/:id/invites", denyTempSession, async (req, res) => {
  const user = currentUser(req)
  const body = z
    .object({
      expiresAt: z.string().datetime().nullable().optional(),
      maxUses: z.number().int().positive().nullable().optional(),
    })
    .parse(req.body)
  const space = await prisma.space.findUnique({ where: { id: String(req.params.id) } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  const invite = await prisma.spaceInvite.create({
    data: {
      spaceId: space.id,
      token: nanoid(20),
      role: "VIEWER",
      createdById: user.id,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      maxUses: body.maxUses ?? null,
    },
  })
  res.status(201).json(invite)
})

// List invite links for a space (owner-only) — powers the management UI.
spacesRouter.get("/:id/invites", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  const invites = await prisma.spaceInvite.findMany({
    where: { spaceId: space.id },
    orderBy: { createdAt: "desc" },
  })
  res.json({ invites })
})

spacesRouter.delete("/:id/invites/:inviteId", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  await prisma.spaceInvite.deleteMany({
    where: { id: req.params.inviteId, spaceId: space.id },
  })
  res.json({ ok: true })
})

// Accept an invite link and join the space at the role it grants. Token is
// globally unique so this isn't nested under a space id — the client only
// has the link. Re-using an already-accepted link is a no-op (doesn't count
// twice against maxUses).
spacesRouter.post("/invites/:token/accept", async (req, res) => {
  const user = currentUser(req)
  const invite = await prisma.spaceInvite.findUnique({ where: { token: req.params.token } })
  if (!invite) return res.status(404).json({ error: "not_found" })
  if (invite.expiresAt && invite.expiresAt < new Date())
    return res.status(410).json({ error: "expired" })
  if (invite.maxUses != null && invite.useCount >= invite.maxUses)
    return res.status(410).json({ error: "exhausted" })
  const space = await prisma.space.findUnique({ where: { id: invite.spaceId } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (space.ownerId === user.id) return res.json({ spaceId: space.id })

  const existing = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
  })
  if (!existing) {
    // Take a use first, conditioned on one being left: checked-then-counted,
    // a burst of accepts all saw the same count and all got in.
    const { count } = await prisma.spaceInvite.updateMany({
      where: {
        id: invite.id,
        ...(invite.maxUses != null && { useCount: { lt: invite.maxUses } }),
      },
      data: { useCount: { increment: 1 } },
    })
    if (!count) return res.status(410).json({ error: "exhausted" })
    await prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId: space.id, userId: user.id } },
      update: {},
      create: { spaceId: space.id, userId: user.id, role: invite.role },
    })
  }
  res.json({ spaceId: space.id, spaceName: space.name })
})

spacesRouter.delete("/:id", async (req, res) => {
  const user = currentUser(req)
  const space = await prisma.space.findUnique({ where: { id: req.params.id } })
  if (!space) return res.status(404).json({ error: "not_found" })
  if (!canManageSpace(space, user)) return res.status(403).json({ error: "forbidden" })
  await prisma.space.delete({ where: { id: space.id } })
  res.json({ ok: true })
})
