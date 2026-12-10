import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parseProject } from "@icm/project-protocol";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it, vi } from "vitest";

import {
  createHeadlessFormalPng,
  measureFormalExportSourceHeadless,
  rasterizeFormalSvgHeadless,
} from "./headless-raster.js";
import { withHeadlessSerif } from "./headless-text.js";
import { createFormalExportSource } from "./index.js";
import { exportFormalArtifacts } from "./node.js";

const resvg = vi.hoisted(() => ({ instances: 0 }));
vi.mock("../vendor/resvg-wasm/resvg.mjs", async (load) => {
  const real = await load<typeof import("../vendor/resvg-wasm/resvg.mjs")>();
  return {
    ...real,
    Resvg: new Proxy(real.Resvg, {
      construct(target, args) {
        resvg.instances += 1;
        return Reflect.construct(target, args);
      },
    }),
  };
});

function differentialStage() {
  const project = parseProject(
    readFileSync(
      resolve(
        process.cwd(),
        "fixtures/projects/differential-stage/project.icproj.json",
      ),
      "utf8",
    ),
  );
  const document = project.documents.find(
    (candidate) => candidate.id === project.topDocumentId,
  )!;
  const resolver = new InMemorySymbolResolver(builtInSymbols);
  const options = { title: project.name };
  return {
    document,
    resolver,
    options,
    source: createFormalExportSource(document, resolver, options),
  };
}

describe("WebAssembly formal raster", () => {
  it("draws the PNG the native exporter draws", async () => {
    const { source } = differentialStage();
    const png = await rasterizeFormalSvgHeadless(source, 3);
    const native = await exportFormalArtifacts(source, 3);
    expect(png.width).toBe(native.png.width);
    expect(png.height).toBe(native.png.height);
    expect(Buffer.from(png.bytes)).toEqual(Buffer.from(native.png.bytes));
  });

  it("crops to what it draws, background included, and keeps that crop", async () => {
    const { source } = differentialStage();
    const measured = await measureFormalExportSourceHeadless(source, 2);
    const { x, y, width, height } = measured.bounds;
    expect(measured.svg).toContain(`viewBox="${x} ${y} ${width} ${height}"`);
    expect(measured.svg).toContain(
      `<rect x="${x}" y="${y}" width="${width}" height="${height}"`,
    );
    // A crop of the crop does not move: everything drawn is inside it.
    const again = await measureFormalExportSourceHeadless(measured, 2);
    for (const key of ["x", "y", "width", "height"] as const)
      expect(again.bounds[key]).toBeCloseTo(measured.bounds[key], 3);
    // The estimate and the measurement agree to within a label's height.
    for (const key of ["x", "y", "width", "height"] as const)
      expect(Math.abs(measured.bounds[key] - source.bounds[key])).toBeLessThan(
        20,
      );
  });

  it("fits the entire drawing into the PNG budget at a fractional scale", async () => {
    const source = {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4000 3000"><rect width="4000" height="3000" fill="black"/></svg>',
      bounds: { x: 0, y: 0, width: 4000, height: 3000 },
    };
    const png = await rasterizeFormalSvgHeadless(source, 3, {
      fitToLimits: true,
      maxPixels: 120_000,
    });
    expect(png).toMatchObject({ width: 400, height: 300, reduced: true });
    const bytes = Buffer.from(png.bytes);
    expect(bytes.readUInt32BE(16)).toBe(400);
    expect(bytes.readUInt32BE(20)).toBe(300);
  });

  it("measures and fits the local PNG with one Resvg instance", async () => {
    const { document, resolver, options, source } = differentialStage();
    const limits = { fitToLimits: true, maxPixels: 60_000 };
    const measured = await measureFormalExportSourceHeadless(source, 2);
    const reference = await rasterizeFormalSvgHeadless(measured, 3, limits);
    const instances = resvg.instances;

    const png = await createHeadlessFormalPng(
      document,
      resolver,
      { ...options, margin: 2 },
      limits,
    );

    expect(resvg.instances - instances).toBe(1);
    expect(png).toMatchObject({
      width: reference.width,
      height: reference.height,
      reduced: true,
    });
    expect(png.width * png.height).toBeLessThanOrEqual(60_000);
  });

  it("replaces every browser serif font stack occurrence and refuses oversized rasters", async () => {
    expect(
      withHeadlessSerif(
        `font-family:Georgia,'Times New Roman',serif; /* again */ font-family:Georgia,'Times New Roman',serif`,
      ),
    ).toBe("font-family:DejaVu Serif; /* again */ font-family:DejaVu Serif");
    const { source } = differentialStage();
    await expect(
      rasterizeFormalSvgHeadless(
        { ...source, bounds: { x: 0, y: 0, width: 20_000, height: 100 } },
        1,
      ),
    ).rejects.toThrow(/too large to rasterize/u);
  });
});
