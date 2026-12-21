// The Gallery's concept tree (#2751), shared by the wall's sidebar and
// Review's Filter: group → function → implementation, the design
// attributes, and Custom & legacy for tags that name no concept. Its rows
// load with the taxonomy (gallery-concept-tree-view.tsx), off the wall's
// first paint; until then the groups' names hold their place.

import { lazy, Suspense, useEffect, useState } from "react";
import type { GalleryTagOption } from "../gallery-client";
import {
  loadGalleryConceptTree,
  type GalleryConceptSelection,
} from "../gallery-concept-selection";
import type { GalleryConceptTree } from "../gallery-concept-tree";
import { galleryTagGroups } from "../gallery-taxonomy";
import "./gallery-tag-groups.css";

const GALLERY_CUSTOM_GROUP = "Custom & legacy";

/** Circuits under each concept and custom tag, as the wall's filters leave them. */
export interface GalleryConceptCounts {
  functions: Readonly<Record<string, number>>;
  implementations: Readonly<Record<string, number>>;
  attributes: Readonly<Record<string, number>>;
  /** Circuits with any design attribute; else the attributes' sum. */
  attributed?: number;
  tags: readonly GalleryTagOption[];
  /** Circuits with any custom tag; else the custom tags' sum. */
  custom?: number;
}

export interface GalleryConceptTreeProps {
  counts: GalleryConceptCounts;
  countsLoading?: boolean;
  selection: GalleryConceptSelection;
  onChange: (patch: Partial<GalleryConceptSelection>) => void;
  /** The tree, when its caller already holds it. */
  tree?: GalleryConceptTree;
}

/** The concept tree once it has loaded; null until then. */
export function useGalleryConceptTree(): GalleryConceptTree | null {
  const [tree, setTree] = useState<GalleryConceptTree | null>(null);
  useEffect(() => {
    let live = true;
    // Without the tree the sidebar keeps its groups' names.
    loadGalleryConceptTree().then(
      (loaded) => {
        if (live) setTree(loaded);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return tree;
}

const GalleryConceptTreeBody = lazy(
  () => import("./gallery-concept-tree-view"),
);

export function GalleryConceptTreeView(props: GalleryConceptTreeProps) {
  return (
    <Suspense fallback={<GalleryConceptTreePlaceholder />}>
      <GalleryConceptTreeBody {...props} />
    </Suspense>
  );
}

/** The groups' names, closed and uncounted, while the tree loads. */
export function GalleryConceptTreePlaceholder() {
  return (
    <div className="gallery-tag-groups" aria-busy="true">
      {[...galleryTagGroups.map(([name]) => name), GALLERY_CUSTOM_GROUP].map(
        (name) => (
          <div key={name} className="gallery-tag-group" data-open={false}>
            <div className="gallery-tag-group-heading">
              <button
                type="button"
                role="checkbox"
                aria-label={name}
                aria-checked={false}
                className="gallery-tag-group-select"
                disabled
              >
                <span className="gallery-tag-check" aria-hidden="true" />
                <span className="gallery-tag-group-name" title={name}>
                  {name}
                </span>
                <span className="gallery-sidebar-count" aria-hidden="true">
                  …
                </span>
              </button>
              <button
                type="button"
                className="gallery-tag-group-expand"
                aria-label={`Expand ${name}`}
                aria-expanded={false}
                disabled
              >
                <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>
        ),
      )}
    </div>
  );
}
