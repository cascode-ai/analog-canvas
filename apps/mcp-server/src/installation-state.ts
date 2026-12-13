import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Release {
  version: string;
  sha256: string;
}

function readPointer(text: string | undefined) {
  try {
    return JSON.parse(text ?? "") as { recoveredFrom?: unknown };
  } catch {
    return undefined;
  }
}

function asRelease(value: unknown): Release | undefined {
  const { version, sha256 } = (value ?? {}) as Partial<Release>;
  if (
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/u.test(version) &&
    typeof sha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(sha256)
  )
    return { version, sha256 };
  return undefined;
}

export function parseRelease(text: string | undefined) {
  return asRelease(readPointer(text));
}

export function bundleName(release: Release): string {
  return `${release.version}-${release.sha256.slice(0, 12)}`;
}
/** Where an installation keeps one origin's pointers and records. */
export function originDirectory(root: string, serverName: string): string {
  return join(root, "origins", serverName);
}

/** The releases `failed.json` names; an unreadable record names none. */
export function failedReleases(
  text: string | undefined,
): unknown[] | undefined {
  try {
    const failed = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(failed) ? failed : undefined;
  } catch {
    return undefined;
  }
}

/** One read model for launch eligibility, pairing headers and update decisions. */
export function installationState({
  root,
  serverName,
}: {
  root: string;
  serverName: string;
}) {
  const directory = originDirectory(root, serverName);
  function read(file: string) {
    try {
      return readFileSync(join(directory, file), "utf8");
    } catch {
      return undefined;
    }
  }
  const stored = readPointer(read("current.json"));
  const pointer = asRelease(stored);
  const recoveredFrom = asRelease(stored?.recoveredFrom);
  const previous = parseRelease(read("previous.json"));
  const failures = (failedReleases(read("failed.json")) ?? []).flatMap(
    (entry) => asRelease(entry) ?? [],
  );
  const quarantined = (release: Release) =>
    failures.some((f) => f.sha256 === release.sha256);
  function usable(release: Release | undefined) {
    if (!release || quarantined(release)) return undefined;
    try {
      if (
        statSync(
          join(root, "store", bundleName(release), "analog-canvas-mcp.mjs"),
        ).isFile()
      )
        return release;
    } catch {
      /* A missing entry is never staged. */
    }
    return undefined;
  }
  const installed =
    recoveredFrom && quarantined(recoveredFrom) ? recoveredFrom : pointer;
  const current = usable(pointer);
  return {
    installed,
    current,
    next: current ?? usable(previous),
    failed: failures.at(-1),
    quarantined,
  };
}
