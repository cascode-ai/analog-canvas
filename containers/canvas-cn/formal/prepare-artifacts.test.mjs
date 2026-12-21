import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

it("assembles the storage modules qualified with the China host's workerd, whichever Wrangler is installed", () => {
  const target = mkdtempSync(join(tmpdir(), "artifact-storage-"));
  onTestFinished(() => rmSync(target, { recursive: true, force: true }));
  // The release build runs this same script; a refusal there stops every
  // Production deploy, as it did after the Wrangler upgrade of 2026-12-22.
  execFileSync(process.execPath, [
    join(import.meta.dirname, "prepare-artifacts.mjs"),
    target,
  ]);
  const manifest = JSON.parse(
    readFileSync(join(target, "storage-modules/manifest.json"), "utf8"),
  );
  expect(manifest).toMatchObject({
    package: "miniflare",
    version: "5.20260911.0-alpha",
    files: {
      "bucket.js":
        "d5a79dac44f1529d7a6b51d4ff6056843cfaeeeabbffca588a74d5af187ffc56",
      "object-entry.js":
        "d753d0a81ce248032cd453ccf4dc1483b34bb2cb1d009c190ec340c9ab3238d7",
      "shared.js":
        "396edee909d67dfc359d2e00c76757ab342d9e937f75bc17b3d5444854095b40",
      "zod.js":
        "687c39fd392dfcb273208f1c17cca12cbe6cbd17f9b1073722559038da238b7d",
    },
  });
});
