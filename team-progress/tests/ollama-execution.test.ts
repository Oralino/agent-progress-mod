import { expect, test } from 'claude-code/testing'

import { makeExecution } from '../hooks/ollama/execution'
import { applyLean, leanDrop } from '../hooks/ollama/lean'
import {
  type Body,
  type Tool,
  failureText,
  isAuxiliary,
  isConversation,
  rebuildContinuation,
  sameModel,
  shapeForOllama,
  withoutUnsignedThinking,
} from '../hooks/ollama/request'
import type { ExecutionDeps, ModelInfo, Route } from '../hooks/ollama/types'

const BILLING = { type: 'text', text: 'x-anthropic-billing-header: cc_version=1' }
const INFO: ModelInfo = { name: 'llama3.1:8b', label: 'Ollama · llama3.1:8b', isCloud: false, efforts: ['low', 'high'], contextLength: 131072 }
const THINKER: ModelInfo = { ...INFO, name: 'qwen3:8b', efforts: ['on', 'off'] }
const TOOL = { name: 'Read', description: 'read', input_schema: { type: 'object' } }

function conversation(extra: Partial<Body> = {}): Body {
  return {
    model: 'claude-sonnet-5-5',
    system: [BILLING, { type: 'text', text: 'You are Claude Code.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [TOOL],
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    ...extra,
  }
}

type Call = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: unknown } }

/** A stand-in for the engine's `next` at http.fetch: records what went down, answers `status`. */
function fetchNext(calls: Call[], status = 200, origin = 'engine') {
  const f = (e: Call) => {
    calls.push(e)
    return Promise.resolve({ value: { ok: status < 300, status, headers: {}, text: status < 300 ? '' : 'boom', isStreaming: true as const } })
  }
  return Object.assign(f, { origin: { plugin: origin, tier: 'core' }, signal: new AbortController().signal })
}

/** A stand-in for `next` at turn.step: streams one text chunk and returns a result with usage. */
function stepNext() {
  const result = {
    turnId: 't1',
    index: 0,
    answer: 'ok',
    toolUses: [],
    stopReason: 'end_turn',
    usage: { model: 'x', input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }
  const f = () => {
    let settle: (r: typeof result) => void = () => {}
    const done = new Promise<typeof result>(r => (settle = r))
    const gen = (async function* () {
      yield { kind: 'text', index: 0, text: 'ok' }
      settle(result)
      return result
    })()
    return Object.assign(gen, { result: done })
  }
  return Object.assign(f, { origin: { plugin: 'engine', tier: 'core' }, signal: new AbortController().signal })
}

/** A hand-made `$` with just the services the core calls, backed by a plain map. */
function services(history: unknown[] = []) {
  const store = new Map<string, unknown>()
  const logs: string[] = []
  const $ = {
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
    },
    clock: { now: async () => 1_000 },
    env: { get: async () => undefined },
    ui: { log: (text: string) => void logs.push(text) },
    session: { messages: async () => history },
  }
  return { $, store, logs }
}

function deps(route: Partial<Route>, overrides: Partial<ExecutionDeps> = {}) {
  const failures: string[] = []
  const accepted: string[] = []
  const usage: number[] = []
  const fallbacks: string[] = []
  const full: Route = { chatId: 'c1', role: 'conversation', model: 'llama3.1:8b', base: 'http://127.0.0.1:11434', ...route }
  const d: ExecutionDeps = {
    routeFor: async agentId => ({ ...full, role: agentId ? 'subagent' : 'conversation' }),
    isOllamaModel: async m => m === 'llama3.1:8b',
    isOn: async () => true,
    onFallback: async label => {
      fallbacks.push(label)
    },
    onAccepted: async r => {
      accepted.push(r.model)
    },
    onFailed: async (_r, _a, m) => {
      failures.push(m)
    },
    onUsage: async (_r, _a, u) => {
      usage.push(u.outputTokens)
    },
    show: async (_b, name) => (name === 'qwen3:8b' ? THINKER : name === 'llama3.1:8b' ? INFO : { error: 'model not found' }),
    ...overrides,
  }
  return { d, failures, accepted, usage, fallbacks }
}

const ENGINE_URL = 'https://api.anthropic.com/v1/messages?beta=true'

/** Runs one step (turn.step drained) so the loop has a route, then one fetch inside it. */
async function inStep($: unknown, ex: ReturnType<typeof makeExecution>, body: Body, calls: Call[], opts: { status?: number; agentId?: string; headers?: Record<string, string> } = {}) {
  const stepEvent = { turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, agentId: opts.agentId }
  const gen = ex.step($ as never, stepEvent as never, stepNext() as never) as AsyncGenerator<unknown, unknown>
  await gen.next() // the step has begun: the route is chosen, the first chunk is out
  const headers = { 'content-type': 'application/json', 'x-api-key': 'secret', ...(opts.agentId ? { 'x-claude-code-agent-id': opts.agentId } : {}), ...opts.headers }
  const res = await ex.fetch($ as never, { url: ENGINE_URL, init: { method: 'POST', headers, body: JSON.stringify(body) } } as never, fetchNext(calls, opts.status) as never)
  while (!(await gen.next()).done) {
    // drain
  }
  return res as { deny?: string; value?: { ok: boolean } }
}

// ---- pure helpers ----

test('auxiliary requests are told apart by header and by tools', async () => {
  expect(isAuxiliary({ 'anthropic-beta': 'x,auto-mode-classifier-2026' }, {})).toBe(true)
  expect(isAuxiliary({ 'X-Claude-Code-Request-Class': 'auxiliary' }, {})).toBe(true)
  expect(isAuxiliary({ 'x-claude-1p-request-class': 'summary-extraction' }, {})).toBe(true)
  expect(isAuxiliary({}, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] })).toBe(true)
  expect(isAuxiliary({}, conversation())).toBe(false)
  expect(isConversation(conversation())).toBe(true)
  expect(isConversation({ system: 'plain' })).toBe(false)
  expect(isConversation({ thread: { type: 'continue' } })).toBe(true)
})

test('models match without the [1m] suffix, and default matches any step', async () => {
  expect(sameModel('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(true)
  expect(sameModel('default', 'claude-opus-5-5')).toBe(true)
  expect(sameModel('claude-haiku-5-5', 'claude-opus-5-5')).toBe(false)
  expect(sameModel(undefined, 'claude-opus-5-5')).toBe(false)
})

test('the body for Ollama drops billing, server tools and Claude thinking, and sets the model', async () => {
  const body = conversation({ tools: [TOOL, { type: 'code_execution_20250825', name: 'code' }, { type: 'web_search_20250305', name: 'web_search', allowed_domains: [] }] })
  const out = shapeForOllama(body, { model: 'llama3.1:8b', info: INFO, isOllamaComBase: false })
  if ('error' in out) throw new Error(out.error)
  expect(out.body.model).toBe('llama3.1:8b')
  expect(out.body.system).toBe('You are Claude Code.')
  expect(out.body.tools).toEqual([TOOL, { type: 'web_search_20250305', name: 'web_search' }])
  expect(out.body.thinking).toBe(undefined)
  expect(out.body.output_config).toBe(undefined)
  const limited = shapeForOllama(conversation({ tools: [{ type: 'web_search_20250305', allowed_domains: ['a.com'] }] }), { model: 'm', info: INFO, isOllamaComBase: false })
  expect('error' in limited).toBe(true)
})

test('effort goes out only when the model takes it; on/off become thinking', async () => {
  const named = shapeForOllama(conversation(), { model: 'llama3.1:8b', effort: 'high', info: INFO, isOllamaComBase: false })
  const unknown = shapeForOllama(conversation(), { model: 'llama3.1:8b', effort: 'max', info: INFO, isOllamaComBase: false })
  const on = shapeForOllama(conversation(), { model: 'qwen3:8b', effort: 'on', info: THINKER, isOllamaComBase: false })
  const off = shapeForOllama(conversation(), { model: 'qwen3:8b', effort: 'off', info: THINKER, isOllamaComBase: false })
  const cloud = shapeForOllama(conversation(), { model: 'gpt-oss:120b-cloud', info: INFO, isOllamaComBase: true })
  if ('error' in named || 'error' in unknown || 'error' in on || 'error' in off || 'error' in cloud) throw new Error('shape failed')
  expect(named.body.output_config).toEqual({ effort: 'high' })
  expect(unknown.body.output_config).toBe(undefined)
  expect(on.body.thinking).toEqual({ type: 'enabled' })
  expect(off.body.thinking).toEqual({ type: 'disabled' })
  expect(cloud.body.model).toBe('gpt-oss:120b')
})

test('a continuation is rebuilt when tool ids match and refused when they do not', async () => {
  const last = conversation()
  const reply = { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] }
  const incoming = { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x' }] }
  const ok = rebuildContinuation({ model: 'm', thread: { type: 'continue' }, messages: [incoming] }, { last, history: [...(last.messages ?? []), reply, incoming] })
  if ('error' in ok) throw new Error(ok.error)
  expect(ok.body.messages?.length).toBe(3)
  expect(ok.body.thread).toBe(undefined)
  expect(ok.body.tools).toEqual([TOOL])

  const wrong = { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'other', content: 'x' }] }
  const bad = rebuildContinuation({ thread: { type: 'continue' }, messages: [wrong] }, { last, history: [reply] })
  expect('error' in bad && bad.error.startsWith('history')).toBe(true)

  const fromHistory = rebuildContinuation({ thread: { type: 'continue' }, messages: [incoming] }, { template: { system: 'sys', tools: [TOOL] }, history: [...(last.messages ?? []), reply, incoming] })
  if ('error' in fromHistory) throw new Error(fromHistory.error)
  expect(fromHistory.body.messages?.length).toBe(3)
  expect(fromHistory.body.system).toBe('sys')
})

test('unsigned thinking is dropped before a request goes to Claude', async () => {
  const body: Body = { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'thinking', thinking: 'y', signature: 's' }, { type: 'text', text: 'a' }] }] }
  const out = withoutUnsignedThinking(body)
  expect(out.changed).toBe(true)
  expect(out.body.messages?.[0]?.content.length).toBe(2)
  expect(withoutUnsignedThinking(conversation()).changed).toBe(false)
})

test('failures are worded by status', async () => {
  expect(failureText(undefined, 'http://h:1', 'm')).toContain('not reachable at http://h:1')
  expect(failureText(429, 'b', 'm')).toContain('rate limit')
  expect(failureText(401, 'b', 'm')).toContain('sign-in')
  expect(failureText(404, 'b', 'm')).toContain('not found')
  expect(failureText(413, 'b', 'm')).toContain('too large')
  expect(failureText(503, 'b', 'm')).toContain('unavailable')
})

// ---- handlers ----

test('a routed request goes to Ollama with fresh headers and no Claude key', async () => {
  const { $ } = services()
  const { d, accepted } = deps({})
  const ex = makeExecution(d)
  const calls: Call[] = []
  const res = await inStep($, ex, conversation(), calls)
  expect(res.value?.ok).toBe(true)
  expect(calls[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(calls[0]?.init?.headers).toEqual({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01' })
  expect(JSON.parse(String(calls[0]?.init?.body)).model).toBe('llama3.1:8b')
  expect(accepted).toEqual(['llama3.1:8b'])
})

test('off mode leaves the request untouched', async () => {
  const { $ } = services()
  const { d } = deps({ model: '' })
  const ex = makeExecution(d)
  const calls: Call[] = []
  const body = conversation()
  await inStep($, ex, body, calls)
  expect(calls[0]?.url).toBe(ENGINE_URL)
  expect(calls[0]?.init?.body).toBe(JSON.stringify(body))
})

test('auxiliary and other-model requests stay on Claude untouched', async () => {
  const { $ } = services()
  const { d } = deps({})
  const ex = makeExecution(d)
  const calls: Call[] = []
  await inStep($, ex, conversation(), calls, { headers: { 'x-claude-code-request-class': 'auxiliary' } })
  await inStep($, ex, conversation({ model: 'claude-haiku-5-5' }), calls)
  expect(calls.map(c => c.url)).toEqual([ENGINE_URL, ENGINE_URL])
})

test('a request from another plugin is never touched', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({}).d)
  const calls: Call[] = []
  const e = { url: ENGINE_URL, init: { method: 'POST', body: JSON.stringify(conversation()) } }
  await ex.fetch($ as never, e as never, fetchNext(calls, 200, 'someone') as never)
  expect(calls[0]).toBe(e)
})

test('a second conversation request in the same step is denied (replay guard)', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({}).d)
  const calls: Call[] = []
  const stepEvent = { turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 }
  const gen = ex.step($ as never, stepEvent as never, stepNext() as never) as AsyncGenerator<unknown, unknown>
  await gen.next()
  const send = () => ex.fetch($ as never, { url: ENGINE_URL, init: { method: 'POST', headers: {}, body: JSON.stringify(conversation()) } } as never, fetchNext(calls) as never)
  const first = (await send()) as { value?: { ok: boolean } }
  const second = (await send()) as { deny?: string }
  expect(first.value?.ok).toBe(true)
  expect(second.deny).toContain('already answered')
  expect(calls.length).toBe(1)
})

test('a retry after a failed routed request repeats the real failure', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({}).d)
  const calls: Call[] = []
  const stepEvent = { turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 }
  const gen = ex.step($ as never, stepEvent as never, stepNext() as never) as AsyncGenerator<unknown, unknown>
  await gen.next()
  const send = () => ex.fetch($ as never, { url: ENGINE_URL, init: { method: 'POST', headers: {}, body: JSON.stringify(conversation()) } } as never, fetchNext(calls, 429) as never)
  const first = (await send()) as { deny?: string }
  const second = (await send()) as { deny?: string }
  expect(first.deny).toBeTruthy()
  expect(second.deny).toBe(first.deny)
  expect(second.deny).not.toContain('already answered')
  expect(calls.length).toBe(1)
})

test('an Ollama failure is denied with a notice and never sent to Claude', async () => {
  const { $, logs } = services()
  const { d, failures } = deps({})
  const ex = makeExecution(d)
  const calls: Call[] = []
  const res = await inStep($, ex, conversation(), calls, { status: 503 })
  expect(res.deny).toContain('unavailable')
  expect(failures.length).toBe(1)
  expect(logs.length).toBe(1)
  expect(calls.length).toBe(1)
  expect(calls[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')

  const missing = makeExecution(deps({ model: 'nope' }).d)
  const calls2: Call[] = []
  const res2 = await inStep($, missing, conversation(), calls2)
  expect(res2.deny).toContain('model not found')
  expect(calls2.length).toBe(0)
})

test('an Ollama model with no active route is denied', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({ model: '' }).d)
  const calls: Call[] = []
  const res = await inStep($, ex, conversation({ model: 'llama3.1:8b' }), calls)
  expect(res.deny).toContain('could not be used')
  expect(res.deny).not.toContain('/model')
  expect(res.deny).toContain('/ollama status')
  expect(calls.length).toBe(0)
})

test('a subagent is routed by its agent id header and reports usage', async () => {
  const { $ } = services()
  const { d, usage } = deps({})
  const ex = makeExecution(d)
  const calls: Call[] = []
  await ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'engineer' } as never, Object.assign(async () => ({ agentId: 'w1', model: 'claude-sonnet-5-5' }), { origin: { plugin: 'engine', tier: 'core' } }) as never)
  const res = await inStep($, ex, conversation(), calls, { agentId: 'w1' })
  expect(res.value?.ok).toBe(true)
  expect(calls[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(usage).toEqual([20])
})

test('a thread continuation is rebuilt from the last request and the transcript', async () => {
  const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] }
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x' }] }
  const { $ } = services([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, reply, result])
  const ex = makeExecution(deps({}).d)
  const calls: Call[] = []
  await inStep($, ex, conversation(), calls)
  const stepEvent = { turnId: 't1', index: 1, model: 'claude-sonnet-5-5', messageCount: 3 }
  const gen = ex.step($ as never, stepEvent as never, stepNext() as never) as AsyncGenerator<unknown, unknown>
  await gen.next()
  const cont = { model: 'claude-sonnet-5-5', thread: { type: 'continue' }, messages: [result] }
  const res = (await ex.fetch($ as never, { url: ENGINE_URL, init: { method: 'POST', headers: {}, body: JSON.stringify(cont) } } as never, fetchNext(calls) as never)) as { value?: { ok: boolean } }
  expect(res.value?.ok).toBe(true)
  const sent = JSON.parse(String(calls[1]?.init?.body)) as Body
  expect(sent.messages?.length).toBe(3)
  expect(sent.thread).toBe(undefined)
  expect(sent.tools).toEqual([TOOL])
})

test("a new subagent's first request marked as a thread is sent whole, not rebuilt", async () => {
  // The transcript holds only the brief; there is no reply yet to rebuild from.
  const { $ } = services([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  const { d, failures } = deps({})
  const ex = makeExecution(d)
  const calls: Call[] = []
  await inStep($, ex, conversation({ thread: { type: 'continue' } }), calls, { agentId: 'w1' })
  expect(failures).toEqual([])
  expect(calls.length).toBe(1)
  const sent = JSON.parse(calls[0]!.init!.body as string) as Body
  expect(sent.model).toBe('llama3.1:8b')
  expect(sent.thread).toBe(undefined)
  expect(sent.messages?.length).toBe(1)
})

const SPAWN_ORIGIN = { origin: { plugin: 'engine', tier: 'core' } }

/** A routeFor like register.tsx's with Ollama on: only `ollama` or an Ollama id routes, and never the conversation. */
function byModel(): ExecutionDeps['routeFor'] {
  return async (agentId, agentModel) => ({
    chatId: 'c1',
    role: agentId ? 'subagent' : 'conversation',
    model: !agentId ? '' : agentModel === 'ollama' ? 'llama3.1:8b' : agentModel === 'qwen3:8b' ? 'qwen3:8b' : '',
    base: 'http://127.0.0.1:11434',
  })
}

test('with Ollama on, an agent with model ollama goes to Ollama and is never sent to Claude; a Claude one stays', async () => {
  const { $ } = services()
  const { d, accepted } = deps({}, { routeFor: byModel() })
  const ex = makeExecution(d)
  const spawn = (id: string, agentModel: string, resolved: string) =>
    ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'engineer', model: agentModel } as never, Object.assign(async () => ({ agentId: id, model: resolved }), SPAWN_ORIGIN) as never)
  await spawn('w1', 'ollama', 'claude-sonnet-5-5')
  await spawn('w2', 'claude-haiku-5-5', 'claude-haiku-5-5')
  const calls: Call[] = []
  // The engine sends body.model "ollama" for such an agent; the step model is the same.
  const stepOf = async (agentId: string, model: string) => {
    const body = conversation({ model, tools: manyTools() })
    const stepEvent = { turnId: 't1', index: 0, model, messageCount: 1, agentId }
    const gen = ex.step($ as never, stepEvent as never, stepNext() as never) as AsyncGenerator<unknown, unknown>
    await gen.next()
    const headers = { 'content-type': 'application/json', 'x-claude-code-agent-id': agentId }
    await ex.fetch($ as never, { url: ENGINE_URL, init: { method: 'POST', headers, body: JSON.stringify(body) } } as never, fetchNext(calls) as never)
    while (!(await gen.next()).done) {
      // drain
    }
  }
  await stepOf('w1', 'ollama')
  await stepOf('w2', 'claude-haiku-5-5')
  expect(calls[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect((JSON.parse(calls[0]!.init!.body as string) as Body).model).toBe('llama3.1:8b')
  expect(calls[1]?.url).toBe(ENGINE_URL)
  const claude = JSON.parse(calls[1]!.init!.body as string) as Body
  expect(claude.model).toBe('claude-haiku-5-5')
  expect(claude.tools?.some(t => t.name === 'Artifact')).toBe(false) // lean still applies
  expect(accepted).toEqual(['llama3.1:8b'])
})

test('a specific Ollama id routes to that id; a plain Claude agent is not routed', async () => {
  const { $ } = services()
  const routed: string[] = []
  const { d } = deps({}, {
    routeFor: async (id, m) => {
      const r = await byModel()(id, m)
      routed.push(r.model)
      return r
    },
  })
  const ex = makeExecution(d)
  const spawn = (id: string, model: string) => ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'x', model } as never, Object.assign(async () => ({ agentId: id, model }), SPAWN_ORIGIN) as never)
  await spawn('a', 'qwen3:8b')
  await spawn('b', 'claude-haiku-5-5')
  await spawn('c', 'ollama')
  expect(routed).toEqual(['qwen3:8b', '', 'llama3.1:8b'])
})

test('a fork found by e.fork is left alone by Lean, and its spawn model reaches routeFor', async () => {
  const { $ } = services()
  const seen: (string | undefined)[] = []
  const { d } = deps({ model: '' }, { routeFor: async (_id, m) => (seen.push(m), { chatId: 'c1', role: 'subagent', model: '', base: 'b' }) })
  const ex = makeExecution(d)
  await ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'general-purpose', fork: true, model: 'ollama' } as never, Object.assign(async () => ({ agentId: 'f1', model: 'claude-opus-5-5' }), SPAWN_ORIGIN) as never)
  const calls: Call[] = []
  await inStep($, ex, conversation({ tools: manyTools() }), calls, { agentId: 'f1' })
  expect((JSON.parse(calls[0]!.init!.body as string) as Body).tools?.length).toBe(manyTools().length)
  expect(seen).toEqual(['ollama'])
})

test('several system blocks reach Ollama as one system prompt', () => {
  const body = conversation({ system: [BILLING, { type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }] })
  const out = shapeForOllama(body, { model: 'qwen', info: { name: 'qwen', label: '', isCloud: false, efforts: [] }, isOllamaComBase: false })
  if ('error' in out) throw new Error(out.error)
  expect(out.body.system).toBe('One.\n\nTwo.')
})

test('system messages inside the conversation fold into the top system prompt, and Claude-only fields are dropped', () => {
  const body = conversation({
    system: [BILLING, { type: 'text', text: 'Top.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'brief' }] },
      { role: 'system', content: [{ type: 'text', text: 'Later rules.' }] },
    ],
    metadata: { user_id: 'x' },
    data_flow: {},
    diagnostics: {},
    context_management: {},
  })
  const out = shapeForOllama(body, { model: 'qwen', info: { name: 'qwen', label: '', isCloud: false, efforts: [] }, isOllamaComBase: false })
  if ('error' in out) throw new Error(out.error)
  expect(out.body.system).toBe('Top.\n\nLater rules.')
  expect(out.body.messages?.map(m => m.role)).toEqual(['user'])
  expect(out.body.metadata).toBe(undefined)
  expect(out.body.data_flow).toBe(undefined)
  expect(out.body.context_management).toBe(undefined)
})

// ---- lean subagent requests ----

function manyTools(extra: string[] = []): Tool[] {
  const names = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'PowerShell', 'ToolSearch', 'SubagentHandback', 'Artifact', 'AskUserQuestion',
    'mcp__team-progress__step', 'mcp__Claude_Browser__navigate', 'mcp__Claude_Browser__read_page', 'mcp__ccd_turn__wrap_up', 'mcp__visualize__show_widget', ...extra]
  return names.map(name => ({ name, description: 'd', input_schema: { type: 'object' } }))
}

test('lean drops app, UI and connector tools the brief does not name, and keeps the working tools', () => {
  const drop = leanDrop(manyTools(), 'Fix the login bug')
  expect(drop && [...drop].sort()).toEqual(['Artifact', 'AskUserQuestion', 'mcp__Claude_Browser__navigate', 'mcp__Claude_Browser__read_page', 'mcp__ccd_turn__wrap_up', 'mcp__visualize__show_widget'])
  const named = leanDrop(manyTools(), 'Check the page with mcp__Claude_Browser__navigate and use Artifact')
  expect(named?.has('mcp__Claude_Browser__navigate')).toBe(false)
  expect(named?.has('mcp__Claude_Browser__read_page')).toBe(false) // same connector
  expect(named?.has('Artifact')).toBe(false)
  expect(leanDrop(manyTools(), 'use mcp__Claude_Browser for it')?.has('mcp__Claude_Browser__read_page')).toBe(false) // connector named alone
  expect(leanDrop(manyTools().slice(0, 5), 'x')).toBe(null) // a short, chosen list stays
})

test('lean never drops a tool that appears later, a forced tool, or the cache marker', () => {
  const drop = new Set(['Artifact'])
  const later = applyLean({ tools: [...manyTools(), { name: 'mcp__new__tool', input_schema: {} }] }, drop).body
  expect(later.tools?.some(t => t.name === 'mcp__new__tool')).toBe(true)
  expect(later.tools?.some(t => t.name === 'Artifact')).toBe(false)
  const forced = applyLean({ tools: manyTools(), tool_choice: { type: 'tool', name: 'Artifact' } }, drop)
  expect(forced.changed).toBe(false)
  const tools = [{ name: 'Bash', input_schema: {} }, { name: 'Artifact', input_schema: {}, cache_control: { type: 'ephemeral' } }]
  const moved = applyLean({ tools }, drop).body
  expect(moved.tools).toEqual([{ name: 'Bash', input_schema: {}, cache_control: { type: 'ephemeral' } }])
})

test('a Claude subagent request is sent lean; the main conversation and forks are not', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({ model: '' }).d)
  const calls: Call[] = []
  await inStep($, ex, conversation({ tools: manyTools() }), calls, { agentId: 'w1' })
  await inStep($, ex, conversation({ tools: manyTools() }), calls)
  const worker = JSON.parse(calls[0]!.init!.body as string) as Body
  expect(worker.tools?.some(t => t.name === 'Artifact')).toBe(false)
  expect(worker.tools?.some(t => t.name === 'Bash')).toBe(true)
  expect(calls[1]).toEqual(expect.objectContaining({ url: ENGINE_URL }))
  expect((JSON.parse(calls[1]!.init!.body as string) as Body).tools?.length).toBe(manyTools().length)

  const spawnNext = Object.assign(async () => ({ agentId: 'f1', model: 'claude-opus-5-5' }), { origin: { plugin: 'engine', tier: 'core' } })
  await ex.spawn($ as never, { subagentType: 'fork', prompt: 'p', description: 'd' } as never, spawnNext as never)
  const forkCalls: Call[] = []
  await inStep($, ex, conversation({ tools: manyTools() }), forkCalls, { agentId: 'f1' })
  expect((JSON.parse(forkCalls[0]!.init!.body as string) as Body).tools?.length).toBe(manyTools().length)
})

test('a subagent keeps the same tools on later requests, and one first seen mid-thread is left alone', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({ model: '' }).d)
  const calls: Call[] = []
  await inStep($, ex, conversation({ tools: manyTools() }), calls, { agentId: 'w1' })
  const later = conversation({ tools: manyTools(), messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] })
  await inStep($, ex, later, calls, { agentId: 'w1' })
  await inStep($, ex, later, calls, { agentId: 'w2' })
  const sent = calls.map(c => (JSON.parse(c.init!.body as string) as Body).tools?.length)
  expect(sent[0]).toBe(sent[1])
  expect(sent[2]).toBe(manyTools().length)
})

test('a stopped Ollama is reported in plain words, and the request is not sent to Claude', async () => {
  const { $ } = services()
  const { d, failures } = deps({}, { show: async () => ({ error: 'ECONNREFUSED: Unable to connect', isUnreachable: true as const }) })
  const ex = makeExecution(d)
  const calls: Call[] = []
  const res = await inStep($, ex, conversation(), calls, { agentId: 'w1' })
  expect(calls.length).toBe(0)
  expect(res.deny).toContain('Ollama not reachable at http://127.0.0.1:11434')
  expect(res.deny).toContain('/ollama off')
  expect(failures.length).toBe(1)
})

test('with Ollama off, an agent spawned with model ollama is passed on as sonnet and noted once', async () => {
  const { $ } = services()
  const { d, fallbacks } = deps({ model: '' }, { isOn: async () => false })
  const ex = makeExecution(d)
  const seen: (string | undefined)[] = []
  const next = Object.assign(async (e: { model?: string }) => (seen.push(e.model), { agentId: 'w1', model: 'claude-sonnet-5-5' }), SPAWN_ORIGIN)
  await ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'ollama-worker', model: 'ollama' } as never, next as never)
  await ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'engineer', model: 'claude-haiku-5-5' } as never, next as never)
  expect(seen).toEqual(['sonnet', 'claude-haiku-5-5'])
  expect(fallbacks).toEqual(['ollama-worker'])
})

test('with Ollama off, a request naming ollama is sent to Sonnet with one notice per agent', async () => {
  const { $ } = services()
  const { d, fallbacks, failures } = deps({ model: '' }, { isOn: async () => false })
  const ex = makeExecution(d)
  const calls: Call[] = []
  const res = await inStep($, ex, conversation({ model: 'ollama' }), calls, { agentId: 'w9' })
  await inStep($, ex, conversation({ model: 'ollama' }), calls, { agentId: 'w9' })
  expect(res.value?.ok).toBe(true)
  expect(failures.length).toBe(0)
  expect(calls[0]?.url).toBe(ENGINE_URL)
  expect((JSON.parse(calls[0]!.init!.body as string) as Body).model).toBe('claude-sonnet-5-5')
  expect(fallbacks.length).toBe(1)
})

test('with Ollama on, the conversation is never routed', async () => {
  const { $ } = services()
  const ex = makeExecution(deps({}, { routeFor: byModel() }).d)
  const calls: Call[] = []
  await inStep($, ex, conversation(), calls)
  expect(calls[0]?.url).toBe(ENGINE_URL)
})

test('an agent swapped to Sonnet at spawn gets no second notice from its requests', async () => {
  const { $ } = services()
  const { d, fallbacks } = deps({ model: '' }, { isOn: async () => false })
  const ex = makeExecution(d)
  const next = Object.assign(async () => ({ agentId: 'w5', model: 'claude-sonnet-5-5' }), SPAWN_ORIGIN)
  await ex.spawn($ as never, { prompt: 'p', description: 'd', subagentType: 'ollama-worker', model: 'ollama' } as never, next as never)
  await inStep($, ex, conversation({ model: 'ollama' }), [], { agentId: 'w5' })
  expect(fallbacks).toEqual(['ollama-worker'])
})

test('an auxiliary request naming an Ollama model goes to Sonnet in either mode', async () => {
  for (const on of [true, false]) {
    const { $ } = services()
    const ex = makeExecution(deps({ model: '' }, { isOn: async () => on }).d)
    const calls: Call[] = []
    const res = await inStep($, ex, conversation({ model: 'ollama' }), calls, { agentId: 'w6', headers: { 'X-Claude-Code-Request-Class': 'auxiliary' } })
    expect(res.deny).toBeUndefined()
    expect((JSON.parse(calls[0]!.init!.body as string) as Body).model).toBe('claude-sonnet-5-5')
  }
})
