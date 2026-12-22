import {
  readSimulationData,
  type AcResult,
  type DcSweepResult,
  type NoiseResult,
  type SimulationAnalysisResult,
  type SimulationResultData,
  type TransientResult,
} from "@icm/spice-run";

export type WaveformSignalGroup =
  "voltage" | "current" | "ac-magnitude" | "ac-phase" | "noise" | "other";

export type WaveformPane = "primary" | "phase";

export interface WaveformTrace {
  readonly id: string;
  readonly vectorName: string;
  readonly label: string;
  /** A Net of the drawing, not a node only the simulator has. */
  readonly drawn?: boolean;
  readonly unit: string | null;
  readonly group: WaveformSignalGroup;
  readonly pane: WaveformPane;
  readonly values: readonly number[];
  readonly color: string;
}

export interface WaveformDataset {
  readonly id: string;
  readonly title: string;
  readonly analysis: "tran" | "dc" | "ac" | "noise" | "csv";
  readonly xLabel: string;
  readonly xUnit: string | null;
  readonly xValues: readonly number[];
  readonly defaultLogX: boolean;
  readonly hasPhasePane: boolean;
  readonly traces: readonly WaveformTrace[];
}

export interface WaveformCursorDelta {
  readonly xA: number;
  readonly xB: number;
  readonly dx: number;
  readonly frequencyHz: number | null;
  readonly yA: number | null;
  readonly yB: number | null;
  readonly dy: number | null;
  readonly slope: number | null;
}

const WAVEFORM_PALETTE = [
  "#2563eb",
  "#dc2626",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#0891b2",
  "#db2777",
  "#4f46e5",
  "#65a30d",
  "#ea580c",
] as const;

const SI_PREFIXES: readonly { exp: number; symbol: string }[] = [
  { exp: 12, symbol: "T" },
  { exp: 9, symbol: "G" },
  { exp: 6, symbol: "M" },
  { exp: 3, symbol: "k" },
  { exp: 0, symbol: "" },
  { exp: -3, symbol: "m" },
  { exp: -6, symbol: "µ" },
  { exp: -9, symbol: "n" },
  { exp: -12, symbol: "p" },
  { exp: -15, symbol: "f" },
];

const NON_SI_UNITS = new Set(["dB", "dB/dec", "dB/Hz", "°", "deg", "rad", "%"]);

function formatFixedTrimmed(value: number, digits: number): string {
  const abs = Math.abs(value);
  const intDigits = abs >= 100 ? 3 : abs >= 10 ? 2 : 1;
  const decimals = Math.max(0, digits - intDigits);
  const rounded = Number(value.toFixed(decimals));
  const fixed = rounded.toFixed(decimals);
  return decimals > 0
    ? fixed.replace(/(\.\d*?[1-9])0+$/u, "$1").replace(/\.0+$/u, "")
    : fixed;
}

/** Format a number with engineering SI prefix or plain fixed precision for dB/deg. */
export function formatSiValue(
  value: number,
  unit?: string | null,
  digits = 3,
): string {
  if (!Number.isFinite(value)) return "—";
  const suffix = unit ?? "";
  if (value === 0) return suffix ? `0 ${suffix}` : "0";
  if (NON_SI_UNITS.has(suffix) || suffix.startsWith("dB/")) {
    const abs = Math.abs(value);
    const fixed =
      abs >= 100
        ? value.toFixed(1)
        : abs >= 10
          ? value.toFixed(2)
          : value.toFixed(digits);
    const trimmed = fixed
      .replace(/(\.\d*?[1-9])0+$/u, "$1")
      .replace(/\.0+$/u, "");
    return suffix === "°" ? `${trimmed}°` : `${trimmed} ${suffix}`;
  }
  const abs = Math.abs(value);
  // Past either end of the prefixes a fixed-point number would lose its digits.
  if (abs >= 1e15 || abs < 1e-15) {
    return `${value.toExponential(Math.max(1, digits - 1))}${suffix ? ` ${suffix}` : ""}`;
  }
  let exp = Math.max(-15, Math.min(12, Math.floor(Math.log10(abs) / 3) * 3));
  let scaled = value / 10 ** exp;
  // Carry across a 1000x boundary after rounding (e.g., 0.9999 V -> 1 V, not 1000 mV)
  const checkAbs = Math.abs(scaled);
  const intDigits = checkAbs >= 100 ? 3 : checkAbs >= 10 ? 2 : 1;
  const decimals = Math.max(0, digits - intDigits);
  let rounded = Number(scaled.toFixed(decimals));
  if (Math.abs(rounded) >= 1000 && exp < 12) {
    exp += 3;
    scaled = value / 10 ** exp;
    rounded = Number(scaled.toFixed(Math.max(0, digits - 1)));
  }
  const entry = SI_PREFIXES.find((item) => item.exp === exp) ?? SI_PREFIXES[4]!;
  const formatted = formatFixedTrimmed(rounded, digits);
  return suffix || entry.symbol
    ? `${formatted} ${entry.symbol}${suffix}`
    : formatted;
}

function classifySignalGroup(
  name: string,
  quantity: string,
): WaveformSignalGroup {
  const q = quantity.toLowerCase();
  const lower = name.toLowerCase();
  if (q === "voltage" || lower.startsWith("v(")) return "voltage";
  if (q === "current" || lower.startsWith("i(") || lower.endsWith("#branch"))
    return "current";
  if (q.includes("noise")) return "noise";
  return "other";
}

function displayLabel(
  vectorName: string,
  signalNames?: Readonly<Record<string, string>>,
): string {
  if (!signalNames) return vectorName;
  const lower = vectorName.toLowerCase();
  const direct =
    signalNames[vectorName] ?? signalNames[lower] ?? signalNames[`v(${lower})`];
  if (!direct || direct.toLowerCase() === lower) {
    return vectorName;
  }
  return `${direct} (${vectorName})`;
}

const isDrawn = (
  vectorName: string,
  signalNames?: Readonly<Record<string, string>>,
) => displayLabel(vectorName, signalNames) !== vectorName;

/** Floor for 20*log10(|H|) when magnitude is zero so Bode charts stay finite. */
const DB_FLOOR = -240;

export function complexMagnitudeDb(real: number, imag: number): number {
  const mag = Math.hypot(real, imag);
  if (mag <= 0) return DB_FLOOR;
  return Math.max(DB_FLOOR, 20 * Math.log10(mag));
}

export function complexPhaseDeg(real: number, imag: number): number {
  return (Math.atan2(imag, real) * 180) / Math.PI;
}

/**
 * Unwrap a phase trace in degrees so jumps across ±180° remain continuous. A
 * missing sample stays NaN; the next one is compared with the last known.
 */
export function unwrapPhaseDeg(phases: readonly number[]): number[] {
  let offset = 0;
  let last: number | undefined;
  return phases.map((phase) => {
    if (!Number.isFinite(phase)) return Number.NaN;
    const delta = last === undefined ? 0 : phase - last;
    if (delta > 180) offset -= 360;
    else if (delta < -180) offset += 360;
    last = phase;
    return phase + offset;
  });
}

function fromTransient(
  analysis: TransientResult,
  index: number,
  signalNames?: Readonly<Record<string, string>>,
): WaveformDataset {
  return {
    id: `tran-${index}`,
    title: analysis.plotName || `Transient #${index + 1}`,
    analysis: "tran",
    xLabel: "Time",
    xUnit: "s",
    xValues: analysis.timeSeconds,
    defaultLogX: false,
    hasPhasePane: false,
    traces: analysis.probes.map((probe, probeIndex) => ({
      id: `tran-${index}:${probe.name}`,
      vectorName: probe.name,
      label: displayLabel(probe.name, signalNames),
      drawn: isDrawn(probe.name, signalNames),
      unit: probe.unit,
      group: classifySignalGroup(probe.name, probe.quantity),
      pane: "primary",
      values: probe.value,
      color: WAVEFORM_PALETTE[probeIndex % WAVEFORM_PALETTE.length]!,
    })),
  };
}

function fromDcSweep(
  analysis: DcSweepResult,
  index: number,
  signalNames?: Readonly<Record<string, string>>,
): WaveformDataset {
  return {
    id: `dc-${index}`,
    title: analysis.plotName || `DC Sweep #${index + 1}`,
    analysis: "dc",
    xLabel: analysis.sweep.name || "Sweep",
    xUnit: analysis.sweep.unit,
    xValues: analysis.sweep.values,
    defaultLogX: false,
    hasPhasePane: false,
    traces: analysis.probes.map((probe, probeIndex) => ({
      id: `dc-${index}:${probe.name}`,
      vectorName: probe.name,
      label: displayLabel(probe.name, signalNames),
      drawn: isDrawn(probe.name, signalNames),
      unit: probe.unit,
      group: classifySignalGroup(probe.name, probe.quantity),
      pane: "primary",
      values: probe.value,
      color: WAVEFORM_PALETTE[probeIndex % WAVEFORM_PALETTE.length]!,
    })),
  };
}

function fromAc(
  analysis: AcResult,
  index: number,
  signalNames?: Readonly<Record<string, string>>,
): WaveformDataset {
  const traces: WaveformTrace[] = [];
  analysis.probes.forEach((probe, probeIndex) => {
    const color = WAVEFORM_PALETTE[probeIndex % WAVEFORM_PALETTE.length]!;
    const baseLabel = displayLabel(probe.name, signalNames);
    const drawn = isDrawn(probe.name, signalNames);
    const magDb = probe.real.map((re, i) =>
      complexMagnitudeDb(re, probe.imag[i] ?? 0),
    );
    const rawPhase = probe.real.map((re, i) =>
      complexPhaseDeg(re, probe.imag[i] ?? 0),
    );
    const phase = unwrapPhaseDeg(rawPhase);
    traces.push({
      id: `ac-${index}:${probe.name}:mag`,
      vectorName: probe.name,
      label: `${baseLabel} · Mag`,
      drawn,
      unit: "dB",
      group: "ac-magnitude",
      pane: "primary",
      values: magDb,
      color,
    });
    traces.push({
      id: `ac-${index}:${probe.name}:phase`,
      vectorName: probe.name,
      label: `${baseLabel} · Phase`,
      drawn,
      unit: "°",
      group: "ac-phase",
      pane: "phase",
      values: phase,
      color,
    });
  });
  return {
    id: `ac-${index}`,
    title: analysis.plotName || `AC Analysis #${index + 1}`,
    analysis: "ac",
    xLabel: "Frequency",
    xUnit: "Hz",
    xValues: analysis.frequencyHz,
    defaultLogX: analysis.frequencyHz.every((f) => f > 0),
    hasPhasePane: traces.some((trace) => trace.pane === "phase"),
    traces,
  };
}

function fromNoise(
  analysis: NoiseResult,
  index: number,
  signalNames?: Readonly<Record<string, string>>,
): WaveformDataset {
  const traces: WaveformTrace[] = [];
  if (analysis.outputNoiseDensity.length === analysis.frequencyHz.length) {
    traces.push({
      id: `noise-${index}:onoise`,
      vectorName: "onoise_spectrum",
      label: "Output Noise Density",
      unit: analysis.units.outputDensity,
      group: "noise",
      pane: "primary",
      values: analysis.outputNoiseDensity,
      color: WAVEFORM_PALETTE[0]!,
    });
  }
  const hasAnyInput = analysis.inputNoiseDensity.some(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  if (
    hasAnyInput &&
    analysis.inputNoiseDensity.length === analysis.frequencyHz.length
  ) {
    traces.push({
      id: `noise-${index}:inoise`,
      vectorName: "inoise_spectrum",
      label: "Input Noise Density",
      unit: analysis.units.inputDensity,
      group: "noise",
      pane: "primary",
      values: analysis.inputNoiseDensity.map((v) =>
        v !== null && Number.isFinite(v) ? v : Number.NaN,
      ),
      color: WAVEFORM_PALETTE[1]!,
    });
  }
  for (const [probeIndex, probe] of (analysis.probes ?? []).entries()) {
    traces.push({
      id: `noise-${index}:${probe.name}`,
      vectorName: probe.name,
      label: displayLabel(probe.name, signalNames),
      drawn: isDrawn(probe.name, signalNames),
      unit: probe.unit,
      group: "noise",
      pane: "primary",
      values: probe.value,
      color: WAVEFORM_PALETTE[(probeIndex + 2) % WAVEFORM_PALETTE.length]!,
    });
  }
  return {
    id: `noise-${index}`,
    title: analysis.plotName || `Noise #${index + 1}`,
    analysis: "noise",
    xLabel: "Frequency",
    xUnit: "Hz",
    xValues: analysis.frequencyHz,
    defaultLogX: analysis.frequencyHz.every((f) => f > 0),
    hasPhasePane: false,
    traces,
  };
}

/** Project structured `SimulationResultData` into plottable waveform datasets. */
export function extractWaveformDatasets(
  data: SimulationResultData | undefined,
  signalNames?: Readonly<Record<string, string>>,
): WaveformDataset[] {
  if (!data?.analyses.length) return [];
  const datasets: WaveformDataset[] = [];
  data.analyses.forEach((analysis: SimulationAnalysisResult, index) => {
    if (analysis.analysis === "tran" && analysis.timeSeconds.length >= 2) {
      datasets.push(fromTransient(analysis, index, signalNames));
    } else if (
      analysis.analysis === "dc" &&
      analysis.sweep.values.length >= 2
    ) {
      datasets.push(fromDcSweep(analysis, index, signalNames));
    } else if (analysis.analysis === "ac" && analysis.frequencyHz.length >= 2) {
      datasets.push(fromAc(analysis, index, signalNames));
    } else if (
      analysis.analysis === "noise" &&
      analysis.frequencyHz.length >= 2
    ) {
      datasets.push(fromNoise(analysis, index, signalNames));
    }
  });
  // A sweep writes one plot per step, all under the simulator's one name.
  return datasets.map((dataset) => {
    const same = datasets.filter(({ title }) => title === dataset.title);
    return same.length > 1
      ? { ...dataset, title: `${dataset.title} ${same.indexOf(dataset) + 1}` }
      : dataset;
  });
}

/** Parse a raw ASCII ngspice file directly into plottable waveform datasets. */
export function parseWaveformFromRawfile(
  rawText: string,
  signalNames?: Readonly<Record<string, string>>,
): { ok: true; datasets: WaveformDataset[] } | { ok: false; error: string } {
  const reading = readSimulationData(rawText);
  if (reading.status === "unusable") {
    return {
      ok: false,
      error:
        reading.diagnostics[0]?.text ??
        "This rawfile contains no plottable waveform data.",
    };
  }
  return {
    ok: true,
    datasets: extractWaveformDatasets(reading.data, signalNames),
  };
}

/** RFC-4180 CSV line splitter handling quoted commas and escaped double quotes. */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function stripCsvUnitSuffix(header: string): {
  base: string;
  bracketUnit: string | null;
} {
  const bracket = /^(.+?)\s*\[([^\]]+)\]\s*$/u.exec(header);
  if (bracket) {
    return { base: bracket[1]!.trim(), bracketUnit: bracket[2]!.trim() };
  }
  const paren =
    /^(.+?)\s*\((Hz|s|dB|deg|°|V|A|S|Ω|V\/sqrt\(Hz\)|A\/sqrt\(Hz\))\)\s*$/iu.exec(
      header,
    );
  if (paren) {
    return { base: paren[1]!.trim(), bracketUnit: paren[2]!.trim() };
  }
  return { base: header.trim(), bracketUnit: null };
}

function guessUnitFromHeader(header: string): string | null {
  const { base, bracketUnit } = stripCsvUnitSuffix(header);
  if (bracketUnit) {
    const lowerUnit = bracketUnit.toLowerCase();
    if (lowerUnit === "hz") return "Hz";
    if (lowerUnit === "s") return "s";
    if (lowerUnit === "db") return "dB";
    if (lowerUnit === "deg" || lowerUnit === "°") return "°";
    if (lowerUnit === "v") return "V";
    if (lowerUnit === "a") return "A";
    return bracketUnit;
  }
  const lower = base.toLowerCase();
  if (lower === "frequency" || lower === "freq") return "Hz";
  if (lower === "time") return "s";
  if (lower.startsWith("v(")) return "V";
  if (lower.startsWith("i(") || lower.endsWith("#branch")) return "A";
  return null;
}

function extractComplexRealBase(header: string): string | null {
  const { base } = stripCsvUnitSuffix(header);
  const funcMatch = /^re\((.+)\)$/iu.exec(base);
  if (funcMatch) return funcMatch[1]!.trim();
  const suffixMatch = /^(.+?)[._](?:real|re)$/iu.exec(base);
  if (suffixMatch) return suffixMatch[1]!.trim();
  return null;
}

function isMatchingComplexImag(header: string, realBase: string): boolean {
  const { base } = stripCsvUnitSuffix(header);
  const funcMatch = /^im\((.+)\)$/iu.exec(base);
  if (funcMatch) {
    return funcMatch[1]!.trim().toLowerCase() === realBase.toLowerCase();
  }
  const suffixMatch = /^(.+?)[._](?:imag|im)$/iu.exec(base);
  if (suffixMatch) {
    return suffixMatch[1]!.trim().toLowerCase() === realBase.toLowerCase();
  }
  return false;
}

function parseFiniteCell(cell: string): number {
  const trimmed = cell.trim();
  if (trimmed.length === 0) return Number.NaN;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Parse a CSV artifact including `simulationAnalysisToCsv` exports
 * (`time [s],v(out) [V]` or `frequency [Hz],re(v(out)) [V],im(v(out)) [V]`)
 * as well as `v(out).real`/`v(out).imag` columns.
 */
export function parseWaveformFromCsv(
  csvText: string,
  title = "CSV Waveforms",
): WaveformDataset | null {
  const lines = csvText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length < 3) return null;
  const headers = parseCsvLine(lines[0]!);
  if (headers.length < 2) return null;
  const cols: number[][] = headers.map(() => []);
  for (let rowIdx = 1; rowIdx < lines.length; rowIdx += 1) {
    const cells = parseCsvLine(lines[rowIdx]!);
    if (cells.length < headers.length) continue;
    const xVal = parseFiniteCell(cells[0]!);
    if (!Number.isFinite(xVal)) continue;
    cols[0]!.push(xVal);
    for (let c = 1; c < headers.length; c += 1) {
      cols[c]!.push(parseFiniteCell(cells[c]!));
    }
  }
  const xValues = cols[0]!;
  if (xValues.length < 2) return null;
  const xHeader = headers[0]!;
  const xUnit = guessUnitFromHeader(xHeader);
  const xBase = stripCsvUnitSuffix(xHeader).base;
  const isFrequency = xUnit === "Hz";
  const traces: WaveformTrace[] = [];

  const consumed = new Set<number>([0]);
  let colorIndex = 0;
  for (let c = 1; c < headers.length; c += 1) {
    if (consumed.has(c)) continue;
    const header = headers[c]!;
    const realBase = extractComplexRealBase(header);
    if (realBase) {
      const imagIndex = headers.findIndex(
        (h, idx) =>
          idx > 0 && !consumed.has(idx) && isMatchingComplexImag(h, realBase),
      );
      if (imagIndex >= 0) {
        consumed.add(c);
        consumed.add(imagIndex);
        const reCol = cols[c]!;
        const imCol = cols[imagIndex]!;
        const color = WAVEFORM_PALETTE[colorIndex++ % WAVEFORM_PALETTE.length]!;
        traces.push({
          id: `csv:${realBase}:${c}:mag`,
          vectorName: realBase,
          label: `${realBase} · Mag`,
          unit: "dB",
          group: "ac-magnitude",
          pane: "primary",
          values: reCol.map((re, i) => {
            const im = imCol[i]!;
            return Number.isFinite(re) && Number.isFinite(im)
              ? complexMagnitudeDb(re, im)
              : Number.NaN;
          }),
          color,
        });
        traces.push({
          id: `csv:${realBase}:${c}:phase`,
          vectorName: realBase,
          label: `${realBase} · Phase`,
          unit: "°",
          group: "ac-phase",
          pane: "phase",
          values: unwrapPhaseDeg(
            reCol.map((re, i) => {
              const im = imCol[i]!;
              return Number.isFinite(re) && Number.isFinite(im)
                ? complexPhaseDeg(re, im)
                : Number.NaN;
            }),
          ),
          color,
        });
        continue;
      }
    }
    consumed.add(c);
    const colValues = cols[c]!;
    if (!colValues.some((v) => Number.isFinite(v))) continue;
    const unit = guessUnitFromHeader(header);
    const { base } = stripCsvUnitSuffix(header);
    const group =
      unit === "dB"
        ? "ac-magnitude"
        : unit === "°"
          ? "ac-phase"
          : classifySignalGroup(
              base,
              unit === "V"
                ? "voltage"
                : unit === "A"
                  ? "current"
                  : unit?.includes("sqrt(Hz)")
                    ? "noise"
                    : "",
            );
    traces.push({
      id: `csv:${base}:${c}`,
      vectorName: base,
      label: base,
      unit,
      group,
      pane: group === "ac-phase" ? "phase" : "primary",
      values: colValues,
      color: WAVEFORM_PALETTE[colorIndex++ % WAVEFORM_PALETTE.length]!,
    });
  }
  if (traces.length === 0) return null;
  const safeId = `csv-${title.replace(/[^a-zA-Z0-9_-]+/gu, "-")}`;
  return {
    id: safeId,
    title,
    analysis:
      isFrequency && traces.some((t) => t.pane === "phase") ? "ac" : "csv",
    xLabel: xBase,
    xUnit,
    xValues,
    defaultLogX: isFrequency && xValues.every((v) => v > 0),
    hasPhasePane: traces.some((t) => t.pane === "phase"),
    traces,
  };
}

export interface SignalGroupBucket {
  readonly group: WaveformSignalGroup;
  readonly label: string;
  readonly traces: readonly WaveformTrace[];
}

const GROUP_ORDER: readonly { group: WaveformSignalGroup; label: string }[] = [
  { group: "voltage", label: "Voltages" },
  { group: "current", label: "Currents" },
  { group: "ac-magnitude", label: "AC Magnitude (dB)" },
  { group: "ac-phase", label: "AC Phase (°)" },
  { group: "noise", label: "Noise" },
  { group: "other", label: "Other Signals" },
];

export function filterAndGroupTraces(
  traces: readonly WaveformTrace[],
  query: string,
): SignalGroupBucket[] {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? traces.filter(
        (trace) =>
          trace.label.toLowerCase().includes(needle) ||
          trace.vectorName.toLowerCase().includes(needle),
      )
    : traces;
  const buckets: SignalGroupBucket[] = [];
  for (const { group, label } of GROUP_ORDER) {
    const items = matched.filter((trace) => trace.group === group);
    if (items.length > 0) buckets.push({ group, label, traces: items });
  }
  return buckets;
}

function interpolateSegment(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  targetX: number,
  logX: boolean,
): number | null {
  if (!Number.isFinite(y0) || !Number.isFinite(y1)) return null;
  if (x1 === x0) return y0;
  const t =
    logX && x0 > 0 && x1 > 0 && targetX > 0
      ? (Math.log10(targetX) - Math.log10(x0)) /
        (Math.log10(x1) - Math.log10(x0))
      : (targetX - x0) / (x1 - x0);
  const result = y0 + t * (y1 - y0);
  return Number.isFinite(result) ? result : null;
}

/** Linear (or log-X) interpolation of a signal at `targetX`, supporting ascending & descending sweeps. */
export function interpolateAtX(
  xValues: readonly number[],
  yValues: readonly number[],
  targetX: number,
  logX = false,
): number | null {
  const n = Math.min(xValues.length, yValues.length);
  if (n === 0 || !Number.isFinite(targetX)) return null;
  if (n === 1) return Number.isFinite(yValues[0]!) ? yValues[0]! : null;
  const ascending = xValues[n - 1]! >= xValues[0]!;
  if (ascending) {
    if (targetX <= xValues[0]!)
      return Number.isFinite(yValues[0]!) ? yValues[0]! : null;
    if (targetX >= xValues[n - 1]!)
      return Number.isFinite(yValues[n - 1]!) ? yValues[n - 1]! : null;
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (xValues[mid]! <= targetX) lo = mid;
      else hi = mid;
    }
    return interpolateSegment(
      xValues[lo]!,
      xValues[hi]!,
      yValues[lo]!,
      yValues[hi]!,
      targetX,
      logX,
    );
  }
  // Descending sweep (e.g. reverse DC sweep)
  if (targetX >= xValues[0]!)
    return Number.isFinite(yValues[0]!) ? yValues[0]! : null;
  if (targetX <= xValues[n - 1]!)
    return Number.isFinite(yValues[n - 1]!) ? yValues[n - 1]! : null;
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (xValues[mid]! >= targetX) lo = mid;
    else hi = mid;
  }
  return interpolateSegment(
    xValues[lo]!,
    xValues[hi]!,
    yValues[lo]!,
    yValues[hi]!,
    targetX,
    logX,
  );
}

export function computeCursorDelta(
  xA: number,
  xB: number,
  yA: number | null,
  yB: number | null,
  xUnit: string | null,
): WaveformCursorDelta {
  const dx = xB - xA;
  const dy = yA !== null && yB !== null ? yB - yA : null;
  const slope = dy !== null && dx !== 0 ? dy / dx : null;
  const frequencyHz = xUnit === "s" && dx !== 0 ? 1 / Math.abs(dx) : null;
  return { xA, xB, dx, frequencyHz, yA, yB, dy, slope };
}

/**
 * Min/max bucket downsampling over `[xMin, xMax]` preserving original sweep
 * index order (including descending sweeps), narrow peaks, and bracketing
 * samples when zoomed strictly between two adjacent points.
 */
export function downsampleSeries(
  xValues: readonly number[],
  yValues: readonly number[],
  xMin: number,
  xMax: number,
  maxBuckets = 600,
): { x: number; y: number }[] {
  const n = Math.min(xValues.length, yValues.length);
  if (n === 0) return [];
  const visible: { index: number; x: number; y: number }[] = [];
  for (let i = 0; i < n; i += 1) {
    const x = xValues[i]!;
    const y = yValues[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const inRange = x >= xMin && x <= xMax;
    if (!inRange) {
      const prevX = i > 0 ? xValues[i - 1]! : Number.NaN;
      const nextX = i + 1 < n ? xValues[i + 1]! : Number.NaN;
      const prevIn = prevX >= xMin && prevX <= xMax;
      const nextIn = nextX >= xMin && nextX <= xMax;
      // Also include endpoints whose segment strictly spans [xMin, xMax]
      const spansWithNext =
        Number.isFinite(nextX) &&
        ((x < xMin && nextX > xMax) || (x > xMax && nextX < xMin));
      const spansWithPrev =
        Number.isFinite(prevX) &&
        ((prevX < xMin && x > xMax) || (prevX > xMax && x < xMin));
      if (!prevIn && !nextIn && !spansWithNext && !spansWithPrev) continue;
    }
    visible.push({ index: i, x, y });
  }
  if (visible.length <= maxBuckets * 2) {
    return visible.map(({ x, y }) => ({ x, y }));
  }
  const out: { x: number; y: number }[] = [];
  const step = visible.length / maxBuckets;
  for (let b = 0; b < maxBuckets; b += 1) {
    const start = Math.floor(b * step);
    const end = Math.min(visible.length, Math.floor((b + 1) * step));
    if (start >= end) continue;
    let minPt = visible[start]!;
    let maxPt = visible[start]!;
    for (let i = start + 1; i < end; i += 1) {
      const pt = visible[i]!;
      if (pt.y < minPt.y) minPt = pt;
      if (pt.y > maxPt.y) maxPt = pt;
    }
    if (minPt === maxPt) {
      out.push({ x: minPt.x, y: minPt.y });
    } else if (minPt.index <= maxPt.index) {
      out.push({ x: minPt.x, y: minPt.y }, { x: maxPt.x, y: maxPt.y });
    } else {
      out.push({ x: maxPt.x, y: maxPt.y }, { x: minPt.x, y: minPt.y });
    }
  }
  return out;
}
