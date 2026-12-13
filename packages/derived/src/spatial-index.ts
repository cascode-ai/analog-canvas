import type { Point, Rect, SchematicDocument } from "@icm/model";

import { segmentNeedsExactPointQuery } from "./segment-geometry.js";
import type { ResolvedDocumentRoutingGeometry } from "./resolved-route-geometry.js";

export interface SpatialEntry<T> {
  readonly bounds: Rect;
  readonly value: T;
}

export interface BoundsSpatialIndex<T> {
  readonly size: number;
  queryBounds(bounds: Rect): readonly T[];
  queryPoint(point: Point): readonly T[];
}

export interface MutableBoundsSpatialIndex<T> extends BoundsSpatialIndex<T> {
  /**
   * Insert or replace an entry. Updating an existing key preserves its original
   * ordering unless an explicit `order` is provided (e.g., placing split routes
   * where their parent route sat in `document.routes`).
   */
  set(key: string, bounds: Rect, value: T, order?: number): void;
  delete(key: string): boolean;
}

export interface IndexedRouteSegment {
  readonly routeId: string;
  readonly netId: string;
  readonly segmentIndex: number;
  readonly from: Point;
  readonly to: Point;
  readonly bounds: Rect;
  readonly orientation: "horizontal" | "vertical" | "other";
}

export interface DocumentSpatialIndex {
  readonly documentId: string;
  readonly documentRevision: number;
  readonly routeSegments: BoundsSpatialIndex<IndexedRouteSegment>;
  /** A clamped floating-point projection can escape the stored segment bounds. */
  readonly hasInexactDistanceBounds?: true;
  /** Short segments need the exact point predicate, not a fixed-distance box. */
  readonly shortRouteSegments?: readonly IndexedRouteSegment[];
}

function normalizedBounds(bounds: Rect): Rect {
  const x = Math.min(bounds.x, bounds.x + bounds.width);
  const y = Math.min(bounds.y, bounds.y + bounds.height);
  return {
    x,
    y,
    width: Math.abs(bounds.width),
    height: Math.abs(bounds.height),
  };
}

function closedBoundsOverlap(left: Rect, right: Rect): boolean {
  return (
    left.x <= right.x + right.width &&
    left.x + left.width >= right.x &&
    left.y <= right.y + right.height &&
    left.y + left.height >= right.y
  );
}

const FAST_COORD_LIMIT = 0x1000000;
const FAST_COORD_SPAN = 0x2000000;
const MAX_BUCKETS_PER_RANGE = 4096;

function fastBucketKey(x: number, y: number): number | undefined {
  if (
    x >= -FAST_COORD_LIMIT &&
    x < FAST_COORD_LIMIT &&
    y >= -FAST_COORD_LIMIT &&
    y < FAST_COORD_LIMIT
  ) {
    return (x + FAST_COORD_LIMIT) * FAST_COORD_SPAN + (y + FAST_COORD_LIMIT);
  }
  return undefined;
}

function slowBucketKey(x: number, y: number): string {
  return `${x}\0${y}`;
}

function bucketRange(bounds: Rect, cellSize: number) {
  const minX = Math.floor(bounds.x / cellSize);
  const maxX = Math.floor((bounds.x + bounds.width) / cellSize);
  const minY = Math.floor(bounds.y / cellSize);
  const maxY = Math.floor((bounds.y + bounds.height) / cellSize);
  // Avoid unbounded work on large spans and coordinates at which an integer
  // bucket loop cannot advance by one.
  if (
    ![minX, maxX, minY, maxY].every(Number.isSafeInteger) ||
    (maxX - minX + 1) * (maxY - minY + 1) > MAX_BUCKETS_PER_RANGE
  )
    return undefined;
  return { minX, maxX, minY, maxY };
}

interface BucketRecord<T> {
  readonly bounds: Rect;
  readonly value: T;
  readonly order: number;
  alive: boolean;
}

/** Shared deterministic uniform-grid storage used by both static and mutable indexes. */
class SpatialBucketStore<T> {
  readonly records: BucketRecord<T>[] = [];
  private readonly fastBuckets = new Map<number, number[]>();
  private readonly slowBuckets = new Map<string, number[]>();
  private readonly broadEntries: number[] = [];
  private seenStamp: Uint32Array;
  private generation = 0;

  constructor(
    private readonly cellSize: number,
    initialCapacity = 64,
  ) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new Error("Spatial index cell size must be a positive number");
    }
    this.seenStamp = new Uint32Array(Math.max(16, initialCapacity));
  }

  insert(bounds: Rect, value: T, order: number): BucketRecord<T> {
    const slot = this.records.length;
    const normalized = normalizedBounds(bounds);
    const record: BucketRecord<T> = {
      bounds: normalized,
      value,
      order,
      alive: true,
    };
    this.records.push(record);
    if (slot >= this.seenStamp.length) {
      const grown = new Uint32Array(
        Math.max(this.seenStamp.length * 2, slot + 1),
      );
      grown.set(this.seenStamp);
      this.seenStamp = grown;
    }
    this.indexSlot(slot, normalized);
    return record;
  }

  private indexSlot(slot: number, bounds: Rect): void {
    const range = bucketRange(bounds, this.cellSize);
    if (!range) {
      this.broadEntries.push(slot);
      return;
    }
    const { minX, maxX, minY, maxY } = range;
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        const fastKey = fastBucketKey(x, y);
        if (fastKey !== undefined) {
          let members = this.fastBuckets.get(fastKey);
          if (!members) {
            members = [];
            this.fastBuckets.set(fastKey, members);
          }
          members.push(slot);
        } else {
          const slowKey = slowBucketKey(x, y);
          let members = this.slowBuckets.get(slowKey);
          if (!members) {
            members = [];
            this.slowBuckets.set(slowKey, members);
          }
          members.push(slot);
        }
      }
    }
  }

  compact(aliveRecords: readonly BucketRecord<T>[]): void {
    this.records.length = 0;
    this.fastBuckets.clear();
    this.slowBuckets.clear();
    this.broadEntries.length = 0;
    this.generation = 0;
    if (this.seenStamp.length < aliveRecords.length) {
      this.seenStamp = new Uint32Array(Math.max(16, aliveRecords.length * 2));
    } else {
      this.seenStamp.fill(0);
    }
    for (let i = 0; i < aliveRecords.length; i += 1) {
      const record = aliveRecords[i]!;
      this.records.push(record);
      this.indexSlot(i, record.bounds);
    }
  }

  queryBounds(input: Rect, activeCount: number): readonly T[] {
    if (activeCount === 0) return [];
    const bounds = normalizedBounds(input);
    const range = bucketRange(bounds, this.cellSize);
    const matched: BucketRecord<T>[] = [];
    if (!range) {
      for (let i = 0; i < this.records.length; i += 1) {
        const record = this.records[i]!;
        if (record.alive && closedBoundsOverlap(record.bounds, bounds))
          matched.push(record);
      }
    } else {
      this.generation += 1;
      if (this.generation >= 0xffffffff) {
        this.seenStamp.fill(0);
        this.generation = 1;
      }
      const gen = this.generation;
      for (let i = 0; i < this.broadEntries.length; i += 1) {
        const slot = this.broadEntries[i]!;
        const record = this.records[slot]!;
        if (!record.alive) continue;
        this.seenStamp[slot] = gen;
        if (closedBoundsOverlap(record.bounds, bounds)) matched.push(record);
      }
      const { minX, maxX, minY, maxY } = range;
      for (let x = minX; x <= maxX; x += 1) {
        for (let y = minY; y <= maxY; y += 1) {
          const fastKey = fastBucketKey(x, y);
          const members =
            fastKey !== undefined
              ? this.fastBuckets.get(fastKey)
              : this.slowBuckets.get(slowBucketKey(x, y));
          if (!members) continue;
          for (let i = 0; i < members.length; i += 1) {
            const slot = members[i]!;
            if (this.seenStamp[slot] === gen) continue;
            this.seenStamp[slot] = gen;
            const record = this.records[slot]!;
            if (record.alive && closedBoundsOverlap(record.bounds, bounds))
              matched.push(record);
          }
        }
      }
    }
    if (matched.length > 1) {
      matched.sort((left, right) => left.order - right.order);
    }
    const results = new Array<T>(matched.length);
    for (let i = 0; i < matched.length; i += 1) {
      results[i] = matched[i]!.value;
    }
    return results;
  }
}

/**
 * Small deterministic broad-phase index. It only removes impossible pairs;
 * callers retain their existing exact geometry predicates. Results preserve
 * input order so diagnostic identity and ordering never depend on buckets.
 */
export function buildBoundsSpatialIndex<T>(
  entries: readonly SpatialEntry<T>[],
  cellSize: number,
): BoundsSpatialIndex<T> {
  const store = new SpatialBucketStore<T>(cellSize, entries.length);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    store.insert(entry.bounds, entry.value, index);
  }
  const size = entries.length;
  const queryBounds = (input: Rect): readonly T[] =>
    store.queryBounds(input, size);
  return {
    size,
    queryBounds,
    queryPoint(point) {
      return queryBounds({ x: point.x, y: point.y, width: 0, height: 0 });
    },
  };
}

/**
 * Deterministic mutable broad-phase index for incremental batch planning and
 * label moves. Updates preserve a key's original order unless an explicit
 * `order` is supplied, and tombstones compact automatically.
 */
export function createMutableBoundsSpatialIndex<T>(
  cellSize: number,
): MutableBoundsSpatialIndex<T> {
  const store = new SpatialBucketStore<T>(cellSize);
  const byKey = new Map<string, BucketRecord<T>>();
  let nextOrder = 0;
  let deadCount = 0;

  const maybeCompact = () => {
    if (deadCount > 64 && deadCount > byKey.size) {
      store.compact([...byKey.values()]);
      deadCount = 0;
    }
  };

  const set = (key: string, bounds: Rect, value: T, order?: number) => {
    const existing = byKey.get(key);
    let assignedOrder = order;
    if (existing) {
      existing.alive = false;
      deadCount += 1;
      if (assignedOrder === undefined) assignedOrder = existing.order;
    } else if (assignedOrder === undefined) {
      assignedOrder = nextOrder;
      nextOrder += 1;
    }
    if (assignedOrder >= nextOrder) nextOrder = Math.floor(assignedOrder) + 1;
    const record = store.insert(bounds, value, assignedOrder);
    byKey.set(key, record);
    maybeCompact();
  };

  const del = (key: string): boolean => {
    const existing = byKey.get(key);
    if (!existing) return false;
    existing.alive = false;
    deadCount += 1;
    byKey.delete(key);
    maybeCompact();
    return true;
  };

  const queryBounds = (input: Rect): readonly T[] =>
    store.queryBounds(input, byKey.size);

  return {
    get size() {
      return byKey.size;
    },
    set,
    delete: del,
    queryBounds,
    queryPoint(point) {
      return queryBounds({ x: point.x, y: point.y, width: 0, height: 0 });
    },
  };
}

export function segmentBounds(from: Point, to: Point): Rect {
  return {
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    width: Math.abs(to.x - from.x),
    height: Math.abs(to.y - from.y),
  };
}

export function buildDocumentSpatialIndex(
  document: SchematicDocument,
  routingGeometry: ResolvedDocumentRoutingGeometry,
): DocumentSpatialIndex {
  if (
    routingGeometry.documentId !== document.id ||
    routingGeometry.documentRevision !== document.revision
  ) {
    throw new Error("Spatial index received stale routing geometry");
  }
  let hasInexactDistanceBounds = false;
  const segments = document.routes.flatMap((route) => {
    const geometry = routingGeometry.routes.get(route.id);
    return (geometry?.segments ?? []).map((segment) => {
      const orientation =
        segment.from.y === segment.to.y
          ? ("horizontal" as const)
          : segment.from.x === segment.to.x
            ? ("vertical" as const)
            : ("other" as const);
      const bounds = segmentBounds(segment.from, segment.to);
      if (!hasInexactDistanceBounds) {
        const dx = segment.to.x - segment.from.x;
        const dy = segment.to.y - segment.from.y;
        // distanceToSegment clamps t to [0,1] then uses from + t*delta.
        // Its last point and the index's origin + span can round differently.
        const x = segment.from.x + dx,
          y = segment.from.y + dy;
        hasInexactDistanceBounds =
          !Number.isFinite(dx * dx + dy * dy) ||
          Math.min(segment.from.x, x) < bounds.x ||
          Math.max(segment.from.x, x) > bounds.x + bounds.width ||
          Math.min(segment.from.y, y) < bounds.y ||
          Math.max(segment.from.y, y) > bounds.y + bounds.height;
      }
      return {
        routeId: route.id,
        netId: route.netId,
        segmentIndex: segment.address.segmentIndex,
        from: segment.from,
        to: segment.to,
        bounds,
        orientation,
      };
    });
  });
  return {
    documentId: document.id,
    documentRevision: document.revision,
    ...(hasInexactDistanceBounds
      ? { hasInexactDistanceBounds: true as const }
      : {}),
    shortRouteSegments: segments.filter(({ from, to }) =>
      segmentNeedsExactPointQuery(from, to),
    ),
    routeSegments: buildBoundsSpatialIndex(
      segments.map((segment) => ({ bounds: segment.bounds, value: segment })),
      Math.max(80, document.presentation.grid * 8),
    ),
  };
}
