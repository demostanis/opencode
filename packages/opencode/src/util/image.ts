import { createHash } from "node:crypto"

const formats = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])
const limit = 50 * 1024 * 1024
const options = { maxPixels: 32_000_000, threads: 1, applyColorProfile: false, gainMap: false }
const cache = new Map<string, string | undefined>()

export function supported(mime: string) {
  return formats.has(mime)
}

// Return a diagnostic, not the bytes: the same attachment may be replayed on every turn.
export async function imageError(mime: string | undefined, input: string | URL | ArrayBuffer | Uint8Array) {
  if (mime && !supported(mime)) return `Unsupported image type: ${mime}.`
  const data = input instanceof URL ? input.href : input
  const header = typeof data === "string" && data.startsWith("data:") ? /^data:([^;,]+);base64,/i.exec(data) : undefined
  if (header === null || (header && mime && header[1] !== mime)) return "Invalid image data URL."
  const raw = typeof data === "string" && header ? data.slice(header[0].length) : data
  if (typeof raw === "string" ? raw.length > Math.ceil(limit / 3) * 4 : raw.byteLength > limit)
    return "Image exceeds the local 50 MiB validation limit."
  if (
    typeof raw === "string" &&
    (!raw.length ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(raw) ||
      raw.length % 4 === 1 ||
      (raw.includes("=") && raw.length % 4 !== 0))
  )
    return "Invalid base64 image."
  const bytes =
    typeof raw === "string"
      ? Buffer.from(raw, "base64")
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  const declared = mime ?? header?.[1]
  const key = `${declared}:${createHash("sha256").update(bytes).digest("hex")}`
  if (cache.has(key)) return cache.get(key)
  const { Image, ImageType, Animation } = await import("imagescript")
  const error = await (async () => {
    const type = `image/${ImageType.getType(bytes)}`
    if (!supported(type) || (declared && type !== declared)) return "Image bytes do not match a supported image type."
    // Some decoders accept a partial file if the last scanline was already available.
    if (type === "image/png" && bytes.subarray(-12).toString("hex") !== "0000000049454e44ae426082")
      return "Incomplete PNG."
    if (type === "image/webp" && bytes.readUInt32LE(4) + 8 > bytes.length) return "Incomplete WebP."
    if (type === "image/jpeg" && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) < 2) return "Incomplete JPEG."
    if (type === "image/gif") {
      if (bytes.at(-1) !== 0x3b) return "Incomplete GIF."
      if ((await Animation.decode(bytes, options)).length !== 1) return "Animated GIFs are not supported."
    } else {
      await Image.decode(bytes, options)
    }
  })().catch(() => "Image could not be decoded within the local 32 megapixel limit.")
  if (cache.size >= 256) cache.delete(cache.keys().next().value!)
  cache.set(key, error)
  return error
}
