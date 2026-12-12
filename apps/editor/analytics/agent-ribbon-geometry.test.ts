import { describe, expect, it } from "vitest";

import {
  EXCHANGE,
  exchangeDays,
  exchangeMoment,
} from "./agent-ribbon-exchange";
import {
  RIBBON_NODES,
  lineDays,
  lineUnit,
  pickLabel,
  placeCircuit,
  ribbonCaptions,
  ribbonEngraving,
  ribbonLayout,
  ribbonSpans,
  type CircuitInk,
} from "./agent-ribbon-geometry";
import { ribbonTarget } from "./agent-ribbon-pointer";
import {
  formatBytes,
  formatTokenFigure,
  formatTokens,
  type AgentDay,
} from "./agent-summary";
import { shiftUtcDay } from "./utc-days";

/** `count` days from `since`, each with `tokens` in and twice that out. */
function days(since: string, count: number, tokens = 1_000_000): AgentDay[] {
  return Array.from({ length: count }, (_, index) => ({
    date: shiftUtcDay(since, index),
    all: 10,
    external: 5,
    traffic: {
      requests: 100,
      requestBytes: 1_000,
      responseBytes: 9_000,
      toolCalls: 20,
      toolCallRequests: 30,
      toolTextInputTokens: tokens,
      toolTextOutputTokens: 2 * tokens,
      mcpRequests: 40,
      legacyMcpRequests: 0,
    },
  }));
}

describe("Agent figures (#2749)", () => {
  it("writes token counts as token meters do", () => {
    expect(formatTokens(850)).toBe("850");
    expect(formatTokens(42_310)).toBe("42.3K");
    expect(formatTokens(6_120_000)).toBe("6.1M");
    expect(formatTokens(999_600)).toBe("1.0M");
    expect(formatTokens(153_400_000)).toBe("153M");
    expect(formatTokens(1_210_000_000)).toBe("1.2B");
    // The lead figure keeps three figures in its total's unit as it counts.
    expect(formatTokenFigure(26_012_345)).toBe("26.0M");
    expect(formatTokenFigure(13_000_000, 26_012_345)).toBe("13.0M");
    expect(formatTokenFigure(1_020_000_000)).toBe("1.02B");
    expect(formatBytes(4_330_000_000)).toBe("4.33 GB");
  });

  it("picks a round line unit that keeps about 120 lines as totals grow", () => {
    expect(lineUnit(26_000_000, 120)).toBe(200_000);
    expect(lineUnit(150, 120)).toBe(1);
    for (const total of [5e6, 3.3e7, 2.4e8, 9.9e8, 5e9]) {
      const lines = total / lineUnit(total, 120);
      expect(lines).toBeGreaterThan(100);
      expect(lines).toBeLessThan(140);
    }
  });

  it("gives each of the seven nodes a day, then two, a week and a fortnight", () => {
    const since = "2026-12-07";
    const nodesOf = (count: number) =>
      ribbonSpans(days(since, count), 0, since, shiftUtcDay(since, count - 1));

    // Six days: a node a day, the seventh still to come.
    const week = nodesOf(6);
    expect(week.step).toBe(1);
    expect(week.spans).toHaveLength(RIBBON_NODES);
    expect(week.spans.map((span) => span.days.length)).toEqual([
      1, 1, 1, 1, 1, 1, 0,
    ]);
    expect(nodesOf(14).step).toBe(2);
    expect(nodesOf(30).step).toBe(7);
    expect(nodesOf(49).step).toBe(7);
    expect(nodesOf(50).step).toBe(14);

    // 98 days fill the figure; on the 99th the oldest fortnight leaves it.
    const full = nodesOf(98);
    expect(full).toMatchObject({ step: 14, rolled: false });
    expect(full.spans[0]!.from).toBe(since);
    expect(full.spans.at(-1)!.to).toBe(shiftUtcDay(since, 97));
    const rolled = nodesOf(99);
    expect(rolled.rolled).toBe(true);
    expect(rolled.spans[0]!.from).toBe(shiftUtcDay(since, 14));
    expect(rolled.spans.at(-1)!.days.at(-1)!.date).toBe(shiftUtcDay(since, 98));
  });

  it("leaves days before the first tool call uncounted, not zero", () => {
    const since = "2026-12-07";
    const { spans } = ribbonSpans(days(since, 3), 1, since, "2026-12-09");
    expect(spans[0]).toMatchObject({ counted: false, tokensIn: 0 });
    expect(spans[1]).toMatchObject({ counted: true, tokensIn: 1_000_000 });
    expect(pickLabel(spans[2]!.days, "2026-12-09")).toBe("Dec 9 so far");
  });

  it("lets each line carry the day at the middle of its tokens", () => {
    const since = "2026-12-07";
    const listed = days(since, 14);
    // The second node holds Dec 9 and 10; Dec 10 has three times the tokens.
    listed[3]!.traffic!.toolTextInputTokens = 3_000_000;
    const { spans } = ribbonSpans(listed, 0, since, shiftUtcDay(since, 13));
    const sheaves = spans.map((_, node) =>
      node === 1 ? { in: 4, out: 0 } : { in: 0, out: 0 },
    );
    expect(lineDays(spans, sheaves)).toEqual([2, 3, 3, 3]);
  });

  it("lays the lines by day before MCP and by flow after it, and plays each node in turn", () => {
    const since = "2026-12-07";
    const { spans } = ribbonSpans(days(since, 6), 0, since, "2026-12-12");
    const sheaves = spans.map((span) => ({
      in: Math.round(span.tokensIn / 200_000),
      out: Math.round(span.tokensOut / 200_000),
    }));
    for (const upright of [false, true]) {
      const layout = ribbonLayout(upright, sheaves);
      expect(layout.lines).toHaveLength(6 * (5 + 10));
      expect(layout.neurons.map((layer) => layer.length)).toEqual([
        4,
        7,
        7,
        RIBBON_NODES,
      ]);
      // Each line leaves its own node.
      const across = (point: readonly [number, number]) =>
        upright ? point[0] : point[1];
      for (const line of layout.lines)
        expect(across(line.points[0]!)).toBeCloseTo(
          across(layout.neurons[3]![line.node]!),
        );
      // Past the turn the in-lines lie together on one edge.
      const ends = layout.lines
        .map((line) => ({ flow: line.flow, v: across(line.points.at(-1)!) }))
        .sort((a, b) => a.v - b.v);
      const flows = ends.map((end) => end.flow).join("");
      expect(flows).toMatch(/^(in)+(out)+$|^(out)+(in)+$/u);

      const circuit: CircuitInk = {
        box: [0, 0, 10, 10],
        strokes: [[0, 5, 10, 5, 0.5]],
        plates: [],
        dots: [],
        rings: [],
      };
      const placed = placeCircuit(circuit, layout.drawing);
      const engraving = ribbonEngraving(layout, placed);
      const turns = exchangeDays(layout, engraving, placed);
      expect(turns.map((turn) => turn.slot)).toEqual([0, 1, 2, 3, 4, 5]);
      // The round trip turns at the circuit's far side, not past it.
      const far = upright
        ? placed.box.y + placed.box.h
        : placed.box.x + placed.box.w;
      const along = (point: readonly [number, number]) =>
        upright ? point[1] : point[0];
      for (const turn of turns)
        for (const track of [...turn.glints.in, ...turn.glints.out]) {
          const end = along(track.points.at(-1)!);
          expect(end).toBeLessThanOrEqual(far);
          expect(end).toBeGreaterThan(far - 7);
        }
      // Days in date order, then round again.
      const at = (clock: number) =>
        exchangeMoment(turns, clock, upright)!.day.slot;
      expect(at(100)).toBe(0);
      expect(at(EXCHANGE.day + 100)).toBe(1);
      expect(at(6 * EXCHANGE.day + 100)).toBe(0);
      // A glint runs in first, then the answer comes back out.
      const going = exchangeMoment(turns, 1400, upright)!;
      expect(going.glints.map((glint) => glint.flow)).toContain("in");
      expect(going.glints.map((glint) => glint.flow)).not.toContain("out");
      const back = exchangeMoment(turns, 4200, upright)!;
      expect(back.glints.map((glint) => glint.flow)).toEqual([
        "out",
        "out",
        "out",
        "out",
      ]);
      expect(back.answer).toBeGreaterThan(0);
    }
  });

  it("points at a node with no gap between nodes, and keeps the picked day between two lines", () => {
    const since = "2026-12-07";
    const { spans } = ribbonSpans(days(since, 6), 0, since, "2026-12-12");
    const sheaves = spans.map((span) => ({
      in: Math.round(span.tokensIn / 200_000),
      out: Math.round(span.tokensOut / 200_000),
    }));
    const layout = ribbonLayout(false, sheaves);
    const owners = lineDays(spans, sheaves);
    const target = (
      point: readonly [number, number],
      picked = null as null | number,
    ) =>
      ribbonTarget({
        layout,
        spans,
        owners,
        point,
        picked: picked === null ? null : { first: picked, last: picked },
      });
    // Halfway between two nodes, and a little past them, still reads one.
    const column = layout.neurons[3]!;
    const [x, y2] = column[2]!;
    const y3 = column[3]![1];
    expect(target([x + 8, (y2 + y3) / 2 + 0.5])).toEqual({
      pick: { first: 3, last: 3 },
      node: true,
    });
    // The node still to come reads nothing.
    expect(target(column[6]!)).toBeNull();
    // Midway between the lines of two days, the one picked stays picked.
    const u = 480;
    const across = (index: number) => {
      const { points } = layout.lines[index]!;
      const at = Math.round(
        ((u - points[0]![0]) / (points.at(-1)![0] - points[0]![0])) *
          (points.length - 1),
      );
      return points[at]![1];
    };
    const order = owners
      .map((day, index) => ({ day, v: across(index) }))
      .sort((a, b) => a.v - b.v);
    const k = order.findIndex(
      (entry, at) => at > 0 && entry.day !== order[at - 1]!.day,
    );
    const below = order[k - 1]!;
    const above = order[k]!;
    for (const day of [below.day, above.day])
      expect(target([u, (below.v + above.v) / 2], day)).toEqual({
        pick: { first: day, last: day },
        node: false,
      });
  });

  it("keeps the ribbon even through MCP: the lines change places where it is edge-on", () => {
    const since = "2026-12-07";
    const { spans } = ribbonSpans(days(since, 6), 0, since, "2026-12-12");
    const sheaves = spans.map((span) => ({
      in: Math.round(span.tokensIn / 200_000),
      out: Math.round(span.tokensOut / 200_000),
    }));
    for (const upright of [false, true]) {
      const layout = ribbonLayout(upright, sheaves);
      const along = (point: readonly [number, number]) =>
        upright ? point[1] : point[0];
      const across = (point: readonly [number, number]) =>
        upright ? point[0] : point[1];
      // At the waist every line lies on the ribbon's middle, the middle
      // node's line, at two points running: by day, then by flow.
      const middle = across(layout.neurons[3]![3]!);
      for (const line of layout.lines)
        expect(
          line.points.some(
            (point, k) =>
              Math.abs(across(point) - middle) < 1e-6 &&
              Math.abs(across(line.points[k + 1] ?? point) - middle) < 1e-6 &&
              k + 1 < line.points.length,
          ),
        ).toBe(true);
      // Past the nodes' own sheaves, no gap between neighbouring lines is
      // more than 6 times the even spacing; lines crossing the ribbon's
      // face mid-turn left gaps 15 times it.
      const first = along(layout.lines[0]!.points[0]!);
      const last = along(layout.lines[0]!.points.at(-1)!);
      for (let u = first + 60; u < last; u += 3) {
        const vs = layout.lines
          .flatMap((line) =>
            line.points.slice(1).flatMap((point, k) => {
              const a = line.points[k]!;
              const [ua, ub] = [along(a), along(point)];
              if (ua === ub || (ua - u) * (ub - u) > 0) return [];
              const t = (u - ua) / (ub - ua);
              return [across(a) + t * (across(point) - across(a))];
            }),
          )
          .sort((a, b) => a - b);
        const even = (vs.at(-1)! - vs[0]!) / (vs.length - 1);
        const worst = Math.max(...vs.slice(1).map((v, k) => v - vs[k]!));
        expect(worst / even).toBeLessThan(6);
      }
    }
  });

  it("names the three parts alike: wide on one baseline, centred under each and evenly apart; upright down the left edge", () => {
    const since = "2026-12-07";
    const { spans } = ribbonSpans(days(since, 6), 0, since, "2026-12-12");
    const sheaves = spans.map((span) => ({
      in: Math.round(span.tokensIn / 200_000),
      out: Math.round(span.tokensOut / 200_000),
    }));
    const circuit: CircuitInk = {
      box: [0, 0, 10, 10],
      strokes: [[0, 5, 10, 5, 0.5]],
      plates: [],
      dots: [],
      rings: [],
    };
    const wide = ribbonLayout(false, sheaves);
    const placed = placeCircuit(circuit, wide.drawing);
    const names = ribbonCaptions(wide, placed);
    const nodes = wide.neurons.flat();
    const ys = wide.lines.flatMap((line) =>
      line.points.map((point) => point[1]),
    );
    // One baseline under every line, node and the circuit, inside the frame.
    for (const name of [names.agents, names.bus, names.canvas]) {
      expect(name.y).toBe(wide.baseline);
      expect(name.anchor).toBe("middle");
    }
    const lowest = Math.max(
      ...ys,
      ...nodes.map((node) => node[1] + wide.neuron),
      placed.box.y + placed.box.h,
    );
    expect(wide.baseline).toBeGreaterThan(lowest + 12);
    expect(wide.frame.y + wide.frame.h).toBeGreaterThan(wide.baseline);
    const highest = Math.min(
      ...ys,
      ...nodes.map((node) => node[1] - wide.neuron),
    );
    expect(highest).toBeGreaterThan(wide.frame.y);
    // The frame starts at the network's left. The network stands about as
    // tall as the sheet, and the names stand evenly apart under the
    // network, the waist and the circuit, MCP's readings over its name.
    const left = Math.min(...nodes.map((node) => node[0] - wide.neuron));
    const right = Math.max(...nodes.map((node) => node[0] + wide.neuron));
    expect(wide.frame.x).toBeLessThanOrEqual(left);
    expect(wide.frame.x).toBeGreaterThan(left - 1);
    const tallest = Math.max(...nodes.map((node) => node[1]));
    const network = tallest - Math.min(...nodes.map((node) => node[1]));
    const ends = wide.lines.map((line) => line.points.at(-1)![1]);
    const sheet = Math.max(...ends) - Math.min(...ends);
    expect(network / sheet).toBeGreaterThan(0.9);
    expect(names.agents.x).toBeCloseTo((left + right) / 2);
    expect(names.bus.x).toBe(wide.waist);
    expect(names.canvas.x).toBeCloseTo(placed.box.x + placed.box.w / 2);
    expect(names.bus.x - names.agents.x).toBeCloseTo(
      names.canvas.x - names.bus.x,
      -1,
    );
    expect(wide.inText.x).toBe(wide.outText.x);
    expect(wide.waist - wide.inText.x).toBeGreaterThan(40);
    expect(wide.waist - wide.inText.x).toBeLessThan(50);
    expect(wide.inText.y).toBeLessThan(wide.outText.y);
    expect(wide.outText.y).toBeLessThan(names.bus.y);
    // Upright, on the left edge: by the network, on the readings' line and
    // past the sheet.
    const upright = ribbonLayout(true, sheaves);
    const tall = ribbonCaptions(
      upright,
      placeCircuit(circuit, upright.drawing),
    );
    for (const name of [tall.agents, tall.bus, tall.canvas])
      expect(name.x).toBe(upright.frame.x);
    expect(tall.bus.y).toBe(upright.outText.y);
    expect(tall.canvas.y).toBeGreaterThan(upright.height);
    expect(upright.frame.y + upright.frame.h).toBeGreaterThan(tall.canvas.y);
  });
});
