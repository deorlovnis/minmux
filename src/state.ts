/**
 * Centralized mutable state singleton for pi-minmux.
 *
 * All module-level mutable state lives here — accessed via typed getters,
 * setters, and helper methods. No scattered `let`s.
 *
 * @module
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { dbg, shortenPath, fmtTokens } from "./util";
import type { Delegation, ChildStats } from "./types";

/** Shape of the TUI object passed to footer factories. */
interface TuiRef {
  requestRender(): void;
}

/** Shape of the footerData object passed to footer factories. */
interface FooterDataRef {
  getGitBranch(): string | null;
  onBranchChange(cb: () => void): () => void;
}

/** Cached display stats (refreshed on turn_end/agent_settled, NOT every render). */
interface DisplayStats {
  dir: string;
  branch: string;
  modelId: string;
  ctxTokens: number;
  ctxWindow: number;
  ctxPercent: number;
  inToks: number;
  outToks: number;
}

// ─── Singleton state ─────────────────────────────────────────────────────────

const delegations = new Map<number, Delegation>();
let _counter = 0;
let _parentSessionFile: string | null = null;
let _tui: TuiRef | null = null;
let _footerData: FooterDataRef | null = null;
let _ctx: ExtensionContext | null = null;
/** tmux pane id of the main pi pane, captured at session_start (null if not in tmux). */
let _mainPaneId: string | null = null;
const _childStats = new Map<number, ChildStats>();
let _childStatsInterval: ReturnType<typeof setInterval> | null = null;
let _cachedStats: DisplayStats = {
  dir: "",
  branch: "",
  modelId: "no-model",
  ctxTokens: 0,
  ctxWindow: 0,
  ctxPercent: 0,
  inToks: 0,
  outToks: 0,
};

// ─── Getters / Setters ───────────────────────────────────────────────────────

export function getDelegations(): Map<number, Delegation> {
  return delegations;
}

export function getDelegation(jobId: number): Delegation | undefined {
  return delegations.get(jobId);
}

export function setDelegation(jobId: number, d: Delegation): void {
  delegations.set(jobId, d);
}

export function clearDelegations(): void {
  delegations.clear();
}

export function getRunningDelegations(): Delegation[] {
  return [...delegations.values()].filter((d) => d.status === "running");
}

export function getAllDelegations(): Delegation[] {
  return [...delegations.values()];
}

// ─── Counter ────────────────────────────────────────────────────────────────

export function getCounter(): number {
  return _counter;
}

export function setCounter(n: number): void {
  _counter = n;
}

export function incrementCounter(): number {
  _counter++;
  return _counter;
}

// ─── Parent session file ────────────────────────────────────────────────────

export function getParentSessionFile(): string | null {
  return _parentSessionFile;
}

export function setParentSessionFile(v: string | null): void {
  _parentSessionFile = v;
}

// ─── Main tmux pane id ───────────────────────────────────────────────────────

export function getMainPaneId(): string | null {
  return _mainPaneId;
}

export function setMainPaneId(v: string | null): void {
  _mainPaneId = v;
}

// ─── TUI ref ────────────────────────────────────────────────────────────────

export function getTui(): TuiRef | null {
  return _tui;
}

export function setTui(v: TuiRef | null): void {
  _tui = v;
}

export function requestRender(): void {
  if (!_tui) return;
  try {
    _tui.requestRender();
  } catch {
    /* swallow render errors */
  }
}

// ─── Footer data ref ────────────────────────────────────────────────────────

export function getFooterData(): FooterDataRef | null {
  return _footerData;
}

export function setFooterData(v: FooterDataRef | null): void {
  _footerData = v;
}

// ─── Extension context ──────────────────────────────────────────────────────

export function getCtx(): ExtensionContext | null {
  return _ctx;
}

export function setCtx(v: ExtensionContext | null): void {
  _ctx = v;
}

// ─── Child stats ────────────────────────────────────────────────────────────

export function getChildStats(): Map<number, ChildStats> {
  return _childStats;
}

export function getChildStat(jobId: number): ChildStats | undefined {
  return _childStats.get(jobId);
}

export function setChildStat(jobId: number, s: ChildStats): void {
  _childStats.set(jobId, s);
}

export function clearChildStats(): void {
  _childStats.clear();
}

// ─── Child stats interval ───────────────────────────────────────────────────

export function getChildStatsInterval(): ReturnType<typeof setInterval> | null {
  return _childStatsInterval;
}

export function setChildStatsInterval(v: ReturnType<typeof setInterval> | null): void {
  _childStatsInterval = v;
}

// ─── Cached display stats ───────────────────────────────────────────────────

export function getCachedStats(): DisplayStats {
  return _cachedStats;
}

export function setCachedStats(s: DisplayStats): void {
  _cachedStats = s;
}

// ─── Interval management ───────────────────────────────────────────────────

/** Start the interval that refreshes child token stats from disk. */
export function ensureChildStatsInterval(): void {
  if (getChildStatsInterval()) return;
  const si = setInterval(() => {
    const running = getRunningDelegations();
    if (running.length === 0) {
      // No running delegations — clear interval
      const existing = getChildStatsInterval();
      if (existing) {
        clearInterval(existing);
        setChildStatsInterval(null);
      }
      clearChildStats();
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
        const cached = getChildStat(d.jobId);
        if (!cached || cached.in !== childIn || cached.out !== childOut) {
          setChildStat(d.jobId, { in: childIn, out: childOut });
          changed = true;
        }
      } catch {
        // child session file may not exist yet; skip silently
      }
    }
    if (changed) {
      requestRender();
    }
  }, 1000);
  setChildStatsInterval(si);
}

/** Stop child stats interval if it's running and no running delegations. */
export function stopChildStatsIntervalIfEmpty(): void {
  const si = getChildStatsInterval();
  if (!si) return;
  if (getRunningDelegations().length === 0) {
    clearInterval(si);
    setChildStatsInterval(null);
    clearChildStats();
  }
}

// ─── Stats refresh ─────────────────────────────────────────────────────────

/**
 * Refresh cached display stats from the current extension context and footer data.
 * Called on turn_end, agent_settled, and branch changes.
 */
export function refreshStats(): void {
  const ctx = getCtx();
  const fd = getFooterData();
  if (!ctx || !fd) return;
  try {
    const dir = shortenPath(ctx.cwd);
    let branch = "";
    try {
      branch = fd.getGitBranch() || "";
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
      modelId = ctx.model?.id ?? "no-model";
      ctxWindow = ctx.model?.contextWindow ?? 0;
      // Use getContextUsage for context-level info
      const usage = ctx.getContextUsage();
      if (usage) {
        ctxTokens = usage.tokens ?? 0;
        ctxWindow = usage.contextWindow;
        ctxPercent = usage.percent ?? 0;
      }
      for (const e of ctx.sessionManager.getBranch()) {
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
    setCachedStats({ dir, branch, modelId, ctxTokens, ctxWindow, ctxPercent, inToks, outToks });
  } catch (err: any) {
    dbg(`refreshStats error: ${err?.message}`);
  }
}

// ─── Expose the stats shape for type reuse ──────────────────────────────────

export type { DisplayStats, TuiRef, FooterDataRef };