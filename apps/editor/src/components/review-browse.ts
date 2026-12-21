import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  authorFromSearch,
  conceptsFromSearch,
  mineFromSearch,
  referencesOnlyByDefault,
  referencesOnlyFromSearch,
  scopeFromSearch,
  tagsFromSearch,
  type NetlistFilter,
  type MineFilter,
  type ReviewSort,
} from "../review-queue";
import { useGalleryConceptTree } from "./gallery-concept-tree";

const storageKey = "icm.review.browse.v1";
const keys = [
  "scope",
  "sort",
  "refs",
  "author",
  "mine",
  "tags",
  "functions",
  "implementations",
  "attributes",
  "q",
  "netlist",
];
interface Place {
  id?: string;
  scrollTop?: number;
  anchor?: string;
}
type References = Record<string, boolean>;

function readVisit() {
  const address = new URLSearchParams(window.location.search);
  let last = "";
  const places = new Map<string, Place>();
  const references: References = {};
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (typeof saved?.last === "string") {
      last = saved.last;
      for (const [scope, value] of Object.entries(saved.references))
        if (typeof value === "boolean") references[scope] = value;
      for (const [key, place] of saved.places) {
        if (typeof key === "string" && typeof place?.id === "string") {
          const clean: Place = { id: place.id };
          if (Number.isFinite(place.scrollTop) && place.scrollTop >= 0)
            clean.scrollTop = place.scrollTop;
          if (typeof place.anchor === "string") clean.anchor = place.anchor;
          places.set(key, clean);
        }
      }
    }
  } catch {
    /* Start without saved positions when browser storage is unavailable. */
  }
  // A drawing-only link (including Gallery's source hint) opens over the reader's list.
  const resume =
    last &&
    !keys.some(
      (key) => address.has(key) && !(key === "scope" && address.has("id")),
    );
  const query = resume ? last : address.toString();
  const params = new URLSearchParams(query);
  const netlist = params.get("netlist");
  const scope = scopeFromSearch(query);
  const mine = mineFromSearch(query);
  references[mine ? "mine:" + scope : scope] = mine
    ? params.get("refs") === "1"
    : referencesOnlyFromSearch(query);
  return {
    places,
    references,
    scope,
    query,
    id: address.get("id"),
    search: params.get("q") ?? "",
    netlist: netlist === "with" || netlist === "without" ? netlist : "any",
  };
}

export function useReviewFilters(sort: ReviewSort) {
  const [visit] = useState(readVisit);
  const [scope, setScope] = useState(visit.scope);
  const [author, setAuthor] = useState(() => authorFromSearch(visit.query));
  const [mine, setMine] = useState<MineFilter | null>(() =>
    mineFromSearch(visit.query),
  );
  const [tags, setTags] = useState(() => tagsFromSearch(visit.query));
  const [concepts, setConcepts] = useState(() =>
    conceptsFromSearch(visit.query),
  );
  // A tag that names a concept, from a link before the concept tree, is
  // chosen as the concept, which the tree shows (#2751).
  const conceptTree = useGalleryConceptTree();
  useEffect(() => {
    if (!conceptTree || tags.length === 0) return;
    const patch = conceptTree.tagsAsConcepts({ ...concepts, tags });
    if (!patch) return;
    const { tags: kept = tags, ...moved } = patch;
    setTags(kept);
    setConcepts((current) => ({ ...current, ...moved }));
  }, [conceptTree, tags, concepts]);
  const [search, setSearch] = useState(visit.search);
  const [netlist, setNetlist] = useState<NetlistFilter>(
    visit.netlist as NetlistFilter,
  );
  const [references, setReferences] = useState(visit.references);
  const referencesFor = useCallback(
    (source: string) =>
      references[mine ? "mine:" + source : source] ??
      (!mine && referencesOnlyByDefault(source)),
    [references, mine],
  );
  const referencesOnly = referencesFor(scope);
  const setReferencesOnly = (value: boolean, forMine = Boolean(mine)) =>
    setReferences((current) => ({
      ...current,
      [forMine ? "mine:" + scope : scope]: value,
    }));
  const params = new URLSearchParams({ scope, sort });
  if (referencesOnly !== (!mine && referencesOnlyByDefault(scope)))
    params.set("refs", referencesOnly ? "1" : "0");
  if (author) params.set("author", author);
  if (mine) params.set("mine", mine);
  if (tags.length) params.set("tags", tags.join(","));
  for (const kind of ["functions", "implementations", "attributes"] as const)
    if (concepts[kind].length) params.set(kind, concepts[kind].join(","));
  if (search) params.set("q", search);
  if (netlist !== "any") params.set("netlist", netlist);
  const key = params.toString();
  const place = visit.places.get(key);
  const save = useCallback(
    (change: Place) => {
      const prior = visit.places.get(key);
      visit.places.delete(key);
      visit.places.set(key, { ...prior, ...change });
      if (visit.places.size > 64)
        visit.places.delete(visit.places.keys().next().value!);
      try {
        localStorage.setItem(
          storageKey,
          JSON.stringify({ last: key, references, places: [...visit.places] }),
        );
      } catch {
        /* The in-memory positions still work. */
      }
    },
    [key, references, visit],
  );
  return {
    scope,
    setScope,
    author,
    setAuthor,
    mine,
    setMine,
    tags,
    setTags,
    concepts,
    setConcepts,
    search,
    setSearch,
    netlist,
    setNetlist,
    referencesFor,
    referencesOnly,
    setReferencesOnly,
    key,
    place,
    save,
    link: visit.id,
  };
}

export function useReviewAddress(key: string, id: string | undefined) {
  useLayoutEffect(() => {
    const url = new URL(window.location.href);
    for (const k of keys) url.searchParams.delete(k);
    new URLSearchParams(key).forEach((value, k) =>
      url.searchParams.set(k, value),
    );
    if (url.searchParams.get("id") !== id) url.searchParams.delete("message");
    if (id) url.searchParams.set("id", id);
    else url.searchParams.delete("id");
    window.history.replaceState(window.history.state, "", url);
  }, [key, id]);
}
