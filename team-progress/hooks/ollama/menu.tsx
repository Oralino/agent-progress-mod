// The model picker of the Ollama settings panel: a searchable, scrolling list drawn with buttons.
// ui.tsx calls renderModelMenu; shared colors and helpers live here so the two files never import each other.
//
// Choice: Input + Buttons, not Select. A Select shows one value and opens elsewhere, so it cannot show
// "local/cloud", the saved mark or an unavailable row. Without Input the list is buttons only.
import type { Elements } from 'claude-code'

import { canonicalName, displayName } from './catalog'
import { resolveModel } from './prefs'
import type { ModelInfo, OllamaActions, OllamaView } from './types'

/** The constructors a render needs; Select and Input are optional because not every surface draws them. */
export type El = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'> &
  Partial<Pick<Elements['terminal'], 'Select' | 'Input'>>

export const ACCENT = '#8f8cf4'
export const GREY = '#888780'
export const RED = '#e5534b'
export const GOOD = '#5fbf8f'

/** Rows the model list shows at once. */
const WINDOW = 8

// The filter text and the first visible row live here because the render is pure and the view carries
// neither. null = keep the saved model in view. Typing or scrolling asks for a redraw through openMenu.
let filterText = ''
let firstRow: number | null = null

/** Cuts `text` to `max` columns with a trailing '…'. Used by every row builder in ui.tsx and here. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return '…'.slice(0, Math.max(0, max))
  return `${text.slice(0, max - 1)}…`
}

/** 12400 -> '12.4K', 412000 -> '412.0K', 1.2M for millions; small numbers as is. */
export function tokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** Models matching the filter, local first then cloud (each keeps the order it came in). */
function matching(models: ModelInfo[], needle: string): ModelInfo[] {
  const text = needle.trim().toLowerCase()
  const hits = models.filter(m => text === '' || m.name.toLowerCase().includes(text) || displayName(m.name).toLowerCase().includes(text))
  return [...hits.filter(m => !m.isCloud), ...hits.filter(m => m.isCloud)]
}

/**
 * The value column of the Model field: filter box, up to 8 model rows around the saved model, "+N more",
 * and an "(unavailable)" row for a saved model Ollama no longer lists. Called by ui.tsx's settings panel.
 */
export function renderModelMenu(el: El, view: OllamaView, actions: OllamaActions, columns: number) {
  const { Box, Text, Button, Input } = el
  const current = resolveModel(view.prefs, view.models)
  const saved = view.prefs.model
  const isMissing =
    saved !== null && saved !== '' && !view.models.some(m => canonicalName(m.name) === canonicalName(saved))
  const rows = matching(view.models, filterText)
  const currentIndex = rows.findIndex(m => current !== null && canonicalName(m.name) === canonicalName(current))
  const maxStart = Math.max(0, rows.length - WINDOW)
  const start = Math.min(maxStart, Math.max(0, firstRow ?? currentIndex - 3))
  const shown = rows.slice(start, start + WINDOW)
  const below = rows.length - (start + shown.length)
  const redraw = () => actions.openMenu('model')
  const nameWidth = Math.max(8, Math.min(Math.max(0, ...shown.map(m => displayName(m.name).length)), columns - 12))

  const body = []
  if (!view.connection.isConnected) {
    body.push(<Text color={RED}>Can't list models. Check the address below.</Text>)
  } else if (view.models.length === 0) {
    body.push(<Text dimColor>Loading models…</Text>)
  } else if (rows.length === 0) {
    body.push(<Text dimColor>{`No models match "${filterText.trim()}"`}</Text>)
  }

  if (start > 0) {
    body.push(
      <Button
        key="ollama-model-up"
        plain
        dimColor
        label={`↑ ${start} more`}
        onPress={() => {
          firstRow = Math.max(0, start - WINDOW)
          redraw()
        }}
      />,
    )
  }
  for (const m of shown) {
    const isCurrent = current !== null && canonicalName(m.name) === canonicalName(current)
    const name = cut(displayName(m.name), nameWidth).padEnd(nameWidth)
    body.push(
      <Button key={`ollama-model-${m.name}`} plain label={displayName(m.name)} onPress={() => actions.setModel(m.name)}>
        <Text bold color={ACCENT}>{isCurrent ? '› ' : '  '}</Text>
        <Text bold={isCurrent}>{name}</Text>
        <Text dimColor>{`  ${m.isCloud ? 'cloud' : 'local'}`}</Text>
        <Text color={GOOD}>{isCurrent ? ' ✓' : '  '}</Text>
      </Button>,
    )
  }
  if (below > 0) {
    body.push(
      <Button
        key="ollama-model-more"
        plain
        dimColor
        label={`+${below} more`}
        onPress={() => {
          firstRow = Math.min(maxStart, start + WINDOW)
          redraw()
        }}
      />,
    )
  }
  if (isMissing && saved) {
    body.push(
      <Text>
        <Text bold color={RED}>{'› '}</Text>
        <Text color={GREY}>{`${cut(displayName(saved), Math.max(8, columns - 20))} (unavailable)`}</Text>
      </Text>,
    )
  }

  return (
    <Box flexDirection="column">
      {Input && (
        <Input
          key="ollama-model-filter"
          placeholder="search models…"
          value={filterText}
          onInput={text => {
            filterText = text
            firstRow = null
            redraw()
          }}
          onSubmit={text => {
            const first = matching(view.models, text)[0]
            if (first) actions.setModel(first.name)
          }}
        />
      )}
      {body}
    </Box>
  )
}
