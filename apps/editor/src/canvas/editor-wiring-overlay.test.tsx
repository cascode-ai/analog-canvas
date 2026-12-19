import type { Flightline } from "@icm/derived";
import { semanticTextDocument } from "@icm/model";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { EditorWiringOverlay } from "./editor-wiring-overlay";

describe("editor wiring overlay", () => {
  it("keeps the naming editor separate from wiring guidance and previews", () => {
    const flightline = {
      id: "guide-1",
      netId: "net-1",
      fromNetId: "net-1",
      toNetId: "net-1",
      fromPoint: { x: 10, y: 30 },
      toPoint: { x: 90, y: 30 },
    } as Flightline;
    const markup = renderToStaticMarkup(
      <svg>
        <EditorWiringOverlay
          viewBox={{ x: 0, y: 0, width: 960, height: 640 }}
          netLabelPlacement={{
            phase: "naming",
            content: semanticTextDocument("OUT", "net-label"),
            sizeScale: 1,
            alignment: "start",
            position: { x: 50, y: 20 },
          }}
          onNetLabelTextChange={vi.fn()}
          onNetLabelSubmit={vi.fn()}
          onNetLabelEscape={vi.fn()}
          flightlines={[flightline]}
          onFlightlineClick={vi.fn()}
          wireDraftPreview={{
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 10 },
              { x: 20, y: 20 },
            ],
            contacts: [{ x: 10, y: 10 }],
          }}
          bulkRoutePreview
          snapGuideLayerRef={createRef<SVGGElement>()}
        />
      </svg>,
    );

    expect(markup).not.toContain('data-testid="net-label-editor"');
    expect(markup).toContain('data-testid="flightline-hit"');
    expect(markup).toContain('class="wire-preview bulk-route-preview"');
    // A pass-through contact is drawn, so a wire crossing a pin looks the way
    // it will behave once the release makes that connection.
    expect(markup).toContain('data-testid="wire-preview-contact"');
    expect(markup).toContain('cx="10"');
    expect(markup).toContain('data-layer="snap-guides"');
  });

  it("highlights a snapped MOS back bulk target with directional label placement (#3037)", () => {
    const renderWithOutward = (
      outward: { x: number; y: number },
      label = "M2.B",
    ) =>
      renderToStaticMarkup(
        <svg>
          <EditorWiringOverlay
            viewBox={{ x: 0, y: 0, width: 960, height: 640 }}
            netLabelPlacement={null}
            onNetLabelTextChange={vi.fn()}
            onNetLabelSubmit={vi.fn()}
            onNetLabelEscape={vi.fn()}
            flightlines={[]}
            onFlightlineClick={vi.fn()}
            wireDraftPreview={{
              points: [
                { x: 100, y: 100 },
                { x: 200, y: 100 },
              ],
              contacts: [],
            }}
            wireSnapTarget={{ x: 200, y: 100 }}
            wireBulkSnapTarget={{
              point: { x: 200, y: 100 },
              instanceId: "M1-copy-1",
              label,
              outward,
            }}
            bulkRoutePreview
            snapGuideLayerRef={createRef<SVGGElement>()}
          />
        </svg>,
      );

    const east = renderWithOutward({ x: 1, y: 0 });
    expect(east).toContain('data-testid="wire-bulk-snap-target"');
    expect(east).toContain('data-instance-id="M1-copy-1"');
    expect(east).toContain('class="wire-bulk-snap-halo"');
    expect(east).toContain('class="wire-bulk-snap-lead"');
    expect(east).toContain('data-testid="wire-snap-target"');
    expect(east).toContain('text-anchor="start"');
    expect(east).toContain(">M2.B<");

    const west = renderWithOutward({ x: -1, y: 0 });
    expect(west).toContain('text-anchor="end"');
    expect(west).toContain('x="188"');

    const south = renderWithOutward({ x: 0, y: 1 });
    expect(south).toContain('text-anchor="middle"');
    expect(south).toContain('dominant-baseline="hanging"');
    expect(south).toContain('y="114"');

    const north = renderWithOutward({ x: 0, y: -1 });
    expect(north).toContain('text-anchor="middle"');
    expect(north).toContain('y="86"');
  });
});
