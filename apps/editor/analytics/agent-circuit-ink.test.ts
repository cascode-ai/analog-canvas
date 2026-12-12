// @vitest-environment jsdom
import { createFormalExportSource } from "@icm/exporters";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import { format } from "prettier";
import { expect, it } from "vitest";

import type { CircuitInk } from "./agent-ribbon-geometry";
import { libraryProjectExamples } from "../src/examples/library-examples";

/** An SVG transform as `a b c d e f`. */
type Matrix = readonly [number, number, number, number, number, number];

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

/** An SVG `transform` list: translate, scale, rotate and matrix. */
function transformMatrix(text: string): Matrix {
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  for (const [, name, list] of text.matchAll(/(\w+)\s*\(([^)]*)\)/gu)) {
    const [a = 0, b, c, d, e, f] = (list ?? "")
      .split(/[\s,]+/u)
      .filter(Boolean)
      .map(Number);
    const turn = (degrees: number): Matrix => {
      const radians = (degrees * Math.PI) / 180;
      return [
        Math.cos(radians),
        Math.sin(radians),
        -Math.sin(radians),
        Math.cos(radians),
        0,
        0,
      ];
    };
    const step: Matrix =
      name === "translate"
        ? [1, 0, 0, 1, a, b ?? 0]
        : name === "scale"
          ? [a, 0, 0, b ?? a, 0, 0]
          : name === "rotate"
            ? b === undefined || c === undefined
              ? turn(a)
              : multiply(multiply([1, 0, 0, 1, b, c], turn(a)), [
                  1,
                  0,
                  0,
                  1,
                  -b,
                  -c,
                ])
            : name === "matrix" && f !== undefined
              ? [a, b!, c!, d!, e!, f]
              : [1, 0, 0, 1, 0, 0];
    matrix = multiply(matrix, step);
  }
  return matrix;
}

/**
 * The export's ink without its text: the wires, which it inks as paths, and
 * each symbol's lines, open polylines, plates, arrowheads and circles, put
 * in place by their transforms, to two decimals.
 */
function circuitInk(svg: string): CircuitInk {
  const root = new DOMParser().parseFromString(
    svg,
    "image/svg+xml",
  ).documentElement;
  const ink: CircuitInk = {
    box: [],
    strokes: [],
    plates: [],
    dots: [],
    rings: [],
  };
  const round = (value: number) => Math.round(value * 100) / 100;
  const matrixOf = (element: Element) => {
    let matrix: Matrix = [1, 0, 0, 1, 0, 0];
    for (
      let node: Element | null = element;
      node && node !== root;
      node = node.parentElement
    ) {
      const transform = node.getAttribute("transform");
      if (transform) matrix = multiply(transformMatrix(transform), matrix);
    }
    return matrix;
  };
  const scaleOf = (m: Matrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
  const halfOf = (element: Element, matrix: Matrix) => {
    for (
      let node: Element | null = element;
      node && node !== root;
      node = node.parentElement
    ) {
      const width = node.getAttribute("stroke-width");
      if (width) return (Number(width) * scaleOf(matrix)) / 2;
    }
    return scaleOf(matrix) / 2;
  };
  const numbers = (text: string | null) =>
    (text ?? "")
      .trim()
      .split(/[\s,]+/u)
      .filter(Boolean)
      .map(Number);
  const placed = (m: Matrix, points: number[]) => {
    const out: number[] = [];
    for (let index = 0; index + 1 < points.length; index += 2) {
      const x = points[index]!;
      const y = points[index + 1]!;
      out.push(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    }
    return out;
  };
  const stroke = (element: Element, points: number[]) => {
    const matrix = matrixOf(element);
    const half = halfOf(element, matrix);
    const at = placed(matrix, points);
    for (let index = 0; index + 3 < at.length; index += 2) {
      const [x1, y1, x2, y2] = at.slice(index, index + 4) as [
        number,
        number,
        number,
        number,
      ];
      if (Math.hypot(x2 - x1, y2 - y1) > 0.5)
        ink.strokes.push([x1, y1, x2, y2, half]);
    }
  };
  for (const path of root.querySelectorAll('path[data-role="conductor-ink"]')) {
    let points: number[] = [];
    const words = (path.getAttribute("d") ?? "").trim().split(/[\s,]+/u);
    for (let index = 0; index < words.length;) {
      const word = words[index] ?? "";
      if (word === "M") {
        stroke(path, points);
        points = [Number(words[index + 1]), Number(words[index + 2])];
        index += 3;
      } else if (word === "L") {
        points.push(Number(words[index + 1]), Number(words[index + 2]));
        index += 3;
      } else index += 1;
    }
    stroke(path, points);
  }
  for (const line of root.querySelectorAll("line"))
    stroke(
      line,
      ["x1", "y1", "x2", "y2"].map((name) =>
        Number(line.getAttribute(name) ?? 0),
      ),
    );
  for (const polyline of root.querySelectorAll("polyline"))
    if (polyline.getAttribute("stroke") !== "none")
      stroke(polyline, numbers(polyline.getAttribute("points")));
  for (const polygon of root.querySelectorAll("polygon"))
    if (polygon.getAttribute("fill") !== "none")
      ink.plates.push(
        placed(matrixOf(polygon), numbers(polygon.getAttribute("points"))),
      );
  for (const circle of root.querySelectorAll("circle")) {
    const matrix = matrixOf(circle);
    const [x = 0, y = 0] = placed(matrix, [
      Number(circle.getAttribute("cx") ?? 0),
      Number(circle.getAttribute("cy") ?? 0),
    ]);
    const r = Number(circle.getAttribute("r") ?? 0) * scaleOf(matrix);
    if (circle.getAttribute("fill") === "none")
      ink.rings.push([x, y, r, halfOf(circle, matrix)]);
    else ink.dots.push([x, y, r]);
  }
  const xs: number[] = [];
  const ys: number[] = [];
  const reach = (x: number, y: number, by: number) => {
    xs.push(x - by, x + by);
    ys.push(y - by, y + by);
  };
  for (const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, half = 0] of ink.strokes) {
    reach(x1, y1, half);
    reach(x2, y2, half);
  }
  for (const plate of ink.plates)
    for (let index = 0; index + 1 < plate.length; index += 2)
      reach(plate[index]!, plate[index + 1]!, 0);
  for (const [x = 0, y = 0, r = 0] of ink.dots) reach(x, y, r);
  for (const [x = 0, y = 0, r = 0, half = 0] of ink.rings)
    reach(x, y, r + half);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  ink.box = [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
  const rounded = (list: number[][]) => list.map((entry) => entry.map(round));
  return {
    box: ink.box.map(round),
    strokes: rounded(ink.strokes),
    plates: rounded(ink.plates),
    dots: rounded(ink.dots),
    rings: rounded(ink.rings),
  };
}

it("engraves the Agents figure with Canvas's own drawing of its circuit (#2749)", async () => {
  // A changed drawing (symbols, export) changes the figure: update the ink
  // with `vitest run -u`, and look at the band before committing it.
  const example = libraryProjectExamples.find(
    (entry) => entry.id === "current-mirror-loaded-differential-pair",
  )!;
  const { project } = example;
  const document = project.documents.find(
    (candidate) => candidate.id === project.topDocumentId,
  )!;
  const { svg } = createFormalExportSource(
    document,
    createProjectSymbolResolver(project, builtInSymbols),
    { title: example.name, background: "transparent" },
  );
  const ink = circuitInk(svg);
  expect(ink.strokes.length).toBeGreaterThan(50);
  await expect(
    await format(JSON.stringify(ink), { parser: "json" }),
  ).toMatchFileSnapshot("./agent-circuit-ink.json");
});
