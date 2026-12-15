import skyProfile from "../../../../../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json";
import ihpProfile from "../../../../../packages/devices/src/processes/installed/profiles/sg13g2/profile.json";
import { describe, expect, it, vi } from "vitest";
import * as engine from "@icm/edit-engine";
import * as devices from "@icm/devices";
import {
  createEmptyProject,
  createEmptyDocument,
  createSimulationFolder,
  type CircuitProject,
} from "@icm/model";
import {
  executeProjectTransaction,
  type ProjectStructureEdit,
} from "@icm/edit-engine";
import {
  createDesignNetlistExport,
  createDraftNetlistPreview,
  compileNgspiceSourceSimulation,
  designExtractsNetlist,
} from "@icm/netlist";
import { createLibraryExampleProject } from "../../examples/library-examples";
import { importSpiceSources } from "@icm/spice";
import { placedInstanceNetlist } from "../component-insert/placed-instance-netlist";
import { liveAgentEditor } from "../../agent/live-agent-editor.test-support";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createDefaultNetlistExportPreferences } from "./netlist-export-preferences";
import {
  FOLLOW_GLOBAL,
  includeGlobalChoice,
  placementModelDraft,
  planInstanceModelSelection,
} from "./model-selection";
import { planGlobalModels, preferencesForProject } from "./global-models";
import { deviceModelChoices } from "./model-catalog";
import {
  createNetlistExportProfile,
  setNetlistDefaultTarget,
  NETLIST_DEVICE_TARGET_OPTIONS,
  type NetlistProfileId,
  NETLIST_PROFILE_IDS,
  processOwnDevice,
  productModelPreset,
} from "./netlist-process-presets";
import {
  planNetlistProcess,
  planInstancePassiveConversion,
  planNetlistProcessReport,
  prepareNetlistProcess,
  createNetlistDefaultsCache,
  preparedNetlistDefaults,
  instanceModelTarget,
  netlistModelInclude,
  placementModelTarget,
  placementProcessFill,
  netlistProcessProjection,
  processPlacementTarget,
} from "./netlist-process";
import { initialInstanceNetlist } from "./netlist-authoring";
import { importNetlistSources } from "./netlist-source-import";
import { planNetlistCodeEdit } from "./netlist-code-edit";
import { workspaceNetlist } from "../../headless/artifacts";

/** The devices still waiting for a model, as the Process count reads them. */
const netlistProcessPendingInstances = (
  project: CircuitProject,
  profile: Parameters<typeof prepareNetlistProcess>[1],
) =>
  prepareNetlistProcess(project, profile, { onlyMissing: true }).instanceCount;

function apply(
  project: CircuitProject,
  profile = createNetlistExportProfile("abstract"),
  options: Parameters<typeof planNetlistProcess>[2] = {},
) {
  const edits = planNetlistProcess(project, profile, options);
  if (!edits.length) return project;
  const result = executeProjectTransaction(project, {
    transactionId: "process-test",
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    actor: { kind: "human", id: "test" },
    edits,
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return result.project;
}
function exported(
  project: CircuitProject,
  format: "spice" | "spectre" = "spice",
) {
  const result = createDesignNetlistExport(project, { format });
  expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
  if (result.status !== "ready") throw new Error("Export blocked");
  return result.file.text;
}

it("a family change updates an existing follower but preserves its explicit twin", () => {
  const project = createEmptyProject("global", "Model scope");
  const prefs = createDefaultNetlistExportPreferences();
  const cell = project.documents[0]!;
  const add = (id: string) => ({
    kind: "add_instance" as const,
    instance: {
      id,
      reference: id,
      symbolId: "nmos",
      placement: null,
      netlist: placedInstanceNetlist(
        "nmos",
        { w: "1u" },
        placementModelTarget(project, prefs, "nmos"),
        project,
        prefs.profiles.sky130,
      )!,
    },
  });
  const placed = executeProjectTransaction(project, {
    transactionId: "place",
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    actor: { kind: "human", id: "user" },
    edits: placementProcessFill(project, prefs, cell.id, [
      add("M1"),
      add("M2"),
    ])!,
  });
  if (!placed.ok) throw Error(placed.error.message);
  const [first, second] = placed.project.documents[0]!.instances;
  expect(first!.netlist?.followGlobal).toBe(true);
  expect(second!.netlist?.followGlobal).toBe(true);
  const explicit = planInstanceModelSelection(
    placed.project,
    placed.project.documents[0]!,
    second!,
    "sky130_fd_pr__nfet_01v8",
    prefs.profiles.sky130,
  );
  const commit = (source: CircuitProject, edits: ProjectStructureEdit[]) => {
    const result = executeProjectTransaction(source, {
      transactionId: "update",
      projectId: source.id,
      expectedStructureRevision: source.structureRevision,
      actor: { kind: "human", id: "user" },
      edits,
    });
    if (!result.ok) throw Error(result.error.message);
    return result.project;
  };
  const adjusted = structuredClone(prefs);
  adjusted.profiles.sky130.devices.nmos.parameters.w = "3u";
  adjusted.profiles.sky130.devices.nmos.parameters.l = "250n";
  const resized = commit(
    placed.project,
    planGlobalModels(placed.project, prefs, adjusted),
  );
  expect(
    parseProject(serializeProject(resized)).documents[0]!.instances[0]!.netlist
      ?.parameters,
  ).toMatchObject({ w: "1u", l: "250n" });
  const extracted = structuredClone(placed.project);
  extracted.documents[0]!.instances[0]!.netlist!.parameters.nrd = "0";
  expect(() =>
    planGlobalModels(extracted, prefs, { ...prefs, selected: "sg13g2" }),
  ).toThrow(/M1.*nrd/i);
  const omitted = structuredClone(placed.project);
  const manual = omitted.documents[0]!.instances[0]!.netlist!;
  delete manual.placementDefaults;
  manual.parameters = { w: "1u" };
  const abstract = { ...prefs, selected: "abstract" as const };
  const generic = commit(omitted, planGlobalModels(omitted, prefs, abstract));
  const back = commit(generic, planGlobalModels(generic, abstract, prefs));
  // Abstract requires W and L. Optional counts remain omitted.
  expect(back.documents[0]!.instances[0]!.netlist?.parameters).toEqual({
    w: "1u",
    l: "150n",
  });
  expect(back.documents[0]!.instances[0]!.netlist?.placementDefaults).toEqual([
    "l",
  ]);
  expect(back.documents[0]!.instances[1]!.netlist?.parameters.l).toBe("150n");
  const mixed = commit(placed.project, explicit.edits);
  const ihp = { ...prefs, selected: "sg13g2" as const };
  const compatible = commit(omitted, planGlobalModels(omitted, prefs, ihp));
  expect(compatible.documents[0]!.instances[0]!.netlist?.parameters).toEqual({
    w: "1u",
  });
  expect(compatible.documents[0]!.instances[1]!.netlist?.parameters.l).toBe(
    "130n",
  );
  const changed = commit(mixed, planGlobalModels(mixed, prefs, ihp));
  const saved = parseProject(serializeProject(changed));
  const [m1, m2] = saved.documents[0]!.instances;
  expect(saved.netlistSettings?.process).toBe("sg13g2");
  expect(instanceModelTarget(saved, m1!)).toBe("sg13_lv_nmos");
  expect(m1!.netlist?.parameters).toMatchObject({ w: "1u", l: "130n" });
  expect(instanceModelTarget(saved, m2!)).toBe("sky130_fd_pr__nfet_01v8");
  expect(m2!.netlist?.followGlobal).toBeUndefined();
  const restored = commit(
    saved,
    planGlobalModels(saved, ihp, ihp, { family: "nmos" }),
  );
  expect(
    restored.documents[0]!.instances.every(
      (i) =>
        i.netlist?.followGlobal &&
        instanceModelTarget(restored, i) === "sg13_lv_nmos",
    ),
  ).toBe(true);
});

for (const [process, profile] of [
  ["sky130", skyProfile],
  ["sg13g2", ihpProfile],
] as const) {
  it.each(
    profile.qualifiedScope.devices.filter((name) =>
      /fet_|_[np]mos$/.test(name),
    ),
  )("places %s with an inferred bulk and design dimensions", async (master) => {
    const prefs = createDefaultNetlistExportPreferences();
    prefs.selected = process;
    const family = /pfet|pmos/.test(master) ? "pmos" : "nmos";
    const symbol = /_20v0|_g5v0d16v0/.test(master)
      ? family === "pmos"
        ? "pdmos"
        : "ndmos"
      : family;
    prefs.profiles[process] = setNetlistDefaultTarget(
      prefs.profiles[process],
      family,
      master,
    );
    const { client, controller } = liveAgentEditor({
      planning: {
        processModelTarget: (project, id) =>
          placementModelTarget(project, prefs, id),
        processFill: (project, documentId, edits) =>
          placementProcessFill(project, prefs, documentId, edits),
      },
    });
    await client.connect("session-1.code");
    const result = await client.applyActions([
      {
        kind: "place-component",
        symbol,
        reference: "M1",
        position: { x: 0, y: 0 },
      },
    ]);
    expect(result.ok, result.message).toBe(true);
    const project = parseProject(serializeProject(controller.project));
    const cell = project.documents[0]!;
    const part = cell.instances[0]!;
    expect(instanceModelTarget(project, part)).toBe(master);
    expect(part.netlist?.parameters).toEqual(
      productModelPreset(symbol, master),
    );
    for (const pinName of ["D", "G", "S"])
      cell.nets.push({
        id: pinName,
        terminals: [{ instanceId: part.id, pinName }],
      });
    const line = exported(project)
      .split("\n")
      .find((l) => l.startsWith("XM1 "));
    expect(line?.split(" ").slice(4, 6)).toEqual([
      family === "pmos" ? "VDD" : "VSS",
      master,
    ]);
  });
}

it("ships usable starting sizes for reviewed variable-geometry PDK bindings", () => {
  for (const binding of devices.reviewedExternalDeviceBindings) {
    const dimensions = binding.parameters.filter(
      ({ displayRole }) => displayRole === "width" || displayRole === "length",
    );
    if (binding.legacy || !dimensions.length) continue;
    const preset = productModelPreset(binding.symbolId, binding.masterName);
    for (const { name } of dimensions)
      expect(preset[name], `${binding.masterName} ${name}`).toBeTruthy();
    expect(
      devices.reviewedParameterIssues(binding, preset, binding.masterName),
    ).toEqual([]);
  }
  for (const [master, width, length, feed] of [
    ["cap_cmim", "7u", "7u", undefined],
    ["cap_rfcmim", "10u", "10u", "5u"],
  ] as const) {
    const binding = devices.reviewedExternalBindingForMaster(master)!;
    expect(productModelPreset("capacitor", master)).toMatchObject({
      w: width,
      l: length,
      ...(feed ? { wfeed: feed } : {}),
    });
    expect(
      binding.parameters.find(({ name }) => name === "l")?.targetDefaultValue,
    ).toBe("7u");
    expect(
      binding.parameters.find(({ name }) => name === "wfeed")
        ?.targetDefaultValue,
    ).toBe(feed ? "2u" : undefined);
  }
});

it("reopens imported calls with omitted, zero and expression overrides and locates an untranslatable value", async () => {
  const source = [
    ".subckt load p n trim=1 scale=2 pwlPoints=0",
    "Rbody p n 1k",
    ".ends load",
    ".subckt dut a b factor=1",
    "Xomit a b load",
    "Xzero a b load trim=0",
    "Xexpr a b load scale='factor*1Meg'",
    "Xbare a b load scale=factor*1Meg",
    "Xparen a b load scale=(factor*1Meg)",
    "Xnested a b load scale={factor}",
    "Xpoints a b load pwlPoints=0",
    ".ends dut",
  ].join("\n");
  const reopen = async (text: string) => {
    const result = await importSpiceSources(
      [{ path: "loads.sp", bytes: new TextEncoder().encode(text) }],
      "loads.sp",
    );
    expect(result.successful, JSON.stringify(result.diagnostics)).toBe(true);
    return parseProject(serializeProject(result.project!));
  };
  const project = await reopen(source);
  const spice = exported(project);
  expect(spice).toMatch(/^Xomit a b load$/imu);
  expect(spice).toMatch(/^Xzero a b load trim=0$/imu);
  expect(spice).toMatch(/^Xexpr a b load scale=['{]factor\*1Meg['}]$/imu);
  const spectre = exported(project, "spectre");
  expect(spectre).toMatch(
    /^Xexpr \(a b\) load scale=\(?factor\*(?:1M|1000000)\)?$/mu,
  );
  expect(spice).toMatch(/^Xparen a b load scale=\(factor\*1Meg\)$/imu);
  for (const ref of ["Xbare", "Xparen"]) {
    expect(spectre).toMatch(
      new RegExp(
        `^${ref} \\(a b\\) load scale=\\(?factor\\*(?:1M|1000000)\\)?$`,
        "imu",
      ),
    );
  }
  const native = await reopen(
    source
      .replace("scale=factor*1Meg", "scale=agauss(factor,1,3)")
      .replace("'factor*1Meg'", "{factor +}")
      .replace("scale={factor}", "scale={{factor}}")
      .replace("load pwlPoints=0", "load pwlPoints=agauss(1,2,3)"),
  );
  expect(exported(native)).toContain("agauss(factor,1,3)");
  const blocked = createDesignNetlistExport(native, { format: "spectre" });
  const cell = native.documents.find(
    (item) => item.id === native.topDocumentId,
  )!;
  expect(blocked.status).toBe("blocked");
  for (const ref of ["xexpr", "xbare", "xnested", "xpoints"]) {
    const expr = cell.instances.find(
      (item) => item.reference?.toLowerCase() === ref,
    )!;
    expect(blocked.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: "error",
        documentId: cell.id,
        objectIds: [expr.id],
        parameter:
          ref === "xpoints" ? expect.stringMatching(/^pwlPoints$/iu) : "scale",
      }),
    );
  }
});

it("reopens legacy source tails and case-insensitive point lists for Spectre", async () => {
  const result = await importSpiceSources(
    [
      {
        path: "v.sp",
        bytes: new TextEncoder().encode(
          ".subckt dut a b\nV1 a b DC 0\n.ends dut",
        ),
      },
    ],
    "v.sp",
  );
  const project = result.project!;
  const source = project.documents
    .find((cell) => cell.id === project.topDocumentId)!
    .instances.find((instance) => instance.reference === "V1")!;
  const sources = [
    [{ dc: "0.9 AC 1 0" }, "dc=0.9 mag=1 phase=0"],
    [
      { dc: "0.9 AC 1 0 PULSE(0.9 0.91 1u 1n 1n 1u 3u)" },
      "type=pulse val0=0.9 val1=0.91 delay=1u rise=1n fall=1n width=1u period=3u dc=0.9 mag=1 phase=0",
    ],
    [{ waveform: "pwl", PWLPOINTS: "0 0, 1n 1" }, "type=pwl wave=[0 0 1n 1]"],
  ] as const;
  for (const [parameters, expected] of sources) {
    source.netlist!.parameters = { ...parameters };
    const saved = serializeProject(project);
    const reopened = parseProject(saved);
    expect(exported(reopened, "spectre")).toContain(expected);
    expect(serializeProject(reopened)).toBe(saved);
  }
});

it("locates overrides outside a reviewed passive's interface after reopening", async () => {
  const text =
    ".subckt dut a b\nXR1 a b 0 rppd w=500n l=500n value=1k\n.ends dut";
  const result = await importSpiceSources(
    [{ path: "r.sp", bytes: new TextEncoder().encode(text) }],
    "r.sp",
  );
  const project = parseProject(serializeProject(result.project!));
  for (const format of ["spice", "spectre"] as const) {
    const exported = createDesignNetlistExport(project, { format });
    expect(exported.status).toBe("blocked");
    expect(exported.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "UNKNOWN_SUBCIRCUIT_PARAMETER",
        parameter: "value",
      }),
    );
  }
});

it("prints a reviewed geometry expression in the selected dialect", async () => {
  const text =
    ".subckt dut a b span=2\nXC1 a b sky130_fd_pr__cap_mim_m3_1 w={span} l=5 mf=1\n.ends dut";
  const result = await importSpiceSources(
    [{ path: "mim.sp", bytes: new TextEncoder().encode(text) }],
    "mim.sp",
  );
  expect(result.successful).toBe(true);
  const project = parseProject(serializeProject(result.project!));
  expect(exported(project)).toContain("w={span}");
  expect(exported(project, "spectre")).toMatch(/\bw=\(?span\)?\s/u);
  const spectre = createDesignNetlistExport(project, {
    format: "spectre",
    includeLocations: true,
  });
  if (spectre.status !== "ready") throw Error("Export blocked");
  const edited = planNetlistCodeEdit(
    project,
    spectre,
    spectre.file.text.replace("w=span", "w=span*2"),
  );
  expect(edited.ok, JSON.stringify(edited)).toBe(true);
});

it.each([
  ["ptap1", "p n", "r", "{ternary_fcn(1,400,200)}"],
  ["sky130_fd_pr__nfet_01v8", "d g s b", "ad", "{area > 1 ? area : 0}"],
])(
  "locates an unsupported Spectre scalar on %s and preserves its native SPICE call",
  async (master, pins, parameter, expression) => {
    const text = [
      `.subckt example ${pins}`,
      `X1 ${pins} ${master} ${parameter}=${expression}`,
      ".ends example",
    ].join("\n");
    const imported = await importSpiceSources(
      [{ path: "example.sp", bytes: new TextEncoder().encode(text) }],
      "example.sp",
    );
    const project = imported.project!;
    const document = project.documents.find(
      (cell) => cell.id === project.topDocumentId,
    )!;
    expect(exported(project)).toContain(`${parameter}=${expression}`);
    const original = serializeProject(project);
    const result = createDesignNetlistExport(project, { format: "spectre" });
    expect(result).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "UNTRANSLATABLE_PARAMETER_EXPRESSION",
          severity: "error",
          documentId: document.id,
          objectIds: [document.instances[0]!.id],
          parameter,
          message: expect.stringContaining(expression),
        }),
      ]),
    });
    expect(serializeProject(project)).toEqual(original);
  },
);

it("keeps SG13G2 PCell guidance out of Agent electrical gates (#2865)", async () => {
  const text = [
    ".subckt widths d g s b",
    "XM1 d g s b sg13_hv_nmos w=40u l=450n ng=4",
    "XM2 d g s b sg13_hv_nmos w=44u l=450n ng=4",
    ".ends widths",
  ].join("\n");
  const imported = await importSpiceSources(
    [{ path: "widths.sp", bytes: new TextEncoder().encode(text) }],
    "widths.sp",
  );
  const project = imported.project!;
  const { service } = liveAgentEditor({ project });
  const snapshot = service.handle({
    apiVersion: "3.0",
    requestId: "width-gates",
    operation: "snapshot",
    documentId: project.topDocumentId,
    projection: "state",
    diagnosticDetail: "items",
  });
  expect(snapshot).toMatchObject({
    ok: true,
    diagnostics: expect.arrayContaining([
      expect.objectContaining({
        code: "REVIEWED_PCELL_GUIDANCE",
        severity: "info",
        gateEligible: false,
        message: expect.stringContaining("40u"),
      }),
      expect.objectContaining({
        code: "REVIEWED_SIZE_OUT_OF_RANGE",
        severity: "warning",
        gateEligible: true,
        message: expect.stringContaining("11 µm"),
      }),
    ]),
  });
});

it("reads an ICS55 inverter and retains its threshold variants, bulk nets and sizes on export", async () => {
  const text = [
    ".subckt inverter A Y VDD VSS PW NW",
    "MN Y A VSS PW nm1p2_lvt_lp W=180n L=60n MR=1",
    "MP Y A VDD NW pm1p2_hvt_lp W=300n L=60n MR=2",
    ".ends inverter",
  ].join("\n");
  const imported = await importSpiceSources(
    [{ path: "inverter.sp", bytes: new TextEncoder().encode(text) }],
    "inverter.sp",
  );
  const project = imported.project!;
  expect(project.netlistSettings).toBeUndefined();
  const netlist = exported(netlistProcessProjection(project, "ics55").project);
  expect(netlist).toMatch(
    /^MN Y A VSS PW nm1p2_lvt_lp .*l=60n.*mr=1.*w=180n/imu,
  );
  expect(netlist).toMatch(
    /^MP Y A VDD NW pm1p2_hvt_lp .*l=60n.*mr=2.*w=300n/imu,
  );
  expect(netlist).not.toMatch(/\.model\s+[np]m1p2/iu);
  const switched = apply(project, createNetlistExportProfile("ics55"), {
    family: "pmos",
  });
  expect(exported(switched)).toMatch(/^MP Y A VDD NW pm1p2_svt_lp .*mr=2/imu);
});

describe("GPDK045", () => {
  // Shaped like the Gallery's GPDK045 SerDes cells, read from Virtuoso.
  const source = [
    "simulator lang=spectre",
    "subckt cml_buf (vdd vss inp inn outp outn bias)",
    "NM0 (outp inn tail vss) nmos1v_lvt l=50n m=4 nf=1 w=2u",
    "NM1 (outn inp tail vss) nmos1v_lvt l=50n m=4 nf=1 w=2u",
    "NM2 (tail bias vss vss) nmos2v l=200n m=2 nf=2 w=1u",
    "PM0 (outp outn vdd vdd) pmos1v l=45n m=1 nf=1 w=500n",
    "PM1 (outn outp vdd vdd) pmos1v_hvt l=45n m=1 nf=1 w=500n",
    "ends cml_buf",
  ].join("\n");
  const read = async () => {
    const imported = await importNetlistSources(
      [{ path: "cml.scs", bytes: new TextEncoder().encode(source) }],
      "cml.scs",
    );
    if (imported.status !== "imported")
      throw new Error(JSON.stringify(imported.diagnostics));
    return imported.project;
  };

  it("keeps GPDK045 calls independent of the global process and includes the kit in Spectre only", async () => {
    const project = await read();
    expect(
      preferencesForProject(
        project.netlistSettings,
        createDefaultNetlistExportPreferences(),
      ).selected,
    ).toBe("sky130");
    const kept = netlistProcessProjection(project, "gpdk045").project;
    const spectre = createDesignNetlistExport(kept, {
      format: "spectre",
      includeLocations: true,
      modelInclude: netlistModelInclude(kept, "spectre"),
    });
    if (spectre.status !== "ready") throw new Error("Export blocked");
    expect(spectre.file.text).toMatch(
      /^simulator lang=spectre\ninclude "<models>\/gpdk045\.scs" section=tt\n\nsubckt /u,
    );
    // The whole Process keeps each device's threshold and oxide.
    expect(spectre.file.text).toMatch(
      /^MNM0 \(outp inn tail vss\) nmos1v_lvt l=50n m=4 nf=1 w=2u$/mu,
    );
    expect(spectre.file.text).toMatch(
      /^MNM2 .* nmos2v l=200n m=2 nf=2 w=1u$/mu,
    );
    expect(spectre.file.text).toMatch(/^MPM1 .* pmos1v_hvt /mu);
    // A value edited in the code still finds its field below the include.
    const edited = planNetlistCodeEdit(
      kept,
      spectre,
      spectre.file.text.replace("nmos2v l=200n", "nmos2v l=300n"),
    );
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    expect(
      netlistModelInclude(kept, "spectre", {
        directory: "/pdk/models/spectre/",
        corner: "ss",
      }),
    ).toEqual({ path: "/pdk/models/spectre/gpdk045.scs", section: "ss" });
    expect(netlistModelInclude(kept, "spice")).toBeUndefined();
    expect(exported(kept)).not.toMatch(/include|\.lib/iu);
    // Another Process's Project includes nothing.
    const sky130 = netlistProcessProjection(project, "sky130").project;
    expect(netlistModelInclude(sky130, "spectre")).toBeUndefined();
  });

  it("keeps the GPDK045 library with GPDK045 and SKY130 devices in one Spectre circuit", async () => {
    const mixed = apply(await read(), createNetlistExportProfile("sky130"), {
      family: "pmos",
    });
    const result = createDesignNetlistExport(mixed, {
      format: "spectre",
      modelInclude: netlistModelInclude(mixed, "spectre"),
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(
      'include "<models>/gpdk045.scs" section=tt',
    );
    expect(result.file.text).toContain(" nmos2v ");
    expect(result.file.text).toContain(" sky130_fd_pr__pfet_01v8 ");
  });

  it("chooses a family's device with the kit CDF's geometry", async () => {
    const profile = createNetlistExportProfile("gpdk045");
    expect(profile.devices.nmos).toMatchObject({
      target: "nmos1v",
      parameters: { l: "45n", w: "120n", m: "1", nf: "1" },
    });
    expect(profile.devices.pmos.target).toBe("pmos1v");
    expect(profile.models).toEqual({ directory: "<models>", corner: "tt" });
    const thick = setNetlistDefaultTarget(profile, "pmos", "pmos2v");
    expect(thick.devices.pmos.parameters).toMatchObject({
      l: "150n",
      w: "400n",
    });
    const switched = apply(await read(), thick, { family: "pmos" });
    expect(exported(switched)).toMatch(/^MPM1 .* pmos2v /mu);
    expect(exported(switched)).toMatch(/^MNM2 .* nmos2v /mu);
  });
});

describe("what the process still owes a circuit", () => {
  it("prepares many devices with one complete validation, preserving the exact Fill plan", () => {
    const project = createEmptyProject(
      "dense-preparation",
      "Dense preparation",
    );
    for (let index = 0; index < 120; index++)
      project.documents[0]!.instances.push({
        id: `M${index + 1}`,
        reference: `M${index + 1}`,
        symbolId: "nmos",
        placement: null,
        netlist: { parameters: { w: "7u", l: "240n", m: "4" } },
      });
    const before = structuredClone(project);
    const execute = vi.spyOn(engine, "executeProjectTransaction");
    const references = vi.spyOn(devices, "createReferenceIndex");
    try {
      const prepared = prepareNetlistProcess(
        project,
        createNetlistExportProfile("abstract"),
        { onlyMissing: true },
      );
      expect(execute).toHaveBeenCalledTimes(1);
      // Filling defaults does not change References: build their complete
      // index once for planning and once for the authoritative transaction.
      expect(references.mock.calls.length).toBeLessThanOrEqual(3);
      expect(prepared.instanceCount).toBe(120);
      expect(project).toEqual(before);
      const result = executeProjectTransaction(project, {
        transactionId: "prepared-fill",
        projectId: project.id,
        expectedStructureRevision: project.structureRevision,
        actor: { kind: "human", id: "test" },
        edits: prepared.edits,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      for (const instance of result.project.documents[0]!.instances)
        expect(instance.netlist!.parameters).toMatchObject({
          w: "7u",
          l: "240n",
          m: "4",
        });
      expect(
        prepareNetlistProcess(
          result.project,
          createNetlistExportProfile("abstract"),
          { onlyMissing: true },
        ),
      ).toEqual({ edits: [], instanceCount: 0, conversions: [] });
    } finally {
      execute.mockRestore();
      references.mockRestore();
    }
  });
  function twoBareDevices(): CircuitProject {
    const project = createEmptyProject("bare", "Bare");
    project.documents[0]!.instances.push(
      {
        id: "M1",
        reference: "M1",
        symbolId: "nmos",
        placement: null,
        netlist: { parameters: {} },
      },
      {
        id: "M2",
        reference: "M2",
        symbolId: "pmos",
        placement: null,
        netlist: { parameters: {} },
      },
    );
    return project;
  }

  it("counts the devices a circuit drawn before the process would gain", () => {
    const project = twoBareDevices();
    const sky130 = createNetlistExportProfile("sky130");
    expect(netlistProcessPendingInstances(project, sky130)).toBe(2);

    // Applying it settles the debt, and asking again costs nothing.
    const filled = apply(project, sky130, { onlyMissing: true });
    expect(netlistProcessPendingInstances(filled, sky130)).toBe(0);
    expect(
      planNetlistProcess(filled, sky130, { onlyMissing: true }),
    ).toHaveLength(0);
  });

  it("fills devices drawn with no netlist record at all", () => {
    // As an Agent or an early editor drew them: a symbol and a Reference only.
    const project = createEmptyProject("unrecorded", "Unrecorded");
    project.documents[0]!.instances.push(
      { id: "Q1", reference: "M1", symbolId: "nmos", placement: null },
      { id: "CF1", reference: "CF1", symbolId: "capacitor", placement: null },
      { id: "RL", reference: "RL", symbolId: "resistor", placement: null },
    );
    const sky130 = createNetlistExportProfile("sky130");
    expect(netlistProcessPendingInstances(project, sky130)).toBe(3);

    const filled = apply(project, sky130, { onlyMissing: true });
    const [mos, capacitor, resistor] = filled.documents[0]!.instances;
    expect(instanceModelTarget(filled, mos!)).toBe("sky130_fd_pr__nfet_01v8");
    expect(mos!.netlist?.parameters).toEqual({});
    expect(capacitor!.netlist?.parameters.value).toBe("1p");
    expect(resistor!.netlist?.parameters.value).toBe("1k");
    expect(netlistProcessPendingInstances(filled, sky130)).toBe(0);
  });

  describe("drain-extended devices", () => {
    function mixedDevices(): CircuitProject {
      const project = createEmptyProject("dmos", "DMOS");
      project.documents[0]!.instances.push(
        ...(
          [
            ["M1", "ndmos"],
            ["M2", "pdmos"],
            ["M3", "nmos"],
          ] as const
        ).map(([id, symbolId]) => ({
          id,
          reference: id,
          symbolId,
          placement: null,
          netlist: { parameters: {} },
        })),
      );
      return project;
    }

    it("take the process's 16 V device with its own geometry", () => {
      const sky130 = createNetlistExportProfile("sky130");
      const project = mixedDevices();
      expect(netlistProcessPendingInstances(project, sky130)).toBe(3);

      const filled = apply(project, sky130, { onlyMissing: true });
      const [ndmos, pdmos, mos] = filled.documents[0]!.instances;
      expect(instanceModelTarget(filled, ndmos!)).toBe(
        "sky130_fd_pr__nfet_g5v0d16v0",
      );
      expect(ndmos!.netlist?.parameters).toEqual({});
      expect(instanceModelTarget(filled, pdmos!)).toBe(
        "sky130_fd_pr__pfet_g5v0d16v0",
      );
      expect(pdmos!.netlist?.parameters).toEqual({});
      expect(instanceModelTarget(filled, mos!)).toBe("sky130_fd_pr__nfet_01v8");
      expect(mos!.netlist?.parameters).toEqual({});
    });

    it("follow a family choice only when the model fits them", () => {
      const sky130 = createNetlistExportProfile("sky130");
      const filled = apply(mixedDevices(), sky130, { onlyMissing: true });
      // A core model for the NMOS family leaves the DMOS on 16 V ...
      const lvt = apply(
        filled,
        setNetlistDefaultTarget(sky130, "nmos", "sky130_fd_pr__nfet_01v8_lvt"),
        { family: "nmos" },
      );
      const [ndmos, , mos] = lvt.documents[0]!.instances;
      expect(instanceModelTarget(lvt, ndmos!)).toBe(
        "sky130_fd_pr__nfet_g5v0d16v0",
      );
      expect(instanceModelTarget(lvt, mos!)).toBe(
        "sky130_fd_pr__nfet_01v8_lvt",
      );
      // ... and the 20 V device moves only the DMOS, with its model default.
      const fixed = setNetlistDefaultTarget(
        sky130,
        "nmos",
        "sky130_fd_pr__nfet_20v0",
      );
      const hv20 = apply(lvt, fixed, { family: "nmos" });
      const [ndmos20, , mos20] = hv20.documents[0]!.instances;
      expect(instanceModelTarget(hv20, ndmos20!)).toBe(
        "sky130_fd_pr__nfet_20v0",
      );
      expect(ndmos20!.netlist?.parameters).toEqual({});
      expect(instanceModelTarget(hv20, mos20!)).toBe(
        "sky130_fd_pr__nfet_01v8_lvt",
      );
      const explicit = structuredClone(lvt);
      explicit.documents[0]!.instances[0]!.netlist!.parameters.m = "1";
      expect(
        apply(explicit, fixed, { family: "nmos" }).documents[0]!.instances[0]!
          .netlist?.parameters,
      ).toEqual({ m: "1" });
    });

    it("keep their finding where the process has no high-voltage device", () => {
      // A custom process naming SKY130's core model offers no DMOS device.
      const custom = setNetlistDefaultTarget(
        createNetlistExportProfile("custom"),
        "nmos",
        "sky130_fd_pr__nfet_01v8",
      );
      const project = mixedDevices();
      const filled = apply(project, custom, { onlyMissing: true });
      const [ndmos, , mos] = filled.documents[0]!.instances;
      expect(instanceModelTarget(filled, ndmos!)).toBe("");
      expect(instanceModelTarget(filled, mos!)).toBe("sky130_fd_pr__nfet_01v8");
    });
  });

  it("fills the rest when a device's Reference refuses netlist edits", () => {
    // A MOS drawn as Q1 cannot take a netlist edit until it is renamed.
    const project = createEmptyProject("misnamed", "Misnamed");
    project.documents[0]!.instances.push(
      { id: "Q1", reference: "Q1", symbolId: "nmos", placement: null },
      { id: "M2", reference: "M2", symbolId: "nmos", placement: null },
    );
    const sky130 = createNetlistExportProfile("sky130");
    expect(netlistProcessPendingInstances(project, sky130)).toBe(1);

    const filled = apply(project, sky130, { onlyMissing: true });
    const [misnamed, mos] = filled.documents[0]!.instances;
    expect(misnamed!.netlist).toBeUndefined();
    expect(instanceModelTarget(filled, mos!)).toBe("sky130_fd_pr__nfet_01v8");
  });

  it("leaves what the author already said alone", () => {
    const project = twoBareDevices();
    project.documents[0]!.instances[0]!.netlist = {
      binding: { kind: "model", deviceClass: "mos", name: "NMOS" },
      parameters: { w: "4u", l: "180n", m: "1", nf: "1" },
    };
    const sky130 = createNetlistExportProfile("sky130");
    expect(netlistProcessPendingInstances(project, sky130)).toBe(1);
    const filled = apply(project, sky130, { onlyMissing: true });
    const authored = filled.documents[0]!.instances[0]!;
    expect(authored.netlist?.parameters.w).toBe("4u");
    expect(
      authored.netlist?.binding?.kind === "model" &&
        authored.netlist.binding.name,
    ).toBe("NMOS");
  });
});

describe("a part placed into a Process (#1251)", () => {
  const preferences = (selected: NetlistProfileId) => ({
    ...createDefaultNetlistExportPreferences(),
    selected,
  });
  const place = (symbolId: string, parameters: Record<string, string> = {}) =>
    ({
      kind: "add_instance",
      instance: {
        id: "Q1",
        symbolId,
        reference: symbolId === "resistor" ? "R1" : "Q1",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
        netlist: { parameters },
      },
    }) as const;
  const commit = (project: CircuitProject, edits: ProjectStructureEdit[]) => {
    const result = executeProjectTransaction(project, {
      transactionId: "place",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits,
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.project;
  };

  it("applies presets across Cells, protects explicit values, and refuses the entire unsafe change", () => {
    const project = createEmptyProject("scope", "Scope");
    project.documents.push(createEmptyDocument("other", "Other"));
    const defaults = preferences("sky130");
    for (const cell of project.documents) {
      cell.instances.push({
        id: "C1",
        reference: "C1",
        symbolId: "capacitor",
        placement: null,
        netlist: placedInstanceNetlist(
          "capacitor",
          {},
          undefined,
          project,
          defaults.profiles.sky130,
        )!,
      });
    }
    const manual = project.documents[1]!.instances[0]!.netlist!;
    delete manual.placementDefaults;
    manual.parameters.value = "c_load";
    const before = structuredClone(project);
    expect(() =>
      planGlobalModels(project, defaults, preferences("sg13g2")),
    ).toThrow(/Other.*C1.*numeric/i);
    expect(project).toEqual(before);
    const custom = preferences("sky130");
    custom.profiles.sky130.devices.capacitor.parameters.value = "3p";
    const changed = commit(
      project,
      planGlobalModels(project, defaults, custom),
    );
    expect(
      changed.documents.map(
        (cell) => cell.instances[0]!.netlist?.parameters.value,
      ),
    ).toEqual(["3p", "c_load"]);
    const conflicting = preferences("ics55");
    conflicting.profiles.sky130.devices.capacitor.parameters.value = "5p";
    const effective = preferencesForProject(
      parseProject(serializeProject(changed)).netlistSettings,
      conflicting,
    );
    expect(effective.selected).toBe("sky130");
    expect(effective.profiles.sky130.devices.capacitor.parameters.value).toBe(
      "3p",
    );
    delete changed.documents[1]!.instances[0]!.netlist!.followGlobal;
    const released = commit(
      changed,
      planGlobalModels(changed, custom, custom, {
        documentId: "other",
        instanceIds: ["C1"],
      }),
    );
    expect(released.documents[1]!.instances[0]!.netlist?.followGlobal).toBe(
      true,
    );
    expect(released.documents[1]!.instances[0]!.netlist?.parameters.value).toBe(
      "c_load",
    );
  });

  it("uses the same family default in Properties and selection restore, even alongside a source", () => {
    const project = createEmptyProject("scope", "Scope");
    const sky = preferences("sky130"),
      ihp = preferences("sg13g2");
    const cell = project.documents[0]!;
    const netlist = placedInstanceNetlist(
      "capacitor",
      {},
      undefined,
      project,
      sky.profiles.sky130,
    )!;
    delete netlist.followGlobal;
    cell.instances.push(
      {
        id: "C1",
        reference: "C1",
        symbolId: "capacitor",
        placement: null,
        netlist,
      },
      {
        id: "V1",
        reference: "V1",
        symbolId: "voltage-source",
        placement: null,
        netlist: { parameters: { dc: "1" } },
      },
    );
    const selection = commit(
      project,
      planGlobalModels(project, ihp, ihp, {
        documentId: cell.id,
        instanceIds: ["C1", "V1"],
      }),
    );
    const single = commit(
      project,
      planInstanceModelSelection(
        project,
        cell,
        cell.instances[0]!,
        FOLLOW_GLOBAL,
        ihp.profiles.sg13g2,
      ).edits,
    );
    expect(single.documents[0]!.instances[0]!.netlist).toEqual(
      selection.documents[0]!.instances[0]!.netlist,
    );
    expect(
      single.documents[0]!.instances[0]!.netlist?.parameters,
    ).toMatchObject({ w: "7u", l: "7u" });
    expect(selection.documents[0]!.instances[1]).toEqual(cell.instances[1]);
  });

  it("binds a newly required resistor substrate when the global process changes", () => {
    const project = createEmptyProject("resistor", "Resistor");
    const sky = preferences("sky130"),
      ihp = preferences("sg13g2");
    const cell = project.documents[0]!;
    cell.instances.push({
      id: "R1",
      reference: "R1",
      symbolId: "resistor",
      placement: null,
      netlist: placedInstanceNetlist(
        "resistor",
        {},
        undefined,
        project,
        sky.profiles.sky130,
      )!,
    });
    const changed = commit(project, planGlobalModels(project, sky, ihp));
    expect(
      changed.documents[0]!.nets.some((net) =>
        net.terminals.some(
          (t) =>
            t.instanceId === "R1" && t.pinName !== "1" && t.pinName !== "2",
        ),
      ),
    ).toBe(true);
  });

  it("a following capacitor takes physical geometry and returns to the ideal value preset", () => {
    const project = createEmptyProject("passive", "Passive");
    const defaults = preferences("sky130"),
      ihp = preferences("sg13g2");
    const cell = project.documents[0]!;
    cell.instances.push({
      id: "C1",
      reference: "C1",
      symbolId: "capacitor",
      placement: null,
      netlist: placedInstanceNetlist(
        "capacitor",
        {},
        undefined,
        project,
        defaults.profiles.sky130,
      )!,
    });
    const changed = commit(project, planGlobalModels(project, defaults, ihp));
    const physical = changed.documents[0]!.instances[0]!;
    expect(instanceModelTarget(changed, physical)).toBe("cap_cmim");
    expect(physical.netlist?.parameters).toMatchObject({ w: "7u", l: "7u" });
    const cleared = structuredClone(changed);
    const data = cleared.documents[0]!.instances[0]!.netlist!;
    delete data.parameters.m;
    data.placementDefaults = data.placementDefaults!.filter(
      (key) => key !== "m",
    );
    const rf = preferences("sg13g2");
    rf.profiles.sg13g2 = setNetlistDefaultTarget(
      rf.profiles.sg13g2,
      "capacitor",
      "cap_rfcmim",
    );
    rf.profiles.sg13g2.devices.capacitor.parameters = {
      W: "12u",
      L: "10u",
      M: "2",
      wfeed: "5u",
    };
    const switched = commit(cleared, planGlobalModels(cleared, ihp, rf));
    const next = switched.documents[0]!.instances[0]!.netlist!;
    expect(next.parameters).toEqual({ w: "12u", l: "10u", wfeed: "5u" });
    expect(next.placementDefaults).not.toContain("m");
    const restored = commit(changed, planGlobalModels(changed, ihp, defaults));
    expect(restored.documents[0]!.instances[0]!.netlist).toMatchObject({
      followGlobal: true,
      binding: { kind: "primitive" },
      parameters: defaults.profiles.sky130.devices.capacitor.parameters,
    });
  });

  it.each([
    {
      process: "sky130",
      from: "sky130_fd_pr__cap_mim_m3_1 w=5 l=5 mult=4",
      m: "7",
      expected: "mult=4 m=7",
    },
    {
      process: "sg13g2",
      from: "cap_cmim w=5u l=5u",
      m: "7",
      expected: "mf=3 m=7",
    },
    {
      process: "sg13g2",
      from: "cap_cmim w=5u l=5u",
      m: "{3+4}",
      expected: "mf=3 m={3+4}",
    },
  ] as const)(
    "keeps independent m=$m when following a new global MIM from $process",
    async ({ process, from, m, expected }) => {
      const { project } = await importSpiceSources(
        [
          {
            path: "array.spi",
            bytes: new TextEncoder().encode(
              [
                "* Native counts",
                `XC1 a 0 ${from} m=${m}`,
                "XC2 b 0 sky130_fd_pr__cap_mim_m3_1 w=5 l=5",
                ".end",
                "",
              ].join("\n"),
            ),
          },
        ],
        "array.spi",
      );
      const cell = project!.documents[0]!;
      const before = preferences(process);
      before.profiles.sky130 = setNetlistDefaultTarget(
        before.profiles.sky130,
        "capacitor",
        "sky130_fd_pr__cap_mim_m3_1",
      );
      const following = commit(
        project!,
        planInstanceModelSelection(
          project!,
          cell,
          cell.instances.find((i) => i.reference === "XC1")!,
          FOLLOW_GLOBAL,
          before.profiles[process],
        ).edits,
      );
      const next = preferences("sky130");
      next.profiles.sky130 = setNetlistDefaultTarget(
        next.profiles.sky130,
        "capacitor",
        "sky130_fd_pr__cap_mim_m3_2",
      );
      next.profiles.sky130.devices.capacitor.parameters = {
        w: "10u",
        l: "12u",
        mf: "3",
      };
      const switched = commit(
        following,
        planGlobalModels(following, before, next),
      );
      const reopened = parseProject(serializeProject(switched));
      const calls = exported(reopened).split("\n");
      expect(calls, calls.join("\n")).toContain(
        `XC1 a VSS sky130_fd_pr__cap_mim_m3_2 w=5 l=5 ${expected}`,
      );
      expect(calls, calls.join("\n")).toContain(
        "XC2 b VSS sky130_fd_pr__cap_mim_m3_1 w=5 l=5",
      );
    },
  );

  it("keeps omitted MIM dimensions when an existing call starts following its own master", async () => {
    const master = "sky130_fd_pr__cap_mim_m3_1";
    const path = "omitted.spi";
    const { project } = await importSpiceSources(
      [
        {
          path,
          bytes: new TextEncoder().encode(`* MIM\nXC1 a 0 ${master}\n.end\n`),
        },
      ],
      path,
    );
    const cell = project!.documents[0]!;
    const selected = preferences("sky130");
    selected.profiles.sky130 = setNetlistDefaultTarget(
      selected.profiles.sky130,
      "capacitor",
      master,
    );
    const following = commit(
      project!,
      planInstanceModelSelection(
        project!,
        cell,
        cell.instances[0]!,
        FOLLOW_GLOBAL,
        selected.profiles.sky130,
      ).edits,
    );
    const reopened = parseProject(serializeProject(following));
    expect(reopened.documents[0]!.instances[0]!.netlist?.followGlobal).toBe(
      true,
    );
    expect(exported(reopened).split("\n")).toContain(`XC1 a VSS ${master}`);
    const again = planInstanceModelSelection(
      reopened,
      reopened.documents[0]!,
      reopened.documents[0]!.instances[0]!,
      FOLLOW_GLOBAL,
      selected.profiles.sky130,
    );
    expect(again.fields).toEqual([]);
    const folder = createSimulationFolder({
      id: "mim",
      name: "MIM",
      engine: "ngspice",
      profileId: "sky130-core-continuous-ngspice46-v1",
      documentId: reopened.topDocumentId,
    });
    const prepared = compileNgspiceSourceSimulation(reopened, folder);
    if (!prepared.ok) throw Error(JSON.stringify(prepared.diagnostics));
    expect(prepared.generated[0]!.text.split("\n")).toContain(
      `XC1 a 0 ${master}`,
    );
  });

  it("binds a SKY130 BJT to its reviewed subcircuit in the placing transaction", () => {
    const project = createEmptyProject("bjt", "BJT");
    const placement = place("pnp", { m: "8" });
    const fill = placementProcessFill(
      project,
      preferences("sky130"),
      project.topDocumentId,
      [placement],
    );
    expect(fill?.map((edit) => edit.kind)).toEqual([
      "upsert_external_subcircuit_definition",
      "transact_document",
    ]);
    const placed = commit(project, fill!);
    const [q1] = placed.documents[0]!.instances;
    expect(instanceModelTarget(placed, q1!)).toBe(
      "sky130_fd_pr__pnp_05v5_W0p68L0p68",
    );
    expect(q1!.netlist?.parameters).toEqual({ m: "8" });
    // The second one reuses the definition the first one brought.
    const again = placementProcessFill(
      placed,
      preferences("sky130"),
      placed.topDocumentId,
      [
        {
          ...placement,
          instance: { ...placement.instance, id: "Q2", reference: "Q2" },
        },
      ],
    );
    expect(again?.map((edit) => edit.kind)).toEqual(["transact_document"]);
  });

  it.each<[string, string, string, boolean]>([
    ["ptap1", "400", "200", false],
    ["ptap1", "-1k", "-500", false],
    ["ptap1", "0k", "0", false],
    ["ptap1", "400", "200", true],
    ["ptap1", "0k", "0", true],
    ["ntap1", "0k", "0", false],
    ["ntap1", "400", "200", true],
  ])(
    "preserves %s resistance %s as %s on return to ideal (explicit conversion %s)",
    async (master, r, effective, preserveValue) => {
      const source =
        "* direct resistance\n.subckt top p n\nR1 p n 400\n.ends top\n.end";
      const imported = await importSpiceSources(
        [{ path: "tap.sp", bytes: new TextEncoder().encode(source) }],
        "tap.sp",
      );
      const { client, controller } = liveAgentEditor({
        project: imported.project!,
      });
      await client.connect("session-1.code");
      const instanceId = controller.document.instances.find(
        (i) => i.reference === "R1",
      )!.id;
      const bound = await client.applyActions([
        { kind: "set-model", instanceId, model: master, preserveValue },
      ]);
      expect(bound, JSON.stringify(bound)).toMatchObject({ ok: true });
      expect(exported(controller.project).split("\n")).toContain(
        `XR1 p n ${master} r=400`,
      );
      const unbound = await client.applyActions([
        {
          kind: "set-property",
          target: { kind: "instance", reference: "R1" },
          set: { r, m: "2" },
        },
        { kind: "set-model", instanceId, model: "", preserveValue },
      ]);
      expect(unbound, JSON.stringify(unbound)).toMatchObject({ ok: true });
      expect(exported(controller.project).split("\n")).toContain(
        `R1 p n ${effective}`,
      );
    },
  );

  it.each(["ptap1", "ntap1"])(
    "places SG13G2 %s and exports its native two-terminal calls",
    async (master) => {
      const selected = preferences("sg13g2");
      expect(NETLIST_DEVICE_TARGET_OPTIONS.sg13g2.resistor).toContain(master);
      selected.profiles.sg13g2 = setNetlistDefaultTarget(
        selected.profiles.sg13g2,
        "resistor",
        master,
      );
      const source = readFileSync(
        `packages/devices/src/processes/installed/qualification/netlists/sg13g2-${master}/reference.sp`,
      );
      const imported = await importSpiceSources(
        [{ path: "taps.sp", bytes: source }],
        "taps.sp",
      );
      const project = imported.project!;
      const placement = place("resistor");
      const netlist = placedInstanceNetlist(
        "resistor",
        {},
        placementModelTarget(project, selected, "resistor"),
      );
      const added = commit(
        project,
        placementProcessFill(project, selected, project.topDocumentId, [
          { ...placement, instance: { ...placement.instance, netlist } },
        ])!,
      );
      const tap = added.documents[0]!.instances.find((i) => i.id === "Q1")!;
      expect(instanceModelTarget(added, tap)).toBe(master);
      expect(tap.netlist!.parameters).toEqual({});
      const { client, controller } = liveAgentEditor({ project: added });
      await client.connect("session-1.code");
      const pin = (instance: string, pin: string) => ({
        kind: "pin" as const,
        instance,
        pin,
      });
      const connected = await client.applyActions([
        { kind: "connect", from: pin("R1", "1"), to: pin("Xdefault", "1") },
        { kind: "connect", from: pin("R1", "2"), to: pin("Xdefault", "2") },
        {
          kind: "set-property",
          target: { kind: "instance", reference: "R1" },
          set: { r: "{2*200}", m: "2" },
        },
      ]);
      expect(connected, JSON.stringify(connected)).toMatchObject({ ok: true });
      const reopened = parseProject(serializeProject(controller.project));
      for (const format of ["spice", "spectre"] as const) {
        const text = exported(reopened, format);
        const pins = (node: string) =>
          format === "spice" ? `${node} ret` : `(${node} ret)`;
        expect(text.split("\n")).toContain(`Xdefault ${pins("a")} ${master}`);
        expect(text.split("\n")).toContain(
          `Xscaled ${pins("b")} ${master} r=400 w=2u l=3u m=2`,
        );
        expect(text).toMatch(
          new RegExp(
            String.raw`^(?:X)?R1 \(?a ret\)? ${master} r=\{?2\*200\}? m=2$`,
            "imu",
          ),
        );
      }
      // Only the part placed with Follow global changes master. Its authored
      // R and m survive, including across a Project reopen.
      const other = master === "ntap1" ? "ptap1" : "ntap1";
      const next = structuredClone(selected);
      next.profiles.sg13g2 = setNetlistDefaultTarget(
        next.profiles.sg13g2,
        "resistor",
        other,
      );
      const changed = commit(
        reopened,
        planGlobalModels(reopened, selected, next),
      );
      const after = parseProject(serializeProject(changed));
      const calls = exported(after).split("\n");
      expect(calls).toContain(`XR1 a ret ${other} r={2*200} m=2`);
      expect(calls).toContain(`Xdefault a ret ${master}`);
      expect(calls).toContain(`Xscaled b ret ${master} r=400 w=2u l=3u m=2`);
    },
  );

  it("uses the standalone fill for another working copy at the same revision or a repeated Instance ID", () => {
    const project = createEmptyProject("mos", "MOS");
    const document = project.documents[0]!;
    const add = {
      kind: "add_instance",
      instance: {
        id: "M1",
        reference: "M1",
        symbolId: "nmos",
        placement: null,
        netlist: { parameters: {} },
      },
    } as const;
    const edits = [add];
    const preferencesForMos = preferences("sky130");
    const foreign = structuredClone(project);
    const candidate = {
      source: foreign.documents[0]!,
      project: foreign,
      edits,
      // This other snapshot does not contain the new MOS.
      finalDocument: foreign.documents[0]!,
    };
    const fill = () =>
      placementProcessFill(project, preferencesForMos, document.id, edits);
    const expected = fill();
    expect(expected).toBeDefined();
    expect(
      placementProcessFill(
        project,
        preferencesForMos,
        document.id,
        edits,
        candidate,
      ),
    ).toEqual(expected);
    project.documents.push({
      ...structuredClone(document),
      id: "child",
      name: "child",
      netlist: { name: "child", terminals: [], formalParameters: [] },
      instances: [add.instance],
    });
    expect(
      placementProcessFill(project, preferencesForMos, document.id, edits, {
        ...candidate,
        project,
        source: document,
      }),
    ).toEqual(fill());
  });
  it("names the device a placed part becomes, as Apply process chooses it", () => {
    const project = createEmptyProject("targets", "Targets");
    const target = (selected: NetlistProfileId, symbolId: string) =>
      processPlacementTarget(project, preferences(selected), symbolId);
    expect(target("sky130", "nmos")).toBe("sky130_fd_pr__nfet_01v8");
    expect(target("sky130", "pnp")).toBe("sky130_fd_pr__pnp_05v5_W0p68L0p68");
    // A drain-extended part takes the high-voltage device.
    expect(target("sky130", "ndmos")).toBe("sky130_fd_pr__nfet_g5v0d16v0");
    expect(target("abstract", "nmos")).toBe("NMOS");
    expect(target("sky130", "resistor")).toBeUndefined();
  });

  it("gives a placed DMOS the 16 V device's own size, which SKY130 models (#1483)", () => {
    const project = createEmptyProject("dmos", "DMOS");
    for (const [symbolId, master] of [
      ["ndmos", "sky130_fd_pr__nfet_g5v0d16v0"],
      ["pdmos", "sky130_fd_pr__pfet_g5v0d16v0"],
    ] as const) {
      const placement = place(symbolId);
      const netlist = placedInstanceNetlist(
        symbolId,
        {},
        placementModelTarget(project, preferences("sky130"), symbolId),
      );
      const parameters = {
        w: "5u",
        l: symbolId === "ndmos" ? "700n" : "660n",
        nf: "1",
        m: "1",
      };
      expect(netlist).toEqual({
        parameters,
        followGlobal: true,
        placementDefaults: ["w", "l", "nf", "m"],
      });
      const placed = commit(
        project,
        placementProcessFill(
          project,
          preferences("sky130"),
          project.topDocumentId,
          [
            {
              ...placement,
              instance: {
                ...placement.instance,
                reference: "M1",
                netlist: netlist!,
              },
            },
          ],
        )!,
      );
      const [part] = placed.documents[0]!.instances;
      expect(instanceModelTarget(placed, part!)).toBe(master);
      expect(part!.netlist).toMatchObject({
        parameters,
        placementDefaults: ["w", "l", "nf", "m"],
      });
    }
  });

  it("leaves a placed Zener's model to its BV or its author", () => {
    const project = createEmptyProject("zener", "Zener");
    const fill = (symbolId: string, parameters: Record<string, string>) => {
      const edit = place(symbolId, parameters);
      return placementProcessFill(
        project,
        preferences("sky130"),
        project.topDocumentId,
        [
          {
            ...edit,
            instance: { ...edit.instance, id: "D1", reference: "D1" },
          },
        ],
      );
    };
    // A plain diode takes the generic model. A Zener's BV builds its own
    // model in the netlist, which the generic one would refuse.
    expect(fill("diode", {})).toBeDefined();
    // An LED is the diode, drawn emitting light: the same model fill.
    expect(
      processPlacementTarget(project, preferences("sky130"), "led"),
    ).toEqual(processPlacementTarget(project, preferences("sky130"), "diode"));
    expect(
      processPlacementTarget(project, preferences("sky130"), "led"),
    ).toBeDefined();
    expect(fill("zener-diode", { bv: "5.6" })).toBeUndefined();
    expect(
      processPlacementTarget(project, preferences("sky130"), "zener-diode"),
    ).toBeUndefined();
  });

  it.each(NETLIST_PROFILE_IDS)(
    "binds a placed JFET to the generic NJF or PJF under %s",
    (process) => {
      // No Process ships a JFET: every one names the netlist's own stand-in.
      const project = createEmptyProject("jfet", "JFET");
      for (const [symbolId, model] of [
        ["njfet", "NJF"],
        ["pjfet", "PJF"],
      ] as const) {
        expect(
          processPlacementTarget(project, preferences(process), symbolId),
        ).toBe(model);
        const edit = place(symbolId);
        const placed = commit(
          project,
          placementProcessFill(
            project,
            preferences(process),
            project.topDocumentId,
            [{ ...edit, instance: { ...edit.instance, reference: "J1" } }],
          )!,
        );
        const [part] = placed.documents[0]!.instances;
        expect(instanceModelTarget(placed, part!)).toBe(model);
        expect(part!.netlist?.binding).toMatchObject({ deviceClass: "jfet" });
        expect(part!.netlist?.parameters).toMatchObject({ m: "1" });
      }
    },
  );

  it.each(NETLIST_PROFILE_IDS)(
    "binds a placed depletion MOS to the generic NMOS_DEP or PMOS_DEP under %s",
    (process) => {
      // No Process ships a depletion MOS: none of its enhancement devices,
      // off at VGS = 0, may stand in for one.
      const project = createEmptyProject("depletion", "Depletion");
      for (const [symbolId, model, body] of [
        ["depletion-nmos", "NMOS_DEP", "VSS"],
        ["depletion-pmos", "PMOS_DEP", "VDD"],
      ] as const) {
        expect(
          processPlacementTarget(project, preferences(process), symbolId),
        ).toBe(model);
        expect(
          createNetlistExportProfile(process).devices[symbolId].substrate,
        ).toBe(body);
        const edit = place(symbolId);
        const placed = commit(
          project,
          placementProcessFill(
            project,
            preferences(process),
            project.topDocumentId,
            [{ ...edit, instance: { ...edit.instance, reference: "M1" } }],
          )!,
        );
        const [part] = placed.documents[0]!.instances;
        expect(instanceModelTarget(placed, part!)).toBe(model);
        expect(part!.netlist?.binding).toMatchObject({ deviceClass: "mos" });
      }
    },
  );

  it.each([
    ["ammeter", "A1"],
    ["thermocouple", "TC1"],
    ["noise-voltage-source", "VN1"],
  ])(
    "leaves a %s at its own levels: Apply process gives it no source defaults",
    (symbolId, reference) => {
      let project = createEmptyProject(symbolId, symbolId);
      const edit = place(symbolId);
      project = commit(project, [
        {
          kind: "transact_document",
          documentId: project.topDocumentId,
          expectedRevision: project.documents[0]!.revision,
          edits: [{ ...edit, instance: { ...edit.instance, reference } }],
        },
      ]);
      for (const process of NETLIST_PROFILE_IDS)
        expect(
          planNetlistProcess(project, createNetlistExportProfile(process)),
        ).toEqual([]);
    },
  );

  it.each(NETLIST_PROFILE_IDS)(
    "binds a placed Schottky diode to its process model or the generic DSCH under %s",
    (process) => {
      const target = process === "gf180mcu" ? "sc_diode" : "DSCH";
      const project = createEmptyProject("schottky", "Schottky");
      expect(
        processPlacementTarget(project, preferences(process), "schottky-diode"),
      ).toBe(target);
      const edit = place("schottky-diode");
      const placed = commit(
        project,
        placementProcessFill(
          project,
          preferences(process),
          project.topDocumentId,
          [{ ...edit, instance: { ...edit.instance, reference: "D1" } }],
        )!,
      );
      const [part] = placed.documents[0]!.instances;
      expect(instanceModelTarget(placed, part!)).toBe(target);
      expect(part!.netlist?.binding).toMatchObject(
        target === "DSCH"
          ? { deviceClass: "diode" }
          : { kind: "external-subcircuit" },
      );
    },
  );

  it("drops only incompatible automatic MOS values when retargeting SG13G2 to SKY130", () => {
    const empty = createEmptyProject("change-process", "Change process");
    const id = empty.topDocumentId;
    const process = preferences("sg13g2");
    const target = placementModelTarget(empty, process, "nmos");
    const placed = commit(
      empty,
      placementProcessFill(empty, process, id, [
        {
          kind: "add_instance",
          instance: {
            id: "M1",
            symbolId: "nmos",
            reference: "M1",
            placement: {
              position: { x: 0, y: 0 },
              rotation: 0,
              mirror: "none",
            },
            netlist: placedInstanceNetlist("nmos", { m: "2" }, target)!,
          },
        },
      ])!,
    );
    expect(placed.documents[0]?.instances[0]?.netlist).toMatchObject({
      parameters: { w: "150n", l: "130n", ng: "1", m: "2" },
      placementDefaults: ["w", "l", "ng"],
    });
    const updated = commit(
      placed,
      engine.planSetDeviceModelTarget(
        placed,
        id,
        "M1",
        "sky130_fd_pr__nfet_01v8",
      ),
    );
    expect(updated.documents[0]?.instances[0]?.netlist?.parameters).toEqual({
      m: "2",
    });
    expect(
      updated.documents[0]?.instances[0]?.netlist?.placementDefaults,
    ).toBeUndefined();
  });

  it("preserves a private bipolar subcircuit with a Profile name", async () => {
    const source = `Private model
.subckt npn13G2 x y
R1 x y 2k
.ends npn13G2
.subckt top a b
Xmine a b npn13G2
.ends top
.end
`;
    const imported = await importSpiceSources(
      [{ path: "private.sp", bytes: new TextEncoder().encode(source) }],
      "private.sp",
    );
    const project = parseProject(serializeProject(imported.project!));
    expect(exported(project)).toContain("Xmine a b npn13G2");
    expect(exported(project)).toContain("R1 x y 2k");
  });

  it("retains bipolar expressions, omitted arguments and explicit zero in preview and export", async () => {
    const text = `Bipolar input
.subckt pair c b e suba subb
XQ1 c b e suba npn13G2l
XQ2 c b e subb npn13G2l le=elen we=70n Nx=0
XQ3 c b e pnpMPA a=0 p=6u m=1
.ends pair
.end
`;
    const imported = await importSpiceSources(
      [{ path: "pair.sp", bytes: new TextEncoder().encode(text) }],
      "pair.sp",
    );
    const project = parseProject(serializeProject(imported.project!));
    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(project, { format });
      expect(result.diagnostics.map((d) => [d.objectIds, d.parameter])).toEqual(
        [
          [["XQ2"], "nx"],
          [["XQ3"], "a"],
        ],
      );
      for (const output of [
        createDraftNetlistPreview(project, { format })!.text,
        exported(project, format),
      ]) {
        expect(output).toMatch(/^XQ1 \(?c b e suba\)? npn13G2l$/mu);
        expect(output).toMatch(
          /^XQ2 \(?c b e subb\)? npn13G2l le=\{?elen\}? we=70n Nx=0$/mu,
        );
        expect(output).toMatch(/^XQ3 \(?c b e\)? pnpMPA a=0 p=6u m=1$/mu);
      }
    }
  });

  it("retargets HBT followers while keeping an explicit equal count through reopen", () => {
    const prefs = preferences("sg13g2");
    const empty = createEmptyProject("hbt", "HBT");
    empty.externalSubcircuitDefinitions.push({
      id: "private-hbt",
      name: "PrivateHBT",
      interfaceStatus: "declared",
      terminals: ["C", "B", "E"].map((name) => ({
        id: name,
        name,
        direction: "passive" as const,
      })),
      formalParameters: [],
    });
    empty.documents[0]!.instances.push(
      {
        id: "Q4",
        reference: "Q4",
        symbolId: "npn",
        placement: null,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: "private-hbt" },
          parameters: {},
        },
      },
      {
        id: "Q5",
        reference: "Q5",
        symbolId: "npn",
        placement: null,
        netlist: {
          binding: { kind: "model", deviceClass: "bjt", name: "NPN" },
          parameters: {},
        },
      },
    );
    const add = (id: string, parameters: Record<string, string>) => ({
      kind: "add_instance" as const,
      instance: {
        id,
        reference: id,
        symbolId: "npn",
        placement: null,
        netlist: placedInstanceNetlist(
          "npn",
          parameters,
          placementModelTarget(empty, prefs, "npn"),
          empty,
          prefs.profiles.sg13g2,
        )!,
      },
    });
    const placed = commit(
      empty,
      placementProcessFill(empty, prefs, empty.topDocumentId, [
        add("Q1", {}),
        add("Q2", { Nx: "1" }),
        add("Q3", {}),
      ])!,
    );
    const cell = placed.documents[0]!;
    const fixed = commit(
      placed,
      planInstanceModelSelection(
        placed,
        cell,
        cell.instances.find((q) => q.id === "Q3")!,
        "npn13G2",
        prefs.profiles.sg13g2,
      ).edits,
    );
    const next = preferences("sg13g2");
    next.profiles.sg13g2 = setNetlistDefaultTarget(
      next.profiles.sg13g2,
      "npn",
      "npn13G2v",
    );
    next.profiles.sg13g2.devices.npn.parameters.Nx = "3";
    const changed = commit(fixed, planGlobalModels(fixed, prefs, next));
    const saved = parseProject(serializeProject(changed));
    const [custom, generic, ...reviewed] = saved.documents[0]!.instances;
    expect(custom!.netlist?.binding).toEqual({
      kind: "external-subcircuit",
      definitionId: "private-hbt",
    });
    expect(generic!.netlist?.binding).toEqual({
      kind: "model",
      deviceClass: "bjt",
      name: "NPN",
    });
    expect(
      reviewed.map((q) => [
        instanceModelTarget(saved, q),
        q.netlist?.parameters,
      ]),
    ).toEqual([
      ["npn13G2v", { le: "1u", we: "120n", Nx: "3" }],
      ["npn13G2v", { le: "1u", we: "120n", Nx: "1" }],
      ["npn13G2", { le: "900n", we: "70n", Nx: "1" }],
    ]);
  });

  it("places IHP SG13G2 transistors and HBTs as the PDK's own X calls", () => {
    const sg13g2 = preferences("sg13g2");
    let project = createEmptyProject("ihp", "IHP");
    const id = project.topDocumentId;
    // Seed sizes from the process target and bind the wrapper during fill.
    const target = placementModelTarget(project, sg13g2, "nmos");
    expect(target).toBe("sg13_lv_nmos");
    expect(placedInstanceNetlist("nmos", { nf: "2" }, target)).toEqual({
      followGlobal: true,
      parameters: { w: "150n", l: "130n", nf: "2", m: "1" },
      placementDefaults: ["w", "l", "m"],
    });
    const add = (
      instanceId: string,
      symbolId: string,
      x: number,
      parameters: Record<string, string>,
    ) =>
      ({
        kind: "add_instance",
        instance: {
          id: instanceId,
          symbolId,
          reference: instanceId,
          placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
          netlist: { parameters },
        },
      }) as const;
    const parts = [
      add("M1", "nmos", 0, { w: "1u", l: "130n", nf: "1", m: "1" }),
      add("Q2", "npn", 200, { Nx: "2" }),
    ];
    const fill = placementProcessFill(project, sg13g2, id, parts);
    project = commit(project, fill!);
    const instance = (reference: string) =>
      project.documents[0]!.instances.find(
        (item) => item.reference === reference,
      )!;
    expect(instanceModelTarget(project, instance("M1"))).toBe("sg13_lv_nmos");
    expect(instanceModelTarget(project, instance("Q2"))).toBe("npn13G2");
    // Finger count is ng in SG13G2; the drawn values stay, in metres.
    expect(instance("M1").netlist?.parameters).toEqual({
      w: "1u",
      l: "130n",
      ng: "1",
      m: "1",
    });
    const process = sg13g2.selected;
    const models = deviceModelChoices(project, id, process, "nmos").map(
      ({ value }) => value,
    );
    expect(models).toContain("sg13_lv_nmos");
    expect(models).not.toContain("sky130_fd_pr__nfet_01v8");

    const wired = structuredClone(project);
    for (const [reference, pins] of [
      ["M1", ["D", "G", "S", "B"]],
      ["Q2", ["C", "B", "E"]],
    ] as const)
      for (const pinName of pins)
        wired.documents[0]!.nets.push({
          id: `net-${reference}-${pinName}`,
          terminals: [{ instanceId: instance(reference).id, pinName }],
        });
    const exported = createDesignNetlistExport(wired, { format: "spice" });
    const text =
      exported.status === "ready"
        ? exported.file.text
        : JSON.stringify(exported.diagnostics);
    // As IHP's xschem symbols write them: `XM1 d g s b sg13_lv_nmos w l ng m`
    // and `XQ1 c b e bn npn13G2 le we Nx`, with the substrate on ground.
    expect(text).toMatch(
      /^XM1 \S+ \S+ \S+ \S+ sg13_lv_nmos w=1u l=130n ng=1 m=1$/mu,
    );
    expect(text).toMatch(/^XQ2 \S+ \S+ \S+ \S+ npn13G2 le=900n we=70n Nx=2$/mu);
  });

  it("binds a MOS Varactor to IHP's varactor under SG13G2, on placement and when the Process fills (#2321)", () => {
    const sg13g2 = preferences("sg13g2");
    const add = (instanceId: string, x: number) =>
      ({
        kind: "add_instance",
        instance: {
          id: instanceId,
          symbolId: "mos-varactor",
          reference: instanceId,
          placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
          netlist: { parameters: {} },
        },
      }) as const;
    // SKY130 and Abstract have no varactor of their own: nothing to bind.
    expect(processOwnDevice("sg13g2", "mos-varactor")).toBe("sg13_hv_svaricap");
    expect(processOwnDevice("sky130", "mos-varactor")).toBeUndefined();
    expect(processOwnDevice("abstract", "mos-varactor")).toBeUndefined();
    // Nor does a choice of three: SKY130's centre-tapped inductors.
    expect(processOwnDevice("sky130", "center-tap-inductor")).toBeUndefined();

    let project = createEmptyProject("ihp-varactor", "IHP varactor");
    const id = project.topDocumentId;
    project = commit(
      project,
      placementProcessFill(project, sg13g2, id, [add("C1", 0)])!,
    );
    const instance = (reference: string) =>
      project.documents[0]!.instances.find(
        (item) => item.reference === reference,
      )!;
    expect(instanceModelTarget(project, instance("C1"))).toBe(
      "sg13_hv_svaricap",
    );
    // Its own defaults, not the capacitor family's cap_cmim sizes.
    expect(instance("C1").netlist?.parameters).toEqual({
      w: "3.74u",
      l: "300n",
      Nx: "1",
      m: "1",
    });

    // One drawn without a model is filled by the Process.
    const document = project.documents[0]!;
    project = commit(project, [
      {
        kind: "transact_document",
        documentId: id,
        expectedRevision: document.revision,
        edits: [add("C2", 200)],
      },
    ]);
    expect(instanceModelTarget(project, instance("C2"))).toBe("");
    project = commit(
      project,
      planNetlistProcess(project, sg13g2.profiles.sg13g2, {
        onlyMissing: true,
      }),
    );
    expect(instanceModelTarget(project, instance("C2"))).toBe(
      "sg13_hv_svaricap",
    );
    // The substrate follows ground, as every PDK substrate does.
    expect(
      project.documents[0]!.nets.some((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instance("C2").id &&
            terminal.pinName === "B",
        ),
      ),
    ).toBe(true);
  });

  it("places SG13 R/C as physical devices by default and honors an explicit Ideal choice", () => {
    const selected = preferences("sg13g2");
    let project = createEmptyProject("sg13-rc", "SG13 R/C");
    for (const [id, symbol, target] of [
      ["R1", "resistor", "rppd"],
      ["C1", "capacitor", "cap_cmim"],
    ] as const) {
      expect(selected.profiles.sg13g2.devices[symbol].target).toBe(target);
      const document = project.documents[0]!;
      const placement = [
        {
          kind: "add_instance" as const,
          instance: {
            id,
            reference: id,
            symbolId: symbol,
            placement: null,
            netlist: placedInstanceNetlist(
              symbol,
              {},
              placementModelTarget(project, selected, symbol),
            )!,
          },
        },
      ];
      const edits = placementProcessFill(
        project,
        selected,
        document.id,
        placement,
      );
      expect(edits).toBeDefined();
      const result = executeProjectTransaction(project, {
        transactionId: id,
        projectId: project.id,
        expectedStructureRevision: project.structureRevision,
        actor: { kind: "human", id: "test" },
        edits: edits!,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      project = result.project;
      expect(
        instanceModelTarget(
          project,
          project.documents[0]!.instances.find((i) => i.id === id)!,
        ),
      ).toBe(target);
    }
    // A placed part takes the device's own size; Ideal carries its value
    // (0.5 × 0.5 µm rppd, 7 × 7 µm cmim).
    for (const [family, value] of [
      ["resistor", "260Ω"],
      ["capacitor", "74.6fF"],
    ] as const) {
      const ideal = setNetlistDefaultTarget(
        selected.profiles.sg13g2,
        family,
        "",
      );
      const result = apply(project, ideal, { family });
      expect(
        result.documents[0]!.instances.find((i) => i.symbolId === family)!
          .netlist,
      ).toMatchObject({
        binding: { kind: "primitive" },
        parameters: { value },
      });
      expect(
        Object.keys(
          result.documents[0]!.instances.find((i) => i.symbolId === family)!
            .netlist!.parameters,
        ),
      ).toEqual(["value"]);
    }
    selected.profiles.sg13g2.devices.resistor.target = "";
    expect(
      placementProcessFill(project, selected, project.topDocumentId, [
        {
          kind: "add_instance",
          instance: {
            id: "R2",
            reference: "R2",
            symbolId: "resistor",
            placement: null,
            netlist: initialInstanceNetlist("resistor", { value: "2k" })!,
          },
        },
      ]),
    ).toBeUndefined();
  });

  it("keeps an SG13 R/C placed with its own value an ideal part of that value (#2848)", () => {
    const project = createEmptyProject("sg13-rc-value", "SG13 R/C value");
    const add = (id: string, symbolId: string, value: string) =>
      ({
        kind: "add_instance",
        instance: {
          id,
          reference: id,
          symbolId,
          placement: null,
          netlist: initialInstanceNetlist(symbolId, { value })!,
        },
      }) as const;
    expect(
      placementProcessFill(
        project,
        preferences("sg13g2"),
        project.topDocumentId,
        [add("C1", "capacitor", "2p"), add("R1", "resistor", "10k")],
      ),
    ).toBeUndefined();
    expect(
      placementProcessFill(
        project,
        preferences("sg13g2"),
        project.topDocumentId,
        [add("C1", "capacitor", "1p")],
      ),
    ).toBeUndefined();
  });

  it("gives a BJT the Process's plain model where it names one, and nothing where not", () => {
    const project = createEmptyProject("bjt", "BJT");
    const id = project.topDocumentId;
    const abstract = commit(
      project,
      placementProcessFill(project, preferences("abstract"), id, [
        place("pnp"),
      ]) ?? [],
    );
    expect(abstract.documents[0]!.instances[0]!.netlist?.binding).toEqual({
      kind: "model",
      deviceClass: "bjt",
      name: "PNP",
    });
    // A Process naming no PNP leaves the part its missing-model finding.
    const noPnp = preferences("custom");
    noPnp.profiles.custom = setNetlistDefaultTarget(
      noPnp.profiles.custom,
      "pnp",
      "",
    );
    expect(
      placementProcessFill(project, noPnp, id, [place("pnp")]),
    ).toBeUndefined();
    // A part that needs no model is placed exactly as before.
    expect(
      placementProcessFill(project, preferences("sky130"), id, [
        place("resistor", { value: "1k" }),
      ]),
    ).toBeUndefined();
  });

  it("binds a placed NPN's substrate to the Cell's negative rail unless its NMOS body default names another Net than ground (#1530)", () => {
    // A Cell drawing ground, a VNEG supply marker and a labelled VSUB.
    const project = createEmptyProject("substrate", "Substrate");
    const document = project.documents[0]!;
    document.instances.push(
      { id: "GND", symbolId: "ground", placement: null },
      { id: "VNEG", symbolId: "vdd-port", placement: null },
      { id: "R1", symbolId: "resistor", reference: "R1", placement: null },
    );
    document.nets.push(
      { id: "net-0", terminals: [{ instanceId: "GND", pinName: "0" }] },
      { id: "net-vneg", terminals: [{ instanceId: "VNEG", pinName: "P" }] },
      { id: "net-vsub", terminals: [{ instanceId: "R1", pinName: "1" }] },
    );
    document.annotations.push({
      id: "vsub-label",
      kind: "net-label",
      binding: { kind: "net-name", netId: "net-vsub" },
      netId: "net-vsub",
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
    document.connectivityEvidence.push(
      {
        id: "gnd-claim",
        kind: "name-claim",
        netId: "net-0",
        name: "0",
        scope: "global",
        powerDomain: "ground",
        owner: { kind: "power-marker", objectId: "GND" },
      },
      {
        id: "vneg-claim",
        kind: "name-claim",
        netId: "net-vneg",
        name: "VNEG",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "VNEG" },
      },
      {
        id: "vsub-claim",
        kind: "name-claim",
        netId: "net-vsub",
        name: "VSUB",
        scope: "local",
        owner: { kind: "net-label", annotationId: "vsub-label" },
      },
    );
    const substrate = (nmosNetId?: string, rail = true) => {
      const cell = structuredClone(project);
      if (nmosNetId) cell.documents[0]!.mosBulkDefaults = { nmosNetId };
      if (!rail) {
        const drawn = cell.documents[0]!;
        drawn.instances = drawn.instances.filter((item) => item.id !== "VNEG");
        drawn.nets = drawn.nets.filter((net) => net.id !== "net-vneg");
        drawn.connectivityEvidence = drawn.connectivityEvidence.filter(
          (item) => item.netId !== "net-vneg",
        );
      }
      const placed = commit(
        cell,
        placementProcessFill(cell, preferences("sky130"), cell.topDocumentId, [
          place("npn"),
        ])!,
      );
      return placed.documents[0]!.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === "Q1" && terminal.pinName === "S",
        ),
      )?.id;
    };
    // The rail with no NMOS default, or ground as it (a first ground marker
    // sets it), whichever came first.
    expect(substrate()).toBe("net-vneg");
    expect(substrate("net-0")).toBe("net-vneg");
    // Another Net as the NMOS default is the substrate: the person said so.
    expect(substrate("net-vsub")).toBe("net-vsub");
    expect(substrate("net-vneg")).toBe("net-vneg");
    // Without a rail, ground.
    expect(substrate("net-0", false)).toBe("net-0");
    expect(substrate(undefined, false)).toBe("net-0");
  });
});

describe("persisted netlist process authoring", () => {
  it.each(NETLIST_PROFILE_IDS)(
    "keeps both copy syntaxes available under %s without a simulator profile",
    (process) => {
      const project = apply(
        createLibraryExampleProject("common-source-amplifier")!,
        createNetlistExportProfile(process),
      );
      const before = structuredClone(project);
      for (const format of ["spice", "spectre"] as const) {
        const result = createDesignNetlistExport(project, {
          format,
          includeLocations: true,
        });
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
        if (result.status !== "ready") continue;
        expect(result.file.text).toContain(
          createNetlistExportProfile(process).devices.nmos.target,
        );
        expect(result.locations.instances.length).toBeGreaterThan(0);
        expect(result.file.text).not.toContain("TODO");
      }
      expect(project).toEqual(before);
    },
  );
  it("keeps AC-only sources free of a preset DC offset and honors custom missing-value defaults", () => {
    const project = createEmptyProject("source", "Source");
    project.documents[0]!.instances.push({
      id: "V1",
      reference: "V1",
      symbolId: "voltage-source",
      placement: null,
      netlist: {
        binding: { kind: "primitive", deviceClass: "voltage-source" },
        parameters: { acMagnitude: "1" },
      },
    });
    expect(
      apply(project).documents[0]!.instances[0]!.netlist!.parameters,
    ).toEqual({ acMagnitude: "1" });
    const profile = createNetlistExportProfile("sky130");
    profile.devices.nmos.parameters.w = "8u";
    const bare = createLibraryExampleProject("common-source-amplifier")!;
    delete bare.documents[0]!.instances.find(
      (part) => part.symbolId === "nmos",
    )!.netlist!.parameters.w;
    const mapped = apply(bare, profile);
    expect(
      mapped.documents[0]!.instances.find(
        (instance) => instance.symbolId === "nmos",
      )!.netlist!.parameters.w,
    ).toBe("8u");
  });
  it("fills missing abstract models/values while preserving existing geometry, values and identities", () => {
    const source = createLibraryExampleProject("common-source-amplifier")!;
    const original = structuredClone(source);
    const project = apply(source, undefined, { onlyMissing: true });
    const text = exported(project);
    expect(text).not.toContain("TODO");
    expect(text).toContain("NMOS");
    expect(source).toEqual(original);
    expect(
      project.documents[0]!.instances.map(({ id, reference, placement }) => ({
        id,
        reference,
        placement,
      })),
    ).toEqual(
      source.documents[0]!.instances.map(({ id, reference, placement }) => ({
        id,
        reference,
        placement,
      })),
    );
    expect(project.documents[0]!.routes).toEqual(source.documents[0]!.routes);
    expect(
      planNetlistProcess(project, createNetlistExportProfile("abstract"), {
        onlyMissing: true,
      }),
    ).toEqual([]);
  });

  it("persists SKY130 wrappers and retains ideal passives by default in both syntaxes", () => {
    const source = createLibraryExampleProject("common-source-amplifier")!;
    const project = apply(source, createNetlistExportProfile("sky130"));
    expect(project.externalSubcircuitDefinitions).toHaveLength(1);
    expect(exported(project)).toMatch(
      /^XM1 .*sky130_fd_pr__nfet_01v8 l=0.15 .*w=1/mu,
    );
    expect(exported(project)).toMatch(/^CGS .* 1p$/mu);
    const scs = exported(project, "spectre");
    expect(scs).toContain("simulator lang=spectre");
    expect(scs).not.toContain("simulator lang=spice");
    expect(scs).not.toContain("TODO");
    expect(scs).toMatch(/^M1 \(.*sky130_fd_pr__nfet_01v8 /mu);
    const names = (p: CircuitProject) =>
      p.documents[0]!.instances.map((i) => i.reference);
    expect(names(project)).toEqual(names(source));
    expect(names(apply(project))).toEqual(names(source));
    expect(exported(apply(project))).toMatch(/^M1 .* NMOS /mu);
  });

  it("keeps copied external References unchanged on open and unique when explicitly converting", () => {
    let project = apply(
      createLibraryExampleProject("current-mirror-loaded-differential-pair")!,
      createNetlistExportProfile("sky130"),
    );
    const document = project.documents[0]!;
    const source = document.instances.find(
      (instance) => instance.reference === "M1",
    )!;
    const copy = {
      ...structuredClone(source),
      id: "copied",
      reference: "X1",
      placement: null,
    };
    delete copy.mosBulkBinding;
    document.instances.push(copy);
    for (const pinName of ["D", "G", "S", "B"])
      document.noConnects.push({
        id: `copy-${pinName}`,
        endpoint: { kind: "terminal", instanceId: copy.id, pinName },
      });
    expect(
      planNetlistProcess(project, createNetlistExportProfile("abstract"), {
        onlyMissing: true,
      }),
    ).toEqual([]);
    const before = project.documents[0]!.instances.map((i) => i.reference);
    project = apply(project);
    expect(project.documents[0]!.instances.map((i) => i.reference)).toEqual(
      before,
    );
    const references = project.documents[0]!.instances.flatMap((instance) =>
      instance.reference ? [instance.reference] : [],
    );
    expect(new Set(references).size).toBe(references.length);
    expect(exported(project)).not.toContain("TODO");
  });

  it("leaves an unknown external interface and its parameters untouched", () => {
    const project = createEmptyProject("custom", "custom");
    project.externalSubcircuitDefinitions.push({
      id: "custom-device",
      name: "custom_nfet",
      interfaceStatus: "declared",
      terminals: ["D", "G", "S", "B"].map((name) => ({
        id: name,
        name,
        direction: "passive",
      })),
      formalParameters: [],
    });
    project.documents[0]!.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: "nmos",
      placement: null,
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "custom-device" },
        parameters: { special: "42" },
      },
    });
    expect(
      planNetlistProcess(project, createNetlistExportProfile("sky130")),
    ).toEqual([]);
  });

  it("keeps exporting the TSMC models a Project already uses, read as Custom", () => {
    // Saved while TSMC 28 was a Process: a transistor on its model, counted
    // by multi, and a NAND on its standard cell.
    let project = createEmptyProject("tsmc", "TSMC");
    const document = project.documents[0]!;
    document.instances.push(
      {
        id: "M1",
        reference: "M1",
        symbolId: "nmos",
        placement: null,
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "nch_ulvt_mac" },
          parameters: { w: "1u", l: "30n", multi: "2" },
        },
      },
      {
        id: "X1",
        reference: "X1",
        symbolId: "nand-gate",
        placement: null,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: "nand" },
          parameters: {},
        },
      },
    );
    project.externalSubcircuitDefinitions.push({
      id: "nand",
      name: "ND2D1BWP12T30P140",
      terminals: ["A1", "A2", "ZN", "VDD", "VSS"].map((name) => ({
        id: `nand-${name}`,
        name,
        direction: "passive",
      })),
      formalParameters: [],
      interfaceStatus: "declared",
    });
    for (const [instanceId, pinName] of [
      ["M1", "D"],
      ["M1", "G"],
      ["M1", "S"],
      ["M1", "B"],
      ["X1", "A"],
      ["X1", "B"],
      ["X1", "Y"],
    ] as const)
      document.noConnects.push({
        id: `${instanceId}-${pinName}`,
        endpoint: { kind: "terminal", instanceId, pinName },
      });
    const process = "custom";
    expect(
      deviceModelChoices(project, document.id, process, "nmos").map(
        ({ value }) => value,
      ),
    ).toEqual(
      expect.arrayContaining(["sg13_lv_nmos", "sky130_fd_pr__nfet_01v8"]),
    );
    // Filling what is missing leaves both models and their values alone.
    project = apply(project, createNetlistExportProfile("sky130"), {
      onlyMissing: true,
    });
    const text = exported(project);
    expect(text).toMatch(
      /^M1 NC\d+ NC\d+ NC\d+ NC\d+ nch_ulvt_mac l=30n multi=2 w=1u$/mu,
    );
    expect(text).toMatch(/^X1 NC\d+ NC\d+ NC\d+ VDD VSS ND2D1BWP12T30P140$/mu);
    expect(exported(project, "spectre")).toContain("ND2D1BWP12T30P140");
  });

  it.each([
    ["resistor", "sky130_fd_pr__res_high_po"],
    ["capacitor", "sky130_fd_pr__cap_mim_m3_1"],
    ["inductor", "sky130_fd_pr__ind_05_220"],
  ] as const)(
    "authors physical %s geometry and property terminals without stray visible labels",
    (family, target) => {
      const project = createEmptyProject("passive", "passive");
      const id = { resistor: "R", capacitor: "C", inductor: "L" }[family] + "1";
      project.documents[0]!.instances.push({
        id,
        reference: id,
        symbolId: family,
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        netlist: {
          binding: { kind: "primitive", deviceClass: family },
          parameters: {
            value: { resistor: "10k", capacitor: "1p", inductor: "1n" }[family],
          },
        },
      });
      for (const pinName of ["1", "2"])
        project.documents[0]!.noConnects.push({
          id: pinName,
          endpoint: { kind: "terminal", instanceId: id, pinName },
        });
      const mapped = apply(
        project,
        setNetlistDefaultTarget(
          createNetlistExportProfile("sky130"),
          family,
          target,
        ),
        { family },
      );
      expect(exported(mapped)).toContain(target);
      // The tap a 2-pin spiral floats on its own node is its device's
      // design, not an unfinished wire, so the netlist mark holds.
      expect(designExtractsNetlist(mapped)).toBe(true);
      expect(
        mapped.documents[0]!.instances[0]!.netlist!.parameters,
      ).not.toHaveProperty("value");
      expect(
        mapped.documents[0]!.annotations.every(
          (annotation) => annotation.visible === false,
        ),
      ).toBe(true);
      expect(exported(apply(mapped))).not.toContain(target);
    },
  );

  it("keeps direct export and generated simulation cards identical after process selection", () => {
    const project = apply(
      createLibraryExampleProject("current-mirror-loaded-differential-pair")!,
      createNetlistExportProfile("sky130"),
    );
    const folder = createSimulationFolder({
      id: "simulation",
      name: "Simulation",
      profileId: "sky130-test",
      engine: "ngspice",
      documentId: project.topDocumentId,
    });
    const simulation = compileNgspiceSourceSimulation(project, folder);
    expect(simulation.ok, JSON.stringify(simulation)).toBe(true);
    if (!simulation.ok) return;
    // Design blocks name their ground VSS; the simulator's flat root uses 0.
    const cards = (text: string) =>
      text
        .replace(/\bVSS\b/gu, "0")
        .split(/\r?\n/u)
        .filter((line) => /^XM\d+ /u.test(line));
    expect(cards(exported(project))).toEqual(
      cards(simulation.generated[0]!.text),
    );
  });
});

it("counts a parameter-only default fill for an already bound part", () => {
  const project = createEmptyProject("empty-value", "Empty value");
  project.documents[0]?.instances.push({
    id: "R1",
    reference: "R1",
    symbolId: "resistor",
    placement: null,
    netlist: {
      parameters: {},
      binding: { kind: "primitive", deviceClass: "resistor" },
    },
  });
  const profile = createNetlistExportProfile("abstract");
  expect(netlistProcessPendingInstances(project, profile)).toBe(1);
  expect(
    apply(project, profile).documents[0]?.instances[0]?.netlist?.parameters,
  ).toEqual({ value: "1k" });
});

it("reuses immutable defaults across tab remounts but respects profile content and snapshot changes", () => {
  const project = createEmptyProject("defaults-cache", "Defaults cache");
  project.documents[0]!.instances.push({
    id: "M1",
    reference: "M1",
    symbolId: "nmos",
    placement: null,
  });
  const profile = createNetlistExportProfile("abstract");
  const read = createNetlistDefaultsCache();
  const first = read(project, profile);
  expect(first.instanceCount).toBe(1);
  expect(read(project, structuredClone(profile))).toBe(first);
  const changedProfile = structuredClone(profile);
  changedProfile.devices.nmos.parameters.w = "9u";
  expect(read(project, changedProfile)).not.toBe(first);
  const replaced = { ...project, name: "Changed snapshot" };
  expect(read(replaced, profile)).not.toBe(first);
  expect(project.documents[0]!.instances[0]!.netlist).toBeUndefined();
});

describe("resistors and capacitors keep their value across Processes", () => {
  const MIM = "sky130_fd_pr__cap_mim_m3_1";
  const XHIGH = "sky130_fd_pr__res_xhigh_po";
  it.each(["1", "0", "7", "{copies}"])(
    "reselects the same SKY130 passive without replacing native m=%s or filling omitted parameters",
    (value) => {
      const profile = setNetlistDefaultTarget(
        createNetlistExportProfile("sky130"),
        "capacitor",
        MIM,
      );
      const project = apply(drawn({ C1: "2p" }), profile);
      const cap = project.documents[0]!.instances[0]!;
      cap.netlist!.parameters = { w: "10u", M: value };
      expect(
        engine.planSetDeviceModelTarget(
          project,
          project.topDocumentId,
          cap.id,
          MIM,
        ),
      ).toEqual([]);
    },
  );
  it("keeps a native resistor model named ptap1 while converting another passive", () => {
    const project = drawn({ R1: "470", C1: "2p" });
    part(project, "R1").binding = {
      kind: "model",
      deviceClass: "resistor",
      name: "ptap1",
    };
    expect(
      planInstancePassiveConversion(project, project.topDocumentId, "R1", ""),
    ).toMatchObject({ edits: [], conversion: { status: "kept" } });
    const profile = setNetlistDefaultTarget(
      createNetlistExportProfile("sg13g2"),
      "resistor",
      "",
    );
    const converted = apply(project, profile);
    expect(part(converted, "R1")).toEqual(part(project, "R1"));
    const cap = converted.documents[0]!.instances.find((i) => i.id === "C1")!;
    expect(instanceModelTarget(converted, cap)).toBe("cap_cmim");
  });

  it("does not size a Project-owned source using its namesake's PDK density", () => {
    const project = apply(
      drawn({ C1: "2p" }),
      createNetlistExportProfile("sg13g2"),
    );
    const definition = project.externalSubcircuitDefinitions.find(
      ({ name }) => name === "cap_cmim",
    )!;
    project.modelSources = [
      {
        id: "private-cap",
        language: "spice",
        revision: 1,
        entry: "cap.sp",
        dependencies: [],
        files: [
          {
            path: "cap.sp",
            text: ".subckt cap_cmim PLUS MINUS w=1u l=1u m=1\nCprivate PLUS MINUS 100p\n.ends cap_cmim\n",
          },
        ],
      },
    ];
    definition.implementation = {
      kind: "source",
      sourceId: "private-cap",
      entry: "cap_cmim",
    };
    expect(() =>
      planInstancePassiveConversion(project, project.topDocumentId, "C1", ""),
    ).toThrow(/ideal or reviewed passive/iu);
    expect(
      planNetlistProcessReport(project, createNetlistExportProfile("abstract"))
        .edits,
    ).toEqual([]);
  });

  it("shows the actual SKY130 parallel count when converting a MIM to ideal", () => {
    const profile = setNetlistDefaultTarget(
      createNetlistExportProfile("sky130"),
      "capacitor",
      MIM,
    );
    const project = apply(drawn({ C1: "2p" }), profile);
    const capacitor = project.documents[0]!.instances[0]!;
    capacitor.netlist!.parameters = { w: "10u", l: "10u", mf: "2", m: "7" };
    const { conversion } = planInstancePassiveConversion(
      project,
      project.topDocumentId,
      capacitor.id,
      "",
    );
    expect(conversion.message).toContain("mf=2 m=7");
    expect(conversion.result).toBe("1.45pF");
    capacitor.netlist!.parameters = { w: "10u", l: "10u", mult: "7" };
    const one = planInstancePassiveConversion(
      project,
      project.topDocumentId,
      capacitor.id,
      "",
    );
    expect(one.conversion.result).toBe("208fF");
  });
  function drawn(values: Record<string, string>) {
    const project = createEmptyProject("rc", "RC");
    for (const [id, value] of Object.entries(values)) {
      const symbolId = id.startsWith("R") ? "resistor" : "capacitor";
      project.documents[0]!.instances.push({
        id,
        reference: id,
        symbolId,
        placement: null,
        netlist: initialInstanceNetlist(symbolId, { value })!,
      });
      for (const pinName of ["1", "2"])
        project.documents[0]!.noConnects.push({
          id: `${id}-${pinName}`,
          endpoint: { kind: "terminal", instanceId: id, pinName },
        });
    }
    return project;
  }
  const part = (project: CircuitProject, id: string) =>
    project.documents[0]!.instances.find((instance) => instance.id === id)!
      .netlist!;

  it("sizes ideal parts for a PDK by value, and gives them back as values", () => {
    const project = drawn({ R1: "145kΩ", C1: "25pF" });
    const sg13g2 = createNetlistExportProfile("sg13g2");
    const report = planNetlistProcessReport(project, sg13g2);
    expect(
      report.conversions.map(({ reference, from, to, status, value }) => ({
        reference,
        from,
        to,
        status,
        value,
      })),
    ).toEqual([
      {
        reference: "R1",
        from: "ideal",
        to: "rppd",
        status: "converted",
        value: "145kΩ",
      },
      {
        reference: "C1",
        from: "ideal",
        to: "cap_cmim",
        status: "converted",
        value: "25pF",
      },
    ]);
    const physical = apply(project, sg13g2);
    expect(part(physical, "R1").parameters).toEqual({
      w: "0.5u",
      l: "278.845u",
      b: "0",
      m: "1",
    });
    // Past cmim's 8 pF a copy, 25 pF is four copies in parallel.
    expect(part(physical, "C1").parameters).toMatchObject({ m: "4" });
    expect(exported(physical)).toMatch(
      /^XC1 .* cap_cmim w=64\.\d+u l=64\.\d+u m=4$/mu,
    );
    const ideal = apply(physical, createNetlistExportProfile("abstract"));
    expect(part(ideal, "R1")).toMatchObject({ parameters: { value: "145kΩ" } });
    expect(part(ideal, "C1")).toMatchObject({ parameters: { value: "25pF" } });
  });

  it("carries a SKY130 part's value to SG13G2, multiplier included", () => {
    let sky130 = createNetlistExportProfile("sky130");
    sky130 = setNetlistDefaultTarget(sky130, "capacitor", MIM);
    sky130 = setNetlistDefaultTarget(sky130, "resistor", XHIGH);
    const project = apply(drawn({ R1: "145kΩ", C1: "25pF" }), sky130);
    expect(part(project, "C1").parameters).toMatchObject({ mf: "14" });
    expect(part(project, "R1").parameters).toMatchObject({ w: "0.35u" });
    const sg13g2 = apply(project, createNetlistExportProfile("sg13g2"));
    expect(part(sg13g2, "C1").parameters).toMatchObject({ m: "4" });
    expect(
      planNetlistProcessReport(
        project,
        createNetlistExportProfile("sg13g2"),
      ).conversions.map((conversion) => conversion.result),
    ).toEqual(["145kΩ", "25pF"]);
  });

  it("keeps a part whose value or density is not known, and says so", () => {
    const project = drawn({ R1: "{rload}", C1: "1p" });
    const { conversions } = planNetlistProcessReport(
      project,
      createNetlistExportProfile("sg13g2"),
    );
    expect(conversions[0]).toMatchObject({
      reference: "R1",
      status: "kept",
      message:
        "R1 keeps ideal {rload}: sizing requires a positive numeric literal",
    });
    const kept = apply(project, createNetlistExportProfile("sg13g2"));
    expect(part(kept, "R1")).toEqual(part(project, "R1"));
    // IHP's RF MIM is a network, not a density: the ideal part stays.
    const rf = setNetlistDefaultTarget(
      createNetlistExportProfile("sg13g2"),
      "capacitor",
      "cap_rfcmim",
    );
    expect(
      planNetlistProcessReport(project, rf, { family: "capacitor" })
        .conversions,
    ).toMatchObject([
      {
        reference: "C1",
        status: "kept",
        message: "C1 keeps ideal 1p: the density of cap_rfcmim is not known",
      },
    ]);
  });

  it.each(["0", "-2p"])(
    "keeps ideal %s and explains the sizing limit",
    (value) => {
      const project = drawn({ C1: value });
      const profile = createNetlistExportProfile("sg13g2");
      expect(
        planNetlistProcessReport(project, profile).conversions,
      ).toContainEqual(
        expect.objectContaining({
          reference: "C1",
          status: "kept",
          message: `C1 keeps ideal ${value}: sizing requires a positive numeric literal`,
        }),
      );
      expect(part(apply(project, profile), "C1")).toEqual(part(project, "C1"));
    },
  );

  it("stops a value the device cannot reach at its limit, and says so", () => {
    const rsil = setNetlistDefaultTarget(
      createNetlistExportProfile("sg13g2"),
      "resistor",
      "rsil",
    );
    const { conversions } = planNetlistProcessReport(
      drawn({ R1: "1MegΩ" }),
      rsil,
      { family: "resistor" },
    );
    expect(conversions).toMatchObject([
      { reference: "R1", status: "clamped", result: "14kΩ" },
    ]);
    expect(conversions[0]!.message).toContain("the largest rsil allowed");
  });

  it("warns of each conversion where the export override reads it", () => {
    const warnings = workspaceNetlist(
      drawn({ C1: "20pF" }),
      "spice",
      "sg13g2",
    ).warnings;
    expect(warnings).toEqual([
      expect.stringMatching(
        /^PROCESS_VALUE_CONVERTED: C1: ideal 20pF → cap_cmim w=\S+ l=\S+ m=3 ≈ 20pF \(approximate\)$/u,
      ),
    ]);
  });
});

it("keeps a Var Cap ideal under SG13G2, whose MIM capacitor it cannot draw, and fills its value", () => {
  const project = createEmptyProject("var-cap", "Var Cap");
  project.documents[0]!.instances.push({
    id: "C1",
    reference: "C1",
    symbolId: "variable-capacitor",
    placement: null,
    netlist: {
      binding: { kind: "primitive", deviceClass: "capacitor" },
      parameters: {},
    },
  });
  const filled = apply(project, createNetlistExportProfile("sg13g2"));
  expect(filled.documents[0]!.instances[0]!.netlist).toEqual({
    binding: { kind: "primitive", deviceClass: "capacitor" },
    parameters: { value: "1p" },
  });
});
import { readFileSync } from "node:fs";

it("retains an unavailable process identity and refuses to inherit another package", () => {
  const project = createEmptyProject("portable", "Portable");
  project.netlistSettings = {
    process: "absent_kit",
    profiles: {
      absent_kit: {
        devices: {
          nmos: { target: "my_fet", parameters: { w: "1u" }, substrate: "" },
        },
      },
    },
  };
  const saved = parseProject(serializeProject(project));
  const prefs = preferencesForProject(
    saved.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const unresolved = prefs.profiles[prefs.selected];
  const choices = deviceModelChoices(
    saved,
    saved.topDocumentId,
    prefs.selected,
    "nmos",
  );
  expect(includeGlobalChoice(choices, unresolved, "nmos")).toBe(false);
  expect(() =>
    placementModelDraft(saved, "nmos", FOLLOW_GLOBAL, unresolved),
  ).toThrow(/compatible global/);
  const netlist = placedInstanceNetlist(
    "nmos",
    {},
    undefined,
    saved,
    unresolved,
  )!;
  expect(netlist.followGlobal).toBeUndefined();
  const add = executeProjectTransaction(saved, {
    transactionId: "place-unbound",
    projectId: saved.id,
    expectedStructureRevision: saved.structureRevision,
    actor: { kind: "human", id: "designer" },
    edits: [
      {
        kind: "transact_document",
        documentId: saved.topDocumentId,
        expectedRevision: saved.documents[0]!.revision,
        edits: [
          {
            kind: "add_instance",
            instance: {
              id: "M1",
              reference: "M1",
              symbolId: "nmos",
              placement: null,
              netlist,
            },
          },
        ],
      },
    ],
  });
  if (!add.ok) throw Error(add.error.message);
  const reopened = parseProject(serializeProject(add.project));
  expect(preparedNetlistDefaults(reopened, unresolved).edits).toEqual([]);
  expect(() =>
    planInstanceModelSelection(
      saved,
      saved.documents[0]!,
      { id: "M1", reference: "M1", symbolId: "nmos", placement: null, netlist },
      FOLLOW_GLOBAL,
      unresolved,
    ),
  ).toThrow(/no compatible model/);
  expect(saved.netlistSettings).toEqual(project.netlistSettings);
  expect(processPlacementTarget(saved, prefs, "nmos")).toBeUndefined();
  expect(
    planGlobalModels(saved, prefs, { ...prefs, selected: "sg13g2" }),
  ).toContainEqual({
    kind: "set_netlist_settings",
    settings: { ...saved.netlistSettings, process: "sg13g2" },
  });
});

it("offers every registered family on its own quick-target row", () => {
  for (const [process, rows] of Object.entries(NETLIST_DEVICE_TARGET_OPTIONS)) {
    for (const family of [
      "nmos",
      "pmos",
      "resistor",
      "capacitor",
      "inductor",
      "npn",
      "pnp",
    ] as const)
      expect(rows[family], process + " " + family).toBeInstanceOf(Array);
  }
});
