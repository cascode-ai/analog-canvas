/**
 * The exchange played over the Agents figure (#2749): one node at a time, a
 * glint runs a few of its lines in through MCP across the circuit, and the
 * answer comes back along its out-lines.
 */
import {
  engravedMarks,
  hashed,
  smoothStep,
  type EngravedLine,
  type FlowPoint,
  type PlacedCircuit,
  type RibbonLayout,
} from "./agent-ribbon-geometry";

/** A line's whole run, through the ribbon and on, with its length so far. */
type RibbonTrack = { points: FlowPoint[]; lengths: number[] };

function ribbonTrack(points: FlowPoint[]): RibbonTrack {
  const lengths = [0];
  for (let k = 1; k < points.length; k += 1) {
    const [ax, ay] = points[k - 1]!;
    const [bx, by] = points[k]!;
    lengths.push(lengths[k - 1]! + Math.hypot(bx - ax, by - ay));
  }
  return { points, lengths };
}

/** The point a fraction of the way along a track. */
function trackPoint({ points, lengths }: RibbonTrack, at: number): FlowPoint {
  const s = at * (lengths.at(-1) ?? 0);
  let low = 0;
  let high = lengths.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (lengths[middle]! <= s) low = middle;
    else high = middle;
  }
  const [ax, ay] = points[low]!;
  const [bx, by] = points[high]!;
  const t = (s - lengths[low]!) / (lengths[high]! - lengths[low]! || 1);
  return [ax + (bx - ax) * t, ay + (by - ay) * t];
}

/** The stretch of a track between two fractions of its length. */
function trackStretch(
  track: RibbonTrack,
  from: number,
  to: number,
): FlowPoint[] {
  const total = track.lengths.at(-1) ?? 0;
  const stretch: FlowPoint[] = [trackPoint(track, from)];
  track.lengths.forEach((s, k) => {
    if (s > from * total && s < to * total) stretch.push(track.points[k]!);
  });
  stretch.push(trackPoint(track, to));
  return stretch;
}

/**
 * The exchange, one node after another in date order, today's last, `day`
 * ms each. The node turns blue and its days show beside it (`ring`). A glint
 * runs `glints` of its in-lines from the node through MCP and across the
 * circuit to its far side, where the round trip turns (`in`), and the marks
 * its in-lines engrave light up behind it, staying `linger` ms. The marks its
 * out-lines engrave deepen and settle (`answer`), and a glint carries the
 * answer back along `glints` of its out-lines, from the circuit's far side to
 * the node (`out`). A glint takes `travel` ms, is `length` of its run long and
 * at most `peak` strong: the answer's lines crowd into the sheaf near the
 * node, where full ink reads as a scratch. Times are ms into the node's
 * turn.
 */
export const EXCHANGE = {
  day: 5600,
  glints: 4,
  ring: { rise: 500, fall: 5000, gone: 5600 },
  in: { start: 400, travel: 2000, length: 0.14, peak: 1, linger: 1400 },
  answer: { rise: 2200, full: 2900, fall: 3600, gone: 5200 },
  out: { start: 3000, travel: 2400, length: 0.14, peak: 0.6 },
};

/**
 * A node's turn in the exchange, made once: the tracks of a few of its
 * in-lines and of its out-lines, side by side from the middle of each, as
 * far as the circuit's far side, for its glints, and the marks its lines
 * engrave, by flow.
 */
export type ExchangeDay = {
  slot: number;
  node: FlowPoint;
  glints: { in: RibbonTrack[]; out: RibbonTrack[] };
  marks: { in: string; out: string };
};

export function exchangeDays(
  layout: RibbonLayout,
  engraving: readonly EngravedLine[],
  circuit: PlacedCircuit,
): ExchangeDay[] {
  const nodes = layout.neurons.at(-1) ?? [];
  const { box } = circuit;
  const turn = layout.upright ? box.y + box.h : box.x + box.w;
  const along = ([x, y]: FlowPoint) => (layout.upright ? y : x);
  const sheaves = new Map<number, { in: number[]; out: number[] }>();
  layout.lines.forEach((line, index) => {
    const sheaf = sheaves.get(line.node) ?? { in: [], out: [] };
    sheaf[line.flow].push(index);
    sheaves.set(line.node, sheaf);
  });
  const run = (index: number) => [
    ...layout.lines[index]!.points,
    ...(engraving[index]?.points ?? []),
  ];
  const middle = (indices: number[]) => {
    const count = Math.min(EXCHANGE.glints, indices.length);
    const from = Math.floor((indices.length - count) / 2);
    return indices.slice(from, from + count);
  };
  const glintTrack = (index: number) =>
    ribbonTrack(run(index).filter((point) => along(point) <= turn));
  const marks = (indices: number[]) =>
    indices
      .map((index) => {
        const engraved = engraving[index];
        return engraved ? engravedMarks(run(index), engraved) : "";
      })
      .join("");
  return [...sheaves]
    .sort(([a], [b]) => a - b)
    .flatMap(([slot, sheaf]) => {
      const node = nodes[slot];
      return node
        ? [
            {
              slot,
              node,
              glints: {
                in: middle(sheaf.in).map((index) => glintTrack(index)),
                out: middle(sheaf.out).map((index) => glintTrack(index)),
              },
              marks: { in: marks(sheaf.in), out: marks(sheaf.out) },
            },
          ]
        : [];
    });
}

/** A short highlight along a line, bright at its head. */
export type RibbonGlint = {
  key: string;
  flow: "in" | "out";
  d: string;
  tail: FlowPoint;
  head: FlowPoint;
  opacity: number;
};

/**
 * The exchange `clock` ms on: whose turn it is, how blue its node is, its
 * glints, how far along the flow (in figure units) its in-marks have lit
 * and how strongly, and how deep its out-marks are drawn.
 */
export type ExchangeMoment = {
  day: ExchangeDay;
  ring: number;
  glints: RibbonGlint[];
  sweep: number;
  lit: number;
  answer: number;
};

export function exchangeMoment(
  days: readonly ExchangeDay[],
  clock: number,
  upright: boolean,
): ExchangeMoment | null {
  if (days.length === 0) return null;
  const loop = days.length * EXCHANGE.day;
  const time = ((clock % loop) + loop) % loop;
  const day = days[Math.floor(time / EXCHANGE.day)]!;
  const into = time % EXCHANGE.day;
  const along = ([x, y]: FlowPoint) => (upright ? y : x);
  const f = (value: number) => value.toFixed(1);
  const glints: RibbonGlint[] = [];
  // A glint's lines run a little apart, so it reads as one soft band.
  const glint = (flow: "in" | "out", progress: number) => {
    if (progress <= 0 || progress >= 1) return;
    const pace = EXCHANGE[flow];
    const fade =
      smoothStep(progress / 0.1) * (1 - smoothStep((progress - 0.85) / 0.15));
    day.glints[flow].forEach((track, index) => {
      const eased = smoothStep(
        progress +
          (hashed(day.slot, index, flow === "in" ? 1 : 2) - 0.5) * 0.03,
      );
      // In: from the node (0) across the circuit to its far side (1); out:
      // back.
      const head = flow === "in" ? eased : 1 - eased;
      const tail = flow === "in" ? head - pace.length : head + pace.length;
      const from = Math.max(0, Math.min(head, tail));
      const to = Math.min(1, Math.max(head, tail));
      if (to - from < 0.002) return;
      const points = trackStretch(track, from, to);
      const first = points[0]!;
      const last = points.at(-1)!;
      glints.push({
        key: `${flow}-${index}`,
        flow,
        d: `M${points.map(([x, y]) => `${f(x)} ${f(y)}`).join("L")}`,
        tail: flow === "in" ? first : last,
        head: flow === "in" ? last : first,
        opacity: fade * pace.peak,
      });
    });
  };
  const goingIn = (into - EXCHANGE.in.start) / EXCHANGE.in.travel;
  const goingOut = (into - EXCHANGE.out.start) / EXCHANGE.out.travel;
  glint("in", goingIn);
  glint("out", goingOut);
  // The in-marks light behind the in glint's middle line.
  const lead = day.glints.in[Math.floor(day.glints.in.length / 2)];
  const sweep =
    !lead || goingIn <= 0
      ? 0
      : goingIn >= 1
        ? Infinity
        : along(trackPoint(lead, smoothStep(goingIn)));
  const { ring, answer } = EXCHANGE;
  return {
    day,
    ring:
      smoothStep(into / ring.rise) *
      (1 - smoothStep((into - ring.fall) / (ring.gone - ring.fall))),
    glints,
    sweep,
    lit:
      goingIn <= 0
        ? 0
        : 1 -
          smoothStep(
            (into - EXCHANGE.in.start - EXCHANGE.in.travel) /
              EXCHANGE.in.linger,
          ),
    answer:
      smoothStep((into - answer.rise) / (answer.full - answer.rise)) *
      (1 - smoothStep((into - answer.fall) / (answer.gone - answer.fall))),
  };
}
