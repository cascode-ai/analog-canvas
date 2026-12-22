// Planned Route proposals as typed edits: a rebuilt path, or the removal of
// geometry that collapsed to a direct contact.
import type { SegmentMode } from "./route-geometry-edit.js";
import type { Point, SchematicDocument } from "@icm/model";
import { flattenRichText, routeEnd } from "@icm/model";
import { resolveAnnotationText } from "@icm/derived";
import type { SchematicEdit } from "./transaction.js";
import { routeHasExternalOwner } from "./direct-contact-route-normalization.js";
import { rebuildRoutePath } from "./route-leg-mutation.js";

export function routeEdits(
  document: SchematicDocument,
  routes: readonly {
    routeId: string;
    waypoints: Point[];
    segmentModes: SegmentMode[];
    collapsedToContact?: true;
  }[],
): SchematicEdit[] {
  return routes.map((proposal) => {
    const route = document.routes.find(
      (candidate) => candidate.id === proposal.routeId,
    );
    if (!route) throw new Error(`Route not found: ${proposal.routeId}`);
    if (proposal.collapsedToContact) {
      if (
        route.presentation === "power-rail" ||
        routeHasExternalOwner(document, route.id)
      ) {
        const label = document.annotations.find(
          ({ anchor }) =>
            (anchor.kind === "route" && anchor.routeId === route.id) ||
            (anchor.kind === "object" && anchor.objectId === route.id),
        );
        const text =
          label &&
          flattenRichText(resolveAnnotationText(document, label)).trim();
        throw new Error(
          `This would leave no wire for ${
            text
              ? `the label "${text}"`
              : route.presentation === "power-rail"
                ? "its Power Rail"
                : "what is attached to it"
          } (${label?.id ?? route.id}). Leave the parts apart, or remove it first.`,
        );
      }
      return { kind: "remove_route_geometry" as const, routeId: route.id };
    }
    return {
      kind: "set_route_path" as const,
      route: rebuildRoutePath(
        route,
        route.start,
        routeEnd(route),
        proposal.waypoints,
        proposal.segmentModes,
        "route-edit",
      ),
    };
  });
}
