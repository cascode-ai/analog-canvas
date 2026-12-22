// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { extractWaveformDatasets } from "./waveform-data";
import { SimulationWaveformViewer } from "./waveform-viewer";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
});

function mountViewer(ui: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  mountedContainer = container;
  const root = createRoot(container);
  mountedRoot = root;
  act(() => {
    root.render(ui);
  });
  return { container, root };
}

describe("SimulationWaveformViewer (#2693)", () => {
  it("renders transient and AC (Bode magnitude/phase) waveforms with signal filter, axis toggles, zoom, cursor readouts, and run reset", () => {
    const datasets = extractWaveformDatasets({
      schemaVersion: 1,
      analyses: [
        {
          analysis: "tran",
          plotName: "Transient Analysis",
          timeSeconds: [0, 1e-6, 2e-6, 3e-6, 4e-6],
          probes: [
            {
              name: "v(in)",
              quantity: "voltage",
              unit: "V",
              value: [0, 1, 1, 0, 0],
            },
            {
              name: "v(out)",
              quantity: "voltage",
              unit: "V",
              value: [0, 0.5, 0.85, 0.4, 0.1],
            },
            {
              name: "i(v1)",
              quantity: "current",
              unit: "A",
              value: [0, -1e-3, -0.3e-3, 0.4e-3, 0.1e-3],
            },
          ],
        },
        {
          analysis: "ac",
          plotName: "AC Analysis",
          frequencyHz: [10, 100, 1000, 10000, 100000],
          probes: [
            {
              name: "v(out)",
              quantity: "voltage",
              unit: "V",
              real: [10, 9.9, 7.07, 0.99, 0.01],
              imag: [0, -1, -7.07, -0.99, -0.1],
            },
          ],
        },
      ],
    });

    const { container, root } = mountViewer(
      <SimulationWaveformViewer datasets={datasets} resetKey="run-1" />,
    );

    expect(
      container.querySelector('[data-testid="waveform-plot-primary"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="waveform-plot-phase"]'),
    ).toBeNull();
    const readout = container.querySelector(
      '[data-testid="waveform-cursor-readout"]',
    )!;
    expect(readout.textContent).toContain("v(in)");
    expect(readout.textContent).toContain("ΔX");
    expect(readout.textContent).toContain("1/|ΔX|");
    expect(readout.textContent).toContain("ΔY");
    expect(readout.textContent).toContain("Slope");

    // Signal filter narrows the signal picker
    const filterInput = container.querySelector(
      'input[aria-label="Filter signals"]',
    ) as HTMLInputElement;
    const setInputValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    act(() => {
      setInputValue.call(filterInput, "i(v1)");
      filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const picker = container.querySelector(
      '[aria-label="Waveform signal picker"]',
    )!;
    expect(picker.textContent).toContain("i(v1)");
    expect(picker.textContent).not.toContain("v(out)");
    act(() => {
      setInputValue.call(filterInput, "");
      filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Zoom in enables Reset button, and a new run (`resetKey="run-2"`) resets zoom cleanly
    const resetBtn = container.querySelector(
      'button[aria-label="Reset zoom"]',
    ) as HTMLButtonElement;
    const zoomInBtn = container.querySelector(
      'button[aria-label="Zoom in"]',
    ) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(true);
    act(() => {
      zoomInBtn.click();
    });
    expect(resetBtn.disabled).toBe(false);

    const run2Datasets = extractWaveformDatasets({
      schemaVersion: 1,
      analyses: [
        {
          analysis: "tran",
          plotName: "Transient Analysis",
          timeSeconds: [0, 1e-3, 2e-3],
          probes: [
            {
              name: "v(out2)",
              quantity: "voltage",
              unit: "V",
              value: [0, 1, 2],
            },
          ],
        },
      ],
    });
    act(() => {
      root.render(
        <SimulationWaveformViewer datasets={run2Datasets} resetKey="run-2" />,
      );
    });
    expect(
      (
        container.querySelector(
          'button[aria-label="Reset zoom"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(container.textContent).toContain("v(out2)");

    // Switch back to multi-analysis and test AC Bode mode (dB/dec slope + phase readout)
    act(() => {
      root.render(
        <SimulationWaveformViewer datasets={datasets} resetKey="run-3" />,
      );
    });
    const select = container.querySelector(
      'select[aria-label="Waveform analysis"]',
    ) as HTMLSelectElement;
    const setSelectValue = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )!.set!;
    act(() => {
      setSelectValue.call(select, "ac-1");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="waveform-plot-primary"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="waveform-plot-phase"]'),
    ).not.toBeNull();
    const acReadout = container.querySelector(
      '[data-testid="waveform-cursor-readout"]',
    )!;
    expect(acReadout.textContent).toContain("dB/dec");
    expect(acReadout.textContent).toContain("Δφ");
  });

  it("numbers a sweep's plots and ticks the drawing's Nets, each with its cursor reading", () => {
    const step = (value: number) => ({
      analysis: "dc" as const,
      plotName: "DC transfer characteristic",
      sweep: {
        name: "v(v-sweep)",
        quantity: "voltage" as const,
        unit: "V",
        values: [0, 1],
      },
      probes: ["v(in)", "v(m.xm1.mfet#body)", "v(m.xm1.mfet#dbody)"]
        .concat(["v(m.xm1.mfet#sbody)", "v(out)"])
        .map((name) => ({
          name,
          quantity: "voltage" as const,
          unit: "V",
          value: [0, value],
        })),
    });
    const datasets = extractWaveformDatasets(
      { schemaVersion: 1, analyses: [step(1), step(2)] },
      { "v(in)": "in", "v(out)": "out" },
    );
    expect(datasets.map(({ title }) => title)).toEqual([
      "DC transfer characteristic 1",
      "DC transfer characteristic 2",
    ]);
    const { container } = mountViewer(
      <SimulationWaveformViewer datasets={datasets} resetKey="run-1" />,
    );
    const ticked = [
      ...container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]:checked',
      ),
    ].map((input) => input.closest("label")!.textContent);
    expect(ticked).toEqual(["in (v(in))", "out (v(out))"]);
    const readout = container.querySelector(
      '[data-testid="waveform-cursor-readout"]',
    )!.textContent;
    expect(readout).toContain("in (v(in))");
    expect(readout).toContain("out (v(out))");
  });
});
