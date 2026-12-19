import { useEffect, useRef, useState, type FocusEvent } from "react";
import { createPortal } from "react-dom";
import { profileChanged, useProfileEpoch } from "./portfolio-visibility";

const singular: Record<string, string> = {
  circuits: "circuit",
  reuses: "reuse",
  fixes: "fix",
  reviews: "review",
};
type Preview = {
  username: string;
  displayName: string;
  affiliation?: string;
  counts: { circuits: number; reuses: number; fixes: number; reviews: number };
};

export function PublicAuthor({
  author,
  username,
  compact = false,
}: {
  author: string;
  username: string;
  compact?: boolean;
}) {
  const epoch = useProfileEpoch();
  const [anchor, show] = useState<HTMLElement | null>(null);
  const [preview, set] = useState<Preview>();
  const hideTimer = useRef<number>(0);
  const action = useRef<HTMLAnchorElement>(null);
  const href = "/@" + username;
  function keep() {
    window.clearTimeout(hideTimer.current);
  }
  function dismiss() {
    keep();
    show(null);
    set(undefined);
  }
  function leave() {
    keep();
    hideTimer.current = window.setTimeout(dismiss, 160);
  }
  useEffect(() => {
    show(null);
    set(undefined);
    return keep;
  }, [epoch, username]);
  useEffect(() => {
    if (!anchor) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch("/api/gallery/portfolio/" + username + "?preview=1", {
        cache: "no-store",
        signal: controller.signal,
      })
        .then(async (response) => {
          if (response.status === 404 && !controller.signal.aborted) {
            dismiss();
            profileChanged();
            return;
          }
          if (!response.ok) return;
          const data = (await response.json()) as Preview;
          if (!controller.signal.aborted && data.counts) set(data);
        })
        .catch(() => {
          /* Public attribution remains usable during outages. */
        });
    }, 350);
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (document.activeElement === action.current) anchor?.focus();
      dismiss();
    }
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [anchor, username]);
  const props = {
    className: "credit-author",
    "aria-label": author + " @" + username,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") {
        keep();
        show(event.currentTarget);
      }
    },
    onPointerLeave: leave,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(":focus-visible")) {
        keep();
        show(event.currentTarget);
      }
    },
    onBlur: leave,
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === "Tab" && !event.shiftKey && action.current) {
        event.preventDefault();
        action.current.focus();
      }
    },
  };
  const rect = anchor?.getBoundingClientRect();
  return (
    <>
      {compact ? (
        <button
          {...props}
          role="link"
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            window.location.assign(href);
          }}
        >
          {author}
        </button>
      ) : (
        <a {...props} href={href}>
          {author}
        </a>
      )}
      {preview &&
        rect &&
        anchor &&
        createPortal(
          <aside
            className="credit-preview"
            aria-label="Profile preview"
            style={{
              left: Math.max(8, Math.min(rect.left, innerWidth - 302)),
              top:
                rect.bottom + 177 < innerHeight
                  ? rect.bottom + 5
                  : Math.max(5, rect.top - 170),
            }}
            onPointerEnter={keep}
            onPointerLeave={leave}
            onFocus={keep}
            onBlur={leave}
          >
            <strong>{preview.displayName}</strong>{" "}
            <span>@{preview.username}</span>
            {preview.affiliation && <p>{preview.affiliation}</p>}
            <div>
              {Object.entries(preview.counts)
                .filter(([, n]) => n > 0)
                .map(([label, n]) => (
                  <a
                    key={label}
                    className="credit-author"
                    href={href + "#" + label}
                    onClick={(event) => {
                      if (compact) event.stopPropagation();
                    }}
                  >
                    <b>{n}</b> {n === 1 ? singular[label] : label}
                  </a>
                ))}
            </div>
            <a
              className="credit-author"
              href={href}
              ref={action}
              onClick={(event) => {
                if (compact) event.stopPropagation();
              }}
            >
              View profile
            </a>
          </aside>,
          anchor.closest("dialog") ?? document.body,
        )}
    </>
  );
}
