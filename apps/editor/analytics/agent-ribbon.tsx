import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import circuitInk from "./agent-circuit-ink.json";
import {
  exchangeDays,
  exchangeMoment,
  type ExchangeDay,
  type RibbonGlint,
} from "./agent-ribbon-exchange";
import {
  RIBBON_LINES,
  lineDays,
  lineUnit,
  pickLabel,
  placeCircuit,
  ribbonCaptions,
  ribbonEngraving,
  ribbonLayout,
  ribbonPaths,
  type CircuitInk,
  type EngravedLine,
  type FlowPoint,
  type FlowText,
  type RibbonDay,
  type RibbonLayout,
  type RibbonPath,
  type RibbonPick,
  type RibbonSheaf,
  type RibbonSpans,
} from "./agent-ribbon-geometry";
import { ribbonTarget } from "./agent-ribbon-pointer";
import { formatTokens } from "./agent-summary";
import { utcDayLabel, windowLabel } from "./utc-days";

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
 * In ms: how long a pointer rests on a line before the figure reads its
 * day; how long a pick stays once the pointer is off the nodes and lines, or
 * out of the figure, so passing between them never flashes every line back;
 * and how long after a pick the exchange takes up again.
 */
const PICK_MS = { rest: 110, off: 280, leave: 180, resume: 700 };

const samePick = (a: RibbonPick | null, b: RibbonPick | null) =>
  a?.first === b?.first && a?.last === b?.last;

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
  const kept = useRef(0);
  useEffect(() => {
    if (
      !running ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    let id = 0;
    let previous: number | null = null;
    let shown = 0;
    let elapsed = kept.current;
    const tick = (now: number) => {
      id = requestAnimationFrame(tick);
      // A hidden tab runs no frames; take up again where it stopped.
      if (previous !== null) elapsed += Math.min(100, now - previous);
      previous = now;
      kept.current = elapsed;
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

/** Every layer's view box: the layout's frame. */
function viewBoxOf({ frame }: RibbonLayout): string {
  return `${frame.x} ${frame.y} ${frame.w} ${frame.h}`;
}

function ribbonElements(paths: readonly RibbonPath[]) {
  return paths.map((path) => (
    <path
      key={path.key}
      className={path.className}
      {...(path.filled
        ? { fillOpacity: path.opacity }
        : { strokeOpacity: path.opacity })}
      d={path.d}
    />
  ));
}

/** The lines of a pick's days, drawn over the still. */
function pickedElements(
  layout: RibbonLayout,
  engraving: readonly EngravedLine[],
  owners: readonly number[],
  progress: number,
  pick: RibbonPick | null,
) {
  if (pick === null) return null;
  const shown = owners.map((day) => day >= pick.first && day <= pick.last);
  return ribbonElements(ribbonPaths({ layout, engraving, progress, shown }));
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

/**
 * A node of the last layer ringed in blue, its days beside it and haloed in
 * the page so the synapses do not cross them: above the node upright; wide,
 * between its layer and the one before, a span's stacked on two lines there
 * so they clear that layer.
 */
function NodeMark({
  node,
  radius,
  upright,
  label,
}: {
  node: FlowPoint;
  radius: number;
  upright: boolean;
  label: string;
}) {
  const [x, y] = node;
  return (
    <>
      <circle className="ribbon-day-ring" cx={x} cy={y} r={radius} />
      {upright ? (
        <text
          className="ribbon-reading ribbon-day-date"
          x={x}
          y={y - radius - 6}
          textAnchor="middle"
        >
          {label}
        </text>
      ) : (
        <text
          className="ribbon-reading ribbon-day-date"
          x={x - radius - 6}
          y={y + 3.5}
          textAnchor="end"
        >
          {label.split(/ (?=– )/).map((line, index, lines) => (
            <tspan
              key={index}
              x={x - radius - 6}
              dy={lines.length === 1 ? 0 : index === 0 ? -6.5 : 13}
            >
              {line}
            </tspan>
          ))}
        </text>
      )}
    </>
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
 * The exchange over the still, a node at a time (`EXCHANGE`), its node
 * ringed and its days beside it. It plays while `playing` and on screen;
 * held, it keeps its moment as it fades out, and takes up again where it
 * stopped.
 */
function RibbonExchange({
  days,
  names,
  layout,
  playing,
}: {
  days: readonly ExchangeDay[];
  /** Each node's days, as far as today. */
  names: readonly string[];
  layout: RibbonLayout;
  playing: boolean;
}) {
  const layer = useRef<SVGSVGElement>(null);
  const clock = useMotionClock(layer, playing);
  const id = useId().replace(/[^\w-]/g, "");
  const moment = clock > 0 ? exchangeMoment(days, clock, layout.upright) : null;
  return (
    <svg
      ref={layer}
      className={`ribbon-layer ribbon-layer--exchange${playing ? "" : " is-held"}`}
      viewBox={viewBoxOf(layout)}
      aria-hidden="true"
    >
      {moment && (
        <g className="ribbon-exchange">
          <defs>
            <clipPath id={`${id}-sweep`}>
              {layout.upright ? (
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
              clipPath={`url(#${id}-sweep)`}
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
          <RibbonGlints glints={moment.glints} id={id} />
          {moment.ring > 0 && (
            <g opacity={moment.ring}>
              <NodeMark
                node={moment.day.node}
                radius={layout.neuron}
                upright={layout.upright}
                label={names[moment.day.slot] ?? ""}
              />
            </g>
          )}
        </g>
      )}
    </svg>
  );
}

/**
 * The exchange as one ribbon of lines: they leave the agent's network, turn
 * half over through MCP and run on across a circuit Canvas drew, engraving
 * it. Each line is the same round number of tokens, in or out, and carries
 * one day; each node of the network's last layer is a stretch of days
 * (`ribbonSpans`), letting go their lines in date order. Over the still the
 * exchange plays a node at a time (`EXCHANGE`). Pointing at a node, or
 * tapping it, holds the exchange, lights its lines over the still and reads
 * its days out; pointing at a line, or tapping it, does so for its day. The
 * figure is drawn in layers, so a pick fades in and out without redrawing
 * the still and the exchange redraws only itself.
 */
export function AgentRibbon({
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
  const holder = spans.findIndex((span) =>
    span.days.some((entry) => entry.day === pickedDays[0]?.day),
  );
  const activeSlot = holder < 0 ? null : holder;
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
  const exchange = useMemo(
    () => exchangeDays(layout, engraving, circuit),
    [layout, engraving, circuit],
  );
  // The exchange names the node it plays, as far as today.
  const names = useMemo(
    () =>
      spans.map((span) =>
        windowLabel(span.from, span.to > today ? today : span.to),
      ),
    [spans, today],
  );

  // The still: every line, at full strength.
  const still = useMemo(
    () => ribbonElements(ribbonPaths({ layout, engraving, progress })),
    [layout, engraving, progress],
  );
  // A pick lights its lines over the still, which dims unless the pick has
  // none. Two layers take turns, so one pick fades into the next.
  const [slots, setSlots] = useState<{
    picks: readonly [RibbonPick | null, RibbonPick | null];
    front: 0 | 1;
  }>({ picks: [null, null], front: 0 });
  if (pick !== null && !samePick(slots.picks[slots.front], pick)) {
    const front = slots.front === 0 ? 1 : 0;
    setSlots({
      front,
      picks: samePick(slots.picks[front], pick)
        ? slots.picks
        : front === 0
          ? [pick, slots.picks[1]]
          : [slots.picks[0], pick],
    });
  }
  const [pickA, pickB] = slots.picks;
  const litA = useMemo(
    () => pickedElements(layout, engraving, owners, progress, pickA),
    [layout, engraving, owners, progress, pickA],
  );
  const litB = useMemo(
    () => pickedElements(layout, engraving, owners, progress, pickB),
    [layout, engraving, owners, progress, pickB],
  );
  const dim =
    pick !== null &&
    owners.some((day) => day >= pick.first && day <= pick.last);

  // The exchange holds while days are picked, and takes up again a moment
  // after the last pick goes.
  const [held, setHeld] = useState(false);
  if (pick !== null && !held) setHeld(true);
  useEffect(() => {
    if (pick !== null || !held) return;
    const timer = window.setTimeout(() => setHeld(false), PICK_MS.resume);
    return () => window.clearTimeout(timer);
  }, [pick, held]);
  const playing =
    progress >= 1 && !held && sheaves.some((sheaf) => sheaf.in + sheaf.out > 0);

  // The picked node's ring and days stay drawn while they fade out.
  const mark =
    activeSlot === null || pickedDays.length === 0
      ? null
      : {
          slot: activeSlot,
          label: windowLabel(pickedDays[0]!.date, pickedDays.at(-1)!.date),
        };
  const [lastMark, setLastMark] = useState(mark);
  if (mark && (mark.slot !== lastMark?.slot || mark.label !== lastMark.label))
    setLastMark(mark);
  const shownMark = mark ?? lastMark;

  // A node's days land at once, a line's once the pointer rests on it, and
  // a pick goes only once the pointer has been off the nodes and lines a
  // moment.
  const pointer = useRef<{
    timer: number;
    next: RibbonPick | null | undefined;
    focus: RibbonPick | null;
    pressed: boolean;
  }>({ timer: 0, next: undefined, focus: null, pressed: false });
  useEffect(() => () => window.clearTimeout(pointer.current.timer), []);
  const pickNow = (next: RibbonPick | null) => {
    const state = pointer.current;
    window.clearTimeout(state.timer);
    state.next = undefined;
    if (!samePick(next, pick)) onPick(next);
  };
  const pickSoon = (next: RibbonPick | null, delay: number) => {
    const state = pointer.current;
    if (samePick(next, pick)) {
      window.clearTimeout(state.timer);
      state.next = undefined;
      return;
    }
    if (state.next !== undefined && samePick(state.next, next)) return;
    window.clearTimeout(state.timer);
    state.next = next;
    state.timer = window.setTimeout(() => {
      state.next = undefined;
      onPick(next);
    }, delay);
  };
  const targetAt = (event: { clientX: number; clientY: number }) => {
    const matrix = art.current?.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(
      matrix.inverse(),
    );
    return ribbonTarget({
      layout,
      spans,
      owners,
      point: [point.x, point.y],
      picked: pick,
    });
  };
  const follow = (event: ReactPointerEvent) => {
    if (event.pointerType === "touch") return;
    const target = targetAt(event);
    if (!target) pickSoon(null, PICK_MS.off);
    else if (target.node) pickNow(target.pick);
    else pickSoon(target.pick, PICK_MS.rest);
  };

  // What stays put is made once.
  const network = useMemo(() => {
    const layers = layout.neurons;
    const radius = layout.neuron;
    const synapses = layers
      .slice(1)
      .flatMap((layer, index) =>
        layer.flatMap((to, row) =>
          (layers[index] ?? []).map((from, column) => (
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
      );
    const neurons = layers
      .slice(0, -1)
      .flatMap((layer, index) =>
        layer.map(([x, y], row) => (
          <circle
            key={`${index}-${row}`}
            className="ribbon-neuron"
            cx={x}
            cy={y}
            r={radius}
          />
        )),
      );
    // The last layer: a node whose days were not counted is drawn open, one
    // whose days are still to come faint.
    const nodes = (layers.at(-1) ?? []).map(([x, y], slot) => {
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
          className={`ribbon-neuron ribbon-day${state}`}
          cx={x}
          cy={y}
          r={radius}
        />
      );
    });
    const place = (text: FlowText) => ({
      x: text.x,
      y: text.y,
      textAnchor: text.anchor,
    });
    const captions = ribbonCaptions(layout, circuit);
    return (
      <>
        {synapses}
        {neurons}
        {nodes}
        <text className="ribbon-caption" {...place(captions.agents)}>
          Agents
        </text>
        <text className="ribbon-caption" {...place(captions.bus)}>
          MCP
        </text>
        <text className="ribbon-caption" {...place(captions.canvas)}>
          Canvas
        </text>
      </>
    );
  }, [layout, spans, circuit]);

  // Over the nodes, what a key or a screen reader picks.
  const hits = (layout.neurons.at(-1) ?? []).map(([x, y], slot) => {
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
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            pickNow(range);
          }
        }}
        onFocus={() => {
          pointer.current.focus = range;
          pickNow(range);
        }}
        onBlur={() => {
          const state = pointer.current;
          // A press elsewhere in the figure picks for itself.
          if (!state.pressed && samePick(pick, state.focus))
            pickSoon(null, PICK_MS.leave);
          state.focus = null;
        }}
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
  const unitLabel = formatTokens(unit).replace(/\.0(?=[KMB])/, "");
  const rangeLabel =
    spans.length > 0 ? windowLabel(spans[0]!.from, spans.at(-1)!.to) : "";
  const stepNames = STEP_NAMES[step] ?? STEP_NAMES[14]!;
  const viewBox = viewBoxOf(layout);
  const column = layout.neurons.at(-1) ?? [];
  return (
    <div
      className="agent-figure-art"
      ref={frame}
      // A tap off the nodes and lines puts every day back.
      onClick={() => pickNow(null)}
    >
      {width > 0 && (
        <div className={`ribbon-stack${upright ? " is-upright" : ""}`}>
          <svg className="ribbon-layer" viewBox={viewBox} aria-hidden="true">
            {network}
          </svg>
          <svg
            className={`ribbon-layer ribbon-layer--still${dim ? " is-dim" : ""}`}
            viewBox={viewBox}
            aria-hidden="true"
          >
            {still}
          </svg>
          {[litA, litB].map((lit, index) => (
            <svg
              key={index}
              className={`ribbon-layer ribbon-layer--pick${dim && slots.front === index ? " is-on" : ""}`}
              viewBox={viewBox}
              aria-hidden="true"
            >
              {lit}
            </svg>
          ))}
          <RibbonExchange
            days={exchange}
            names={names}
            layout={layout}
            playing={playing}
          />
          <svg
            ref={art}
            className="ribbon-layer ribbon-layer--top"
            viewBox={viewBox}
            role="group"
            aria-label={`Agents sent ${formatTokens(totalIn)} tokens to Canvas tools through MCP and got ${formatTokens(totalOut)} back${rolled && spans[0] ? ` since ${utcDayLabel(spans[0].from)}` : ""}. Each node of the network's last layer stands for ${stepNames.node} and lets go their lines in date order, each line ${unitLabel} tokens of one day, and together they engrave a circuit Canvas drew.`}
            onPointerMove={follow}
            onPointerLeave={(event) => {
              pointer.current.pressed = false;
              if (event.pointerType !== "touch") pickSoon(null, PICK_MS.leave);
            }}
            onPointerDown={() => {
              pointer.current.pressed = true;
            }}
            onPointerUp={() => {
              pointer.current.pressed = false;
            }}
            onPointerCancel={() => {
              pointer.current.pressed = false;
            }}
            onClick={(event) => {
              event.stopPropagation();
              pickNow(targetAt(event)?.pick ?? null);
            }}
          >
            {shownMark && column[shownMark.slot] && (
              <g className={`ribbon-pick-mark${mark ? " is-on" : ""}`}>
                <NodeMark
                  node={column[shownMark.slot]!}
                  radius={layout.neuron}
                  upright={upright}
                  label={shownMark.label}
                />
              </g>
            )}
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
            {hits}
          </svg>
        </div>
      )}
      <p className="analytics-note agent-figure-legend">
        <span>{`${rangeLabel}, ${stepNames.legend}`}</span>
        {" · "}
        <span>{`each line is ${unitLabel} tokens`}</span>
      </p>
    </div>
  );
}
