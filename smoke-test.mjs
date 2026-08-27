#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HEADERS } from "./lib/tracker.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const requestedCheck = process.argv[2] || "all";
const supportedChecks = new Set(["all", "generate_watch_digest", "suggest_article_candidates"]);
if (!supportedChecks.has(requestedCheck)) {
  process.stderr.write("Usage: node smoke-test.mjs [all|generate_watch_digest|suggest_article_candidates]\n");
  process.exit(2);
}

const workspace = await mkdtemp(path.join(os.tmpdir(), "ai-legal-watch-smoke-"));
await writeFile(
  path.join(workspace, "ai-legal-watch-tracker.csv"),
  `${HEADERS.join(",")}\n`
  + "2026-07-17 16:00,2026-07-17,Test final holding,Official Court,https://court.example/opinion,final holding,high,consider article,The court entered a final judgment.\n"
  + "2026-07-18 09:00,2026-07-18,Covered article row,Official Court,https://court.example/covered,final holding,medium,Clearon article published: covered-article,Already covered.\n",
  "utf8"
);
await mkdir(path.join(workspace, "content-archive"), { recursive: true });
const child = spawn(process.execPath, [path.join(here, "server.mjs")], {
  cwd: here,
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, AI_LEGAL_WATCH_WORKSPACE: workspace, AI_LEGAL_WATCH_TRACKER: path.join(workspace, "ai-legal-watch-tracker.csv"), AI_LEGAL_WATCH_ARCHIVE_ROOT: path.join(workspace, "content-archive") }
});
let buffer = "";
let nextId = 1;

function call(method, params = {}) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    function data(chunk) {
      buffer += chunk.toString();
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n");
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== id) continue;
        cleanup();
        resolve(message);
      }
    }
    function exit(code) { cleanup(); reject(new Error(`Server exited with ${code}.`)); }
    function cleanup() { child.stdout.off("data", data); child.off("exit", exit); }
    child.stdout.on("data", data);
    child.on("exit", exit);
  });
}

try {
  const init = await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0.1.0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const listed = await call("tools/list");
  const expected = ["list_watch_items", "find_duplicate_development", "propose_tracker_update", "apply_tracker_update", "generate_watch_digest", "suggest_article_candidates"];
  const actual = listed.result.tools.map((tool) => tool.name);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Unexpected tools: ${actual.join(", ")}`);

  const checks = {};
  if (["all", "generate_watch_digest"].includes(requestedCheck)) {
    const digest = await call("tools/call", { name: "generate_watch_digest", arguments: { since: "2026-07-01", limit: 3 } });
    if (digest.result.isError) throw new Error(digest.result.structuredContent.error);
    checks.generate_watch_digest = digest.result.structuredContent;
  }
  if (["all", "suggest_article_candidates"].includes(requestedCheck)) {
    const auditSuggestion = await call("tools/call", { name: "suggest_article_candidates", arguments: { include_published: true, limit: 50 } });
    const suggestion = await call("tools/call", { name: "suggest_article_candidates", arguments: { include_published: false, limit: 50 } });
    if (auditSuggestion.result.isError) throw new Error(auditSuggestion.result.structuredContent.error);
    if (suggestion.result.isError) throw new Error(suggestion.result.structuredContent.error);
    const candidates = suggestion.result.structuredContent.candidates;
    const auditCandidates = auditSuggestion.result.structuredContent.candidates;
    if (!Array.isArray(candidates)) throw new Error("suggest_article_candidates did not return candidates.");
    if (!Array.isArray(auditCandidates)) throw new Error("suggest_article_candidates audit did not return candidates.");
    if (candidates.some((candidate) => !candidate.record || typeof candidate.score !== "number")) {
      throw new Error("suggest_article_candidates returned an invalid ranked wrapper.");
    }
    if (candidates.some((candidate) => String(candidate.record.next_action || "").trim().startsWith("Clearon article published:"))) {
      throw new Error("suggest_article_candidates returned a row covered by the next_action convention.");
    }
    const coveredRowNumbers = auditCandidates
      .filter((candidate) => String(candidate.record?.next_action || "").trim().startsWith("Clearon article published:"))
      .map((candidate) => candidate.row_number);
    if (coveredRowNumbers.length === 0) {
      throw new Error("No next_action convention row was available to exercise in the suggestion audit.");
    }
    if (candidates.some((candidate) => coveredRowNumbers.includes(candidate.row_number))) {
      throw new Error("include_published=false did not exclude a ranked next_action convention row.");
    }
    checks.suggest_article_candidates = suggestion.result.structuredContent;
  }

  process.stdout.write(`${JSON.stringify({ server: init.result.serverInfo, tools: actual, checks }, null, 2)}\n`);
} finally {
  child.kill();
  await rm(workspace, { recursive: true, force: true });
}
