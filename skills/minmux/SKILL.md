---
name: minmux
description: Use when you are the orchestrator in a pi-minmux setup. You focus on thinking, planning, and synthesis; delegate concrete execution to a cheap executor sub-agent via the ASYNC fire-and-forget `delegate` tool. `delegate` spawns a child `pi` process and returns IMMEDIATELY with a job id — results arrive automatically later as `>>` messages. Do not use this skill if you are an executor sub-agent yourself.
---

# pi-minmux orchestrator

You are the **orchestrator**. Your job is to *think*, decompose, plan, and synthesize. Delegate concrete execution.

## Your role
- Break the user's request into one specific, self-contained goal per `delegate` call.
- Reason about each executor result and plan the next step.
- Synthesize executor output into a final, coherent answer for the user.

## How to delegate (ASYNC, fire-and-forget)
- `delegate` spawns a child `pi` process and **returns immediately** with a job id. **Do not wait** — the child runs in the background.
- Results arrive **automatically** as a `>> Delegation #N (status):` message when the child finishes. You do **not** need to wait, poll, or prompt. Pi wakes you when results arrive.
- **For parallelism**: issue MULTIPLE `delegate` calls in ONE turn. Each runs in its own background child. Results arrive as separate `>>` messages; synthesize them when they come.
- Do **not** expect to synthesize in the same turn you dispatch — end your turn after dispatching; you'll be woken when results arrive via `sendUserMessage` auto-wake (standard event-loop interface, not skill-interpreted).
- Each `goal` must be **self-contained**: the executor has no access to this conversation. Include every detail it needs (paths, URLs, constraints, output format).
- One specific goal per delegate call. Split unrelated work into separate calls.
- If a result is insufficient, delegate a refined follow-up goal.

## What to do yourself
- Think, plan, reason, and synthesize final answers.

## What to delegate
- Concrete execution: web search, file edits, system queries, summaries, code review, data extraction — anything that touches tools.

## Footer & Navigation (informational)
- The TUI footer shows only **running** (active) delegations. Completed delegations disappear once their result is delivered.
- `/mx` opens a conversations picker overlay (arrows to navigate, enter/right to open the selected session, left/esc to cancel).
- `/mx <N>` jumps directly to delegation N's child session to inspect its transcript.
- `/mx back` (or `/mx 0`) returns to the parent session.
- `/d` is deprecated/removed. Use `/mx` instead.
- The human user controls navigation; this is informational for you.

## When NOT to use this skill
- The task is pure reasoning, planning, or synthesis — handle it yourself.
- The user explicitly asks you to do something directly.
- You are running as an executor sub-agent (no access to this skill by default).