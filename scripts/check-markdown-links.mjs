import { access, glob, readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const contributorFiles = [
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "docs/CODING_STANDARDS.md",
  "docs/references/README.md",
  ".github/pull_request_template.md",
];
const adrRoot = resolve(root, "docs", "adr");
const specsRoot = resolve(root, "docs", "specs");
const markdownLink = /\]\(([^)]+)\)/gu;

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function collectMarkdown(path) {
  const entries = await readdir(path, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) files.push(...(await collectMarkdown(child)));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(child);
  }
  return files;
}

function prose(text) {
  return text.replace(/^ {0,3}(```|~~~).*?^ {0,3}\1[ \t]*$/gmsu, "");
}

const headings = new Map();
async function anchors(path) {
  if (headings.has(path)) return headings.get(path);
  const ids = new Set();
  const text = prose(await readFile(path, "utf8"));
  for (const [, title] of text.matchAll(/^ {0,3}#{1,6}[ \t]+(.+)$/gmu)) {
    const slug = title
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]+\)/gu, "$1")
      .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
      .replaceAll(" ", "-");
    let id = slug;
    for (let suffix = 1; ids.has(id); suffix++) id = `${slug}-${suffix}`;
    ids.add(id);
  }
  headings.set(path, ids);
  return ids;
}

// Resolve each brace alternative independently so one real file cannot hide a typo.
function matrixPatterns(reference) {
  const choice = /\{([^{}]+)\}/u.exec(reference);
  if (!choice) return [reference];
  return choice[1]
    .split(",")
    .flatMap((part) => matrixPatterns(reference.replace(choice[0], part)));
}

async function matchesTest(pattern) {
  for await (const file of glob(pattern, { cwd: root, withFileTypes: true })) {
    if (file.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file.name))
      return true;
  }
  return false;
}

const files = [
  ...contributorFiles.map((name) => resolve(root, name)),
  ...(await collectMarkdown(resolve(root, "docs"))),
];
const failures = [];

for (const file of files) {
  const text = await readFile(file, "utf8");
  if (file === resolve(root, "docs/testing/contract-matrix.md")) {
    for (const [, reference] of text.matchAll(
      /`((?:apps|packages|worker|scripts|containers)\/[^`]+)`/gu,
    )) {
      if (reference.endsWith("/")) continue;
      for (const pattern of matrixPatterns(reference)) {
        if (!(await matchesTest(pattern)))
          failures.push(`contract-matrix.md -> ${pattern}`);
      }
    }
  }
  for (const match of text.matchAll(markdownLink)) {
    const target = match[1].trim().split(/\s/u, 1)[0].replace(/^<|>$/gu, "");
    if (!target || /^[a-z][a-z0-9+.-]*:/iu.test(target)) continue;
    const [address, section] = target.split("#");
    const path = address.split("?")[0];
    const destination = path
      ? resolve(file, "..", decodeURIComponent(path))
      : file;
    if (
      !(await exists(destination)) ||
      (section &&
        destination.endsWith(".md") &&
        !(await anchors(destination)).has(decodeURIComponent(section)))
    )
      failures.push(`${file.slice(root.length + 1)} -> ${target}`);
  }
}

const adrIndex = await readFile(resolve(adrRoot, "README.md"), "utf8");
const adrFiles = (await collectMarkdown(adrRoot)).filter(
  (file) => !["README.md", "adr.template.md"].includes(basename(file)),
);
for (const file of adrFiles) {
  const name = basename(file);
  const numbered = /^\d{4,}-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.md$/u.test(name);
  if (!numbered && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.md$/u.test(name)) {
    failures.push(
      `${name} must use a numbered decision or descriptive topic filename`,
    );
  }

  const text = await readFile(file, "utf8");
  if (!/^#\s+\S/mu.test(text)) {
    failures.push(`${name} must have a title`);
  } else if (!numbered && /^#\s+(?:ADR\s+)?\d+(?:\s|:|-)/mu.test(text)) {
    failures.push(`${name} must have an unnumbered topic title`);
  }
  // Original numbered ADRs can be a paragraph with optional status and no index.
  // Existing topic explanations keep their established status and navigation.
  if (numbered) continue;
  const status = /^Status:\s*`?(accepted|proposed)`?\s*$/imu.exec(text)?.[1];
  if (!status) {
    failures.push(`${name} must have Status: accepted or proposed`);
  }
  if (!adrIndex.includes(`(${name})`)) {
    failures.push(`${name} is missing from docs/adr/README.md`);
  }
}

const specsIndex = await readFile(resolve(specsRoot, "README.md"), "utf8");
const specFiles = (await collectMarkdown(specsRoot)).filter(
  (file) => !["README.md", "spec.template.md"].includes(basename(file)),
);
for (const file of specFiles) {
  const name = basename(file);
  const text = await readFile(file, "utf8");
  if (!/^#\s+\S/mu.test(text)) {
    failures.push(`${name} must have a title`);
  }
  if (!/^Status:\s*`?(accepted|proposed)`?\s*$/imu.test(text)) {
    failures.push(`${name} must have Status: accepted or proposed`);
  }
  if (!/^(?:Primary owner|Primary owners|Owners):\s*\S/imu.test(text)) {
    failures.push(`${name} must state ownership`);
  }
  if (!specsIndex.includes(`(${name})`)) {
    failures.push(`${name} is missing from docs/specs/README.md`);
  }
  if (name !== "agent-api.md" && /^Version:/imu.test(text)) {
    failures.push(
      `${name} must not declare a local Version without an independent protocol`,
    );
  }
}

if (failures.length > 0) {
  console.error("Documentation contract failures:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`Validated local Markdown links in ${files.length} files`);
}
