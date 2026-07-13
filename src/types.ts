/**
 * Shared types for pi-minmux.
 *
 * @module
 */

import type { ChildProcess } from "node:child_process";

/**
 * Represents a single delegation job dispatched to a background executor.
 */
export interface Delegation {
  jobId: number;
  goal: string;
  model: string;
  tools: string[];
  cwd: string;
  childSessionFile: string;
  proc: ChildProcess | null;
  status: "running" | "done" | "failed" | "cancelled";
  result: string;
  stderr: string;
  errorMessage?: string;
  startedAt: number;
  finishedAt?: number;
  /** Set TRUE only after a successful sendUserMessage */
  delivered: boolean;
}

/**
 * Cached token stats for a child session (read from disk by interval, not in render).
 */
export interface ChildStats {
  in: number;
  out: number;
}