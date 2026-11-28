# Design

Owns: how the band and the Team panel look, their labels and colors. What they must show: [REQUIREMENTS.md](../product/REQUIREMENTS.md). How they are drawn in code: [ARCHITECTURE.md](../engineering/ARCHITECTURE.md). Maintained by design-advisor; the owner approves changes.

Screenshots: `docs/band.png`, `docs/panel-running.png`, `docs/panel.png`, `docs/panel-colors.png`.

## Principles

- Text only (`Box`, `Text`, `Button`, `Select`, `Input`), no SVG, so every surface (terminal, desktop, VS Code, mobile) draws the same thing.
- Bars are `█` filled and `░` empty.
- Every `Button` is `plain`. A choice among options shows the chosen one bold in accent and the others dim, so the state reads without color too.
- Separators are ` · ` (dim). Secondary text is `dimColor`; labels are bold.

## Progress band

One row, left to right:
- `● ` + task title, in a box sized to the title (up to 40 columns or a third of the width), cut with an ellipsis if longer.
- Tier word, dim, only when set.
- Bar, 6 to 30 wide (scales with width).
- Label, bold: `Done` when finished; otherwise the phase word, plus ` done/total` in Build and Review when there is a total.
- Percent, dim.
- Button `Team ×N` (N = runs + planned), or `Team R/N` while R agents run. Toggles the panel.
- Button `✕` dismisses the band.

Accent `#8f8cf4`; `#5fbf8f` once finished. Other mods' bands draw below this one.

An automatic band (the lead did not report) uses the first six words of the person's message as its title, shows `Build` at 0%, and turns to `Done` when the turn ends.

## Team panel

- Bold header `title · Tier · label` while a task is active.
- Dim line `Lead <Model>: <tokens> tok ≈$<cost> · Team: <tokens> tok ≈$<cost>`.
- A blank line, then `No subagents yet.` when empty.
- `Running · N`, newest first.
- Button `▾ Finished · N` / `▸ Finished · N`, which collapses the finished rows.
- `Planned · N`: `◷ n. title · role` for planned tasks not yet started (lead tasks are left out).

Each agent row:
1. Status glyph (`●` running in the agent's color, `✓` done green, `✗` failed red) + bold description.
2. Agent type in its color + ` · <Model>` dim.
3. Bar (8 to 16 wide): filled by self-reported steps in the agent's color, full and green when done, dim when no steps were reported; then ` done/total note · ` (when reported) `<tokens> tok · ≈$<cost> · m:ss`.

Status colors: done `#5fbf8f`, failed `#e5534b`.

## Agent colors

Fixed, all different:

| Type | Color |
|---|---|
| lead | `#8f8cf4` |
| engineer | `#378ADD` |
| senior-engineer | `#D85A30` |
| code-reviewer | `#7F77DD` |
| qa-checker | `#1D9E75` |
| design-advisor | `#D4537E` |
| fork | `#BA7517` |
| Explore | `#94A3B8` |
| general-purpose | `#22D3EE` |
| Plan | `#EAB308` |
| claude-code-guide | `#84CC16` |
| statusline-setup | `#A0673A` |

Any other type gets the next unused color from `#EF4444, #D946EF, #A3A33A, #F472B6, #2DD4BF, #FB923C, #818CF8, #65A30D`, then generated hues (golden-angle steps, 70% saturation, 45 to 65% lightness), skipping any in use. Grey `#888780` marks a row whose type is not known yet.

## Ollama routing

Owner approved 2026-11-28 (effort per role, no cost for routed agents, `■ Stopped` for cancelled agents).

Lives in the AbovePrompt area, directly below the progress band (its own line; other mods' rows stack below everything here). Stack, top to bottom: Ollama row, notice line, worker rows, settings panel. Shown when the mode is not Off, the settings are open, or a notice is pending. Independent of the band: dismissing the band leaves this row.

### Ollama row

```
◆ Ollama  qwen3-coder:30b · High · 41 tok/s · 3 subagents ▾     Full  Subagents  Off   ⋯
◆ Subagents → gpt-oss:120b cloud · Thinking on · 2 subagents ▴  Full  Subagents  Off   ⋯
```

Left to right:
1. `◆` status mark: accent `#8f8cf4` connected, grey `#888780` Off or checking, red `#e5534b` not connected or error.
2. Target, bold: `Ollama` in Full; `Subagents →` in Subagents mode (the chat stays on Claude, so the arrow names Ollama's role); `Ollama` + ` Off` dim when Off with the settings open.
3. Model name, bold, default text color; ` cloud` dim suffix for cloud models. `No model` dim when none is set.
4. ` · ` + effort word (`Low`/`Medium`/`High`) or `Thinking on`/`Thinking off`, dim. Omitted when the model has neither.
5. ` · N tok/s` dim, only with Response speed On and after a first response (last request's rate, no decimals).
6. ` · ` + Button `N subagents ▾` (collapsed) / `▴` (expanded), dim; `1 subagent`. Only when N > 0 in this task. Running count goes accent: `2/3 subagents ▴` while 2 run.
7. Right-aligned mode choice: Buttons `Full`, `Subagents`, `Off`, two spaces apart (chosen bold accent, others dim).
8. Button `⋯` opens settings; `✕` while they are open.

Width: the right side (7, 8) never truncates. Drop from the left side in this order until it fits: tok/s, effort, the word ` subagents` (leaving `3 ▾`), then cut the model with `…` (min 12 columns). Under 52 columns the three mode buttons become one `Select` showing the current mode (`Full ▾`).

### Notice line

`✗ ` red + message in default color + ` · m:ss ago` dim + Button `✕` (dim). One line, cut with `…`; the full text is in `/ollama status`. Examples: `✗ Ollama not reachable at localhost:11434. Request denied.`, `✗ qwen3:32b is not installed. Request denied.` Stays with the settings closed until dismissed or the next request succeeds. Only the newest notice shows; `(+2)` dim after the message counts older ones.

### Worker rows

Under the row when expanded, indented 2. Order: failed, running, then finished newest first. Max 5, then `+N more` dim.

```
  ✗ qwen3-coder:30b   Fix flaky parser tes…  12.4K tok  failed
  ● qwen3-coder:30b   Write the README ins…   3.1K tok  running
  ● Starting…         Search for callers o…          –  running
  ✓ qwen3-coder:30b   Rename config keys      8.0K tok  done
```

- Glyph: `●` accent running, `✓` green `#5fbf8f` done, `■` grey Stopped, `✗` red failed.
- Model as Ollama reported it, padded to the longest shown (max 20, `…`); `Starting…` dim until the first response.
- Task: the agent's description, takes the leftover width, cut with `…`; bold only while running.
- Tokens right-aligned, dim (`12.4K tok`; `–` before any).
- Status word: `running` accent, `done` dim, `Stopped` grey, `failed` red. Under 52 columns drop the model column (the row's model is the same for all) and the status word (the glyph carries it).

### Settings panel

Below the worker rows, indented 2. Labels bold in a 16-column column, value beside it. When the body is under 52 columns each label sits on its own line with the value indented 2 below.

```
  Model           [ search models…            ]
                  › qwen3-coder:30b       local  ✓
                    gpt-oss:20b           local
                    gpt-oss:120b          cloud
                    qwen3:32b (unavailable)
  Effort          Low  Medium  High
  Advanced ▾
  Context length  64K  128K (Default)  256K (running)  512K
  Ollama address  [ http://localhost:11434 ]  ● Connected  Refresh
  Response speed  On  Off
  Usage           38 requests · 412.0K in · 51.3K out tokens
```

- Model: `Input` filter (placeholder dim), then a list of up to 8 rows that scrolls. Cursor row `›` bold accent; saved model ends in ` ✓` green. `local`/`cloud` dim in a right column. A saved model Ollama no longer lists stays at the bottom, grey, `(unavailable)`; the row's mark turns red. Only tool-capable models are listed. States in place of the list: `Loading models…` dim; `No models match "xyz"` dim; not connected: `Can't list models. Check the address below.` red.
- Effort: only when the model has efforts; one choice per role in Subagents/Full (`Effort` for the chat, `Subagent effort` below it) or `Thinking  On  Off`.
- Advanced: Button `Advanced ▸` collapsed (default) / `▾`, bold.
- Context length: choices up to the model's limit; ` (Default)` and ` (running)` dim right after their value (one value can carry both). Narrow: one choice per line.
- Ollama address: `Input`, then status: `● Connected` green, `● Not connected` red, `… Checking` dim; then Button `Refresh` dim. Saved on Enter.
- Response speed: `On  Off` choice; note `applies to all chats` dim after it.
- Usage: one dim line for this chat; `No requests yet` before the first.

### Coexistence with the band and /team

- The band keeps the task; this row keeps routing. Neither repeats the other: no task title here, no model or tok/s in the band.
- /team: a routed agent's line 2 becomes `<type in its color> · Ollama <model>` with `Ollama` in accent and the model dim, the same column as Claude models. In Full the lead line reads `Lead Ollama <model>: …`. Routed tokens show without a `≈$` cost (`12.4K tok · m:ss`).
