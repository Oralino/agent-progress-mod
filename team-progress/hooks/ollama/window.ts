// The model's context length: the options the picker offers, and the writer that keeps
// CLAUDE_CODE_MAX_CONTEXT_TOKENS in step with the window Ollama really gives the routed model.
// register.tsx calls buildContextOptions (view) and applyWindow / restoreWindow (environment).
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { INITIAL_WINDOW } from './state'
import { STORE } from './types'
import type { ModelInfo, OllamaView } from './types'

const windowAtom = atom({ plugin: 'team-progress', key: 'ollamaWindow' } as const, INITIAL_WINDOW, { shape: 'ollama-window-1' })

const PRESETS = [65_536, 131_072, 262_144, 524_288, 1_048_576]

/** What is known about the current model's context: the inputs of buildContextOptions. */
export type ContextFacts = {
  model?: ModelInfo
  /** The allocation Ollama runs the model with right now (from /api/ps). */
  running?: number
  /** The length the person saved for this model. */
  override?: number
  /** The Ollama desktop app's default context (Desktop with Advanced open only). */
  appDefault?: number
}

/** 65536 -> '64K', 1048576 -> '1M'; odd sizes stay plain numbers. */
export function sizeLabel(n: number): string {
  if (n >= 1_048_576 && n % 1_048_576 === 0) return `${n / 1_048_576}M`
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`
  return String(n)
}

/**
 * The sizes to offer (presets up to the model's maximum, its default, the running one, the saved
 * one, the app's) and the one in force. Used by register.tsx for the view; 'Auto' only when nothing is known.
 */
export function buildContextOptions(facts: ContextFacts): { options: OllamaView['contextOptions']; value: number | 'auto' } {
  const max = facts.model?.contextLength
  const tags = new Map<number, string[]>()
  const add = (n: number | undefined, tag?: string) => {
    if (n === undefined || !Number.isFinite(n) || n <= 0) return
    const list = tags.get(n) ?? []
    if (tag && !list.includes(tag)) list.push(tag)
    tags.set(n, list)
  }
  for (const p of PRESETS) if (max === undefined || p <= max) add(p)
  add(facts.model?.defaultContext, 'Default')
  add(facts.running, 'running')
  add(facts.override)
  add(facts.appDefault, 'Ollama app')

  const options: OllamaView['contextOptions'] = [...tags.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([n, list]) => ({ label: list.length ? `${sizeLabel(n)} (${list.join(', ')})` : sizeLabel(n), value: n }))
  const known = facts.override ?? facts.running ?? facts.model?.defaultContext ?? facts.appDefault
  if (known === undefined && max === undefined) return { options: [{ label: 'Auto', value: 'auto' }], value: 'auto' }
  if (known === undefined) options.unshift({ label: 'Auto', value: 'auto' })
  return { options, value: known ?? 'auto' }
}

/**
 * The saved override a choice leaves: picking the running size or the model's default clears it,
 * 'auto' clears it, any other size is saved. Called by the setContext action.
 */
export function overrideAfterChoice(choice: number | 'auto', facts: ContextFacts): number | undefined {
  if (choice === 'auto') return undefined
  if (choice === facts.running || choice === facts.model?.defaultContext) return undefined
  return choice
}

/** The saved override for a model, from the store. */
export async function readOverride($: EngineInterface, base: string, model: string): Promise<number | undefined> {
  try {
    const v = await $.store.get(STORE.contextOverride(base, model))
    return typeof v === 'number' && v > 0 ? v : undefined
  } catch {
    return undefined
  }
}

/** Saves (or, with undefined, clears) a model's context override. */
export async function writeOverride($: EngineInterface, base: string, model: string, value: number | undefined): Promise<void> {
  const key = STORE.contextOverride(base, model)
  try {
    if (value === undefined) await $.store.delete(key)
    else await $.store.set(key, value)
  } catch {
    // The choice just is not remembered.
  }
}

/**
 * Sets CLAUDE_CODE_MAX_CONTEXT_TOKENS to the smallest of the routed windows (and the value that was
 * there before us), so Claude Code compacts in time. Never touches a value someone else changed after
 * us, and does nothing when auto-compact is off. With no routed window it hands the old value back.
 */
export async function applyWindow($: EngineInterface, windows: number[]): Promise<void> {
  try {
    if (await $.env.get('DISABLE_COMPACT')) return
    const owner = await read($, windowAtom)
    const current = await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
    if (owner.written !== null && current !== owner.written) return // someone else owns it now
    if (windows.length === 0) {
      await restoreWindow($)
      return
    }
    const original = owner.written !== null ? owner.original : (current ?? null)
    const before = original !== null ? Number(original) : NaN
    const target = Math.min(...windows, Number.isFinite(before) && before > 0 ? before : Infinity)
    const text = String(target)
    if (text === current && owner.written === null) return // already right, and not ours to restore
    const res = await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', text)
    if (res.deny !== undefined) return
    await update($, windowAtom, () => ({ original, written: text }))
  } catch {
    // The window is a courtesy; Claude keeps working with its own.
  }
}

/** Puts back what was there before we wrote, unless someone else has changed it since. Called at session end. */
export async function restoreWindow($: EngineInterface): Promise<void> {
  try {
    const owner = await read($, windowAtom)
    if (owner.written === null) return
    const current = await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
    if (current === owner.written) await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', owner.original ?? undefined)
    await update($, windowAtom, () => ({ original: null, written: null }))
  } catch {
    // Nothing more to do.
  }
}
