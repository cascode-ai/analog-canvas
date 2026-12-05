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
  [/^(?:output voltage|vout)\b/iu, "Vout"],
  [/^output current\b/iu, "Iout"],
  [/^(?:quiescent )?supply current\b/iu, "Idd"],
] as const;

function quantityName(text: string): string {
  return (
    text
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/\s*\(\s*(?:hand\s+)?theor(?:y|etical)\b[^()]*\)/giu, "")
      // A descriptive annotation can disagree with the analysis that ran.
      .replace(
        /\s+with\s+(?:c_?l(?:_?[pn])?\s*=|(?:capacitive\s+)?load\b|vdd\b|vcc\b|temp(?:erature)?\b).*$/iu,
        "",
      )
      .replace(
        /\s+(?:at|@)\s+(?:[−+-]?(?:\d|\.\d)|[a-z]\w*\s*=|(?:tt|ss|ff|sf|fs)\b).*$/iu,
        "",
      )
      .trim()
  );
}

export function galleryMetricLabel(
  name: string,
  label: string | undefined,
  sample?: string,
): string {
  const text = label && quantityName(label);
  let short =
    text && text.length <= 46 ? text : quantityName(name.replace(/_/gu, " "));
  for (const [pattern, replacement] of shortNames) {
    if (!pattern.test(short)) continue;
    short = short.replace(pattern, replacement);
    break;
  }
  return sample ? short + " @ " + sample : short;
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
