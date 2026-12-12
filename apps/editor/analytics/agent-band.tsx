import "./agent-band.css";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { AgentRibbon } from "./agent-ribbon";
import {
  pickLabel,
  ribbonSpans,
  type RibbonPick,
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
 * tokens since the first day lead, the band's figures since the first day
 * stand beside them, and the figure of the listed days runs below. Pointing
 * at or tapping a node or a line of the figure reads its days in the figure
 * and in the figures beside the lead; the lead keeps the total.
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
    ...(tokens
      ? [
          {
            key: "tokens",
            label: "Tokens",
            total: tokens.in + tokens.out,
            days: daily(
              (entry) =>
                (entry.traffic?.toolTextInputTokens ?? 0) +
                (entry.traffic?.toolTextOutputTokens ?? 0),
            ),
            from: toolsFrom,
            format: formatTokens,
          },
        ]
      : []),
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
  // The figures beside the lead say whose days they count.
  const ledgerWhen = !agent
    ? " "
    : pick
      ? pickLabel(days.slice(pick.first, pick.last + 1), agent.to)
      : `Since ${utcDayLabel(agent.since)}`;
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
          {figures.length > 0 && (
            <div className="agent-ledger">
              <p className={`agent-ledger-when${pick ? " is-picked" : ""}`}>
                {ledgerWhen}
              </p>
              <dl>
                {figures.map((figure) => (
                  <div key={figure.key}>
                    <dt>{figure.label}</dt>
                    <dd>{shown(figure)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {agent && tokens && (
            <AgentRibbon
              figure={ribbon}
              today={agent.to}
              pick={pick}
              onPick={choosePick}
              progress={intro}
            />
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
