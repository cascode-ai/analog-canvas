import { describe, expect, it } from "vitest";
import sky130 from "../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json" with { type: "json" };
import sg13g2 from "../packages/devices/src/processes/installed/profiles/sg13g2/profile.json" with { type: "json" };
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessTemplate } from "./lib/pdk-template.mjs";
import {
  pdkDeviceCoverage,
  inspectSourceProcess,
} from "../packages/netlist/scripts/pdk-device-coverage.mjs";

describe("the pinned PDK device inventory", () => {
  it("distinguishes the two reviewed taps, a shipped unbound device and an unshipped reviewed device", () => {
    const coverage = pdkDeviceCoverage();
    const gf = coverage.filter((row) => row.libraryId === "gf180mcu_fd_pr");
    const helpers = ["nplus_u_m1", "nplus_u_m2", "pplus_u_m1", "pplus_u_m2"];
    expect(
      gf
        .filter((row) => !row.profileListsMaster)
        .map((row) => row.master)
        .sort(),
    ).toEqual(helpers);
    const active = gf.filter((row) => row.profileListsMaster);
    expect(new Set(active.map((row) => row.master)).size).toBe(78);
    for (const row of active) {
      expect(row.bindings, row.master).toHaveLength(1);
      expect(["matches", "aliases"]).toContain(row.bindings[0].interface);
      expect(row.measurements.length, row.master).toBeGreaterThan(0);
      for (const reference of row.measurements) {
        expect(row.loadedSections, row.master).toEqual(
          expect.arrayContaining(reference.corners),
        );
      }
    }
    for (const { models } of [sky130, sg13g2]) {
      const rows = coverage.filter((row) => row.libraryId === models.libraryId);
      for (const row of rows) {
        expect(row.dependency).toMatchObject({
          simulator: "ngspice-46",
          platform: "emscripten/wasm32",
          binarySha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
        for (const binding of row.bindings) {
          if (binding.parameterSource)
            expect(row.implementation).toContainEqual(
              expect.stringContaining("/" + binding.parameterSource + ":"),
            );
        }
      }
      const names = (items) =>
        items.map((row) => row.master.toLowerCase()).sort();
      expect(names(rows.filter((row) => !row.implementation.length))).toEqual(
        models.availability.missingWrappers ?? [],
      );
      expect(
        names(
          rows.filter(
            (row) => row.implementation.length && !row.loadedSections.length,
          ),
        ),
      ).toEqual(models.availability.outsideSections ?? []);
      expect(
        names(
          rows.filter(
            (row) =>
              row.profileListsMaster &&
              (row.missingOsdi.length ||
                row.loadedSections.length !== models.library.sections.length),
          ),
        ),
      ).toEqual([]);
    }
    expect(
      coverage.find((row) => row.master === "sky130_fd_pr__res_xhigh_po"),
    ).toMatchObject({
      loadedSections: ["tt", "ff", "ss", "fs", "sf"],
      nativeTerminals: ["r0", "r1", "sub"],
      bindings: [
        {
          interface: "aliases",
          terminals: [
            { pin: "1", native: "r0", target: "R0" },
            { pin: "2", native: "r1", target: "R1" },
            { pin: "B", native: "sub", target: "B", interaction: "property" },
          ],
        },
      ],
      archivedFixtures: [
        expect.objectContaining({
          platform: "linux/x64",
          circuitAnalyses: ["op", "ac"],
          cornerObservables: expect.objectContaining(
            Object.fromEntries(
              ["tt", "ff", "ss", "fs", "sf"].map((corner) => [
                corner,
                expect.arrayContaining(["resCurrentInA", "resAcInReal"]),
              ]),
            ),
          ),
        }),
      ],
    });
    expect(
      coverage.find((row) => row.master === "sky130_fd_pr__res_generic_po"),
    ).toMatchObject({
      bindings: [
        {
          interface: "aliases",
          terminals: [
            { native: "r0", target: "t1", pin: "1" },
            { native: "r1", target: "t2", pin: "2" },
          ],
        },
      ],
    });
    for (const [master, module] of [
      ["sg13_hv_svaricap", "mosvar"],
      ["cap_cmomf", "cap_cmomf"],
      ["cap_cmomi", "cap_cmomi"],
    ]) {
      const row = coverage.find((r) => r.master === master);
      expect(row).toMatchObject({
        loadedAtDefaultCorner: "nominal",
        missingOsdi: [`osdi/${module}.osdi`],
        profileListsMaster: false,
      });
      expect(row.loadedSections).toHaveLength(137);
    }
    for (const master of [
      "sky130_fd_pr__cap_mim_m3_1",
      "sky130_fd_pr__cap_mim_m3_2",
    ]) {
      const row = coverage.find((row) => row.master === master);
      expect(row.bindings[0].parameters).toEqual(
        expect.arrayContaining([
          ...["w", "l"].map((name) =>
            expect.objectContaining({
              name,
              placementDefault: "5u",
              nativeDefault: "1",
              requiredInEditor: false,
              projectUnit: "m",
              callUnit: "µm",
            }),
          ),
          expect.objectContaining({
            name: "mf",
            callName: "mult",
            declarations: [
              expect.objectContaining({
                name: "mult",
                statement: ".subckt",
                rawValue: "1",
                source: master.endsWith("_1")
                  ? "models_capacitors.spice:101"
                  : "models_capacitors.spice:115",
              }),
            ],
            alsoEmits: "m",
          }),
        ]),
      );
      expect(row.measurements).toMatchObject([
        { analyses: ["ac"], corners: ["tt", "ff", "ss", "fs", "sf"] },
        {
          analyses: ["ac"],
          corners: ["tt", "ff", "ss", "fs", "sf"],
          fixture: "netlists/sky130-passives/testbench.spice",
        },
      ]);
    }
    for (const row of coverage.filter(
      (r) =>
        r.profileListsMaster &&
        r.bindings.some((b) => ["nmos", "pmos"].includes(b.symbol)),
    )) {
      const binding = row.bindings[0];
      expect(["matches", "aliases"], row.master).toContain(binding.interface);
      expect(binding.terminals.map((t) => t.pin)).toEqual(["D", "G", "S", "B"]);
      expect(binding.terminals.map((t) => t.native)).toEqual(
        row.nativeTerminals,
      );
      expect(row.measurements.length, row.master).toBeGreaterThan(0);

      if (/^sky130_fd_pr__nfet_(03v3|05v0)_nvt$/u.test(row.master)) {
        expect(binding.parameters.map((p) => p.name).sort()).toEqual([
          "l",
          "m",
          "nf",
          "w",
        ]);
        expect(row.measurements).toContainEqual(
          expect.objectContaining({
            fixture: "fixtures/process-references/sky130.json",
            analyses: ["op"],
            corners: ["tt", "ff", "ss"],
          }),
        );
        continue;
      }
      // These two libraries share the profile-mos fixture layout and sweep.
      const sky = row.libraryId === sky130.models.libraryId;
      if (!sky && row.libraryId !== sg13g2.models.libraryId) continue;
      expect(binding.interface).toBe("matches");
      expect(
        binding.parameters.filter((p) => ["nrd", "nrs"].includes(p.name)),
      ).toMatchObject(
        sky
          ? ["nrd", "nrs"].map((name) => ({
              name,
              declarations: [{ statement: ".param", rawValue: "{0.14/w}" }],
              registeredTargetDefault: "{0.14/w}",
              requiredInEditor: false,
            }))
          : [],
      );
      expect(row.measurements).toContainEqual(
        expect.objectContaining({
          fixture: "netlists/profile-mos/" + row.master + ".sp",
          analyses: ["op", "dc", "ac"],
          corners: sky
            ? ["tt", "ff", "ss", "fs", "sf"]
            : [
                "nominal",
                ...["ff", "ss", "fs", "sf"].map(
                  (c) => "mos-" + c + "_hbt-typ_res-typ_cap-typ",
                ),
              ],
        }),
      );
    }
    const tapDeclarations = (line, rawValue) =>
      expect.arrayContaining(
        ["resistors_mod.lib", "resistors_mod_mismatch.lib"].map((file) =>
          expect.objectContaining({
            statement: ".param",
            rawValue,
            source: `models/${file}:${line}`,
          }),
        ),
      );
    const tap = coverage.find((row) => row.master === "ptap1");
    expect(tap).toMatchObject({
      libraryId: "sg13g2_pr",
      loadedAtDefaultCorner: "nominal",
      implementation: expect.arrayContaining([
        expect.stringContaining("resistors_mod.lib:"),
      ]),
      bindings: [
        {
          symbol: "resistor",
          interface: "matches",
          parameters: expect.arrayContaining([
            expect.objectContaining({
              name: "r",
              projectUnit: "Ω",
              callUnit: "Ω",
              nativeDefault: "262.8",
              declarations: tapDeclarations(24, "262.8"),
              requiredInEditor: false,
            }),
          ]),
        },
      ],
      measurements: expect.arrayContaining([
        expect.objectContaining({ analyses: ["op"], corners: ["nominal"] }),
      ]),
    });
    for (const row of coverage.filter(
      (row) =>
        row.profileListsMaster &&
        row.bindings.some((b) => b.symbol === "npn" || b.symbol === "pnp"),
    )) {
      const sky = row.libraryId === sky130.models.libraryId;
      if (row.libraryId === "gf180mcu_fd_pr") {
        const pins = row.master.startsWith("npn_")
          ? ["c", "b", "e", "s"]
          : ["c", "b", "e"];
        expect(row.nativeTerminals, row.master).toEqual(pins);
        expect(
          row.bindings[0].terminals.map((terminal) => terminal.target),
        ).toEqual(pins.map((pin) => pin.toUpperCase()));
        expect(row.measurements, row.master).toContainEqual(
          expect.objectContaining({
            fixture: "netlists/gf180mcu/bjt/native.sp",
            analyses: ["op", "dc", "ac"],
            corners: ["bjt_typical", "bjt_ff", "bjt_ss"],
          }),
        );
        continue;
      }
      const family = sky ? "sky130" : "sg13g2";
      expect(row.bindings[0].interface, row.master).toBe("matches");
      expect(row.measurements, row.master).toContainEqual(
        expect.objectContaining({
          fixture: `netlists/${family}-bipolar/testbench.spice`,
          analyses: ["dc", "ac"],
          corners: sky
            ? ["tt", "ff", "ss", "fs", "sf"]
            : [
                "nominal",
                "mos-tt_hbt-bcs_res-typ_cap-typ",
                "mos-tt_hbt-wcs_res-typ_cap-typ",
              ],
        }),
      );
    }
    expect(coverage.find((row) => row.master === "ntap1")).toMatchObject({
      nativeTerminals: ["1", "2"],
      bindings: [
        {
          symbol: "resistor",
          interface: "matches",
          parameters: expect.arrayContaining([
            expect.objectContaining({
              name: "w",
              nativeDefault: "0.78u",
              declarations: tapDeclarations(33, "0.78e-6"),
            }),
            expect.objectContaining({
              name: "m",
              declarations: [],
              registeredTargetDefault: "1",
            }),
          ]),
        },
      ],
      profileListsMaster: true,
      measurements: [
        { analyses: ["op"], corners: ["nominal"] },
        {
          analyses: ["op"],
          fixture: "netlists/sg13g2-passives/testbench.spice",
        },
      ],
    });
    expect(coverage.find((row) => row.master === "dantenna")).toMatchObject({
      loadedAtDefaultCorner: null,
      loadedSections: [],
      implementation: expect.arrayContaining([
        expect.stringContaining("diodes.lib:"),
      ]),
      bindings: [],
      measurements: [],
    });
    for (const suffix of ["03_90", "05_125", "05_220"]) {
      const row = coverage.find(
        (r) => r.master === "sky130_fd_pr__ind_" + suffix,
      );
      if (row.profileListsMaster) {
        expect(row).toMatchObject({
          nativeTerminals: ["a", "b", "ct", "sub"],
          loadedSections: ["tt", "ff", "ss", "fs", "sf"],
          bindings: [{ interface: "matches" }, { interface: "matches" }],
          measurements: [{ analyses: ["ac"], corners: ["tt"] }],
        });
      } else {
        expect(row).toMatchObject({
          implementation: [],
          loadedSections: [],
          bindings: expect.arrayContaining([
            expect.objectContaining({ interface: "unverified" }),
          ]),
          measurements: [],
        });
      }
    }
  });
});

it("discovers unbound native wrappers and keeps scoped cards and model bins out of the public catalogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "pdk-source-inventory-"));
  try {
    const source = join(scratch, "example");
    await createProcessTemplate(source, "example");
    const path = join(source, "models/example.lib.spice");
    const model = (await readFile(path, "utf8")).replace(
      ".endl nominal",
      [
        ".subckt unresolved A B",
        ".model scoped D(IS=1p)",
        "Ds A B scoped",
        ".ends",
        ".model njunction.1 nmos (LEVEL=1)",
        ".endl nominal",
      ].join("\n"),
    );
    await writeFile(path, model);
    const inventory = inspectSourceProcess(source);
    expect(inventory.masters.map(({ name, status }) => [name, status])).toEqual(
      [
        ["example_resistor", "registered"],
        ["unresolved", "review-required"],
      ],
    );
    expect(inventory.internal.map(({ name, kind }) => [name, kind])).toEqual([
      ["scoped", "scoped"],
      ["njunction.1", "bin"],
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
