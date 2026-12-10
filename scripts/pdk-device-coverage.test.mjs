import { describe, expect, it } from "vitest";
import { pdkDeviceCoverage } from "../packages/netlist/scripts/pdk-device-coverage.mjs";

describe("the pinned PDK device inventory", () => {
  it("distinguishes a reviewed tap, a shipped unbound tap and an unshipped reviewed device", () => {
    const coverage = pdkDeviceCoverage();
    expect(
      coverage.find((row) => row.master === "sky130_fd_pr__res_xhigh_po"),
    ).toMatchObject({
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
              requiredInEditor: false,
            }),
          ]),
        },
      ],
      measurements: expect.arrayContaining([
        expect.objectContaining({ analyses: ["op"], corners: ["nominal"] }),
      ]),
    });
    expect(coverage.find((row) => row.master === "ntap1")).toMatchObject({
      implementation: expect.arrayContaining([
        expect.stringContaining("resistors_mod.lib:"),
      ]),
      bindings: [],
      measurements: [],
    });
    expect(
      coverage.find((row) => row.master === "sky130_fd_pr__ind_03_90"),
    ).toMatchObject({
      implementation: [],
      bindings: expect.arrayContaining([
        expect.objectContaining({ interface: "unverified" }),
      ]),
      measurements: [],
    });
  });
});
