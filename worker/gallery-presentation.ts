import { readSyncJson } from "./project-sync-http";

export type GalleryPresentationChange = {
  field: "pinned" | "highlighted";
  enabled: boolean;
};

export function galleryPresentationChange(
  value: unknown,
): GalleryPresentationChange | null {
  const change = value as Partial<GalleryPresentationChange> | null;
  if (
    (change?.field !== "pinned" && change?.field !== "highlighted") ||
    typeof change.enabled !== "boolean"
  )
    return null;
  return { field: change.field, enabled: change.enabled };
}

export async function readGalleryPresentation(request: Request) {
  return galleryPresentationChange(
    await readSyncJson(request, 1024).catch(() => null),
  );
}
