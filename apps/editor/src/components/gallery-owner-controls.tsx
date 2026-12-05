import { useState } from "react";
import type { GalleryFeedEntry } from "../gallery-client";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import { ReferenceImageDialog } from "./reference-image-dialog";
import { gallerySourceOfEntryId } from "../gallery-sources";

const OWNER_REJECT_REASONS = [
  "too ugly",
  "circuit incorrect",
  "too simple",
  "duplicate",
] as const;

function joinedRejectReason(reasons: readonly string[], note: string): string {
  const selected = reasons.join("; ");
  const detail = note.trim();
  if (selected && detail) return `${selected} — Note: ${detail}`;
  return selected || detail;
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
  administrator,
  manage = true,
  own = false,
  onReview,
  onPresentation,
  onWithdraw,
}: {
  entry: GalleryFeedEntry;
  busy: boolean;
  /** An administrator may also edit and replace the drawing. */
  administrator: boolean;
  /** Its author or an administrator; anyone else gets Copy address alone. */
  manage?: boolean;
  /** The viewer's own circuit, which they do not review. */
  own?: boolean;
  onReview: () => void;
  onPresentation?: ((change: GalleryPresentationChange) => void) | undefined;
  onWithdraw: () => void;
}) {
  const scope = administrator ? "owner" : manage ? "author" : "reader";
  const [copied, setCopied] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const close = (element: HTMLElement) =>
    element.closest("details")?.removeAttribute("open");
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
            onClick={(event) => {
              const menu = event.currentTarget;
              const address = `${window.location.origin}${path}`;
              void navigator.clipboard?.writeText(address).then(() => {
                setCopied(true);
                window.setTimeout(() => {
                  setCopied(false);
                  close(menu);
                }, 900);
              });
            }}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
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
                  ["pinned", !!entry.pinnedAt, "Pin", "Unpin"],
                  [
                    "highlighted",
                    !!entry.highlighted,
                    "Highlight",
                    "Unhighlight",
                  ],
                ] as const
              ).map(([field, on, set, unset]) => (
                <button
                  key={field}
                  type="button"
                  disabled={busy}
                  onClick={(event) => {
                    close(event.currentTarget);
                    onPresentation({ field, enabled: !on });
                  }}
                >
                  {on ? unset : set}
                </button>
              ))
            : null}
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
    <div
      className="gallery-owner-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="gallery-owner-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gallery-reject-title"
        data-testid="gallery-owner-reject-dialog"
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
      </section>
    </div>
  );
}
