import { parameterExpressionBody } from "./parameter-expression.js";

const SPICE_SUFFIX: Readonly<Record<string, number>> = {
  t: 1e12,
  g: 1e9,
  meg: 1e6,
  k: 1e3,
  mil: 25.4e-6,
  m: 1e-3,
  u: 1e-6,
  n: 1e-9,
  p: 1e-12,
  f: 1e-15,
  a: 1e-18,
};

export function parseSpiceNumber(value: string): number {
  const text = value.trim().toLowerCase();
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)$/u.exec(
    text,
  );
  if (!match) throw new Error(`Geometry is not a SPICE number: ${value}`);
  const magnitude = Number(match[1]);
  const suffix = match[2] ?? "";
  if (!Number.isFinite(magnitude)) {
    throw new Error(`Geometry is not a SPICE number: ${value}`);
  }
  if (!suffix) return magnitude;
  const known = suffix.startsWith("meg")
    ? "meg"
    : suffix.startsWith("mil")
      ? "mil"
      : suffix[0]!;
  const factor = SPICE_SUFFIX[known];
  if (factor === undefined) {
    throw new Error(`Geometry has an unknown SPICE suffix: ${value}`);
  }
  return magnitude * factor;
}

/** Reversing a unit projection restores the author's expression. */
export function scaledGeometryExpression(
  value: string,
  unit: "1u" | "1p",
  operator: "*" | "/",
): string | undefined {
  const body = parameterExpressionBody(value);
  if (body === undefined) return undefined;
  const inverse = `) ${operator === "*" ? "/" : "*"} ${unit}`;
  if (body.startsWith("(") && body.endsWith(inverse)) {
    const original = `{${body.slice(1, -inverse.length)}}`;
    if (parameterExpressionBody(original) !== undefined) return original;
  }
  return `{(${body}) ${operator} ${unit}}`;
}

/** Canonical Project length (metres) to the reviewed SKY130 plain-um form. */
export function projectLengthToSky130Micrometres(value: string): string {
  const expression = scaledGeometryExpression(value, "1u", "/");
  if (expression !== undefined) return expression;
  return `${Number((parseSpiceNumber(value) / 1e-6).toPrecision(12))}`;
}

/** Reviewed SKY130 plain-um input to the canonical Project length spelling. */
export function sky130MicrometresToProjectLength(value: string): string {
  const text = value.trim();
  const expression = scaledGeometryExpression(text, "1u", "*");
  if (expression !== undefined) return expression;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)) {
    throw new Error(
      `Reviewed SKY130 geometry must be a plain micrometre number: ${value}`,
    );
  }
  const micrometres = Number(text);
  if (!Number.isFinite(micrometres)) {
    throw new Error(`Geometry is not a finite number: ${value}`);
  }
  if (Math.abs(micrometres) >= 1 || micrometres === 0) {
    return `${Number(micrometres.toPrecision(12))}u`;
  }
  return `${Number((micrometres * 1000).toPrecision(12))}n`;
}
