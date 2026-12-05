/** A number at the start of a reading, then its unit or nothing. */
const LEADING_NUMBER = /^(-?)(\d+)(?:\.(\d+))?(e[+-]?\d+)?(?=$|[\s°])/u;

/**
 * A simulated reading as a card shows it: three significant figures, as one
 * reads a figure at a glance (`1.16857 V` → `1.17 V`, `11.9664 MHz` →
 * `12.0 MHz`). Whole digits stay (`1234.5 V` → `1235 V`), a value never gains
 * digits (`60 dB` stays) and anything that does not start with a number is
 * left as written. The card's hover keeps the full reading.
 */
export function galleryCardReadingValue(value: string): string {
  const match = LEADING_NUMBER.exec(value);
  if (!match) return value;
  const [written, , whole, fraction = "", exponent = ""] = match;
  const significant = (whole + fraction).replace(/^0+/u, "").length;
  if (significant <= 3) return value;
  const number = Number(written);
  const mantissa = Number(written.slice(0, written.length - exponent.length));
  const rounded =
    Math.abs(mantissa) >= 100
      ? String(Math.round(mantissa)) + exponent
      : exponent
        ? number.toPrecision(3)
        : mantissa.toPrecision(3);
  return rounded + value.slice(written.length);
}
