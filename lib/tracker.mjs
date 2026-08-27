import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "./file-lock.mjs";
import { parseCsv, stringifyCsvRecord } from "./csv.mjs";

export const HEADERS = [
  "checked_at_et", "item_date", "topic", "source", "source_url",
  "clearon_status", "priority", "next_action", "notes"
];

export const LEGAL_STATUSES = [
  "allegation", "investigation", "complaint filed", "preliminary ruling",
  "final holding", "appeal pending", "pending bill", "proposed legislation", "enacted law",
  "proposed regulation", "final regulation", "guidance", "court rule",
  "professional responsibility", "enforcement order", "settlement"
];

export const STATUS_DEFINITIONS = {
  allegation: "A reported or asserted claim that has not been adjudicated and is not better classified by a filed complaint.",
  investigation: "An announced inquiry or compulsory information-gathering process without a filed enforcement complaint.",
  "complaint filed": "A civil, administrative, or enforcement complaint has been filed; allegations remain unproven.",
  "preliminary ruling": "A non-final judicial ruling, including a preliminary injunction or interlocutory order.",
  "final holding": "A final merits holding by the deciding court, subject to any stated appeal posture.",
  "appeal pending": "An appeal has been filed or officially docketed and remains unresolved.",
  "proposed legislation": "A legislative proposal has been announced or published but has not been formally introduced as a pending bill.",
  "pending bill": "A bill has been formally introduced and has not been enacted or finally rejected.",
  "enacted law": "Legislation has completed enactment; note effective dates separately.",
  "proposed regulation": "A proposed rule or formal rulemaking text is open or pending and is not yet final.",
  "final regulation": "A regulation has been finally adopted; note publication and effective dates separately.",
  guidance: "Official nonbinding or interpretive agency guidance.",
  "court rule": "A formally adopted rule governing court procedure or practice.",
  "professional responsibility": "A formal ethics or professional-responsibility development not better classified as a court rule.",
  "enforcement order": "A final agency or court enforcement order, excluding a negotiated settlement.",
  settlement: "A consent order, settlement, or negotiated resolution without a litigated final holding."
};

export const WORKFLOW_STATUSES = [
  "published", "not published", "monitoring", "draft",
  "roundup coverage likely", "covered in litigation-practice tracker",
  "reviewed-no table change", "implementation update", "tracker update"
];

export const CLEARON_STATUSES = [...LEGAL_STATUSES, ...WORKFLOW_STATUSES];

export const PRIORITIES = ["low", "medium", "high", "urgent"];

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function proposalFingerprint(trackerSha256, candidate) {
  return sha256(JSON.stringify({ tracker_sha256: trackerSha256, candidate }));
}

export async function loadTracker(trackerPath) {
  const raw = await readFile(trackerPath, "utf8");
  const parsed = parseCsv(raw, { repairExtraFields: true });
  const missing = HEADERS.filter((header) => !parsed.headers.includes(header));
  if (missing.length) throw new Error(`Tracker is missing required columns: ${missing.join(", ")}`);
  for (const warning of parsed.warnings) {
    const record = parsed.records[warning.row_number - 2];
    if (!/^https?:\/\//i.test(record.source_url) || !PRIORITIES.includes(record.priority)) {
      throw new Error(`Malformed CSV: row ${warning.row_number} could not be repaired safely.`);
    }
  }
  return { ...parsed, raw, sha256: sha256(raw) };
}

export function normalize(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function canonicalUrl(value) {
  try {
    const url = new URL(String(value));
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.toString().replace(/\/$/, "");
  } catch {
    return normalize(value).replace(/\/$/, "");
  }
}

export function duplicateMatches(records, candidate) {
  const topic = normalize(candidate.topic);
  const itemDate = normalize(candidate.item_date);
  const url = canonicalUrl(candidate.source_url);
  return records.flatMap((record, index) => {
    const reasons = [];
    const sameUrl = url && canonicalUrl(record.source_url) === url;
    const sameDate = itemDate && normalize(record.item_date) === itemDate;
    const sameTopicDate = topic && normalize(record.topic) === topic && sameDate;
    if (sameUrl) reasons.push("same_source_url");
    if (sameTopicDate) {
      reasons.push("same_topic_and_item_date");
    }
    if (sameUrl && sameDate && !sameTopicDate) reasons.push("same_source_url_and_item_date");
    const blocking = Boolean(sameTopicDate || (sameUrl && sameDate));
    return reasons.length ? [{ row_number: index + 2, reasons, blocking, record }] : [];
  });
}

export function blockingDuplicateMatches(records, candidate) {
  return duplicateMatches(records, candidate).filter((match) => match.blocking);
}

export function validateCandidate(candidate) {
  const errors = [];
  for (const header of HEADERS) if (!String(candidate?.[header] ?? "").trim()) errors.push(`${header} is required`);
  if (candidate?.clearon_status && !LEGAL_STATUSES.includes(candidate.clearon_status)) {
    errors.push(`clearon_status for new rows must be a legal classification: ${LEGAL_STATUSES.join(", ")}`);
  }
  if (candidate?.priority && !PRIORITIES.includes(candidate.priority)) {
    errors.push(`priority must be one of: ${PRIORITIES.join(", ")}`);
  }
  if (candidate?.item_date && !isIsoDate(candidate.item_date)) errors.push("item_date must be a valid YYYY-MM-DD date");
  if (candidate?.checked_at_et) {
    const match = candidate.checked_at_et.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/);
    if (!match || !isIsoDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59) errors.push("checked_at_et must be a valid YYYY-MM-DD HH:MM timestamp");
  }
  if (candidate?.source_url) {
    try {
      const url = new URL(candidate.source_url);
      if (!["http:", "https:"].includes(url.protocol)) errors.push("source_url must use http or https");
    } catch {
      errors.push("source_url must be a valid URL");
    }
  }
  return errors;
}

export function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

async function acquireTrackerLock(trackerPath) {
  const lockPath = `${trackerPath}.lock`;
  return acquireFileLock(lockPath, { attempts: 50, waitMs: 20, busyMessage: `Tracker is busy; retry the proposal and apply sequence: ${lockPath}` });
}

export async function appendCandidate(trackerPath, expectedSha, expectedProposalSha, candidate) {
  await mkdir(path.dirname(trackerPath), { recursive: true });
  const release = await acquireTrackerLock(trackerPath);
  try {
    const tracker = await loadTracker(trackerPath);
    if (tracker.sha256 !== expectedSha) throw new Error("Tracker changed after proposal; generate a fresh proposal.");
    if (proposalFingerprint(expectedSha, candidate) !== expectedProposalSha) throw new Error("Candidate does not match the approved proposal fingerprint.");
    const errors = validateCandidate(candidate);
    if (errors.length) throw new Error(`Invalid candidate: ${errors.join("; ")}`);
    const duplicates = blockingDuplicateMatches(tracker.records, candidate);
    if (duplicates.length) throw new Error(`Duplicate candidate detected at row(s): ${duplicates.map((m) => m.row_number).join(", ")}`);

    const rowText = stringifyCsvRecord(tracker.headers, candidate);
    const appendText = tracker.raw.endsWith("\n") ? rowText : `\r\n${rowText}`;
    const handle = await open(trackerPath, "a", 0o600);
    try { await handle.write(appendText, null, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    return { row_number: tracker.records.length + 2, sha256: sha256(`${tracker.raw}${appendText}`), candidate };
  } finally {
    await release();
  }
}
