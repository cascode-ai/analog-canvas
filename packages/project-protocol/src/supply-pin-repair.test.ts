import { describe, expect, it } from "vitest";
import { createEmptyProject, type SymbolDefinition } from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  withProjectComponentDefinitions,
} from "@icm/symbols";
import { createDesignNetlistExport } from "@icm/netlist";
import { renderDocumentSvg } from "@icm/render-svg";
import { parseProject, serializeProject } from "./index.js";
import { withoutVocmPin } from "./transforms/vocm-pin.js";

/**
 * Symbols added after #1941 that shipped with supply pins from day one, so no
 * pre-supply-pin snapshot of them ever existed in saved Projects (#2443).
 */
const BORN_WITH_SUPPLY_PINS = new Set([
  "and-gate-3-wide",
  "nand-gate-3-wide",
  "nor-gate-3-wide",
  "or-gate-3-wide",
  "single-to-diff-amplifier",
  "fully-differential-transconductance",
  "fully-differential-transconductance-inputs-swapped",
  "opamp-compensated",
  "opamp-compensated-inputs-swapped",
  "opamp-enable",
  "opamp-enable-inputs-swapped",
  "opamp-bias",
  "opamp-bias-inputs-swapped",
  "differential-video-amplifier",
  "differential-video-amplifier-inputs-swapped",
  "differential-line-driver",
]);

/** Every legacy form that predated supply pins (#1833, #1941). */
const FORMS = builtInSymbols
  .filter(
    (symbol) =>
      symbol.variants.some((variant) => variant.id === "supply-pins") &&
      !BORN_WITH_SUPPLY_PINS.has(symbol.id),
  )
  .map((symbol) => symbol.id);

/** A form as drawn before it had supply pins: no such pins, leads or variants. */
function beforeSupplyPins(symbol: SymbolDefinition): SymbolDefinition {
  const { defaultVariantId: _default, ...rest } = structuredClone(
    withoutVocmPin(symbol),
  );
  for (const primitive of rest.primitives) {
    if ("fillableBody" in primitive) delete primitive.fillableBody;
  }
  return {
    ...rest,
    pins: rest.pins.filter((pin) => !["VDD", "VSS"].includes(pin.name)),
    primitives: rest.primitives.filter(
      (primitive) => !["vdd-lead", "vss-lead"].includes(primitive.part ?? ""),
    ),
    variants: [],
  };
}

/** A drawing saved with such a form: its signal pins wired, its class captured. */
function savedProject(symbol: SymbolDefinition) {
  const project = createEmptyProject("supply-repair", "Supply repair", "dut");
  const document = project.documents[0]!;
  document.instances.push({
    id: "X1",
    reference: "X1",
    symbolId: symbol.id,
    placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
  });
  for (const [index, pin] of symbol.pins.entries()) {
    const name = `N${index}`;
    document.nets.push({
      id: name,
      terminals: [{ instanceId: "X1", pinName: pin.name }],
    });
    document.connectivityEvidence.push({
      id: `hint-${name}`,
      kind: "net-name-hint",
      netId: name,
      sourceName: name,
      origin: "spice-import",
    });
  }
  const captured = withProjectComponentDefinitions(project);
  const definition = captured.componentDefinitions!.find(
    (candidate) => candidate.symbol.id === symbol.id,
  )!;
  definition.symbol = structuredClone(symbol);
  // Saved before VOCM (#2443), its interface had no VOCM port either.
  if (definition.subcircuit && !symbol.pins.some((pin) => pin.name === "VOCM"))
    definition.subcircuit = {
      ...definition.subcircuit,
      ports: definition.subcircuit.ports.filter((port) => port.name !== "VOCM"),
    };
  return captured;
}

const builtIn = (id: string) =>
  builtInSymbols.find((symbol) => symbol.id === id)!;
const capturedSymbol = (project: ReturnType<typeof parseProject>, id: string) =>
  project.componentDefinitions!.find(
    (definition) => definition.symbol.id === id,
  )!.symbol;

describe("recognized supply pin snapshot repair (#1833, #1941)", () => {
  it("covers every block that takes both supplies", () => {
    expect(FORMS).toEqual(
      expect.arrayContaining([
        "inverter",
        "xnor-gate-4",
        "opamp-differential-wide-crossed-lettered-inputs-swapped",
        "comparator-differential-unmarked-inputs-swapped",
        "transconductance",
        "d-flip-flop-reset",
        "adc",
        "dac",
      ]),
    );
  });

  it.each(FORMS)(
    "gives a saved %s its supply pins, hidden, and keeps the drawing as it was",
    (id) => {
      const old = beforeSupplyPins(builtIn(id));
      const original = savedProject(old);
      const raw = JSON.stringify(original);
      const loaded = parseProject(raw);
      expect(capturedSymbol(loaded, id)).toEqual(builtIn(id));
      // The drawing, its wiring and its netlist are what they were.
      expect(loaded.documents).toEqual(original.documents);
      expect(createDesignNetlistExport(loaded)).toEqual(
        createDesignNetlistExport(original),
      );
      expect(
        renderDocumentSvg(
          loaded.documents[0]!,
          createProjectSymbolResolver(loaded, []),
        ),
      ).toBe(
        renderDocumentSvg(
          original.documents[0]!,
          createProjectSymbolResolver(original, []),
        ),
      );
      // Its supply pins can now be shown; a fully differential op-amp's
      // VOCM stays hidden with them (#2443).
      expect(
        createProjectSymbolResolver(loaded, []).resolve(id, "supply-pins")
          ?.variant?.hiddenPinNames,
      ).toEqual(id.startsWith("opamp-differential") ? ["VOCM"] : []);
      expect(JSON.stringify(original)).toBe(raw);
      const saved = serializeProject(loaded);
      expect(serializeProject(parseProject(saved))).toBe(saved);
    },
  );

  it("leaves a current op-amp, a customized one and one without both supplies", () => {
    const current = savedProject(builtIn("opamp"));
    expect(
      parseProject(serializeProject(current)).componentDefinitions,
    ).toEqual(current.componentDefinitions);

    const custom = savedProject(beforeSupplyPins(builtIn("opamp")));
    custom.componentDefinitions![0]!.symbol.name = "My own amplifier drawing";
    expect(parseProject(JSON.stringify(custom)).componentDefinitions).toEqual(
      custom.componentDefinitions,
    );

    // An author's interface that takes no VSS has no VSS pin to draw.
    const unipolar = savedProject(beforeSupplyPins(builtIn("opamp")));
    const ports = unipolar.componentDefinitions![0]!.subcircuit!.ports;
    unipolar.componentDefinitions![0]!.subcircuit!.ports = ports.filter(
      (port) => !("supply" in port) || port.supply !== "VSS",
    );
    expect(parseProject(JSON.stringify(unipolar)).componentDefinitions).toEqual(
      unipolar.componentDefinitions,
    );

    // A Circuit Component's artwork maps every pin to its native source.
    const component = savedProject(beforeSupplyPins(builtIn("opamp")));
    component.externalSubcircuitDefinitions.push({
      id: "ea",
      name: "EA",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: ["VDD", "VSS", "VIP", "VIN", "VOUT"].map((name) => ({
        id: `ea-${name}`,
        name,
        direction: "passive" as const,
      })),
    });
    const { subcircuit: _subcircuit, ...artwork } =
      component.componentDefinitions![0]!;
    component.componentDefinitions![0] = {
      ...artwork,
      circuitBinding: {
        definitionId: "ea",
        terminals: [
          { terminalId: "ea-VDD", supply: "VDD" },
          { terminalId: "ea-VSS", supply: "VSS" },
          { terminalId: "ea-VIP", pinName: "IN+" },
          { terminalId: "ea-VIN", pinName: "IN-" },
          { terminalId: "ea-VOUT", pinName: "OUT" },
        ],
      },
    };
    component.documents[0]!.instances[0]!.netlist = {
      binding: { kind: "external-subcircuit", definitionId: "ea" },
      parameters: {},
    };
    expect(
      parseProject(JSON.stringify(component)).componentDefinitions,
    ).toEqual(component.componentDefinitions);
  });
});
