#!/usr/bin/env node
/**
 * Read-only live viewer for a pi session JSONL stream piped on stdin.
 *
 * Invoked as:  tail -n 300 -F <session.jsonl> | node live-viewer.mjs
 *
 * It ONLY reads stdin — never writes to the session file — so it is safe to
 * run against a delegation child session that is still being written to by
 * the background executor. This is what makes mid-flight inspection safe:
 * we cannot spawn a second interactive `pi --session <file>` (two writers
 * corrupt the JSONL), but a read-only tail is always safe.
 *
 * Usage:
 *   tail -n 300 -F /path/to/session.jsonl | node live-viewer.mjs
 *
 * @module
 */

import readline from "node:readline";

const C = {
  reset: "\x1b[0m", dim: "\x1b[2m", bold: "\x1b[1m",
  red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m",
  blue: "\x1b[34m", magenta: "\x1b[35m", cyan: "\x1b[36m", gray: "\x1b[90m",
};

const trunc = (s, n) => (s == null ? "" : s.length > n ? s.slice(0, n) + "…" : s);
const oneLine = (s) => (s || "").replace(/\n/g, " ").replace(/\s+/g, " ").trim();

function summarize(name, args) {
  if (!args || typeof args !== "object") return "";
  const a = args;
  switch (name) {
    case "bash": return trunc(oneLine(a.command), 160);
    case "read": return `${a.path || ""}${a.offset ? ":" + a.offset : ""}${a.limit ? "+" + a.limit : ""}`;
    case "write":
    case "edit": return a.path || "";
    case "grep": return `${a.pattern || ""} @ ${a.path || ""}`;
    case "find": return `${a.pattern || a.glob || ""} @ ${a.path || ""}`;
    case "ls": return a.path || "";
    case "web_search": return trunc(oneLine(a.query || JSON.stringify(a.queries || "")), 120);
    case "fetch_content": return trunc(oneLine((a.urls || []).join(",")), 120);
    default: return trunc(JSON.stringify(a), 120);
  }
}

function render(o) {
  switch (o.type) {
    case "session":
      process.stdout.write(`\n${C.bold}# session${C.reset} ${C.dim}${(o.id || "").slice(-8)}${C.reset} ${C.dim}${o.cwd || ""}${C.reset}\n`);
      return;
    case "model_change":
      process.stdout.write(`${C.dim}  model ▸ ${o.provider || "?"}/${o.modelId || "?"}${C.reset}\n`);
      return;
    case "message": {
      const m = o.message;
      if (!m) return;
      const role = m.role;
      if (role === "user") {
        const txt = (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
        if (txt) process.stdout.write(`\n${C.bold}user${C.reset} ▸ ${txt}\n`);
        return;
      }
      if (role === "assistant") {
        for (const b of m.content || []) {
          if (b.type === "text" && b.text) {
            process.stdout.write(`${C.green}assistant${C.reset} ▸ ${b.text}\n`);
          } else if (b.type === "toolCall") {
            process.stdout.write(`  ${C.yellow}↳${C.reset} ${C.magenta}${b.name}${C.reset}(${summarize(b.name, b.arguments)})\n`);
          }
        }
        return;
      }
      if (role === "toolResult") {
        const txt = (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
        const c = m.isError ? C.red : C.gray;
        process.stdout.write(`  ${c}← ${m.toolName || "?"}: ${trunc(oneLine(txt), 240)}${C.reset}\n`);
        return;
      }
      return;
    }
    case "compaction":
      process.stdout.write(`${C.dim}  [compaction]${C.reset}\n`);
      return;
    default:
      return;
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    render(JSON.parse(line));
  } catch {
    /* ignore malformed/partial lines (child may be mid-write) */
  }
});
rl.on("close", () => process.exit(0));

// Keep the process alive while the pipe is open. When the tmux window is
// closed, SIGHUP terminates both `tail` and this process.
process.on("SIGHUP", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));