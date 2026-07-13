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
  // Iterate ALL entries in append order. For a jobId with multiple entries
  // (one "running" at dispatch, one "done"/"failed"/"cancelled" at finish),
  // the LAST entry wins — later entries overwrite earlier ones via setDelegation.
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === "minmux-delegation") {
      const d = entry.data as Record<string, unknown> | undefined;
      if (!d) continue;
      const jobId = (d.jobId as number) ?? 0;
      if (jobId > maxJobId) maxJobId = jobId;

      const finishedAt = d.finishedAt as number | undefined;
      const storedStatus = (d.status as string) ?? "failed";

      // Derive final status from this entry
      let status: Delegation["status"];
      let errorMessage: string | undefined;

      if (storedStatus === "running" && !finishedAt) {
        // Persisted "running" with no finishedAt means the child was
        // interrupted by a restart/crash — mark as failed.
        status = "failed";
        errorMessage = "interrupted by restart";
      } else if (finishedAt) {
        // Terminal entry with a finishedAt timestamp — use its status verbatim
        if (storedStatus === "done") status = "done";
        else if (storedStatus === "failed") status = "failed";
        else if (storedStatus === "cancelled") status = "cancelled";
        else status = "failed";
        errorMessage = (d.errorMessage as string) ?? undefined;
      } else {
        // Any other entry without finishedAt is a crash orphan
        status = "failed";
        errorMessage = "interrupted by restart";
      }

      // Call setDelegation for EVERY entry — later entries overwrite earlier
      // ones, so the final persisted state ("done"/"failed"/"cancelled") wins.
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