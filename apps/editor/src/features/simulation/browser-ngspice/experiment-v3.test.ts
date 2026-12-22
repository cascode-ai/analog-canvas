import { describe, expect, it } from "vitest";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { liveAgentEditor } from "../../../agent/live-agent-editor.test-support";
import { BrowserSimulationSession } from "../browser-simulation-session";
import { BROWSER_NGSPICE_PROFILE as profile } from "./browser-ngspice-environment";
import { createBrowserNgspiceRunner } from "./browser-ngspice-runner";
import {
  prepareFolderExecutionInput,
  routeNgspiceSimulationRequest,
  type Prepared,
  type SimulationSpecReport,
} from "@icm/simulation-service";
import ota from "../../../examples/five-transistor-ota-sky130.icproj.json";
import experiment from "../../../../../../fixtures/netlists/native-ota-library/experiment-v3.json";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { inProcessWorker } from "./browser-ngspice.test-support";

function example() {
  const project = parseProject(JSON.stringify(ota));
  const folder = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  const file = (path: string) =>
    folder.input.files.find((f) => f.path === path)!;
  const config = file(folder.input.configPath);
  config.text = JSON.stringify(experiment);
  const entry = file(folder.input.entry);
  const native = entry.text;
  entry.text = native.replace(/^\.(?:lib|option) .*\n/gmu, "");
  const executor = createBrowserNgspiceExecutor(inProcessWorker);
  async function prepare() {
    const saved = parseProject(serializeProject(project));
    return prepareFolderExecutionInput(
      saved,
      saved.simulationFolders.find((f) => f.id === folder.id)!,
      undefined,
      executor.capabilities,
    );
  }
  return { project, folder, entry, native, config, prepare, executor };
}

describe("saved SKY130 v3 experiment", () => {
  it(
    "preserves a native program while withholding unknown temperature and solver values",
    { timeout: 30000 },
    async () => {
      const { entry, config, prepare, executor } = example();
      config.text = JSON.stringify({
        version: 3,
        environment: { profileId: profile.id },
      });
      entry.text = entry.text.replace("ac dec", "set temp = 30\nac dec");
      const prepared = await prepare();
      if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
      const { result } = await executor.execute(
        prepared.input,
        crypto.randomUUID(),
      );
      expect(result.outcome, result.log).toEqual({ status: "completed" });
      expect(prepared.input.preparedDeck).toContain("set temp = 30\nac dec");
      expect(prepared.input.environment.temperatureC).toBeUndefined();
      expect(prepared.experiment).toMatchObject({
        simulatorSource: "Profile " + profile.id,
        circuit: { parasitics: { mode: "unknown" } },
        models: [
          { source: "Profile " + profile.id + " default", section: "tt" },
        ],
        settings: {
          temp: { value: null, source: "run.cir:7" },
          reltol: { value: null, source: "ngspice default" },
        },
      });
    },
  );
  it(
    "separates the native transient output interval, maximum internal step and observed time grid",
    { timeout: 30000 },
    async () => {
      const { entry, prepare, executor } = example();
      entry.text =
        entry.text.slice(0, entry.text.indexOf(".control")) +
        ".control\nset filetype=ascii\ntran 20n 2u 0 5n\nwrite out.raw v(vinp) v(vout)\n.endc\n.end\n";
      const prepared = await prepare();
      if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
      const { result } = await executor.execute(
        prepared.input,
        crypto.randomUUID(),
      );
      expect(result.outcome, result.log).toEqual({ status: "completed" });
      const tran = result.data?.analyses.find((a) => a.analysis === "tran");
      if (!tran) throw Error(result.log);
      const steps = tran.timeSeconds
        .slice(1)
        .map((t, i) => t - tran.timeSeconds[i]!);
      expect(steps.length).toBeGreaterThan(400);
      expect(Math.max(...steps)).toBeLessThanOrEqual(5.001e-9);
      expect(Math.min(...steps)).toBeLessThan(1e-9);
      expect(prepared.experiment?.transients).toEqual([
        {
          source: "run.cir:5",
          outputIntervalSeconds: 2e-8,
          maximumStepSeconds: 5e-9,
        },
      ]);
    },
  );
  it(
    "runs the same frozen TT AC input through the Editor and Agent and matches the #3056 reference",
    { timeout: 60000 },
    async () => {
      const { project, entry, folder } = example();
      entry.text = entry.text.replace(
        ".control",
        "* @spec measure_ac_gain_1k > 0 unit=dB\n* @spec measure_ac_ugf > 0 unit=Hz\n.control",
      );
      const saved = parseProject(serializeProject(project));
      const runner = createBrowserNgspiceRunner(profile, inProcessWorker);
      const fetcher: typeof fetch = async (input, init) =>
        (await routeNgspiceSimulationRequest(
          new Request(new URL(String(input), "http://local"), init),
          runner,
          profile,
        )) ?? Response.error();
      const editor = liveAgentEditor({
        project: saved,
        simulationService: fetcher,
      });
      const panel = new BrowserSimulationSession({
        owner: "human",
        getProject: () => saved,
        getProjectSessionId: () => "test",
        fetch: fetcher,
      });
      try {
        const source = {
          kind: "project-folder",
          expectedStructureRevision: saved.structureRevision,
          folderId: folder.id,
        } as const;
        const gui = await panel.handle({ operation: "prepare", source });
        if (!gui.ok || !("prepared" in gui)) throw Error(JSON.stringify(gui));
        await editor.client.connect("session-1.code");
        const agent = await editor.client.simulationResource({
          apiVersion: "3.0",
          requestId: "prepare",
          operation: "prepare",
          source,
        });
        if (!agent.ok || !("prepared" in agent))
          throw Error(JSON.stringify(agent));
        expect(agent.prepared.digest).toBe(gui.prepared.digest);
        const start = (p: Prepared) =>
          ({ operation: "start", preparedId: p.id, digest: p.digest }) as const;
        const first = await panel.handle(start(gui.prepared), "panel");
        if (!first.ok || !("run" in first)) throw Error(JSON.stringify(first));
        const human = await panel.handle(
          { operation: "read", runId: first.run.id },
          "read",
          { waitMs: 20000 },
        );
        if (!human.ok || !("run" in human)) throw Error(JSON.stringify(human));
        const run = await editor.client.simulationResource({
          apiVersion: "3.0",
          requestId: "start",
          ...start(agent.prepared),
          waitMs: 20000,
        });
        if (!run.ok || !("run" in run)) throw Error(JSON.stringify(run));
        expect(run.run.result?.outcome, JSON.stringify(run.run.error)).toEqual({
          status: "completed",
        });
        expect(run.run.result?.metadata).toEqual(human.run.result?.metadata);
        const artifact = async (name: string) => {
          const ref = human.run.artifacts.find((a) => a.name === name);
          if (!ref) throw Error("Missing " + name);
          const read = await panel.files.readArtifact(ref.id);
          if (!read.ok) throw Error(read.error.message);
          expect(run.run.artifacts.find((a) => a.name === name)).toBeDefined();
          return JSON.parse(read.text);
        };
        const specs: SimulationSpecReport = await artifact("specs.json");
        const reading = (name: string) =>
          specs.results.find((r) => r.name === name)?.value ?? NaN;
        const gain = reading("measure_ac_gain_1k");
        const crossing = reading("measure_ac_ugf");
        expect(specs.inputDigest).toBe(agent.prepared.digest);
        expect(run.run.details?.specs?.passed).toBe(2);
        expect(Math.abs(gain - 41.59247)).toBeLessThanOrEqual(0.1);
        expect(Math.abs(crossing / 36420930 - 1)).toBeLessThanOrEqual(0.01);
        const resolution = await artifact("experiment-resolution.json");
        expect(resolution.declared).toEqual(experiment);
        expect(resolution.models[0]).toMatchObject({
          section: "tt",
          sha256: experiment.environment.models[0]!.dependencySha256,
        });
        expect(run.run.result?.metadata.environment.models?.contentSha256).toBe(
          profile.browser!.models.contentSha256,
        );
        expect(profile.browser!.models.contentSha256).not.toBe(
          resolution.models[0].sha256,
        );
        expect(
          agent.prepared.artifacts.find(
            (a) => a.name === "experiment-resolution.json",
          )?.sha256,
        ).toEqual(
          gui.prepared.artifacts.find(
            (a) => a.name === "experiment-resolution.json",
          )?.sha256,
        );
      } finally {
        await panel.clear();
        await editor.simulationHost?.clear();
      }
    },
  );
  it.each([
    ["missing", "XDUT", "include", "missing"],
    ["wrong target", "other", "include", "target"],
    ["unsupported binding", "XDUT", "replace", "unsupported"],
    ["duplicate", "XDUT", "include", "twice"],
  ])(
    "refuses %s external parasitics without falling back to the schematic",
    async (reason, target, load, expected) => {
      const { prepare, config, folder, entry } = example();
      const parasitics = { mode: "external", file: "pex.spice", target, load };
      config.text = JSON.stringify({
        ...experiment,
        circuit: { ...experiment.circuit, parasitics },
      });
      if (reason !== "missing")
        folder.input.files.push({
          path: "pex.spice",
          text: "Cextra vout 0 1p\n",
        });
      if (reason === "duplicate")
        entry.text = entry.text.replace(
          ".control",
          '.include "pex.spice"\n.include "pex.spice"\n.control',
        );
      const result = await prepare();
      if (result.ok) throw Error("Ran without validated parasitics");
      expect(result.error.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "SIMULATION_PARASITICS_INVALID",
          message: expect.stringMatching(new RegExp(expected, "iu")),
        }),
      );
    },
  );
  it.each([
    ["testbench.entry", "other.cir"],
    ["circuit.topCellId", "missing"],
    ["circuit.netlist", "other.spice"],
    ["circuit.dutInstance", "CL"],
    ["environment.models.0.id", "other"],
    ["environment.models.0.file", "other.lib"],
    ["environment.models.0.dependencySha256", "1".repeat(64)],
  ])("checks %s against its saved owner", async (field, value) => {
    const { prepare, config } = example();
    const declared = JSON.parse(config.text);
    const parts = field.split(".");
    const key = parts.pop()!;
    parts.reduce((item, part) => item[part], declared)[key] = value;
    config.text = JSON.stringify(declared);
    const result = await prepare();
    if (result.ok) throw Error("Prepared a different experiment");
    expect(result.error.diagnostics).toContainEqual(
      expect.objectContaining({ path: "experiment.json", field }),
    );
  });
  it.each([
    [".opt temp=50", "temperatureC"],
    [".opti reltol=1u", "solver.reltol"],
    [
      ".subckt child p n\n.option temp=50\nRtest p n 1g\n.ends child\nXtest vout 0 child",
      "temperatureC",
    ],
    [".option temp=25", "temperatureC"],
    [".temp 29\n.temp 27", "temperatureC"],
    [".options reltol=1u", "solver.reltol"],
    [".option abstol={eps}", "solver.abstol"],
    ['.lib "models/sky130.lib.spice" ss', "models.0.section"],
    [".if (x)\n.temp 27\n.endif", "temperatureC"],
  ])(
    "refuses a conflicting or ambiguous %s before execution and locates both owners",
    async (line, field) => {
      const { prepare, entry } = example();
      entry.text = entry.text.replace(".control", line + "\n.control");
      const result = await prepare();
      if (result.ok) throw Error("Ambiguous deck prepared");
      const message = result.error.diagnostics
        ?.map((d) => d.message)
        .join("\n");
      expect(message).toContain("experiment.json#environment." + field);
      expect(message).toMatch(/run\.cir:\d+/u);
      expect(message).toMatch(/remove|change/iu);
    },
  );
  it.each([
    [
      ".lib models/sky130.lib.spice tt\n.lib models/sky130.lib.spice tt",
      "repeated",
    ],
    [".if (use_tt)\n.lib models/sky130.lib.spice tt\n.endif", "conditional"],
    ['.include "circuit.spice"', "once"],
  ])(
    "refuses ambiguous native loads even with no JSON library override (%s)",
    async (line, reason) => {
      const { prepare, config, entry } = example();
      config.text = JSON.stringify({
        ...experiment,
        environment: { profileId: profile.id },
      });
      entry.text = entry.text.replace(".control", line + "\n.control");
      const result = await prepare();
      if (result.ok) throw Error("Prepared ambiguous native loads");
      expect(
        result.error.diagnostics?.map((d) => d.message).join("\n"),
      ).toMatch(new RegExp(reason, "iu"));
    },
  );
  it.each([
    ['.lib "circuit.spice" tt', true],
    ['.if (0)\n.include "circuit.spice"\n.endif', false],
  ] as const)(
    "never attributes a fixture to an unverified load (%s)",
    async (load, assertCircuit) => {
      const { entry, config, prepare } = example();
      if (!assertCircuit)
        config.text = JSON.stringify({
          version: 3,
          environment: experiment.environment,
        });
      entry.text = entry.text.replace('.include "circuit.spice"', load);
      const result = await prepare();
      if (result.ok) throw Error("Prepared a deck missing its claimed fixture");
      expect(result.error.diagnostics).toContainEqual(
        expect.objectContaining({
          field: "circuit.netlist",
          message: expect.stringContaining("circuit.spice"),
        }),
      );
    },
  );
  it("compares literal native temperatures after an earlier symbolic value", async () => {
    const { prepare, config, entry } = example();
    config.text = JSON.stringify({
      version: 3,
      environment: { profileId: profile.id },
    });
    entry.text = entry.text.replace(
      ".control",
      ".param n=27\n.option temp={n}\n.temp 20\n.temp 30\n.control",
    );
    const result = await prepare();
    if (result.ok)
      throw Error("Contradictory literal temperatures were not refused");
    const messages = result.error.diagnostics?.map((d) => d.message).join("\n");
    expect(messages).toContain("run.cir:5");
    expect(messages).toContain("run.cir:6");
  });
  it("diagnoses normalized duplicates in reachable files and keeps one native setting", async () => {
    const { prepare, entry, native, folder } = example();
    entry.text = native.replace(/^\.option .*$/mu, '.include "solver.inc"');
    folder.input.files.push({
      path: "solver.inc",
      text: ".TEMP 27\n.options RELTOL = 10n abstol=1p vntol=100p\n",
    });
    const result = await prepare();
    if (!result.ok) throw Error(JSON.stringify(result.error));
    expect(result.input.preparedDeck).toBe(entry.text);
    expect(result.input.files.map((f) => f.path)).not.toContain(
      "canvas-experiment.inc",
    );
    expect(result.warnings.join("\n")).toMatch(
      /solver\.inc:2.*experiment\.json.*solver\.reltol/u,
    );
    expect(result.warnings.join("\n")).toContain("run.cir:2");
    expect(result.experiment?.settings.reltol).toMatchObject({
      value: 1e-8,
      source: "solver.inc:2",
    });
  });
  it("prepares the declared model and solver with the drawn OTA fixture, without touching the native program", async () => {
    const { prepare, entry, folder } = example();
    const before = structuredClone(folder);
    const prepared = await prepare();
    if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
    expect(prepared.input.environment).toMatchObject({
      corner: "tt",
      temperatureC: 27,
    });
    expect(prepared.input.preparedDeck).toContain(
      entry.text.slice(entry.text.indexOf(".control")),
    );
    expect(prepared.input.preparedDeck).toContain(
      '.include "canvas-experiment.inc"',
    );
    const generated = prepared.input.files.find(
      (f) => f.path === "canvas-experiment.inc",
    )!;
    expect(generated.text).toContain('.lib "models/sky130.lib.spice" tt');
    expect(generated.text).toContain(
      ".option temp=27 reltol=1e-8 abstol=1e-12 vntol=1e-10",
    );
    expect(prepared.experiment).toMatchObject({
      entry: "run.cir",
      circuit: {
        topCellId: "document-ota-5t-testbench",
        dutInstance: "XDUT",
        netlist: "circuit.spice",
        fixture: expect.arrayContaining([
          expect.objectContaining({
            instanceId: "VDD",
            card: expect.stringMatching(/\b1\.8\b/u),
          }),
          expect.objectContaining({
            instanceId: "IBIAS",
            card: expect.stringMatching(/\b15u\b/u),
          }),
          expect.objectContaining({
            instanceId: "CL",
            card: expect.stringMatching(/\b1p\b/u),
          }),
        ]),
      },
    });
    expect(folder).toEqual(before);
  });
});
