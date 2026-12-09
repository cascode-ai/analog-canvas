// Signs an unsigned MCP candidate (#2811). Publish MCP's sign job runs this
// with MCP_RELEASE_SIGNING_KEY from its mcp-release-signing environment, on
// the candidate the package job uploaded, with no install, cache or
// dependency in that job. It signs the digest SHA256SUMS.txt names once the
// tarball hashes to it, writes <build-dir>/mcp-release-signature.json for
// `mcp:release:bump -- --from-ci-artifact`, and never prints the key. Node
// built-ins only.
//
//   node scripts/mcp-release-sign.mjs [--config <path>] [--keys <path>] [--build-dir <dir>]
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { signRelease } from "./lib/mcp-release-signature.mjs";

const options = {
  config: resolve(import.meta.dirname, "../config/agent-mcp-distribution.json"),
  keys: resolve(import.meta.dirname, "../config/mcp-release-keys.json"),
  buildDir: resolve(import.meta.dirname, "../output/mcp"),
};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--") continue;
  if (arg === "--config") options.config = resolve(argv[(index += 1)]);
  else if (arg === "--keys") options.keys = resolve(argv[(index += 1)]);
  else if (arg === "--build-dir")
    options.buildDir = resolve(argv[(index += 1)]);
  else throw new Error(`Unknown argument: ${arg}`);
}

const privateKey = process.env.MCP_RELEASE_SIGNING_KEY;
if (!privateKey)
  throw new Error(
    "MCP_RELEASE_SIGNING_KEY is not set: Publish MCP reads it from its mcp-release-signing environment.",
  );
const { version, release } = JSON.parse(await readFile(options.config, "utf8"));
const sums = await readFile(
  resolve(options.buildDir, "SHA256SUMS.txt"),
  "utf8",
);
const entry = sums
  .split("\n")
  .map((line) => /^([a-f0-9]{64})\s+(\S+)$/u.exec(line.trim()))
  .find((match) => match?.[2] === release.asset);
if (!entry)
  throw new Error(`SHA256SUMS.txt names no ${release.asset}; nothing to sign.`);
const sha256 = createHash("sha256")
  .update(await readFile(resolve(options.buildDir, release.asset)))
  .digest("hex");
if (sha256 !== entry[1])
  throw new Error(
    `${release.asset} hashes to ${sha256}, not the ${entry[1]} its SHA256SUMS.txt names.`,
  );
const signature = signRelease({ version, sha256 }, privateKey);
const { keys } = JSON.parse(await readFile(options.keys, "utf8"));
if (!keys.some((key) => key.keyId === signature.keyId))
  throw new Error(
    `The signing key ${signature.keyId} is not listed in config/mcp-release-keys.json; bundles could not verify it.`,
  );
await writeFile(
  resolve(options.buildDir, "mcp-release-signature.json"),
  `${JSON.stringify({ version, sha256, signature }, null, 2)}\n`,
);
process.stdout.write(`Signed MCP ${version} with key ${signature.keyId}.\n`);
