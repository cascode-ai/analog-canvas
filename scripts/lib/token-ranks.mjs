import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "../..");
const tokenizerRoot = dirname(
  createRequire(resolve(root, "apps/mcp-server/package.json")).resolve(
    "gpt-tokenizer/package.json",
  ),
);
const RANKS = /gpt-tokenizer[\\/]esm[\\/]bpeRanks[\\/]o200k_base\.js$/u;

/**
 * The MCP adapter's `o200k_base` ranks (#2795) as one gzipped, base64 string
 * literal, decoded on the first token count. As 200,000 separate literals,
 * Node spends about 250 ms reading them at every start, though nothing
 * counts tokens before the first tool call; as one string, about 25 ms. A
 * build that never loads the ranks (a moved module) fails rather than ship
 * that cost unnoticed.
 */
export function packedTokenRanks() {
  let packed = false;
  return {
    name: "packed-token-ranks",
    async load(id) {
      if (!RANKS.test(id)) return null;
      packed = true;
      const { default: ranks } = await import(pathToFileURL(id).href);
      const encoded = gzipSync(JSON.stringify(ranks), { level: 9 }).toString(
        "base64",
      );
      return `import { gunzipSync } from "node:zlib";\nexport default JSON.parse(gunzipSync(Buffer.from("${encoded}", "base64")).toString());\n`;
    },
    buildEnd(error) {
      if (!error && !packed)
        throw new Error(
          "The MCP bundle never loaded gpt-tokenizer's o200k_base ranks; update RANKS in scripts/lib/token-ranks.mjs.",
        );
    },
  };
}

/** The tokenizer's MIT notice, for the bundle that carries its code. */
export function tokenizerNotice() {
  const license = readFileSync(resolve(tokenizerRoot, "LICENSE"), "utf8");
  return `\n/*! gpt-tokenizer license notice\n${license.trim().replaceAll("*/", "* /")}\n*/\n`;
}
