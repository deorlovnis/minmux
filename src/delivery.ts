/**
 * Delivery of completed delegation results to the orchestrator.
 *
 * @module
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatResult } from "./util";
import { dbg } from "./util";
import {
  getAllDelegations,
  getCtx,
  requestRender as updateFooter,
} from "./state";

/**
 * Send pending (undelivered) delegation results to the orchestrator via
 * sendUserMessage. Uses idle vs steer delivery depending on orchestrator state.
 *
 * Called from child close/error handlers and from the agent_settled event.
 *
 * @param pi - ExtensionAPI instance for sending messages
 */
export function deliverPending(pi: ExtensionAPI): void {
  const pending = getAllDelegations().filter(
    (d) =>
      (d.status === "done" || d.status === "failed" || d.status === "cancelled") &&
      !d.delivered,
  );
  if (pending.length === 0) return;
  for (const d of pending) {
    const text = formatResult(d);
    try {
      const ctx = getCtx();
      if (ctx?.isIdle() === true) {
        pi.sendUserMessage(text);
      } else {
        pi.sendUserMessage(text, { deliverAs: "steer" });
      }
      d.delivered = true; // Only set after successful sendUserMessage
    } catch (e: any) {
      dbg(`deliverPending: sendUserMessage failed for #${d.jobId}: ${e?.message} — will retry on agent_settled`);
      // leave d.delivered = false so agent_settled retries
    }
  }
  updateFooter();
}