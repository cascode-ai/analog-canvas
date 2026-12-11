import { useLayoutEffect, useRef, useState } from "react";
import type {
  GalleryFlagChange,
  GalleryPresentationEntry,
} from "../../../../worker/gallery-presentation";
import type { GalleryChange } from "../gallery-client";
import {
  executeTrackedGalleryFlag,
  withPendingGalleryFlag,
  type GalleryPresentationFailure,
  type PendingGalleryFlagMap,
  type PendingGalleryFlags,
} from "../gallery-presentation-request";

export type { PendingGalleryFlags };

let lastClickOrder = 0;

function captureFlagClickOrder(): number {
  lastClickOrder = Math.max(
    lastClickOrder + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  return lastClickOrder;
}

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
  const [pending, setPending] = useState<PendingGalleryFlagMap>(
    () => new Map(),
  );

  async function setFlag(
    entry: GalleryPresentationEntry,
    input: GalleryFlagChange,
  ) {
    setPending((previous) =>
      withPendingGalleryFlag(previous, entry, input.field, input.enabled),
    );
    const clickOrder = captureFlagClickOrder();
    active.current.set(`${entry.id}:${input.field}`, clickOrder);
    await executeTrackedGalleryFlag({
      entry,
      input,
      clickOrder,
      active: active.current,
      isMounted: () => mounted.current,
      setPending,
      callbacks: { confirm, fail, progress },
    });
  }
  return { pending, setFlag };
}
