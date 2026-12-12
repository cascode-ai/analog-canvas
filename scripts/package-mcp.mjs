import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { build } from "vite";

import { bundleHeadless } from "./lib/headless-bundle.mjs";
import {
  assertDeclaredReleaseSha,
  VERIFY_DECLARED_RELEASE_SHA_FLAG,
} from "./lib/mcp-release-integrity.mjs";
import { syncEdaSourceAssets } from "./eda-source-golden.mjs";
import { interfacesText } from "./mcp-release-interfaces.mjs";
import { packedTokenRanks, tokenizerNotice } from "./lib/token-ranks.mjs";

import { planCiValidation } from "./lib/ci-validation-plan.mjs";
import { loadGateCatalog, planValidation } from "./lib/validation-gates.mjs";

const inputs = new Set();
const collectInputs = {
  name: "mcp-validation-inputs",
  generateBundle(_, bundle) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== "chunk") continue;
      for (const id of Object.keys(chunk.modules)) {
        const file = id.split("?")[0];
        if (!isAbsolute(file)) continue;
        const path = relative(root, file).replaceAll("\\", "/");
        if (!path.includes("node_modules/") && !path.startsWith("../"))
          inputs.add(path);
      }
    }
  },
};
const root = resolve(import.meta.dirname, "..");
const distribution = JSON.parse(
  await readFile(resolve(root, "config/agent-mcp-distribution.json"), "utf8"),
);
const version = distribution.version;
const packageName = `analog-canvas-mcp-v${version}`;
const outputRoot = resolve(root, "output/mcp");
const output = resolve(outputRoot, packageName);
const binDirectory = resolve(output, "bin");

await rm(outputRoot, { recursive: true, force: true });
await mkdir(binDirectory, { recursive: true });
await build({
  root,
  configFile: false,
  logLevel: "warn",
  define: { __ANALOG_CANVAS_MCP_VERSION__: JSON.stringify(version) },
  plugins: [packedTokenRanks(), collectInputs],
  build: {
    ssr: resolve(root, "apps/mcp-server/src/main.ts"),
    outDir: binDirectory,
    emptyOutDir: true,
    target: "node24",
    minify: false,
    rollupOptions: {
      // Installers extract this one file, so a lazily imported module
      // (the tokenizer) is inlined rather than split into a chunk.
      output: {
        entryFileNames: "analog-canvas-mcp.mjs",
        codeSplitting: false,
      },
    },
  },
  ssr: { noExternal: true },
});
// The optional drawing engine is outside the default installation archive.
const headlessAsset = `analog-canvas-headless-${version}.mjs`;
const headless = await bundleHeadless(outputRoot, {
  emptyOutDir: false,
  fileName: headlessAsset,
  plugins: [collectInputs],
});

if (process.argv.includes("--write-editor-inputs")) {
  await writeFile(
    "config/mcp-editor-inputs.json",
    JSON.stringify(
      [...inputs].filter((path) => path.startsWith("apps/editor/")).sort(),
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Updated editor inputs. Run packaging again to verify CI coverage.",
  );
} else {
  const catalog = await loadGateCatalog();
  const uncovered = [...inputs].filter(
    (path) => !planCiValidation(planValidation([path], catalog)).releaseMcp,
  );
  if (uncovered.length)
    throw new Error(
      "Bundle inputs missing from MCP CI: " + uncovered.join(", "),
    );
  console.log(
    "Verified single-path MCP CI selection for",
    inputs.size,
    "bundle inputs",
  );
}

const executable = resolve(binDirectory, "analog-canvas-mcp.mjs");
const built = await readdir(binDirectory);
if (built.length !== 1)
  throw new Error(`MCP bundle must be one file, got: ${built.join(", ")}`);
const source = (await readFile(executable, "utf8")) + tokenizerNotice();
// An unstamped declaration (empty digest while a bump awaits its Linux
// build) must not trip the self-embedding guard.
if (
  distribution.release.sha256 &&
  source.includes(distribution.release.sha256)
) {
  throw new Error("MCP bundle must not embed its own release digest");
}
await writeFile(
  executable,
  source.startsWith("#!") ? source : `#!/usr/bin/env node\n${source}`,
);
await chmod(executable, 0o755).catch(() => undefined);
// Every host registration runs this launcher; installers copy it as it is.
await copyFile(
  resolve(root, "apps/mcp-server/launcher/analog-canvas-launcher.mjs"),
  resolve(binDirectory, "analog-canvas-launcher.mjs"),
);

// The registry names each optional Skill and its files; the installer reads
// them from these archive paths.
const { skills } = JSON.parse(
  await readFile(resolve(root, "docs/agent/distribution.json"), "utf8"),
);
for (const skill of skills)
  for (const member of skill.files) {
    const target = resolve(output, "skills", skill.name, member);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolve(root, skill.source, member), target);
  }

await writeFile(
  resolve(output, "package.json"),
  `${JSON.stringify(
    {
      name: distribution.packageName,
      version,
      description: "Local MCP adapter for the Analog Canvas browser editor",
      type: "module",
      bin: { [distribution.binaryName]: "bin/analog-canvas-mcp.mjs" },
      files: ["bin", "README.md", "skills"],
      engines: { node: distribution.node },
      license: "UNLICENSED",
    },
    null,
    2,
  )}\n`,
);
await writeFile(
  resolve(output, "README.md"),
  `# Analog Canvas MCP\n\nLocal stdio MCP adapter for Analog Canvas. The package embeds the compact tools and their execution Resources, keeps the revocable connector in the user's profile, and never exposes the short-lived bearer to the model.\n\nConfigure an MCP host to run \`${distribution.binaryName}\` from this package. Set \`ANALOG_CANVAS_API_URL\` only for a non-production deployment. The public bootstrap manifest is available at \`https://analog-canvas.tokenzhang.com/api/agent/mcp-manifest.json\`.\n`,
);

const packCommand =
  process.platform === "win32"
    ? {
        file: process.env.ComSpec ?? "cmd.exe",
        args: ["/d", "/s", "/c", "npm pack . --pack-destination .."],
      }
    : { file: "npm", args: ["pack", ".", "--pack-destination", ".."] };
execFileSync(packCommand.file, packCommand.args, {
  cwd: output,
  stdio: "inherit",
});

const tarball = resolve(outputRoot, distribution.release.asset);
const digest = createHash("sha256")
  .update(await readFile(tarball))
  .digest("hex");
const headlessDigest = createHash("sha256")
  .update(await readFile(headless))
  .digest("hex");
// Plugins pin a release by its sums and read what it supports from this.
const interfaces = interfacesText();
await writeFile(resolve(outputRoot, "interfaces.json"), interfaces);
const interfacesDigest = createHash("sha256").update(interfaces).digest("hex");
// The eda-source schema and golden files, refused while a committed copy is stale.
const edaSourceSums = [];
for (const [name, text] of Object.entries(
  await syncEdaSourceAssets({ check: true }),
)) {
  await writeFile(resolve(outputRoot, name), text);
  const sha = createHash("sha256").update(text).digest("hex");
  edaSourceSums.push(`${sha}  ${name}\n`);
}
assertDeclaredReleaseSha({
  verify: process.argv.includes(VERIFY_DECLARED_RELEASE_SHA_FLAG),
  platform: process.platform,
  buildPlatform: distribution.release.buildPlatform,
  expectedSha: distribution.release.sha256,
  actualSha: digest,
});
await writeFile(
  resolve(outputRoot, "SHA256SUMS.txt"),
  `${digest}  ${distribution.release.asset}\n${headlessDigest}  ${headlessAsset}\n${interfacesDigest}  interfaces.json\n${edaSourceSums.join("")}`,
);
await writeFile(
  resolve(outputRoot, "mcp-bootstrap-release.json"),
  `${JSON.stringify(
    {
      version,
      tag: distribution.release.tag,
      asset: distribution.release.asset,
      sha256: digest,
      headless: { asset: headlessAsset, sha256: headlessDigest },
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`${output}\n`);
