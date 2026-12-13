import { cloudProjectPreviewUrl } from "./features/editor-shell/cloud-projects";
import { galleryPreviewUrl } from "./gallery-client";
import type { MyCircuitItem } from "./my-circuit-duplicates";

export function myCircuitHref(item: MyCircuitItem): string {
  return item.kind === "shelf"
    ? `/editor?project=${encodeURIComponent(item.id)}`
    : `/g/${encodeURIComponent(item.id)}`;
}

export function myCircuitPreviewUrl(item: MyCircuitItem): string {
  return item.kind === "shelf"
    ? cloudProjectPreviewUrl(item.id, item.revision)
    : galleryPreviewUrl(item.id, item.previewRevision);
}

export function myCircuitSourceLabel(item: MyCircuitItem): string {
  if (item.kind === "shelf") {
    return item.publishedEntryId ? "My shelf · Published" : "My shelf";
  }
  return item.status === "pending" ? "Pending publication" : "Published";
}
