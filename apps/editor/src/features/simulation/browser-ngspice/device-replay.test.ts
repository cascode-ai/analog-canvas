// Adapted from analog-canvas-pdks 5f2733ec tools/native/browser.ts (AGPL-3.0-only).
import replays from "../../../../../../config/pdk-replays.json";
import { expect, it } from "vitest";
import { createSimulationFolder } from "@icm/model";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { BROWSER_NGSPICE_PROFILE as sky } from "./browser-ngspice-environment";
import { inProcessWorker, rawInput } from "./browser-ngspice.test-support";
import { importCircuit, exported } from "./gf180mcu.test-support";

const acFrequencies = new Map([
  ["ac lin 1 1Meg 1Meg", 1e6],
  ["ac lin 1 1000000 1000000", 1e6],
  ["ac lin 1 100000000 100000000", 1e8],
]);

const executor = createBrowserNgspiceExecutor(inProcessWorker);
for (const { environment, samples } of Object.values(replays)) {
  for (const row of samples) {
    it(
      row.id,
      async () => {
        const project = await importCircuit(row.source.split("\n"));
        const profileId = environment.profileId;
        const folder = createSimulationFolder({
          id: "native",
          name: row.id,
          documentId: project.topDocumentId,
          engine: "ngspice",
          profileId,
        });
        const stimulus = [
          row.stimulus,
          ".temp " + row.temperature,
          ".control",
          row.analysis,
          "write out.raw " + row.probe,
          ".endc",
          ".end",
          "",
        ].join("\n");
        folder.input.files.find((f) => f.path === folder.input.entry)!.text =
          'Replay\n.include "circuit.spice"\n' + stimulus;
        const prepared = await prepareFolderExecutionInput(
          project,
          folder,
          await executor.capabilities(profileId),
          undefined,
          { environment: { corner: row.section } },
        );
        let input;
        let call;
        if (row.path === "export-only") {
          // The released Profile refuses these devices. Exercise structural
          // export and the actual Worker separately, preserving that refusal.
          if (prepared.ok)
            throw Error("Revisit the Profile scope for " + row.master);
          expect(prepared.error.diagnostics).toContainEqual(
            expect.objectContaining({
              code: "MODEL_SOURCE_PROFILE_CONFLICT",
              message: expect.stringContaining(row.master),
            }),
          );
          call = exported(project)
            .split("\n")
            .filter((s) => /^X/i.test(s))
            .join("\n");
          input = {
            ...rawInput(
              [
                "Replay",
                '.lib "models.lib" ' + row.section,
                "Vreturn VSS 0 0",
                call,
                stimulus,
              ].join("\n"),
            ),
            dependencies: [
              {
                id: sky.models.id,
                sha256: sky.models.contentSha256,
                mountPath: "models.lib",
              },
            ],
          };
        } else {
          if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
          input = prepared.input;
          call = input.netlist;
        }
        const { result } = await executor.execute(input, crypto.randomUUID());
        expect(result.outcome, result.log).toEqual({ status: "completed" });

        expect(
          call.split("\n").filter((line) => line && !line.startsWith("*")),
        ).toEqual([row.call]);
        expect(result.metadata.environment).toEqual(environment);
        const [plot] = result.data!.analyses;
        if (!plot || (plot.analysis !== "ac" && plot.analysis !== "op"))
          throw Error("Unexpected analysis");
        expect(plot.analysis).toBe(row.analysis.split(" ")[0]);
        if (plot.analysis === "ac") {
          const frequency = acFrequencies.get(row.analysis);
          if (!frequency) throw Error("Unreviewed AC sweep " + row.analysis);
          expect(plot.frequencyHz).toEqual([frequency]);
        }
        const probe = plot.probes.find((p) => p.name === row.probe);
        expect(probe?.unit).toBe(row.unit);
        if (!probe) throw Error("No current probe");
        const values =
          "real" in probe ? [probe.real[0], probe.imag[0]] : [probe.value];
        expect(values).toEqual(row.browser);
      },
      60000,
    );
  }
}
