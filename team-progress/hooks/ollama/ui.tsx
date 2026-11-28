// The Ollama routing UI as pure render code: the row, the notice line, the worker rows and the settings panel
// (see "Ollama routing" in brain/design/DESIGN.md). register.tsx supplies the view and actions and draws the result.
import type { RenderElement } from 'claude-code'

import { displayName, isCloudName } from './catalog'
import { ACCENT, GOOD, GREY, RED, cut, renderModelMenu, tokens } from './menu'
import type { El } from './menu'
import { effortFor, resolveModel } from './prefs'
import type { Mode, ModelInfo, OllamaActions, OllamaActivity, OllamaView, Role, WorkerRow } from './types'

/** Under this many body columns the mode buttons become a Select and panel labels sit above their values. */
const NARROW = 52
/** Workers listed before "+N more". */
const MAX_WORKERS = 5
const MODES: { mode: Mode; label: string }[] = [
  { mode: 'full', label: 'Full' },
  { mode: 'subagent', label: 'Subagents' },
  { mode: 'off', label: 'Off' },
]

/** The model the chat would use now: the saved one, else the suggested one; undefined when none. */
function currentModel(view: OllamaView): ModelInfo | undefined {
  const name = resolveModel(view.prefs, view.models)
  return view.models.find(m => m.name === name)
}

/** True when a model's only effort values are on/off (a thinking switch rather than levels). */
function isSwitch(model: ModelInfo | undefined): boolean {
  return !!model && model.efforts.length > 0 && model.efforts.every(e => e === 'on' || e === 'off')
}

/** 'high' -> 'High', 'on' -> 'Thinking on'; undefined when the model has no effort control. */
function effortWord(view: OllamaView, model: ModelInfo | undefined): string | undefined {
  if (!model || model.efforts.length === 0) return undefined
  const role: Role = view.prefs.mode === 'full' ? 'conversation' : 'subagent'
  const value = effortFor(view.prefs, role) ?? model.defaultEffort
  if (!value) return undefined
  if (value === 'on' || value === 'off') return `Thinking ${value}`
  return value.charAt(0).toUpperCase() + value.slice(1)
}

const isActive = (w: WorkerRow) => w.status === 'running' || w.status === 'starting'

/**
 * The row: status mark, target, model, effort, speed, subagent count on the left (shortened to fit),
 * mode choice and settings button on the right (never shortened). Called by renderOllama.
 */
function headerRow(el: El, view: OllamaView, activity: OllamaActivity, actions: OllamaActions, columns: number) {
  const { Box, Text, Button, Select } = el
  const { mode } = view.prefs
  const isOff = mode === 'off'
  const isNarrow = columns < NARROW
  const model = currentModel(view)
  const name = resolveModel(view.prefs, view.models)
  const isCloud = model ? model.isCloud : name !== null && isCloudName(name)
  const modelText = name === null ? 'No model' : displayName(name)
  const effort = isOff ? undefined : effortWord(view, model)
  const speed =
    !isOff && view.showSpeed && view.tokensPerSecond !== undefined ? `${Math.round(view.tokensPerSecond)} tok/s` : undefined
  const count = activity.workers.length
  const running = activity.workers.filter(isActive).length
  const number = `${running > 0 ? `${running}/` : ''}${count}`
  const arrow = activity.isExpanded ? '▴' : '▾'
  const target = mode === 'subagent' ? 'Subagents →' : 'Ollama'
  const gap = mode === 'full' || isOff ? (isOff ? ' ' : '  ') : ' '

  const useSelect = isNarrow && Select !== undefined
  // Right side: "Full  Subagents  Off  ⋯" is 23 columns; a Select and the button take about 13.
  const rightWidth = useSelect ? 13 : 23
  const budget = columns - rightWidth - 1

  const left = (level: number, modelMax: number) => ({
    effort: level < 2 ? effort : undefined,
    speed: level < 1 ? speed : undefined,
    word: level < 3,
    model: cut(modelText, modelMax),
  })
  const widthOf = (p: ReturnType<typeof left>) =>
    2 +
    target.length +
    gap.length +
    (isOff ? 3 : p.model.length + (isCloud && name !== null ? 6 : 0)) +
    (!isOff && p.effort ? 3 + p.effort.length : 0) +
    (p.speed ? 3 + p.speed.length : 0) +
    (count > 0 && !isOff ? 3 + number.length + (p.word ? ` subagent${count === 1 ? '' : 's'}`.length : 0) + 2 : 0)
  let shape = left(0, modelText.length)
  for (let level = 0; level <= 3; level += 1) {
    shape = left(level, modelText.length)
    if (widthOf(shape) <= budget) break
    if (level === 3) {
      const room = modelText.length - (widthOf(shape) - budget)
      shape = left(3, Math.max(12, room))
    }
  }

  const markColor = isOff ? GREY : !view.connection.isConnected || view.connection.issue ? RED : ACCENT
  const subLabel = `${number}${shape.word ? ` subagent${count === 1 ? '' : 's'}` : ''} ${arrow}`

  const choice = ({ mode: value, label }: { mode: Mode; label: string }) => (
    <Button key={`ollama-mode-${value}`} plain label={label} onPress={() => actions.setMode(value)}>
      <Text bold={mode === value} color={mode === value ? ACCENT : undefined} dimColor={mode !== value}>
        {label}
      </Text>
    </Button>
  )

  return (
    <Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={markColor}>◆ </Text>
        <Text bold>{target}</Text>
        {isOff ? <Text dimColor> Off</Text> : <Text>{gap}</Text>}
        {!isOff && (name === null ? <Text dimColor>No model</Text> : <Text bold>{shape.model}</Text>)}
        {!isOff && isCloud && name !== null && <Text dimColor> cloud</Text>}
        {shape.effort && <Text dimColor>{` · ${shape.effort}`}</Text>}
        {shape.speed && <Text dimColor>{` · ${shape.speed}`}</Text>}
        {count > 0 && !isOff && <Text dimColor> · </Text>}
        {count > 0 && !isOff && (
          <Button key="ollama-workers" plain label={subLabel} onPress={() => actions.toggleWorkers()}>
            <Text color={running > 0 ? ACCENT : undefined} dimColor={running === 0}>
              {subLabel}
            </Text>
          </Button>
        )}
      </Box>
      <Box flexShrink={0} gap={useSelect ? 1 : 2}>
        {useSelect && Select ? (
          <Select
            key="ollama-mode"
            options={MODES.map(m => ({ value: m.mode, label: m.label }))}
            value={mode}
            onSelect={value => actions.setMode(value as Mode)}
          />
        ) : (
          MODES.map(choice)
        )}
        <Button
          key="ollama-settings"
          plain
          dimColor
          label={view.isPanelOpen ? '✕' : '⋯'}
          onPress={() => actions.togglePanel()}
        />
      </Box>
    </Box>
  )
}

/** The newest failure on one line: red mark, message cut to fit, dismiss button. Called by renderOllama. */
function noticeLine(el: El, view: OllamaView, actions: OllamaActions, columns: number) {
  const { Box, Text, Button } = el
  return (
    <Box>
      <Text color={RED}>✗ </Text>
      <Text>{cut(view.notice ?? '', Math.max(10, columns - 5))}</Text>
      <Button key="ollama-dismiss-notice" plain dimColor label="✕" onPress={() => actions.dismissNotice()} />
    </Box>
  )
}

/** Failed first, then running, then finished newest first (the list arrives oldest first). */
function orderWorkers(workers: WorkerRow[]): WorkerRow[] {
  const failed = workers.filter(w => w.status === 'failed')
  const active = workers.filter(isActive)
  const done = workers.filter(w => w.status === 'done' || w.status === 'stopped').reverse()
  return [...failed, ...active, ...done]
}

/** Up to 5 worker rows with aligned columns and a "+N more" line; the model and status columns go when narrow. */
function workerRows(el: El, activity: OllamaActivity, columns: number) {
  const { Box, Text } = el
  const ordered = orderWorkers(activity.workers)
  const shown = ordered.slice(0, MAX_WORKERS)
  const isNarrow = columns < NARROW
  const modelOf = (w: WorkerRow) => (w.model === '' ? 'Starting…' : cut(displayName(w.model), 20))
  const modelWidth = Math.max(0, ...shown.map(w => modelOf(w).length))
  const tokenOf = (w: WorkerRow) => (w.tokens > 0 ? `${tokens(w.tokens)} tok` : '–')
  const tokenWidth = Math.max(1, ...shown.map(w => tokenOf(w).length))
  const statusWidth = isNarrow ? 0 : 7
  const fixed = 2 + 2 + (isNarrow ? 0 : modelWidth + 2) + 2 + tokenWidth + (isNarrow ? 0 : 2 + statusWidth)
  const taskWidth = Math.max(8, columns - fixed)

  return (
    <Box flexDirection="column">
      {shown.map(w => {
        const glyph = isActive(w) ? '●' : w.status === 'done' ? '✓' : w.status === 'stopped' ? '■' : '✗'
        const glyphColor = isActive(w) ? ACCENT : w.status === 'done' ? GOOD : w.status === 'stopped' ? GREY : RED
        const word = isActive(w) ? 'running' : w.status === 'stopped' ? 'Stopped' : w.status
        const wordColor = isActive(w) ? ACCENT : w.status === 'stopped' ? GREY : w.status === 'failed' ? RED : undefined
        return (
          <Text key={w.agentId}>
            {'  '}
            <Text color={glyphColor}>{glyph} </Text>
            {!isNarrow && <Text dimColor={w.model === ''}>{`${modelOf(w).padEnd(modelWidth)}  `}</Text>}
            <Text bold={isActive(w)}>{`${cut(w.task, taskWidth).padEnd(taskWidth)}  `}</Text>
            <Text dimColor>{tokenOf(w).padStart(tokenWidth)}</Text>
            {!isNarrow && (
              <Text color={wordColor} dimColor={w.status === 'done'}>
                {`  ${word}`}
              </Text>
            )}
          </Text>
        )
      })}
      {ordered.length > shown.length && <Text dimColor>{`  +${ordered.length - shown.length} more`}</Text>}
    </Box>
  )
}

/** A row of buttons where `selected` is bold accent and the rest dim; one per line when narrow. */
function choices(
  el: El,
  prefix: string,
  items: { value: string; label: string; note?: string }[],
  selected: string,
  isNarrow: boolean,
  onPick: (value: string) => void,
) {
  const { Box, Text, Button } = el
  return (
    <Box flexDirection={isNarrow ? 'column' : 'row'} gap={isNarrow ? 0 : 2}>
      {items.map(item => {
        const isSelected = item.value === selected
        return (
          <Button key={`${prefix}-${item.value}`} plain label={item.label} onPress={() => onPick(item.value)}>
            <Text bold={isSelected} color={isSelected ? ACCENT : undefined} dimColor={!isSelected}>
              {item.label}
            </Text>
            {item.note ? <Text dimColor>{item.note}</Text> : <Text>{''}</Text>}
          </Button>
        )
      })}
    </Box>
  )
}

/** Splits a context label such as '128K (Default) (running)' into its value and its dim suffix. */
function splitNote(label: string): { label: string; note: string } {
  const match = /^(.*?)((?: \([^)]*\))+)$/.exec(label)
  return match ? { label: match[1] ?? label, note: match[2] ?? '' } : { label, note: '' }
}

/** Labelled settings fields: label in a 16-column column, or above its value (indented 2) when narrow. */
function field(el: El, label: string, value: RenderElement, isNarrow: boolean) {
  const { Box, Text } = el
  return isNarrow ? (
    <Box flexDirection="column">
      <Text bold>{label}</Text>
      <Box paddingLeft={2}>{value}</Box>
    </Box>
  ) : (
    <Box>
      <Box width={16} flexShrink={0}>
        <Text bold>{label}</Text>
      </Box>
      <Box flexShrink={1}>{value}</Box>
    </Box>
  )
}

/** The settings panel: model, per-role effort, and the Advanced group (context, address, speed, usage). */
function settingsPanel(el: El, view: OllamaView, actions: OllamaActions, columns: number) {
  const { Box, Text, Button, Input } = el
  const isNarrow = columns < NARROW
  const model = currentModel(view)
  const { mode } = view.prefs
  const valueColumns = columns - 2 - (isNarrow ? 2 : 16)
  const fields: RenderElement[] = []

  fields.push(field(el, 'Model', renderModelMenu(el, view, actions, valueColumns), isNarrow))

  if (model && model.efforts.length > 0) {
    const levels = isSwitch(model)
    const items = [
      ...(levels ? [] : [{ value: '', label: 'Default' }]),
      ...model.efforts.map(e => ({ value: e, label: e.charAt(0).toUpperCase() + e.slice(1) })),
    ]
    const word = levels ? 'Thinking' : 'Effort'
    const row = (role: Role, label: string) =>
      field(
        el,
        label,
        choices(el, `ollama-effort-${role}`, items, effortFor(view.prefs, role) ?? '', isNarrow, value =>
          actions.setEffort(role, value === '' ? undefined : value),
        ),
        isNarrow,
      )
    if (mode === 'subagent') fields.push(row('subagent', word))
    else {
      fields.push(row('conversation', word))
      fields.push(row('subagent', `Subagent ${word.toLowerCase()}`))
    }
  }

  fields.push(
    <Button key="ollama-advanced" plain label={`Advanced ${view.isAdvancedOpen ? '▾' : '▸'}`} onPress={() => actions.toggleAdvanced()}>
      <Text bold>{`Advanced ${view.isAdvancedOpen ? '▾' : '▸'}`}</Text>
    </Button>,
  )

  if (view.isAdvancedOpen) {
    const options = view.contextOptions.map(o => ({ ...splitNote(o.label), value: String(o.value), raw: o.value }))
    fields.push(
      field(
        el,
        'Context length',
        choices(
          el,
          'ollama-context',
          options.map(o => ({ value: o.value, label: o.label, note: o.note })),
          String(view.contextValue),
          isNarrow,
          value => {
            const picked = options.find(o => o.value === value)
            if (picked) actions.setContext(picked.raw)
          },
        ),
        isNarrow,
      ),
    )

    const status = view.connection.isConnected ? (
      <Text color={GOOD}>● Connected</Text>
    ) : (
      <Text color={RED}>● Not connected</Text>
    )
    fields.push(
      field(
        el,
        'Ollama address',
        <Box flexDirection={isNarrow ? 'column' : 'row'} gap={isNarrow ? 0 : 2}>
          {Input ? (
            <Input
              key="ollama-address"
              placeholder="http://localhost:11434"
              value={view.connection.base}
              onSubmit={text => actions.setAddress(text)}
            />
          ) : (
            <Text>{view.connection.base}</Text>
          )}
          <Box gap={2}>
            {status}
            <Button key="ollama-refresh" plain dimColor label="Refresh" onPress={() => actions.refresh()} />
          </Box>
        </Box>,
        isNarrow,
      ),
    )

    fields.push(
      field(
        el,
        'Response speed',
        <Box gap={2}>
          {choices(
            el,
            'ollama-speed',
            [
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ],
            view.showSpeed ? 'on' : 'off',
            false,
            value => actions.setShowSpeed(value === 'on'),
          )}
          <Text dimColor>applies to all chats</Text>
        </Box>,
        isNarrow,
      ),
    )

    const { requests, inputTokens, outputTokens } = view.usage
    fields.push(
      field(
        el,
        'Usage',
        <Text dimColor>
          {requests === 0
            ? 'No requests yet'
            : `${requests} request${requests === 1 ? '' : 's'} · ${tokens(inputTokens)} in · ${tokens(outputTokens)} out tokens`}
        </Text>,
        isNarrow,
      ),
    )
  }

  return (
    <Box flexDirection="column" paddingLeft={2}>
      {fields}
    </Box>
  )
}

/**
 * Draws the Ollama row, notice, worker rows and settings panel stacked; null when nothing should show
 * (mode Off, panel closed, no notice). `el` is `$.ui.resolve(e)`; register.tsx calls this from its AbovePrompt hook.
 */
export function renderOllama(
  el: El,
  view: OllamaView,
  activity: OllamaActivity,
  actions: OllamaActions,
  layout: { bodyColumns: number; surface: string },
) {
  const { Box } = el
  const hasNotice = view.notice !== undefined && view.notice !== ''
  if (view.prefs.mode === 'off' && !view.isPanelOpen && !hasNotice) return null
  const columns = layout.bodyColumns
  const hasWorkers = activity.isExpanded && activity.workers.length > 0 && view.prefs.mode !== 'off'

  return (
    <Box flexDirection="column">
      {headerRow(el, view, activity, actions, columns)}
      {hasNotice && noticeLine(el, view, actions, columns)}
      {hasWorkers && workerRows(el, activity, columns)}
      {view.isPanelOpen && settingsPanel(el, view, actions, columns)}
    </Box>
  )
}
