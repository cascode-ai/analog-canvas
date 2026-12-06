/**
 * How far an opened card's drawing is zoomed (#2758): its scale, and where
 * its top-left corner sits, in CSS pixels from where it is drawn at fit.
 */
export type DrawingView = { scale: number; x: number; y: number };

/** The drawing as the card draws it. */
export const FIT: DrawingView = { scale: 1, x: 0, y: 0 };

/** The closest look: a dense drawing's labels read well before this. */
export const MOST_ZOOM = 8;

type Size = { width: number; height: number };
type Point = { x: number; y: number };

/** Keeps the zoomed drawing over its whole box: no edge comes inside it. */
function within(view: DrawingView, size: Size): DrawingView {
  return {
    scale: view.scale,
    x: Math.min(0, Math.max(size.width * (1 - view.scale), view.x)),
    y: Math.min(0, Math.max(size.height * (1 - view.scale), view.y)),
  };
}

/**
 * Zooms by `factor` about `point` (measured from the box's top-left corner),
 * which stays where it is, between fit and {@link MOST_ZOOM}.
 */
export function zoomAbout(
  view: DrawingView,
  factor: number,
  point: Point,
  size: Size,
): DrawingView {
  const scale = Math.min(MOST_ZOOM, Math.max(1, view.scale * factor));
  const grown = scale / view.scale;
  return within(
    {
      scale,
      x: point.x - (point.x - view.x) * grown,
      y: point.y - (point.y - view.y) * grown,
    },
    size,
  );
}

/** Moves a zoomed drawing with the pointer, as far as its edges allow. */
export function panBy(
  view: DrawingView,
  dx: number,
  dy: number,
  size: Size,
): DrawingView {
  return within({ ...view, x: view.x + dx, y: view.y + dy }, size);
}

/**
 * The zoom a wheel event asks for, read as d3-zoom reads it: about 1.15× a
 * mouse notch, and a trackpad pinch (Ctrl+wheel, in small steps) ten times
 * as eager.
 */
export function wheelZoom(
  event: Pick<WheelEvent, "deltaY" | "deltaMode" | "ctrlKey">,
): number {
  const step = event.deltaMode === 1 ? 0.05 : event.deltaMode === 2 ? 1 : 0.002;
  return 2 ** (-event.deltaY * step * (event.ctrlKey ? 10 : 1));
}

const KEYS = new Map([
  ["+", 1.5],
  ["=", 1.5],
  ["-", 1 / 1.5],
]);

/**
 * Lets an opened card's drawing be zoomed and moved: the wheel over it zooms
 * about the pointer, a drag moves it once zoomed, and a double-click, `0`,
 * a resize or another picture (the Reference figure) returns it to fit; `+`
 * and `-` zoom about its middle. Only a transform changes, so the browser
 * moves a picture it has drawn; it draws it again, sharp, once it settles.
 */
export function drawingZoom(dialog: HTMLDialogElement) {
  let view = FIT;
  let drawing: HTMLImageElement | null = null;
  let grip: { id: number; x: number; y: number } | null = null;
  let settle = 0;

  // The card's own drawing under `target`, or the card's drawing at all; a
  // dialog opened from the card has its own pictures.
  const find = (target?: EventTarget | null) => {
    const preview =
      target === undefined
        ? dialog.querySelector(".gallery-tile-preview")
        : target instanceof Element
          ? target.closest(".gallery-tile-preview")
          : null;
    if (!preview || preview.closest("dialog") !== dialog) return null;
    return preview.querySelector("img");
  };
  const draw = () => {
    if (!drawing) return;
    const zoomed = view.scale > 1;
    drawing.style.transform = zoomed
      ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
      : "";
    drawing.toggleAttribute("data-zoomed", zoomed);
  };
  // Another picture starts at fit; the one it replaced is put back.
  const take = (picture: HTMLImageElement) => {
    if (picture === drawing) return;
    reset();
    drawing = picture;
  };
  // Kept on its own layer while it moves, then drawn again at the new size.
  const moving = () => {
    drawing?.toggleAttribute("data-moving", true);
    window.clearTimeout(settle);
    settle = window.setTimeout(() => {
      if (!grip) drawing?.removeAttribute("data-moving");
    }, 160);
  };
  const size = (picture: HTMLImageElement) => ({
    width: picture.offsetWidth,
    height: picture.offsetHeight,
  });
  const zoom = (picture: HTMLImageElement, factor: number, at?: Point) => {
    take(picture);
    const box = size(picture);
    view = zoomAbout(
      view,
      factor,
      at ?? { x: box.width / 2, y: box.height / 2 },
      box,
    );
    moving();
    draw();
  };
  const reset = () => {
    window.clearTimeout(settle);
    grip = null;
    view = FIT;
    draw();
    drawing?.removeAttribute("data-moving");
    drawing?.removeAttribute("data-grabbed");
  };

  const down = (event: PointerEvent) => {
    const picture = find(event.target);
    if (
      !picture ||
      picture !== drawing ||
      view.scale === 1 ||
      event.button !== 0 ||
      event.pointerType === "touch"
    )
      return;
    // Captured, the release lands on the drawing even beside the card, so a
    // drag that ends there is not a click beside it.
    picture.setPointerCapture(event.pointerId);
    grip = { id: event.pointerId, x: event.clientX, y: event.clientY };
    picture.toggleAttribute("data-grabbed", true);
    moving();
  };
  const move = (event: PointerEvent) => {
    if (!drawing || grip?.id !== event.pointerId) return;
    view = panBy(
      view,
      event.clientX - grip.x,
      event.clientY - grip.y,
      size(drawing),
    );
    grip = { ...grip, x: event.clientX, y: event.clientY };
    draw();
  };
  const up = (event: PointerEvent) => {
    if (grip?.id !== event.pointerId) return;
    grip = null;
    drawing?.removeAttribute("data-grabbed");
    moving();
  };
  // A zoomed drawing moves rather than being dragged out as an image.
  const lift = (event: DragEvent) => {
    if (find(event.target) && view.scale > 1) event.preventDefault();
  };
  const fit = (event: MouseEvent) => {
    if (find(event.target)) reset();
  };
  dialog.addEventListener("pointerdown", down);
  dialog.addEventListener("pointermove", move);
  dialog.addEventListener("pointerup", up);
  dialog.addEventListener("pointercancel", up);
  dialog.addEventListener("dragstart", lift);
  dialog.addEventListener("dblclick", fit);
  window.addEventListener("resize", reset);

  return {
    /** Zooms the drawing under the wheel; false when it is not over one. */
    wheel(event: WheelEvent): boolean {
      const picture = find(event.target);
      if (!picture) return false;
      event.preventDefault();
      const shown = picture.getBoundingClientRect();
      zoom(picture, wheelZoom(event), {
        x: event.clientX - shown.left + (picture === drawing ? view.x : 0),
        y: event.clientY - shown.top + (picture === drawing ? view.y : 0),
      });
      return true;
    },
    /** `+`, `-` and `0` on the card; false for any other key. */
    key(event: KeyboardEvent): boolean {
      const target = event.target;
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !(target instanceof Element) ||
        target.closest("dialog") !== dialog ||
        target.closest("input, textarea, select, [contenteditable]")
      )
        return false;
      const picture = find();
      const factor = KEYS.get(event.key);
      if (!picture || (event.key !== "0" && !factor)) return false;
      if (factor) zoom(picture, factor);
      else reset();
      return true;
    },
    reset,
    detach() {
      reset();
      dialog.removeEventListener("pointerdown", down);
      dialog.removeEventListener("pointermove", move);
      dialog.removeEventListener("pointerup", up);
      dialog.removeEventListener("pointercancel", up);
      dialog.removeEventListener("dragstart", lift);
      dialog.removeEventListener("dblclick", fit);
      window.removeEventListener("resize", reset);
    },
  };
}
