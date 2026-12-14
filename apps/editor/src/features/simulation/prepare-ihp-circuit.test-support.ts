import { readdir } from "node:fs/promises";
import { createSimulationFolder, type CircuitProject } from "@icm/model";
import {
  CAPABILITIES_ACCEPT_MODEL_RUNTIME,
  CapabilitiesSchema,
  prepareFolderExecutionInput,
  routeNgspiceSimulationRequest,
} from "@icm/simulation-service";
import { BROWSER_SG13G2_PROFILE } from "./browser-ngspice/browser-ngspice-environment";

/** The source the SG13G2 executor would include for this saved drawing. */
export async function prepareIhpCircuit(
  project: CircuitProject,
): Promise<string> {
  const folder = createSimulationFolder({
    id: "bias",
    name: "Bias",
    profileId: BROWSER_SG13G2_PROFILE.id,
    engine: "ngspice",
    documentId: project.topDocumentId,
  });
  // Preparation only discovers the model bank. Playwright runs this in Node,
  // where the browser worker's Vite asset glob is unavailable.
  const profile = BROWSER_SG13G2_PROFILE;
  const osdi = await readdir(
    new URL(
      "../../../../../packages/devices/src/processes/installed/models/sg13g2/osdi/",
      import.meta.url,
    ),
  );
  const discovery = await routeNgspiceSimulationRequest(
    new Request("http://fixture/api/simulate", {
      method: "POST",
      body: JSON.stringify({
        operation: "capabilities",
        accepts: [CAPABILITIES_ACCEPT_MODEL_RUNTIME],
      }),
    }),
    {
      fetch: async () =>
        Response.json({
          status: "ready",
          executor: "browser-wasm",
          osdi: osdi.map((name) => `osdi/${name}`),
          dependencies: [
            { id: profile.models.id, sha256: profile.models.contentSha256 },
          ],
        }),
    },
    profile,
  );
  const prepared = await prepareFolderExecutionInput(
    project,
    folder,
    CapabilitiesSchema.parse(await discovery?.json()),
  );
  if (!prepared.ok) throw new Error(prepared.error.message);
  const circuit = prepared.input.files.find(
    (file) => file.path === "circuit.spice",
  );
  if (
    !circuit ||
    !prepared.input.preparedDeck.includes('.include "circuit.spice"')
  )
    throw new Error(
      "The prepared deck must include the generated circuit.spice.",
    );
  return circuit.text;
}
