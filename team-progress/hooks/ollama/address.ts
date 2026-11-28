// Pure helpers that turn the addresses people and environments give us into one origin form.

const DEFAULT_PORT = '11434'
export const DEFAULT_BASE = `http://127.0.0.1:${DEFAULT_PORT}`

type Parts = { scheme: 'http' | 'https'; host: string; port: string; hadScheme: boolean; hasCredentials: boolean }

/** Splits a raw address into scheme, host and port; null when unusable. Used by every export below. */
function split(raw: string): Parts | null {
  const text = raw.trim()
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(text)
  const scheme = match?.[1] ? match[1].toLowerCase() : 'http'
  if (scheme !== 'http' && scheme !== 'https') return null
  const rest = match ? (match[2] ?? '') : text
  const authority = rest.split(/[/?#]/)[0] ?? ''
  const at = authority.lastIndexOf('@')
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority
  const ipv6 = /^(\[[^\]]+\])(?::(\d+))?$/.exec(hostPort)
  const plain = /^([^:]*)(?::(\d*))?$/.exec(hostPort)
  const host = (ipv6 ? (ipv6[1] ?? '') : (plain?.[1] ?? '')).toLowerCase()
  const port = (ipv6 ? ipv6[2] : plain?.[2]) ?? ''
  if (!host) return null
  return { scheme, host, port, hadScheme: match !== null, hasCredentials: at >= 0 }
}

/** Builds 'scheme://host[:port]', leaving out the scheme's own default port. */
function build(scheme: 'http' | 'https', host: string, port: string): string {
  const isDefault = (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')
  return `${scheme}://${host}${port && !isDefault ? `:${port}` : ''}`
}

/** Turns an OLLAMA_HOST-style value into an origin; callers: connection.ts, isLauncherSession. Falls back to the default. */
export function parseOllamaHost(raw: string | undefined): string {
  if (!raw || !raw.trim()) return DEFAULT_BASE
  const parts = split(raw)
  if (!parts) return DEFAULT_BASE
  const host = parts.host === '0.0.0.0' ? '127.0.0.1' : parts.host
  const port = parts.port || (parts.scheme === 'https' ? '443' : DEFAULT_PORT)
  return build(parts.scheme, host, port)
}

/** Validates an address a person typed: http/https only, no credentials; null when rejected. */
export function normaliseOrigin(input: string): string | null {
  if (!input || !input.trim()) return null
  const parts = split(input)
  if (!parts || parts.hasCredentials) return null
  if (!parts.hadScheme) return parseOllamaHost(input)
  return build(parts.scheme, parts.host, parts.port)
}

/** True when two addresses name the same origin; false if either is invalid. */
export function sameAddress(a: string, b: string): boolean {
  const left = normaliseOrigin(a)
  const right = normaliseOrigin(b)
  return left !== null && right !== null && left === right
}

/** True when the Ollama launcher started this session: host-managed provider whose base URL is the Ollama host. */
export function isLauncherSession(env: (k: string) => string | undefined): boolean {
  if (env('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST') !== '1') return false
  const anthropic = env('ANTHROPIC_BASE_URL')
  if (!anthropic) return false
  return parseOllamaHost(anthropic) === parseOllamaHost(env('OLLAMA_HOST'))
}

/** True when `base` is the hosted Ollama cloud API (https://ollama.com). */
export function isOllamaCom(base: string): boolean {
  const parts = split(base)
  return parts !== null && parts.scheme === 'https' && parts.host === 'ollama.com'
}
