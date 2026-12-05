import type { MeasurementPoint } from "./gallery-card-conditions";

export interface GalleryMetricReading {
  label: string;
  value: string;
}

// The original annotation stays in the Testbench and the saved result detail.
const shortNames = [
  [/^(?:differential\s+)?unity[- ]gain bandwidth\b/iu, "UGBW"],
  [/^(?:differential\s+)?unity[- ]gain frequency\b/iu, "UGF"],
  [/^phase margin(?: at (?:UGBW|UGF|unity[- ]gain bandwidth))?\b/iu, "PM"],
  [
    /^(?:open[- ]loop\s+)?(?:DC\s+)?(?:differential\s+)?gain(?=\s+(?:at|with)\b|$)/iu,
    "Gain",
  ],
  [/^output voltage\b/iu, "Vout"],
  [/^output current\b/iu, "Iout"],
  [/^(?:quiescent )?supply current\b/iu, "Idd"],
] as const;

export function galleryMetricLabel(
  name: string,
  label: string | undefined,
  point?: MeasurementPoint,
): string {
  const load = point?.load;
  let text = label
    ?.trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*\(\s*(?:hand\s+)?theor(?:y|etical)\b[^()]*\)/giu, "");
  if (text && load) {
    const normalized = (value: string) =>
      value.replace(/\s/gu, "").replace(/μ/u, "µ").toLowerCase();
    text = text.replace(
      /\s+with\s+(?:c_?l|load)\s*(?:=|of)\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*[fpnumµμ]?F)\b/giu,
      (phrase, value: string) =>
        normalized(value) === normalized(load) ? "" : phrase,
    );
  }
  if (text) {
    for (const [pattern, replacement] of shortNames) {
      if (!pattern.test(text)) continue;
      text = text.replace(pattern, replacement);
      break;
    }
    text = text
      .replace(/\s+at\s+(?=[−+-]?(?:\d|\.\d))/giu, " @ ")
      .replace(
        /(^|\s)([−+-]?\d+(?:\.\d+)?)\s*(°)?\s*C\b/gu,
        (phrase, space: string, raw: string, degree?: string) => {
          const temperature = raw.replace(/^-/, "−") + " °C";
          return degree ||
            point?.conditions.some(
              (condition) =>
                condition === temperature || condition.endsWith(" °C sweep"),
            )
            ? space + temperature
            : phrase;
        },
      )
      .trim();
  }
  return text && text.length <= 46 ? text : name.replace(/_/gu, " ");
}

export function galleryMetricValue(
  value: number | string,
  unit: string,
): string {
  if (unit === "deg" || unit === "°") return value + "°";
  if (typeof value === "number" && unit === "Hz") {
    const magnitude = Math.abs(value);
    const [shift, prefix] =
      magnitude >= 1e12
        ? [12, "T"]
        : magnitude >= 1e9
          ? [9, "G"]
          : magnitude >= 1e6
            ? [6, "M"]
            : magnitude >= 1e3
              ? [3, "k"]
              : [0, ""];
    if (shift) {
      // Scale the printed decimal directly to avoid binary division artifacts.
      const [digits, exponent = "0"] = String(value).split("e");
      return (
        Number(digits + "e" + (Number(exponent) - shift)) + " " + prefix + unit
      );
    }
  }
  return unit ? value + " " + unit : String(value);
}
