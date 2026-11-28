// Finds the chat models Ollama can serve (local and cloud) and caches the answer.
import type { EngineInterface } from 'claude-code'

import { isOllamaCom } from './address'
import { canonicalName, isCloudName, mergeModels } from './catalog'
import { ollamaJson, showModel } from './connection'
import { STORE } from './types'
import type { Discovery, ModelInfo } from './types'

const FRESH_COMPLETE_MS = 5 * 60_000
const FRESH_INCOMPLETE_MS = 30_000
const SHOW_CONCURRENCY = 4
const CLOUD_BASE = 'https://ollama.com'

const memory = new Map<string, Discovery>()

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Reads model names from a /api/tags reply; null when the reply has no list. */
function namesOf(data: unknown): string[] | null {
  if (!isRecord(data) || !Array.isArray(data.models)) return null
  const names: string[] = []
  for (const m of data.models) {
    if (!isRecord(m)) continue
    const n = typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : ''
    if (n) names.push(n)
  }
  return names
}

/** Gives a name from ollama.com its cloud form: ':cloud' without a tag, else '-cloud' on the tag. */
function cloudForm(name: string): string {
  if (isCloudName(name)) return name
  return name.includes(':') ? `${name}-cloud` : `${name}:cloud`
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping order. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return out
}

/** True when a stored value is a usable Discovery record. */
function isDiscovery(v: unknown): v is Discovery {
  return isRecord(v) && Array.isArray(v.models) && typeof v.isComplete === 'boolean' && typeof v.fetchedAt === 'number'
}

/** Whether a cached discovery is still fresh at `now`. */
function isFresh(d: Discovery, now: number): boolean {
  return now - d.fetchedAt < (d.isComplete ? FRESH_COMPLETE_MS : FRESH_INCOMPLETE_MS)
}

/** Lists local and cloud chat models for `base`, cached 5 min (30 s if incomplete); callers: register.tsx, UI. Never throws. */
export async function discover($: EngineInterface, base: string, opts: { force?: boolean } = {}): Promise<Discovery> {
  let previous: Discovery | undefined = memory.get(base)
  let now = 0
  try {
    now = await $.clock.now()
    if (!previous) {
      const stored = await $.store.get(STORE.discovery(base))
      if (isRecord(stored) && stored.version === 1 && isDiscovery(stored.discovery)) previous = stored.discovery
    }
  } catch {
    // no clock or store: carry on without a cache
  }
  if (!opts.force && previous && isFresh(previous, now)) {
    memory.set(base, previous)
    return previous
  }

  let isComplete = true
  const baseIsCloud = isOllamaCom(base)
  const [local, cloud] = await Promise.all([
    ollamaJson($, base, '/api/tags'),
    baseIsCloud ? Promise.resolve(null) : ollamaJson($, CLOUD_BASE, '/api/tags'),
  ])
  const entries: { name: string; isCloud: boolean }[] = []
  const take = (res: typeof local, toName: (n: string) => string, isCloud: boolean) => {
    const names = res.ok ? namesOf(res.data) : null
    if (!names) {
      isComplete = false
      return
    }
    for (const n of names) entries.push({ name: toName(n), isCloud })
  }
  if (baseIsCloud) take(local, n => n, true)
  else {
    take(local, n => n, false)
    if (cloud) take(cloud, cloudForm, true)
  }

  const seen = new Set<string>()
  const unique = entries.filter(e => {
    const key = canonicalName(e.name)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  const shown = await pool(unique, SHOW_CONCURRENCY, async e => {
    const info = await showModel($, base, e.name)
    if ('error' in info) return { failed: !/no tool support/.test(info.error), info: null as ModelInfo | null }
    return { failed: false, info }
  })
  const models: ModelInfo[] = []
  for (const s of shown) {
    if (s.failed) isComplete = false
    if (s.info) models.push(s.info)
  }

  const discovery: Discovery = {
    models: mergeModels(previous?.models ?? [], models, isComplete),
    isComplete,
    fetchedAt: now,
  }
  memory.set(base, discovery)
  await $.store.set(STORE.discovery(base), { version: 1, discovery }).catch(() => undefined)
  return discovery
}
