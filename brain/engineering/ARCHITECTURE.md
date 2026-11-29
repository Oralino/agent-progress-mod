# Architecture

Owns: stack, file layout, hooks, state, data flow, platform facts and known limits. What it must do: [REQUIREMENTS.md](../product/REQUIREMENTS.md). How it looks: [DESIGN.md](../design/DESIGN.md). Open work: [TASKS.md](../work/TASKS.md).

## Stack

- A Claude Code mod: a plugin whose `hooks/hooks.json` names a hooks module, `hooks/register.tsx`, run by Claude Code's early-access function-hooks API (it may change between releases).
- TypeScript + JSX compiled against the engine's global `h`. No DOM, no Node; everything outside the module goes through `$`.
- Tests: `claude plugin test`, using `claude-code/testing`.

## Layout

```
.claude-plugin/marketplace.json   makes the repo a marketplace ("agent-progress-mod"), entry source ./team-progress
team-progress/
  .claude-plugin/plugin.json      name, version, license, "types"
  hooks/hooks.json                { "modules": ["./register.tsx"] }
  hooks/register.tsx              the band, the panel, the tools; calls into ollama/ from its hooks
  hooks/ollama/                   Ollama routing (one file per concern, see below)
  scripts/model-picker.mjs        removes our rows from ~/.claude/settings.json modelPicker.options (Node 22.18+); only `uninstall` is called now, by /ollama cleanup
  scripts/ollama-app-context.mjs  reads the Ollama app's default context length (node:sqlite, read only)
  types/index.d.ts                state contract (PluginState["team-progress"]); it may not import, so the
                                  Ollama shapes are written out again here: keep them in step with hooks/ollama/types.ts
  tests/                          team.test.tsx, ollama-*.test.ts(x); scripts/*.test.mjs run with node --test
examples/local-helper/            local-llm.ps1 helper script, ollama-worker agent, Modelfile.example; copied by users, not loaded by the mod
docs/                             README screenshots
```

## Hooks

| Hook | Does |
|---|---|
| `session.start` | registers the `progress` and `step` tools and the `/team` command; loads saved colors from `$.store`; starts a 1s clock while agents run |
| `prompt.compose` | appends the `team-progress:guide` section (session scope) to the main session's system prompt, telling the lead when to call `progress`; skipped for `bare`, `teammate` and `analysis` renders |
| `prompt.submit` | starts the turn count for the safety net and keeps the message for an automatic title |
| `tool.call` (any) | counts the main session's tool calls in a turn (not `progress`, `step` or `ToolSearch`); at the 3rd with no report and no active task, starts an automatic band (`isAuto`) titled from the first words of the message. A Bash call of `local-llm.ps1` (any loop) gets its own `/team` row (`isHelper`), typed `gateway` for `-Backend gateway` and `local-llm` for any other backend (`helperCall`): running before `next(e)`, then done or failed from the result (`deny`, `isError` or `interrupted` = failed; a background run is marked done "in background"), model read from the helper's banner. A new task clears finished runs except the last 5 finished helper rows (`keepOnNewTask`) |
| `tool.call` `mcp__team-progress__progress` | not deferred, so always in the lead's tool list; lead only (a call with `agentId` is ignored); merges into the flow; a new title or a finished flow starts fresh and drops finished runs; assigns colors to task roles |
| `tool.call` `mcp__team-progress__step` | subagents only; updates that run's step counts and note |
| `agent.spawn` | appends the step request to every brief except quick lookup types (`Explore`, `Plan`, `claude-code-guide`, `statusline-setup`); records the run; assigns its color; opens the panel once per task |
| `turn.step` | per model request: a subagent's tokens, context and cost, or the lead's own |
| `turn.complete` | marks a subagent done or failed; for the main session, resets the turn count and finishes an automatic band |
| `ui.render` `AbovePrompt` | the band |
| `ui.render` `Pane` `team-progress` | the panel |

`progress`, `step` and `agent.spawn` have `.catch` handlers: on a failure the tool answers "ignored" and the spawn goes ahead untouched.

## State

`$.state` atoms (per session, kept across hot reloads), each with a shape tag that declines values an older layout stored:
`flow` (the lead's task), `agents` (up to 100 runs), `lead` (lead usage), `panel` (collapse, auto-open key), `now` (clock), `colors` (type → color).

`$.store` key `colors`: the same color map, kept across sessions.

## Data flow

1. The lead reads the guide in its system prompt and calls `progress` alongside its other tool calls.
2. Spawns are recorded by `agent.spawn`; usage comes from `turn.step`/`turn.complete`; workers report steps with `step`.
3. Render hooks read the atoms and redraw on every write.

Cost is estimated per request from a price table (USD per million tokens: input, output, cache read; cache writes at 2x input), sourced from Anthropic's published prices. Haiku 5.5 requests over 100,000 prompt tokens use its higher rates.

## Ollama routing

The engine allows one hooks module per plugin and one unfiltered hook per event, so `register.tsx` keeps those hooks and calls the Ollama handlers (`ollamaStart`, `ollamaCompose`, `ollamaSubmit`, `ollamaStep`, `ollamaSpawn`, `ollamaComplete`) from them. `ollama/register.tsx` adds `session.end`, `command.run` (clear/new/branch/ollama), `config.describe` and `http.fetch`.

| File | Owns |
|---|---|
| `types.ts` | shared shapes, `ExecutionDeps`, `OllamaActions`, store keys |
| `address.ts` | `OLLAMA_HOST` parsing, origin checks, launcher detection |
| `connection.ts` | saved address, `/api/show`, `/api/ps`, JSON calls (API key only to ollama.com) |
| `catalog.ts`, `discovery.ts` | model names and labels; local + cloud discovery, 4 `/api/show` at a time, cached 5 min (30 s if incomplete) |
| `prefs.ts` | per-chat mode (off/on; old `subagent`/`full` read as on)/model/effort, defaults for new chats, Desktop chat alias |
| `request.ts` | pure: request classification, body shaping, continuation rebuild |
| `execution.ts` | per-loop routes, the `http.fetch` redirect, replay guard, failures, tok/s |
| `window.ts`, `activity.ts`, `command.ts` | context length and `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; worker rows and usage; `/ollama` |
| `lean.ts` | pure: which tools a subagent keeps (`leanKeep`), applied by `execution.ts` to every subagent request |
| `ui.tsx`, `menu.tsx` | the Ollama row and settings panel, drawn by the band hook below the band |

How a request is routed: Ollama serves an Anthropic-compatible `POST /v1/messages`, so nothing is translated. `turn.step` (conversation, once per turn) and `agent.spawn` (worker, once per life) take a route from the chat's prefs (the conversation never gets one). `http.fetch` sees the engine's Messages call, finds its loop from the `x-claude-code-agent-id` header, leaves auxiliary calls (classifiers, side queries, summaries) on Claude, and points a routed call at `${base}/v1/messages` with the Ollama model and the effort (`output_config.effort`) or thinking on/off. The engine streams and parses the reply as usual. When the engine sends only new messages (a `thread` continuation), the whole request is rebuilt from the last request (in memory, or the template saved in `$.store`) plus the last reply. Per-agent routing: `agent.spawn` takes the agent's model (the Agent tool's `model` when it is the `ollama` alias, else the resolved `result.model`), records it per agent id (`ExecState.models`, capped at 200) and passes it to `routeFor(agentId, agentModel)`. `register.tsx` routes the agent to Ollama only when mode is On and that model is `ollama` (the model saved in prefs) or a known Ollama id (that id); everything else stays on Claude. With mode Off, `spawnHook` passes `model: 'sonnet'` to the engine in place of an `ollama` or Ollama-id model, and `fetchHook` rewrites a request whose `body.model` is such a model to `claude-sonnet-5-5`; each agent gets one notice (`deps.onFallback`). With mode On but no route, such a request is denied ("Check /ollama status"). The alias row (`ALIAS_ROW` in `catalog.ts`) goes into the userConfig catalog so the engine knows the `ollama` alias; nothing is added to the /model picker any more. Forks are found by `e.fork`. A routed failure is denied with a notice and logged once to the transcript; it never goes to Claude.

Lean subagents: the same `http.fetch` hook trims the `tools` of every subagent request (native or routed). The kept set is fixed at the subagent's first request (`isOpeningRequest`), so its prompt cache holds; a subagent first seen mid-thread, the main loop, forks (from `agent.spawn` `subagentType: 'fork'`), auxiliary requests and lists under 16 tools are left alone. The engine offers no per-agent tool list (`tool.list` is session-wide), which is why this is done per request. `/team lean off` sets store key `lean:off`.

`$.store` keys start with `ollama:` (see `STORE` in `types.ts`). Atoms: `ollamaView`, `ollamaActivity`, `ollamaWindow`.

## Known limits

- Agents with a `tools:` list in their frontmatter need `mcp__team-progress__step` added to report steps; a mod can't add tools to an agent.
- The lead only reports if it follows the system prompt guide. When it doesn't, the automatic band shows only a title and Build → Done, with no plan or count.
- The automatic band also appears for read-heavy turns of 3+ tool calls (e.g. answering a question by reading files).
- Colors are unique by value, but generated colors past the palette can look alike.
- A subagent whose usage arrives before its spawn returns shows briefly as a grey "Subagent" row.
- Costs are estimates, not billing data.
- The early-access hooks API may change and break the mod.
- Ollama routing relies on engine details that are not documented: the `x-claude-code-agent-id` and request-class headers, the billing block that marks a conversation request, and `thread` continuations. A Claude Code update can change them.
- The context length chosen in the panel only sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (when Claude Code compacts). It is not sent to Ollama, whose own context size stays as the server sets it.
- After a restart, continuing a routed chat rebuilds the request from the saved template and the transcript; if they don't line up, the request is refused with a "history" error.
- To rebuild continuations the mod keeps the system prompt and tool list of up to 8 recent loops in `$.store` (local to the machine).
- Once Ollama answered a step, a second conversation request in that step is refused, not resent.
- `/ollama cleanup` (removing picker rows an older version added) needs Node 22.18+.
- A routed loop needs at least 64K of context in Ollama: a subagent's first request was about 46K tokens (47 tools, instructions, brief). Ollama refuses a larger request with HTTP 400.
- Engine facts found in the live test: a new subagent's first request already carries `thread` (it is sent whole, not rebuilt), and Claude Code puts `role: system` messages inside the conversation (folded into the top system prompt, since some chat templates refuse a later system message). Claude-only fields (`metadata`, `data_flow`, `diagnostics`, `context_management`) are dropped before a request goes to Ollama.
