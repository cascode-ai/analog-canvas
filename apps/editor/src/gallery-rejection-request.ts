import type { GalleryFeedEntry } from "./gallery-client";
import { galleryPublicationRequest } from "./gallery-publication-request";

/** Report a completed rejection separately from its optional email. */
export async function rejectGalleryEntry(
  entry: Pick<GalleryFeedEntry, "id" | "name">,
  reason: string,
  notify: boolean,
): Promise<{ ok: boolean; text: string }> {
  const response = await galleryPublicationRequest(
    `/api/gallery/${entry.id}/reject`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: reason.trim(), notify }),
    },
  );
  if (!response.ok) throw new Error();
  const { emailed } = (await response.json().catch(() => ({}))) as {
    emailed?: boolean;
  };
  return notify && emailed !== true
    ? {
        ok: false,
        text: `“${entry.name}” was rejected and hidden, but the email to its author was not sent.`,
      }
    : {
        ok: true,
        text: `“${entry.name}” was rejected and hidden from the Gallery${notify ? "; its author was emailed the reason" : ""}.`,
      };
}
