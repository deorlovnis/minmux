/**
 * Session reconstruction of delegations from persisted custom entries.
 *
 * @module
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Delegation } from "./types";
import { DEFAULT_MODEL, DEFAULT_TOOLS } from "./constants";
import {
  setDelegation,
  clearDelegations,
  clearChildStats,
  setCounter,
} from "./state";

/**
 * Reconstruct the delegations map from persisted custom entries in the session.
 *
 * Should be called on session_start, before the footer is installed.
 *
 * @param ctx - Extension context whose session entries are scanned
 * @returns The highest job ID found (for counter initialization)
 */
export function reconstructDelegations(ctx: ExtensionContext): number {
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
  return maxJobId;
}