// The /ollama command: parses what the person typed and answers with a line of text.
// register.tsx supplies the Controls (prefs, discovery, panel, cleanup), so this stays testable.
import { canonicalName, displayName } from './catalog'
import { resolveModel } from './prefs'
import type { Mode, ModelInfo, Prefs } from './types'

export const USAGE = 'Usage: /ollama [model [NAME] | full | subagent | off | status | cleanup]'

/** What the command needs from the rest of the feature. */
export type Controls = {
  getPrefs: () => Promise<Prefs>
  savePrefs: (patch: Partial<Prefs>) => Promise<Prefs>
  /** What discovery knows; `fresh` asks Ollama now, else only what is already known. `isConnected` false: the list may be stale or empty. */
  models: (fresh: boolean) => Promise<{ models: ModelInfo[]; isConnected: boolean }>
  openPanel: (menu?: 'model') => Promise<void>
  /** Removes the models this mod put in the /model picker; returns a line for the person. */
  cleanup: () => Promise<string>
}

const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** The model a typed name means: exact, or the same once ':latest' and cloud suffixes are ignored; case-insensitive. */
export function findModel(models: ModelInfo[], typed: string): ModelInfo | undefined {
  const t = typed.trim().toLowerCase()
  return (
    models.find(m => m.name.toLowerCase() === t) ??
    models.find(m => canonicalName(m.name).toLowerCase() === canonicalName(t)) ??
    models.find(m => displayName(m.name).toLowerCase() === displayName(t))
  )
}

/** 'Ollama · Full · llama3.1:8b · effort High', or 'Ollama routing is Off'. */
export function statusLine(prefs: Prefs, models: ModelInfo[]): string {
  if (prefs.mode === 'off') return 'Ollama routing is Off'
  const model = resolveModel(prefs, models)
  const effort = prefs.mode === 'full' ? prefs.fullEffort : prefs.subagentEffort
  return `Ollama · ${cap(prefs.mode)} · ${model ? displayName(model) : 'no model yet'} · effort ${effort ? cap(effort) : 'Default'}`
}

/** Runs one /ollama command line; returns the text to show (empty object when a panel opened). */
export async function runOllamaCommand(args: string, ctl: Controls): Promise<{ text?: string }> {
  const [word = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const verb = word.toLowerCase()

  if (verb === '') {
    await ctl.openPanel()
    return {}
  }
  if (verb === 'model') {
    if (rest.length === 0) {
      await ctl.openPanel('model')
      return {}
    }
    const typed = rest.join(' ')
    const { models, isConnected } = await ctl.models(true)
    if (isConnected && models.length > 0) {
      const found = findModel(models, typed)
      if (!found) return { text: `Ollama has no model called "${typed}". Run /ollama model to choose one.` }
      await ctl.savePrefs({ model: found.name })
      return { text: `Ollama model set to ${displayName(found.name)}.` }
    }
    await ctl.savePrefs({ model: typed })
    return { text: `Ollama model set to ${typed}. (Ollama could not be reached, so the name was not checked.)` }
  }
  if (verb === 'full' || verb === 'subagent' || verb === 'off') {
    if (rest.length > 0) return { text: `/ollama ${verb} takes no arguments. ${USAGE}` }
    const prefs = await ctl.savePrefs({ mode: verb as Mode })
    return { text: statusLine(prefs, (await ctl.models(false)).models) }
  }
  if (verb === 'status') {
    return { text: statusLine(await ctl.getPrefs(), (await ctl.models(false)).models) }
  }
  if (verb === 'cleanup') return { text: await ctl.cleanup() }
  return { text: USAGE }
}
