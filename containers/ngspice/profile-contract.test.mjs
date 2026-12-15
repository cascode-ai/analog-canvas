import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const directory = dirname(fileURLToPath(import.meta.url));
const installed = join(
  directory,
  "../../packages/devices/src/processes/installed",
);
const profile = JSON.parse(
  await readFile(
    join(installed, "profiles/hosted-sky130-profile.json"),
    "utf8",
  ),
);
const startup = await readFile(join(directory, "hosted.spiceinit"));

describe("the SKY130 ngspice Profile", () => {
  it("pins the exact startup policy, browser WebAssembly build, and runtime paths", () => {
    expect(profile.id).toBe("sky130-core-continuous-ngspice46-v1");
    expect(profile.displayName).toBe("SKY130 qualified devices · ngspice 46");
    expect(createHash("sha256").update(startup).digest("hex")).toBe(
      profile.startup.contentSha256,
    );
    expect(profile.browser).toMatchObject({
      platform: "emscripten/wasm32",
      models: { root: "/opt/sky130/continuous" },
    });
    expect(profile.models.library).toEqual({
      directive: "lib",
      runtimePath: "/opt/sky130/continuous/sky130.lib.spice",
      sections: ["tt", "ff", "ss", "fs", "sf"],
    });
  });

  it("pins the vendored standard-cell library, outside the model tree (#1596)", async () => {
    expect(profile.cellLibraries).toEqual([
      {
        id: "sky130_fd_sc_hd",
        cells: "sky130_fd_sc_hd",
        contentSha256:
          "6dec6626decd1ee15afacafab9925b1a336ab344b7b5e1bec9d7483f2a6badc3",
        library: {
          directive: "include",
          runtimePath: "/opt/sky130-cells/sky130_fd_sc_hd.spice",
        },
      },
    ]);
    const [cells] = profile.cellLibraries;
    expect(
      createHash("sha256")
        .update(
          await readFile(join(installed, "cells/sky130/sky130_fd_sc_hd.spice")),
        )
        .digest("hex"),
    ).toBe(cells.contentSha256);
    expect(cells.library.runtimePath.startsWith("/opt/sky130/")).toBe(false);
  });

  it("pins the admitted scope, poly and both MIM browser references", () => {
    expect(profile.qualifiedScope).toEqual({
      devices: [
        "sky130_fd_pr__ind_05_220",
        "sky130_fd_pr__ind_05_125",
        "sky130_fd_pr__ind_03_90",
        "sky130_fd_pr__pfet_20v0",
        "sky130_fd_pr__nfet_20v0_zvt",
        "sky130_fd_pr__nfet_20v0_nvt",
        "sky130_fd_pr__nfet_20v0",
        "sky130_fd_pr__pfet_g5v0d16v0",
        "sky130_fd_pr__nfet_g5v0d16v0",
        "sky130_fd_pr__nfet_05v0_nvt",
        "sky130_fd_pr__nfet_03v3_nvt",
        "sky130_fd_pr__res_generic_po",
        "sky130_fd_pr__nfet_01v8",
        "sky130_fd_pr__pfet_01v8",
        "sky130_fd_pr__nfet_01v8_lvt",
        "sky130_fd_pr__pfet_01v8_lvt",
        "sky130_fd_pr__pfet_01v8_hvt",
        "sky130_fd_pr__nfet_g5v0d10v5",
        "sky130_fd_pr__pfet_g5v0d10v5",
        "sky130_fd_pr__res_high_po",
        "sky130_fd_pr__res_xhigh_po",
        "sky130_fd_pr__cap_mim_m3_1",
        "sky130_fd_pr__cap_mim_m3_2",
        "sky130_fd_pr__pnp_05v5_W0p68L0p68",
        "sky130_fd_pr__pnp_05v5_W3p40L3p40",
        "sky130_fd_pr__npn_05v5_W1p00L1p00",
        "sky130_fd_pr__diode_pw2nd_05v5",
        "sky130_fd_pr__diode_pd2nw_05v5",
      ],
      sections: ["tt", "ff", "ss", "fs", "sf"],
      analyses: ["op", "dc", "ac", "tran", "noise"],
    });
    expect(profile.browser.references).toContainEqual(
      expect.objectContaining({
        master: "sky130_fd_pr__res_generic_po",
        analyses: ["op"],
        corners: ["tt"],
        fixture: "fixtures/process-references/sky130.json",
      }),
    );
    for (const master of [
      "sky130_fd_pr__cap_mim_m3_1",
      "sky130_fd_pr__cap_mim_m3_2",
    ]) {
      expect(profile.browser.references).toContainEqual(
        expect.objectContaining({
          master,
          analyses: ["ac"],
          corners: ["tt", "ff", "ss", "fs", "sf"],
          fixture: "netlists/sky130-npn-mim/testbench.spice",
        }),
      );
    }
  });
});
