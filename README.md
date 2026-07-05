# pi-minmux

Minimal orchestrator/executor multiplexing for [Pi](https://pi.dev).

The main agent (your default model, e.g. GLM-5.2) **only reasons** — it decomposes
the request, plans, and synthesizes. Concrete execution (web search, file edits,
system queries, summaries) is **delegated** to a cheap executor sub-agent
(default: DeepSeek V4 Flash) running in a fresh **child session** linked to the
current session. The executor returns only its final result.

```
user ──► orchestrator (GLM-5.2, thinking only)
              │
              ├── delegate(goal="search apple pie recipe") ──► executor (DeepSeek Flash, child session)
              │                                                     │ web_search, read, bash, …
              │   ◄── final result only ──────────────────────────┘
              ├── delegate(goal="edit src/auth.ts to add …") ──► executor (child session)
              │   ◄── final result only ──────────────────────────┘
              └── synthesizes and replies to the user
```

## What it does

- Registers one tool: **`delegate`**.
- Registers one skill: **`minmux`** — instructs the orchestrator to think and
  delegate instead of running tools itself.
- Each `delegate` call:
  1. Creates a child session via `SessionManager.create(cwd, undefined, { parentSession })`.
     The child starts **empty** (no parent context leaks in) but its header records
     `parentSession`, so it appears in `/resume` as a descendant.
  2. Spawns `pi --session <childFile> --model deepseek/deepseek-v4-flash --thinking off --mode json -p "<goal>" -t <tools> --no-skills`.
  3. Parses JSONL events, returns the executor's final assistant text.
- `--no-skills` on the executor prevents the `minmux` skill from recursively
  telling the executor not to use tools. Extensions stay enabled so
  `pi-web-access` tools (`web_search`, `fetch_content`, …) remain available.
- The executor's tool allowlist excludes `delegate`, so it cannot recurse.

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
├── package.json
├── README.md
├── src/
│   └── index.ts          # extension: registers the `delegate` tool
└── skills/
    └── minmux/
        └── SKILL.md      # orchestrator-only behavior
```

## License

MIT