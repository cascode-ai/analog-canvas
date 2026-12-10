import {
  supplyPinsOf,
  withSupplyPins,
  withoutSupplyPins,
} from "./supply-pins.mjs";

const curvedGateIds = new Set(["or-gate", "nor-gate", "xor-gate", "xnor-gate"]);
const supportedGateIds = new Set(["nand-gate", ...curvedGateIds]);

function cubicPoint(from, controlA, controlB, to, t) {
  const inverse = 1 - t;
  return {
    x:
      inverse ** 3 * from.x +
      3 * inverse ** 2 * t * controlA.x +
      3 * inverse * t ** 2 * controlB.x +
      t ** 3 * to.x,
    y:
      inverse ** 3 * from.y +
      3 * inverse ** 2 * t * controlA.y +
      3 * inverse * t ** 2 * controlB.y +
      t ** 3 * to.y,
  };
}

/** Read the reviewed M/C contours; no reconstructed curve replaces the source. */
function cubicSegments(path) {
  const tokens = path.match(/[MC]|-?\d+(?:\.\d+)?/g) ?? [];
  const segments = [];
  let cursor = { x: 0, y: 0 };
  for (let index = 0; index < tokens.length;) {
    const command = tokens[index++];
    if (command === "M") {
      cursor = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      continue;
    }
    if (command !== "C")
      throw new Error(`Unsupported logic contour: ${command}`);
    while (
      index < tokens.length &&
      tokens[index] !== "M" &&
      tokens[index] !== "C"
    ) {
      const controlA = {
        x: Number(tokens[index++]),
        y: Number(tokens[index++]),
      };
      const controlB = {
        x: Number(tokens[index++]),
        y: Number(tokens[index++]),
      };
      const to = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      segments.push({ from: cursor, controlA, controlB, to });
      cursor = to;
    }
  }
  return segments;
}

function rearContourX(path, y) {
  const intersections = [];
  for (const segment of cubicSegments(path)) {
    let previous = segment.from;
    for (let step = 1; step <= 256; step++) {
      const current = cubicPoint(
        segment.from,
        segment.controlA,
        segment.controlB,
        segment.to,
        step / 256,
      );
      if (
        (previous.y <= y && y <= current.y) ||
        (current.y <= y && y <= previous.y)
      ) {
        if (current.y !== previous.y) {
          const fraction = (y - previous.y) / (current.y - previous.y);
          intersections.push(previous.x + fraction * (current.x - previous.x));
        }
      }
      previous = current;
    }
  }
  if (intersections.length === 0)
    throw new Error(`Logic rear contour does not cross y=${y}`);
  return Math.min(...intersections);
}

/** Spread the three outer contacts while keeping their joins to the reviewed body. */
export function multiInputGateInputs(
  basePin,
  lead,
  count,
  bodyX,
  wide = false,
) {
  const bodyRows = count === 3 ? [-10, 0, 10] : [-12, -4, 4, 12];
  const pins = bodyRows.map((y, index) => ({
    ...structuredClone(basePin),
    name: "ABCD"[index],
    at: wide ? { x: -40, y: y * 2 } : { x: -30, y },
  }));
  const leads = pins.flatMap(({ at }, index) => {
    const y = bodyRows[index];
    const body = { x: bodyX(y), y };
    const points =
      at.y === y ? [at, body] : [at, { x: -30, y: at.y }, { x: -30, y }, body];
    return points.slice(1).map((to, i) => ({
      ...structuredClone(lead),
      from: points[i],
      to,
    }));
  });
  return { pins, leads };
}

/** Fixed-body house arities, generated from each reviewed two-input Symbol. */
export function deriveMultiInputLogicGate(source, inputCount, wide = false) {
  // Its supplies stay where the two-input gate draws them, after its own art.
  const base = source?.symbol && withoutSupplyPins(source.symbol);
  if (!supportedGateIds.has(base?.id) || ![3, 4].includes(inputCount))
    throw new Error(
      "Expected a supported two-input logic gate and 3 or 4 inputs",
    );
  const [topLead, bottomLead, ...body] = base.primitives;
  if (topLead?.kind !== "line" || bottomLead?.kind !== "line")
    throw new Error(`${base.id}: expected two input lead lines`);
  const curve = curvedGateIds.has(base.id)
    ? base.primitives[base.id.startsWith("x") ? 3 : 2]
    : null;
  if (curve && curve.kind !== "path")
    throw new Error(`${base.id}: missing rear contour`);
  // A sub-unit overlap avoids a raster seam on the curved body.
  const { pins, leads } = multiInputGateInputs(
    base.pins[0],
    topLead,
    inputCount,
    (y) =>
      curve ? Number((rearContourX(curve.data, y) + 0.25).toFixed(6)) : -20,
    wide,
  );
  pins.push(structuredClone(base.pins.at(-1)));
  return withSupplyPins(
    {
      ...structuredClone(base),
      id: `${base.id}-${inputCount}${wide ? "-wide" : ""}`,
      name: `${base.name} (${inputCount} inputs${wide ? ", wide spacing" : ""})`,
      pins,
      primitives: [...leads, ...structuredClone(body)],
    },
    supplyPinsOf(source.symbol),
  );
}
