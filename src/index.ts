/**
 * pi-minmux — minimal orchestrator/executor multiplexing for Pi.
 *
 * Entry point — thin wiring only. All logic lives in focused modules.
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
 * • Navigation: shift+0 (list overlay), shift+1..shift+9 (direct open in tmux window).
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { dbg } from "./util";
import {
  setParentSessionFile,
  setCtx,
  getChildStatsInterval,
  setChildStatsInterval,
  clearChildStats,
  getAllDelegations,
  setTui,
  setFooterData,
  refreshStats,
  requestRender,
  setMainPaneId,
} from "./state";
import { createFooter } from "./footer";
import { registerNavigation } from "./navigation";
import { registerDelegateTool } from "./delegate-tool";
import { reconstructDelegations } from "./reconstruct";
import { deliverPending } from "./delivery";
import { currentTmuxPaneId } from "./pane";

export default function (pi: ExtensionAPI) {
  // ── Session reconstruction + footer setup ────────────────────────────

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    setParentSessionFile(ctx.sessionManager.getSessionFile() ?? null);
    setCtx(ctx);

    // Capture the main pi pane id (when running inside tmux) so later
    // inspection splits always target THIS pane rather than the active one.
    setMainPaneId(currentTmuxPaneId());

    // Reconstruct delegations from persisted entries
    reconstructDelegations(ctx);

    // Install custom footer
    ctx.ui.setFooter(createFooter());

    // Post-setup: ensure stats are fresh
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

  // ── Register delegate tool + entry renderer ──────────────────────────
  registerDelegateTool(pi);

  // ── Register navigation shortcuts ────────────────────────────────────
  registerNavigation(pi);
}