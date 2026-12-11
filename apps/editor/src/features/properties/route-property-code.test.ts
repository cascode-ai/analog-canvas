import { describe, expect, it } from "vitest";

import {
  createEmptyDocument,
  createRoutePath,
  type Annotation,
} from "@icm/model";

import {
  parseRoutePropertyCode,
  routePropertyCodeValue,
  serializeRoutePropertyCode,
} from "./route-property-code";
import { routePropertyCodeAdapter } from "./route-property-code-assists";

function fixture(scope: "local" | "global" = "local") {
  const document = createEmptyDocument("doc", "Route");
  document.nets.push({ id: "net-1", terminals: [] });
  document.junctions.push(
    {
      id: "j1",
      netId: "net-1",
      position: { x: 0, y: 0 },
      role: "route-anchor",
    },
    {
      id: "j2",
      netId: "net-1",
      position: { x: 100, y: 0 },
      role: "route-anchor",
    },
  );
  const route = createRoutePath({
    id: "route-1",
    netId: "net-1",
    start: { kind: "junction", junctionId: "j1" },
    end: { kind: "junction", junctionId: "j2" },
    bends: [],
    modes: ["manual"],
  });
  document.routes.push(route);
  const netLabel: Annotation = {
    id: "net-label-route-1",
    kind: "net-label",
    netId: "net-1",
    binding: { kind: "net-name", netId: "net-1" },
    anchor: { kind: "free", position: { x: 50, y: -8 } },
    alignment: "middle",
    rotation: 0,
    locked: false,
    content: { runs: [{ kind: "text", value: "OUT" }] },
  };
  document.annotations.push(netLabel);
  document.connectivityEvidence.push({
    id: "claim-1",
    kind: "name-claim",
    netId: "net-1",
    name: "OUT",
    scope,
    owner: { kind: "net-label", annotationId: netLabel.id },
  });
  return { document, route, netLabel };
}

describe("Route property code", () => {
  it("offers Cell Pin, Internal Net and Global connections for Rails and reads an unlabeled legacy supply", () => {
    const { document, route } = fixture();
    route.presentation = "power-rail";
    document.annotations = [];
    document.connectivityEvidence = [
      {
        id: "legacy",
        kind: "name-claim",
        netId: route.netId,
        name: "VCC",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: route.id },
      },
    ];
    const value = routePropertyCodeValue(document, route, null);
    expect(value.net).toEqual({ name: "VCC", scope: "global" });
    const source = serializeRoutePropertyCode(value);
    expect(
      routePropertyCodeAdapter(true)
        .spans(source)
        .find((span) => span.field.path === "net.scope")?.field,
    ).toMatchObject({
      label: "Connection",
      options: [
        { value: "local", label: "Cell Pin" },
        { value: "internal", label: "Internal Net" },
        { value: "global", label: "Global" },
      ],
    });
    expect(
      routePropertyCodeAdapter()
        .spans(source)
        .find((span) => span.field.path === "net.scope")?.field.label,
    ).toBe("Net scope");
  });
  it("projects an unnamed default Route as compact JSON", () => {
    const { document, route } = fixture();
    const value = routePropertyCodeValue(document, route, null);
    expect(value).toEqual({
      net: { name: "", scope: "local" },
      appearance: {
        color: "auto",
        lineStyle: "solid",
        directionArrow: "none",
      },
    });
    expect(serializeRoutePropertyCode(value)).toContain('"name": ""');
  });

  it("projects authored name, global scope, color, dash and arrow", () => {
    const { document, route, netLabel } = fixture("global");
    route.styleOverride = {
      color: "#123456",
      lineStyle: "dashed",
      arrow: "middle",
    };
    expect(routePropertyCodeValue(document, route, netLabel)).toEqual({
      net: { name: "OUT", scope: "global" },
      appearance: {
        color: "#123456",
        lineStyle: "dashed",
        directionArrow: "middle",
      },
    });
  });

  it("rejects invalid JSON and unsupported Route values", () => {
    expect(parseRoutePropertyCode("{").ok).toBe(false);
    expect(
      parseRoutePropertyCode(
        JSON.stringify({
          net: { name: "OUT", scope: "project" },
          appearance: {
            color: "auto",
            lineStyle: "solid",
            directionArrow: "none",
          },
        }),
      ).ok,
    ).toBe(false);
  });

  it("offers safe inline changes for the enumerated fields", () => {
    const { document, route, netLabel } = fixture();
    const source = serializeRoutePropertyCode(
      routePropertyCodeValue(document, route, netLabel),
    );
    const adapter = routePropertyCodeAdapter();
    expect(adapter.spans(source).map((span) => span.field.path)).toEqual(
      expect.arrayContaining([
        "net.scope",
        "appearance.color",
        "appearance.lineStyle",
        "appearance.directionArrow",
      ]),
    );
    const changes = adapter.changes(source, {
      "net.scope": "global",
      "appearance.lineStyle": "dotted",
    });
    let changed = source;
    for (const change of [...changes].reverse())
      changed =
        changed.slice(0, change.from) +
        change.insert +
        changed.slice(change.to);
    expect(parseRoutePropertyCode(changed)).toMatchObject({
      ok: true,
      value: {
        net: { scope: "global" },
        appearance: { lineStyle: "dotted" },
      },
    });
  });
  it("names a power rail by its power label and shows or hides that label", () => {
    const { document, route } = fixture();
    const rail = { ...route, presentation: "power-rail" as const };
    const label: Annotation = {
      id: "power-label-rail",
      kind: "power-label",
      netId: "net-1",
      binding: { kind: "net-name", netId: "net-1" },
      anchor: {
        kind: "object",
        objectId: "j2",
        localOffset: { x: 10, y: 10 },
        fallbackPosition: { x: 110, y: 10 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    };
    const railDocument = {
      ...document,
      routes: [rail],
      annotations: [label],
      connectivityEvidence: [
        {
          id: "claim-rail",
          kind: "name-claim" as const,
          netId: "net-1",
          name: "VDD",
          scope: "global" as const,
          owner: { kind: "power-marker" as const, objectId: label.id },
        },
      ],
    };
    expect(routePropertyCodeValue(railDocument, rail, null)).toMatchObject({
      net: { name: "VDD", scope: "global" },
      display: { visualAnnotation: true },
      // The rail's two ends, leading one first, edited as numbers (#2887).
      span: { start: { x: 0, y: 0 }, end: { x: 100, y: 0 } },
    });
    const code = serializeRoutePropertyCode(
      routePropertyCodeValue(railDocument, rail, null),
    ).replace('"x": 100', '"x": 140');
    expect(parseRoutePropertyCode(code)).toMatchObject({
      ok: true,
      value: { span: { end: { x: 140, y: 0 } } },
    });
    const hidden = {
      ...railDocument,
      annotations: [{ ...label, visible: false }],
    };
    expect(routePropertyCodeValue(hidden, rail, null).display).toEqual({
      visualAnnotation: false,
    });
    // An ordinary wire on the same Net shows no rail label switch or span.
    expect(
      routePropertyCodeValue(railDocument, route, null),
    ).not.toHaveProperty("display");
    expect(
      routePropertyCodeValue(railDocument, route, null),
    ).not.toHaveProperty("span");
  });
});
