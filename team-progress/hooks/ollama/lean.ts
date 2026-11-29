// Lean subagent requests: leave out tools a subagent has no use for (app, UI and connector tools),
// so each request carries thousands fewer tokens. Pure helpers; execution.ts applies them to every
// subagent request, to Claude or to Ollama. The main conversation and forks are never touched.
import type { Body, Tool } from './request'

/** Built-in tools that only make sense in the main conversation (they talk to the person or the app). */
export const UI_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'Artifact',
  'ArtifactComments',
  'ArtifactData',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'SuggestPluginInstall',
  'SuggestSkills',
  'SearchPlugins',
  'SearchSkills',
  'ListPlugins',
  'ListSkills',
  'ScheduleWakeup',
  'SendUserFile',
  'PushNotification',
  'RemoteTrigger',
  'CronCreate',
  'CronDelete',
  'CronList',
])

/** Connector tools a subagent keeps anyway: its own step reporting. */
export const KEPT_MCP_TOOLS: ReadonlySet<string> = new Set(['mcp__team-progress__step'])

/**
 * Below this many tools the agent's list was most likely chosen on purpose (a `tools:` line in its
 * definition), so it is left as it is.
 */
export const MIN_TOOLS_TO_TRIM = 16

/** The text of the request's first user message: the subagent's brief and its context. */
export function briefOf(body: Body): string {
  const first = body.messages?.[0]
  if (!first || first.role !== 'user') return ''
  if (typeof first.content === 'string') return first.content
  return first.content.map(b => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
}

/** True when the request is a loop's first: its messages hold the brief and no reply yet. */
export function isOpeningRequest(body: Body): boolean {
  const messages = body.messages ?? []
  return messages.length > 0 && messages[0]?.role === 'user' && !messages.some(m => m.role === 'assistant')
}

/**
 * The tool names a subagent drops, or null to leave its list alone (a short, chosen list).
 * Kept: built-in tools except the UI-only ones, nameless server tools, the step tool, and any tool
 * the brief names in full or by its connector (`mcp__server`). Decided once per subagent, on its
 * first request; a tool that appears later (loaded through ToolSearch) is never dropped.
 */
export function leanDrop(tools: Tool[], brief: string): Set<string> | null {
  if (tools.length < MIN_TOOLS_TO_TRIM) return null
  const drop = new Set<string>()
  for (const tool of tools) {
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name !== '' && !isKept(name, brief)) drop.add(name)
  }
  return drop
}

function isKept(name: string, brief: string): boolean {
  if (brief.includes(name)) return true
  if (!name.startsWith('mcp__')) return !UI_ONLY_TOOLS.has(name)
  if (KEPT_MCP_TOOLS.has(name)) return true
  const server = name.split('__').slice(0, 2).join('__')
  return brief.includes(server)
}

/**
 * The body without the dropped tools. Left whole when `tool_choice` forces a dropped tool. A cache
 * breakpoint on a dropped tool moves to the last tool that stays, so the cached prefix keeps its marker.
 */
export function applyLean(body: Body, drop: Set<string>): { changed: boolean; body: Body } {
  if (!body.tools) return { changed: false, body }
  const forced = (body.tool_choice as { name?: unknown } | undefined)?.name
  if (typeof forced === 'string' && drop.has(forced)) return { changed: false, body }
  const isDropped = (t: Tool) => typeof t.name === 'string' && drop.has(t.name)
  const tools = body.tools.filter(t => !isDropped(t))
  if (tools.length === body.tools.length) return { changed: false, body }
  const marker = body.tools.find(t => isDropped(t) && t.cache_control !== undefined)?.cache_control
  const last = tools[tools.length - 1]
  if (marker !== undefined && last && !tools.some(t => t.cache_control !== undefined)) {
    tools[tools.length - 1] = { ...last, cache_control: marker }
  }
  return { changed: true, body: { ...body, tools } }
}
