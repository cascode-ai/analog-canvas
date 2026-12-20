import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { it, expect } from "vitest";

const execFileAsync = promisify(execFile);

it("validates a complete visual audit without an origin, credential or writes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gallery-curation-"));
  try {
    const report = path.join(dir, "report.json");
    const row = {
      id: "circuit-1",
      previewRevision: "existing-revision",
      imageReviewed: true,
      tags: ["amplifier"],
      issues: [],
    };
    writeFileSync(report, JSON.stringify({ total: 1, entries: [row] }));
    const output = execFileSync(
      process.execPath,
      ["scripts/curate-gallery.mjs", "--report", report],
      { encoding: "utf8" },
    );
    expect(JSON.parse(output)).toEqual({
      reviewed: 1,
      needsAttention: 0,
      classifications: 0,
      mode: "validate-only",
    });
    for (const invalid of [
      { total: 1, entries: [{ ...row, imageReviewed: false }] },
      { total: 2, entries: [row] },
      {
        total: 1,
        entries: [
          {
            id: "circuit-1",
            previewRevision: "existing-revision",
            imageReviewed: true,
            addTags: ["ota", "ota"],
            preserveAttention: true,
          },
        ],
      },
      {
        total: 1,
        entries: [
          {
            id: "circuit-1",
            previewRevision: "existing-revision",
            imageReviewed: true,
            addTags: ["ota"],
            preserveAttention: true,
            issues: [{ kind: "overlap", detail: "not allowed" }],
          },
        ],
      },
    ]) {
      writeFileSync(report, JSON.stringify(invalid));
      expect(() =>
        execFileSync(
          process.execPath,
          ["scripts/curate-gallery.mjs", "--report", report],
          { stdio: "pipe" },
        ),
      ).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("points an apply without a credential at the MCP launcher's --run (#2832)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gallery-curation-"));
  try {
    const report = path.join(dir, "report.json");
    writeFileSync(report, JSON.stringify({ total: 0, entries: [] }));
    const env = { ...process.env, HOME: dir, USERPROFILE: dir };
    delete env.ANALOG_CANVAS_TOKEN;
    delete env.ANALOG_CANVAS_OWNER_TOKEN;
    let failure;
    try {
      execFileSync(
        process.execPath,
        [
          "scripts/curate-gallery.mjs",
          "--report",
          report,
          "--apply",
          "--origin",
          "https://canvas.test",
          "--receipt",
          path.join(dir, "receipt.jsonl"),
        ],
        { env, stdio: "pipe" },
      );
    } catch (error) {
      failure = String(error.stderr);
    }
    expect(failure).toMatch(/launcher\.mjs --run -- node/u);
    expect(failure).toContain("--cookie-file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("applies additive addTags with --token, preserves tag order and server-side attention, skips already-tagged, and guards overflow/conflicts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gallery-curation-apply-"));
  const patched = [];
  const entries = {
    "ag-10": {
      id: "ag-10",
      tags: ["custom legacy", "small signal model"],
      previewRevision: "rev-1",
      curationRevision: 2,
    },
    "ag-11": {
      id: "ag-11",
      tags: ["small signal model", "amplifier"],
      previewRevision: "rev-1",
      curationRevision: 1,
    },
    "ag-12": {
      id: "ag-12",
      tags: Array.from({ length: 12 }, (_, i) => `tag-${i}`),
      previewRevision: "rev-1",
      curationRevision: 0,
    },
    "ag-13": {
      id: "ag-13",
      tags: ["amplifier"],
      previewRevision: "rev-1",
      curationRevision: 3,
    },
  };
  const handleRequest = async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : null;
    const getMatch = /^\/api\/gallery\/([^/?]+)\?summary=1$/.exec(
      req.url ?? "",
    );
    if (req.method === "GET" && getMatch) {
      const entry = entries[getMatch[1]];
      if (!entry) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ entry }));
      return;
    }
    const patchMatch = /^\/api\/gallery\/([^/?]+)\/curation$/.exec(
      req.url ?? "",
    );
    if (req.method === "PATCH" && patchMatch) {
      patched.push({
        id: patchMatch[1],
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          entry: {
            id: patchMatch[1],
            tags: body.tags,
            curationRevision: body.expectedCurationRevision + 1,
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  };
  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const report = path.join(dir, "report.json");
    const receipt = path.join(dir, "receipt.jsonl");
    writeFileSync(
      report,
      JSON.stringify({
        total: 4,
        entries: [
          {
            id: "ag-10",
            previewRevision: "rev-1",
            imageReviewed: true,
            addTags: ["small signal model", "multi circuit"],
            preserveAttention: true,
          },
          {
            id: "ag-11",
            previewRevision: "rev-1",
            imageReviewed: true,
            addTags: ["small signal model"],
            preserveAttention: true,
          },
          {
            id: "ag-12",
            previewRevision: "rev-1",
            imageReviewed: true,
            addTags: ["multi circuit"],
            preserveAttention: true,
          },
          {
            id: "ag-13",
            previewRevision: "rev-1",
            imageReviewed: true,
            tags: ["buffer"],
            issues: [],
          },
        ],
      }),
    );
    const { stdout } = await execFileAsync(process.execPath, [
      "scripts/curate-gallery.mjs",
      "--report",
      report,
      "--apply",
      "--origin",
      `http://127.0.0.1:${port}`,
      "--token",
      "acot_test_token",
      "--concurrency",
      "2",
      "--receipt",
      receipt,
    ]);
    const lines = stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.at(-1)).toEqual({ applied: 1, skipped: 1, conflicts: 2 });
    expect(patched).toEqual([
      {
        id: "ag-10",
        auth: "Bearer acot_test_token",
        body: {
          tags: ["custom legacy", "small signal model", "multi circuit"],
          expectedPreviewRevision: "rev-1",
          expectedCurationRevision: 2,
          source: "visual-audit",
        },
      },
    ]);
    const receiptText = readFileSync(receipt, "utf8");
    expect(receiptText).toContain('"status":"applied"');
    expect(receiptText).toContain('"status":"tags-full"');
    expect(receiptText).toContain('"status":"changed-since-review"');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("writes classification-only items, never tags, and skips entries changed since the proposal", async () => {
  const { GALLERY_TAXONOMY_VERSION } =
    await import("../apps/editor/src/gallery-concepts.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "gallery-curation-class-"));
  const platform = {
    function: "adc",
    implementations: ["sar"],
    source: "agent",
    reviewed: false,
    by: "agent:test@1",
    at: "2026-12-20T00:00:00.000Z",
    taxonomyVersion: GALLERY_TAXONOMY_VERSION,
    receipt: "backfill-test",
  };
  const entries = {
    "c-1": {
      id: "c-1",
      tags: ["my bench"],
      previewRevision: "r",
      curationRevision: 1,
    },
    "c-2": {
      id: "c-2",
      tags: [],
      previewRevision: "r",
      curationRevision: 0,
      platformClassification: platform,
    },
    "c-3": { id: "c-3", tags: [], previewRevision: "r", curationRevision: 4 },
  };
  const original = structuredClone(entries["c-1"]);
  const item = (id, curationRevision) => ({
    id,
    previewRevision: "r",
    curationRevision,
    classification: platform,
  });
  const report = path.join(dir, "report.json");
  const receipt = path.join(dir, "receipt.jsonl");
  const run = (...extra) =>
    execFileAsync(process.execPath, [
      "scripts/curate-gallery.mjs",
      "--report",
      report,
      ...extra,
    ]);
  const patched = [];
  const handle = async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const read = /^\/api\/gallery\/([^/?]+)\?summary=1$/.exec(req.url ?? "");
    if (req.method === "GET" && read) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ entry: entries[read[1]] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    patched.push(body);
    const id = /^\/api\/gallery\/([^/?]+)\/curation$/.exec(req.url ?? "")[1];
    const { platformClassification: _, ...rest } = entries[id];
    entries[id] = {
      ...rest,
      curationRevision: body.expectedCurationRevision + 1,
      ...(body.classification
        ? { platformClassification: body.classification }
        : {}),
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ entry: entries[id] }));
  };
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  try {
    for (const invalid of [
      { ...item("c-1", 1), classification: { ...platform, function: "sar" } },
      {
        ...item("c-1", 1),
        classification: { ...platform, implementations: ["adc"] },
      },
      { ...item("c-1", 1), curationRevision: undefined },
    ]) {
      writeFileSync(report, JSON.stringify({ total: 1, entries: [invalid] }));
      await expect(run()).rejects.toThrow();
    }
    writeFileSync(
      report,
      JSON.stringify({
        total: 3,
        entries: [item("c-1", 1), item("c-2", 0), item("c-3", 3)],
      }),
    );
    expect(JSON.parse((await run()).stdout)).toMatchObject({
      reviewed: 3,
      classifications: 3,
      mode: "validate-only",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { stdout } = await run(
      "--apply",
      "--origin",
      `http://127.0.0.1:${server.address().port}`,
      "--token",
      "acot_test_token",
      "--receipt",
      receipt,
    );
    expect(JSON.parse(stdout.trim().split("\n").at(-1))).toEqual({
      applied: 1,
      skipped: 1,
      conflicts: 1,
    });
    expect(patched).toEqual([
      {
        classification: platform,
        expectedPreviewRevision: "r",
        expectedCurationRevision: 1,
        source: "visual-audit",
      },
    ]);
    const records = readFileSync(receipt, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.find((r) => r.status === "before-write").before).toEqual(
      original,
    );
    expect(records.find((r) => r.status === "changed-since-review").id).toBe(
      "c-3",
    );

    // The receipt alone reverses the write it applied.
    const revert = (...extra) =>
      execFileAsync(process.execPath, [
        "scripts/curate-gallery.mjs",
        "--revert",
        receipt,
        ...extra,
      ]);
    expect(JSON.parse((await revert()).stdout)).toMatchObject({
      reviewed: 1,
      classifications: 1,
    });
    patched.length = 0;
    await revert(
      "--apply",
      "--origin",
      `http://127.0.0.1:${server.address().port}`,
      "--token",
      "acot_test_token",
      "--receipt",
      path.join(dir, "revert.jsonl"),
    );
    expect(patched).toEqual([
      {
        classification: null,
        expectedPreviewRevision: "r",
        expectedCurationRevision: 2,
        source: "visual-audit",
      },
    ]);
    expect(entries["c-1"]).toEqual({ ...original, curationRevision: 3 });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
