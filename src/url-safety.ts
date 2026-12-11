/**
 * 外链 SSRF 防线与规范化短 ID 生成。
 *
 * 拦截非 http(s) 协议、内嵌凭证、私网/回环/链路本地/云元数据 IPv4 与 IPv6（含嵌入式 IPv4）、
 * 以及内网保留域名后缀；所有外部 fetch 与重定向跳转必须先经过 assertSafePublicUrl。
 */

const MAX_URL_LENGTH = 2048

const IPV4_RESTRICTED_BLOCKS: ReadonlyArray<{ start: number; end: number }> = [
  { start: 0x00000000, end: 0x00ffffff }, // 0.0.0.0/8
  { start: 0x0a000000, end: 0x0affffff }, // 10.0.0.0/8
  { start: 0x64400000, end: 0x647fffff }, // 100.64.0.0/10（CGNAT / 阿里云元数据 100.100.100.200）
  { start: 0x7f000000, end: 0x7fffffff }, // 127.0.0.0/8（回环）
  { start: 0xa9fe0000, end: 0xa9feffff }, // 169.254.0.0/16（链路本地 / AWS/GCP/Azure 元数据）
  { start: 0xac100000, end: 0xac1fffff }, // 172.16.0.0/12
  { start: 0xc0000000, end: 0xc00000ff }, // 192.0.0.0/24（含 Oracle IMDS 192.0.0.192）
  { start: 0xc0a80000, end: 0xc0a8ffff }, // 192.168.0.0/16
  { start: 0xc6120000, end: 0xc613ffff }, // 198.18.0.0/15
  { start: 0xe0000000, end: 0xffffffff }, // 224.0.0.0/3（组播 / 保留 / 广播）
]

const RESTRICTED_HOST_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
])

const RESTRICTED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan']

function isRestrictedIpv4Value(value: number): boolean {
  return IPV4_RESTRICTED_BLOCKS.some(({ start, end }) => value >= start && value <= end)
}

function parseIpv4(host: string): number | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return undefined
  let value = 0
  for (const part of match.slice(1)) {
    const octet = Number(part)
    if (octet > 255) return undefined
    value = value * 256 + octet
  }
  return value
}

function parseIpv6Groups(host: string): number[] | undefined {
  let body = host
  const zone = body.indexOf('%')
  if (zone >= 0) body = body.slice(0, zone)
  if (!/^[0-9a-f:.]+$/i.test(body)) return undefined
  const halves = body.split('::')
  if (halves.length > 2) return undefined

  const parseSegment = (text: string): number[] | undefined => {
    if (!text) return []
    const out: number[] = []
    for (const part of text.split(':')) {
      if (part.includes('.')) {
        const v4 = parseIpv4(part)
        if (v4 === undefined) return undefined
        out.push(v4 >>> 16, v4 & 0xffff)
        continue
      }
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined
      out.push(Number.parseInt(part, 16))
    }
    return out
  }

  const head = parseSegment(halves[0] ?? '')
  if (head === undefined) return undefined
  let tail: number[] = []
  if (halves.length === 2) {
    const parsedTail = parseSegment(halves[1] ?? '')
    if (parsedTail === undefined) return undefined
    tail = parsedTail
  } else if (head.length !== 8) {
    return undefined
  }
  const fill = 8 - head.length - tail.length
  if (fill < 0) return undefined
  return [...head, ...new Array<number>(fill).fill(0), ...tail]
}

function embeddedIpv4Values(groups: number[]): number[] {
  const out: number[] = []
  const tailV4 = ((groups[6]! << 16) | groups[7]!) >>> 0
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    out.push(tailV4)
  }
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    out.push(tailV4)
  }
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    (groups[6]! !== 0 || groups[7]! > 1)
  ) {
    out.push(tailV4)
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    out.push(tailV4)
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    out.push(tailV4)
    out.push(((groups[3]! << 16) | groups[4]!) >>> 0)
  }
  if (groups[0] === 0x2002) {
    out.push(((groups[1]! << 16) | groups[2]!) >>> 0)
  }
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    out.push(((groups[2]! << 16) | groups[3]!) >>> 0)
    out.push((((groups[6]! ^ 0xffff) << 16) | (groups[7]! ^ 0xffff)) >>> 0)
  }
  return out
}

export function isRestrictedHost(hostname: string): boolean {
  const trimmed = hostname.trim()
  if (!trimmed) return true

  if (trimmed.startsWith('[') || trimmed.endsWith(']') || trimmed.includes(':')) {
    if ((trimmed.startsWith('[') && !trimmed.endsWith(']')) || (!trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      return true
    }
    const literal = trimmed.startsWith('[') ? trimmed.slice(1, -1) : trimmed
    const groups = parseIpv6Groups(literal)
    if (!groups || groups.length !== 8) return true
    if (embeddedIpv4Values(groups).some(isRestrictedIpv4Value)) return true

    const allZero = groups.every((g) => g === 0)
    const loopback = allZero || (groups[0] === 0 && groups.slice(1, 7).every((g) => g === 0) && groups[7] === 1)
    const ula = (groups[0]! & 0xfe00) === 0xfc00
    const linkLocal = (groups[0]! & 0xffc0) === 0xfe80
    const siteLocal = (groups[0]! & 0xffc0) === 0xfec0
    const multicast = (groups[0]! & 0xff00) === 0xff00
    const nat64WellKnown =
      groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    const nat64Local = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001
    const ipv4Translated =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0
    const ipv4Compatible =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    const is6to4 = groups[0] === 0x2002
    const isTeredo = groups[0] === 0x2001 && groups[1] === 0x0000

    return (
      loopback ||
      ula ||
      linkLocal ||
      siteLocal ||
      multicast ||
      nat64WellKnown ||
      nat64Local ||
      ipv4Translated ||
      ipv4Compatible ||
      is6to4 ||
      isTeredo
    )
  }

  const host = trimmed.replace(/\.+$/, '').toLowerCase()
  if (!host) return true
  if (RESTRICTED_HOST_EXACT.has(host)) return true
  if (RESTRICTED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true

  const v4 = parseIpv4(host)
  if (v4 !== undefined) return isRestrictedIpv4Value(v4)

  // 纯数字或十六进制 IPv4 变形（如 2130706433 / 0x7f000001）一律拒绝
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true
  // 含八进制/非标准数字段时保守拒绝
  if (/^\d+(?:\.\d+){1,2}$/.test(host)) return true

  return false
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeUrlError'
  }
}

export function assertSafePublicUrl(raw: string, opts: { allowHttp?: boolean } = {}): URL {
  const input = raw.trim()
  if (!input || input.length > MAX_URL_LENGTH) {
    throw new UnsafeUrlError('链接长度不合法')
  }
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw new UnsafeUrlError('无效的 URL 格式')
  }
  const allowHttp = opts.allowHttp ?? true
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new UnsafeUrlError('仅允许 http/https 链接')
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeUrlError('拒绝携带认证凭据的链接')
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new UnsafeUrlError('拒绝访问私网或受限主机')
  }
  return parsed
}

/** 生成 12 位小写字母数字确定性短 ID（同时用作 D1 主键与 QQ 按钮 buttonData） */
export async function cardIdFromKey(canonicalKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalKey)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let out = ''
  for (let i = 0; i < 6; i++) {
    out += digest[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export function isValidCardId(id: string): boolean {
  return /^[0-9a-f]{12}$/.test(id)
}
