import type { Server as HttpServer } from "node:http"
import { Server } from "socket.io"
import { prisma } from "../db/prisma.js"
import { env } from "../env.js"
import { sessionMiddleware } from "../auth/session.js"
import { passport } from "../auth/passport.js"
import { bearerAuth } from "../auth/deviceToken.js"
import { DESKTOP_ORIGIN } from "../lib/origins.js"
import type { Request, Response, NextFunction } from "express"

const SOCKET_ORIGINS = Array.from(
  new Set(
    [env.WEB_URL, DESKTOP_ORIGIN, ...(env.ALLOWED_ORIGINS?.split(",") ?? [])]
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean)
  )
)
console.log("[socket] allowed origins:", SOCKET_ORIGINS)

let io: Server | null = null

// Lets route handlers (outside the socket module) push events to a
// specific user without threading the io instance through every router.
export function getIO(): Server | null {
  return io
}

export function initSocket(httpServer: HttpServer) {
  io = new Server(httpServer, {
    // Replays events (e.g. "import:done") a client missed during a short
    // disconnect — otherwise its import toaster would spin forever.
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000 },
    // Function-style origin so we can log rejections and normalize away
    // trailing slashes — same logic as the Express CORS middleware.
    cors: {
      credentials: true,
      methods: ["GET", "POST"],
      origin(origin, cb) {
        if (!origin) return cb(null, true)
        const normalized = origin.replace(/\/+$/, "")
        if (SOCKET_ORIGINS.includes(normalized)) return cb(null, normalized)
        console.warn("[socket cors] rejected origin:", origin)
        return cb(new Error(`origin_not_allowed:${origin}`))
      },
    },
  })

  // share express session with socket.io
  const wrap = (mw: any) => (socket: any, next: any) =>
    mw(socket.request as Request, {} as Response, next as NextFunction)
  io.use(wrap(sessionMiddleware))
  io.use(wrap(passport.initialize()))
  io.use(wrap(passport.session()))
  // The desktop app's drive window signs in with a device token, not a cookie.
  io.use(wrap(bearerAuth))

  io.use((socket, next) => {
    const req: any = socket.request
    if (!req.user) return next(new Error("unauthorized"))
    ;(socket.data as any).userId = req.user.id
    ;(socket.data as any).tempSession = req.user.tempSession
    next()
  })

  io.on("connection", (socket) => {
    const userId: string = (socket.data as any).userId

    // Personal room for server-initiated pushes (notifications) that don't
    // belong to any space.
    socket.join(`user:${userId}`)

    // A socket never re-authenticates, so a temp session's socket has to be
    // ended with it: revoking disconnects this room (routes/tempSessions.ts),
    // expiry is the timer.
    const temp: Express.User["tempSession"] = (socket.data as any).tempSession
    if (temp) {
      socket.join(`temp:${temp.id}`)
      const timer = setTimeout(
        () => socket.disconnect(true),
        new Date(temp.expiresAt).getTime() - Date.now()
      )
      socket.on("disconnect", () => clearTimeout(timer))
    }

    socket.on("space:join", async (spaceId: unknown, ack?: (ok: boolean) => void) => {
      // A socket handler's rejection isn't caught by anything — a non-string
      // id reaching Prisma would take the whole process down.
      if (typeof spaceId !== "string") return ack?.(false)
      const member = await prisma.spaceMember
        .findUnique({ where: { spaceId_userId: { spaceId, userId } } })
        .catch(() => null)
      if (!member) return ack?.(false)
      socket.join(`space:${spaceId}`)
      socket.to(`space:${spaceId}`).emit("presence:join", { userId })
      ack?.(true)
    })

    socket.on("space:leave", (spaceId: string) => {
      socket.leave(`space:${spaceId}`)
      socket.to(`space:${spaceId}`).emit("presence:leave", { userId })
    })

    // cursor / selection broadcast for collaborative space (generic payload)
    // Only into a room this socket joined (space:join checked membership):
    // socket.to() itself reaches any room, joined or not.
    const inSpace = (spaceId: unknown) => typeof spaceId === "string" && socket.rooms.has(`space:${spaceId}`)

    socket.on("space:cursor", ({ spaceId, payload }: { spaceId: string; payload: any } = {} as any) => {
      if (!inSpace(spaceId)) return
      socket.to(`space:${spaceId}`).emit("space:cursor", { userId, payload })
    })

    // broadcast filesystem changes (after REST mutation, client emits)
    socket.on("space:fs", ({ spaceId, event }: { spaceId: string; event: any } = {} as any) => {
      if (!inSpace(spaceId)) return
      socket.to(`space:${spaceId}`).emit("space:fs", { userId, event })
    })

    socket.on("disconnecting", () => {
      for (const room of socket.rooms) {
        if (room.startsWith("space:"))
          socket.to(room).emit("presence:leave", { userId })
      }
    })
  })

  return io
}
