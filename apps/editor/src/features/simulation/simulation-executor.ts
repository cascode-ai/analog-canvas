import type { Executor } from "@icm/simulation-service";

/**
 * Whether this build runs simulations in the browser: on unless the build
 * says `VITE_ICM_BROWSER_SIMULATION=disabled`, as the browser-test editor
 * does so its specs answer every run themselves.
 */
export const BROWSER_SIMULATION_ENABLED =
  import.meta.env.VITE_ICM_BROWSER_SIMULATION !== "disabled";

export interface SimulationExecutorOptions {
  fetch?: typeof fetch;
  /**
   * Run simulations on this computer via the in-browser ngspice WebAssembly
   * runtime. Both the Simulation panel and connected Agents use it in
   * production builds; browser tests turn it off to script `/api/simulate`.
   */
  browserExecution?: boolean;
}

/**
 * One session's Executor, created on first use: in-browser ngspice WebAssembly
 * when `browserExecution` is enabled (the production default for both GUI and
 * connected Agents), or direct `/api/simulate` fetch for local/test harnesses.
 * A failed load is not remembered, so the next operation tries again.
 */
export function simulationExecutor(
  options: SimulationExecutorOptions,
): () => Promise<Executor> {
  let executor: Promise<Executor> | undefined;
  return () =>
    (executor ??= (async () => {
      if (options.browserExecution) {
        const browser =
          await import("./browser-ngspice/browser-ngspice-executor");
        return browser.createBrowserNgspiceExecutor();
      }
      const service = await import("@icm/simulation-service");
      const fetcher =
        options.fetch ??
        ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
      return service.createHostedExecutor(fetcher);
    })().catch((error: unknown) => {
      executor = undefined;
      throw error;
    }));
}
