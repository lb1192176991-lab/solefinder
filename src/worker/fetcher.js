import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { parseRobots, isAllowed, isHtmlLike } from './robots.js'

const privateHost = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i

export class BlockedError extends Error {}

export function isPrivateAddress(address) {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateAddress(mapped[1])
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  if (isIP(ip) === 6) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)
  return false
}

async function readCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > maxBytes) throw new Error('response too large')
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error('response too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createFetcher(options = {}) {
  const {
    agent = 'SoleFinderBot/0.1',
    delayMs = 2000,
    timeoutMs = 20000,
    maxBytes = 5 * 1024 * 1024,
    allowLocal = false,
    lookup = (host) => dnsLookup(host, { all: true }),
    respectRobots = true,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now()
  } = options

  const robotsByOrigin = new Map()
  const lastHit = new Map()

  function check(url) {
    if (!['https:', 'http:'].includes(url.protocol)) throw new BlockedError('only http and https are allowed')
    if (!allowLocal && url.protocol !== 'https:') throw new BlockedError('https is required')
    if (!allowLocal && privateHost.test(url.hostname)) throw new BlockedError('private hosts are not allowed')
  }

  async function resolveSafe(url) {
    if (allowLocal || isIP(url.hostname.replace(/^\[|\]$/g, ''))) return
    let addresses
    try {
      addresses = await lookup(url.hostname)
    } catch {
      throw new BlockedError('hostname did not resolve')
    }
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
      throw new BlockedError('hostname resolves to a private address')
    }
  }

  async function raw(url) {
    await resolveSafe(url)
    const res = await fetchImpl(url, {
      redirect: 'manual',
      headers: { 'User-Agent': agent, Accept: 'text/html,application/xhtml+xml,text/plain,*/*;q=0.5' },
      signal: AbortSignal.timeout(timeoutMs)
    })
    return res
  }

  async function wait(host, extra = 0) {
    const gap = Math.max(delayMs, extra * 1000)
    const last = lastHit.get(host)
    if (last !== undefined) {
      const remaining = last + gap - now()
      if (remaining > 0) await sleep(remaining)
    }
    lastHit.set(host, now())
  }

  async function robotsFor(url) {
    const key = url.origin
    if (robotsByOrigin.has(key)) return robotsByOrigin.get(key)
    await wait(url.host)
    let robots
    try {
      const res = await raw(new URL('/robots.txt', url.origin))
      if (res.status >= 200 && res.status < 300) {
        const text = await readCapped(res, 512 * 1024)
        const contentType = (res.headers.get('content-type') || '').toLowerCase()
        // HTML error pages and other non-plain-text payloads fall back to a
        // restrictive policy instead of being parsed as robots rules.
        if (contentType && !contentType.startsWith('text/plain')) {
          robots = { rules: [{ allow: false, path: '/' }], delay: 0 }
        } else if (isHtmlLike(text)) {
          robots = { rules: [{ allow: false, path: '/' }], delay: 0 }
        } else {
          robots = parseRobots(text, agent)
        }
      } else if (res.status >= 400 && res.status < 500) {
        robots = { rules: [], delay: 0 }
      } else {
        robots = { rules: [{ allow: false, path: '/' }], delay: 0 }
      }
    } catch {
      robots = { rules: [{ allow: false, path: '/' }], delay: 0 }
    }
    robotsByOrigin.set(key, robots)
    return robots
  }

  async function get(input) {
    const url = new URL(input)
    check(url)
    await resolveSafe(url)

    const robots = respectRobots ? await robotsFor(url) : { rules: [], delay: 0 }
    if (!isAllowed(robots, url.pathname + url.search)) throw new BlockedError('disallowed by robots.txt')

    await wait(url.host, robots.delay)
    let res = await raw(url)

    for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 3; hops++) {
      const location = res.headers.get('location')
      if (!location) break
      const next = new URL(location, url)
      if (next.origin !== url.origin) throw new BlockedError('redirect to another host')
      check(next)
      if (!isAllowed(robots, next.pathname + next.search)) throw new BlockedError('disallowed by robots.txt')
      await wait(next.host, robots.delay)
      res = await raw(next)
    }

    if (res.status < 200 || res.status >= 300) throw new Error(`request failed with ${res.status}`)
    return readCapped(res, maxBytes)
  }

  return { get }
}
