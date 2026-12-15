/**
 * Pure ngspice request route shared by the in-browser WebAssembly executor
 * and local headless verification: deck composition, Profile checks, and
 * rawfile/log result assembly in front of an in-process or local runner.
 */
import { isSimulationInputPath } from "@icm/model";
import {
  assembleNgspiceOutput,
  buildSimulationDeck,
  deckNeedsModelLibrary,
  isRawMultiFileTestbench,
  isSimulationInputRevision,
  NGSPICE_MAX_RAWFILE_BYTES,
  resolveTimeoutMs,
  verifySimulationEnvironmentMetadata,
  type ModelLibrarySelection,
} from "@icm/spice-run";
import {
  CAPABILITIES_ACCEPT_CELL_LIBRARIES,
  CAPABILITIES_ACCEPT_CELL_MASTERS,
  CAPABILITIES_ACCEPT_MODEL_RUNTIME,
  CAPABILITIES_ACCEPT_MODEL_AVAILABILITY,
  type ModelAvailability,
  type ModelReference,
} from "./contract.js";

/** What an in-browser WebAssembly or local ngspice runner provides. */
export interface NgspiceRunner {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export interface NgspiceProfile {
  readonly id: string;
  readonly displayName?: string;
  readonly platform: string;
  readonly simulator: {
    readonly name: string;
    readonly version: string;
    readonly binarySha256: string;
  };
  readonly models: {
    readonly libraryId?: string;
    readonly requiredOsdi?: readonly string[];
    readonly availability?: ModelAvailability;
    readonly id: string;
    readonly contentSha256: string;
    readonly library: {
      readonly directive: string;
      readonly runtimePath: string;
      readonly sections: readonly string[];
    };
  };
  readonly cellLibraries: readonly {
    readonly id: string;
    readonly cells: string;
    readonly contentSha256: string;
    readonly library: {
      readonly directive: string;
      readonly runtimePath: string;
    };
    readonly masters?: readonly string[];
  }[];
  readonly startup: {
    readonly filetype: string;
    readonly contentSha256: string;
  };
  /** The WebAssembly build that runs this Profile in the editor's browser. */
  readonly browser?: {
    readonly references?: readonly ModelReference[];
    readonly platform: string;
    readonly simulator: { readonly binarySha256: string };
    readonly models: {
      readonly root: string;
      readonly contentSha256: string;
    };
  };
  readonly qualifiedScope: {
    readonly devices: readonly string[];
    readonly sections: readonly string[];
    readonly analyses: readonly string[];
  };
}

export interface NgspiceRouteOptions {
  /** Default deadline for a local run that leaves the timeout unset. */
  defaultTimeoutMs?: number;
  /**
   * Also accept this observed run environment when verifying a Profile run
   * locally (for example, the Owner's local Gallery check, #1545).
   */
  acceptEnvironment?: (environment: unknown) => Promise<boolean>;
}

interface SimulationRequestBody {
  operation?: unknown;
  accepts?: unknown;
  mode?: unknown;
  environment?: {
    profileId?: unknown;
    corner?: unknown;
    temperatureC?: unknown;
  };
  files?: unknown;
  dependencies?: unknown;
  entryPath?: unknown;
  runToken?: unknown;
  preparedDeck?: unknown;
  collection?: unknown;
  netlist?: unknown;
  testbench?: unknown;
  timeoutMs?: unknown;
  inputRevision?: unknown;
}

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_REFUSAL_MESSAGE_CHARS = 400;

function clipRefusalText(text: string): string {
  return text.length > MAX_REFUSAL_MESSAGE_CHARS
    ? `${text.slice(0, MAX_REFUSAL_MESSAGE_CHARS)}\u2026`
    : text;
}

async function describeRefusal(
  response: Response,
): Promise<{ reason?: string; message?: string }> {
  let body: string;
  try {
    body = await response.text();
  } catch {
    return {};
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { message: clipRefusalText(trimmed) };
  }
  if (typeof parsed !== "object" || parsed === null)
    return { message: clipRefusalText(trimmed) };
  const fields = parsed as { error?: unknown; message?: unknown };
  const reason = typeof fields.error === "string" ? fields.error : null;
  const message = typeof fields.message === "string" ? fields.message : null;
  if (reason === null && message === null)
    return { message: clipRefusalText(trimmed) };
  return {
    ...(reason === null ? {} : { reason: clipRefusalText(reason) }),
    ...(message === null ? {} : { message: clipRefusalText(message) }),
  };
}

function unsupportedProfileResponse(profile: NgspiceProfile): Response {
  return Response.json(
    {
      error: "simulation-profile-unavailable",
      message: profile.browser
        ? "This Profile is unavailable in the browser. Select an advertised Profile or export a SPICE or Spectre netlist to run locally with your own simulator."
        : `This simulator only runs Profile ${profile.id}.`,
    },
    { status: 400 },
  );
}

/**
 * Whether measured run metadata matches this Profile's pinned browser
 * WebAssembly environment over the continuous model subtree.
 */
async function matchesProfile(value: unknown, profile: NgspiceProfile) {
  const actual = await verifySimulationEnvironmentMetadata(value);
  if (
    !actual ||
    actual.executor !== "browser-wasm" ||
    !profile.browser ||
    actual.reproducibility !== "pinned" ||
    actual.profileId !== profile.id ||
    actual.simulator.name !== profile.simulator.name ||
    actual.simulator.version !== profile.simulator.version ||
    actual.models?.id !== profile.models.id ||
    actual.startupSha256 !== profile.startup.contentSha256
  )
    return false;
  return (
    actual.platform === profile.browser.platform &&
    actual.simulator.binarySha256 === profile.browser.simulator.binarySha256 &&
    actual.models.contentSha256 === profile.browser.models.contentSha256
  );
}

export async function routeNgspiceSimulationRequest(
  request: Request,
  runner: NgspiceRunner,
  profile: NgspiceProfile,
  options: NgspiceRouteOptions = {},
): Promise<Response | null> {
  const { acceptEnvironment, defaultTimeoutMs } = options;
  // The local verification runner can use the original continuous tree.
  // Its mounted model identity does not attest to the browser-only includes.
  if (acceptEnvironment && profile.models.libraryId === "sky130_fd_pr") {
    const missing = new Set(profile.models.availability?.missingWrappers);
    const devices = profile.qualifiedScope.devices.filter((master) => {
      if (!/^sky130_fd_pr__ind_(03_90|05_125|05_220)$/u.test(master))
        return true;
      missing.add(master);
      return false;
    });
    profile = {
      ...profile,
      qualifiedScope: { ...profile.qualifiedScope, devices },
      models: {
        ...profile.models,
        availability: {
          ...profile.models.availability,
          missingWrappers: [...missing],
        },
      },
    };
  }
  const accepted = async (environment: unknown) =>
    (await matchesProfile(environment, profile)) ||
    (!!acceptEnvironment && (await acceptEnvironment(environment)));
  const modelDependency = {
    id: profile.models.id,
    sha256: profile.models.contentSha256,
  };
  const cellLibrariesAvailable = profile.cellLibraries.map((library) => ({
    id: library.id,
    sha256: library.contentSha256,
    cells: library.cells,
    ...(library.masters ? { masters: [...library.masters] } : {}),
    directive: library.library.directive as "include",
  }));
  const profileDependencies = [modelDependency, ...cellLibrariesAvailable];
  const url = new URL(request.url);
  if (url.pathname !== "/api/simulate") return null;
  if (request.method !== "POST")
    return Response.json({ error: "method-not-allowed" }, { status: 405 });

  let body: SimulationRequestBody;
  try {
    body = (await request.json()) as SimulationRequestBody;
  } catch {
    return Response.json({ error: "invalid-json" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    return Response.json({ error: "invalid-request" }, { status: 400 });

  const defaultCorner = profile.models.library.sections[0]!;
  if (!profile.qualifiedScope.sections.includes(defaultCorner))
    return Response.json(
      {
        error: "simulation-executor-configuration-invalid",
        message: `Configured default corner is not qualified: ${defaultCorner}`,
      },
      { status: 503 },
    );

  if (
    body.environment?.profileId !== undefined &&
    body.environment.profileId !== profile.id
  )
    return unsupportedProfileResponse(profile);

  if (body.operation === "capabilities") {
    let outputBytes: number | undefined = NGSPICE_MAX_RAWFILE_BYTES;
    let ready = false;
    let mounted: unknown[] | undefined;
    let browserBuild = false;
    let availableOsdi: string[] = [];
    let observed: Awaited<
      ReturnType<typeof verifySimulationEnvironmentMetadata>
    > = null;
    try {
      const health = await runner.fetch("http://ngspice/health", {
        signal: AbortSignal.timeout(5000),
      });
      const facts = (await health.json()) as {
        status?: unknown;
        environment?: unknown;
        limits?: { outputBytes?: number | null };
        dependencies?: unknown;
        executor?: unknown;
        osdi?: unknown;
      };
      if (health.ok && facts.status === "ready") {
        browserBuild = facts.executor === "browser-wasm";
        if (facts.environment)
          observed = await verifySimulationEnvironmentMetadata(
            facts.environment,
          );
        if (facts.environment !== undefined)
          ready = await accepted(facts.environment);
        else if (profile.browser) ready = true;
      }
      if (facts.limits?.outputBytes === null) outputBytes = undefined;
      else if (
        Number.isSafeInteger(facts.limits?.outputBytes) &&
        facts.limits!.outputBytes! > 0
      )
        outputBytes = facts.limits!.outputBytes!;
      if (Array.isArray(facts.dependencies)) mounted = facts.dependencies;
      if (Array.isArray(facts.osdi))
        availableOsdi = facts.osdi.filter(
          (path): path is string => typeof path === "string",
        );
    } catch {
      ready = false;
    }
    const accepts = Array.isArray(body.accepts) ? body.accepts : [];
    const modelRuntimeRequested = accepts.includes(
      CAPABILITIES_ACCEPT_MODEL_RUNTIME,
    );
    const isMounted = (dependency: { id: string; sha256: string }) =>
      mounted?.some(
        (item) =>
          !!item &&
          typeof item === "object" &&
          "id" in item &&
          item.id === dependency.id &&
          "sha256" in item &&
          item.sha256 === dependency.sha256,
      );
    const cellLibraries = accepts.includes(CAPABILITIES_ACCEPT_CELL_LIBRARIES)
      ? {
          cellLibraries: cellLibrariesAvailable.filter(
            (library) =>
              (!library.masters ||
                accepts.includes(CAPABILITIES_ACCEPT_CELL_MASTERS)) &&
              isMounted(library),
          ),
        }
      : {};
    return Response.json({
      configured: ready,
      rawfileCollection: "declared-single-ascii",
      maxInputFiles: 24,
      inputs: ["structured", "raw"],
      analyses: [...profile.qualifiedScope.analyses],
      parsedAnalyses: ["op", "dc", "ac", "tran", "noise"],
      profiles: [
        {
          id: profile.id,
          label: profile.displayName ?? profile.id,
          engine: "ngspice",
          corners: [...profile.qualifiedScope.sections],
          devices: [...profile.qualifiedScope.devices],
          dependencies:
            modelRuntimeRequested && mounted && !isMounted(modelDependency)
              ? []
              : [
                  {
                    ...modelDependency,
                    ...(modelRuntimeRequested && profile.models.libraryId
                      ? { libraryId: profile.models.libraryId }
                      : {}),
                  },
                ],
          ...(modelRuntimeRequested && profile.models.libraryId
            ? {
                modelRuntime: {
                  libraryId: profile.models.libraryId,
                  dependencyId: modelDependency.id,
                  ...(accepts.includes(
                    CAPABILITIES_ACCEPT_MODEL_AVAILABILITY,
                  ) && profile.models.availability
                    ? { availability: profile.models.availability }
                    : {}),
                  ...(profile.models.requiredOsdi
                    ? {
                        osdi: {
                          required: profile.models.requiredOsdi,
                          available: availableOsdi,
                        },
                      }
                    : {}),
                  ...(browserBuild && profile.browser
                    ? {
                        simulator: profile.simulator.version,
                        platform: profile.browser.platform,
                        binarySha256: profile.browser.simulator.binarySha256,
                        modelSha256: profile.browser.models.contentSha256,
                        references: profile.browser.references ?? [],
                      }
                    : {
                        simulator: observed?.simulator.version ?? "unknown",
                        platform: observed?.platform ?? "unknown",
                        ...(observed?.simulator.binarySha256
                          ? { binarySha256: observed.simulator.binarySha256 }
                          : {}),
                        ...(observed?.models?.contentSha256
                          ? { modelSha256: observed.models.contentSha256 }
                          : {}),
                        references: [],
                      }),
                },
              }
            : {}),
          ...cellLibraries,
        },
      ],
      modelLibrary: {
        path: profile.models.library.runtimePath,
        section: defaultCorner,
      },
      maxTimeoutMs: 120000,
      maxInputBytes: MAX_INPUT_BYTES,
      ...(outputBytes === undefined ? {} : { maxOutputBytes: outputBytes }),
      cancel: true,
    });
  }

  if (
    body.runToken !== undefined &&
    (typeof body.runToken !== "string" ||
      !/^[0-9a-f-]{36}$/u.test(body.runToken))
  )
    return Response.json({ error: "invalid-run-token" }, { status: 400 });

  if (body.operation === "cancel") {
    if (!body.runToken)
      return Response.json({ error: "invalid-run-token" }, { status: 400 });
    try {
      const response = await runner.fetch("http://ngspice/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runToken: body.runToken }),
      });
      return Response.json(
        response.ok
          ? { accepted: true }
          : { error: "cancel-refused", ...(await describeRefusal(response)) },
        { status: response.ok ? 200 : 502 },
      );
    } catch {
      return Response.json(
        { error: "cancel-response-unknown" },
        { status: 502 },
      );
    }
  }

  if (body.operation !== undefined)
    return Response.json({ error: "invalid-operation" }, { status: 400 });

  if (
    body.environment?.corner !== undefined &&
    (typeof body.environment.corner !== "string" ||
      !profile.qualifiedScope.sections.includes(body.environment.corner))
  )
    return Response.json(
      { error: "simulation-profile-unavailable" },
      { status: 400 },
    );

  const files = body.files ?? [];
  const dependencies = body.dependencies ?? [];
  const safePath = (p: unknown): p is string =>
    typeof p === "string" && isSimulationInputPath(p);
  if (
    !Array.isArray(files) ||
    files.length > 24 ||
    files.some((f) => !f || !safePath(f.path) || typeof f.text !== "string") ||
    files.reduce((n, f) => n + new TextEncoder().encode(f.text).length, 0) >
      MAX_INPUT_BYTES ||
    !Array.isArray(dependencies) ||
    dependencies.length > 24 ||
    dependencies.some(
      (dependency) =>
        !dependency ||
        !profileDependencies.some(
          (available) =>
            available.id === dependency.id &&
            available.sha256 === dependency.sha256,
        ) ||
        !safePath(dependency.mountPath),
    ) ||
    dependencies.some((dependency, index) =>
      dependencies.some(
        (candidate, candidateIndex) =>
          candidateIndex !== index &&
          candidate.mountPath === dependency.mountPath,
      ),
    ) ||
    dependencies.some((dependency) =>
      files.some((file) => file.path === dependency.mountPath),
    ) ||
    (dependencies.length > 0 && body.mode !== "raw") ||
    (body.entryPath !== undefined && !safePath(body.entryPath))
  )
    return Response.json({ error: "invalid-input-files" }, { status: 400 });

  const netlist = typeof body.netlist === "string" ? body.netlist : null;
  const testbench = typeof body.testbench === "string" ? body.testbench : null;
  if (
    (body.mode !== "raw" && !netlist) ||
    netlist === null ||
    !testbench ||
    !isSimulationInputRevision(body.inputRevision)
  )
    return Response.json(
      {
        error: "invalid-request",
        message:
          "A simulation needs a circuit netlist and the testbench you wrote for it.",
      },
      { status: 400 },
    );
  const inputRevision = body.inputRevision;
  const timeoutMs =
    typeof body.timeoutMs === "number"
      ? resolveTimeoutMs(body.timeoutMs)
      : (defaultTimeoutMs ?? resolveTimeoutMs(undefined));
  let deck: string;
  let modelLibrary: ModelLibrarySelection | null = null;
  try {
    if (body.mode === "raw") {
      const rawEntryPath =
        typeof body.entryPath === "string" ? body.entryPath : "deck.cir";
      if (
        typeof body.preparedDeck === "string" &&
        body.preparedDeck !== testbench &&
        isRawMultiFileTestbench(
          testbench,
          body.preparedDeck,
          files,
          rawEntryPath,
        )
      )
        deck = body.preparedDeck;
      else deck = testbench;
    } else {
      if (
        !profile.browser ||
        deckNeedsModelLibrary(
          `${netlist}\n${testbench}`,
          profile.qualifiedScope.devices,
        )
      )
        modelLibrary = {
          directive: "lib",
          path: profile.models.library.runtimePath,
          section:
            (body.environment?.corner as string | undefined) ?? defaultCorner,
        };
      deck = buildSimulationDeck({ netlist, testbench }, modelLibrary);
    }
  } catch (error) {
    return Response.json(
      {
        error: "simulation-environment-invalid",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 503 },
    );
  }
  const maxTestbenchBytes = MAX_INPUT_BYTES + Math.max(0, files.length - 1);
  if (
    new TextEncoder().encode(deck).length > MAX_INPUT_BYTES ||
    new TextEncoder().encode(testbench).length > maxTestbenchBytes
  )
    return Response.json({ error: "deck-too-large" }, { status: 413 });

  const collection = body.collection as { rawfile?: unknown } | undefined;
  if (
    collection !== undefined &&
    (!collection ||
      typeof collection !== "object" ||
      Array.isArray(collection) ||
      Object.keys(collection).length !== 1 ||
      !("rawfile" in collection) ||
      (collection.rawfile !== null &&
        (!safePath(collection.rawfile) ||
          [
            body.entryPath ?? "deck.cir",
            ".spiceinit",
            ...files.map((f) => f.path),
            ...dependencies.map((d) => d.mountPath),
          ].some(
            (path) =>
              path === collection.rawfile ||
              String(path).startsWith(`${collection.rawfile}/`) ||
              String(collection.rawfile).startsWith(`${path}/`),
          ))))
  )
    return Response.json(
      { error: "invalid-output-collection" },
      { status: 400 },
    );

  if (body.preparedDeck !== undefined && body.preparedDeck !== deck)
    return Response.json(
      {
        error: "prepared-environment-changed",
        message:
          "The executor no longer composes this exact prepared deck. Prepare again.",
        recovery: "reprepare",
      },
      { status: 409 },
    );

  let runnerResponse: Response;
  try {
    runnerResponse = await runner.fetch("http://ngspice/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deck,
        timeoutMs,
        files,
        dependencies,
        ...(collection === undefined ? {} : { collection }),
        ...(body.entryPath ? { entryPath: body.entryPath } : {}),
        ...(body.runToken ? { runToken: body.runToken } : {}),
      }),
    });
  } catch (error) {
    return Response.json(
      {
        error: "simulator-unreachable",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 502 },
    );
  }
  if (!runnerResponse.ok)
    return Response.json(
      {
        error: "simulator-refused",
        status: runnerResponse.status,
        ...(await describeRefusal(runnerResponse)),
      },
      { status: 502 },
    );

  try {
    const payload = (await runnerResponse.json()) as {
      environment?: unknown;
    };
    const browserRun =
      (payload.environment as { executor?: unknown } | undefined)?.executor ===
      "browser-wasm";
    if (
      browserRun
        ? !(await matchesProfile(payload.environment, profile))
        : !(await accepted(payload.environment))
    )
      throw new Error("Simulation result does not match the selected Profile");
    return Response.json(
      await assembleNgspiceOutput(payload, {
        netlist,
        testbench,
        deck,
        inputRevision,
        timeoutMs,
        modelLibrary,
        collection,
        runToken: body.runToken,
        files,
      }),
    );
  } catch (error) {
    await runnerResponse.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: "simulator-protocol-invalid",
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 502 },
    );
  }
}
