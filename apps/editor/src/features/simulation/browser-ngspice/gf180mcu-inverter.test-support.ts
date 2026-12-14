import { readFileSync } from "node:fs";
import { repository } from "./browser-ngspice.test-support";
import { expect } from "vitest";
import { parseProject } from "@icm/project-protocol";
import type { CircuitProject } from "@icm/model";
import { exported } from "./gf180mcu.test-support";

export function savedInverter() {
  return parseProject(
    readFileSync(
      new URL("fixtures/project-compat/gf180-loaded-inverter.icm", repository),
      "utf8",
    ),
  );
}

export const schematic = [
  "X1 out vin 0 0 nfet_03v3 w=4u l=0.6u",
  "X2 out vin vdd vdd pfet_03v3 w=8u l=0.6u",
  "X3 out 0 0 ppolyf_u_1k r_length=50u r_width=2u",
];

export function effectiveCalls(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:X|M|R)\S*\s+.*\b(?:nfet_03v3|pfet_03v3|ppolyf_u_1k)\b/iu.test(line),
    )
    .map((line) => {
      // Normalize references, the exported ground port and omitted unit multipliers.
      const tokens = line
        .toLowerCase()
        .replace(/[()]/gu, "")
        .trim()
        .split(/\s+/)
        .slice(1);
      const master = tokens.findIndex((word) =>
        ["nfet_03v3", "pfet_03v3", "ppolyf_u_1k"].includes(word),
      );
      expect(master).toBeGreaterThan(0);
      const pins = tokens
        .slice(0, master + 1)
        .map((net) => (net === "vss" ? "0" : net));
      const values = tokens
        .slice(master + 1)
        .filter((arg) => arg !== "m=1" && arg !== "nf=1")
        .sort();
      return [...pins, ...values].join(" ");
    })
    .sort();
}

export function checkInverterCalls(project: CircuitProject) {
  const expected = effectiveCalls(schematic.join("\n"));
  for (const format of ["spice", "spectre"] as const)
    expect(effectiveCalls(exported(project, format))).toEqual(expected);

  return expected;
}
