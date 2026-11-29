import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  EDA_SOURCE_ASSETS,
  EDA_SOURCE_FOLDER,
  syncEdaSourceAssets,
} from "./eda-source-golden.mjs";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function temporaryCopy() {
  const root = mkdtempSync(join(tmpdir(), "icm-eda-source-"));
  roots.push(root);
  cpSync(EDA_SOURCE_FOLDER, root, { recursive: true });
  return root;
}

describe("eda-source release files (#2710)", () => {
  it("passes for the committed copies", async () => {
    await expect(
      syncEdaSourceAssets({ folder: temporaryCopy(), check: true }),
    ).resolves.toBeDefined();
  });

  it("fails the check when the golden export changes without regenerating", async () => {
    const folder = temporaryCopy();
    const path = join(folder, EDA_SOURCE_ASSETS.golden);
    const golden = JSON.parse(readFileSync(path, "utf8"));
    golden.circuits[0].cellName = "renamed";
    writeFileSync(path, `${JSON.stringify(golden, null, 2)}\n`);

    await expect(syncEdaSourceAssets({ folder, check: true })).rejects.toThrow(
      /eda-source-v1-golden\.json is stale.*pnpm eda-source:golden/su,
    );
  });
});
