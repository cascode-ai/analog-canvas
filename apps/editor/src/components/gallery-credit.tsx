import { useState, useEffect, useRef } from "react";
import "./gallery-credit.css";
import { PublicAuthor } from "./public-author";
import { useProfileEpoch, creditBatches } from "./portfolio-visibility";

type Author = { author: string; username?: string };
type Credit = Author & { id: string; fixers: Author[]; opens?: number | null };

export const opensExplanation =
  "Project reads include repeats and some automated traffic. Owner reads, bulk downloads and card impressions are excluded.";

export function Opens({ count }: { count: number | null | undefined }) {
  const note = useRef<HTMLSpanElement>(null);
  if (count === undefined) return null;
  const label =
    (count === null
      ? "No recorded Project opens"
      : count.toLocaleString() + " Project opens") + " · Last 30 days (UTC)";
  return (
    <>
      <button
        type="button"
        className="credit-reuse credit-opens"
        aria-label={label + ". " + opensExplanation}
        title={label + ". " + opensExplanation}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          note.current?.togglePopover();
        }}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 16 16"
          stroke="currentColor"
          strokeWidth="1.4"
          fill="none"
          aria-hidden="true"
        >
          <path d="M1 8Q8-2 15 8Q8 18 1 8Z" />
          <circle cx="8" cy="8" r="2.3" />
        </svg>
        {count?.toLocaleString() ?? "—"}
      </button>
      <span
        ref={note}
        className="opens-note"
        popover="auto"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <strong>{label}</strong>
        {opensExplanation}
      </span>
    </>
  );
}
const pending = new Map<string, Set<(credit: Credit) => void>>();
async function flush() {
  const batch = new Map(pending);
  pending.clear();
  const ids = [...batch.keys()];
  for (const batchIds of creditBatches(ids)) {
    try {
      const response = await fetch("/api/gallery/bylines?ids=" + batchIds);
      if (!response.ok) continue;
      const { cards } = (await response.json()) as { cards: Credit[] };
      for (const card of cards)
        batch.get(card.id)?.forEach((receive) => receive(card));
    } catch {
      // The plain byline remains available during an identity outage.
    }
  }
}

// Batch tiles mounted together, without delaying the first wall paint.
export function useByline(id: string) {
  const epoch = useProfileEpoch();
  const [credit, set] = useState<Credit>();
  useEffect(() => {
    set(undefined);
    if (!pending.size) queueMicrotask(() => void flush());
    const listeners = pending.get(id) ?? new Set();
    pending.set(id, listeners);
    const receive = (next: Credit) => set(next);
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
    };
  }, [id, epoch]);
  return credit?.id === id ? credit : undefined;
}

export function AuthorLink({
  person,
  compact = false,
}: {
  person: Author;
  compact?: boolean;
}) {
  const { author, username } = person;
  if (!username) return <>{author}</>;
  return <PublicAuthor author={author} username={username} compact={compact} />;
}
export function Fixers({
  people,
  compact = false,
}: {
  people: Author[];
  compact?: boolean;
}) {
  return (
    <>
      {(compact ? people.slice(0, 1) : people).map((person, index) => (
        <span key={index}>
          {index ? ", " : " · fixed by "}
          <AuthorLink person={person} compact={compact} />
        </span>
      ))}
      {compact && people.length > 1 ? " +" + (people.length - 1) : null}
    </>
  );
}

export function BranchIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="15"
      height="15"
      stroke="currentColor"
      strokeWidth="1.5"
      fill="none"
    >
      <circle cx="4" cy="3" r="2" />
      <circle cx="4" cy="13" r="2" />
      <circle cx="12" cy="4" r="2" />
      <path d="M4 5v6m0 0c0-4 8-1 8-5" />
    </svg>
  );
}
