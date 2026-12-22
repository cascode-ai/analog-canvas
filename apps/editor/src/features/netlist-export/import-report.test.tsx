import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { buildImportReport } from "./import-report";
import { ImportReportSection } from "./import-report-section";
import { importNetlistSources } from "./netlist-source-import";

async function report(path: string, text: string) {
  const result = await importNetlistSources(
    [{ path, bytes: new TextEncoder().encode(text) }],
    path,
  );
  return {
    status: result.status,
    ...buildImportReport(path, result.diagnostics, result, result.ledger),
  };
}

describe("import report", () => {
  it("lists every error of a refused deck at its line, in plain words", async () => {
    const { status, findings } = await report(
      "bad.sp",
      "* bad\nR1 a b\nR2 a b 1k\nR2 b c 2k\nQ9 c b\n",
    );
    expect(status).toBe("refused");
    expect(findings.map(({ severity, at }) => [severity, at])).toEqual([
      ["error", "bad.sp:2"],
      ["error", "bad.sp:5"],
      ["error", "bad.sp:4"],
    ]);
    expect(findings[0]!.text).toBe("R instance requires 2 nodes and a value");
    expect(JSON.stringify(findings)).not.toMatch(/\\"code\\"|"path"/u);
  });

  it("puts errors ahead of warnings", async () => {
    const { findings } = await report(
      "mixed.sp",
      "* mixed\nM1 d g 0 0 absent w=1u\nR2 a b\n",
    );
    expect(findings.map(({ severity }) => severity)).toEqual([
      "error",
      "warning",
    ]);
  });

  it("names a Spectre file's own line", async () => {
    const { status, findings } = await report(
      "stage.scs",
      "simulator lang=spectre\nM1 (d g 0 0) absent w=1u\nR1 (a b) resistor r=1k q=2\n",
    );
    expect(status).toBe("refused");
    expect(findings[0]).toMatchObject({ severity: "error", at: "stage.scs:3" });
  });

  it("lists what the drawing leaves out, not the title or the end", async () => {
    const { status, findings, keptOut } = await report(
      "rc.sp",
      "* rc\nR1 a b 1k\nC1 b 0 1n\n.ac dec 10 1 1g\n.control\nrun\n.endc\n.end\n",
    );
    expect(status).toBe("imported");
    expect(findings).toEqual([]);
    expect(keptOut.map(({ text }) => text)).toContain(".ac dec 10 1 1g");
    expect(keptOut.map(({ text }) => text)).not.toContain(".end");
  });

  it("has nothing to say of a clean subcircuit", async () => {
    const { findings, keptOut } = await report(
      "div.sp",
      ".subckt div a b\nR1 a b 1k\n.ends\n",
    );
    expect([...findings, ...keptOut]).toEqual([]);
  });

  it("folds a long list and counts it", () => {
    const line = (n: number) => ({
      severity: "error" as const,
      text: `Problem ${n}`,
      at: `a.sp:${n}`,
    });
    const markup = renderToStaticMarkup(
      <ImportReportSection
        report={{
          entryPath: "a.sp",
          findings: Array.from({ length: 11 }, (_, n) => line(n)),
          keptOut: [],
        }}
      />,
    );
    expect(markup).toContain("a.sp · 11 errors");
    expect(markup).toContain("<summary>3 more</summary>");
    expect(markup.indexOf("Problem 7")).toBeLessThan(
      markup.indexOf("<details"),
    );
    expect(markup.indexOf("Problem 8")).toBeGreaterThan(
      markup.indexOf("<details"),
    );
  });
});
