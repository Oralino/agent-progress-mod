// Shared shapes for the Ollama routing feature. Every module in hooks/ollama imports from here,
// so the modules can be built and tested apart. Atom shapes live in ../../types/index.d.ts.

/** Off: every agent runs on Claude (an `ollama` agent runs on Sonnet). On: an agent whose model is `ollama` or an Ollama id runs on Ollama. The conversation never does. */
export type Mode = 'off' | 'on'

/** Which loop a request belongs to: the main conversation or a subagent (worker). */
export type Role = 'conversation' | 'subagent'

/** One chat's routing choices. `model: null` means "the suggested model" (see resolveModel in prefs.ts). */
export type Prefs = {
  mode: Mode
  model: string | null
  /** Effort for Ollama agents; undefined = the model's own default. Named level ('low'...'max') or 'on'/'off'. */
  subagentEffort?: string
}

export const DEFAULT_PREFS: Prefs = { mode: 'off', model: null }

/** A chat model Ollama can serve. `name` is the id sent to Ollama (e.g. 'llama3.1:8b', 'gpt-oss:120b-cloud'). */
export type ModelInfo = {
  name: string
  label: string
  isCloud: boolean
  /** Largest context the model supports, from /api/show model_info `<arch>.context_length`. */
  contextLength?: number
  /** Configured default context (`num_ctx` from /api/show parameters), when set. */
  defaultContext?: number
  /** Effort values the model accepts; empty when it has no thinking control. */
  efforts: string[]
  defaultEffort?: string
}

export type Connection = {
  /** Normalised origin, e.g. 'http://127.0.0.1:11434'. */
  base: string
  isConnected: boolean
  issue?: string
}

export type Discovery = {
  models: ModelInfo[]
  isComplete: boolean
  fetchedAt: number
}

/** The route chosen for one loop when its step starts. `model` empty = this loop stays on Claude. */
export type Route = {
  chatId: string
  role: Role
  model: string
  effort?: string
  base: string
}

export type Usage = { requests: number; inputTokens: number; outputTokens: number }

export type WorkerStatus = 'starting' | 'running' | 'done' | 'failed' | 'stopped'

export type WorkerRow = {
  agentId: string
  model: string
  task: string
  status: WorkerStatus
  tokens: number
  error?: string
}

/** What the Ollama row and panel draw. Kept in the `ollamaView` atom. */
export type OllamaView = {
  prefs: Prefs
  models: ModelInfo[]
  connection: Connection
  /** Last routing failure, shown until the next accepted request or a settings change. */
  notice?: string
  isPanelOpen: boolean
  openMenu: 'model' | 'effort' | 'context' | null
  isAdvancedOpen: boolean
  showSpeed: boolean
  tokensPerSecond?: number
  usage: Usage
  /** Context-length options for the current model, built by window.ts. */
  contextOptions: { label: string; value: number | 'auto' }[]
  contextValue: number | 'auto'
}

export type OllamaActivity = {
  workers: WorkerRow[]
  isExpanded: boolean
}

/** Who wrote CLAUDE_CODE_MAX_CONTEXT_TOKENS, so it can be restored. Kept in the `ollamaWindow` atom. */
export type WindowOwner = {
  original: string | null
  written: string | null
}

/**
 * Hooks the routing core (execution.ts) calls; register.tsx supplies them.
 * Keeping them injected lets execution.ts be tested without the rest of the feature.
 */
export type ExecutionDeps = {
  /** The route for a loop at step start; agentId undefined = conversation. `agentModel` is the model the worker was spawned with (`ollama`, an Ollama id or a Claude model) when known. */
  routeFor: (agentId: string | undefined, agentModel?: string) => Promise<Route>
  /** True while Ollama is turned on (/ollama on). */
  isOn: () => Promise<boolean>
  /** An agent whose definition names Ollama ran on Sonnet because Ollama is off; `label` names the agent. */
  onFallback: (label: string) => Promise<void>
  /** True when `model` is an Ollama id we know (catalog, discovery or the current prefs). */
  isOllamaModel: (model: string) => Promise<boolean>
  onAccepted: (route: Route, agentId: string | undefined) => Promise<void>
  onFailed: (route: Route, agentId: string | undefined, message: string) => Promise<void>
  onUsage: (route: Route, agentId: string | undefined, usage: { inputTokens: number; outputTokens: number; tokensPerSecond?: number }) => Promise<void>
  /** The model's details from Ollama (`/api/show`); an error when it is missing or has no tool support. */
  show: (base: string, name: string) => Promise<ModelInfo | { error: string; isUnreachable?: true }>
}

export const STORE = {
  connection: 'ollama:connection',
  defaults: 'ollama:defaults',
  prefs: (chatId: string) => `ollama:prefs:${chatId}`,
  chatOwner: (sessionId: string) => `ollama:chat-owner:${sessionId}`,
  discovery: (base: string) => `ollama:discovery:${base}`,
  catalog: 'ollama:catalog',
  template: (chatId: string, loop: string) => `ollama:template:${chatId}:${loop}`,
  /** The template keys kept, oldest first (at most 8). */
  templateIndex: 'ollama:template-index',
  contextOverride: (base: string, model: string) => `ollama:context:${base}:${model}`,
  showSpeed: 'ollama:show-speed',
  leanOff: 'lean:off',
} as const

/**
 * What the Ollama row and settings panel can ask for. register.tsx implements these
 * (save prefs, refresh, update atoms); ui.tsx only calls them, so the UI stays pure.
 */
export type OllamaActions = {
  setMode: (mode: Mode) => void
  setModel: (model: string) => void
  setEffort: (effort: string | undefined) => void
  setContext: (value: number | 'auto') => void
  setAddress: (input: string) => void
  setShowSpeed: (on: boolean) => void
  refresh: () => void
  togglePanel: () => void
  toggleAdvanced: () => void
  toggleWorkers: () => void
  openMenu: (menu: OllamaView['openMenu']) => void
  dismissNotice: () => void
}
