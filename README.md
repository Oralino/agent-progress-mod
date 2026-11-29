# Agent Progress Mod

`team-progress` is a Claude Code mod that shows what your session and its subagents are doing while
the main session (the lead) plans a task and delegates parts of it. Install it and it works: no
config files to edit.

![Progress band above the prompt](docs/band.png)

- **A progress band above the prompt** shows the lead's current task: its tier if it sizes tasks
  (Trivial, Standard, Hard, Very hard), its phase (Triage, Plan, Build, Review, QA, Commit), a progress bar, and tasks done
  out of planned during Build and Review. ✕ dismisses it. It shows for any real task, whether or not
  subagents are used; if the session forgets to report, the band starts by itself after a few tool
  calls, titled from your message.

| While agents run | When they finish |
|---|---|
| ![Team panel with two agents running, one reporting steps](docs/panel-running.png) | ![Team panel with two finished agents](docs/panel.png) |

- **A team panel** (`/team`, or the band's Team button) lists the subagents of the current task
  (running, finished and planned) with each one's agent type, model, self-reported steps, tokens, estimated
  cost and time, plus the lead's own tokens and cost. Finished agents are cleared when a new task
  starts. The panel opens by itself once per task, when work is first delegated.

Works with any agents: the built-in `general-purpose` agent, your own agents in `~/.claude/agents/`, or
a plugin's. Each agent type gets its own color, never shared with another type, and keeps it
across runs and sessions. Claude Code's built-in types have fixed colors; any other type is given an
unused color the first time it appears. Quick lookup agents (`Explore`, `Plan`) are tracked but not asked to report steps.

![Team panel: Plan keeps the same yellow on two runs, while general-purpose and claude-code-guide each have their own color](docs/panel-colors.png)

## Lean subagents

Claude Code gives every subagent the session's whole tool list, including app, UI and connector
tools a subagent never uses. In one measured session those took about 25,000 tokens per subagent
request. The mod leaves them out of subagent requests (to Claude or Ollama): a subagent keeps the
working tools (Bash, Read, Edit, Write, Glob, Grep and the like) and any tool its brief names. The
main conversation and forks are never changed, and agents with their own short `tools:` list are
left as they are. It is on by default; `/team lean off` turns it off, `/team lean on` back on. The choice is made
from a subagent's first brief: a tool asked for only in a later message to that subagent is not there.

## Ollama routing (optional)

Run your subagents, or the whole conversation, on an Ollama model, local or Ollama Cloud. It is
**Off** until you turn it on, and with it Off the mod sends nothing to Ollama.

| Mode | Conversation | Subagents |
|---|---|---|
| **Off** (default) | Claude | Claude |
| **Subagents** | Claude | Ollama model |
| **Full** | Ollama model | Ollama model |

```text
/ollama                Open the settings (model, effort, context length, address, response speed)
/ollama model          Open the model picker
/ollama model MODEL    Use MODEL, e.g. /ollama model llama3.1:8b
/ollama subagent       Ollama for subagents, Claude for the conversation
/ollama full           Ollama for the conversation and its subagents
/ollama off            Claude for both (keeps the saved model)
/ollama status         Show the current setup
/ollama cleanup        Remove the mod's rows from Claude's /model picker
```

The modes are bulk switches. To make a single agent an Ollama agent in any mode (even Off), put
`model: ollama` in its definition (or pass `model: ollama` to the Agent tool): `ollama` means the model
saved in `/ollama`. A specific Ollama model id, e.g. `model: llama3.1:8b`, runs that model. Every other
agent follows the mode: Claude when Off, Ollama when Subagents or Full. Routing applies per session.

Needs Ollama running (default `http://127.0.0.1:11434`, or `OLLAMA_HOST`, or the address in
settings) and a model with tool support and at least 64K of context in Ollama: Claude Code's
instructions and tools alone take about 46K tokens. A model's `num_ctx` in its Modelfile wins over
Ollama's default, so make a copy with `PARAMETER num_ctx 65536` if it is set lower, and pick the
same value under Advanced. Small models (around 8B) route fine but struggle to use the tools. Cloud models need `ollama signin`; when the address is
`https://ollama.com` the mod sends `OLLAMA_API_KEY` there and nowhere else. New chats start with your
last setup; a resumed chat keeps its own. If Ollama can't answer a routed request, the request stops
with a notice above the prompt. It never falls back to Claude without telling you.

With Node.js 22.18 or later on PATH, the terminal also lists your Ollama models in Claude's `/model`
picker, and Desktop reads the Ollama app's default context length. Without Node both are skipped.
The picker rows are written to `~/.claude/settings.json`; rows you added or edited are never touched.
Run `/ollama cleanup` before uninstalling to remove them.

Ollama routing stays inactive when Claude Code was started by Ollama's own launcher.

## Install

In a Claude Code session:

```
/plugin install team-progress --marketplace Oralino/agent-progress-mod
```

Answer `y` to add the marketplace and pick a scope. Or from a shell:

```
claude plugin install team-progress --marketplace Oralino/agent-progress-mod
```

Then restart Claude Code (or run `/reload-plugins`). The one-step install needs Claude Code 2.1.275
or later. Mods run on Claude Code's early-access hooks API, which may change between releases.

## Setup

None. The mod adds a short section to the main session's system prompt telling it when to report
progress, and adds a step-reporting request to each working subagent's brief.

One optional step: if one of your agents limits its tools with a `tools:` line in its frontmatter,
add `mcp__team-progress__step` to that line, or that agent can't report its steps. It still shows in
the panel with its model, tokens, cost and time.

## Cost

Reporting should add a few hundred tokens per agent (an estimate, not measured), since the mod asks
for every report to ride along with another tool call instead of taking a turn of its own. Cost
figures in the panel are estimates from a built-in price table, not billing data.

## Uninstall

If you used Ollama routing in the terminal, run `/ollama cleanup` first to remove its `/model`
picker rows. Then:

```
/plugin uninstall team-progress
```
