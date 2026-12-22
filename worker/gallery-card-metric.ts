export interface GalleryMetricReading {
  label: string;
  value: string;
  conditions?: string[];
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
      .replace(/\s+\([^()]*\)/gu, "")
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

const prefix = "[fpnuµμmkKMGT]?";
const scaledUnit =
  "(?:V(?:ppd|pp|pk|rms|dc)?|A(?:pp|rms)?|Hz|hz|HZ|sec|s|F|H|Ω|Ω|[Oo]hms?|eV|W|J|K|S|C|m|bits?|b|B|bps|[Ss]ps|SPS|Sa|samples?)";
const plainUnit =
  "(?:dB[\\p{L}Ω]*|%|‰|ppm|ppb|°[CFK]?|℃|deg(?:C|rees?)?|rad|[Bb]its?|LSB(?:pp|rms)?s?|[x×X]|UI|cycles?|decades?|octaves?|[Tt]ransistors?|T|phases?|stages?|channels?|taps?|levels?|cm)";
/** A unit people write, alone or over others (`fJ/step`); not the word that followed a number. */
const realUnit = new RegExp(
  `^(?:${prefix}${scaledUnit}|${plainUnit})(?=$|[23²³/·*^])`,
  "u",
);
// The micro sign belongs to no script.
const otherScript = /^(?!µ)[^\P{L}\p{Script=Latin}\p{Script=Greek}]/u;
/** nm, µm, mm: a device's size or its process, never what the circuit does. */
const lengthUnit = /^[nuµμmc]?m$/u;

/** What the circuit is given rather than what it achieves. */
const operatingPoint =
  /^(?:[a-z-]+ )?(?:supply|supplies|power supply|supply voltage|supply rail|rail voltage)$|^v_?(?:dd|cc|ss|ee)[a-z]?$|^load(?: (?:capacitance|capacitor|resistance|resistor|impedance))?$|^c_?l$|^r_?l$/iu;

/** Metrics with one kind of unit, by how their names end. */
const metricUnits = [
  [/\bphase margin$|^pm$/iu, /^(?:°|deg|rad)/u],
  [
    /(?:\bbandwidth|\bfrequency|^cut-?off|\b(?:u?gbw|ugf|bw))$/iu,
    /(?:hz|HZ|Hz|rad\/s|[Bb](?:its?)?\/s|bps)$/u,
  ],
  [/\b(?:efficiency|pae)$/iu, /^%$/u],
  [/\bpower(?: consumption| dissipation)?$/iu, /^(?:[fpnuµμmkM]?W|dBm)/u],
  // A bare volt, hertz or farad is another quantity; a ratio of units is not.
  [/\bgain$/iu, /^(?:dB|%|[x×X]$|[kM]?(?:Ω|Ω|[Oo]hms?)$|[uµμm]?S$)|\//u],
] as const;

/**
 * The unit an author's figure shows under this name, or nothing when the
 * figure is no metric of the circuit: its supply, load, device size or
 * process, a number read with the word after it (`8 and`), or a unit the
 * named metric cannot have (`Gain 1.8 V`).
 */
export function galleryAuthorMetricUnit(
  label: string,
  unit: string,
): string | undefined {
  const name = label.trim();
  if (operatingPoint.test(name)) return undefined;
  if (otherScript.test(unit)) return unit;
  // `50 MHz-Bandwidth` and a `√` cut from its `Hz` by a line break.
  const shown = unit
    .replace(/^([^/-]+)-\p{L}[\p{L}-]*$/u, "$1")
    .replace(/√$/u, "√Hz");
  if (
    !realUnit.test(shown) ||
    lengthUnit.test(shown) ||
    name.toLowerCase() === shown.toLowerCase()
  )
    return undefined;
  const expected = metricUnits.find(([pattern]) => pattern.test(name))?.[1];
  return !expected || expected.test(shown) ? shown : undefined;
}
