/**
 * Tmux-based navigation for pi-minmux delegations.
 *
 * Provides:
 * - inspectInTmux: open a delegation child session in a new tmux window
 * - buildConversationItems: build SelectItem[] for the overlay
 * - makeSelectListTheme: theme for the SelectList
 * - registerNavigation: registers shift+1..shift+9 and shift+0 shortcuts
 *
 * @module
 */

import { spawnSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  visibleWidth,
  SelectList,
  type SelectItem,
  type Component,
} from "@earendil-works/pi-tui";
import type { Delegation } from "./types";
import { dbg, shellQuote, splitModel } from "./util";
import {
  getAllDelegations,
  getParentSessionFile,
} from "./state";
import { liveViewCommand } from "./live-view";
import { openInspectionPane } from "./pane";

// ─── Tmux detection probe ──────────────────────────────────────────────────

/**
 * Robustly detect whether we are inside a tmux session and return the current
 * pane id (e.g. "%8"). Uses `tmux display-message -p '#{pane_id}'` as the
 * source of truth; does NOT rely on `process.env.TMUX` which may be unset
 * even when running inside tmux (e.g. when the process was launched via
 * `env -u TMUX` or inherits from a shell that stripped it).
 *
 * @returns The tmux pane id if inside tmux; `null` otherwise
 */
function probeTmuxPane(): string | null {
  // Fast path: if TMUX is set, we're definitely inside tmux.
  // This avoids spawning a child process in the common case.
  if (process.env.TMUX) {
    const r = spawnSync("tmux", ["display-message", "-p", "#{pane_id}"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.status === 0) {
      const id = r.stdout?.toString().trim();
      if (id) return id;
    }
    return null;
  }

  // Slow path: TMUX is unset, but we might still be inside tmux.
  // Probe with tmux display-message — if it exits 0 and returns a non-empty
  // pane id, we are inside tmux and that is the pane to split.
  const r = spawnSync("tmux", ["display-message", "-p", "#{pane_id}"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.status !== 0) return null;
  const id = r.stdout?.toString().trim();
  return id || null;
}

// ─── Tmux inspection helper ─────────────────────────────────────────────────

/**
 * Open a delegation's child session in a RIGHT-HAND pane of the current tmux
 * window (in-place split). The main pi session stays on the left; the
 * inspection pane runs on the right. Closing the inspection command returns
 * the main pane to full width.
 *
 * - running delegation -> read-only live tail (the child is still writing the
 *   session file; a second interactive pi would corrupt it since pi does not
 *   lock the file). Safe to inspect mid-flight.
 * - finished delegation -> interactive `pi --session` resume.
 *
 * Requires pi to be inside tmux. Falls back to a detached tmux session when
 * pi is not inside tmux (no current window to split).
 *
 * @param d - The delegation to inspect
 * @param ctx - Extension context for notifications
 * @returns true if a pane/session was opened or focused; false otherwise
 */
function inspectInTmux(d: Delegation, ctx: ExtensionContext): boolean {
  if (!d.childSessionFile) {
    ctx.ui.notify(`Delegation #${d.jobId} has no session file`, "info");
    return false;
  }
  // Build the command to run in the inspection pane.
  const cmd = d.status === "running"
    ? liveViewCommand(d.childSessionFile)
    : `pi --session ${shellQuote(d.childSessionFile)}`;

  // Path A: probe whether we are inside tmux. If so, split the current window
  // left (main) / right (inspection), targeting pi's own pane.
  const paneId = probeTmuxPane();
  if (paneId) {
    const ok = openInspectionPane(d.jobId, d.cwd, cmd, ctx, paneId);
    if (ok && d.status === "running") {
      ctx.ui.notify(
        `Inspecting #${d.jobId} live (read-only) in the right pane. Ctrl+C there to close & restore full width.`,
        "info",
      );
    }
    return ok;
  }

  // Path B: not inside tmux -> no current window to split; fall back to
  // a detached tmux session the user attaches from another terminal.
  return openDetached(d, cmd, ctx);
}

/**
 * Fallback for when pi is not running inside tmux: create (or reuse) a
 * detached tmux session running the inspection command, and tell the user how
 * to attach. The in-place split experience requires running pi inside tmux.
 *
 * @param d - The delegation to inspect
 * @param cmd - `sh -c` command string to run
 * @param ctx - Extension context for notifications
 * @returns true on success
 */
function openDetached(d: Delegation, cmd: string, ctx: ExtensionContext): boolean {
  const label = `mx-${d.jobId}`;
  try {
    const r = spawnSync(
      "tmux",
      ["new-session", "-d", "-s", label, "-n", label, "-c", d.cwd, cmd],
      { stdio: "ignore" },
    );
    if (r.status !== 0) {
      // maybe the session already exists from a prior open
      const h = spawnSync("tmux", ["has-session", "-t", label], { stdio: "ignore" });
      if (h.status !== 0) {
        ctx.ui.notify(
          "Run pi inside tmux for in-place split: tmux new -s pi; pi",
          "warning",
        );
        return false;
      }
    }
    ctx.ui.notify(
      `Delegation #${d.jobId} in tmux session ${label}. Attach in another terminal: tmux attach -t ${label}`,
      "info",
    );
    return true;
  } catch (err: any) {
    dbg(`openDetached #${d.jobId}: ${err?.message ?? err}`);
    ctx.ui.notify(
      "Run pi inside tmux for in-place split: tmux new -s pi; pi",
      "warning",
    );
    return false;
  }
}

// ─── Build SelectItem[] for conversations overlay ───────────────────────

/**
 * Build a list of SelectItems representing all delegations (plus the main session).
 *
 * @returns Array of SelectItem objects for the overlay list
 */
/**
 * Get all delegations sorted newest-first (by descending jobId).
 *
 * @param limit - Optional max count to return
 * @returns Delegations sorted by recency (newest first)
 */
function getRecentDelegations(limit?: number): Delegation[] {
  const all = getAllDelegations();
  all.sort((a, b) => b.jobId - a.jobId);
  return limit ? all.slice(0, limit) : all;
}

/**
 * Build a list of SelectItems representing all delegations (plus the main session).
 * Delegations are listed newest-first.
 *
 * @returns Array of SelectItem objects for the overlay list
 */
function buildConversationItems(): SelectItem[] {
  const items: SelectItem[] = [];
  // Main/parent session as first item
  const psf = getParentSessionFile();
  if (psf) {
    items.push({
      value: psf,
      label: "main",
      description: "Parent orchestrator session",
    });
  }
  // Delegations newest-first
  for (const d of getRecentDelegations()) {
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

// ─── SelectList theme helpers ─────────────────────────────────────────────

/**
 * Create a theme adapter for SelectList using Pi's theme colors.
 *
 * @param theme - Pi theme object
 * @returns Theme functions for SelectList
 */
function makeSelectListTheme(theme: Theme) {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("dim", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    noMatch: (text: string) => theme.fg("warning", text),
  };
}

// ─── Register navigation shortcuts ──────────────────────────────────────────

/**
 * Register keyboard shortcuts for delegation navigation:
 * - shift+1..shift+9 open delegation N in a new tmux window
 * - shift+0 opens a selectable list overlay of all delegations
 *
 * Note: shift+digit keys send symbol characters (!@#$%^&*()). The shortcuts
 * are registered against those symbols because that is what the terminal sends.
 *
 * @param pi - ExtensionAPI instance
 */
export function registerNavigation(pi: ExtensionAPI): void {
  // ── Keyboard shortcuts for tmux-based navigation ──────────────────────
  // shift+1..shift+9 open delegation N in a right-hand pane of the current
  // tmux window (in-place split: main stays left, inspection on the right).
  // shift+0 opens a selectable list overlay.
  //
  // Terminals send shift+digit as the shifted symbol, not as "shift+1".
  // So shortcuts are registered with the symbol keys (e.g. "!" for shift+1).

  type ShiftDigitKey = "!" | "@" | "#" | "$" | "%" | "^" | "&" | "*" | "(";
  const shiftKeys: ShiftDigitKey[] = ["!", "@", "#", "$", "%", "^", "&", "*", "("];
  for (let i = 0; i < shiftKeys.length; i++) {
    const key = shiftKeys[i]!;
    const rank = i + 1; // 1-based recency rank (1 = newest)
    pi.registerShortcut(key, {
      description: `Open delegation #${rank} in a right-hand pane`,
      handler: async (ctx: ExtensionContext) => {
        const recent = getRecentDelegations(9);
        const d = recent[i]; // index = rank-1
        if (!d) {
          ctx.ui.notify(`No delegation at position ${rank}`, "info");
          return;
        }
        inspectInTmux(d, ctx);
      },
    });
  }

  // shift+0 sends ")" - opens a selectable list overlay of all delegations
  pi.registerShortcut(")", {
    description: "List all delegations and open one in a right-hand pane",
    handler: async (ctx: ExtensionContext) => {
      const chosen = await ctx.ui.custom<string | null>(
        (_tuiParam, theme, _keybindings, done) => {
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
              result.push(theme.fg("dim", " up/down move * enter/right open in right pane * left/esc cancel"));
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
      if (getParentSessionFile() && chosen === getParentSessionFile()) {
        ctx.ui.notify("Main session is already open", "info");
        return;
      }
      for (const d of getAllDelegations()) {
        if (d.childSessionFile === chosen) {
          inspectInTmux(d, ctx);
          return;
        }
      }
      ctx.ui.notify("That session is no longer available", "info");
    },
  });
}