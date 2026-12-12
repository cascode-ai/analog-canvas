import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
} from "react";

const MIN_FEEDBACK_WIDTH = 220;
const MIN_DRAWING_HEIGHT = 35;
const MAX_DRAWING_HEIGHT = 78;

function usePreference(key: string) {
  const [value, setValue] = useState(() => {
    try {
      const stored = Number(localStorage.getItem(key));
      return Number.isFinite(stored) && stored > 0 ? stored : null;
    } catch {
      return null;
    }
  });
  const save = (value: number | null) => {
    setValue(value);
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {
      /* Keep resizing even when storage is unavailable. */
    }
  };
  return [value, save] as const;
}

function Divider({
  vertical = false,
  value,
  min,
  max,
  save,
}: {
  vertical?: boolean;
  value: number;
  min: number;
  max: number;
  save: (value: number | null) => void;
}) {
  const drag = useRef<{ start: number; value: number } | null>(null);
  const resize = (next: number) =>
    save(Math.min(max, Math.max(min, Math.round(next))));
  return (
    <div
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={vertical ? "Feedback width" : "Drawing height"}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={value + (vertical ? " px" : "%")}
      tabIndex={0}
      title={
        "Drag or use " +
        (vertical ? "← →" : "↑ ↓") +
        " to resize · Double-click to reset"
      }
      onDoubleClick={() => save(null)}
      onKeyDown={(event) => {
        if (event.key === (vertical ? "ArrowLeft" : "ArrowDown"))
          resize(value + (vertical ? 16 : 5));
        else if (event.key === (vertical ? "ArrowRight" : "ArrowUp"))
          resize(value - (vertical ? 16 : 5));
        else if (event.key === "Home") resize(min);
        else if (event.key === "End") resize(max);
        else if (event.key === "Enter") save(null);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          start: vertical ? event.clientX : event.clientY,
          value,
        };
      }}
      onPointerMove={(event) => {
        const origin = drag.current;
        if (!origin || !event.currentTarget.hasPointerCapture(event.pointerId))
          return;
        const frame = event.currentTarget.closest("article");
        if (!frame) return;
        resize(
          origin.value +
            (vertical
              ? origin.start - event.clientX
              : ((event.clientY - origin.start) * 100) / frame.clientHeight),
        );
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
    />
  );
}

/** Only a deliberate resize overrides the proportions of the next drawing. */
export function ReviewWorkspace({
  entry,
  single,
  children,
}: {
  entry: string;
  single: boolean;
  children: ReactNode;
}) {
  const frame = useRef<HTMLElement>(null);
  const [preferred, resize] = usePreference("icm.review.drawingHeight");
  const [preferredWidth, setWidth] = usePreference("icm.review.feedbackWidth");
  const [aspect, setAspect] = useState(0.6);
  const [space, setSpace] = useState(0);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSpace(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const maxWidth = Math.max(MIN_FEEDBACK_WIDTH, Math.floor(space * 0.55));
  const width = Math.min(
    maxWidth,
    Math.max(
      MIN_FEEDBACK_WIDTH,
      preferredWidth ?? Math.round(Math.min(340, Math.max(230, space * 0.23))),
    ),
  );
  const automatic = Math.round(
    Math.min(72, (single ? 65 : 60) + Math.max(0, aspect - 0.6) * 20),
  );
  const percent =
    preferred &&
    preferred >= MIN_DRAWING_HEIGHT &&
    preferred <= MAX_DRAWING_HEIGHT
      ? preferred
      : automatic;
  function measure() {
    const images =
      frame.current?.querySelectorAll<HTMLImageElement>(".review-cols img");
    if (!images) return;
    const ratios = Array.from(images, (img) =>
      img.naturalWidth ? img.naturalHeight / img.naturalWidth : 0,
    );
    setAspect(Math.max(0, ...ratios));
  }

  return (
    <article
      ref={frame}
      className={single ? "review-item single" : "review-item"}
      data-entry={entry}
      onLoadCapture={measure}
      onErrorCapture={measure}
      style={
        {
          "--feedback-width": width + "px",
          gridTemplateRows: `minmax(0,${percent}fr) 18px minmax(0,${100 - percent}fr)`,
        } as CSSProperties
      }
    >
      {children}

      <div className="review-side-split">
        <Divider
          vertical
          value={width}
          min={MIN_FEEDBACK_WIDTH}
          max={maxWidth}
          save={setWidth}
        />
      </div>
      <div className="review-split">
        <Divider
          value={percent}
          min={MIN_DRAWING_HEIGHT}
          max={MAX_DRAWING_HEIGHT}
          save={resize}
        />
        <button
          type="button"
          aria-label="Reset drawing height"
          title="Reset drawing height"
          onClick={() => resize(null)}
        >
          ↺
        </button>
      </div>
    </article>
  );
}
