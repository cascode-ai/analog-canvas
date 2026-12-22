// The concept tree's rows (#2751), loaded with the taxonomy they list: the
// wall's first paint shows only the groups' names (gallery-concept-tree.tsx).
// Choosing a function opens its implementations in place; a kind's choices
// match any of them, and kinds narrow together.

import { useId, useMemo, useState, type ReactNode } from "react";
import {
  toggleGalleryFunction,
  type GalleryConceptSelection,
} from "../gallery-concept-selection";
import {
  galleryConceptTree,
  type GalleryTreeConcept,
} from "../gallery-concept-tree";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import {
  ANY_CUSTOM_TAG,
  compareGalleryLabels,
  galleryTagLabel,
} from "../gallery-tag-label";
import type { GalleryConceptTreeProps } from "./gallery-concept-tree";

const CUSTOM = "Custom & legacy";

export default function GalleryConceptTreeBody({
  counts,
  countsLoading = false,
  selection,
  onChange,
  tree = galleryConceptTree(),
}: GalleryConceptTreeProps) {
  const id = useId();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // A restored link can choose a tag that has left the catalogue; it stays
  // listed, and removable. Origin tags are the Source row's, not here.
  const custom = useMemo(() => {
    const byTag = new Map(counts.tags.map(({ tag, count }) => [tag, count]));
    for (const tag of selection.tags) if (!byTag.has(tag)) byTag.set(tag, 0);
    return [...byTag]
      .filter(
        ([tag]) =>
          tag !== ANY_CUSTOM_TAG &&
          !galleryOriginTagMark(tag) &&
          !tree.resolveTag(tag),
      )
      .map(([tag, count]) => ({ tag, count, label: galleryTagLabel(tag) }))
      .sort((a, b) => compareGalleryLabels(a.label, b.label));
  }, [tree, counts.tags, selection.tags]);
  const unknown = countsLoading && counts.tags.length === 0;
  const shown = (count: number | undefined) => (unknown ? "…" : (count ?? 0));
  const toggle = (list: readonly string[], item: string) =>
    list.includes(item)
      ? list.filter((each) => each !== item)
      : [...list, item];

  // A group: its heading, which chooses or lets go everything in it, and
  // what it holds once open.
  const group = (
    name: string,
    members: readonly string[],
    selected: number,
    count: number,
    choose: (all: boolean) => void,
    body: ReactNode,
    index: number,
    // Something chosen inside it that its heading does not count.
    holds = false,
  ) => {
    const all = members.length > 0 && selected === members.length;
    const open = !(collapsed[name] ?? (selected === 0 && !holds));
    const groupId = `${id}-concept-group-${index}`;
    return (
      <div key={name} className="gallery-tag-group" data-open={open}>
        <div className="gallery-tag-group-heading">
          <button
            type="button"
            role="checkbox"
            aria-label={name}
            aria-checked={all ? true : selected ? "mixed" : false}
            className="gallery-tag-group-select"
            onClick={() => {
              choose(!all);
              setCollapsed((previous) => ({ ...previous, [name]: false }));
            }}
          >
            <span className="gallery-tag-check" aria-hidden="true">
              {all ? "✓" : selected ? "−" : ""}
            </span>
            <span className="gallery-tag-group-name" title={name}>
              {name}
            </span>
            <span className="gallery-sidebar-count" aria-hidden="true">
              {shown(count)}
            </span>
          </button>
          <button
            type="button"
            className="gallery-tag-group-expand"
            aria-label={`${open ? "Collapse" : "Expand"} ${name}`}
            aria-expanded={open}
            aria-controls={groupId}
            onClick={() =>
              setCollapsed((previous) => ({ ...previous, [name]: open }))
            }
          >
            <span aria-hidden="true">›</span>
          </button>
        </div>
        <div id={groupId} hidden={!open}>
          {open ? body : null}
        </div>
      </div>
    );
  };

  const option = (
    concept: { key: string; label: string; testId: string },
    pressed: boolean,
    count: number | undefined,
    onClick: () => void,
    nested = false,
  ) => (
    <button
      key={concept.key}
      type="button"
      className={
        nested
          ? "gallery-sidebar-option gallery-sidebar-tag gallery-sidebar-implementation"
          : "gallery-sidebar-option gallery-sidebar-tag"
      }
      data-testid={concept.testId}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <span className="gallery-tag-check" aria-hidden="true">
        {pressed ? "✓" : ""}
      </span>
      <span className="gallery-tag-name" title={concept.label}>
        {concept.label}
      </span>
      <span className="gallery-sidebar-count">{shown(count)}</span>
    </button>
  );
  const conceptOption = (
    concept: GalleryTreeConcept,
    pressed: boolean,
    count: number | undefined,
    onClick: () => void,
    nested = false,
  ) =>
    option(
      {
        key: concept.id,
        label: concept.label,
        testId: `gallery-concept-${concept.id}`,
      },
      pressed,
      count,
      onClick,
      nested,
    );

  const attributeIds = tree.attributes.concepts.map((concept) => concept.id);
  const customTags = custom.map(({ tag }) => tag);
  const anyCustom = selection.tags.includes(ANY_CUSTOM_TAG);
  // The other tags chosen are origins, the Source row's.
  const otherTags = selection.tags.filter(
    (tag) => tag !== ANY_CUSTOM_TAG && !customTags.includes(tag),
  );
  return (
    <div className="gallery-tag-groups" aria-busy={countsLoading}>
      {tree.groups.map(({ name, functions }, index) => {
        const ids = functions.map((fn) => fn.id);
        const chosen = ids.filter((fn) => selection.functions.includes(fn));
        const count = functions.reduce(
          (sum, fn) => sum + (counts.functions[fn.id] ?? 0),
          0,
        );
        // An implementation chosen without its function (a card's tag, an
        // older link) shows beneath each function offering it: nothing
        // chosen is hidden.
        const offersChosen = (fn: (typeof functions)[number]) =>
          fn.implementations.some((each) =>
            selection.implementations.includes(each.id),
          );
        return group(
          name,
          ids,
          chosen.length,
          count,
          (all) => {
            if (all)
              onChange({
                functions: [...new Set([...selection.functions, ...ids])],
              });
            else {
              let next: GalleryConceptSelection = selection;
              for (const fn of chosen)
                next = { ...next, ...toggleGalleryFunction(next, fn, tree) };
              onChange({
                functions: next.functions,
                implementations: next.implementations,
              });
            }
          },
          functions.map((fn) => {
            const pressed = selection.functions.includes(fn.id);
            return (
              <div
                key={fn.id}
                className="gallery-concept-function"
                data-testid={`gallery-function-${fn.id}`}
              >
                {conceptOption(fn, pressed, counts.functions[fn.id], () =>
                  onChange(toggleGalleryFunction(selection, fn.id, tree)),
                )}
                {(pressed || offersChosen(fn)) &&
                fn.implementations.length > 0 ? (
                  <div
                    role="group"
                    aria-label={`${fn.label} implementations`}
                    data-testid={`gallery-implementations-${fn.id}`}
                  >
                    {fn.implementations.map((implementation) =>
                      conceptOption(
                        implementation,
                        selection.implementations.includes(implementation.id),
                        counts.implementations[implementation.id],
                        () =>
                          onChange({
                            implementations: toggle(
                              selection.implementations,
                              implementation.id,
                            ),
                          }),
                        true,
                      ),
                    )}
                  </div>
                ) : null}
              </div>
            );
          }),
          index,
          functions.some(offersChosen),
        );
      })}
      {group(
        tree.attributes.name,
        attributeIds,
        attributeIds.filter((each) => selection.attributes.includes(each))
          .length,
        counts.attributed ??
          attributeIds.reduce(
            (sum, each) => sum + (counts.attributes[each] ?? 0),
            0,
          ),
        (all) =>
          onChange({
            attributes: all
              ? [...new Set([...selection.attributes, ...attributeIds])]
              : selection.attributes.filter(
                  (each) => !attributeIds.includes(each),
                ),
          }),
        tree.attributes.concepts.map((concept) =>
          conceptOption(
            concept,
            selection.attributes.includes(concept.id),
            counts.attributes[concept.id],
            () =>
              onChange({
                attributes: toggle(selection.attributes, concept.id),
              }),
          ),
        ),
        tree.groups.length,
      )}
      {custom.length > 0
        ? group(
            CUSTOM,
            customTags,
            anyCustom
              ? customTags.length
              : customTags.filter((tag) => selection.tags.includes(tag)).length,
            counts.custom ?? custom.reduce((sum, each) => sum + each.count, 0),
            (all) =>
              onChange({
                tags: all ? [...otherTags, ANY_CUSTOM_TAG] : otherTags,
              }),
            custom.map(({ tag, count, label }) =>
              option(
                {
                  key: tag,
                  label,
                  testId: `gallery-tag-option-${tag.replace(/\s/gu, "-")}`,
                },
                selection.tags.includes(tag),
                count,
                // One tag narrows the whole group to itself.
                () =>
                  onChange({
                    tags: anyCustom
                      ? [...otherTags, tag]
                      : toggle(selection.tags, tag),
                  }),
              ),
            ),
            tree.groups.length + 1,
          )
        : null}
    </div>
  );
}
