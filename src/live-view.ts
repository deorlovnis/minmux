/**
 * Read-only live inspection of a RUNNING delegation.
 *
 * Why this exists: a delegation child session file is written to by the
 * background executor (`pi --mode json -p --session <file>`). Spawning a
 * second interactive `pi --session <file>` against the SAME file while the
 * child is still running would put two writers on the same JSONL — pi does
 * NOT lock the session file (it uses appendFileSync / writeFileSync), so the
 * file gets corrupted and the running delegation can break.
 *
 * Mid-flight inspection must therefore be READ-ONLY. This module opens a
 * tmux window that pipes `tail -F <session.jsonl>` into a read-only pretty
 * printer (`live-view.mjs`). The viewer only reads stdin; it never touches
 * the session file, so it is always safe to run against a live child.
 *
 * Finished delegations still open an interactive `pi --session <file>`
 * (handled in navigation.ts) since the child is no longer writing.
 *
 * @module
 */

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Delegation } from "./types";
import { dbg } from "./util";

/** Absolute path to the read-only pretty-printer (sibling .mjs on disk). */
const VIEWER_PATH = fileURLToPath(new URL("./live-view.mjs", import.meta.url));

/** Number of trailing session lines to show before entering follow mode. */
const TAIL_LINES = 300;

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Build the read-only live-tail shell command for a session file. */
export function liveViewCommand(sessionFile: string): string {
  return `tail -n ${TAIL_LINES} -F ${shellQuote(sessionFile)} | node ${shellQuote(VIEWER_PATH)}`;
}

/**
 * Open a read-only live view of a running delegation in a tmux window.
 * Reuses an existing `mx-<jobId>-live` window if present.
 *
 * @param d - The (running) delegation to inspect
 * @param ctx - Extension context for notifications
 * @returns true if the window was opened/focused; false otherwise
 */
export function openLiveView(d: Delegation, ctx: ExtensionContext): boolean {
  if (!d.childSessionFile) {
    ctx.ui.notify(`Delegation #${d.jobId} has no session file`, "info");
    return false;
  }
  const label = `mx-${d.jobId}-live`;
  const cmd = liveViewCommand(d.childSessionFile);

  // Path A: pi is inside tmux -> open (or focus) a window in the current session
  if (process.env.TMUX) {
    try {
      const r = spawnSync("tmux", ["select-window", "-t", label], { stdio: "ignore" });
      if (r.status === 0) return true;
    } catch (err: any) {
      dbg(`liveView select-window #${d.jobId}: ${err?.message ?? err}`);
    }
    try {
      const proc = spawn(
        "tmux",
        ["new-window", "-n", label, "-c", d.cwd, "sh", "-c", cmd],
        { stdio: "ignore", detached: true },
      );
      proc.unref();
      ctx.ui.notify(`Live (read-only) view of delegation #${d.jobId} opened. Close the window to exit.`, "info");
      return true;
    } catch (err: any) {
      dbg(`liveView new-window #${d.jobId}: ${err?.message ?? err}`);
      ctx.ui.notify(`Failed to open live view: ${err?.message ?? err}`, "error");
      return false;
    }
  }

  // Path B: pi is NOT inside tmux -> create a detached tmux session
  try {
    const r = spawnSync(
      "tmux",
      ["new-session", "-d", "-s", label, "-n", label, "-c", d.cwd, "sh", "-c", cmd],
      { stdio: "ignore" },
    );
    if (r.status !== 0) {
      // maybe the session already exists from a prior open
      const h = spawnSync("tmux", ["has-session", "-t", label], { stdio: "ignore" });
      if (h.status !== 0) {
        ctx.ui.notify(
          "tmux not available. Install tmux, or run pi inside tmux (tmux new -s pi; pi).",
          "warning",
        );
        return false;
      }
    }
    ctx.ui.notify(
      `Live (read-only) view of #${d.jobId} in tmux session ${label}. Attach in another terminal: tmux attach -t ${label}`,
      "info",
    );
    return true;
  } catch (err: any) {
    dbg(`liveView new-session #${d.jobId}: ${err?.message ?? err}`);
    ctx.ui.notify(
      "tmux not available. Install tmux, or run pi inside tmux (tmux new -s pi; pi).",
      "warning",
    );
    return false;
  }
}