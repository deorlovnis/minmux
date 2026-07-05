/**
 * pi-minmux — minimal orchestrator/executor multiplexing for Pi.
 *
 * Registers one tool, `delegate`, that spawns a cheap executor sub-agent
 * (default: DeepSeek V4 Flash) in a *child session* linked to the current
 * (parent) session via `parentSession`. The child starts with a clean context
 * — no parent history leaks in — and is given a single, specific, self-contained
 * goal. Its final answer is returned to the orchestrator.
 *
 * The bundled `minmux` skill instructs the main agent to act as orchestrator:
 * think, plan, and synthesize; delegate concrete execution instead of running
 * tools itself.
 *
 * Design goals: extremely simple, native Pi integration, no hand-rolled tmux.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Default executor: cheap, fast, good enough for execution-style work. */
const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";

/** Executor tool allowlist: web + filesystem + system queries. No `delegate` (no recursion). */
const DEFAULT_TOOLS = [
  "web_search",
  "fetch_content",
  "get_search_content",
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
];

/** Executors don't reason; the orchestrator does. */
const EXECUTOR_THINKING = "off";

interface ExecResult {
  exitCode: number;
  finalText: string;
  stderr: string;
  turns: number;
  stopReason?: string;
  errorMessage?: string;
}

/** Split a "provider/id" model spec. Bare ids assume the provider flag is unnecessary. */
function splitModel(model: string): { provider?: string; id: string } {
  const idx = model.indexOf("/");
  if (idx === -1) return { id: model };
  return { provider: model.slice(0, idx), id: model.slice(idx + 1) };
}

/**
 * Post-link the child session: the executor subprocess creates a fresh session
 * (clobbering our pre-created header, dropping `parentSession`), so after it
 * finishes we rewrite the header to re-inject `parentSession` and record
 * dispatch metadata. The executor's conversation entries (lines 2+) are
 * preserved untouched.
 */
function postLinkChildSession(
  file: string,
  parentSession: string | undefined,
  meta: { goal: string; model: string; tools: string[] },
): void {
  if (!file || !existsSync(file)) return;
  try {
    const raw = readFileSync(file, "utf8");
    const nl = raw.indexOf("\n");
    const headLine = nl === -1 ? raw : raw.slice(0, nl);
    const rest = nl === -1 ? "" : raw.slice(nl);
    const header = JSON.parse(headLine) as Record<string, unknown>;
    if (parentSession) header.parentSession = parentSession;
    header.minmux = {
      goal: meta.goal,
      model: meta.model,
      tools: meta.tools,
      linkedAt: new Date().toISOString(),
    };
    writeFileSync(file, JSON.stringify(header) + rest);
  } catch {
    // Best-effort: the executor's session still exists on disk, just without
    // parent linkage. Don't fail the delegation over bookkeeping.
  }
}

/** Extract the last non-empty assistant text from a list of messages. */
function getFinalText(messages: Array<Record<string, any>>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "assistant") {
      for (const part of m.content ?? []) {
        if (part.type === "text" && part.text?.trim()) return part.text;
      }
    }
  }
  return "";
}

/**
 * Spawn the executor as a separate `pi` process running against the pre-created
 * child session file. Output is parsed as JSONL events (`--mode json`).
 */
function runExecutor(
  args: {
    goal: string;
    model: string;
    tools: string[];
    cwd: string;
    childSessionFile: string;
  },
  signal: AbortSignal | undefined,
  onUpdate?: (text: string) => void,
): Promise<ExecResult> {
  const { provider, id } = splitModel(args.model);

  const cliArgs = [
    "--mode", "json",
    "-p",
    "--session", args.childSessionFile,
    "--model", id,
    "--thinking", EXECUTOR_THINKING,
    "-t", args.tools.join(","),
    // Disable skill discovery so the orchestrator-only `minmux` skill does not
    // instruct the executor to stop using tools. Extensions stay enabled so
    // pi-web-access tools remain available.
    "--no-skills",
  ];
  if (provider) cliArgs.push("--provider", provider);
  // The goal is the final positional message argument.
  cliArgs.push(args.goal);

  const proc = spawn("pi", cliArgs, {
    cwd: args.cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const messages: Array<Record<string, any>> = [];
  let stderr = "";
  let turns = 0;
  let stopReason: string | undefined;
  let errorMessage: string | undefined;
  let buffer = "";

  const processLine = (line: string) => {
    if (!line.trim()) return;
    let evt: Record<string, any>;
    try {
      evt = JSON.parse(line);
    } catch {
      return; // Non-JSON noise on stdout; ignore.
    }
    if (evt.type === "message_end" && evt.message) {
      messages.push(evt.message);
      if (evt.message.role === "assistant") {
        turns++;
        if (evt.message.stopReason) stopReason = evt.message.stopReason;
        if (evt.message.errorMessage) errorMessage = evt.message.errorMessage;
        onUpdate?.(getFinalText(messages) || "(running…)");
      }
    }
  };

  return new Promise<ExecResult>((resolve) => {
    proc.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const l of lines) processLine(l);
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      resolve({
        exitCode: code ?? 0,
        finalText: getFinalText(messages),
        stderr,
        turns,
        stopReason,
        errorMessage,
      });
    });
    proc.on("error", (err) => {
      resolve({
        exitCode: 1,
        finalText: "",
        stderr: stderr + `\nspawn error: ${err.message}`,
        turns,
      });
    });

    if (signal) {
      const kill = () => {
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (!proc.killed) proc.kill("SIGKILL");
        }, 5000);
      };
      if (signal.aborted) kill();
      else signal.addEventListener("abort", kill, { once: true });
    }
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description: [
      "Delegate a single, specific, self-contained goal to a cheap executor sub-agent (default: DeepSeek V4 Flash).",
      "The executor runs in a fresh child session linked to this session — no parent context leaks in.",
      "It can web-search, edit files, run system queries, and summarize, then returns only its final result.",
      "Use this for execution; you (the orchestrator) focus on thinking, planning, and synthesis.",
    ].join(" "),
    promptSnippet: "Delegate a specific goal to a cheap DeepSeek executor sub-agent and get its final result",
    promptGuidelines: [
      "Use delegate for concrete execution work (web searches, file edits, system queries, summaries).",
      "Give delegate one specific, self-contained goal per call — the executor cannot see this conversation.",
    ],
    parameters: Type.Object({
      goal: Type.String({
        description:
          "A single, specific, self-contained goal for the executor. Include every detail it needs (paths, URLs, constraints, desired output format) — the executor has no access to this conversation.",
      }),
      tools: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Tool allowlist for the executor. Defaults to: web_search, fetch_content, get_search_content, read, bash, edit, write, grep, find, ls.",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: `Executor model as "provider/id" (default: ${DEFAULT_MODEL}).`,
        }),
      ),
      cwd: Type.Optional(
        Type.String({ description: "Working directory for the executor (default: current cwd)." }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const goal = params.goal?.trim();
      if (!goal) {
        return {
          content: [{ type: "text", text: "Error: `goal` is required." }],
          details: { error: "missing_goal" },
          isError: true,
        };
      }

      const model = params.model?.trim() || DEFAULT_MODEL;
      const tools = params.tools && params.tools.length > 0 ? params.tools : DEFAULT_TOOLS;
      const cwd = params.cwd || ctx.cwd;

      // Create a child session linked to the current (parent) session.
      // The child starts empty — no parent context is carried over — but its
      // header records `parentSession`, so it shows up in /resume as a descendant.
      const parentSession = ctx.sessionManager.getSessionFile();
      let childSessionFile: string;
      try {
        const child = SessionManager.create(
          cwd,
          undefined,
          parentSession ? { parentSession } : undefined,
        );
        // Force the header (with parentSession) to disk and record dispatch
        // metadata. Custom entries do NOT participate in LLM context, so this
        // does not pollute the executor.
        child.appendCustomEntry("minmux-dispatch", {
          goal,
          model,
          tools,
          parentSession: parentSession ?? null,
          createdAt: new Date().toISOString(),
        });
        childSessionFile = child.getSessionFile()!;
        if (!childSessionFile) throw new Error("child session file was not created");
      } catch (err: any) {
        return {
          content: [
            { type: "text", text: `Failed to create child session: ${err?.message ?? err}` },
          ],
          details: { error: "child_session_create_failed" },
          isError: true,
        };
      }

      const stream = onUpdate
        ? (text: string) =>
            onUpdate({
              content: [{ type: "text", text }],
              details: { childSessionFile, model, status: "running" },
            })
        : undefined;

      const result = await runExecutor(
        { goal, model, tools, cwd, childSessionFile },
        signal,
        stream,
      );

      // The executor clobbers our header; re-inject parentSession so the child
      // shows up in /resume as a descendant of this session.
      postLinkChildSession(childSessionFile, parentSession, { goal, model, tools });

      const failed =
        result.exitCode !== 0 ||
        result.stopReason === "error" ||
        result.stopReason === "aborted";

      const text = failed
        ? [
            `Executor ${result.stopReason || "failed"} (exit ${result.exitCode}).`,
            result.errorMessage ? result.errorMessage : "",
            result.stderr ? `\nstderr:\n${result.stderr.slice(0, 2000)}` : "",
            result.finalText ? `\n\nPartial output:\n${result.finalText}` : "",
          ]
            .filter(Boolean)
            .join("\n")
            .trim()
        : result.finalText || "(executor returned no text)";

      return {
        content: [{ type: "text", text }],
        details: {
          childSessionFile,
          parentSession: parentSession ?? null,
          model,
          tools,
          goal,
          exitCode: result.exitCode,
          turns: result.turns,
          stopReason: result.stopReason ?? null,
          failed,
        },
        isError: failed,
      };
    },
  });
}