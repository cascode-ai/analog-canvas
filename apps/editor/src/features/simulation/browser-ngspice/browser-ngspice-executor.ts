/** Browser Profile discovery and dispatch over the shared ngspice request route. */
import {
  createHostedExecutor,
  ExecutionFailure,
  routeNgspiceSimulationRequest,
  type Executor,
} from "@icm/simulation-service";
import {
  BROWSER_NGSPICE_PROFILE,
  BROWSER_SG13G2_PROFILE,
  type BrowserNgspiceProfile,
} from "./browser-ngspice-environment";
import {
  createBrowserNgspiceRunner,
  type NgspiceWorker,
} from "./browser-ngspice-runner";

const SG13G2_DEFAULT_TIMEOUT_MS = 30 * 60_000;

function browserWorker(profile: BrowserNgspiceProfile): NgspiceWorker {
  if (profile.id === BROWSER_SG13G2_PROFILE.id)
    return new Worker(new URL("./sg13g2.worker.ts", import.meta.url), {
      type: "module",
      name: "ngspice-sg13g2",
    }) as unknown as NgspiceWorker;
  return new Worker(new URL("./ngspice.worker.ts", import.meta.url), {
    type: "module",
    name: "ngspice",
  }) as unknown as NgspiceWorker;
}

export function createBrowserNgspiceExecutor(
  createWorker: (
    profile: BrowserNgspiceProfile,
  ) => NgspiceWorker = browserWorker,
): Executor {
  function executorFor(profile: BrowserNgspiceProfile) {
    const runner = createBrowserNgspiceRunner(profile, () =>
      createWorker(profile),
    );
    return createHostedExecutor(
      (async (input, init) =>
        (await routeNgspiceSimulationRequest(
          new Request(new URL(String(input), "http://browser-ngspice"), init),
          runner,
          profile,
          profile.id === BROWSER_SG13G2_PROFILE.id
            ? { defaultTimeoutMs: SG13G2_DEFAULT_TIMEOUT_MS }
            : undefined,
        )) ??
        Response.json({ error: "not-found" }, { status: 404 })) as typeof fetch,
    );
  }

  const sky130 = executorFor(BROWSER_NGSPICE_PROFILE);
  const sg13g2 = executorFor(BROWSER_SG13G2_PROFILE);
  const select = (id?: string) =>
    id === BROWSER_SG13G2_PROFILE.id ? sg13g2 : sky130;
  let active: { token: string; executor: Executor } | undefined;
  return {
    async capabilities(profileId) {
      if (profileId !== undefined)
        return select(profileId).capabilities(profileId);
      const [sky, ihp] = await Promise.all([
        sky130.capabilities(),
        sg13g2.capabilities(),
      ]);
      return {
        ...sky,
        configured: sky.configured || ihp.configured,
        profiles: [...sky.profiles, ...ihp.profiles],
      };
    },
    async execute(input, token, timeoutMs, identity) {
      if (active)
        throw new ExecutionFailure({
          code: "simulator-busy",
          message:
            "This browser runs one circuit at a time and is running another one.",
          stage: "start",
          recovery: "retry-after",
          retryAfterMs: 2000,
        });
      const executor = select(input.environment.profileId);
      active = { token, executor };
      try {
        return await executor.execute(input, token, timeoutMs, identity);
      } finally {
        active = undefined;
      }
    },
    cancel(token, profileId) {
      return (
        profileId === undefined && active?.token === token
          ? active.executor
          : select(profileId)
      ).cancel(token, profileId);
    },
  };
}
