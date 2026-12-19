import { gallerySourceOfEntryId } from "../gallery-sources";
import { preloadCredit } from "./portfolio-visibility";
import type { PhoneEntry } from "./phone-circuit-page";

export type PageState =
  | { status: "ready"; entry: PhoneEntry }
  | { status: "missing" }
  | { status: "message"; message: string };

export function loadPhoneEntry(entryId: string): Promise<PageState> {
  return fetch(`/api/gallery/${encodeURIComponent(entryId)}?summary=1`, {
    credentials: "same-origin",
  })
    .then(async (response): Promise<PageState> => {
      // The same page a computer shows (#2159).
      if (response.status === 404) return { status: "missing" };
      const message =
        response.status === 401
          ? "Sign in to see this circuit."
          : !response.ok
            ? "The circuit could not be loaded. Try again later."
            : null;
      if (message) return { status: "message" as const, message };
      const body = (await response.json()) as { entry?: PhoneEntry };
      if (body.entry?.id === entryId && !gallerySourceOfEntryId(entryId))
        preloadCredit(encodeURIComponent(entryId) + "/tree");
      return body.entry?.id === entryId
        ? { status: "ready" as const, entry: body.entry }
        : {
            status: "message" as const,
            message: "The circuit could not be loaded. Try again later.",
          };
    })
    .catch((): PageState => ({
      status: "message" as const,
      message: "The circuit could not be loaded. Check your connection.",
    }));
}
