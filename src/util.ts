/**
 * Pure helper functions for pi-minmux.
 *
 * No module-level mutable state — all functions are deterministic
 * (except dbg, which has an env-gated side-effect).
 *
 * @module
 */

import { appendFileSync } from "node:fs";
import { DEBUG_LOG } from "./constants";
import type { Delegation } from "./types";

// ─── Debug logging ──────────────────────────────────────────────────────────

/**
 * Debug logger gated behind the MINMUX_DEBUG environment variable.
 * Writes to DEBUG_LOG when enabled; otherwise a no-op.
 */
const DEBUG = !!process.env.MINMUX_DEBUG;
export function dbg(msg: string): void {
  if (!DEBUG) return;
  try {
    appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* swallow debug-log write errors silently */
  }
}

// ─── Model string helpers ───────────────────────────────────────────────────

/**
 * Split a "provider/model" string at the last "/".
 *
 * @param model - Full model identifier (e.g. "deepseek/deepseek-v4-flash")
 * @returns An object with optional `provider` and required `id`.
 */
export function splitModel(model: string): { provider?: string; id: string } {
  const idx = model.lastIndexOf("/");
  if (idx === -1) return { id: model };
  return { provider: model.slice(0, idx), id: model.slice(idx + 1) };
}

// ─── Message / text helpers ─────────────────────────────────────────────────

/**
 * Extract the final assistant text content from a conversation message array.
 * Searches backwards for the last assistant message with non-empty text content.
 *
 * @param messages - Array of message objects (standard Pi conversation format)
 * @returns The last assistant text, or empty string if none found.
 */
export function getFinalText(messages: Array<Record<string, any>>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "assistant") {
      for (const part of m.content ?? []) {
        if (part.type === "text" && part.text?.trim()) return part.text;
      }
    }
  }
  return "";
}

// ─── Token formatting ───────────────────────────────────────────────────────

/**
 * Format a token count into a human-friendly string (e.g. "1.5K", "2M").
 *
 * @param n - Raw token count
 * @returns Formatted string
 */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(n);
}

// ─── Shell helpers ──────────────────────────────────────────────────────────

/**
 * Quote a string for safe inclusion in a `sh -c` command string.
 * Uses single-quote escaping (POSIX-safe).
 *
 * @param s - Raw string to quote
 * @returns Single-quoted, safely-escaped string
 */
export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ─── Path helpers ───────────────────────────────────────────────────────────

/**
 * Shorten an absolute path for display: replace $HOME with "~" and
 * truncate to at most 20 characters, keeping only the basename.
 *
 * @param p - Absolute file path
 * @returns Shortened display string
 */
export function shortenPath(p: string): string {
  if (!p) return "";
  const home = process.env.HOME;
  let s = home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
  if (s.length > 20) s = ".../" + (s.split("/").pop() ?? "");
  return s;
}

// ─── Result formatting ──────────────────────────────────────────────────────

/**
 * Format a completed Delegation into the standard ">> Delegation #N (status):" message
 * shown to the orchestrator.
 *
 * @param d - The delegation (must be in a terminal status)
 * @returns Formatted message string
 */
export function formatResult(d: Delegation): string {
  let s = `>> Delegation #${d.jobId} (${d.status}):\n${d.result}`;
  if (d.status === "failed") {
    if (d.stderr) s += `\nstderr: ${d.stderr.slice(0, 2000)}`;
    if (d.errorMessage) s += `\nerror: ${d.errorMessage}`;
  }
  if (!d.result && d.status === "cancelled") {
    s = `>> Delegation #${d.jobId} (cancelled)`;
  }
  return s;
}