import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { isLauncherSession, isOllamaCom, normaliseOrigin, parseOllamaHost, sameAddress } from '../hooks/ollama/address'
import { canonicalName, catalogRows, displayName, isCloudName, labelFor, mergeModels } from '../hooks/ollama/catalog'
import { getBase, ollamaJson, showModel } from '../hooks/ollama/connection'
import { discover } from '../hooks/ollama/discovery'
import { chatId, effortFor, getPrefs, resolveModel, savePrefs } from '../hooks/ollama/prefs'
import type { ModelInfo } from '../hooks/ollama/types'

type FetchHandler = (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }) => unknown

const model = (name: string, isCloud = false): ModelInfo => ({ name, label: '', isCloud, efforts: [] })

/** A plain in-memory stand-in for the plugin's `$` (store, env, http, clock, session): the test engine's `$` carries none of these. */
function world(env: Record<string, string> = {}, http: FetchHandler = () => reply({})) {
  const store = new Map<string, unknown>()
  const $ = {
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
    },
    env: { get: async (k: string) => env[k] },
    http: { fetch: async (url: string, init: never) => http(url, init) },
    clock: { now: async () => 1_000_000 },
    session: { id: async () => 'sess-1' },
  } as unknown as EngineInterface
  return { $, store }
}

function reply(body: unknown, ok = true, status = 200) { return { ok, status, headers: {}, text: JSON.stringify(body) } }

test('parseOllamaHost normalises hosts', () => {
  expect(parseOllamaHost(undefined)).toBe('http://127.0.0.1:11434')
  expect(parseOllamaHost('')).toBe('http://127.0.0.1:11434')
  expect(parseOllamaHost('foo')).toBe('http://foo:11434')
  expect(parseOllamaHost('foo:8080')).toBe('http://foo:8080')
  expect(parseOllamaHost('0.0.0.0:11434')).toBe('http://127.0.0.1:11434')
  expect(parseOllamaHost('https://ollama.com/')).toBe('https://ollama.com')
  expect(parseOllamaHost('https://user:pw@host:9/api/x')).toBe('https://host:9')
})

test('normaliseOrigin and sameAddress validate user input', () => {
  expect(normaliseOrigin('http://box:1234/path/')).toBe('http://box:1234')
  expect(normaliseOrigin('ftp://box')).toBeNull()
  expect(normaliseOrigin('http://u:p@box')).toBeNull()
  expect(normaliseOrigin('  ')).toBeNull()
  expect(sameAddress('http://box:1234/', 'http://BOX:1234')).toBe(true)
  expect(sameAddress('http://a:1', 'http://b:1')).toBe(false)
  expect(isOllamaCom('https://ollama.com')).toBe(true)
  expect(isOllamaCom('http://ollama.com')).toBe(false)
})

test('isLauncherSession needs the host flag and a matching base url', () => {
  const env = (m: Record<string, string>) => (k: string) => m[k]
  const base = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' }
  expect(isLauncherSession(env(base))).toBe(true)
  expect(isLauncherSession(env({ ...base, OLLAMA_HOST: '0.0.0.0' }))).toBe(true)
  expect(isLauncherSession(env({ ...base, OLLAMA_HOST: 'other:1' }))).toBe(false)
  expect(isLauncherSession(env({ ...base, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '0' }))).toBe(false)
})

test('catalog names, labels and merging', () => {
  expect(canonicalName('llama3:latest')).toBe('llama3')
  expect(isCloudName('gpt-oss:120b-cloud')).toBe(true)
  expect(isCloudName('kimi:cloud')).toBe(true)
  expect(isCloudName('llama3:8b')).toBe(false)
  expect(displayName('gpt-oss:120b-cloud')).toBe('gpt-oss:120b')
  expect(displayName('llama3:latest')).toBe('llama3')
  expect(labelFor(model('gpt-oss:120b-cloud', true))).toBe('Ollama · gpt-oss:120b · Cloud')
  const prev = [model('b:latest'), model('z:cloud', true)]
  const next = [model('a:1'), model('b')]
  expect(mergeModels(prev, next, true).map(m => m.name)).toEqual(['a:1', 'b'])
  expect(mergeModels(prev, next, false).map(m => m.name)).toEqual(['a:1', 'b', 'z:cloud'])
  expect(catalogRows([model('x', true)])[0]?.description).toBe('Ollama Cloud')
})

test('getBase prefers the saved address, then OLLAMA_HOST', async () => {
  const { $, store } = world({ OLLAMA_HOST: 'lan:5' })
  expect(await getBase($)).toBe('http://lan:5')
  store.set('ollama:connection', { version: 1, base: 'http://saved:9' })
  expect(await getBase($)).toBe('http://saved:9')
})

test('ollamaJson sends the cloud key only to ollama.com and never throws', async () => {
  const seen: Record<string, Record<string, string> | undefined> = {}
  const { $ } = world({ OLLAMA_API_KEY: 'k' }, (url, init) => {
    seen[url] = init.headers
    if (url.startsWith('http://down')) throw new Error('refused')
    return reply({ hi: 1 })
  })
  await ollamaJson($, 'https://ollama.com', '/api/tags')
  await ollamaJson($, 'http://local:1', '/api/tags')
  expect(seen['https://ollama.com/api/tags']?.authorization).toBe('Bearer k')
  expect(seen['http://local:1/api/tags']?.authorization).toBeUndefined()
  const down = await ollamaJson($, 'http://down:1', '/api/tags')
  expect(down.ok).toBe(false)
  expect(down.ok === false && down.status).toBeUndefined()
})

test('showModel reads context, effort and rejects models without tools', async () => {
  const { $ } = world({}, (_url, init) => {
    const name = JSON.parse(String(init.body)).model as string
    if (name === 'plain') return reply({ capabilities: ['completion'] })
    if (name === 'think')
      return reply({
        capabilities: ['tools', 'thinking'],
        model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 },
        parameters: 'temperature 0.6\nnum_ctx 8192',
        thinking: { values: ['low', 'high'], default: 'high' },
      })
    return reply({ capabilities: ['tools', 'thinking'] })
  })
  const info = await showModel($, 'http://l:1', 'think')
  expect(info).toMatchObject({ contextLength: 40960, defaultContext: 8192, efforts: ['low', 'high'], defaultEffort: 'high' })
  expect(await showModel($, 'http://l:1', 'plain')).toEqual({ error: 'no tool support' })
  expect(await showModel($, 'http://l:1', 'bare')).toMatchObject({ efforts: ['on', 'off'] })
})

test('discover lists local and cloud, drops non-chat models, caches', async () => {
  let calls = 0
  const { $, store } = world({}, (url, init) => {
    calls++
    if (url === 'http://d:1/api/tags') return reply({ models: [{ name: 'a:1' }, { name: 'embed' }] })
    if (url === 'https://ollama.com/api/tags') return reply({ models: [{ name: 'gpt-oss:120b' }, { name: 'kimi' }] })
    const name = JSON.parse(String(init.body)).model as string
    return reply({ capabilities: name === 'embed' ? ['embedding'] : ['tools'] })
  })
  const first = await discover($, 'http://d:1')
  expect(first.isComplete).toBe(true)
  expect(first.models.map(m => m.name)).toEqual(['a:1', 'gpt-oss:120b-cloud', 'kimi:cloud'])
  expect(store.has('ollama:discovery:http://d:1')).toBe(true)
  const before = calls
  expect(await discover($, 'http://d:1')).toEqual(first)
  expect(calls).toBe(before)
})

test('an incomplete discovery keeps earlier rows', async () => {
  let isCloudUp = true
  const { $ } = world({}, url => {
    if (url === 'http://e:1/api/tags') return reply({ models: [{ name: 'a:1' }] })
    if (url === 'https://ollama.com/api/tags') return isCloudUp ? reply({ models: [{ name: 'kimi' }] }) : reply({}, false, 503)
    return reply({ capabilities: ['tools'] })
  })
  await discover($, 'http://e:1')
  isCloudUp = false
  const again = await discover($, 'http://e:1', { force: true })
  expect(again.isComplete).toBe(false)
  expect(again.models.map(m => m.name)).toEqual(['a:1', 'kimi:cloud'])
})

test('prefs are per chat, seed from the defaults, and resolve a model', async () => {
  const { $, store } = world({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: 'h1' })
  expect(await chatId($)).toBe('desktop:h1')
  expect((await getPrefs($)).mode).toBe('off')
  const saved = await savePrefs($, { mode: 'on', subagentEffort: 'low' })
  expect(saved).toMatchObject({ mode: 'on', model: null, subagentEffort: 'low' })
  expect(store.has('ollama:prefs:desktop:h1')).toBe(true)
  store.set('ollama:prefs:desktop:h1', { version: 1, prefs: { mode: 'bogus', model: null } })
  expect((await getPrefs($)).mode).toBe('on')
  // Older versions stored 'subagent' or 'full'; both read back as On.
  for (const old of ['subagent', 'full']) {
    store.set('ollama:prefs:desktop:h1', { version: 1, prefs: { mode: old, model: null, fullEffort: 'high' } })
    const migrated = await getPrefs($)
    expect(migrated.mode).toBe('on')
    expect(migrated).not.toHaveProperty('fullEffort')
  }

  const models = [model('l', false), model('c:cloud', true)]
  expect(resolveModel(saved, models)).toBe('l')
  expect(resolveModel(saved, [model('c:cloud', true)])).toBe('c:cloud')
  expect(resolveModel({ ...saved, model: 'x' }, models)).toBe('x')
  expect(resolveModel(saved, [])).toBeNull()
  expect(effortFor(saved)).toBe('low')
})
