import { discoverModels, deviceLink } from "./model-catalog";
import { createEmptyProject, createRoutePath } from "@icm/model";
import { it, expect } from "vitest";
import { importSpiceSources } from "@icm/spice";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createDesignNetlistExport } from "@icm/netlist";
import { executeProjectTransaction } from "@icm/edit-engine";
import { createNetlistExportProfile } from "./netlist-process-presets";
import { planModelConversion } from "./model-conversion";

async function circuit(call: string) {
  const text = ".subckt dut drain gate source body\n" + call + "\n.ends dut";
  const result = await importSpiceSources(
    [{ path: "dut.sp", bytes: new TextEncoder().encode(text) }],
    "dut.sp",
  );
  const project = result.project!;
  const document = project.documents.find((d) =>
    d.instances.some((i) => i.reference === call.split(" ")[0]),
  )!;
  const instance = document.instances.find(
    (i) => i.reference === call.split(" ")[0],
  )!;
  return {
    project,
    document,
    instance,
    profile: createNetlistExportProfile("sky130"),
  };
}

it("preserves four distinct MOS nets, explicit m and omitted fingers across a saved DMOS conversion", async () => {
  const context = await circuit(
    "X1 drain gate source body sky130_fd_pr__nfet_01v8 m=2",
  );
  const { project, instance, document } = context;
  const gate = document.nets.find((n) =>
    n.terminals.some((t) => t.instanceId === instance.id && t.pinName === "G"),
  )!;
  const port = gate.terminals.find((t) => t.instanceId !== instance.id)!;
  const wire = createRoutePath({
    id: "gate-wire",
    netId: gate.id,
    start: { kind: "terminal", ...port },
    end: { kind: "terminal", instanceId: instance.id, pinName: "G" },
    bends: [],
    modes: ["manual"],
  });
  document.routes.push(wire);
  const edits = planModelConversion(
    context,
    "sky130_fd_pr__nfet_g5v0d16v0",
  ).edits;
  const result = executeProjectTransaction(project, {
    transactionId: "convert",
    projectId: project.id,
    expectedStructureRevision: project.structureRevision,
    actor: { kind: "human", id: "test" },
    edits,
  });
  if (!result.ok) throw Error(result.error.message);
  const saved = parseProject(serializeProject(result.project));
  expect(saved.documents[0]!.routes).toContainEqual(
    expect.objectContaining({
      id: "gate-wire",
      netId: gate.id,
      start: wire.start,
    }),
  );
  const converted = saved.documents
    .flatMap((d) => d.instances)
    .find((i) => i.id === instance.id)!;
  expect(converted).toMatchObject({
    symbolId: "ndmos",
    placement: instance.placement,
    reference: instance.reference,
  });
  expect(converted.netlist?.parameters).not.toHaveProperty("nf");
  const netlist = createDesignNetlistExport(saved, { format: "spice" });
  if (netlist.status !== "ready")
    throw Error(JSON.stringify(netlist.diagnostics));
  expect(netlist.file.text).toMatch(
    /^X\S+ drain gate source body sky130_fd_pr__nfet_g5v0d16v0 .*m=2/im,
  );
});

it("rejects unsupported explicit geometry atomically", async () => {
  const context = await circuit(
    "X1 drain gate source body sky130_fd_pr__nfet_01v8 w=1 l=0.15",
  );
  const before = serializeProject(context.project);
  expect(() => planModelConversion(context, "sky130_fd_pr__nfet_20v0")).toThrow(
    /explicit w=1u/,
  );
  expect(serializeProject(context.project)).toBe(before);
});

it("rejects a legacy inductor without silently reinterpreting its property terminals", async () => {
  const context = await circuit("L1 drain source 1n");
  const target = "sky130_fd_pr__ind_03_90";
  context.instance.symbolId = "inductor";
  context.instance.netlist = {
    parameters: {},
    binding: { kind: "external-subcircuit", definitionId: "old" },
  };
  context.project.externalSubcircuitDefinitions.push({
    id: "old",
    name: target,
    interfaceStatus: "declared",
    formalParameters: [],
    terminals: ["A", "B", "CT", "SUB"].map((name) => ({
      id: name,
      name,
      direction: "passive",
    })),
  });
  expect(() => planModelConversion(context, target)).toThrow(/legacy.*CT/i);
});

it("distinguishes a Project override, an unavailable process and a stale catalogue link", () => {
  const project = createEmptyProject("lookup", "Lookup");
  const profile = createNetlistExportProfile("sky130");
  const target = "sky130_fd_pr__res_generic_po";
  project.externalSubcircuitDefinitions.push({
    id: "poly",
    name: target,
    terminals: [],
    formalParameters: [],
    interfaceStatus: "declared",
    implementation: { kind: "source", sourceId: "source", entry: target },
  });
  expect(discoverModels(project, profile, target)[0]?.problem).toMatch(
    /overridden/i,
  );
  expect(
    discoverModels(
      project,
      { ...profile, unavailableProcess: "old" },
      "ind_03_90",
    )[0]?.problem,
  ).toMatch(/missing process/i);
  expect(
    discoverModels(
      project,
      createNetlistExportProfile("abstract"),
      "sg13_lv_nmos",
    )[0]?.problem,
  ).toMatch(/SG13G2/);
  expect(
    deviceLink(
      "?new=1&binding=sky130-ind-03-90&master=sky130_fd_pr__ind_03_90&release=stale&process=sky130",
    ),
  ).toBeNull();
});
it("retains a custom MOS call when its terminal roles cannot be verified", async () => {
  const context = await circuit(
    "X1 drain gate source body sky130_fd_pr__nfet_01v8 m=2",
  );
  const { project, instance } = context;
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "external-subcircuit")
    throw Error("Expected a four-terminal call");
  const definition = project.externalSubcircuitDefinitions.find(
    (d) => d.id === binding.definitionId,
  )!;
  definition.name = "custom_nfet";
  const before = serializeProject(project);
  expect(() => planModelConversion(context, "sky130_fd_pr__nfet_20v0")).toThrow(
    /cannot map custom subcircuit terminals/i,
  );
  expect(serializeProject(project)).toBe(before);
});
