/**
 * team-progress: keeps the person informed while a lead agent delegates work.
 *
 * Two things are tracked in plugin state. The lead reports its current task
 * through the `progress` tool (title, tier, phase, planned tasks, counters),
 * and every subagent the lead spawns gets a row of its own (model, tokens,
 * estimated cost, elapsed time, and the steps the worker reports through the
 * `step` tool). A one-line band above the prompt shows the lead's task; the
 * `/team` command toggles a pane listing running, finished and planned
 * subagents.
 *
 * The cost figures are estimates from a built-in price table, not billing data.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRun, Flow, Phase, PlannedTask, Tier } from '../types'
import {
  leanCommand,
  ollamaComplete,
  ollamaCompose,
  ollamaRow,
  ollamaSpawn,
  ollamaStart,
  ollamaStep,
  ollamaSubmit,
  register as registerOllama,
} from './ollama/register'

const PANE = 'team-progress'
const PROGRESS_TOOL = 'mcp__team-progress__progress'
const STEP_TOOL = 'mcp__team-progress__step'
const MAX_RUNS = 100
const MAX_TASKS = 50

// A shape tag declines state an older layout stored; bump it with the type.
const agentsAtom = atom({ plugin: 'team-progress', key: 'agents' } as const, [], { shape: 'agents-2' })
const leadAtom = atom(
  { plugin: 'team-progress', key: 'lead' } as const,
  { model: '', tokens: 0, costUsd: 0 },
  { shape: 'lead-2' },
)
const flowAtom = atom({ plugin: 'team-progress', key: 'flow' } as const, null, { shape: 'flow-2' })
const panelAtom = atom(
  { plugin: 'team-progress', key: 'panel' } as const,
  { isDoneCollapsed: false, autoOpenedFor: '' },
  { shape: 'panel-2' },
)
const nowAtom = atom({ plugin: 'team-progress', key: 'now' } as const, 0)
const colorsAtom = atom({ plugin: 'team-progress', key: 'colors' } as const, {}, { shape: 'colors-1' })
// The same map in $.store, so a type keeps its color across sessions.
const COLORS_KEY = 'colors'

const isColorMap = (v: unknown): v is Record<string, string> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(c => typeof c === 'string')

/** Gives each of `types` its color (if it has none yet) and saves the map for later sessions. */
async function rememberColors($: EngineInterface, types: string[]) {
  const before = await read($, colorsAtom)
  if (types.every(t => !isAssignable(t) || before[t] !== undefined)) return
  const after = await update($, colorsAtom, given => types.reduce(assignColor, given))
  await $.store.set(COLORS_KEY, after).catch(() => undefined)
}

// ---------------------------------------------------------------- vocabulary

const ACCENT = '#8f8cf4'
const GOOD = '#5fbf8f'
const BAD = '#e5534b'

// Colors that never change: common team roles and Claude Code's built-in agent types.
// Every value is different, and no other agent type is ever given one of them.
const FIXED_COLORS: Record<string, string> = {
  lead: '#8f8cf4',
  engineer: '#378ADD',
  'senior-engineer': '#D85A30',
  'code-reviewer': '#7F77DD',
  'qa-checker': '#1D9E75',
  'design-advisor': '#D4537E',
  fork: '#BA7517',
  Explore: '#94A3B8',
  'general-purpose': '#22D3EE',
  Plan: '#EAB308',
  'claude-code-guide': '#84CC16',
  'statusline-setup': '#A0673A',
}
// A row whose agent type is not known yet.
const UNKNOWN_COLOR = '#888780'
// Handed out in order to any other agent type, the first time it is seen.
const PALETTE = ['#EF4444', '#D946EF', '#A3A33A', '#F472B6', '#2DD4BF', '#FB923C', '#818CF8', '#65A30D']

// Built-in lookup agents that answer in one pass: no step line in their brief.
const QUICK_TYPES = ['Explore', 'Plan', 'claude-code-guide', 'statusline-setup']

// Added to the lead's system prompt so the mod works with no setup of its own.
const LEAD_GUIDE = [
  '# Progress band (team-progress mod)',
  `The person sees a progress band above the prompt only while you report your task with ${PROGRESS_TOOL}. Report every task that edits files or takes more than a couple of tool calls, whether or not you use subagents; skip only questions and quick reads. A task you do yourself counts.`,
  '- Send the first call with the first tool call of the task: title (a few words), phase "triage" (or "build" if there is nothing to plan), and tier (trivial, standard, hard or very-hard) if you size tasks that way.',
  '- Once planned: tasks, each with a role (the subagent type that will do it, or "lead" for your own work); a delegated task\'s title must equal the Agent description you spawn it with. Set phase "build". Without a plan, report done/total against the steps you intend.',
  '- On each phase change (review, qa, commit), each time a task is finished (done), and once at the end with finished: true.',
  '- Always send the call in the same message as another tool call, never in a message of its own: a call alone costs a whole extra turn. With nothing else to send, fold the update into the next one.',
].join('\n')
const TIERS: Tier[] = ['trivial', 'standard', 'hard', 'very-hard']
const TIER_WORDS: Record<Tier, string> = {
  trivial: 'Trivial',
  standard: 'Standard',
  hard: 'Hard',
  'very-hard': 'Very hard',
}
const PHASES: Phase[] = ['triage', 'plan', 'build', 'review', 'qa', 'commit']
const PHASE_WORDS: Record<Phase, string> = {
  triage: 'Triage',
  plan: 'Plan',
  build: 'Build',
  review: 'Review',
  qa: 'QA',
  commit: 'Commit',
}

const STEP_NOTE =
  `\n\nProgress reporting: if the tool ${STEP_TOOL} is available, call it with total ` +
  '(the number of steps you plan, 3 to 8) and done: 0 together with your first other tool call. ' +
  'Then call it with done and a few-word note each time a step finishes. Always send it in the ' +
  'same message as your next other tool call, never on its own. If the tool is not available, skip this.'

const hasFixed = (type: string) => Object.prototype.hasOwnProperty.call(FIXED_COLORS, type)
const isAssignable = (type: string) => type !== '' && type !== 'other' && !hasFixed(type)

function hslHex(hue: number, saturation: number, lightness: number): string {
  const s = saturation / 100
  const l = lightness / 100
  const k = (n: number) => (n + hue / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const channel = (n: number) => {
    const v = l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
    return Math.round(v * 255).toString(16).padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`.toUpperCase()
}

/** The color for an agent type: its fixed one, the one it was given, or grey while unknown. */
export function colorOf(type: string, given: Record<string, string>): string {
  return FIXED_COLORS[type] ?? given[type] ?? UNKNOWN_COLOR
}

/**
 * Gives `type` a color no other type has, unless it already has one. Pure: returns
 * the same map when nothing changes. The palette goes first; after that, colors are
 * generated around the hue circle, skipping any already in use.
 */
export function assignColor(given: Record<string, string>, type: string): Record<string, string> {
  if (!isAssignable(type) || given[type] !== undefined) return given
  const used = new Set([...Object.values(FIXED_COLORS), UNKNOWN_COLOR, ...Object.values(given)].map(c => c.toUpperCase()))
  let color = PALETTE.find(c => !used.has(c.toUpperCase()))
  for (let i = 0; color === undefined; i++) {
    const candidate = hslHex((i * 137.508 + 20) % 360, 70, 45 + (i % 3) * 10)
    if (!used.has(candidate)) color = candidate
  }
  return { ...given, [type]: color }
}
const roleOfType = (type: string) => type.slice(type.lastIndexOf(':') + 1)

// ------------------------------------------------------------------- numbers

type Rates = { input: number; output: number; cacheRead: number }

function ratesFor(model: string, bigRequest: boolean): Rates {
  const id = model.toLowerCase().replace(/\./g, '-')
  const has = (part: string) => id.includes(part)
  const set = (input: number, output: number, cacheRead: number): Rates => ({ input, output, cacheRead })

  if (has('fable-5-2') || has('mythos-5-2')) return set(8, 40, 0.2)
  if (has('fable') || has('mythos')) return set(10, 50, 1)
  if (has('opus-5-5')) return set(4, 20, 0.2)
  if (has('opus')) return set(5, 25, 0.5)
  if (has('sonnet-5-5')) return set(2, 10, 0.1)
  if (has('sonnet-5')) return set(2, 10, 0.2)
  if (has('sonnet')) return set(3, 15, 0.3)
  if (has('haiku-5-5')) return bigRequest ? set(0.5, 2.5, 0.05) : set(0.1, 0.5, 0.01)
  if (has('haiku')) return set(1, 5, 0.1)
  return set(4, 20, 0.2)
}

type Counts = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const n0 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function measure(model: string, usage: Partial<Counts>) {
  const input = n0(usage.input_tokens)
  const output = n0(usage.output_tokens)
  const read = n0(usage.cache_read_input_tokens)
  const write = n0(usage.cache_creation_input_tokens)
  const rates = ratesFor(model, input + read + write > 100_000)
  const costUsd =
    (input * rates.input + output * rates.output + read * rates.cacheRead + write * rates.input * 2) / 1_000_000

  return { context: input + read + write, tokens: input + output + read + write, costUsd }
}

function showTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}

function showCost(usd: number): string {
  return `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`
}

function showClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')

  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function showModel(raw: string): string {
  const id = raw.replace(/\[.*$/, '').trim()
  if (id === '') return '—'
  if (id.toLowerCase() === 'ollama') return 'Ollama'
  const match = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(id)
  if (match) {
    const name = (match[1] ?? '').replace(/^./, c => c.toUpperCase())
    return `${name} ${match[2]}${match[3] ? `.${match[3]}` : ''}`
  }

  return id.replace(/^claude-/, '') || '—'
}

function clip(text: string, max: number): string {
  const clean = text.trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function bar(width: number, ratio: number): { filled: string; empty: string } {
  const on = Math.max(0, Math.min(width, Math.round(ratio * width)))
  return { filled: '█'.repeat(on), empty: '░'.repeat(width - on) }
}

const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

// --------------------------------------------------------------- flow helpers

function flowRatio(flow: Flow): number {
  if (flow.isFinished) return 1
  return flow.total > 0 ? Math.min(1, flow.done / flow.total) : 0
}

function flowLabel(flow: Flow): string {
  if (flow.isFinished) return 'Done'
  const word = PHASE_WORDS[flow.phase]
  const counts = (flow.phase === 'build' || flow.phase === 'review') && flow.total > 0
  return counts ? `${word} ${flow.done}/${flow.total}` : word
}

function plannedOf(flow: Flow | null, runs: AgentRun[]): PlannedTask[] {
  if (!flow || flow.isFinished) return []
  const seen = new Set(runs.map(run => squash(run.description)))
  return flow.tasks.filter(task => task.role !== 'lead' && !seen.has(squash(task.title)))
}

async function togglePane($: EngineInterface, onlyOpen = false): Promise<boolean> {
  const panes = await $.ui.panes()
  const isOpen = panes.some(pane => pane.id === PANE)
  if (isOpen && !onlyOpen) {
    await $.ui.close({ id: PANE })
    return false
  }
  await $.ui.open({ id: PANE, title: 'Team' })
  return true
}

async function openOncePerFlow($: EngineInterface, key: string) {
  const panel = await read($, panelAtom)
  if (panel.autoOpenedFor === key) return
  await update($, panelAtom, p => ({ ...p, autoOpenedFor: key }))
  await togglePane($, true)
}

function blankRun(id: string, startedAt: number): AgentRun {
  return {
    id,
    agentId: id,
    type: 'other',
    description: 'Subagent',
    model: '',
    status: 'running',
    startedAt,
    contextTokens: 0,
    tokens: 0,
    costUsd: 0,
    requests: 0,
  }
}

/** Edits the run known by `id` (its row id or agent id); a run seen first by usage gets a stub. */
async function editRun($: EngineInterface, id: string, edit: (run: AgentRun) => AgentRun) {
  const at = await $.clock.now()
  await update($, agentsAtom, list => {
    const index = list.findIndex(run => run.id === id || run.agentId === id)
    if (index < 0) return [...list, edit(blankRun(id, at))].slice(-MAX_RUNS)
    return list.map((run, i) => (i === index ? edit(run) : run))
  })
}

// ------------------------------------------------------------------ progress

type Input = Record<string, unknown>

function readTasks(raw: unknown): PlannedTask[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const tasks: PlannedTask[] = []
  for (const item of raw.slice(0, MAX_TASKS)) {
    const entry = (item ?? {}) as Input
    const title = typeof entry.title === 'string' ? clip(entry.title, 80) : ''
    if (title === '') continue
    const role = typeof entry.role === 'string' && entry.role.trim() !== '' ? clip(roleOfType(entry.role), 40) : 'other'
    tasks.push({ title, role })
  }
  return tasks
}

function mergeFlow(previous: Flow | null, input: Input): Flow {
  const title = typeof input.title === 'string' && input.title.trim() !== '' ? clip(input.title, 80) : undefined
  const isFresh =
    !previous || previous.isFinished || previous.isAuto === true || (title !== undefined && title !== previous.title)
  const base: Flow =
    isFresh || !previous
      ? { title: title ?? previous?.title ?? 'Task', tier: '', phase: 'triage', total: 0, done: 0, isFinished: false, tasks: [] }
      : previous

  const tier = TIERS.find(t => t === input.tier) ?? base.tier
  const phase = PHASES.find(p => p === input.phase) ?? base.phase
  const tasks = readTasks(input.tasks) ?? base.tasks
  const total =
    typeof input.total === 'number' && Number.isFinite(input.total)
      ? Math.max(0, Math.floor(input.total))
      : Array.isArray(input.tasks)
        ? tasks.length
        : base.total
  const rawDone = typeof input.done === 'number' && Number.isFinite(input.done) ? Math.floor(input.done) : base.done
  const isFinished = typeof input.finished === 'boolean' ? input.finished : base.isFinished

  return {
    title: base.title,
    tier,
    phase,
    total,
    done: Math.max(0, Math.min(total, isFinished && input.finished === true ? total : rawDone)),
    isFinished,
    tasks,
  }
}

// ------------------------------------------------------------- helper calls

export type HelperCall = { type: 'gateway' | 'local-llm'; task: string }

/**
 * Recognises a Bash call of the local-llm.ps1 helper (examples/local-helper), so the /team panel can
 * list it like a subagent. `-Backend gateway` is an OpenAI-compatible gateway; any other backend is a local model.
 */
export function helperCall(command: string): HelperCall | null {
  if (!/local-llm\.ps1/i.test(command)) return null
  const backend = /-Backend\s+['"]?([\w-]+)/i.exec(command)?.[1]?.toLowerCase()
  const task = /-Task\s+['"]?([\w-]+)/i.exec(command)?.[1]?.toLowerCase() ?? 'ask'
  return { type: backend === 'gateway' ? 'gateway' : 'local-llm', task }
}

/** The model the helper named in its banner line (`[local-llm: ... model <name> ...`), or ''. */
export function helperModel(output: string): string {
  return /^\[local-llm:[^\n]*?\bmodel\s+([^\s,\]]+)/m.exec(output)?.[1] ?? ''
}

/** How a helper call ended: denied, an error result or an interrupt is a failure; a background run is not waited for. */
export function helperOutcome(answer: unknown): { status: 'done' | 'failed'; note?: string; output: string } {
  const a = (answer ?? {}) as { deny?: unknown; isError?: unknown; text?: unknown; result?: unknown }
  const r = (a.result ?? {}) as { stdout?: unknown; interrupted?: unknown; backgroundTaskId?: unknown }
  const output = typeof r.stdout === 'string' ? r.stdout : typeof a.text === 'string' ? a.text : ''
  if (a.deny !== undefined || a.isError === true || r.interrupted === true) return { status: 'failed', output }
  if (typeof r.backgroundTaskId === 'string') return { status: 'done', note: 'in background', output }
  return { status: 'done', output }
}

const KEPT_HELPERS = 5

/**
 * What a new task keeps of the run list: running runs, plus the last few finished helper calls,
 * so the owner can still see that the helpers were used. Called when the lead reports a new task
 * and when the automatic band starts.
 */
export function keepOnNewTask(list: AgentRun[]): AgentRun[] {
  const helpers = new Set(list.filter(run => run.isHelper && run.status !== 'running').slice(-KEPT_HELPERS))
  return list.filter(run => run.status === 'running' || helpers.has(run))
}

// ---------------------------------------------------------------- auto start

const AUTO_AFTER_CALLS = 3
// Calls that are bookkeeping, not work.
const IGNORED_FOR_AUTO = [PROGRESS_TOOL, STEP_TOOL, 'ToolSearch']

// What the current turn of the main session has done. Module scope is fine: a
// reload mid-turn only delays the safety net to the next turn.
const turn = { calls: 0, isReported: false, prompt: '' }

/** A band titled from the person's message, for a task the lead did not report. */
export function autoFlow(prompt: string): Flow {
  const firstLine = prompt.split('\n').find(line => line.trim() !== '') ?? ''
  const words = firstLine.trim().split(/\s+/).slice(0, 6).join(' ')
  const title = words === '' ? 'Working' : clip(words, 60)
  return { title, tier: '', phase: 'build', total: 0, done: 0, isFinished: false, tasks: [], isAuto: true }
}

// ------------------------------------------------------------------ register

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)

    await $.tool.register({
      name: 'progress',
      description:
        'Report the lead\'s current task so the person sees a progress band above the prompt. Call it once you have triaged ' +
        'a task (title, tier, phase, the planned tasks with the role that will do each), again when the phase changes or ' +
        'tasks finish (done), and with finished: true when everything is complete. Omitted fields keep their value; a new ' +
        'title starts a fresh task. Only the lead may call it. Use it for any task that edits files or takes more than ' +
        'a couple of tool calls, with or without subagents. ' +
        'Always send it in the same message as another tool call (in parallel), never in a message of its own: ' +
        'a call alone costs a whole extra turn.',
      // Kept in the tool list, not behind ToolSearch: a deferred tool was too easy to skip.
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short name of the task (80 characters at most)' },
          tier: { type: 'string', enum: TIERS },
          phase: { type: 'string', enum: PHASES },
          total: { type: 'integer', description: 'Number of tasks; defaults to the length of tasks' },
          done: { type: 'integer', description: 'Tasks finished so far' },
          finished: { type: 'boolean', description: 'True when the whole task is complete' },
          tasks: {
            type: 'array',
            description: 'The planned tasks (50 at most)',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                role: {
                  type: 'string',
                  description: 'The subagent type that will do it (e.g. general-purpose, engineer), or "lead" for your own work',
                },
              },
              required: ['title', 'role'],
            },
          },
        },
      },
    })

    await $.tool.register({
      name: 'step',
      description:
        'For subagents only: report your own progress so the person sees it in the team panel. Call it with total ' +
        '(the steps you plan, 3 to 8) and done: 0 with your first other tool call, then with done and a few-word note ' +
        'as each step finishes. Always send it in the same message as your next other tool call, never alone: ' +
        'a call alone costs a whole extra turn.',
      inputSchema: {
        type: 'object',
        properties: {
          done: { type: 'integer', description: 'Steps finished so far' },
          total: { type: 'integer', description: 'Steps planned' },
          note: { type: 'string', description: 'A few words on the step just finished' },
        },
        required: ['done'],
      },
      isDeferred: false,
    })

    await $.command.register({ name: 'team', description: 'Show or hide the team panel of subagents', argumentHint: '[open | lean [on|off]]' })

    // Colors given in earlier sessions come back, so a type keeps its color.
    try {
      const saved = await $.store.get(COLORS_KEY)
      if (isColorMap(saved)) await update($, colorsAtom, given => ({ ...saved, ...given }))
    } catch {
      // No saved colors: types get theirs as they appear.
    }

    try {
      $.clock.every(1000, () => {
        void (async () => {
          const runs = await read($, agentsAtom)
          if (runs.some(run => run.status === 'running')) {
            const at = await $.clock.now()
            await update($, nowAtom, () => at)
          }
        })().catch(() => undefined)
      })
    } catch {
      // No clock: elapsed times just stay still.
    }

    await ollamaStart($)

    return started
  })

  // Teach the lead when to report, so nobody has to edit their CLAUDE.md.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const skip = e.traits.some(t => t === 'bare' || t === 'teammate' || t === 'analysis')
    if (skip) return composed
    const withGuide = { ...composed, sections: [...composed.sections, { id: 'team-progress:guide', text: LEAD_GUIDE, scope: 'session' as const }] }
    return ollamaCompose($, e, withGuide)
  })

  // Safety net: if the lead works through several tool calls in a turn without
  // reporting, and no task is active, the band starts by itself.
  on('prompt.submit', async ($, e, next) => {
    turn.calls = 0
    turn.isReported = false
    turn.prompt = typeof e.text === 'string' ? e.text : ''
    await ollamaSubmit($, e)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (!e.agentId && !IGNORED_FOR_AUTO.includes(e.tool)) {
      turn.calls += 1
      if (turn.calls === AUTO_AFTER_CALLS && !turn.isReported) {
        try {
          const flow = await read($, flowAtom)
          if (flow === null || flow.isFinished) {
            await update($, flowAtom, () => autoFlow(turn.prompt))
            await update($, agentsAtom, keepOnNewTask)
          }
        } catch {
          // The band is a courtesy; never disturb the call.
        }
      }
    }

    // A helper script call shows in /team as its own row, running until the call returns.
    const helper = e.tool === 'Bash' && typeof e.command === 'string' ? helperCall(e.command) : null
    if (!helper) return next(e)
    const id = `helper:${e.tool_use_id}`
    try {
      await editRun($, id, run => ({ ...run, agentId: undefined, type: helper.type, description: `${helper.type === 'gateway' ? 'Gateway' : 'Local model'} ${helper.task}`, isHelper: true }))
      await rememberColors($, [helper.type])
      const at = await $.clock.now()
      await update($, nowAtom, () => at)
    } catch {
      // The row is a courtesy; never disturb the call.
    }
    const answer = await next(e)
    try {
      const end = helperOutcome(answer)
      const at = await $.clock.now()
      await editRun($, id, run => ({ ...run, status: end.status, endedAt: at, model: helperModel(end.output) || run.model, stepNote: end.note }))
    } catch {
      // Same: the call's answer goes back untouched.
    }
    return answer
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'team' }, async ($, e) => {
    const words = e.args.trim().split(/\s+/)
    if (words[0] === 'lean') return { text: await leanCommand($, words[1] ?? '') }
    const isOpen = await togglePane($, e.args.trim() === 'open')
    return { text: isOpen ? 'Team panel opened.' : 'Team panel closed.' }
  })

  on('tool.call', { tool: PROGRESS_TOOL }, async ($, e) => {
    if (e.agentId) return { result: 'ignored: only the lead reports progress' }

    const input = e as unknown as Input
    const before = await read($, flowAtom)
    const next = mergeFlow(before, input)
    const isFresh = before === null || before.title !== next.title || before.isFinished || before.isAuto === true
    turn.isReported = true
    await rememberColors($, next.tasks.map(task => task.role))

    await update($, flowAtom, () => next)
    if (isFresh) {
      await update($, agentsAtom, keepOnNewTask)
    }

    const planned = readTasks(input.tasks) ?? []
    if (planned.some(task => task.role !== 'lead')) {
      await openOncePerFlow($, next.title)
    }

    return { result: `ok: ${next.title} · ${flowLabel(next)}` }
  }).catch(() => ({ result: 'ignored: the progress band could not record this update' }))

  on('tool.call', { tool: STEP_TOOL }, async ($, e) => {
    if (!e.agentId) return { result: 'ignored: only subagents report steps' }

    const input = e as unknown as Input
    const done = Math.max(0, Math.floor(n0(input.done)))
    const total = typeof input.total === 'number' && input.total > 0 ? Math.floor(input.total) : undefined
    const note = typeof input.note === 'string' ? clip(input.note, 60) : undefined

    await editRun($, e.agentId, run => {
      const stepTotal = total ?? run.stepTotal
      return {
        ...run,
        stepTotal,
        stepDone: stepTotal !== undefined ? Math.min(done, stepTotal) : done,
        stepNote: note ?? run.stepNote,
      }
    })

    return { result: 'ok' }
  }).catch(() => ({ result: 'ignored: the team panel could not record this step' }))

  on('agent.spawn', async ($, e, next) => {
    const type = roleOfType(e.subagentType)
    const isQuick = QUICK_TYPES.includes(type)
    const wantsSteps = !isQuick && !e.prompt.includes(STEP_TOOL)
    const spawned = await ollamaSpawn($, wantsSteps ? { ...e, prompt: e.prompt + STEP_NOTE } : e, next)

    try {
      if (spawned.deny === undefined) {
        const id = spawned.agentId ?? e.tool_use_id
        await editRun($, id, run => ({
          ...run,
          agentId: spawned.agentId,
          type,
          description: e.description,
          model: run.model || spawned.model,
        }))
        await rememberColors($, [type])
        const at = await $.clock.now()
        await update($, nowAtom, () => at)

        if (!isQuick) {
          const flow = await read($, flowAtom)
          await openOncePerFlow($, flow?.title ?? '(no task)')
        }
      }
    } catch {
      // Bookkeeping must never fail a spawn.
    }

    return spawned
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const result = yield* ollamaStep($, e, next)

    try {
      const usage = result.usage
      const model = usage?.model || e.model
      const cost = measure(model, usage ?? {})

      if (e.agentId) {
        await editRun($, e.agentId, run => ({
          ...run,
          model: model || run.model,
          contextTokens: cost.context,
          tokens: run.tokens + cost.tokens,
          costUsd: run.costUsd + cost.costUsd,
          requests: run.requests + 1,
          status: 'running',
        }))
      } else {
        await update($, leadAtom, lead => ({
          model: model || lead.model,
          tokens: lead.tokens + cost.tokens,
          costUsd: lead.costUsd + cost.costUsd,
        }))
      }
    } catch {
      // Usage is a courtesy; never disturb the turn.
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {
      try {
        const at = await $.clock.now()
        const status = e.reason === 'answer' ? 'done' : 'failed'
        await editRun($, e.agentId, run => {
          const ended = { ...run, status, endedAt: at } as AgentRun
          if (run.requests > 0 || !e.usage) return ended
          const cost = measure(e.usage.model, e.usage)
          return {
            ...ended,
            model: run.model || e.usage.model,
            contextTokens: cost.context,
            tokens: cost.tokens,
            costUsd: cost.costUsd,
          }
        })
      } catch {
        // Ignore: the turn must end regardless.
      }
    } else {
      // A turn can start without a typed message, so the count restarts here too.
      turn.calls = 0
      turn.isReported = false
      // A band the mod started itself ends with the turn.
      try {
        const flow = await read($, flowAtom)
        if (flow?.isAuto && !flow.isFinished) {
          await update($, flowAtom, f => (f ? { ...f, isFinished: true } : f))
        }
      } catch {
        // Ignore: the turn must end regardless.
      }
    }

    return ollamaComplete($, e, next)
  })

  // ---------------------------------------------------------------------- UI

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const flow = await read($, flowAtom)
    const { Box, Text, Button } = $.ui.resolve(e)
    // The Ollama rows sit right under the progress band, above other mods' rows.
    const ollama = e.props.hasSurvey ? null : await ollamaRow($, e)
    if (ollama === null && (flow === null || e.props.hasSurvey)) return next(e)

    let below = null
    try {
      const rest = await next(e)
      if (rest && rest.type !== 'engine') below = rest
    } catch {
      // Another mod's band failed; show ours alone.
    }

    if (flow === null || e.props.hasSurvey) {
      if (below === null) return ollama ?? next(e)
      return (
        <Box flexDirection="column">
          {ollama}
          {below}
        </Box>
      )
    }

    const runs = await read($, agentsAtom)
    const columns = e.props.bodyColumns
    const color = flow.isFinished ? GOOD : ACCENT
    const ratio = flowRatio(flow)
    const track = bar(Math.max(6, Math.min(30, Math.round(columns / 6))), ratio)
    const running = runs.filter(run => run.status === 'running').length
    const count = runs.length + plannedOf(flow, runs).length
    const teamLabel = running > 0 ? `Team ${running}/${count}` : `Team ×${count}`

    const row = (
      <Box gap={1}>
        <Box width={Math.max(14, Math.min(flow.title.length + 3, 40, Math.round(columns / 3)))} flexShrink={0}>
          <Text color={color}>● </Text>
          <Text wrap="truncate-end">{flow.title}</Text>
        </Box>
        {flow.tier !== '' && <Text dimColor>{TIER_WORDS[flow.tier]}</Text>}
        <Text color={color}>{`${track.filled}${track.empty}`}</Text>
        <Text bold>{flowLabel(flow)}</Text>
        <Text dimColor>{`${Math.round(ratio * 100)}%`}</Text>
        <Button key="team" label={teamLabel} plain onPress={() => togglePane($)} />
        <Button key="dismiss" label="✕" plain role="dismiss" onPress={() => update($, flowAtom, () => null)} />
      </Box>
    )

    if (below === null && ollama === null) return row

    return (
      <Box flexDirection="column">
        {row}
        {ollama}
        {below}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const flow = await read($, flowAtom)
    const runs = await read($, agentsAtom)
    const lead = await read($, leadAtom)
    const panel = await read($, panelAtom)
    const now = await read($, nowAtom)
    const colors = await read($, colorsAtom)
    const { Box, Text, Button } = $.ui.resolve(e)

    const running = runs.filter(run => run.status === 'running').reverse()
    const finished = runs.filter(run => run.status !== 'running').reverse()
    const planned = plannedOf(flow, runs)
    // Ollama runs cost nothing here, so they stay out of the estimated total.
    const team = runs.reduce((sum, run) => ({ tokens: sum.tokens + run.tokens, costUsd: sum.costUsd + (run.ollamaModel || run.isHelper ? 0 : run.costUsd) }), {
      tokens: 0,
      costUsd: 0,
    })
    const columns = e.props.bodyColumns

    const agentRow = (run: AgentRun) => {
      const roleColor = colorOf(roleOfType(run.type), colors)
      const glyph = run.status === 'running' ? '●' : run.status === 'done' ? '✓' : '✗'
      const glyphColor = run.status === 'running' ? roleColor : run.status === 'done' ? GOOD : BAD
      const width = Math.max(8, Math.min(16, Math.round(columns / 4)))
      const hasSteps = run.stepTotal !== undefined && run.stepTotal > 0
      const stepRatio = hasSteps ? (run.stepDone ?? 0) / (run.stepTotal ?? 1) : 0
      const track = bar(width, run.status === 'done' ? 1 : stepRatio)
      const barColor = run.status === 'done' ? GOOD : run.status === 'failed' ? BAD : roleColor
      const lit = run.status === 'done' || hasSteps
      const elapsed = Math.max(run.endedAt ?? now, run.startedAt) - run.startedAt
      const steps = hasSteps ? `${run.stepDone ?? 0}/${run.stepTotal}${run.stepNote ? ` ${run.stepNote}` : ''} · ` : ''

      return (
        <Box key={run.id} flexDirection="column" marginBottom={1}>
          <Text>
            <Text color={glyphColor}>{glyph} </Text>
            <Text bold>{run.description}</Text>
          </Text>
          <Text>
            {'  '}
            <Text color={roleColor}>{run.type}</Text>
            {run.ollamaModel ? (
              <Text>
                <Text dimColor>{' · '}</Text>
                <Text color={ACCENT}>Ollama</Text>
                <Text dimColor>{` ${run.ollamaModel}`}</Text>
              </Text>
            ) : run.isHelper ? (
              <Text dimColor>{run.model ? ` · ${run.model}` : ''}</Text>
            ) : (
              <Text dimColor>{` · ${showModel(run.model)}`}</Text>
            )}
          </Text>
          <Text>
            {'  '}
            {lit ? <Text color={barColor}>{track.filled}</Text> : null}
            <Text dimColor>{lit ? track.empty : `${track.filled}${track.empty}`}</Text>
            <Text dimColor>
              {` ${steps}${run.isHelper ? `${run.stepNote ? `${run.stepNote} · ` : ''}0 tok · free` : `${showTokens(run.tokens)} tok${run.ollamaModel ? '' : ` · ≈${showCost(run.costUsd)}`}`} · ${showClock(elapsed)}`}
            </Text>
          </Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {flow !== null && (
          <Text bold>
            {`${flow.title}${flow.tier !== '' ? ` · ${TIER_WORDS[flow.tier]}` : ''} · ${flowLabel(flow)}`}
          </Text>
        )}
        <Text dimColor>
          {lead.ollamaModel
            ? `Lead Ollama ${lead.ollamaModel}: ${showTokens(lead.tokens)} tok · Team: ${showTokens(team.tokens)} tok ≈${showCost(team.costUsd)}`
            : `Lead ${showModel(lead.model)}: ${showTokens(lead.tokens)} tok ≈${showCost(lead.costUsd)} · Team: ${showTokens(team.tokens)} tok ≈${showCost(team.costUsd)}`}
        </Text>
        <Box height={1} />
        {runs.length === 0 && planned.length === 0 && <Text>No subagents yet.</Text>}
        {running.length > 0 && <Text dimColor>{`Running · ${running.length}`}</Text>}
        {running.map(agentRow)}
        {finished.length > 0 && (
          <Button
            key="done"
            plain
            label={`${panel.isDoneCollapsed ? '▸' : '▾'} Finished · ${finished.length}`}
            onPress={() => update($, panelAtom, p => ({ ...p, isDoneCollapsed: !p.isDoneCollapsed }))}
          />
        )}
        {!panel.isDoneCollapsed && finished.map(agentRow)}
        {planned.length > 0 && <Text dimColor>{`Planned · ${planned.length}`}</Text>}
        {planned.map((task, index) => (
          <Text>
            <Text color={colorOf(task.role, colors)}>◷</Text>
            {` ${index + 1}. ${task.title} · ${task.role}`}
          </Text>
        ))}
      </Box>
    )
  })

  // The Ollama routing hooks (a plugin has one hooks module, so they are added from here).
  registerOllama(on, options)
}
