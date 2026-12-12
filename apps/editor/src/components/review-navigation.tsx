import type { ReviewCard } from "../review-queue";
import { HeartIcon } from "./gallery-feed-tile";

const num = (value: number) => value.toLocaleString("en-US");
/** A chevron for stepping: right, or left when `back`. */
function Chevron({ back = false }: { back?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={back ? "M10 3.5 5.5 8l4.5 4.5" : "M6 3.5 10.5 8 6 12.5"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ReviewNavigation({
  card,
  source,
  open,
  total,
  go,
  owner,
  toggleLike,
}: {
  card: ReviewCard;
  source: string;
  open: number;
  total: number;
  go: (index: number) => void;
  owner: boolean;
  toggleLike: (take: boolean) => Promise<void>;
}) {
  const details = [
    card.id,
    "version " + card.previewRevision,
    source,
    num(card.components) + (card.components === 1 ? " device" : " devices"),
  ].join(" · ");
  return (
    <>
      <span className="review-steps">
        <button
          type="button"
          title="Previous (←)"
          aria-label="Previous"
          disabled={open <= 0}
          onClick={() => go(open - 1)}
        >
          <Chevron back />
        </button>
        <span>
          {open < 0 ? "—" : num(open + 1)} / {num(total)}
        </span>
        <button
          type="button"
          title="Next (→; R for a random one)"
          aria-label="Next"
          disabled={open < 0 || open >= total - 1}
          onClick={() => go(open + 1)}
        >
          <Chevron />
        </button>
      </span>
      <button
        type="button"
        className="review-head"
        data-testid="review-head"
        title={details}
        popoverTarget="review-details"
      >
        <span className="name">{card.name}</span>
        <span aria-hidden="true">ⓘ</span>
      </button>
      <div
        id="review-details"
        popover="auto"
        role="group"
        aria-label="Drawing details"
        className="review-details"
      >
        <strong>{card.name}</strong>
        <p>
          {card.author}
          {card.fixedBy?.length ? " · Fixed by " + card.fixedBy.join(", ") : ""}
        </p>
        {details}
      </div>
      <button
        type="button"
        className={`review-like${card.likedByViewer ? " on" : ""}`}
        aria-pressed={card.likedByViewer}
        aria-label={card.likedByViewer ? "Liked" : "Like"}
        title={
          owner
            ? "Add a heart (L; ⌥-click takes one back)"
            : card.likedByViewer
              ? "Remove your like (L)"
              : "Like (L)"
        }
        onClick={(event) => void toggleLike(owner && event.altKey)}
      >
        <HeartIcon filled={card.likedByViewer} />
        <span>{num(card.likes)}</span>
      </button>
    </>
  );
}
