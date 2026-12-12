import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { agentOperatingKit } from "@icm/agent-adapter/kit";
import { agentCircuitOpenApi } from "@icm/agent-adapter";
import { digest, legacyMcp, isLegacyMcp } from "./lib/mcp-candidate.mjs";
import { compareGuidance } from "./lib/mcp-guidance.mjs";

function documents(client, dir, kit, api) {
  const documents = Object.fromEntries(
    client.contents.map(({ uri, text }) => [uri, text]),
  );
  documents.instructions = client.instructions;
  for (const tool of client.tools)
    documents["tool/" + tool.name] = tool.description;
  const skills = join(dir, "package/skills");
  for (const path of readdirSync(skills, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (path.isFile())
      documents[
        join(path.parentPath, path.name)
          .slice(dir.length + 1)
          .replaceAll("\\", "/")
      ] = readFileSync(join(path.parentPath, path.name), "utf8");
  }
  for (const { path, content } of kit.files) documents["kit/" + path] = content;
  documents.openapi = JSON.stringify(api, null, 2);
  return { version: client.version, documents };
}

async function checkSupplies(command, file, env, dir, legacy) {
  const actions = [
    { kind: "place-component", symbol: "opamp", position: { x: 200, y: 100 } },
    ...["VDD", "VDDA"].map((name, index) => {
      const y = -200 * (index + 1);
      return {
        kind: "add-power-rail",
        name,
        start: { x: 0, y },
        end: { x: 400, y },
      };
    }),
  ];
  await command(
    ["--local", dir, "--new", "--http", "apply_actions"],
    { actions },
    file,
    env,
  );
  const { netlist } = await command(
    ["--local", dir, "--http", "netlist_code"],
    { action: "read", format: "spice" },
    file,
    env,
  );
  const code = legacy ? "IDEAL_OPAMP_SUPPLY_AMBIGUOUS" : "MISSING_BLOCK_SUPPLY";
  assert.equal(
    netlist.diagnostics.find((item) => item.code === code)?.severity,
    legacy ? "warning" : "error",
    code,
  );
}

export async function reviewGuidance({
  packaged,
  temporary,
  env,
  command,
  offered,
  executable,
  registry,
}) {
  const candidate = documents(
    packaged,
    temporary,
    agentOperatingKit,
    agentCircuitOpenApi,
  );
  const kit = Object.fromEntries(
    agentOperatingKit.files.map(({ path, content }) => [path, content]),
  );
  for (const { uri, kitPath } of registry.documents) {
    if (uri) assert(candidate.documents[uri], uri);
    if (kitPath) assert(kit[kitPath], kitPath);
  }
  await checkSupplies(
    command,
    executable,
    env,
    join(temporary, "candidate-supplies"),
    false,
  );
  const root = process.env.MCP_BASELINE;
  if (!root) {
    compareGuidance(candidate, candidate, kit);
    return;
  }
  const read = (name) => readFileSync(join(root, name));
  const { version, release } = JSON.parse(read("distribution.json"));
  const manifest = JSON.parse(read("mcp-manifest.json"));
  assert.equal(manifest.version, version);
  assert.equal(manifest.distribution.sha256, release.sha256);
  assert.equal(digest(read(release.asset)), release.sha256);
  const previous = join(temporary, "shipped");
  mkdirSync(previous);
  execFileSync("tar", ["-xzf", join(root, release.asset), "-C", previous]);
  const entry = join(previous, "package/bin/analog-canvas-mcp.mjs");
  const client = await offered(entry, previous);
  assert.equal(client.version, version);
  const legacy = isLegacyMcp({ version, release });
  const engine = "analog-canvas-headless-" + version + ".mjs";
  const sha = legacy
    ? legacyMcp.headless
    : JSON.parse(read("mcp-candidate.json")).assets[engine];
  if (!legacy)
    assert.equal(digest(read("mcp-candidate.json")), release.evidenceSha256);
  assert.equal(digest(read(engine)), sha);
  await checkSupplies(
    command,
    entry,
    { ...env, ANALOG_CANVAS_HEADLESS: join(root, engine) },
    join(temporary, "shipped-supplies"),
    legacy,
  );
  const shipped = documents(
    client,
    previous,
    JSON.parse(read("kit")),
    JSON.parse(read("openapi.json")),
  );
  const report = compareGuidance(shipped, candidate, kit);
  report.inputs = Object.fromEntries(
    readdirSync("docs/agent", { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => {
        const path = join(file.parentPath, file.name).replaceAll("\\", "/");
        return [path, digest(readFileSync(path))];
      }),
  );
  writeFileSync(
    "output/mcp-guidance.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    "Guidance comparison",
    Object.keys(report.inputs).length,
    "inputs",
    report.changes.length,
    "changes",
    report.exceptions,
  );
}
