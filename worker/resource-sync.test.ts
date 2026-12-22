import { withTestDedication } from "./gallery.test-support";
import registry from "../config/gallery-sources.json";
import { resourceFields } from "./resource-fields";
import platformTestbenches from "../config/gallery-platform-testbenches.json";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sha256Hex } from "@icm/derived";

import { builtInSymbols } from "@icm/symbols";
import { deviceDescriptor } from "@icm/devices";
import {
  environment as galleryEnvironment,
  makerOf,
  ownerAccountOf,
  sqliteState,
  ORIGIN,
  projectText,
  testbenchProjectText,
  wiredProjectText,
} from "./gallery.test-support";
import { routeComponentLibraryRequest } from "./component-library";
import canvas, { ComponentLibraryDO, GalleryDO } from "./index";
import { routeGalleryRequest } from "./gallery";
import { AI_SEATS } from "./auth";
import {
  galleryCardEvidenceDigest,
  galleryCardModel,
} from "./gallery-card-model";
import {
  refreshGalleryCardModels,
  savedGalleryCardAnswer,
} from "./gallery-store-card-model";
import { routeResourceSync } from "./resource-sync";
import {
  refreshGalleryCardsForStores,
  scheduledGalleryMaintenance,
} from "./gallery-maintenance";
import { RegionalSessionDO } from "./regional-session";

afterEach(() => vi.unstubAllGlobals());

it("preserves both regions' existing opens and converges without counting a delivery twice", async () => {
  const auth = environment();
  const overseas = await region("overseas", auth, false);
  const cn = await region("cn", auth, false);
  for (const site of [overseas, cn]) {
    expect(
      (
        await site.call(
          "/api/gallery/sources/analoggenie/entries",
          "POST",
          {
            entries: [
              {
                id: "ag-opens",
                name: "Counted circuit",
                projectText: projectText(),
              },
            ],
          },
          undefined,
          true,
        )
      ).status,
    ).toBe(200);
  }
  const open = async (site: typeof cn) =>
    expect((await site.call("/api/gallery/ag-opens/view", "POST")).status).toBe(
      200,
    );
  await open(overseas);
  await open(overseas);
  await open(cn);
  overseas.enable();
  cn.enable();
  const first = await transfer(overseas, cn, "analoggenie-opens");
  await transfer(cn, overseas, "analoggenie-opens");
  const total = async (site: typeof cn) => {
    const response = await site.call(
      "/api/gallery/owner-data",
      "GET",
      undefined,
      undefined,
      true,
    );
    expect(response.status).toBe(200);
    return (await response.json()).mostOpened.find(
      (row: { id: string }) => row.id === "ag-opens",
    ).opens;
  };
  expect(await total(cn)).toBe(3);
  expect(await total(overseas)).toBe(3);
  cn.restart();
  expect(
    (
      await cn.call(
        "/api/resource-sync/analoggenie-opens/changes",
        "POST",
        first,
        "peer-secret",
      )
    ).status,
  ).toBe(200);
  expect(await total(cn)).toBe(3);
  await open(cn);
  await open(overseas);
  await transfer(cn, overseas, "analoggenie-opens");
  await transfer(overseas, cn, "analoggenie-opens");
  expect(await total(cn)).toBe(5);
  expect(await total(overseas)).toBe(5);
  const received = await cn.call(
    "/api/resource-sync/analoggenie-opens/status",
    "GET",
    undefined,
    "peer-secret",
  );
  const status = await received.json();
  const regression = {
    ...JSON.parse(first.payload),
    after: status.received.sequence,
    sequence: status.received.sequence + 1,
  };
  regression.rows[0].sequence = regression.sequence;
  regression.rows[0].opens = 1;
  const payload = JSON.stringify(regression);
  const rejected = await cn.call(
    "/api/resource-sync/analoggenie-opens/changes",
    "POST",
    { payload, digest: sha256Hex(payload) },
    "peer-secret",
  );
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: "open-count-regression",
  });
  expect(await total(cn)).toBe(5);
});

it("pages historical opens while new opens continue, and keeps the peer stream private", async () => {
  const auth = environment();
  const source = await region("overseas", auth, false),
    peer = await region("cn", auth);
  const published = await source.call("/api/gallery/submissions", "POST", {
    name: "Historical counts",
    projectText: projectText(),
  });
  const { id } = await published.json();
  // A pre-sync database fixture, not an alternate path for today's writes.
  const sql = source.sql();
  for (let n = 0; n < 501; n++) {
    const day = new Date(Date.UTC(2024, 0, 1 + n)).toISOString().slice(0, 10);
    sql.exec("INSERT INTO gallery_entry_opens VALUES (?,?,1)", id, day);
  }
  source.enable();
  await source.call(
    "/api/resource-sync/gallery/seed",
    "POST",
    {},
    "admin-secret",
  );
  await transfer(source, peer, "gallery");
  expect(
    (await source.call("/api/resource-sync/gallery-opens/changes?after=0"))
      .status,
  ).toBe(401);
  expect(
    (
      await source.call(
        "/api/resource-sync/gallery-opens/changes?after=0",
        "GET",
        undefined,
        "admin-secret",
      )
    ).status,
  ).toBe(401);
  const first = await transfer(source, peer, "gallery-opens");
  expect(JSON.parse(first.payload).rows).toHaveLength(500);
  // The Owner's view is a new accepted open while the last historical page waits.
  expect(
    (
      await source.call(
        `/api/gallery/${id}/view`,
        "POST",
        undefined,
        undefined,
        true,
      )
    ).status,
  ).toBe(200);
  const second = await transfer(source, peer, "gallery-opens");
  expect(JSON.parse(second.payload).rows).toHaveLength(2);
  expect((await transfer(source, peer, "gallery-opens")).event).toBeNull();
  const data = await peer.call(
    "/api/gallery/owner-data",
    "GET",
    undefined,
    undefined,
    true,
  );
  expect((await data.json()).mostOpened).toContainEqual(
    expect.objectContaining({ id, opens: 502 }),
  );
  // A rollback uses the old aggregate write path against the same durable DB.
  delete peer.env.RESOURCE_REGION;
  peer.restart();
  expect(
    (
      await peer.call(
        `/api/gallery/${id}/view`,
        "POST",
        undefined,
        undefined,
        true,
      )
    ).status,
  ).toBe(200);
  peer.enable();
  await transfer(peer, source, "gallery-opens");
  const afterRollback = await source.call(
    "/api/gallery/owner-data",
    "GET",
    undefined,
    undefined,
    true,
  );
  expect((await afterRollback.json()).mostOpened).toContainEqual(
    expect.objectContaining({ id, opens: 503 }),
  );
  const before = await peer.call(
    "/api/resource-sync/gallery-opens/status",
    "GET",
    undefined,
    "peer-secret",
  );
  const stale = JSON.parse(second.payload);
  stale.after = 0;
  stale.sequence += 1;
  stale.rows = [{ ...stale.rows[0], sequence: stale.sequence }];
  const payload = JSON.stringify(stale);
  expect(
    (
      await peer.call(
        "/api/resource-sync/gallery-opens/changes",
        "POST",
        { payload, digest: sha256Hex(payload) },
        "peer-secret",
      )
    ).status,
  ).toBe(409);
  expect(
    await (
      await peer.call(
        "/api/resource-sync/gallery-opens/status",
        "GET",
        undefined,
        "peer-secret",
      )
    ).json(),
  ).toEqual(await before.json());
});

const IDENTITY_SECRET = "resource-identity-secret-0123456789abcdef";
const AUTHORITY = JSON.stringify({
  origin: ORIGIN,
  clientOrigin: "https://cn.test",
  secret: IDENTITY_SECRET,
});
/** One identity authority both regions consult, as in Production. */
function environment(config: Parameters<typeof galleryEnvironment>[0] = {}) {
  const auth = galleryEnvironment({
    AUTH_REGIONAL_AUTHORITY: AUTHORITY,
    ...config,
  });
  // China reaches the authority over HTTPS; overseas uses its AUTH binding.
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    auth.authDurable.fetch(new Request(input, init)),
  );
  return auth;
}

async function region(
  origin: "cn" | "overseas",
  auth = environment(),
  enabled = true,
  galleryQueries?: string[],
) {
  const cookie = await makerOf(auth);
  const admin = await ownerAccountOf(auth);
  const states = new Map<string, ReturnType<typeof sqliteState>>();
  const stores = new Map<
    string,
    { fetch(request: Request): Promise<Response> }
  >();
  const get = (name: string) => {
    if (!states.has(name))
      states.set(
        name,
        sqliteState(name === "gallery" ? galleryQueries : undefined),
      );
    if (!stores.has(name))
      stores.set(
        name,
        name === "components"
          ? new ComponentLibraryDO(states.get(name)!, env)
          : new GalleryDO(states.get(name)!, env),
      );
    return stores.get(name)!;
  };
  const env = {
    ...auth,
    ...(enabled ? { RESOURCE_REGION: origin } : {}),
    RESOURCE_WRITES_ENABLED: "true",
    RESOURCE_SYNC_TOKEN: "peer-secret",
    RESOURCE_SYNC_ADMIN_TOKEN: "admin-secret",
    PROJECT_IDENTITY_URL: `${ORIGIN}/api/auth/regional/identities`,
    PROJECT_IDENTITY_TOKEN: IDENTITY_SECRET,
    ...(origin === "overseas" ? { AUTH_REGIONAL_AUTHORITY: AUTHORITY } : {}),
    GALLERY: {
      getByName: (name: string) => ({
        fetch: (url: string, init?: RequestInit) =>
          get(name).fetch(new Request(url, init)),
      }),
    },
    COMPONENT_LIBRARY: {
      getByName: () => ({
        fetch: (url: string, init?: RequestInit) =>
          get("components").fetch(new Request(url, init)),
      }),
    },
  };
  const call = async (
    path: string,
    method = "GET",
    body?: unknown,
    token?: string,
    owner = false,
  ) => {
    const request = await withTestDedication(
      env,
      new Request(ORIGIN + path, {
        method,
        headers: {
          origin: ORIGIN,
          cookie: owner ? admin : cookie,
          ...(token ? { authorization: "Bearer " + token } : {}),
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return (
      (await routeResourceSync(request, env)) ??
      (await routeComponentLibraryRequest(request, env)) ??
      (await routeGalleryRequest(request, env))!
    );
  };
  return {
    env,
    call,
    restart: () => stores.clear(),
    /** A store's SQL, as a migration or another release would change it. */
    sql: (name = "gallery") => {
      get(name);
      return states.get(name)!.storage.sql;
    },
    cookie,
    admin,
    enable: () => {
      env.RESOURCE_REGION = origin;
      stores.clear();
    },
    closeWrites: () => {
      env.RESOURCE_WRITES_ENABLED = "false";
      stores.clear();
    },
  };
}
it("refuses a Store restore when only publication replication is active", async () => {
  const site = await region("cn");
  const response = await site.env.GALLERY.getByName("gallery").fetch(
    "https://gallery/schema-restore",
    {
      method: "POST",
      body: JSON.stringify({
        backup: {
          format: "analog-canvas-gallery-schema-backup-v1",
          tables: {
            galleryEntries: [],
            galleryEntryVersions: [],
            galleryLikes: [],
            cloudProjects: [],
          },
        },
      }),
    },
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: "regional-coordination-required",
  });
});

it("copies a publication with its identity; only its publishing region can change it", async () => {
  const auth = environment();
  const source = await region("overseas", auth),
    destination = await region("cn", auth);
  const definition = {
    symbol: {
      ...builtInSymbols.find((s) => s.id === "resistor")!,
      name: "Regional resistor",
    },
    electrical: deviceDescriptor("resistor"),
  };
  const created = await source.call("/api/components/replica-test", "PUT", {
    definition,
    revision: 0,
  });
  expect(created.status).toBe(200);
  const before = await created.json();
  const feed = await source.call(
    "/api/resource-sync/components/changes?after=0",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(feed.status).toBe(200);
  const change = await feed.json();
  const copied = await destination.call(
    "/api/resource-sync/components/changes",
    "POST",
    change,
    "peer-secret",
  );
  expect(copied.status).toBe(200);
  const received = await (
    await destination.call("/api/components/replica-test")
  ).json();
  expect(received.entry).toMatchObject({
    id: "replica-test",
    revision: 1,
    authorId: before.entry.authorId,
    definition: {
      symbol: { id: "user-replica-test-r1", name: "Regional resistor" },
    },
  });
  const changed = {
    ...definition,
    symbol: { ...definition.symbol, name: "Forbidden edit" },
  };
  const refused = await destination.call(
    "/api/components/replica-test",
    "PUT",
    { definition: changed, revision: 1 },
  );
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: "RESOURCE_SOURCE_READ_ONLY",
  });
  expect(
    (await (await source.call("/api/components/replica-test")).json()).entry
      .revision,
  ).toBe(1);
});

async function transfer(
  source: Awaited<ReturnType<typeof region>>,
  target: Awaited<ReturnType<typeof region>>,
  stream: string,
) {
  const status = await (
    await target.call(
      "/api/resource-sync/" + stream + "/status",
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
  const after = status.received?.sequence ?? 0;
  const feed = await source.call(
    "/api/resource-sync/" + stream + "/changes?after=" + after,
    "GET",
    undefined,
    "peer-secret",
  );
  expect(feed.status).toBe(200);
  const event = await feed.json();
  if (event.event === null) return event;
  const result = await target.call(
    "/api/resource-sync/" + stream + "/changes",
    "POST",
    event,
    "peer-secret",
  );
  expect(result.status, JSON.stringify(await result.clone().json())).toBe(200);
  return event;
}

it("carries matching checked public card receipts through the replica transport", async () => {
  const auth = environment();
  const source = await region("overseas", auth);
  const peer = await region("cn", auth);
  const publication = "Regional amplifier";
  const description = "At 3.3 V, DC gain is 62 dB.";
  const submitted = await source.call("/api/gallery/submissions", "POST", {
    name: publication,
    description,
    projectText: projectText(publication),
  });
  expect(submitted.status).toBe(201);
  const { id } = await submitted.json();
  await transfer(source, peer, "gallery");
  const evidence = { publication, description, structured: [] };
  const digest = galleryCardEvidenceDigest(evidence);
  await refreshGalleryCardModels(
    source.sql(),
    async () => ({
      readings: [
        {
          source: "author",
          label: "DC gain",
          value: "62",
          unit: "dB",
          quote: description,
          conditions: ["3.3 V"],
        },
      ],
    }),
    1,
    true,
  );
  const checked = await savedGalleryCardAnswer(source.sql(), id, digest).json();
  const statusPath = "/api/resource-sync/gallery/status";
  const writePath = "/api/resource-sync/gallery/changes?card-jobs=1";
  const status = await peer.call(statusPath, "GET", undefined, "peer-secret");
  expect(status.headers.get("x-canvas-gallery-card-jobs")).toBe("1");
  const jobs = await peer.call(
    statusPath + "?card-jobs=1",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(await jobs.json()).toEqual({ jobs: [{ entryId: id, digest }] });
  expect(
    (
      await peer.call(writePath, "POST", {
        entryId: id,
        digest,
        selection: checked,
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await peer.call(
        writePath,
        "POST",
        { entryId: id, digest: "0".repeat(64), selection: checked },
        "peer-secret",
      )
    ).status,
  ).toBe(409);
  expect(
    (
      await peer.call(
        writePath,
        "POST",
        {
          entryId: id,
          digest,
          selection: {
            readings: [
              {
                source: "author",
                label: "DC gain",
                value: "999",
                unit: "dB",
                quote: description,
                conditions: ["3.3 V"],
              },
            ],
          },
        },
        "peer-secret",
      )
    ).status,
  ).toBe(422);
  const deferred = await peer.call(
    writePath,
    "POST",
    { entryId: id, digest, selection: null },
    "peer-secret",
  );
  expect(deferred.status).toBe(202);
  const due = await peer.call(
    statusPath + "?card-jobs=1",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(await due.json()).toEqual({ jobs: [] });
  const accepted = await peer.call(
    writePath,
    "POST",
    { entryId: id, digest, selection: checked },
    "peer-secret",
  );
  expect(accepted.status).toBe(200);
  const detail = await (
    await peer.call("/api/gallery/" + id + "?summary=1")
  ).json();
  expect(detail.entry).toMatchObject({
    cardSummaryReady: true,
    card: {
      metrics: ["DC gain 62 dB"],
      conditions: ["3.3 V"],
    },
  });
  const replay = await peer.call(
    writePath,
    "POST",
    { entryId: id, digest, selection: checked },
    "peer-secret",
  );
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ saved: false });
});

it("reports authenticated Community card coverage on both regional peers", async () => {
  const auth = environment();
  const path = "/api/resource-sync/gallery/status?card-coverage=1";
  for (const key of ["cn", "overseas"] as const) {
    const site = await region(key, auth);
    const publish = async (name: string, description: string) => {
      const response = await site.call("/api/gallery/submissions", "POST", {
        name,
        description,
        projectText: projectText(name),
      });
      expect(response.status).toBe(201);
      return (await response.json()).id;
    };
    const completed = await publish(
      "Evaluated without a card",
      "A compact amplifier.",
    );
    await publish("Ready to evaluate", "Gain 25 dB.");
    const retry = await publish("Awaiting a retry", "Gain 26 dB.");
    const unqueued = await publish("Unqueued historical work", "Gain 27 dB.");
    await publish("No public evidence", "");
    const withdrawn = await publish("Withdrew public evidence", "Gain 28 dB.");
    const inline = await publish("Inline public testbench", "");
    const sql = site.sql();
    sql.exec(
      "UPDATE gallery_card_summaries SET ready_at=NULL WHERE id=?",
      completed,
    );
    sql.exec(
      "UPDATE gallery_card_summaries SET ready_at=? WHERE id=?",
      Date.now() + 60_000,
      retry,
    );
    sql.exec("DELETE FROM gallery_card_summaries WHERE id=?", unqueued);
    sql.exec(
      "UPDATE gallery_entries SET description='',public_simulation=0 WHERE id=?",
      withdrawn,
    );
    sql.exec(
      "UPDATE gallery_entries SET project_text=?,testbench_text=NULL,public_simulation=1 WHERE id=?",
      testbenchProjectText("Inline public testbench"),
      inline,
    );

    expect((await site.call(path)).status).toBe(401);
    const response = await site.call(path, "GET", undefined, "peer-secret");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      publicEntries: 7,
      evaluated: 1,
      queued: 1,
      retrying: 1,
      eligibleWithoutJob: 2,
      skipped: 2,
    });
  }
});

it("refreshes the observed Ahuja revision and waits for a receipt with cited working points", async () => {
  const auth = environment();
  const source = await region("overseas", auth);
  const peer = await region("cn", auth);
  const publication = "Ahuja op amp";
  const description =
    "Into 5 pF at tt, 27 °C: 75.3 dB gain, 27 MHz unity-gain frequency. Plain Miller needs 3.5 pF.";
  const result = await source.call("/api/gallery/submissions", "POST", {
    name: publication,
    description,
    projectText: projectText(publication),
  });
  const { id: previousId } = await result.json();
  await transfer(source, peer, "gallery");
  const id = "947zh4nn9r";
  const observedDigest =
    "47ca0a63c7e5094486a6c4bcdfdc43e33505c70220cd1315baa6afb6c0c0b351";
  const oldReading = {
    source: "author",
    label: "Gain",
    value: "75.3",
    unit: "dB",
    quote: "75.3 dB gain",
    conditions: [],
  };
  const oldSelection = {
    readings: [
      oldReading,
      {
        ...oldReading,
        label: "Unity-gain frequency",
        value: "27",
        unit: "MHz",
        quote: "27 MHz unity-gain frequency",
      },
    ],
  };
  const metrics = ["Gain 75.3 dB", "Unity-gain frequency 27 MHz"];
  for (const site of [source, peer]) {
    const sql = site.sql();
    // Seed the evaluated result and evidence digest from the preceding release.
    sql.exec("UPDATE gallery_entries SET id=? WHERE id=?", id, previousId);
    sql.exec(
      "UPDATE gallery_card_summaries SET id=?,ready_at=NULL,card=?,proof=?,evidence_digest=? WHERE id=?",
      id,
      JSON.stringify({
        source: "author",
        metrics,
        conditions: [],
      }),
      JSON.stringify(oldSelection),
      observedDigest,
      previousId,
    );
    if (site === peer)
      sql.exec(
        "UPDATE gallery_card_summaries SET ready_at=?,evidence_digest=NULL WHERE id=?",
        Date.now() + 60_000,
        id,
      );
    sql.exec(
      "DELETE FROM data_migrations WHERE id='2026-12-06-ahuja-focused-working-point'",
    );
    site.restart();
  }
  const detailPath = "/api/gallery/" + id + "?summary=1";
  for (const site of [source, peer])
    expect(
      (await (await site.call(detailPath)).json()).entry,
    ).not.toHaveProperty("cardSummaryReady");

  const digest = galleryCardEvidenceDigest({
    publication,
    description,
    structured: [],
  });
  const writePath = "/api/resource-sync/gallery/changes?card-jobs=1";
  const jobs = await peer.call(
    "/api/resource-sync/gallery/status?card-jobs=1",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(await jobs.json()).toEqual({ jobs: [{ entryId: id, digest }] });
  const receive = (selection: unknown) =>
    peer.call(
      writePath,
      "POST",
      { entryId: id, digest, selection },
      "peer-secret",
    );
  const withConditions = (conditions: string[]) =>
    oldSelection.readings.map((reading) => ({
      ...reading,
      quote: description,
      conditions,
    }));
  const conditions = ["5 pF", "tt", "27 °C"];
  const [gain, frequency] = withConditions(conditions);
  const refused = [
    oldSelection,
    { readings: withConditions(["3.5 pF", "tt", "27 °C"]) },
    { readings: withConditions(["27 °C"]) },
    {
      readings: [{ ...gain, conditions: [...conditions, "3.5 pF"] }, frequency],
    },
  ];
  for (const selection of refused)
    expect((await receive(selection)).status).toBe(202);
  // A gain in farads is no figure at all.
  expect(
    (
      await receive({
        readings: [{ ...gain, value: "5", unit: "pF" }, frequency],
      })
    ).status,
  ).toBe(422);
  expect((await (await peer.call(detailPath)).json()).entry).not.toHaveProperty(
    "card",
  );

  await refreshGalleryCardModels(
    source.sql(),
    galleryCardModel({
      GALLERY_AI: {
        async run(_model, { messages }) {
          expect(JSON.parse(messages[1]!.content).quote).toBe(
            "Into 5 pF at tt, 27 °C: 75.3 dB gain, 27 MHz unity-gain frequency.",
          );
          return {
            response: { load: "5 pF", corner: "tt", temperature: "27 °C" },
          };
        },
      },
    })!,
    1,
    true,
  );
  const newer = await savedGalleryCardAnswer(source.sql(), id, digest).json();
  expect(await (await receive(newer)).json()).toEqual({ saved: true });
  for (const site of [source, peer])
    expect((await (await site.call(detailPath)).json()).entry).toMatchObject({
      cardSummaryReady: true,
      card: { source: "author", metrics, conditions },
    });
});

it("keeps a saved Gallery card when only replica presentation changes", async () => {
  const auth = environment();
  const source = await region("overseas", auth);
  const peer = await region("cn", auth);
  const publication = {
    name: "Regional amplifier",
    description: "DC gain is 62 dB.",
    projectText: projectText("Regional amplifier"),
  };
  const submitted = await source.call(
    "/api/gallery/submissions",
    "POST",
    publication,
  );
  expect(submitted.status).toBe(201);
  const path = "/api/gallery/" + (await submitted.json()).id;
  await transfer(source, peer, "gallery");
  const sql = peer.sql();
  sql.exec("UPDATE gallery_card_summaries SET legacy=1");
  await refreshGalleryCardModels(
    sql,
    async () => ({
      readings: [
        {
          source: "author",
          label: "DC gain",
          value: "62",
          unit: "dB",
          quote: publication.description,
          conditions: [],
        },
      ],
    }),
    1,
    true,
  );
  const detail = async () =>
    (await (await peer.call(path + "?summary=1")).json()).entry;
  const before = await detail();
  expect(before.cardSummaryReady).toBe(true);
  expect(before.card.metrics).toEqual(["DC gain 62 dB"]);

  const pinned = await source.call(
    path + "/presentation",
    "PATCH",
    { pinned: true },
    undefined,
    true,
  );
  expect(pinned.status).toBe(200);
  await transfer(source, peer, "gallery");
  expect(await detail()).toMatchObject({
    pinnedAt: expect.any(String),
    cardSummaryReady: true,
    card: before.card,
  });

  const changed = await source.call(path, "PUT", {
    ...publication,
    description: "DC gain is 68 dB.",
  });
  expect(changed.status).toBe(200);
  await transfer(source, peer, "gallery");
  const after = await detail();
  expect(after).not.toHaveProperty("card");
  expect(after).not.toHaveProperty("cardSummaryReady");
  expect(sql.exec("SELECT legacy FROM gallery_card_summaries").one()).toEqual({
    legacy: 1,
  });
});

it("copies migrated publication schemas whose named columns have a different physical order", async () => {
  const auth = environment();
  const overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const created = await overseas.call("/api/gallery/submissions", "POST", {
    name: "Migrated publication",
    projectText: projectText(),
  });
  expect(created.status).toBe(201);
  const published = await created.json();
  const feed = await overseas.call(
    "/api/resource-sync/gallery/changes?after=0",
    "GET",
    undefined,
    "peer-secret",
  );
  const envelope = await feed.json();
  const event = JSON.parse(envelope.payload);
  // ALTER TABLE appends columns; an older store need not have CREATE TABLE's order.
  event.schema[0].columns.reverse();
  const payload = JSON.stringify(event);
  const copied = await cn.call(
    "/api/resource-sync/gallery/changes",
    "POST",
    { payload, digest: sha256Hex(payload) },
    "peer-secret",
  );
  expect(copied.status).toBe(200);
  expect(
    await (await cn.call("/api/gallery/" + published.id)).json(),
  ).toMatchObject({
    entry: { id: published.id, name: "Migrated publication" },
  });
  // Different tables or keys are still incompatible, even with a valid hash.
  for (const change of [
    (e: typeof event) => (e.schema[1].name = "unrecognized_table"),
    (e: typeof event) => (e.schema[1].key = "id"),
    (e: typeof event) => e.schema.pop(),
  ]) {
    const altered = JSON.parse(payload);
    change(altered);
    const invalid = JSON.stringify(altered);
    const refused = await cn.call(
      "/api/resource-sync/gallery/changes",
      "POST",
      { payload: invalid, digest: sha256Hex(invalid) },
      "peer-secret",
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid-resource-event" });
  }
});
it("copies Gallery and Dataset publications through separate streams without publishing private Projects", async () => {
  const auth = environment();
  const overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const created = await cn.call("/api/gallery/submissions", "POST", {
    name: "China publication",
    projectText: projectText(),
  });
  expect(created.status).toBe(201);
  const published = await created.json();
  await transfer(cn, overseas, "gallery");
  const read = await (
    await overseas.call("/api/gallery/" + published.id)
  ).json();
  expect(read).toMatchObject({
    entry: { id: published.id, name: "China publication" },
  });
  const imported = await overseas.call(
    "/api/gallery/sources/analoggenie/entries",
    "POST",
    {
      entries: [
        {
          id: "ag-regional-fixture",
          name: "Dataset fixture",
          projectText: projectText(),
        },
      ],
    },
    undefined,
    true,
  );
  expect(await imported.json()).toMatchObject({ results: [{ ok: true }] });
  await transfer(overseas, cn, "analoggenie");
  expect(
    (await (await cn.call("/api/gallery?source=analoggenie")).json()).entries,
  ).toContainEqual(
    expect.objectContaining({
      id: "ag-regional-fixture",
      name: "Dataset fixture",
    }),
  );
  expect(
    await (
      await cn.call(
        "/api/gallery/sources/analoggenie/entries",
        "POST",
        {
          entries: [
            {
              id: "ag-regional-fixture",
              name: "Forbidden",
              projectText: projectText(),
            },
          ],
        },
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({ results: [{ ok: false, error: "http-409" }] });
  expect((await (await cn.call("/api/projects")).json()).projects).toEqual([]);
});

it("retries safely across restart, propagates withdrawal, and rejects tampering, reordering and a local ID collision", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const body = {
    definition: {
      symbol: {
        ...builtInSymbols.find((s) => s.id === "resistor")!,
        name: "First",
      },
      electrical: deviceDescriptor("resistor"),
    },
    revision: 0,
  };
  expect(
    (await source.call("/api/components/first-fixture", "PUT", body)).status,
  ).toBe(200);
  const first = await transfer(source, peer, "components");
  peer.restart();
  source.restart();
  expect(
    (
      await peer.call(
        "/api/resource-sync/components/changes",
        "POST",
        first,
        "peer-secret",
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await peer.call(
        "/api/resource-sync/components/changes",
        "POST",
        { ...first, payload: first.payload.replace("First", "Tampered") },
        "peer-secret",
      )
    ).status,
  ).toBe(400);
  expect((await peer.call("/api/resource-sync/components/status")).status).toBe(
    401,
  );
  expect(
    (
      await source.call("/api/components/first-fixture", "PATCH", {
        action: "delete",
        revision: 1,
      })
    ).status,
  ).toBe(200);
  const withdrawn = await transfer(source, peer, "components");
  expect(
    (await (await peer.call("/api/components/first-fixture")).json()).entry
      .status,
  ).toBe("deleted");
  await peer.call(
    "/api/resource-sync/components/changes",
    "POST",
    first,
    "peer-secret",
  );
  expect(
    (await (await peer.call("/api/components/first-fixture")).json()).entry
      .status,
  ).toBe("deleted");
  expect(
    (await source.call("/api/components/second-fixture", "PUT", body)).status,
  ).toBe(200);
  const later = await (
    await source.call(
      "/api/resource-sync/components/changes?after=" +
        JSON.parse(withdrawn.payload).sequence,
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
  const fresh = await region("overseas", auth);
  expect(
    (
      await fresh.call(
        "/api/resource-sync/components/changes",
        "POST",
        later,
        "peer-secret",
      )
    ).status,
  ).toBe(409);
  expect(
    (await fresh.call("/api/components/first-fixture", "PUT", body)).status,
  ).toBe(200);
  expect(
    (
      await fresh.call(
        "/api/resource-sync/components/changes",
        "POST",
        first,
        "peer-secret",
      )
    ).status,
  ).toBe(409);
  expect(
    (await (await fresh.call("/api/components/first-fixture")).json()).entry
      .status,
  ).toBe("shared");
});

it("seeds historical publications without rewriting them; closed writes still accept replica catch-up", async () => {
  const auth = environment(),
    source = await region("overseas", auth, false),
    target = await region("cn", auth);
  const body = {
    definition: {
      symbol: {
        ...builtInSymbols.find((s) => s.id === "resistor")!,
        name: "Historical",
      },
      electrical: deviceDescriptor("resistor"),
    },
    revision: 0,
  };
  const created = await (
    await source.call("/api/components/historical-fixture", "PUT", body)
  ).json();
  expect(
    (
      await source.call(
        "/api/resource-sync/components/status",
        "GET",
        undefined,
        "peer-secret",
      )
    ).status,
  ).toBe(404);
  source.enable();
  expect(
    (
      await source.call(
        "/api/resource-sync/components/seed",
        "POST",
        {},
        "peer-secret",
      )
    ).status,
  ).toBe(401);
  expect(
    await (
      await source.call(
        "/api/resource-sync/components/seed",
        "POST",
        {},
        "admin-secret",
      )
    ).json(),
  ).toMatchObject({ seeded: 1 });
  expect(
    (await (await source.call("/api/components/historical-fixture")).json())
      .entry,
  ).toEqual(created.entry);
  target.closeWrites();
  await transfer(source, target, "components");
  expect(
    (await (await target.call("/api/components/historical-fixture")).json())
      .entry,
  ).toEqual(created.entry);
  expect(
    (
      await target.call("/api/components/new-fixture", "PUT", {
        ...body,
        definition: {
          ...body.definition,
          symbol: { ...body.definition.symbol, name: "New local" },
        },
      })
    ).status,
  ).toBe(503);
  expect(
    await (
      await target.call(
        "/api/resource-sync/components/changes?after=0",
        "GET",
        undefined,
        "peer-secret",
      )
    ).json(),
  ).toMatchObject({ event: null, sequence: 0 });
});

it("retains local recycled publications independently of foreign copies", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const publish = async (site: typeof source, name: string) => {
    const result = await site.call("/api/gallery/submissions", "POST", {
      name,
      projectText: projectText(name),
    });
    expect(result.status).toBe(201);
    return (await result.json()).id as string;
  };
  const foreign = await publish(source, "Foreign retained");
  expect(
    (await source.call(`/api/gallery/${foreign}/recycle`, "POST", {})).status,
  ).toBe(200);
  await transfer(source, peer, "gallery");
  const local: string[] = [];
  for (let i = 0; i < 26; i++) {
    const id = await publish(peer, `Local retained ${i}`);
    expect(
      (await peer.call(`/api/gallery/${id}/recycle`, "POST", {})).status,
    ).toBe(200);
    local.push(id);
  }
  const entries = (await (await peer.call("/api/gallery/mine")).json()).entries;
  expect(
    entries.filter((e: { id: string }) => local.includes(e.id)),
  ).toHaveLength(25);
  expect(entries).toContainEqual(
    expect.objectContaining({ id: foreign, status: "recycled" }),
  );
});

it("renames the account and local bylines without editing foreign publications", async () => {
  let destination: Awaited<ReturnType<typeof region>>;
  const auth = environment({
    GALLERY: {
      getByName: (name: string) => ({
        fetch: (url: string, init?: RequestInit) =>
          destination.env.GALLERY.getByName(name).fetch(url, init),
      }),
    },
  });
  const source = await region("cn", auth);
  destination = await region("overseas", auth);
  const publish = async (site: typeof source, name: string) =>
    (
      await (
        await site.call("/api/gallery/submissions", "POST", {
          name,
          projectText: projectText(name),
        })
      ).json()
    ).id;
  const foreign = await publish(source, "Foreign byline");
  await transfer(source, destination, "gallery");
  const local = await publish(destination, "Local byline");
  const before = await (
    await destination.call(`/api/gallery/${foreign}`)
  ).json();
  const renamed = await auth.authDurable.fetch(
    new Request(ORIGIN + "/api/auth/profile", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: destination.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ displayName: "Regional author" }),
    }),
  );
  expect(renamed.status).toBe(200);
  expect((await renamed.json()).user.displayName).toBe("Regional author");
  expect(
    (await (await destination.call(`/api/gallery/${local}`)).json()).entry
      .author,
  ).toBe("Regional author");
  expect(
    (await (await destination.call(`/api/gallery/${foreign}`)).json()).entry
      .author,
  ).toBe(before.entry.author);
});

it("retires hosted simulation check queueing and scopes local check inputs to the publishing region", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const foreign = (
    await (
      await source.call("/api/gallery/submissions", "POST", {
        name: "Foreign checked",
        projectText: testbenchProjectText(),
      })
    ).json()
  ).id;
  await transfer(source, peer, "gallery");
  const local = (
    await (
      await peer.call("/api/gallery/submissions", "POST", {
        name: "Local checked",
        projectText: testbenchProjectText("Local checked"),
      })
    ).json()
  ).id;
  const retired = await peer.call(
    "/api/gallery/simulation-checks",
    "POST",
    { all: true },
    undefined,
    true,
  );
  expect(retired.status).toBe(410);
  expect(await retired.json()).toMatchObject({
    error: "hosted-simulation-retired",
  });
  const localInput = await peer.call(
    `/api/gallery/${local}/simulation-check/input`,
    "GET",
    undefined,
    undefined,
    true,
  );
  expect(localInput.status).toBe(200);
  const foreignInput = await peer.call(
    `/api/gallery/${foreign}/simulation-check/input`,
    "GET",
    undefined,
    undefined,
    true,
  );
  expect(foreignInput.status).toBe(409);
  expect(await foreignInput.json()).toEqual({ error: "wrong-writer" });
});

it("replicates hard deletion without reviving it on a stale receipt", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const created = await source.call("/api/gallery/submissions", "POST", {
    name: "Delete fixture",
    projectText: projectText(),
  });
  expect(created.status).toBe(201);
  const id = (await created.json()).id;
  const original = await transfer(source, peer, "gallery");
  expect((await peer.call(`/api/gallery/${id}`)).status).toBe(200);
  expect((await source.call(`/api/gallery/${id}`, "DELETE")).status).toBe(200);
  await transfer(source, peer, "gallery");
  peer.restart();
  expect((await peer.call(`/api/gallery/${id}`)).status).toBe(404);
  expect(
    (
      await peer.call(
        "/api/resource-sync/gallery/changes",
        "POST",
        original,
        "peer-secret",
      )
    ).status,
  ).toBe(200);
  expect((await peer.call(`/api/gallery/${id}`)).status).toBe(404);
});

it("removes a deleted circuit's leftover picture from the region that owns it, and so from both", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const created = await source.call("/api/gallery/submissions", "POST", {
    name: "Deleted long ago",
    projectText: projectText(),
  });
  const id = (await created.json()).id;
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
  const image = { type: "image/png", data: bytes.toString("base64") };
  expect(
    (
      await source.call(`/api/gallery/${id}/reference`, "PUT", {
        image,
        rights: true,
      })
    ).status,
  ).toBe(200);
  const sync = async () => {
    for (let i = 0; i < 20; i++)
      if ((await transfer(source, peer, "gallery")).event === null) return;
    throw new Error("Gallery did not reach its source sequence");
  };
  await sync();
  // As a deletion before #3151 left it: the circuit gone, its picture not.
  source.sql().exec("DELETE FROM gallery_entry_versions");
  source.sql().exec("DELETE FROM gallery_entries WHERE id = ?", id);
  await sync();
  const pictures = (site: typeof source) =>
    site.sql().exec("SELECT entry_id FROM entry_references").toArray().length;
  expect([source, peer].map(pictures)).toEqual([1, 1]);
  // Each region's own scheduled pass, on a host too busy for optional work.
  await scheduledGalleryMaintenance(peer.env as never, 250);
  expect([source, peer].map(pictures)).toEqual([1, 1]);
  await scheduledGalleryMaintenance(source.env as never, 250);
  await sync();
  expect([source, peer].map(pictures)).toEqual([0, 0]);
});

it("copies reference images, blind reviews and fix history with their publication", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const created = await source.call("/api/gallery/submissions", "POST", {
    name: "Reviewed fixture",
    projectText: projectText(),
  });
  const id = (await created.json()).id;
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
  const image = { type: "image/png", data: bytes.toString("base64") };
  expect(
    (
      await source.call(`/api/gallery/${id}/reference`, "PUT", {
        image,
        rights: true,
      })
    ).status,
  ).toBe(200);
  const revision = (await (await source.call(`/api/gallery/${id}`)).json())
    .entry.previewRevision;
  const reviewed = await source.call(
    `/api/gallery/${id}/reviews`,
    "POST",
    { revision, verdict: "issue", flags: ["wiring"], note: "Synthetic review" },
    undefined,
    true,
  );
  expect(reviewed.status).toBe(200);
  await transfer(source, peer, "gallery");
  await transfer(source, peer, "gallery-interactions");
  const read = await peer.call(`/api/gallery/${id}/reference`);
  expect(read.status).toBe(200);
  expect(Buffer.from(await read.arrayBuffer())).toEqual(bytes);
  // The drawing's author reads the copied review of it.
  expect(
    await (await peer.call(`/api/gallery/${id}/reviews`)).json(),
  ).toMatchObject({
    items: [{ kind: "issue", flags: ["wiring"] }],
  });
  expect(
    await (
      await peer.call(
        `/api/gallery/${id}/reviews`,
        "GET",
        undefined,
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({
    items: [
      expect.objectContaining({ kind: "issue", note: "Synthetic review" }),
    ],
  });
  expect(
    (await peer.call(`/api/gallery/${id}/reference`, "DELETE")).status,
  ).toBe(409);
  expect(
    (
      await source.call(`/api/gallery/${id}`, "PUT", {
        name: "Updated fixture",
        projectText: wiredProjectText("Updated fixture"),
      })
    ).status,
  ).toBe(200);
  await transfer(source, peer, "gallery");
  const history = await (
    await peer.call(
      `/api/gallery/${id}/reviews`,
      "GET",
      undefined,
      undefined,
      true,
    )
  ).json();
  expect(history).toMatchObject({
    items: [expect.objectContaining({ current: false })],
    fixes: [expect.objectContaining({ addressed: 1 })],
  });
  expect((await source.call(`/api/gallery/${id}`, "DELETE")).status).toBe(200);
  await transfer(source, peer, "gallery");
  expect((await peer.call(`/api/gallery/${id}`)).status).toBe(404);
  expect((await peer.call(`/api/gallery/${id}/reference`)).status).toBe(404);
  expect(
    await (
      await peer.call(
        "/api/gallery/review/community/people",
        "GET",
        undefined,
        undefined,
        true,
      )
    ).json(),
  ).toEqual(
    await (
      await source.call(
        "/api/gallery/review/community/people",
        "GET",
        undefined,
        undefined,
        true,
      )
    ).json(),
  );
});

it("reuses replicated Gallery statistics until a contributing fact changes", async () => {
  const queries: string[] = [];
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth, true, queries);
  const { id, previewRevision: revision } = await (
    await source.call("/api/gallery/submissions", "POST", {
      name: "Statistics",
      projectText: projectText(),
    })
  ).json();
  await transfer(source, peer, "gallery");
  expect(
    (
      await source.call(
        `/api/gallery/${id}/reviews`,
        "POST",
        {
          revision,
          verdict: "issue",
          flags: ["wiring"],
          note: "Synthetic review",
        },
        undefined,
        true,
      )
    ).status,
  ).toBe(200);
  const stats = async () =>
    (await peer.call("/api/gallery/stats?source=community")).json();
  const beforeReview = await stats();
  expect(beforeReview.summary).toMatchObject({ circuits: 1, likes: 0 });
  await transfer(source, peer, "gallery-interactions");
  expect(await stats()).toEqual(beforeReview);
  expect(
    (await source.call(`/api/gallery/${id}/like`, "POST", {})).status,
  ).toBe(200);
  const like = await transfer(source, peer, "gallery-interactions");
  const liked = await stats();
  expect(liked.summary).toMatchObject({ likes: 1, liked: 1 });
  expect(
    (
      await peer.call(
        "/api/resource-sync/gallery-interactions/changes",
        "POST",
        like,
        "peer-secret",
      )
    ).status,
  ).toBe(200);
  expect(await stats()).toEqual(liked);
  expect(
    (await source.call(`/api/gallery/${id}/like`, "POST", {})).status,
  ).toBe(200);
  await transfer(source, peer, "gallery-interactions");
  expect((await stats()).summary).toMatchObject({ likes: 0, liked: 0 });
  const beforePin = await stats();
  const search = async () =>
    (await peer.call("/api/gallery?source=community&q=Statistics")).json();
  expect((await search()).total).toBe(1);
  for (const pinned of [true, false]) {
    expect(
      (
        await source.call(
          `/api/gallery/${id}/presentation`,
          "PATCH",
          { pinned },
          undefined,
          true,
        )
      ).status,
    ).toBe(200);
    await transfer(source, peer, "gallery");
    expect(await stats()).toEqual(beforePin);
    queries.length = 0;
    const wall = await search();
    expect(wall.total).toBe(1);
    expect(Boolean(wall.entries[0].pinnedAt)).toBe(pinned);
    expect(
      queries.filter((query) => query.includes("COUNT(*) AS total")),
    ).toEqual([]);
  }
  expect(
    (
      await source.call(`/api/gallery/${id}`, "PUT", {
        name: "Edited",
        tags: ["ota"],
        projectText: projectText(),
      })
    ).status,
  ).toBe(200);
  await transfer(source, peer, "gallery");
  expect((await stats()).summary.tags).toEqual([{ tag: "ota", circuits: 1 }]);
  expect((await search()).total).toBe(0);
  expect((await source.call(`/api/gallery/${id}`, "DELETE")).status).toBe(200);
  await transfer(source, peer, "gallery");
  expect((await stats()).summary.circuits).toBe(0);
});

it("seeds historical drawings and rootless figures in bounded, deduplicated batches", async () => {
  const source = await region("overseas", environment(), false);
  for (let i = 0; i < 49; i++) {
    const result = await source.call(
      "/api/gallery/sources/analoggenie/entries",
      "POST",
      {
        entries: [
          {
            id: `ag-batch-${i}`,
            name: `Drawing ${i}`,
            projectText: projectText(),
          },
        ],
      },
      undefined,
      true,
    );
    expect(await result.json()).toMatchObject({ results: [{ ok: true }] });
  }
  const figure = {
    type: "image/png",
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]).toString(
      "base64",
    ),
  };
  const imported = await source.call(
    "/api/gallery/sources/analoggenie/comparisons",
    "POST",
    {
      comparisons: ["ag-batch-0", "ag-orphan-a", "ag-orphan-b"].map((id) => ({
        id,
        verdict: "match",
        figure,
      })),
    },
    undefined,
    true,
  );
  expect(await imported.json()).toMatchObject({
    results: [{ ok: true }, { ok: true }, { ok: true }],
  });
  source.enable();
  for (const expected of [
    { seeded: 50, more: true },
    { seeded: 1, more: false },
    { seeded: 0, more: false },
  ]) {
    const response = await source.call(
      "/api/resource-sync/analoggenie/seed",
      "POST",
      {},
      "admin-secret",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
  }
  const ids = [];
  let after = 0;
  while (true) {
    const response = await source.call(
      `/api/resource-sync/analoggenie/changes?after=${after}`,
      "GET",
      undefined,
      "peer-secret",
    );
    const envelope = await response.json();
    if (envelope.event === null) break;
    const event = JSON.parse(envelope.payload);
    ids.push(event.id);
    after = event.sequence;
  }
  expect(ids).toHaveLength(51);
  expect(new Set(ids).size).toBe(51);
  expect(ids).toContain("ag-orphan-a");
  expect(ids).toContain("ag-orphan-b");
});

it("seeds Dataset figures imported before their drawings, and reserves their origin", async () => {
  const auth = environment(),
    source = await region("overseas", auth, false),
    peer = await region("cn", auth);
  const id = "ag-early-figure";
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
  const figure = { type: "image/png", data: bytes.toString("base64") };
  const imported = await source.call(
    "/api/gallery/sources/analoggenie/comparisons",
    "POST",
    {
      comparisons: [
        { id, verdict: "match", sourceNetlist: "* synthetic", figure },
      ],
    },
    undefined,
    true,
  );
  expect(await imported.json()).toMatchObject({ results: [{ ok: true }] });
  source.enable();
  expect(
    await (
      await source.call(
        "/api/resource-sync/analoggenie/seed",
        "POST",
        {},
        "admin-secret",
      )
    ).json(),
  ).toMatchObject({ seeded: 1 });
  const orphan = await transfer(source, peer, "analoggenie");
  const unseeded = await region("cn", auth, false);
  expect(
    await (
      await unseeded.call(
        "/api/gallery/sources/analoggenie/comparisons",
        "POST",
        { comparisons: [{ id, verdict: "match", figure }] },
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({ results: [{ ok: true }] });
  unseeded.enable();
  expect(
    (
      await unseeded.call(
        "/api/resource-sync/analoggenie/changes",
        "POST",
        orphan,
        "peer-secret",
      )
    ).status,
  ).toBe(409);
  expect(
    await (
      await peer.call("/api/gallery/sources/analoggenie/comparisons")
    ).json(),
  ).toMatchObject({ comparisons: [] });
  const entry = {
    id,
    name: "Early figure fixture",
    projectText: projectText(),
  };
  expect(
    await (
      await peer.call(
        "/api/gallery/sources/analoggenie/entries",
        "POST",
        { entries: [entry] },
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({ results: [{ ok: false }] });
  expect(
    await (
      await source.call(
        "/api/gallery/sources/analoggenie/entries",
        "POST",
        { entries: [entry] },
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({ results: [{ ok: true }] });
  await transfer(source, peer, "analoggenie");
  expect(
    await (
      await peer.call("/api/gallery/sources/analoggenie/comparisons")
    ).json(),
  ).toMatchObject({
    comparisons: [expect.objectContaining({ id, verdict: "match" })],
  });
  const image = await peer.call(
    `/api/gallery/sources/analoggenie/comparisons/${id}/figure`,
  );
  expect(image.status).toBe(200);
  expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
});

type Site = Awaited<ReturnType<typeof region>>;
async function drain(source: Site, target: Site, stream: string) {
  for (let i = 0; i < 20; i++)
    if ((await transfer(source, target, stream)).event === null) return;
  throw new Error("Unexpected unbounded test stream");
}
async function publish(site: Site, name: string, owner = false) {
  const created = await site.call(
    "/api/gallery/submissions",
    "POST",
    { name, projectText: projectText(name) },
    undefined,
    owner,
  );
  expect(created.status).toBe(201);
  return (await created.json()).id as string;
}
async function receivedBy(site: Site, stream = "gallery") {
  return (
    await (
      await site.call(
        `/api/resource-sync/${stream}/status`,
        "GET",
        undefined,
        "peer-secret",
      )
    ).json()
  ).received;
}
async function firstChange(site: Site, stream = "gallery", after = 0) {
  return (
    await site.call(
      `/api/resource-sync/${stream}/changes?after=${after}`,
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
}
const deliver = (site: Site, envelope: unknown, stream = "gallery") =>
  site.call(
    `/api/resource-sync/${stream}/changes`,
    "POST",
    envelope,
    "peer-secret",
  );
const resign = (event: unknown) => {
  const payload = JSON.stringify(event);
  return { payload, digest: sha256Hex(payload) };
};

it("publishes legacy simulation materials only on their writer and replicates opt-outs", async () => {
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  const text = testbenchProjectText("Legacy");
  const publications = platformTestbenches.batches[0]!.publications;
  const initialReceiptCount = publications.length;
  onTestFinished(() => {
    publications.splice(initialReceiptCount);
  });
  async function checkInput(id: string) {
    const input = await source.call(
      "/api/gallery/" + id + "/simulation-check/input",
      "GET",
      undefined,
      undefined,
      true,
    );
    expect(input.status).toBe(200);
    return input.json();
  }
  async function batchSave(
    previous: string,
    recordedTestbench?: "same" | "different",
  ) {
    const { id } = await (
      await source.call("/api/gallery/submissions", "POST", {
        name: "Legacy",
        projectText: previous,
      })
    ).json();
    expect(
      (
        await source.call("/api/gallery/" + id, "PUT", {
          name: "Legacy",
          description: "d",
          projectText: text,
        })
      ).status,
    ).toBe(200);
    const { versions } = await (
      await source.call("/api/gallery/" + id + "/versions")
    ).json();
    const receipt = { entryId: id, beforeVersionId: versions[0].versionId };
    if (recordedTestbench) {
      const { testbenchDigest } = await checkInput(id);
      Object.assign(receipt, {
        passingTestbenchDigest:
          recordedTestbench === "same" ? testbenchDigest : "0".repeat(64),
      });
    }
    publications.push(receipt);
    source
      .sql()
      .exec("UPDATE gallery_entries SET public_simulation=NULL WHERE id=?", id);
    return id;
  }
  const id = await batchSave(projectText("Legacy"));
  const authorPrivate = await batchSave(
    testbenchProjectText("Author's own TB"),
  );
  const superseded = await batchSave(projectText("Older"));
  const metadataSave = await batchSave(text, "same");
  const noSavedPass = await batchSave(projectText("Legacy"), "same");
  const differentTestbench = await batchSave(
    projectText("Legacy"),
    "different",
  );
  expect(
    (
      await source.call("/api/gallery/" + superseded, "PUT", {
        name: "New version",
        description: "d",
        projectText: testbenchProjectText("Later private TB"),
      })
    ).status,
  ).toBe(200);
  const checks = new Map<string, unknown>();
  for (const recorded of [id, metadataSave, differentTestbench]) {
    const { projectDigest, testbenchDigest } = await checkInput(recorded);
    const response = await source.call(
      "/api/gallery/" + recorded + "/simulation-check",
      "POST",
      {
        projectDigest,
        testbenchDigest,
        status: "pass",
        checkedAt: new Date().toISOString(),
        folders: [
          {
            name: "AC sweep",
            status: "pass",
            simulator: "ngspice",
            specs: [
              {
                name: "gain_db",
                expected: "> 40",
                value: 45,
                unit: "dB",
                judgment: "pass",
              },
            ],
          },
        ],
      },
      undefined,
      true,
    );
    expect(response.status).toBe(200);
    checks.set(recorded, (await response.json()).check);
  }
  const run = async (site: typeof source, limit?: number) =>
    (
      await site.env.GALLERY.getByName("gallery").fetch(
        "https://gallery/publish-legacy-simulation",
        { method: "POST", body: JSON.stringify({ limit }) },
      )
    ).json();
  const read = async (site: typeof source, entryId = id) =>
    await (await routeGalleryRequest(
      new Request(ORIGIN + "/api/gallery/" + entryId + "?download=1"),
      site.env,
    ))!.json();
  const sync = async () => {
    for (let i = 0; i < 20; i++) {
      if ((await transfer(source, peer, "gallery")).event === null) return;
    }
    throw new Error("Gallery did not reach its source sequence");
  };
  await sync();
  expect(await run(peer)).toMatchObject({ updated: 0 });
  expect((await read(peer)).entry.publicSimulation).toBe(false);
  expect(await run(source, 1)).toMatchObject({ updated: 1 });
  const releasedAfterFirstGroup = await Promise.all(
    [id, metadataSave].map(
      async (entryId) => (await read(source, entryId)).entry.publicSimulation,
    ),
  );
  expect(releasedAfterFirstGroup.filter(Boolean)).toHaveLength(1);
  expect(await run(source, 1)).toMatchObject({ updated: 1 });
  expect(await run(source, 1)).toMatchObject({ updated: 0 });
  await sync();
  for (const site of [source, peer]) {
    for (const privateId of [
      authorPrivate,
      superseded,
      noSavedPass,
      differentTestbench,
    ]) {
      const withheld = await read(site, privateId);
      expect(withheld.entry.publicSimulation).toBe(false);
      expect(JSON.parse(withheld.projectText).simulationFolders).toEqual([]);
      expect(withheld).not.toHaveProperty("simulationCheck");
    }
    for (const released of [id, metadataSave]) {
      const detail = await read(site, released);
      expect(JSON.parse(detail.projectText).simulationFolders).toHaveLength(1);
      expect(detail.simulationCheck).toEqual(checks.get(released));
    }
  }
  expect(
    (
      await source.call("/api/gallery/" + id, "PUT", {
        name: "Legacy",
        description: "",
        projectText: text,
        publicSimulation: false,
      })
    ).status,
  ).toBe(200);
  expect(await run(source)).toMatchObject({ updated: 0 });
  await sync();
  expect(JSON.parse((await read(peer)).projectText).simulationFolders).toEqual(
    [],
  );
  expect(await read(peer)).not.toHaveProperty("simulationCheck");
});

it("offers a reader, writer and status for every stream of an additional Dataset", async () => {
  registry.sources.push({
    ...registry.sources[0]!,
    key: "fixture",
    prefix: "fixture",
  });
  onTestFinished(() => {
    registry.sources.pop();
  });
  for (const origin of ["cn", "overseas"] as const) {
    const site = await region(origin);
    for (const suffix of ["", "-interactions", "-activity", "-opens"]) {
      const path = "/api/resource-sync/fixture" + suffix;
      const status = await site.call(
        path + "/status",
        "GET",
        undefined,
        "peer-secret",
      );
      expect(status.headers.get("x-canvas-resource-version")).toBe(
        suffix === "-activity" || suffix === "-opens" ? "1" : "2",
      );
      expect(status.status).toBe(200);
      expect(
        (
          await site.call(
            path + "/changes?after=0",
            "GET",
            undefined,
            "peer-secret",
          )
        ).ok,
      ).toBe(true);
      expect(
        (await site.call(path + "/changes", "POST", {}, "peer-secret")).status,
      ).toBe(400);
    }
  }
});

it("keeps a Like readable by a receiver predating Review history", async () => {
  const site = await region("cn");
  const id = await publish(site, "Like");
  expect((await site.call(`/api/gallery/${id}/like`, "POST")).status).toBe(200);
  const change = JSON.parse(
    (await firstChange(site, "gallery-interactions")).payload,
  );
  expect(change.schema[1].columns).toEqual(["id"]);
});

it("refuses an unclassified private column before creating a snapshot", async () => {
  const site = await region("cn");
  site
    .sql()
    .exec("ALTER TABLE gallery_entries ADD COLUMN private_contact TEXT");
  site.restart();
  expect(() => site.sql()).toThrow("Unclassified resource field");
});

function migrationFields(...fields: string[]) {
  const registered = resourceFields.gallery_entries!.replicated;
  const size = registered.length;
  registered.push(...fields);
  onTestFinished(() => {
    registered.splice(size);
  });
}

it("uses the previous publication shape while a registered addition has its legacy default", async () => {
  migrationFields("future_note");
  const policy = resourceFields.gallery_entries!;
  const defaults = policy.defaults!;
  policy.defaults = { ...defaults, future_note: "" };
  onTestFinished(() => {
    policy.defaults = defaults;
  });
  const auth = environment(),
    source = await region("cn", auth),
    peer = await region("overseas", auth);
  source
    .sql()
    .exec(
      "ALTER TABLE gallery_entries ADD COLUMN future_note TEXT NOT NULL DEFAULT ''",
    );
  source.restart();
  const id = await publish(source, "Rolling");
  await transfer(source, peer, "gallery");
  expect((await peer.call(`/api/gallery/${id}`)).status).toBe(200);
});

it("replicates a platform classification to either release's reader, and a taxonomy change sends nothing", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const created = await overseas.call("/api/gallery/submissions", "POST", {
    name: "Classified",
    projectText: projectText("Classified"),
    tags: ["op-amp", "flash"],
  });
  expect(created.status).toBe(201);
  const { id } = await created.json();
  // Nothing writes the field yet, so a publication keeps the shape a
  // release before #2756 reads, and a release before it sends that shape.
  const published = await firstChange(overseas);
  expect(JSON.parse(published.payload).schema[0].columns).not.toContain(
    "classification_json",
  );
  expect((await deliver(cn, published)).status).toBe(200);
  const classification = async (site: Site) =>
    (
      (await (
        await site.call("/api/gallery?tier=all&functions=adc")
      ).json()) as { entries: { id: string; classification: unknown }[] }
    ).entries.find((entry) => entry.id === id)?.classification;
  expect(await classification(cn)).toBeUndefined();
  // The owning region records a reviewed classification (#2756 stage 2).
  overseas.sql().exec(
    "UPDATE gallery_entries SET classification_json=? WHERE id=?",
    JSON.stringify({
      function: "adc",
      implementations: ["flash"],
      source: "curator",
      reviewed: true,
      by: "curator",
      at: "2026-12-20T00:00:00.000Z",
      taxonomyVersion: 2,
      receipt: "receipt-1",
    }),
    id,
  );
  await refreshGalleryCardsForStores(overseas.env as never);
  await transfer(overseas, cn, "gallery");
  const reviewed = {
    group: "Conversion",
    function: "adc",
    implementations: ["flash"],
    attributes: [],
    provenance: "platform-reviewed",
  };
  expect(await classification(cn)).toEqual(reviewed);
  expect(await classification(overseas)).toEqual(reviewed);

  // A taxonomy change reclassifies each region from its own copy.
  const sequence = async (site: Site) =>
    (
      await (
        await site.call(
          "/api/resource-sync/gallery/status",
          "GET",
          undefined,
          "peer-secret",
        )
      ).json()
    ).sequence;
  const before = [await sequence(overseas), await sequence(cn)];
  for (const site of [overseas, cn]) {
    site
      .sql()
      .exec("UPDATE gallery_classification_taxonomy SET version=version-1");
    site.restart();
    await refreshGalleryCardsForStores(site.env as never);
  }
  expect([await sequence(overseas), await sequence(cn)]).toEqual(before);
  expect((await transfer(overseas, cn, "gallery")).event).toBeNull();
  expect((await transfer(cn, overseas, "gallery")).event).toBeNull();
  expect(await classification(cn)).toEqual(reviewed);
});

it("holds a newer release's extra column until the receiver upgrades, and fills an older release's absent column with the local default", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  migrationFields("future_note", "local_rank");
  overseas
    .sql()
    .exec(
      "ALTER TABLE gallery_entries ADD COLUMN future_note TEXT NOT NULL DEFAULT ''",
    );
  overseas.restart();
  const id = await publish(overseas, "Newer release");
  overseas
    .sql()
    .exec(
      "UPDATE gallery_entries SET future_note='from the newer release' WHERE id=?",
      id,
    );
  const envelope = await firstChange(overseas);
  const refused = await deliver(cn, envelope);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "resource-schema-newer" });
  expect(await receivedBy(cn)).toBeNull();
  expect((await cn.call(`/api/gallery/${id}`)).status).toBe(404);
  // Snapshot versions never mix: a version-1 sender blocks the same way.
  const old = await deliver(
    cn,
    resign({ ...JSON.parse(envelope.payload), version: 1 }),
  );
  expect(old.status).toBe(409);
  expect(await old.json()).toEqual({ error: "resource-version-unsupported" });
  cn.sql().exec(
    "ALTER TABLE gallery_entries ADD COLUMN future_note TEXT NOT NULL DEFAULT ''",
  );
  cn.restart();
  expect((await deliver(cn, envelope)).status).toBe(200);
  expect(
    cn
      .sql()
      .exec<{
        future_note: string;
      }>("SELECT future_note FROM gallery_entries WHERE id=?", id)
      .toArray()[0]?.future_note,
  ).toBe("from the newer release");
  cn.sql().exec(
    "ALTER TABLE gallery_entries ADD COLUMN local_rank INTEGER NOT NULL DEFAULT 7",
  );
  cn.restart();
  const older = await publish(overseas, "Older release");
  await transfer(overseas, cn, "gallery");
  expect(
    cn
      .sql()
      .exec<{
        local_rank: number;
      }>("SELECT local_rank FROM gallery_entries WHERE id=?", older)
      .toArray()[0]?.local_rank,
  ).toBe(7);
});

it("copies a private component with its versions, and tolerates one release of skew in its version table", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const definition = (name: string) => ({
    symbol: { ...builtInSymbols.find((s) => s.id === "resistor")!, name },
    electrical: deviceDescriptor("resistor"),
  });
  const path = "/api/components/versioned-fixture";
  await overseas.call(path, "PUT", {
    definition: definition("First"),
    revision: 0,
    visibility: "private",
  });
  await overseas.call(path, "PUT", {
    definition: definition("Second"),
    revision: 1,
  });
  const latest = await firstChange(overseas, "components", 1);
  const event = JSON.parse(latest.payload);
  expect(event.schema.map((table: { name: string }) => table.name)).toEqual([
    "components",
    "component_lifecycle",
    "component_versions",
  ]);
  // A newer sender's extra table waits for this receiver's upgrade.
  const newer = await deliver(
    cn,
    resign({
      ...event,
      after: 0,
      schema: [...event.schema, { name: "future", key: "id", columns: ["id"] }],
      rows: [...event.rows, []],
    }),
    "components",
  );
  expect(newer.status).toBe(409);
  expect(await newer.json()).toEqual({ error: "resource-schema-newer" });
  // An older sender has no version table: its absence holds no rows.
  const older = await deliver(
    cn,
    resign({
      ...event,
      after: 0,
      schema: event.schema.slice(0, 2),
      rows: event.rows.slice(0, 2),
    }),
    "components",
  );
  expect(older.status).toBe(200);
  expect(
    cn
      .sql("components")
      .exec(
        "SELECT * FROM component_versions WHERE component_id=?",
        "versioned-fixture",
      )
      .toArray(),
  ).toEqual([]);
  // The current release's next change carries the versions.
  await overseas.call("/api/components/versioned-fixture", "PATCH", {
    revision: 2,
    action: "make-public",
  });
  await transfer(overseas, cn, "components");
  expect(
    cn
      .sql("components")
      .exec<{
        revision: number;
        name: string;
      }>(
        "SELECT revision, name FROM component_versions WHERE component_id=?",
        "versioned-fixture",
      )
      .toArray(),
  ).toEqual([{ revision: 1, name: "First" }]);
  expect((await (await cn.call(path)).json()).entry).toMatchObject({
    status: "shared",
    revision: 3,
  });
});

it("recreates replica triggers after a migration adds a column, so the column is replicated and guarded", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  migrationFields("later_flag");
  const id = await publish(overseas, "Migrated triggers");
  await transfer(overseas, cn, "gallery");
  for (const site of [overseas, cn]) {
    site.sql().exec("ALTER TABLE gallery_entries ADD COLUMN later_flag TEXT");
    site.restart();
  }
  const { sequence } = await (
    await overseas.call(
      "/api/resource-sync/gallery/status",
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
  overseas
    .sql()
    .exec("UPDATE gallery_entries SET later_flag='changed' WHERE id=?", id);
  const change = await firstChange(overseas, "gallery", sequence);
  const event = JSON.parse(change.payload);
  expect(event.id).toBe(id);
  expect(event.rows[0][0].later_flag).toBe("changed");
  expect(() =>
    cn
      .sql()
      .exec("UPDATE gallery_entries SET later_flag='local' WHERE id=?", id),
  ).toThrow("RESOURCE_SOURCE_READ_ONLY");
  expect((await deliver(cn, change)).status).toBe(200);
});

it("keeps the previous release's replica SQL working after this release ran, and recovers when rolled forward again", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Rollback fixture", true);
  await drain(overseas, cn, "gallery");
  // The previous release's constructor and receipt statements, verbatim.
  for (const sql of [overseas.sql(), cn.sql()]) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS resource_replica_meta (id INTEGER PRIMARY KEY, region TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL, importing INTEGER NOT NULL, writable INTEGER NOT NULL)",
    );
    sql.exec(
      "INSERT OR IGNORE INTO resource_replica_meta VALUES (1,?,?,0,0,0)",
      "overseas",
      crypto.randomUUID(),
    );
    sql.exec(
      "SELECT region,epoch,sequence FROM resource_replica_meta WHERE id=1",
    );
    sql.exec("UPDATE resource_replica_meta SET writable=? WHERE id=1", 1);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS resource_replica_keys (id TEXT PRIMARY KEY, origin TEXT NOT NULL) WITHOUT ROWID",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS resource_replica_changes (id TEXT PRIMARY KEY, sequence INTEGER NOT NULL UNIQUE) WITHOUT ROWID",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS resource_replica_peer (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL, sequence INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS resource_replica_receipts (sequence INTEGER PRIMARY KEY, digest TEXT NOT NULL)",
    );
    // It still guards likes with their entry.
    sql.exec(`CREATE TRIGGER IF NOT EXISTS replica_guard_gallery_likes_INSERT
        BEFORE INSERT ON gallery_likes
        WHEN (SELECT importing FROM resource_replica_meta WHERE id=1)=0
        BEGIN
          SELECT CASE WHEN (SELECT writable FROM resource_replica_meta WHERE id=1)=0
            THEN RAISE(ABORT,'RESOURCE_WRITES_DISABLED') END;
          SELECT CASE WHEN EXISTS(SELECT 1 FROM resource_replica_keys WHERE id=NEW.entry_id
            AND origin<>(SELECT region FROM resource_replica_meta WHERE id=1))
            THEN RAISE(ABORT,'RESOURCE_SOURCE_READ_ONLY') END;
        END`);
    sql.exec(
      "INSERT OR IGNORE INTO resource_replica_keys VALUES (?,?)",
      "rollback-key",
      "cn",
    );
    sql.exec(
      "INSERT INTO resource_replica_changes VALUES (?,?)",
      "rollback-key",
      900,
    );
    sql.exec(
      "INSERT OR REPLACE INTO resource_replica_peer VALUES (1,?,?)",
      "e",
      1,
    );
    sql.exec(
      "INSERT INTO resource_replica_receipts VALUES (?,?)",
      900,
      "digest",
    );
  }
  // Rolled forward: this release replaces the old likes guard again.
  cn.restart();
  expect(
    cn
      .sql()
      .exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'replica_*_gallery_likes_*'",
      )
      .toArray(),
  ).toEqual([]);
  expect((await cn.call(`/api/gallery/${id}/like`, "POST", {})).status).toBe(
    200,
  );
});

it("acknowledges the original publication when the receiver has already advanced", async () => {
  const auth = environment();
  const source = await region("overseas", auth);
  const peer = await region("cn", auth);
  await publish(source, "Original delivery");
  const first = await firstChange(source);
  const firstEvent = JSON.parse(first.payload);
  expect((await deliver(peer, first)).status).toBe(200);
  await publish(source, "Later delivery");
  const second = await firstChange(source, "gallery", firstEvent.sequence);
  const secondEvent = JSON.parse(second.payload);
  expect((await deliver(peer, second)).status).toBe(200);

  const replay = await deliver(peer, first);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({
    sequence: firstEvent.sequence,
    appliedThrough: secondEvent.sequence,
    receipt: {
      origin: "overseas",
      stream: "gallery",
      epoch: firstEvent.epoch,
      sequence: firstEvent.sequence,
      digest: first.digest,
    },
    duplicate: true,
  });
  expect(await receivedBy(peer)).toMatchObject({
    sequence: secondEvent.sequence,
  });
});

it("resumes version-only marks after pressure and counts the scheduled origin separately", async () => {
  const auth = environment(),
    source = await region("overseas", auth),
    peer = await region("cn", auth);
  const originalFetch = fetch;
  await publish(source, "Current answer", true);
  await publish(source, "Another current answer", true);
  source.sql().exec("UPDATE gallery_entries SET component_count_version=0");
  await drain(source, peer, "gallery");
  const status = () =>
    source
      .call(
        "/api/resource-sync/gallery/status",
        "GET",
        undefined,
        "peer-secret",
      )
      .then((r) => r.json());
  const before = await status();
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    // As the Workers runtime does: the pass once asked for it, and never ran.
    if (init?.redirect === "error")
      throw new TypeError("Invalid redirect value");
    return String(url).startsWith("https://peer.canvas.test/")
      ? peer.call(
          "/api/resource-sync/gallery/status",
          "GET",
          undefined,
          "peer-secret",
        )
      : originalFetch(url, init);
  });
  const tick = (foregroundWaitMs: number) =>
    canvas.scheduled(
      { scheduledTime: Date.now(), cron: "*/5 * * * *", foregroundWaitMs },
      {
        ...source.env,
        PROJECTS: undefined,
        RESOURCE_ACTION_PEER: "https://peer.canvas.test",
        RESOURCE_SYNC_PEER_TOKEN: "peer-secret",
      } as unknown as Parameters<typeof canvas.scheduled>[1],
    );
  await tick(500);
  expect((await status()).sequence).toBe(before.sequence);
  source.restart();
  await tick(0);
  const after = await status();
  expect(after.sequence).toBe(before.sequence + 2);
  expect(after.scheduledMarks).toBe(2);
  await tick(0);
  expect((await status()).sequence).toBe(after.sequence);
  await drain(source, peer, "gallery");
  expect(await receivedBy(peer)).toMatchObject({ sequence: after.sequence });
});

it("reads bounded publication pages and only applies the verified prefix of a batch", async () => {
  const auth = environment();
  const source = await region("overseas", auth);
  const peer = await region("cn", auth);
  const first = await publish(source, "First coalesced publication");
  const second = await publish(source, "Second publication");
  expect(
    (
      await source.call(
        `/api/gallery/${first}/presentation`,
        "PATCH",
        { pinned: true },
        undefined,
        true,
      )
    ).status,
  ).toBe(200);

  const path = "/api/resource-sync/gallery/changes";
  const requestBatch = async (site: Site, after: number, entries?: unknown) => {
    const result = await routeResourceSync(
      new Request(
        ORIGIN + path + (entries === undefined ? "?after=" + after : ""),
        {
          method: entries === undefined ? "GET" : "POST",
          headers: {
            authorization: "Bearer peer-secret",
            "x-canvas-resource-batch": "2",
          },
          ...(entries === undefined ? {} : { body: JSON.stringify(entries) }),
        },
      ),
      site.env,
    );
    if (!result) throw new Error("Publication changes route was not handled");
    expect(result.headers.get("x-canvas-resource-batch")).toBe("2");
    return result;
  };
  const page = await requestBatch(source, 0);
  expect(page.status).toBe(200);
  const batch = await page.json();
  expect(batch).toMatchObject({
    region: "overseas",
    after: 0,
    pending: 2,
    useSingle: false,
  });
  expect(
    batch.envelopes.map(
      (value: { payload: string }) => JSON.parse(value.payload).id,
    ),
  ).toEqual([second, first]);
  const backlog = await source.env.GALLERY.getByName("gallery").fetch(
    "https://resources/resource-sync/status",
    {
      method: "POST",
      body: JSON.stringify({ stream: "gallery", pendingAfter: 0 }),
    },
  );
  expect(await backlog.json()).toMatchObject({ pending: 2 });
  const [earlier, later] = batch.envelopes;
  const earlierEvent = JSON.parse(earlier.payload);
  const laterEvent = JSON.parse(later.payload);
  expect(earlierEvent.sequence).toBeGreaterThan(1);

  const partial = await requestBatch(peer, 0, [
    earlier,
    { ...later, digest: "0".repeat(64) },
  ]);
  expect(partial.status).toBe(200);
  expect(await partial.json()).toMatchObject({
    receipts: [
      { receipt: { sequence: earlierEvent.sequence, digest: earlier.digest } },
    ],
    failure: { status: 400, error: "invalid-resource-envelope" },
  });
  expect(await receivedBy(peer)).toMatchObject({
    sequence: earlierEvent.sequence,
  });
  expect((await peer.call(`/api/gallery/${first}`)).status).toBe(404);

  peer.restart();
  const replay = await requestBatch(peer, 0, [earlier, later]);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({
    receipts: [
      {
        duplicate: true,
        receipt: { sequence: earlierEvent.sequence, digest: earlier.digest },
      },
      { receipt: { sequence: laterEvent.sequence, digest: later.digest } },
    ],
  });
  expect(await receivedBy(peer)).toMatchObject({
    sequence: laterEvent.sequence,
  });
  expect((await peer.call(`/api/gallery/${first}`)).status).toBe(200);
  const evidence = await peer.call(
    "/api/resource-sync/gallery/status",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(await evidence.json()).toMatchObject({
    confirmedLastFiveMinutes: 2,
    observedAt: expect.any(Number),
  });
});

it("keeps submitter email and provider in the publishing region; copies keep owner IDs and private testbenches", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const created = await overseas.call("/api/gallery/submissions", "POST", {
    name: "Private fields",
    projectText: testbenchProjectText("Private fields"),
  });
  expect(created.status).toBe(201);
  const id = (await created.json()).id;
  const columns =
    "submitter_email,submitter_provider,owner_user_id,testbench_text";
  const [source] = overseas
    .sql()
    .exec<Record<string, string | null>>(
      `SELECT ${columns} FROM gallery_entries WHERE id=?`,
      id,
    )
    .toArray();
  expect(source).toMatchObject({ submitter_email: "maker@example.com" });
  const envelope = await firstChange(overseas);
  expect(envelope.payload).not.toContain("maker@example.com");
  expect(JSON.parse(envelope.payload).schema[0].columns).not.toContain(
    "submitter_provider",
  );
  const event = JSON.parse(envelope.payload);
  event.schema[0].columns.push("submitter_email");
  event.rows[0][0].submitter_email = "forged@example.com";
  const forged = await deliver(cn, resign(event));
  expect(forged.status).toBe(400);
  expect(await forged.json()).toEqual({ error: "invalid-resource-event" });
  expect((await deliver(cn, envelope)).status).toBe(200);
  const [copy] = cn
    .sql()
    .exec<Record<string, string | null>>(
      `SELECT ${columns} FROM gallery_entries WHERE id=?`,
      id,
    )
    .toArray();
  expect(copy).toEqual({
    ...source,
    submitter_email: null,
    submitter_provider: null,
  });
  expect(copy!.testbench_text).toBeTruthy();
});

it("looks up copied accounts: an unavailable authority is retried, a deleted account is counted, not blocking", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  await publish(overseas, "Verified owner");
  const envelope = await firstChange(overseas);
  const offline = () =>
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Identity authority unreachable");
    });
  offline();
  const unavailable = await deliver(cn, envelope);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "identity-unavailable" });
  expect(await receivedBy(cn)).toBeNull();
  // The overseas region reaches its own authority through the AUTH binding.
  await publish(cn, "Domestic owner");
  expect((await deliver(overseas, await firstChange(cn))).status).toBe(200);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    auth.authDurable.fetch(new Request(input, init)),
  );
  expect((await deliver(cn, envelope)).status).toBe(200);
  // A redelivered receipt answers before any lookup.
  offline();
  expect(await (await deliver(cn, envelope)).json()).toMatchObject({
    duplicate: true,
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    auth.authDurable.fetch(new Request(input, init)),
  );
  // Publications and reviews of since-deleted accounts still copy.
  await publish(overseas, "Deleted owner");
  const next = JSON.parse(
    (
      await firstChange(
        overseas,
        "gallery",
        JSON.parse(envelope.payload).sequence,
      )
    ).payload,
  );
  next.rows[0][0].owner_user_id = 424242;
  expect((await deliver(cn, resign(next))).status).toBe(200);
  const status = await (
    await cn.call(
      "/api/resource-sync/gallery/status",
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
  expect(status).toMatchObject({
    received: { sequence: next.sequence },
    missingAccounts: 1,
  });
});

it("copies likes and reviews written before replication was enabled, without a release step", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth, false),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Liked before replication", true);
  expect(
    (await overseas.call(`/api/gallery/${id}/like`, "POST", {})).status,
  ).toBe(200);
  const revision = (await (await overseas.call(`/api/gallery/${id}`)).json())
    .entry.previewRevision;
  expect(
    (
      await overseas.call(`/api/gallery/${id}/reviews`, "POST", {
        revision,
        verdict: "issue",
        flags: ["wiring"],
        note: "Before replication",
      })
    ).status,
  ).toBe(200);
  overseas.enable();
  expect(
    await (
      await overseas.call(
        "/api/resource-sync/gallery/seed",
        "POST",
        {},
        "admin-secret",
      )
    ).json(),
  ).toMatchObject({ seeded: 1 });
  await drain(overseas, cn, "gallery");
  await drain(overseas, cn, "gallery-interactions");
  const queue = await (
    await cn.call("/api/gallery/review/community/queue")
  ).json();
  expect(
    queue.entries.find((card: { id: string }) => card.id === id),
  ).toMatchObject({
    likes: 1,
    likedByViewer: true,
    mine: { kind: "issue", note: "Before replication" },
  });
});

it("negotiates interaction pages and applies a Like exactly once", async () => {
  const auth = environment(),
    source = await region("overseas", auth),
    peer = await region("cn", auth);
  const id = await publish(source, "Batch Like", true);
  await drain(source, peer, "gallery");
  expect(
    (await source.call(`/api/gallery/${id}/like`, "POST", {})).status,
  ).toBe(200);
  const prefix = "/api/resource-sync/gallery-interactions/";
  const status = await peer.call(
    prefix + "status",
    "GET",
    undefined,
    "peer-secret",
  );
  expect(status.headers.get("x-canvas-resource-batch")).toBe("2");
  const changes = async (site: Site, entries?: unknown[]) => {
    const result = await routeResourceSync(
      new Request(ORIGIN + prefix + "changes" + (entries ? "" : "?after=0"), {
        method: entries ? "POST" : "GET",
        headers: {
          authorization: "Bearer peer-secret",
          "x-canvas-resource-batch": "2",
        },
        body: entries ? JSON.stringify(entries) : null,
      }),
      site.env,
    );
    expect(result?.headers.get("x-canvas-resource-batch")).toBe("2");
    return result!.json();
  };
  const { envelopes } = await changes(source);
  expect(envelopes).toHaveLength(1);
  expect(await changes(peer, envelopes)).toMatchObject({
    receipts: [{ receipt: { digest: envelopes[0].digest } }],
  });
  expect(await changes(peer, envelopes)).toMatchObject({
    receipts: [{ duplicate: true }],
  });
});

it("lets the next region to like re-claim a like withdrawn elsewhere, both ways", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Liked again", true);
  await drain(overseas, cn, "gallery");
  const toggle = async (site: Site) =>
    (await site.call(`/api/gallery/${id}/like`, "POST", {})).json();
  const sync = async () => {
    await drain(overseas, cn, "gallery-interactions");
    await drain(cn, overseas, "gallery-interactions");
  };
  const likes = async (site: Site) =>
    (
      await (await site.call("/api/gallery/review/community/queue")).json()
    ).entries.find((card: { id: string }) => card.id === id).likes;
  for (const [writer, other] of [
    [overseas, cn],
    [cn, overseas],
    [overseas, cn],
  ] as const) {
    expect(await toggle(writer)).toEqual({ likes: 1, likedByViewer: true });
    await sync();
    expect(await likes(other)).toBe(1);
    expect(await toggle(writer)).toEqual({ likes: 0, likedByViewer: false });
    await sync();
    expect(await likes(other)).toBe(0);
  }
});

it("removes only locally owned publications with a deleted account; copies wait for their origin", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const foreign = await publish(overseas, "Copied abroad");
  await drain(overseas, cn, "gallery");
  const local = await publish(cn, "Published at home");
  const [{ owner_user_id: userId }] = cn
    .sql()
    .exec<{
      owner_user_id: string;
    }>("SELECT owner_user_id FROM gallery_entries WHERE id=?", local)
    .toArray() as [{ owner_user_id: string }];
  const deleted = await cn.env.GALLERY.getByName("gallery").fetch(
    "https://gallery/delete-account",
    { method: "POST", body: JSON.stringify({ userId }) },
  );
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toMatchObject({ entries: 1 });
  expect((await cn.call(`/api/gallery/${local}`)).status).toBe(404);
  expect((await cn.call(`/api/gallery/${foreign}`)).status).toBe(200);
});

it("lets either region like and review any entry; each record stays with its writer and both regions converge", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const queue = async (site: Site, owner = false) =>
    (
      await (
        await site.call(
          "/api/gallery/review/community/queue",
          "GET",
          undefined,
          undefined,
          owner,
        )
      ).json()
    ).entries as {
      id: string;
      likes: number;
      likedByViewer: boolean;
      mine: { kind: string } | null;
    }[];
  const foreign = await publish(overseas, "Liked abroad", true);
  await drain(overseas, cn, "gallery");
  const liked = await cn.call(`/api/gallery/${foreign}/like`, "POST", {});
  expect(await liked.json()).toEqual({ likes: 1, likedByViewer: true });
  const revision = (await (await cn.call(`/api/gallery/${foreign}`)).json())
    .entry.previewRevision;
  const reviewed = await cn.call(`/api/gallery/${foreign}/reviews`, "POST", {
    revision,
    verdict: "issue",
    flags: ["wiring"],
    note: "Written in China",
  });
  expect(reviewed.status).toBe(200);
  // The entry stream no longer carries them; their own stream does.
  expect((await firstChange(cn)).event).toBeNull();
  await drain(cn, overseas, "gallery-interactions");
  expect(
    (await queue(overseas)).find((card) => card.id === foreign),
  ).toMatchObject({
    likes: 1,
    likedByViewer: true,
    mine: { kind: "issue" },
  });
  expect(
    await (
      await overseas.call(
        `/api/gallery/${foreign}/reviews`,
        "GET",
        undefined,
        undefined,
        true,
      )
    ).json(),
  ).toMatchObject({
    items: [expect.objectContaining({ note: "Written in China" })],
  });
  const unlike = await overseas.call(
    `/api/gallery/${foreign}/like`,
    "POST",
    {},
  );
  expect(unlike.status).toBe(409);
  expect(await unlike.json()).toMatchObject({
    code: "RESOURCE_SOURCE_READ_ONLY",
  });
  // The other direction: an overseas like of a China entry.
  const domestic = await publish(cn, "Liked from abroad");
  await drain(cn, overseas, "gallery");
  expect(
    (
      await overseas.call(
        `/api/gallery/${domestic}/like`,
        "POST",
        {},
        undefined,
        true,
      )
    ).status,
  ).toBe(200);
  await drain(overseas, cn, "gallery-interactions");
  expect(
    (await queue(cn, true)).find((card) => card.id === domestic),
  ).toMatchObject({ likes: 1, likedByViewer: true });
  // The publishing region still deletes its entry; China keeps its own like.
  expect(
    (
      await overseas.call(
        `/api/gallery/${foreign}`,
        "DELETE",
        undefined,
        undefined,
        true,
      )
    ).status,
  ).toBe(200);
  await drain(overseas, cn, "gallery");
  expect((await cn.call(`/api/gallery/${foreign}`)).status).toBe(404);
});

it("converges when both regions write the same like before either copy arrives", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Liked twice");
  await drain(overseas, cn, "gallery");
  // The Owner's account reads the queue below; its press adds a heart, and
  // `take` takes one back.
  const like = (site: Site, take = false) =>
    site.call(
      `/api/gallery/${id}/like${take ? "?take=1" : ""}`,
      "POST",
      {},
      undefined,
      true,
    );
  expect((await like(overseas)).status).toBe(200);
  expect((await like(cn)).status).toBe(200);
  await drain(cn, overseas, "gallery-interactions");
  await drain(overseas, cn, "gallery-interactions");
  const likes = async (site: Site) =>
    (
      await (
        await site.call(
          "/api/gallery/review/community/queue",
          "GET",
          undefined,
          undefined,
          true,
        )
      ).json()
    ).entries.find((card: { id: string }) => card.id === id);
  for (const site of [overseas, cn])
    expect(await likes(site)).toMatchObject({ likes: 1, likedByViewer: true });
  // One record remains, the overseas one: only overseas can change it.
  expect((await like(cn)).status).toBe(409);
  expect((await like(cn, true)).status).toBe(409);
  expect(await (await like(overseas, true)).json()).toEqual({
    likes: 0,
    likedByViewer: false,
  });
  await drain(overseas, cn, "gallery-interactions");
  expect(await likes(cn)).toMatchObject({ likes: 0, likedByViewer: false });
});

it("keeps China's source tail reachable when it adopts the overseas copy of a like it had not sent yet", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Adopted like");
  await drain(overseas, cn, "gallery");
  for (const site of [overseas, cn])
    expect(
      (await site.call(`/api/gallery/${id}/like`, "POST", {})).status,
    ).toBe(200);
  // China's like is its newest change; it adopts the overseas record first.
  await drain(overseas, cn, "gallery-interactions");
  const tail = await (
    await cn.call(
      "/api/resource-sync/gallery-interactions/status",
      "GET",
      undefined,
      "peer-secret",
    )
  ).json();
  const noop = await firstChange(cn, "gallery-interactions");
  expect(JSON.parse(noop.payload)).toMatchObject({
    sequence: tail.sequence,
    noop: true,
    rows: [[], []],
  });
  await drain(cn, overseas, "gallery-interactions");
  expect(await receivedBy(overseas, "gallery-interactions")).toMatchObject({
    sequence: tail.sequence,
  });
  expect(
    await firstChange(cn, "gallery-interactions", tail.sequence),
  ).toMatchObject({ event: null, sequence: tail.sequence });
});

it("accepts gzip peer bodies and bounds their decompressed size", async () => {
  const auth = environment(),
    overseas = await region("overseas", auth),
    cn = await region("cn", auth);
  const id = await publish(overseas, "Compressed");
  const post = (body: BodyInit, encoding = "gzip") =>
    routeResourceSync(
      new Request(ORIGIN + "/api/resource-sync/gallery/changes", {
        method: "POST",
        headers: {
          authorization: "Bearer peer-secret",
          "content-encoding": encoding,
        },
        body,
      }),
      cn.env,
    );
  const gzip = (stream: ReadableStream<Uint8Array>) =>
    new Response(
      stream.pipeThrough(
        new CompressionStream("gzip") as unknown as TransformStream<
          Uint8Array,
          Uint8Array
        >,
      ),
    ).arrayBuffer();
  const chunk = new TextEncoder().encode("a".repeat(1 << 20));
  const bomb = await gzip(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"payload":"'));
        for (let i = 0; i < 49; i++) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
  expect(bomb.byteLength).toBeLessThan(1 << 20);
  expect((await post(bomb))!.status).toBe(413);
  expect((await post("{}", "br"))!.status).toBe(400);
  const envelope = JSON.stringify(await firstChange(overseas));
  const accepted = await post(
    await gzip(new Blob([envelope]).stream() as ReadableStream<Uint8Array>),
  );
  expect(accepted!.status).toBe(200);
  expect((await cn.call(`/api/gallery/${id}`)).status).toBe(200);
});

it("removes both regional copies and consumes stale publication and component snapshots", async () => {
  const enabled = JSON.stringify({
    ...JSON.parse(AUTHORITY),
    accountDeletion: true,
  });
  let source: Site;
  const auth = environment({
    AUTH_REGIONAL_AUTHORITY: enabled,
    GALLERY: { getByName: (name) => source.env.GALLERY.getByName(name) },
    COMPONENT_LIBRARY: {
      getByName: () => source.env.COMPONENT_LIBRARY.getByName(),
    },
  });
  source = await region("overseas", auth);
  const peer = await region("cn", auth);
  const id = await publish(source, "Retiring drawing");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
  const attached = await source.call(`/api/gallery/${id}/reference`, "PUT", {
    image: { type: "image/png", data: png.toString("base64") },
    rights: true,
  });
  expect(attached.status).toBe(200);
  const references = (site: Site) =>
    site.sql().exec("SELECT entry_id FROM entry_references").toArray();
  const kept = await publish(source, "Keep unrelated drawing", true);
  const component = "/api/components/retiring-component";
  const definition = {
    symbol: builtInSymbols.find((symbol) => symbol.id === "resistor")!,
    electrical: deviceDescriptor("resistor"),
  };
  expect(
    (await source.call(component, "PUT", { definition, revision: 0 })).status,
  ).toBe(200);
  const staleGallery = await firstChange(source);
  const staleComponent = await firstChange(source, "components");
  await drain(source, peer, "gallery");
  await drain(source, peer, "components");
  expect(references(peer)).toHaveLength(1);
  const like = await peer.call(
    "/api/gallery/" + id + "/like",
    "POST",
    {},
    undefined,
    true,
  );
  expect(await like.json()).toMatchObject({ likes: 1 });
  const staleLike = await firstChange(peer, "gallery-interactions");
  const restored = await region("overseas", auth);
  const restoredId = await publish(restored, "Prior source backup");
  const beforeReplay = await restored.call(
    "/api/resource-sync/gallery/status",
    "GET",
    undefined,
    "peer-secret",
  );
  const priorSequence = (await beforeReplay.json()).sequence;
  peer.closeWrites();

  const response = await auth.authDurable.fetch(
    new Request(ORIGIN + "/api/auth/account/delete", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: source.cookie },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        confirm: "delete-account",
      }),
    }),
  );
  expect(response.status).toBe(202);
  const tick = new Request("https://auth/internal/account-deletion-tick", {
    method: "POST",
  });
  expect((await auth.authDurable.fetch(tick.clone())).status).toBe(200);
  // The publication deletion can arrive before the authority cleanup tick.
  await drain(source, peer, "gallery");
  const withdrawn = await firstChange(peer, "gallery-interactions");
  expect(JSON.parse(withdrawn.payload).rows[0]).toEqual([]);
  expect(JSON.parse(withdrawn.payload).sequence).toBe(
    JSON.parse(staleLike.payload).sequence,
  );
  const delayed = await source.call(
    "/api/resource-sync/gallery-interactions/changes",
    "POST",
    staleLike,
    "peer-secret",
  );
  expect(delayed.status).toBe(200);
  const storage = { ...sqliteState().storage, setAlarm: async () => {} };
  const session = new RegionalSessionDO(
    { storage },
    {
      ...peer.env,
      AUTH_REGIONAL_CLIENT: enabled,
    },
  );
  expect((await session.fetch(tick.clone())).status).toBe(200);
  for (const site of [source, peer]) {
    expect(references(site)).toEqual([]);
    expect(
      (await site.call("/api/gallery/" + id, "GET", undefined, undefined, true))
        .status,
    ).toBe(404);
    expect((await site.call(component)).status).toBe(404);
    expect(
      (
        await site.call(
          "/api/gallery/" + kept,
          "GET",
          undefined,
          undefined,
          true,
        )
      ).status,
    ).toBe(200);
  }
  const rebuilt = await region("cn", auth);
  for (const [stream, stale] of [
    ["gallery", staleGallery],
    ["components", staleComponent],
  ]) {
    const applied = await rebuilt.call(
      "/api/resource-sync/" + stream + "/changes",
      "POST",
      stale,
      "peer-secret",
    );
    expect(applied.status).toBe(200);
  }
  expect((await rebuilt.call("/api/gallery/" + id)).status).toBe(404);
  expect(references(rebuilt)).toEqual([]);
  expect((await rebuilt.call(component)).status).toBe(404);

  const restoredRuntime = {
    ...restored.env,
    PROJECT_REGION: "overseas" as const,
    PROJECT_SYNC_TOKEN: "restore-peer",
    PROJECT_SYNC_ADMIN_TOKEN: "restore-admin",
  };
  const replay = await routeGalleryRequest(
    new Request(ORIGIN + "/api/project-sync/recover-account-deletions", {
      method: "POST",
      headers: { authorization: "Bearer restore-admin" },
      body: JSON.stringify({ after: 0 }),
    }),
    restoredRuntime,
  );
  expect(replay?.status).toBe(200);
  const recovered = await restored.call(
    "/api/resource-sync/gallery/status",
    "GET",
    undefined,
    "peer-secret",
  );
  expect((await recovered.json()).sequence).toBe(priorSequence);
  expect(
    (
      await restored.call(
        "/api/gallery/" + restoredId,
        "GET",
        undefined,
        undefined,
        true,
      )
    ).status,
  ).toBe(404);
});

it.each(["cn", "overseas"] as const)(
  "carries reviewed human credit from %s without login metadata or a new grant",
  async (origin) => {
    const auth = environment();
    const source = await region(origin, auth);
    const peer = await region(origin === "cn" ? "overseas" : "cn", auth);
    const id = await publish(source, "Historical work");
    const byline = async (site: Site) =>
      (await (await site.call("/api/gallery/bylines?ids=" + id)).json())
        .cards[0];
    const link = (await byline(source)).username;
    expect(link).toBeTruthy();
    await transfer(source, peer, "gallery");
    expect((await byline(peer)).username).toBe(link);
    source
      .sql()
      .exec("UPDATE gallery_entries SET open_circuit=NULL WHERE id=?", id);
    if (origin === "cn") {
      const edit = await source.call("/api/gallery/" + id, "PATCH", {
        name: "Edited later",
        description: "Details only",
      });
      expect(edit.status).toBe(200);
    }
    const rights = async (site: Site) =>
      (await (await site.call("/api/gallery/" + id + "?summary=1")).json())
        .entry.rights;
    const original = await rights(source);
    const old = await transfer(source, peer, "gallery");
    expect((await byline(peer)).username).toBeUndefined();
    const path = "/api/gallery/maintenance/creator-credit";
    const plan = async (site: Site) => {
      const res = await site.call(path, "GET", undefined, undefined, true);
      expect(res.status).toBe(200);
      return (await res.json()).rows;
    };
    const [proposal] = await plan(source);
    expect(proposal).toMatchObject({ id, evidence: "human" });
    const apply = (site: Site, action: string, revision: number) =>
      site.call(path, "POST", { id, action, revision }, undefined, true);
    const applied = await apply(source, "apply", proposal.revision);
    expect(applied.status).toBe(200);
    const record = await applied.json();
    expect(await plan(source)).toEqual([
      { id, evidence: "recorded", revision: record.revision },
    ]);
    expect((await apply(source, "apply", proposal.revision)).status).toBe(200);
    const update = await transfer(source, peer, "gallery");
    expect(JSON.stringify([old, update])).not.toMatch(
      /submitter_provider|submitter_email/,
    );
    peer.restart();
    expect((await byline(peer)).username).toBe(link);
    const detail = await (
      await peer.call("/api/gallery/" + id + "?summary=1")
    ).json();
    expect(detail.entry.rights).toEqual(original);
    expect(JSON.stringify(detail)).not.toContain("legacyCredit");
    expect(
      (await (await peer.call("/api/gallery/portfolio/" + link)).json())
        .circuits,
    ).toEqual([id]);
    expect(
      (await (await peer.call("/api/gallery/contributors?q=" + link)).json())
        .rows[0].circuits,
    ).toBe(1);
    expect(await plan(peer)).toEqual([]);
    expect((await apply(peer, "rollback", record.revision)).status).toBe(409);
    expect((await apply(source, "rollback", record.revision)).status).toBe(200);
    await transfer(source, peer, "gallery");
    expect(await rights(peer)).toEqual(original);
    expect((await byline(peer)).username).toBeUndefined();
  },
);

it("restricts origin credit plans to Owners and refuses ambiguous or stale repairs", async () => {
  const auth = environment();
  const site = await region("overseas", auth);
  const path = "/api/gallery/maintenance/creator-credit";
  const id = await publish(site, "First drawing");
  const issued = await auth.authDurable.fetch(
    new Request(ORIGIN + "/api/auth/owner-tokens", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: site.admin },
      body: JSON.stringify({ label: "credit-audit" }),
    }),
  );
  const { token } = await issued.json();
  expect(token).toBeTruthy();
  expect((await site.call(path)).status).toBe(403);
  const proposal = async () => {
    const res = await site.call(path, "GET", undefined, token);
    expect(res.status).toBe(200);
    return (await res.json()).rows[0];
  };
  expect(await proposal()).toMatchObject({ id, evidence: "creation" });
  const sql = site.sql();
  sql.exec("UPDATE gallery_entries SET open_circuit=NULL WHERE id=?", id);
  const { revision } = await proposal();
  const apply = (rev: number) =>
    site.call(
      path,
      "POST",
      { action: "apply", id, revision: rev },
      undefined,
      true,
    );
  expect(
    (await site.call(path, "POST", { action: "apply", id, revision }, token))
      .status,
  ).toBe(403);
  sql.exec("UPDATE gallery_entries SET name='Later title' WHERE id=?", id);
  expect((await apply(revision)).status).toBe(409);
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=? WHERE id=?",
    '{ "history": [], "original": "Previous", "current": null }',
    id,
  );
  expect((await proposal()).evidence).toBe("unresolved");
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL,submitter_provider=NULL WHERE id=?",
    id,
  );
  const ambiguous = await proposal();
  expect(ambiguous.evidence).toBe("unresolved");
  expect((await apply(ambiguous.revision)).status).toBe(409);
  const prior = JSON.stringify({
    history: [],
    original: "Earlier credit",
    current: null,
  });
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=?,submitter_provider='email' WHERE id=?",
    prior,
    id,
  );
  const detail = async () =>
    (await (await site.call("/api/gallery/" + id + "?summary=1")).json()).entry;
  const before = await detail();
  expect(before.rights.originalAuthor).toBe("Earlier credit");
  expect((await apply((await proposal()).revision)).status).toBe(200);
  expect(await detail()).toMatchObject({
    rights: before.rights,
    sources: before.sources,
    derivatives: before.derivatives,
  });
});

it("rejects late replays and rollback after editing an inherited repair", async () => {
  const site = await region("cn");
  const parent = await publish(site, "Parent");
  const id = await publish(site, "Child");
  const sql = site.sql();
  const path = "/api/gallery/maintenance/creator-credit";
  const plan = async () =>
    (
      await (await site.call(path, "GET", undefined, undefined, true)).json()
    ).rows.find((item: { id: string }) => item.id === id);
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL,parent_entry_id=? WHERE id=?",
    parent,
    id,
  );
  const proposal = await plan();
  expect(proposal.evidence).toBe("inherited");
  const send = (action: string, revision: number) =>
    site.call(path, "POST", { action, id, revision }, undefined, true);
  sql.exec("UPDATE gallery_entries SET status='recycled' WHERE id=?", parent);
  expect((await plan()).evidence).toBe("unresolved");
  expect((await send("apply", proposal.revision)).status).toBe(409);
  sql.exec("UPDATE gallery_entries SET status='public' WHERE id=?", parent);
  const applied = await send("apply", proposal.revision);
  expect(applied.status).toBe(200);
  const record = await applied.json();
  sql.exec(
    "UPDATE gallery_entries SET name='Changed after repair' WHERE id=?",
    id,
  );
  expect((await send("apply", proposal.revision)).status).toBe(409);
  expect((await send("rollback", record.revision)).status).toBe(409);
  expect((await send("rollback", (await plan()).revision)).status).toBe(409);
});

it("credits a reviewed AI seat's legacy work and refuses possible take-overs", async () => {
  const site = await region("overseas");
  const [seat, other] = AI_SEATS;
  const id = await publish(site, "Seat work");
  const sql = site.sql();
  const path = "/api/gallery/maintenance/creator-credit";
  const plan = async () =>
    (
      await (await site.call(path, "GET", undefined, undefined, true)).json()
    ).rows.find((item: { id: string }) => item.id === id);
  const send = (action: string, revision: number) =>
    site.call(path, "POST", { action, id, revision }, undefined, true);
  const byline = async () =>
    (await (await site.call("/api/gallery/bylines?ids=" + id)).json()).cards[0];
  const aiDirectory = async () =>
    (await (await site.call("/api/gallery/contributors?group=ai")).json()).rows;
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL,owner_user_id=?,author=?,ai_generated=1 WHERE id=?",
    seat!.userId,
    seat!.displayName,
    id,
  );
  expect((await plan()).evidence).toBe("seat");
  expect((await byline()).username).toBeUndefined();
  expect(await aiDirectory()).toEqual([]);

  // Each sign of another seat leaves the work unresolved.
  const unresolvedAfter = async (
    change: string,
    undo: string,
    ...args: unknown[]
  ) => {
    sql.exec(change, ...args);
    expect((await plan()).evidence).toBe("unresolved");
    sql.exec(undo, id);
    expect((await plan()).evidence).toBe("seat");
  };
  await unresolvedAfter(
    "UPDATE gallery_entries SET ai_generated=0 WHERE id=?",
    "UPDATE gallery_entries SET ai_generated=1 WHERE id=?",
    id,
  );
  await unresolvedAfter(
    "UPDATE gallery_entries SET author='Someone else' WHERE id=?",
    `UPDATE gallery_entries SET author='${seat!.displayName}' WHERE id=?`,
    id,
  );
  await unresolvedAfter(
    `INSERT INTO gallery_entry_versions(id,entry_id,version_no,name,author,description,tags,schema_version,project_text,svg_text,created_at)
     VALUES('v-other',?,1,'Seat work',?,'','',1,'','','2026-10-01T00:00:00Z')`,
    "DELETE FROM gallery_entry_versions WHERE entry_id=?",
    id,
    other!.displayName,
  );
  await unresolvedAfter(
    `INSERT INTO entry_fixes(id,entry_id,from_revision,to_revision,editor_id,editor_name,devices,wires,labels,created_at)
     VALUES('f-other',?,'a','b',?,?,0,0,0,'2026-10-01T00:00:00Z')`,
    "DELETE FROM entry_fixes WHERE entry_id=?",
    id,
    other!.userId,
    other!.displayName,
  );
  await unresolvedAfter(
    "UPDATE gallery_entries SET open_circuit=? WHERE id=?",
    "UPDATE gallery_entries SET open_circuit=NULL WHERE id=?",
    JSON.stringify({
      original: seat!.displayName,
      current: null,
      history: [{ target: "update", publisher: other!.userId }],
    }),
    id,
  );

  const applied = await send("apply", (await plan()).revision);
  expect(applied.status).toBe(200);
  const record = await applied.json();
  expect(await plan()).toEqual({
    id,
    evidence: "recorded",
    revision: record.revision,
  });
  const link = (await byline()).username;
  expect(link).toBeTruthy();
  expect(await aiDirectory()).toMatchObject([
    { username: link, displayName: seat!.displayName, circuits: 1 },
  ]);
  expect(
    (
      await (await site.call("/api/gallery/contributors?group=people")).json()
    ).rows.some((row: { username: string }) => row.username === link),
  ).toBe(false);

  expect((await send("rollback", record.revision)).status).toBe(200);
  expect((await byline()).username).toBeUndefined();
  const again = await send("apply", (await plan()).revision);
  expect(again.status).toBe(200);
  expect((await byline()).username).toBe(link);

  // A later take-over moves ownership away from the recorded seat.
  sql.exec(
    "UPDATE gallery_entries SET owner_user_id=?,author=? WHERE id=?",
    other!.userId,
    other!.displayName,
    id,
  );
  expect((await byline()).username).toBeUndefined();
  expect(await aiDirectory()).toEqual([]);
});
