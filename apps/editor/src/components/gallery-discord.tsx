import { useEffect, useState } from "react";

import { DiscordMark } from "./product-navigation";
import { needsNavigationTip } from "./navigation-tip";
const VISITED = "icm.gallery.discord.visited";

export function useGalleryDiscord(href: string | null | undefined) {
  const [deferInvitation] = useState(needsNavigationTip);
  const [inviting, setInviting] = useState(false);

  useEffect(() => {
    if (!href || deferInvitation) {
      setInviting(false);
      return;
    }
    try {
      if (localStorage.getItem(VISITED)) return;
      // Count the visit, even if the question is ignored or the screen is narrow.
      localStorage.setItem(VISITED, "1");
      setInviting(
        window.matchMedia("(min-width: 960px) and (pointer: fine)").matches,
      );
    } catch {
      // Without a memory of visits, offer just the permanent link.
    }
  }, [href, deferInvitation]);

  if (!href) return null;
  const external = { href, target: "_blank", rel: "noopener noreferrer" };
  function dismiss() {
    setInviting(false);
    document
      .querySelector<HTMLAnchorElement>(".gallery-discord-link")
      ?.focus({ preventScroll: true });
  }
  return inviting ? (
    <div className="gallery-discord-space">
      <div
        className="gallery-discord-invitation"
        onKeyDown={(event) => {
          if (event.key === "Escape") dismiss();
        }}
      >
        <span>“Why is this transistor here?”</span>
        <a
          {...external}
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
