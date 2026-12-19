import { useEffect, useState } from "react";
import { useProfileEpoch, readCredit, settle } from "./portfolio-visibility";

type Author = { author: string; username?: string };
type Work = Author & {
  fixers?: Author[];
  id: string;
  name: string;
  revisionId?: string;
};
type Edge = Work & {
  kinds: string[];
  revisions: { id: string; kind: string; author: string }[];
};
export type Tree = {
  current: Work;
  upstream: Edge[];
  downstream: Edge[];
  unavailable: boolean;
};

export function useCircuitTree(id: string | undefined) {
  const epoch = useProfileEpoch();
  const [tree, set] = useState<Tree | null>();
  useEffect(() => set(undefined), [id]);
  // A reread after a profile change keeps the tree shown until it answers.
  useEffect(() => {
    if (!id) return;
    return readCredit<Tree>(
      encodeURIComponent(id) + "/tree",
      // An answer about another circuit is no tree of this one.
      (result, status) =>
        set(
          result && result.current?.id !== id ? null : settle(result, status),
        ),
    );
  }, [id, epoch]);
  return tree;
}
