import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { dateLabel } from "../date-label";
import { PhoneCircuitView, type PhoneEntry } from "./phone-circuit-page";

const entry: PhoneEntry = {
  id: "efx8jakksk",
  name: "Five-transistor OTA",
  author: "Maker",
  description: "A textbook OTA.",
  createdAt: "2026-10-13T08:00:00.000Z",
  previewRevision: "a".repeat(64),
  tags: ["amplifier"],
  netlistable: true,
  simVerified: true,
  card: { source: "measured", metrics: ["Gain 39.12 dB"], conditions: [] },
  cardReadings: [{ label: "Gain", value: "39.12 dB" }],
};

const view = (netlist: Parameters<typeof PhoneCircuitView>[0]["netlist"]) =>
  renderToStaticMarkup(
    createElement(PhoneCircuitView, {
      entry,
      netlist,
      onShowNetlist: () => undefined,
    }),
  );

describe("a phone's circuit page (2026-10-14)", () => {
  it("shows the circuit's picture and facts, its netlist on request, and the way to a computer", () => {
    const page = view(null);
    expect(page).toContain("Five-transistor OTA");
    expect(page).toContain('aria-label="Share circuit"');
    // The date as the wall's tiles write it (#2164).
    expect(page).toContain(`Maker · ${dateLabel(entry.createdAt)} · Netlist`);
    expect(page).not.toContain("2026-10-13");
    expect(page).toContain(
      `/api/gallery/efx8jakksk/preview.svg?v=${"a".repeat(64)}`,
    );
    expect(page).toContain("amplifier");
    expect(page).toContain('data-testid="phone-show-netlist"');
    // The marks and readings its tile shows, and its files (#3177).
    expect(page).toContain(" · Sim");
    expect(page).toContain(">39.1 dB<");
    expect(page).toContain("Reproduction package (.zip)");
    // No simulation is offered here any more (#2164).
    expect(page).toContain(
      "To edit or copy this circuit, open its link on a computer or a tablet.",
    );
    expect(page).toContain('data-testid="phone-editor-anyway"');
    const written = view({ status: "ready", text: "R1 a b 1k\n.end" });
    expect(written).toContain('data-testid="phone-netlist"');
    expect(written).toContain("R1 a b 1k");
    expect(written).not.toContain('data-testid="phone-show-netlist"');
    expect(
      view({
        status: "blocked",
        reasons: ["Instance R1 requires parameter value"],
      }),
    ).toContain(
      "does not yet make a netlist: Instance R1 requires parameter value",
    );
  });

  it("shows Subcomponent mark and bidirectional parent/subcomponent links (#2658)", () => {
    const subPage = renderToStaticMarkup(
      createElement(PhoneCircuitView, {
        entry: {
          ...entry,
          id: "ag-1070-cp",
          parentEntryId: "ag-1070",
          parentEntry: { id: "ag-1070", name: "AnalogGenie #1070" },
        },
        netlist: null,
        onShowNetlist: () => undefined,
      }),
    );
    expect(subPage).toContain("· MIT");
    expect(subPage).toContain("· Subcomponent");
    expect(subPage).toContain('data-testid="phone-parent-link"');
    expect(subPage).toContain('href="/g/ag-1070"');

    const parentPage = renderToStaticMarkup(
      createElement(PhoneCircuitView, {
        entry: {
          ...entry,
          subcomponents: [{ id: "ag-1070-cp", name: "Charge Pump" }],
        },
        netlist: null,
        onShowNetlist: () => undefined,
      }),
    );
    expect(parentPage).toContain('data-testid="phone-subcomponents"');
    expect(parentPage).toContain('href="/g/ag-1070-cp"');
  });

  it("shows the SVG Verified corner ribbon inside the schematic preview when entry.verified is true (#2914)", () => {
    expect(view(null)).not.toContain('data-testid="gallery-verified-badge"');
    const verifiedPage = renderToStaticMarkup(
      createElement(PhoneCircuitView, {
        entry: { ...entry, verified: true },
        netlist: null,
        onShowNetlist: () => undefined,
      }),
    );
    expect(verifiedPage).toContain('class="gallery-verified-ribbon"');
    expect(verifiedPage).toContain('data-testid="gallery-verified-badge"');
    expect(verifiedPage).toContain(
      '<div class="phone-circuit-preview"><span class="gallery-verified-ribbon"',
    );
    expect(verifiedPage).toContain("<svg");
    expect(verifiedPage).toContain("Verified");
  });
});
