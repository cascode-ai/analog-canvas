import { useLayoutEffect, useRef, useState } from "react";

import { galleryPreviewUrl } from "../gallery-client";
import type { ReviewCard } from "../review-queue";

const num = (value: number) => value.toLocaleString("en-US");
/** Each row's height; the list draws only the rows in view. */
const ROW = 60;
const SPARE = 6;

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
  initialAnchor,
  onScrollTop,
  onOpen,
}: {
  cards: readonly ReviewCard[];
  /** The open drawing's place in `cards`, or -1. */
  open: number;
  initialScrollTop?: number | undefined;
  initialAnchor?: string | undefined;
  onScrollTop: (top: number, anchor: string) => void;
  onOpen: (index: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const position = useRef({ anchor: initialAnchor, top: initialScrollTop });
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
  const selected = useRef<string>(undefined);
  const temporaryTop = useRef<number>(undefined);
  useLayoutEffect(() => {
    const element = box.current;
    const card = cards[open];
    if (!element || !card) return;
    const at = open * ROW;
    if (!selected.current || selected.current === card.id) {
      // An earlier source may have filled in rows above this viewport.
      const { anchor, top } = position.current;
      const row = anchor ? cards.findIndex((item) => item.id === anchor) : -1;
      if (row >= 0) element.scrollTop = row * ROW + ((top ?? 0) % ROW);
      else if (!selected.current) {
        element.scrollTop = at - (element.clientHeight - ROW) / 2;
        // A saved anchor can belong to a source that is still loading.
        // Temporary centering must not overwrite it.
        if (anchor) temporaryTop.current = element.scrollTop;
      }
    } else {
      temporaryTop.current = undefined;
      if (at < element.scrollTop) element.scrollTop = at;
      else if (at + ROW > element.scrollTop + element.clientHeight)
        element.scrollTop = at + ROW - element.clientHeight;
      const first = cards[Math.floor(element.scrollTop / ROW)];
      if (first)
        position.current = { anchor: first.id, top: element.scrollTop };
    }
    selected.current = card.id;
    setTop(element.scrollTop);
  }, [open, cards]);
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
          if (temporaryTop.current === next) return;
          temporaryTop.current = undefined;
          const first = cards[Math.floor(next / ROW)];
          if (first) {
            position.current = { anchor: first.id, top: next };
            onScrollTop(next, first.id);
          }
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
                      fetchPriority="low"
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
