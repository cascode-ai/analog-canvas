import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { ReviewMark } from "../review-queue";
import { useReviewExpansion } from "./review-expand";

type Frame = { left: number; top: number; width: number; height: number };
type View = { scale: number; x: number; y: number };
type Drag =
  | { kind: "draw"; startX: number; startY: number }
  | { kind: "pan"; startX: number; startY: number; from: View };

const FIT: View = { scale: 1, x: 0, y: 0 };
const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** A spot of a picture, in fractions of its size. */
export type PictureBox = Omit<ReviewMark, "side">;

/** A numbered place on the picture that a piece of feedback points at. */
export interface PicturePin {
  key: string;
  box: PictureBox;
  /** Its number in the feedback list; a draft has none. */
  label: number | null;
  tone: "issue" | "comment" | "draft";
  selected?: boolean;
}

const EMPTY_GEOMETRY = {
  boxes: new Map<string, PictureBox>(),
  view: null,
};

/**
 * Where each device sits in one of our drawings: its symbol's box, by
 * instance id, read off the same SVG the picture shows. The SVG is laid
 * out off screen to measure, without its styles, scripts or handlers.
 */
export function useInstanceBoxes(
  src: string,
  fetchLike: typeof fetch = fetch,
): {
  boxes: ReadonlyMap<string, PictureBox>;
  /** The drawing's own coordinates the picture shows (its viewBox). */
  view: { x: number; y: number; w: number; h: number } | null;
} {
  const [geometry, setGeometry] = useState<{
    src: string;
    boxes: ReadonlyMap<string, PictureBox>;
    view: PictureBox | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchLike(src, { credentials: "same-origin" })
      .then((response) => (response.ok ? response.text() : null))
      .then((text) => {
        if (cancelled || !text || typeof DOMParser === "undefined") return;
        const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
        for (const element of parsed.querySelectorAll(
          "script, style, foreignObject, image",
        ))
          element.remove();
        for (const element of parsed.querySelectorAll("*"))
          for (const attribute of [...element.attributes])
            if (attribute.name.toLowerCase().startsWith("on"))
              element.removeAttribute(attribute.name);
        const svg = parsed.documentElement;
        if (svg.nodeName.toLowerCase() !== "svg") return;
        const host = document.createElement("div");
        host.style.cssText =
          "position:absolute;left:-10000px;top:0;width:800px;visibility:hidden";
        host.append(document.importNode(svg, true));
        document.body.append(host);
        const placed = host.querySelector("svg")!;
        const view = placed.viewBox.baseVal;
        const next = new Map<string, PictureBox>();
        if (view && view.width > 0 && view.height > 0)
          for (const group of placed.querySelectorAll<SVGGraphicsElement>(
            "g[data-symbol-id][data-object-id]",
          )) {
            const box = group.getBBox();
            const pad = 4;
            const x = clamp((box.x - pad - view.x) / view.width);
            const y = clamp((box.y - pad - view.y) / view.height);
            next.set(group.dataset.objectId!, {
              x,
              y,
              w: clamp((box.x + box.width + pad - view.x) / view.width) - x,
              h: clamp((box.y + box.height + pad - view.y) / view.height) - y,
            });
          }
        host.remove();
        setGeometry({
          src,
          boxes: next,
          view:
            view && view.width > 0 && view.height > 0
              ? { x: view.x, y: view.y, w: view.width, h: view.height }
              : null,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [src, fetchLike]);
  return geometry?.src === src ? geometry : EMPTY_GEOMETRY;
}

/**
 * Review uses explicit tools. Other picture hosts retain their existing drag
 * gestures. Positions are fractions of the image under the current transform.
 */
export function MarkablePicture({
  src,
  alt,
  side,
  marks,
  shown = null,
  highlight = null,
  hints = [],
  onAdd,
  onOpen,
  zoomed = false,
  inspectable = false,
  focusRequest,
  pins = [],
  onPin,
  onUnavailable,
  onReady,
  devices,
  onPick,
}: {
  /** Feedback's numbered places; choosing a number calls `onPin`. */
  pins?: readonly PicturePin[];
  onPin?: (key: string) => void;
  onUnavailable?: () => void;
  onReady?: () => void;
  /** Each device's box by instance: a click on one picks it, beside them none. */
  devices?: ReadonlyMap<string, PictureBox>;
  onPick?: (instanceId: string | null) => void;
  src: string;
  alt: string;
  side: ReviewMark["side"];
  /** The reviewer's own boxes on both pictures, numbered in this order. */
  marks: readonly ReviewMark[];
  /** Another review's boxes, while the reader points at that review. */
  shown?: readonly ReviewMark[] | null;
  /** The device lit in the netlists, where it sits in this picture. */
  highlight?: PictureBox | null;
  /** What the layout checks found, while the reader points at them. */
  hints?: readonly PictureBox[];
  onAdd?: (mark: ReviewMark) => void;
  onOpen?: () => void;
  zoomed?: boolean;
  inspectable?: boolean;
  /** Each explicit inspection can reveal the same device again after panning. */
  focusRequest?: object | string | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { expanded, setExpanded } = useReviewExpansion(box);
  const [tool, setTool] = useState<"Select" | "Pan" | "Box">("Select");
  const active = tool === "Box" && !onAdd ? "Select" : tool;
  const image = useRef<HTMLImageElement>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const unavailable = src === failedSrc;
  const [view, setView] = useState<View>(FIT);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [draft, setDraft] = useState<ReviewMark | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const fitted = view === FIT;

  // Another picture starts fitted.
  useEffect(() => setView(FIT), [src]);

  // Where the picture sits in its box, unzoomed: the boxes' frame.
  const measure = () => {
    const img = image.current;
    if (img && img.offsetWidth > 0)
      setFrame({
        left: img.offsetLeft,
        top: img.offsetTop,
        width: img.offsetWidth,
        height: img.offsetHeight,
      });
  };
  useLayoutEffect(() => {
    measure();
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [src]);

  // Follow a row or feedback target without changing the reader's zoom.
  const focus =
    pins.find((pin) => pin.selected)?.box ??
    highlight ??
    pins.find((pin) => pin.tone === "draft")?.box;
  const centerX = focus && focus.x + focus.w / 2;
  const centerY = focus && focus.y + focus.h / 2;
  useLayoutEffect(() => {
    const panel = box.current;
    if (!inspectable || !panel || !frame || centerX == null || centerY == null)
      return;
    const width = panel.clientWidth,
      height = panel.clientHeight;
    setView((current) => {
      if (current === FIT) return current;
      const x = (frame.left + frame.width * centerX) * current.scale;
      const y = (frame.top + frame.height * centerY) * current.scale;
      if (
        x + current.x >= 0 &&
        x + current.x < width &&
        y + current.y >= 32 &&
        y + current.y < height
      )
        return current;
      return { scale: current.scale, x: width / 2 - x, y: height / 2 - y };
    });
  }, [inspectable, frame, centerX, centerY, focusRequest]);

  // The wheel zooms at the pointer and must not scroll the page meanwhile;
  // inline, at the fitted size, turning it away scrolls the page as before.
  useEffect(() => {
    const element = box.current;
    if (!element || unavailable) return;
    const onWheel = (event: WheelEvent) => {
      const current = viewRef.current;
      if (!zoomed && current === FIT && event.deltaY >= 0) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const scale = Math.min(
        12,
        Math.max(1, current.scale * Math.exp(-event.deltaY * 0.0015)),
      );
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      setView(
        scale === 1
          ? FIT
          : {
              scale,
              x: px - ((px - current.x) * scale) / current.scale,
              y: py - ((py - current.y) * scale) / current.scale,
            },
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomed, unavailable]);

  // Feedback on the same device shares a label position.
  const pinLabels = new Map<string, { box: PictureBox; pins: PicturePin[] }>();
  for (const pin of pins) {
    if (pin.label === null) continue;
    const position = pin.box.x + ":" + pin.box.y;
    const group = pinLabels.get(position) ?? { box: pin.box, pins: [] };
    group.pins.push(pin);
    pinLabels.set(position, group);
  }

  /** The pointer as a fraction of the picture as drawn now. */
  const fractionAt = (clientX: number, clientY: number) => {
    const rect = image.current!.getBoundingClientRect();
    return {
      x: clamp((clientX - rect.left) / rect.width),
      y: clamp((clientY - rect.top) / rect.height),
    };
  };
  const drawing = (shift: boolean) =>
    !!onAdd && (shift || (inspectable ? active === "Box" : !zoomed && fitted));
  const pans = inspectable ? active === "Pan" || !fitted : zoomed || !fitted;

  return (
    <div
      ref={box}
      className={`review-pic${zoomed ? " zoomed" : ""}`}
      data-drawing={!unavailable && drawing(false) ? "true" : undefined}
      data-panning={
        !unavailable && pans && !drawing(false) ? "true" : undefined
      }
      // How to use it, without taking room beside it.
      title={
        inspectable
          ? "Wheel zooms · double-click fits"
          : zoomed || unavailable
            ? undefined
            : !fitted
              ? `Wheel zooms · drag pans${onAdd ? " · Shift-drag boxes a spot" : ""} · double-click fits`
              : onPick
                ? `Click a device to point at it${onAdd ? " · drag to box a spot" : ""} · wheel zooms`
                : onAdd
                  ? "Wheel zooms · drag to box a spot · click to open large"
                  : "Wheel zooms · click to open large"
      }
      onPointerDown={(event) => {
        if (
          unavailable ||
          event.button !== 0 ||
          !image.current ||
          (!event.isPrimary && event.pointerType)
        )
          return;
        if (inspectable && !drawing(event.shiftKey) && !pans && !onPick) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag(
          drawing(event.shiftKey)
            ? { kind: "draw", startX: event.clientX, startY: event.clientY }
            : pans
              ? {
                  kind: "pan",
                  startX: event.clientX,
                  startY: event.clientY,
                  from: view,
                }
              : { kind: "draw", startX: event.clientX, startY: event.clientY },
        );
      }}
      onPointerMove={(event) => {
        if (
          !drag ||
          (inspectable && drag.kind === "draw" && !drawing(event.shiftKey))
        )
          return;
        if (drag.kind === "pan") {
          setView({
            ...drag.from,
            x: drag.from.x + event.clientX - drag.startX,
            y: drag.from.y + event.clientY - drag.startY,
          });
          return;
        }
        const a = fractionAt(drag.startX, drag.startY);
        const b = fractionAt(event.clientX, event.clientY);
        setDraft({
          side,
          x: Math.min(a.x, b.x),
          y: Math.min(a.y, b.y),
          w: Math.abs(a.x - b.x),
          h: Math.abs(a.y - b.y),
        });
      }}
      onPointerUp={(event) => {
        const was = drag;
        setDrag(null);
        setDraft(null);
        if (!was) return;
        const moved =
          Math.abs(event.clientX - was.startX) +
          Math.abs(event.clientY - was.startY);
        // A click picks the smallest device under it, or none beside them.
        if (moved < 6 && onPick && image.current) {
          const rect = image.current.getBoundingClientRect();
          const x = (event.clientX - rect.left) / rect.width;
          const y = (event.clientY - rect.top) / rect.height;
          let picked: string | null = null;
          let area = Infinity;
          for (const [id, each] of devices ?? [])
            if (
              x >= each.x &&
              x <= each.x + each.w &&
              y >= each.y &&
              y <= each.y + each.h &&
              each.w * each.h < area
            ) {
              picked = id;
              area = each.w * each.h;
            }
          if (picked) setExpanded(false);
          onPick(picked);
          return;
        }
        if (was.kind !== "draw") return;
        if (moved < 6) {
          if (!zoomed && fitted) onOpen?.();
          return;
        }
        if (draft && onAdd && draft.w > 0.005 && draft.h > 0.005) {
          setExpanded(false);
          onAdd(draft);
          setTool("Select");
        }
      }}
      onPointerCancel={() => {
        setDrag(null);
        setDraft(null);
      }}
      onDoubleClick={() => setView(FIT)}
    >
      <div
        className="review-pic-stage"
        style={
          view === FIT
            ? undefined
            : {
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
              }
        }
      >
        <img
          ref={image}
          src={src}
          alt={alt}
          draggable={false}
          hidden={unavailable}
          onLoad={() => {
            setFailedSrc(null);
            onReady?.();
            measure();
          }}
          onError={() => {
            setFrame(null);
            setFailedSrc(src);
            onUnavailable?.();
          }}
        />
        {unavailable ? (
          <p role="status" className="review-picture-unavailable">
            {side === "original"
              ? "Reference image unavailable."
              : "Canvas schematic unavailable."}
          </p>
        ) : frame ? (
          <div
            className="review-marks"
            style={{
              left: frame.left,
              top: frame.top,
              width: frame.width,
              height: frame.height,
            }}
          >
            {marks.map((mark, index) =>
              mark.side === side ? (
                <MarkBox key={`own-${index}`} mark={mark} label={index + 1} />
              ) : null,
            )}
            {(shown ?? []).map((mark, index) =>
              mark.side === side ? (
                <MarkBox
                  key={`shown-${index}`}
                  mark={mark}
                  label={index + 1}
                  other
                />
              ) : null,
            )}
            {highlight ? (
              <span
                className="review-lit"
                data-testid="review-lit"
                style={{
                  left: `${highlight.x * 100}%`,
                  top: `${highlight.y * 100}%`,
                  width: `${highlight.w * 100}%`,
                  height: `${highlight.h * 100}%`,
                }}
              />
            ) : null}
            {hints.map((hint, index) => (
              <span
                key={`hint-${index}`}
                className="review-hint-box"
                style={{
                  left: `${hint.x * 100}%`,
                  top: `${hint.y * 100}%`,
                  width: `${hint.w * 100}%`,
                  height: `${hint.h * 100}%`,
                }}
              />
            ))}
            {pins.map((pin) => (
              <span
                key={pin.key}
                aria-hidden="true"
                className={`review-pin is-${pin.tone}${pin.selected ? " on" : ""}`}
                style={{
                  left: `${pin.box.x * 100}%`,
                  top: `${pin.box.y * 100}%`,
                  width: `${pin.box.w * 100}%`,
                  height: `${pin.box.h * 100}%`,
                }}
              />
            ))}
            {[...pinLabels].map(([position, group]) => (
              <span
                key={position}
                className="review-pin-labels"
                style={{
                  transform:
                    "scale(" + 1 / view.scale + ") translate(-10px,-10px)",
                  left: `${group.box.x * 100}%`,
                  top: `${group.box.y * 100}%`,
                }}
              >
                {group.pins.map((pin) => (
                  <button
                    key={pin.key}
                    type="button"
                    className={`review-pin-button is-${pin.tone}`}
                    aria-label={`Feedback ${pin.label}`}
                    aria-pressed={pin.selected}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      setExpanded(false);
                      onPin?.(pin.key);
                    }}
                  >
                    {pin.label}
                  </button>
                ))}
              </span>
            ))}
            {draft ? <MarkBox mark={draft} label={null} /> : null}
          </div>
        ) : null}
      </div>
      {inspectable && !unavailable ? (
        <div
          role="group"
          aria-label={alt + " tools"}
          className="review-tools review-picture-tools"
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {(["Select", "Pan", "Box"] as const).map((mode) =>
            mode === "Box" && !onAdd ? null : (
              <button
                key={mode}
                type="button"
                aria-pressed={mode === active}
                onClick={() => setTool(mode)}
              >
                {mode}
              </button>
            ),
          )}
          <button
            type="button"
            aria-label="Fit"
            data-testid={fitted ? undefined : "review-pic-fit"}
            onClick={() => setView(FIT)}
          >
            {fitted ? "" : Math.round(view.scale * 100) + "% · "}Fit
          </button>
          <button
            type="button"
            aria-label={expanded ? "Restore drawing" : "Enlarge drawing"}
            title={expanded ? "Restore drawing (Esc)" : "Enlarge drawing"}
            aria-pressed={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path
                d={
                  expanded
                    ? "M1 6H6V1M10 15V10H15M1 10H6V15M10 1V6H15"
                    : "M2 6V2H6M10 2H14V6M2 10V14H6M10 14H14V10"
                }
              />
            </svg>
          </button>
        </div>
      ) : !unavailable && !zoomed && !fitted ? (
        <button
          type="button"
          className="review-pic-fit"
          data-testid="review-pic-fit"
          // A press here is the button's, never a pan or a box.
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => setView(FIT)}
        >
          {Math.round(view.scale * 100)}% · Fit
        </button>
      ) : null}
    </div>
  );
}

function MarkBox({
  mark,
  label,
  other = false,
}: {
  mark: ReviewMark;
  label: number | null;
  other?: boolean;
}) {
  return (
    <span
      className={`review-mark${other ? " other" : ""}`}
      style={{
        left: `${mark.x * 100}%`,
        top: `${mark.y * 100}%`,
        width: `${mark.w * 100}%`,
        height: `${mark.h * 100}%`,
      }}
    >
      {label === null ? null : <b>{label}</b>}
    </span>
  );
}
