import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { packedTokenRanks, tokenizerNotice } from "./token-ranks.mjs";

const ranksPath = resolve(
  dirname(
    createRequire(
      resolve(import.meta.dirname, "../../apps/mcp-server/package.json"),
    ).resolve("gpt-tokenizer/package.json"),
  ),
  "esm/bpeRanks/o200k_base.js",
);

describe("MCP token ranks (#2795)", () => {
  it("packs the o200k_base ranks into one string that decodes to the same table", async () => {
    const plugin = packedTokenRanks();
    expect(await plugin.load("/elsewhere/cl100k_base.js")).toBeNull();
    const code = await plugin.load(ranksPath);
    // The module, the ranks and their encoding: three literals, not 200,000.
    expect(code.match(/"[^"]*"/gu)).toHaveLength(3);
    const packed = await import(
      `data:text/javascript,${encodeURIComponent(code)}`
    );
    const original = await import(pathToFileURL(ranksPath).href);
    expect(packed.default).toEqual(original.default);
  });

  it("fails a build that never loaded the ranks", async () => {
    const missed = packedTokenRanks();
    await missed.load("/elsewhere/cl100k_base.js");
    expect(() => missed.buildEnd()).toThrow(/never loaded/u);
    const loaded = packedTokenRanks();
    await loaded.load(ranksPath);
    expect(() => loaded.buildEnd()).not.toThrow();
  });

  it("carries the tokenizer's MIT notice", () => {
    expect(tokenizerNotice()).toMatch(
      /^\n\/\*! gpt-tokenizer license notice\n[\s\S]*MIT License[\s\S]*\*\/\n$/u,
    );
  });
});
