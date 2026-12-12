/**
 * The Agents figure (#2749) as geometry, in design units: an agent's network
 * whose last layer lets go one ribbon of lines, each a round number of
 * tokens of one day, that turns half over through MCP and runs on across a
 * circuit Canvas drew, engraving it.
 */
import type { AgentDay } from "./agent-summary";
import { dayCount, shiftUtcDay, windowLabel } from "./utc-days";

export type FlowPoint = readonly [number, number];
export type FlowBox = { x: number; y: number; w: number; h: number };
export type FlowText = {
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
};

export const smoothStep = (value: number) => {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
};

/** A number in [0, 1) that stays the same for the same arguments. */
export function hashed(...values: number[]): number {
  let h = 0x9e3779b9;
  for (const value of values) {
    h = Math.imul(h ^ value, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return (h >>> 0) / 4294967296;
}

/** About how many lines the ribbon draws, give or take 15% (`lineUnit`). */
export const RIBBON_LINES = 120;
/** The round units a line may stand for, × 10ⁿ tokens. */
const LINE_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] as const;

/**
 * The round unit whose line count comes closest to `target`. The steps are at
 * most 4/3 apart, so as the totals grow the ribbon keeps its density; with
 * 1, 2 and 5 alone it fell from 125 lines to 52 overnight.
 */
export function lineUnit(total: number, target: number): number {
  if (total <= target * 1.5) return 1;
  const power = 10 ** Math.floor(Math.log10(total / target));
  const miss = (unit: number) => Math.abs(Math.log(total / unit / target));
  return LINE_STEPS.map((step) => step * power).reduce((best, unit) =>
    miss(unit) < miss(best) ? unit : best,
  );
}

/** Nodes in the network's last layer, each a stretch of days. */
export const RIBBON_NODES = 7;
/**
 * The days a node may stand for. The nodes take the fewest that hold every
 * day since the first, so the figure covers them all up to 7 × 14 = 98.
 */
const RIBBON_STEPS = [1, 2, 7, 14] as const;

/** A day of a node, with its tokens if they were counted. */
export type RibbonDay = {
  /** Its index among the summary's days. */
  day: number;
  date: string;
  /** Whether its tokens were counted: not before the first tool call. */
  counted: boolean;
  tokensIn: number;
  tokensOut: number;
};

/** A node of the network's last layer: the days from `from` to `to`. */
export type RibbonSpan = {
  from: string;
  to: string;
  /** Those of its days that have come, oldest first. */
  days: RibbonDay[];
  /** Whether any of them had its tokens counted. */
  counted: boolean;
  tokensIn: number;
  tokensOut: number;
};

/** The figure's nodes, the days each stands for, and whether days left. */
export type RibbonSpans = {
  spans: RibbonSpan[];
  step: number;
  rolled: boolean;
};

/** What the figure reads out: a node's days or one day, by summary index. */
export type RibbonPick = { first: number; last: number };

/**
 * Every day since the first, in seven nodes of `step` days each, the fewest
 * of `RIBBON_STEPS` that hold them. Past 98 days the nodes are fortnights and
 * the oldest leaves the figure as a new one starts (`rolled`); the band's
 * totals keep counting it.
 */
export function ribbonSpans(
  days: readonly AgentDay[],
  toolsFrom: number,
  since: string | undefined,
  today: string | undefined,
): RibbonSpans {
  const first = since ?? days[0]?.date;
  if (!first || !today || today < first)
    return { spans: [], step: 1, rolled: false };
  const count = dayCount(first, today);
  const step: number =
    RIBBON_STEPS.find((length) => length * RIBBON_NODES >= count) ?? 14;
  const dropped = Math.max(0, Math.ceil((count - step * RIBBON_NODES) / step));
  const start = shiftUtcDay(first, dropped * step);
  const index = new Map(days.map((entry, at) => [entry.date, at]));
  const spans = Array.from({ length: RIBBON_NODES }, (_, node): RibbonSpan => {
    const from = shiftUtcDay(start, node * step);
    const own: RibbonDay[] = [];
    for (let offset = 0; offset < step; offset += 1) {
      const date = shiftUtcDay(from, offset);
      const at = date > today ? undefined : index.get(date);
      if (at === undefined) continue;
      const counted = at >= toolsFrom;
      const traffic = counted ? days[at]?.traffic : undefined;
      own.push({
        day: at,
        date,
        counted,
        tokensIn: traffic?.toolTextInputTokens ?? 0,
        tokensOut: traffic?.toolTextOutputTokens ?? 0,
      });
    }
    return {
      from,
      to: shiftUtcDay(from, step - 1),
      days: own,
      counted: own.some((entry) => entry.counted),
      tokensIn: own.reduce((sum, entry) => sum + entry.tokensIn, 0),
      tokensOut: own.reduce((sum, entry) => sum + entry.tokensOut, 0),
    };
  });
  return { spans, step, rolled: dropped > 0 };
}

/** How many lines a node lets go, of each flow. */
export type RibbonSheaf = { in: number; out: number };

/**
 * The day each line carries, in the layout's order: node by node, its
 * in-lines then its out-lines. A node's tokens of either flow run in date
 * order, and a line carries the day at its middle.
 */
export function lineDays(
  spans: readonly RibbonSpan[],
  sheaves: readonly RibbonSheaf[],
): number[] {
  const owners: number[] = [];
  spans.forEach((span, node) => {
    for (const flow of ["in", "out"] as const) {
      const lines = sheaves[node]?.[flow] ?? 0;
      const of = (entry: RibbonDay) =>
        flow === "in" ? entry.tokensIn : entry.tokensOut;
      const total = span.days.reduce((sum, entry) => sum + of(entry), 0);
      let at = 0;
      let before = 0;
      for (let line = 0; line < lines; line += 1) {
        const middle = ((line + 0.5) * total) / lines;
        while (
          at < span.days.length - 1 &&
          before + of(span.days[at]!) <= middle
        ) {
          before += of(span.days[at]!);
          at += 1;
        }
        owners.push(span.days[at]?.day ?? -1);
      }
    }
  });
  return owners;
}

/** A run of days as the figure writes it: "Dec 21 – 27", "Dec 12 so far". */
export function pickLabel(
  days: readonly { date: string }[],
  today: string | undefined,
): string {
  const first = days[0];
  const last = days.at(-1);
  if (!first || !last) return "";
  const label = windowLabel(first.date, last.date);
  return last.date === today ? `${label} so far` : label;
}

/**
 * Half a reading's width: its stroke, the gap and "← 26.3M out" in 11px
 * Google Sans Code, whose characters advance 0.6em.
 */
const READING_HALF = (14 + 6 + 11 * 6.6) / 2;

/**
 * The figure along its flow (u) and across it (v). The network's layers sit
 * at `layers`, each `spread` across. The lines leave the last layer's nodes
 * and lie side by side in a ribbon `open` wide that turns half over about
 * the flow: edge-on at `waist`, under MCP, where it is `narrow`, and face-on
 * again at `end`, `wide` across; from there the lines run on flat across the
 * circuit, which fills `drawing` (x, y). The turn leaves the waist at `pace`
 * of an even turn over its reach, so below 1 the ribbon lingers edge-on and
 * the lines pass MCP as one neck, and it comes face-on with no turn left;
 * `skew` leans the ribbon's depth along the flow so its turned edge shows.
 * The lines lie by day until the waist and by flow past it. They change
 * places at the waist itself, where the ribbon is edge-on and every line
 * crosses its middle on one short segment, so none crosses the ribbon's face
 * and leaves gaps behind it. Wide, the network
 * is about as tall as the sheet and the waist sits midway between the
 * network and the circuit.
 */
type RibbonGeometry = {
  width: number;
  height: number;
  centre: number;
  layers: readonly [number, number, number, number];
  spread: readonly [number, number, number, number];
  neuron: number;
  waist: number;
  end: number;
  open: number;
  narrow: number;
  wide: number;
  pace: number;
  skew: number;
  drawing: FlowBox;
};

const RIBBON_GEOMETRY = {
  wide: {
    width: 840,
    height: 360,
    centre: 180,
    layers: [30, 104, 178, 252],
    spread: [150, 260, 260, 186],
    neuron: 5,
    waist: 418,
    end: 560,
    open: 130,
    narrow: 96,
    wide: 280,
    pace: 1,
    skew: 0.35,
    drawing: { x: 560, y: 50, w: 270, h: 260 },
  },
  upright: {
    width: 340,
    height: 650,
    centre: 170,
    layers: [20, 56, 92, 128],
    spread: [110, 200, 200, 150],
    neuron: 3.8,
    waist: 225,
    end: 350,
    open: 130,
    narrow: 90,
    wide: 280,
    pace: 1,
    skew: 0.35,
    drawing: { x: 40, y: 396, w: 260, h: 234 },
  },
} as const satisfies Record<"wide" | "upright", RibbonGeometry>;

/**
 * A line through the ribbon from its node, with each point's depth from −1
 * (back) to 1, and how much darker it is drawn there as an edge of the
 * ribbon (1, or 1.5 on the edge).
 */
type RibbonLine = {
  flow: "in" | "out";
  node: number;
  points: FlowPoint[];
  depth: number[];
  edge: number[];
};

export type RibbonLayout = {
  upright: boolean;
  width: number;
  height: number;
  neuron: number;
  /** The network's layers of nodes, the last one the stretches of days. */
  neurons: FlowPoint[][];
  lines: RibbonLine[];
  drawing: FlowBox;
  /** Where along the flow the ribbon passes MCP edge-on. */
  waist: number;
  /** What the figure shows: its view box, flush with the network's left. */
  frame: FlowBox;
  /** Where the parts' names stand: wide, all of them; upright, Canvas's. */
  baseline: number;
  inText: FlowText;
  outText: FlowText;
};

/**
 * The network and the ribbon. Each node of the last layer is a stretch of
 * days and lets go their lines, its in-lines on the near side and each flow
 * in date order, which spread into the ribbon side by side, node after
 * node. Through the turn at MCP the lines change places, so past it the
 * in-lines lie together along one edge and the out-lines along the other,
 * each still in date order, and the turn carries the in band across. The
 * ribbon is seen in perspective, so its near edge is drawn darker as it
 * turns.
 */
export function ribbonLayout(
  upright: boolean,
  sheaves: readonly RibbonSheaf[],
): RibbonLayout {
  const g = RIBBON_GEOMETRY[upright ? "upright" : "wide"];
  const at = (u: number, v: number): FlowPoint => (upright ? [v, u] : [u, v]);
  const c = g.centre;
  // Each line's place across the ribbon, by day before the turn and by flow
  // after it.
  const allIn = sheaves.reduce((sum, sheaf) => sum + sheaf.in, 0);
  const places: {
    flow: "in" | "out";
    node: number;
    before: number;
    after: number;
  }[] = [];
  let inSoFar = 0;
  let outSoFar = 0;
  sheaves.forEach((sheaf, node) => {
    for (let k = 0; k < sheaf.in; k += 1) {
      places.push({ flow: "in", node, before: places.length, after: inSoFar });
      inSoFar += 1;
    }
    for (let k = 0; k < sheaf.out; k += 1) {
      places.push({
        flow: "out",
        node,
        before: places.length,
        after: allIn + outSoFar,
      });
      outSoFar += 1;
    }
  });
  const total = places.length;
  const shareOf = (place: number) =>
    total > 1 ? place / (total - 1) - 0.5 : 0;
  const onEdge = (place: number) =>
    place === 0 || place === total - 1 ? 1 : 0;
  const nodeV = (node: number) =>
    c + (node - (RIBBON_NODES - 1) / 2) * (g.spread[3] / (RIBBON_NODES - 1));
  // Where it leaves the network the ribbon spans the days that let go
  // lines, no wider than `open` and no narrower than its waist, so each
  // sheaf falls from its own node; by the waist it is centred again.
  const lending = sheaves.flatMap((sheaf, node) =>
    sheaf.in + sheaf.out > 0 ? [nodeV(node)] : [],
  );
  const first = lending.length > 0 ? Math.min(...lending) : c;
  const last = lending.length > 0 ? Math.max(...lending) : c;
  const open = Math.min(g.open, Math.max(g.narrow, last - first));
  const opening = (first + last) / 2;
  const start = g.layers[3] + g.neuron;
  const twist = (u: number) => {
    const d = u - g.waist;
    const x = Math.min(
      1,
      Math.abs(d) / (d < 0 ? g.waist - start : g.end - g.waist),
    );
    const a = g.pace;
    const turned = a * x + (3 - 2 * a) * x * x + (a - 2) * x * x * x;
    return (Math.PI / 2) * (1 + Math.sign(d) * turned);
  };
  const breadth = (u: number) =>
    u < g.waist
      ? g.narrow +
        (open - g.narrow) * smoothStep((g.waist - u) / (g.waist - start))
      : g.narrow +
        (g.wide - g.narrow) * smoothStep((u - g.waist) / (g.end - g.waist));
  // The ribbon's middle: from the days' to the waist's.
  const centre = (u: number) =>
    u <= g.waist
      ? c + (opening - c) * smoothStep((g.waist - u) / (g.waist - start))
      : c;
  // A node's lines spread into the ribbon over this run.
  const sheaf = 42;
  const camera = 900;
  const lines = places.map(({ flow, node }): RibbonLine => ({
    flow,
    node,
    points: [],
    depth: [],
    edge: [],
  }));
  // Every 2 units along the flow, and twice at the waist: by day, then by
  // flow, along the segment where the ribbon is edge-on.
  const steps = Math.ceil((g.end - start) / 2);
  const samples: { u: number; sorted: boolean }[] = [];
  for (let step = 0; step <= steps; step += 1) {
    const u = start + ((g.end - start) * step) / steps;
    const last = samples.at(-1);
    if (last && !last.sorted && u >= g.waist)
      samples.push({ u: g.waist, sorted: false }, { u: g.waist, sorted: true });
    if (u !== g.waist) samples.push({ u, sorted: u > g.waist });
  }
  for (const { u, sorted } of samples) {
    const theta = twist(u);
    const w = breadth(u);
    const blend = smoothStep((u - start) / sheaf);
    places.forEach(({ node, before, after }, index) => {
      const line = lines[index]!;
      const share = shareOf(sorted ? after : before);
      const toward = share * w * Math.sin(theta);
      const across = (share * w * Math.cos(theta) * camera) / (camera - toward);
      line.points.push(
        at(
          u + toward * g.skew * blend,
          nodeV(node) + (centre(u) + across - nodeV(node)) * blend,
        ),
      );
      line.depth.push(w > 0 ? ((2 * toward) / w) * blend : 0);
      line.edge.push(1 + 0.5 * onEdge(sorted ? after : before));
    });
  }

  const neurons = [4, 7, 7, RIBBON_NODES].map((nodes, layer) =>
    Array.from({ length: nodes }, (_, row) =>
      at(
        g.layers[layer]!,
        c + (row - (nodes - 1) / 2) * (g.spread[layer]! / (nodes - 1)),
      ),
    ),
  );
  // Wide, the parts' names share a baseline under the sheet; upright,
  // Canvas's stands past the sheet's end. The frame leaves no margin
  // beside the network and 8 units over the figure.
  const baseline = upright ? g.height + 16 : c + g.wide / 2 + 20;
  const left = upright ? 0 : g.layers[0] - g.neuron - 0.5;
  const top = upright ? g.layers[0] - g.neuron - 8 : c - g.wide / 2 - 8;
  return {
    upright,
    width: g.width,
    height: g.height,
    neuron: g.neuron,
    neurons,
    lines,
    drawing: g.drawing,
    waist: g.waist,
    frame: { x: left, y: top, w: g.width - left, h: baseline + 6 - top },
    baseline,
    // Upright the readings flank the twist, where the ribbon is narrowest;
    // past it the in-lines run on the far edge, so each sits on its side.
    // Wide they stand over MCP's name, a block centred under the waist.
    inText: upright
      ? { x: c + 42, y: g.waist + 6, anchor: "start" }
      : { x: g.waist - READING_HALF, y: baseline - 38, anchor: "start" },
    outText: upright
      ? { x: c - 30, y: g.waist + 6, anchor: "end" }
      : { x: g.waist - READING_HALF, y: baseline - 20, anchor: "start" },
  };
}

/**
 * The names of the figure's three parts, set alike. Wide they share the
 * baseline under the figure, each centred under its part: the network, the
 * waist and the circuit, which stand evenly apart. Upright they stand on
 * the figure's left edge: beside the network, on the readings' line and
 * past the sheet.
 */
export function ribbonCaptions(
  layout: RibbonLayout,
  circuit: PlacedCircuit,
): { agents: FlowText; bus: FlowText; canvas: FlowText } {
  const { frame, baseline } = layout;
  if (layout.upright) {
    const edge = (y: number): FlowText => ({ x: frame.x, y, anchor: "start" });
    const [first, second] = [layout.neurons[1]![0]!, layout.neurons[2]![0]!];
    return {
      agents: edge((first[1] + second[1]) / 2 + 4),
      bus: edge(layout.outText.y),
      canvas: edge(baseline),
    };
  }
  const xs = layout.neurons.flat().map(([x]) => x);
  const under = (x: number): FlowText => ({ x, y: baseline, anchor: "middle" });
  return {
    agents: under((Math.min(...xs) + Math.max(...xs)) / 2),
    bus: under(layout.waist),
    canvas: under(circuit.box.x + circuit.box.w / 2),
  };
}

/**
 * Canvas's drawing of the figure's circuit as ink, in its own units
 * (`agent-circuit-ink.json`): the box round it (x, y, width, height),
 * straight strokes (x1, y1, x2, y2, half width), filled plates and
 * arrowheads (x, y pairs), dots (x, y, r) and rings (x, y, r, half width).
 */
export type CircuitInk = {
  box: number[];
  strokes: number[][];
  plates: number[][];
  dots: number[][];
  rings: number[][];
};

/** The circuit's ink set into the figure, in figure units. */
type FigureInk = {
  strokes: (readonly [number, number, number, number, number])[];
  plates: FlowPoint[][];
  dots: (readonly [number, number, number])[];
  rings: (readonly [number, number, number, number])[];
};

/** The circuit fitted into the figure's drawing box at its own proportions. */
export type PlacedCircuit = { box: FlowBox; ink: FigureInk };

export function placeCircuit(
  circuit: CircuitInk,
  drawing: FlowBox,
): PlacedCircuit {
  const [bx = 0, by = 0, bw = 1, bh = 1] = circuit.box;
  const fit = Math.min(drawing.w / bw, drawing.h / bh);
  const x = drawing.x + (drawing.w - bw * fit) / 2;
  const y = drawing.y + (drawing.h - bh * fit) / 2;
  const place = (px = 0, py = 0): FlowPoint => [
    x + (px - bx) * fit,
    y + (py - by) * fit,
  ];
  return {
    box: { x, y, w: bw * fit, h: bh * fit },
    ink: {
      strokes: circuit.strokes.map(([x1, y1, x2, y2, half = 0]) => [
        ...place(x1, y1),
        ...place(x2, y2),
        half * fit,
      ]),
      plates: circuit.plates.map((plate) =>
        Array.from({ length: plate.length / 2 }, (_, index) =>
          place(plate[index * 2], plate[index * 2 + 1]),
        ),
      ),
      dots: circuit.dots.map(([px, py, r = 0]) => [...place(px, py), r * fit]),
      rings: circuit.rings.map(([px, py, r = 0, half = 0]) => [
        ...place(px, py),
        r * fit,
        half * fit,
      ]),
    },
  };
}

/**
 * How far a point is from the nearest ink, less than 0 inside it; anything
 * `reach` or more away reads as `reach`. Shapes are binned by `reach`-wide
 * cells, so a point looks only at the shapes near it.
 */
function inkDistance(
  ink: FigureInk,
  reach: number,
): (x: number, y: number) => number {
  type Shape = {
    box: readonly [number, number, number, number];
    distance: (x: number, y: number) => number;
  };
  const segment = (
    x: number,
    y: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const t = Math.max(
      0,
      Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)),
    );
    return Math.hypot(x - x1 - dx * t, y - y1 - dy * t);
  };
  const shapes: Shape[] = [
    ...ink.strokes.map(([x1, y1, x2, y2, half]): Shape => ({
      box: [
        Math.min(x1, x2) - half,
        Math.min(y1, y2) - half,
        Math.max(x1, x2) + half,
        Math.max(y1, y2) + half,
      ],
      distance: (x, y) => segment(x, y, x1, y1, x2, y2) - half,
    })),
    ...ink.plates.map((plate): Shape => {
      const xs = plate.map(([x]) => x);
      const ys = plate.map(([, y]) => y);
      return {
        box: [
          Math.min(...xs),
          Math.min(...ys),
          Math.max(...xs),
          Math.max(...ys),
        ],
        distance: (x, y) => {
          let inside = false;
          let edge = Infinity;
          plate.forEach(([xi, yi], index) => {
            const [xj, yj] = plate[(index + plate.length - 1) % plate.length]!;
            if (
              yi > y !== yj > y &&
              x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
            )
              inside = !inside;
            edge = Math.min(edge, segment(x, y, xi, yi, xj, yj));
          });
          return inside ? -edge : edge;
        },
      };
    }),
    ...ink.dots.map(([cx, cy, r]): Shape => ({
      box: [cx - r, cy - r, cx + r, cy + r],
      distance: (x, y) => Math.hypot(x - cx, y - cy) - r,
    })),
    ...ink.rings.map(([cx, cy, r, half]): Shape => ({
      box: [cx - r - half, cy - r - half, cx + r + half, cy + r + half],
      distance: (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - r) - half,
    })),
  ];
  const key = (gx: number, gy: number) => (gx + 512) * 1024 + gy + 512;
  const cells = new Map<number, Shape[]>();
  for (const shape of shapes) {
    const [x0, y0, x1, y1] = shape.box;
    for (
      let gx = Math.floor((x0 - reach) / reach);
      gx <= Math.floor((x1 + reach) / reach);
      gx += 1
    )
      for (
        let gy = Math.floor((y0 - reach) / reach);
        gy <= Math.floor((y1 + reach) / reach);
        gy += 1
      ) {
        const list = cells.get(key(gx, gy));
        if (list) list.push(shape);
        else cells.set(key(gx, gy), [shape]);
      }
  }
  return (x, y) => {
    let nearest = reach;
    for (const shape of cells.get(
      key(Math.floor(x / reach), Math.floor(y / reach)),
    ) ?? [])
      nearest = Math.min(nearest, shape.distance(x, y));
    return nearest;
  };
}

/**
 * The engraving, in figure units: over the ink a line rises by `lift`,
 * falling off over `ridge`, and swells by up to `swell` either side, over
 * a soft edge `soft` wide. Away from the ink the lines are sampled every
 * `far` units at most, near it every `step`.
 */
const ENGRAVE = {
  lift: 2.2,
  ridge: 5,
  swell: 0.85,
  soft: 1.6,
  step: 0.6,
  far: 6,
};

/** A line's way on from the ribbon's end across the circuit it engraves. */
export type EngravedLine = {
  points: FlowPoint[];
  /** How far the line has come into the drawing, from 0 before it to 1. */
  enter: number[];
  /** Its strength, against its strength where the ribbon ends. */
  fade: number[];
  /** Half its swell, in units. */
  swell: number[];
};

/**
 * The lines run on flat from the ribbon's end across the drawing, and draw
 * it themselves: over its ink each line rises and swells, so the circuit
 * stands out of the sheet in relief. Lines that pass beside the circuit
 * fade once they reach it, and every line fades out past its far side.
 */
export function ribbonEngraving(
  layout: RibbonLayout,
  circuit: PlacedCircuit,
): EngravedLine[] {
  const upright = layout.upright;
  const at = (u: number, v: number): FlowPoint => (upright ? [v, u] : [u, v]);
  const near = upright ? layout.drawing.y : layout.drawing.x;
  const { box } = circuit;
  const [from, to] = upright ? [box.x, box.x + box.w] : [box.y, box.y + box.h];
  const far = upright ? box.y + box.h : box.x + box.w;
  const stop = Math.min(far + 44, (upright ? layout.height : layout.width) - 2);
  const distance = inkDistance(circuit.ink, ENGRAVE.ridge + ENGRAVE.far + 1);
  return layout.lines.map((line) => {
    const last = line.points.at(-1)!;
    const v = upright ? last[0] : last[1];
    const beside = 1 - smoothStep((Math.max(0, from - v, v - to) - 3) / 24);
    const engraved: EngravedLine = {
      points: [],
      enter: [],
      fade: [],
      swell: [],
    };
    let u = upright ? last[1] : last[0];
    let d = distance(...at(u, v));
    while (u < stop) {
      u = Math.min(
        stop,
        u +
          Math.min(ENGRAVE.far, Math.max(ENGRAVE.step, d - ENGRAVE.ridge - 1)),
      );
      d = distance(...at(u, v));
      const enter = smoothStep((u - near + 20) / 50);
      engraved.points.push(
        at(u, v - ENGRAVE.lift * (1 - smoothStep(d / ENGRAVE.ridge))),
      );
      engraved.enter.push(enter);
      engraved.fade.push(
        (1 - enter * (1 - 0.8 * beside)) * (1 - smoothStep((u - far) / 40)),
      );
      engraved.swell.push(ENGRAVE.swell * smoothStep(0.5 - d / ENGRAVE.soft));
    }
    return engraved;
  });
}

/**
 * A line's swells as closed marks, each round its stretch of the line, as
 * far as the first `shown` steps of its run (the ribbon, then `engraved`)
 * are drawn.
 */
export function engravedMarks(
  points: readonly FlowPoint[],
  engraved: EngravedLine,
  shown = points.length - 1,
): string {
  const f = (value: number) => value.toFixed(2);
  const offset = points.length - engraved.points.length;
  let d = "";
  let first = -1;
  engraved.swell.forEach((swell, step) => {
    // A mark runs from the point before its swell to the point after.
    const swelling = swell > 0.04 && step < engraved.swell.length - 1;
    if (swelling && first < 0) first = Math.max(0, step - 1);
    if (swelling || first < 0) return;
    if (offset + step <= shown) {
      const upper: string[] = [];
      const lower: string[] = [];
      for (let at = first; at <= step; at += 1) {
        const [x, y] = points[offset + at]!;
        const before = points[offset + at - 1]!;
        const after = points[offset + at + 1] ?? points[offset + at]!;
        const run = Math.hypot(after[0] - before[0], after[1] - before[1]) || 1;
        const nx = (before[1] - after[1]) / run;
        const ny = (after[0] - before[0]) / run;
        const half = engraved.swell[at]!;
        upper.push(`${f(x + nx * half)} ${f(y + ny * half)}`);
        lower.unshift(`${f(x - nx * half)} ${f(y - ny * half)}`);
      }
      d += `M${[...upper, ...lower].join("L")}Z`;
    }
    first = -1;
  });
  return d;
}

/** A path of the figure: lines or marks of one flow at one strength. */
export type RibbonPath = {
  key: string;
  className: string;
  opacity: number;
  filled: boolean;
  d: string;
};

/**
 * Every line as paths by flow and strength: through the ribbon, darker on
 * its near side as it turns, then on across the drawing, whose ink its
 * swells come back as filled marks. Given `shown`, only those lines are
 * drawn: a pick's, over the still. Each line is drawn as far as the figure
 * has come in (`progress`, 0 to 1).
 */
export function ribbonPaths({
  layout,
  engraving,
  progress,
  shown: drawn,
}: {
  layout: RibbonLayout;
  engraving: readonly EngravedLine[];
  progress: number;
  shown?: readonly boolean[];
}): RibbonPath[] {
  const levels = 24;
  const buckets = new Map<string, string>();
  const f = (value: number) => value.toFixed(2);
  layout.lines.forEach((line, index) => {
    if (drawn && !drawn[index]) return;
    // The ribbon's two edges are drawn a little darker, as its outline.
    const edge = line.edge.at(-1) ?? 1;
    const base = line.flow === "in" ? 0.55 : 0.4;
    // The run: the ribbon, then on across the drawing.
    const points: FlowPoint[] = [...line.points];
    const strength: number[] = line.depth.map(
      (depth, step) =>
        base * (line.edge[step] ?? 1) * (0.42 + 0.29 * (1 + depth)),
    );
    const flat = base * 0.71;
    const engraved = engraving[index];
    if (engraved) {
      points.push(...engraved.points);
      engraved.fade.forEach((fade, step) =>
        strength.push(
          flat * fade * (edge + (1 - edge) * engraved.enter[step]!),
        ),
      );
    }
    const shown = Math.max(1, Math.round((points.length - 1) * progress));
    let key = "";
    let d = "";
    for (let step = 0; step < shown; step += 1) {
      const a = points[step]!;
      const b = points[step + 1]!;
      const level = Math.max(
        1,
        Math.round(((strength[step]! + strength[step + 1]!) / 2) * levels),
      );
      const next = `${line.flow}-${level}`;
      if (next !== key) {
        if (key) buckets.set(key, (buckets.get(key) ?? "") + d);
        key = next;
        d = `M${f(a[0])} ${f(a[1])}`;
      }
      d += `L${f(b[0])} ${f(b[1])}`;
    }
    if (key) buckets.set(key, (buckets.get(key) ?? "") + d);

    // The swells, each a closed mark round its stretch of the line.
    if (!engraved) return;
    const marks = engravedMarks(points, engraved, shown);
    if (!marks) return;
    const mark = Math.round((line.flow === "in" ? 0.85 : 0.75) * levels);
    const markKey = `mark-${line.flow}-${mark}`;
    buckets.set(markKey, (buckets.get(markKey) ?? "") + marks);
  });
  return [...buckets].map(([key, d]) => {
    const [kind, flow, level] = key.startsWith("mark-")
      ? key.split("-")
      : ["line", ...key.split("-")];
    return {
      key,
      className: `ribbon-${kind} ribbon-${kind}--${flow}`,
      opacity: Number(level) / levels,
      filled: kind === "mark",
      d,
    };
  });
}
