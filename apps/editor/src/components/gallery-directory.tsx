import { lazy, Suspense, useEffect, useState } from "react";
import { creditMetrics, directoryGroups } from "../gallery-contributors";
import type { DirectoryPage } from "./contributor-directory";
import { useProfileEpoch, readCredit } from "./portfolio-visibility";

const ContributorDirectory = lazy(() => import("./contributor-directory"));

function selection() {
  const p = new URLSearchParams(location.search);
  return {
    group: directoryGroups.find((k) => k === p.get("contributors")) ?? "people",
    sort: creditMetrics.find((k) => k === p.get("credit")) ?? "circuits",
    ascending: p.has("ascending"),
    q: (p.get("find") ?? "").slice(0, 80),
    offset: Math.max(0, parseInt(p.get("start") ?? "0", 10) || 0),
  };
}
export type DirectoryFilter = ReturnType<typeof selection>;

// Keep the dialog and its styles off the wall. Start the selected page as
// soon as the directory opens, including on return from a contributor link.
export function GalleryDirectory({ dismiss }: { dismiss: () => void }) {
  const [filter, setFilter] = useState(selection);
  const { group, sort, ascending, q, offset } = filter;
  const [page, setPage] = useState<DirectoryPage | null>();
  const epoch = useProfileEpoch();
  useEffect(() => {
    setPage(undefined);
    const params = new URLSearchParams({
      group,
      sort,
      q,
      offset: String(offset),
      direction: ascending ? "asc" : "desc",
    });
    return readCredit<DirectoryPage>(
      "contributors?" + params,
      setPage,
      q ? 220 : 0,
    );
  }, [group, sort, ascending, q, offset, epoch]);
  return (
    <Suspense fallback={null}>
      <ContributorDirectory
        dismiss={dismiss}
        filter={filter}
        setFilter={setFilter}
        page={page}
        epoch={epoch}
      />
    </Suspense>
  );
}
