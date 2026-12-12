/**
 * What a pointer over the Agents figure points at (#2749): within reach of
 * the network's last layer, the nearest node, so there is no gap between
 * nodes; past it, the nearest line, along the ribbon and on across the
 * drawing. The picked days' lines reach a little further, so a pointer
 * resting between two days keeps the one the figure shows.
 */
import type {
  FlowPoint,
  RibbonLayout,
  RibbonPick,
  RibbonSpan,
} from "./agent-ribbon-geometry";

/** In figure units: how far a node and a line reach, and the picked days' lines' head start. */
const REACH = { node: 13, line: 6, keep: 2.5 };

/** A node's days, or a line's day. */
export type RibbonTarget = { pick: RibbonPick; node: boolean };

export function ribbonTarget({
  layout,
  spans,
  owners,
  point,
  picked,
}: {
  layout: RibbonLayout;
  spans: readonly RibbonSpan[];
  /** The day each line carries (`lineDays`). */
  owners: readonly number[];
  /** Where the pointer is, in figure units. */
  point: FlowPoint;
  picked: RibbonPick | null;
}): RibbonTarget | null {
  const along = ([x, y]: FlowPoint) => (layout.upright ? y : x);
  const across = ([x, y]: FlowPoint) => (layout.upright ? x : y);
  const u = along(point);
  const v = across(point);
  const column = layout.neurons.at(-1) ?? [];
  const columnU = column[0] ? along(column[0]) : 0;
  if (Math.abs(u - columnU) <= REACH.node) {
    const pitch =
      column.length > 1 ? Math.abs(across(column[1]!) - across(column[0]!)) : 0;
    let slot = -1;
    let gap = Math.max(REACH.node, pitch / 2);
    column.forEach((node, at) => {
      const off = Math.abs(across(node) - v);
      if (off <= gap) {
        gap = off;
        slot = at;
      }
    });
    const days = spans[slot]?.days ?? [];
    const first = days[0];
    const last = days.at(-1);
    return first && last
      ? { pick: { first: first.day, last: last.day }, node: true }
      : null;
  }
  if (u < columnU) return null;
  let day = -1;
  let gap = REACH.line;
  for (let index = 0; index < layout.lines.length; index += 1) {
    const owner = owners[index] ?? -1;
    if (owner < 0) continue;
    const { points } = layout.lines[index]!;
    const u0 = along(points[0]!);
    const u1 = along(points.at(-1)!);
    const at = Math.round(((u - u0) / (u1 - u0 || 1)) * (points.length - 1));
    const on = points[Math.min(points.length - 1, Math.max(0, at))]!;
    const kept =
      picked && owner >= picked.first && owner <= picked.last ? REACH.keep : 0;
    const off = Math.abs(across(on) - v) - kept;
    if (off < gap) {
      gap = off;
      day = owner;
    }
  }
  return day < 0 ? null : { pick: { first: day, last: day }, node: false };
}
