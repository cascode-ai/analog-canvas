import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createExternalSubcircuitInstance } from "@icm/edit-engine";
import {
  createEmptyDocument,
  createEmptyProject,
  type CircuitProject,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { createDefaultNetlistExportPreferences } from "./netlist-export-preferences";
import { NetlistCodePanel, netlistIssueTarget } from "./netlist-code-panel";

// SSR returns the lazy fallback immediately. Wait for its imports before teardown.
afterAll(async () => vi.dynamicImportSettled());

function renderNetlist(project: CircuitProject) {
  return renderToStaticMarkup(
    <NetlistCodePanel
      project={project}
      format="spice"
      namingProfile="native"
      profiles={createDefaultNetlistExportPreferences().profiles}
      selectedProcess="abstract"
      onProcessChange={vi.fn()}
      onDeviceTargetChange={vi.fn()}
      onModeChange={vi.fn()}
      onApply={vi.fn()}
      onFocusInstance={vi.fn()}
      onNavigateDiagnostic={vi.fn()}
      result={createDesignNetlistExport(project, { format: "spice" })}
      onRefresh={vi.fn()}
      onReset={vi.fn()}
      onCopy={vi.fn()}
      configurationError={null}
    />,
  );
}

describe("live netlist controls", () => {
  it("offers the RNL modes beside SPICE and SCS, and shows one read-only", () => {
    const project = createEmptyProject("project", "Project");
    const markup = renderToStaticMarkup(
      <NetlistCodePanel
        project={project}
        result={createDesignNetlistExport(project, { format: "spice" })}
        onRefresh={vi.fn()}
        format="spice"
        rnl
        namingProfile="native"
        profiles={createDefaultNetlistExportPreferences().profiles}
        selectedProcess="abstract"
        onProcessChange={vi.fn()}
        onDeviceTargetChange={vi.fn()}
        onModeChange={vi.fn()}
        onApply={vi.fn()}
        onFocusInstance={vi.fn()}
        onReset={vi.fn()}
        onCopy={vi.fn()}
        configurationError={null}
      />,
    );
    for (const label of ["SPICE", "SCS", "SPICE+RNL", "Spectre+RNL"])
      expect(markup).toContain(`>${label}</option>`);
    expect(markup).toContain('value="spice+rnl" selected=""');
    // The runtime writes after the first paint; the editable code is gone.
    expect(markup).toContain('aria-label="RNL netlist"');
    expect(markup).toContain("Writing RNL…");
    expect(markup).not.toContain('aria-label="Netlist code"');
  });

  it("lists every blocking finding, each with the part it names", () => {
    const project = createEmptyProject("project", "Project");
    for (const [index, [id, symbolId]] of (
      [
        ["D1", "unit-delay"],
        ["I1", "integrator"],
      ] as const
    ).entries())
      project.documents[0]!.instances.push({
        id,
        reference: id,
        symbolId,
        placement: {
          position: { x: 100 + index * 200, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      });
    const markup = renderNetlist(project);
    expect(markup).toContain('data-testid="netlist-issues"');
    expect(markup).toContain("2 issues");
    expect(markup.match(/data-testid="netlist-issue"/gu)).toHaveLength(2);
    expect(markup).toContain(
      "Symbol unit-delay has no reviewed netlist definition",
    );
    expect(markup).toContain(
      "Symbol integrator has no reviewed netlist definition",
    );
    expect(markup).toContain('<span class="netlist-issue-target">D1</span>');
    expect(markup).toContain('<span class="netlist-issue-target">I1</span>');
  });

  it("shows the placed caller of a missing model body while the structural netlist stays valid", () => {
    const project = createEmptyProject("project", "Project");
    const definition = {
      id: "private",
      name: "private_gain",
      interfaceStatus: "declared" as const,
      terminals: [{ id: "a", name: "A", direction: "input" as const }],
      formalParameters: [],
      implementation: { kind: "placeholder" as const },
    };
    project.externalSubcircuitDefinitions.push(definition);
    const document = project.documents[0]!;
    document.instances.push(
      createExternalSubcircuitInstance("X1", definition, {
        position: { x: 100, y: 100 },
        rotation: 0,
        mirror: "none",
      }),
    );
    document.noConnects.push({
      id: "nc",
      endpoint: { kind: "terminal", instanceId: "X1", pinName: "A" },
    });
    const markup = renderNetlist(project);
    expect(markup).toContain("1 warning");
    expect(markup).toContain(
      "External model private_gain is an unimplemented placeholder",
    );
    expect(markup).toContain('<span class="netlist-issue-target">X1</span>');
    expect(markup).not.toContain('aria-invalid="true"');
  });

  it("names a finding's part, pin and Cell", () => {
    const project = createEmptyProject("project", "Project");
    const child = createEmptyDocument("child", "Bias");
    child.instances.push({
      id: "M1",
      reference: "M7",
      symbolId: "nmos",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    project.documents.push(child);
    const locator = {
      documentId: "child",
      hierarchyPath: [],
      kind: "terminal" as const,
      objectId: "M1",
      endpoint: { kind: "terminal" as const, instanceId: "M1", pinName: "G" },
    };
    expect(netlistIssueTarget(project, locator, project.topDocumentId)).toBe(
      "M7.G in Bias",
    );
    expect(
      netlistIssueTarget(
        project,
        {
          documentId: "child",
          hierarchyPath: [],
          kind: "instance",
          objectId: "M1",
        },
        "child",
      ),
    ).toBe("M7");
    expect(
      netlistIssueTarget(
        project,
        { documentId: "child", hierarchyPath: [], kind: "net", objectId: "n" },
        "child",
      ),
    ).toBeNull();
  });
});
