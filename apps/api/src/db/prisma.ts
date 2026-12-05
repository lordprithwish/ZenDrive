import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { env } from "../env.js"

// `tsx watch` restarts the process on every file change and a fresh
// PrismaClient opens its own Postgres pool each time, quickly exhausting
// `max_connections`. Cache the client on `globalThis` in development so
// reloads reuse the same pool.
const g = globalThis as unknown as { prisma?: PrismaClient }

export const prisma =
  g.prisma ??
  new PrismaClient({
    // Prisma 7 dropped the embedded Rust engine: the driver is now ours to pass in.
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
    log: env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  })

if (env.NODE_ENV !== "production") g.prisma = prisma

// Graceful shutdown: close the pool when the process is asked to exit so we
// don't leak connections on restart.
const shutdown = async () => {
  try {
    await prisma.$disconnect()
  } catch {
    // ignore
  }
}
// A signal listener replaces Node's default "exit on SIGTERM", so it must exit
// itself — without this every `pm2 restart` left the old process holding :4400.
// The 3s cap keeps a hung pool from blocking the exit.
const exitOnSignal = async () => {
  setTimeout(() => process.exit(0), 3000).unref()
  await shutdown()
  process.exit(0)
}
process.once("SIGINT", exitOnSignal)
process.once("SIGTERM", exitOnSignal)
process.once("beforeExit", shutdown)
