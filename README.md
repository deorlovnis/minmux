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
  3. Spawns a background executor: `pi --mode json -p --session <childFile> --model <id> --thinking off -t <tools> --no-skills --no-extensions [--provider <p>] [-e <pi-web-access>] <goal>`.
     - `--no-extensions` is **critical**: installed extensions like `pi-tool-guard`
       intercept tool calls and break non-interactive (`-p`) mode — the child emits
       zero output and exits 0, so delegations come back empty. Disabling extension
       discovery fixes this; explicit `-e` loads still work.
     - `pi-web-access` is reloaded explicitly via `-e` **only when web tools are
       requested**, so `web_search` / `fetch_content` / `get_search_content`
       remain available without pulling in the extensions that break `-p` mode.
     - Built-in tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) are
       always available. The executor's allowlist excludes `delegate`, so it
       cannot recurse.
  4. When the child finishes, the result is delivered as a `>> Delegation #N (status): <text>`
     message via `pi.sendUserMessage(...)` — this **auto-wakes** the
     orchestrator. No user prompt is needed.
  5. The `>>` message is a plain user-role message — NOT interpreted by a skill, NOT requiring
     a user prompt. Multiple results are batched into the orchestrator's next wake-up.
- `--no-skills` on the executor prevents the `minmux` skill from recursively
  telling the executor not to use tools. `--no-extensions` (see above) keeps the
  child safe from extension interference; `pi-web-access` is selectively reloaded
  via `-e` when its tools are needed.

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

## Inspection (navigation)

Press a shortcut to **inspect** a delegation. What opens depends on whether
pi is running inside tmux and whether the delegation is still running:

| Shortcut | Action |
|----------|--------|
| `shift+1` .. `shift+9` | Inspect the 1st..9th **most-recent** delegation (1 = newest). The access key is by **recency**, not the jobId — the latest delegation is always `shift+1`. |
| `shift+0` | List **all** delegations newest-first (jobId / status / goal); up/down move, enter/right opens, left/esc cancels. Use this for older or high-numbered delegations. |

### Running vs. finished delegations

- **Running** → opens a **read-only live tail**: `tail -n 300 -F <session> | node live-viewer.mjs`,
  which pretty-prints the child's messages, tool calls, and tool results as they
  stream in. This is *safe to watch mid-flight*: pi does **not** lock the session
  file, so opening a second interactive `pi --session <file>` while the child is
  still writing it would corrupt the JSONL. The viewer only reads stdin — it
  never writes the session file.
- **Finished** → opens an **interactive `pi --session <file>` resume**, so you can
  poke around or ask follow-ups in the child session.

Close the inspection (Ctrl+C on the live tail, `/exit` on interactive pi) when done.

### Where it opens (priority)

1. **Inside tmux** (`$TMUX` set) → an **in-place right-hand split** of the current
   window: the main pi session stays on the left, the inspection runs on the
   right (~40% width). There is a **single** inspection pane reused across
   delegations via `tmux respawn-pane -k` (the command is swapped in place — no
   new split), and splits always target the **main pane** captured at
   `session_start`, never the active pane. This prevents the cascading-split bug
   where repeated presses nested panes into 2-column slivers. Closing the
   inspection pane lets tmux resize the main pane back to full width.
2. **Not inside tmux** (e.g. pi in a plain VSCode terminal) → a **new visible
   terminal window** (detects `gnome-terminal` → `xfce4-terminal` → `konsole` →
   `xterm`). In-place split is impossible here because tmux cannot split a
   non-tmux terminal; the new window is the visible "second window".
3. **No terminal emulator available** → a **detached tmux session** `mx-<N>` as a
   last resort; attach from another terminal with `tmux attach -t mx-<N>`.

> **Why `$TMUX` and not `tmux display-message` for detection?**
> `tmux display-message -p '#{pane_id}'` (no target) returns the active pane of
> the *most-recently-used tmux client* even when the calling process is **not**
> itself inside tmux (e.g. pi in VSCode while a separate tmux server happens to
> run). Using it as an "am I in tmux?" probe causes the extension to split and
> **shred an unrelated tmux session**. `$TMUX` is set by tmux for every process
> started inside a pane, so it is the authoritative check. `display-message` is
> only used to *get* the current pane id once we already know we're in tmux.

When a delegate is running, the TUI footer shows **active** delegations only
(completed ones disappear once delivered).

`/d` and `/mx` are **removed/deprecated**. Use the keyboard shortcuts instead.

**Tradeoff:** since shift+digit sends a symbol (!@#$%^&*()), pressing those
symbols in the editor triggers navigation instead of inserting the character.
If you need to type those symbols, paste them or use the list overlay (`shift+0`).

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

> **Note:** In-place inspection works best when pi runs **inside tmux**
> (`tmux new -s pi` then `pi`) — then `shift+1..9` / `shift+0` split the current
> window. If you run pi in a plain terminal (e.g. a VSCode integrated terminal),
> inspection opens in a **new terminal window** instead; if no terminal emulator
> is available it falls back to a detached tmux session. A `tmux` install is
> recommended either way.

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
|   +-- index.ts          # extension entry: wires session lifecycle, footer, tool, navigation
|   +-- delegate-tool.ts  # the `delegate` tool + entry renderer
|   +-- child.ts          # spawn background executor child (`pi --mode json -p ...`)
|   +-- delivery.ts       # deliver finished results to the orchestrator via sendUserMessage
|   +-- reconstruct.ts    # rebuild delegation state from persisted entries on session_start
|   +-- navigation.ts     # shift+0..9 shortcuts; routes inspection (split / window / detached)
|   +-- pane.ts           # in-place tmux split + new-terminal-window fallback
|   +-- live-view.ts      # builds the read-only `tail -F | node live-viewer.mjs` pipeline
|   +-- live-viewer.mjs   # read-only JSONL pretty-printer (stdin only; never writes the session file)
|   +-- state.ts          # centralized mutable state (delegations, main pane id, stats)
|   +-- footer.ts         # active-delegation footer
|   +-- types.ts / constants.ts / util.ts
+-- skills/
    +-- minmux/
        +-- SKILL.md      # orchestrator-only behavior
```

## License

MIT