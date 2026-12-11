import { useEffect, useRef, useState } from "react";

import type { LayoutCheckKind, LayoutFinding } from "../layout-check";

/** Each layout check's name for one finding and for several. */
const AUTO_LABELS: Record<LayoutCheckKind, [string, string]> = {
  jog: ["step in a wire", "steps in wires"],
  "near-row": ["pair off one row", "pairs off one row"],
  "near-column": ["pair off one column", "pairs off one column"],
  "dots-misaligned": ["node pair out of line", "node pairs out of line"],
  "asymmetric-pair": ["twin pair not mirrored", "twin pairs not mirrored"],
  "close-dots": ["doubled node", "doubled nodes"],
  "wire-loop": ["wire drawn twice", "wires drawn twice"],
  "overlapping-wires": ["overlapping wire", "overlapping wires"],
};

/**
 * On our picture's title, how many findings the layout checks have in our
 * drawing; nothing when they found none. Choosing it lists them by kind:
 * pointing at a kind boxes its findings on our picture, a click keeps them
 * after the list closes.
 */
export function AutoCheck({
  findings,
  onShow,
}: {
  findings: readonly LayoutFinding[] | null;
  onShow: (kind: LayoutCheckKind | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState<LayoutCheckKind | null>(null);
  const [hovered, setHovered] = useState<LayoutCheckKind | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => onShow(hovered ?? pinned), [hovered, pinned, onShow]);
  // A press elsewhere or Esc closes the list.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (!findings?.length) return null;
  const byKind = new Map<LayoutCheckKind, LayoutFinding[]>();
  for (const finding of findings)
    byKind.set(finding.kind, [...(byKind.get(finding.kind) ?? []), finding]);
  return (
    <span className="review-auto" ref={root} data-testid="review-auto-check">
      <button
        type="button"
        className={`review-auto-toggle${pinned ? " on" : ""}`}
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        Auto check <b>{findings.length}</b>
      </button>
      {open ? (
        <span className="review-auto-menu" role="group" aria-label="Auto check">
          {[...byKind].map(([kind, list]) => (
            <button
              key={kind}
              type="button"
              className={`review-auto-chip${pinned === kind ? " on" : ""}`}
              aria-pressed={pinned === kind}
              title={list.map((finding) => finding.message).join("\n")}
              onMouseEnter={() => setHovered(kind)}
              onMouseLeave={() => setHovered(null)}
              onClick={() =>
                setPinned((current) => (current === kind ? null : kind))
              }
            >
              {list.length} {AUTO_LABELS[kind][list.length === 1 ? 0 : 1]}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}
