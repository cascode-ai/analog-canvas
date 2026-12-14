import { existsSync } from "node:fs";
import { it, expect } from "vitest";
import { NetlistProcessSchema } from "@icm/agent-adapter";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { NETLIST_PROFILE_IDS, processPackage } from "@icm/model";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import { deviceModelChoices } from "../../netlist-export/model-catalog";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import { preferencesForProject } from "../../netlist-export/global-models";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { repository } from "./browser-ngspice.test-support";
import {
  savedInverter,
  checkInverterCalls,
} from "./gf180mcu-inverter.test-support";
import { exported, profileId } from "./gf180mcu.test-support";

it("discovers GF180MCU as one installation without losing a saved binding when absent", async () => {
  const installed = existsSync(
    new URL(
      "packages/devices/src/processes/installed/devices/gf180mcu/manifest.json",
      repository,
    ),
  );
  const project = parseProject(serializeProject(savedInverter()));
  checkInverterCalls(project);
  const prefs = preferencesForProject(
    project.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  expect(project.netlistSettings?.process).toBe("gf180mcu");
  expect(NETLIST_PROFILE_IDS.some((id) => String(id) === "gf180mcu")).toBe(
    installed,
  );
  expect(NetlistProcessSchema.safeParse("gf180mcu").success).toBe(installed);
  expect(Boolean(processPackage("gf180mcu"))).toBe(installed);
  const choices = deviceModelChoices(
    project,
    project.topDocumentId,
    "custom",
    "nmos",
  );
  expect(
    choices.some((c) => c.source === "GF180MCU" && c.value === "nfet_03v3"),
  ).toBe(installed);
  expect(Boolean(reviewedExternalBindingForMaster("nfet_03v3"))).toBe(
    installed,
  );
  const caps = await createBrowserNgspiceExecutor().capabilities();
  const profile = caps.profiles.find((p) => p.id === profileId);
  expect(Boolean(profile)).toBe(installed);
  expect(prefs.profiles[prefs.selected].unavailableProcess).toBe(
    installed ? undefined : "gf180mcu",
  );
  for (const name of ["nfet_03v3", "pfet_03v3", "ppolyf_u_1k"]) {
    expect(
      project.externalSubcircuitDefinitions.some((d) => d.name === name),
    ).toBe(true);
  }
});

it("upgrades a loaded legacy interface before clearing and saving symbolic dimensions", () => {
  if (!processPackage("gf180mcu")) return;
  const project = structuredClone(savedInverter());
  const definition = project.externalSubcircuitDefinitions.find(
    (d) => d.name === "ppolyf_u_1k",
  )!;
  const load = project.documents
    .flatMap((d) => d.instances)
    .find((instance) => instance.netlist?.parameters.r_length === "50u")!;
  delete load.netlist!.parameters.r_length;
  const saved = serializeProject(project);
  const reopened = parseProject(saved);
  expect(serializeProject(reopened)).toBe(saved);
  const portable = reopened.externalSubcircuitDefinitions.find(
    (d) => d.id === definition.id,
  )!;
  expect(
    portable.formalParameters.find((p) => p.name === "r_length")?.optional,
  ).toBe(true);
  for (const name of ["uninstalled_load", definition.name]) {
    portable.name = name;
    for (const format of ["spice", "spectre"] as const) {
      const call = exported(reopened, format)
        .split("\n")
        .find((line) => line.includes(name) && line.includes("r_width="));
      expect(call).toContain("r_width=2u");
      expect(call).not.toContain("r_length=");
    }
  }
});
