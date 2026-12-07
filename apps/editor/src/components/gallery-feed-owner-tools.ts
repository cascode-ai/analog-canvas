/**
 * The owner's and an author's tools on the wall: withdraw, reject and review
 * an entry, queue its simulation check, the duplicate report, and the
 * passing message each one leaves.
 */
import { useState } from "react";
import {
  announceGalleryChange,
  type GalleryChange,
  type GalleryFeedEntry,
} from "../gallery-client";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import type { GalleryDuplicateReport } from "../gallery-duplicates";
import { isRequestFailure, requestFailureOf } from "../request-failure";
import {
  galleryPresentationMessage,
  useGalleryPresentationFlags,
} from "./use-gallery-presentation-flags";

export function useGalleryOwnerTools({
  isOwner,
  removeManagedEntry,
  refreshWall,
  setOwnerNotice,
}: {
  isOwner: boolean;
  removeManagedEntry: (entry: GalleryFeedEntry) => void;
  refreshWall: (change: GalleryChange | null) => void;
  setOwnerNotice: (notice: { text: string; ok: boolean } | null) => void;
}) {
  const [duplicateReport, setDuplicateReport] =
    useState<GalleryDuplicateReport | null>(null);
  const [ownerBusy, setOwnerBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<GalleryFeedEntry | null>(null);
  const [reviewing, setReviewing] = useState<GalleryFeedEntry | null>(null);
  const reportPresentation = (text: string) =>
    setOwnerNotice({ ok: true, text });
  const { pending, setFlag } = useGalleryPresentationFlags({
    progress: reportPresentation,
    confirm: (_entry, result) => refreshWall(result),
    fail(result) {
      setOwnerNotice({ ok: false, text: result.message });
      if (result.recheck) refreshWall(null);
    },
  });

  async function setPresentation(
    entry: GalleryFeedEntry,
    input: GalleryPresentationChange,
  ) {
    setOwnerNotice(null);
    if (input.field !== "hiddenReadings") return setFlag(entry, input);
    setOwnerBusy(entry.id);
    try {
      const { updateGalleryPresentation } =
        await import("../gallery-presentation-request");
      const result = await updateGalleryPresentation(entry, input, undefined, {
        report: (stage) =>
          reportPresentation(
            galleryPresentationMessage(entry.name, input.field, stage),
          ),
      });
      if (isRequestFailure(result)) {
        setOwnerNotice({ ok: false, text: result.message });
        if (result.recheck) refreshWall(null);
      } else if (!result.propagationPending) refreshWall(result);
    } catch {
      setOwnerNotice({
        ok: false,
        text: "Gallery presentation could not load. Refresh the page and try again.",
      });
    } finally {
      setOwnerBusy(null);
    }
  }

  async function withdrawEntry(entry: GalleryFeedEntry): Promise<void> {
    setOwnerBusy(entry.id);
    setOwnerNotice(null);
    let failureMessage: string | undefined;
    try {
      const { galleryLifecycleRequest } =
        await import("../gallery-lifecycle-request");
      const response = await galleryLifecycleRequest(entry.id, "recycle");
      if (!response.ok) {
        failureMessage = (await requestFailureOf(response)).message;
        throw new Error();
      }
      removeManagedEntry(entry);
      announceGalleryChange({ entryId: entry.id });
      setOwnerNotice({
        ok: true,
        text: isOwner
          ? `“${entry.name}” was moved to the recycle bin.`
          : `“${entry.name}” was withdrawn. Restore it from My submissions.`,
      });
    } catch {
      setOwnerNotice({
        ok: false,
        text:
          failureMessage ??
          `Could not confirm withdrawal of “${entry.name}”. Try again.`,
      });
    } finally {
      setOwnerBusy(null);
    }
  }

  async function rejectEntry(reason: string, notify: boolean): Promise<void> {
    if (!rejecting || !reason.trim()) return;
    setOwnerBusy(rejecting.id);
    setOwnerNotice(null);
    try {
      const { galleryPublicationRequest } =
        await import("../gallery-publication-request");
      const response = await galleryPublicationRequest(
        `/api/gallery/${rejecting.id}/reject`,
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
      removeManagedEntry(rejecting);
      announceGalleryChange({ entryId: rejecting.id });
      // The rejection stands either way; a failed email is said, not hidden.
      setOwnerNotice(
        notify && emailed !== true
          ? {
              ok: false,
              text: `“${rejecting.name}” was rejected and hidden, but the email to its author was not sent.`,
            }
          : {
              ok: true,
              text: `“${rejecting.name}” was rejected and hidden from the Gallery${notify ? "; its author was emailed the reason" : ""}.`,
            },
      );
      setRejecting(null);
    } catch {
      setOwnerNotice({
        ok: false,
        text: `Could not reject “${rejecting.name}”.`,
      });
    } finally {
      setOwnerBusy(null);
    }
  }
  return {
    duplicateReport,
    setDuplicateReport,
    ownerBusy,
    pendingPresentation: pending,
    rejecting,
    setRejecting,
    reviewing,
    setReviewing,
    withdrawEntry,
    setPresentation,
    rejectEntry,
  };
}
