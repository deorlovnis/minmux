/**
 * Registration of the `delegate` tool and its entry renderer.
 *
 * @module
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type Component } from "@earendil-works/pi-tui";
import { DEFAULT_MODEL, DEFAULT_TOOLS } from "./constants";
import { dbg } from "./util";
import {
  setDelegation,
  incrementCounter,
  getParentSessionFile,
  requestRender,
} from "./state";
import { spawnChild } from "./child";
import type { Delegation } from "./types";

/**
 * Register the `delegate` tool and its minmux-delegation entry renderer.
 *
 * @param pi - ExtensionAPI instance
 */
export function registerDelegateTool(pi: ExtensionAPI): void {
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
}