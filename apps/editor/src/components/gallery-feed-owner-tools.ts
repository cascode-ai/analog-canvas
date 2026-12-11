/**
 * The owner's and an author's tools on the wall: withdraw, reject and review
 * an entry, queue its simulation check, the duplicate report, and the
 * passing message each one leaves.
 */
import { useLayoutEffect, useRef, useState } from "react";
import type { GalleryChange, GalleryFeedEntry } from "../gallery-client";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import type { GalleryDuplicateReport } from "../gallery-duplicates";
import type { PendingGalleryFlagMap } from "../gallery-presentation-request";

const loadPresentationRequest = () => import("../gallery-presentation-request");

let lastClickOrder = 0;

function captureFlagClickOrder(): number {
  lastClickOrder = Math.max(
    lastClickOrder + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  return lastClickOrder;
}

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
  const activeFlags = useRef(new Map<string, number>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [pending, setPending] = useState<PendingGalleryFlagMap>(
    () => new Map(),
  );
  const reportPresentation = (text: string) =>
    setOwnerNotice({ ok: true, text });
  const failPresentation = (failure: {
    message: string;
    recheck?: boolean;
  }) => {
    setOwnerNotice({ ok: false, text: failure.message });
    if (failure.recheck) refreshWall(null);
  };

  async function setPresentation(
    entry: GalleryFeedEntry,
    input: GalleryPresentationChange,
  ) {
    setOwnerNotice(null);
    if (input.field !== "hiddenReadings") {
      const key = `${entry.id}:${input.field}`;
      const clickOrder = captureFlagClickOrder();
      activeFlags.current.set(key, clickOrder);
      setPending((previous) => {
        const next = new Map(previous);
        next.set(entry.id, {
          entry,
          flags: { ...next.get(entry.id)?.flags, [input.field]: input.enabled },
        });
        return next;
      });
      try {
        const { executeTrackedGalleryFlag } = await loadPresentationRequest();
        await executeTrackedGalleryFlag({
          entry,
          input,
          clickOrder,
          active: activeFlags.current,
          isMounted: () => mounted.current,
          setPending,
          callbacks: {
            progress: reportPresentation,
            confirm: (_entry, change) => refreshWall(change),
            fail: failPresentation,
          },
        });
      } catch {
        if (activeFlags.current.get(key) === clickOrder) {
          activeFlags.current.delete(key);
          if (mounted.current) {
            setPending((previous) => {
              const next = new Map(previous);
              const flags = { ...next.get(entry.id)?.flags };
              delete flags[input.field];
              if (
                flags.pinned === undefined &&
                flags.highlighted === undefined &&
                flags.verified === undefined
              )
                next.delete(entry.id);
              else next.set(entry.id, { entry, flags });
              return next;
            });
            setOwnerNotice({
              ok: false,
              text: "Gallery presentation could not load. Refresh the page and try again.",
            });
          }
        }
      }
      return;
    }
    setOwnerBusy(entry.id);
    try {
      const { runGalleryReadingsCommand } = await loadPresentationRequest();
      await runGalleryReadingsCommand(entry, input, {
        progress: reportPresentation,
        confirm: refreshWall,
        fail: failPresentation,
      });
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
    try {
      const { withdrawGalleryWallEntry } =
        await import("../gallery-lifecycle-request");
      setOwnerNotice(
        await withdrawGalleryWallEntry(entry, isOwner, removeManagedEntry),
      );
    } catch {
      setOwnerNotice({
        ok: false,
        text: `Could not confirm withdrawal of “${entry.name}”. Try again.`,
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
      const { rejectGalleryWallEntry } =
        await import("../gallery-rejection-request");
      const result = await rejectGalleryWallEntry(
        rejecting,
        reason,
        notify,
        removeManagedEntry,
      );
      setOwnerNotice({ ok: result.ok, text: result.text });
      if (result.rejected) setRejecting(null);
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
