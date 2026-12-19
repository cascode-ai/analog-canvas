#!/usr/bin/env node
// Download public Gallery circuits, community and reference datasets, with
// their full Projects: every one, or those a filter or a Gallery wall link
// selects. No account, key or install: Node 18 or newer only.
// Usage policy: check revision rights before reuse
// (docs/specs/community-gallery.md#crawlers-ai-and-floods).
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const USAGE = `Usage: node gallery-download.mjs [OUT_DIR] [options]

Writes OUT_DIR/index.json (the selected circuits' summaries, oldest first)
and OUT_DIR/entries/<id>.json ({entry, projectText, simulationCheck?, rights?, supplements?}). OUT_DIR defaults to
gallery-download. Without a filter, every public circuit.

  --source KEY       one reference dataset (keys: GET /api/gallery/sources),
                     or community for the community's circuits alone
  --q TEXT           words in a name, byline, description or tag
  --tags A,B         any of these tags
  --author NAME      one byline, in any letter case; one no circuit
                     carries is reported and exits 1
  --parts 0-5,6-10   any of these sizes in parts
  --netlistable 1|0  only circuits that extract to a netlist, or that do not
  --verified 1       only human-verified circuits
  --sim 1            only circuits with a public Sim mark
  --subcomponents 1|0  only subcomponents (1), or hide subcomponents (0)
  --url LINK         the filters of a Gallery wall link; flags override it
  --max N            at most N circuits
  --concurrency N    parallel downloads (default 32; no fixed request pacing)
  --base URL         the site; default the --url link's, else
                     https://analog-canvas.tokenzhang.com

Use index.json as the active set. Full runs move unmodified, managed delistings into retired folders. Filtered runs leave other files alone. A rerun keeps a circuit already on disk only if its file is whole, and
downloads the rest. It ends with counts and exits 1 if any circuit failed.`;

const DEFAULT_BASE = "https://analog-canvas.tokenzhang.com";

export class UsageError extends Error {}

/** A wall link's parameter, by the name the list API reads it under. */
const WALL_TO_API = {
  source: "source",
  q: "q",
  tags: "tags",
  author: "author",
  owner: "owner",
  parts: "parts",
  netlist: "netlistable",
  reference: "reference",
  ai: "ai",
  sim: "sim",
  verified: "verified",
  tier: "tier",
  subcomponents: "subcomponents",
};

/**
 * The list filters a Gallery wall link selects (apps/editor/src/
 * gallery-filters.ts), named as GET /api/gallery reads them. A link to a
 * signed-in reader's own slice cannot be read signed out, so it is refused.
 */
export function wallLinkParams(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new UsageError(`--url: not a link: ${link}`);
  }
  const { searchParams } = url;
  if (searchParams.get("view") === "shelf")
    throw new UsageError("--url: a shelf is private; give a Gallery wall link");
  for (const name of ["liked", "attention"])
    if (searchParams.get(name) === "1")
      throw new UsageError(
        `--url: ${name}=1 narrows to a signed-in reader's circuits; this script reads signed out`,
      );
  const params = new URLSearchParams();
  for (const [wall, api] of Object.entries(WALL_TO_API)) {
    const value = searchParams.get(wall)?.trim();
    if (value) params.set(api, value);
  }
  // An account narrows by its id; its byline then only labels the wall.
  if (params.has("owner")) params.delete("author");
  return params;
}

/** Arguments to what to download, where and from where. */
export function parseArgs(argv) {
  const args = [...argv];
  const option = (name) => {
    const at = args.indexOf(name);
    if (at < 0) return undefined;
    const value = args[at + 1];
    if (value === undefined || value.startsWith("--"))
      throw new UsageError(`${name} needs a value`);
    args.splice(at, 2);
    return value;
  };
  const link = option("--url");
  const params = link ? wallLinkParams(link) : new URLSearchParams();
  for (const name of [
    "source",
    "q",
    "tags",
    "author",
    "parts",
    "netlistable",
    "subcomponents",
    "sim",
  ]) {
    const value = option(`--${name}`)?.trim();
    if (value) params.set(name, value);
  }
  const verifiedFlag = option("--verified")?.trim();
  if (verifiedFlag !== undefined) {
    params.delete("tier");
    params.set("verified", verifiedFlag);
  }
  if (params.has("verified") && params.get("verified") !== "1")
    throw new UsageError("--verified takes 1");
  if (
    params.has("tier") &&
    !["verified", "netlist", "all"].includes(params.get("tier"))
  )
    throw new UsageError("--url: tier takes verified, netlist or all");
  if (params.has("sim") && params.get("sim") !== "1")
    throw new UsageError("--sim takes 1");
  if (params.has("netlistable") && !/^[01]$/u.test(params.get("netlistable")))
    throw new UsageError("--netlistable takes 1 or 0");
  if (
    params.has("subcomponents") &&
    !/^[01]$/u.test(params.get("subcomponents"))
  )
    throw new UsageError("--subcomponents takes 1 or 0");
  if (
    params.has("parts") &&
    !/^\d{1,4}-\d{0,4}(,\d{1,4}-\d{0,4})*$/u.test(params.get("parts"))
  )
    throw new UsageError("--parts takes sizes such as 0-5,6-10,26-");
  const maxText = option("--max");
  const max = maxText === undefined ? Infinity : Number(maxText);
  if (!(max > 0)) throw new UsageError("--max takes a positive number");
  const concurrency = Number(option("--concurrency") ?? 32);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new UsageError("--concurrency takes a positive integer");
  const base = (
    option("--base") ?? (link ? new URL(link).origin : DEFAULT_BASE)
  ).replace(/\/+$/u, "");
  const unknown = args.find((arg) => arg.startsWith("-"));
  if (unknown) throw new UsageError(`unknown option ${unknown}`);
  if (args.length > 1) throw new UsageError("one OUT_DIR at most");
  return { out: args[0] ?? "gallery-download", params, max, base, concurrency };
}

/** Whether a saved entry file is whole: it parses, names its id, has a Project. */
export function wholeEntry(text, id, revision, publicSimulation) {
  try {
    const saved = JSON.parse(text);
    return (
      saved?.entry?.id === id &&
      (revision === undefined ||
        saved.entry.publicationRevision === revision) &&
      (publicSimulation === undefined ||
        saved.entry.publicSimulation === publicSimulation) &&
      typeof saved.projectText === "string" &&
      saved.projectText.length > 0
    );
  } catch {
    return false;
  }
}

/** Write a file whole or not at all: a temporary file, then a rename. */
function writeWhole(file, text) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, text, { flag: "wx" });
  renameSync(temp, file);
}

const digest = (text) => createHash("sha256").update(text).digest("hex");
function regular(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile())
    throw new Error("Expected a regular download file");
  return Boolean(stat);
}
function managedFiles(out, base) {
  const path = join(out, ".gallery-files.json");
  const prior = regular(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (prior.base && prior.base !== base)
    throw new Error("Choose a separate directory per site");
  const hashes = new Map(Object.entries(prior.hashes ?? {}));
  return {
    hashes,
    finish(active, full) {
      if (full)
        for (const [id, hash] of hashes) {
          if (active.has(id) || !/^[\w-]+$/u.test(id)) continue;
          const file = join(out, "entries", id + ".json");
          if (regular(file) && digest(readFileSync(file)) === hash)
            renameSync(
              file,
              join(mkdtempSync(join(out, "retired-")), id + ".json"),
            );
          else if (regular(file)) continue;
          hashes.delete(id);
        }
      writeWhole(
        path,
        JSON.stringify({ base, hashes: Object.fromEntries(hashes) }),
      );
    },
  };
}
class RequestError extends Error {}

/** GETs without fixed pacing; network, 408, 429 and 5xx are retried. */
function reader(base) {
  return async function get(path) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(base + path).catch(() => null);
      const text = response ? await response.text().catch(() => null) : null;
      if (response?.ok && text !== null) {
        try {
          return JSON.parse(text);
        } catch {
          // An unreadable reply is retried like a dropped one.
        }
      }
      const status = response?.status ?? 0;
      const transient =
        !response ||
        response.ok ||
        [408, 429].includes(status) ||
        status >= 500;
      if (!transient || attempt === 5)
        throw new RequestError(
          `${path}: ${
            !response
              ? "network error"
              : response.ok
                ? "unreadable reply"
                : `${status} ${(text ?? "").trim().slice(0, 300)}`
          }`,
        );
      const retryAfter = Number(response?.headers.get("retry-after"));
      await new Promise((done) =>
        setTimeout(done, (retryAfter > 0 ? retryAfter : 2 ** attempt) * 1000),
      );
    }
  };
}

/**
 * Why --author selected nothing: the bylines the other filters select that
 * contain it, ignoring letter case, from the first page's `authors`.
 */
async function unknownAuthor(get, params, author) {
  const others = new URLSearchParams(params);
  others.delete("author");
  others.set("limit", "1");
  const reply = await get(`/api/gallery?${others}`).catch(() => null);
  const wanted = author.toLowerCase();
  const near = (Array.isArray(reply?.authors) ? reply.authors : [])
    .map((each) => each?.author)
    .filter(
      (name) => typeof name === "string" && name.toLowerCase().includes(wanted),
    );
  const narrowed = [...others.keys()].some((key) => key !== "limit");
  return `No public circuit ${narrowed ? "under the other filters " : ""}has the byline "${author}".${
    near.length > 0
      ? ` Bylines containing it: ${[...new Set(near)].slice(0, 10).join(", ")}.`
      : ""
  }`;
}

export async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { out, params, max, base, concurrency } = options;
  const get = reader(base);

  // A dataset key the site does not know would be no filter at all on an
  // older server (#2149), so it is checked against the site's own list.
  const source = params.get("source");
  if (source && source !== "community") {
    const known = await get("/api/gallery/sources").catch(() => null);
    const keys = Array.isArray(known?.sources)
      ? known.sources.map((each) => each.key)
      : null;
    if (keys && !keys.includes(source)) {
      console.error(
        `Unknown --source ${source}. Datasets: ${keys.join(", ")}, or community.`,
      );
      return 1;
    }
  }

  mkdirSync(join(out, "entries"), { recursive: true });
  if (!lstatSync(join(out, "entries")).isDirectory())
    throw new Error("Expected a local directory");
  const owned = managedFiles(out, base);
  const index = [];
  const listed = new Set();
  let cursor = "";
  try {
    do {
      const page = new URLSearchParams(params);
      page.set("limit", "60");
      page.set("order", "oldest");
      if (cursor) page.set("cursor", cursor);
      const reply = await get(`/api/gallery?${page}`);
      for (const entry of reply.entries ?? [])
        if (
          entry.rights?.mode !== "showcase" &&
          !entry.rights?.withdrawn &&
          !listed.has(entry.id)
        ) {
          listed.add(entry.id);
          index.push(entry);
        }
      cursor = typeof reply.nextCursor === "string" ? reply.nextCursor : "";
      process.stdout.write(`\rlisted ${index.length}`);
    } while (cursor && index.length < max);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    console.error(`\nThe list failed: ${error.message}`);
    return 1;
  }
  console.log();
  // A byline no circuit carries would download nothing and say nothing
  // (#2345), so it is reported with the bylines the other filters select.
  const author = params.get("author");
  if (index.length === 0 && author) {
    console.error(await unknownAuthor(get, params, author));
    return 1;
  }
  index.length = Math.min(index.length, max);
  const completed = new Set();

  let downloaded = 0;
  let skipped = 0;
  const failed = [];
  const queue = [...index];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let tile; (tile = queue.shift());) {
        const { id, publicationRevision, publicSimulation } = tile;
        try {
          if (!/^[\w-]+$/u.test(id)) throw new Error("unexpected id");
          const file = join(out, "entries", `${id}.json`);
          const managed = owned.hashes.get(id);
          const cached =
            managed && regular(file) ? readFileSync(file, "utf8") : undefined;
          if (cached !== undefined && digest(cached) !== managed)
            throw new Error("Local changes preserved");
          const valid =
            cached &&
            publicationRevision !== undefined &&
            wholeEntry(cached, id, publicationRevision, publicSimulation);
          const saved = valid && JSON.parse(cached);
          if (
            saved?.rights &&
            // A parent can disappear or return without changing this entry.
            !saved.entry.sources?.length &&
            (!tile.rights ||
              JSON.stringify(tile.rights) === JSON.stringify(saved.rights))
          ) {
            skipped++;
          } else {
            const { entry, projectText, simulationCheck, rights, supplements } =
              await get(`/api/gallery/${id}?download=1`);
            const text = JSON.stringify({
              entry,
              projectText,
              simulationCheck,
              rights,
              supplements,
            });
            if (
              rights?.mode === "showcase" ||
              rights?.withdrawn ||
              (tile.rights &&
                JSON.stringify(tile.rights) !== JSON.stringify(rights))
            )
              throw new Error("Rights changed during download");
            if (!wholeEntry(text, id, publicationRevision, publicSimulation))
              throw new Error("reply without its Project");
            if (regular(file) && !owned.hashes.has(id))
              renameSync(
                file,
                join(mkdtempSync(join(out, "retired-")), id + ".json"),
              );
            if (text !== cached) writeWhole(file, text);
            owned.hashes.set(id, digest(text));
            downloaded++;
          }
          completed.add(id);
        } catch (error) {
          failed.push({ id, reason: error.message });
        }
        process.stdout.write(
          `\rread ${downloaded + skipped + failed.length} / ${index.length}`,
        );
      }
    }),
  );
  owned.finish(listed, !params.size && max === Infinity);
  writeWhole(
    join(out, "index.json"),
    JSON.stringify(index.filter((tile) => completed.has(tile.id))),
  );
  console.log(
    `\n${index.length} ${index.length === 1 ? "circuit" : "circuits"} in ${out}: ${downloaded} downloaded, ${skipped} already on disk, ${failed.length} failed`,
  );
  for (const { id, reason } of failed.slice(0, 20))
    console.error(`failed ${id}: ${reason}`);
  if (failed.length > 20) console.error(`…and ${failed.length - 20} more`);
  return failed.length > 0 ? 1 : 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  process.exitCode = await main(process.argv.slice(2));
