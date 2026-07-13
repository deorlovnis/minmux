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

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type Component,
} from "@earendil-works/pi-tui";

import type { Delegation } from "./types";
import { DEFAULT_MODEL, DEFAULT_TOOLS, EXECUTOR_THINKING } from "./constants";
import { dbg, splitModel, getFinalText } from "./util";
import { registerNavigation } from "./navigation";
import { spawnChild } from "./child";
import { deliverPending } from "./delivery";
import {
  getDelegation,
  setDelegation,
  clearDelegations,
  getAllDelegations,
  incrementCounter,
  getParentSessionFile,
  setParentSessionFile,
  getCtx,
  setCtx,
  setCounter,
  setTui,
  setFooterData,
  clearChildStats,
  getChildStatsInterval,
  setChildStatsInterval,
  refreshStats,
  requestRender,
} from "./state";
import { createFooter } from "./footer";

// ─── Export ──────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // ── Session reconstruction + footer setup ────────────────────────────

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    setParentSessionFile(ctx.sessionManager.getSessionFile() ?? null);
    setCtx(ctx);

    // Reconstruct delegations map from persisted custom entries
    clearDelegations();
    clearChildStats();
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

        setDelegation(jobId, {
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
    setCounter(maxJobId);

    // Install custom footer
    ctx.ui.setFooter(createFooter());

    // Post-setup: ensure stats are fresh (footer factory already called refreshStats,
    // but may race with session setup)
    refreshStats();
    requestRender();
  });

  // ── turn_end — refresh stats only ────────────────────────────────────
  pi.on("turn_end", async () => {
    refreshStats();
    requestRender();
  });

  // ── agent_settled — retry undelivered + refresh stats ────────────────
  pi.on("agent_settled", async () => {
    try {
      deliverPending(pi);
    } catch (e: any) {
      dbg(`agent_settled deliverPending: ${e?.message}`);
    }
    refreshStats();
    requestRender();
  });

  // ── session_shutdown — SIGTERM all running children ──────────────────
  pi.on("session_shutdown", async () => {
    const si = getChildStatsInterval();
    if (si) {
      clearInterval(si);
      setChildStatsInterval(null);
    }
    clearChildStats();
    for (const d of getAllDelegations()) {
      if (d.proc && !d.proc.killed) {
        try {
          d.proc.kill("SIGTERM");
        } catch (err: any) {
          dbg(`shutdown kill #${d.jobId}: ${err?.message}`);
        }
      }
    }
    setTui(null);
    setFooterData(null);
    setCtx(null);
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
          getParentSessionFile()
            ? { parentSession: getParentSessionFile()! }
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
      const jobId = incrementCounter();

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
      setDelegation(jobId, d);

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
          parentSessionFile: getParentSessionFile(),
          startedAt: d.startedAt,
        });
      } catch (e: any) {
        dbg(`appendEntry initial failed: ${e?.message}`);
      }

      requestRender();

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

    registerNavigation(pi);

}