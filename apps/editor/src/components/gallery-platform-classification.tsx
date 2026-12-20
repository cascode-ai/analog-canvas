import type { GalleryFeedEntry } from "../gallery-client";
import { galleryTagLabel } from "../gallery-tag-label";
import { useGalleryConceptTree } from "./gallery-concept-tree";

/**
 * The opened card says when the platform, not the author's tags, named
 * what the circuit is (#2751), and what it named.
 */
export default function PlatformClassification({
  entry,
}: {
  entry: GalleryFeedEntry;
}) {
  const tree = useGalleryConceptTree();
  const classification = entry.classification;
  if (
    !classification?.function ||
    (classification.provenance !== "platform" &&
      classification.provenance !== "platform-reviewed")
  )
    return null;
  const label = (id: string) =>
    tree?.conceptOf(id)?.label ?? galleryTagLabel(id.replace(/-/gu, " "));
  return (
    <span
      className="gallery-reading-classification"
      data-testid={`gallery-classification-${entry.id}`}
    >
      {classification.provenance === "platform-reviewed"
        ? "Classified by the platform, reviewed: "
        : "Classified by the platform: "}
      {[classification.function, ...(classification.implementations ?? [])]
        .map(label)
        .join(" · ")}
    </span>
  );
}
