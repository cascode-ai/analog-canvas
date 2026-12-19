import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  parseArgs,
  UsageError,
  wallLinkParams,
  wholeEntry,
} from "./gallery-download.mjs";

const script = fileURLToPath(
  new URL("./gallery-download.mjs", import.meta.url),
);

describe("a Gallery wall link", () => {
  it("names the list API's filters, netlist as netlistable", () => {
    expect(
      wallLinkParams(
        "https://analog-canvas.tokenzhang.com/?source=amsnet&q=common+gate&netlist=1&parts=0-5,6-10&tags=bias,ota&author=Lu+Jie&ai=dataset&reference=0&subcomponents=0&view=gallery&entry=x&utm=y",
      ).toString(),
    ).toBe(
      "source=amsnet&q=common+gate&tags=bias%2Cota&author=Lu+Jie&parts=0-5%2C6-10&netlistable=1&reference=0&ai=dataset&subcomponents=0",
    );
    // An account narrows by its id; the byline only labels it.
    expect(
      wallLinkParams("https://x.test/?owner=u1&author=Old").toString(),
    ).toBe("owner=u1");
  });

  it("carries the public Sim filter from a wall link or command line", () => {
    expect(wallLinkParams("https://x.test/?sim=1").get("sim")).toBe("1");
    expect(parseArgs(["--sim", "1"]).params.get("sim")).toBe("1");
    expect(() => parseArgs(["--sim", "yes"])).toThrow(UsageError);
  });

  it("carries Verified and tier filters from a wall link or --verified 1", () => {
    expect(wallLinkParams("https://x.test/?verified=1").toString()).toBe(
      "verified=1",
    );
    expect(wallLinkParams("https://x.test/?tier=verified").toString()).toBe(
      "tier=verified",
    );
    expect(wallLinkParams("https://x.test/?tier=netlist").toString()).toBe(
      "tier=netlist",
    );
    expect(wallLinkParams("https://x.test/?tier=all").toString()).toBe(
      "tier=all",
    );
    expect(parseArgs(["--verified", "1"]).params.toString()).toBe("verified=1");
    expect(
      parseArgs([
        "--url",
        "https://x.test/?tier=netlist&tags=ota",
        "--verified",
        "1",
      ]).params.toString(),
    ).toBe("tags=ota&verified=1");
    expect(() => parseArgs(["--verified", "0"])).toThrow(UsageError);
    expect(() => parseArgs(["--verified", "yes"])).toThrow(UsageError);
    expect(() => parseArgs(["--url", "https://x.test/?tier=invalid"])).toThrow(
      UsageError,
    );
  });

  it("is refused when it needs a signed-in reader", () => {
    for (const link of [
      "https://x.test/?liked=1",
      "https://x.test/?attention=1&reason=unrouted",
      "https://x.test/?view=shelf",
      "not a link",
    ])
      expect(() => wallLinkParams(link)).toThrow(UsageError);
  });
});

describe("the arguments", () => {
  it("default to everything from the site into gallery-download", () => {
    const { out, params, max, base } = parseArgs([]);
    expect([out, params.toString(), max, base]).toEqual([
      "gallery-download",
      "",
      Infinity,
      "https://analog-canvas.tokenzhang.com",
    ]);
  });

  it("let flags override a link, whose site is the default base", () => {
    const { out, params, base } = parseArgs([
      "out",
      "--url",
      "http://127.0.0.1:9/?source=circuitthink&parts=6-10&netlist=0",
      "--netlistable",
      "1",
      "--tags",
      "bias",
    ]);
    expect([out, params.toString(), base]).toEqual([
      "out",
      "source=circuitthink&parts=6-10&netlistable=1&tags=bias",
      "http://127.0.0.1:9",
    ]);
  });

  it("refuse what they cannot mean", () => {
    for (const argv of [
      ["--netlistable", "yes"],
      ["--subcomponents", "all"],
      ["--parts", "small"],
      ["--max", "0"],
      ["--concurrency", "0"],
      ["--concurrency", "1.5"],
      ["--concurrency", "Infinity"],
      ["--source"],
      ["--tag", "bias"],
      ["a", "b"],
    ])
      expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

it("keeps a saved circuit only if its file is whole", () => {
  const whole = JSON.stringify({ entry: { id: "a" }, projectText: "{}" });
  expect(wholeEntry(whole, "a")).toBe(true);
  expect(wholeEntry(whole.slice(0, 20), "a")).toBe(false);
  expect(wholeEntry(whole, "b")).toBe(false);
  const saved = JSON.stringify({
    entry: { id: "a", publicationRevision: 5, publicSimulation: true },
    projectText: "{}",
    simulationCheck: null,
  });
  expect(wholeEntry(saved, "a", 5, true)).toBe(true);
  expect(wholeEntry(saved, "a", 6, true)).toBe(false);
  expect(wholeEntry(saved, "a", 5, false)).toBe(false);
  expect(
    wholeEntry(JSON.stringify({ entry: { id: "a" }, projectText: "" }), "a"),
  ).toBe(false);
});

/** A list entry as GET /api/gallery sends it (worker/gallery-store.ts). */
function summary(id, minute) {
  return {
    curationRevision: 0,
    id,
    name: `Circuit ${id}`,
    author: "Ada",
    ownerUserId: null,
    description: "",
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString(),
    previewRevision: `rev-${id}`,
    schemaVersion: 78,
    tags: [],
    netlistable: true,
    componentCount: 3,
    likes: 0,
    likedByViewer: false,
  };
}

const projectOf = (id) => JSON.stringify({ format: "icproj", id });

const cleanups = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/**
 * The Gallery's public reads in the Worker's shapes: the keyset list, one
 * circuit, and the datasets. `refuse` may answer a request first.
 */
async function gallery(entries, refuse = () => null) {
  const asked = [];
  const server = createServer((request, response) => {
    void answer(request, response).catch((error) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  async function answer(request, response) {
    const url = new URL(request.url, "http://local");
    asked.push(url.pathname + url.search);
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const refused = await refuse(url);
    if (refused) return send(refused.status, refused.body);
    if (url.pathname === "/api/gallery/sources")
      return send(200, {
        sources: [
          { key: "circuitthink", prefix: "ct", name: "CircuitThink", count: 1 },
        ],
      });
    if (url.pathname === "/api/gallery") {
      const limit = Number(url.searchParams.get("limit") ?? 60);
      const cursor = url.searchParams.get("cursor");
      const start = cursor
        ? entries.findIndex((entry) => entry.id === cursor.split("|")[1]) + 1
        : 0;
      const page = entries.slice(start, start + limit);
      const last = page.at(-1);
      return send(200, {
        entries: page,
        nextCursor:
          start + limit < entries.length && last
            ? `o${last.createdAt}|${last.id}`
            : null,
        ...(cursor ? {} : { total: entries.length, authors: [] }),
      });
    }
    const id = url.pathname.split("/")[3];
    const entry = entries.find((each) => each.id === id);
    if (!entry) return send(404, { error: "not-found" });
    return send(200, {
      entry,
      status: "public",
      ownerUserId: null,
      projectText: projectOf(id),
    });
  }
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, asked };
}

function outDir() {
  const dir = mkdtempSync(join(tmpdir(), "gallery-download-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args) {
  return new Promise((done) =>
    execFile(process.execPath, [script, ...args], (error, stdout, stderr) =>
      done({ code: error?.code ?? 0, stdout, stderr }),
    ),
  );
}

it("refreshes old files without revision rights, including whole Projects", async () => {
  const { base, asked } = await gallery([
    summary("a", 1),
    summary("b", 2),
    summary("c", 3),
  ]);
  const out = outDir();
  mkdirSync(join(out, "entries"));
  const whole = JSON.stringify({ entry: { id: "a" }, projectText: "{}" });
  writeFileSync(join(out, "entries", "a.json"), whole);

  writeFileSync(join(out, "entries", "b.json"), '{"entry":{"id":"b"},"proj');

  const { code, stdout } = await run([out, "--base", base]);
  expect(code).toBe(0);
  expect(stdout).toContain("3 downloaded, 0 already on disk, 0 failed");
  expect(asked).toContain("/api/gallery/a?download=1");

  for (const id of ["b", "c"])
    expect(
      JSON.parse(readFileSync(join(out, "entries", `${id}.json`), "utf8")),
    ).toEqual({
      entry: summary(id, id === "b" ? 2 : 3),
      projectText: projectOf(id),
    });
  expect(
    JSON.parse(readFileSync(join(out, "index.json"), "utf8")).map(
      ({ id }) => id,
    ),
  ).toEqual(["a", "b", "c"]);
});

it("refreshes source visibility on withdrawal and restore without a child edit", async () => {
  const child = {
    ...summary("child", 1),
    publicationRevision: 2,
    rights: { mode: "legacy", license: null },
  };
  const source = {
    kind: "branch",
    entryId: "parent",
    revisionId: "original",
    contributor: "Maker",
  };
  let visible = true;
  const { base } = await gallery([child], (url) =>
    url.pathname === "/api/gallery/child"
      ? {
          status: 200,
          body: {
            entry: {
              ...child,
              sources: [
                visible ? source : { kind: "branch", unavailable: true },
              ],
            },
            rights: child.rights,
            projectText: projectOf("child"),
          },
        }
      : null,
  );
  const out = outDir();
  const download = async (dir) => {
    expect((await run([dir, "--base", base])).code).toBe(0);
    return JSON.parse(readFileSync(join(dir, "entries", "child.json"), "utf8"));
  };
  expect((await download(out)).entry.sources).toEqual([source]);
  visible = false;
  expect(await download(out)).toEqual(await download(outDir()));
  visible = true;
  expect(await download(out)).toEqual(await download(outDir()));
});

it("keeps managed downloads only for matching revision and rights", async () => {
  const tile = {
    ...summary("a", 1),
    publicationRevision: 1,
    rights: { mode: "legacy", license: null },
  };
  const { base, asked } = await gallery([tile], (url) =>
    url.pathname === "/api/gallery/a"
      ? {
          status: 200,
          body: {
            entry: tile,
            rights: tile.rights,
            projectText: projectOf("a"),
          },
        }
      : null,
  );
  const out = outDir();
  const refresh = () => run([out, "--base", base]);
  expect((await refresh()).code).toBe(0);
  asked.length = 0;
  expect((await refresh()).stdout).toContain("0 downloaded, 1 already on disk");
  expect(asked).not.toContain("/api/gallery/a?download=1");
  tile.rights = {
    mode: "open-circuit",
    license: "CC0-1.0",
    originalAuthor: "Maker",
    scope: ["drawing"],
  };
  expect((await refresh()).code).toBe(0);
  expect(
    JSON.parse(readFileSync(join(out, "entries", "a.json"), "utf8")).rights,
  ).toEqual(tile.rights);
  tile.rights = { mode: "dataset", license: "MIT" };
  expect((await refresh()).stdout).toContain("1 downloaded");
  tile.publicationRevision++;
  expect((await refresh()).stdout).toContain("1 downloaded");
  const file = join(out, "entries", "a.json");
  writeFileSync(file, "local edits");
  expect((await refresh()).code).toBe(1);
  expect(readFileSync(file, "utf8")).toBe("local edits");
});
it("fails when a circuit cannot be read, naming it, after saving the rest", async () => {
  const { base } = await gallery(
    [summary("a", 1), summary("gone", 2)],
    (url) =>
      url.pathname === "/api/gallery/gone"
        ? { status: 404, body: { error: "not-found" } }
        : null,
  );
  const out = outDir();
  const { code, stdout, stderr } = await run([out, "--base", base]);
  expect(code).toBe(1);
  expect(stdout).toContain("1 downloaded, 0 already on disk, 1 failed");
  expect(stderr).toContain("failed gone:");
  expect(readdirSync(join(out, "entries"))).toEqual(["a.json"]);
});

it("lists only what a wall link selects, from the link's site", async () => {
  const { base, asked } = await gallery([summary("ct-001", 1)]);
  const out = outDir();
  const { code } = await run([
    out,
    "--url",
    `${base}/?source=circuitthink&netlist=1&parts=6-10&q=lna`,
  ]);
  expect(code).toBe(0);
  expect(asked.filter((path) => path.startsWith("/api/gallery?"))).toEqual([
    "/api/gallery?source=circuitthink&q=lna&parts=6-10&netlistable=1&limit=60&order=oldest",
  ]);
});

it("refuses a dataset the site does not have, by its list or by its answer", async () => {
  const listed = await gallery([summary("a", 1)]);
  const unknown = await run([
    outDir(),
    "--base",
    listed.base,
    "--source",
    "ams-net",
  ]);
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toContain(
    "Unknown --source ams-net. Datasets: circuitthink, or community.",
  );
  expect(listed.asked).toEqual(["/api/gallery/sources"]);

  const refused = await gallery([summary("a", 1)], (url) =>
    url.pathname === "/api/gallery/sources"
      ? { status: 404, body: { error: "not-found" } }
      : url.pathname === "/api/gallery"
        ? { status: 400, body: { error: "unknown-source" } }
        : null,
  );
  const answer = await run([outDir(), "--base", refused.base, "--source", "x"]);
  expect(answer.code).toBe(1);
  expect(answer.stderr).toContain("unknown-source");
});

it("downloads in the requested parallelism without spacing requests apart", async () => {
  const entries = Array.from({ length: 24 }, (_, index) =>
    summary(`e${index}`, index),
  );
  let active = 0;
  let peak = 0;
  const { base } = await gallery(entries, async (url) => {
    if (url.pathname === "/api/gallery") return null;
    active++;
    peak = Math.max(peak, active);
    await new Promise((done) => setTimeout(done, 50));
    active--;
    return null;
  });
  const out = outDir();
  const result = await run([out, "--base", base, "--concurrency", "8"]);
  expect(result.code).toBe(0);
  expect(peak).toBe(8);
  for (const entry of entries)
    expect(
      JSON.parse(
        readFileSync(join(out, "entries", `${entry.id}.json`), "utf8"),
      ),
    ).toEqual({ entry, projectText: projectOf(entry.id) });
});

it("reports a byline no circuit carries, with the bylines containing it (#2345)", async () => {
  const authors = [
    { author: "Zengchun Chen", ownerUserId: "u-chen", count: 2 },
    { author: "Ada", ownerUserId: null, count: 1 },
  ];
  const { base, asked } = await gallery([summary("a", 1)], (url) => {
    if (url.pathname !== "/api/gallery" || url.searchParams.get("cursor"))
      return null;
    // First pages as GET /api/gallery answers them: a byline matching no
    // circuit selects nothing; without it the other filters' bylines.
    return url.searchParams.has("author")
      ? {
          status: 200,
          body: { entries: [], nextCursor: null, total: 0, authors: [] },
        }
      : {
          status: 200,
          body: {
            entries: [summary("a", 1)],
            nextCursor: null,
            total: 1,
            authors,
          },
        };
  });
  const out = outDir();
  const missing = await run([out, "--base", base, "--author", "zengchun"]);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain(
    'No public circuit has the byline "zengchun". Bylines containing it: Zengchun Chen.',
  );
  expect(asked.filter((path) => path.startsWith("/api/gallery?"))).toEqual([
    "/api/gallery?author=zengchun&limit=60&order=oldest",
    "/api/gallery?limit=1",
  ]);
  expect(readdirSync(join(out, "entries"))).toEqual([]);

  const narrowed = await run([
    outDir(),
    "--base",
    base,
    "--author",
    "Nobody",
    "--tags",
    "bias",
  ]);
  expect(narrowed.code).toBe(1);
  expect(narrowed.stderr).toContain(
    'No public circuit under the other filters has the byline "Nobody".',
  );
  expect(narrowed.stderr).not.toContain("Bylines containing it");
});
