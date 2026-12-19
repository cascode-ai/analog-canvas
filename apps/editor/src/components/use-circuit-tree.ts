import { useEffect, useState } from "react";
import { useProfileEpoch, readCredit } from "./portfolio-visibility";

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
  useEffect(() => {
    set(undefined);
    if (!id) return;
    return readCredit<Tree>(encodeURIComponent(id) + "/tree", (result) => {
      set(result?.current?.id === id ? result : null);
    });
  }, [id, epoch]);
  return tree;
}
