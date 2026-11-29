import { atom, read } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { addTokens, dropFinished, finishWorker, markError, markRunning, upsertWorker, MAX_WORKERS } from '../hooks/ollama/activity'
import { runOllamaCommand, statusLine } from '../hooks/ollama/command'
import type { Controls } from '../hooks/ollama/command'
import { followModelSwitch, makeDeps, ollamaSpawn } from '../hooks/ollama/register'
import { getPrefs, savePrefs } from '../hooks/ollama/prefs'
import { INITIAL_WINDOW } from '../hooks/ollama/state'
import { STORE } from '../hooks/ollama/types'
import type { ModelInfo, Prefs, WorkerRow } from '../hooks/ollama/types'
import { applyWindow, buildContextOptions, overrideAfterChoice, restoreWindow } from '../hooks/ollama/window'

const agentsAtom = atom({ plugin: 'team-progress', key: 'agents' } as const, [], { shape: 'agents-2' })
const windowAtom = atom({ plugin: 'team-progress', key: 'ollamaWindow' } as const, INITIAL_WINDOW, { shape: 'ollama-window-1' })

const model = (name: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ name, label: '', isCloud: false, efforts: [], ...extra })

/**
 * The test engine's `$` with an in-memory store, env and http laid over it (it has state, not these).
 * `http` counts requests so a test can prove Ollama was not contacted.
 */
function withServices($: unknown, services: Record<string, unknown>): EngineInterface {
  const props = Object.fromEntries(Object.entries(services).map(([k, value]) => [k, { value }]))
  return Object.create($ as object, props) as EngineInterface
}

function world($: unknown, env: Record<string, string | undefined> = {}) {
  const store = new Map<string, unknown>()
  const http: string[] = []
  const atoms = new Map<string, unknown>()
  const fake = withServices($, {
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
    },
    env: {
      get: async (k: string) => env[k],
      set: async (k: string, v: string | undefined) => {
        if (k === 'REFUSED') return { deny: 'no' }
        env[k] = v
        return {}
      },
    },
    http: {
      fetch: async (url: string) => {
        http.push(url)
        return { ok: false, status: 500, headers: {}, text: '' }
      },
    },
    state: {
      get: async (ref: { plugin: string; key: string }) => ({ value: atoms.get(`${ref.plugin}.${ref.key}`), version: 1 }),
      set: async (ref: { plugin: string; key: string }, v: unknown) => {
        atoms.set(`${ref.plugin}.${ref.key}`, v)
        return { isSet: true, version: 1 }
      },
    },
    clock: { now: async () => 1_000_000 },
    session: { id: async () => 'sess-1' },
  })
  return { $: fake, store, env, http }
}

function controls(start: Prefs, models: ModelInfo[], isConnected = true) {
  let prefs = start
  const opened: (string | undefined)[] = []
  const ctl: Controls = {
    getPrefs: async () => prefs,
    savePrefs: async patch => (prefs = { ...prefs, ...patch }),
    models: async () => ({ models, isConnected }),
    openPanel: async menu => void opened.push(menu),
    cleanup: async () => 'cleaned',
  }
  return { ctl, opened, get prefs() { return prefs } }
}

// ---- /ollama ----

test('/ollama opens the panel or the model menu', async () => {
  const c = controls({ mode: 'off', model: null }, [])
  expect(await runOllamaCommand('', c.ctl)).toEqual({})
  expect(await runOllamaCommand('  model ', c.ctl)).toEqual({})
  expect(c.opened).toEqual([undefined, 'model'])
})

test('/ollama model accepts display or full names and validates when connected', async () => {
  const models = [model('llama3.1:8b'), model('gpt-oss:120b-cloud', { isCloud: true })]
  const c = controls({ mode: 'off', model: null }, models)
  expect((await runOllamaCommand('model gpt-oss:120b', c.ctl)).text).toContain('gpt-oss:120b')
  expect(c.prefs.model).toBe('gpt-oss:120b-cloud')
  expect((await runOllamaCommand('model llama3.1:8b', c.ctl)).text).toContain('llama3.1:8b')
  expect(c.prefs.model).toBe('llama3.1:8b')
  expect((await runOllamaCommand('model nope', c.ctl)).text).toContain('no model called "nope"')
  expect(c.prefs.model).toBe('llama3.1:8b')

  const offline = controls({ mode: 'off', model: null }, [], false)
  expect((await runOllamaCommand('model mystery:1b', offline.ctl)).text).toContain('not checked')
  expect(offline.prefs.model).toBe('mystery:1b')
})

test('/ollama modes, status, cleanup and usage', async () => {
  const c = controls({ mode: 'off', model: 'llama3.1:8b', fullEffort: 'high' }, [model('llama3.1:8b')])
  expect((await runOllamaCommand('full', c.ctl)).text).toBe('Ollama · Full · llama3.1:8b · effort High')
  expect((await runOllamaCommand('status', c.ctl)).text).toBe('Ollama · Full · llama3.1:8b · effort High')
  expect((await runOllamaCommand('subagent', c.ctl)).text).toBe('Ollama · Subagent · llama3.1:8b · effort Default')
  expect((await runOllamaCommand('full now', c.ctl)).text).toContain('takes no arguments')
  expect(c.prefs.mode).toBe('subagent')
  expect((await runOllamaCommand('off', c.ctl)).text).toBe('Ollama routing is Off')
  expect(c.prefs.model).toBe('llama3.1:8b')
  expect((await runOllamaCommand('cleanup', c.ctl)).text).toBe('cleaned')
  expect((await runOllamaCommand('what', c.ctl)).text).toContain('Usage: /ollama')
  expect(statusLine({ mode: 'full', model: null }, [])).toContain('no model yet')
})

// ---- context options and the window writer ----

test('context options: presets up to the model maximum, tagged default and running', async () => {
  const info = model('m', { contextLength: 262_144, defaultContext: 4096 })
  const { options, value } = buildContextOptions({ model: info, running: 131_072 })
  expect(options.map(o => o.label)).toEqual(['4K (Default)', '64K', '128K (running)', '256K'])
  expect(value).toBe(131_072)
  expect(buildContextOptions({ model: info, override: 100_000, appDefault: 8192 }).options.map(o => o.value)).toEqual([4096, 8192, 65_536, 100_000, 131_072, 262_144])
  expect(buildContextOptions({}).options).toEqual([{ label: 'Auto', value: 'auto' }])
  expect(buildContextOptions({ model: model('m', { contextLength: 131_072 }) }).options[0]).toEqual({ label: 'Auto', value: 'auto' })
  expect(buildContextOptions({ model: info, override: 65_536 }).value).toBe(65_536)
})

test('choosing the running or default length clears the override', async () => {
  const facts = { model: model('m', { defaultContext: 4096 }), running: 131_072 }
  expect(overrideAfterChoice(131_072, facts)).toBeUndefined()
  expect(overrideAfterChoice(4096, facts)).toBeUndefined()
  expect(overrideAfterChoice('auto', facts)).toBeUndefined()
  expect(overrideAfterChoice(65_536, facts)).toBe(65_536)
})

test('the window is the smaller of the routed window and the original, and is restored', async ($) => {
  const w = world($, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' })
  await applyWindow(w.$, [262_144])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('200000')
  await applyWindow(w.$, [65_536])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536')
  expect(await read(w.$, windowAtom)).toEqual({ original: '200000', written: '65536' })
  await applyWindow(w.$, [])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('200000')
  expect(await read(w.$, windowAtom)).toEqual({ original: null, written: null })
})

test('an env value someone else changed is left alone, and restore unsets what we set from nothing', async ($) => {
  const w = world($)
  await applyWindow(w.$, [65_536])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536')
  w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1234' // another mod writes it
  await applyWindow(w.$, [131_072])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1234')
  await restoreWindow(w.$)
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1234')

  const clean = world($)
  await applyWindow(clean.$, [65_536])
  await restoreWindow(clean.$)
  expect(clean.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined()
})

test('no window is written when auto-compact is off', async ($) => {
  const w = world($, { DISABLE_COMPACT: '1' })
  await applyWindow(w.$, [65_536])
  expect(w.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined()
})

// ---- worker rows ----

test('worker rows move starting -> running -> done / failed / stopped', async () => {
  let rows: WorkerRow[] = []
  rows = upsertWorker(rows, { agentId: 'a', model: 'm', task: 'Fix' })
  expect(rows[0]?.status).toBe('starting')
  rows = markRunning(addTokens(rows, 'a', 30), 'a')
  expect(rows[0]).toMatchObject({ status: 'running', tokens: 30, task: 'Fix' })
  rows = upsertWorker(rows, { agentId: 'b', model: 'm' })
  rows = upsertWorker(rows, { agentId: 'c', model: 'm' })
  rows = finishWorker(finishWorker(finishWorker(rows, 'a', { reason: 'answer', isAborted: false }), 'b', { reason: 'aborted', isAborted: true }), 'c', { reason: 'answer', isAborted: false })
  expect(rows.map(r => r.status)).toEqual(['done', 'stopped', 'done'])
  const failed = finishWorker(markError(upsertWorker([], { agentId: 'x', model: 'm' }), 'x', 'boom'), 'x', { reason: 'answer', isAborted: false })
  expect(failed[0]?.status).toBe('failed')
  expect(dropFinished([...rows, ...upsertWorker([], { agentId: 'd', model: 'm' })]).map(r => r.agentId)).toEqual(['d'])
})

test('worker rows are capped at 24, dropping finished ones first', async () => {
  let rows: WorkerRow[] = []
  for (let i = 0; i < MAX_WORKERS; i++) rows = upsertWorker(rows, { agentId: `w${i}`, model: 'm' })
  rows = finishWorker(rows, 'w5', { reason: 'answer', isAborted: false })
  rows = upsertWorker(rows, { agentId: 'new', model: 'm' })
  expect(rows).toHaveLength(MAX_WORKERS)
  expect(rows.some(r => r.agentId === 'w5')).toBe(false)
  expect(rows.some(r => r.agentId === 'new')).toBe(true)
})

// ---- routing choices and /model ----

test('routeFor follows the mode and never contacts Ollama while Off', async ($) => {
  const w = world($)
  const deps = makeDeps(w.$)
  await savePrefs(w.$, { mode: 'off', model: 'llama3.1:8b' })
  expect((await deps.routeFor(undefined)).model).toBe('')
  expect((await deps.routeFor('w1')).model).toBe('')
  expect(w.http).toEqual([])

  await savePrefs(w.$, { mode: 'subagent', subagentEffort: 'low', fullEffort: 'high' })
  expect((await deps.routeFor(undefined)).model).toBe('')
  expect(await deps.routeFor('w1')).toMatchObject({ role: 'subagent', model: 'llama3.1:8b', effort: 'low', base: 'http://127.0.0.1:11434' })

  await savePrefs(w.$, { mode: 'full' })
  expect(await deps.routeFor(undefined)).toMatchObject({ role: 'conversation', model: 'llama3.1:8b', effort: 'high' })
  expect((await deps.routeFor('w1')).model).toBe('llama3.1:8b')
})

test('an agent whose model is ollama or an Ollama id runs on Ollama in every mode; the rest follow the mode', async ($) => {
  const w = world($)
  const deps = makeDeps(w.$)
  w.store.set(STORE.catalog, [{ model: 'qwen3:8b', label: 'x', description: 'Local Ollama' }])
  await savePrefs(w.$, { mode: 'off', model: 'llama3.1:8b' })
  expect((await deps.routeFor('w1', 'ollama')).model).toBe('llama3.1:8b')
  expect((await deps.routeFor('w1', 'Ollama')).model).toBe('llama3.1:8b')
  expect((await deps.routeFor('w2', 'qwen3:8b')).model).toBe('qwen3:8b')
  expect((await deps.routeFor('w3', 'claude-haiku-5-5')).model).toBe('')
  expect((await deps.routeFor('w4', undefined)).model).toBe('')
  expect((await deps.routeFor(undefined, 'ollama')).model).toBe('')
  expect(w.http).toEqual([])
  await savePrefs(w.$, { mode: 'subagent' })
  expect((await deps.routeFor('w3', 'claude-haiku-5-5')).model).toBe('llama3.1:8b')
  expect((await deps.routeFor('w2', 'qwen3:8b')).model).toBe('qwen3:8b')
  expect((await deps.routeFor('w1', 'ollama')).model).toBe('llama3.1:8b')
  await savePrefs(w.$, { mode: 'full' })
  expect((await deps.routeFor('w3', 'claude-haiku-5-5')).model).toBe('llama3.1:8b')
  expect((await deps.routeFor(undefined)).model).toBe('llama3.1:8b')
})

test('an ollama agent shows Ollama <model> in /team at spawn; a Claude agent does not', async ($) => {
  const w = world($)
  await savePrefs(w.$, { mode: 'off', model: 'llama3.1:8b' })
  const spawn = (id: string, model: string) =>
    ollamaSpawn(w.$, { prompt: 'p', description: 'd', subagentType: 'x', model } as never, Object.assign(async () => ({ agentId: id, model }), { origin: { plugin: 'engine', tier: 'core' } }) as never)
  await spawn('a1', 'ollama')
  await spawn('a2', 'claude-haiku-5-5')
  const runs = (await read(w.$, agentsAtom)) as { agentId?: string; ollamaModel?: string }[]
  expect(runs.find(r => r.agentId === 'a1')?.ollamaModel).toBe('llama3.1:8b')
  expect(runs.find(r => r.agentId === 'a2')).toBeUndefined()
})

test('isOllamaModel knows the chat model and the saved catalog', async ($) => {
  const w = world($)
  const deps = makeDeps(w.$)
  await savePrefs(w.$, { model: 'llama3.1:8b' })
  w.store.set(STORE.catalog, [{ model: 'qwen3:8b', label: 'x', description: 'Local Ollama' }])
  expect(await deps.isOllamaModel('llama3.1:8b')).toBe(true)
  expect(await deps.isOllamaModel('qwen3:8b')).toBe(true)
  expect(await deps.isOllamaModel('claude-opus-5-5')).toBe(false)
})

test('picking an Ollama model in /model turns Full on; a Claude model ends Full', async ($) => {
  const w = world($)
  w.store.set(STORE.catalog, [{ model: 'qwen3:8b', label: 'x', description: 'Local Ollama' }])
  await followModelSwitch(w.$, 'qwen3:8b')
  expect(await getPrefs(w.$)).toMatchObject({ mode: 'full', model: 'qwen3:8b' })
  await followModelSwitch(w.$, 'claude-sonnet-5-5')
  expect((await getPrefs(w.$)).mode).toBe('off')
  expect((await getPrefs(w.$)).model).toBe('qwen3:8b')
  await savePrefs(w.$, { mode: 'subagent' })
  await followModelSwitch(w.$, 'claude-sonnet-5-5')
  expect((await getPrefs(w.$)).mode).toBe('subagent')
})
