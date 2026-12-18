import { useEffect, useRef, useState } from "react";
import "./gallery-discord.css";

const VISITED = "icm.gallery.discord.visited";

function DiscordMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17">
      <path
        fill="#5865f2"
        fillRule="evenodd"
        d="M20.32 4.37a20 20 0 0 0-4.89-1.52c-.22.38-.47.92-.65 1.34a18.6 18.6 0 0 0-5.56 0c-.18-.42-.44-.96-.66-1.34a19.9 19.9 0 0 0-4.89 1.52C.59 8.9-.24 13.3.12 17.65a19.8 19.8 0 0 0 6 3.04c.49-.65.91-1.35 1.28-2.09-.7-.26-1.38-.59-2.02-.97l.49-.38a14.43 14.43 0 0 0 12.26 0l.49.38c-.65.38-1.33.71-2.03.98.37.74.8 1.43 1.29 2.08a19.8 19.8 0 0 0 6-3.04c.43-5.05-.86-9.39-3.56-13.28ZM8 15a2.14 2.38 0 1 1 0-4.76A2.14 2.38 0 0 1 8 15Zm8 0a2.14 2.38 0 1 1 0-4.76A2.14 2.38 0 0 1 16 15Z"
      />
    </svg>
  );
}

export function useGalleryDiscord(code: string | undefined) {
  const link = useRef<HTMLAnchorElement>(null);
  const [inviting, setInviting] = useState(false);
  const href =
    code && /^[a-zA-Z0-9_-]+$/u.test(code)
      ? `https://discord.gg/${code}`
      : null;
  useEffect(() => {
    if (!href) {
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
  }, [href]);

  if (!href) return null;
  const external = { href, target: "_blank", rel: "noopener noreferrer" };
  function dismiss() {
    setInviting(false);
    link.current?.focus({ preventScroll: true });
  }
  return {
    link: (
      <a
        {...external}
        ref={link}
        onClick={() => setInviting(false)}
        className="gallery-discord-link"
        title="Bring a schematic and a question to Discord. Share the answer in Gallery Feedback."
      >
        <DiscordMark />
        Discord
      </a>
    ),
    invitation: inviting ? (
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
    ) : null,
  };
}
