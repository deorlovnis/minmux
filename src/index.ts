/**
 * pi-minmux — minimal orchestrator/executor multiplexing for Pi.
 *
 * ASYNC DESIGN (fire-and-forget + auto-wake):
 * • `delegate` tool spawns a child `pi` process in the background and returns
 *   IMMEDIATELY with a job id — does NOT await child completion.
 * • When the child finishes, the result is delivered to the orchestrator via
 *   pi.sendUserMessage(...) — auto-wakes the orchestrator (starts a new turn
 *   when idle, steers mid-turn when busy). This is the standard event-loop
 *   interface (not skill-interpreted).
 * • Multiple delegate calls in one orchestrator turn are all fire-and-forget;
 *   results arrive as separate >> Delegation #N messages.
 * • Children OUTLIVE the tool call's signal/signal; killed only on session_shutdown.
 * • Footer shows only running delegations (live progress).
 * • Navigation: alt+0 (list overlay), alt+1..alt+9 (direct open in tmux window).
 *
 * PRESERVED from original (confirmed-working, repro exits 0):
 * • CLI arg construction: --mode json, --session <child>, --model <DEFAULT_MODEL>,
 *   --thinking off, -t <tools>, --no-skills, -p <goal>
 * • DEFAULT_MODEL, DEFAULT_TOOLS, getFinalText()
 * • Child-session creation via SessionManager.create(cwd, undefined, { parentSession })
 * • splitModel uses lastIndexOf("/")
 * • dbg gated behind MINMUX_DEBUG
 * • No empty catch blocks
 * • No postLinkChildSession
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  truncateToWidth,
  visibleWidth,
  SelectList,
  type SelectItem,
  type Component,
} from "@earendil-works/pi-tui";

// ─── Debug logging (env-gated; no-op by default) ────────────────────────
const DEBUG = !!process.env.MINMUX_DEBUG;
const DEBUG_LOG = "/tmp/minmux-debug.log";
function dbg(msg: string): void {
  if (!DEBUG) return;
  try {
    appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* swallow */
  }
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface Delegation {
  jobId: number;
  goal: string;
  model: string;
  tools: string[];
  cwd: string;
  childSessionFile: string;
  proc: ChildProcess | null;
  status: "running" | "done" | "failed" | "cancelled";
  result: string;
  stderr: string;
  errorMessage?: string;
  startedAt: number;
  finishedAt?: number;
  delivered: boolean; // set TRUE only after a successful sendUserMessage
}

/** Cached token stats for a child session (read from disk by interval, not in render) */
interface ChildStats {
  in: number;
  out: number;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";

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

const EXECUTOR_THINKING = "off";

// ─── Module-level state ─────────────────────────────────────────────────────

const delegations = new Map<number, Delegation>();
let counter = 0;
let parentSessionFile: string | null = null;
let _tui: { requestRender(): void } | null = null;
let _footerData: {
  getGitBranch(): string | null;
  onBranchChange(cb: () => void): () => void;
} | null = null;
let _ctx: ExtensionContext | null = null;

// Cached child token stats (refreshed by interval, NOT read in render)
const childStats = new Map<number, ChildStats>();
let childStatsInterval: ReturnType<typeof setInterval> | null = null;

// Cached footer stats (refreshed on turn_end/agent_settled, NOT every render)
let cachedStats = {
  dir: "",
  branch: "",
  modelId: "no-model",
  ctxTokens: 0,
  ctxWindow: 0,
  ctxPercent: 0,
  inToks: 0,
  outToks: 0,
};

// ─── Tmux inspection helper ─────────────────────────────────────────────────

function inspectInTmux(d: Delegation, ctx: ExtensionContext): boolean {
  if (!process.env.TMUX) {
    ctx.ui.notify("Run pi inside tmux to inspect delegations", "warning");
    return false;
  }
  if (d.status === "running") {
    ctx.ui.notify(`Delegation #${d.jobId} still running; wait for it to finish`, "info");
    return false;
  }
  if (!d.childSessionFile) {
    ctx.ui.notify(`Delegation #${d.jobId} has no session file`, "info");
    return false;
  }
  const label = `mx-${d.jobId}`;
  // Focus existing window if already open
  try {
    const r = spawnSync("tmux", ["select-window", "-t", label], { stdio: "ignore" });
    if (r.status === 0) return true;
  } catch (err: any) {
    dbg(`inspectInTmux select-window #${d.jobId}: ${err?.message ?? err}`);
  }
  // Open a new tmux window running pi on the child session
  try {
    const proc = spawn(
      "tmux",
      ["new-window", "-n", label, "-c", d.cwd, "pi", "--session", d.childSessionFile],
      { stdio: "ignore", detached: true },
    );
    proc.unref();
    return true;
  } catch (err: any) {
    dbg(`inspectInTmux new-window #${d.jobId}: ${err?.message ?? err}`);
    ctx.ui.notify(`Failed to open tmux window: ${err?.message ?? err}`, "error");
    return false;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function splitModel(model: string): { provider?: string; id: string } {
  const idx = model.lastIndexOf("/");
  if (idx === -1) return { id: model };
  return { provider: model.slice(0, idx), id: model.slice(idx + 1) };
}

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

function fmtTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(n);
}

function shortenPath(p: string): string {
  if (!p) return "";
  const home = process.env.HOME;
  let s = home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
  if (s.length > 20) s = ".../" + (s.split("/").pop() ?? "");
  return s;
}

function getRunningDelegations(): Delegation[] {
  return [...delegations.values()].filter((d) => d.status === "running");
}

function updateFooter(): void {
  if (!_tui) return;
  try {
    _tui.requestRender();
  } catch {
    /* swallow */
  }
}

function refreshStats(): void {
  if (!_ctx || !_footerData) return;
  try {
    const dir = shortenPath(_ctx.cwd);
    let branch = "";
    try {
      branch = _footerData.getGitBranch() || "";
    } catch {
      /* ignore */
    }
    let modelId = "no-model";
    let inToks = 0;
    let outToks = 0;
    let ctxWindow = 0;
    let ctxTokens = 0;
    let ctxPercent = 0;
    try {
      modelId = _ctx.model?.id ?? "no-model";
      ctxWindow = _ctx.model?.contextWindow ?? 0;
      // Use getContextUsage for context-level info
      const usage = _ctx.getContextUsage();
      if (usage) {
        ctxTokens = usage.tokens ?? 0;
        ctxWindow = usage.contextWindow;
        ctxPercent = usage.percent ?? 0;
      }
      for (const e of _ctx.sessionManager.getBranch()) {
        if (e.type === "message" && e.message?.role === "assistant") {
          const u = (e.message as any).usage;
          if (u) {
            inToks += u.input || 0;
            outToks += u.output || 0;
          }
        }
      }
    } catch {
      /* ignore */
    }
    cachedStats = { dir, branch, modelId, ctxTokens, ctxWindow, ctxPercent, inToks, outToks };
  } catch (err: any) {
    dbg(`refreshStats error: ${err?.message}`);
  }
}

/** Start the interval that refreshes child token stats from disk. */
function ensureChildStatsInterval(): void {
  if (childStatsInterval) return;
  childStatsInterval = setInterval(() => {
    const running = getRunningDelegations();
    if (running.length === 0) {
      // No running delegations — clear interval
      if (childStatsInterval) {
        clearInterval(childStatsInterval);
        childStatsInterval = null;
      }
      childStats.clear();
      return;
    }
    let changed = false;
    for (const d of running) {
      if (!d.childSessionFile) continue;
      try {
        const child = SessionManager.open(d.childSessionFile);
        let childIn = 0;
        let childOut = 0;
        for (const e of child.getEntries()) {
          if (e.type === "message" && e.message?.role === "assistant") {
            const u = (e.message as any).usage;
            if (u) {
              childIn += u.input || 0;
              childOut += u.output || 0;
            }
          }
        }
        const cached = childStats.get(d.jobId);
        if (!cached || cached.in !== childIn || cached.out !== childOut) {
          childStats.set(d.jobId, { in: childIn, out: childOut });
          changed = true;
        }
      } catch {
        // child session file may not exist yet; skip silently
      }
    }
    if (changed) {
      updateFooter();
    }
  }, 1000);
}

/** Stop child stats interval if it's running and no running delegations. */
function stopChildStatsIntervalIfEmpty(): void {
  if (!childStatsInterval) return;
  if (getRunningDelegations().length === 0) {
    clearInterval(childStatsInterval);
    childStatsInterval = null;
    childStats.clear();
  }
}

// ─── Result formatting ─────────────────────────────────────────────────────

function formatResult(d: Delegation): string {
  let s = `>> Delegation #${d.jobId} (${d.status}):\n${d.result}`;
  if (d.status === "failed") {
    if (d.stderr) s += `\nstderr: ${d.stderr.slice(0, 2000)}`;
    if (d.errorMessage) s += `\nerror: ${d.errorMessage}`;
  }
  if (!d.result && d.status === "cancelled") {
    s = `>> Delegation #${d.jobId} (cancelled)`;
  }
  return s;
}

// ─── Delivery — send pending results to orchestrator via sendUserMessage ──

function deliverPending(pi: ExtensionAPI): void {
  const pending = [...delegations.values()].filter(
    (d) =>
      (d.status === "done" || d.status === "failed" || d.status === "cancelled") &&
      !d.delivered,
  );
  if (pending.length === 0) return;
  for (const d of pending) {
    const text = formatResult(d);
    try {
      if (_ctx?.isIdle() === true) {
        pi.sendUserMessage(text);
      } else {
        pi.sendUserMessage(text, { deliverAs: "steer" });
      }
      d.delivered = true; // Only set after successful sendUserMessage
    } catch (e: any) {
      dbg(`deliverPending: sendUserMessage failed for #${d.jobId}: ${e?.message} — will retry on agent_settled`);
      // leave d.delivered = false so agent_settled retries
    }
  }
  updateFooter();
}

// ─── Build SelectItem[] for conversations overlay ───────────────────────

function buildConversationItems(): SelectItem[] {
  const items: SelectItem[] = [];
  // Main/parent session as first item
  if (parentSessionFile) {
    items.push({
      value: parentSessionFile,
      label: "main",
      description: "Parent orchestrator session",
    });
  }
  for (const d of delegations.values()) {
    const statusChar =
      d.status === "running"
        ? "*"
        : d.status === "done"
          ? "+"
          : d.status === "failed"
            ? "x"
            : "!";
    const modelId = splitModel(d.model).id;
    const goalSummary = d.goal.length > 30 ? d.goal.slice(0, 30) + "..." : d.goal;
    // Read child message count (best-effort)
    let msgCount = "?";
    try {
      const child = SessionManager.open(d.childSessionFile);
      const count = child.getEntries().length;
      msgCount = String(count);
    } catch {
      /* best-effort */
    }
    const label = `#${d.jobId} [${statusChar} ${d.status}] ${modelId}  ${goalSummary}`;
    const description = `Delegation #${d.jobId} -- ${d.status} -- ${modelId} -- ${msgCount} msgs`;
    items.push({
      value: d.childSessionFile,
      label,
      description,
    });
  }
  return items;
}

// ─── Background child spawner (fire-and-forget, no Promise returned) ──────

function spawnChild(d: Delegation, pi: ExtensionAPI): void {
  const { provider, id } = splitModel(d.model);

  const cliArgs = [
    "--mode", "json",
    "-p",
    "--session", d.childSessionFile,
    "--model", id,
    "--thinking", EXECUTOR_THINKING,
    "-t", d.tools.join(","),
    "--no-skills",
  ];
  if (provider) cliArgs.push("--provider", provider);
  cliArgs.push(d.goal);

  const proc = spawn("pi", cliArgs, {
    cwd: d.cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  d.proc = proc;
  d.status = "running";

  // Start child stats polling when first delegation starts running
  ensureChildStatsInterval();
  updateFooter();

  const messages: Array<Record<string, any>> = [];
  let stderr = "";
  let buffer = "";

  const processLine = (line: string) => {
    if (!line.trim()) return;
    let evt: Record<string, any>;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }
    if (evt.type === "message_end" && evt.message) {
      messages.push(evt.message);
    }
  };

  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const l of lines) processLine(l);
  });

  proc.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
  });

  proc.on("close", (code, sig) => {
    try {
      d.proc = null;
      if (buffer.trim()) processLine(buffer);
      d.result = getFinalText(messages) || (stderr ? "(no output)" : "");
      d.stderr = stderr;
      d.finishedAt = Date.now();

      if (sig === "SIGTERM" || sig === "SIGKILL") {
        d.status = "cancelled";
      } else if (code === 0) {
        d.status = "done";
      } else {
        d.status = "failed";
      }

      if (code !== 0 && code !== null) {
        d.errorMessage = sig
          ? `killed by signal ${sig}`
          : `exit code ${code}`;
      }

      // Persist final state (best-effort, NOT in hot loop of render)
      try {
        pi.appendEntry("minmux-delegation", {
          jobId: d.jobId,
          status: d.status,
          goal: d.goal,
          model: d.model,
          tools: d.tools,
          cwd: d.cwd,
          childSessionFile: d.childSessionFile,
          parentSessionFile,
          result: d.result,
          stderr: d.stderr.slice(0, 2000),
          startedAt: d.startedAt,
          finishedAt: d.finishedAt,
          errorMessage: d.errorMessage,
        });
      } catch (e: any) {
        dbg(`appendEntry failed: ${e?.message}`);
      }

      stopChildStatsIntervalIfEmpty();
      d.delivered = false;
      deliverPending(pi);
      updateFooter();
    } catch (err: any) {
      dbg(`close handler error #${d.jobId}: ${err?.message}`);
    }
  });

  proc.on("error", (err) => {
    try {
      d.proc = null;
      d.status = "failed";
      d.finishedAt = Date.now();
      d.errorMessage = err.message;
      d.stderr = `spawn error: ${err.message}`;

      try {
        pi.appendEntry("minmux-delegation", {
          jobId: d.jobId,
          status: "failed",
          goal: d.goal,
          model: d.model,
          tools: d.tools,
          cwd: d.cwd,
          childSessionFile: d.childSessionFile,
          parentSessionFile,
          result: "",
          stderr: d.stderr.slice(0, 2000),
          startedAt: d.startedAt,
          finishedAt: d.finishedAt,
          errorMessage: d.errorMessage,
        });
      } catch (e: any) {
        dbg(`appendEntry (error handler) failed: ${e?.message}`);
      }

      stopChildStatsIntervalIfEmpty();
      d.delivered = false;
      deliverPending(pi);
      updateFooter();
    } catch (e: any) {
      dbg(`proc error handler error: ${e?.message}`);
    }
  });
}

// ─── SelectList theme helpers ─────────────────────────────────────────────

function makeSelectListTheme(theme: Theme) {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("dim", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    noMatch: (text: string) => theme.fg("warning", text),
  };
}

// ─── Export ──────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // ── Session reconstruction + footer setup ────────────────────────────

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    parentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
    _ctx = ctx;

    // Reconstruct delegations map from persisted custom entries
    delegations.clear();
    childStats.clear();
    let maxJobId = 0;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "minmux-delegation") {
        const d = entry.data as Record<string, unknown> | undefined;
        if (!d) continue;
        const jobId = (d.jobId as number) ?? 0;
        if (jobId > maxJobId) maxJobId = jobId;

        const finishedAt = d.finishedAt as number | undefined;
        const storedStatus = (d.status as string) ?? "failed";

        // If stored as "running" with no finishedAt, it can't survive a restart
        let status: Delegation["status"] = "failed";
        let errorMessage: string | undefined;
        if (storedStatus === "running" && !finishedAt) {
          status = "failed";
          errorMessage = "interrupted by restart";
        } else if (finishedAt) {
          if (storedStatus === "done") status = "done";
          else if (storedStatus === "failed") status = "failed";
          else if (storedStatus === "cancelled") status = "cancelled";
          errorMessage = (d.errorMessage as string) ?? undefined;
        } else {
          // Not "running" but also no finishedAt — treat as failed/interrupted
          status = "failed";
          errorMessage = "interrupted by restart";
        }

        delegations.set(jobId, {
          jobId,
          goal: (d.goal as string) ?? "",
          model: (d.model as string) ?? DEFAULT_MODEL,
          tools: (d.tools as string[]) ?? DEFAULT_TOOLS,
          cwd: (d.cwd as string) ?? ctx.cwd,
          childSessionFile: (d.childSessionFile as string) ?? "",
          proc: null,
          status,
          result: (d.result as string) ?? "",
          stderr: (d.stderr as string) ?? "",
          errorMessage,
          startedAt: (d.startedAt as number) ?? 0,
          finishedAt: finishedAt ?? undefined,
          delivered: true, // Past delegations are not re-delivered
        });
      }
    }
    counter = maxJobId;

    // Install custom footer
    ctx.ui.setFooter((tui, theme, footerData) => {
      _tui = tui;
      _footerData = footerData;

      // Initial stats refresh
      refreshStats();

      // Recompute stats on branch change
      const unsubBranch = footerData.onBranchChange(() => {
        refreshStats();
        tui.requestRender();
      });

      return {
        dispose: () => {
          unsubBranch();
          _tui = null;
          _footerData = null;
        },
        invalidate() {},
        render(width: number): string[] {
          const lines: string[] = [];
          const runningDel = getRunningDelegations();

          // --- Line 1: main session stats (always shown) ---
          const branchPart = cachedStats.branch
            ? theme.fg("accent", cachedStats.branch) + " "
            : "";
          let ctxInfo = "";
          if (cachedStats.ctxWindow > 0) {
            ctxInfo = `ctx:${fmtTokens(cachedStats.ctxTokens)}/${fmtTokens(cachedStats.ctxWindow)}`;
            if (cachedStats.ctxPercent > 0) {
              ctxInfo += ` ${cachedStats.ctxPercent}%`;
            }
          }
          const line1 = theme.fg(
            "dim",
            `${cachedStats.dir} ${theme.fg("text", "|")} ${branchPart}${cachedStats.modelId} ${theme.fg("text", "|")} ${ctxInfo} ${theme.fg("text", "|")} in:${fmtTokens(cachedStats.inToks)} out:${fmtTokens(cachedStats.outToks)}`,
          );
          lines.push(truncateToWidth(line1, width));

          // --- Lines 2+: running delegation lines ---
          for (const d of runningDel) {
            const modelId = splitModel(d.model).id;
            const cs = childStats.get(d.jobId);
            const childIn = cs?.in ?? 0;
            const childOut = cs?.out ?? 0;
            const goalSummary = d.goal.length > 30 ? d.goal.slice(0, 30) + "..." : d.goal;
            const line = theme.fg(
              "dim",
              `  #${d.jobId} ${modelId} in:${fmtTokens(childIn)} out:${fmtTokens(childOut)} [alt+${d.jobId}] ${goalSummary}`,
            );
            lines.push(truncateToWidth(line, width));
          }

          return lines;
        },
      };
    });

    // Post-setup: ensure stats are fresh (footer factory already called refreshStats,
    // but may race with session setup)
    refreshStats();
    updateFooter();
  });

  // ── turn_end — refresh stats only ────────────────────────────────────
  pi.on("turn_end", async () => {
    refreshStats();
    updateFooter();
  });

  // ── agent_settled — retry undelivered + refresh stats ────────────────
  pi.on("agent_settled", async () => {
    try {
      deliverPending(pi);
    } catch (e: any) {
      dbg(`agent_settled deliverPending: ${e?.message}`);
    }
    refreshStats();
    updateFooter();
  });

  // ── session_shutdown — SIGTERM all running children ──────────────────
  pi.on("session_shutdown", async () => {
    if (childStatsInterval) {
      clearInterval(childStatsInterval);
      childStatsInterval = null;
    }
    childStats.clear();
    for (const d of delegations.values()) {
      if (d.proc && !d.proc.killed) {
        try {
          d.proc.kill("SIGTERM");
        } catch (err: any) {
          dbg(`shutdown kill #${d.jobId}: ${err?.message}`);
        }
      }
    }
    _tui = null;
    _footerData = null;
    _ctx = null;
  });

  // ── ASYNC delegate tool (fire-and-forget, auto-delivery via sendUserMessage) ─

  pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description: [
      "Delegate a single, specific, self-contained goal to a cheap executor sub-agent (default: DeepSeek V4 Flash).",
      "The executor runs in a fresh child session linked to this session — no parent context leaks in.",
      "This tool returns IMMEDIATELY with a job id; the executor runs in the background. Its result arrives AUTOMATICALLY as a >> Delegation #N message when it finishes — you do NOT need to wait or prompt.",
      "Issue multiple delegate calls in one turn for parallelism.",
    ].join(" "),
    promptSnippet:
      "Delegate a goal to a background executor; result auto-arrives when done; no waiting needed",
    promptGuidelines: [
      "Use delegate for concrete execution work (web searches, file edits, system queries, summaries).",
      "delegate returns IMMEDIATELY. The result arrives AUTOMATICALLY as a `>> Delegation #N (status):` message when the executor finishes — you do NOT need to wait, poll, or prompt. Pi will wake you when results arrive.",
      "You MAY issue multiple delegate calls in one turn for parallelism. Their results arrive as separate >> messages; synthesize them when they come.",
      "Give delegate one specific, self-contained goal per call — the executor cannot see this conversation.",
      "If a result is insufficient, delegate a refined follow-up goal.",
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
        Type.String({
          description: "Working directory for the executor (default: current cwd).",
        }),
      ),
    }),

    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ) {
      const goal = params.goal?.trim();
      if (!goal) {
        return {
          content: [{ type: "text", text: "Error: `goal` is required." }],
          details: { error: "missing_goal" },
          isError: true,
        };
      }

      const model = params.model?.trim() || DEFAULT_MODEL;
      const tools =
        params.tools && params.tools.length > 0
          ? params.tools
          : DEFAULT_TOOLS;
      const cwd = params.cwd || ctx.cwd;

      // Create child session (fast — in-memory + mkdirSync, ~1ms)
      let childSessionFile: string;
      try {
        const child = SessionManager.create(
          cwd,
          undefined,
          parentSessionFile
            ? { parentSession: parentSessionFile }
            : undefined,
        );
        childSessionFile = child.getSessionFile()!;
        if (!childSessionFile)
          throw new Error("child session file was not created");
      } catch (err: any) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to create child session: ${err?.message ?? err}`,
            },
          ],
          details: { error: "child_session_create_failed" },
          isError: true,
        };
      }

      // Allocate job ID
      counter++;
      const jobId = counter;

      // Build delegation
      const d: Delegation = {
        jobId,
        goal,
        model,
        tools,
        cwd,
        childSessionFile,
        proc: null,
        status: "running",
        result: "",
        stderr: "",
        startedAt: Date.now(),
        delivered: false,
      };
      delegations.set(jobId, d);

      // Persist initial entry
      try {
        pi.appendEntry("minmux-delegation", {
          jobId,
          status: "running",
          goal,
          model,
          tools,
          cwd,
          childSessionFile,
          parentSessionFile,
          startedAt: d.startedAt,
        });
      } catch (e: any) {
        dbg(`appendEntry initial failed: ${e?.message}`);
      }

      updateFooter();

      // Fire-and-forget — do NOT await
      spawnChild(d, pi);

      const truncated =
        goal.length > 60 ? goal.slice(0, 60) + "..." : goal;
      return {
        content: [
          {
            type: "text",
            text: `Delegation #${jobId} dispatched in background (goal: "${truncated}"). It runs in the background; its result will arrive AUTOMATICALLY when it finishes — you do NOT need to wait or prompt. You may dispatch more now or end your turn.`,
          },
        ],
        details: {
          jobId,
          childSessionFile,
          status: "running",
          model,
          tools,
          goal,
        },
      };
    },
  });

  // ── Entry renderer for delegation history ───────────────────────────

  pi.registerEntryRenderer("minmux-delegation", (entry, _options, theme): Component => {
    const data = entry.data as Record<string, unknown> | undefined;
    const jobId = (data?.jobId as number) ?? 0;
    const status = (data?.status as string) ?? "?";
    const goal = (data?.goal as string) ?? "";
    const goalSummary = goal.length > 40 ? goal.slice(0, 40) + "..." : goal;

    const line = `>> Delegation #${jobId} (${status}) -- ${goalSummary}`;

    return {
      render(_width: number): string[] {
        return [theme.fg("dim", line)];
      },
      invalidate(): void {
        /* no-op */
      },
    };
  });

  // ── Keyboard shortcuts for tmux-based navigation ──────────────────────
  // alt+1..alt+9 open delegation N in a new tmux window
  // alt+0 opens a selectable list overlay

  const altDigits: Array<"alt+1" | "alt+2" | "alt+3" | "alt+4" | "alt+5" | "alt+6" | "alt+7" | "alt+8" | "alt+9"> = [
    "alt+1", "alt+2", "alt+3", "alt+4", "alt+5", "alt+6", "alt+7", "alt+8", "alt+9",
  ];
  for (let i = 0; i < altDigits.length; i++) {
    const key = altDigits[i]!;
    const jobId = i + 1;
    pi.registerShortcut(key, {
      description: `Open delegation #${jobId} in a new tmux window`,
      handler: async (ctx: ExtensionContext) => {
        const d = delegations.get(jobId);
        if (!d) {
          ctx.ui.notify(`No delegation #${jobId}`, "info");
          return;
        }
        inspectInTmux(d, ctx);
      },
    });
  }

  // alt+0 opens a selectable list overlay of all delegations
  pi.registerShortcut("alt+0", {
    description: "List all delegations and open one in tmux",
    handler: async (ctx: ExtensionContext) => {
      const chosen = await ctx.ui.custom<string | null>(
        (_tui, theme, _keybindings, done) => {
          const items = buildConversationItems();
          const selectList = new SelectList(items, 15, makeSelectListTheme(theme));
          selectList.onSelect = (item: SelectItem) => {
            done(item.value);
          };
          selectList.onCancel = () => {
            done(null);
          };
          return {
            render(width: number): string[] {
              const header = theme.fg("accent", " Delegations ");
              const border = theme.fg("border", "-");
              const innerW = Math.max(1, width - 2);
              const side = Math.floor(Math.max(0, innerW - visibleWidth(header)) / 2);
              const topBorder = border.repeat(side);
              const topBorder2 = border.repeat(Math.max(0, innerW - visibleWidth(header) - side));
              const result = [topBorder + header + topBorder2];
              for (const line of selectList.render(innerW)) {
                result.push(" " + line);
              }
              result.push(theme.fg("dim", " up/down move * enter/right open in tmux * left/esc cancel"));
              return result;
            },
            invalidate(): void {
              /* no-op */
            },
            handleInput(data: string): void {
              selectList.handleInput(data);
            },
          };
        },
        { overlay: true, overlayOptions: { anchor: "center", width: 72, maxHeight: 22 } },
      );
      if (!chosen) return;
      if (parentSessionFile && chosen === parentSessionFile) {
        ctx.ui.notify("Main session is already open", "info");
        return;
      }
      for (const d of delegations.values()) {
        if (d.childSessionFile === chosen) {
          inspectInTmux(d, ctx);
          return;
        }
      }
      ctx.ui.notify("That session is no longer available", "info");
    },
  });
}