# Done

Owns: finished work and releases, newest first. Open work: [TASKS.md](TASKS.md).

## 2026-11-29

- **0.10.0**: Ollama routing is On or Off. Ollama is one more model an agent can pick (`model: ollama` or an Ollama id), next to opus, sonnet and haiku; the conversation never runs on Ollama. With Ollama Off, such an agent runs on Sonnet and a notice says so once per agent. Removed: Subagents and Full modes, the conversation effort, following `/model` picks, and writing Ollama rows into the `/model` picker (`/ollama cleanup` still removes rows older versions added). Stored `subagent`/`full` modes read as On.
- **0.9.0**: the `local-llm.ps1` helper ships in `examples/local-helper/` with the `ollama-worker` agent and `Modelfile.example`, plus a README section on install, limits and privacy. The repo copy reads the gateway only from `LLM_GATEWAY_URL` / `LLM_GATEWAY_KEY`, names its local OpenAI-compatible backend `local-api`, and without `-Model` uses the first model Ollama lists. `/team` types a `-Backend gateway` call as `gateway` ("Gateway <task>"); other backends stay `local-llm`.
- **0.8.0**: Ollama as an agent's own model: `model: ollama` (the model saved in `/ollama`) or an Ollama model id in an agent's definition runs that agent on Ollama in any mode, Off included; other agents follow the mode. The `/team` row shows `Ollama <model>` from the spawn; forks are found by the engine's `fork` flag.

## 2026-11-28

- **0.7.0**: lean subagents, on by default. A measured subagent request carried 47 tools (25,582 of about 42,500 tokens; `Artifact` alone 8,588). Subagent requests now leave out app, UI and connector tools their brief does not name; main conversation, forks and short chosen lists untouched. `/team lean on|off`. A stopped Ollama is now reported as "Ollama not reachable at <address>. Start Ollama, or turn routing off with /ollama off." (live-tested: the request is refused, nothing goes to Claude).
- **0.6.1**: calls of the owner's `local-llm.ps1` helper through Bash show in `/team` as their own rows (a cloud-gateway row type for the gateway backend, `local-llm` otherwise; renamed `gateway` in 0.9.0): running while the call runs, then done or failed, with the model from the helper's banner line, `0 tok · free`, and no cost in the team total. When a new task starts, the last 5 finished helper rows stay; other finished runs are cleared as before. Live test of Ollama routing fixed three things: a new subagent's first request was refused (it carries `thread` already), system messages inside the conversation broke Qwen's chat template, and Claude-only fields with account ids were sent to Ollama. Subagents now route end to end (checked with `llama3.1:8b` at 64K context).
- **0.6.0**: Ollama routing. Modes Off (default), Subagents and Full; the `/ollama` command; an Ollama row and settings panel below the band (model picker, effort per role, context length, address, response speed, usage); routed agents show `Ollama <model>` in `/team` with no cost. Optional with Node 22.18+: `/model` picker rows and the Ollama app's default context. Rebuilt from scratch after studying how an existing mod behaves; no code copied.

## 2026-11-12

- **0.5.0**: the band no longer depends on the lead remembering to report. The `progress` tool is always in the tool list (no ToolSearch), the system prompt guide says to report any task that edits files or takes more than a couple of tool calls, agents or not, and a safety net starts the band by itself after 3 unreported tool calls in a turn.
- **Project docs**: added the root `CLAUDE.md` and this `brain/` folder.
- **0.4.0**: every agent type has a unique color it keeps across runs and sessions. Built-in types have fixed colors; others get an unused color on first sight, saved in `$.store`. Screenshot `docs/panel-colors.png` added to the README.
- **0.3.1**: agent types without a built-in color got a palette color instead of grey (by name hash; replaced in 0.4.0 because hashes could collide).
- **0.3.0**: plug and play. The mod adds its own reporting guide to the lead's system prompt (no CLAUDE.md edit), accepts any agent type as a task role, asks every working subagent for step reports, and falls back cleanly when a hook fails. README: shell install line, version note, setup and uninstall. Install from GitHub tested on a clean config.
- **0.2.0**: clean-room rewrite of `register.tsx` from a spec, with an officially sourced price table; `LICENSE` reduced to the owner's MIT notice. README screenshots of the band and panel. Band title width and panel spacing fixed. README fact-checked against the code.
- **0.1.1**: reports must ride along with another tool call, never a turn of their own.
- **0.1.0**: first version: progress band, `/team` panel, `progress` and `step` tools. Published to github.com/Oralino/agent-progress-mod (history later squashed).
