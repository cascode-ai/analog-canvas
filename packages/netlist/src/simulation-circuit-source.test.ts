import {
  createEmptyDocument,
  createEmptyProject,
  LegacyProjectSimulationSetupSchema,
  type CircuitProject,
} from "@icm/model";
import { describe, expect, it } from "vitest";
import { CircuitProjectSchema } from "@icm/model";
import {
  currentFiveTransistorOtaCircuitSource,
  legacyFiveTransistorOta as ota,
} from "../../../apps/editor/src/examples/five-transistor-ota.test-support.js";
import { analyzeDesignNetlist } from "./extract.js";
const legacySetups = () =>
  ota.simulationSetups.map((s) => LegacyProjectSimulationSetupSchema.parse(s));
import {
  generateCircuitSource,
  planCircuitSourceEdit,
  type GeneratedCircuitSource,
} from "./simulation-circuit-source.js";

function fixture() {
  const project = CircuitProjectSchema.parse(
    currentFiveTransistorOtaCircuitSource(),
  );
  const folder = legacySetups().find((s) => s.input.kind === "structured")!;
  if (folder.input.kind !== "structured") throw Error("expected Canvas folder");
  const result = generateCircuitSource(project, {
    id: "b",
    path: "circuit.spice",
    documentId: folder.input.rootDocumentId,
    emission: "top-level",
  });
  if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
  return { project, source: result.source };
}
function replace(
  source: GeneratedCircuitSource,
  edits: { index: number; text: string }[],
) {
  let text = source.text;
  for (const edit of [...edits].sort((a, b) => b.index - a.index)) {
    const span = source.parameters[edit.index]!;
    text =
      text.slice(0, span.startOffset) + edit.text + text.slice(span.endOffset);
  }
  return text;
}
describe("Circuit parameter source projection", () => {
  it("prints and edits ngspice source parameters without passing through the native grammar", () => {
    const { project, source } = fixture();
    const generated = generateCircuitSource(
      project,
      source.binding,
      undefined,
      "ngspice",
    );
    expect(generated.ok).toBe(true);
    if (!generated.ok) return;
    const body = generated.source.sourceBodies!.find(
      (p) => p.instanceId === "VDD",
    )!;
    const plan = planCircuitSourceEdit(
      generated.source,
      generated.source.text.slice(0, body.startOffset) +
        " DC 1.8 AC 1 90" +
        generated.source.text.slice(body.endOffset),
    );
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(plan.ok && plan.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ parameter: "acMagnitude", value: "1" }),
        expect.objectContaining({ parameter: "acPhase", value: "90" }),
      ]),
    );
    expect(generated.source.text).not.toContain('type="dc"');
  });
  it("adds, changes and removes AC/phase and waveforms while keeping source nodes locked", () => {
    const { project, source } = fixture();
    const body = source.sourceBodies!.find(
      (body) => body.instanceId === "VDD",
    )!;
    const edit = (suffix: string) =>
      planCircuitSourceEdit(
        source,
        source.text.slice(0, body.startOffset) +
          suffix +
          source.text.slice(body.endOffset),
      );
    const plan = edit(" DC {BIAS} AC 1 -90 SIN(0 1 1k)");
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ parameter: "acMagnitude", value: "1" }),
        expect.objectContaining({ parameter: "acPhase", value: "-90" }),
        expect.objectContaining({ parameter: "waveform", value: "sin" }),
      ]),
    );
    const instance = project.documents
      .find((d) => d.id === body.documentId)!
      .instances.find((i) => i.id === body.instanceId)!;
    plan.changes.forEach((change) => {
      instance.netlist!.parameters[change.parameter] = change.value;
    });
    const regenerated = generateCircuitSource(project, source.binding);
    expect(regenerated.ok).toBe(true);
    if (!regenerated.ok) return;
    expect(regenerated.source.text).toContain("DC {BIAS} AC 1 -90 SIN(0 1 1k");
    const nextBody = regenerated.source.sourceBodies!.find(
      (b) => b.instanceId === "VDD",
    )!;
    const removed = planCircuitSourceEdit(
      regenerated.source,
      regenerated.source.text.slice(0, nextBody.startOffset) +
        " DC 1.8" +
        regenerated.source.text.slice(nextBody.endOffset),
    );
    expect(removed).toMatchObject({
      ok: true,
      changes: expect.arrayContaining([
        expect.objectContaining({ parameter: "acMagnitude", unset: true }),
        expect.objectContaining({ parameter: "acPhase", unset: true }),
        expect.objectContaining({ parameter: "waveform", value: "dc" }),
      ]),
    });
    expect(
      planCircuitSourceEdit(
        source,
        source.text.replace("VDD vdd 0", "VDD changed 0"),
      ),
    ).toMatchObject({ ok: false, code: "SIMULATION_CIRCUIT_STRUCTURE_LOCKED" });
    expect(edit(" DC 1.8 AC")).toMatchObject({
      ok: false,
      code: "SIMULATION_PARAMETER_INVALID",
    });
  });
  it("prints an unresolved model slot without crashing or assigning a model", () => {
    const { project, source } = fixture();
    const width = source.parameters.find((p) => p.parameter === "w")!;
    const instance = project.documents
      .find((d) => d.id === width.documentId)!
      .instances.find((i) => i.id === width.instanceId)!;
    instance.netlist = { parameters: {} };
    const before = JSON.stringify(project);
    const result = generateCircuitSource(project, source.binding);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source.text).toContain("<model>");
    expect(result.warnings.some((d) => d.severity === "error")).toBe(true);
    expect(planCircuitSourceEdit(result.source, result.source.text)).toEqual({
      ok: true,
      changes: [],
    });
    expect(
      planCircuitSourceEdit(
        result.source,
        result.source.text.replace("<model>", "invented_model"),
      ),
    ).toMatchObject({ ok: false, code: "SIMULATION_CIRCUIT_STRUCTURE_LOCKED" });
    expect(
      analyzeDesignNetlist(project, {
        rootDocumentId: source.binding.documentId,
      }).ir,
    ).toBeNull();
    expect(JSON.stringify(project)).toBe(before);
  });
  it("keeps incomplete circuits editable without inventing defaults or relaxing export", () => {
    const { project, source } = fixture();
    const width = source.parameters.find((p) => p.parameter === "w")!;
    const instance = project.documents
      .find((d) => d.id === width.documentId)!
      .instances.find((i) => i.id === width.instanceId)!;
    delete instance.netlist!.parameters.w;
    delete instance.netlist!.parameters.l;
    const result = generateCircuitSource(project, source.binding);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const index = result.source.parameters.findIndex(
      (p) => p.instanceId === width.instanceId && p.parameter === "w",
    );
    expect(index).toBe(-1);
    expect(planCircuitSourceEdit(result.source, result.source.text)).toEqual({
      ok: true,
      changes: [],
    });
    expect(instance.netlist!.parameters.w).toBeUndefined();
    const capacitance = source.parameters.find((p) => p.parameter === "value")!;
    const capacitor = project.documents
      .find((d) => d.id === capacitance.documentId)!
      .instances.find((i) => i.id === capacitance.instanceId)!;
    delete capacitor.netlist!.parameters.value;
    const incomplete = generateCircuitSource(project, source.binding);
    expect(incomplete.ok).toBe(true);
    if (!incomplete.ok) return;
    const missing = incomplete.source.parameters.findIndex(
      (p) => p.instanceId === capacitance.instanceId && p.parameter === "value",
    );
    expect(incomplete.source.parameters[missing]!.rawValue).toBe("<value>");
    expect(
      planCircuitSourceEdit(
        incomplete.source,
        replace(incomplete.source, [{ index: missing, text: "2p" }]),
      ),
    ).toMatchObject({
      ok: true,
      changes: [
        { instanceId: capacitance.instanceId, parameter: "value", value: "2p" },
      ],
    });
    expect(
      analyzeDesignNetlist(project, {
        rootDocumentId: source.binding.documentId,
      }).ir,
    ).toBeNull();
  });
  it("maps all printed instance cards, including a parameterless DUT call, to Canvas identities", () => {
    const { source } = fixture();
    const dut = source.instances.find((card) => card.instanceId === "XDUT");
    expect(source.text.slice(dut!.startOffset, dut!.endOffset)).toMatch(
      /^XDUT\s/i,
    );
    for (const parameter of source.parameters) {
      expect(
        source.instances.some(
          (card) =>
            card.documentId === parameter.documentId &&
            card.instanceId === parameter.instanceId &&
            card.startOffset <= parameter.startOffset &&
            card.endOffset >= parameter.endOffset,
        ),
      ).toBe(true);
    }
  });
  it("locates persisted numeric parameters and maps reviewed micrometres back to canonical SI", () => {
    const { project, source } = fixture();
    expect(planCircuitSourceEdit(source, source.text)).toEqual({
      ok: true,
      changes: [],
    });
    const index = source.parameters.findIndex(
      (p) => p.parameter === "w" && p.conversion === "sky130-micrometres",
    );
    expect(index).toBeGreaterThanOrEqual(0);
    const plan = planCircuitSourceEdit(
      source,
      replace(source, [{ index, text: "25" }]),
    );
    expect(plan).toMatchObject({
      ok: true,
      changes: [
        {
          documentId: source.parameters[index]!.documentId,
          instanceId: source.parameters[index]!.instanceId,
          parameter: "w",
          value: "25u",
        },
      ],
    });
    expect(project).toEqual(
      CircuitProjectSchema.parse(currentFiveTransistorOtaCircuitSource()),
    );
    for (const span of source.parameters)
      expect(source.text.slice(span.startOffset, span.endOffset)).toBe(
        span.rawValue,
      );
  });
  it("rejects a mixed parameter and topology paste atomically", () => {
    const { source } = fixture();
    const index = source.parameters.findIndex((p) => p.parameter === "w");
    const changed = replace(source, [{ index, text: "25" }]).replace(
      "subckt",
      "subckt changed",
    );
    expect(planCircuitSourceEdit(source, changed)).toMatchObject({
      ok: false,
      code: "SIMULATION_CIRCUIT_STRUCTURE_LOCKED",
    });
    expect(
      planCircuitSourceEdit(source, replace(source, [{ index, text: "-1" }])),
    ).toMatchObject({ ok: false, code: "SIMULATION_PARAMETER_INVALID" });
    expect(
      planCircuitSourceEdit(source, replace(source, [{ index, text: "{W+}" }])),
    ).toMatchObject({ ok: false, code: "SIMULATION_PARAMETER_INVALID" });
    expect(
      planCircuitSourceEdit(source, replace(source, [{ index, text: "25u" }])),
    ).toMatchObject({ ok: false, code: "SIMULATION_PARAMETER_INVALID" });
    expect(
      planCircuitSourceEdit(
        source,
        replace(source, [{ index, text: "bad-value" }]) + "Rnew n1 0 1k\n",
      ),
    ).toMatchObject({ ok: false, code: "SIMULATION_CIRCUIT_STRUCTURE_LOCKED" });
  });
  it("accepts multiple numeric edits with shifting text offsets in one plan", () => {
    const { source } = fixture();
    const widths = source.parameters
      .flatMap((p, index) =>
        p.parameter === "w" ? [{ index, text: "123.5" }] : [],
      )
      .slice(0, 2);
    const plan = planCircuitSourceEdit(source, replace(source, widths));
    expect(plan.ok && plan.changes.length).toBe(2);
  });
  it("round-trips SPICE parameter references through Canvas and reviewed PDK units", () => {
    const { project, source } = fixture();
    const index = source.parameters.findIndex((p) => p.parameter === "w");
    const edited = replace(source, [{ index, text: "{WIDTH * 2}" }]);
    const plan = planCircuitSourceEdit(source, edited);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.changes[0]!.value).toBe("{(WIDTH * 2) * 1u}");
    for (const change of plan.changes)
      project.documents
        .find((d) => d.id === change.documentId)!
        .instances.find((i) => i.id === change.instanceId)!.netlist!.parameters[
        change.parameter
      ] = change.value;
    const regenerated = generateCircuitSource(project, source.binding);
    expect(regenerated.ok).toBe(true);
    if (!regenerated.ok) return;
    expect(regenerated.source.text).toBe(edited);
    expect(
      planCircuitSourceEdit(regenerated.source, regenerated.source.text),
    ).toEqual({
      ok: true,
      changes: [],
    });
    const exported = analyzeDesignNetlist(project, {
      rootDocumentId: source.binding.documentId,
    });
    expect(exported.ir).not.toBeNull();
  });
  it.each(["{W;quit}", "{W}\nRnew out 0 1"])(
    "does not let an expression escape its Circuit slot: %s",
    (text) => {
      const { source } = fixture();
      const index = source.parameters.findIndex((p) => p.parameter === "w");
      expect(
        planCircuitSourceEdit(source, replace(source, [{ index, text }])).ok,
      ).toBe(false);
    },
  );
});

describe("a Cell whose source senses a pin's current", () => {
  // F1 and H1 sense the current into R1's pin 1. Extraction measures it with
  // a derived 0 V source that no Canvas Instance draws; the projection once
  // looked that card up on the Canvas and crashed Simulate (#1258).
  function sensedProject(): CircuitProject {
    const project = createEmptyProject("sensed", "Sensed", "top");
    const top = project.documents[0]!;
    const amp = createEmptyDocument("amp", "Amp");
    amp.netlist = {
      name: "amp",
      formalParameters: [],
      terminals: [
        {
          id: "t-in",
          name: "IN",
          netId: "in",
          direction: "input",
          interfaceInstanceIds: ["pin-in"],
        },
        {
          id: "t-gnd",
          name: "GND",
          netId: "gnd",
          direction: "passive",
          interfaceInstanceIds: ["pin-gnd"],
        },
      ],
    };
    const sense = (direction: "into" | "out") => ({
      kind: "terminal-current" as const,
      instanceId: "R1",
      pinName: "1",
      direction,
    });
    const part = (
      id: string,
      symbolId: string,
      parameters: Record<string, string>,
      control?: ReturnType<typeof sense>,
    ) => ({
      id,
      reference: id,
      symbolId,
      placement: null,
      netlist: { parameters, ...(control ? { control } : {}) },
    });
    amp.instances.push(
      { id: "pin-in", symbolId: "port", placement: null },
      { id: "pin-gnd", symbolId: "port", placement: null },
      part("V1", "voltage-source", { dc: "0", acMagnitude: "1" }),
      part("R1", "resistor", { value: "5k" }),
      part("F1", "cccs", { gain: "2" }, sense("into")),
      part("H1", "ccvs", { rm: "3k" }, sense("out")),
      part("RF", "resistor", { value: "1k" }),
      part("RH", "resistor", { value: "1k" }),
    );
    const pin = (instanceId: string, pinName: string) => ({
      instanceId,
      pinName,
    });
    amp.nets.push(
      {
        id: "in",
        terminals: [pin("pin-in", "P"), pin("V1", "+"), pin("R1", "1")],
      },
      {
        id: "gnd",
        terminals: [
          pin("pin-gnd", "P"),
          pin("V1", "-"),
          pin("R1", "2"),
          pin("F1", "-"),
          pin("H1", "-"),
          pin("RF", "2"),
          pin("RH", "2"),
        ],
      },
      { id: "f-out", terminals: [pin("F1", "+"), pin("RF", "1")] },
      { id: "h-out", terminals: [pin("H1", "+"), pin("RH", "1")] },
    );
    top.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: "amp-symbol",
      placement: null,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "amp" },
        parameters: {},
      },
    });
    top.nets.push(
      { id: "top-in", terminals: [pin("X1", "IN")] },
      { id: "top-gnd", terminals: [pin("X1", "GND")] },
    );
    project.documents.push(amp);
    return project;
  }

  it.each(["amp", "top"] as const)(
    "previews the ngspice source of %s, with only the drawn source editable",
    (documentId) => {
      const result = generateCircuitSource(
        sensedProject(),
        {
          id: "c",
          path: "circuit.spice",
          documentId,
          emission: "top-level",
        },
        undefined,
        "ngspice",
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.source.text).toContain("F1");
      expect(result.source.text).toContain("H1");
      expect(
        result.source.sourceBodies?.map((body) => body.instanceId),
      ).toEqual(["V1"]);
    },
  );
});
