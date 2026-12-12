import "./agent-band.css";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import circuitInk from "./agent-circuit-ink.json";
import {
  exchangeDays,
  exchangeMoment,
  type RibbonGlint,
} from "./agent-ribbon-exchange";
import {
  RIBBON_LINES,
  lineDays,
  lineUnit,
  pickLabel,
  placeCircuit,
  ribbonEngraving,
  ribbonLayout,
  ribbonPaths,
  ribbonSpans,
  type CircuitInk,
  type FlowText,
  type RibbonDay,
  type RibbonPick,
  type RibbonSheaf,
  type RibbonSpan,
  type RibbonSpans,
} from "./agent-ribbon-geometry";
import {
  formatBytes,
  formatTokenFigure,
  formatTokens,
  type AgentDay,
  type AgentSummary,
} from "./agent-summary";
import { SectionHead } from "./section-head";
import { dayCount, utcDayLabel, windowLabel } from "./utc-days";

/** The tokenizer the MCP adapter counts tool text with (#2795). */
const TOKENIZER = "o200k_base";
/** The first MCP release that names its tool calls (#2795). */
const TOOL_CALLS_SINCE_MCP = "0.17.138";

const fmt = new Intl.NumberFormat("en");
const formatCount = (value: number) => fmt.format(value);

const INTRO_MS = 1200;

/**
 * The band's one moment: 0 → 1, eased out, once the figures arrive; 1 at
 * once when the reader asks for reduced motion.
 */
function useIntro(ready: boolean): number {
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    if (!ready) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setProgress(1);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / INTRO_MS);
      setProgress(1 - (1 - t) ** 3);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // A background tab runs no frames; the figures still land.
    const settle = window.setTimeout(() => setProgress(1), INTRO_MS + 100);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
    };
  }, [ready]);
  return progress;
}

/** One figure of the band, with its value on each listed day. */
type BandFigure = {
  key: string;
  label: string;
  total: number;
  days: number[];
  /** The first listed day it was counted; earlier days are not zeros. */
  from?: number;
  format: (value: number) => string;
};

/** Em widths of a Google Sans Code digit and of a kerned separator. */
const DIGIT_EM = 0.56;
const SEPARATOR_EM = 0.22;

/** How wide a display figure sets, in ems, so CSS can size it to the band. */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += /[,.]/.test(char) ? SEPARATOR_EM : DIGIT_EM;
  return width;
}

/**
 * A figure set large. A monospace comma takes a whole digit's width, which
 * opens holes at display size, so the separators are kerned in.
 */
function DisplayFigure({
  text,
  style,
}: {
  text: string;
  style: CSSProperties;
}) {
  return (
    <p className="agent-band-figure" style={style}>
      {text.split(/([,.])/).map((part, index) =>
        part === "," || part === "." ? (
          <span key={index} className="agent-band-separator">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </p>
  );
}

/**
 * What agents did through the site, as Analytics' opening (#2749): the
 * tokens since the first day lead, over the figure of the listed days, and
 * four figures since the first day follow. Pointing at or tapping a node or
 * a line of the figure reads its days in the figure and the figures under
 * it; the lead figure keeps the total.
 */
export function AgentBand({ agent }: { agent: AgentSummary | undefined }) {
  // The figure's pick; the same days keep the same object, so the figure is
  // not redrawn for a pick it already shows.
  const [pick, setPick] = useState<RibbonPick | null>(null);
  const choosePick = useCallback(
    (next: RibbonPick | null) =>
      setPick((current) =>
        current?.first === next?.first && current?.last === next?.last
          ? current
          : next,
      ),
    [],
  );
  const intro = useIntro(agent !== undefined);
  const days = agent?.days ?? [];
  const traffic = agent?.traffic?.all;
  const daily = (of: (entry: AgentDay) => number) => days.map(of);
  const tokens =
    traffic && traffic.toolCalls > 0
      ? { in: traffic.toolTextInputTokens, out: traffic.toolTextOutputTokens }
      : null;
  // Tool calls, and the tokens of their text, count from the first day an
  // MCP adapter named one.
  const toolsFrom = Math.max(
    0,
    days.findIndex((entry) => (entry.traffic?.toolCalls ?? 0) > 0),
  );
  const edits: BandFigure = {
    key: "edits",
    label: "Drawing edits",
    total: agent?.all.edits ?? 0,
    days: daily((entry) => entry.all),
    format: formatCount,
  };
  // Tokens lead once an MCP adapter reports them; before that, edits do.
  const hero = tokens
    ? {
        label: "tokens exchanged with Canvas tools",
        total: tokens.in + tokens.out,
        format: (value: number) =>
          formatTokenFigure(value, tokens.in + tokens.out),
      }
    : { ...edits, label: "drawing edits by agents" };
  const figures: BandFigure[] = [
    ...(traffic
      ? [
          {
            key: "requests",
            label: "API requests",
            total: traffic.requests,
            days: daily((entry) => entry.traffic?.requests ?? 0),
            format: formatCount,
          },
        ]
      : []),
    ...(tokens ? [edits] : []),
    ...(traffic && tokens
      ? [
          {
            key: "tools",
            label: "MCP tool calls",
            total: traffic.toolCalls,
            days: daily((entry) => entry.traffic?.toolCalls ?? 0),
            from: toolsFrom,
            format: formatCount,
          },
        ]
      : []),
    ...(traffic
      ? [
          {
            key: "bytes",
            label: "Traffic",
            total: traffic.requestBytes + traffic.responseBytes,
            days: daily(
              (entry) =>
                (entry.traffic?.requestBytes ?? 0) +
                (entry.traffic?.responseBytes ?? 0),
            ),
            format: formatBytes,
          },
        ]
      : []),
  ];
  // A figure counts every day since the first, or the picked days.
  const shown = (figure: BandFigure) => {
    if (!agent) return "—";
    if (pick === null) return figure.format(Math.round(figure.total * intro));
    const from = figure.from ?? 0;
    if (pick.last < from) return "—";
    let sum = 0;
    for (let at = Math.max(from, pick.first); at <= pick.last; at += 1)
      sum += figure.days[at] ?? 0;
    return figure.format(sum);
  };
  const collected = agent ? dayCount(agent.since, agent.to) : 0;
  const when = agent
    ? `${windowLabel(agent.since, agent.to)} · UTC · ${collected === 1 ? "1 day" : `${collected} days`}`
    : " ";
  // Every day since the first, in the seven nodes of the network's last
  // layer.
  const ribbon = useMemo(
    () => ribbonSpans(agent?.days ?? [], toolsFrom, agent?.since, agent?.to),
    [agent, toolsFrom],
  );
  // Sized for the final count, so the count-up never resizes it.
  const heroStyle = {
    "--em": Math.max(3.5, displayWidth(hero.format(hero.total))),
  } as CSSProperties;
  const dates = days.map((entry) => entry.date);
  return (
    <section
      className="agent-band"
      id="agent-edits"
      aria-labelledby="analytics-agent-h"
      data-testid="analytics-agent-band"
    >
      <div
        className="agent-figure"
        data-day={pick ? `${dates[pick.first]}/${dates[pick.last]}` : undefined}
        // A tap picks until the next tap; a pointer reads while it rests.
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") choosePick(null);
        }}
      >
        <SectionHead
          title="Agents"
          id="analytics-agent-h"
          meta={<p className="agent-band-when">{when}</p>}
        />
        <div className="agent-figure-main">
          <div className="agent-figure-hero">
            <DisplayFigure
              text={agent ? hero.format(Math.round(hero.total * intro)) : "—"}
              style={heroStyle}
            />
            <p className="agent-band-label">{hero.label}</p>
            {tokens && (
              <p className="analytics-note">
                {formatTokens(tokens.in)} in · {formatTokens(tokens.out)} out
              </p>
            )}
          </div>
          {agent && tokens && (
            <AgentRibbon
              figure={ribbon}
              today={agent.to}
              pick={pick}
              onPick={choosePick}
              progress={intro}
            />
          )}
          {figures.length > 0 && (
            <dl className="analytics-metrics agent-figure-metrics">
              {figures.map((figure) => (
                <div key={figure.key}>
                  <dt>{figure.label}</dt>
                  <dd>{shown(figure)}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>
      {agent && (
        <p className="analytics-note agent-band-foot">
          Every agent session, except browsers that opt out · local-folder
          agents never reach the site
          {tokens &&
            ` · tokens are tool text from MCP ${TOOL_CALLS_SINCE_MCP} on, counted with ${TOKENIZER}`}
        </p>
      )}
    </section>
  );
}

/** Below this width the figure stands upright, the network on top. */
const UPRIGHT_BELOW = 600;
/** Canvas's drawing of the figure's circuit (`agent-circuit-ink.test.ts`). */
const CIRCUIT: CircuitInk = circuitInk;
const STEP_NAMES: Record<number, { legend: string; node: string }> = {
  1: { legend: "a node a day", node: "a day" },
  2: { legend: "a node every two days", node: "two days" },
  7: { legend: "a node a week", node: "a week" },
  14: { legend: "a node every two weeks", node: "two weeks" },
};

/**
 * The figure's clock, in ms of motion: it runs at up to 30 frames a second
 * while `running` and the figure is on screen, takes up again where it
 * stopped, and stays at 0 for readers who ask for reduced motion.
 */
function useMotionClock(
  frame: { current: Element | null },
  running: boolean,
): number {
  const [clock, setClock] = useState(0);
  const held = useRef(0);
  useEffect(() => {
    if (
      !running ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    let id = 0;
    let previous: number | null = null;
    let shown = 0;
    let elapsed = held.current;
    const tick = (now: number) => {
      id = requestAnimationFrame(tick);
      // A hidden tab runs no frames; take up again where it stopped.
      if (previous !== null) elapsed += Math.min(100, now - previous);
      previous = now;
      held.current = elapsed;
      if (now - shown < 1000 / 30 - 2) return;
      shown = now;
      setClock(elapsed);
    };
    const play = () => {
      if (id) return;
      previous = null;
      id = requestAnimationFrame(tick);
    };
    const pause = () => {
      cancelAnimationFrame(id);
      id = 0;
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) play();
      else pause();
    });
    if (frame.current) observer.observe(frame.current);
    play();
    return () => {
      pause();
      observer.disconnect();
    };
  }, [frame, running]);
  return clock;
}

/** Short highlights along the lines, each fading in from its tail. */
function RibbonGlints({ glints, id }: { glints: RibbonGlint[]; id: string }) {
  return (
    <g className="ribbon-glints">
      <defs>
        {glints.map((glint) => (
          <linearGradient
            key={glint.key}
            id={`${id}-${glint.key}`}
            gradientUnits="userSpaceOnUse"
            x1={glint.tail[0]}
            y1={glint.tail[1]}
            x2={glint.head[0]}
            y2={glint.head[1]}
          >
            <stop
              offset="0"
              className={`ribbon-glint-stop--${glint.flow}`}
              stopOpacity={0}
            />
            <stop offset="1" className={`ribbon-glint-stop--${glint.flow}`} />
          </linearGradient>
        ))}
      </defs>
      {glints.map((glint) => (
        <path
          key={glint.key}
          className={`ribbon-glint ribbon-glint--${glint.flow}`}
          stroke={`url(#${id}-${glint.key})`}
          opacity={glint.opacity}
          d={glint.d}
        />
      ))}
    </g>
  );
}

/** A reading led by a short stroke of its lines, as their legend. */
function RibbonReading({
  text,
  flow,
  label,
}: {
  text: FlowText;
  flow: "in" | "out";
  label: string;
}) {
  const end = text.anchor === "end";
  return (
    <g>
      <line
        className={`ribbon-line ribbon-line--${flow} ribbon-swatch`}
        x1={end ? text.x - 14 : text.x}
        x2={end ? text.x : text.x + 14}
        y1={text.y - 4}
        y2={text.y - 4}
      />
      <text
        className="ribbon-reading"
        x={end ? text.x - 20 : text.x + 20}
        y={text.y}
        textAnchor={end ? "end" : "start"}
      >
        {label}
      </text>
    </g>
  );
}

/**
 * The exchange as one ribbon of lines: they leave the agent's network, turn
 * half over through MCP and run on across a circuit Canvas drew, engraving
 * it. Each line is the same round number of tokens, in or out, and carries
 * one day; each node of the network's last layer is a stretch of days
 * (`ribbonSpans`), letting go their lines in date order. Over the still the
 * exchange plays a node at a time (`EXCHANGE`). Pointing at a node, or
 * tapping it, holds the exchange, lights its lines and reads its days out;
 * pointing at a line, or tapping it, does so for its day.
 */
function AgentRibbon({
  figure,
  today,
  pick,
  onPick,
  progress,
}: {
  figure: RibbonSpans;
  today: string;
  pick: RibbonPick | null;
  onPick: (pick: RibbonPick | null) => void;
  progress: number;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const art = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    // A background tab delivers no ResizeObserver callbacks until it is
    // shown, so the first size is measured here.
    const measure = () =>
      setWidth(Math.round(node.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const { spans, step, rolled } = figure;
  const totalIn = spans.reduce((sum, span) => sum + span.tokensIn, 0);
  const totalOut = spans.reduce((sum, span) => sum + span.tokensOut, 0);
  const unit = lineUnit(totalIn + totalOut, RIBBON_LINES);
  const sheaves = useMemo(
    () =>
      spans.map((span): RibbonSheaf => ({
        in: Math.round(span.tokensIn / unit),
        out: Math.round(span.tokensOut / unit),
      })),
    [spans, unit],
  );
  const owners = useMemo(() => lineDays(spans, sheaves), [spans, sheaves]);
  // The picked days, and the node that holds them.
  const pickedDays = useMemo(
    () =>
      pick === null
        ? []
        : spans.flatMap((span) =>
            span.days.filter(
              (entry) => entry.day >= pick.first && entry.day <= pick.last,
            ),
          ),
    [spans, pick],
  );
  const held = spans.findIndex((span) =>
    span.days.some((entry) => entry.day === pickedDays[0]?.day),
  );
  const activeSlot = held < 0 ? null : held;
  const upright = width < UPRIGHT_BELOW;
  const layout = useMemo(
    () => ribbonLayout(upright, sheaves),
    [upright, sheaves],
  );
  const circuit = useMemo(
    () => placeCircuit(CIRCUIT, layout.drawing),
    [layout.drawing],
  );
  const engraving = useMemo(
    () => ribbonEngraving(layout, circuit),
    [layout, circuit],
  );
  // The exchange plays once the figure has come in, and holds while days
  // are picked.
  const exchanging =
    progress >= 1 &&
    pick === null &&
    sheaves.some((sheaf) => sheaf.in + sheaf.out > 0);
  const clock = useMotionClock(frame, exchanging);
  // Picked days light their own lines; with none picked all are lit.
  const lit = useMemo(
    () =>
      layout.lines.map((_, index) => {
        const day = owners[index] ?? -1;
        return pick === null || (day >= pick.first && day <= pick.last);
      }),
    [layout, owners, pick],
  );
  const glintId = useId().replace(/[^\w-]/g, "");
  const paths = useMemo(
    () => ribbonPaths({ layout, engraving, lit, progress }),
    [layout, engraving, lit, progress],
  );
  // The exchange is drawn over the still, which it leaves as it is.
  const exchange = useMemo(
    () => exchangeDays(layout, engraving),
    [layout, engraving],
  );
  const moment =
    exchanging && clock > 0 ? exchangeMoment(exchange, clock, upright) : null;
  // What stays put while the exchange plays is made once, so each frame
  // makes only what moves.
  const network = layout.neurons;
  const neuronRadius = layout.neuron;
  const synapses = useMemo(
    () =>
      network
        .slice(1)
        .flatMap((layer, index) =>
          layer.flatMap((to, row) =>
            (network[index] ?? []).map((from, column) => (
              <line
                key={`${index}-${row}-${column}`}
                className="ribbon-synapse"
                x1={from[0]}
                y1={from[1]}
                x2={to[0]}
                y2={to[1]}
              />
            )),
          ),
        ),
    [network],
  );
  const neurons = useMemo(
    () =>
      network
        .slice(0, -1)
        .map((layer, index) =>
          layer.map(([x, y], row) => (
            <circle
              key={`${index}-${row}`}
              className="ribbon-neuron"
              cx={x}
              cy={y}
              r={neuronRadius}
            />
          )),
        ),
    [network, neuronRadius],
  );
  const ribbon = useMemo(
    () =>
      paths.map((path) => (
        <path
          key={path.key}
          className={path.className}
          {...(path.filled
            ? { fillOpacity: path.opacity }
            : { strokeOpacity: path.opacity })}
          d={path.d}
        />
      )),
    [paths],
  );
  // A pick lands at once from a node, a tap or a key; a pointer moving
  // along the lines settles on a day once it rests, so the figure is not
  // redrawn for every line it crosses.
  const resting = useRef<{ day: number | null; timer: number }>({
    day: null,
    timer: 0,
  });
  useEffect(() => () => window.clearTimeout(resting.current.timer), []);
  const choose = (next: RibbonPick | null) => {
    window.clearTimeout(resting.current.timer);
    resting.current.day = next && next.first === next.last ? next.first : null;
    if (next?.first === pick?.first && next?.last === pick?.last) return;
    onPick(next);
  };
  const restOn = (day: number | null) => {
    if (day === resting.current.day) return;
    resting.current.day = day;
    window.clearTimeout(resting.current.timer);
    resting.current.timer = window.setTimeout(
      () => onPick(day === null ? null : { first: day, last: day }),
      90,
    );
  };
  // The line nearest a point on screen, along the ribbon and on across the
  // drawing, or none more than a few units away.
  const lineAt = (clientX: number, clientY: number): number | null => {
    const matrix = art.current?.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(clientX, clientY).matrixTransform(
      matrix.inverse(),
    );
    const [u, v] = upright ? [point.y, point.x] : [point.x, point.y];
    let nearest: number | null = null;
    let gap = 4;
    layout.lines.forEach((line, index) => {
      const first = line.points[0]!;
      const last = line.points.at(-1)!;
      const [u0, u1] = upright ? [first[1], last[1]] : [first[0], last[0]];
      const at = Math.round(
        ((u - u0) / (u1 - u0 || 1)) * (line.points.length - 1),
      );
      const [x, y] =
        line.points[Math.min(line.points.length - 1, Math.max(0, at))]!;
      const off = Math.abs((upright ? x : y) - v);
      if (off < gap) {
        gap = off;
        nearest = index;
      }
    });
    return nearest;
  };
  const dayAt = (clientX: number, clientY: number) => {
    const index = lineAt(clientX, clientY);
    const day = index === null ? -1 : (owners[index] ?? -1);
    return day < 0 ? null : day;
  };
  // The last layer: a node whose days were not counted is drawn open, one
  // whose days are still to come faint.
  const spanNodes = network.at(-1) ?? [];
  const nodes = spanNodes.map(([x, y], slot) => {
    const span = spans[slot];
    const state =
      !span || span.days.length === 0
        ? " is-pending"
        : span.counted
          ? ""
          : " is-uncounted";
    return (
      <circle
        key={slot}
        className={`ribbon-neuron ribbon-day${state}${slot === activeSlot ? " is-active" : ""}`}
        cx={x}
        cy={y}
        r={neuronRadius}
      />
    );
  });
  // Over them, wider than the nodes, what a pointer, a tap or a key picks.
  const hits = spanNodes.map(([x, y], slot) => {
    const span = spans[slot];
    const first = span?.days[0];
    const last = span?.days.at(-1);
    if (!span || !first || !last) return null;
    const range = { first: first.day, last: last.day };
    const name = pickLabel(span.days, today);
    return (
      <circle
        key={slot}
        className="ribbon-day-hit"
        cx={x}
        cy={y}
        r={12}
        tabIndex={0}
        role="button"
        aria-label={
          span.counted
            ? `${name}: ${formatTokens(span.tokensIn)} tokens in, ${formatTokens(span.tokensOut)} out`
            : `${name}: tokens not counted`
        }
        aria-pressed={slot === activeSlot}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") choose(range);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") choose(null);
        }}
        onClick={(event) => {
          event.stopPropagation();
          choose(range);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            choose(range);
          }
        }}
        onFocus={() => choose(range)}
        onBlur={() => choose(null)}
      />
    );
  });
  // The readings give the picked days, or every day the figure holds.
  const picked = pickedDays.length > 0;
  const pickedCounted = pickedDays.some((entry) => entry.counted);
  const reading = (tokens: number) =>
    picked && !pickedCounted ? "—" : formatTokens(tokens);
  const sum = (of: (entry: RibbonDay) => number) =>
    pickedDays.reduce((total, entry) => total + of(entry), 0);
  const inLabel = reading(picked ? sum((entry) => entry.tokensIn) : totalIn);
  const outLabel = reading(picked ? sum((entry) => entry.tokensOut) : totalOut);
  const dateLabel = picked ? pickLabel(pickedDays, today) : null;
  const unitLabel = formatTokens(unit).replace(/\.0(?=[KMB])/, "");
  const rangeLabel =
    spans.length > 0 ? windowLabel(spans[0]!.from, spans.at(-1)!.to) : "";
  const names = STEP_NAMES[step] ?? STEP_NAMES[14]!;
  // The exchange names the node it plays, as far as today.
  const spanName = (span: RibbonSpan | undefined) =>
    span ? windowLabel(span.from, span.to > today ? today : span.to) : "";
  const place = (text: FlowText) => ({
    x: text.x,
    y: text.y,
    textAnchor: text.anchor,
  });
  return (
    <div
      className="agent-figure-art"
      ref={frame}
      // A tap off the nodes and lines puts every day back.
      onClick={() => choose(null)}
    >
      {width > 0 && (
        <svg
          ref={art}
          className={upright ? "is-upright" : undefined}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="group"
          aria-label={`Agents sent ${formatTokens(totalIn)} tokens to Canvas tools through MCP and got ${formatTokens(totalOut)} back${rolled && spans[0] ? ` since ${utcDayLabel(spans[0].from)}` : ""}. Each node of the network's last layer stands for ${names.node} and lets go their lines in date order, each line ${unitLabel} tokens of one day, and together they engrave a circuit Canvas drew.`}
        >
          {synapses}
          {ribbon}
          {moment && (
            <g className="ribbon-exchange">
              <defs>
                <clipPath id={`${glintId}-sweep`}>
                  {upright ? (
                    <rect
                      width={layout.width}
                      height={Math.min(moment.sweep, layout.height)}
                    />
                  ) : (
                    <rect
                      width={Math.min(moment.sweep, layout.width)}
                      height={layout.height}
                    />
                  )}
                </clipPath>
              </defs>
              {moment.lit > 0 && moment.sweep > 0 && (
                <path
                  className="ribbon-mark--in ribbon-mark--lit"
                  opacity={0.8 * moment.lit}
                  clipPath={`url(#${glintId}-sweep)`}
                  d={moment.day.marks.in}
                />
              )}
              {moment.answer > 0 && (
                <path
                  className="ribbon-mark--out ribbon-mark--answer"
                  opacity={0.55 * moment.answer}
                  d={moment.day.marks.out}
                />
              )}
              <RibbonGlints glints={moment.glints} id={glintId} />
            </g>
          )}
          {neurons}
          {nodes}
          {moment && moment.ring > 0 && (
            <g opacity={moment.ring}>
              <circle
                className="ribbon-day-ring"
                cx={moment.day.node[0]}
                cy={moment.day.node[1]}
                r={neuronRadius}
              />
              {upright ? (
                <text
                  className="ribbon-reading ribbon-day-date"
                  {...place({
                    x: moment.day.node[0],
                    y: moment.day.node[1] - neuronRadius - 6,
                    anchor: "middle",
                  })}
                >
                  {spanName(spans[moment.day.slot])}
                </text>
              ) : (
                // Wide, the date sits between this layer and the one before:
                // a span's stacks on two lines there, so it clears that layer.
                <text
                  className="ribbon-reading ribbon-day-date"
                  {...place({
                    x: moment.day.node[0] - neuronRadius - 6,
                    y: moment.day.node[1] + 3.5,
                    anchor: "end",
                  })}
                >
                  {spanName(spans[moment.day.slot])
                    .split(/ (?=– )/)
                    .map((line, index, lines) => (
                      <tspan
                        key={index}
                        x={moment.day.node[0] - neuronRadius - 6}
                        dy={lines.length === 1 ? 0 : index === 0 ? -6.5 : 13}
                      >
                        {line}
                      </tspan>
                    ))}
                </text>
              )}
            </g>
          )}
          <text className="ribbon-caption" {...place(layout.agentsText)}>
            Agents
          </text>
          <text className="ribbon-bus-name" {...place(layout.busText)}>
            MCP
          </text>
          <RibbonReading
            text={layout.inText}
            flow="in"
            label={upright ? `${inLabel} in ↓` : `→ ${inLabel} in`}
          />
          <RibbonReading
            text={layout.outText}
            flow="out"
            label={`${upright ? "↑" : "←"} ${outLabel} out`}
          />
          {dateLabel && (
            <text
              className="ribbon-reading ribbon-reading--date"
              {...place(layout.dateText)}
            >
              {pickedCounted ? dateLabel : `${dateLabel}, not counted`}
            </text>
          )}
          <text
            className="ribbon-caption"
            x={circuit.box.x + circuit.box.w}
            y={circuit.box.y + circuit.box.h + 16}
            textAnchor="end"
          >
            Canvas
          </text>
          {/* Past the nodes, a pointer or a tap reads the day of the line
              nearest it. */}
          <rect
            className="ribbon-line-hit"
            {...(upright
              ? {
                  x: 0,
                  y: spanNodes[0]?.[1] ?? 0,
                  width: layout.width,
                  height: layout.height,
                }
              : {
                  x: spanNodes[0]?.[0] ?? 0,
                  y: 0,
                  width: layout.width,
                  height: layout.height,
                })}
            onPointerMove={(event) => {
              if (event.pointerType !== "touch")
                restOn(dayAt(event.clientX, event.clientY));
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== "touch") restOn(null);
            }}
            onClick={(event) => {
              event.stopPropagation();
              const day = dayAt(event.clientX, event.clientY);
              choose(day === null ? null : { first: day, last: day });
            }}
          />
          {hits}
        </svg>
      )}
      <p className="analytics-note agent-figure-legend">
        <span>
          {dateLabel ? `${dateLabel}, UTC` : `${rangeLabel}, ${names.legend}`}
        </span>
        {" · "}
        <span>{`each line is ${unitLabel} tokens`}</span>
      </p>
    </div>
  );
}
