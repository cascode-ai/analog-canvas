import { useEffect, useState, useLayoutEffect, useMemo, useRef } from "react";
import {
  REVIEW_SORTS,
  type ReviewCard,
  type ReviewSort,
} from "../review-queue";

const SORT_KEY = "icm.review.sort";
function initialSort(): ReviewSort {
  const params = new URLSearchParams(location.search);
  let value =
    params.get("sort") ?? (params.get("scope") === "random" ? "random" : null);
  try {
    value ??= localStorage.getItem(SORT_KEY);
  } catch {
    /* Browser storage is optional. */
  }
  return (
    (REVIEW_SORTS.find(
      (label) => label.toLowerCase() === value,
    )?.toLowerCase() as ReviewSort) ?? "original"
  );
}
export function useReviewSort() {
  const [sort, setSort] = useState(initialSort);
  useEffect(() => {
    try {
      localStorage.setItem(SORT_KEY, sort);
    } catch {
      /* Keep sorting in memory. */
    }
  }, [sort]);
  return [sort, setSort] as const;
}

function score(card: ReviewCard, sort: ReviewSort) {
  switch (sort) {
    case "newest":
      return Date.parse(card.createdAt ?? "");
    case "most liked":
      return card.likes;
    case "open issues":
      return card.issues;
    case "least reviewed":
      return typeof card.reviews === "number" ? -card.reviews : NaN;
    case "original":
    case "random":
      return 0;
  }
}
const compareIds = new Intl.Collator("en", { numeric: true }).compare;
function sortedCards(cards: ReviewCard[], sort: ReviewSort) {
  const ranked = cards.map((card) => {
    const value = score(card, sort);
    return { card, value: Number.isFinite(value) ? value : -Infinity };
  });
  return ranked
    .sort(
      (a, b) =>
        b.value - a.value ||
        compareIds(a.card.id, b.card.id) ||
        (a.card.id < b.card.id ? -1 : a.card.id === b.card.id ? 0 : 1),
    )
    .map((item) => item.card);
}

const ORDER_KEY = "icm.review.sequence.";
function readSequence(key: string): string[] {
  try {
    const ids: unknown = JSON.parse(
      localStorage.getItem(ORDER_KEY + key) ?? "[]",
    );
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
      return [...new Set<string>(ids)];
  } catch {
    /* Keep browsing with a fresh sequence. */
  }
  return [];
}

function shuffled(ids: string[]) {
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
  }
  return ids;
}

// One sequence before filtering, including IDs from sources still in flight.
// A late source adds a batch at the end, never between two existing neighbors.
export function useReviewOrder(
  byId: Map<string, ReviewCard>,
  sort: ReviewSort,
  complete: boolean,
) {
  const sequences = useRef(new Map<string, string[]>());
  const [round, setRound] = useState(0);
  const order = useMemo(() => {
    if (sort !== "original" && sort !== "random") return null;
    const previous = sequences.current.get(sort) ?? readSequence(sort);
    const seen = new Set(previous);
    const added = [...byId.keys()].filter((id) => !seen.has(id));
    const kept = complete ? previous.filter((id) => byId.has(id)) : previous;
    if (!added.length && kept.length === previous.length) return previous;
    return kept.concat(sort === "random" ? shuffled(added) : added);
  }, [byId, sort, complete, round]);
  useLayoutEffect(() => {
    if (!order || !byId.size || sequences.current.get(sort) === order) return;
    sequences.current.set(sort, order);
    try {
      localStorage.setItem(ORDER_KEY + sort, JSON.stringify(order));
    } catch {
      /* The in-memory sequence still works. */
    }
  }, [order, byId, sort]);
  const cards = useMemo(
    () =>
      order
        ? order.flatMap((id) => byId.get(id) ?? [])
        : sortedCards([...byId.values()], sort),
    [byId, order, sort],
  );
  return {
    cards,
    shuffle: () => {
      sequences.current.set("random", []);
      setRound((n) => n + 1);
    },
  };
}
