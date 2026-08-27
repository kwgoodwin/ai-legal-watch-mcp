import { hostname } from "node:os";
import { open, readFile, rename, rm, stat } from "node:fs/promises";

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function removeIfStale(lockPath, staleMs) {
  let metadata = null;
  let info;
  try {
    info = await stat(lockPath);
    metadata = JSON.parse(await readFile(lockPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return true;
  }
  const sameHost = metadata?.hostname === hostname();
  const ownerAlive = sameHost && processIsAlive(Number(metadata?.pid));
  const expired = info && Date.now() - info.mtimeMs > staleMs;
  if (ownerAlive || (!sameHost && !expired)) return false;
  try {
    const quarantined = `${lockPath}.${process.pid}.${Date.now()}.stale`;
    await rename(lockPath, quarantined);
    await rm(quarantined, { force: true });
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

export async function acquireFileLock(lockPath, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 1));
  const waitMs = Math.max(0, Number(options.waitMs || 0));
  const staleMs = Math.max(1000, Number(options.staleMs || 5 * 60_000));
  const busyMessage = options.busyMessage || "resource is currently being updated; retry later";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, hostname: hostname(), created_at: new Date().toISOString() })}\n`,
        "utf8"
      );
      await handle.sync();
      return async () => {
        await handle.close();
        await rm(lockPath, { force: true });
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error.code !== "EEXIST") throw error;
      if (await removeIfStale(lockPath, staleMs)) {
        attempt -= 1;
        continue;
      }
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw new Error(busyMessage);
}
