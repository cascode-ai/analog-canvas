// The packaged MCP release, checked as users get it: one file copied away
// from any checkout and node_modules. It must start, report the declared
// version, and offer exactly the tools, contracts and resources the
// workspace build does, through MCP and through its one-shot command line.
//
// It talks to no editor: what the tools do is tested on source, and a
// release candidate is paired with Production before it is published. One
// placement and RNL export in --local mode check the drawing engine, and
// that the versions they write are the ones `interfaces.json` publishes, and
// its eda-source export of the golden Project matches the published golden.
// SHA256SUMS.txt, in the headless asset's folder, must list interfaces.json,
// and every file it lists must match its entry.
//
//   node scripts/mcp-release-smoke.mjs [packaged-executable] [headless-asset]
//
// after `pnpm build` and `node scripts/package-mcp.mjs`, then
// `node scripts/package-release.mjs` when no executable is given.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  EDA_SOURCE_ASSETS,
  EDA_SOURCE_GOLDEN_FORMATS,
} from "./eda-source-golden.mjs";

const { version } = JSON.parse(await readFile(resolve("package.json"), "utf8"));
const { version: mcpVersion } = JSON.parse(
  await readFile(resolve("config/agent-mcp-distribution.json"), "utf8"),
);
const releaseRoot = resolve(`output/release/analog-canvas-v${version}`);
// Also verify an independently downloaded release, not just a build.
const packagedExecutable = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(
      releaseRoot,
      JSON.parse(await readFile(resolve(releaseRoot, "release.json"), "utf8"))
        .mcp,
    );
const workspaceExecutable = resolve("apps/mcp-server/dist/main.js");

const temporary = await mkdtemp(join(tmpdir(), "analog-mcp-smoke-"));
const executable = join(temporary, "analog-canvas-mcp.mjs");
await copyFile(packagedExecutable, executable);
const headless = resolve(
  process.argv[3] ??
    join(
      dirname(packagedExecutable),
      "..",
      "..",
      `analog-canvas-headless-${mcpVersion}.mjs`,
    ),
);
const env = {
  ...process.env,
  // Nothing here needs the network; an address nothing answers on keeps
  // a stray request from reaching a real site.
  ANALOG_CANVAS_API_URL: "http://127.0.0.1:9",
  ANALOG_CANVAS_MCP_CONNECTOR: join(temporary, "connector.json"),
  LOCALAPPDATA: join(temporary, "data"),
  XDG_DATA_HOME: join(temporary, "data"),
  ANALOG_CANVAS_TASK_DIR: join(temporary, "task"),
};
// Start the default package without a drawing engine on the search path.
delete env.ANALOG_CANVAS_HEADLESS;

/** Start one MCP over stdio and read what it offers. */
async function offered(file, cwd) {
  const child = spawn(process.execPath, [file], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const timer = setTimeout(() => child.kill(), 60_000);
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (
      let newline = buffer.indexOf("\n");
      newline >= 0;
      newline = buffer.indexOf("\n")
    ) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  const exited = once(child, "exit");
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveRequest, reject });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-03-26",
    });
    const { tools } = await request("tools/list");
    const { resources } = await request("resources/list");
    const contents = [];
    for (const { uri } of resources)
      contents.push(...(await request("resources/read", { uri })).contents);
    return {
      version: initialized.serverInfo.version,
      tools,
      resources,
      contents,
    };
  } finally {
    child.stdin.end();
    await exited;
    clearTimeout(timer);
  }
}

/** The one-shot command line an Agent without MCP support runs. */
async function command(args, input) {
  const child = spawn(process.execPath, [executable, ...args], {
    cwd: temporary,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 60_000,
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  const closed = once(child, "close");
  child.stdin.end(JSON.stringify(input));
  const [code] = await closed;
  assert.equal(code, 0, `${args.join(" ")} failed: ${output}`);
  return JSON.parse(JSON.parse(output).content[0].text);
}

/** Each asset SHA256SUMS.txt lists in `directory`, checked against it. */
async function publishedAssets(directory) {
  const sums = (await readFile(join(directory, "SHA256SUMS.txt"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const entry = /^([a-f0-9]{64}) {2}(\S+)$/u.exec(line);
      assert.ok(entry, `Unreadable SHA256SUMS.txt line: ${line}`);
      return entry.slice(1);
    });
  const assets = new Map();
  for (const [digest, name] of sums) {
    const bytes = await readFile(join(directory, name));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      digest,
      `${name} must match its SHA256SUMS.txt entry`,
    );
    assets.set(name, bytes);
  }
  return assets;
}

try {
  const assets = await publishedAssets(dirname(headless));
  assert.ok(
    assets.has("interfaces.json"),
    "SHA256SUMS.txt must list the plugin interfaces",
  );
  const { interfaces } = JSON.parse(assets.get("interfaces.json"));
  await assert.rejects(
    stat(join(dirname(packagedExecutable), "analog-canvas-headless.mjs")),
    { code: "ENOENT" },
    "The default MCP archive must exclude the optional drawing engine",
  );
  const packaged = await offered(executable, temporary);
  assert.equal(
    packaged.version,
    mcpVersion,
    "The packaged MCP must report the declared distribution version",
  );
  const workspace = await offered(workspaceExecutable, resolve("."));
  assert.deepEqual(
    packaged.tools,
    workspace.tools,
    "The packaged MCP must offer the workspace build's tools and contracts",
  );
  assert.deepEqual(
    packaged.resources,
    workspace.resources,
    "The packaged MCP must list the workspace build's resources",
  );
  assert.deepEqual(
    packaged.contents,
    workspace.contents,
    "The packaged MCP must carry the workspace build's resource contents",
  );
  // Hosts run the packaged launcher, which loads the version its origin's
  // pointer names from an installation laid out as the installer does.
  const installation = join(temporary, "installation");
  const sha256 = "0".repeat(64);
  const bundle = join(
    installation,
    "store",
    `${mcpVersion}-${sha256.slice(0, 12)}`,
  );
  const origin = new URL(env.ANALOG_CANVAS_API_URL).origin;
  const pointers = join(
    installation,
    "origins",
    `analog-canvas-${createHash("sha256").update(origin).digest("hex").slice(0, 16)}`,
  );
  await mkdir(bundle, { recursive: true });
  await mkdir(pointers, { recursive: true });
  await copyFile(packagedExecutable, join(bundle, "analog-canvas-mcp.mjs"));
  await copyFile(
    join(dirname(packagedExecutable), "analog-canvas-launcher.mjs"),
    join(installation, "launcher.mjs"),
  );
  await writeFile(
    join(pointers, "current.json"),
    JSON.stringify({ version: mcpVersion, sha256 }),
  );
  assert.deepEqual(
    await offered(join(installation, "launcher.mjs"), temporary),
    packaged,
    "The packaged launcher must start the packaged MCP unchanged",
  );
  const status = await command(["--http", "connection_status"], {
    refresh: false,
  });
  assert.equal(status.state, "unpaired");
  assert.equal(
    status.runtime.version,
    mcpVersion,
    "The packaged command line must report the declared version",
  );
  // Local mode (#1498): drawn into a Project file, with no editor at all.
  const offlineEngine = join(temporary, "analog-canvas-headless.mjs");
  await copyFile(headless, offlineEngine);
  env.ANALOG_CANVAS_HEADLESS = offlineEngine;
  const connectorBytes = (await stat(executable)).size;
  const headlessBytes = (await stat(headless)).size;
  const drawing = join(temporary, "drawing");
  const placed = await command(
    ["--local", drawing, "--new", "--http", "apply_actions"],
    {
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R1",
          position: { x: 100, y: 100 },
        },
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R2",
          position: { x: 6500, y: 100 },
        },
      ],
    },
  );
  assert.equal(placed.applied, true, "Local mode must draw on its own");
  const drawn = JSON.parse(
    await readFile(join(drawing, "project.icproj.json"), "utf8"),
  );
  assert.deepEqual(
    drawn.documents[0].instances.map((instance) => instance.name),
    ["R1", "R2"],
    "Local mode must save the drawing to the workspace's Project file",
  );
  assert.equal(
    drawn.schemaVersion,
    interfaces["project-file"].writes,
    "Local mode must write the Project file version interfaces.json names",
  );
  const drawnCellId = drawn.documents[0].id;
  const pngPath = join(temporary, "large-drawing.png");
  const png = await command(["--local", drawing, "--http", "export_file"], {
    artifact: "png",
    documentId: drawnCellId,
    outputPath: pngPath,
  });
  assert.equal(png.ok, true, JSON.stringify(png));
  const pngBytes = await readFile(pngPath);
  assert.equal(png.width, pngBytes.readUInt32BE(16));
  assert.equal(png.height, pngBytes.readUInt32BE(20));
  assert.ok(png.width > 16000 && png.width <= 16384);
  assert.match(png.warnings[0], /scaled to fit/u);
  const pdfPath = join(temporary, "drawing.pdf");
  const pdf = await command(["--local", drawing, "--http", "export_file"], {
    artifact: "pdf",
    documentId: drawnCellId,
    outputPath: pdfPath,
  });
  assert.equal(pdf.ok, true, JSON.stringify(pdf));
  const pdfText = await readFile(pdfPath, "latin1");
  assert.match(pdfText, /^%PDF-/u);
  assert.match(pdfText, /\/Font\b/u);
  assert.doesNotMatch(pdfText, /\/Subtype\s*\/Image\b/u);

  const rnlWorkspace = join(temporary, "rnl");
  await mkdir(rnlWorkspace);
  await copyFile(
    resolve("apps/editor/src/examples/simulation-rc.icproj.json"),
    join(rnlWorkspace, "project.icproj.json"),
  );
  for (const format of ["spice", "spectre"]) {
    const result = await command(
      ["--local", rnlWorkspace, "--http", "netlist_code"],
      { action: "read", format, rnl: true },
    );
    const { netlist } = result;
    assert.equal(result.ok, true);
    assert.equal(netlist.status, "ready", JSON.stringify(netlist.diagnostics));
    assert.equal(netlist.format, format);
    assert.equal(netlist.rnl, true);
    assert.deepEqual(result.cells, []);
    assert.ok(
      netlist.text.includes(`@VERSION("${interfaces.rnl.writes}")`),
      "RNL export must write the language interfaces.json names",
    );
    assert.match(netlist.text, /@WIRE\b/u);
    assert.ok(
      netlist.diagnostics.every(({ severity }) => severity !== "error"),
    );
  }
  // eda-source (#2710, #2725): local mode exports each golden Cell as its
  // published golden file, in the version interfaces.json names.
  for (const name of Object.values(EDA_SOURCE_ASSETS))
    assert.ok(assets.has(name), `SHA256SUMS.txt must list ${name}`);
  for (const {
    artifact,
    versionField,
    project,
    cells,
  } of EDA_SOURCE_GOLDEN_FORMATS) {
    const edaWorkspace = join(temporary, artifact);
    await mkdir(edaWorkspace);
    await writeFile(
      join(edaWorkspace, "project.icproj.json"),
      assets.get(project),
    );
    const version = interfaces["eda-source"][versionField];
    for (const [documentId, name] of Object.entries(cells)) {
      const golden = assets.get(name).toString("utf8");
      assert.equal(
        JSON.parse(golden).schema,
        "analog-canvas-eda-source-v" + version,
      );
      const edaPath = join(temporary, name);
      const eda = await command(
        ["--local", edaWorkspace, "--http", "export_file"],
        { artifact, documentId, outputPath: edaPath },
      );
      assert.equal(eda.ok, true, JSON.stringify(eda));
      assert.equal(
        await readFile(edaPath, "utf8"),
        golden,
        "Local mode must export " + documentId + " as the published " + name,
      );
    }
  }
  const editorRequire = createRequire(resolve("apps/editor/package.json"));
  const runtimePath = dirname(
    editorRequire.resolve("@rich-netlist/runtime/package.json"),
  );
  const licenseFiles = [
    "LICENSE",
    ...(await readdir(join(runtimePath, "LICENSES"))).map((name) =>
      join("LICENSES", name),
    ),
  ];
  const engineSource = await readFile(offlineEngine, "utf8");
  for (const file of licenseFiles) {
    const license = (await readFile(join(runtimePath, file), "utf8")).trim();
    assert.ok(
      engineSource.includes(license),
      "Missing RNL runtime notice " + file,
    );
  }
  process.stdout.write(
    `Packaged MCP ${mcpVersion} (${connectorBytes} bytes) starts on its own with ${packaged.tools.length} tools and ${packaged.resources.length} resources. The optional engine (${headlessBytes} bytes) draws in a local workspace.\n`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
