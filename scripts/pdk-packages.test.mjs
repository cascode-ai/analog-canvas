import { devicePackages } from "../packages/devices/src/processes/catalog.generated.ts";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  catalogModule,
  electricalInterfaces,
  readProcessPackages,
  validateProcessPackages,
} from "../packages/model/scripts/process-packages.mjs";

it("rejects incompatible packages and ambiguous identities before publishing a catalogue", () => {
  const packages = readProcessPackages();
  expect(validateProcessPackages(packages)).toHaveLength(packages.length);
  expect(packages.map((p) => p.id)).toEqual(
    expect.arrayContaining(["sky130", "sg13g2"]),
  );
  const first = packages[0];
  expect(() =>
    validateProcessPackages([{ ...first, contractVersion: 9 }]),
  ).toThrow(/contractVersion/);
  expect(() => validateProcessPackages([...packages, first])).toThrow(
    /duplicate.*id/i,
  );
  expect(() =>
    validateProcessPackages([
      { ...first, evidence: { ...first.evidence, model: "0".repeat(64) } },
    ]),
  ).toThrow(/stale evidence/);
  expect(() =>
    validateProcessPackages([{ ...first, libraryId: "other" }]),
  ).toThrow(/libraryId/);
});

it("keeps package IDs portable and independent of JavaScript bindings", async () => {
  const id = "a".repeat(129);
  expect(() =>
    validateProcessPackages([{ ...readProcessPackages()[0], id }]),
  ).toThrow(/id/);
  const source = catalogModule(
    "devices",
    [{ id: "class" }, { id: "import" }],
    (p) => JSON.stringify("./" + p.id),
  );
  const { format } = await import("prettier");
  const module = await format(source, { parser: "typescript" });
  expect(module).toContain("class:");
  expect(module).toContain("import:");
});

function packageWithMeasuredInputs() {
  const pkg = readProcessPackages().find((p) => p.id === "sg13g2");
  const profile = JSON.parse(
    readFileSync(
      new URL(
        "../packages/devices/src/processes/installed/profiles/" + pkg.profile,
        import.meta.url,
      ),
      "utf8",
    ),
  );
  return { pkg, profile };
}

it("requires the exact pinned model bundle and a real ordered section inventory", () => {
  const { pkg, profile } = packageWithMeasuredInputs();
  const stale = structuredClone(profile);
  stale.models.library.sections = [];
  expect(() => validateProcessPackages([pkg], () => stale)).toThrow(/sections/);
  stale.models.library.sections = profile.models.library.sections;
  stale.browser.models.contentSha256 = "a".repeat(64);
  expect(() =>
    validateProcessPackages(
      [
        {
          ...pkg,
          evidence: {
            ...pkg.evidence,
            model: stale.browser.models.contentSha256,
          },
        },
      ],
      () => stale,
    ),
  ).toThrow(/bytes/);
});

it("rejects imaginary sections, unimplemented engines and relabelled measurements", () => {
  const { pkg, profile } = packageWithMeasuredInputs();
  const stale = structuredClone(profile);
  stale.models.library.sections.push("never_loaded");
  stale.qualifiedScope.sections.push("never_loaded");
  expect(() => validateProcessPackages([pkg], () => stale)).toThrow(
    /never_loaded/,
  );
  expect(() =>
    validateProcessPackages([{ ...pkg, id: "extra", engine: "osdi" }]),
  ).toThrow(/OSDI/);
  expect(() =>
    validateProcessPackages([
      { ...pkg, evidence: { ...pkg.evidence, inputs: [] } },
    ]),
  ).toThrow(/reference digest/);
  profile.browser.references[0].conditions += " changed";
  expect(() => validateProcessPackages([pkg], () => profile)).toThrow(
    /reference digest/,
  );
});

it("locks saved electrical mappings independently of presentation and package additions", () => {
  for (const [id, pkg] of Object.entries(devicePackages)) {
    const expected = JSON.parse(
      readFileSync(
        new URL(
          "../packages/devices/src/processes/installed/devices/" +
            id +
            "/interfaces.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(electricalInterfaces(pkg.devices), id).toEqual(expected);
    const changed = structuredClone(pkg.devices);
    const dimension = changed
      .flatMap((device) => device.parameters)
      .find((p) => p.displayRole === "length");
    if (!dimension) continue;
    dimension.targetUnit =
      dimension.targetUnit === "micrometre" ? undefined : "micrometre";
    expect(electricalInterfaces(changed)).not.toEqual(expected);
  }
});
