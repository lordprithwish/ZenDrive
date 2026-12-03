import type { Request, Response } from "express"
import { storage } from "../storage/index.js"
import { allowFrameEmbedding } from "./embed.js"

type StreamTarget = {
  name: string
  mimeType: string
  storageKey: string
}

type StreamOptions = {
  disposition: "inline" | "attachment"
  // Override the on-the-wire content type (e.g. converted subtitles).
  contentType?: string
}

// Streams a stored file to the client with full HTTP Range support. Honoring
// `Range` is what lets the browser seek/scrub a <video> without downloading the
// whole file first — a plain pipe() advertises no `Accept-Ranges`, so players
// fall back to a single non-seekable stream.
export async function streamStoredFile(
  req: Request,
  res: Response,
  file: StreamTarget,
  opts: StreamOptions
): Promise<void> {
  const info = await storage.stat(file.storageKey)
  if (!info) {
    res.status(410).json({ error: "gone" })
    return
  }
  const total = info.size

  const { type, disposition } = safeServing(opts.contentType ?? file.mimeType, opts.disposition)
  if (disposition === "inline") allowFrameEmbedding(res)
  // User bytes on the API's origin, which holds the session cookie: a
  // sandboxed document gets an opaque origin and runs no script, so even a
  // type that slips through can't act as the signed-in user. PDF is left out
  // only because Chrome refuses to open its viewer in a sandboxed document.
  if (type !== "application/pdf") {
    const csp = res.getHeader("Content-Security-Policy")
    res.setHeader("Content-Security-Policy", `${typeof csp === "string" ? `${csp}; ` : ""}sandbox`)
  }
  res.setHeader("Accept-Ranges", "bytes")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Content-Type", type)
  res.setHeader(
    "Content-Disposition",
    `${disposition}; filename="${encodeURIComponent(file.name)}"`
  )

  const rangeHeader = Array.isArray(req.headers.range)
    ? req.headers.range[0]
    : req.headers.range

  if (rangeHeader) {
    const parsed = parseRange(rangeHeader, total)
    if (!parsed) {
      res.status(416)
      res.setHeader("Content-Range", `bytes */${total}`)
      res.end()
      return
    }
    const { start, end } = parsed
    res.status(206)
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`)
    res.setHeader("Content-Length", end - start + 1)
    if (req.method === "HEAD") {
      res.end()
      return
    }
    await pipeRange(res, file.storageKey, start, end)
    return
  }

  res.setHeader("Content-Length", total)
  if (req.method === "HEAD") {
    res.end()
    return
  }
  await pipeRange(res, file.storageKey)
}

// The stored mimeType is whatever the uploader's client claimed, so it can't
// decide how a browser treats the bytes. Media and PDF keep their type (the
// players and viewer need it); anything textual is shown as plain text, never
// rendered (HTML, JS, XML...); the rest only ever downloads.
const MEDIA = /^(image|video|audio)\/[\w.+-]+$/
// Office types stay too: the Google/Microsoft preview viewers fetch these URLs
// and no browser renders them as a page.
const OFFICE = /^application\/(vnd\.openxmlformats-officedocument\.[\w.]+|msword|vnd\.ms-(excel|powerpoint))$/
const TEXTUAL = /^(text\/|application\/(json|javascript|xml|x-sh|x-yaml|yaml|toml|x-sql|x-httpd-php)$)/
export function safeServing(
  mimeType: string,
  disposition: "inline" | "attachment"
): { type: string; disposition: "inline" | "attachment" } {
  const m = mimeType.split(";")[0].trim().toLowerCase()
  if (m === "text/vtt" || m === "application/pdf" || MEDIA.test(m) || OFFICE.test(m)) return { type: m, disposition }
  if (TEXTUAL.test(m)) return { type: "text/plain; charset=utf-8", disposition }
  return { type: "application/octet-stream", disposition: "attachment" }
}

// Parses a single-range `bytes=start-end` header against a known total size.
// Supports open-ended (`bytes=500-`) and suffix (`bytes=-500`) forms. Returns
// null for syntactically invalid or unsatisfiable ranges. Multi-range requests
// are intentionally collapsed to the first range — sufficient for media seeking.
function parseRange(
  header: string,
  total: number
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)/.exec(header.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === "" && rawEnd === "") return null
  if (total === 0) return null

  let start: number
  let end: number
  if (rawStart === "") {
    // Suffix: last N bytes.
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(total - suffix, 0)
    end = total - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === "" ? total - 1 : Number(rawEnd)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start > end || start < 0 || start >= total) return null
  end = Math.min(end, total - 1)
  return { start, end }
}

async function pipeRange(res: Response, storageKey: string, start?: number, end?: number) {
  const result = await storage.readStream(
    storageKey,
    start === undefined ? undefined : { start, end: end! }
  )
  if (!result) {
    if (!res.headersSent) res.status(410).json({ error: "gone" })
    return
  }
  const { stream } = result
  stream.on("error", () => {
    if (!res.headersSent) res.status(500)
    res.destroy()
  })
  res.on("close", () => stream.destroy())
  stream.pipe(res)
}
