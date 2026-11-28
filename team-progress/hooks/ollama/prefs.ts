// Per-chat routing choices: which chat we are in, saving and loading them, and reading them.
import type { EngineInterface } from 'claude-code'

import { DEFAULT_PREFS, STORE } from './types'
import type { Mode, ModelInfo, Prefs, Role } from './types'

const MODES: Mode[] = ['off', 'subagent', 'full']

/** The chat's identity: the Desktop host session when there is one (it survives /clear), else the session id. */
export async function chatId($: EngineInterface): Promise<string> {
  try {
    if ((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop') {
      const host = await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
      if (host) return `desktop:${host}`
    }
  } catch {
    // fall back to the session id
  }
  try {
    return String(await $.session.id())
  } catch {
    return 'unknown'
  }
}

/** Checks a stored value and returns clean Prefs, or null when it is unusable. */
function validate(v: unknown): Prefs | null {
  if (typeof v !== 'object' || v === null) return null
  const r = v as Record<string, unknown>
  if (typeof r.mode !== 'string' || !MODES.includes(r.mode as Mode)) return null
  if (r.model !== null && typeof r.model !== 'string') return null
  const prefs: Prefs = { mode: r.mode as Mode, model: r.model === '' ? null : (r.model as string | null) }
  if (typeof r.fullEffort === 'string') prefs.fullEffort = r.fullEffort
  if (typeof r.subagentEffort === 'string') prefs.subagentEffort = r.subagentEffort
  return prefs
}

/** Reads a `{version:1, prefs}` record from the store; null when missing or bad. */
async function readRecord($: EngineInterface, key: string): Promise<Prefs | null> {
  try {
    const rec = await $.store.get(key)
    if (typeof rec === 'object' && rec !== null && (rec as { version?: unknown }).version === 1) {
      return validate((rec as { prefs?: unknown }).prefs)
    }
  } catch {
    // treat as missing
  }
  return null
}

/** This chat's prefs; a chat with no valid record starts from the last saved defaults, then DEFAULT_PREFS. */
export async function getPrefs($: EngineInterface): Promise<Prefs> {
  const id = await chatId($)
  return (await readRecord($, STORE.prefs(id))) ?? (await readRecord($, STORE.defaults)) ?? { ...DEFAULT_PREFS }
}

/** Applies `patch` to this chat's prefs, saves them (and as the defaults for new chats), returns the result. */
export async function savePrefs($: EngineInterface, patch: Partial<Prefs>): Promise<Prefs> {
  const id = await chatId($)
  const current = await getPrefs($)
  const merged = validate({ ...current, ...patch }) ?? { ...DEFAULT_PREFS }
  const record = { version: 1, prefs: merged }
  await $.store.set(STORE.prefs(id), record).catch(() => undefined)
  await $.store.set(STORE.defaults, record).catch(() => undefined)
  return merged
}

/** Copies one chat's prefs to another (for /clear, /new and branches); no-op when the source has none. */
export async function copyPrefs($: EngineInterface, fromChatId: string, toChatId: string): Promise<void> {
  const prefs = await readRecord($, STORE.prefs(fromChatId))
  if (!prefs) return
  await $.store.set(STORE.prefs(toChatId), { version: 1, prefs }).catch(() => undefined)
}

/** The model to use: the explicit choice, else the first local model, else the first cloud one, else null. */
export function resolveModel(prefs: Prefs, models: ModelInfo[]): string | null {
  if (prefs.model) return prefs.model
  return (models.find(m => !m.isCloud) ?? models.find(m => m.isCloud))?.name ?? null
}

/** The effort chosen for a role; undefined means the model's own default. */
export function effortFor(prefs: Prefs, role: Role): string | undefined {
  return role === 'subagent' ? prefs.subagentEffort : prefs.fullEffort
}

/** Whether `mode` sends this role's requests to Ollama. */
export function modeRoutes(mode: Mode, role: Role): boolean {
  if (mode === 'full') return true
  return mode === 'subagent' && role === 'subagent'
}
