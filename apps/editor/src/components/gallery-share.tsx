import { useEffect, useRef, useState } from "react";
import { galleryCardTitle } from "../gallery-sources";
import { copyText } from "./copy-text";
import "./gallery-share.css";

function publicLink(id: string) {
  const alias = "https://analog-canvas-origin.tokenzhang.com";
  const origin =
    globalThis.location?.origin === alias
      ? alias
      : "https://analog-canvas.tokenzhang.com";
  return origin + "/g/" + encodeURIComponent(id);
}

type Circuit = { id: string; name: string; author: string; fixedBy?: string[] };
type Credit = { author: string; fixers: { author: string }[] };

function shareContent(entry: Circuit, credit: Credit | undefined, url: string) {
  const { title, byline } = galleryCardTitle(entry);
  const fixers =
    credit?.fixers?.map((person) => person.author) ?? entry.fixedBy;
  const text = [
    title,
    byline !== entry.author ? byline : (credit?.author ?? byline),
    fixers?.length ? "Fixed by " + fixers.join(", ") : "",
  ]
    .filter(Boolean)
    .join(" — ")
    .replace(/[\r\n]+/gu, " ");

  const safe = text
    .replace(/[\\[\]*_`~<>|&]/gu, "\\$&")
    .replaceAll("@", "@\u200b");
  return {
    title,
    text,
    url,
    discord: safe + " " + url,
    markdown: "[" + safe + "](" + url + ")",
  };
}

function ManualShare({
  url,
  content,
  close,
}: {
  url: string;
  content: ReturnType<typeof shareContent> | undefined;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="gallery-manual"
      aria-label="Share circuit"
      onClose={close}
    >
      <label>
        Public link
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
      </label>
      {content && (
        <>
          <label>
            Markdown
            <textarea
              readOnly
              value={content.markdown}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <a
            href={
              "mailto:?subject=" +
              encodeURIComponent(content.title.replace(/[\r\n]/gu, " ")) +
              "&body=" +
              encodeURIComponent(content.text + "\n" + url)
            }
          >
            Email
          </a>
        </>
      )}
      <button type="button" onClick={() => dialog.current?.close()}>
        Close
      </button>
    </dialog>
  );
}

export function GalleryShare(
  props: { id: string } | { entry: Circuit; credit: Credit | undefined },
) {
  const url = publicLink("id" in props ? props.id : props.entry.id);
  const content =
    "entry" in props ? shareContent(props.entry, props.credit, url) : undefined;
  const [message, setMessage] = useState("");
  const [manual, setManual] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy(value: string, success: string) {
    window.clearTimeout(timer.current);
    setMessage("");
    try {
      await copyText(value);
    } catch {
      setManual(true);
      return;
    }
    setMessage(success);
    timer.current = window.setTimeout(() => setMessage(""), 1800);
  }
  async function share() {
    if (!content) return;
    if (!navigator.share) return setManual(true);
    const { title, text } = content;
    try {
      await navigator.share({ title, text, url });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setManual(true);
    }
  }
  return (
    <span className={content ? "gallery-share-row" : "gallery-copy"}>
      <button
        type="button"
        aria-label="Copy link"
        title="Copy link"
        onClick={() => void copy(url, "Link copied")}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M10 13a5 5 0 0 0 7.5.5l4-4a5 5 0 0 0-7-7l-2.3 2.3M14 11a5 5 0 0 0-7.5-.5l-4 4a5 5 0 0 0 7 7l2.3-2.3" />
        </svg>
        {content && "Copy link"}
      </button>
      {content && (
        <>
          <a
            target="_blank"
            rel="noopener noreferrer"
            href={
              "https://twitter.com/intent/tweet?" +
              new URLSearchParams({ text: content.text, url })
            }
          >
            Post on X
          </a>
          <button
            type="button"
            onClick={() => void copy(content.discord, "Copied for Discord")}
          >
            Discord
          </button>
          <button type="button" onClick={() => void share()}>
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 15V3m-5 5 5-5 5 5M5 12H3v9h18v-9h-2" />
            </svg>
            Share
          </button>
        </>
      )}
      <span role="status">{message}</span>
      {manual && (
        <ManualShare
          url={url}
          content={content}
          close={() => setManual(false)}
        />
      )}
    </span>
  );
}
