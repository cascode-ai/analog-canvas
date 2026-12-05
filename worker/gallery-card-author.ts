import type { GalleryCard } from "./gallery-card";

// A named quantity needs its own unit and attribution in the author's description.
const quantities = [
  [
    "Gain",
    "(?:(?:open[- ]loop|dc|voltage)\\s+)?gain(?![- ]+(?:margin|frequency|bandwidth))",
    "dB",
  ],
  [
    "UGF",
    "(?:unity[- ]gain(?: (?:frequency|bandwidth))?|UGF|GBW|gain[- ]bandwidth(?: product)?)",
    "[kMGT]?Hz",
  ],
  ["PM", "(?:phase margin|PM)", "(?:°|deg(?:rees)?)"],
  ["BW", "(?:bandwidth|BW)", "[kMGT]?Hz"],
  ["Power", "power(?: consumption| dissipation)?", "[munpµμ]?W"],
  ["Slew", "slew(?: rate)?", "V/[munµμ]?s"],
  ["Noise", "(?:input[- ]referred noise|noise density)", "[munpµμ]?V/√Hz"],
  ["SNDR", "SNDR", "dB"],
  ["ENOB", "ENOB", "bits?"],
] as const;
const number = "[+−-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][-+]?\\d+)?";
const value =
  "(?:[<>≤≥≈~]=?\\s*)?" +
  number +
  "(?:\\s*(?:[–—±-]|\\bto\\b)\\s*" +
  number +
  ")?";
const otherClaim =
  /\b(?:reference (?:amplifier|circuit|design|implementation)|previous|prior|compar(?:e[ds]?|ison)|versus|baseline|plain miller|target|require[ds]?|goal|aims?|should|would|according to|adapted from|reproduced from|paper|reported by|worst|best.case)\b/iu;
const references =
  /(?:\b(?:references?\s*:|et\s+al\b|doi\b|IEEE\b|ISSCC\b|JSSC\b)|\[\d+\])/iu;
const namedReadings = quantities.map(([label, name, unit]) => {
  const measured = "(" + value + ")\\s*(" + unit + ")(?![a-z])";
  return {
    label,
    patterns: [
      new RegExp(
        "\\b" + name + "\\s*(?:(?:of|is|was|at|=|:)\\s*)?" + measured,
        "giu",
      ),
      new RegExp(
        "(?<![\\w.<>≤≥~≈–—±/−-])" + measured + "\\s+(?:of\\s+)?" + name + "\\b",
        "giu",
      ),
    ],
  };
});
const temperature = new RegExp(
  "(?<![\\w.−–-])(" + value + ")\\s*°\\s*C\\b",
  "giu",
);
const capacitiveLoad = new RegExp(
  "\\b(?:into\\s+|load(?:ed)?(?: of| with)?\\s+|C_?L\\s*=\\s*)(" +
    value +
    ")\\s*([fpnumµμ]?F)\\b",
  "giu",
);
const supply = new RegExp(
  "\\b(?:VDD|supply(?: voltage)?)\\s*(?:of|is|at|=|:)?\\s*(" +
    value +
    ")\\s*V\\b",
  "iu",
);
const explicitSupplies = new RegExp(supply.source, "giu");
const loadBeforeName = new RegExp(
  "(?<![\\w.])(" +
    value +
    ")\\s*([fpnumµμ]?F)\\s+(?:of\\s+)?(?:capacitive\\s+)?load\\b",
  "giu",
);
const otherGain =
  /\b(?:cm|common[- ]mode|closed[- ]loop|conversion|loop|noise|power)\s*$/iu;

function readings(sentence: string): string[] {
  const metrics: string[] = [];
  for (const { label, patterns } of namedReadings) {
    const matches = patterns
      .flatMap((pattern) => [...sentence.matchAll(pattern)])
      .filter(
        (match) =>
          label !== "Gain" || !otherGain.test(sentence.slice(0, match.index)),
      );
    if (matches.length !== 1) continue;
    const [, quantity, unit] = matches[0]!;
    metrics.push(
      label + " " + quantity + (/^(?:°|deg)/iu.test(unit!) ? "°" : " " + unit),
    );
    if (metrics.length === 3) break;
  }
  return metrics;
}

function sentencesOf(description: string): string[] {
  const account =
    description.split(
      /(?:^|[.!?]\s+|\n)\s*(?:references?|bibliography|citations?|sources?)\s*:/iu,
      1,
    )[0] ?? "";
  // Without a bibliography boundary, a wrapped title and its trailing byline
  // may be indistinguishable from the circuit description.
  if (references.test(account)) return [];
  return account.split(
    /(?<=[.!?])\s+|[\n;]|\s+(?:and|while|whereas)\s+(?=at\s+V(?:DD|CC)\b)/iu,
  );
}

export function authorCard(description: string): GalleryCard | undefined {
  const sentences = sentencesOf(description);
  const intro = sentences[0] ?? "";
  // Conventional circuit header used by the Ahuja example, e.g. "... op amp with … compensation, 1.8 V."
  const nominal =
    /\bop(?:erational)?[- ]amp(?:lifier)?\b[^,.;]*\bcompensation,\s*(\d+(?:\.\d+)?)\s*V\.$/iu.exec(
      intro,
    )?.[1];
  const introductorySupply = otherClaim.test(intro)
    ? undefined
    : (supply.exec(intro)?.[1] ?? nominal);
  for (const sentence of sentences) {
    if (
      otherClaim.test(sentence) ||
      /\b(?:error|auxiliary|internal|substage|first.stage|second.stage)\s+(?:amplifier|gain|bandwidth)\b/iu.test(
        sentence,
      )
    )
      continue;
    const metrics = readings(sentence);
    if (!metrics.length) continue;
    const conditions: string[] = [];
    const loads = [
      ...sentence.matchAll(capacitiveLoad),
      ...sentence.matchAll(loadBeforeName),
    ];
    const supplies = [...sentence.matchAll(explicitSupplies)];
    const temps = [...sentence.matchAll(temperature)];
    if (loads.length > 1 || supplies.length > 1 || temps.length > 1) continue;
    if (loads.length === 1)
      conditions.push("Load " + loads[0]![1] + " " + loads[0]![2]);
    const vdd = supplies[0]?.[1] ?? introductorySupply;
    if (vdd) conditions.push("VDD " + vdd + " V");
    const corners = [
      ...sentence.matchAll(
        /(?:\b(?:at|corner|process)\s*[=:]?\s+|(?:^|[,(:])\s*)(tt|ff|ss|fs|sf)\b(?!\s*(?:=|\/|–|or\b|and\b))/giu,
      ),
    ];
    if (corners.length === 1) conditions.push(corners[0]![1]!.toUpperCase());
    if (corners.length > 1) continue;
    if (temps.length === 1) conditions.push(temps[0]![1] + " °C");
    return { source: "author", metrics, conditions };
  }
  return undefined;
}

export function authorFeature(description: string): string | undefined {
  for (const sentence of sentencesOf(description)) {
    if (otherClaim.test(sentence)) continue;
    if (
      /\bno (?:right.half.plane|RHP) zero,\s*no nulling resistor\b/iu.test(
        sentence,
      )
    )
      return "No RHP zero or nulling resistor.";
    if (
      sentence.length <= 74 &&
      /^(?:(?:the (?:circuit|design|output stage) )?uses |(?:a |an )?(?:chopper|common.mode feedback|self.bias)\b)/iu.test(
        sentence,
      ) &&
      !/\d/u.test(sentence)
    )
      return sentence.trim();
  }
  return undefined;
}
