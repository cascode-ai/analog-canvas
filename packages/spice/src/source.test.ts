import { describe, expect, it } from "vitest";

import { createSourceBundle } from "./source.js";

const encoder = new TextEncoder();
const input = (path: string, text: string) => ({
  path,
  bytes: encoder.encode(text),
});

describe("SPICE SourceBundle", () => {
  it("retains exact text and source spans across continuations", async () => {
    const text =
      "\ufeff.subckt cell A B\r\nR0 A B 1k\r\n+ tc=1\r\n.ends cell\r\n";
    const bundle = await createSourceBundle(
      [{ path: "circuit.spi", bytes: encoder.encode(text) }],
      "circuit.spi",
    );
    expect(bundle.diagnostics).toEqual([]);
    expect(bundle.files[0]!.encoding).toBe("utf-8-bom");
    const entry = bundle.files.find((file) => file.id === bundle.entryFileId);
    expect(entry?.text).toBe(text.slice(1));
    const resistor = bundle.syntaxFiles[0]!.logicalLines[1]!;
    expect(resistor.text).toBe("R0 A B 1k tc=1");
    expect(resistor.rawText).toBe("R0 A B 1k\r\n+ tc=1");
    expect(resistor.physicalLines).toEqual([2, 3]);
    expect(resistor.sourceRef).toEqual({
      fileId: bundle.entryFileId,
      start: { offset: 18, line: 2, column: 1 },
      end: { offset: 35, line: 3, column: 7 },
    });
  });

  it("resolves local includes and suppresses duplicates", async () => {
    const bundle = await createSourceBundle(
      [
        input("circuit.spi", '.include "models.inc"\n.include models.inc\n'),
        input("models.inc", ".model dtest D (is=1e-15)\n"),
        input("unused.spi", ".subckt unused A B\n.ends unused\n"),
      ],
      "circuit.spi",
    );
    expect(bundle.files.map((file) => file.path)).toEqual([
      "circuit.spi",
      "models.inc",
    ]);
    expect(bundle.dependencies.map((item) => item.status)).toEqual([
      "resolved",
      "duplicate",
    ]);
    expect(bundle.diagnostics.map((item) => item.code)).toEqual([
      "SPICE_SOURCE_INCLUDE_DUPLICATE",
    ]);
  });

  it("warns where the title line is a part, not where it is words", async () => {
    const titled = async (title: string) =>
      (
        await createSourceBundle(
          [input("a.sp", `${title}\nR2 b 0 2k\n`)],
          "a.sp",
        )
      ).diagnostics.map(({ code }) => code);
    for (const part of ["R1 a b 1k", "M1 d g 0 0 nch w=1u", "V1 a 0 DC 1"])
      expect(await titled(part)).toEqual(["SPICE_SYNTAX_TITLE_IS_PART"]);
    for (const words of [
      "RC low-pass filter",
      "R2R ladder DAC core",
      "MOSFET amplifier with current mirror load",
      "* R1 a b 1k",
    ])
      expect(await titled(words)).toEqual([]);
  });

  it("reads an included file's first line, which is no title", async () => {
    const bundle = await createSourceBundle(
      [
        input("a.sp", "* a\n.include caps.inc\n.include notes.inc\n"),
        input("caps.inc", "C1 a 0 1p\nC2 b 0 1p\n"),
        input("notes.inc", "Shared parts\nC3 b 0 1p\n"),
      ],
      "a.sp",
    );
    expect(bundle.diagnostics).toEqual([]);
    expect(
      bundle.syntaxFiles.flatMap(({ statements }) =>
        statements.flatMap((item) =>
          item.kind === "instance" ? [item.name] : [],
        ),
      ),
    ).toEqual(["C1", "C2", "C3"]);
  });

  it("reports missing, cyclic, and root-escaping includes", async () => {
    const missing = await createSourceBundle(
      [input("circuit.spi", ".include absent.inc\n")],
      "circuit.spi",
    );
    expect(missing.dependencies[0]!.status).toBe("missing");
    expect(missing.diagnostics[0]!.sourceRef?.start.line).toBe(1);

    const cycle = await createSourceBundle(
      [input("a.spi", ".include b.spi\n"), input("b.spi", ".include a.spi\n")],
      "a.spi",
    );
    expect(cycle.dependencies.map((item) => item.status)).toEqual([
      "resolved",
      "cycle",
    ]);
    expect(
      cycle.diagnostics.some(
        (item) => item.code === "SPICE_SOURCE_INCLUDE_CYCLE",
      ),
    ).toBe(true);

    const denied = await createSourceBundle(
      [
        input("root/circuit.spi", ".include ../outside.inc\n"),
        input("outside.inc", ".model dtest D\n"),
      ],
      "root/circuit.spi",
    );
    expect(denied.dependencies[0]!.status).toBe("denied");
    expect(denied.files.map((file) => file.path)).toEqual(["root/circuit.spi"]);
  });

  it("keeps an absolute, drive or URL library external and unread", async () => {
    const bundle = await createSourceBundle(
      [
        input(
          "circuit.spi",
          [
            '.lib "/pdk/models/toplevel.scs" tt',
            '.include "C:/pdk/extra.sp"',
            '.include "https://example.com/models.sp"',
            "",
          ].join("\n"),
        ),
      ],
      "circuit.spi",
    );
    expect(bundle.dependencies.map((item) => item.status)).toEqual([
      "external",
      "external",
      "external",
    ]);
    expect(bundle.dependencies[0]).toMatchObject({
      requestedPath: "/pdk/models/toplevel.scs",
      section: "tt",
      resolvedPath: null,
    });
    expect(
      bundle.diagnostics.map(({ code, severity }) => [code, severity]),
    ).toEqual([
      ["SPICE_SOURCE_INCLUDE_EXTERNAL", "warning"],
      ["SPICE_SOURCE_INCLUDE_EXTERNAL", "warning"],
      ["SPICE_SOURCE_INCLUDE_EXTERNAL", "warning"],
    ]);
    expect(bundle.diagnostics[0]!.sourceRef?.start.line).toBe(1);
    expect(bundle.files.map((file) => file.path)).toEqual(["circuit.spi"]);
  });
});
