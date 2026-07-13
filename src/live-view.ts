/**
 * Read-only live inspection command for a RUNNING delegation.
 *
 * Why this exists: a delegation child session file is written to by the
 * background executor (`pi --mode json -p --session <file>`). Spawning a
 * second interactive `pi --session <file>` against the SAME file while the
 * child is still running would put two writers on the same JSONL — pi does
 * NOT lock the session file (it uses appendFileSync / writeFileSync), so the
 * file gets corrupted and the running delegation can break.
 *
 * Mid-flight inspection must therefore be READ-ONLY. `liveViewCommand()`
 * returns a shell pipeline `tail -n 300 -F <session> | node live-viewer.mjs`
 * that the caller runs inside an inspection pane. The viewer only reads
 * stdin; it never touches the session file, so it is always safe to run
 * against a live child.
 *
 * @module
 */

import { fileURLToPath } from "node:url";
import { shellQuote } from "./util";

/** Absolute path to the read-only pretty-printer (sibling .mjs on disk). */
const VIEWER_PATH = fileURLToPath(new URL("./live-viewer.mjs", import.meta.url));

/** Number of trailing session lines to show before entering follow mode. */
const TAIL_LINES = 300;

/**
 * Build the read-only live-tail shell command for a session file.
 *
 * @param sessionFile - Path to the delegation child session JSONL
 * @returns A `sh -c`-safe command string: `tail -n 300 -F 'file' | node 'viewer'`
 */
export function liveViewCommand(sessionFile: string): string {
  return `tail -n ${TAIL_LINES} -F ${shellQuote(sessionFile)} | node ${shellQuote(VIEWER_PATH)}`;
}