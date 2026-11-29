/**
 * Ollama routing, wired into the engine: the /ollama command, per-chat settings, discovery of the
 * models Ollama serves, the /model picker catalog, the context window, and the hooks that send a
 * routed request to Ollama (execution.ts does the sending; this file supplies what it asks for).
 *
 * Nothing here talks to Ollama while routing is Off, unless the settings panel is open or an
 * /ollama command asks. A launcher-started session (Ollama itself is the provider) is left alone.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Hook, Register } from 'claude-code'

import { isLauncherSession, normaliseOrigin } from './address'
import { addTokens, addUsage, changeWorkers, dropFinished, finishWorker, markError, markRunning, upsertWorker } from './activity'
import { ALIAS_ROW, canonicalName, catalogRows, displayName, isOllamaAlias } from './catalog'
import { runOllamaCommand } from './command'
import type { Controls } from './command'
import { getBase, runningContext, setBase, showModel } from './connection'
import { discover } from './discovery'
import { completeHook, fetchHook, newExecState, spawnHook, stepHook } from './execution'
import { chatId, copyPrefs, effortFor, getPrefs, modeRoutes, resolveModel, savePrefs } from './prefs'
import { INITIAL_ACTIVITY, INITIAL_VIEW } from './state'
import { STORE } from './types'
import type { ExecutionDeps, Mode, ModelInfo, OllamaActions, Prefs, Role, Route } from './types'
import { renderOllama } from './ui'
import { applyWindow, buildContextOptions, overrideAfterChoice, readOverride, restoreWindow, writeOverride } from './window'
import type { ContextFacts } from './window'

const viewAtom = atom({ plugin: 'team-progress', key: 'ollamaView' } as const, INITIAL_VIEW, { shape: 'ollama-view-1' })
const activityAtom = atom({ plugin: 'team-progress', key: 'ollamaActivity' } as const, INITIAL_ACTIVITY, { shape: 'ollama-activity-1' })
// The team panel's atoms, declared here too (same keys as ../register.tsx) so this file can update them.
const agentsAtom = atom({ plugin: 'team-progress', key: 'agents' } as const, [], { shape: 'agents-2' })
const leadAtom = atom(
  { plugin: 'team-progress', key: 'lead' } as const,
  { model: '', tokens: 0, costUsd: 0 },
  { shape: 'lead-2' },
)

const CATALOG_KEY = 'team-progress.modelCatalog'
const PICKER_RETRIES = 3

// ------------------------------------------------------------------ session facts

// Whether this session was started by the Ollama launcher; looked up once per session.
let launcher: boolean | undefined
// What the last catalog push sent, so an unchanged list is not written again.
let lastConfigJson = ''
let lastPickerJson = ''
// The model whose running context was last read, so the first accepted request refreshes it once.
let syncedFor = ''
// The Ollama desktop app's default context, read at most once a minute.
let appContext: { at: number; value: number | undefined } | undefined

/** Says whether this hook should pass straight through (a launcher session). */
async function skip($: EngineInterface): Promise<boolean> {
  if (launcher !== undefined) return launcher
  try {
    const names = {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: await $.env.get('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST'),
      ANTHROPIC_BASE_URL: await $.env.get('ANTHROPIC_BASE_URL'),
      OLLAMA_HOST: await $.env.get('OLLAMA_HOST'),
    } as Record<string, string | undefined>
    launcher = isLauncherSession(k => names[k])
  } catch {
    launcher = false
  }
  return launcher
}

async function isDesktop($: EngineInterface): Promise<boolean> {
  return (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop'
}

/** Runs `work` without waiting and without letting its failure out. */
const background = (work: () => Promise<unknown>) => void work().catch(() => undefined)

// ---------------------------------------------------------------- node scripts

/** Runs one of the mod's node scripts; null when node is missing, too old for it, or the run fails. */
async function runScript($: EngineInterface, script: string, args: string[], stdin?: string) {
  try {
    return await $.process.run(['node', `${$.plugin.root}/scripts/${script}`, ...args], { ...(stdin !== undefined ? { stdin } : {}), timeoutMs: 15_000 })
  } catch {
    return null
  }
}

/** True when `node --version` says 22.18 or newer (the scripts need node:sqlite and type stripping). */
async function hasModernNode($: EngineInterface): Promise<boolean> {
  try {
    const out = await $.process.run(['node', '--version'], { timeoutMs: 5000 })
    const m = /^v?(\d+)\.(\d+)/.exec(out.stdout.trim())
    return !!m && (Number(m[1]) > 22 || (Number(m[1]) === 22 && Number(m[2]) >= 18))
  } catch {
    return false
  }
}

/** The Ollama desktop app's default context length (Desktop with Advanced open only), cached a minute. */
async function appDefaultContext($: EngineInterface): Promise<number | undefined> {
  const now = await $.clock.now()
  if (appContext && now - appContext.at < 60_000) return appContext.value
  let value: number | undefined
  if (await hasModernNode($)) {
    const res = await runScript($, 'ollama-app-context.mjs', [])
    try {
      const n = (JSON.parse(res?.stdout ?? '{}') as { contextLength?: unknown }).contextLength
      value = typeof n === 'number' && n > 0 ? n : undefined
    } catch {
      value = undefined
    }
  }
  appContext = { at: now, value }
  return value
}

/** Puts the discovered models into the /model picker through the script (terminal only); retries while its lock is busy. */
async function installPicker($: EngineInterface, models: ModelInfo[], isComplete: boolean): Promise<void> {
  const json = JSON.stringify({ models: catalogRows(models), complete: isComplete })
  if (json === lastPickerJson || !(await hasModernNode($))) return
  for (let attempt = 0; attempt <= PICKER_RETRIES; attempt++) {
    const res = await runScript($, 'model-picker.mjs', ['install', '--catalog-stdin'], json)
    if (res?.exitCode === 75) {
      await $.clock.sleep(250 * (attempt + 1)).catch(() => undefined)
      continue
    }
    if (res?.exitCode === 0) lastPickerJson = json
    return
  }
}

/** Removes the picker rows this mod added; the line the person reads. */
async function uninstallPicker($: EngineInterface): Promise<string> {
  if (!(await hasModernNode($))) return 'Cleanup needs Node 22.18 or newer on the PATH.'
  const res = await runScript($, 'model-picker.mjs', ['uninstall'])
  if (!res) return 'Cleanup could not run the picker script.'
  if (res.exitCode === 3) return 'Cleanup stopped: settings.json is not valid JSON, so nothing was changed.'
  if (res.exitCode === 75) return 'Cleanup is busy (another change holds the lock). Try again in a moment.'
  if (res.exitCode !== 0) return 'Cleanup failed while reading or writing settings.json.'
  lastPickerJson = ''
  try {
    const out = JSON.parse(res.stdout) as { changed?: boolean; removed?: number }
    return out.changed ? `Removed ${out.removed ?? 0} Ollama model(s) from the /model picker.` : 'Nothing to clean up: no Ollama models were in the /model picker.'
  } catch {
    return 'Cleanup finished.'
  }
}

// ---------------------------------------------------------------------- view

/** Reads the model list rows saved by the last discovery (the picker catalog), for telling an id is Ollama's. */
async function savedCatalog($: EngineInterface): Promise<string[]> {
  const rows = await $.store.get(STORE.catalog).catch(() => undefined)
  return Array.isArray(rows) ? rows.map(r => (r as { model?: unknown })?.model).filter((m): m is string => typeof m === 'string') : []
}

/** True when `model` is an Ollama id we know: the chat's choice, the catalog, or what discovery found. No network. */
async function isKnownOllamaModel($: EngineInterface, model: string): Promise<boolean> {
  const want = canonicalName(model)
  const same = (name: string) => canonicalName(name) === want
  const prefs = await getPrefs($)
  if (prefs.model && same(prefs.model)) return true
  if ((await savedCatalog($)).some(same)) return true
  const view = await read($, viewAtom)
  if (view.models.some(m => same(m.name))) return true
  try {
    const found = await $.store.get(STORE.discovery(await getBase($)))
    const models = (found as { discovery?: { models?: ModelInfo[] } } | undefined)?.discovery?.models
    return Array.isArray(models) && models.some(m => same(m.name))
  } catch {
    return false
  }
}

/** What is known about the current model's context (for the options and the window). */
async function gatherFacts($: EngineInterface): Promise<{ facts: ContextFacts; model: string | null; base: string; mode: Mode }> {
  const view = await read($, viewAtom)
  const model = resolveModel(view.prefs, view.models)
  const base = view.connection.base
  if (!model) return { facts: {}, model: null, base, mode: view.prefs.mode }
  const info = view.models.find(m => canonicalName(m.name) === canonicalName(model))
  const isLive = view.prefs.mode !== 'off' || view.isPanelOpen
  const [running, override, appDefault] = await Promise.all([
    isLive ? runningContext($, base, model) : Promise.resolve(undefined),
    readOverride($, base, model),
    view.isAdvancedOpen && (await isDesktop($)) ? appDefaultContext($) : Promise.resolve(undefined),
  ])
  return { facts: { model: info, running, override, appDefault }, model, base, mode: view.prefs.mode }
}

/** Rebuilds the context options in the view and sets the window from the length in force. */
async function syncContext($: EngineInterface): Promise<void> {
  const { facts, model, mode } = await gatherFacts($)
  const { options, value } = buildContextOptions(facts)
  await update($, viewAtom, v => ({ ...v, contextOptions: model ? options : [], contextValue: model ? value : 'auto' }))
  await applyWindow($, model && mode !== 'off' && typeof value === 'number' ? [value] : [])
}

/** Writes the discovered models to the store, the hidden userConfig and (terminal only) the /model picker. */
async function publishCatalog($: EngineInterface, models: ModelInfo[], isComplete: boolean): Promise<void> {
  const picked = catalogRows(models)
  if (picked.length === 0 && !isComplete) return
  const rows = [ALIAS_ROW, ...picked]
  await $.store.set(STORE.catalog, rows).catch(() => undefined)
  const desktop = await isDesktop($)
  const json = JSON.stringify(rows)
  if (!desktop && json !== lastConfigJson) {
    try {
      await $.config.set({ key: CATALOG_KEY, value: json })
      lastConfigJson = json
    } catch {
      // The row is missing (older install) or refused: the picker script still works.
    }
  }
  if (!desktop) await installPicker($, models, isComplete)
}

/** Asks Ollama for its models (cached unless forced), updates the view, the catalog and the window. Never throws. */
async function refreshModels($: EngineInterface, force = false): Promise<void> {
  try {
    const base = await getBase($)
    const found = await discover($, base, { force })
    const isConnected = found.models.length > 0 || found.isComplete
    await update($, viewAtom, v => ({
      ...v,
      models: found.models,
      connection: { base, isConnected, ...(isConnected ? {} : { issue: `Ollama is not reachable at ${base}` }) },
    }))
    await publishCatalog($, found.models, found.isComplete)
    await syncContext($)
  } catch {
    // The view keeps what it had.
  }
}

/** Saves a settings change, refreshes the view and, when routing is on, the models and window. Used by the panel and /ollama. */
async function changePrefs($: EngineInterface, patch: Partial<Prefs>): Promise<Prefs> {
  const before = await getPrefs($)
  const prefs = await savePrefs($, patch)
  await update($, viewAtom, v => ({ ...v, prefs, notice: undefined }))
  if (before.mode === 'full' && prefs.mode !== 'full') await update($, leadAtom, l => ({ ...l, ollamaModel: undefined }))
  if (prefs.mode !== 'off') await refreshModels($)
  else await syncContext($)
  return prefs
}

/** The panel's and row's buttons: each does its work in the background so the UI stays pure. */
function makeActions($: EngineInterface): OllamaActions {
  const run = (work: () => Promise<unknown>) => background(work)
  return {
    setMode: mode => run(() => changePrefs($, { mode })),
    setModel: model => run(() => changePrefs($, { model })),
    setEffort: (role: Role, effort) => run(() => changePrefs($, role === 'subagent' ? { subagentEffort: effort } : { fullEffort: effort })),
    setContext: value =>
      run(async () => {
        const { facts, model, base } = await gatherFacts($)
        if (model) await writeOverride($, base, model, overrideAfterChoice(value, facts))
        await update($, viewAtom, v => ({ ...v, openMenu: null }))
        await syncContext($)
      }),
    setAddress: input =>
      run(async () => {
        const origin = normaliseOrigin(input)
        if (!origin) {
          await update($, viewAtom, v => ({ ...v, notice: 'That is not an address Ollama can use. Try http://host:11434.' }))
          return
        }
        await setBase($, origin)
        await update($, viewAtom, v => ({ ...v, notice: undefined, connection: { base: origin, isConnected: false } }))
        await refreshModels($, true)
      }),
    setShowSpeed: on =>
      run(async () => {
        await $.store.set(STORE.showSpeed, on).catch(() => undefined)
        await update($, viewAtom, v => ({ ...v, showSpeed: on }))
      }),
    refresh: () => run(() => refreshModels($, true)),
    togglePanel: () =>
      run(async () => {
        const next = await update($, viewAtom, v => ({ ...v, isPanelOpen: !v.isPanelOpen, openMenu: null }))
        if (next.isPanelOpen) await refreshModels($)
      }),
    toggleAdvanced: () =>
      run(async () => {
        appContext = undefined
        await update($, viewAtom, v => ({ ...v, isAdvancedOpen: !v.isAdvancedOpen }))
        await syncContext($)
      }),
    toggleWorkers: () => run(() => update($, activityAtom, a => ({ ...a, isExpanded: !a.isExpanded }))),
    openMenu: menu =>
      run(async () => {
        // Idempotent (not a toggle): the menu calls this on every keystroke to redraw.
        await update($, viewAtom, v => ({ ...v, openMenu: menu }))
        try {
          $.ui.invalidate('ui.render')
        } catch {
          // The atom change redraws anyway.
        }
        if (menu === 'context' && !(await read($, viewAtom)).contextOptions.length) await syncContext($)
      }),
    dismissNotice: () => run(() => update($, viewAtom, v => ({ ...v, notice: undefined }))),
  }
}

/** What /ollama needs: prefs, the known models, the panel and the picker cleanup. */
function makeControls($: EngineInterface): Controls {
  return {
    getPrefs: () => getPrefs($),
    savePrefs: patch => changePrefs($, patch),
    models: async fresh => {
      if (fresh) await refreshModels($, true)
      const view = await read($, viewAtom)
      return { models: view.models, isConnected: view.connection.isConnected }
    },
    openPanel: async menu => {
      await update($, viewAtom, v => ({ ...v, isPanelOpen: true, openMenu: menu ?? null }))
      await refreshModels($)
    },
    cleanup: () => uninstallPicker($),
  }
}

// -------------------------------------------------------------------- routing

/** Marks a team-panel run as served by Ollama (the panel then shows its model, with no cost); a run not yet listed gets a stub. */
async function markRun($: EngineInterface, agentId: string, name: string): Promise<void> {
  const at = await $.clock.now()
  await update($, agentsAtom, list => {
    if (list.some(run => run.id === agentId || run.agentId === agentId)) {
      return list.map(run => (run.id === agentId || run.agentId === agentId ? { ...run, ollamaModel: name } : run))
    }
    const stub = { id: agentId, agentId, type: 'other', description: 'Subagent', model: '', status: 'running' as const, startedAt: at, contextTokens: 0, tokens: 0, costUsd: 0, requests: 0, ollamaModel: name }
    return [...list, stub].slice(-100)
  })
}

/** The routing callbacks execution.ts calls, bound to this call's `$`. */
export function makeDeps($: EngineInterface): ExecutionDeps {
  return {
    async routeFor(agentId, agentModel) {
      const role: Role = agentId === undefined ? 'conversation' : 'subagent'
      const [prefs, base, id] = await Promise.all([getPrefs($), getBase($), chatId($)])
      const none: Route = { chatId: id, role, model: '', base }
      // An agent whose model is `ollama` or an Ollama id runs on Ollama in every mode; the rest follow the mode.
      const alias = role === 'subagent' && isOllamaAlias(agentModel)
      const own = role === 'subagent' && !alias && !!agentModel && (await isKnownOllamaModel($, agentModel))
      if (!alias && !own && !modeRoutes(prefs.mode, role)) return none
      let models = (await read($, viewAtom)).models
      if (!prefs.model && models.length === 0) models = (await discover($, base)).models
      const model = own ? agentModel : resolveModel(prefs, models)
      if (!model) {
        await update($, viewAtom, v => ({ ...v, notice: 'No Ollama model found. Pick one with /ollama model.' }))
        return none
      }
      return { chatId: id, role, model, effort: effortFor(prefs, role), base }
    },

    isOllamaModel: model => isKnownOllamaModel($, model),

    async onAccepted(route, agentId) {
      await update($, viewAtom, v => (v.notice === undefined ? v : { ...v, notice: undefined }))
      const name = displayName(route.model)
      if (agentId === undefined) {
        await update($, leadAtom, l => ({ ...l, ollamaModel: name }))
      } else {
        await changeWorkers($, rows => markRunning(upsertWorker(rows, { agentId, model: route.model }), agentId))
        await markRun($, agentId, name)
      }
      const key = `${route.base}|${route.model}`
      if (syncedFor !== key) {
        syncedFor = key
        await syncContext($)
      }
    },

    async onFailed(_route, agentId, message) {
      await update($, viewAtom, v => ({ ...v, notice: message }))
      if (agentId !== undefined) await changeWorkers($, rows => markError(rows, agentId, message))
    },

    async onUsage(_route, agentId, usage) {
      await addUsage($, usage)
      if (agentId !== undefined) await changeWorkers($, rows => addTokens(rows, agentId, usage.inputTokens + usage.outputTokens))
    },

    show: (base, name) => showModel($, base, name),
  }
}

const AGENT_NOTE =
  'Ollama routing is on: subagents started with the Agent tool run on an Ollama model the person chose. ' +
  'Use the Agent tool normally and leave out its `model` argument.'

/** Applies a /model pick: an Ollama model turns Full on with that model; a Claude model ends Full. */
export async function followModelSwitch($: EngineInterface, toModel: string): Promise<void> {
  const view = await read($, viewAtom)
  if (await isKnownOllamaModel($, toModel)) {
    const known = view.models.find(m => canonicalName(m.name) === canonicalName(toModel))
    await changePrefs($, { model: known?.name ?? toModel, mode: 'full' })
  } else if ((await getPrefs($)).mode === 'full') {
    await changePrefs($, { mode: 'off' })
  }
}

type RowInput = Parameters<EngineInterface['ui']['resolve']>[0] & { props: { bodyColumns: number } }

/**
 * The Ollama part of the band (row, notice, workers, settings panel); null when there is nothing to
 * draw. Called by the progress band's AbovePrompt hook in ../register.tsx so the two always stack in order.
 */
export async function ollamaRow($: EngineInterface, e: RowInput) {
  try {
    if (await skip($)) return null
    const [view, activity] = await Promise.all([read($, viewAtom), read($, activityAtom)])
    const el = $.ui.resolve(e) as unknown as Parameters<typeof renderOllama>[0]
    return renderOllama(el, view, activity, makeActions($), { bodyColumns: e.props.bodyColumns, surface: e.surface })
  } catch {
    return null
  }
}

// ----------------------------------------------------- calls from ../register.tsx

// A plugin has one hooks module, and an event may be hooked once without a matcher, so the events
// ../register.tsx already hooks (session.start, prompt.compose, prompt.submit, turn.step, agent.spawn,
// turn.complete) call these from their own hooks. Each is safe to call in any session: a launcher
// session passes through and a failure never reaches the caller.

const exec = newExecState()
type StepArgs = Parameters<Hook<'turn.step'>>
type SpawnArgs = Parameters<Hook<'agent.spawn'>>
type CompleteArgs = Parameters<Hook<'turn.complete'>>

/** session.start, after `next`: registers /ollama, loads this chat's settings and starts discovery when routing is on. */
export async function ollamaStart($: EngineInterface): Promise<void> {
  launcher = undefined
  try {
    if (await skip($)) return
    await $.command.register({
      name: 'ollama',
      description: 'Run the conversation or its subagents on Ollama models',
      argumentHint: '[model [MODEL] | full | subagent | off | status | cleanup]',
    })
    await restoreWindow($) // a stale ownership from an earlier load
    exec.isLeanOff = (await $.store.get(STORE.leanOff).catch(() => undefined)) === true
    const [prefs, base, speed] = await Promise.all([getPrefs($), getBase($), $.store.get(STORE.showSpeed).catch(() => undefined)])
    await update($, viewAtom, () => ({ ...INITIAL_VIEW, prefs, connection: { base, isConnected: false }, showSpeed: speed === true }))
    await update($, activityAtom, () => INITIAL_ACTIVITY)
    if (prefs.mode !== 'off') background(() => refreshModels($))
  } catch {
    // The feature is optional; the session starts regardless.
  }
}

/** `/team lean [on|off]`: turns lean subagent requests on or off (saved across sessions); reports the state. */
export async function leanCommand($: EngineInterface, arg: string): Promise<string> {
  if (arg === 'on' || arg === 'off') {
    exec.isLeanOff = arg === 'off'
    await $.store.set(STORE.leanOff, exec.isLeanOff).catch(() => undefined)
  } else if (arg !== '') {
    return 'Usage: /team lean [on|off]'
  }
  return exec.isLeanOff
    ? 'Lean subagents are off: subagents get every tool the session has.'
    : 'Lean subagents are on: subagents leave out app, UI and connector tools their brief does not name. New subagents only.'
}

/** prompt.compose: tells the lead, when routing is on, that subagents run on Ollama so it leaves out `model`. */
export async function ollamaCompose<R extends { sections: readonly { id: string; text: string; scope: 'shared' | 'session' }[] }>(
  $: EngineInterface,
  e: { tools: readonly string[]; traits: readonly string[] },
  composed: R,
): Promise<R> {
  try {
    if (await skip($)) return composed
    if (e.traits.some(t => t === 'bare' || t === 'teammate' || t === 'analysis') || !e.tools.includes('Agent')) return composed
    if ((await getPrefs($)).mode === 'off') return composed
    return { ...composed, sections: [...composed.sections, { id: 'team-progress:ollama', scope: 'session' as const, text: AGENT_NOTE }] }
  } catch {
    return composed
  }
}

/** prompt.submit: a real prompt (not a meta one) clears the finished worker rows of the last. */
export async function ollamaSubmit($: EngineInterface, e: { isMeta?: true }): Promise<void> {
  try {
    if (!(await skip($)) && !e.isMeta) await changeWorkers($, dropFinished)
  } catch {
    // Rows just stay until the next prompt.
  }
}

/** turn.step: the routing core around the engine's step (a drop-in for `next(e)`). */
export async function* ollamaStep($: EngineInterface, e: StepArgs[1], next: StepArgs[2]) {
  if (await skip($)) return yield* next(e)
  return yield* stepHook(makeDeps($), exec, e, next)
}

/** agent.spawn: gives the worker its route (execution.ts), then a worker row when it is routed. */
export async function ollamaSpawn($: EngineInterface, e: SpawnArgs[1], next: SpawnArgs[2]) {
  if (await skip($)) return next(e)
  const deps = makeDeps($)
  const result = await spawnHook(deps, exec, e, next)
  try {
    const agentId = result.agentId
    if (agentId && result.deny === undefined) {
      // Reuse the route spawnHook just took, so discovery is not asked twice.
      const route = exec.loops.get(agentId)?.route ?? (await deps.routeFor(agentId))
      if (route.model) {
        await changeWorkers($, rows => upsertWorker(rows, { agentId, model: route.model, task: e.description }))
        await markRun($, agentId, displayName(route.model))
      }
    }
  } catch {
    // The row appears at the first accepted request instead.
  }
  return result
}

/** turn.complete: ends a worker's row, then the routing core's cleanup (a drop-in for `next(e)`). */
export async function ollamaComplete($: EngineInterface, e: CompleteArgs[1], next: CompleteArgs[2]) {
  if (await skip($)) return next(e)
  try {
    const agentId = e.agentId
    if (agentId !== undefined) await changeWorkers($, rows => finishWorker(rows, agentId, { reason: e.reason, isAborted: e.isAborted }))
  } catch {
    // The row stays as it was.
  }
  return completeHook(makeDeps($), exec, $, e, next)
}

// ------------------------------------------------------------------- register

/** The hooks no other part of the mod hooks: session end, /ollama and new-chat commands, /model follow, config row, http. */
export const register: Register = on => {
  on('session.end', async ($, e, next) => {
    try {
      if (!(await skip($)) && e.reason !== 'clear') await restoreWindow($)
    } catch {
      // Nothing to restore.
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A new chat (clear, new, branch) starts with the old chat's settings.
  for (const command of ['clear', 'new', 'branch']) {
    on('command.run', { command }, async ($, e, next) => {
      if (await skip($)) return next(e)
      let before: string | undefined
      try {
        before = await chatId($)
      } catch {
        before = undefined
      }
      const result = await next(e)
      try {
        const after = await chatId($)
        if (before && before !== after) await copyPrefs($, before, after)
      } catch {
        // The new chat starts from the saved defaults.
      }
      return result
    }).catch(($, e, next) => next(e))
  }

  on('command.run', { command: 'ollama' }, async ($, e, next) => {
    if (await skip($)) return next(e)
    return runOllamaCommand(e.args, makeControls($))
  }).catch(($, e, next) => next(e))

  on('classic.PostModelSwitch', async ($, e, next) => {
    const out = await next(e)
    try {
      if (!(await skip($)) && (e.source === 'command' || e.source === 'picker')) await followModelSwitch($, e.to_model)
    } catch {
      // The switch itself already happened.
    }
    return out
  }).catch(($, e, next) => next(e))

  // The catalog row is the mod's own bookkeeping: keep it out of /config.
  on('config.describe', { key: CATALOG_KEY }, async ($, e, next) => {
    await next(e)
    return { label: e.label, ...(e.description !== undefined ? { description: e.description } : {}), isHidden: true }
  }).catch(($, e, next) => next(e))

  on('http.fetch', async ($, e, next) => ((await skip($)) ? next(e) : fetchHook(makeDeps($), exec, $, e, next))).catch(($, e, next) => next(e))
}
