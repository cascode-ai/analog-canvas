import {
  lazy,
  Suspense,
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
} from "react";
import { OFFLINE_FAILURE } from "../request-failure";
import { GalleryPartFailed } from "./gallery-part";
import type { GalleryReadingCard as ReadingCard } from "./gallery-reading-card";
import { readsEntry } from "./gallery-reading-entry";
import type { TreeNavigation } from "./gallery-circuit-tree";
import { useCircuitTree } from "./use-circuit-tree";

// The opened card stays out of the wall's first paint: it loads when the
// pointer or the keyboard reaches a card, ahead of the click (#2758).
let readingCard: Promise<typeof import("./gallery-reading-card")> | undefined;
const loadReadingCard = () =>
  (readingCard ??= import("./gallery-reading-card").catch((error: unknown) => {
    readingCard = undefined;
    throw error;
  }));

/**
 * A tab older than the last deploy finds the card gone: its page opens. With
 * no network that page would not open either, so the wall stays (#3172).
 */
function OpenCircuitPage({
  entryId,
  onClosed,
}: ComponentProps<typeof ReadingCard>) {
  const [offline] = useState(() => !window.navigator.onLine);
  useEffect(() => {
    if (!offline) window.location.replace(`/g/${encodeURIComponent(entryId)}`);
  }, [entryId, offline]);
  return offline ? (
    <GalleryPartFailed
      text={OFFLINE_FAILURE.message}
      dismiss={() => {
        // The history entry the click added is not left for a later Back.
        if (readsEntry(entryId)) window.history.back();
        onClosed();
      }}
    />
  ) : null;
}

const GalleryReadingCard = lazy<
  ComponentType<ComponentProps<typeof ReadingCard>>
>(() =>
  loadReadingCard().then(
    (module) => ({ default: module.GalleryReadingCard }),
    () => ({ default: OpenCircuitPage }),
  ),
);
// A preload that fails is tried again by the click.
export const preloadReadingCard = () => void loadReadingCard().catch(() => {});

type Props = ComponentProps<typeof ReadingCard>;

// Only an opened card reads relationships. Start alongside its code, outside
// the Suspense boundary, so the first request need not wait for the dialog.
export function OpenCard({
  tree,
  ...props
}: Omit<Props, "tree"> & {
  tree: TreeNavigation | undefined;
}) {
  const result = useCircuitTree(tree?.id);
  return (
    <Suspense fallback={null}>
      <GalleryReadingCard {...props} tree={tree && { ...tree, data: result }} />
    </Suspense>
  );
}
