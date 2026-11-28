/**
 * The in-browser ngspice Executor: deck composition, Profile checks, and run
 * evaluation in front of ngspice compiled to WebAssembly in a Web Worker.
 */
import {
  createHostedExecutor,
  routeNgspiceSimulationRequest,
  type Executor,
} from "@icm/simulation-service";
import { BROWSER_NGSPICE_PROFILE } from "./browser-ngspice-environment";
import {
  createBrowserNgspiceRunner,
  type NgspiceWorker,
} from "./browser-ngspice-runner";

export function createBrowserNgspiceExecutor(
  createWorker: () => NgspiceWorker = () =>
    new Worker(new URL("./ngspice.worker.ts", import.meta.url), {
      type: "module",
      name: "ngspice",
    }) as unknown as NgspiceWorker,
): Executor {
  const runner = createBrowserNgspiceRunner(createWorker);
  return createHostedExecutor(
    (async (input, init) =>
      (await routeNgspiceSimulationRequest(
        new Request(new URL(String(input), "http://browser-ngspice"), init),
        runner,
        BROWSER_NGSPICE_PROFILE,
      )) ??
      Response.json({ error: "not-found" }, { status: 404 })) as typeof fetch,
  );
}
