import { existsSync, readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importSpiceSources } from "@icm/spice";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createSimulationFolder } from "@icm/model";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import {
  inProcessWorker,
  installedProcesses,
} from "./browser-ngspice.test-support";

interface ProcessReference {
  readonly master: string;
  readonly profileId: string;
  readonly section: string;
  /** Instances authored independently of the editor. */
  readonly circuit: string;
  readonly stimulus: string;
  readonly expected: readonly {
    readonly probe: string;
    readonly ac?: { frequencyHz: number; component: "real" | "imag" };
    readonly value: number;
    readonly absoluteTolerance: number;
    readonly relativeTolerance: number;
  }[];
}

const root = new URL(
  "qualification/fixtures/process-references/",
  installedProcesses,
);
const references = existsSync(root)
  ? readdirSync(root).filter((name) => name.endsWith(".json"))
  : [];
const selected = process.env.ANALOG_CANVAS_PDK_DEVICE;
const processId = process.env.ANALOG_CANVAS_PDK_PROCESS;
const cases = references
  .filter((name) => !processId || name === processId + ".json")
  .flatMap(
    (name) =>
      JSON.parse(
        readFileSync(new URL(name, root), "utf8"),
      ) as ProcessReference[],
  )
  .filter(({ master }) => !selected || master === selected);

if (selected || processId)
  it("finds independent evidence for the requested selection", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

it.each(cases)(
  "qualifies $master at $section using the normal Canvas call",
  async (reference) => {
    const project = await importSpiceSources(
      [
        {
          path: "circuit.sp",
          bytes: new TextEncoder().encode(
            "Process qualification\n" + reference.circuit + "\n.end\n",
          ),
        },
      ],
      "circuit.sp",
    );
    expect(
      project.diagnostics.filter(({ severity }) => severity === "error"),
    ).toEqual([]);
    const design = parseProject(serializeProject(project.project!));
    const folder = createSimulationFolder({
      id: "package-reference",
      name: reference.master,
      engine: "ngspice",
      profileId: reference.profileId,
      documentId: design.topDocumentId,
    });
    folder.input.files.find(({ path }) => path === folder.input.entry)!.text =
      'Process qualification\n.include "circuit.spice"\n' +
      reference.stimulus +
      "\n.end\n";
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const prepared = await prepareFolderExecutionInput(
      design,
      folder,
      await executor.capabilities(reference.profileId),
      undefined,
      {
        environment: { corner: reference.section },
      },
    );
    if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
    expect(prepared.input.netlist).toContain(reference.master);
    const measured = await executor.execute(
      prepared.input,
      crypto.randomUUID(),
    );
    expect(measured.result.outcome, measured.result.log).toEqual({
      status: "completed",
    });
    const operatingPoint = measured.result.data?.analyses.find(
      (analysis) => analysis.analysis === "op",
    );
    const ac = measured.result.data?.analyses.find(
      (analysis) => analysis.analysis === "ac",
    );
    expect(reference.expected.length).toBeGreaterThan(0);
    for (const point of reference.expected) {
      const got = point.ac
        ? ac?.probes.find(({ name }) => name === point.probe)?.[
            point.ac.component
          ][ac.frequencyHz.indexOf(point.ac.frequencyHz)]
        : operatingPoint?.probes.find(({ name }) => name === point.probe)
            ?.value;
      expect(Number.isFinite(got), point.probe).toBe(true);
      expect(
        Math.abs(Number(got) - point.value),
        point.probe,
      ).toBeLessThanOrEqual(
        point.absoluteTolerance +
          Math.abs(point.value) * point.relativeTolerance,
      );
    }
  },
  60_000,
);
