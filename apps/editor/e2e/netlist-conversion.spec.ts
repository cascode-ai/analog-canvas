import { fileURLToPath } from "node:url";
import { copyNetlistText, expectStatus } from "./editor-fixtures.js";
import { expect, test } from "@playwright/test";

test("imports SCS and local includes, copies SPICE, and retains the circuit after unsupported input", async ({
  page,
}) => {
  await page.goto("/editor");
  await page.getByTestId("spice-files").setInputFiles([
    {
      name: "circuit.scs",
      mimeType: "text/plain",
      buffer: Buffer.from(
        'simulator lang=spectre\ninclude "leaf.inc"\nsubckt top (z a)\nX1 (z a) leaf scale=2\nends top',
      ),
    },
    {
      name: "leaf.inc",
      mimeType: "text/plain",
      buffer: Buffer.from(
        "subckt leaf (out in)\nparameters scale=1\nR1 (out in) resistor r=1k\nends leaf",
      ),
    },
  ]);
  await expectStatus(page, "Imported 2 Documents");
  const text = await copyNetlistText(page);
  expect(text).toMatch(/\.subckt top z a/iu);
  expect(text).toMatch(/X1 z a leaf scale=2/iu);
  expect(text).toMatch(/\.subckt leaf out in params: scale=1/iu);
  expect(text).toMatch(/R1 out in 1k/iu);
  await page.getByTestId("spice-files").setInputFiles({
    name: "broken.scs",
    mimeType: "text/plain",
    buffer: Buffer.from("// bad\nR1 (a 0) resistor r=1k tc1=1"),
  });
  await expectStatus(page, "broken.scs:2: Unsupported parameters: tc1");
  expect(await copyNetlistText(page)).toBe(text);
});

// The local server's conversion endpoint is dev/netlist-conversion.test.ts.

for (const [directory, master, count] of [
  ["sg13g2-ptap1", "ptap1", 2],
  ["sky130-core-junctions", "sky130_fd_pr__nfet_01v8", 3],
] as const) {
  test(`imports the pinned ${master} reference through the editor file picker`, async ({
    page,
  }) => {
    await page.goto("/editor");
    const source = new URL(
      `../../../packages/devices/src/processes/installed/qualification/netlists/${directory}/reference.sp`,
      import.meta.url,
    );
    await page.getByTestId("spice-files").setInputFiles(fileURLToPath(source));
    await expectStatus(page, "Imported 1 Document");
    const netlist = await copyNetlistText(page, "spice");
    const calls = netlist
      .split("\n")
      .filter(
        (line) => /^X/iu.test(line) && line.split(/\s+/u).includes(master),
      );
    expect(calls).toHaveLength(count);
  });
}
