/**
 * Shared host utilities: atomic file writes and safe remote URL validation.
 */
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'

/**
 * Write UTF-8 text atomically using a unique sibling temporary file.
 * Retries transient Windows rename EPERM/EBUSY contention and cleans up the temp file on failure.
 */
export async function writeFileAtomic(filePath, content, options = 'utf8') {
  await mkdir(path.dirname(filePath), { recursive: true })
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const tmp = `${filePath}.${suffix}.tmp`
  try {
    await writeFile(tmp, content, options)
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, filePath)
        break
      } catch (err) {
        if ((err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 5) {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export async function writeJsonAtomic(filePath, value, { pretty = false, mode } = {}) {
  const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
  const opts = mode !== undefined ? { encoding: 'utf8', mode } : 'utf8'
  await writeFileAtomic(filePath, text, opts)
}

/** True if an IPv4/IPv6 literal or hostname points to loopback, link-local, or private space. */
export function isPrivateHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  const ipVer = isIP(h)
  if (ipVer === 4) {
    const parts = h.split('.').map(Number)
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    return false
  }
  if (ipVer === 6) {
    if (h === '::' || h === '::1') return true
    if (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true
    const v4Dotted = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
    if (v4Dotted) return isPrivateHost(v4Dotted[1])
    // Node's URL parser normalizes ::ffff:127.0.0.1 into ::ffff:7f00:1
    const v4Hex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
    if (v4Hex) {
      const hi = parseInt(v4Hex[1], 16)
      const lo = parseInt(v4Hex[2], 16)
      return isPrivateHost(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
    }
    return false
  }
  // Numeric / shorthand IPv4 tricks (e.g. http://2130706433 or http://0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true
  return false
}

/** Validate an external HTTP(S) URL and reject private/loopback targets (SSRF guard). */
export function assertSafeHttpUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw new Error('Invalid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS URLs are supported')
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('Private or local network URLs are not allowed')
  }
  return parsed.toString()
}
