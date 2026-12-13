import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { originDirectory } from "./installation-state.js";

/** A lock older than this belongs to a process that did not finish. */
const UPDATE_LOCK_STALE_MS = 10 * 60_000;

/** True only when no process has `pid`; EPERM is another user's process. */
export function processExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** True only when the lock names a process that no longer runs. */
function holderExited(lock: string | undefined): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(lock ?? "") as { pid?: unknown }).pid;
  } catch {
    return false;
  }
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    processExited(pid)
  );
}

/**
 * Serializes one origin's updates; undefined when another process holds it.
 * A lock is stale once its holder has exited, or, when that cannot be told
 * (no pid, or a pid reused by another process), once it is older than
 * UPDATE_LOCK_STALE_MS. A stale lock is removed only while it still holds
 * what was read before it was judged, so a process taking it over does not
 * remove the fresh lock another one just wrote. The window left between that
 * re-read and the removal can at worst run two rounds at once, which write
 * the same release.
 */
async function lock(directory: string, now: Date) {
  const path = join(directory, "update.lock");
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(
        path,
        `${JSON.stringify({ token, pid: process.pid, at: now.toISOString() })}\n`,
        { mode: 0o600, flag: "wx" },
      );
      return async () => {
        if ((await readFile(path, "utf8").catch(() => "")).includes(token))
          await rm(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const seen = await readFile(path, "utf8").catch(() => undefined);
      const held = await stat(path).catch(() => undefined);
      if (
        held &&
        now.getTime() - held.mtimeMs <= UPDATE_LOCK_STALE_MS &&
        !holderExited(seen)
      )
        return undefined;
      if (
        seen !== undefined &&
        (await readFile(path, "utf8").catch(() => undefined)) === seen
      )
        await rm(path, { force: true });
    }
  }
  return undefined;
}

/** Serialize shared bundles, launcher and host settings as well as older per-site updaters. */
export async function lockInstallation(
  root: string,
  serverName: string,
  now = new Date(),
) {
  const directory = originDirectory(root, serverName);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const shared = await lock(root, now);
  if (!shared) return undefined;
  const site = await lock(directory, now).catch(async (error: unknown) => {
    await shared();
    throw error;
  });
  if (!site) {
    await shared();
    return undefined;
  }
  return async () => {
    try {
      await site();
    } finally {
      await shared();
    }
  };
}
