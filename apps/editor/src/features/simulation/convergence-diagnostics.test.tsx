// @vitest-environment jsdom
import { createEmptyProject } from "@icm/model";
import type { SimulationFileSourceMap } from "@icm/netlist";
import type { Prepared, Run } from "@icm/simulation-service/contract";
import { sha256 } from "@icm/simulation-service/files";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimeConvergenceDiagnostics } from "./convergence-diagnostics";
import { RuntimeDiagnosticsView } from "./runtime-diagnostics-view";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
});

describe("convergence-diagnostics and RuntimeDiagnosticsView (#2693)", () => {
  it("parses timestep too small, singular matrix, Homotopy failed, and floating node errors and maps them via signalTargets and sourceMaps with real SHA-256 digests", async () => {
    const project = createEmptyProject("conv-test", "Convergence Test");
    const doc = project.documents[0]!;
    doc.instances.push({
      id: "inst-m1",
      reference: "M1",
      symbolId: "nmos",
      placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    });
    doc.nets.push(
      { id: "net-out", terminals: [{ instanceId: "inst-m1", pinName: "D" }] },
      { id: "net-float", terminals: [{ instanceId: "inst-m1", pinName: "G" }] },
    );

    const prepared = {
      signalTargets: {
        "v(out)": [
          {
            rootDocumentId: doc.id,
            documentId: doc.id,
            netId: "net-out",
            occurrence: [],
          },
        ],
        "v(gate_float)": [
          {
            rootDocumentId: doc.id,
            documentId: doc.id,
            netId: "net-float",
            occurrence: [],
          },
        ],
      },
    } as unknown as Prepared;

    const includedDutText = [
      "* dut netlist",
      "M1 out gate_float 0 0 nmos_missing",
    ].join("\n");
    const authoredText = `${includedDutText}\n.tran 1n 100n\n`;
    const authoredDigest = await sha256(authoredText);
    const sourceMaps: SimulationFileSourceMap[] = [
      {
        path: "dut.cir",
        segments: [
          {
            startOffset: 0,
            endOffset: includedDutText.length,
            origin: { kind: "authored", path: "run.cir", startOffset: 0 },
          },
        ],
      },
    ];

    const run = {
      id: "run-fail-1",
      state: "finished",
      result: {
        diagnostics: [
          {
            severity: "error",
            text: "Error: singular matrix: check nodes unknown_n and out",
          },
          {
            severity: "error",
            text: "doAnalyses: TRAN: Timestep too small; time = 1.2e-08, timestep = 1.25e-21: trouble with nmos-instance m1",
          },
          {
            severity: "error",
            text: "Error: unknown model nmos_missing",
            location: { file: "/tmp/work/dut.cir", line: 2 },
          },
          {
            severity: "error",
            text: "Error: unknown model external_lib_issue",
            location: { file: "/opt/pdk/sky130.lib", line: 42 },
          },
        ],
        log: [
          "Warning: no DC path to ground at node gate_float",
          "Error: Homotopy failed during DC operating point",
        ].join("\n"),
      },
    } as unknown as Run;

    const mapped = resolveRuntimeConvergenceDiagnostics({
      run,
      prepared,
      project,
      activeDocumentId: doc.id,
      sourceMaps,
      preparedFileTexts: { "dut.cir": includedDutText },
      authoredFileTexts: { "run.cir": authoredText },
      authoredFileDigests: { "run.cir": authoredDigest },
    });

    const singular = mapped.find((d) => d.category === "singular-matrix")!;
    expect(singular.locator).toEqual({
      documentId: doc.id,
      hierarchyPath: [],
      kind: "net",
      objectId: "net-out",
    });

    const timestep = mapped.find((d) => d.category === "timestep")!;
    expect(timestep.locator).toEqual({
      documentId: doc.id,
      hierarchyPath: [],
      kind: "instance",
      objectId: "inst-m1",
    });

    const floating = mapped.find((d) => d.category === "floating-node")!;
    expect(floating.severity).toBe("warning");
    expect(floating.locator?.objectId).toBe("net-float");

    const homotopy = mapped.find((d) => d.category === "homotopy")!;
    expect(homotopy.title).toContain("homotopy");

    // Multi-file `dut.cir` resolves instance M1 AND real SHA-256 digest for `SourceCodePane.reveal`
    const deviceErr = mapped.find((d) => d.message.includes("nmos_missing"))!;
    expect(deviceErr.locator?.objectId).toBe("inst-m1");
    expect(deviceErr.source).toEqual({
      scope: "authored",
      path: "run.cir",
      textDigest: authoredDigest,
      startOffset: 14,
      endOffset: includedDutText.length,
      line: 2,
      column: 1,
    });

    // External unmapped PDK library file does NOT falsely fall back to `sourceMaps[0]`
    const externalErr = mapped.find((d) =>
      d.message.includes("external_lib_issue"),
    )!;
    expect(externalErr.source).toBeUndefined();

    // Clicking the diagnostic action buttons invokes onFocus & onSource
    const onFocus = vi.fn();
    const onSource = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    mountedContainer = container;
    const root = createRoot(container);
    mountedRoot = root;
    act(() => {
      root.render(
        <RuntimeDiagnosticsView
          diagnostics={mapped}
          onFocus={onFocus}
          onSource={onSource}
        />,
      );
    });

    const focusBtn = container.querySelector(
      `[data-testid="focus-runtime-diagnostic-${singular.id}"]`,
    ) as HTMLButtonElement;
    act(() => {
      focusBtn.click();
    });
    expect(onFocus).toHaveBeenCalledWith(singular.locator);

    const sourceBtn = container.querySelector(
      `[data-testid="source-runtime-diagnostic-${deviceErr.id}"]`,
    ) as HTMLButtonElement;
    act(() => {
      sourceBtn.click();
    });
    expect(onSource).toHaveBeenCalledWith(deviceErr.source);
  });
});
