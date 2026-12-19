import { test } from "vitest";
import assert from "node:assert/strict";
import {
  cp,
  readFile,
  mkdtemp,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compile,
  validateRegistry,
  writeOutputs,
} from "./generate-agent-docs.mjs";
import { pluginListing } from "../apps/editor/src/features/plugins/plugin-listing.ts";
import { pluginsIndexFixture } from "../apps/editor/src/features/plugins/plugins-index.test-fixture.ts";
const registry = JSON.parse(
  await readFile(
    new URL("../docs/agent/distribution.json", import.meta.url),
    "utf8",
  ),
);
test("check mode reports stale/missing outputs without modifying files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-docs-check-"));
  try {
    await writeFile(join(directory, "existing.txt"), "old");
    await assert.rejects(
      writeOutputs(
        new Map([
          ["existing.txt", "new"],
          ["nested/missing.txt", "new"],
        ]),
        directory,
        true,
      ),
      /Stale Agent documentation/,
    );
    assert.equal(
      await readFile(join(directory, "existing.txt"), "utf8"),
      "old",
    );
    assert.deepEqual(await readdir(directory), ["existing.txt"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test("registry rejects duplicate identities, unsafe paths and unknown consumers", () => {
  for (const change of [
    (r) => r.documents.push(r.documents[0]),
    (r) => (r.documents[0].source = "../secret"),
    (r) => (r.documents[0].source = "C:/secret"),
    (r) => (r.documents[0].consumers = ["imaginary"]),
    (r) => (r.documents[1].uri = r.documents[0].uri),
    (r) => (r.documents[1].kitPath = r.documents[0].kitPath),
    (r) => (r.documents[1].source = r.documents[0].source),
  ]) {
    const copy = structuredClone(registry);
    change(copy);
    assert.throws(() => validateRegistry(copy));
  }
});
test("required dependencies exist, are delivered to consumers, and are acyclic", () => {
  for (const change of [
    (r) => (r.documents[0].requires = ["absent"]),
    (r) => (r.documents[0].requires = [r.documents[0].id]),
    (r) => {
      r.documents[0].requires = [r.documents[1].id];
      r.documents[1].consumers = ["maintainer"];
    },
  ]) {
    const copy = structuredClone(registry);
    change(copy);
    assert.throws(() => validateRegistry(copy));
  }
});
test("a Skill fails generation when what it reads or ships goes missing", async () => {
  for (const change of [
    (r) => (r.skills[0].reads[1].section = "A renamed section"),
    (r) => (r.skills[0].reads[0].document = "reference/absent"),
    (r) => (r.skills[0].files = ["agents/openai.yaml"]),
    (r) => delete r.skills[0].hosts.claudeCode,
    (r) => (r.skills[0].source = "docs/agent/../secret"),
    (r) => r.skills.push(r.skills[0]),
  ]) {
    const copy = structuredClone(registry);
    change(copy);
    await assert.rejects(compile(copy));
  }
});
test("missing sources fail before emitting any files", async () => {
  const copy = structuredClone(registry);
  copy.documents[0].source = "docs/agent/missing.md";
  await assert.rejects(compile(copy), /ENOENT/);
});

/** A repository root holding every source the generator reads, to vary one. */
async function generatorRoot(prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  await Promise.all(
    [
      "docs",
      "config/plugins-index.json",
      "config/pdk-matrix.generated.json",
      "fixtures/agent-api/agent-circuit-request.schema.json",
      "packages/agent-adapter/src/agent-authoring-catalog.generated.ts",
      "packages/rnl/src/rnl-version-line.json",
    ].map((source) =>
      cp(new URL(`../${source}`, import.meta.url), join(directory, source), {
        recursive: true,
      }),
    ),
  );
  return directory;
}

test(
  "a single distributed input rejects stale output until regenerated",
  { timeout: 30_000 },
  async () => {
    const directory = await generatorRoot("agent-docs-drift-");
    try {
      const original = await compile(registry, directory);
      for (const [source, expected] of [
        ["docs/agent/simulation-specs.md", "resources.generated.ts"],
        [registry.templates.toolHelp, "guidance.generated.ts"],
        [registry.templates.apiHelp, "agent-api-help.generated.ts"],
        ["docs/agent/distribution.json", "distribution.generated.json"],
      ]) {
        await writeOutputs(original, directory, false);
        const file = join(directory, source);
        const before = await readFile(file, "utf8");
        const change = structuredClone(registry);
        if (source === "docs/agent/distribution.json") {
          change.documents[0].description += " Updated.";
          await writeFile(file, JSON.stringify(change));
        } else if (source.endsWith(".json")) {
          const help = JSON.parse(before);
          help[Object.keys(help)[0]] += " Updated.";
          await writeFile(file, JSON.stringify(help));
        } else {
          await writeFile(file, before + "\nUpdated.\n");
        }
        const outputs = await compile(change, directory);
        await assert.rejects(writeOutputs(outputs, directory, true), (error) =>
          error.message.includes(expected),
        );
        await writeOutputs(outputs, directory, false);
        assert.deepEqual(await writeOutputs(outputs, directory, true), []);
        await writeFile(file, before);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

/** The MCP resources a generation emits, loaded as the server loads them. */
async function emittedResources(directory, output, name) {
  const file = join(directory, `${name}.generated.ts`);
  await writeFile(
    file,
    output.get("apps/mcp-server/src/resources.generated.ts"),
  );
  return (await import(pathToFileURL(file).href)).mcpResources;
}

test(
  "the published MCP drawing guide uses the versions from the RNL version line",
  { timeout: 15_000 },
  async () => {
    const directory = await generatorRoot("agent-docs-rnl-");
    try {
      await writeFile(
        join(directory, "packages/rnl/src/rnl-version-line.json"),
        JSON.stringify({
          language: "0.5",
          standardSeries: "0.7",
          toolsRelease: "0.8.1",
        }),
      );

      const output = await compile(registry, directory);
      const mcpResources = await emittedResources(directory, output, "rnl");
      const guide = mcpResources.find(
        (resource) => resource.uri === "analog-canvas://reference/mcp-tools",
      ).text;
      for (const text of [guide, output.get("docs/agent/mcp/tools.md")]) {
        assert.ok(text?.includes("Write the drawing as RNL 0.5"));
        assert.ok(text.includes("core 0.8.1"));
        assert.ok(
          text.includes(
            '@USE-PACKAGE(name="rnl-std-all", version="0.7"); @VERSION("0.5")',
          ),
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
test("runtime links cannot escape to an undistributed repository document", async () => {
  for (const surface of ["mcp", "kit"]) {
    const copy = structuredClone(registry);
    const target = copy.documents.find((d) => d.id === "reference/recovery");
    if (surface === "mcp") {
      delete target.uri;
      target.consumers = target.consumers.filter(
        (c) => !["mcp", "http-cli"].includes(c),
      );
    } else {
      delete target.kitPath;
      target.consumers = target.consumers.filter((c) => c !== "http-kit");
    }
    await assert.rejects(
      compile(copy),
      new RegExp(`Undistributed ${surface} link`),
    );
  }
});
test("connection template interpolates the claim code at runtime", async () => {
  const output = await compile(registry);
  const connection = output.get(
    "apps/editor/src/agent/connection-guidance.generated.ts",
  );
  assert.ok(connection.includes("JSON.stringify({ claimCode })"));
  assert.ok(connection.includes("values[key]!"));
});
test("update template carries only the origin and manifest URL (#2812)", async () => {
  const output = await compile(registry);
  const guidance = output.get(
    "apps/editor/src/agent/connection-guidance.generated.ts",
  );
  assert.ok(guidance.includes("renderAgentUpdateInstructions"));
  // The connection template names the claim and Kit: not allowed here.
  const copy = structuredClone(registry);
  copy.templates.update = registry.templates.connect;
  await assert.rejects(compile(copy), /Invalid update placeholders/);
});
test("start message carries no Claim and has its own module", async () => {
  const output = await compile(registry);
  const start = output.get("apps/editor/src/agent/start-guidance.generated.ts");
  assert.ok(start.includes("renderAgentStartMessage"));
  assert.ok(start.includes("open_canvas"));
  assert.ok(!/claimCode|Claim:|\{\{claim\}\}/u.test(start));
  // The connection template names the claim and Kit: not allowed here.
  const copy = structuredClone(registry);
  copy.templates.start = registry.templates.connect;
  await assert.rejects(compile(copy), /Invalid start placeholders/);
});
test("every declared Kit destination and resource is emitted; no phantom fallback", async () => {
  const output = await compile(registry);
  assert.ok(
    [...output.keys()].every(
      (file) => !file.startsWith("skills/circuit-layout/"),
    ),
    "Agent documentation generation must not recreate the retired circuit-layout Skill",
  );
  const report = JSON.parse(
    output.get("docs/agent/distribution.generated.json"),
  );
  assert.deepEqual(
    report.documents.map((d) => d.id),
    registry.documents.map((d) => d.id),
  );
  assert.ok(!JSON.stringify(report).includes("codex-fallback"));
  for (const d of registry.documents) {
    if (d.uri)
      assert.ok(
        output
          .get("apps/mcp-server/src/resources.generated.ts")
          .includes(d.uri),
      );
    if (d.kitPath && d.consumers.includes("http-kit"))
      assert.ok(
        output
          .get("packages/agent-adapter/src/agent-docs.generated.ts")
          .includes(d.kitPath),
      );
  }
});

test(
  "an anchored link reaches its section on MCP, and a lost heading fails generation",
  { timeout: 30_000 },
  async () => {
    const guide = registry.documents.find((d) => d.id === "reference/drawing");
    const directory = await generatorRoot("agent-docs-sections-");
    try {
      const output = await compile(registry, directory);
      const resources = await emittedResources(directory, output, "sections");
      const text = resources.find((r) => r.uri === guide.uri).text;
      // The source links `shared/authoring.md#wiring`, not all 56 kB of it.
      assert.ok(
        text.includes("](analog-canvas://reference/authoring?section=Wiring)"),
      );
      const source = join(directory, guide.source);
      const anchored = (await readFile(source, "utf8")).match(
        /\]\(shared\/authoring\.md#/g,
      ).length;
      assert.equal(
        text.match(/\]\(analog-canvas:\/\/reference\/authoring\?section=/g)
          .length,
        anchored,
      );
      assert.ok(
        text.includes(`](${guide.uri}?section=Compact%20layout)`),
        "an in-page anchor still reads when the section is read alone",
      );
      // Kit files keep the anchor, which a Markdown reader follows.
      const kit = output.get(
        "packages/agent-adapter/src/agent-docs.generated.ts",
      );
      assert.ok(kit.includes("authoring-contract.md#wiring"));

      await writeFile(
        source,
        (await readFile(source, "utf8")).replace(
          "authoring.md#wiring",
          "authoring.md#wired",
        ),
      );
      await assert.rejects(
        compile(registry, directory),
        /Unknown or ambiguous section in docs\/agent\/circuit-style-knowledge\.md: shared\/authoring\.md#wired/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "the plugin page and the MCP resource list the same entries from the index copy (#2709)",
  { timeout: 30_000 },
  async () => {
    const directory = await generatorRoot("agent-docs-plugins-");
    // The resource as the generator writes it from a copy of the index.
    const resourceOf = async (index, name) => {
      await writeFile(
        join(directory, "config/plugins-index.json"),
        JSON.stringify(index),
      );
      const output = await compile(registry, directory);
      return (await emittedResources(directory, output, name)).find(
        (resource) => resource.uri === "analog-canvas://catalog/plugins",
      );
    };
    try {
      const index = structuredClone(pluginsIndexFixture);
      const resource = await resourceOf(index, "all");
      assert.equal(resource.mimeType, "application/json");
      assert.deepEqual(JSON.parse(resource.text), pluginListing(index));
      // The author's markup reaches Agents as the text it is.
      assert.ok(
        JSON.parse(resource.text).plugins[1].description.includes(
          "<b>before</b> **export**; see [notes](https://example.com)",
        ),
      );

      index.plugins = index.plugins.filter(({ id }) => id !== "review-skill");
      const fewer = JSON.parse((await resourceOf(index, "fewer")).text);
      const page = pluginListing(index);
      assert.deepEqual(fewer, page);
      for (const listing of [fewer, page])
        assert.deepEqual(
          listing.plugins.map(({ id }) => id),
          ["netlist-tool", "virtuoso-project", "virtuoso-rnl"],
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
