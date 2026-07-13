/**
 * Footer rendering and stats refresh for pi-minmux.
 *
 * @module
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { splitModel, fmtTokens } from "./util";
import {
  getRunningDelegations,
  getAllDelegations,
  getChildStat,
  getCachedStats,
  refreshStats,
  setTui,
  setFooterData,
} from "./state";

/**
 * Create a footer component factory for the orchestrator session.
 *
 * @returns A footer component factory compatible with ctx.ui.setFooter
 */
export function createFooter(): (
  tui: { requestRender(): void },
  theme: Theme,
  footerData: { getGitBranch(): string | null; onBranchChange(cb: () => void): () => void },
) => Component {
  return (tui, theme, footerData) => {
    setTui(tui);
    setFooterData(footerData);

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
        setTui(null);
        setFooterData(null);
      },
      invalidate() {
        /* no-op */
      },
      render(width: number): string[] {
        const lines: string[] = [];
        const runningDel = getRunningDelegations();

        // --- Line 1: main session stats (always shown) ---
        const cs = getCachedStats();
        const branchPart = cs.branch
          ? theme.fg("accent", cs.branch) + " "
          : "";
        let ctxInfo = "";
        if (cs.ctxWindow > 0) {
          ctxInfo = `ctx:${fmtTokens(cs.ctxTokens)}/${fmtTokens(cs.ctxWindow)}`;
          if (cs.ctxPercent > 0) {
            ctxInfo += ` ${cs.ctxPercent}%`;
          }
        }
        const line1 = theme.fg(
          "dim",
          `${cs.dir} ${theme.fg("text", "|")} ${branchPart}${cs.modelId} ${theme.fg("text", "|")} ${ctxInfo} ${theme.fg("text", "|")} in:${fmtTokens(cs.inToks)} out:${fmtTokens(cs.outToks)}`,
        );
        lines.push(truncateToWidth(line1, width));

        // --- Lines 2+: running delegation lines ---
        // Compute recency ranks: sort all delegations newest-first by jobId
        const allSorted = getAllDelegations().sort((a, b) => b.jobId - a.jobId);
        const rankMap = new Map<number, number>(); // jobId -> 1-based rank
        allSorted.forEach((d, idx) => rankMap.set(d.jobId, idx + 1));

        for (const d of runningDel) {
          const modelId = splitModel(d.model).id;
          const cs2 = getChildStat(d.jobId);
          const childIn = cs2?.in ?? 0;
          const childOut = cs2?.out ?? 0;
          const goalSummary = d.goal.length > 30 ? d.goal.slice(0, 30) + "..." : d.goal;
          const rank = rankMap.get(d.jobId) ?? 999;
          const hint = rank <= 9 ? `[shift+${rank}]` : `[shift+0]`;
          const line = theme.fg(
            "dim",
            `  #${d.jobId} ${modelId} in:${fmtTokens(childIn)} out:${fmtTokens(childOut)} ${hint} ${goalSummary}`,
          );
          lines.push(truncateToWidth(line, width));
        }

        return lines;
      },
    };
  };
}