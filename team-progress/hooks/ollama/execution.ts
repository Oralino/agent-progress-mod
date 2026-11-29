// The routing core: per-loop route snapshots (turn.step, agent.spawn), the http.fetch handler that
// sends a routed Messages request to Ollama instead of Claude, and turn.complete cleanup.
// register.tsx wires the four handlers from makeExecution; everything else it needs comes in deps.

import type { EngineInterface, EventName, Hook } from 'claude-code'

import { isOllamaCom } from './address'
import { isOllamaAlias } from './catalog'
import { applyLean, briefOf, isOpeningRequest, leanDrop } from './lean'
import {
  type Body,
  type Message,
  type Template,
  failureText,
  header,
  isAuxiliary,
  isConversation,
  isMessagesUrl,
  rebuildContinuation,
  sameModel,
  shapeForOllama,
  templateOf,
  withoutUnsignedThinking,
} from './request'
import { type ExecutionDeps, type ModelInfo, type Route, STORE } from './types'

const MAIN = 'main'
/** Sonnet; used when an agent's definition names Ollama while Ollama is off. */
const FALLBACK_MODEL = 'claude-sonnet-5-5'
const MAX_TEMPLATES = 8
const SHOW_TTL_MS = 60_000

/** One loop's state: the route it took at its start and how the current step's request went. */
type LoopState = {
  route: Route
  turnId: string
  stepModel: string
  outcome: 'none' | 'accepted' | 'failed'
  hasLoggedFailure: boolean
  /** The reason the step's routed request failed, repeated to an engine retry in the same step. */
  failure?: string
}

/** The arguments of a hook for `event`: ($, e, next). */
type HookArgs<K extends EventName> = Parameters<Hook<K>>

type Deny = { deny: string; value?: undefined }

/** The in-memory state the handlers share; one per process (a restart starts each loop fresh, templates come back from the store). */
export type ExecState = {
  loops: Map<string, LoopState>
  /** The last whole request each loop sent, in engine form, for rebuilding continuations. */
  lastWhole: Map<string, { chatId: string; body: Body }>
  templates: Map<string, string>
  shown: Map<string, { at: number; info: ModelInfo }>
  /** Set once a request was accepted by Ollama; only then can Claude-bound history hold unsigned thinking. */
  hasUsedOllama?: boolean
  /** Per subagent: the tools it drops (lean.ts), fixed at its first request; null = left as it is. */
  lean: Map<string, Set<string> | null>
  /** Per subagent: the model it was spawned with (capped), so a step first seen elsewhere is still routed by it. */
  models: Map<string, string>
  /** Forks share their parent's prompt cache, so their tools are never trimmed. */
  forks: Set<string>
  /** Per agent: the name shown in the "ran on Sonnet" notice, and whether that notice was already given. */
  labels: Map<string, string>
  noted: Set<string>
  /** The person turned lean subagent requests off (`/team lean off`). */
  isLeanOff?: boolean
}

/** A fresh, empty state. */
export function newExecState(): ExecState {
  return { loops: new Map(), lastWhole: new Map(), templates: new Map(), shown: new Map(), lean: new Map(), models: new Map(), forks: new Set(), labels: new Map(), noted: new Set() }
}

/** Runs an injected callback without letting its failure reach the engine. */
async function safe(work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch {
    // The view is best effort; routing goes on.
  }
}

/** Picks (or keeps) the loop's route at a step. Main: once per turn. A worker: once per life. */
async function beginStep(deps: ExecutionDeps, st: ExecState, e: { turnId: string; model: string; agentId?: string }): Promise<LoopState> {
  const loop = e.agentId ?? MAIN
  let state = st.loops.get(loop)
  const isNewTurn = !state || state.turnId !== e.turnId
  if (!state || (e.agentId === undefined && isNewTurn)) {
    state = { route: await deps.routeFor(e.agentId, e.agentId === undefined ? undefined : st.models.get(e.agentId)), turnId: e.turnId, stepModel: e.model, outcome: 'none', hasLoggedFailure: false }
    st.loops.set(loop, state)
  }
  if (isNewTurn) {
    state.turnId = e.turnId
    state.hasLoggedFailure = false
  }
  state.stepModel = e.model
  state.outcome = 'none'
  return state
}

/** Model details from Ollama, cached a minute so each request does not ask again. */
async function showCached(deps: ExecutionDeps, st: ExecState, base: string, name: string, now: number): Promise<ModelInfo | { error: string; isUnreachable?: true }> {
  const key = `${base}|${name}`
  const hit = st.shown.get(key)
  if (hit && now - hit.at < SHOW_TTL_MS) return hit.info
  const info = await deps.show(base, name)
  if (!('error' in info)) st.shown.set(key, { at: now, info })
  return info
}

/** Keeps a loop's system prompt and tools (memory and store, at most 8 kept) when they changed. */
async function saveTemplate(st: ExecState, $: EngineInterface, chatId: string, loop: string, body: Body): Promise<void> {
  const template = templateOf(body)
  if (!template) return
  const key = STORE.template(chatId, loop)
  const text = JSON.stringify(template)
  if (st.templates.get(key) === text) return
  st.templates.set(key, text)
  await $.store.set(key, { version: 1, template })
  const raw = await $.store.get(STORE.templateIndex)
  const index = (Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : []).filter(k => k !== key)
  index.push(key)
  while (index.length > MAX_TEMPLATES) {
    const old = index.shift()
    if (old) {
      st.templates.delete(old)
      await $.store.delete(old)
    }
  }
  await $.store.set(STORE.templateIndex, index)
}

/** The saved template for a loop, from memory or the store; undefined when none. */
async function loadTemplate(st: ExecState, $: EngineInterface, chatId: string, loop: string): Promise<Template | undefined> {
  const key = STORE.template(chatId, loop)
  const text = st.templates.get(key)
  if (text) return JSON.parse(text) as Template
  const raw = (await $.store.get(key)) as { version?: number; template?: Template } | undefined
  return raw?.version === 1 ? raw.template : undefined
}

/** The loop's transcript in Messages API form; a worker the session cannot read gives []. */
async function readHistory($: EngineInterface, loop: string, last?: number): Promise<Message[]> {
  const args = loop === MAIN ? { as: 'api' as const, ...(last ? { last } : {}) } : { as: 'api' as const, agentId: loop, ...(last ? { last } : {}) }
  const rows = await $.session.messages(args)
  return Array.isArray(rows) ? (rows as unknown as Message[]) : []
}

/**
 * True when a thread request is the loop's first: we sent nothing for it yet and its transcript holds
 * no reply. Then the body is already whole (a new subagent's first request is marked as a thread too).
 */
function isFirstRequest(body: Body, last: Body | undefined, history: Message[]): boolean {
  if (last) return false
  const first = body.messages?.[0]
  if (!first || first.role !== 'user') return false
  if (Array.isArray(first.content) && first.content.some(b => (b as { type?: unknown }).type === 'tool_result')) return false
  return !history.some(m => m.role === 'assistant')
}

const MAX_LEAN_LOOPS = 200

/**
 * The tools a subagent request drops, or undefined to send it as it is: the main conversation,
 * forks, lean turned off, or a subagent first seen mid-thread (a list that changed under it would
 * break its prompt cache). Fixed at the subagent's first request; used by fetchHook for Claude and Ollama.
 */
function leanFor(st: ExecState, loop: string, body: Body): Set<string> | undefined {
  if (loop === MAIN || st.isLeanOff || st.forks.has(loop)) return undefined
  if (st.lean.has(loop)) return st.lean.get(loop) ?? undefined
  if (!isOpeningRequest(body)) return undefined
  const drop = leanDrop(body.tools ?? [], briefOf(body))
  if (st.lean.size >= MAX_LEAN_LOOPS) {
    const oldest = st.lean.keys().next().value
    if (oldest !== undefined) st.lean.delete(oldest)
  }
  st.lean.set(loop, drop)
  return drop ?? undefined
}

/** Records a failed routed request once per step and answers the engine with a deny. */
async function fail(deps: ExecutionDeps, $: EngineInterface, state: LoopState, agentId: string | undefined, message: string): Promise<Deny> {
  state.outcome = 'failed'
  state.failure = message
  if (!state.hasLoggedFailure) {
    state.hasLoggedFailure = true
    await safe(async () => $.ui.log(message, { to: 'transcript' }))
  }
  await safe(() => deps.onFailed(state.route, agentId, message))
  return { deny: message }
}

/** Sends a routed request to Ollama: rebuild, shape, POST to `${base}/v1/messages`. */
async function sendToOllama(
  deps: ExecutionDeps,
  st: ExecState,
  $: EngineInterface,
  state: LoopState,
  loop: string,
  body: Body,
  next: Parameters<Hook<'http.fetch'>>[2],
  keep?: Set<string>,
) {
  const { route } = state
  const agentId = loop === MAIN ? undefined : loop

  let whole = body
  if (body.thread !== undefined) {
    const prior = st.lastWhole.get(loop)
    const last = prior && prior.chatId === route.chatId ? prior.body : undefined
    const history = await readHistory($, loop, last ? 16 : undefined)
    if (isFirstRequest(body, last, history)) {
      // A loop's first request already carries its whole conversation; nothing to rebuild.
      whole = body
    } else {
      const template = last ? undefined : await loadTemplate(st, $, route.chatId, loop)
      const rebuilt = rebuildContinuation(body, { last, template, history })
      if ('error' in rebuilt) {
        const seen = `thread ${JSON.stringify(body.thread).slice(0, 80)}, ${body.messages?.length ?? 0} new, ${history.length} in history`
        return fail(deps, $, state, agentId, `Ollama ${route.model}: cannot rebuild the conversation (${rebuilt.error}; ${seen})`)
      }
      whole = rebuilt.body
    }
  }

  const info = await showCached(deps, st, route.base, route.model, await $.clock.now())
  if ('error' in info) {
    const unreachable = 'isUnreachable' in info && info.isUnreachable === true
    return fail(deps, $, state, agentId, unreachable ? `${failureText(undefined, route.base, route.model)}. Start Ollama, or turn it off with /ollama off (Ollama agents then run on Sonnet).` : `Ollama ${route.model}: ${info.error}`)
  }

  const isCom = isOllamaCom(route.base)
  const lean = keep ? applyLean(whole, keep).body : whole
  const shaped = shapeForOllama(lean, { model: route.model, effort: route.effort, info, isOllamaComBase: isCom })
  if ('error' in shaped) return fail(deps, $, state, agentId, `Ollama ${route.model}: ${shaped.error}`)

  const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }
  if (isCom) {
    const key = await $.env.get('OLLAMA_API_KEY')
    if (key) headers.authorization = `Bearer ${key}`
  }

  let answer: Awaited<ReturnType<typeof next>>
  try {
    answer = await next({ url: `${route.base}/v1/messages`, init: { method: 'POST', headers, body: JSON.stringify(shaped.body) } })
  } catch (err) {
    return fail(deps, $, state, agentId, failureText(undefined, route.base, route.model, err instanceof Error ? err.message : undefined))
  }
  if (answer.deny !== undefined) return fail(deps, $, state, agentId, `Ollama request blocked: ${answer.deny}`)
  if (!answer.value.ok) {
    const detail = answer.value.text ? answer.value.text.slice(0, 200) : undefined
    return fail(deps, $, state, agentId, failureText(answer.value.status, route.base, route.model, detail))
  }

  state.outcome = 'accepted'
  st.hasUsedOllama = true
  st.lastWhole.set(loop, { chatId: route.chatId, body: whole })
  await safe(() => saveTemplate(st, $, route.chatId, loop, whole))
  await safe(() => deps.onAccepted(route, agentId))
  return answer
}

/**
 * http.fetch: only the engine's own Messages calls are looked at. A routed one goes to Ollama
 * (or is denied with a reason); anything else goes on to Claude, minus thinking Claude can't read.
 */
async function fetchHook(deps: ExecutionDeps, st: ExecState, $: EngineInterface, e: HookArgs<'http.fetch'>[1], next: HookArgs<'http.fetch'>[2]) {
  let isRouted = false
  try {
    if (next.origin.plugin !== 'engine' || !isMessagesUrl(e.url)) return next(e)
    const raw = e.init?.body
    if (typeof raw !== 'string') return next(e)
    let body: Body
    try {
      body = JSON.parse(raw) as Body
    } catch {
      return next(e)
    }
    const headers = e.init?.headers
    const loop = header(headers, 'x-claude-code-agent-id') || MAIN
    const state = st.loops.get(loop)
    const isAux = isAuxiliary(headers, body)
    const keep = isAux ? undefined : leanFor(st, loop, body)

    if (state && state.route.model && !isAux && sameModel(body.model, state.stepModel)) {
      isRouted = true
      if (state.outcome === 'failed' && isConversation(body)) return { deny: state.failure ?? 'Ollama request failed' }
      if (state.outcome === 'accepted' && isConversation(body)) {
        return { deny: `Ollama already answered this step; not sending the request again` }
      }
      return await sendToOllama(deps, st, $, state, loop, body, next, keep)
    }

    // An auxiliary request (a summary, a side query) never goes to Ollama: one that names an Ollama model goes to Sonnet.
    if (isAux && body.model && (isOllamaAlias(body.model) || (await deps.isOllamaModel(body.model)))) {
      return next({ ...e, init: { ...e.init, body: JSON.stringify({ ...body, model: FALLBACK_MODEL }) } })
    }

    if (!isAux && body.model && (!state || !state.route.model) && (isOllamaAlias(body.model) || (await deps.isOllamaModel(body.model)))) {
      if (await deps.isOn()) return { deny: `${body.model} is an Ollama model but Ollama could not be used. Check /ollama status.` }
      // Ollama is off: the request goes to Sonnet, and the person is told once per agent.
      if (!st.noted.has(loop)) {
        if (st.noted.size >= MAX_LEAN_LOOPS) st.noted.clear()
        st.noted.add(loop)
        await safe(() => deps.onFallback(st.labels.get(loop) ?? 'An agent'))
      }
      const sonnet = JSON.stringify({ ...body, model: FALLBACK_MODEL })
      return next({ ...e, init: { ...e.init, body: sonnet } })
    }

    // Unsigned thinking only comes from Ollama replies; leave other requests exactly as they are.
    const thinned = st.hasUsedOllama ? withoutUnsignedThinking(body) : { changed: false, body }
    const leaned = keep ? applyLean(thinned.body, keep) : { changed: false, body: thinned.body }
    const cleaned = { changed: thinned.changed || leaned.changed, body: leaned.body }
    const out = cleaned.changed ? { ...e, init: { ...e.init, body: JSON.stringify(cleaned.body) } } : e
    const answer = await next(out)
    if (state && answer.value?.ok && body.thread === undefined && !isAux && isConversation(body)) {
      st.lastWhole.set(loop, { chatId: state.route.chatId, body: cleaned.body })
      await safe(() => saveTemplate(st, $, state.route.chatId, loop, cleaned.body))
    } else if (state && body.thread !== undefined && !isAux) {
      // A native continuation we did not see whole: the saved request is no longer the prefix.
      st.lastWhole.delete(loop)
    }
    return answer
  } catch (err) {
    // A routed request never falls back to Claude; anything else goes on unchanged.
    if (isRouted) return { deny: `Ollama routing failed: ${err instanceof Error ? err.message : String(err)}` }
    return next(e)
  }
}

/** turn.step: snapshot the route, pass the stream through, time it and report usage. */
async function* stepHook(deps: ExecutionDeps, st: ExecState, e: HookArgs<'turn.step'>[1], next: HookArgs<'turn.step'>[2]) {
  let state: LoopState | undefined
  try {
    state = await beginStep(deps, st, e)
  } catch {
    // Drop the previous turn's route so a stale one can't steer this step's requests.
    if (e.agentId === undefined) st.loops.delete(MAIN)
    state = undefined
  }
  if (!state?.route.model) return yield* next(e)

  const stream = next(e)
  let first: number | undefined
  let last: number | undefined
  for await (const chunk of stream) {
    if (chunk.kind === 'text' || chunk.kind === 'thinking' || chunk.kind === 'input') {
      // Local wall time, not $.clock: a call per streamed chunk would slow the stream.
      const now = Date.now()
      first ??= now
      last = now
    }
    yield chunk
  }
  const result = await stream.result
  const usage = result.usage
  const route = state.route
  if (usage && state.outcome === 'accepted') {
    const tokensPerSecond = first !== undefined && last !== undefined && last > first ? (usage.output_tokens * 1000) / (last - first) : undefined
    await safe(() =>
      deps.onUsage(route, e.agentId, {
        inputTokens: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
        outputTokens: usage.output_tokens,
        tokensPerSecond,
      }),
    )
  }
  return result
}

/**
 * agent.spawn: a new worker takes its route now, by its model (an `ollama` agent goes to Ollama while it is on);
 * with Ollama off, an `ollama` or Ollama-id model is swapped for 'sonnet' before the engine sees it and a notice is
 * queued. A resumed worker still running keeps its own route.
 */
async function spawnHook(deps: ExecutionDeps, st: ExecState, e: HookArgs<'agent.spawn'>[1], next: HookArgs<'agent.spawn'>[2]) {
  let fellBack = false
  let spawned = e
  try {
    if (e.model && (isOllamaAlias(e.model) || (await deps.isOllamaModel(e.model))) && !(await deps.isOn())) {
      fellBack = true
      spawned = { ...e, model: 'sonnet' }
    }
  } catch {
    // The engine gets the event as it was.
  }
  const result = await next(spawned)
  try {
    if (result.agentId) {
      const label = e.subagentType || e.description || 'An agent'
      if (st.labels.size >= MAX_LEAN_LOOPS) {
        const oldest = st.labels.keys().next().value
        if (oldest !== undefined) st.labels.delete(oldest)
      }
      st.labels.set(result.agentId, label)
      if (fellBack) {
        st.noted.add(result.agentId)
        await safe(() => deps.onFallback(label))
      }
    }
    if (result.agentId && (e.fork === true || e.subagentType === 'fork')) st.forks.add(result.agentId)
    // The Agent tool's own `ollama` alias wins over what the engine resolved it to (it may not know the alias).
    const agentModel = isOllamaAlias(spawned.model) ? spawned.model : result.model || spawned.model
    if (result.agentId && agentModel) {
      if (st.models.size >= MAX_LEAN_LOOPS) {
        const oldest = st.models.keys().next().value
        if (oldest !== undefined) st.models.delete(oldest)
      }
      st.models.set(result.agentId, agentModel)
    }
    if (result.agentId && !st.loops.has(result.agentId)) {
      const route = await deps.routeFor(result.agentId, agentModel)
      if (!st.loops.has(result.agentId)) {
        st.loops.set(result.agentId, { route, turnId: '', stepModel: result.model ?? '', outcome: 'none', hasLoggedFailure: false })
      }
    }
  } catch {
    // The worker's first step picks its route instead.
  }
  return result
}

/** turn.complete: an errored routed turn leaves a notice; a worker's state is dropped at its end. */
async function completeHook(deps: ExecutionDeps, st: ExecState, $: EngineInterface, e: HookArgs<'turn.complete'>[1], next: HookArgs<'turn.complete'>[2]) {
  try {
    const loop = e.agentId ?? MAIN
    const state = st.loops.get(loop)
    if (state?.route.model && (e.reason === 'error' || e.reason === 'refusal') && state.outcome !== 'failed') {
      const route = state.route
      await safe(() => deps.onFailed(route, e.agentId, `Ollama ${route.model}: the turn ended with ${e.reason === 'error' ? 'an error' : 'a refusal'}`))
    }
    if (e.agentId !== undefined) {
      st.loops.delete(loop)
      st.lastWhole.delete(loop)
      st.labels.delete(loop)
      st.noted.delete(loop)
      if (state) {
        const key = STORE.template(state.route.chatId, loop)
        st.templates.delete(key)
        await safe(() => $.store.delete(key))
      }
    } else if (state) state.outcome = 'none'
  } catch {
    // Cleanup is best effort.
  }
  return next(e)
}

/**
 * The four handlers bound to `deps` and a state (a fresh one unless given), as functions of ($, e, next).
 * Tests build these directly; register.tsx calls the *Hook functions per call so it never holds `$`.
 */
export function makeExecution(deps: ExecutionDeps, st: ExecState = newExecState()) {
  return {
    fetch: (($: EngineInterface, e: HookArgs<'http.fetch'>[1], next: HookArgs<'http.fetch'>[2]) => fetchHook(deps, st, $, e, next)) as Hook<'http.fetch'>,
    step: ((_$: EngineInterface, e: HookArgs<'turn.step'>[1], next: HookArgs<'turn.step'>[2]) => stepHook(deps, st, e, next)) as unknown as Hook<'turn.step'>,
    spawn: ((_$: EngineInterface, e: HookArgs<'agent.spawn'>[1], next: HookArgs<'agent.spawn'>[2]) => spawnHook(deps, st, e, next)) as Hook<'agent.spawn'>,
    complete: (($: EngineInterface, e: HookArgs<'turn.complete'>[1], next: HookArgs<'turn.complete'>[2]) => completeHook(deps, st, $, e, next)) as Hook<'turn.complete'>,
  }
}

export { completeHook, fetchHook, spawnHook, stepHook }
