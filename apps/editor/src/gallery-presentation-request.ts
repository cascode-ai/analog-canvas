import type {
  GalleryPresentationChange,
  GalleryPresentationEntry,
  GalleryPresentationList,
} from "../../../worker/gallery-presentation";
import { announceGalleryChange, type GalleryChange } from "./gallery-client";
import { galleryPublicationRequest } from "./gallery-publication-request";
import {
  OFFLINE_FAILURE,
  requestFailureOf,
  UNREADABLE_REPLY,
  type RequestFailure,
} from "./request-failure";

export async function loadGalleryPresentation(
  signal: AbortSignal,
): Promise<GalleryPresentationList | RequestFailure> {
  let response: Response;
  try {
    response = await fetch("/api/gallery/presentation", {
      credentials: "same-origin",
      signal,
    });
  } catch {
    return OFFLINE_FAILURE;
  }
  if (!response.ok)
    return requestFailureOf(response, "Could not load Gallery presentation.");
  try {
    const result = (await response.json()) as GalleryPresentationList;
    if (Array.isArray(result.entries) && Array.isArray(result.homePinnedIds))
      return result;
  } catch {
    // The Settings route also runs while a new Worker is rolling out.
  }
  return UNREADABLE_REPLY;
}

/** Settings and the card menu send the same command to the publication writer. */
export async function updateGalleryPresentation(
  entry: Pick<GalleryPresentationEntry, "id" | "name">,
  input: GalleryPresentationChange,
): Promise<GalleryChange | RequestFailure> {
  const message = `Could not update “${entry.name}”. Try again.`;
  try {
    const response = await galleryPublicationRequest(
      `/api/gallery/${encodeURIComponent(entry.id)}/presentation`,
      {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [input.field]: input.enabled }),
      },
    );
    if (!response.ok) return await requestFailureOf(response, message);
    const change = { entryId: entry.id, [input.field]: input.enabled };
    announceGalleryChange(change);
    return change;
  } catch {
    return { failure: "offline", message };
  }
}
