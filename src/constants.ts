/**
 * Module-level constants for pi-minmux.
 *
 * @module
 */

/** Default executor model identifier. */
export const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";

/** Default tool allowlist for executors. */
export const DEFAULT_TOOLS = [
  "web_search",
  "fetch_content",
  "get_search_content",
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
];

/** Thinking mode for executor sub-processes. */
export const EXECUTOR_THINKING = "off";

/** Path for debug logging (gated behind MINMUX_DEBUG env). */
export const DEBUG_LOG = "/tmp/minmux-debug.log";