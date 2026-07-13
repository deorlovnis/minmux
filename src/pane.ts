/**
 * In-place tmux split-pane inspection.
 *
 * Goal: when the user presses shift+1..9 / shift+0 to inspect a delegation,
 * open it as a RIGHT-HAND pane of the CURRENT tmux window — the main pi
 * session stays visible on the left, the inspection (live tail or interactive
 * `pi --session`) runs on the right. When the inspection command exits
 * (Ctrl+C on the live tail, `/exit` on interactive pi), tmux closes that pane
 * and the main pane resizes back to full width automatically. One window,
 * one tab — no new tmux sessions to attach from another terminal.
 *
 * Requires pi to be running inside tmux. When pi is NOT inside tmux there is
 * no current window to split, so callers fall back to a detached session.
 *
 * @module
 */

import { spawnSync } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dbg } from "./util";

/** Width (percentage of the window) given to the new inspection pane. */
const INSPECT_PANE_PCT = 40;

/** jobId -> tmux pane id ("%N") for a currently-open inspection pane. */
const paneByJob = new Map<number, string>();

/**
 * Return true if a tmux pane id still exists.
 *
 * @param paneId - tmux pane target (e.g. "%5")
 */
function paneAlive(paneId: string): boolean {
  const r = spawnSync(
    "tmux",
    ["display-message", "-p", "-t", paneId, "#{pane_id}"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  return r.status === 0;
}

/**
 * Open (or focus) a right-hand inspection pane in the current tmux window.
 *
 * - If an inspection pane for this `jobId` already exists and is alive, it is
 *   focused (no new split created).
 * - Otherwise the target pane (or active pane when no target is given) is
 *   split horizontally: the target keeps the left ~60%, the new pane takes
 *   the right ~40% and becomes active.
 * - The new pane runs `command` via tmux's default shell. When that command
 *   exits, tmux closes the pane (default `remain-on-exit off`) and the
 *   remaining panes resize to fill the window — so the main pi pane returns
 *   to full width.
 *
 * @param jobId - Delegation id (keys pane reuse)
 * @param cwd - Working directory for the new pane
 * @param command - Shell command string to run in the pane (tmux passes it to its default shell as-is)
 * @param ctx - Extension context for notifications
 * @param targetPaneId - Optional tmux pane id (e.g. "%8") to split; defaults to the active pane
 * @returns true if a pane was opened or focused; false on failure
 */
export function openInspectionPane(
  jobId: number,
  cwd: string,
  command: string,
  ctx: ExtensionContext,
  targetPaneId?: string,
): boolean {
  // Reuse / focus an existing pane for this delegation if it is still alive.
  const existing = paneByJob.get(jobId);
  if (existing) {
    if (paneAlive(existing)) {
      try {
        spawnSync("tmux", ["select-pane", "-t", existing], { stdio: "ignore" });
        return true;
      } catch (err: any) {
        dbg(`openInspectionPane select-pane #${jobId}: ${err?.message ?? err}`);
      }
    }
    paneByJob.delete(jobId);
  }

  // Split the target pane horizontally; the new pane is on the right and
  // becomes active. `-P -F '#{pane_id}'` prints the new pane's id so we can
  // reuse/focus it later. tmux runs `command` via its default shell, so the
  // command string may contain pipes/quotes (e.g. the live-view pipeline).
  const splitArgs = [
    "split-window", "-h", "-p", String(INSPECT_PANE_PCT),
    "-c", cwd, "-P", "-F", "#{pane_id}",
  ];
  if (targetPaneId) {
    splitArgs.push("-t", targetPaneId);
  }
  splitArgs.push(command);

  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync("tmux", splitArgs, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (err: any) {
    dbg(`openInspectionPane split-window #${jobId}: ${err?.message ?? err}`);
    ctx.ui.notify(`Failed to create inspection pane: ${err?.message ?? err}`, "error");
    return false;
  }
  if (r.status !== 0) {
    const err = r.stderr?.toString().trim();
    dbg(`openInspectionPane split-window #${jobId}: exit ${r.status} ${err}`);
    ctx.ui.notify("Failed to create inspection pane (tmux split-window).", "error");
    return false;
  }
  const paneId = r.stdout?.toString().trim();
  if (paneId) paneByJob.set(jobId, paneId);
  return true;
}

/**
 * Forget the pane associated with a jobId (e.g. after the delegation is
 * cancelled). Best-effort; safe to call when no pane is tracked.
 *
 * @param jobId - Delegation id
 */
export function forgetInspectionPane(jobId: number): void {
  paneByJob.delete(jobId);
}