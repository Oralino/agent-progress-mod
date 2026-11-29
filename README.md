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

Ollama is one more model an agent can run on, next to opus, sonnet and haiku. It is **Off** until you
turn it on, and with it Off the mod sends nothing to Ollama. The conversation always stays on Claude.

| | Models an agent can use |
|---|---|
| **Off** (default) | opus, sonnet, haiku. An agent whose model is `ollama` runs on Sonnet instead, with a notice above the prompt (once per agent). |
| **On** | opus, sonnet, haiku, and `ollama` (the model saved in `/ollama`) or an Ollama model id |

```text
/ollama                Open the settings (model, effort, context length, address, response speed)
/ollama on             Make the Ollama model available to agents
/ollama off            Claude only (keeps the saved model)
/ollama model          Open the model menu
/ollama model MODEL    Use MODEL, e.g. /ollama model llama3.1:8b
/ollama status         Show the current setup
/ollama cleanup        Remove /model picker rows an older version added
```

To make an agent an Ollama agent, put `model: ollama` in its definition (or pass `model: ollama` to the
Agent tool): `ollama` means the model saved in `/ollama`. A specific Ollama model id, e.g.
`model: llama3.1:8b`, runs that model. With Ollama On the lead is told it can start such agents for cheap
text work; every other agent stays on Claude. Routing applies per session. An agent keeps the model it
started on: switching Ollama on or off affects agents started after the switch.

Needs Ollama running (default `http://127.0.0.1:11434`, or `OLLAMA_HOST`, or the address in
settings) and a model with tool support and at least 64K of context in Ollama: Claude Code's
instructions and tools alone take about 46K tokens. A model's `num_ctx` in its Modelfile wins over
Ollama's default, so make a copy with `PARAMETER num_ctx 65536` if it is set lower, and pick the
same value under Advanced. Small models (around 8B) route fine but struggle to use the tools. Cloud models need `ollama signin`; when the address is
`https://ollama.com` the mod sends `OLLAMA_API_KEY` there and nowhere else. New chats start with your
last setup; a resumed chat keeps its own. If Ollama can't answer a routed request, the request stops
with a notice above the prompt. With Ollama On it never falls back to Claude without telling you.

With Node.js 22.18 or later on PATH, Desktop reads the Ollama app's default context length; without
Node that is skipped. Older versions (before 0.10.0) added Ollama rows to Claude's `/model` picker in
`~/.claude/settings.json`; run `/ollama cleanup` to remove them (rows you added or edited are never touched).

Ollama routing stays inactive when Claude Code was started by Ollama's own launcher.

## Local and cloud helpers (optional)

[`examples/local-helper/`](examples/local-helper/) holds three files for handing bulk text work
(long logs, documents, diff reviews, first drafts) to a cheaper model instead of Claude. They are
examples you copy, not part of the mod, and the mod works without them.

| File | What it is |
|---|---|
| `local-llm.ps1` | A PowerShell script the lead runs through Bash. It sends a file to a model and prints a short answer. Tasks: `summarize`, `extract`, `classify`, `ask`, `review`, `research`, `generate`. Backends: `ollama`, `local-api` (a local OpenAI-compatible server on port 1234 or 1235), `gateway` (any OpenAI-compatible gateway), or `auto` (the two local ones, in that order). The header of the script documents every option. |
| `ollama-worker.md` | An agent definition with `model: ollama`: a read-only text worker for summaries and drafts. |
| `Modelfile.example` | Makes an Ollama model with a 64K context window. |

What the script does on its own:

- **Logs** (`*.log`, or `-Log`): lines are grouped into templates and counted in code, so the
  counts in the answer are exact; the model only describes them.
- **review**: the code goes out with line numbers, each finding must quote its line, and the script
  checks the quote against the file, fixing wrong line numbers and dropping findings whose code does not exist.
- **research**: with `-Backend gateway` it calls the gateway's `POST /v1/search` and answers from
  the results with their URLs. `-NoSearch` answers from the model's own knowledge.
- **generate**: writes a new file only. It refuses to overwrite without `-Force`, refuses `.env`,
  credential and key file names and the `~/.claude` folder, refuses a cut-off answer, scans the result for
  secrets and checks `.py` and `.json` syntax.
- Exit codes: 0 ok, 2 no server reachable, 3 failure, 4 refused because the text looks like it holds a secret.
  On a gateway, a 5xx or a timeout is retried once.

### Install

1. Copy the script and the agent:

   ```powershell
   Copy-Item examples\local-helper\local-llm.ps1 "$HOME\.claude\tools\"
   ```

   ```powershell
   Copy-Item examples\local-helper\ollama-worker.md "$HOME\.claude\agents\"
   ```

   (If `~/.claude/tools` does not exist yet: `New-Item -ItemType Directory "$HOME\.claude	ools"`.)
2. For Ollama: pull a model that supports tools, set its name on the `FROM` line of
   `Modelfile.example`, and build a 64K copy:

   ```powershell
   ollama create my-model-64k -f examples\local-helper\Modelfile.example
   ```

3. For the agent, save that model in this mod: `/ollama model my-model-64k`. `model: ollama` in an
   agent definition needs this mod; it means the model saved with `/ollama model NAME`.
4. For a gateway, set `LLM_GATEWAY_URL` (the base URL, without `/v1`) and `LLM_GATEWAY_KEY` in your environment.
5. Try it:

   ```powershell
   powershell -NoProfile -File "$HOME\.claude\tools\local-llm.ps1" -Task summarize -File README.md -Backend ollama -Model my-model-64k
   ```

   Without `-Model`, the script uses the first model `ollama list` shows. Its script-side context
   is `-NumCtx 16384` per request unless you raise it.

Then tell the lead when to use it, for example in your `CLAUDE.md`: "for logs or documents over
about 10k tokens, run `local-llm.ps1 -Task summarize` and read its answer instead of the file".

### Limits

- Small models are rough helpers. In our tests an 8B model run as the `ollama-worker` agent
  made no tool calls and wrote no report; a 27B model at 64K context read the file and answered correctly.
  The agent needs a model that can use tools; the script does not (it makes plain chat calls).
- Every answer is unverified. The review line check catches wrong line numbers and invented code,
  not wrong reasoning: read each finding before acting on it.
- `generate` creates files and never edits them; read and run the result before trusting it.

### Privacy

`ollama` and `local-api` keep the text on your PC. `-Backend gateway` sends the text and your
prompt to the gateway, and from there off the PC if it forwards to cloud models; `auto` never picks it.
Before sending to a gateway the script refuses text that looks like it holds keys, tokens, passwords or
private keys (exit 4), but that check is a pattern match, not a guarantee.

### In the /team panel

A Bash call of `local-llm.ps1` shows in `/team` as its own row while it runs, then done or failed,
with the model named in the script's first output line and no Claude tokens: `gateway` for
`-Backend gateway` (e.g. "Gateway review"), `local-llm` for any other backend ("Local model summarize").
The last 5 finished helper rows stay when a new task starts.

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
