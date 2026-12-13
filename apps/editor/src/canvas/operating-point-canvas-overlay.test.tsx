import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OperatingPointCanvasOverlay } from "./operating-point-canvas-overlay";
import type { OperatingPointOverlaySnapshot } from "../features/simulation/operating-point-overlay";

describe("OperatingPointCanvasOverlay (#2693)", () => {
  it("renders node voltage pills and region-coded device operating point pills for the active document", () => {
    const overlay: OperatingPointOverlaySnapshot = {
      runId: "run-1",
      documentId: "doc-1",
      stale: false,
      nets: [
        {
          netId: "net-out",
          label: "OUT",
          vectorName: "v(out)",
          voltageV: 0.912,
          voltageText: "912 mV",
          anchor: { x: 200, y: 120 },
        },
      ],
      devices: [
        {
          instanceId: "inst-m1",
          reference: "M1",
          idA: 120e-6,
          gmS: 1.4e-3,
          region: "saturation",
          summaryText: "120 µA · gm 1.4 mS · sat",
          details: ["I=120 µA", "gm=1.4 mS", "saturation"],
          anchor: { x: 240, y: 180 },
        },
      ],
    };

    const activeMarkup = renderToStaticMarkup(
      <svg>
        <OperatingPointCanvasOverlay
          overlay={overlay}
          activeDocumentId="doc-1"
        />
      </svg>,
    );
    expect(activeMarkup).toContain('data-testid="operating-point-overlay"');
    expect(activeMarkup).toContain('data-testid="op-net-badge-net-out"');
    expect(activeMarkup).toContain("912 mV");
    expect(activeMarkup).toContain('data-testid="op-device-badge-inst-m1"');
    expect(activeMarkup).toContain('data-region="saturation"');
    expect(activeMarkup).toContain("120 µA · gm 1.4 mS · sat");

    // Switching to another document hides the overlay cleanly
    const otherMarkup = renderToStaticMarkup(
      <svg>
        <OperatingPointCanvasOverlay
          overlay={overlay}
          activeDocumentId="doc-other"
        />
      </svg>,
    );
    expect(otherMarkup).not.toContain("operating-point-overlay");
  });
});
