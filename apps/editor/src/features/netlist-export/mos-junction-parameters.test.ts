import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildCommittedProjectConnectivityIndex,
  evaluateSubmissionGates,
  runErcChecks,
} from "@icm/derived";
import { parameterDisplayContract } from "@icm/devices";
import type { CircuitProject } from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import { liveAgentEditor } from "../../agent/live-agent-editor.test-support";
import { createPropertyEditPlanner } from "../properties/property-edit-planner";
import {
  importNetlistSources,
  type NetlistImportPolicy,
} from "./netlist-source-import";

function file(path: string, text: string) {
  return { path, bytes: new TextEncoder().encode(text) };
}

async function importSpice(text: string, policy?: NetlistImportPolicy) {
  const result = await importNetlistSources(
    [file("top.sp", text)],
    "top.sp",
    policy,
  );
  if (result.status !== "imported")
    throw new Error(JSON.stringify(result.diagnostics));
  return result.project;
}

function parameterFindings(project: CircuitProject) {
  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  return runErcChecks(
    project,
    buildCommittedProjectConnectivityIndex(project, resolver),
    resolver,
  ).filter(({ code }) =>
    [
      "ERC_UNKNOWN_DEVICE_PARAMETER",
      "ERC_UNVERIFIED_DEVICE_PARAMETERS",
    ].includes(code),
  );
}

describe("MOS junction parameters", () => {
  it("keeps continuous HV diffusion squares and asymmetric geometry through reopening", async () => {
    const project = await importSpice(`* continuous
Xhv d g s b sky130_fd_pr__pfet_g5v0d10v5 w=4 l=0.5 nf=2 ad=0 as=0.4 pd=2 ps=3 nrd=0 nrs={2+1}
.end`);
    const reopened = parseProject(serializeProject(project));
    expect(parameterFindings(reopened)).toEqual([]);
    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(reopened, { format });
      if (result.status !== "ready")
        throw new Error(JSON.stringify(result.diagnostics));
      expect(result.file.text).toMatch(
        /ad=0 as=0.4 pd=2 ps=3 nrd=0 nrs=.*2\s*\+\s*1/,
      );
    }
  });
  it.each(["nfet", "pfet"])(
    "recognizes omitted, zero and nonzero native SKY130 %s junctions after editing and reopening",
    async (polarity) => {
      const native = readFileSync(
        "packages/devices/src/processes/installed/qualification/netlists/sky130-core-junctions/reference.sp",
        "utf8",
      ).replaceAll("__nfet_", `__${polarity}_`);
      const { client, controller } = liveAgentEditor({
        project: await importSpice(native),
      });
      await client.connect("session-1.code");
      expect(
        await client.applyActions([
          {
            kind: "set-property",
            target: { kind: "instance", reference: "Xarea" },
            set: { m: "2" },
          },
        ]),
      ).toMatchObject({ ok: true });
      const reopened = parseProject(serializeProject(controller.project));
      expect(parameterFindings(reopened)).toEqual([]);
      for (const format of ["spice", "spectre"] as const) {
        const exported = createDesignNetlistExport(reopened, { format });
        if (exported.status !== "ready")
          throw new Error(JSON.stringify(exported.diagnostics));
        const calls = exported.file.text
          .split("\n")
          .filter((line) => /^(?:Xomit|Xzero|Xarea)\b/i.test(line));
        expect(calls).toHaveLength(3);
        for (const call of calls) {
          expect(call).toMatch(
            /^X(omit|zero|area) \(?d\1 g s b\)? sky130_fd_pr__/i,
          );
          expect(call).toMatch(/\bl=0\.15 w=1 nf=1\b/);
          const junctions = call.match(/\b(?:ad|as|pd|ps)=[^\s]+/g) ?? [];
          if (/^Xomit\b/i.test(call)) expect(junctions).toEqual([]);
          if (/^Xzero\b/i.test(call))
            expect(junctions).toEqual(["ad=0", "as=0", "pd=0", "ps=0"]);
          if (/^Xarea\b/i.test(call)) {
            expect(call).toMatch(/\bm=2\b/);
            expect(junctions).toEqual([
              "ad=0.29",
              "as=0.29",
              "pd=2.58",
              "ps=2.58",
            ]);
          }
        }
      }
      const edited = await client.applyActions([
        {
          kind: "set-property",
          target: { kind: "instance", reference: "Xarea" },
          set: { nf: "{fingers}", m: "{copies}", ad: "{area}" },
        },
      ]);
      expect(edited, JSON.stringify(edited)).toMatchObject({ ok: true });
      for (const format of ["spice", "spectre"] as const) {
        const result = createDesignNetlistExport(
          parseProject(serializeProject(controller.project)),
          { format },
        );
        if (result.status !== "ready")
          throw new Error(JSON.stringify(result.diagnostics));
        const call = result.file.text
          .split("\n")
          .find((line) => /^Xarea\b/i.test(line));
        expect(call).toMatch(
          /\bnf=\{?fingers\}? m=\{?copies\}? ad=\{?area\}?/i,
        );
      }
    },
  );

  it("preserves physical junction sizes when a designer changes the MOS master", async () => {
    const { client, controller } = liveAgentEditor({
      project: await importSpice(
        [
          "* Extracted diffusion dimensions in SI",
          ".subckt inv d g s b",
          "X1 d g s b sg13_lv_nmos w=1u l=150n ad=0.29p as={shared_area} pd=2.58u ps=0",
          ".ends inv",
        ].join("\n"),
      ),
    });
    await client.connect("session-1.code");
    const instanceId = controller.document.instances.find(
      (i) => i.reference === "X1",
    )!.id;
    const sky = { ad: "0.29", as: "{(shared_area) / 1p}", pd: "2.58", ps: "0" };
    const si = {
      ad: "2.9e-13",
      as: "{shared_area}",
      pd: "0.00000258",
      ps: "0",
    };
    for (const [model, expected] of [
      ["sky130_fd_pr__nfet_01v8", sky],
      ["NMOS", si],
      ["sky130_fd_pr__nfet_01v8", sky],
    ] as const) {
      expect(
        await client.applyActions([{ kind: "set-model", instanceId, model }]),
      ).toMatchObject({ ok: true });
      expect(
        controller.document.instances.find((i) => i.id === instanceId)?.netlist
          ?.parameters,
      ).toMatchObject(expected);
    }
  });

  it("edits native SG13G2 finger and multiplier expressions and reopens them", async () => {
    const project = await importSpice(
      [
        "* variable finger count",
        ".subckt top d g s b fingers=2 copies=2",
        "X1 d g s b sg13_lv_nmos w=1u l=150n ng=fingers m=copies",
        ".ends top",
      ].join("\n"),
    );
    const { client, controller } = liveAgentEditor({ project });
    await client.connect("session-1.code");
    expect(
      controller.document.instances.find((i) => i.reference === "X1")!.netlist!
        .parameters,
    ).toMatchObject({ ng: "{fingers}", m: "{copies}" });
    const edited = await client.applyActions([
      {
        kind: "set-property",
        target: { kind: "instance", reference: "X1" },
        set: { ng: "{2*fingers}", m: "{copies}" },
      },
    ]);
    expect(edited, JSON.stringify(edited)).toMatchObject({ ok: true });
    const reopened = parseProject(serializeProject(controller.project));
    for (const format of ["spice", "spectre"] as const) {
      const exported = createDesignNetlistExport(reopened, { format });
      if (exported.status !== "ready")
        throw new Error(JSON.stringify(exported.diagnostics));
      expect(exported.file.text).toMatch(
        /ng=\{?2\*fingers\}? m=\{?copies\}?/iu,
      );
    }
  });

  it("keeps extracted SG13G2 values through an edit and re-import without Gallery electrical errors", async () => {
    const junctions = {
      ad: "1.428e-13",
      as: "{2*1.258e-13}",
      pd: "1.52e-06",
      ps: "0",
    };
    const project = await importSpice(
      [
        "* Junction overrides from a layout",
        ".subckt inverter a y vp vn",
        "XMN y a vn vn sg13_lv_nmos w=420n l=130n ad=1.428e-13 as={2*1.258e-13} pd=1.52e-06 ps=0",
        "XMP y a vp vp sg13_lv_pmos w=840n l=130n ad=1.428e-13 as={2*1.258e-13} pd=1.52e-06 ps=0",
        ".ends inverter",
      ].join("\n"),
    );
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    expect(
      evaluateSubmissionGates(project, resolver).failures,
    ).not.toContainEqual(expect.objectContaining({ code: "erc-errors" }));

    const { client, controller } = liveAgentEditor({ project });
    const instance = controller.document.instances.find(
      ({ reference }) => reference === "XMN",
    )!;
    const planner = createPropertyEditPlanner({
      project,
      document: controller.document,
      resolver,
      routeGeometryRecords: [],
      setStatus() {},
    });
    const junctionFields = planner
      .propertyParametersForInstance(instance)
      .filter(({ key }) => Object.hasOwn(junctions, key));
    expect(junctionFields.map(({ key }) => key)).toEqual(
      Object.keys(junctions),
    );
    expect(
      junctionFields.every(({ definitionParameter }) => !definitionParameter),
    ).toBe(true);
    expect(
      parameterDisplayContract(instance, resolver).individual.map(
        ({ name }) => name,
      ),
    ).toEqual(["m"]);
    await client.connect("session-1.code");
    expect(
      await client.applyActions([
        {
          kind: "set-property",
          target: { kind: "instance", reference: "XMN" },
          set: { w: "500n" },
        },
      ]),
    ).toMatchObject({ ok: true });

    const reopened = parseProject(serializeProject(controller.project));
    const exported = createDesignNetlistExport(reopened, { format: "spice" });
    if (exported.status !== "ready")
      throw new Error(JSON.stringify(exported.diagnostics));
    const roundTrip = await importSpice(exported.file.text);
    const mos = roundTrip.documents.flatMap(({ instances }) =>
      instances.filter(
        ({ reference }) => reference === "XMN" || reference === "XMP",
      ),
    );
    expect(mos.map(({ netlist }) => netlist?.parameters)).toEqual([
      { w: "500n", l: "130n", ...junctions },
      { w: "840n", l: "130n", ...junctions },
    ]);

    expect(
      await client.applyActions([
        { kind: "set-model", instanceId: instance.id, model: "NMOS" },
      ]),
    ).toMatchObject({ ok: true });
    expect(
      controller.document.instances.find(({ id }) => id === instance.id)
        ?.netlist?.parameters,
    ).toMatchObject(junctions);
  });

  it.each(["Cell", "model source"])(
    "checks a MOS wrapper against its imported %s declaration",
    async (source) => {
      const project = await importSpice(
        [
          "* The source declares an extra trim and omits the perimeter",
          ".subckt inverter a y vss",
          "XMN y a vss vss sg13_lv_nmos w=420n l=130n ad=1p trim=2 pd=1u wl=1u",
          ".ends inverter",
          ".subckt sg13_lv_nmos d g s b w=350n l=340n ad=0 trim=0",
          "R1 d s 1Meg",
          ".ends sg13_lv_nmos",
        ].join("\n"),
        source === "model source"
          ? { libraryBodies: ["sg13_lv_nmos"] }
          : undefined,
      );
      expect(
        parameterFindings(project).map(({ code, parameters }) => [
          code,
          parameters.parameter,
        ]),
      ).toEqual([
        ["ERC_UNKNOWN_DEVICE_PARAMETER", "pd"],
        ["ERC_UNKNOWN_DEVICE_PARAMETER", "wl"],
      ]);
      const resolver = createProjectSymbolResolver(project, builtInSymbols);
      const caller = project.documents
        .flatMap(({ instances }) => instances)
        .find(({ reference }) => reference === "XMN")!;
      expect(
        parameterDisplayContract(caller, resolver).individual.map(
          ({ name }) => name,
        ),
      ).toContain("trim");
    },
  );

  it("lists unverified overrides together when the SG13G2 model source is unavailable", async () => {
    const project = await importSpice(
      [
        "* Both wrappers will be resolved by the simulator",
        ".subckt inverter a y vp vn",
        "XMN y a vn vn sg13_lv_nmos w=420n l=130n ad=1p wl=1u",
        "XMP y a vp vp sg13_lv_pmos w=840n l=130n as=2p process_flag=1",
        "XMSKY y a vn vn sky130_fd_pr__nfet_01v8 w=0.42 l=0.15 ad=0.29 as=0.29 pd=2.58 ps=2.58",
        ".ends inverter",
      ].join("\n"),
    );
    expect(parameterFindings(project)).toMatchObject([
      {
        code: "ERC_UNVERIFIED_DEVICE_PARAMETERS",
        severity: "info",
        gateEligible: false,
        message: expect.stringContaining(
          "XMN (sg13_lv_nmos) [wl] · XMP (sg13_lv_pmos) [process_flag]",
        ),
      },
    ]);
    const { client, controller } = liveAgentEditor({ project });
    await client.connect("session-1.code");
    expect(
      await client.applyActions([
        {
          kind: "set-model",
          instanceId: "XMSKY",
          model: "sky130_fd_pr__nfet_01v8",
        },
      ]),
    ).toMatchObject({ ok: true });
    expect(
      controller.document.instances.find(({ id }) => id === "XMSKY")?.netlist
        ?.parameters,
    ).toMatchObject({ ad: "0.29", as: "0.29", pd: "2.58", ps: "2.58" });
  });
});
