import type { SchematicDocument } from "@icm/model";
import type { z } from "zod";
import type { AgentPlacedInstanceSchema } from "./schema.js";

type PlacedInstance = z.infer<typeof AgentPlacedInstanceSchema>;

/**
 * The instances on `after`'s canvas that were not on `before`'s, new or put
 * back, with the name each got, so wiring them needs no read (#2697). A
 * Cell Pin marker carries no Reference: its name is its terminal's. Two
 * different Documents have none.
 */
export function placedInstances(
  before: SchematicDocument,
  after: SchematicDocument,
): { placed?: PlacedInstance[] } {
  if (before.id !== after.id) return {};
  const shown = new Set(
    before.instances
      .filter((instance) => instance.placement !== null)
      .map((instance) => instance.id),
  );
  const placed = after.instances
    .filter(
      (instance) => instance.placement !== null && !shown.has(instance.id),
    )
    .map((instance) => {
      const reference =
        instance.reference ??
        after.netlist?.terminals.find((terminal) =>
          terminal.interfaceInstanceIds.includes(instance.id),
        )?.name;
      return {
        id: instance.id,
        symbolId: instance.symbolId,
        ...(reference ? { reference } : {}),
      };
    });
  return placed.length ? { placed } : {};
}
