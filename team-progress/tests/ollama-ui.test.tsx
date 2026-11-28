import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { renderOllama } from '../hooks/ollama/ui'
import type { ModelInfo, OllamaActions, OllamaActivity, OllamaView, WorkerRow } from '../hooks/ollama/types'

const LOCAL: ModelInfo = { name: 'qwen3-coder:30b', label: 'qwen3-coder:30b', isCloud: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
const OTHER: ModelInfo = { name: 'gpt-oss:20b', label: 'gpt-oss:20b', isCloud: false, efforts: [] }
const CLOUD: ModelInfo = { name: 'gpt-oss:120b-cloud', label: 'gpt-oss:120b', isCloud: true, efforts: ['on', 'off'] }

function viewWith(patch: Partial<OllamaView> = {}, prefs: Partial<OllamaView['prefs']> = {}): OllamaView {
  return {
    prefs: { mode: 'full', model: 'qwen3-coder:30b', ...prefs },
    models: [LOCAL, OTHER, CLOUD],
    connection: { base: 'http://127.0.0.1:11434', isConnected: true },
    isPanelOpen: false,
    openMenu: null,
    isAdvancedOpen: false,
    showSpeed: false,
    usage: { requests: 0, inputTokens: 0, outputTokens: 0 },
    contextOptions: [
      { label: '64K', value: 65536 },
      { label: '128K (Default)', value: 131072 },
      { label: '256K (running)', value: 262144 },
    ],
    contextValue: 131072,
    ...patch,
  }
}

const IDLE: OllamaActivity = { workers: [], isExpanded: false }

function worker(id: string, status: WorkerRow['status'], extra: Partial<WorkerRow> = {}): WorkerRow {
  return { agentId: id, model: 'qwen3-coder:30b', task: `Task ${id}`, status, tokens: 3100, ...extra }
}

function recorder() {
  const calls: string[] = []
  const actions = {
    setMode: (m: string) => calls.push(`mode:${m}`),
    setModel: (m: string) => calls.push(`model:${m}`),
    setEffort: (r: string, e: string | undefined) => calls.push(`effort:${r}:${e}`),
    setContext: (v: number | 'auto') => calls.push(`context:${v}`),
    setAddress: (a: string) => calls.push(`address:${a}`),
    setShowSpeed: (on: boolean) => calls.push(`speed:${on}`),
    refresh: () => calls.push('refresh'),
    togglePanel: () => calls.push('panel'),
    toggleAdvanced: () => calls.push('advanced'),
    toggleWorkers: () => calls.push('workers'),
    openMenu: (m: unknown) => calls.push(`menu:${String(m)}`),
    dismissNotice: () => calls.push('dismiss'),
  } as OllamaActions
  return { calls, actions }
}

function engine(on: Parameters<TestBody>[1]) {
  on('tool.register', (_, e) => ({ value: { tool: e.name } }))
  on('command.register', () => ({ value: { command: 'team' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.now', () => ({ value: 1_000 }))
}

type Scene = { view: OllamaView; activity?: OllamaActivity; actions?: OllamaActions; columns?: number; surface?: 'terminal' | 'desktop' }

/** Mounts renderOllama through a test-only AbovePrompt hook; `rendered` reports whether it drew anything. */
async function draw($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], scene: Scene) {
  engine(on)
  const { actions } = recorder()
  let rendered = false
  on('ui.render', { component: 'AbovePrompt' }, ($$, e, next) => {
    const out = renderOllama($$.ui.resolve(e), scene.view, scene.activity ?? IDLE, scene.actions ?? actions, {
      bodyColumns: scene.columns ?? 100,
      surface: e.surface,
    })
    rendered = out !== null
    return out ?? next(e)
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'team-progress',
    component: 'AbovePrompt',
    props: { hasSurvey: false, bodyColumns: scene.columns ?? 100 },
    surface: scene.surface ?? 'terminal',
  } as never)
  return { ui, isRendered: () => rendered }
}

const texts = async (ui: Awaited<ReturnType<typeof draw>>['ui'], type = 'Text') =>
  (await ui.findAll({ type })).map(f => f.text)

test('mode Off with the panel closed and no notice draws nothing', async ($, on) => {
  const { ui, isRendered } = await draw($, on, { view: viewWith({}, { mode: 'off' }) })
  expect(isRendered()).toBe(false)
  await ui.unmount()
})

test('Subagents mode names the role and the model; Full says Ollama', async ($, on) => {
  const sub = await draw($, on, { view: viewWith({}, { mode: 'subagent', model: 'gpt-oss:120b-cloud', subagentEffort: 'on' }) })
  expect(sub.isRendered()).toBe(true)
  expect(await sub.ui.find({ type: 'Text', text: 'Subagents →' })).toBeDefined()
  expect(await sub.ui.find({ type: 'Text', text: 'gpt-oss:120b' })).toBeDefined()
  expect(await sub.ui.find({ type: 'Text', text: ' cloud' })).toBeDefined()
  expect(await sub.ui.find({ type: 'Text', text: 'Thinking on' })).toBeDefined()
  await sub.ui.unmount()
})

test('Full shows Ollama, the model, effort and speed; the mode buttons call setMode', async ($, on) => {
  const { calls, actions } = recorder()
  const { ui } = await draw($, on, {
    view: viewWith({ showSpeed: true, tokensPerSecond: 41.4 }, { fullEffort: 'high' }),
    actions,
  })
  expect((await texts(ui)).join('')).toContain('Ollama')
  expect(await ui.find({ type: 'Text', text: 'qwen3-coder:30b' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'High' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '41 tok/s' })).toBeDefined()
  await ui.press({ plugin: 'test', key: 'ollama-mode-subagent' })
  await ui.press({ plugin: 'test', key: 'ollama-mode-off' })
  await ui.press({ plugin: 'test', key: 'ollama-settings' })
  expect(calls).toEqual(['mode:subagent', 'mode:off', 'panel'])
  await ui.unmount()
})

test('a notice draws with its dismiss button even in mode Off; not connected turns the mark red', async ($, on) => {
  const { calls, actions } = recorder()
  const view = viewWith(
    { notice: 'Ollama not reachable at localhost:11434. Request denied.', connection: { base: 'http://127.0.0.1:11434', isConnected: false } },
    { mode: 'full' },
  )
  const { ui } = await draw($, on, { view, actions })
  expect(await ui.find({ type: 'Text', text: /not reachable/ })).toBeDefined()
  const mark = await ui.find({ type: 'Text', text: '◆ ' })
  expect(mark?.props.color).toBe('#e5534b')
  await ui.press({ plugin: 'test', key: 'ollama-dismiss-notice' })
  expect(calls).toEqual(['dismiss'])
  await ui.unmount()
})

test('a pending notice keeps the row on screen in mode Off', async ($, on) => {
  const off = await draw($, on, { view: viewWith({ notice: 'x failed' }, { mode: 'off' }) })
  expect(off.isRendered()).toBe(true)
  await off.ui.unmount()
})

test('worker rows: failed, running, then finished newest first; five at most, then +N more', async ($, on) => {
  const workers = [
    worker('a', 'done'),
    worker('b', 'done'),
    worker('c', 'running'),
    worker('d', 'failed'),
    worker('e', 'stopped'),
    worker('f', 'starting', { model: '', tokens: 0 }),
  ]
  const { ui } = await draw($, on, { view: viewWith(), activity: { workers, isExpanded: true } })
  const rows = (await ui.findAll({ type: 'Text', text: /Task / })).filter(f => f.text.startsWith('  '))
  expect(rows).toHaveLength(5)
  const order = rows.map(r => /Task (\w)/.exec(r.text)?.[1])
  expect(order).toEqual(['d', 'c', 'f', 'e', 'b'])
  expect(rows[0]?.text).toContain('failed')
  expect(rows[2]?.text).toContain('Starting…')
  expect(rows[3]?.text).toContain('Stopped')
  expect(await ui.find({ type: 'Text', text: '  +1 more' })).toBeDefined()
  await ui.unmount()
})

test('the subagent count button toggles the list and shows running over total', async ($, on) => {
  const { calls, actions } = recorder()
  const workers = [worker('a', 'running'), worker('b', 'running'), worker('c', 'done')]
  const { ui } = await draw($, on, { view: viewWith(), activity: { workers, isExpanded: false }, actions })
  expect(await ui.find({ type: 'Button', text: '2/3 subagents ▾' })).toBeDefined()
  await ui.press({ plugin: 'test', key: 'ollama-workers' })
  expect(calls).toEqual(['workers'])
  await ui.unmount()
})

test('under 52 columns the mode buttons become one Select', async ($, on) => {
  const { calls, actions } = recorder()
  const { ui } = await draw($, on, { view: viewWith(), actions, columns: 40 })
  expect(await ui.find({ type: 'Button', key: 'ollama-mode-full' })).toBeUndefined()
  expect(await ui.find({ type: 'Select', key: 'ollama-mode' })).toBeDefined()
  await ui.select({ plugin: 'test', key: 'ollama-mode', value: 'subagent' })
  expect(calls).toEqual(['mode:subagent'])
  await ui.unmount()
})

test('100 columns keep the three mode buttons and no Select', async ($, on) => {
  const wide = await draw($, on, { view: viewWith(), columns: 100 })
  expect(await wide.ui.find({ type: 'Select', key: 'ollama-mode' })).toBeUndefined()
  expect(await wide.ui.find({ type: 'Button', key: 'ollama-mode-subagent' })).toBeDefined()
  await wide.ui.unmount()
})

test('a long model name is cut with an ellipsis to keep the right side whole', async ($, on) => {
  const name = 'a-very-long-model-name-for-testing-truncation:70b'
  const view = viewWith({ models: [{ ...OTHER, name, label: name }] }, { model: name })
  const { ui } = await draw($, on, { view, columns: 60 })
  const model = (await ui.findAll({ type: 'Text', text: /…/ }))[0]
  expect(model?.text.endsWith('…')).toBe(true)
  expect(await ui.find({ type: 'Button', key: 'ollama-mode-off' })).toBeDefined()
  await ui.unmount()
})

test('the panel lists models, marks the saved one, flags a missing one and picks on press', async ($, on) => {
  const { calls, actions } = recorder()
  const view = viewWith({ isPanelOpen: true }, { model: 'gone:7b' })
  const { ui } = await draw($, on, { view, actions })
  expect(await ui.find({ type: 'Input', key: 'ollama-model-filter' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /gone:7b \(unavailable\)/ })).toBeDefined()
  await ui.press({ plugin: 'test', key: 'ollama-model-gpt-oss:20b' })
  expect(calls).toEqual(['model:gpt-oss:20b'])
  await ui.unmount()
})

test('the model list shows eight rows and a +N more button', async ($, on) => {
  const many = Array.from({ length: 12 }, (_, i): ModelInfo => ({
    name: `m${String(i).padStart(2, '0')}:1b`,
    label: `m${i}`,
    isCloud: false,
    efforts: [],
  }))
  const { ui } = await draw($, on, { view: viewWith({ isPanelOpen: true, models: many }, { model: 'm00:1b' }) })
  const rows = (await ui.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('ollama-model-m') && b.key !== 'ollama-model-more')
  expect(rows).toHaveLength(8)
  expect(await ui.find({ type: 'Button', text: '+4 more' })).toBeDefined()
  await ui.unmount()
})

test('effort choices appear only when the model has efforts, one set per role in Full', async ($, on) => {
  const { calls, actions } = recorder()
  const withEffort = await draw($, on, { view: viewWith({ isPanelOpen: true }), actions })
  expect(await withEffort.ui.find({ type: 'Text', text: 'Subagent effort' })).toBeDefined()
  await withEffort.ui.press({ plugin: 'test', key: 'ollama-effort-subagent-high' })
  await withEffort.ui.press({ plugin: 'test', key: 'ollama-effort-conversation-' })
  expect(calls).toEqual(['effort:subagent:high', 'effort:conversation:undefined'])
  await withEffort.ui.unmount()
})

test('a model with no efforts gets no effort field', async ($, on) => {
  const none = await draw($, on, { view: viewWith({ isPanelOpen: true }, { model: 'gpt-oss:20b' }) })
  expect(await none.ui.find({ type: 'Text', text: /effort|Effort/ })).toBeUndefined()
  await none.ui.unmount()
})

test('Subagents mode shows one effort field, not one per role', async ($, on) => {
  const sub = await draw($, on, { view: viewWith({ isPanelOpen: true }, { mode: 'subagent' }) })
  expect(await sub.ui.find({ type: 'Text', text: 'Subagent effort' })).toBeUndefined()
  expect(await sub.ui.find({ type: 'Text', text: 'Effort' })).toBeDefined()
  await sub.ui.unmount()
})

test('a model with an on/off switch shows Thinking choices', async ($, on) => {
  const thinking = await draw($, on, { view: viewWith({ isPanelOpen: true }, { model: 'gpt-oss:120b-cloud' }) })
  expect(await thinking.ui.find({ type: 'Text', text: 'Thinking' })).toBeDefined()
  await thinking.ui.unmount()
})

test('Advanced is collapsed by default and its button toggles it', async ($, on) => {
  const { calls, actions } = recorder()
  const closed = await draw($, on, { view: viewWith({ isPanelOpen: true }), actions })
  expect(await closed.ui.find({ type: 'Text', text: 'Context length' })).toBeUndefined()
  await closed.ui.press({ plugin: 'test', key: 'ollama-advanced' })
  expect(calls).toEqual(['advanced'])
  await closed.ui.unmount()
})

test('Advanced holds context, address, speed and usage', async ($, on) => {
  const { calls, actions } = recorder()
  const view = viewWith({ isPanelOpen: true, isAdvancedOpen: true, usage: { requests: 38, inputTokens: 412_000, outputTokens: 51_300 } })
  const open = await draw($, on, { view, actions })
  expect(await open.ui.find({ type: 'Text', text: 'Context length' })).toBeDefined()
  expect(await open.ui.find({ type: 'Text', text: ' (Default)' })).toBeDefined()
  expect(await open.ui.find({ type: 'Text', text: '● Connected' })).toBeDefined()
  expect(await open.ui.find({ type: 'Text', text: '38 requests · 412.0K in · 51.3K out tokens' })).toBeDefined()
  await open.ui.press({ plugin: 'test', key: 'ollama-context-65536' })
  await open.ui.press({ plugin: 'test', key: 'ollama-speed-on' })
  await open.ui.press({ plugin: 'test', key: 'ollama-refresh' })
  await open.ui.input({ plugin: 'test', key: 'ollama-address', text: 'localhost:9999' })
  expect(calls).toEqual(['context:65536', 'speed:true', 'refresh', 'address:localhost:9999'])
  await open.ui.unmount()
})
