import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  computeCursorDelta,
  downsampleSeries,
  filterAndGroupTraces,
  formatSiValue,
  interpolateAtX,
  type WaveformDataset,
  type WaveformPane,
  type WaveformTrace,
} from "./waveform-data";
import "./waveform-viewer.css";

interface AxisDomain {
  readonly min: number;
  readonly max: number;
}

const DEFAULT_PLOT_WIDTH = 640;
const SINGLE_PLOT_HEIGHT = 230;
const SPLIT_PLOT_HEIGHT = 135;
const MARGIN = { top: 14, right: 16, bottom: 26, left: 68 };

function dataDomain(
  values: readonly number[],
  positiveOnly = false,
): AxisDomain {
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (positiveOnly && v <= 0) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return positiveOnly ? { min: 1, max: 10 } : { min: 0, max: 1 };
  }
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    return positiveOnly
      ? { min: Math.max(1e-18, min * 0.5), max: min * 2 }
      : { min: min - pad, max: max + pad };
  }
  return { min, max };
}

function niceTicks(
  domain: AxisDomain,
  count: number,
  logScale: boolean,
): number[] {
  if (logScale && domain.min > 0 && domain.max > domain.min) {
    const loExp = Math.floor(Math.log10(domain.min));
    const hiExp = Math.ceil(Math.log10(domain.max));
    const ticks: number[] = [];
    const step = Math.max(1, Math.ceil((hiExp - loExp) / Math.max(2, count)));
    for (let exp = loExp; exp <= hiExp; exp += step) {
      const value = 10 ** exp;
      if (value >= domain.min * 0.999 && value <= domain.max * 1.001) {
        ticks.push(value);
      }
    }
    return ticks.length >= 2 ? ticks : [domain.min, domain.max];
  }
  const span = domain.max - domain.min;
  if (span <= 0 || !Number.isFinite(span)) return [domain.min];
  const rawStep = span / Math.max(2, count);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const niceNorm = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
  const step = niceNorm * mag;
  const start = Math.ceil(domain.min / step) * step;
  const ticks: number[] = [];
  for (
    let v = start;
    v <= domain.max + step * 1e-6 && ticks.length < 12;
    v += step
  ) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  }
  return ticks.length >= 2 ? ticks : [domain.min, domain.max];
}

function toPlotCoord(
  value: number,
  domain: AxisDomain,
  startPx: number,
  endPx: number,
  logScale: boolean,
): number {
  const span = endPx - startPx;
  if (logScale && domain.min > 0 && domain.max > domain.min && value > 0) {
    const lo = Math.log10(domain.min);
    const hi = Math.log10(domain.max);
    return startPx + ((Math.log10(value) - lo) / (hi - lo)) * span;
  }
  const d = domain.max - domain.min || 1;
  return startPx + ((value - domain.min) / d) * span;
}

function fromPlotCoord(
  px: number,
  domain: AxisDomain,
  startPx: number,
  endPx: number,
  logScale: boolean,
): number {
  const t = Math.max(0, Math.min(1, (px - startPx) / (endPx - startPx || 1)));
  if (logScale && domain.min > 0 && domain.max > domain.min) {
    const lo = Math.log10(domain.min);
    const hi = Math.log10(domain.max);
    return 10 ** (lo + t * (hi - lo));
  }
  return domain.min + t * (domain.max - domain.min);
}

/** Nets of the drawing first, a device's internal nodes (`m.xm1…#body`) last. */
const interest = (trace: WaveformTrace) =>
  trace.drawn ? 0 : trace.vectorName.includes("#") ? 2 : 1;

function defaultSelectedIds(dataset: WaveformDataset): string[] {
  const ranked = [...dataset.traces].sort((a, b) => interest(a) - interest(b));
  if (dataset.analysis === "ac") {
    const firstNames = new Set<string>();
    const ids: string[] = [];
    for (const trace of ranked) {
      if (firstNames.size < 2 || firstNames.has(trace.vectorName)) {
        firstNames.add(trace.vectorName);
        ids.push(trace.id);
      }
    }
    return ids;
  }
  const voltages = ranked.filter((t) => t.group === "voltage");
  // A device's internal nodes only where nothing else was saved.
  const nodes = voltages.filter((t) => interest(t) < 2);
  const pool = nodes.length ? nodes : voltages.length ? voltages : ranked;
  return pool.slice(0, 4).map((t) => t.id);
}

function computePaneGeometry(
  dataset: WaveformDataset,
  traces: readonly WaveformTrace[],
  xDomain: AxisDomain,
  activeLogX: boolean,
  paneLogY: boolean,
  plotWidth: number,
  height: number,
) {
  const plotLeft = MARGIN.left;
  const plotRight = Math.max(plotLeft + 40, plotWidth - MARGIN.right);
  const plotTop = MARGIN.top;
  const plotBottom = height - MARGIN.bottom;

  const visibleValues: number[] = [];
  for (const trace of traces) {
    for (let i = 0; i < dataset.xValues.length; i += 1) {
      const x = dataset.xValues[i]!;
      if (x < xDomain.min || x > xDomain.max) continue;
      const y = trace.values[i]!;
      if (Number.isFinite(y) && (!paneLogY || y > 0)) visibleValues.push(y);
    }
  }
  const rawYDomain = dataDomain(visibleValues, paneLogY);
  const ySpan = rawYDomain.max - rawYDomain.min;
  const yDomain: AxisDomain = paneLogY
    ? rawYDomain
    : {
        min: rawYDomain.min - ySpan * 0.06,
        max: rawYDomain.max + ySpan * 0.06,
      };
  const xTicks = niceTicks(xDomain, 6, activeLogX);
  const yTicks = niceTicks(yDomain, 4, paneLogY);
  const polylines = traces.map((trace) => {
    const pts = downsampleSeries(
      dataset.xValues,
      trace.values,
      xDomain.min,
      xDomain.max,
      480,
    );
    // Split into contiguous segments whenever Log Y encounters <= 0 or non-finite values
    const segments: string[][] = [];
    let current: string[] = [];
    for (const pt of pts) {
      if ((paneLogY && pt.y <= 0) || (activeLogX && pt.x <= 0)) {
        if (current.length >= 2) segments.push(current);
        current = [];
        continue;
      }
      const px = toPlotCoord(pt.x, xDomain, plotLeft, plotRight, activeLogX);
      const py = toPlotCoord(pt.y, yDomain, plotBottom, plotTop, paneLogY);
      if (Number.isFinite(px) && Number.isFinite(py)) {
        current.push(`${px.toFixed(1)},${py.toFixed(1)}`);
      } else if (current.length >= 2) {
        segments.push(current);
        current = [];
      } else {
        current = [];
      }
    }
    if (current.length >= 2) segments.push(current);
    return {
      trace,
      segments: segments.map((seg) => seg.join(" ")),
    };
  });
  return {
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    yDomain,
    xTicks,
    yTicks,
    polylines,
  };
}

type DragState =
  | { kind: "pan"; startSvgX: number; initialDomain: AxisDomain }
  | { kind: "cursor"; which: "a" | "b" }
  | { kind: "box"; startSvgX: number; currentSvgX: number }
  | null;

interface WaveformPlotPaneProps {
  readonly clipPrefix: string;
  readonly pane: WaveformPane;
  readonly dataset: WaveformDataset;
  readonly traces: readonly WaveformTrace[];
  readonly xDomain: AxisDomain;
  readonly fullXDomain: AxisDomain;
  readonly activeLogX: boolean;
  readonly paneLogY: boolean;
  readonly plotWidth: number;
  readonly height: number;
  readonly yLabel: string;
  readonly cursorsEnabled: boolean;
  readonly cursorA: number;
  readonly cursorB: number;
  readonly dragState: DragState;
  readonly setDragState: (state: DragState) => void;
  readonly setCursorA: (x: number) => void;
  readonly setCursorB: (x: number) => void;
  readonly setXDomainOverride: (domain: AxisDomain | null) => void;
  readonly onWheelZoom: (factor: number, centerX: number) => void;
}

function WaveformPlotPane(props: WaveformPlotPaneProps) {
  const {
    clipPrefix,
    pane,
    dataset,
    traces,
    xDomain,
    fullXDomain,
    activeLogX,
    paneLogY,
    plotWidth,
    height,
    yLabel,
    cursorsEnabled,
    cursorA,
    cursorB,
    dragState,
    setDragState,
    setCursorA,
    setCursorB,
    setXDomainOverride,
    onWheelZoom,
  } = props;

  const svgRef = useRef<SVGSVGElement | null>(null);
  const geometry = useMemo(
    () =>
      computePaneGeometry(
        dataset,
        traces,
        xDomain,
        activeLogX,
        paneLogY,
        plotWidth,
        height,
      ),
    [dataset, traces, xDomain, activeLogX, paneLogY, plotWidth, height],
  );
  const {
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    xTicks,
    yTicks,
    polylines,
  } = geometry;

  const wheelStateRef = useRef({
    xDomain,
    plotLeft,
    plotRight,
    plotWidth,
    activeLogX,
    onWheelZoom,
  });
  wheelStateRef.current = {
    xDomain,
    plotLeft,
    plotRight,
    plotWidth,
    activeLogX,
    onWheelZoom,
  };

  // Non-passive native wheel listener so zoom never scrolls the dock or triggers passive warnings
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const s = wheelStateRef.current;
      const rect = svg.getBoundingClientRect();
      const svgX =
        rect.width > 0
          ? ((event.clientX - rect.left) / rect.width) * s.plotWidth
          : s.plotLeft;
      const centerX = fromPlotCoord(
        svgX,
        s.xDomain,
        s.plotLeft,
        s.plotRight,
        s.activeLogX,
      );
      s.onWheelZoom(event.deltaY > 0 ? 1.25 : 0.8, centerX);
    };
    svg.addEventListener("wheel", handleWheel, { passive: false });
    return () => svg.removeEventListener("wheel", handleWheel);
  }, []);

  const svgXFromClient = (svg: SVGSVGElement, clientX: number) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return plotLeft;
    return ((clientX - rect.left) / rect.width) * plotWidth;
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = event.currentTarget;
    const svgX = svgXFromClient(svg, event.clientX);
    if (svgX < plotLeft || svgX > plotRight) return;
    svg.setPointerCapture?.(event.pointerId);
    if (cursorsEnabled && !event.shiftKey) {
      const ax = toPlotCoord(cursorA, xDomain, plotLeft, plotRight, activeLogX);
      const bx = toPlotCoord(cursorB, xDomain, plotLeft, plotRight, activeLogX);
      if (Math.abs(svgX - ax) <= 10) {
        setDragState({ kind: "cursor", which: "a" });
        return;
      }
      if (Math.abs(svgX - bx) <= 10) {
        setDragState({ kind: "cursor", which: "b" });
        return;
      }
    }
    if (event.shiftKey) {
      setDragState({ kind: "box", startSvgX: svgX, currentSvgX: svgX });
    } else {
      setDragState({
        kind: "pan",
        startSvgX: svgX,
        initialDomain: xDomain,
      });
    }
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!dragState) return;
    const svgX = svgXFromClient(event.currentTarget, event.clientX);
    if (dragState.kind === "cursor") {
      const nextX = fromPlotCoord(
        svgX,
        xDomain,
        plotLeft,
        plotRight,
        activeLogX,
      );
      if (dragState.which === "a") setCursorA(nextX);
      else setCursorB(nextX);
    } else if (dragState.kind === "box") {
      setDragState({ ...dragState, currentSvgX: svgX });
    } else if (dragState.kind === "pan") {
      const frac = (svgX - dragState.startSvgX) / (plotRight - plotLeft || 1);
      const init = dragState.initialDomain;
      if (activeLogX && init.min > 0 && init.max > init.min) {
        const lo = Math.log10(init.min);
        const hi = Math.log10(init.max);
        const shift = -frac * (hi - lo);
        const fullLo = Math.log10(fullXDomain.min);
        const fullHi = Math.log10(fullXDomain.max);
        const span = hi - lo;
        const clampedLo = Math.max(fullLo, Math.min(fullHi - span, lo + shift));
        setXDomainOverride({
          min: 10 ** clampedLo,
          max: 10 ** (clampedLo + span),
        });
      } else {
        const span = init.max - init.min;
        const shift = -frac * span;
        const clampedMin = Math.max(
          fullXDomain.min,
          Math.min(fullXDomain.max - span, init.min + shift),
        );
        setXDomainOverride({ min: clampedMin, max: clampedMin + span });
      }
    }
  };

  const onPointerEnd = () => {
    if (dragState?.kind === "box") {
      const loPx = Math.min(dragState.startSvgX, dragState.currentSvgX);
      const hiPx = Math.max(dragState.startSvgX, dragState.currentSvgX);
      if (hiPx - loPx >= 8) {
        const min = fromPlotCoord(
          loPx,
          xDomain,
          plotLeft,
          plotRight,
          activeLogX,
        );
        const max = fromPlotCoord(
          hiPx,
          xDomain,
          plotLeft,
          plotRight,
          activeLogX,
        );
        if (max > min) setXDomainOverride({ min, max });
      }
    }
    setDragState(null);
  };

  const clipId = `${clipPrefix}-${pane}`;
  const yUnit = traces[0]?.unit ?? null;
  const cursorAX = toPlotCoord(
    cursorA,
    xDomain,
    plotLeft,
    plotRight,
    activeLogX,
  );
  const cursorBX = toPlotCoord(
    cursorB,
    xDomain,
    plotLeft,
    plotRight,
    activeLogX,
  );

  return (
    <svg
      ref={svgRef}
      className="simulation-waveform-svg"
      data-testid={`waveform-plot-${pane}`}
      viewBox={`0 0 ${plotWidth} ${height}`}
      role="img"
      aria-label={`${dataset.title} ${yLabel} waveform plot`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
    >
      <defs>
        <clipPath id={clipId}>
          <rect
            x={plotLeft}
            y={plotTop}
            width={plotRight - plotLeft}
            height={plotBottom - plotTop}
          />
        </clipPath>
      </defs>
      {xTicks.map((tick, index) => {
        const x = toPlotCoord(tick, xDomain, plotLeft, plotRight, activeLogX);
        return (
          <g key={`x-${index}`}>
            <line
              className="simulation-waveform-grid"
              x1={x}
              y1={plotTop}
              x2={x}
              y2={plotBottom}
            />
            <text
              className="simulation-waveform-tick"
              x={x}
              y={plotBottom + 14}
              textAnchor="middle"
            >
              {formatSiValue(tick, dataset.xUnit, 2)}
            </text>
          </g>
        );
      })}
      {yTicks.map((tick, index) => {
        const y = toPlotCoord(
          tick,
          geometry.yDomain,
          plotBottom,
          plotTop,
          paneLogY,
        );
        return (
          <g key={`y-${index}`}>
            <line
              className="simulation-waveform-grid"
              x1={plotLeft}
              y1={y}
              x2={plotRight}
              y2={y}
            />
            <text
              className="simulation-waveform-tick"
              x={plotLeft - 6}
              y={y + 3}
              textAnchor="end"
            >
              {formatSiValue(tick, yUnit, 2)}
            </text>
          </g>
        );
      })}
      <rect
        x={plotLeft}
        y={plotTop}
        width={plotRight - plotLeft}
        height={plotBottom - plotTop}
        fill="none"
        className="simulation-waveform-axis"
      />
      <g clipPath={`url(#${clipId})`}>
        {polylines.map(({ trace, segments }) =>
          segments.map((points, segIdx) => (
            <polyline
              key={`${trace.id}:${segIdx}`}
              data-testid={
                segIdx === 0 ? `waveform-trace-${trace.id}` : undefined
              }
              fill="none"
              stroke={trace.color}
              strokeWidth={1.6}
              strokeLinejoin="round"
              points={points}
            />
          )),
        )}
        {dragState?.kind === "box" ? (
          <rect
            x={Math.min(dragState.startSvgX, dragState.currentSvgX)}
            y={plotTop}
            width={Math.abs(dragState.currentSvgX - dragState.startSvgX)}
            height={plotBottom - plotTop}
            fill="rgba(37, 99, 235, 0.14)"
            stroke="#2563eb"
            strokeWidth={1}
          />
        ) : null}
        {cursorsEnabled ? (
          <>
            <line
              data-testid={`waveform-cursor-a-${pane}`}
              className="simulation-waveform-cursor-a simulation-waveform-cursor-handle"
              x1={cursorAX}
              y1={plotTop}
              x2={cursorAX}
              y2={plotBottom}
            />
            <line
              data-testid={`waveform-cursor-b-${pane}`}
              className="simulation-waveform-cursor-b simulation-waveform-cursor-handle"
              x1={cursorBX}
              y1={plotTop}
              x2={cursorBX}
              y2={plotBottom}
            />
            <text
              x={cursorAX + 3}
              y={plotTop + 10}
              fill="#2563eb"
              fontSize="10"
              fontWeight="700"
            >
              A
            </text>
            <text
              x={cursorBX + 3}
              y={plotTop + 10}
              fill="#dc2626"
              fontSize="10"
              fontWeight="700"
            >
              B
            </text>
          </>
        ) : null}
      </g>
    </svg>
  );
}

export interface SimulationWaveformViewerProps {
  readonly datasets: readonly WaveformDataset[];
  /** Identifier that changes when a new run or plotted artifact loads. */
  readonly resetKey?: string | undefined;
  readonly emptyMessage?: string | undefined;
}

export function SimulationWaveformViewer({
  datasets,
  resetKey,
  emptyMessage = "Run a transient, DC sweep, AC, or noise simulation to inspect interactive waveforms.",
}: SimulationWaveformViewerProps) {
  const reactUid = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [plotWidth, setPlotWidth] = useState(DEFAULT_PLOT_WIDTH);

  const [datasetId, setDatasetId] = useState<string>(datasets[0]?.id ?? "");
  const activeDataset =
    datasets.find((item) => item.id === datasetId) ?? datasets[0];
  const hasDataset = Boolean(activeDataset);
  useEffect(() => {
    if (!hasDataset) return;
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width >= 200) setPlotWidth(Math.round(width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasDataset]);

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    activeDataset ? defaultSelectedIds(activeDataset) : [],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [logX, setLogX] = useState<boolean>(
    activeDataset?.defaultLogX ?? false,
  );
  const [logY, setLogY] = useState<boolean>(false);
  const [cursorsEnabled, setCursorsEnabled] = useState<boolean>(true);
  const [xDomainOverride, setXDomainOverride] = useState<AxisDomain | null>(
    null,
  );
  const [cursorA, setCursorA] = useState<number | null>(null);
  const [cursorB, setCursorB] = useState<number | null>(null);
  const [dragState, setDragState] = useState<DragState>(null);

  // Reset zoom, cursors, and selection whenever a new run/artifact or dataset loads
  const datasetIdentity = `${resetKey ?? ""}|${activeDataset?.id ?? ""}|${activeDataset?.traces.map((t) => t.id).join(",") ?? ""}`;
  const prevDatasetRef = useRef<{
    identity: string;
    dataset: WaveformDataset | undefined;
  }>({
    identity: datasetIdentity,
    dataset: activeDataset,
  });
  useEffect(() => {
    if (
      prevDatasetRef.current.identity !== datasetIdentity ||
      prevDatasetRef.current.dataset !== activeDataset
    ) {
      prevDatasetRef.current = {
        identity: datasetIdentity,
        dataset: activeDataset,
      };
      setDatasetId(activeDataset?.id ?? "");
      setSelectedIds(activeDataset ? defaultSelectedIds(activeDataset) : []);
      setLogX(activeDataset?.defaultLogX ?? false);
      setLogY(false);
      setXDomainOverride(null);
      setCursorA(null);
      setCursorB(null);
      setDragState(null);
    }
  }, [datasetIdentity, activeDataset]);

  const canLogX = Boolean(
    activeDataset && activeDataset.xValues.every((value) => value > 0),
  );
  const activeLogX = logX && canLogX;

  const fullXDomain = useMemo(
    () =>
      activeDataset
        ? dataDomain(activeDataset.xValues, activeLogX)
        : { min: 0, max: 1 },
    [activeDataset, activeLogX],
  );
  const xDomain = xDomainOverride ?? fullXDomain;

  const effectiveCursorA = useMemo(() => {
    if (cursorA !== null && Number.isFinite(cursorA)) return cursorA;
    if (activeLogX && xDomain.min > 0 && xDomain.max > xDomain.min) {
      return (
        10 **
        (Math.log10(xDomain.min) +
          0.25 * (Math.log10(xDomain.max) - Math.log10(xDomain.min)))
      );
    }
    return xDomain.min + (xDomain.max - xDomain.min) * 0.25;
  }, [cursorA, activeLogX, xDomain]);

  const effectiveCursorB = useMemo(() => {
    if (cursorB !== null && Number.isFinite(cursorB)) return cursorB;
    if (activeLogX && xDomain.min > 0 && xDomain.max > xDomain.min) {
      return (
        10 **
        (Math.log10(xDomain.min) +
          0.75 * (Math.log10(xDomain.max) - Math.log10(xDomain.min)))
      );
    }
    return xDomain.min + (xDomain.max - xDomain.min) * 0.75;
  }, [cursorB, activeLogX, xDomain]);

  const groupedSignals = useMemo(
    () =>
      activeDataset
        ? filterAndGroupTraces(activeDataset.traces, searchQuery)
        : [],
    [activeDataset, searchQuery],
  );

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedTraces = useMemo(
    () =>
      activeDataset
        ? activeDataset.traces.filter((trace) => selectedSet.has(trace.id))
        : [],
    [activeDataset, selectedSet],
  );
  const primaryTraces = useMemo(
    () => selectedTraces.filter((t) => t.pane === "primary"),
    [selectedTraces],
  );
  const phaseTraces = useMemo(
    () => selectedTraces.filter((t) => t.pane === "phase"),
    [selectedTraces],
  );

  const zoomBy = useCallback(
    (factor: number, centerX?: number) => {
      const c =
        centerX ??
        (activeLogX && xDomain.min > 0 && xDomain.max > xDomain.min
          ? 10 ** ((Math.log10(xDomain.min) + Math.log10(xDomain.max)) / 2)
          : (xDomain.min + xDomain.max) / 2);
      if (activeLogX && xDomain.min > 0 && xDomain.max > xDomain.min && c > 0) {
        const lc = Math.log10(c);
        const lo = Math.log10(xDomain.min);
        const hi = Math.log10(xDomain.max);
        const nextLo = Math.max(
          Math.log10(fullXDomain.min),
          lc - (lc - lo) * factor,
        );
        const nextHi = Math.min(
          Math.log10(fullXDomain.max),
          lc + (hi - lc) * factor,
        );
        if (nextHi - nextLo > 1e-6) {
          setXDomainOverride({ min: 10 ** nextLo, max: 10 ** nextHi });
        }
        return;
      }
      const nextMin = Math.max(fullXDomain.min, c - (c - xDomain.min) * factor);
      const nextMax = Math.min(fullXDomain.max, c + (xDomain.max - c) * factor);
      if (nextMax - nextMin > 1e-18) {
        setXDomainOverride({ min: nextMin, max: nextMax });
      }
    },
    [activeLogX, fullXDomain, xDomain],
  );

  if (!activeDataset) {
    return (
      <div className="simulation-waveform-empty" role="status">
        {emptyMessage}
      </div>
    );
  }

  const showPhasePane = activeDataset.hasPhasePane && phaseTraces.length > 0;
  const canLogY =
    !showPhasePane &&
    primaryTraces.length > 0 &&
    primaryTraces.every(
      (t) =>
        t.unit !== "dB" && t.values.some((v) => Number.isFinite(v) && v > 0),
    );
  const activeLogY = logY && canLogY;

  const toggleTrace = (traceId: string) => {
    setSelectedIds((prev) =>
      prev.includes(traceId)
        ? prev.filter((id) => id !== traceId)
        : [...prev, traceId],
    );
  };

  const between = (trace: WaveformTrace) =>
    computeCursorDelta(
      effectiveCursorA,
      effectiveCursorB,
      interpolateAtX(
        activeDataset.xValues,
        trace.values,
        effectiveCursorA,
        activeLogX,
      ),
      interpolateAtX(
        activeDataset.xValues,
        trace.values,
        effectiveCursorB,
        activeLogX,
      ),
      activeDataset.xUnit,
    );
  const slopeOf = (
    trace: WaveformTrace,
    delta: ReturnType<typeof between>,
  ): string | null => {
    if (delta.dy === null) return null;
    if (activeLogX && trace.unit === "dB" && delta.xA > 0 && delta.xB > 0) {
      const decades = Math.log10(delta.xB / delta.xA);
      if (decades !== 0) return formatSiValue(delta.dy / decades, "dB/dec", 3);
    }
    if (delta.slope === null) return null;
    return formatSiValue(
      delta.slope,
      trace.unit && activeDataset.xUnit
        ? `${trace.unit}/${activeDataset.xUnit}`
        : null,
      3,
    );
  };
  // One reading for each ticked trace; a magnitude carries its own phase.
  const readings = (primaryTraces.length ? primaryTraces : selectedTraces).map(
    (trace) => {
      const phaseTrace =
        showPhasePane && trace.pane === "primary"
          ? phaseTraces.find((t) => t.vectorName === trace.vectorName)
          : undefined;
      const delta = between(trace);
      return {
        trace,
        delta,
        phase: phaseTrace && between(phaseTrace),
        slope: slopeOf(trace, delta),
      };
    },
  );
  const lead = readings[0]?.delta;

  return (
    <section
      className="simulation-waveform-viewer"
      aria-label="Interactive waveform viewer"
    >
      <header className="simulation-waveform-toolbar">
        {datasets.length > 1 ? (
          <select
            aria-label="Waveform analysis"
            value={activeDataset.id}
            onChange={(event) => setDatasetId(event.target.value)}
          >
            {datasets.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {ds.title}
              </option>
            ))}
          </select>
        ) : (
          <strong>{activeDataset.title}</strong>
        )}
        <button
          type="button"
          aria-pressed={activeLogX}
          disabled={!canLogX}
          onClick={() => {
            setLogX((prev) => !prev);
            setXDomainOverride(null);
          }}
        >
          Log X
        </button>
        <button
          type="button"
          aria-pressed={activeLogY}
          disabled={!canLogY}
          onClick={() => setLogY((prev) => !prev)}
        >
          Log Y
        </button>
        <button
          type="button"
          aria-pressed={cursorsEnabled}
          onClick={() => setCursorsEnabled((prev) => !prev)}
        >
          Cursors A/B
        </button>
        <span className="simulation-waveform-toolbar-spacer" />
        <button type="button" aria-label="Zoom in" onClick={() => zoomBy(0.6)}>
          Zoom +
        </button>
        <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1.5)}>
          Zoom −
        </button>
        <button
          type="button"
          aria-label="Reset zoom"
          disabled={xDomainOverride === null}
          onClick={() => setXDomainOverride(null)}
        >
          Reset
        </button>
      </header>

      <aside
        className="simulation-waveform-sidebar"
        aria-label="Waveform signal picker"
      >
        <div className="simulation-waveform-search">
          <input
            type="search"
            aria-label="Filter signals"
            placeholder="Filter V(node), I(...)…"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          <button
            type="button"
            onClick={() =>
              setSelectedIds(activeDataset.traces.map((t) => t.id))
            }
          >
            All
          </button>
          <button type="button" onClick={() => setSelectedIds([])}>
            None
          </button>
        </div>
        <div className="simulation-waveform-groups">
          {groupedSignals.map((bucket) => (
            <div key={bucket.group} className="simulation-waveform-group">
              <h4>{bucket.label}</h4>
              {bucket.traces.map((trace) => (
                <label key={trace.id} className="simulation-waveform-signal">
                  <input
                    type="checkbox"
                    checked={selectedSet.has(trace.id)}
                    onChange={() => toggleTrace(trace.id)}
                  />
                  <span
                    className="simulation-waveform-swatch"
                    style={{ background: trace.color }}
                    aria-hidden="true"
                  />
                  <span
                    className="simulation-waveform-signal-name"
                    title={trace.label}
                  >
                    {trace.label}
                  </span>
                </label>
              ))}
            </div>
          ))}
          {groupedSignals.length === 0 ? (
            <p className="simulation-waveform-empty">No matching signals.</p>
          ) : null}
        </div>
      </aside>

      <div ref={stageRef} className="simulation-waveform-stage">
        {selectedTraces.length === 0 ? (
          <div className="simulation-waveform-empty">
            Select one or more signals from the left to plot.
          </div>
        ) : (
          <>
            {primaryTraces.length > 0 ? (
              <WaveformPlotPane
                clipPrefix={`clip-${reactUid}`}
                pane="primary"
                dataset={activeDataset}
                traces={primaryTraces}
                xDomain={xDomain}
                fullXDomain={fullXDomain}
                activeLogX={activeLogX}
                paneLogY={activeLogY}
                plotWidth={plotWidth}
                height={showPhasePane ? SPLIT_PLOT_HEIGHT : SINGLE_PLOT_HEIGHT}
                yLabel={
                  activeDataset.analysis === "ac" ? "Magnitude (dB)" : "Signal"
                }
                cursorsEnabled={cursorsEnabled}
                cursorA={effectiveCursorA}
                cursorB={effectiveCursorB}
                dragState={dragState}
                setDragState={setDragState}
                setCursorA={setCursorA}
                setCursorB={setCursorB}
                setXDomainOverride={setXDomainOverride}
                onWheelZoom={zoomBy}
              />
            ) : null}
            {showPhasePane ? (
              <WaveformPlotPane
                clipPrefix={`clip-${reactUid}`}
                pane="phase"
                dataset={activeDataset}
                traces={phaseTraces}
                xDomain={xDomain}
                fullXDomain={fullXDomain}
                activeLogX={activeLogX}
                paneLogY={false}
                plotWidth={plotWidth}
                height={SPLIT_PLOT_HEIGHT}
                yLabel="Phase (°)"
                cursorsEnabled={cursorsEnabled}
                cursorA={effectiveCursorA}
                cursorB={effectiveCursorB}
                dragState={dragState}
                setDragState={setDragState}
                setCursorA={setCursorA}
                setCursorB={setCursorB}
                setXDomainOverride={setXDomainOverride}
                onWheelZoom={zoomBy}
              />
            ) : null}
          </>
        )}
      </div>

      {cursorsEnabled && lead ? (
        <footer
          className="simulation-waveform-cursors"
          data-testid="waveform-cursor-readout"
          aria-label="Waveform cursor readout"
        >
          <div className="simulation-waveform-cursor-row">
            <span className="simulation-waveform-cursor-chip">
              <span className="simulation-waveform-cursor-tag is-a">A</span>
              {formatSiValue(lead.xA, activeDataset.xUnit, 3)}
            </span>
            <span className="simulation-waveform-cursor-chip">
              <span className="simulation-waveform-cursor-tag is-b">B</span>
              {formatSiValue(lead.xB, activeDataset.xUnit, 3)}
            </span>
            <span className="simulation-waveform-cursor-chip">
              <strong>ΔX</strong>{" "}
              {formatSiValue(lead.dx, activeDataset.xUnit, 3)}
            </span>
            {lead.frequencyHz !== null ? (
              <span className="simulation-waveform-cursor-chip">
                <strong>1/|ΔX|</strong>{" "}
                {formatSiValue(lead.frequencyHz, "Hz", 3)}
              </span>
            ) : null}
          </div>
          {readings.map(({ trace, delta, phase, slope }) => (
            <div key={trace.id} className="simulation-waveform-cursor-row">
              <span className="simulation-waveform-cursor-chip">
                <strong style={{ color: trace.color }}>{trace.label}</strong>
              </span>
              {(["yA", "yB"] as const).map((at) => (
                <span key={at} className="simulation-waveform-cursor-chip">
                  <span
                    className={`simulation-waveform-cursor-tag ${at === "yA" ? "is-a" : "is-b"}`}
                  >
                    {at === "yA" ? "A" : "B"}
                  </span>
                  {delta[at] === null
                    ? "—"
                    : formatSiValue(delta[at], trace.unit, 3)}
                  {phase && phase[at] !== null
                    ? ` (${formatSiValue(phase[at], "°", 2)})`
                    : ""}
                </span>
              ))}
              {delta.dy !== null ? (
                <span className="simulation-waveform-cursor-chip">
                  <strong>ΔY</strong> {formatSiValue(delta.dy, trace.unit, 3)}
                </span>
              ) : null}
              {phase && phase.dy !== null ? (
                <span className="simulation-waveform-cursor-chip">
                  <strong>Δφ</strong> {formatSiValue(phase.dy, "°", 2)}
                </span>
              ) : null}
              {slope ? (
                <span className="simulation-waveform-cursor-chip">
                  <strong>Slope</strong> {slope}
                </span>
              ) : null}
            </div>
          ))}
        </footer>
      ) : null}
    </section>
  );
}
