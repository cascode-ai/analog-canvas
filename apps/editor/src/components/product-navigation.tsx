import {
  useEffect,
  useId,
  useState,
  type ComponentProps,
  type MouseEventHandler,
} from "react";
import { BugReportLink } from "./bug-report-link";
import { latestChangeLabel, useWhatsNewUnread } from "./whats-new";
import {
  SITE_BOARDS_PATH,
  SITE_CHANGE_LOG_PATH,
  SITE_PLUGINS_PATH,
  SITE_REPOSITORY_URL,
} from "./site-resource-links";

export function ProductNavigation({
  editorHref,
  openGallery,
  brandDot = true,
}: {
  editorHref?: string;
  openGallery?: MouseEventHandler<HTMLAnchorElement>;
  /** False where the header's own What's new link carries the page's dot. */
  brandDot?: boolean;
}) {
  const id = useId();
  const unread = useWhatsNewUnread();

  const target = openGallery ? "_blank" : undefined;
  return (
    <>
      <button
        type="button"
        className="product-brand"
        popoverTarget={id}
        aria-label={
          unread && brandDot
            ? "Analog Canvas menu, What's new unread"
            : "Analog Canvas menu"
        }
      >
        <span className="app-brand-mark" aria-hidden="true" />
        <strong>Analog Canvas</strong> ▾
        {unread && brandDot ? (
          <span className="whats-new-dot" aria-hidden="true" />
        ) : null}
      </button>
      <nav
        popover="auto"
        id={id}
        className="product-panel product-menu"
        aria-label="Analog Canvas"
      >
        <a
          className="whats-new-item"
          href={SITE_CHANGE_LOG_PATH}
          aria-label={
            unread ? `What's new, unread, ${latestChangeLabel}` : undefined
          }
          target={target}
          rel="noreferrer"
        >
          What's new
          <small>{latestChangeLabel}</small>
          {unread ? (
            <span className="whats-new-dot" aria-hidden="true" />
          ) : null}
        </a>
        {[
          ["/new", "Quick tour"],
          [SITE_PLUGINS_PATH, "Plugins"],
          [SITE_BOARDS_PATH, "Boards"],
        ].map(([href, label]) => (
          <a key={href} href={href} target={target} rel="noreferrer">
            {label}
          </a>
        ))}

        <hr />
        <DiscordLink className="menu-discord">
          <DiscordMark />
          Discord · ask in #circuits
        </DiscordLink>
        {[
          ["#contributing", "Contribute on GitHub"],
          ["#readme", "About Analog Canvas"],
        ].map(([fragment, label]) => (
          <a
            key={fragment}
            href={SITE_REPOSITORY_URL + fragment}
            target="_blank"
            rel="noreferrer"
          >
            {label}
          </a>
        ))}
      </nav>
      <nav className="product-routes" aria-label="Workspace">
        <a
          href="/"
          onClick={openGallery}
          aria-label={openGallery ? "Back to the gallery" : undefined}
          data-testid="header-gallery-link"
          aria-current={editorHref ? "page" : undefined}
        >
          Gallery
        </a>
        {!editorHref ? (
          <span aria-current="page">Editor</span>
        ) : (
          <a href={editorHref} data-testid="gallery-editor-switch">
            Editor
          </a>
        )}
      </nav>
    </>
  );
}

export function discordInviteUrl() {
  const code =
    typeof document !== "undefined" &&
    document.querySelector<HTMLMetaElement>(
      'meta[name="canvas-discord-invite"]',
    )?.content;
  return code && /^[a-zA-Z0-9_-]+$/u.test(code)
    ? `https://discord.gg/${code}`
    : null;
}

function discordChannelUrl() {
  const channel = document.querySelector<HTMLMetaElement>(
    'meta[name="canvas-discord-channel"]',
  )?.content;
  return channel && /^\d+\/\d+$/u.test(channel)
    ? `https://discord.com/channels/${channel}`
    : null;
}

const INVITE_OPENED = "icm.discord.invite-opened";
const INVITE_OPENED_EVENT = "icm:discord-invite-opened";

function inviteOpened(): boolean {
  try {
    return localStorage.getItem(INVITE_OPENED) !== null;
  } catch {
    return false;
  }
}

function rememberInviteOpened(): void {
  // After the click: the browser reads the link's address once the click's
  // handlers are done, and this visit must still get the invite.
  setTimeout(() => {
    try {
      localStorage.setItem(INVITE_OPENED, "1");
    } catch {
      // Without storage every visit gets the invite.
    }
    window.dispatchEvent(new Event(INVITE_OPENED_EVENT));
  });
}

/**
 * A link into Discord, absent without an invite. It opens the invite until
 * this browser has opened it once, then #circuits itself. Canvas cannot tell
 * who joined, so `join` keeps the invite for those who have yet to.
 */
export function DiscordLink({
  join = false,
  onClick,
  ...link
}: Omit<ComponentProps<"a">, "href" | "target" | "rel" | "onAuxClick"> & {
  join?: boolean;
}) {
  const [opened, setOpened] = useState(inviteOpened);
  useEffect(() => {
    const update = () => setOpened(inviteOpened());
    window.addEventListener("storage", update);
    window.addEventListener(INVITE_OPENED_EVENT, update);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener(INVITE_OPENED_EVENT, update);
    };
  }, []);
  const invite = discordInviteUrl();
  if (!invite) return null;
  const channel = opened && !join ? discordChannelUrl() : null;
  return (
    <a
      {...link}
      href={channel ?? invite}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        if (!channel) rememberInviteOpened();
        onClick?.(event);
      }}
      onAuxClick={(event) => {
        if (!channel && event.button === 1) rememberInviteOpened();
      }}
    />
  );
}

export function DiscordMark() {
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

/** The Agent's four-point star, the same in the Gallery and Editor headers. */
export function AgentMark({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <path
        d="M8 1.5 9.4 6.6 14.5 8 9.4 9.4 8 14.5 6.6 9.4 1.5 8 6.6 6.6Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** "Presented by TokenZhang", the middle of the Gallery and Editor headers.
 * A native host opens the link itself; an unlinked shell shows it as text. */
export function PresenterCredit({
  linked = true,
  onOpenExternalLink,
}: {
  linked?: boolean;
  onOpenExternalLink?: ((target: "owner") => void) | undefined;
}) {
  return (
    <div className="tokenzhang-credit">
      <span className="tokenzhang-credit-kicker">Presented by</span>
      <a
        className="tokenzhang-link"
        data-native-external-link={onOpenExternalLink ? "owner" : undefined}
        href={
          linked || onOpenExternalLink ? "https://tokenzhang.com" : undefined
        }
        onClick={
          onOpenExternalLink
            ? (event) => {
                event.preventDefault();
                onOpenExternalLink("owner");
              }
            : undefined
        }
        target="_blank"
        rel="noreferrer"
        aria-label="TokenZhang"
        title="Presented by TokenZhang"
      >
        <img
          className="tokenzhang-link-icon"
          src="/tokenzhang-favicon.png"
          alt=""
          width={16}
          height={16}
        />
        <span className="tokenzhang-link-label">TokenZhang</span>
      </a>
    </div>
  );
}

export function CommunityLinks({
  surface,
  onOpenExternalLink,
}: {
  surface: "editor" | "gallery";
  onOpenExternalLink?: ((target: "repository") => void) | undefined;
}) {
  return (
    <nav aria-label="Community" className="community-links">
      {!import.meta.env?.ICM_DESKTOP && !onOpenExternalLink && (
        <BugReportLink testId={surface + "-report-bug"} />
      )}
      <a
        className="app-repository-link"
        data-testid={surface + "-repository-link"}
        href={SITE_REPOSITORY_URL}
        data-native-external-link={
          onOpenExternalLink ? "repository" : undefined
        }
        onClick={
          onOpenExternalLink
            ? (event) => {
                event.preventDefault();
                onOpenExternalLink("repository");
              }
            : undefined
        }
        target="_blank"
        rel="noreferrer"
        aria-label="GitHub repository"
        title="GitHub repository"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="currentColor"
            d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.87c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.35 1.09 2.92.83.09-.65.35-1.09.64-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02A9.6 9.6 0 0 1 12 6.82a9.6 9.6 0 0 1 2.5.34c1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.39.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.56 4.93.36.31.68.92.68 1.85v2.77c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"
          />
        </svg>
      </a>
      {!import.meta.env?.ICM_DESKTOP && !onOpenExternalLink && (
        <DiscordLink
          className="gallery-discord-link"
          aria-label="Discord"
          title="Bring a schematic and a question to Discord. Share the answer in Gallery Feedback."
        >
          <DiscordMark />
        </DiscordLink>
      )}
    </nav>
  );
}
