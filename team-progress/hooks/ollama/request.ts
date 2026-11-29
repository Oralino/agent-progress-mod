// Pure request helpers for Ollama routing: tell engine requests apart, shape a Messages API body
// for Ollama, rebuild a thread continuation into a whole request, and word failures.
// execution.ts calls these; nothing here touches `$`, so tests can drive them directly.

import type { ModelInfo } from './types'

/** A Messages API body as the engine sends it; only the fields we read are typed. */
export type Body = {
  model?: string
  system?: string | SystemBlock[]
  messages?: Message[]
  tools?: Tool[]
  thinking?: unknown
  output_config?: { effort?: string; [k: string]: unknown }
  thread?: { type?: string; [k: string]: unknown }
  [k: string]: unknown
}
export type SystemBlock = { type?: string; text?: string; [k: string]: unknown }
export type Message = { role: 'user' | 'assistant' | 'system'; content: string | Block[] }
export type Block = { type: string; id?: string; tool_use_id?: string; signature?: string; [k: string]: unknown }
export type Tool = { name?: string; type?: string; input_schema?: unknown; allowed_domains?: unknown; blocked_domains?: unknown; [k: string]: unknown }

/** The system prompt and tool list of a loop's last whole request, kept to rebuild continuations. */
export type Template = { system?: Body['system']; tools?: Tool[] }

export const NAMED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const BILLING_PREFIX = 'x-anthropic-billing-header:'
const AUX_BETAS = ['auto-mode-classifier', 'claude-code-side-query']
const AUX_CLASSES = ['followup-generation', 'summary-extraction']

/** Reads a header case-insensitively; engine headers may come in any case. */
export function header(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const wanted = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v
  return undefined
}

/** True for a Messages API call (`/v1/messages`, not `/v1/messages/count_tokens`). */
export function isMessagesUrl(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/, '').endsWith('/v1/messages')
  } catch {
    return false
  }
}

/**
 * Side requests the engine makes for itself (permission classifier, side queries, follow-up
 * suggestions, summaries, a server tool's own call). They always stay on Claude.
 */
export function isAuxiliary(headers: Record<string, string> | undefined, body: Body): boolean {
  const beta = header(headers, 'anthropic-beta') ?? ''
  if (AUX_BETAS.some(b => beta.includes(b))) return true
  if ((header(headers, 'x-claude-code-request-class') ?? '').toLowerCase() === 'auxiliary') return true
  if (AUX_CLASSES.includes((header(headers, 'x-claude-1p-request-class') ?? '').toLowerCase())) return true
  const tools = body.tools ?? []
  return tools.length > 0 && tools.every(t => t.input_schema === undefined)
}

/** A request that carries the conversation itself (billing block or a thread), not a one-off. */
export function isConversation(body: Body): boolean {
  if (body.thread !== undefined) return true
  return Array.isArray(body.system) && body.system.some(b => typeof b.text === 'string' && b.text.startsWith(BILLING_PREFIX))
}

/** Model ids compare without the `[1m]` long-context suffix; `default` matches any step. */
export function sameModel(requested: string | undefined, stepModel: string): boolean {
  if (!requested) return false
  const clean = (m: string) => m.replace(/\[1m\]$/i, '').trim().toLowerCase()
  return requested === 'default' || clean(requested) === clean(stepModel)
}

/** The id Ollama's own cloud API knows: ollama.com takes names without the `-cloud`/`:cloud` tag. */
export function wireModel(model: string, isOllamaComBase: boolean): string {
  if (!isOllamaComBase) return model
  if (model.endsWith(':cloud')) return model.slice(0, -':cloud'.length)
  if (model.endsWith('-cloud')) return model.slice(0, -'-cloud'.length)
  return model
}

/** Drops thinking blocks with no signature (made by Ollama); Claude refuses them in history. */
export function withoutUnsignedThinking(body: Body): { body: Body; changed: boolean } {
  let changed = false
  const messages = (body.messages ?? []).map(m => {
    if (typeof m.content === 'string') return m
    const kept = m.content.filter(b => !((b.type === 'thinking' || b.type === 'redacted_thinking') && !b.signature && !b.data))
    if (kept.length !== m.content.length) changed = true
    return kept.length === m.content.length ? m : { ...m, content: kept }
  })
  return changed ? { body: { ...body, messages }, changed } : { body, changed }
}

export type Shaped = { body: Body } | { error: string }

/**
 * Turns the engine's body into what Ollama's Messages endpoint takes: our model, effort or
 * thinking, no billing block (it breaks Ollama's prefix cache), and only tools it can run.
 */
const CLAUDE_ONLY_FIELDS = ['metadata', 'data_flow', 'diagnostics', 'context_management'] as const

/** A message's text, blocks joined; non-text blocks are left out. Used to fold system messages. */
function textOf(m: Message): string {
  if (typeof m.content === 'string') return m.content
  return m.content.map(b => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(t => t !== '').join('\n\n')
}

export function shapeForOllama(body: Body, opts: { model: string; effort?: string; info: ModelInfo; isOllamaComBase: boolean }): Shaped {
  const out: Body = { ...body, model: wireModel(opts.model, opts.isOllamaComBase) }
  delete out.thread

  if (Array.isArray(out.system)) {
    // One plain string: Ollama makes each block its own system message, and some models'
    // chat templates (Qwen's, for one) refuse a system message after the first.
    out.system = out.system
      .filter(b => !(typeof b.text === 'string' && b.text.startsWith(BILLING_PREFIX)))
      .map(b => (typeof b.text === 'string' ? b.text : ''))
      .filter(text => text !== '')
      .join('\n\n')
  }

  // Claude Code can put system messages inside the conversation; Ollama passes them on in place,
  // and templates like Qwen's refuse a system message after the first. Fold them into the top one.
  if (out.messages?.some(m => m.role === 'system')) {
    const extra = out.messages.filter(m => m.role === 'system').map(textOf).filter(t => t !== '')
    const top = typeof out.system === 'string' ? out.system : ''
    out.system = [top, ...extra].filter(t => t !== '').join('\n\n')
    out.messages = out.messages.filter(m => m.role !== 'system')
  }

  // Fields only Anthropic reads; they carry account and session ids Ollama has no use for.
  for (const key of CLAUDE_ONLY_FIELDS) delete out[key]

  if (out.tools) {
    const tools: Tool[] = []
    for (const tool of out.tools) {
      const isWebSearch = typeof tool.type === 'string' && tool.type.startsWith('web_search')
      if (tool.input_schema === undefined && !isWebSearch) continue
      if (isWebSearch) {
        const t = { ...tool }
        for (const key of ['allowed_domains', 'blocked_domains'] as const) {
          const list = t[key]
          if (Array.isArray(list) && list.length > 0) return { error: 'Ollama web search cannot limit domains' }
          delete t[key]
        }
        tools.push(t)
      } else tools.push(tool)
    }
    out.tools = tools
  }

  delete out.thinking
  if (out.output_config) {
    const { effort: _drop, ...rest } = out.output_config
    if (Object.keys(rest).length > 0) out.output_config = rest
    else delete out.output_config
  }
  const effort = opts.effort
  if (effort && opts.info.efforts.includes(effort)) {
    if ((NAMED_EFFORTS as readonly string[]).includes(effort)) out.output_config = { ...(out.output_config ?? {}), effort }
    else if (effort === 'on') out.thinking = { type: 'enabled' }
    else if (effort === 'off') out.thinking = { type: 'disabled' }
  }
  return { body: out }
}

/** The ids of tool_use blocks in a message, in order. */
function toolUseIds(m: Message | undefined): string[] {
  if (!m || typeof m.content === 'string') return []
  return m.content.filter(b => b.type === 'tool_use' && typeof b.id === 'string').map(b => b.id as string)
}

/** The ids tool_result blocks in a message answer, in order. */
function toolResultIds(m: Message | undefined): string[] {
  if (!m || typeof m.content === 'string') return []
  return m.content.filter(b => b.type === 'tool_result' && typeof b.tool_use_id === 'string').map(b => b.tool_use_id as string)
}

/** True when the results answer exactly the calls (same ids, same count); no results = nothing to check. */
export function toolResultsMatch(reply: Message | undefined, next: Message | undefined): boolean {
  const results = toolResultIds(next)
  if (results.length === 0) return true
  const uses = toolUseIds(reply)
  return uses.length === results.length && [...uses].sort().join('\n') === [...results].sort().join('\n')
}

export type Rebuilt = { body: Body } | { error: string }

/**
 * Rebuilds a thread continuation (the engine sent only the new messages) into a whole request,
 * because Ollama keeps no thread. Prefix: the loop's last whole request when we have it, else the
 * session history. Then the last reply and the new messages; tool ids must line up exactly.
 */
export function rebuildContinuation(
  body: Body,
  source: { last?: Body; template?: Template; history?: Message[] },
): Rebuilt {
  const incoming = body.messages ?? []
  if (incoming.length === 0) return { error: 'history: the continuation carried no messages' }
  const system = body.system ?? source.last?.system ?? source.template?.system
  const tools = body.tools ?? source.last?.tools ?? source.template?.tools
  if (system === undefined) return { error: 'history: no saved system prompt for this conversation' }

  const history = source.history ?? []
  const reply = [...history].reverse().find(m => m.role === 'assistant')

  let prefix: Message[]
  if (source.last?.messages) {
    if (!reply) return { error: 'history: the last reply is missing' }
    prefix = [...source.last.messages, reply]
  } else {
    prefix = [...history]
    // The transcript may already hold the new messages; drop them so they appear once.
    const tail = prefix.slice(-incoming.length)
    if (tail.length === incoming.length && JSON.stringify(tail) === JSON.stringify(incoming)) prefix = prefix.slice(0, -incoming.length)
    if (prefix.length === 0) return { error: 'history: no earlier messages for this conversation' }
  }
  const lastOfPrefix = prefix[prefix.length - 1]
  if (lastOfPrefix?.role !== 'assistant') return { error: 'history: the last reply is missing' }
  if (!toolResultsMatch(lastOfPrefix, incoming[0])) return { error: 'history: tool results do not match the last reply' }

  const whole: Body = { ...body, system, messages: [...prefix, ...incoming] }
  if (tools !== undefined) whole.tools = tools
  delete whole.thread
  return { body: whole }
}

/** The system prompt and tools worth keeping from a whole request; undefined when over `maxBytes`. */
export function templateOf(body: Body, maxBytes = 256 * 1024): Template | undefined {
  const t: Template = { system: body.system, tools: body.tools }
  return JSON.stringify(t).length <= maxBytes ? t : undefined
}

/** One line for a failed routed request, by HTTP status (undefined = no answer at all). */
export function failureText(status: number | undefined, base: string, model: string, detail?: string): string {
  const tail = detail ? `: ${detail}` : ''
  if (status === undefined) return `Ollama not reachable at ${base}${tail}`
  if (status === 429) return `Ollama rate limit reached for ${model}${tail}`
  if (status === 401 || status === 403) return `Ollama refused the request (HTTP ${status}); check your sign-in or OLLAMA_API_KEY${tail}`
  if (status === 404) return `Ollama model not found: ${model}${tail}`
  if (status === 413) return `Request too large for ${model}${tail}`
  if (status >= 500) return `Ollama unavailable (HTTP ${status})${tail}`
  return `Ollama request failed (HTTP ${status})${tail}`
}
