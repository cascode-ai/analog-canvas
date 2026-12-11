import { useEffect, useRef, useState, type ReactNode } from "react";
import type { GalleryFeedEntry } from "../gallery-client";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import type { GalleryHiddenReadings } from "../gallery-hidden-readings";
import { ReferenceImageDialog } from "./reference-image-dialog";
import { gallerySourceOfEntryId } from "../gallery-sources";

const OWNER_REJECT_REASONS = [
  "too ugly",
  "circuit incorrect",
  "too simple",
  "duplicate",
] as const;

export interface GalleryNotice {
  source: "like" | "owner";
  ok: boolean;
  text: string;
  retry?: () => void;
}

export function GalleryActionNotice({
  notice,
  dismiss,
}: {
  notice: GalleryNotice;
  dismiss: () => void;
}) {
  const dismissCurrent = useRef(dismiss);
  dismissCurrent.current = dismiss;
  useEffect(() => {
    if (notice.source !== "owner" || notice.retry) return;
    const timer = window.setTimeout(() => dismissCurrent.current(), 8_000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return (
    <aside
      className="gallery-owner-toast"
      data-testid={
        notice.source === "like"
          ? "gallery-like-notice"
          : "gallery-owner-notice"
      }
      data-ok={notice.ok}
    >
      <span role="status">
        <span className="gallery-owner-toast-mark" aria-hidden="true">
          {notice.ok ? "✓" : "!"}
        </span>{" "}
        {notice.text}
      </span>
      {notice.retry && (
        <button type="button" onClick={notice.retry}>
          Retry
        </button>
      )}
      <button type="button" aria-label="Dismiss" onClick={dismiss}>
        ×
      </button>
    </aside>
  );
}

function joinedRejectReason(reasons: readonly string[], note: string): string {
  const selected = reasons.join("; ");
  const detail = note.trim();
  if (selected && detail) return `${selected} — Note: ${detail}`;
  return selected || detail;
}

/** A circuit's SPICE netlist alone, as /datasets lists it; none rejects. */
async function gallerySpiceNetlist(entryId: string): Promise<string> {
  const response = await fetch(
    `/api/gallery/${encodeURIComponent(entryId)}?summary=1&netlist=spice`,
    { credentials: "same-origin" },
  );
  const body = response.ok
    ? ((await response.json()) as { netlist?: { text?: unknown } })
    : null;
  const text = body?.netlist?.text;
  if (typeof text !== "string") throw new Error("No netlist to copy.");
  return text;
}

/** What a tile's ⋯ copies. */
type CopyItem = "address" | "netlist";

/**
 * Copies text, or text it loads only once there is a clipboard: a clipboard
 * item that waits for it keeps the click's permission to write, which Safari
 * drops once a fetch has run; a browser without one writes the text when it
 * arrives.
 */
function copyText(text: string | (() => Promise<string>)): Promise<void> {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard) return Promise.reject(new Error("No clipboard here."));
  if (typeof text === "string") return clipboard.writeText(text);
  if (typeof ClipboardItem === "undefined")
    return text().then((loaded) => clipboard.writeText(loaded));
  return clipboard.write([
    new ClipboardItem({
      "text/plain": text().then(
        (loaded) => new Blob([loaded], { type: "text/plain" }),
      ),
    }),
  ]);
}

/**
 * The one menu on a tile its viewer may manage, an administrator's or the
 * submitter's own; the tile itself looks as it does to everyone. Report an
 * issue opens the drawing in /review for anyone but its author. Review
 * drawing opens the drawing's review. Withdraw takes the tile off the Gallery
 * at once, and the recycle bin or My submissions brings it back.
 */
export function GalleryTileMenu({
  entry,
  busy,
  presentation,
  administrator,
  manage = true,
  own = false,
  onReview,
  onPresentation,
  onWithdraw,
}: {
  entry: GalleryFeedEntry;
  busy: boolean;
  presentation?: { pinned: boolean; highlighted: boolean; verified?: boolean };
  /** An administrator may also edit and replace the drawing. */
  administrator: boolean;
  /** Its author or an administrator; anyone else may copy and report it. */
  manage?: boolean;
  /** The viewer's own circuit, which they do not review. */
  own?: boolean;
  onReview: () => void;
  onPresentation?:
    ((change: GalleryPresentationChange) => void | Promise<void>) | undefined;
  onWithdraw: () => void;
}) {
  const scope = administrator ? "owner" : manage ? "author" : "reader";
  const [copied, setCopied] = useState<{
    item: CopyItem;
    done: boolean;
  } | null>(null);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [readingsOpen, setReadingsOpen] = useState(false);
  const close = (element: HTMLElement) =>
    element.closest("details")?.removeAttribute("open");
  // Says whether it copied, then closes the menu.
  const copy = (button: HTMLElement, item: CopyItem, copying: Promise<void>) =>
    void copying
      .then(
        () => true,
        () => false,
      )
      .then((done) => {
        setCopied({ item, done });
        window.setTimeout(() => {
          setCopied(null);
          close(button);
        }, 900);
      });
  const copyLabel = (item: CopyItem, label: string) =>
    copied?.item !== item ? label : copied.done ? "Copied" : "Could not copy";
  const path = `/g/${entry.id}`;
  return (
    <>
      <details
        className="gallery-owner-menu"
        data-testid={`gallery-${scope}-menu-${entry.id}`}
        onToggle={({ currentTarget: menu }) => {
          if (!menu.open) return;
          const popover = menu.querySelector<HTMLElement>(
            ".gallery-owner-popover",
          );
          if (!popover) return;
          const { top, bottom } = menu.getBoundingClientRect();
          // Leave the trigger gap and a small margin at the window edge.
          const below = window.innerHeight - bottom - 14;
          const above = top - 14;
          const openAbove = popover.scrollHeight > below && above > below;
          menu.toggleAttribute("data-open-above", openAbove);
          menu.style.setProperty(
            "--gallery-menu-room",
            `${Math.max(0, openAbove ? above : below)}px`,
          );
        }}
      >
        <summary
          aria-label={`${manage ? "Manage" : "More for"} ${entry.name}`}
          title={`${manage ? "Manage" : "More for"} ${entry.name}`}
        >
          ⋯
        </summary>
        <div className="gallery-owner-popover">
          {/* Everyone's first item: the circuit's own address. */}
          <button
            type="button"
            data-testid={`gallery-copy-address-${entry.id}`}
            title={path}
            onClick={(event) =>
              copy(
                event.currentTarget,
                "address",
                copyText(`${window.location.origin}${path}`),
              )
            }
          >
            {copyLabel("address", "Copy address")}
          </button>
          {/* What a circuit the card marks Netlist reads as in a simulator. */}
          {entry.netlistable ? (
            <button
              type="button"
              data-testid={`gallery-copy-netlist-${entry.id}`}
              onClick={(event) =>
                copy(
                  event.currentTarget,
                  "netlist",
                  copyText(() => gallerySpiceNetlist(entry.id)),
                )
              }
            >
              {copyLabel("netlist", "Copy SPICE netlist")}
            </button>
          ) : null}
          {/* Anyone but its author reports what is wrong with it in Review. */}
          {own ? null : (
            <a
              href={`/review?scope=${gallerySourceOfEntryId(entry.id)?.key ?? "community"}&id=${encodeURIComponent(entry.id)}`}
              data-testid={`gallery-report-${entry.id}`}
              title="Open it in Review: choose what is wrong, box it, comment"
            >
              Report an issue
            </a>
          )}
          {onPresentation
            ? (
                [
                  [
                    "pinned",
                    presentation?.pinned ?? !!entry.pinnedAt,
                    "Pin",
                    "Unpin",
                  ],
                  [
                    "highlighted",
                    presentation?.highlighted ?? !!entry.highlighted,
                    "Highlight",
                    "Unhighlight",
                  ],
                  [
                    "verified",
                    presentation?.verified ?? !!entry.verified,
                    "Verify",
                    "Unverify",
                  ],
                ] as const
              ).map(([field, on, set, unset]) => (
                <button
                  key={field}
                  type="button"
                  disabled={busy}
                  onClick={(event) => {
                    close(event.currentTarget);
                    void onPresentation({ field, enabled: !on });
                  }}
                >
                  {on ? unset : set}
                </button>
              ))
            : null}
          {onPresentation &&
          (entry.card?.metrics.length || entry.hiddenReadings) ? (
            <button
              type="button"
              disabled={busy}
              data-testid={`gallery-readings-${entry.id}`}
              onClick={(event) => {
                close(event.currentTarget);
                void import("../gallery-presentation-request");
                setReadingsOpen(true);
              }}
            >
              Readings…
            </button>
          ) : null}
          {manage ? (
            <>
              {/* What it was drawn from, shown beside it in /review. */}
              <button
                type="button"
                data-testid={`gallery-reference-${entry.id}`}
                title="An image you may share, such as the figure you drew it from. Anyone sees it beside the drawing in Review."
                onClick={(event) => {
                  close(event.currentTarget);
                  setReferenceOpen(true);
                }}
              >
                Reference image…
              </button>
              <button
                type="button"
                data-testid={`gallery-${scope}-review-${entry.id}`}
                onClick={(event) => {
                  close(event.currentTarget);
                  onReview();
                }}
              >
                Review drawing
              </button>
              {administrator ? (
                <a
                  href={`/g/${entry.id}`}
                  data-testid={`gallery-owner-edit-${entry.id}`}
                >
                  Edit and replace
                </a>
              ) : null}
              <button
                type="button"
                disabled={busy}
                data-testid={`gallery-${scope}-withdraw-${entry.id}`}
                onClick={(event) => {
                  close(event.currentTarget);
                  onWithdraw();
                }}
              >
                Withdraw
              </button>
            </>
          ) : null}
        </div>
      </details>
      {readingsOpen && onPresentation ? (
        <CardReadingsDialog
          entry={entry}
          busy={busy}
          onSubmit={(readings) => {
            void Promise.resolve(
              onPresentation({ field: "hiddenReadings", readings }),
            ).finally(() => setReadingsOpen(false));
          }}
          onClose={() => setReadingsOpen(false)}
        />
      ) : null}
      {referenceOpen ? (
        <ReferenceImageDialog
          entryId={entry.id}
          entryName={entry.name}
          onClose={() => setReferenceOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * A maintainer's dialog in the top layer, so a wall card's transform and
 * overflow cannot hold it and it stacks over an opened card. Esc, Cancel or
 * the backdrop closes it unless a request is under way.
 */
function OwnerDialog({
  labelledBy,
  testId,
  busy,
  onClose,
  children,
}: {
  labelledBy: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = modal.current!;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={modal}
      className="gallery-owner-dialog-backdrop"
      aria-labelledby={labelledBy}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busy) onClose();
      }}
      // A browser that closes it anyway still closes it here; React's
      // development rerun, which opens it again at once, does not.
      onClose={(event) => {
        if (event.target === event.currentTarget && !modal.current?.open)
          onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      // It sits inside a wall card or an opened one: its clicks and keys
      // stay here.
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <section className="gallery-owner-dialog" data-testid={testId}>
        {children}
      </section>
    </dialog>
  );
}

/**
 * Which of a card's readings show. Unticking one hides it by name, so the
 * card writer cannot bring it back; a hidden one stays listed to show again.
 */
function CardReadingsDialog({
  entry,
  busy,
  onSubmit,
  onClose,
}: {
  entry: GalleryFeedEntry;
  busy: boolean;
  onSubmit: (readings: GalleryHiddenReadings) => void;
  onClose: () => void;
}) {
  const hidden = entry.hiddenReadings;
  const shown = (entry.card?.metrics ?? []).map((metric, index) => {
    const reading = entry.cardReadings?.[index];
    return {
      name: reading?.label ?? metric,
      text: reading ? `${reading.label} ${reading.value}` : metric,
    };
  });
  const [all, setAll] = useState(hidden === "all");
  const [names, setNames] = useState<string[]>(
    Array.isArray(hidden) ? hidden : [],
  );
  // The card shows its readings; those hidden when the dialog opened follow,
  // and stay listed while they are ticked again.
  const [rows] = useState(() => [
    ...shown,
    ...(Array.isArray(hidden) ? hidden : [])
      .filter(
        (name) =>
          !shown.some(
            (reading) => reading.name.toLowerCase() === name.toLowerCase(),
          ),
      )
      .map((name) => ({ name, text: name })),
  ]);
  const isHidden = (name: string) =>
    names.some((other) => other.toLowerCase() === name.toLowerCase());
  const toggle = (name: string) =>
    setNames((previous) =>
      isHidden(name)
        ? previous.filter((other) => other.toLowerCase() !== name.toLowerCase())
        : [...previous, name],
    );
  return (
    <OwnerDialog
      labelledBy="gallery-readings-title"
      testId="gallery-readings-dialog"
      busy={busy}
      onClose={onClose}
    >
      <h2 id="gallery-readings-title">Readings on “{entry.name}”</h2>
      <p>
        Hide a reading the card got wrong. It stays hidden when the card is
        written again, on both sites, until you show it here.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(all ? "all" : names);
        }}
      >
        <fieldset className="gallery-readings-options" disabled={all}>
          <legend>Show on the card</legend>
          <div>
            {rows.map(({ name, text }, index) => (
              <label key={name} className="gallery-owner-reject-email">
                <input
                  type="checkbox"
                  checked={!isHidden(name)}
                  autoFocus={index === 0}
                  onChange={() => toggle(name)}
                />
                <span>{text}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="gallery-owner-reject-email">
          <input
            type="checkbox"
            checked={all}
            data-testid="gallery-readings-all"
            onChange={(event) => setAll(event.currentTarget.checked)}
          />
          <span>Hide every reading on this card</span>
        </label>
        <div className="gallery-owner-dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            data-testid="gallery-readings-save"
          >
            Save
          </button>
        </div>
      </form>
    </OwnerDialog>
  );
}

export function GalleryOwnerRejectButton({
  entry,
  busy,
  onReject,
}: {
  entry: GalleryFeedEntry;
  busy: boolean;
  onReject: () => void;
}) {
  return (
    <button
      type="button"
      className="gallery-owner-reject-shortcut"
      aria-label={`Reject ${entry.name}`}
      title={`Reject ${entry.name}`}
      disabled={busy}
      data-testid={`gallery-owner-reject-${entry.id}`}
      onClick={onReject}
    >
      ×
    </button>
  );
}

export function RejectEntryDialog({
  entry,
  busy,
  onSubmit,
  onClose,
}: {
  entry: GalleryFeedEntry;
  busy: boolean;
  onSubmit: (reason: string, notify: boolean) => void;
  onClose: () => void;
}) {
  const [selectedReasons, setSelectedReasons] = useState<string[]>([]);
  const [note, setNote] = useState("");
  // Emailing the author is the default; a bot's or a spam entry needs none.
  const [notify, setNotify] = useState(true);
  const reason = joinedRejectReason(selectedReasons, note);

  function toggleReason(candidate: string): void {
    setSelectedReasons((previous) =>
      previous.includes(candidate)
        ? previous.filter((reason) => reason !== candidate)
        : [...previous, candidate],
    );
  }

  return (
    <OwnerDialog
      labelledBy="gallery-reject-title"
      testId="gallery-owner-reject-dialog"
      busy={busy}
      onClose={onClose}
    >
      <h2 id="gallery-reject-title">Reject “{entry.name}”</h2>
      <p>
        The circuit will leave the Gallery immediately. The submitter will see
        this reason in My submissions and, if you choose, by email.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (reason) onSubmit(reason, notify);
        }}
      >
        <fieldset className="gallery-owner-reason-options">
          <legend>Common reasons (choose all that apply)</legend>
          <div>
            {OWNER_REJECT_REASONS.map((candidate, index) => (
              <label key={candidate}>
                <input
                  type="checkbox"
                  checked={selectedReasons.includes(candidate)}
                  autoFocus={index === 0}
                  data-testid={`gallery-owner-reject-option-${candidate.replace(/\s/gu, "-")}`}
                  onChange={() => toggleReason(candidate)}
                />
                <span>{candidate}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label htmlFor="gallery-reject-note">
          Additional note or other reason <span>(optional)</span>
        </label>
        <textarea
          id="gallery-reject-note"
          value={note}
          maxLength={360}
          placeholder="Add context for the submitter…"
          data-testid="gallery-owner-reject-note"
          onChange={(event) => setNote(event.currentTarget.value)}
        />
        <label className="gallery-owner-reject-email">
          <input
            type="checkbox"
            checked={notify}
            data-testid="gallery-owner-reject-email"
            onChange={(event) => setNotify(event.currentTarget.checked)}
          />
          <span>Email the author this reason (replies come to you)</span>
        </label>
        <div className="gallery-owner-dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="gallery-owner-danger"
            disabled={busy || !reason}
            data-testid="gallery-owner-reject-confirm"
          >
            {busy ? "Rejecting…" : "Reject entry"}
          </button>
        </div>
      </form>
    </OwnerDialog>
  );
}
