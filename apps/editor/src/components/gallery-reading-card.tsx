import {
  useLayoutEffect,
  useRef,
  type ReactNode,
  type ComponentProps,
} from "react";
import type { GalleryFeedEntry } from "../gallery-client";
import { CiteLink } from "./cite-link";
import { GalleryDownload } from "./gallery-download";
import { CircuitTree } from "./gallery-circuit-tree";
import { readsEntry, type CloseReading } from "./gallery-reading-entry";
import { drawingZoom } from "./gallery-reading-zoom";
import "./gallery-reading-card.css";

const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Moves a card drawn at `to` onto `from`, from its top-left corner. */
function onto(from: DOMRect, to: DOMRect): string {
  return `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})`;
}

export interface Reading {
  close: CloseReading;
  tree: ReactNode;
  links: ReactNode;
}

/**
 * A wall card opened into itself (#2758): the same card, given the room the
 * wall has not, over the dimmed wall. It grows out of the card's place and
 * shrinks back into it. Esc, a click beside it or the browser's Back closes
 * it; the wall keeps its scroll. Its drawing zooms under the wheel.
 */
export function GalleryReadingCard({
  entryId,
  entry,
  from,
  onClosed,
  children,
  tree,
}: {
  entryId: string;
  entry: GalleryFeedEntry;
  /** The card on the wall, hidden while it is open. */
  from: { readonly current: HTMLElement | null };
  /** Shows the wall card again, at once, before anything that follows. */
  onClosed: () => void;
  tree: ComponentProps<typeof CircuitTree> | undefined;
  children: (reading: Reading) => ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const after = useRef<(() => void) | null>(null);
  const closing = useRef(false);
  const goneBack = useRef(false);
  const mounted = useRef(false);
  const zoom = useRef<ReturnType<typeof drawingZoom> | null>(null);

  // Shrinks back into the wall card, unless something else follows at once.
  const finish = () => {
    if (closing.current) return;
    closing.current = true;
    // It shrinks into its place as the wall shows it.
    zoom.current?.reset();
    const done = () => {
      const then = after.current;
      onClosed();
      then?.();
    };
    const card = sheet.current;
    const place = from.current;
    if (!card || !place?.isConnected || after.current || reducedMotion()) {
      done();
      return;
    }
    for (const running of card.getAnimations()) running.cancel();
    const shrink = card.animate(
      [
        { transform: "none", opacity: 1 },
        { opacity: 1, offset: 0.6 },
        {
          transform: onto(
            place.getBoundingClientRect(),
            card.getBoundingClientRect(),
          ),
          opacity: 0,
        },
      ],
      { duration: 200, easing: "cubic-bezier(0.3, 0, 0.8, 0.15)" },
    );
    modal.current?.animate([{}, { backgroundColor: "transparent" }], {
      duration: 200,
      fill: "forwards",
    });
    shrink.onfinish = done;
    shrink.oncancel = done;
  };
  const close: CloseReading = (then) => {
    after.current = then ?? null;
    if (!readsEntry(entryId)) finish();
    else if (!goneBack.current) {
      goneBack.current = true;
      window.history.back();
    }
  };

  useLayoutEffect(() => {
    const dialog = modal.current;
    const card = sheet.current;
    if (!dialog || !card) return;
    mounted.current = true;
    dialog.showModal();
    card.focus({ preventScroll: true });
    const place = from.current;
    if (place && !reducedMotion()) {
      card.animate(
        [
          {
            transform: onto(
              place.getBoundingClientRect(),
              card.getBoundingClientRect(),
            ),
          },
          { transform: "none" },
        ],
        { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      );
      dialog.animate([{ backgroundColor: "transparent" }, {}], {
        duration: 240,
      });
    }
    const zoomer = drawingZoom(dialog);
    zoom.current = zoomer;
    // The wheel zooms the drawing. Elsewhere the wall behind does not scroll
    // while the card fits the window; a description too long for the card
    // still scrolls inside it.
    const hold = (event: WheelEvent) => {
      if (zoomer.wheel(event)) return;
      for (
        let node = event.target as Element | null;
        node && node !== dialog;
        node = node.parentElement
      )
        if (
          node.scrollHeight > node.clientHeight &&
          window.getComputedStyle(node).overflowY === "auto"
        )
          return;
      if (dialog.scrollHeight <= dialog.clientHeight) event.preventDefault();
    };
    // Back, or anything else that leaves the card's history entry, closes it.
    const left = () => {
      if (!readsEntry(entryId)) finish();
    };
    dialog.addEventListener("wheel", hold, { passive: false });
    window.addEventListener("popstate", left);
    return () => {
      mounted.current = false;
      zoomer.detach();
      dialog.removeEventListener("wheel", hold);
      window.removeEventListener("popstate", left);
      dialog.close();
      // A card gone unclosed (its circuit left the wall) takes its history
      // entry along, so the next Back is not spent on it. React's
      // development rerun of this effect mounts it again at once.
      queueMicrotask(() => {
        if (
          !mounted.current &&
          !closing.current &&
          !goneBack.current &&
          readsEntry(entryId)
        )
          window.history.back();
      });
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- it opens once per card: finish reads refs, and onClosed only shows the wall card again
  }, []);

  return (
    <dialog
      ref={modal}
      className="gallery-reading"
      aria-label={entry.name}
      data-testid={`gallery-reading-${entryId}`}
      onCancel={(event) => {
        // A dialog opened from the card (its ⋯) closes alone.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        // Esc closes an open ⋯ first.
        const menu = sheet.current?.querySelector("details[open]");
        if (menu) menu.removeAttribute("open");
        else close();
      }}
      // A browser that closes the dialog itself still closes the card; a
      // dialog open again (React remounting it) is not closed.
      onClose={() => {
        if (!modal.current?.open) close();
      }}
      // The dialog sits inside a wall card: its clicks and keys stay here.
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) close();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (zoom.current?.key(event.nativeEvent)) event.preventDefault();
      }}
    >
      <div ref={sheet} className="gallery-reading-sheet" tabIndex={-1}>
        {children({
          close,
          tree: tree && <CircuitTree {...tree} />,
          links: (
            <>
              <CiteLink entry={entry} />
              <GalleryDownload entry={entry} />
            </>
          ),
        })}
      </div>
    </dialog>
  );
}
