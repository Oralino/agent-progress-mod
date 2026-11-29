// Pure helpers for naming, labelling and merging the models Ollama offers.
import type { ModelInfo } from './types'

/** The name without a ':latest' tag; used to dedupe models. */
export function canonicalName(n: string): string {
  return n.endsWith(':latest') ? n.slice(0, -':latest'.length) : n
}

/** True for Ollama Cloud models: ':cloud' or '-cloud' suffix, or a tag containing 'cloud'. */
export function isCloudName(n: string): boolean {
  const tag = n.includes(':') ? n.slice(n.indexOf(':') + 1) : ''
  return n.endsWith(':cloud') || n.endsWith('-cloud') || tag.includes('cloud')
}

/** A short name for people: no ':latest', no cloud suffix. */
export function displayName(n: string): string {
  let out = canonicalName(n)
  if (out.endsWith(':cloud')) out = out.slice(0, -':cloud'.length)
  else if (out.endsWith('-cloud')) out = out.slice(0, -'-cloud'.length)
  return out
}

/** The picker label: 'Ollama · name', plus ' · Cloud' for cloud models. */
export function labelFor(model: ModelInfo): string {
  return `Ollama · ${displayName(model.name)}${model.isCloud ? ' · Cloud' : ''}`
}

/** Local before cloud, then alphabetical by canonical name. */
function order(a: ModelInfo, b: ModelInfo): number {
  if (a.isCloud !== b.isCloud) return a.isCloud ? 1 : -1
  return canonicalName(a.name).localeCompare(canonicalName(b.name))
}

/** Merges a fresh list into the previous one; an incomplete fresh list keeps previous rows it lacks (never removes). */
export function mergeModels(prev: ModelInfo[], next: ModelInfo[], isComplete: boolean): ModelInfo[] {
  const byName = new Map<string, ModelInfo>()
  if (!isComplete) for (const m of prev) byName.set(canonicalName(m.name), m)
  for (const m of next) byName.set(canonicalName(m.name), m)
  return [...byName.values()].sort(order)
}

/** The alias an agent definition can use as its `model` to run on the model saved in /ollama, in any mode. */
export const OLLAMA_ALIAS = 'ollama'

/** True when `model` is the `ollama` alias (case-insensitive). Used by register.tsx's routeFor. */
export function isOllamaAlias(model: string | undefined): boolean {
  return model?.trim().toLowerCase() === OLLAMA_ALIAS
}

/** The internal catalog row that lets the engine know the alias; never put in the /model picker. */
export const ALIAS_ROW = { model: OLLAMA_ALIAS, label: 'Ollama (saved model)', description: 'The model chosen in /ollama' } as const

/** Rows for the /model picker and the hidden userConfig catalog. */
export function catalogRows(models: ModelInfo[]): { model: string; label: string; description: 'Ollama Cloud' | 'Local Ollama' }[] {
  return models.map(m => ({
    model: m.name,
    label: m.label || labelFor(m),
    description: m.isCloud ? 'Ollama Cloud' : 'Local Ollama',
  }))
}
