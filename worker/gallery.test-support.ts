import { galleryDetails } from "./gallery-details-request";
import { sessionUserOf, ownerTokenUserOf, hasBearer } from "./auth";
import { dedicationFor } from "../apps/editor/src/open-circuit";
// The harness the Gallery's tests share: a Gallery and an Auth Durable Object
// as the Worker deploys them, signed-in accounts, and Project fixtures.

import {
  CURRENT_MODEL_SCHEMA_VERSION,
  createEmptyProject,
  createRoutePath,
} from "@icm/model";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { routeGalleryRequest } from "./gallery";
import { type GalleryEnv } from "./gallery-store";
import { type GalleryCardModelEnv } from "./gallery-card-model";
import type { GallerySimulationReading } from "./gallery-card";
import { AI_SEATS, AuthDO, OWNER_ACCOUNT_IDS, type AuthEnv } from "./auth";
import {
  AuthDO as DeployedAuthDO,
  GalleryDO as DeployedGalleryDO,
} from "./index";

export function sqliteState(
  queries?: string[],
  maxRowBytes = Infinity,
  databasePath = ":memory:",
) {
  const db = new DatabaseSync(databasePath);
  let transactionId = 0;
  return {
    storage: {
      sql: {
        exec<T>(query: string, ...bindings: unknown[]) {
          // Cloudflare's SQLite binds at most 100 parameters per statement.
          if (bindings.length > 100) throw new Error("too many SQL variables");
          // Optional target-runtime ceiling for HTTP tests; Node SQLite otherwise
          // admits rows that Cloudflare's SQLite service rejects.
          if (
            bindings.reduce<number>(
              (size, value) =>
                size +
                (typeof value === "string" ? Buffer.byteLength(value) : 8),
              0,
            ) > maxRowBytes
          )
            throw new Error("SQLite runtime row limit exceeded");
          queries?.push(query);
          const statement = db.prepare(query);
          if (
            /^\s*(select|with|pragma|explain)/iu.test(query) ||
            /\bRETURNING\b/iu.test(query)
          ) {
            const rows = statement.all(
              ...(bindings as (string | number | null)[]),
            ) as T[];
            return {
              [Symbol.iterator]: () => rows[Symbol.iterator](),
              toArray: () => rows,
              one: () => {
                if (rows.length !== 1) throw new Error("expected one row");
                return rows[0]!;
              },
            };
          }
          statement.run(...(bindings as (string | number | null)[]));
          return {
            [Symbol.iterator]: () => ([] as T[])[Symbol.iterator](),
            toArray: () => [] as T[],
            one: () => {
              throw new Error("no rows");
            },
          };
        },
      },
      async setAlarm(_time: number) {},
      transactionSync<T>(callback: () => T): T {
        const savepoint = `test_transaction_${++transactionId}`;
        db.exec(`SAVEPOINT ${savepoint}`);
        try {
          const result = callback();
          db.exec(`RELEASE ${savepoint}`);
          return result;
        } catch (error) {
          db.exec(`ROLLBACK TO ${savepoint}`);
          db.exec(`RELEASE ${savepoint}`);
          throw error;
        }
      },
    },
  };
}

export type Harness = GalleryEnv & {
  authDurable: AuthDO;
  /** The accounts' storage, for an account a route cannot create. */
  authSql: ReturnType<typeof sqliteState>["storage"]["sql"];
  /** The gallery's own storage, for seeding rows a route cannot create. */
  gallerySql: ReturnType<typeof sqliteState>["storage"]["sql"];
  galleryQueries: string[];
  galleryCalls: string[];
  galleryStoreCalls: {
    store: string;
    operation: string;
    body: Record<string, unknown>;
  }[];
  galleryStoreQueries: Map<string, string[]>;
  galleryStoreStates: Map<string, ReturnType<typeof sqliteState>>;
};

/**
 * One harness for every test: a gallery DO plus the auth DO that is now the
 * only way to publish anything, both as the Worker deploys them.
 */
export function environment(
  authConfig: Partial<AuthEnv> = {},
  galleryModel?: GalleryCardModelEnv,
): Harness {
  const galleryQueries: string[] = [];
  const galleryCalls: string[] = [];
  const galleryState = sqliteState(galleryQueries);
  const galleryStoreCalls: Harness["galleryStoreCalls"] = [];
  const galleryStoreQueries = new Map([["gallery", galleryQueries]]);
  const galleryStoreStates = new Map([["gallery", galleryState]]);
  const durable = new DeployedGalleryDO(galleryState, galleryModel);
  // Each store by its name, as the Worker binds them: the community wall's,
  // and each reference dataset's of its own (#1510).
  const stores = new Map<string, InstanceType<typeof DeployedGalleryDO>>([
    ["gallery", durable],
  ]);
  const store = (name: string) => {
    let found = stores.get(name);
    if (!found) {
      const queries: string[] = [];
      const state = sqliteState(queries);
      galleryStoreQueries.set(name, queries);
      galleryStoreStates.set(name, state);
      stores.set(name, (found = new DeployedGalleryDO(state, galleryModel)));
    }
    return found;
  };
  const authState = sqliteState();
  const authDurable = new DeployedAuthDO(authState, {
    ...authConfig,
    RESEND_API_KEY: "rk",
    ADMIN_EMAILS: "owner@example.com",
  } as AuthEnv);
  return {
    GALLERY_BACKUP_TOKEN: READER_TOKEN,
    GALLERY: {
      getByName: (name: string) => ({
        fetch: (input: string, init?: RequestInit) => {
          galleryCalls.push(input);
          galleryStoreCalls.push({
            store: name,
            operation: new URL(input).pathname.slice(1),
            body: JSON.parse(String(init?.body ?? "{}")),
          });
          return store(name).fetch(new Request(input, init));
        },
      }),
    },
    AUTH: {
      getByName: () => ({
        fetch: (input: Request | string, init?: RequestInit) =>
          authDurable.fetch(
            typeof input === "string" ? new Request(input, init) : input,
          ),
      }),
    },
    authDurable,
    authSql: authState.storage.sql,
    gallerySql: galleryState.storage.sql,
    galleryQueries,
    galleryCalls,
    galleryStoreCalls,
    galleryStoreQueries,
    galleryStoreStates,
  };
}

/** Real Gallery routes with an external model that chooses known testbench records. */
export function environmentWithStructuredCards(...ids: string[]): Harness {
  return environment(
    {},
    {
      GALLERY_AI: {
        async run(_model, { messages }) {
          const { structured } = JSON.parse(messages[1]?.content ?? "{}") as {
            structured: GallerySimulationReading[];
          };
          const selected = ids.length
            ? ids.filter((id) => structured.some((record) => record.id === id))
            : [structured[0]?.id].filter(
                (id): id is string => id !== undefined,
              );
          return {
            response: {
              readings: selected.map((id) => ({ source: "structured", id })),
            },
          };
        },
      },
    },
  );
}

export const ORIGIN = "https://gallery.test";

/**
 * A `schema-restore` payload assembled from the one-row backup pages, as an
 * administrator assembles one now that no single response holds the store;
 * `page` reads one page.
 */
export async function pagedStoreBackup(
  page: (query: {
    scope: string;
    table: string;
    after?: string;
  }) => Promise<any>,
) {
  const tables: Record<string, unknown[]> = {};
  for (const table of [
    "galleryEntries",
    "galleryEntryVersions",
    "galleryLikes",
    "cloudProjects",
    "cloudProjectVersions",
    "shelfLayouts",
  ]) {
    const rows: unknown[] = [];
    let after: string | undefined;
    do {
      const result = await page({
        scope: "store",
        table,
        ...(after ? { after } : {}),
      });
      rows.push(...result.rows);
      after = result.nextCursor ?? undefined;
    } while (after);
    tables[table] = rows;
  }
  return { format: "analog-canvas-gallery-schema-backup-v1", tables };
}

/** Clone one real save in a fresh store. Leave the boundary requests to HTTP. */
export function seedProjectCopies(sql: Harness["gallerySql"], count: number) {
  sql.exec(
    `WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n<?)
    INSERT INTO cloud_projects(id,user_id,name,created_at,updated_at,revision,schema_version,project_text,preview_svg)
    SELECT 'seed-'||n,user_id,name,created_at,updated_at,revision,schema_version,project_text,preview_svg
    FROM cloud_projects CROSS JOIN copies`,
    count,
  );
}

/** Save a new private Cloud Project for the signed-in `cookie`. */
export function saveRequest(cookie: string, name: string): Request {
  return new Request(`${ORIGIN}/api/projects`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: ORIGIN,
      Cookie: cookie,
    },
    body: JSON.stringify({ name, projectText: projectText(name) }),
  });
}

export function submissionRequest(
  body: unknown,
  overrides: {
    ip?: string;
    origin?: string | null;
    cookie?: string;
  } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (overrides.origin !== null) {
    headers.set("Origin", overrides.origin ?? ORIGIN);
  }
  if (overrides.cookie) headers.set("Cookie", overrides.cookie);
  headers.set("CF-Connecting-IP", overrides.ip ?? "203.0.113.7");
  return new Request(`${ORIGIN}/api/gallery/submissions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export function projectText(name = "Fixture"): string {
  return serializeProject(createEmptyProject("gallery-fixture", name));
}

/**
 * A drawn circuit with its testbench: one simulation folder bound to its top
 * Cell, with a source, an analysis and a spec of its own (#1545).
 */
export function testbenchProjectText(
  name = "With testbench",
  spec = "gain_db > 40",
): string {
  const project = parseProject(wiredProjectText(name));
  project.simulationFolders = [
    {
      id: "folder-ac",
      name: "AC sweep",
      version: 4,
      input: {
        kind: "source",
        entry: "main.sp",
        configPath: "experiment.json",
        files: [
          {
            path: "main.sp",
            text: `* ${name}\n.include "dut.sp"\nVIN in 0 AC 1\n.ac dec 10 1 1e9\n.meas ac gain_db max vdb(out)\n.end\n`,
          },
          {
            path: "experiment.json",
            text: JSON.stringify({ version: 2, specs: [spec] }),
          },
        ],
        circuitBindings: [
          {
            id: "binding-dut",
            path: "dut.sp",
            documentId: project.topDocumentId,
            emission: "subcircuit",
          },
        ],
        dependencies: [],
      },
    },
  ];
  return serializeProject(project);
}

export function formulaProjectText(
  latex = String.raw`\frac{1}{\sqrt{L_1C_1}}`,
): string {
  const project = createEmptyProject("formula-fixture", "Formula circuit");
  project.documents[0]!.drafting!.objects.push({
    id: "formula-note",
    kind: "text",
    locked: false,
    zIndex: 0,
    anchor: { kind: "free", position: { x: 100, y: 100 } },
    alignment: "middle",
    rotation: 0,
    content: {
      runs: [
        {
          kind: "math",
          latex,
          display: "block",
        },
      ],
    },
  });
  return serializeProject(project);
}

export function previousVersionText(): string {
  const raw = JSON.parse(JSON.stringify(parseProject(projectText())));
  raw.schemaVersion = CURRENT_MODEL_SCHEMA_VERSION;
  if (raw.schemaVersion < 50) {
    raw.simulationSetups = raw.simulationFolders;
    delete raw.simulationFolders;
  }
  return JSON.stringify(raw);
}

export function previousRouteVersionText(): string {
  // A structurally valid previous-window document. Route legs already use
  // the current shape, so the bounded upgrade is a version stamp — the
  // assertions protect the leg and anchor round-trip.
  const project = createEmptyProject("gallery-fixture", "Legacy Route");
  const document = project.documents[0]! as any;
  document.nets.push({ id: "net-route", terminals: [] });
  document.junctions.push(
    { id: "J1", netId: "net-route", position: { x: 0, y: 0 } },
    { id: "J2", netId: "net-route", position: { x: 100, y: 100 } },
  );
  const legacy = createRoutePath({
    id: "route-legacy",
    netId: "net-route",
    start: { kind: "junction", junctionId: "J1" },
    end: { kind: "junction", junctionId: "J2" },
    bends: [{ x: 100, y: 0 }],
    modes: ["manual", "trunk"],
  });
  document.routes.push(legacy);
  document.annotations.push({
    id: "label-route",
    kind: "net-label",
    netId: "net-route",
    binding: { kind: "net-name", netId: "net-route" },
    anchor: {
      kind: "route",
      routeId: "route-legacy",
      legId: legacy.legs[1]!.id,
      t: 0.5,
      normalOffset: -10,
      direction: "forward",
      orientation: "follow",
      fallbackPosition: { x: 100, y: 50 },
    },
    alignment: "middle",
    rotation: 0,
    locked: false,
  });
  const raw = JSON.parse(JSON.stringify(project)) as any;
  raw.schemaVersion = CURRENT_MODEL_SCHEMA_VERSION;
  if (raw.schemaVersion < 50) {
    raw.simulationSetups = raw.simulationFolders;
    delete raw.simulationFolders;
  }
  return JSON.stringify(raw);
}

/**
 * The Gallery answers only signed-in readers or the read-only credential. A
 * test that reads without a session means "no account": it reads with the
 * credential, which the Gallery treats exactly like that.
 */
export const READER_TOKEN = "gallery-reader-test-token";

export function asReader(request: Request): Request {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    !new URL(request.url).pathname.startsWith("/api/gallery") ||
    request.headers.get("Cookie") ||
    request.headers.get("Authorization")
  )
    return request;
  const headers = new Headers(request.headers);
  headers.set("Authorization", `Bearer ${READER_TOKEN}`);
  return new Request(request, { headers });
}

const commands = new Map<string, number>();
export async function withTestDedication(env: GalleryEnv, request: Request) {
  // The legacy happy-path fixtures simulate an explicit publisher. Boundary
  // tests use routeGalleryRequest directly, including all negative cases.
  const path = new URL(request.url).pathname;
  const create =
    request.method === "POST" &&
    /^\/api\/gallery\/submissions(?:\/commit)?$/.test(path);
  if (
    create ||
    (["PUT", "PATCH"].includes(request.method) &&
      /^\/api\/gallery\/[^/]+$/.test(path))
  ) {
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    const actor = hasBearer(request)
      ? await ownerTokenUserOf(request, env)
      : await sessionUserOf(request, env);
    if (actor && body && typeof body === "object" && !body.dedication) {
      if (create && body.publicSimulation === undefined)
        body.publicSimulation = true;
      const key = request.headers.get("idempotency-key") ?? crypto.randomUUID();
      const time = commands.get(key) ?? Date.now();
      commands.set(key, time);
      body.dedication = dedicationFor(
        request.method === "PATCH" ? (galleryDetails(body) ?? body) : body,
        actor.id,
        create ? "new" : decodeURIComponent(path.split("/").pop()!),
        time,
      );
      request = new Request(request, { body: JSON.stringify(body) });
    }
  }
  return request;
}
export async function route(env: GalleryEnv, request: Request) {
  const response = await routeGalleryRequest(
    asReader(await withTestDedication(env, request)),
    env,
  );
  if (!response) throw new Error("gallery route did not match");
  return response;
}

export function cookieHeaders(cookie: string): HeadersInit {
  return { Cookie: cookie };
}

/** A curator session: exempt from the gates and the daily quota. */
export function adminOf(env: Harness): Promise<string> {
  return signIn(env.authDurable, "owner@example.com");
}

/** An ordinary member: gated and quota-limited, but publishes directly. */
export function makerOf(env: Harness): Promise<string> {
  return signIn(env.authDurable, "maker@example.com");
}

/** One of the Owner's own accounts (OWNER_ACCOUNT_IDS), signed in. */
export async function ownerAccountOf(env: Harness): Promise<string> {
  const cookie = await signIn(env.authDurable, "zhishuai@example.com");
  const [user] = env.authSql
    .exec<{ id: string }>(
      "SELECT id FROM users WHERE email = ?",
      "zhishuai@example.com",
    )
    .toArray();
  const owner = OWNER_ACCOUNT_IDS[1]!;
  env.authSql.exec("UPDATE users SET id = ? WHERE id = ?", owner, user!.id);
  env.authSql.exec(
    "UPDATE sessions SET user_id = ? WHERE user_id = ?",
    owner,
    user!.id,
  );
  return cookie;
}

/** A browser the Owner switched to an AI account (seat). */
export async function seatOf(env: Harness, seat = 0): Promise<string> {
  const admin = await adminOf(env);
  return (
    await env.authDurable.fetch(
      new Request(`${ORIGIN}/api/auth/ai-accounts/switch`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: admin },
        body: JSON.stringify({ userId: AI_SEATS[seat]!.userId }),
      }),
    )
  ).headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("icm_session="))!
    .split(";")[0]!;
}

export async function submitOne(
  env: Harness,
  name: string,
  overrides: {
    ip?: string;
    text?: string;
    cookie?: string;
    publicSimulation?: boolean;
  } = {},
): Promise<string> {
  const response = await route(
    env,
    submissionRequest(
      {
        name,
        description: "d",
        projectText: overrides.text ?? projectText(name),
        publicSimulation: overrides.publicSimulation,
      },
      {
        ip: overrides.ip ?? "203.0.113.7",
        cookie: overrides.cookie ?? (await adminOf(env)),
      },
    ),
  );
  expect(response.status).toBe(201);
  const payload = (await response.json()) as {
    id: string;
    previewRevision: string;
  };
  expect(payload.previewRevision).toMatch(/^[a-f0-9]{64}$/u);
  return payload.id;
}

/** The Owner rejects an entry with a reason, as the wall's Reject does. */
export async function rejectOne(
  env: Harness,
  id: string,
  reason: string,
): Promise<void> {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}/reject`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: await adminOf(env),
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason }),
    }),
  );
  expect(response.status).toBe(200);
}

/** The Editor's same-origin fetch, answered by these routes as one session. */
export function editorFetchAs(env: Harness, cookie: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", ORIGIN);
    headers.set("Cookie", cookie);
    return route(
      env,
      new Request(new URL(String(input), ORIGIN), { ...init, headers }),
    );
  }) as typeof fetch;
}

export async function signIn(
  authDurable: AuthDO,
  email: string,
): Promise<string> {
  const sent: string[] = [];
  authDurable.fetchLike = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    void input;
    sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
    return Response.json({ id: "email-1" });
  }) as typeof fetch;
  await authDurable.fetch(
    new Request(`${ORIGIN}/api/auth/email/start`, {
      method: "POST",
      headers: { Origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email }),
    }),
  );
  const code = /\b(\d{6})\b/u.exec(sent[0]!)![1]!;
  const verified = await authDurable.fetch(
    new Request(`${ORIGIN}/api/auth/email/verify`, {
      method: "POST",
      headers: { Origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, code }),
    }),
  );
  return verified.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("icm_session="))!
    .split(";")[0]!;
}

export function extractableProjectText(name = "Extractable"): string {
  const project = createEmptyProject("g-extract", name);
  const document = project.documents[0]!;
  document.instances = [
    {
      id: "R1",
      symbolId: "resistor",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0,
        mirror: "none",
      },
      reference: "R1",
      netlist: { parameters: { value: "1k" } },
    },
    {
      id: "P1",
      symbolId: "port",
      placement: {
        position: { x: -40, y: 0 },
        rotation: 0,
        mirror: "none",
      },
    },
    {
      id: "G1",
      symbolId: "ground",
      placement: {
        position: { x: 40, y: 0 },
        rotation: 0,
        mirror: "none",
      },
    },
  ];
  document.nets = [
    {
      id: "net-in",
      terminals: [
        { instanceId: "P1", pinName: "P" },
        { instanceId: "R1", pinName: "1" },
      ],
    },
    {
      id: "net-0",
      terminals: [
        { instanceId: "R1", pinName: "2" },
        { instanceId: "G1", pinName: "0" },
      ],
    },
  ];
  document.netlist = {
    name: "dut",
    formalParameters: [],
    terminals: [
      {
        id: "term-in",
        name: "IN",
        netId: "net-in",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      },
    ],
  };
  document.connectivityEvidence = [
    {
      id: "claim-gnd",
      kind: "name-claim",
      netId: "net-0",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "G1" },
    },
  ];
  return serializeProject(project);
}

export function wiredProjectText(
  name = "Wired",
  secondResistorX = 200,
): string {
  const project = createEmptyProject("g3", name);
  const document = project.documents[0]!;
  document.instances = [
    {
      id: "R1",
      symbolId: "resistor",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0,
        mirror: "none",
      },
      reference: "R1",
      netlist: { parameters: {} },
    },
    {
      id: "R2",
      symbolId: "resistor",
      placement: {
        position: { x: secondResistorX, y: 0 },
        rotation: 0,
        mirror: "none",
      },
      reference: "R2",
      netlist: { parameters: {} },
    },
  ];
  document.nets = [
    {
      id: "n1",
      terminals: [
        { instanceId: "R1", pinName: "1" },
        { instanceId: "R2", pinName: "1" },
      ],
    },
    {
      id: "n2",
      terminals: [
        { instanceId: "R1", pinName: "2" },
        { instanceId: "R2", pinName: "2" },
      ],
    },
  ];
  return serializeProject(project);
}
