import { isDeepStrictEqual } from "node:util";
import { multiInputGateInputs } from "./derived-logic-gate.mjs";
import {
  supplyPinsOf,
  withSupplyPins,
  withoutSupplyPins,
} from "./supply-pins.mjs";

/** Extend the reviewed two-input AND outline without claiming new PDF evidence. */
export function deriveMultiInputAndGate(source, inputCount, wide = false) {
  if (source?.symbol?.id !== "and-gate" || ![3, 4].includes(inputCount)) {
    throw new Error("Multi-input AND requires the reviewed two-input source");
  }
  // Its supplies stay where the two-input gate draws them, after its own art.
  const base = withoutSupplyPins(source.symbol);
  const body = base.primitives.find((primitive) => primitive.kind === "path");
  if (!body || !body.bounds) throw new Error("AND body path is missing");
  const lead = base.primitives.find((primitive) => primitive.kind === "line");
  const output = base.primitives.at(-1);
  if (!lead || !output || output.kind !== "line") {
    throw new Error("AND pin leads are missing");
  }
  const { pins, leads } = multiInputGateInputs(
    base.pins[0],
    lead,
    inputCount,
    () => -20,
    wide,
  );
  pins.push(structuredClone(base.pins.at(-1)));
  const primitives = [...leads, structuredClone(body), structuredClone(output)];
  const symbol = withSupplyPins(
    {
      ...structuredClone(base),
      id: `and-gate-${inputCount}${wide ? "-wide" : ""}`,
      name: `AND Gate (${inputCount} inputs${wide ? ", wide spacing" : ""})`,
      pins,
      primitives,
    },
    supplyPinsOf(source.symbol),
  );
  if (isDeepStrictEqual(symbol, base))
    throw new Error("AND derivation did not change geometry");
  return symbol;
}
