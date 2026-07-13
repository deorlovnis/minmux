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
 * Requires pi to be running INSIDE tmux (the `$TMUX` env var is set). When pi
 * is not inside tmux there is no current window to split, so callers fall back
 * to a detached session.
 *
 * IMPORTANT — why we gate on `$TMUX` and NOT on `tmux display-message`:
 * `tmux display-message -p '#{pane_id}'` (with no target) returns the active
 * pane of the MOST-RECENTLY-USED tmux *client*, even when the calling process
 * is NOT itself inside tmux (e.g. pi running in a plain VSCode terminal while
 * a separate tmux server happens to be running). That false-positive caused
 * the extension to shred an unrelated tmux session with cascading splits.
 * `$TMUX` is set by tmux in the environment of every process started inside a
 * tmux pane, so it is the authoritative "is THIS process inside tmux?" check.
 *
 * Anti-cascade design: there is a SINGLE inspection pane (not one per job).
 * Repeated presses reuse it via `tmux respawn-pane -k` (swap the command in
 * place) instead of creating a new split. The pane is always created by
 * splitting the MAIN pane (captured at session_start), never the active pane,
 * so inspection panes are siblings of the main pane rather than nested.
 *
 * @module
 */

import { spawn, spawnSync } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dbg, shellQuote } from "./util";
import { getMainPaneId } from "./state";

/** Width (percentage of the window) given to a new inspection pane. */
const INSPECT_PANE_PCT = 40;

/** The single inspection pane id ("%N"), reused across delegations. */
let _inspectPaneId: string | null = null;

/**
 * Authoritative check: is THIS process running inside a tmux pane?
 * `$TMUX` is set by tmux for every process started inside a pane.
 */
export function isInsideTmux(): boolean {
  return !!process.env.TMUX;
}

/**
 * Return the pane id of the current (this) pane, but ONLY when actually
 * inside tmux. Returns null when not inside tmux (do NOT use this as an
 * inside-tmux probe — use {@link isInsideTmux}).
 *
 * @returns The current tmux pane id (e.g. "%8"), or null if not in tmux / lookup failed
 */
export function currentTmuxPaneId(): string | null {
  if (!process.env.TMUX) return null;
  try {
    const r = spawnSync(
      "tmux",
      ["display-message", "-p", "#{pane_id}"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    if (r.status === 0) return r.stdout?.toString().trim() || null;
  } catch (err: any) {
    dbg(`currentTmuxPaneId: ${err?.message ?? err}`);
  }
  return null;
}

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
 * Open (or reuse) the single right-hand inspection pane in the current tmux
 * window and run `command` in it.
 *
 * - If the inspection pane already exists and is alive, its command is
 *   replaced in place via `tmux respawn-pane -k` (NO new split — this is what
 *   prevents the cascading-split bug).
 * - Otherwise the MAIN pane (captured at session_start, falling back to the
 *   current pane) is split horizontally: main keeps the left ~60%, the new
 *   pane takes the right ~40% and becomes active.
 * - The pane runs `command` via tmux's default shell. When that command exits,
 *   tmux closes the pane (default `remain-on-exit off`) and the remaining
 *   panes resize to fill the window — so the main pi pane returns to full width.
 *
 * @param cwd - Working directory for the pane
 * @param command - Shell command string to run (tmux passes it to its default shell as-is)
 * @param ctx - Extension context for notifications
 * @returns true if a pane was opened/reused; false if not inside tmux or on failure
 */
export function openInspectionPane(
  cwd: string,
  command: string,
  ctx: ExtensionContext,
): boolean {
  // Resolve the MAIN pane to split: prefer the id captured at session_start,
  // fall back to the current pane. Never split "whatever is active" — that
  // cascades into nested slivers.
  const mainPane = getMainPaneId() ?? currentTmuxPaneId();
  if (!mainPane) {
    // Not inside tmux (or lookup failed) — caller will fall back to detached.
    return false;
  }

  // Reuse the single inspection pane: swap its command in place.
  if (_inspectPaneId && paneAlive(_inspectPaneId)) {
    let r: ReturnType<typeof spawnSync>;
    try {
      r = spawnSync(
        "tmux",
        ["respawn-pane", "-k", "-t", _inspectPaneId, "-c", cwd, command],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err: any) {
      dbg(`openInspectionPane respawn-pane: ${err?.message ?? err}`);
      r = { status: 1, stderr: Buffer.from(String(err?.message ?? err)) } as any;
    }
    if (r.status === 0) {
      try {
        spawnSync("tmux", ["select-pane", "-t", _inspectPaneId], { stdio: "ignore" });
      } catch {
        /* non-fatal */
      }
      return true;
    }
    dbg(`openInspectionPane respawn-pane exit ${r.status}: ${r.stderr?.toString().trim()}`);
    // fall through to create a fresh split
  }
  _inspectPaneId = null;

  // Create a new right-hand split of the MAIN pane. `-P -F '#{pane_id}'`
  // prints the new pane's id so we can reuse it later. tmux runs `command`
  // via its default shell, so the command string may contain pipes/quotes.
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync(
      "tmux",
      [
        "split-window", "-h", "-p", String(INSPECT_PANE_PCT),
        "-t", mainPane, "-c", cwd, "-P", "-F", "#{pane_id}",
        command,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err: any) {
    dbg(`openInspectionPane split-window: ${err?.message ?? err}`);
    ctx.ui.notify(`Failed to create inspection pane: ${err?.message ?? err}`, "error");
    return false;
  }
  if (r.status !== 0) {
    const err = r.stderr?.toString().trim();
    dbg(`openInspectionPane split-window exit ${r.status}: ${err}`);
    ctx.ui.notify("Failed to create inspection pane (tmux split-window).", "error");
    return false;
  }
  const paneId = r.stdout?.toString().trim();
  if (paneId) _inspectPaneId = paneId;
  return true;
}

// ─── New terminal window fallback (when pi is NOT inside tmux) ───────────────

/**
 * Terminal emulators that can be spawned as a new visible window. Each entry
 * maps to the argv prefix used to run `sh -c <command>` in a fresh window.
 * Used when pi is NOT inside tmux (e.g. running in a plain VSCode terminal)
 * so the user still gets a visible second window for inspection.
 */
const TERMINAL_EMULATORS: Array<{ bin: string; args: string[] }> = [
  { bin: "gnome-terminal", args: ["--"] },
  { bin: "xfce4-terminal", args: ["-x"] },
  { bin: "konsole", args: ["-e"] },
  { bin: "xterm", args: ["-e"] },
];

/**
 * Return the first available terminal-emulator binary, or null if none.
 */
function findTerminalEmulator(): { bin: string; args: string[] } | null {
  for (const e of TERMINAL_EMULATORS) {
    const r = spawnSync("sh", ["-c", `command -v ${e.bin} >/dev/null 2>&1`], { stdio: "ignore" });
    if (r.status === 0) return e;
  }
  return null;
}

/**
 * Open the inspection command in a NEW visible terminal window (when pi is not
 * inside tmux and therefore cannot split the current window in place). The
 * window runs the command; when it exits (Ctrl+C on the live tail, /exit on
 * interactive pi) the window closes.
 *
 * @param cwd - Working directory for the new window
 * @param command - Shell command string to run
 * @param title - Window title
 * @returns true if a window was spawned; false if no terminal emulator found
 */
export function openInspectionWindow(
  cwd: string,
  command: string,
  title: string,
): boolean {
  const term = findTerminalEmulator();
  if (!term) return false;
  // Run in the delegation cwd, then the inspection command. The shell exits
  // when the command exits, closing the window.
  const fullCmd = `cd ${shellQuote(cwd)} && ${command}`;
  const argv = [...term.args, "sh", "-c", fullCmd];
  // gnome-terminal accepts --title=...; harmless to pass to others? Only add
  // for gnome-terminal to avoid arg errors on other emulators.
  if (term.bin === "gnome-terminal") {
    argv.unshift(`--title=${title}`);
  }
  try {
    const child = spawn(term.bin, argv, { stdio: "ignore", detached: true });
    child.unref();
    return true;
  } catch (err: any) {
    dbg(`openInspectionWindow spawn ${term.bin}: ${err?.message ?? err}`);
    return false;
  }
}