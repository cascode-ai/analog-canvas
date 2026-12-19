import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { DiscordMark } from "./product-navigation";
const VISITED = "icm.gallery.discord.visited";

/**
 * The Discord question between the wall's tabs and its order controls.
 * `settled`: the controls beside it have their final widths.
 */
export function useGalleryDiscord(
  href: string | null | undefined,
  settled: boolean,
) {
  const [inviting, setInviting] = useState(false);
  // Whether the question's room has been judged; it stays hidden until then.
  const [judged, setJudged] = useState(false);
  const [tabShown, setTabShown] = useState(false);
  const ask = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    setJudged(false);
    if (!href) {
      setInviting(false);
      return;
    }
    try {
      if (localStorage.getItem(VISITED)) return;
      setInviting(window.matchMedia("(pointer: fine)").matches);
    } catch {
      // Without a memory of visits, offer just the permanent link.
    }
  }, [href]);

  useEffect(() => {
    const look = () => setTabShown(document.visibilityState === "visible");
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);

  // Judged once, in a shown tab beside the settled controls: room for the
  // question counts the visit, even if ignored; no room leaves it for a
  // later visit.
  useLayoutEffect(() => {
    if (!inviting || judged || !settled || !tabShown) return;
    setJudged(true);
    if (!ask.current?.getBoundingClientRect().width) {
      setInviting(false);
      return;
    }
    try {
      localStorage.setItem(VISITED, "1");
    } catch {
      // Without storage, a later visit may ask again.
    }
  }, [inviting, judged, settled, tabShown]);

  if (!href) return null;
  const external = { href, target: "_blank", rel: "noopener noreferrer" };
  function dismiss() {
    setInviting(false);
    document
      .querySelector<HTMLAnchorElement>(".gallery-discord-link")
      ?.focus({ preventScroll: true });
  }
  return inviting ? (
    <div
      className="gallery-discord-space"
      style={judged ? undefined : { visibility: "hidden" }}
    >
      <div
        className="gallery-discord-invitation"
        onKeyDown={(event) => {
          if (event.key === "Escape") dismiss();
        }}
      >
        <span className="gallery-discord-quote">
          “Why is this transistor here?”
        </span>
        <a
          {...external}
          ref={ask}
          aria-label="Ask in #circuits on Discord"
          onClick={dismiss}
        >
          <DiscordMark />
          Ask in #circuits ↗
        </a>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss Discord invitation"
          title="Dismiss invitation"
        >
          ×
        </button>
      </div>
    </div>
  ) : null;
}
