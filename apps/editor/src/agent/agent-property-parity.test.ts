import { describe, expect, it } from "vitest";
import { createAgentCircuitService } from "@icm/agent-adapter";
import {
  instanceCarriesReference,
  resolveAnnotationText,
  resolveEndpointPoint,
} from "@icm/derived";
import {
  createEmptyProject,
  flattenRichText,
  plainNameDocument,
  type CircuitProject,
} from "@icm/model";
import { createDesignNetlistExport, designNetlistNetName } from "@icm/netlist";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import { AgentSessionClient } from "../../../../packages/agent-client/src/session-client";
import { FakeAgentHttp } from "../../../../packages/agent-client/src/test-support/fake-relay";
import { EditorDocumentController } from "../document/document-controller";
import {
  gateCellChoices,
  gateExternalChoices,
} from "../features/properties/gate-cell-target";
import { planPropertyApply } from "../features/properties/property-apply-plan";
import { componentPropertyCodeValue } from "../features/properties/component-property-code";
import { planComponentPropertyCodeEdits } from "../features/properties/component-property-code-edits";
import { planMosBulkDefaultUpdate } from "../features/component-insert/mos-bulk-defaults";
import { BrowserAgentHost } from "./browser-agent-host";
import { personEdits } from "./live-agent-editor.test-support";

/** An Agent session over the live editor controller, as MCP reaches it. */
async function session(
  project = createEmptyProject("project-1", "Properties"),
) {
  project.documents[0]!.id = "main";
  project.topDocumentId = "main";
  const controller = new EditorDocumentController(project);
  const service = createAgentCircuitService({
    agentId: "test",
    host: new BrowserAgentHost(controller),
    permissions: {
      snapshot: true,
      render: true,
      sourceSpans: false,
      semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true },
    },
  });
  const http = new FakeAgentHttp();
  http.circuitHandler = async ({ request }) => service.handle(request);
  const client = new AgentSessionClient({ http });
  await client.connect("session-1.code");
  const apply = async (actions: unknown[]) => {
    const report = await client.applyActions(actions);
    expect(report.ok, report.message).toBe(true);
    return report;
  };
  const refuse = async (actions: unknown[]) => {
    const report = await client.applyActions(actions);
    expect(report.ok).toBe(false);
    return report.message ?? "";
  };
  const instance = (reference: string) =>
    controller.document.instances.find((item) => item.reference === reference)!;
  return { controller, client, apply, refuse, instance };
}

const place = (symbol: string, reference: string, x: number, y = 100) => ({
  kind: "place-component",
  symbol,
  reference,
  position: { x, y },
});

describe("Agent property actions are planned as Apply in Properties", () => {
  it("uses the ordered array planner for a set-reference action", async () => {
    const { controller, apply, instance, refuse } = await session();
    await apply([
      place("resistor", "R1", 100),
      place("resistor", "RLOAD2", 200),
    ]);
    const before = structuredClone(controller.document);
    const set = (reference: string) => ({
      kind: "set-reference",
      target: { kind: "instance", reference: "R1" },
      reference,
    });
    expect(await refuse([set("RLOAD<6:0>")])).toContain("RLOAD2");
    expect(controller.document).toEqual(before);
    const seed = instance("R1").id;
    await apply([set("RL<0:3>")]);
    const members = controller.document.instanceGroups![0]!.memberIds;
    expect(members[0]).toBe(seed);
    expect(members).toEqual(
      ["RL0", "RL1", "RL2", "RL3"].map((ref) => instance(ref).id),
    );
  });

  it("leaves a part exactly as Properties would", async () => {
    const { controller, apply, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 100), parameters: { value: "1k" } },
    ]);
    const before = structuredClone(controller.project);
    const resistor = instance("R1");
    await apply([
      {
        kind: "set-reference",
        target: { kind: "instance", reference: "R1" },
        reference: "R9",
      },
      // Names resolve against the call's Snapshot; an ID survives the rename.
      {
        kind: "set-property",
        target: { kind: "instance", id: resistor.id },
        set: { value: "2k" },
      },
      {
        kind: "rotate",
        target: { kind: "instance", id: resistor.id },
        rotation: 90,
      },
    ]);
    // The same three fields applied through the GUI's planner.
    const document = before.documents[0]!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: document.instances.find((item) => item.id === resistor.id)!,
      },
      {
        netlistName: "R9",
        parameters: { value: "2k" },
        placement: {
          coordinate: [100, 100],
          rotation: 90,
          mirror: "none",
        },
        appearance: { color: "auto" },
      },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);
    const strip = (project: CircuitProject) => ({
      instances: project.documents[0]!.instances,
      annotations: project.documents[0]!.annotations,
      nets: project.documents[0]!.nets,
    });
    expect(strip(controller.project)).toEqual(strip(gui.project));
  });

  it("changes and clears a control without losing the call's parameters", async () => {
    const { apply, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 300), parameters: { value: "1k" } },
      { ...place("cccs", "F1", 100), parameters: { gain: "2" } },
    ]);
    const source = { kind: "instance", reference: "F1" };
    const control = {
      kind: "terminal-current",
      instanceId: instance("R1").id,
      pinName: "1",
      direction: "into",
    };
    await apply([
      { kind: "set-property", target: source, set: { gain: "3" } },
      { kind: "set-source-control", target: source, control },
    ]);
    expect(instance("F1").netlist).toMatchObject({
      parameters: { gain: "3" },
      control,
    });
    await apply([
      { kind: "set-property", target: source, set: { gain: "4" } },
      { kind: "set-source-control", target: source, control: null },
    ]);
    expect(instance("F1").netlist?.parameters).toEqual({ gain: "4" });
    expect(instance("F1").netlist).not.toHaveProperty("control");
  });

  it("sets a switch's clock phase as Properties' control does, its label left hidden", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([
      place("ideal-switch", "S1", 100),
      place("resistor", "R1", 300),
    ]);
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: [instance("S1").id],
        showReference: false,
      },
    ]);
    const before = structuredClone(controller.project);
    const target = { kind: "instance", reference: "S1" };
    await apply([{ kind: "set-switch-control", target, control: "Φ_A_bar" }]);

    const document = before.documents[0]!;
    const switchInstance = document.instances.find(
      (item) => item.reference === "S1",
    )!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: switchInstance,
      },
      {
        placement: null,
        appearance: { color: "auto" },
        switchControl: "Φ_A_bar",
      },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);
    const annotations = (project: CircuitProject) =>
      project.documents[0]!.annotations;
    expect(annotations(controller.project)).toEqual(annotations(gui.project));
    const label = annotations(controller.project).find(
      (annotation) =>
        annotation.kind === "instance-label" &&
        annotation.anchor.kind === "object" &&
        annotation.anchor.objectId === instance("S1").id,
    );
    expect(label?.visible).toBe(false);
    expect(flattenRichText(label!.content!)).toBe("ΦA");

    expect(
      await refuse([
        {
          kind: "set-switch-control",
          target: { kind: "instance", reference: "R1" },
          control: "Φ_1",
        },
      ]),
    ).toContain("takes no clock phase");
  });

  it("switches a gate's input count as its Properties Inputs choice does (#1457)", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([place("nor-gate", "X1", 100)]);
    const before = structuredClone(controller.project);
    const gate = { kind: "instance", reference: "X1" };
    await apply([{ kind: "set-property", target: gate, set: { inputs: "3" } }]);
    // The same choice in Properties.
    const document = before.documents[0]!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: document.instances.find((item) => item.reference === "X1")!,
      },
      { placement: null, appearance: { color: "auto" }, inputs: 3 },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);
    expect(instance("X1")).toEqual(
      gui.document.instances.find((item) => item.reference === "X1"),
    );
    expect(instance("X1").symbolId).toBe("nor-gate-3");
    await apply([{ kind: "set-property", target: gate, set: { inputs: "2" } }]);
    expect(instance("X1").symbolId).toBe("nor-gate");
    expect(
      await refuse([
        { kind: "set-property", target: gate, set: { inputs: "5" } },
      ]),
    ).toContain("inputs must be 2, 3, or 4");
    // An input wired to something stays: dropping it is refused, as in
    // Properties, and nothing changes.
    await apply([{ kind: "set-property", target: gate, set: { inputs: "3" } }]);
    await apply([place("resistor", "R1", 100, 300)]);
    await apply([
      {
        kind: "connect",
        from: { kind: "pin", instance: "X1", pin: "C" },
        to: { kind: "pin", instance: "R1", pin: "1" },
      },
    ]);
    const wired = structuredClone(controller.project);
    expect(
      await refuse([
        { kind: "set-property", target: gate, set: { inputs: "2" } },
      ]),
    ).toContain("X1.C is connected; disconnect it before choosing 2 inputs");
    expect(controller.project).toEqual(wired);
    // A pin marked No Connect is named too; a block without the choice
    // refuses it rather than exporting it as a parameter.
    await apply([place("nor-gate-3", "X2", 300), place("inverter", "X3", 500)]);
    await apply([
      {
        kind: "disconnect",
        target: { kind: "pin", instance: "X2", pin: "C" },
        noConnect: true,
      },
    ]);
    expect(
      await refuse([
        {
          kind: "set-property",
          target: { kind: "instance", reference: "X2" },
          set: { inputs: "2" },
        },
      ]),
    ).toContain("X2.C is marked No Connect; remove the mark");
    expect(
      await refuse([
        {
          kind: "set-property",
          target: { kind: "instance", reference: "X3" },
          set: { inputs: "3" },
        },
      ]),
    ).toContain("X3 (inverter) has no input count");
  });

  it("places a 3- or 4-input gate as the Inputs choice leaves one (#1457)", async () => {
    const { apply, instance } = await session();
    await apply([
      place("nor-gate-3", "X1", 100),
      place("and-gate-4", "X2", 300),
      place("nor-gate", "X3", 500),
      place("and-gate", "X4", 700),
    ]);
    // Names resolve against the call's Snapshot, so the switch is a call
    // of its own.
    await apply([
      {
        kind: "set-property",
        target: { kind: "instance", reference: "X3" },
        set: { inputs: "3" },
      },
      {
        kind: "set-property",
        target: { kind: "instance", reference: "X4" },
        set: { inputs: "4" },
      },
    ]);
    // Placed, a gate names its default variant, which hides its supplies
    // (#1941); switched, it takes that default.
    const gate = (reference: string) => {
      const { symbolId, symbolVariantId, netlist } = instance(reference);
      return {
        symbolId,
        symbolVariantId: symbolVariantId ?? "signal-pins",
        netlist,
      };
    };
    expect(gate("X1")).toEqual(gate("X3"));
    expect(gate("X2")).toEqual(gate("X4"));
    expect(gate("X2").symbolId).toBe("and-gate-4");
  });

  it("makes an adder input subtract as its Properties sign does (#1324)", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([
      { ...place("adder", "X1", 100), parameters: { signB: "-" } },
      place("adder", "X2", 300),
    ]);
    expect(instance("X1").netlist?.parameters).toEqual({
      signA: "+",
      signB: "-",
    });
    // Without parameters an adder lands adding both inputs, as from the GUI.
    expect(instance("X2").netlist?.parameters).toEqual({
      signA: "+",
      signB: "+",
    });
    const before = structuredClone(controller.project);
    const x2 = instance("X2");
    const target = { kind: "instance", reference: "X2" };
    await apply([{ kind: "set-property", target, set: { signA: "-" } }]);
    expect(instance("X2").netlist?.parameters).toEqual({
      signA: "-",
      signB: "+",
    });
    // The same sign chosen in Properties.
    const document = before.documents[0]!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: document.instances.find((item) => item.id === x2.id)!,
      },
      {
        parameters: { signA: "-", signB: "+" },
        placement: { coordinate: [300, 100], rotation: 0, mirror: "none" },
        appearance: { color: "auto" },
      },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);
    expect(controller.document.instances).toEqual(gui.document.instances);

    // #1324 spells the minus as U+2212. Typed so, by an Agent or in
    // Properties, it is taken and stored as -.
    await apply([{ kind: "set-property", target, set: { signB: "−" } }]);
    expect(instance("X2").netlist?.parameters).toEqual({
      signA: "-",
      signB: "-",
    });
    await apply([{ ...place("adder", "X3", 500), parameters: { signA: "−" } }]);
    expect(instance("X3").netlist?.parameters).toEqual({
      signA: "-",
      signB: "+",
    });
    const typed = structuredClone(controller.project);
    const typedDocument = typed.documents[0]!;
    const x1 = typedDocument.instances.find((item) => item.reference === "X1")!;
    const typedPlan = planPropertyApply(
      {
        project: typed,
        document: typedDocument,
        resolver: createProjectSymbolResolver(typed, builtInSymbols),
        instance: x1,
      },
      {
        parameters: { signA: "−", signB: "-" },
        placement: { coordinate: [100, 100], rotation: 0, mirror: "none" },
        appearance: { color: "auto" },
      },
    );
    expect(typedPlan).toMatchObject({
      kind: "edits",
      edits: [
        {
          kind: "patch_instance_netlist_parameters",
          instanceId: x1.id,
          set: { signA: "-" },
        },
      ],
    });

    // Anything else is refused: a word, or another dash.
    expect(
      await refuse([{ kind: "set-property", target, set: { signB: "minus" } }]),
    ).toContain('must be one of: +, -; received "minus"');
    expect(
      await refuse([
        { ...place("adder", "X4", 700), parameters: { signA: "–" } },
      ]),
    ).toContain('must be one of: +, -; received "–"');
  });

  it("takes VDD as a comparator's high level, as Properties does (#1306)", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([place("comparator", "X1", 100)]);
    // Without parameters a comparator lands as from the GUI: its output
    // swings up to its own VDD, as the logic it drives reads it.
    expect(instance("X1").netlist?.parameters).toEqual({
      vhigh: "VDD",
      vlow: "0",
      vtransition: "1m",
    });
    const target = { kind: "instance", reference: "X1" };
    await apply([{ kind: "set-property", target, set: { vhigh: "3.3" } }]);
    expect(instance("X1").netlist?.parameters.vhigh).toBe("3.3");
    const before = structuredClone(controller.project);
    const x1 = instance("X1");
    // VDD in any case, kept as typed.
    await apply([{ kind: "set-property", target, set: { vhigh: "vdd" } }]);
    expect(instance("X1").netlist?.parameters).toEqual({
      vhigh: "vdd",
      vlow: "0",
      vtransition: "1m",
    });
    // The same value applied in Properties.
    const document = before.documents[0]!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: document.instances.find((item) => item.id === x1.id)!,
      },
      {
        parameters: { vhigh: "vdd", vlow: "0", vtransition: "1m" },
        placement: { coordinate: [100, 100], rotation: 0, mirror: "none" },
        appearance: { color: "auto" },
      },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);
    expect(controller.document.instances).toEqual(gui.document.instances);
    // Anything else is refused, with the forms it takes named; export
    // checks a number, so not an expression either.
    for (const vhigh of ["VSS", "{vdd/2}"])
      expect(
        await refuse([{ kind: "set-property", target, set: { vhigh } }]),
      ).toContain(
        `must be a SPICE number such as 1k or 2.5n, or VDD; received "${vhigh}"`,
      );
  });

  it("refuses an upper-case M before a unit with both readings (#1409)", async () => {
    const { apply, refuse, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 100), parameters: { value: "1k" } },
    ]);
    const target = { kind: "instance", reference: "R1" };
    expect(
      await refuse([{ kind: "set-property", target, set: { value: "1MΩ" } }]),
    ).toContain(
      'Parameter "value" is "1MΩ", which reads as 1 mΩ in SPICE (M is milli): write 1MegΩ for mega or 1mΩ for milli',
    );
    expect(instance("R1").netlist?.parameters.value).toBe("1k");
    await apply([{ kind: "set-property", target, set: { value: "1MegΩ" } }]);
    expect(instance("R1").netlist?.parameters.value).toBe("1MegΩ");
  });

  it("refuses spice.* keys and names the parameters the model owns", async () => {
    const { apply, refuse } = await session();
    await apply([place("nmos", "M1", 100)]);
    const set = (values: Record<string, string>) => [
      {
        kind: "set-property",
        target: { kind: "instance", reference: "M1" },
        set: values,
      },
    ];
    expect(await refuse(set({ "spice.model": "nch" }))).toContain("spice.*");
    expect(await refuse(set({ madeUp: "1" }))).toContain("Unknown parameter");
    expect(await refuse(set({ nf: "two" }))).toContain("finite decimal number");
  });

  it("refuses a MOS parameter its reviewed model does not take, and removes one it holds (#3179)", async () => {
    const { controller, apply, refuse, instance } = await session();
    const target = { kind: "instance", reference: "M1" };
    await apply([
      { ...place("nmos", "M1", 100), parameters: { w: "10u", l: "1u" } },
      { kind: "set-model", target, model: "sky130_fd_pr__nfet_01v8" },
    ]);
    const set = (values: Record<string, string>) => [
      { kind: "set-property", target, set: values },
    ];
    expect(await refuse(set({ width: "20u" }))).toContain(
      'Unknown parameter "width" for nmos; did you mean "w"?',
    );
    expect(await refuse(set({ Lenght: "3u" }))).toContain('did you mean "l"?');
    expect(instance("M1").netlist?.parameters).toMatchObject({ w: "10u" });
    // Layout arguments the wrapper takes though Properties does not list them.
    await apply(set({ ad: "1.5", sa: "0.3", mult: "2" }));
    // One a person typed in Properties, or an import brought, can go.
    personEdits(controller, [
      {
        kind: "patch_instance_netlist_parameters",
        instanceId: instance("M1").id,
        set: { width: "20u" },
        unset: [],
      },
    ]);
    await apply([{ kind: "set-property", target, unset: ["width"] }]);
    expect(instance("M1").netlist?.parameters).not.toHaveProperty("width");
  });

  it("shows labels by Reference, and names the parts it does not find (#3179)", async () => {
    const { controller, apply, refuse } = await session();
    await apply([
      { ...place("resistor", "R1", 100), id: "part-a" },
      { ...place("resistor", "R2", 200), id: "part-b" },
    ]);
    const display = (...instanceIds: string[]) => [
      { kind: "set-instance-display", instanceIds, showValue: true },
    ];
    const before = controller.document.revision;
    const message = await refuse(display("R1", "R7", "part-z"));
    expect(message).toContain('"R7", "part-z"');
    expect(controller.document.revision).toBe(before);
    await apply(display("R1", "part-b"));
    expect(
      controller.document.annotations.filter(
        (item) => item.kind === "instance-value" && item.visible !== false,
      ),
    ).toHaveLength(2);
  });

  it("checks a resistor bound to a reviewed SKY130 model against that model", async () => {
    // Issue #1274: the SKY130 resistor takes w, l and mult, not value.
    const project = createEmptyProject("project-1", "Sky130");
    project.externalSubcircuitDefinitions = [
      {
        id: "def-res",
        name: "sky130_fd_pr__res_high_po",
        terminals: ["R0", "R1", "B"].map((name, index) => ({
          id: `def-res-terminal-${index}`,
          name,
          direction: "passive" as const,
        })),
        formalParameters: [],
        interfaceStatus: "declared" as const,
      },
    ];
    project.documents[0]!.instances.push({
      id: "R1",
      symbolId: "resistor",
      reference: "R1",
      placement: {
        position: { x: 100, y: 100 },
        rotation: 0,
        mirror: "none",
      },
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "def-res" },
        parameters: {},
      },
    } as never);
    const { apply, refuse, instance } = await session(project);
    const target = { kind: "instance", reference: "R1" };
    expect(
      await refuse([{ kind: "set-property", target, set: { value: "1k" } }]),
    ).toContain("allowed parameters: w, l, mult");
    await apply([
      { kind: "set-property", target, set: { w: "2", l: "6", mult: "1" } },
    ]);
    expect(instance("R1").netlist?.parameters).toEqual({
      w: "2",
      l: "6",
      mult: "1",
    });
  });

  it("binds a block's supply, returns it to Auto, and refuses a part without one", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([
      place("vdd-port", "VDD", 100, 0),
      place("inverter", "X1", 300),
    ]);
    const marker = controller.document.instances.find(
      (item) => item.symbolId === "vdd-port",
    )!;
    const vddNet = controller.document.nets.find((net) =>
      net.terminals.some((pin) => pin.instanceId === marker.id),
    )!;
    const target = { kind: "instance", reference: "X1" };
    const supplyNet = () =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (pin) =>
            pin.instanceId === instance("X1").id && pin.pinName === "VDD",
        ),
      );
    await apply([
      {
        kind: "set-block-supply",
        target,
        supply: "VDD",
        net: { kind: "net", id: vddNet.id },
      },
    ]);
    expect(supplyNet()?.id).toBe(vddNet.id);
    await apply([
      { kind: "set-block-supply", target, supply: "VDD", net: null },
    ]);
    expect(supplyNet()).toBeUndefined();
    await apply([place("nmos", "M1", 500)]);
    expect(
      await refuse([
        {
          kind: "set-block-supply",
          target: { kind: "instance", reference: "M1" },
          supply: "VDD",
          net: null,
        },
      ]),
    ).toContain("has no VDD supply to choose");
  });

  it("changes a Cell's body default as Properties does, moving the bodies that followed the old one (#1520)", async () => {
    const { controller, apply, refuse, instance } = await session();
    // The supply placed after them gives their bodies the Cell default.
    await apply([
      place("pmos", "M1", 100),
      place("pmos", "M2", 300),
      place("vdd-port", "VDD", 100, 0),
      place("port", "VB", 400, 0),
    ]);
    // M2's body is wired to its source, a body the default does not own.
    await apply([
      {
        kind: "connect",
        from: { kind: "pin", instance: "M2", pin: "B" },
        to: { kind: "pin", instance: "M2", pin: "S" },
      },
    ]);
    const netOf = (instanceId: string, pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (pin) => pin.instanceId === instanceId && pin.pinName === pinName,
        ),
      )?.id;
    const m1 = instance("M1").id;
    const m2 = instance("M2").id;
    const vdd = netOf(m1, "B");
    const vb = netOf(
      controller.document.instances.find((item) => item.symbolId === "port")!
        .id,
      "P",
    )!;
    expect(vdd).toBeDefined();
    expect(controller.document.mosBulkDefaults?.pmosNetId).toBe(vdd);
    // What the Cell settings in Properties commit for the same choice.
    const gui = new EditorDocumentController(
      structuredClone(controller.project),
    );
    expect(
      gui.transact(
        planMosBulkDefaultUpdate(gui.project, gui.document, "pmos", vb),
      ).ok,
    ).toBe(true);

    await apply([{ kind: "set-mos-bulk-default", mos: "pmos", net: "VB" }]);
    expect(controller.document.nets).toEqual(gui.document.nets);
    expect(controller.document.instances).toEqual(gui.document.instances);
    expect(controller.document.mosBulkDefaults?.pmosNetId).toBe(vb);
    expect(netOf(m1, "B")).toBe(vb);
    expect(netOf(m2, "B")).toBe(netOf(m2, "S"));

    // One undo step; null clears the default.
    await apply([{ kind: "undo" }]);
    expect(netOf(m1, "B")).toBe(vdd);
    await apply([{ kind: "set-mos-bulk-default", mos: "pmos", net: null }]);
    expect(controller.document.mosBulkDefaults?.pmosNetId).toBeUndefined();
    expect(
      await refuse([{ kind: "set-mos-bulk-default", mos: "nmos", net: "VX" }]),
    ).toContain("Net not found: VX");
    // A Net the list makes later is not there yet; the refusal says so
    // (#2849).
    expect(
      await refuse([
        { kind: "set-mos-bulk-default", mos: "nmos", net: "VSUB" },
        place("port", "VSUB", 600, 300),
      ]),
    ).toContain(
      "put set-mos-bulk-default after the port, rail or wire that makes VSUB",
    );
  });

  it("sets a formula block's drawing and drops an old formula's look", async () => {
    const { apply, refuse, instance, controller } = await session();
    await apply([
      {
        kind: "place-component",
        symbol: "integrator",
        position: { x: 100, y: 100 },
        signalFlow: { formula: "1/s" },
      },
      { ...place("resistor", "R1", 400), parameters: { value: "1k" } },
    ]);
    const block = controller.document.instances.find(
      (item) => item.symbolId === "integrator",
    )!;
    const target = { kind: "instance", id: block.id };
    const current = () =>
      controller.document.instances.find((item) => item.id === block.id)!
        .signalFlowParameters;
    await apply([
      {
        kind: "set-signal-flow",
        target,
        formula: "1/(1-z^-1)",
        coefficient: "b",
      },
    ]);
    expect(current()).toEqual({ formula: "1/(1-z^-1)", coefficient: "b" });
    await apply([{ kind: "set-signal-flow", target, formula: null }]);
    expect(current()).toEqual({ coefficient: "b" });
    expect(
      await refuse([{ kind: "set-property", target, set: { formula: "x" } }]),
    ).toContain("use set-signal-flow");
    expect(
      await refuse([
        {
          kind: "set-signal-flow",
          target: { kind: "instance", reference: "R1" },
          formula: "R",
        },
      ]),
    ).toContain("draws no formula");
    expect(instance("R1").signalFlowParameters).toBeUndefined();
  });

  it("reflects a part from where it is and sets an orientation as a state", async () => {
    const { apply, instance } = await session();
    await apply([place("nmos", "M1", 100)]);
    const m1 = { kind: "instance", reference: "M1" };
    const mirrors: string[] = [];
    for (const axis of ["y", "x", "y"]) {
      await apply([{ kind: "mirror", target: m1, axis }]);
      mirrors.push(instance("M1").placement!.mirror);
    }
    expect(mirrors).toEqual(["horizontal", "both", "vertical"]);
    await apply([
      { kind: "set-orientation", target: m1, rotation: 90, mirror: "none" },
    ]);
    expect(instance("M1").placement).toMatchObject({
      rotation: 90,
      mirror: "none",
    });
  });

  it("gives a supply name back after a full turn, and arranges an upside-down one upright (#2290)", async () => {
    const { controller, client, apply } = await session();
    await apply([
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "vddY",
        position: { x: 200, y: 200 },
      },
    ]);
    const vdd = { kind: "instance", id: "vddY" };
    const label = () =>
      controller.document.annotations.find(
        (item) => item.id === "power-label-vddy",
      )!;
    const moveLabel = async (rotation: 0 | 90 | 180, x: number, y: number) => {
      const moved = structuredClone(label());
      if (moved.anchor.kind !== "object") throw new Error("object anchor");
      moved.rotation = rotation;
      moved.alignment = "start";
      moved.anchor.localOffset = { x, y };
      moved.anchor.fallbackPosition = { x: 200 + x, y: 200 + y };
      const report = await client.advancedTransact([
        { kind: "upsert_schematic_annotation", annotation: moved },
      ]);
      expect(report.ok, report.message).toBe(true);
    };
    // A turned name follows the marker rigidly: a full turn gives it back.
    await moveLabel(90, 20, 10);
    const before = structuredClone(label());
    for (const rotation of [90, 180, 270, 0] as const)
      await apply([{ kind: "set-orientation", target: vdd, rotation }]);
    expect(label()).toMatchObject({
      rotation: before.rotation,
      alignment: before.alignment,
      anchor: before.anchor,
    });

    // An upside-down name already drawn is set upright beside the marker.
    await apply([{ kind: "set-orientation", target: vdd, rotation: 0 }]);
    await moveLabel(180, 40, 30);
    await apply([{ kind: "arrange-labels", instanceIds: ["vddY"] }]);
    expect(label()).toMatchObject({ rotation: 0, alignment: "start" });
    expect(label().anchor).toMatchObject({ localOffset: { x: 20, y: 10 } });
  });

  it("names the nearest landing when a pin cannot land where asked", async () => {
    const { apply, refuse } = await session();
    await apply([place("nmos", "M1", 100)]);
    expect(
      await refuse([
        {
          kind: "move",
          target: { kind: "instance", reference: "M1" },
          pinAnchor: { pinName: "D", position: { x: 103, y: 100 } },
        },
      ]),
    ).toContain("nearest reachable landing is");
  });

  it("keeps a ground on its pin when the part turns or mirrors (#2429)", async () => {
    const { controller, apply, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 200, 200), parameters: { value: "1k" } },
    ]);
    const r1 = instance("R1").id;
    const pinAt = (instanceId: string, pinName: string) =>
      resolveEndpointPoint(controller.document, controller.resolver, {
        kind: "terminal",
        instanceId,
        pinName,
      })!;
    await apply([
      {
        kind: "place-component",
        symbol: "ground",
        id: "gnd-r1",
        pinAnchor: { pinName: "0", position: pinAt(r1, "2") },
      },
    ]);
    const routes = controller.document.routes.length;
    const turned = await apply([
      {
        kind: "rotate",
        target: { kind: "instance", reference: "R1" },
        rotation: 90,
      },
    ]);
    expect(turned.ok, turned.message).toBe(true);
    expect(pinAt("gnd-r1", "0")).toEqual(pinAt(r1, "2"));
    await apply([
      {
        kind: "mirror",
        target: { kind: "instance", reference: "R1" },
        axis: "y",
      },
    ]);
    expect(pinAt("gnd-r1", "0")).toEqual(pinAt(r1, "2"));
    // It followed: still on R1's pin's Net, with no wire drawn to it.
    expect(controller.document.routes.length).toBe(routes);
    const netOf = (instanceId: string, pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instanceId && terminal.pinName === pinName,
        ),
      )?.id;
    expect(netOf("gnd-r1", "0")).toBe(netOf(r1, "2"));
  });

  it("moves a part without joining what it lands on unless asked (#2429)", async () => {
    const { controller, apply, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 200, 200), parameters: { value: "1k" } },
      { ...place("resistor", "R2", 400, 200), parameters: { value: "1k" } },
    ]);
    const pinAt = (instanceId: string, pinName: string) =>
      resolveEndpointPoint(controller.document, controller.resolver, {
        kind: "terminal",
        instanceId,
        pinName,
      })!;
    const netOf = (instanceId: string, pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instanceId && terminal.pinName === pinName,
        ),
      )?.id;
    const r1 = instance("R1").id;
    const r2 = instance("R2").id;
    const target = pinAt(r2, "2");
    const moved = await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        pinAnchor: { pinName: "1", position: target },
      },
    ]);
    expect(pinAt(r1, "1")).toEqual(target);
    expect(netOf(r1, "1") ?? "none").not.toBe(netOf(r2, "2"));
    expect(moved.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "LANDED_ON_OTHER_NET",
        objectIds: [r1],
      }),
    );
    // Asked to, it joins as a drag does.
    await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        position: { x: 200, y: 200 },
      },
    ]);
    await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        pinAnchor: { pinName: "1", position: target },
        join: true,
      },
    ]);
    expect(netOf(r1, "1")).toBe(netOf(r2, "2"));
  });

  it("moves a ground that only touches the part's pin along with it, and names it (#1531)", async () => {
    const { controller, apply, instance } = await session();
    const pinAt = (instanceId: string, pinName: string) =>
      resolveEndpointPoint(controller.document, controller.resolver, {
        kind: "terminal",
        instanceId,
        pinName,
      })!;
    // A VDD marker wired to R2 has another connection when R1's pin 1
    // lands on it; the ground stands on R1's pin 2 with no wire (house style).
    await apply([
      { ...place("resistor", "R2", 400, 200), parameters: { value: "1k" } },
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "vdd-r1",
        pinAnchor: { pinName: "P", position: { x: 200, y: 180 } },
      },
    ]);
    await apply([
      {
        kind: "connect",
        from: {
          kind: "pin",
          instance: { kind: "instance", id: "vdd-r1" },
          pin: "P",
        },
        to: { kind: "pin", instance: "R2", pin: "1" },
      },
    ]);
    await apply([
      {
        kind: "place-component",
        symbol: "resistor",
        reference: "R1",
        parameters: { value: "1k" },
        pinAnchor: { pinName: "1", position: { x: 200, y: 180 } },
      },
    ]);
    const r1 = instance("R1").id;
    await apply([
      {
        kind: "place-component",
        symbol: "ground",
        id: "gnd-r1",
        pinAnchor: { pinName: "0", position: pinAt(r1, "2") },
      },
    ]);
    const netOf = (instanceId: string, pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instanceId && terminal.pinName === pinName,
        ),
      )?.id;
    const at = (id: string) =>
      controller.document.instances.find((item) => item.id === id)!.placement!
        .position;
    expect(netOf("gnd-r1", "0")).toBe(netOf(r1, "2"));
    const routes = controller.document.routes.map((route) => route.id);
    const ground = at("gnd-r1");
    const vdd = at("vdd-r1");
    const pin1 = pinAt(r1, "1");

    const moved = await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        pinAnchor: { pinName: "1", position: { x: pin1.x + 20, y: pin1.y } },
      },
    ]);
    // The ground rides along as one piece with R1: same step, no jog wire.
    expect(at("gnd-r1")).toEqual({ x: ground.x + 20, y: ground.y });
    expect(pinAt("gnd-r1", "0")).toEqual(pinAt(r1, "2"));
    expect(netOf("gnd-r1", "0")).toBe(netOf(r1, "2"));
    expect(
      controller.document.routes.filter(
        (route) => route.netId === netOf(r1, "2"),
      ),
    ).toEqual([]);
    // The wired VDD marker keeps its place; its contact becomes a wire.
    expect(at("vdd-r1")).toEqual(vdd);
    expect(netOf("vdd-r1", "P")).toBe(netOf(r1, "1"));
    expect(controller.document.routes.length).toBe(routes.length + 1);
    expect(moved.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "MARKERS_MOVED_ALONG",
        severity: "info",
        objectIds: ["gnd-r1"],
        message:
          "R1 moved with the ground gnd-r1 on pin 2, which touched it with no wire",
      }),
    );

    // Among other moves in one call, too.
    const both = await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R2" },
        position: { x: 400, y: 260 },
      },
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        position: { x: 240, y: 200 },
      },
    ]);
    expect(at("gnd-r1")).toEqual({ x: ground.x + 40, y: ground.y });
    expect(both.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "MARKERS_MOVED_ALONG",
        objectIds: ["gnd-r1"],
      }),
    );

    // Beside a command that plans a Project transaction, as a model change
    // does, the receipt still names the marker.
    await apply([
      { ...place("nmos", "M1", 500), parameters: { w: "1u", l: "150n" } },
    ]);
    const withModel = await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        position: { x: 260, y: 200 },
      },
      {
        kind: "set-model",
        instanceId: instance("M1").id,
        model: "sky130_fd_pr__nfet_01v8",
      },
    ]);
    expect(withModel.ok, withModel.message).toBe(true);
    expect(at("gnd-r1")).toEqual({ x: ground.x + 60, y: ground.y });
    expect(JSON.stringify(withModel)).toContain("MARKERS_MOVED_ALONG");

    // A marker whose label is locked stays, joined by a wire, rather than
    // failing the move: here a VDD marker standing on R3's pin.
    await apply([
      {
        kind: "place-component",
        symbol: "resistor",
        reference: "R3",
        parameters: { value: "1k" },
        pinAnchor: { pinName: "1", position: { x: 600, y: 180 } },
      },
    ]);
    const r3 = instance("R3").id;
    await apply([
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "vdd-r3",
        pinAnchor: { pinName: "P", position: pinAt(r3, "1") },
      },
    ]);
    const label = controller.document.annotations.find(
      (annotation) =>
        annotation.anchor.kind === "object" &&
        annotation.anchor.objectId === "vdd-r3",
    )!;
    expect(
      controller.transact([
        {
          kind: "upsert_schematic_annotation",
          annotation: { ...label, locked: true },
        },
      ]).ok,
    ).toBe(true);
    const held = at("vdd-r3");
    const stayed = await apply([
      {
        kind: "move",
        target: { kind: "instance", reference: "R3" },
        position: { x: 640, y: 200 },
      },
    ]);
    expect(stayed.ok, stayed.message).toBe(true);
    expect(at("vdd-r3")).toEqual(held);
    expect(netOf("vdd-r3", "P")).toBe(netOf(r3, "1"));
  });

  it("disconnects a wired pin as its Delete connection does", async () => {
    const { controller, apply, instance } = await session();
    await apply([
      { ...place("resistor", "R1", 100), parameters: { value: "1k" } },
      { ...place("resistor", "R2", 300), parameters: { value: "1k" } },
    ]);
    await apply([
      {
        kind: "connect",
        from: { kind: "pin", instance: "R1", pin: "2" },
        to: { kind: "pin", instance: "R2", pin: "1" },
      },
    ]);
    const routes = controller.document.routes.length;
    await apply([
      { kind: "disconnect", target: { kind: "pin", instance: "R1", pin: "2" } },
    ]);
    const shared = controller.document.nets.find((net) =>
      net.terminals.some(
        (pin) => pin.instanceId === instance("R2").id && pin.pinName === "1",
      ),
    );
    expect(
      shared?.terminals.some((pin) => pin.instanceId === instance("R1").id) ??
        false,
    ).toBe(false);
    expect(controller.document.routes.length).toBeLessThan(routes);
  });

  it("shows a placed Cell's X1 on request, as the Properties Reference switch does (#1317)", async () => {
    const { controller, client, apply, instance } = await session();
    const inCell = async (actions: unknown[]) => {
      const report = await client.applyActions(actions, { documentId: "inv" });
      expect(report.ok, report.message).toBe(true);
    };
    await apply([{ kind: "create-cell", id: "inv", name: "inv" }]);
    await inCell([
      {
        kind: "place-component",
        symbol: "port",
        reference: "in",
        position: { x: 0, y: 0 },
      },
    ]);
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "inv",
        placement: { position: { x: 200, y: 200 } },
      },
    ]);
    const cell = instance("X1");
    const labels = (project: CircuitProject) =>
      project.documents[0]!.annotations.filter(
        (item) =>
          item.anchor.kind === "object" && item.anchor.objectId === cell.id,
      );
    const at = (project: CircuitProject, kind: string) => {
      const label = labels(project).find((item) => item.kind === kind);
      return label?.anchor.kind === "object"
        ? label.anchor.fallbackPosition
        : undefined;
    };
    // By default only the Cell's name shows, in the Reference's slot (#803);
    // Properties still offers the Reference switch for it.
    expect(labels(controller.project).map((item) => item.kind)).toEqual([
      "instance-value",
    ]);
    expect(instanceCarriesReference(cell, controller.project)).toBe(true);
    const nameSlot = at(controller.project, "instance-value");

    const before = structuredClone(controller.project);
    const document = before.documents[0]!;
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: document.instances.find((item) => item.id === cell.id)!,
      },
      {
        placement: { coordinate: [200, 200], rotation: 0, mirror: "none" },
        display: { visualAnnotation: true },
        appearance: { color: "auto" },
      },
    );
    expect(plan.kind).toBe("edits");
    const gui = new EditorDocumentController(before);
    if (plan.kind === "edits") expect(gui.transact(plan.edits).ok).toBe(true);

    await apply([
      {
        kind: "set-instance-display",
        instanceIds: [cell.id],
        showReference: true,
      },
    ]);
    expect(labels(controller.project)).toEqual(labels(gui.project));
    const reference = labels(controller.project).find(
      (item) => item.binding?.kind === "instance-reference",
    )!;
    expect(reference.visible).toBeUndefined();
    expect(
      flattenRichText(resolveAnnotationText(controller.document, reference)),
    ).toBe("X1");
    // X1 takes the slot the Cell's name had; the name moves a row below.
    expect(at(controller.project, "instance-label")).toEqual(nameSlot);
    expect(at(controller.project, "instance-value")!.y).toBe(nameSlot!.y + 20);
    // Hidden again, the Cell's name returns to its slot.
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: [cell.id],
        showReference: false,
      },
    ]);
    expect(at(controller.project, "instance-value")).toEqual(nameSlot);
  });

  it("binds a gate to a Cell of the Project whose Pins fit it, and clears it (#1450)", async () => {
    const { client, apply, refuse, instance } = await session();
    const drawPins = async (documentId: string, pins: readonly string[]) => {
      const report = await client.applyActions(
        pins.map((pin, index) => ({
          kind: "place-component",
          symbol: "port",
          reference: pin,
          position: { x: 0, y: index * 40 },
        })),
        { documentId },
      );
      expect(report.ok, report.message).toBe(true);
    };
    await apply([{ kind: "create-cell", id: "nor2", name: "nor2" }]);
    await apply([{ kind: "create-cell", id: "inv1", name: "inv1" }]);
    await drawPins("nor2", ["a", "b", "y"]);
    await drawPins("inv1", ["a", "y"]);
    await apply([place("nor-gate", "X1", 200)]);
    const target = { kind: "instance", reference: "X1" };

    await apply([{ kind: "set-model", target, model: "NOR2" }]);
    expect(instance("X1")).toMatchObject({
      symbolId: "nor-gate",
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "nor2" },
        parameters: {},
      },
    });
    // The Cell takes its supplies globally: the gate has none to choose.
    expect(
      await refuse([
        { kind: "set-block-supply", target, supply: "VDD", net: null },
      ]),
    ).toContain("X1 has no VDD supply to choose");
    expect(
      await refuse([{ kind: "set-model", target, model: "inv1" }]),
    ).toContain("Cell inv1 does not fit the nor-gate: it has no Pin B.");
    await apply([{ kind: "set-model", target, model: "" }]);
    expect(instance("X1").netlist?.binding).toEqual({
      kind: "unresolved-subcircuit",
      name: "nor_gate",
    });
  });

  it("binds a D flip-flop to a Cell of the Project as a gate, and clears it (#1689)", async () => {
    const { client, apply, refuse, instance } = await session();
    const drawPins = async (documentId: string, pins: readonly string[]) => {
      const report = await client.applyActions(
        pins.map((pin, index) => ({
          kind: "place-component",
          symbol: "port",
          reference: pin,
          position: { x: 0, y: index * 40 },
        })),
        { documentId },
      );
      expect(report.ok, report.message).toBe(true);
    };
    await apply([{ kind: "create-cell", id: "dff", name: "dff_cmos" }]);
    await apply([{ kind: "create-cell", id: "latch", name: "latch" }]);
    await drawPins("dff", ["D", "CK", "Q", "QBAR"]);
    await drawPins("latch", ["D", "EN", "Q"]);
    await apply([place("d-flip-flop", "X2", 200)]);
    const target = { kind: "instance", reference: "X2" };

    await apply([{ kind: "set-model", target, model: "DFF_CMOS" }]);
    expect(instance("X2")).toMatchObject({
      symbolId: "d-flip-flop",
      netlist: { binding: { kind: "subcircuit", childDocumentId: "dff" } },
    });
    expect(
      await refuse([{ kind: "set-model", target, model: "latch" }]),
    ).toContain(
      "Cell latch does not fit the d-flip-flop: it has no Pins CK and QBAR, and its Pin EN is not one of the flip-flop's.",
    );
    await apply([{ kind: "set-model", target, model: "" }]);
    expect(instance("X2").netlist?.binding).toEqual({
      kind: "unresolved-subcircuit",
      name: "d_flip_flop",
    });
  });

  it("binds an op-amp to a Cell of the Project as its Properties model field does, and clears it (#1878)", async () => {
    const { client, controller, apply, refuse, instance } = await session();
    const drawPins = async (documentId: string, pins: readonly string[]) => {
      const report = await client.applyActions(
        pins.map((pin, index) => ({
          kind: "place-component",
          symbol: "port",
          reference: pin,
          position: { x: 0, y: index * 40 },
        })),
        { documentId },
      );
      expect(report.ok, report.message).toBe(true);
    };
    await apply([{ kind: "create-cell", id: "ota", name: "ota" }]);
    await apply([{ kind: "create-cell", id: "half", name: "half" }]);
    await drawPins("ota", ["IN+", "IN-", "OUT"]);
    await drawPins("half", ["IN+", "OUT"]);
    await apply([place("opamp", "X1", 200)]);
    const target = { kind: "instance", reference: "X1" };

    // Properties offers the Cell that fits, and Apply binds it.
    const before = structuredClone(controller.project);
    const document = before.documents[0]!;
    const opamp = document.instances.find((item) => item.reference === "X1")!;
    expect(gateCellChoices(before, document.id, opamp)).toEqual(["ota"]);
    const plan = planPropertyApply(
      {
        project: before,
        document,
        resolver: createProjectSymbolResolver(before, builtInSymbols),
        instance: opamp,
      },
      {
        netlistTarget: "ota",
        placement: { coordinate: [200, 100], rotation: 0, mirror: "none" },
        appearance: { color: "auto" },
      },
    );
    if (plan.kind !== "structure") throw new Error(JSON.stringify(plan));
    const gui = new EditorDocumentController(before);
    const applied = gui.dispatchProjectTransaction({
      transactionId: "properties-model",
      projectId: before.id,
      expectedStructureRevision: before.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: plan.structureEdits,
    });
    expect(applied.ok).toBe(true);

    await apply([{ kind: "set-model", target, model: "OTA" }]);
    expect(instance("X1")).toMatchObject({
      symbolId: "opamp",
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "ota" },
        parameters: {},
      },
    });
    expect(instance("X1")).toEqual(
      gui.project.documents[0]!.instances.find(
        (item) => item.reference === "X1",
      ),
    );
    expect(
      await refuse([{ kind: "set-model", target, model: "half" }]),
    ).toContain("Cell half does not fit the opamp: it has no Pin IN-.");
    await apply([{ kind: "set-model", target, model: "" }]);
    expect(instance("X1").netlist).toEqual({
      binding: { kind: "unresolved-subcircuit", name: "opamp" },
      parameters: { gain: "1e6", vhigh: "VDD", vlow: "VSS" },
    });
  });

  it("binds an op-amp to a Cell whose Pins are INP, INN and OUT, shows the Cell's name under its own, and draws an alias as written (#2347, #2348, #2350)", async () => {
    const { client, controller, apply, instance } = await session();
    await apply([{ kind: "create-cell", id: "amp", name: "L1_amp" }]);
    const report = await client.applyActions(
      ["INP", "INN", "OUT"].map((pin, index) => ({
        kind: "place-component",
        symbol: "port",
        reference: pin,
        position: { x: 0, y: index * 40 },
      })),
      { documentId: "amp" },
    );
    expect(report.ok, report.message).toBe(true);
    // Turned over, its labels stand above it.
    await apply([{ ...place("opamp", "X1", 200), rotation: 180 }]);
    const target = { kind: "instance", reference: "X1" };
    const labels = () => {
      const document = controller.document;
      const id = instance("X1").id;
      const resolver = createProjectSymbolResolver(
        controller.project,
        builtInSymbols,
      );
      return document.annotations
        .filter(
          (annotation) =>
            annotation.anchor.kind === "object" &&
            annotation.anchor.objectId === id &&
            annotation.visible !== false,
        )
        .map((annotation) => ({
          text: flattenRichText(
            resolveAnnotationText(document, annotation, undefined, resolver),
          ),
          offset:
            annotation.anchor.kind === "object"
              ? annotation.anchor.localOffset
              : undefined,
        }));
    };
    const [name] = labels();
    expect(name?.text).toBe("X1");

    await apply([{ kind: "set-model", target, model: "L1_amp" }]);
    expect(instance("X1").netlist?.binding).toEqual({
      kind: "subcircuit",
      childDocumentId: "amp",
    });
    const bound = labels();
    expect(bound.map((label) => label.text)).toEqual(["X1", "L1_amp"]);
    // The name stands a row further out, over the Cell's name in its row.
    expect(bound[0]!.offset!.y).toBeLessThan(name!.offset!.y);
    expect(bound[1]!.offset).toEqual(name!.offset);

    await apply([{ kind: "set-display-alias", target, text: "L1_amp" }]);
    const alias = controller.document.annotations.find(
      (annotation) =>
        annotation.kind === "instance-label" &&
        annotation.anchor.kind === "object" &&
        annotation.anchor.objectId === instance("X1").id,
    )!;
    expect(alias.content).toEqual(plainNameDocument("L1_amp"));

    await apply([{ kind: "set-model", target, model: "" }]);
    expect(labels().map((label) => label.text)).toEqual(["L1_amp"]);
  });

  it("binds an adder to an external definition of the Project, as Properties offers it, and clears it (#1928)", async () => {
    const project = createEmptyProject("project-1", "Properties");
    const subcircuit = (name: string, ports: readonly string[]) => ({
      id: `source-${name}`,
      language: "spice" as const,
      revision: 1,
      entry: `${name}.spice`,
      dependencies: [],
      files: [
        {
          path: `${name}.spice`,
          text: `.subckt ${name} ${ports.join(" ")}\nR1 ${ports[0]} ${ports[1]} 1k\n.ends ${name}\n`,
        },
      ],
    });
    const definition = (name: string, ports: readonly string[]) => ({
      id: `external-${name}`,
      name,
      interfaceStatus: "declared" as const,
      formalParameters: [],
      terminals: ports.map((port) => ({
        id: `external-${name}-${port}`,
        name: port,
        direction: "inout" as const,
      })),
      implementation: {
        kind: "source" as const,
        sourceId: `source-${name}`,
        entry: name,
      },
    });
    project.modelSources = [
      subcircuit("sum", ["y", "VDD", "VSS", "a", "b"]),
      subcircuit("pair", ["A", "Y"]),
    ];
    project.externalSubcircuitDefinitions.push(
      definition("sum", ["y", "VDD", "VSS", "a", "b"]),
      definition("pair", ["A", "Y"]),
    );
    const { controller, apply, refuse, instance } = await session(project);
    await apply([place("adder", "X3", 200)]);
    const target = { kind: "instance", reference: "X3" };

    // Properties offers the definition that fits, and no Cell.
    const document = controller.project.documents[0]!;
    const adder = document.instances.find((item) => item.reference === "X3")!;
    expect(gateCellChoices(controller.project, document.id, adder)).toEqual([]);
    expect(gateExternalChoices(controller.project, adder)).toEqual(["sum"]);

    await apply([{ kind: "set-model", target, model: "SUM" }]);
    expect(instance("X3")).toMatchObject({
      symbolId: "adder",
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "external-sum" },
        parameters: {},
      },
    });
    expect(
      await refuse([{ kind: "set-model", target, model: "pair" }]),
    ).toContain(
      "External subcircuit pair does not fit the adder: it has no Pin B.",
    );
    await apply([{ kind: "set-model", target, model: "" }]);
    expect(instance("X3").netlist).toEqual({
      binding: { kind: "unresolved-subcircuit", name: "adder" },
      parameters: { signA: "+", signB: "+" },
    });
  });

  it("binds a chopper to an external definition, as Properties offers it, and clears it to the chopper as placed (#1928)", async () => {
    const project = createEmptyProject("project-1", "Properties");
    const ports = ["CK", "OUTN", "OUTP", "INN", "INP"];
    project.modelSources = [
      {
        id: "source-chop",
        language: "spice",
        revision: 1,
        entry: "chop.spice",
        dependencies: [],
        files: [
          {
            path: "chop.spice",
            text: `.subckt chop ${ports.join(" ")}\nR1 INP OUTP 1k\n.ends chop\n`,
          },
        ],
      },
    ];
    project.externalSubcircuitDefinitions.push({
      id: "external-chop",
      name: "chop",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: ports.map((port) => ({
        id: `external-chop-${port}`,
        name: port,
        direction: "inout" as const,
      })),
      implementation: {
        kind: "source",
        sourceId: "source-chop",
        entry: "chop",
      },
    });
    const { controller, apply, instance } = await session(project);
    await apply([place("chopper", "CH1", 200)]);
    const placed = structuredClone(instance("CH1").netlist);
    const target = { kind: "instance", reference: "CH1" };

    const document = controller.project.documents[0]!;
    const chopper = document.instances.find(
      (item) => item.reference === "CH1",
    )!;
    expect(gateExternalChoices(controller.project, chopper)).toEqual(["chop"]);

    await apply([{ kind: "set-model", target, model: "chop" }]);
    // It keeps its symbol and its Reference.
    expect(instance("CH1")).toMatchObject({
      symbolId: "chopper",
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "external-chop" },
      },
    });
    await apply([{ kind: "set-model", target, model: "" }]);
    expect(instance("CH1").netlist).toEqual(placed);
  });

  /** The Net a part's pin is a member of, if any. */
  const netOf = (
    document: {
      nets: {
        id: string;
        terminals: { instanceId: string; pinName: string }[];
      }[];
    },
    instanceId: string,
    pinName: string,
  ) =>
    document.nets.find((net) =>
      net.terminals.some(
        (pin) => pin.instanceId === instanceId && pin.pinName === pinName,
      ),
    )?.id;

  it("says where a capacitor's top plate is when it is placed or turned (#2429)", async () => {
    const { client, instance } = await session();
    const placed = await client.applyActions([
      { ...place("capacitor", "C1", 200), rotation: 90 },
    ]);
    expect(placed.ok, placed.message).toBe(true);
    const plate = (report: typeof placed) =>
      report.diagnosticDelta?.added.find(
        (item) => item.code === "CAPACITOR_TOP_PLATE",
      );
    expect(plate(placed)).toMatchObject({
      objectIds: [instance("C1").id],
      message: expect.stringContaining("C1 pin 1 at ("),
    });
    const turned = await client.applyActions([
      {
        kind: "rotate",
        target: { kind: "instance", reference: "C1" },
        rotation: 270,
      },
    ]);
    expect(turned.ok, turned.message).toBe(true);
    expect(plate(turned)).toBeDefined();
    expect(plate(turned)!.message).not.toBe(plate(placed)!.message);
  });

  it("ties a MOS body its artwork does not draw to a Net with no wire, and back to the default (#2429)", async () => {
    const { controller, apply, instance } = await session();
    await apply([place("nmos", "M1", 200), place("port", "TAIL", 300, 200)]);
    const port = controller.document.instances.find(
      (item) => item.symbolId === "port",
    )!;
    const tail = netOf(controller.document, port.id, "P")!;
    const target = { kind: "instance", reference: "M1" };
    const routes = controller.document.routes.length;
    await apply([
      {
        kind: "set-terminal-net",
        target,
        pin: "B",
        net: { kind: "net", id: tail },
      },
    ]);
    expect(netOf(controller.document, instance("M1").id, "B")).toBe(tail);
    expect(controller.document.routes).toHaveLength(routes);
    await apply([{ kind: "set-terminal-net", target, pin: "B", net: null }]);
    expect(netOf(controller.document, instance("M1").id, "B")).not.toBe(tail);
  });

  it("names an unnamed Net by the name its netlist writes (#2865)", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([
      place("nmos", "M1", 200),
      place("nmos", "M2", 500),
      {
        kind: "connect",
        from: { kind: "pin", instance: "M1", pin: "S" },
        to: { kind: "pin", instance: "M2", pin: "D" },
      },
    ]);
    const unnamed = netOf(controller.document, instance("M1").id, "S")!;
    const exported = designNetlistNetName(
      controller.project,
      controller.document.id,
      unnamed,
    )!;
    expect(exported).toMatch(/^net\d+$/u);
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", reference: "M1" },
        pin: "B",
        net: { kind: "net", name: exported },
      },
    ]);
    expect(netOf(controller.document, instance("M1").id, "B")).toBe(
      netOf(controller.document, instance("M1").id, "S"),
    );
    // A name no Net writes says how to name an unnamed one.
    expect(
      await refuse([
        {
          kind: "set-terminal-net",
          target: { kind: "instance", reference: "M2" },
          pin: "B",
          net: { kind: "net", name: "net99" },
        },
      ]),
    ).toContain('no net matches name "net99"; an unnamed Net has no name');
  });

  it("sets each terminal a reviewed inductor draws no pin for, as its Properties rows do, and refuses a pin it draws (#1833)", async () => {
    const { controller, apply, refuse, instance } = await session();
    await apply([
      place("vdd-port", "VDD", 100, 0),
      place("inductor", "L1", 300),
    ]);
    const target = { kind: "instance", reference: "L1" };
    await apply([
      { kind: "set-model", target, model: "sky130_fd_pr__ind_05_125" },
    ]);
    const marker = controller.document.instances.find(
      (item) => item.symbolId === "vdd-port",
    )!;
    const rail = netOf(controller.document, marker.id, "P")!;
    const inductor = () => instance("L1").id;
    // Both its centre tap and its substrate, not only the first.
    await apply([
      {
        kind: "set-terminal-net",
        target,
        pin: "CT",
        net: { kind: "net", id: rail },
      },
      {
        kind: "set-terminal-net",
        target,
        pin: "SUB",
        net: { kind: "net", id: rail },
      },
    ]);
    expect(netOf(controller.document, inductor(), "CT")).toBe(rail);
    expect(netOf(controller.document, inductor(), "SUB")).toBe(rail);
    await apply([{ kind: "set-terminal-net", target, pin: "CT", net: null }]);
    expect(netOf(controller.document, inductor(), "CT")).toBeUndefined();
    expect(
      await refuse([
        {
          kind: "set-terminal-net",
          target,
          pin: "1",
          net: { kind: "net", id: rail },
        },
      ]),
    ).toContain("L1.1 is a pin of its symbol: wire it");
    expect(
      await refuse([
        { kind: "set-terminal-net", target, pin: "VDD", net: null },
      ]),
    ).toContain(
      "L1 has no terminal VDD to set; those its symbol draws no pin for are CT and SUB",
    );
  });

  it("draws a SKY130 inductor's centre tap as a pin to wire, and keeps a 2-pin one working (#1832)", async () => {
    const { controller, apply, instance } = await session();
    const port = (name: string, x: number, y: number) => ({
      kind: "place-component",
      symbol: "port",
      reference: name,
      direction: "inout",
      pinAnchor: { pinName: "P", position: { x, y } },
    });
    // The Centre-Tap Inductor's ends and tap: 1 (-50, 0), 2 (50, 0), 3 (0, 20).
    // A part drawn as the plain inductor before #1832 (pins at 0, -30 and
    // 0, 30) keeps its device, with the tap set in Properties.
    await apply([
      place("center-tap-inductor", "X1", 300),
      port("P", 250, 100),
      port("N", 350, 100),
      port("CT", 300, 120),
      place("inductor", "L2", 600),
      port("A2", 600, 70),
      port("B2", 600, 130),
      {
        kind: "place-component",
        symbol: "ground",
        id: "gnd",
        position: { x: 450, y: 300 },
      },
    ]);
    await apply([
      {
        kind: "set-model",
        target: { kind: "instance", reference: "X1" },
        model: "sky130_fd_pr__ind_03_90",
      },
      {
        kind: "set-model",
        target: { kind: "instance", reference: "L2" },
        model: "sky130_fd_pr__ind_05_125",
      },
    ]);
    const zero = netOf(controller.document, "gnd", "0")!;
    const set = (reference: string, pin: string) => ({
      kind: "set-terminal-net",
      target: { kind: "instance", reference },
      pin,
      net: { kind: "net", id: zero },
    });
    await apply([set("X1", "SUB"), set("L2", "SUB"), set("L2", "CT")]);
    expect(instance("X1").symbolId).toBe("center-tap-inductor");
    const exported = createDesignNetlistExport(controller.project, {
      format: "spice",
    });
    const text =
      exported.status === "ready"
        ? exported.file.text
        : JSON.stringify(exported.diagnostics);
    expect(text).toMatch(/^X1 P N CT VSS sky130_fd_pr__ind_03_90$/mu);
    expect(text).toMatch(/^XL2 A2 B2 VSS VSS sky130_fd_pr__ind_05_125$/mu);
  });

  it("draws IHP's MOS varactor with its gates and well as pins, in the PDK's terminal order (#2321)", async () => {
    const { controller, apply, refuse, instance } = await session();
    const port = (name: string, x: number, y: number) => ({
      kind: "place-component",
      symbol: "port",
      reference: name,
      direction: "inout",
      pinAnchor: { pinName: "P", position: { x, y } },
    });
    // The MOS Varactor's pins, as IHP's xschem symbol: G2 (-40, 0), W (0, -30), G1 (40, 0).
    await apply([
      place("mos-varactor", "C1", 300),
      port("EP", 340, 100),
      port("W1F", 300, 70),
      port("EN", 260, 100),
      {
        kind: "place-component",
        symbol: "ground",
        id: "gnd",
        position: { x: 450, y: 300 },
      },
      place("variable-capacitor", "C2", 600),
    ]);
    // Var Cap stays an ideal tunable capacitor (#1298).
    expect(
      await refuse([
        {
          kind: "set-model",
          target: { kind: "instance", reference: "C2" },
          model: "sg13_hv_svaricap",
        },
      ]),
    ).toContain("sg13_hv_svaricap");
    await apply([
      { kind: "delete", target: { kind: "instance", reference: "C2" } },
    ]);
    // Until its model is set, the varactor has no netlist form.
    expect(
      createDesignNetlistExport(controller.project, { format: "spice" }),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [
        {
          code: "MISSING_MODEL_TARGET",
          message: "Instance C1 requires a model: sg13_hv_svaricap",
        },
      ],
    });
    await apply([
      {
        kind: "set-model",
        target: { kind: "instance", reference: "C1" },
        model: "sg13_hv_svaricap",
      },
      {
        kind: "set-property",
        target: { kind: "instance", reference: "C1" },
        set: { w: "9.74u", l: "0.8u", Nx: "3" },
      },
    ]);
    expect(instance("C1").symbolId).toBe("mos-varactor");
    const exported = createDesignNetlistExport(controller.project, {
      format: "spice",
    });
    expect(exported.status, JSON.stringify(exported)).toBe("ready");
    if (exported.status !== "ready") return;
    // `.subckt sg13_hv_svaricap G1 W G2 bn`; bn follows VSS as every PDK
    // substrate does.
    expect(exported.file.text).toMatch(
      /^XC1 EP W1F EN VSS sg13_hv_svaricap w=9\.74u l=0\.8u Nx=3 m=1$/mu,
    );
  });

  it("shows a block's supply pins as Properties does, wires one, and keeps a wired one shown (#1833, #1941)", async () => {
    // X2 keeps an old fill, a style Properties no longer offers.
    const fill = { background: "#FFF2CC" };
    const project = createEmptyProject("project-1", "Properties");
    project.documents[0]!.instances.push({
      id: "filled",
      reference: "X2",
      symbolId: "opamp",
      styleOverride: fill,
      placement: { position: { x: 900, y: 100 }, rotation: 0, mirror: "none" },
    });
    const { controller, apply, refuse, instance } = await session(project);
    await apply([place("vdd-port", "VDD", 300, 0), place("opamp", "X1", 300)]);
    const marker = controller.document.instances.find(
      (item) => item.symbolId === "vdd-port",
    )!;
    const wire = {
      kind: "connect",
      from: { kind: "pin", instance: "X1", pin: "VDD" },
      to: {
        kind: "pin",
        instance: { kind: "instance", id: marker.id },
        pin: "P",
      },
    };
    // Hidden, VDD has no pin to wire; the refusal says how to reach it.
    expect(await refuse([wire])).toContain(
      "X1.VDD is not drawn: show its supply pins",
    );
    const show = (shown: boolean) => ({
      kind: "set-instance-display",
      instanceIds: [instance("X1").id],
      showSupplyPins: shown,
    });
    // What the Supply pins switch in Properties commits for the same choice.
    const gui = new EditorDocumentController(
      structuredClone(controller.project),
    );
    const part = gui.document.instances.find(
      (item) => item.reference === "X1",
    )!;
    const value = componentPropertyCodeValue({
      resolver: createProjectSymbolResolver(gui.project, builtInSymbols),
      instance: part,
      referenceVisible: true,
      valueVisible: false,
    });
    expect(
      gui.transact(
        planComponentPropertyCodeEdits(gui.document, part, {
          placement: null,
          appearance: { ...value.appearance, supplyPins: true },
        }),
      ).ok,
    ).toBe(true);

    await apply([show(true)]);
    expect(instance("X1").symbolVariantId).toBe("supply-pins");
    expect(controller.document.instances).toEqual(gui.document.instances);
    await apply([wire]);
    expect(netOf(controller.document, instance("X1").id, "VDD")).toBe(
      netOf(controller.document, marker.id, "P"),
    );
    // A wired supply stays drawn until its wire is removed.
    expect(await refuse([show(false)])).toContain(
      "X1.VDD has a wire; disconnect it before its pin is hidden",
    );
    await apply([place("resistor", "R1", 600)]);
    expect(
      await refuse([
        {
          kind: "set-instance-display",
          instanceIds: [instance("R1").id],
          showSupplyPins: true,
        },
      ]),
    ).toContain("R1 (resistor) has no supply pins to show");
    // A gate shows and wires its own the same way.
    await apply([place("inverter", "X3", 600, 200)]);
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: [instance("X3").id],
        showSupplyPins: true,
      },
    ]);
    await apply([
      { ...wire, from: { kind: "pin", instance: "X3", pin: "VDD" } },
    ]);
    expect(instance("X3").symbolVariantId).toBe("supply-pins");
    expect(netOf(controller.document, instance("X3").id, "VDD")).toBe(
      netOf(controller.document, marker.id, "P"),
    );
    // The action changes the variant alone, as the other display flags do:
    // the old fill stays, where any Apply in Properties retires it.
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: [instance("X2").id],
        showSupplyPins: true,
      },
    ]);
    expect(instance("X2")).toMatchObject({
      symbolVariantId: "supply-pins",
      styleOverride: fill,
    });
  });

  it("names set-terminal-net first and explains clearing a bound sibling supply pin before showSupplyPins (#3004)", async () => {
    const project = createEmptyProject("project-1", "GateSupply");
    const { controller, apply, refuse, instance } = await session(project);
    await apply([
      place("inverter", "X3440", 200, 200),
      place("vdd-port", "VDD", 200, 80),
      place("named-ground", "VSS", 200, 320),
    ]);
    const vddMarker = controller.document.instances.find(
      (item) => item.symbolId === "vdd-port",
    )!;
    const gndMarker = controller.document.instances.find(
      (item) => item.symbolId === "named-ground",
    )!;
    const wireVss = {
      kind: "connect",
      from: { kind: "pin", instance: "X3440", pin: "VSS" },
      to: { kind: "point", x: 200, y: 300 },
    };
    // Before any supply has a Properties Net, either showSupplyPins or set-terminal-net works directly.
    expect(await refuse([wireVss])).toContain(
      "X3440.VSS is not drawn: show its supply pins (Properties, or set-instance-display showSupplyPins), or set its Net (set-terminal-net)",
    );

    // Bind VDD via set-terminal-net, leaving VSS unset.
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", reference: "X3440" },
        pin: "VDD",
        net: {
          kind: "net",
          id: netOf(controller.document, vddMarker.id, "P")!,
        },
      },
    ]);
    const refusal = await refuse([wireVss]);
    expect(refusal).toContain(
      "X3440.VSS is not drawn: set its Net (set-terminal-net); to show its supply pins instead, first clear X3440.VDD to Auto (set-terminal-net net: null), then set-instance-display showSupplyPins",
    );

    // Remedy 1 works in one call without unbinding X3440.VDD.
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", reference: "X3440" },
        pin: "VSS",
        net: {
          kind: "net",
          id: netOf(controller.document, gndMarker.id, "P")!,
        },
      },
    ]);
    expect(netOf(controller.document, instance("X3440").id, "VDD")).toBe(
      netOf(controller.document, vddMarker.id, "P"),
    );
    expect(netOf(controller.document, instance("X3440").id, "VSS")).toBe(
      netOf(controller.document, gndMarker.id, "P"),
    );

    // Remedy 2 (clearing bound supplies to Auto, then showSupplyPins) also works cleanly.
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", reference: "X3440" },
        pin: "VDD",
        net: null,
      },
      {
        kind: "set-terminal-net",
        target: { kind: "instance", reference: "X3440" },
        pin: "VSS",
        net: null,
      },
      {
        kind: "set-instance-display",
        instanceIds: [instance("X3440").id],
        showSupplyPins: true,
      },
      wireVss,
    ]);
    expect(instance("X3440").symbolVariantId).toBe("supply-pins");
  });

  it("shows a fully differential op-amp's VOCM as Properties does, beside its supplies, and wires it (#2443)", async () => {
    const project = createEmptyProject("project-1", "Properties");
    const { controller, apply, refuse, instance } = await session(project);
    await apply([
      place("opamp-differential", "X1", 300),
      place("resistor", "R1", 300, 300),
    ]);
    const wire = {
      kind: "connect",
      from: { kind: "pin", instance: "X1", pin: "VOCM" },
      to: { kind: "pin", instance: "R1", pin: "1" },
    };
    expect(await refuse([wire])).toContain(
      "X1.VOCM is not drawn: show its VOCM pin",
    );
    // What the VOCM pin switch in Properties commits for the same choice.
    const gui = new EditorDocumentController(
      structuredClone(controller.project),
    );
    const part = gui.document.instances.find(
      (item) => item.reference === "X1",
    )!;
    const value = componentPropertyCodeValue({
      resolver: createProjectSymbolResolver(gui.project, builtInSymbols),
      instance: part,
      referenceVisible: true,
      valueVisible: false,
    });
    expect(value.appearance).toMatchObject({
      supplyPins: false,
      vocmPin: false,
    });
    expect(
      gui.transact(
        planComponentPropertyCodeEdits(gui.document, part, {
          placement: null,
          appearance: { ...value.appearance, vocmPin: true },
        }),
      ).ok,
    ).toBe(true);
    const show = { kind: "set-instance-display", instanceIds: [] as string[] };
    await apply([
      { ...show, instanceIds: [instance("X1").id], showVocmPin: true },
    ]);
    expect(instance("X1").symbolVariantId).toBe("vocm-pin");
    expect(controller.document.instances).toEqual(gui.document.instances);
    // Its supplies join it, and VOCM stays drawn.
    await apply([
      { ...show, instanceIds: [instance("X1").id], showSupplyPins: true },
    ]);
    expect(instance("X1").symbolVariantId).toBe("supply-vocm-pins");
    await apply([
      wire,
      ...(
        [
          ["X1", "IN+"],
          ["X1", "IN-"],
          ["X1", "OUT+"],
          ["X1", "OUT-"],
          ["R1", "2"],
        ] as const
      ).map(([part, pin]) => ({
        kind: "disconnect",
        target: { kind: "pin", instance: part, pin },
        noConnect: true,
      })),
    ]);
    const exported = createDesignNetlistExport(controller.project, {
      format: "spice",
    });
    expect(exported.status, JSON.stringify(exported)).toBe("ready");
    if (exported.status !== "ready") return;
    expect(exported.file.text).toMatch(
      /^X1 (?:\S+ ){7}icm_opamp_differential_vocm\b/mu,
    );
    expect(
      await refuse([
        { ...show, instanceIds: [instance("R1").id], showVocmPin: true },
      ]),
    ).toContain("R1 (resistor) has no VOCM pin");
  });

  it("sets a supply a Circuit Component maps to no pin of its artwork (#1833)", async () => {
    // A Gallery LDO's error amplifier: IN+, IN- and OUT on VIP, VIN and VOUT.
    const project = createEmptyProject("project-1", "Properties");
    const ports = ["VDD", "VSS", "VIP", "VIN", "VOUT"];
    project.modelSources = [
      {
        id: "source-ea",
        language: "spice",
        revision: 1,
        entry: "ea.spice",
        dependencies: [],
        files: [
          {
            path: "ea.spice",
            text: `.subckt LDO_TEACH_EA ${ports.join(" ")}\nR1 VIP VOUT 1k\n.ends LDO_TEACH_EA\n`,
          },
        ],
      },
    ];
    project.externalSubcircuitDefinitions.push({
      id: "ea",
      name: "LDO_TEACH_EA",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: ports.map((port) => ({
        id: port,
        name: port,
        direction: "inout" as const,
      })),
      implementation: {
        kind: "source",
        sourceId: "source-ea",
        entry: "LDO_TEACH_EA",
      },
    });
    project.componentDefinitions = [
      {
        symbol: {
          ...structuredClone(
            builtInSymbols.find((symbol) => symbol.id === "opamp")!,
          ),
        },
        circuitBinding: {
          definitionId: "ea",
          terminals: [
            { terminalId: "VDD", supply: "VDD" },
            { terminalId: "VSS", supply: "VSS" },
            { terminalId: "VIP", pinName: "IN+" },
            { terminalId: "VIN", pinName: "IN-" },
            { terminalId: "VOUT", pinName: "OUT" },
          ],
        },
      },
    ];
    project.documents[0]!.instances.push({
      id: "ea-part",
      reference: "X1",
      symbolId: "opamp",
      placement: {
        position: { x: 300, y: 100 },
        rotation: 0,
        mirror: "none",
      },
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "ea" },
        parameters: {},
      },
    });
    const { controller, apply, refuse } = await session(project);
    await apply([
      place("port", "VREG", 100, 0),
      place("port", "VNEG", 100, 300),
    ]);
    const portNet = (name: string) =>
      controller.document.netlist!.terminals.find(
        (terminal) => terminal.name === name,
      )!.netId;
    const target = { kind: "instance", reference: "X1" };
    // Its artwork leaves VDD unmapped, so no switch draws it: only its Net.
    expect(
      await refuse([
        {
          kind: "connect",
          from: { kind: "pin", instance: "X1", pin: "VDD" },
          to: { kind: "pin", instance: "X1", pin: "VIP" },
        },
      ]),
    ).toContain("X1.VDD is not drawn: set its Net (set-terminal-net)");
    // As Properties' VDD and VSS rows choose them.
    await apply([
      {
        kind: "set-block-supply",
        target,
        supply: "VDD",
        net: { kind: "net", id: portNet("VREG") },
      },
      {
        kind: "set-terminal-net",
        target,
        pin: "VSS",
        net: { kind: "net", id: portNet("VNEG") },
      },
    ]);
    expect(netOf(controller.document, "ea-part", "VDD")).toBe(portNet("VREG"));
    // The call carries them; its pins each on a Net of their own.
    const wired = structuredClone(controller.project);
    for (const pinName of ["VIP", "VIN", "VOUT"])
      wired.documents[0]!.nets.push({
        id: `net-${pinName}`,
        terminals: [{ instanceId: "ea-part", pinName }],
      });
    const exported = createDesignNetlistExport(wired, { format: "spice" });
    if (exported.status !== "ready")
      throw new Error(JSON.stringify(exported.diagnostics));
    expect(exported.file.text).toMatch(
      /^X1 VREG VNEG \S+ \S+ \S+ LDO_TEACH_EA$/mu,
    );
    await apply([{ kind: "set-terminal-net", target, pin: "VDD", net: null }]);
    expect(netOf(controller.document, "ea-part", "VDD")).toBeUndefined();
  });
});
