// Starting values of the Ollama plugin-state atoms. The engine's scan wants each atom declared in the
// file that reads it, so those `atom(...)` consts sit in activity.ts, window.ts and register.tsx.
// Types live in types.ts; the keys are declared in ../../types/index.d.ts.
import { DEFAULT_BASE } from './address'
import { DEFAULT_PREFS } from './types'
import type { OllamaActivity, OllamaView, WindowOwner } from './types'

export const INITIAL_VIEW: OllamaView = {
  prefs: DEFAULT_PREFS,
  models: [],
  connection: { base: DEFAULT_BASE, isConnected: false },
  isPanelOpen: false,
  openMenu: null,
  isAdvancedOpen: false,
  showSpeed: false,
  usage: { requests: 0, inputTokens: 0, outputTokens: 0 },
  contextOptions: [],
  contextValue: 'auto',
}

export const INITIAL_ACTIVITY: OllamaActivity = { workers: [], isExpanded: false }
export const INITIAL_WINDOW: WindowOwner = { original: null, written: null }
