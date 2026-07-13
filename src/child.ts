/**
 * Background child-spawning logic for pi-minmux.
 *
 * spawnChild creates a child `pi` process (fire-and-forget), parses its
 * stdout for JSON NDJSON events, and on completion persists the result,
 * updates state, and triggers delivery.
 *
 * @module
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Delegation } from "./types";
import { EXECUTOR_THINKING } from "./constants";
import { dbg, splitModel, getFinalText } from "./util";
import {
  getParentSessionFile,
  ensureChildStatsInterval,
  stopChildStatsIntervalIfEmpty,
  requestRender as updateFooter,
} from "./state";
import { deliverPending } from "./delivery";

/** Tools provided by the `pi-web-access` extension package. */
const WEB_ACCESS_TOOLS = new Set([
  "web_search",
  "fetch_content",
  "get_search_content",
]);

/**
 * Locate the installed `pi-web-access` extension directory under the pi agent
 * dir, if present. Used to load web tools in the child without pulling in
 * other extensions (some extensions break non-interactive `-p` mode).
 *
 * @returns Absolute path to the package dir, or null if not found.
 */
function findWebAccessPath(): string | null {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const candidate = path.join(agentDir, "npm", "node_modules", "pi-web-access");
  return existsSync(candidate) ? candidate : null;
}

/**
 * Spawn a background `pi` executor process for the given delegation.
 *
 * This function is fire-and-forget — it does NOT return a Promise.
 * The result is delivered back to the orchestrator via sendUserMessage
 * (handled by deliverPending) when the child exits.
 *
 * @param d - The delegation to execute
 * @param pi - ExtensionAPI instance for appending entries
 */
export function spawnChild(d: Delegation, pi: ExtensionAPI): void {
  const { provider, id } = splitModel(d.model);

  const cliArgs = [
    "--mode", "json",
    "-p",
    "--session", d.childSessionFile,
    "--model", id,
    "--thinking", EXECUTOR_THINKING,
    "-t", d.tools.join(","),
    "--no-skills",
    // Disable extension discovery: some installed extensions (e.g.
    // pi-tool-guard) intercept tool calls and break non-interactive `-p`
    // mode, causing the child to emit zero output and exit 0 — which is why
    // delegations came back empty. `--no-extensions` still allows explicit
    // `-e` loads, so we re-load only pi-web-access when web tools are needed.
    "--no-extensions",
  ];
  if (provider) cliArgs.push("--provider", provider);
  // If the delegation needs web tools, load the pi-web-access extension
  // explicitly (it provides web_search / fetch_content / get_search_content).
  if (d.tools.some((t) => WEB_ACCESS_TOOLS.has(t))) {
    const waPath = findWebAccessPath();
    if (waPath) {
      cliArgs.push("-e", waPath);
    } else {
      dbg(`spawnChild #${d.jobId}: web tools requested but pi-web-access not found; web_search will be unavailable`);
    }
  }
  cliArgs.push(d.goal);

  const proc = spawn("pi", cliArgs, {
    cwd: d.cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  d.proc = proc;
  d.status = "running";

  // Start child stats polling when first delegation starts running
  ensureChildStatsInterval();
  updateFooter();

  const messages: Array<Record<string, any>> = [];
  let stderr = "";
  let buffer = "";

  const processLine = (line: string) => {
    if (!line.trim()) return;
    let evt: Record<string, any>;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }
    if (evt.type === "message_end" && evt.message) {
      messages.push(evt.message);
    }
  };

  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const l of lines) processLine(l);
  });

  proc.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
  });

  proc.on("close", (code, sig) => {
    try {
      d.proc = null;
      if (buffer.trim()) processLine(buffer);
      d.result = getFinalText(messages) || (stderr ? "(no output)" : "");
      d.stderr = stderr;
      d.finishedAt = Date.now();

      if (sig === "SIGTERM" || sig === "SIGKILL") {
        d.status = "cancelled";
      } else if (code === 0) {
        d.status = "done";
      } else {
        d.status = "failed";
      }

      if (code !== 0 && code !== null) {
        d.errorMessage = sig
          ? `killed by signal ${sig}`
          : `exit code ${code}`;
      }

      // Persist final state (best-effort, NOT in hot loop of render)
      try {
        pi.appendEntry("minmux-delegation", {
          jobId: d.jobId,
          status: d.status,
          goal: d.goal,
          model: d.model,
          tools: d.tools,
          cwd: d.cwd,
          childSessionFile: d.childSessionFile,
          parentSessionFile: getParentSessionFile(),
          result: d.result,
          stderr: d.stderr.slice(0, 2000),
          startedAt: d.startedAt,
          finishedAt: d.finishedAt,
          errorMessage: d.errorMessage,
        });
      } catch (e: any) {
        dbg(`appendEntry failed: ${e?.message}`);
      }

      stopChildStatsIntervalIfEmpty();
      d.delivered = false;
      deliverPending(pi);
      updateFooter();
    } catch (err: any) {
      dbg(`close handler error #${d.jobId}: ${err?.message}`);
    }
  });

  proc.on("error", (err) => {
    try {
      d.proc = null;
      d.status = "failed";
      d.finishedAt = Date.now();
      d.errorMessage = err.message;
      d.stderr = `spawn error: ${err.message}`;

      try {
        pi.appendEntry("minmux-delegation", {
          jobId: d.jobId,
          status: "failed",
          goal: d.goal,
          model: d.model,
          tools: d.tools,
          cwd: d.cwd,
          childSessionFile: d.childSessionFile,
          parentSessionFile: getParentSessionFile(),
          result: "",
          stderr: d.stderr.slice(0, 2000),
          startedAt: d.startedAt,
          finishedAt: d.finishedAt,
          errorMessage: d.errorMessage,
        });
      } catch (e: any) {
        dbg(`appendEntry (error handler) failed: ${e?.message}`);
      }

      stopChildStatsIntervalIfEmpty();
      d.delivered = false;
      deliverPending(pi);
      updateFooter();
    } catch (e: any) {
      dbg(`proc error handler error: ${e?.message}`);
    }
  });
}