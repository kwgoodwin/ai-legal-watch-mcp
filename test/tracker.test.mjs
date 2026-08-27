import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCsv, stringifyCsv } from "../lib/csv.mjs";
import { appendCandidate, canonicalUrl, duplicateMatches, HEADERS, isIsoDate, loadTracker, proposalFingerprint, validateCandidate } from "../lib/tracker.mjs";

const candidate = {
  checked_at_et: "2026-07-17 16:00",
  item_date: "2026-07-17",
  topic: "Test final holding",
  source: "Official Court",
  source_url: "https://court.example/opinion",
  clearon_status: "final holding",
  priority: "high",
  next_action: "consider article",
  notes: "The court entered a final judgment; this is not an allegation."
};

test("CSV round-trips commas, quotes, and newlines", () => {
  const record = { ...candidate, notes: "Line one, with comma\nLine two says \"final\"." };
  const text = stringifyCsv(HEADERS, [record]);
  assert.deepEqual(parseCsv(text).records, [record]);
});

test("CSV parser can repair legacy rows with unquoted next_action commas", () => {
  const text = `${HEADERS.join(",")}\n2026-07-17 10:00,2026-07-17,Legacy row,Official Source,https://example.com,tracker update,high,monitor guidance, rulemaking, and appeals,quoted notes are absent\n`;
  const parsed = parseCsv(text, { repairExtraFields: true });
  assert.equal(parsed.records[0].next_action, "monitor guidance, rulemaking, and appeals");
  assert.equal(parsed.records[0].notes, "quoted notes are absent");
  assert.deepEqual(parsed.warnings, [{
    row_number: 2,
    code: "legacy_unquoted_commas_repaired",
    original_field_count: 11,
    strategy: "Joined extra fields into next_action while preserving the final field as notes."
  }]);
});

test("candidate validation enforces legal status and official URL shape", () => {
  assert.deepEqual(validateCandidate(candidate), []);
  const errors = validateCandidate({ ...candidate, clearon_status: "published", source_url: "file:///tmp/a" });
  assert.equal(errors.length, 2);
});

test("date validation rejects impossible or incorrectly formatted dates", () => {
  assert.equal(isIsoDate("2026-07-17"), true);
  assert.equal(isIsoDate("2026-02-30"), false);
  assert.equal(isIsoDate("07/17/2026"), false);
  assert.match(validateCandidate({ ...candidate, item_date: "2026-02-30" })[0], /item_date/);
  assert.match(validateCandidate({ ...candidate, checked_at_et: "2026-07-17 29:99" })[0], /checked_at_et/);
});

test("URL normalization removes tracking parameters but retains substantive query identity", () => {
  assert.equal(canonicalUrl("https://court.example/docket?case=123&utm_source=x#top"), "https://court.example/docket?case=123");
  assert.notEqual(canonicalUrl("https://court.example/docket?case=123"), canonicalUrl("https://court.example/docket?case=456"));
  assert.notEqual(canonicalUrl("https://court.example/Case"), canonicalUrl("https://court.example/case"));
});

test("duplicates distinguish blocking duplicates from related source pages", () => {
  const matches = duplicateMatches([candidate], { ...candidate, source_url: "https://court.example/opinion/?utm_source=x#top" });
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].reasons, ["same_source_url", "same_topic_and_item_date"]);
  assert.equal(matches[0].blocking, true);

  const related = duplicateMatches([candidate], {
    ...candidate,
    item_date: "2026-07-18",
    topic: "Later development on the same docket",
    source_url: "https://court.example/opinion?utm_source=x"
  });
  assert.equal(related.length, 1);
  assert.deepEqual(related[0].reasons, ["same_source_url"]);
  assert.equal(related[0].blocking, false);
});

test("append requires current fingerprint, rejects blocking duplicates, and preserves legacy rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "legal-watch-mcp-"));
  const tracker = path.join(dir, "tracker.csv");
  const legacyLine = "2026-07-17 10:00,2026-07-17,Legacy row,Official Source,https://example.com,tracker update,high,monitor guidance, rulemaking, and appeals,quoted notes are absent\n";
  const legacyRaw = `${HEADERS.join(",")}\n${legacyLine}`;
  await writeFile(tracker, legacyRaw, "utf8");
  const initial = await loadTracker(tracker);
  const result = await appendCandidate(tracker, initial.sha256, proposalFingerprint(initial.sha256, candidate), candidate);
  assert.equal(result.row_number, 3);
  const written = await readFile(tracker, "utf8");
  assert.equal(written.startsWith(legacyRaw), true);
  assert.equal(parseCsv(written, { repairExtraFields: true }).records.length, 2);
  await assert.rejects(() => appendCandidate(tracker, initial.sha256, proposalFingerprint(initial.sha256, candidate), { ...candidate, topic: "Another" }), /Tracker changed after proposal|approved proposal fingerprint/);
  const current = await loadTracker(tracker);
  await assert.rejects(() => appendCandidate(tracker, current.sha256, proposalFingerprint(current.sha256, candidate), candidate), /Duplicate candidate/);
});

test("concurrent applies using one fingerprint cannot append twice", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "legal-watch-mcp-race-"));
  const tracker = path.join(dir, "tracker.csv");
  await writeFile(tracker, `${HEADERS.join(",")}\n`, "utf8");
  const initial = await loadTracker(tracker);
  const outcomes = await Promise.allSettled([
    appendCandidate(tracker, initial.sha256, proposalFingerprint(initial.sha256, candidate), candidate),
    appendCandidate(tracker, initial.sha256, proposalFingerprint(initial.sha256, candidate), candidate)
  ]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((result) => result.status === "rejected").length, 1);
  assert.equal((await loadTracker(tracker)).records.length, 1);
});

test("proposal fingerprint binds the exact candidate, not only the tracker revision", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "legal-watch-mcp-fingerprint-"));
  const tracker = path.join(dir, "tracker.csv");
  await writeFile(tracker, `${HEADERS.join(",")}\n`, "utf8");
  const initial = await loadTracker(tracker);
  const approvedFingerprint = proposalFingerprint(initial.sha256, candidate);
  await assert.rejects(
    () => appendCandidate(tracker, initial.sha256, approvedFingerprint, { ...candidate, topic: "Different valid topic" }),
    /approved proposal fingerprint/
  );
});
