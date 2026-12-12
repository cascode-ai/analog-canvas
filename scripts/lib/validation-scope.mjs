import { execFileSync } from "node:child_process";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** Resolve once, before rendering commands for another shell. */
export function resolveRange(args, cwd = process.cwd()) {
  const index = args.indexOf("--base");
  const workingCopy = args.includes("--working-copy");
  if (index >= 0 && (workingCopy || index !== args.lastIndexOf("--base"))) {
    throw new Error("Choose one --base <git-ref> or --working-copy.");
  }
  const ref = index < 0 ? "origin/main" : args[index + 1];
  if (!ref || ref.startsWith("-"))
    throw new Error("--base requires a Git ref.");
  if (ref === "HEAD") {
    throw new Error(
      "Ambiguous --base HEAD (Windows can drop ^). Use --base HEAD~1 for the last commit or --working-copy before committing.",
    );
  }
  const head = git(cwd, "rev-parse", "--verify", "HEAD").trim();
  if (workingCopy) return { base: head, head };
  try {
    const target = git(
      cwd,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ).trim();
    const base = git(cwd, "merge-base", target, head).trim();
    return { base, head };
  } catch (error) {
    throw new Error(
      `Cannot resolve --base ${ref} and its common ancestor with HEAD.`,
      { cause: error },
    );
  }
}

/** Keep committed paths distinguishable from incidental working-copy changes. */
export function collectChangedPaths(
  { base, head },
  { ignoredPaths = [], cwd = process.cwd() } = {},
) {
  const paths = (...args) =>
    git(cwd, ...args)
      .split("\0")
      .filter(Boolean);
  const diff = (...args) => paths("diff", "--name-only", "-z", ...args, "--");
  const committedPaths = base === head ? [] : diff(base, head);
  const workingPaths = [
    ...new Set([
      ...diff("--cached"),
      ...diff(),
      ...paths(
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        ...ignoredPaths.map((pattern) => `--exclude=${pattern}`),
      ),
    ]),
  ].sort();
  return { committedPaths, workingPaths };
}
