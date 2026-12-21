/** A number at the start of a reading, then its unit or nothing. */
const LEADING_NUMBER = /^(-?)(\d+)(?:\.(\d+))?(e[+-]?\d+)?(?=$|[\s°])/u;

/**
 * The units an SI prefix scales, the same ones the Testbench's spec table
 * scales; here also over another unit.
 */
const SCALED_UNITS = new Set(["V", "A", "s", "Hz", "F", "H", "Ω", "W", "S"]);
/** From femto, 10^-15, to tera, 10^12, a step of 10^3 each. */
const PREFIXES = ["f", "p", "n", "µ", "m", "", "k", "M", "G", "T"];

/** `V`, or `V` over another unit (`V/C`), but not a ratio of one (`V/V`). */
function takesPrefix(unit: string): boolean {
  const [top = "", under, ...more] = unit.split("/");
  return SCALED_UNITS.has(top) && under !== top && more.length === 0;
}

/**
 * A simulated reading as a card shows it: three significant figures, as one
 * reads a figure at a glance, and never more than were written (`60 dB`
 * stays). A unit an SI prefix scales takes one (`0.0000158771 A` →
 * `15.9 µA`, `3.69964e-13 F` → `370 fF`), and anything under a femto of it
 * is a solver's residue that reads 0 (`2.22045e-16 V` → `0 V`). Other units
 * keep their whole digits (`1234.5 V/V` → `1235 V/V`); the unit 1 that marks
 * a ratio is left out; anything that does not start with a number stays as
 * written. The card's hover keeps the full reading.
 */
export function galleryCardReadingValue(value: string): string {
  const match = LEADING_NUMBER.exec(value);
  if (!match) return value;
  const [written, , whole, fraction = "", exponent = ""] = match;
  const rest = value.slice(written.length);
  const unit = rest.trim();
  if (unit === "1") return galleryCardReadingValue(written);
  const significant = (whole + fraction).replace(/^0+/u, "").length;
  const figures = Math.min(3, significant);
  const number = Number(written);
  const symbol = unit === "Ohm" || unit === "ohm" ? "Ω" : unit;
  if (takesPrefix(symbol) && number !== 0) {
    const [digits, power] = number.toExponential(figures - 1).split("e");
    const tens = Number(power);
    if (tens < -15) return `0${rest}`;
    const shift = Math.min(12, Math.floor(tens / 3) * 3);
    // Scale the printed digits, not the number, so no binary error shows.
    const scaled = Number(`${digits}e${tens - shift}`);
    const wholeDigits = String(Math.trunc(Math.abs(scaled))).length;
    return `${scaled.toFixed(Math.max(0, figures - wholeDigits))} ${PREFIXES[shift / 3 + 5]}${symbol}`;
  }
  if (significant <= 3) return value;
  const mantissa = Number(written.slice(0, written.length - exponent.length));
  const rounded =
    Math.abs(mantissa) >= 100
      ? String(Math.round(mantissa)) + exponent
      : exponent
        ? number.toPrecision(3)
        : mantissa.toPrecision(3);
  return rounded + rest;
}

/** Units a measurement's name can end in when its Spec states none. */
const NAMED_UNITS: Readonly<Record<string, string>> = {
  db: "dB",
  deg: "°",
  ppm: "ppm",
  pct: "%",
  hz: "Hz",
  khz: "kHz",
  mhz: "MHz",
  ghz: "GHz",
  v: "V",
  mv: "mV",
  uv: "µV",
  ma: "mA",
  ua: "µA",
  na: "nA",
  us: "µs",
  ns: "ns",
  ps: "ps",
  mw: "mW",
  uw: "µW",
  nw: "nW",
};
/** What an AC sweep gives once, however its Testbench reads it out. */
const WHOLE_SWEEP =
  /\b(?:UGBW|UGF|GBW|BW|PM|GM)\b|bandwidth|cut-?off|(?:phase|gain) margin/u;
const ABBREVIATIONS = /\b(?:ugbw|ugf|gbw|bw|pm)\b/gu;

/**
 * A reading's label and value for people: a unit written into the name
 * (`bw_hz`, `gain_db`) moves to the value, or goes when the value has it
 * (`gm ua v`, `120 uA/V`); a bandwidth or margin of a whole sweep loses the
 * one frequency its `meas … at=` happened to name. The stored label stays
 * the reading's identity, for hiding it and in the hover.
 */
export function galleryCardReading(reading: { label: string; value: string }): {
  label: string;
  value: string;
} {
  const [name = "", ...points] = reading.label.split(" @ ");
  const words = name.split(" ");
  let { value } = reading;
  const unit = value.replace(/^.*[\d\])]\s*/u, "");
  if (unit) {
    const spelled = unit
      .toLowerCase()
      .replaceAll("µ", "u")
      .replace(/[^a-z]/gu, "");
    for (let count = 1; spelled && count < words.length; count += 1)
      if (words.slice(-count).join("").toLowerCase() === spelled) {
        words.splice(-count);
        break;
      }
  } else if (words.length > 1 && /\d/u.test(value)) {
    const named = NAMED_UNITS[words.at(-1)!];
    if (named) {
      words.pop();
      value += named === "°" || named === "%" ? named : ` ${named}`;
    }
  }
  const label = words
    .join(" ")
    .replace(ABBREVIATIONS, (word) => word.toUpperCase());
  const kept =
    WHOLE_SWEEP.test(label) && points.every((point) => /Hz$/u.test(point))
      ? []
      : points;
  return { label: [label, ...kept].join(" @ "), value };
}
