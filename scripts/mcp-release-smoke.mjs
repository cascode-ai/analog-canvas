// Exercise the npm archive in isolation and compare its public surface with the workspace build.
// Optional arguments select the executable and companion in an independent release tree.
import { reviewGuidance } from "./mcp-release-guidance.mjs";
import {
  candidateFiles,
  validateAssets,
  digest,
} from "./lib/mcp-candidate.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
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

import { createRequire } from "node:module";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  EDA_SOURCE_ASSETS,
  EDA_SOURCE_GOLDEN_FORMATS,
} from "./eda-source-golden.mjs";

const { version } = JSON.parse(await readFile(resolve("package.json"), "utf8"));
const distribution = JSON.parse(
  await readFile(resolve("config/agent-mcp-distribution.json"), "utf8"),
);
const { version: mcpVersion } = distribution;
const releaseRoot = resolve(`output/release/analog-canvas-v${version}`);
// Also verify an independently downloaded release, not just a build.
const stagedExecutable = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(
      releaseRoot,
      JSON.parse(await readFile(resolve(releaseRoot, "release.json"), "utf8"))
        .mcp,
    );
const workspaceExecutable = resolve("apps/mcp-server/dist/main.js");

const temporary = await mkdtemp(join(tmpdir(), "analog-mcp-smoke-"));
const executable = join(temporary, "analog-canvas-mcp.mjs");

const headless = resolve(
  process.argv[3] ??
    join(
      dirname(stagedExecutable),
      "..",
      "..",
      `analog-canvas-headless-${mcpVersion}.mjs`,
    ),
);
const env = {
  ...process.env,
  ANALOG_CANVAS_MCP_AUTO_UPDATE: "off",
  HOME: temporary,
  USERPROFILE: temporary,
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

const lookup = {
  tool: "circuit_place",
  operations: ["place-component"],
  field: "/actions/*/position/x",
};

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
  child.stdout.setEncoding("utf8");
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
  child.once("exit", () => {
    for (const waiter of pending.values())
      waiter.reject(new Error("MCP exited before reply"));
  });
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
    assert.equal(initialized.protocolVersion, "2025-03-26");
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    const exact = await request("tools/call", {
      name: "describe_tool",
      arguments: lookup,
    });
    assert.equal(
      JSON.parse(exact.content[0].text).variants[0].schema.type,
      "integer",
    );
    const { tools } = await request("tools/list");
    const { resources } = await request("resources/list");
    const contents = [];
    for (const { uri } of resources)
      contents.push(...(await request("resources/read", { uri })).contents);
    return {
      version: initialized.serverInfo.version,
      instructions: initialized.instructions,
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
async function command(args, input, file = executable, environment = env) {
  const child = spawn(process.execPath, [file, ...args], {
    cwd: temporary,
    env: environment,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 60_000,
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  const closed = once(child, "close");
  child.stdin.end(
    Array.isArray(input)
      ? input.map((line) => JSON.stringify(line)).join("\n") + "\n"
      : JSON.stringify(input),
  );
  const [code] = await closed;
  assert.equal(code, 0, `${args.join(" ")} failed: ${output}`);
  const decode = (line) => JSON.parse(JSON.parse(line).content[0].text);
  return Array.isArray(input)
    ? output.trim().split("\n").map(decode)
    : decode(output);
}

// Offer a lower release to the installed launcher. No archive should be fetched.
const site = createServer((request, response) => {
  if (request.url !== "/api/agent/mcp-manifest.json") {
    response.writeHead(404).end();
    return;
  }
  response.end(
    JSON.stringify({
      format: "analog-canvas-mcp-bootstrap-v1",
      version: "0.17.160",
      requirements: { node: distribution.node },
      distribution: {
        downloadUrl:
          env.ANALOG_CANVAS_API_URL +
          "/downloads/mcp/analog-canvas-mcp-server-0.17.160.tgz",
        sha256: "1".repeat(64),
      },
    }),
  );
});
async function rollbackOrigin() {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  env.ANALOG_CANVAS_API_URL = "http://127.0.0.1:" + site.address().port;
  return env.ANALOG_CANVAS_API_URL;
}

try {
  const assets = candidateFiles(dirname(headless));
  validateAssets(assets, distribution);
  assert.equal(
    headless,
    join(dirname(headless), "analog-canvas-headless-" + mcpVersion + ".mjs"),
  );
  execFileSync("tar", [
    "-xzf",
    join(dirname(headless), distribution.release.asset),
    "-C",
    temporary,
  ]);
  const packagedExecutable = join(
    temporary,
    "package/bin/analog-canvas-mcp.mjs",
  );
  assert(
    (await readFile(packagedExecutable)).equals(
      await readFile(stagedExecutable),
    ),
    "Archive differs from staged executable",
  );
  await copyFile(packagedExecutable, executable);
  const registry = JSON.parse(
    await readFile("docs/agent/distribution.json", "utf8"),
  );
  for (const skill of registry.skills)
    for (const member of skill.files) {
      assert(
        (
          await readFile(join(temporary, "package/skills", skill.name, member))
        ).equals(await readFile(join(skill.source, member))),
        "Missing or stale Skill file " + member,
      );
    }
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
  const origin = await rollbackOrigin();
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
  const sha256 = digest(assets.get(distribution.release.asset));
  const bundle = join(
    installation,
    "store",
    `${mcpVersion}-${sha256.slice(0, 12)}`,
  );
  const pointers = join(
    installation,
    "origins",
    `analog-canvas-${digest(origin).slice(0, 16)}`,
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
  assert.equal(
    digest(
      JSON.stringify(
        await offered(join(installation, "launcher.mjs"), temporary),
      ),
    ),
    digest(JSON.stringify(packaged)),
    "The packaged launcher must start the packaged MCP unchanged",
  );
  const launcher = join(installation, "launcher.mjs");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [launcher, "--update"],
    { env, cwd: temporary, timeout: 60000 },
  );
  const result = JSON.parse(stdout);
  assert.equal(result.current.version, mcpVersion);
  assert.equal(result.offered.version, "0.17.160");
  assert.equal(
    JSON.parse(await readFile(join(pointers, "current.json"))).sha256,
    sha256,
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
  const batch = await command(
    ["--http", "batch"],
    [
      { tool: "describe_tool", args: lookup },
      { tool: "connection_status", args: { refresh: false } },
    ],
  );
  assert.equal(batch.length, 2);
  assert.equal(batch[0].variants[0].schema.type, "integer");
  assert.equal(batch[1].state, "unpaired");
  // Local mode (#1498): drawn into a Project file, with no editor at all.
  const offlineEngine = join(temporary, "analog-canvas-headless.mjs");
  await copyFile(headless, offlineEngine);
  env.ANALOG_CANVAS_HEADLESS = offlineEngine;
  await reviewGuidance({
    packaged,
    temporary,
    env,
    command,
    offered,
    executable,
    registry,
  });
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
  site.close();
  await rm(temporary, { recursive: true, force: true });
}
