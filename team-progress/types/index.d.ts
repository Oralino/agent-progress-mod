// Ollama routing state. The plugin's types file must stand alone (no imports), so these shapes
// are written out here; hooks/ollama/types.ts holds the same shapes for the code that uses them.
export type OllamaPrefs = {
  mode: 'off' | 'subagent' | 'full'
  model: string | null
  fullEffort?: string
  subagentEffort?: string
}

export type OllamaModelInfo = {
  name: string
  label: string
  isCloud: boolean
  contextLength?: number
  defaultContext?: number
  efforts: string[]
  defaultEffort?: string
}

export type OllamaWorkerRow = {
  agentId: string
  model: string
  task: string
  status: 'starting' | 'running' | 'done' | 'failed' | 'stopped'
  tokens: number
  error?: string
}

export type OllamaView = {
  prefs: OllamaPrefs
  models: OllamaModelInfo[]
  connection: { base: string; isConnected: boolean; issue?: string }
  notice?: string
  isPanelOpen: boolean
  openMenu: 'model' | 'effort' | 'context' | null
  isAdvancedOpen: boolean
  showSpeed: boolean
  tokensPerSecond?: number
  usage: { requests: number; inputTokens: number; outputTokens: number }
  contextOptions: { label: string; value: number | 'auto' }[]
  contextValue: number | 'auto'
}

export type OllamaActivity = {
  workers: OllamaWorkerRow[]
  isExpanded: boolean
}

export type WindowOwner = {
  original: string | null
  written: string | null
}

export type Phase = 'triage' | 'plan' | 'build' | 'review' | 'qa' | 'commit'

export type Tier = 'trivial' | 'standard' | 'hard' | 'very-hard'

export type PlannedTask = {
  title: string
  role: string
}

export type Flow = {
  title: string
  tier: Tier | ''
  phase: Phase
  total: number
  done: number
  isFinished: boolean
  tasks: PlannedTask[]
  /** Started by the mod itself because the lead had not reported; finished when the turn ends. */
  isAuto?: boolean
}

export type AgentStatus = 'running' | 'done' | 'failed'

export type AgentRun = {
  id: string
  agentId?: string
  type: string
  description: string
  model: string
  status: AgentStatus
  startedAt: number
  endedAt?: number
  contextTokens: number
  tokens: number
  costUsd: number
  requests: number
  /** Self-reported by the worker through the `step` tool. */
  stepDone?: number
  stepTotal?: number
  stepNote?: string
  /** The Ollama model that served this run's requests; set when routing sent them there. */
  ollamaModel?: string
  /** A helper script call run through Bash (no Anthropic tokens); see helperCall in hooks/register.tsx. */
  isHelper?: boolean
}

/** The main session's own usage since the session started. */
export type Lead = {
  model: string
  tokens: number
  costUsd: number
  /** The Ollama model answering the lead (Full mode); cleared when the lead goes back to Claude. */
  ollamaModel?: string
}

export type Panel = {
  isDoneCollapsed: boolean
  autoOpenedFor: string
}

declare module 'claude-code' {
  interface PluginState {
    'team-progress': {
      flow: Shaped<Flow | null>
      agents: Shaped<AgentRun[]>
      lead: Shaped<Lead>
      panel: Shaped<Panel>
      now: number
      /** Agent type -> color, for types without a fixed color; mirrored to $.store. */
      colors: Shaped<Record<string, string>>
      /** What the Ollama row and settings panel draw (hooks/ollama). */
      ollamaView: Shaped<OllamaView>
      /** Ollama worker rows of the current work. */
      ollamaActivity: Shaped<OllamaActivity>
      /** Who wrote CLAUDE_CODE_MAX_CONTEXT_TOKENS, so it can be restored. */
      ollamaWindow: Shaped<WindowOwner>
    }
  }
}
