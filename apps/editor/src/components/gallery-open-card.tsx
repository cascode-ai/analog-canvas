import {
  lazy,
  Suspense,
  useEffect,
  type ComponentProps,
  type ComponentType,
} from "react";
import type { GalleryReadingCard as ReadingCard } from "./gallery-reading-card";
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

/** A tab older than the last deploy finds the card gone: its page opens. */
function OpenCircuitPage({ entryId }: ComponentProps<typeof ReadingCard>) {
  useEffect(
    () => window.location.replace(`/g/${encodeURIComponent(entryId)}`),
    [entryId],
  );
  return null;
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
