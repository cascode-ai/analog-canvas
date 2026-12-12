import { useRef, useState, type ReactNode } from "react";

const key = "icm.review.drawingHeight";
const min = 35,
  max = 78;
const clamp = (percent: number) =>
  Math.min(max, Math.max(min, Math.round(percent)));

function preference() {
  try {
    const stored = Number(localStorage.getItem(key));
    return stored >= min && stored <= max ? stored : null;
  } catch {
    return null;
  }
}

/** Only a deliberate resize overrides the proportions of the next drawing. */
export function ReviewWorkspace({
  entry,
  single,
  folded,
  expanded,
  children,
}: {
  entry: string;
  single: boolean;
  folded: boolean;
  expanded: boolean;
  children: ReactNode;
}) {
  const frame = useRef<HTMLElement>(null);
  const [preferred, setPreferred] = useState(preference);
  const [aspect, setAspect] = useState(0.6);
  const drag = useRef<{ start: number; percent: number } | null>(null);
  const automatic = Math.round(
    Math.min(72, (single ? 65 : 60) + Math.max(0, aspect - 0.6) * 20),
  );
  const percent = preferred ?? automatic;
  function resize(value: number | null) {
    setPreferred(value);
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {
      /* Resizing still works for this drawing. */
    }
  }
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
      className={
        "review-item" +
        (single ? " single" : "") +
        (folded ? " side-folded" : "")
      }
      data-entry={entry}
      data-expanded={expanded}
      onLoadCapture={measure}
      onErrorCapture={measure}
      style={{
        gridTemplateRows: `minmax(0,${percent}fr) 18px minmax(0,${100 - percent}fr)`,
      }}
    >
      {children}
      <div className="review-split">
        <div
          role="separator"
          aria-label="Drawing height"
          aria-valuenow={percent}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuetext={percent + "%"}
          tabIndex={0}
          title="Drag or use ↑ ↓ to resize · Double-click to reset"
          onDoubleClick={() => resize(null)}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp") resize(clamp(percent - 5));
            else if (event.key === "ArrowDown") resize(clamp(percent + 5));
            else if (event.key === "Home") resize(min);
            else if (event.key === "End") resize(max);
            else if (event.key === "Enter") resize(null);
            else return;
            event.preventDefault();
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { start: event.clientY, percent };
          }}
          onPointerMove={(event) => {
            const height = frame.current?.clientHeight;
            if (
              !drag.current ||
              !height ||
              !event.currentTarget.hasPointerCapture(event.pointerId)
            )
              return;
            resize(
              clamp(
                drag.current.percent +
                  ((event.clientY - drag.current.start) * 100) / height,
              ),
            );
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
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
