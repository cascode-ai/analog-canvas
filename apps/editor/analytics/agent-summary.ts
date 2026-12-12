/**
 * What `/api/analytics` reports of Agent work (#2749, `worker.ts`), as far as
 * the page reads it, and how the page writes its counts.
 */
export type AgentSummary = {
  /** The first day collected; every total counts from it. */
  since: string;
  /** The first day listed in `days`. */
  from: string;
  to: string;
  all: AgentFigures;
  external: AgentFigures;
  days: AgentDay[];
  /** Present once Agent traffic is collected (#2794). */
  traffic?: { all: AgentTraffic; external: AgentTraffic };
};

export type AgentFigures = { edits: number };

export type AgentDay = {
  date: string;
  /** Edits, both cohorts. */
  all: number;
  external: number;
  traffic?: AgentTraffic;
};

export type AgentTraffic = {
  requests: number;
  requestBytes: number;
  responseBytes: number;
  toolCalls: number;
  toolCallRequests: number;
  toolTextInputTokens: number;
  toolTextOutputTokens: number;
  mcpRequests: number;
  legacyMcpRequests: number;
};

const fmt = new Intl.NumberFormat("en");

/** Token counts step up by thousands, as token meters write them. */
const TOKEN_UNITS = [
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
] as const;

/** The unit a count reads in once rounded: 999,600 reads as "1.0M". */
const tokenUnit = (tokens: number) =>
  TOKEN_UNITS.find(([size]) => tokens >= size * 0.9995);

/**
 * A token count as read at a glance: "850", then "42.3K", "6.1M", "153M",
 * "1.2B", to one decimal under a hundred.
 */
export function formatTokens(tokens: number): string {
  const unit = tokenUnit(tokens);
  if (!unit) return fmt.format(Math.round(tokens));
  const value = tokens / unit[0];
  return `${value < 99.95 ? value.toFixed(1) : Math.round(value)}${unit[1]}`;
}

/**
 * A token count to three figures in the unit `scale` reads in, so a
 * count-up keeps its unit and its decimals: "0.0M" … "21.7M", "153M",
 * "1.02B".
 */
export function formatTokenFigure(tokens: number, scale = tokens): string {
  const unit = tokenUnit(scale);
  if (!unit) return fmt.format(Math.round(tokens));
  const decimals = (scale / unit[0]).toPrecision(3).split(".")[1]?.length ?? 0;
  return `${(tokens / unit[0]).toFixed(decimals)}${unit[1]}`;
}

const BYTE_UNITS = ["B", "kB", "MB", "GB", "TB"] as const;
const bytesFmt = new Intl.NumberFormat("en", { maximumSignificantDigits: 3 });

/** A byte count in decimal units, to three figures: "41.2 MB". */
export function formatBytes(bytes: number): string {
  let unit = 0;
  let value = bytes;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${bytesFmt.format(value)} ${BYTE_UNITS[unit]}`;
}
