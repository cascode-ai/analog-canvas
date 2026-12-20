import { useEffect, useRef, useState } from "react";
import { galleryCardTitle } from "../gallery-sources";
import "./gallery-share.css";

function publicLink(id: string) {
  const alias = "https://analog-canvas-origin.tokenzhang.com";
  const origin =
    globalThis.location?.origin === alias
      ? alias
      : "https://analog-canvas.tokenzhang.com";
  return origin + "/g/" + encodeURIComponent(id);
}

type Circuit = {
  id: string;
  name: string;
  author: string;
  description?: string;
  fixedBy?: string[];
  previewRevision?: string;
};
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

  const description = entry.description?.replace(/[\r\n]+/gu, " ").trim();
  const creditedByline =
    (byline !== entry.author ? byline : (credit?.author ?? byline)) ??
    entry.author;
  return {
    title,
    plain: [text, description, url].filter(Boolean).join("\n"),
    html: [
      `<p><a href="${url}">${escapeHtml(title)}</a></p>`,
      `<p>${escapeHtml(creditedByline)}</p>`,
      description ? `<p>${escapeHtml(description)}</p>` : "",
    ]
      .filter(Boolean)
      .join(""),
    previewUrl: entry.previewRevision?.match(/^[a-f0-9]{64}$/u)
      ? `${url}/social-${entry.previewRevision}.png`
      : undefined,
  };
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>'"]/gu,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&#39;",
        '"': "&quot;",
      })[character]!,
  );
}

async function writeShareClipboard(
  content: ReturnType<typeof shareContent>,
): Promise<string> {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard || typeof ClipboardItem === "undefined" || !clipboard.write)
    throw new Error("Rich clipboard is unavailable.");
  const data: Record<string, Blob | Promise<Blob>> = {
    "text/plain": Promise.resolve(
      new Blob([content.plain], { type: "text/plain" }),
    ),
    "text/html": Promise.resolve(
      new Blob([content.html], { type: "text/html" }),
    ),
  };
  if (content.previewUrl) {
    data["image/png"] = fetch(content.previewUrl).then(async (response) => {
      if (!response.ok) throw new Error("Preview image unavailable.");
      return response.blob();
    });
  }
  try {
    await clipboard.write([new ClipboardItem(data)]);
    return content.previewUrl
      ? "Copied text, link and image"
      : "Copied text and link";
  } catch (error) {
    if (!content.previewUrl) throw error;
    await clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([content.plain], { type: "text/plain" }),
        "text/html": new Blob([content.html], { type: "text/html" }),
      }),
    ]);
    return "Copied text and link";
  }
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
        Public circuit link
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
      </label>
      {content && (
        <p>
          Select the link above to copy the public circuit address. Your browser
          could not write the rich share package.
        </p>
      )}
      <button type="button" onClick={() => dialog.current?.close()}>
        Close
      </button>
    </dialog>
  );
}

export function GalleryShare(
  props:
    | { id: string }
    | { entry: Circuit; credit: Credit | undefined; compact?: boolean },
) {
  const url = publicLink("id" in props ? props.id : props.entry.id);
  const content =
    "entry" in props ? shareContent(props.entry, props.credit, url) : undefined;
  const compact = "entry" in props ? props.compact === true : !content;
  const [message, setMessage] = useState("");
  const [manual, setManual] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function share() {
    window.clearTimeout(timer.current);
    setMessage("");
    try {
      if (!content) throw new Error("Share content unavailable.");
      setMessage(await writeShareClipboard(content));
    } catch {
      setManual(true);
      return;
    }
    timer.current = window.setTimeout(() => setMessage(""), 2200);
  }
  return (
    <span className={compact ? "gallery-copy" : "gallery-share-row"}>
      <button
        type="button"
        aria-label="Share circuit"
        title="Share circuit"
        onClick={() => void share()}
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
      </button>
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
