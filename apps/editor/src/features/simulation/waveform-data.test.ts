import { describe, expect, it } from "vitest";
import {
  simulationAnalysisToCsv,
  type SimulationResultData,
} from "@icm/spice-run";
import {
  complexMagnitudeDb,
  complexPhaseDeg,
  computeCursorDelta,
  downsampleSeries,
  extractWaveformDatasets,
  filterAndGroupTraces,
  formatSiValue,
  interpolateAtX,
  parseWaveformFromCsv,
  parseWaveformFromRawfile,
  unwrapPhaseDeg,
} from "./waveform-data";

describe("waveform-data (#2693)", () => {
  it("formats engineering SI prefixes without exponential tick glitches and carries across 1000x boundaries", () => {
    expect(formatSiValue(1.8, "V", 3)).toBe("1.8 V");
    expect(formatSiValue(0.5, "V", 2)).toBe("500 mV");
    expect(formatSiValue(100, "Hz", 2)).toBe("100 Hz");
    expect(formatSiValue(100e3, "Hz", 2)).toBe("100 kHz");
    expect(formatSiValue(0.9999, "V", 3)).toBe("1 V");
    expect(formatSiValue(0.000125, "A", 3)).toBe("125 µA");
    expect(formatSiValue(1e6, "Hz", 3)).toBe("1 MHz");
    expect(formatSiValue(-20.45, "dB", 2)).toBe("-20.45 dB");
    expect(formatSiValue(-20, "dB/dec", 2)).toBe("-20 dB/dec");
    expect(formatSiValue(-90, "°", 2)).toBe("-90°");
    expect(formatSiValue(0, "V", 3)).toBe("0 V");
    // Below the smallest prefix, digits would round away: leakage is not zero.
    expect(formatSiValue(5e-15, "A", 3)).toBe("5 fA");
    expect(formatSiValue(1.23e-17, "A", 3)).toBe("1.23e-17 A");
    expect(formatSiValue(-4e-18, "A", 3)).toBe("-4.00e-18 A");
  });

  it("extracts transient, DC sweep, and AC (dB magnitude + unwrapped phase) datasets", () => {
    const data: SimulationResultData = {
      schemaVersion: 1,
      analyses: [
        {
          analysis: "tran",
          plotName: "Transient Analysis",
          timeSeconds: [0, 1e-6, 2e-6],
          probes: [
            {
              name: "v(out)",
              quantity: "voltage",
              unit: "V",
              value: [0, 0.9, 1.8],
            },
            {
              name: "i(vdd)",
              quantity: "current",
              unit: "A",
              value: [0, -1e-4, -1e-4],
            },
          ],
        },
        {
          analysis: "dc",
          plotName: "DC transfer characteristic",
          sweep: {
            name: "v-sweep",
            quantity: "voltage",
            unit: "V",
            values: [0, 0.9, 1.8],
          },
          probes: [
            {
              name: "v(out)",
              quantity: "voltage",
              unit: "V",
              value: [1.8, 0.9, 0.05],
            },
          ],
        },
        {
          analysis: "ac",
          plotName: "AC Analysis",
          frequencyHz: [10, 1000, 100000],
          probes: [
            {
              name: "v(out)",
              quantity: "voltage",
              unit: "V",
              real: [10, 0, -0.1],
              imag: [0, -1, 0],
            },
          ],
        },
      ],
    };

    const datasets = extractWaveformDatasets(data, { "v(out)": "OUT" });
    expect(datasets).toHaveLength(3);

    const tran = datasets[0]!;
    expect(tran.analysis).toBe("tran");
    expect(tran.defaultLogX).toBe(false);
    expect(tran.traces[0]!.label).toBe("OUT (v(out))");
    expect(tran.traces[0]!.group).toBe("voltage");
    expect(tran.traces[1]!.group).toBe("current");

    const dc = datasets[1]!;
    expect(dc.analysis).toBe("dc");
    expect(dc.xUnit).toBe("V");

    const ac = datasets[2]!;
    expect(ac.analysis).toBe("ac");
    expect(ac.defaultLogX).toBe(true);
    expect(ac.hasPhasePane).toBe(true);
    expect(ac.traces).toHaveLength(2);
    const mag = ac.traces.find((t) => t.group === "ac-magnitude")!;
    const phase = ac.traces.find((t) => t.group === "ac-phase")!;
    expect(mag.values[0]).toBeCloseTo(20, 4);
    expect(mag.values[1]).toBeCloseTo(0, 4);
    expect(mag.values[2]).toBeCloseTo(-20, 4);
    expect(phase.values[0]).toBeCloseTo(0, 4);
    expect(phase.values[1]).toBeCloseTo(-90, 4);
    expect(phase.values[2]).toBeCloseTo(-180, 4);
  });

  it("parses ASCII rawfiles and round-trips simulationAnalysisToCsv outputs including AC re()/im() and empty cells", () => {
    const rawfile = [
      "Title: rc step",
      "Date: Sun Dec 13 2026",
      "Plotname: Transient Analysis",
      "Flags: real",
      "No. Variables: 2",
      "No. Points: 3",
      "Variables:",
      "\t0\ttime\ttime",
      "\t1\tv(out)\tvoltage",
      "Values:",
      " 0\t0.000000e+00",
      "\t0.000000e+00",
      "",
      " 1\t1.000000e-06",
      "\t5.000000e-01",
      "",
      " 2\t2.000000e-06",
      "\t1.000000e+00",
      "",
    ].join("\n");
    const parsedRaw = parseWaveformFromRawfile(rawfile);
    expect(parsedRaw.ok).toBe(true);
    if (parsedRaw.ok) {
      expect(parsedRaw.datasets).toHaveLength(1);
      expect(parsedRaw.datasets[0]!.traces[0]!.values).toEqual([0, 0.5, 1]);
    }

    // Round-trip real simulator-exported AC CSV (`frequency [Hz],re(v(out)) [V],im(v(out)) [V]`)
    const acCsv = simulationAnalysisToCsv({
      analysis: "ac",
      plotName: "AC Analysis",
      frequencyHz: [100, 1000, 10000],
      probes: [
        {
          name: "v(out)",
          quantity: "voltage",
          unit: "V",
          real: [1, 0, -0.1],
          imag: [0, -1, 0],
        },
      ],
    });
    const parsedAcCsv = parseWaveformFromCsv(acCsv, "ac-0.csv");
    expect(parsedAcCsv).not.toBeNull();
    expect(parsedAcCsv!.analysis).toBe("ac");
    expect(parsedAcCsv!.xUnit).toBe("Hz");
    expect(parsedAcCsv!.defaultLogX).toBe(true);
    expect(parsedAcCsv!.hasPhasePane).toBe(true);
    expect(parsedAcCsv!.traces).toHaveLength(2);
    expect(parsedAcCsv!.traces[0]!.values[0]).toBeCloseTo(0, 4);
    expect(parsedAcCsv!.traces[1]!.values[1]).toBeCloseTo(-90, 4);

    // Empty cell must remain NaN, never fabricated as 0
    const sparseCsv = ["time [s],v(out) [V]", "0,1", "1e-6,", "2e-6,3"].join(
      "\n",
    );
    const parsedSparse = parseWaveformFromCsv(sparseCsv, "tran-0.csv");
    expect(parsedSparse).not.toBeNull();
    expect(parsedSparse!.xUnit).toBe("s");
    expect(Number.isNaN(parsedSparse!.traces[0]!.values[1]!)).toBe(true);
    // Nor is a missing complex sample a phase of 0°, and the phase stays
    // unwrapped across the gap.
    const sparseAc = parseWaveformFromCsv(
      [
        "frequency [Hz],re(v(out)) [V],im(v(out)) [V]",
        "1,-1,0.1",
        "10,,",
        "100,-1,-0.1",
      ].join("\n"),
    );
    const phase = sparseAc!.traces.find((trace) => trace.pane === "phase")!;
    expect(phase.values[1]).toBeNaN();
    expect(phase.values[0]).toBeCloseTo(174.29, 2);
    expect(phase.values[2]).toBeCloseTo(185.71, 2);
  });

  it("handles descending sweeps, log-X interpolation, high-zoom bracketing, and peak-preserving downsampling", () => {
    expect(complexMagnitudeDb(0, 0)).toBe(-240);
    expect(complexPhaseDeg(0, 1)).toBeCloseTo(90, 4);
    expect(unwrapPhaseDeg([170, -170, -150])).toEqual([170, 190, 210]);

    const x = [0, 1e-6, 2e-6, 3e-6];
    const y = [0, 1, 2, 3];
    const yA = interpolateAtX(x, y, 0.5e-6);
    const yB = interpolateAtX(x, y, 2.5e-6);
    expect(yA).toBeCloseTo(0.5, 6);
    expect(yB).toBeCloseTo(2.5, 6);
    const delta = computeCursorDelta(0.5e-6, 2.5e-6, yA, yB, "s");
    expect(delta.dx).toBeCloseTo(2e-6, 12);
    expect(delta.dy).toBeCloseTo(2, 6);
    expect(delta.slope).toBeCloseTo(1e6, 2);
    expect(delta.frequencyHz).toBeCloseTo(5e5, 2);

    // Log-X interpolation on descending frequency sweep
    expect(interpolateAtX([1000, 10], [0, 20], 100, true)).toBeCloseTo(10, 6);
    expect(interpolateAtX([0, 1], [Number.NaN, 1], 0.5)).toBeNull();

    // Zoomed strictly between two adjacent samples still keeps bracketing segment
    const zoomed = downsampleSeries([0, 10], [0, 10], 4, 6, 100);
    expect(zoomed).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ]);

    // Descending sweep downsampling preserves monotonically descending X order (no zig-zags)
    const descX = Array.from({ length: 2000 }, (_, i) => 2000 - i);
    const descY = descX.map((v, i) => (i % 17 === 0 ? v + 50 : v));
    const descReduced = downsampleSeries(descX, descY, 0, 2000, 100);
    for (let i = 1; i < descReduced.length; i += 1) {
      expect(descReduced[i]!.x).toBeLessThanOrEqual(descReduced[i - 1]!.x);
    }

    // Min/max bucket downsampling preserves narrow peaks
    const bigX = Array.from({ length: 5000 }, (_, i) => i * 1e-9);
    const bigY = bigX.map((_, i) => (i === 2500 ? 5 : 0));
    const reduced = downsampleSeries(bigX, bigY, 0, 5e-6, 100);
    expect(reduced.length).toBeLessThanOrEqual(200);
    expect(Math.max(...reduced.map((p) => p.y))).toBe(5);

    const groups = filterAndGroupTraces(
      [
        {
          id: "1",
          vectorName: "v(out)",
          label: "OUT (v(out))",
          unit: "V",
          group: "voltage",
          pane: "primary",
          values: [0, 1],
          color: "#2563eb",
        },
        {
          id: "2",
          vectorName: "i(vdd)",
          label: "i(vdd)",
          unit: "A",
          group: "current",
          pane: "primary",
          values: [0, -1],
          color: "#dc2626",
        },
      ],
      "vdd",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe("Currents");
  });
});
