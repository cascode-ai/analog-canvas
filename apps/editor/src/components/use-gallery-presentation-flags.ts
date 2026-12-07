import { useLayoutEffect, useRef, useState } from "react";
import type {
  GalleryFlagChange,
  GalleryPresentationChange,
  GalleryPresentationEntry,
} from "../../../../worker/gallery-presentation";
import { announceGalleryChange, type GalleryChange } from "../gallery-client";
import type {
  GalleryPresentationFailure,
  GalleryPresentationProgress,
} from "../gallery-presentation-request";
import { isRequestFailure } from "../request-failure";
import { nextGalleryFlagOrder } from "../gallery-flag-command";

const messages = {
  saved: "Saved. Syncing to this region…",
  synced: "Synced to this region.",
  pending: "Saved. Waiting for this region to sync.",
} satisfies Record<GalleryPresentationProgress, string>;

export function galleryPresentationMessage(
  name: string,
  field: GalleryPresentationChange["field"],
  stage: GalleryPresentationProgress,
) {
  const label = {
    pinned: "Pin",
    highlighted: "Highlight",
    hiddenReadings: "Card readings",
  }[field];
  return `${label} for “${name}”. ${messages[stage]}`;
}

export type PendingGalleryFlags = Partial<
  Record<GalleryFlagChange["field"], boolean>
>;

/** Show the latest choice for each field while its writer confirms the command. */
export function useGalleryPresentationFlags({
  confirm,
  fail,
  progress,
}: {
  confirm: (entry: GalleryPresentationEntry, result: GalleryChange) => void;
  fail: (result: GalleryPresentationFailure) => void;
  progress: (message: string) => void;
}) {
  const active = useRef(new Map<string, number>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [pending, setPending] = useState(
    () =>
      new Map<
        string,
        { entry: GalleryPresentationEntry; flags: PendingGalleryFlags }
      >(),
  );

  async function setFlag(
    entry: GalleryPresentationEntry,
    { field, enabled }: GalleryFlagChange,
  ) {
    function showPending(value?: boolean) {
      setPending((previous) => {
        const next = new Map(previous);
        const flags = { ...next.get(entry.id)?.flags, [field]: value };
        if (flags.pinned === undefined && flags.highlighted === undefined)
          next.delete(entry.id);
        else next.set(entry.id, { entry, flags });
        return next;
      });
    }

    showPending(enabled);
    const key = `${entry.id}:${field}`;
    const order = nextGalleryFlagOrder();
    active.current.set(key, order);
    try {
      const { updateGalleryPresentation } =
        await import("../gallery-presentation-request");
      const isCurrent = () =>
        mounted.current && active.current.get(key) === order;
      const result = await updateGalleryPresentation(
        entry,
        { field, enabled },
        order,
        {
          isCurrent,
          report: (state) => {
            if (isCurrent())
              progress(galleryPresentationMessage(entry.name, field, state));
          },
        },
      );
      const apply = isCurrent();
      if (!isRequestFailure(result)) {
        if (result.propagationPending) return;
        const reread = { entryId: entry.id, rereadPresentation: field };
        if (mounted.current) confirm(entry, apply ? result : reread);
        // Other views read the committed state, so a late notification
        // never carries an older flag over a newer choice.
        announceGalleryChange(reread, !mounted.current);
      } else if (apply) {
        fail(result);
      }
    } catch {
      if (mounted.current && active.current.get(key) === order)
        fail({
          failure: "server-error",
          message:
            "Gallery presentation could not load. Refresh the page and try again.",
        });
    } finally {
      if (active.current.get(key) === order) {
        active.current.delete(key);
        if (mounted.current) showPending();
      }
    }
  }
  return { pending, setFlag };
}
