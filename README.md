# pi-minmux

Minimal orchestrator/executor multiplexing for [Pi](https://pi.dev).

The main agent (your default model, e.g. GLM-5.2) **only reasons** — it decomposes
the request, plans, and synthesizes. Concrete execution (web search, file edits,
system queries, summaries) is **delegated** via an **async fire-and-forget** call to a
cheap executor sub-agent (default: DeepSeek V4 Flash) running in a fresh **child
session** linked to the current session. The delegate returns **immediately** (non-blocking);
results are delivered automatically as `>> Delegation` messages when the child finishes.

```
user ---- orchestrator (GLM-5.2, thinking only)
              |
              +-- delegate(goal="search apple pie recipe") --> returns IMMEDIATELY (job #1)
              |       |                                            background child --> web_search ...
              |       |
              +-- delegate(goal="edit src/auth.ts to add ...") --> returns IMMEDIATELY (job #2)
              |       |                                            background child --> read, edit ...
              |       |
              |   [turn ends -- orchestrator waits]
              |
              |   [child #1 finishes]
              |       |
              |   <-- ">> Delegation #1 (done): <recipe>"   (auto-delivered via sendUserMessage)
              |
              |   [child #2 finishes]
              |       |
              |   <-- ">> Delegation #2 (done): <edit result>"  (auto-delivered via sendUserMessage)
              |
              +-- synthesizes results and replies to the user
```

## What it does

- Registers one tool: **`delegate`**.
- Registers one skill: **`minmux`** — instructs the orchestrator to think and
  delegate instead of running tools itself.
- Each `delegate` call:
  1. **Returns immediately** (non-blocking) with a job id — the orchestrator's
     conversation stays free; it can dispatch more delegates or end its turn.
  2. Creates a child session via `SessionManager.create(cwd, undefined, { parentSession })`.
     The child starts **empty** (no parent context leaks in) but its header records
     `parentSession`, so it appears in `/resume` as a descendant.
  3. Spawns a background `pi --session <childFile> --model deepseek/deepseek-v4-flash --thinking off --mode json -p "<goal>" -t <tools> --no-skills`.
  4. When the child finishes, the result is delivered as a `>> Delegation #N (status): <text>`
     message via `pi.sendUserMessage(...)` — this **auto-wakes** the
     orchestrator. No user prompt is needed.
  5. The `>>` message is a plain user-role message — NOT interpreted by a skill, NOT requiring
     a user prompt. Multiple results are batched into the orchestrator's next wake-up.
- `--no-skills` on the executor prevents the `minmux` skill from recursively
  telling the executor not to use tools. Extensions stay enabled so
  `pi-web-access` tools (`web_search`, `fetch_content`, ...) remain available.
- The executor's tool allowlist excludes `delegate`, so it cannot recurse.

## How parallelism works

The orchestrator issues **multiple** `delegate` calls in one assistant turn.
Each call returns immediately, and each child runs in its own background process.
Results arrive as separate `>> Delegation #N (status):` messages, and Pi batches
them into the orchestrator's next wake-up.

This is the intended pattern for parallel work: describe two (or more) independent
goals in separate delegate calls within the same turn. Do **not** try to synthesize
in the same turn — end your turn after dispatching; you'll be woken when results arrive.

## How result delivery works

- Results are delivered via `pi.sendUserMessage(text)`, which is the standard
  event-loop interface (not skill-interpreted). It **always triggers a turn**:
  - If idle, a new turn starts automatically with the result in context.
  - If streaming, use `pi.sendUserMessage(text, { deliverAs: "steer" })` to
    queue the message into the current turn.
- The `delivered` flag is set only after a successful sendUserMessage — no lost results.
- On `agent_settled`, any undelivered results are retried.

## Navigation

- **Inside tmux:** `shift+N` opens delegation #N in a new tmux window in the current session.
- **Outside tmux:** `shift+N` creates a detached tmux session `mx-<N>` and prints `tmux attach -t mx-<N>` to attach from another terminal.

When a delegate is running, the TUI footer shows **active** delegations only
(completed ones disappear once delivered). Navigation via keyboard shortcuts:

| Shortcut | Action |
|----------|--------|
| `shift+1` .. `shift+9` | Open the 1st..9th **most-recent** delegation (1 = newest) in a new tmux window. The latest delegation (e.g. #16) is always shift+1 — the access key is by **recency**, not the jobId |
| `shift+0` | List **all** delegations newest-first (with jobId/status/goal); up/down move, enter/right opens in tmux, left/esc cancels — use this for older or high-numbered delegations |

Navigate tmux windows with tmux's own keys (e.g. prefix + number); close the
window (exit pi) when done inspecting.

`/d` and `/mx` are **removed/deprecated**. Use the keyboard shortcuts instead.

**Tradeoff:** since shift+digit sends a symbol (!@#$%^&*()), pressing those
symbols in the editor triggers navigation instead of inserting the character.
If you need to type those symbols, paste them or use the list overlay.

## Debug logging

Set `MINMUX_DEBUG=1` in the environment to enable debug logging to
`/tmp/minmux-debug.log`.

## Install

From a local checkout:

```bash
pi install /absolute/path/to/pi-minmux
```

Or from git (after you push it):

```bash
pi install git:github.com/<user>/pi-minmux
```

Or try it once without installing:

```bash
pi -e /absolute/path/to/pi-minmux
```

Then restart Pi so the extension and skill load.

> **Note:** The extension uses `tmux` for delegation inspection. Run Pi inside
> tmux to use `shift+0` / `shift+1..shift+9` shortcuts.

## Configure

The executor model and tools have sensible defaults. Override per-call via the
`delegate` tool parameters:

| parameter | default | notes |
|-----------|---------|-------|
| `goal` | *(required)* | One specific, self-contained goal. The executor cannot see the orchestrator's conversation. |
| `model` | `deepseek/deepseek-v4-flash` | `provider/id` form. |
| `tools` | `web_search, fetch_content, get_search_content, read, bash, edit, write, grep, find, ls` | Tool allowlist for the executor. |
| `cwd` | current cwd | Working directory for the executor. |

DeepSeek must be configured in `~/.pi/agent/models.json` and authenticated in
`~/.pi/agent/auth.json` (or via `DEEPSEEK_API_KEY`).

## Requirements

- Pi v0.37.3+
- `pi` on `PATH`
- A configured cheap executor model (default: DeepSeek V4 Flash)
- `pi-web-access` installed for web search/fetch tools

## Structure

```
pi-minmux/
+-- package.json
+-- README.md
+-- src/
|   +-- index.ts          # extension: registers the `delegate` tool
+-- skills/
    +-- minmux/
        +-- SKILL.md      # orchestrator-only behavior
```

## License

MIT