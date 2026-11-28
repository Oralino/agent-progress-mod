// Worker rows of the Ollama row and the usage totals. The reducers are pure (tested directly);
// changeWorkers / addUsage apply them to the atoms. Called from register.tsx's routing callbacks.
import { atom, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { INITIAL_ACTIVITY, INITIAL_VIEW } from './state'
import type { OllamaActivity, WorkerRow, WorkerStatus } from './types'

export const MAX_WORKERS = 24

const viewAtom = atom({ plugin: 'team-progress', key: 'ollamaView' } as const, INITIAL_VIEW, { shape: 'ollama-view-1' })
const activityAtom = atom({ plugin: 'team-progress', key: 'ollamaActivity' } as const, INITIAL_ACTIVITY, { shape: 'ollama-activity-1' })

const isFinished = (s: WorkerStatus) => s === 'done' || s === 'failed' || s === 'stopped'

/** Adds a row, or fills in the model/task of the one with the same agent id; past 24 rows the oldest finished (else oldest) goes. */
export function upsertWorker(rows: WorkerRow[], row: { agentId: string; model: string; task?: string }): WorkerRow[] {
  const at = rows.findIndex(r => r.agentId === row.agentId)
  if (at >= 0) {
    return rows.map((r, i) => (i === at ? { ...r, model: row.model || r.model, task: row.task || r.task } : r))
  }
  const next: WorkerRow[] = [...rows, { agentId: row.agentId, model: row.model, task: row.task ?? '', status: 'starting', tokens: 0 }]
  while (next.length > MAX_WORKERS) {
    const old = next.findIndex(r => isFinished(r.status))
    next.splice(old >= 0 ? old : 0, 1)
  }
  return next
}

/** starting -> running, on the first accepted request. */
export function markRunning(rows: WorkerRow[], agentId: string): WorkerRow[] {
  return rows.map(r => (r.agentId === agentId && r.status === 'starting' ? { ...r, status: 'running' } : r))
}

/** Adds tokens to a row. */
export function addTokens(rows: WorkerRow[], agentId: string, tokens: number): WorkerRow[] {
  return rows.map(r => (r.agentId === agentId ? { ...r, tokens: r.tokens + tokens } : r))
}

/** Records the last failure on a row (it shows as failed once the turn completes). */
export function markError(rows: WorkerRow[], agentId: string, error: string): WorkerRow[] {
  return rows.map(r => (r.agentId === agentId ? { ...r, error } : r))
}

/** The row's end state at turn.complete: aborted -> stopped; answered with no error -> done; else failed. */
export function finishWorker(rows: WorkerRow[], agentId: string, end: { reason: string; isAborted: boolean }): WorkerRow[] {
  return rows.map(r => {
    if (r.agentId !== agentId || isFinished(r.status)) return r
    const status: WorkerStatus = end.isAborted ? 'stopped' : end.reason === 'answer' && !r.error ? 'done' : 'failed'
    return { ...r, status }
  })
}

/** Drops finished rows (a new real prompt starts fresh). */
export function dropFinished(rows: WorkerRow[]): WorkerRow[] {
  return rows.filter(r => !isFinished(r.status))
}

/** Applies a reducer to the activity atom. */
export function changeWorkers($: EngineInterface, edit: (rows: WorkerRow[]) => WorkerRow[]): Promise<OllamaActivity> {
  return update($, activityAtom, a => ({ ...a, workers: edit(a.workers) }))
}

/** Adds one request's tokens and speed to the totals the view shows. */
export function addUsage($: EngineInterface, usage: { inputTokens: number; outputTokens: number; tokensPerSecond?: number }) {
  return update($, viewAtom, v => ({
    ...v,
    usage: {
      requests: v.usage.requests + 1,
      inputTokens: v.usage.inputTokens + usage.inputTokens,
      outputTokens: v.usage.outputTokens + usage.outputTokens,
    },
    tokensPerSecond: usage.tokensPerSecond ?? v.tokensPerSecond,
  }))
}
