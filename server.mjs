#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendCandidate,
  CLEARON_STATUSES,
  duplicateMatches,
  LEGAL_STATUSES,
  loadTracker,
  proposalFingerprint,
  PRIORITIES,
  isIsoDate,
  STATUS_DEFINITIONS,
  validateCandidate,
  WORKFLOW_STATUSES
} from "./lib/tracker.mjs";
import { filterPublishedCandidates } from "./lib/archive-filter.mjs";
import { defaultWorkspace } from "./lib/runtime-paths.mjs";
import { fail, ok } from "./lib/results.mjs";

const protocolVersion = "2024-11-05";
const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = defaultWorkspace("AI_LEGAL_WATCH_WORKSPACE");
const trackerPath = path.resolve(process.env.AI_LEGAL_WATCH_TRACKER || path.join(workspace, "ai-legal-watch-tracker.csv"));
const archiveRoot = path.resolve(process.env.AI_LEGAL_WATCH_ARCHIVE_ROOT || process.env.CLEARON_CONTENT_ARCHIVE_ROOT || path.join(workspace, "content-archive"));

function includes(value, query) {
  return String(value || "").toLowerCase().includes(String(query || "").toLowerCase());
}

async function listWatchItems(args) {
  const tracker = await loadTracker(trackerPath);
  const limit = Math.min(Math.max(Number(args.limit || 50), 1), 500);
  const records = tracker.records.filter((record) =>
    (!args.topic || includes(record.topic, args.topic)) &&
    (!args.source || includes(record.source, args.source)) &&
    (!args.priority || record.priority === args.priority) &&
    (!args.status || record.clearon_status === args.status) &&
    (!args.next_action || includes(record.next_action, args.next_action))
  );
  return ok({ tracker_path: trackerPath, tracker_warnings: tracker.warnings, total_matches: records.length, items: records.slice(0, limit) });
}

async function findDuplicateDevelopment(args) {
  const tracker = await loadTracker(trackerPath);
  const matches = duplicateMatches(tracker.records, args);
  const blocking_matches = matches.filter((match) => match.blocking);
  const related_matches = matches.filter((match) => !match.blocking);
  return ok({
    duplicate: blocking_matches.length > 0,
    blocking_matches,
    related_matches,
    matches,
    tracker_warnings: tracker.warnings,
    note: "Same source URL on a different date is treated as a related-source warning, not a blocking duplicate."
  });
}

async function proposeTrackerUpdate(args) {
  const tracker = await loadTracker(trackerPath);
  const candidate = Object.fromEntries(tracker.headers.map((header) => [header, String(args?.[header] ?? "").trim()]));
  const validation_errors = validateCandidate(candidate);
  const duplicate_matches = duplicateMatches(tracker.records, candidate);
  const blocking_duplicate_matches = duplicate_matches.filter((match) => match.blocking);
  const related_matches = duplicate_matches.filter((match) => !match.blocking);
  return ok({
    ready_to_apply: validation_errors.length === 0 && blocking_duplicate_matches.length === 0,
    tracker_sha256: tracker.sha256,
    proposal_sha256: proposalFingerprint(tracker.sha256, candidate),
    candidate,
    validation_errors,
    blocking_duplicate_matches,
    related_matches,
    duplicate_matches,
    tracker_warnings: tracker.warnings,
    instruction: "Call apply_tracker_update with this exact tracker_sha256, proposal_sha256, and candidate only after reviewing the official source, legal classification, and any related-source warnings."
  });
}

async function applyTrackerUpdate(args) {
  if (!args?.tracker_sha256 || !args?.proposal_sha256 || !args?.candidate) return fail("Provide tracker_sha256, proposal_sha256, and candidate from propose_tracker_update.");
  try {
    return ok(await appendCandidate(trackerPath, args.tracker_sha256, args.proposal_sha256, args.candidate));
  } catch (error) {
    return fail(error.message);
  }
}

async function generateWatchDigest(args) {
  const tracker = await loadTracker(trackerPath);
  const since = args.since || "0000-00-00";
  if (since !== "0000-00-00" && !isIsoDate(since)) return fail("since must be a valid YYYY-MM-DD date");
  const selected = tracker.records.filter((record) => record.item_date >= since || record.checked_at_et.slice(0, 10) >= since);
  const legal_status_counts = {};
  const workflow_status_counts = {};
  const legacy_status_counts = {};
  for (const record of selected) {
    const status = record.clearon_status;
    const target = LEGAL_STATUSES.includes(status)
      ? legal_status_counts
      : WORKFLOW_STATUSES.includes(status)
        ? workflow_status_counts
        : legacy_status_counts;
    target[status] = (target[status] || 0) + 1;
  }
  const limit = Math.min(Math.max(Number(args.limit || 30), 1), 100);
  return ok({
    since,
    item_count: selected.length,
    legal_status_counts,
    workflow_status_counts,
    legacy_status_counts,
    tracker_warnings: tracker.warnings,
    note: "Historical rows may use workflow or legacy status labels; new rows should use legal classifications.",
    items: selected.slice(0, limit)
  });
}

async function suggestArticleCandidates(args) {
  const tracker = await loadTracker(trackerPath);
  const limit = Math.min(Math.max(Number(args.limit || 10), 1), 50);
  const includePublished = Boolean(args.include_published);
  const excludedStatuses = new Set(["published", "reviewed-no table change"]);
  const latestDate = tracker.records.reduce((latest, record) => {
    const value = isIsoDate(record.item_date) ? record.item_date : record.checked_at_et.slice(0, 10);
    return value > latest ? value : latest;
  }, "0000-00-00");
  const latestTime = latestDate === "0000-00-00" ? 0 : Date.parse(`${latestDate}T00:00:00Z`);
  const scored = tracker.records.flatMap((record, index) => {
    if (!includePublished && excludedStatuses.has(record.clearon_status)) return [];
    const reasons = [];
    let score = record.priority === "urgent" ? 5 : record.priority === "high" ? 3 : record.priority === "medium" ? 2 : 1;
    reasons.push(`priority:${record.priority || "unspecified"}`);
    if (/article|publish|draft|analy/i.test(record.next_action)) { score += 2; reasons.push("publication-oriented next action"); }
    if (["final holding", "enacted law", "final regulation", "court rule", "professional responsibility", "enforcement order", "settlement"].includes(record.clearon_status)) {
      score += 2;
      reasons.push("final or operative legal effect");
    }
    const itemTime = isIsoDate(record.item_date) ? Date.parse(`${record.item_date}T00:00:00Z`) : 0;
    const ageDays = itemTime && latestTime ? Math.floor((latestTime - itemTime) / 86_400_000) : null;
    if (ageDays !== null && ageDays <= 14) { score += 2; reasons.push("development within 14 days of newest tracker item"); }
    else if (ageDays !== null && ageDays <= 30) { score += 1; reasons.push("development within 30 days of newest tracker item"); }
    const secondarySource = /\b(reuters|associated press|ap|bloomberg|law360|axios|politico)\b/i.test(record.source);
    if (!secondarySource && /^https?:\/\//i.test(record.source_url)) { score += 1; reasons.push("appears to use a primary or official source"); }
    return [{ score, reasons, age_days_from_latest_tracker_item: ageDays, row_number: index + 2, record }];
  }).sort((a, b) => b.score - a.score || b.row_number - a.row_number);

  const filtered = await filterPublishedCandidates(scored, {
    includePublished,
    archiveRoot,
    warn: () => {}
  });

  return ok({
    candidates: filtered.slice(0, limit),
    tracker_warnings: tracker.warnings,
    note: "Scores prioritize urgency, recency, apparent primary sourcing, final legal effect, and publication-oriented next actions. Source quality is heuristic, not a legal conclusion. Already-covered rows are excluded by tracker convention and archive matching unless include_published is true. Archive lookup failures fail open; editorial judgment remains required."
  });
}

const candidateProperties = Object.fromEntries([
  "checked_at_et", "item_date", "topic", "source", "source_url", "next_action", "notes"
].map((name) => [name, { type: "string" }]));
candidateProperties.clearon_status = { type: "string", enum: LEGAL_STATUSES, description: `Choose the most advanced applicable procedural classification. Definitions: ${Object.entries(STATUS_DEFINITIONS).map(([key, value]) => `${key}: ${value}`).join(" ")}` };
candidateProperties.priority = { type: "string", enum: PRIORITIES };

const tools = [
  { name: "list_watch_items", description: "List tracker items with optional filters.", inputSchema: { type: "object", properties: { topic: { type: "string" }, source: { type: "string" }, priority: { type: "string", enum: PRIORITIES }, status: { type: "string", enum: CLEARON_STATUSES, description: "Exact clearon_status value. Historical tracker rows may use workflow labels as well as legal classifications." }, next_action: { type: "string" }, limit: { type: "integer" } } } },
  { name: "find_duplicate_development", description: "Check for blocking duplicates and related-source warnings before proposing an update.", inputSchema: { type: "object", properties: { topic: { type: "string" }, item_date: { type: "string" }, source_url: { type: "string" } }, required: ["topic", "item_date", "source_url"] } },
  { name: "propose_tracker_update", description: "Validate and dry-run an append-only tracker update without changing the CSV.", inputSchema: { type: "object", properties: candidateProperties, required: Object.keys(candidateProperties) } },
  { name: "apply_tracker_update", description: "Append an approved proposal if the tracker fingerprint and proposal fingerprint still match and no duplicate exists.", inputSchema: { type: "object", properties: { tracker_sha256: { type: "string" }, proposal_sha256: { type: "string" }, candidate: { type: "object", properties: candidateProperties, required: Object.keys(candidateProperties) } }, required: ["tracker_sha256", "proposal_sha256", "candidate"] } },
  { name: "generate_watch_digest", description: "Summarize tracker entries checked or dated since a YYYY-MM-DD date.", inputSchema: { type: "object", properties: { since: { type: "string" }, limit: { type: "integer" } } } },
  { name: "suggest_article_candidates", description: "Rank tracker entries as possible Clearon article candidates using transparent heuristics.", inputSchema: { type: "object", properties: { limit: { type: "integer" }, include_published: { type: "boolean" } } } }
];

const handlers = { list_watch_items: listWatchItems, find_duplicate_development: findDuplicateDevelopment, propose_tracker_update: proposeTrackerUpdate, apply_tracker_update: applyTrackerUpdate, generate_watch_digest: generateWatchDigest, suggest_article_candidates: suggestArticleCandidates };

function write(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }
function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") return write({ jsonrpc: "2.0", id, result: { protocolVersion, serverInfo: { name: "ai-legal-watch-mcp", version: "0.1.0" }, capabilities: { tools: {} } } });
  if (method === "ping") return write({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return write({ jsonrpc: "2.0", id, result: { tools } });
  if (["resources/list", "resources/templates/list", "prompts/list"].includes(method)) return write({ jsonrpc: "2.0", id, result: method === "resources/templates/list" ? { resourceTemplates: [] } : method === "resources/list" ? { resources: [] } : { prompts: [] } });
  if (["notifications/initialized", "notifications/cancelled", "notifications/progress"].includes(method)) return;
  if (method === "tools/call") {
    const handler = handlers[params?.name];
    if (!handler) return write({ jsonrpc: "2.0", id, result: fail(`Unknown tool: ${params?.name}`) });
    return Promise.resolve(handler(params.arguments || {})).then((result) => write({ jsonrpc: "2.0", id, result })).catch((error) => write({ jsonrpc: "2.0", id, result: fail(error.message) }));
  }
  write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buffer = "";
const maxInputBytes = 10 * 1024 * 1024;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (Buffer.byteLength(buffer, "utf8") > maxInputBytes) { buffer = ""; return write({ jsonrpc: "2.0", error: { code: -32700, message: "MCP input exceeds the 10 MB limit" } }); }
  while (buffer.includes("\n")) {
    const index = buffer.indexOf("\n");
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (error) { write({ jsonrpc: "2.0", error: { code: -32700, message: error.message } }); }
  }
});
process.stdin.resume();
