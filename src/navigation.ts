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

import { spawn, spawnSync } from "node:child_process";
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
import { dbg, splitModel } from "./util";
import {
  getAllDelegations,
  getParentSessionFile,
} from "./state";
import { openLiveView } from "./live-view";

// ─── Tmux inspection helper ─────────────────────────────────────────────────

/**
 * Open a delegation's child session in a new tmux window (or focus an existing one).
 *
 * @param d - The delegation to inspect
 * @param ctx - Extension context for notifications
 * @returns true if the window was opened/focused; false otherwise
 */
function inspectInTmux(d: Delegation, ctx: ExtensionContext): boolean {
  // A running delegation's session file is being written by the background
  // executor. Opening a second interactive `pi --session <file>` would put
  // two writers on the same JSONL and corrupt it (pi does not lock the
  // file). So for running delegations we open a READ-ONLY live tail instead
  // — safe to inspect mid-flight. Finished delegations open interactively.
  if (d.status === "running") {
    return openLiveView(d, ctx);
  }
  if (!d.childSessionFile) {
    ctx.ui.notify(`Delegation #${d.jobId} has no session file`, "info");
    return false;
  }
  const label = `mx-${d.jobId}`;

  // Path A: pi is inside tmux -> open a new window in the current session
  if (process.env.TMUX) {
    try {
      const r = spawnSync("tmux", ["select-window", "-t", label], { stdio: "ignore" });
      if (r.status === 0) return true;
    } catch (err: any) {
      dbg(`inspectInTmux select-window #${d.jobId}: ${err?.message ?? err}`);
    }
    try {
      const proc = spawn("tmux", ["new-window", "-n", label, "-c", d.cwd, "pi", "--session", d.childSessionFile], { stdio: "ignore", detached: true });
      proc.unref();
      return true;
    } catch (err: any) {
      dbg(`inspectInTmux new-window #${d.jobId}: ${err?.message ?? err}`);
      ctx.ui.notify(`Failed to open tmux window: ${err?.message ?? err}`, "error");
      return false;
    }
  }

  // Path B: pi is NOT inside tmux -> create a detached tmux session + tell the user how to attach
  try {
    const r = spawnSync("tmux", ["new-session", "-d", "-s", label, "-n", label, "-c", d.cwd, "pi", "--session", d.childSessionFile], { stdio: "ignore" });
    if (r.status !== 0) {
      // maybe the session already exists
      const h = spawnSync("tmux", ["has-session", "-t", label], { stdio: "ignore" });
      if (h.status !== 0) {
        ctx.ui.notify("tmux not available. Install tmux, or run pi inside tmux (tmux new -s pi; pi).", "warning");
        return false;
      }
    }
    ctx.ui.notify(`Opened delegation #${d.jobId} in tmux session ${label}. Attach in another terminal: tmux attach -t ${label}`, "info");
    return true;
  } catch (err: any) {
    dbg(`inspectInTmux new-session #${d.jobId}: ${err?.message ?? err}`);
    ctx.ui.notify("tmux not available. Install tmux, or run pi inside tmux (tmux new -s pi; pi).", "warning");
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
  // shift+1..shift+9 open delegation N in a new tmux window
  // shift+0 opens a selectable list overlay
  //
  // Terminals send shift+digit as the shifted symbol, not as "shift+1".
  // So shortcuts are registered with the symbol keys (e.g. "!" for shift+1).

  type ShiftDigitKey = "!" | "@" | "#" | "$" | "%" | "^" | "&" | "*" | "(";
  const shiftKeys: ShiftDigitKey[] = ["!", "@", "#", "$", "%", "^", "&", "*", "("];
  for (let i = 0; i < shiftKeys.length; i++) {
    const key = shiftKeys[i]!;
    const rank = i + 1; // 1-based recency rank (1 = newest)
    pi.registerShortcut(key, {
      description: `Open delegation #${rank} in a new tmux window`,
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
    description: "List all delegations and open one in tmux",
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