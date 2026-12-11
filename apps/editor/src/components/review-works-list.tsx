import { useLayoutEffect, useRef, useState } from "react";

import { galleryPreviewUrl } from "../gallery-client";
import type { ReviewCard } from "../review-queue";

const num = (value: number) => value.toLocaleString("en-US");
/** Each row's height; the list draws only the rows in view. */
const ROW = 60;
const SPARE = 6;

/** The button that folds a column toward its edge, or opens it again. */
export function FoldButton({
  folded,
  onToggle,
  label,
  edge,
  testId,
}: {
  folded: boolean;
  onToggle: () => void;
  /** What the column holds, as in "Hide the drawings". */
  label: string;
  /** The window edge the column folds toward. */
  edge: "left" | "right";
  testId: string;
}) {
  const text = `${folded ? "Show" : "Hide"} the ${label}`;
  // The arrow points where the column goes.
  const toward = folded === (edge === "left");
  return (
    <button
      type="button"
      className="sidebar-fold-button"
      aria-label={text}
      title={text}
      aria-expanded={!folded}
      data-testid={testId}
      onClick={onToggle}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect
          x="1.75"
          y="2.75"
          width="12.5"
          height="10.5"
          rx="1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d={edge === "left" ? "M6 3v10" : "M10 3v10"}
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d={
            edge === "left"
              ? toward
                ? "m9 6.2 1.8 1.8L9 9.8"
                : "m11 6.2-1.8 1.8 1.8 1.8"
              : toward
                ? "m5 6.2 1.8 1.8L5 9.8"
                : "m7 6.2-1.8 1.8 1.8 1.8"
          }
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

/**
 * The drawings of the list the sidebar chose, under its search and filters:
 * each a small picture, its name and what was said about its current
 * version; the one open is marked. Choosing one opens it, and the list keeps
 * its place. Only the rows in view are drawn, so a dataset of thousands
 * scrolls as lightly as a dozen.
 */
export function WorksList({
  cards,
  open,
  initialScrollTop,
  onScrollTop,
  onOpen,
}: {
  cards: readonly ReviewCard[];
  /** The open drawing's place in `cards`, or -1. */
  open: number;
  initialScrollTop?: number | undefined;
  onScrollTop: (top: number) => void;
  onOpen: (index: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [restoredTop] = useState(initialScrollTop);
  const [top, setTop] = useState(initialScrollTop ?? 0);
  const [height, setHeight] = useState(600);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() =>
      setHeight(element.clientHeight || 600),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Returning to a list restores the reader's scroll position. Later
  // selections scroll only as far as needed to show the selected drawing.
  const placed = useRef(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || open < 0) return;
    const at = open * ROW;
    if (!placed.current)
      element.scrollTop = restoredTop ?? at - (element.clientHeight - ROW) / 2;
    else if (at < element.scrollTop) element.scrollTop = at;
    else if (at + ROW > element.scrollTop + element.clientHeight)
      element.scrollTop = at + ROW - element.clientHeight;
    placed.current = true;
    setTop(element.scrollTop);
  }, [open, restoredTop]);
  const first = Math.max(0, Math.floor(top / ROW) - SPARE);
  const last = Math.min(cards.length, Math.ceil((top + height) / ROW) + SPARE);
  return (
    <section className="review-works" aria-label="Drawings">
      <div
        ref={box}
        className="review-works-scroll"
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop;
          setTop(next);
          onScrollTop(next);
        }}
      >
        <ol style={{ height: cards.length * ROW }}>
          {cards.slice(first, last).map((card, offset) => {
            const at = first + offset;
            const issues = card.issues ?? 0;
            const comments = card.comments ?? 0;
            const passes = card.passes ?? 0;
            return (
              <li key={card.id} style={{ top: at * ROW }}>
                <button
                  type="button"
                  className="review-work"
                  aria-current={at === open ? "true" : undefined}
                  data-testid="review-work"
                  data-entry={card.id}
                  title={card.name}
                  onClick={() => onOpen(at)}
                >
                  <span className="pic">
                    <img
                      src={galleryPreviewUrl(card.id, card.previewRevision)}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                    />
                  </span>
                  <span className="name">{card.name}</span>
                  <span className="meta">
                    {issues ? (
                      <span className="is-issue" title="Issues on this version">
                        {num(issues)}
                      </span>
                    ) : null}
                    {comments ? (
                      <span
                        className="is-comment"
                        title="Comments on this version"
                      >
                        {num(comments)}
                      </span>
                    ) : null}
                    {passes ? (
                      <span className="is-pass" title="Passes of this version">
                        ✓{passes > 1 ? num(passes) : ""}
                      </span>
                    ) : null}
                    <span className="by">{card.author}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
