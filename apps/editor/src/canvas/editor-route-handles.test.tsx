import { createRoutePath } from "@icm/model";
import { resolveRouteGeometry } from "@icm/derived";
import { createEmptyDocument } from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { EditorRouteHandles } from "./editor-route-handles";

describe("editor route handles", () => {
  it("centers the selected loose-route handle on its route", () => {
    const document = createEmptyDocument("cell", "Cell");
    document.nets.push({ id: "net-1", terminals: [] });
    document.junctions.push(
      {
        id: "j1",
        netId: "net-1",
        position: { x: 0, y: 20 },
        role: "route-anchor",
      },
      {
        id: "j2",
        netId: "net-1",
        position: { x: 100, y: 20 },
        role: "route-anchor",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "route-1",
        netId: "net-1",
        start: { kind: "junction", junctionId: "j1" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const route = document.routes[0]!;
    const geometry = resolveRouteGeometry(
      document,
      new InMemorySymbolResolver(builtInSymbols),
      route,
    );
    if (!geometry) throw new Error("Fixture route must resolve");

    const markup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[{ route, geometry }]}
          selectedRouteId={route.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );

    expect(markup).toContain('data-testid="route-handle-route-1"');
    expect(markup).toContain(
      'data-testid="route-endpoint-handle-route-1-start"',
    );
    expect(markup).toContain('data-testid="route-endpoint-handle-route-1-end"');
    expect(markup).toContain('cx="50"');
    expect(markup).toContain('cy="20.5"');
  });

  it("offers a resize grip on an end anchored to a pin", () => {
    // Re-pointing an existing wire is an ordinary edit. While a pin-anchored
    // end had no grip, the only way to rewire one was to delete the wire and
    // draw it again.
    const document = createEmptyDocument("cell", "Cell");
    document.presentation.grid = 10;
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    } as (typeof document)["instances"][number]);
    document.nets.push({
      id: "net-1",
      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    document.junctions.push({
      id: "j2",
      netId: "net-1",
      position: { x: 100, y: 20 },
      role: "route-anchor",
    });
    document.routes.push(
      createRoutePath({
        id: "route-1",
        netId: "net-1",
        start: { kind: "terminal", instanceId: "VDD1", pinName: "P" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const route = document.routes[0]!;
    const geometry = resolveRouteGeometry(
      document,
      new InMemorySymbolResolver(builtInSymbols),
      route,
    );
    if (!geometry) throw new Error("Fixture route must resolve");

    const markup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[{ route, geometry }]}
          selectedRouteId={route.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );

    expect(markup).toContain(
      'data-testid="route-endpoint-handle-route-1-start"',
    );
    expect(markup).toContain('data-testid="route-endpoint-handle-route-1-end"');
    // The pin's own contact point, so the grip sits exactly on the wire end.
    expect(markup).toContain('cx="0" cy="20"');
  });

  it("gives each power-rail end a wide grab ring and its axis cursor (#2887)", () => {
    const document = createEmptyDocument("cell", "Cell");
    document.nets.push({ id: "net-1", terminals: [] });
    document.junctions.push(
      {
        id: "j1",
        netId: "net-1",
        position: { x: 0, y: 20 },
        role: "route-anchor",
      },
      {
        id: "j2",
        netId: "net-1",
        position: { x: 100, y: 20 },
        role: "route-anchor",
      },
    );
    document.routes.push({
      ...createRoutePath({
        id: "rail-1",
        netId: "net-1",
        start: { kind: "junction", junctionId: "j1" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [],
        modes: ["manual"],
      }),
      presentation: "power-rail",
    });
    const route = document.routes[0]!;
    const geometry = resolveRouteGeometry(
      document,
      new InMemorySymbolResolver(builtInSymbols),
      route,
    );
    if (!geometry) throw new Error("Fixture route must resolve");
    const markup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[{ route, geometry }]}
          selectedRouteId={route.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );
    for (const side of ["start", "end"]) {
      expect(markup).toContain(
        `data-testid="power-rail-handle-rail-1-${side}"`,
      );
      expect(markup).toContain(
        `data-testid="power-rail-handle-hit-rail-1-${side}"`,
      );
    }
    expect(markup.match(/class="power-rail-end horizontal"/g)).toHaveLength(2);
  });

  it("renders a draggable segment handle on every segment of a selected multi-bend wire", () => {
    const document = createEmptyDocument("cell", "Cell");
    document.presentation.grid = 10;
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    } as (typeof document)["instances"][number]);
    document.nets.push({
      id: "net-1",
      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    document.junctions.push({
      id: "j2",
      netId: "net-1",
      position: { x: 100, y: 80 },
      role: "route-anchor",
    });
    document.routes.push(
      createRoutePath({
        id: "route-1",
        netId: "net-1",
        start: { kind: "terminal", instanceId: "VDD1", pinName: "P" },
        end: { kind: "junction", junctionId: "j2" },
        bends: [
          { x: 60, y: 20 },
          { x: 60, y: 80 },
        ],
        modes: ["manual", "manual", "manual"],
      }),
    );
    const route = document.routes[0]!;
    const geometry = resolveRouteGeometry(
      document,
      new InMemorySymbolResolver(builtInSymbols),
      route,
    );
    if (!geometry) throw new Error("Fixture route must resolve");

    const markup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[{ route, geometry }]}
          selectedRouteId={route.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );

    // Primary active segment handle plus midpoint grips on segments 1 and 2
    expect(markup).toContain('data-testid="route-handle-route-1"');
    expect(markup).toContain('data-testid="route-segment-handle-route-1-1"');
    expect(markup).toContain('data-testid="route-segment-handle-route-1-2"');

    // Dragging secondary segment 1 shifts only segment 1's grip, not primary segment 0
    const previewMarkup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[{ route, geometry }]}
          selectedRouteId={route.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={{
            routeId: route.id,
            segmentIndex: 1,
            intent: "stretch-segment",
            start: { x: 60, y: 50 },
            point: { x: 90, y: 50 },
          }}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );
    expect(previewMarkup).toContain(
      'data-testid="route-segment-handle-route-1-1"',
    );
    expect(previewMarkup).toContain('cx="90" cy="50"');
    expect(previewMarkup).toContain('cx="30" cy="20"');

    // Clicking secondary handle dispatches stretch-segment for that segment index
    const onPointerDown = vi.fn();
    const elements = EditorRouteHandles({
      document,
      routeGeometryRecords: [{ route, geometry }],
      selectedRouteId: route.id,
      selectedRouteSegmentIndex: 0,
      routeStretchPreview: null,
      tool: "pointer",
      onHandlePointerDown: onPointerDown,
    });
    const groupChildren = Array.isArray(elements[0]?.props.children)
      ? elements[0].props.children.flat()
      : [];
    const seg1Circle = groupChildren.find(
      (child: { props?: Record<string, unknown> } | null) =>
        child?.props?.["data-testid"] === "route-segment-handle-route-1-1",
    );
    expect(seg1Circle).toBeDefined();
    seg1Circle?.props.onPointerDown({ button: 0 });
    expect(onPointerDown).toHaveBeenCalledWith(
      { button: 0 },
      "route-1",
      1,
      "stretch-segment",
    );

    // Locked segment suppresses secondary grips on itself and adjacent segments
    const lockedRoute = createRoutePath({
      id: "route-locked",
      netId: "net-1",
      start: { kind: "terminal", instanceId: "VDD1", pinName: "P" },
      end: { kind: "junction", junctionId: "j2" },
      bends: [
        { x: 60, y: 20 },
        { x: 60, y: 80 },
      ],
      modes: ["manual", "manual", "locked"],
    });
    document.routes.push(lockedRoute);
    const lockedGeometry = resolveRouteGeometry(
      document,
      new InMemorySymbolResolver(builtInSymbols),
      lockedRoute,
    );
    if (!lockedGeometry) throw new Error("Locked route must resolve");
    const lockedMarkup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[
            { route: lockedRoute, geometry: lockedGeometry },
          ]}
          selectedRouteId={lockedRoute.id}
          selectedRouteSegmentIndex={0}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );
    expect(lockedMarkup).toContain('data-testid="route-handle-route-locked"');
    expect(lockedMarkup).not.toContain("route-segment-handle-route-locked-1");
    expect(lockedMarkup).not.toContain("route-segment-handle-route-locked-2");

    // When selectedRouteSegmentIndex points at the locked segment itself, omit the primary grip
    const lockedPrimaryMarkup = renderToStaticMarkup(
      <svg>
        <EditorRouteHandles
          document={document}
          routeGeometryRecords={[
            { route: lockedRoute, geometry: lockedGeometry },
          ]}
          selectedRouteId={lockedRoute.id}
          selectedRouteSegmentIndex={2}
          routeStretchPreview={null}
          tool="pointer"
          onHandlePointerDown={vi.fn()}
        />
      </svg>,
    );
    expect(lockedPrimaryMarkup).not.toContain(
      'data-testid="route-handle-route-locked"',
    );
    expect(lockedPrimaryMarkup).toContain(
      'data-testid="route-segment-handle-route-locked-0"',
    );
  });
});
