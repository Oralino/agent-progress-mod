// Talking to an Ollama server: which address to use, JSON requests, and what a model can do.
import type { EngineInterface } from 'claude-code'

import { isOllamaCom, normaliseOrigin, parseOllamaHost } from './address'
import { isCloudName, labelFor } from './catalog'
import { STORE } from './types'
import type { ModelInfo } from './types'

export type JsonResult = { ok: true; data: unknown } | { ok: false; status?: number; error: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The server address: a saved choice wins, then OLLAMA_HOST, then the default. Never throws. */
export async function getBase($: EngineInterface): Promise<string> {
  try {
    const saved = await $.store.get(STORE.connection)
    if (isRecord(saved) && saved.version === 1 && typeof saved.base === 'string') {
      const origin = normaliseOrigin(saved.base)
      if (origin) return origin
    }
  } catch {
    // fall through to the environment
  }
  try {
    return parseOllamaHost(await $.env.get('OLLAMA_HOST'))
  } catch {
    return parseOllamaHost(undefined)
  }
}

/** Saves the chosen address (callers pass an origin from normaliseOrigin); the UI calls it. Never throws. */
export async function setBase($: EngineInterface, origin: string): Promise<void> {
  await $.store.set(STORE.connection, { version: 1, base: origin }).catch(() => undefined)
}

/** GET (no body) or POST JSON to `${base}${path}`; adds the cloud key only for ollama.com. Never throws. */
export async function ollamaJson($: EngineInterface, base: string, path: string, body?: unknown): Promise<JsonResult> {
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (isOllamaCom(base)) {
      const key = await $.env.get('OLLAMA_API_KEY')
      if (key) headers.authorization = `Bearer ${key}`
    }
    const res = await $.http.fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}: ${res.text.slice(0, 200)}` }
    try {
      return { ok: true, data: JSON.parse(res.text) }
    } catch {
      return { ok: false, status: res.status, error: 'Ollama sent a reply that is not JSON' }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Effort values from the `thinking` field of /api/show, or on/off when the model only says it can think. */
function effortsOf(thinking: unknown): { efforts: string[]; defaultEffort?: string } {
  const values = isRecord(thinking) && Array.isArray(thinking.values) ? thinking.values : []
  const efforts = values
    .map(v => (v === true ? 'on' : v === false ? 'off' : typeof v === 'string' ? v : ''))
    .filter(v => v !== '')
  if (efforts.length === 0) return { efforts: ['on', 'off'] }
  const d = isRecord(thinking) ? thinking.default : undefined
  const defaultEffort = d === true ? 'on' : d === false ? 'off' : typeof d === 'string' ? d : undefined
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
}

/** Reads one model's abilities from /api/show; an {error} means it is not usable for chat. Used by discovery.ts. */
export async function showModel($: EngineInterface, base: string, name: string): Promise<ModelInfo | { error: string; isUnreachable?: true }> {
  const res = await ollamaJson($, base, '/api/show', { model: name })
  // No status means no answer at all: Ollama is not running or the address is wrong.
  if (!res.ok) return res.status === undefined ? { error: res.error, isUnreachable: true } : { error: res.error }
  const data = res.data
  if (!isRecord(data)) return { error: 'unexpected reply from /api/show' }
  const caps = Array.isArray(data.capabilities) ? data.capabilities : []
  if (!caps.includes('tools')) return { error: 'no tool support' }

  const info = isRecord(data.model_info) ? data.model_info : {}
  const arch = info['general.architecture']
  const rawContext = typeof arch === 'string' ? info[`${arch}.context_length`] : undefined
  const contextLength = typeof rawContext === 'number' && rawContext > 0 ? rawContext : undefined
  const numCtx = typeof data.parameters === 'string' ? /^\s*num_ctx\s+(\d+)/m.exec(data.parameters) : null
  const defaultContext = numCtx ? Number(numCtx[1]) : undefined
  const thinking = caps.includes('thinking') ? effortsOf(data.thinking) : { efforts: [] as string[] }

  const model: ModelInfo = {
    name,
    label: '',
    isCloud: isCloudName(name),
    ...(contextLength ? { contextLength } : {}),
    ...(defaultContext ? { defaultContext } : {}),
    ...thinking,
  }
  model.label = labelFor(model)
  return model
}

/** The context length a model is loaded with right now (from /api/ps), or undefined when not loaded. */
export async function runningContext($: EngineInterface, base: string, name: string): Promise<number | undefined> {
  const res = await ollamaJson($, base, '/api/ps')
  if (!res.ok || !isRecord(res.data) || !Array.isArray(res.data.models)) return undefined
  for (const m of res.data.models) {
    if (!isRecord(m)) continue
    const id = typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : ''
    if (id === name && typeof m.context_length === 'number') return m.context_length
  }
  return undefined
}
