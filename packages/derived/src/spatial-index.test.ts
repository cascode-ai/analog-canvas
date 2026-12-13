import { createEmptyDocument, createRoutePath } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { resolveDocumentRoutingGeometry } from "./resolved-route-geometry";
import {
  buildBoundsSpatialIndex,
  buildDocumentSpatialIndex,
  createMutableBoundsSpatialIndex,
} from "./spatial-index";

describe("bounds spatial index", () => {
  it("keeps input order across buckets and includes exact boundaries", () => {
    const index = buildBoundsSpatialIndex(
      [
        { bounds: { x: -100, y: 0, width: 200, height: 0 }, value: "rail" },
        { bounds: { x: 100, y: 0, width: 0, height: 100 }, value: "edge" },
        { bounds: { x: 300, y: 300, width: 10, height: 10 }, value: "far" },
      ],
      40,
    );

    expect(index.queryPoint({ x: 100, y: 0 })).toEqual(["rail", "edge"]);
    expect(index.queryBounds({ x: -120, y: -1, width: 20, height: 2 })).toEqual(
      ["rail"],
    );
  });

  it("finds broad geometry and distant bounds in input order without enumerating their buckets", () => {
    const index = buildBoundsSpatialIndex(
      [
        { bounds: { x: 10, y: 10, width: 30, height: 30 }, value: "near" },
        {
          bounds: { x: 0, y: 0, width: 1e308, height: 1e308 },
          value: "wide body",
        },
        { bounds: { x: 1e300, y: 0, width: 4, height: 4 }, value: "distant" },
        { bounds: { x: 80, y: 80, width: 30, height: 30 }, value: "far" },
      ],
      40,
    );

    expect(index.queryPoint({ x: 40, y: 40 })).toEqual(["near", "wide body"]);
    expect(index.queryPoint({ x: 1e300, y: 4 })).toEqual([
      "wide body",
      "distant",
    ]);
    expect(index.queryPoint({ x: -1, y: 1 })).toEqual([]);
    expect(
      index.queryBounds({ x: 1e308, y: 1e308, width: -1e308, height: -1e308 }),
    ).toEqual(["near", "wide body", "distant", "far"]);
  });

  it("indexes non-orthogonal segments without claiming their exact geometry", () => {
    const resolver = new InMemorySymbolResolver(builtInSymbols);
    const document = createEmptyDocument("spatial", "Spatial");
    document.junctions.push(
      { id: "a", netId: "n", position: { x: 0, y: 0 } },
      { id: "b", netId: "n", position: { x: 40, y: 40 } },
    );
    document.nets.push({ id: "n", terminals: [] });
    document.routes.push(
      createRoutePath({
        id: "diagonal",
        netId: "n",
        start: { kind: "junction", junctionId: "a" },
        end: { kind: "junction", junctionId: "b" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const geometry = resolveDocumentRoutingGeometry(document, resolver);
    const index = buildDocumentSpatialIndex(document, geometry);

    expect(index.routeSegments.queryPoint({ x: 20, y: 20 })).toEqual([
      expect.objectContaining({ routeId: "diagonal", orientation: "other" }),
    ]);
  });

  it("supports incremental updates, deletes, and broad bounds in mutable spatial index (#2698)", () => {
    const index = createMutableBoundsSpatialIndex<string>(40);
    expect(index.size).toBe(0);
    expect(index.queryPoint({ x: 0, y: 0 })).toEqual([]);

    index.set("a", { x: 0, y: 0, width: 50, height: 10 }, "a-v1");
    index.set("b", { x: 20, y: 0, width: 40, height: 10 }, "b");
    index.set("wide", { x: 0, y: 0, width: 1e308, height: 1e308 }, "wide");
    expect(index.size).toBe(3);
    expect(index.queryPoint({ x: 30, y: 5 })).toEqual(["a-v1", "b", "wide"]);

    // Updating an existing key preserves its original order unless an explicit order is given.
    index.set("a", { x: 10, y: 0, width: 50, height: 10 }, "a-v2");
    expect(index.size).toBe(3);
    expect(index.queryPoint({ x: 30, y: 5 })).toEqual(["a-v2", "b", "wide"]);

    // Explicit order repositions an item deterministically (e.g. split route insertion).
    index.set(
      "a-split",
      { x: 10, y: 0, width: 50, height: 10 },
      "a-split",
      0.5,
    );
    expect(index.queryPoint({ x: 30, y: 5 })).toEqual([
      "a-v2",
      "a-split",
      "b",
      "wide",
    ]);

    expect(index.delete("b")).toBe(true);
    expect(index.delete("b")).toBe(false);
    expect(index.size).toBe(3);
    expect(index.queryPoint({ x: 30, y: 5 })).toEqual([
      "a-v2",
      "a-split",
      "wide",
    ]);
    expect(
      index.queryBounds({ x: 0, y: 0, width: 1e308, height: 1e308 }),
    ).toEqual(["a-v2", "a-split", "wide"]);

    // Repeated updates/deletes trigger tombstone compaction without losing live entries.
    for (let i = 0; i < 80; i += 1) {
      index.set(`tmp-${i}`, { x: 10, y: 0, width: 40, height: 10 }, `tmp-${i}`);
      index.delete(`tmp-${i}`);
    }
    expect(index.size).toBe(3);
    expect(index.queryPoint({ x: 30, y: 5 })).toEqual([
      "a-v2",
      "a-split",
      "wide",
    ]);
  });
});
