/** Browser Profile discovery and dispatch over the shared ngspice request route. */
import {
  createHostedExecutor,
  ExecutionFailure,
  routeNgspiceSimulationRequest,
  type Executor,
} from "@icm/simulation-service";
import {
  BROWSER_NGSPICE_PROFILE,
  browserProcessFor,
  installedBrowserProfiles,
  type BrowserNgspiceProfile,
} from "./browser-ngspice-environment";
import {
  createBrowserNgspiceRunner,
  type NgspiceWorker,
} from "./browser-ngspice-runner";

function browserWorker(profile: BrowserNgspiceProfile): NgspiceWorker {
  if (browserProcessFor(profile.id).engine === "osdi")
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
    const pkg = browserProcessFor(profile.id);
    const runner = createBrowserNgspiceRunner(profile, () =>
      createWorker(profile),
    );
    return createHostedExecutor(
      (async (input, init) =>
        (await routeNgspiceSimulationRequest(
          new Request(new URL(String(input), "http://browser-ngspice"), init),
          runner,
          profile,
          "timeoutMs" in pkg ? { defaultTimeoutMs: pkg.timeoutMs } : undefined,
        )) ??
        Response.json({ error: "not-found" }, { status: 404 })) as typeof fetch,
    );
  }

  const executors = new Map(
    installedBrowserProfiles.map((profile) => [
      profile.id,
      executorFor(profile),
    ]),
  );
  // Let the request route diagnose unsupported Profile ids, including older clients.
  const select = (id?: string) =>
    (id && executors.get(id)) || executors.get(BROWSER_NGSPICE_PROFILE.id)!;
  let active: { token: string; executor: Executor } | undefined;
  return {
    async capabilities(profileId) {
      if (profileId !== undefined)
        return select(profileId).capabilities(profileId);
      const capabilities = await Promise.all(
        [...executors.values()].map((executor) => executor.capabilities()),
      );
      return {
        ...capabilities[0]!,
        configured: capabilities.some((c) => c.configured),
        profiles: capabilities.flatMap((c) => c.profiles),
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
