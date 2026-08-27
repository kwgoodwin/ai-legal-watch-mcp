import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const PUBLISHED_NEXT_ACTION = "Clearon article published:";
const PUBLIC_STATUSES = new Set(["published", "updated"]);
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "in", "into",
  "is", "it", "its", "of", "on", "or", "that", "the", "their", "this", "to", "under", "was",
  "what", "when", "which", "who", "why", "with", "ai"
]);

function tokens(value) {
  return new Set((String(value || "").toLowerCase().match(/[a-z0-9]+/g) || [])
    .filter((token) => token.length > 2 && !STOP_WORDS.has(token)));
}

function hasPublicationEvidence(item) {
  const statuses = [item.wordpress_status, item.linkedin_status, item.x_status].filter(Boolean);
  return statuses.length === 0 || statuses.some((status) => PUBLIC_STATUSES.has(status));
}

function isLikelySameArticle(record, item) {
  if (item?.content_type && item.content_type !== "article") return false;
  if (!hasPublicationEvidence(item)) return false;
  const candidateTokens = tokens(record?.topic);
  const archiveTokens = tokens(`${item?.slug || ""} ${item?.title || ""}`);
  if (candidateTokens.size < 3 || archiveTokens.size < 3) return false;
  const shared = [...candidateTokens].filter((token) => archiveTokens.has(token)).length;
  const smallerCoverage = shared / Math.min(candidateTokens.size, archiveTokens.size);
  const largerCoverage = shared / Math.max(candidateTokens.size, archiveTokens.size);
  return shared >= 5 && smallerCoverage >= 0.55 && largerCoverage >= 0.35;
}

async function loadArchiveItems(root) {
  const recordsRoot = path.join(root, "records");
  let entries;
  try {
    entries = await readdir(recordsRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const snapshotPath = path.join(recordsRoot, entry.name, "snapshot.json");
    const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
    items.push({
      slug: snapshot.slug || "",
      title: snapshot.title || "",
      content_type: snapshot.content_type || "",
      wordpress_status: snapshot.wordpress?.status || "",
      linkedin_status: snapshot.social?.linkedin?.status || "",
      x_status: snapshot.social?.x?.status || ""
    });
  }
  return items;
}

export async function filterPublishedCandidates(candidates, options = {}) {
  const {
    includePublished = false,
    archiveRoot = "",
    warn = () => {}
  } = options;
  if (includePublished) return candidates;
  const uncovered = candidates.filter((candidate) =>
    !String(candidate?.record?.next_action || "").trim().startsWith(PUBLISHED_NEXT_ACTION));
  if (!archiveRoot || uncovered.length === 0) return uncovered;
  try {
    const items = await loadArchiveItems(archiveRoot);
    return uncovered.filter((candidate) => !items.some((item) => isLikelySameArticle(candidate?.record, item)));
  } catch (error) {
    warn(`Archive check failed (failing open): ${error.message}`);
    return uncovered;
  }
}
