import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { assignColor, colorOf, helperCall, helperModel, helperOutcome, keepOnNewTask } from '../hooks/register'

const BAND = {
  plugin: 'team-progress',
  component: 'AbovePrompt',
  props: { hasSurvey: false, bodyColumns: 100 },
} as const

const PANE = {
  plugin: 'team-progress',
  component: 'Pane',
  requestId: 'team-progress',
  props: {
    title: 'Team',
    isFocused: false,
    bodyColumns: 50,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

function engine(on: Parameters<TestBody>[1]) {
  on('tool.register', (_, e) => ({ value: { tool: e.name } }))
  on('command.register', () => ({ value: { command: 'team' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.now', () => ({ value: 1_000 }))
}

test('a worker gets the step line in its brief and shows its steps', async ($, on) => {
  engine(on)
  let prompt = ''
  on('agent.spawn', (_, e) => {
    prompt = e.prompt
    return { model: 'claude-sonnet-5-5', agentId: 'w1' }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn({ prompt: 'Do the thing', description: 'Add retry', subagentType: 'engineer' } as never)
  expect(prompt).toContain('mcp__team-progress__step')
  await $.tool.call({ tool: 'mcp__team-progress__step', done: 2, total: 5, note: 'tests', agentId: 'w1' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /2\/5 tests/ }))?.text).toContain('2/5 tests')
  expect((await ui.find({ type: 'Text', text: /Sonnet 5\.5/ }))?.text).toContain('engineer')
  await ui.unmount()
})

test('any working agent gets the step line; quick lookup agents do not', async ($, on) => {
  engine(on)
  const prompts: Record<string, string> = {}
  on('agent.spawn', (_, e) => {
    prompts[e.subagentType] = e.prompt
    return { model: 'claude-opus-5-5', agentId: e.subagentType }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn({ prompt: 'Build it', description: 'Build API', subagentType: 'general-purpose' } as never)
  await $.agent.spawn({ prompt: 'Find it', description: 'Find files', subagentType: 'Explore' } as never)
  expect(prompts['general-purpose']).toContain('mcp__team-progress__step')
  expect(prompts.Explore).toBe('Find it')
})

test('the lead learns when to report from the system prompt', async ($, on) => {
  engine(on)
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }] }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const { sections } = await $.prompt.compose({
    model: 'claude-opus-5-5',
    promptModel: 'claude-opus-5-5',
    surfaces: ['desktop'],
    tools: [],
    outputStyle: null,
    traits: [],
  } as never)
  const guide = sections.find(s => s.id === 'team-progress:guide')
  expect(guide?.scope).toBe('session')
  expect(guide?.text).toContain('mcp__team-progress__progress')
})

test('a planned task can name any agent type', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__team-progress__progress',
    title: 'Ship it',
    tasks: [{ title: 'Write docs', role: 'my-plugin:docs-writer' }],
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /Write docs/ }))?.text).toContain('docs-writer')
  await ui.unmount()
})

test('built-in and team agent types have fixed, different colors', () => {
  const fixed = ['engineer', 'senior-engineer', 'code-reviewer', 'qa-checker', 'design-advisor', 'fork', 'Explore', 'general-purpose', 'Plan', 'claude-code-guide', 'statusline-setup']
  const colors = fixed.map(t => colorOf(t, {}))
  expect(new Set(colors).size).toBe(fixed.length)
  expect(colorOf('Plan', {})).not.toBe(colorOf('claude-code-guide', {}))
  expect(colorOf('engineer', {})).toBe('#378ADD')
})

test('other agent types each get a color no one else has, and keep it', () => {
  let given: Record<string, string> = {}
  const types = Array.from({ length: 40 }, (_, i) => `custom-${i}`)
  for (const t of types) given = assignColor(given, t)
  const fixed = ['engineer', 'Plan', 'general-purpose', 'claude-code-guide', 'Explore'].map(t => colorOf(t, {}))
  const custom = types.map(t => colorOf(t, given))
  expect(new Set(custom).size).toBe(types.length)
  expect(custom.some(c => fixed.includes(c))).toBe(false)
  expect(assignColor(given, 'custom-3')).toBe(given)
  expect(assignColor(given, 'Plan')).toBe(given)
})

test('a color given in an earlier session comes back and new ones are saved', async ($, on) => {
  engine(on)
  let saved: unknown
  on('store.get', () => ({ value: { 'docs-writer': '#123456' } }))
  on('store.set', (_, e) => {
    saved = e.value
    return { value: undefined }
  })
  on('agent.spawn', (_, e) => ({ model: 'claude-opus-5-5', agentId: e.subagentType }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn({ prompt: 'Write', description: 'Docs', subagentType: 'docs-writer' } as never)
  await $.agent.spawn({ prompt: 'Test', description: 'Tests', subagentType: 'test-runner' } as never)
  const map = saved as Record<string, string>
  expect(map['docs-writer']).toBe('#123456')
  expect(map['test-runner']).toBeDefined()
  expect(map['test-runner']).not.toBe('#123456')
})

test('the band starts by itself when the lead works without reporting', async ($, on) => {
  engine(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: 'done' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Fix the broken login page on mobile please' } as never)

  await $.tool.call({ tool: 'Read', file_path: 'a.ts' } as never)
  await $.tool.call({ tool: 'Edit', file_path: 'a.ts' } as never)
  const quiet = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect(await quiet.find({ type: 'Text', text: /Fix the broken/ })).toBe(undefined)
  await quiet.unmount()

  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /Fix the broken/ }))?.text).toBe('Fix the broken login page on')
  await ui.unmount()

  // The lead's own report replaces the automatic band.
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'Login fix', phase: 'build' } as never)
  const replaced = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await replaced.find({ type: 'Text', text: /Login fix/ }))?.text).toBe('Login fix')
  await replaced.unmount()
})

test('no automatic band once the lead has reported this turn', async ($, on) => {
  engine(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: 'done' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Refactor the parser' } as never)
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'Parser refactor', phase: 'build', finished: true } as never)
  for (const tool of ['Read', 'Edit', 'Bash']) await $.tool.call({ tool } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect(await ui.find({ type: 'Text', text: /Refactor the parser/ })).toBe(undefined)
  await ui.unmount()
})

test('the band shows the lead task, tier and phase on every surface', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__team-progress__progress',
    title: 'Fix login bug',
    tier: 'hard',
    phase: 'build',
    tasks: [
      { title: 'Add retry', role: 'engineer' },
      { title: 'Review retry', role: 'code-reviewer' },
    ],
    done: 1,
  } as never)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect((await ui.find({ type: 'Text', text: /Build 1\/2/ }))?.text).toBe('Build 1/2')
    expect((await ui.find({ type: 'Text', text: /^Hard$/ }))?.text).toBe('Hard')
    expect((await ui.find({ type: 'Text', text: /50%/ }))?.text).toBe('50%')
    await ui.unmount()
  }
})

test('a subagent call to progress changes nothing', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'Real task', phase: 'plan' } as never)
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'Hijack', agentId: 'a1' } as never)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect(await ui.find({ type: 'Text', text: /Hijack/ })).toBe(undefined)
  expect((await ui.find({ type: 'Text', text: /^Plan$/ }))?.text).toBe('Plan')
  await ui.unmount()
})

test('the panel lists planned tasks and says when no subagents ran', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const empty = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect((await empty.find({ type: 'Text', text: /No subagents/ }))?.text).toBe('No subagents yet.')
  await empty.unmount()

  await $.tool.call({
    tool: 'mcp__team-progress__progress',
    title: 'Ship feature',
    tasks: [{ title: 'Build API', role: 'engineer' }, { title: 'Wire UI', role: 'lead' }],
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /Planned/ }))?.text).toBe('Planned · 1')
  expect(await ui.find({ type: 'Text', text: /Wire UI/ })).toBe(undefined)
  await ui.unmount()
})

const GATEWAY = 'powershell -NoProfile -File ~/.claude/tools/local-llm.ps1 -Task review -File d.diff -Backend gateway'

test('a helper script call is recognised by its backend and task', () => {
  expect(helperCall(GATEWAY)).toEqual({ type: 'gateway', task: 'review' })
  expect(helperCall('powershell -File local-llm.ps1 -Task summarize -File a.log')).toEqual({ type: 'local-llm', task: 'summarize' })
  expect(helperCall('powershell -File local-llm.ps1 -Task ask -Backend "local-api"')?.type).toBe('local-llm')
  expect(helperCall('npm test')).toBe(null)
})

test('the helper model comes from its banner line, and the outcome from the call result', () => {
  const out = '[local-llm: gateway (cloud), model model-a chosen by the gateway, 1 chunk(s); unverified; text left this PC]\nanswer'
  expect(helperModel(out)).toBe('model-a')
  expect(helperModel('no banner')).toBe('')
  expect(helperOutcome({ result: { stdout: out, stderr: '', interrupted: false } }).status).toBe('done')
  expect(helperOutcome({ result: { stdout: '', stderr: 'exit 2', interrupted: false }, isError: true }).status).toBe('failed')
  expect(helperOutcome({ result: { stdout: '', stderr: '', interrupted: true } }).status).toBe('failed')
  expect(helperOutcome({ deny: 'no' }).status).toBe('failed')
  expect(helperOutcome({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }).note).toBe('in background')
})

test('a gateway helper call shows in /team as a finished, free row', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: { stdout: '[local-llm: gateway (cloud), model model-b chosen by the gateway, 1 chunk(s)]\nok', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: GATEWAY } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /Gateway review/ }))?.text).toContain('Gateway review')
  expect((await ui.find({ type: 'Text', text: /model-b/ }))?.text).toContain('gateway')
  expect((await ui.find({ type: 'Text', text: /0 tok · free/ }))?.text).toContain('free')
  await ui.unmount()
})

test('a failed helper call shows as failed', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: { stdout: '', stderr: 'unreachable', interrupted: false }, isError: true }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: GATEWAY } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /✗/ }))?.text).toContain('✗')
  await ui.unmount()
})

test('a finished helper row stays when the lead starts a new task', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: { stdout: '[local-llm: gateway (cloud), model model-b]\nok', stderr: '', interrupted: false } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'First task', phase: 'build' } as never)
  await $.tool.call({ tool: 'Bash', command: GATEWAY } as never)
  await $.tool.call({ tool: 'mcp__team-progress__progress', title: 'Second task', phase: 'build' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /Gateway review/ }))?.text).toContain('Gateway review')
  await ui.unmount()
})

test('a new task keeps running runs and only the last five finished helper rows', () => {
  const run = (id: string, status: 'running' | 'done', isHelper = false) =>
    ({ id, type: 'x', description: id, model: '', status, startedAt: 0, contextTokens: 0, tokens: 0, costUsd: 0, requests: 0, isHelper }) as never
  const list = [run('a', 'done'), run('b', 'running'), ...[1, 2, 3, 4, 5, 6].map(n => run(`h${n}`, 'done', true))]
  expect(keepOnNewTask(list).map((r: { id: string }) => r.id)).toEqual(['b', 'h2', 'h3', 'h4', 'h5', 'h6'])
})
