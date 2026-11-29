# Requirements

Owns: what the mod is for, its features, the owner's decisions and what counts as done. How it looks: [DESIGN.md](../design/DESIGN.md). How it is built: [ARCHITECTURE.md](../engineering/ARCHITECTURE.md).

## Goal

Show, inside Claude Code, what the main session (the lead) and its subagents are doing while a task is planned and delegated: progress at a glance, and per-agent model, steps, tokens, estimated cost and time.

## Features

- **Progress band above the prompt**: task title, optional tier (Trivial, Standard, Hard, Very hard), phase (Triage, Plan, Build, Review, QA, Commit), progress bar, done/total during Build and Review, percent, a Team button and a dismiss (✕).
- **Team panel** (`/team` or the Team button): running, finished and planned subagents of the current task, each with agent type, model, self-reported steps, tokens, estimated cost and elapsed time; the lead's own tokens and cost; a collapsible Finished section. Opens by itself once per task when work is first delegated.
- **Lean subagents** (0.7.0, on by default): subagent requests leave out app, UI and connector tools their brief does not name; main conversation, forks and short chosen tool lists untouched; `/team lean on|off`.
- **Helper calls in /team** (0.6.1): a Bash call of the `local-llm.ps1` helper shows as a row of its own (`gateway` for an OpenAI-compatible gateway since 0.9.0, `local-llm` for local models), with its model, `0 tok · free` and running/done/failed.
- **Reporting tools**: `progress` (lead only) and `step` (subagents only).
- **Agent colors**: every agent type has its own color, never shared, kept across runs and sessions.
- **Ollama routing** (0.6.0; On/Off since 0.10.0): Ollama is one more model an agent can run on, local or cloud.
  - Modes: **Off** (default; Claude only; an agent whose model is `ollama` or an Ollama id runs on Sonnet instead, with a notice once per agent) and **On** (such an agent runs on Ollama). The conversation never runs on Ollama. Stored `subagent` and `full` modes read as On.
  - Model picker (local and cloud models with tool support, searchable), effort for Ollama agents, context length (64K to 1M up to the model's limit, plus the running and default values), Ollama address, response speed (tok/s, off by default, applies across chats), request usage.
  - New chats inherit the last saved setup; a resumed chat restores its own. `/clear`, `/new` and branches keep the setup.
  - `/ollama` opens the settings; subcommands `on`, `off`, `model [MODEL]`, `status`, `cleanup` (removes `/model` picker rows an older version added).
  - A failed routed request is denied with a visible notice; it never falls back to Claude silently.
  - With Node.js 22.18+ on PATH: on Desktop the Ollama app's default context length is read; without Node it is skipped quietly. The `/model` picker rows of 0.6 to 0.9 are no longer written.
  - Per-agent choice (0.8.0): an agent whose `model` is `ollama` (the model saved in `/ollama`) or an Ollama model id runs on Ollama while Ollama is On (on Sonnet when Off); other agents stay on Claude.
  - Inactive when Claude Code was started by Ollama's own launcher.

## Owner decisions

- Built for the owner's engineering-team workflow first, but must work for anyone with no setup (plug and play).
- No credits or references to other projects, and no copied code. The Ollama routing was rebuilt from scratch after studying how an existing mod behaves (owner's choice, 2026-11-28). `LICENSE` holds only the owner's MIT notice.
- Public repository: github.com/Oralino/agent-progress-mod, installed with `/plugin install team-progress --marketplace Oralino/agent-progress-mod`.
- Reports must ride along with another tool call, never take a turn of their own, to keep token cost low.
- Colors: Plan and claude-code-guide must not share a color; the same agent type keeps the same color every run.
- README carries screenshots of the real UI.

## Scope

In: the band, the panel, the two tools, Ollama routing, the lead's system prompt guide, the step request in subagent briefs, cost estimates.

Out: billing data (costs are estimates), changing agents' tool lists (the mod can't), backends other than Ollama, anything outside Claude Code (older versions wrote `/model` picker rows to `~/.claude/settings.json`; `/ollama cleanup` removes them).

## Acceptance criteria

- One-line install from GitHub works on a clean Claude Code config.
- No user setup needed; the lead reports because the mod's system prompt section tells it to.
- Works with any agent type, including `general-purpose` and custom or plugin agents.
- No two agent types share a color; a type keeps its color across runs and sessions.
- A failure inside the mod never blocks an agent spawn or tool call. A routed request that Ollama cannot serve is denied with a notice instead of silently going to Claude.
- With routing Off (the default), the mod sends nothing to Ollama and changes no request.
- `plugin validate`, `plugin test` and the type check pass.
