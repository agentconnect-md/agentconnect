// Egress address predicates and DNS pinning for administrator-supplied server addresses the daemon dials.
import { lookup as dnsLookup } from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'

/** A literal address as the predicates read it: trimmed, lower-cased, without IPv6 brackets. */
export function normalizeLiteralIp(ip: string): string {
  return ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
}

function parseIpv4Tail(part: string): [number, number] | null {
  const octets = part.split('.')
  if (octets.length !== 4 || octets.some((o) => !/^\d+$/.test(o))) return null
  const nums = octets.map(Number)
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  const [a, b, c, d] = nums as [number, number, number, number]
  return [((a << 8) | b) & 0xffff, ((c << 8) | d) & 0xffff]
}

function expandIpv6Side(raw: string, allowTrailingV4: boolean): number[] | null {
  if (!raw) return []
  const parts = raw.split(':')
  const out: number[] = []
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (!part) return null
    if (allowTrailingV4 && i === parts.length - 1 && part.includes('.')) {
      const pair = parseIpv4Tail(part)
      if (!pair) return null
      out.push(pair[0], pair[1])
      continue
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    out.push(parseInt(part, 16))
  }
  return out
}

function parseIpv6Hextets(ip: string): number[] | null {
  const clean = normalizeLiteralIp(ip).split('%')[0]
  if (!clean) return null
  const compressed = clean.split('::')
  if (compressed.length > 2) return null
  if (compressed.length === 1) {
    const hextets = expandIpv6Side(compressed[0]!, true)
    return hextets && hextets.length === 8 ? hextets : null
  }
  const left = expandIpv6Side(compressed[0]!, false)
  const right = expandIpv6Side(compressed[1]!, true)
  if (!left || !right || left.length + right.length >= 8) return null
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
}

function embeddedV4FromHextets(h: readonly number[]): string | null {
  const toV4 = (hi: number, lo: number): string => `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  const zero0to4 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
  if (zero0to4 && h[5] === 0xffff) return toV4(h[6]!, h[7]!) // ::ffff:0:0/96
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return toV4(h[6]!, h[7]!) // ::ffff:0:0:0/96
  }
  if (zero0to4 && h[5] === 0 && (h[6] !== 0 || (h[7] ?? 0) > 1)) return toV4(h[6]!, h[7]!) // ::/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return toV4(h[6]!, h[7]!) // NAT64 64:ff9b::/96
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return toV4(h[6]!, h[7]!) // NAT64 64:ff9b:1::/48
  return null
}

/** This-host (`0.0.0.0/8`), link-local (`169.254.0.0/16`), cloud IMDS (`100.100.100.200`, `192.0.0.0/24`), benchmarking, and multicast/reserved IPv4. */
export function linkLocalOrUnspecifiedV4(ip: string): boolean {
  const o = ip.split('.').map(Number)
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b, c, d] = o as [number, number, number, number]
  if (a === 0 || (a === 169 && b === 254)) return true
  if (a === 100 && b === 100 && c === 100 && d === 200) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/** Unspecified (`::`), link-local (`fe80::/10`), multicast (`ff00::/8`), AWS IMDS (`fd00:ec2::254`), plus embedded IPv4 equivalents. */
export function linkLocalOrUnspecifiedV6(ip: string): boolean {
  const h = parseIpv6Hextets(ip)
  if (!h) return false
  if (h.every((x) => x === 0)) return true
  if ((h[0]! & 0xffc0) === 0xfe80) return true
  if ((h[0]! & 0xff00) === 0xff00) return true
  if (
    h[0] === 0xfd00 &&
    h[1] === 0x0ec2 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 0x0254
  ) {
    return true
  }
  const v4 = embeddedV4FromHextets(h)
  return v4 ? linkLocalOrUnspecifiedV4(v4) : false
}

/** Always blocked: link-local, cloud metadata, multicast/reserved and unspecified addresses, in IPv4, IPv6, mapped and NAT64 forms. */
export function isLinkLocalOrUnspecifiedAddress(ip: string): boolean {
  const addr = normalizeLiteralIp(ip)
  if (isIP(addr) === 4) return linkLocalOrUnspecifiedV4(addr)
  if (isIP(addr) === 6) return linkLocalOrUnspecifiedV6(addr)
  return false
}

function privateV4(ip: string): boolean {
  if (linkLocalOrUnspecifiedV4(ip)) return true
  const o = ip.split('.').map(Number)
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = o as [number, number, number, number]
  if (a === 127 || a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/** Full private + loopback + ULA + link-local + IMDS address block (enforced in shared cloud workers). */
export function isBlockedPrivateAddress(ip: string): boolean {
  if (isLinkLocalOrUnspecifiedAddress(ip)) return true
  const addr = normalizeLiteralIp(ip)
  if (isIP(addr) === 4) return privateV4(addr)
  const h = parseIpv6Hextets(addr)
  if (!h) return false
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true // ::1
  const v4 = embeddedV4FromHextets(h)
  if (v4) return privateV4(v4)
  return (h[0]! & 0xfe00) === 0xfc00 // fc00::/7
}

/** Who an administrator-supplied address may reach: private and loopback addresses, and hosts the deployment lists anyway. */
export interface EgressPolicy {
  allowPrivate: boolean
  allowedHosts: ReadonlySet<string>
}

/** Hosts the deployment lists as reachable intranet addresses (`AGENTCONNECT_INTERNAL_ALLOWED_HOSTS`), lower-cased, ports dropped. */
export function internalAllowedHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    (env.AGENTCONNECT_INTERNAL_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((raw) => raw.trim().toLowerCase())
      .filter(Boolean)
      .map(
        (entry) =>
          /^\[([^\]]+)\](?::\d+)?$/.exec(entry)?.[1] ?? (isIP(entry) === 0 ? entry.replace(/:\d+$/, '') : entry)
      )
  )
}

/** Whether `ip` may be dialed for `host` under `policy`: never link-local or metadata, private only where allowed or listed. */
export function egressAddressAllowed(host: string, ip: string, policy: EgressPolicy): boolean {
  if (isLinkLocalOrUnspecifiedAddress(ip)) return false
  if (policy.allowPrivate || policy.allowedHosts.has(normalizeLiteralIp(host))) return true
  return !isBlockedPrivateAddress(ip)
}

/** The `code` of the error a pinned lookup fails with, so a caller can tell a refused address from an unreachable one. */
export const EGRESS_BLOCKED_CODE = 'EGRESS_BLOCKED'

/** A DNS lookup pinned to `policy`: every resolved address is checked, so the address connected to is one the check saw. */
export function makePinnedLookup(policy: () => EgressPolicy, resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0)
      const current = policy()
      if (!addresses.length || addresses.some((entry) => !egressAddressAllowed(hostname, entry.address, current)))
        return callback(
          Object.assign(new Error('host resolves to a blocked address'), { code: EGRESS_BLOCKED_CODE }),
          '',
          0
        )
      if (options.all) return (callback as (e: null, a: typeof addresses) => void)(null, addresses)
      return callback(null, addresses[0]!.address, addresses[0]!.family)
    })
  }
}
