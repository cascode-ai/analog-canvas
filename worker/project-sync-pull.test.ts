import { afterEach, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { gzipBody } from "./project-sync-http";
import type { ProjectEvent } from "./project-sync-journal";
import { RegionalProjectDO } from "./regional-projects";
import {
  environment,
  makerOf,
  ORIGIN,
  projectText,
  route,
  saveRequest,
  sqliteState,
} from "./gallery.test-support";

afterEach(() => vi.unstubAllGlobals());

const secret = "isolated-pull-authority-secret-for-test";

function replica(
  region: "cn" | "overseas",
  auth: ReturnType<typeof environment>,
) {
  const state = sqliteState();
  let store = new RegionalProjectDO(state, { PROJECT_REGION: region });
  return {
    env: {
      ...auth,
      PROJECT_SYNC_TOKEN: `${region}-peer`,
      PROJECT_SYNC_ADMIN_TOKEN: "test-admin",
      PROJECT_IDENTITY_URL: `${ORIGIN}/api/auth/regional/identities`,
      PROJECT_IDENTITY_TOKEN: secret,
      ...(region === "cn"
        ? {
            PROJECT_SYNC_PULL: "true",
            PROJECT_SYNC_PEER_URL: ORIGIN,
            PROJECT_SYNC_PEER_TOKEN: "overseas-peer",
          }
        : {}),
      PROJECTS: {
        getByName: () => ({
          fetch: (url: string, init?: RequestInit) =>
            store.fetch(new Request(url, init)),
        }),
      },
    },
    restart: (compress = false, migrateLegacyCounter = false) => {
      if (migrateLegacyCounter) {
        for (const event of ["insert", "update", "delete"])
          state.storage.sql.exec(`DROP TRIGGER project_sync_size_${event}`);
        state.storage.sql.exec("DROP TABLE project_sync_size");
      }
      store = new RegionalProjectDO(state, {
        PROJECT_REGION: region,
        PROJECT_SYNC_COMPRESS_JOURNAL: compress ? "true" : "false",
      });
    },
  };
}

async function restartedDomestic() {
  const { env: bindings, restart } = replica("cn", environment());
  const env = { ...bindings, PROJECT_REGION: "cn" as const };
  const lock = (release: boolean) =>
    env.PROJECTS.getByName().fetch("https://projects/sync-create-pull-lock", {
      method: "POST",
      body: JSON.stringify({ token: "old-pull", release }),
    });
  expect(await (await lock(false)).json()).toEqual({ acquired: true });
  restart();
  const call = async (path: "run" | "status") =>
    (
      await route(
        env,
        new Request(`https://cn.test/api/project-sync/${path}`, {
          method: path === "run" ? "POST" : "GET",
          headers: {
            Authorization:
              path === "run" ? "Bearer test-admin" : "Bearer cn-peer",
          },
        }),
      )
    ).json();
  return {
    run: () => call("run"),
    status: () => call("status"),
    release: () => lock(true),
  };
}

it("verifies a restarted domestic journal while a previous pull still holds its lease", async () => {
  const domestic = await restartedDomestic();
  const peer = {
    origin: "overseas",
    epoch: "remote",
    sequence: 0,
    received: null,
  };
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    return Response.json(
      request.method === "GET" ? peer : { peer, events: [] },
    );
  });
  expect((await domestic.status()).fenced).toBe(true);
  const busy = {
    status: "retry",
    direction: "pull",
    stage: "pull-in-progress",
  };
  expect(await domestic.run()).toEqual(busy);
  expect(await domestic.status()).toMatchObject({
    fenced: false,
    received: null,
    acknowledged: 0,
    pending: 0,
  });
  expect(await domestic.run()).toEqual(busy);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    method: "GET",
    url: ORIGIN + "/api/project-sync/status",
    redirect: "manual",
  });
  expect(requests[0]!.headers.get("Authorization")).toBe(
    "Bearer overseas-peer",
  );
  await domestic.release();
  expect(await domestic.run()).toEqual({ status: "caught-up" });
});

it("recovers writes before a lost event response without claiming delivery", async () => {
  const domestic = await restartedDomestic();
  await domestic.release();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith("/pull")) throw new Error("lost response");
    return Response.json({
      origin: "overseas",
      epoch: "remote",
      sequence: 1,
      received: null,
    });
  });
  expect(await domestic.run()).toEqual({
    status: "retry",
    direction: "pull",
    stage: "peer-pull",
  });
  expect(await domestic.status()).toMatchObject({
    fenced: false,
    received: null,
    acknowledged: 0,
  });
  expect(calls).toEqual(["/api/project-sync/status", "/api/project-sync/pull"]);
});

it("can reconcile from a normal leased pull during a peer status outage", async () => {
  const domestic = await restartedDomestic();
  await domestic.release();
  const calls: string[] = [];
  const peer = {
    origin: "overseas",
    epoch: "remote",
    sequence: 0,
    received: null,
  };
  vi.stubGlobal("fetch", async (url: URL) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith("/pull"))
      return Response.json({ peer, events: [] });
    throw new Error("status unavailable");
  });
  expect(await domestic.run()).toMatchObject({
    status: "retry",
    stage: "peer-status",
    direction: "push",
  });
  expect(calls).toEqual([
    "/api/project-sync/status",
    "/api/project-sync/pull",
    "/api/project-sync/status",
  ]);
  expect(await domestic.status()).toMatchObject({
    fenced: false,
    received: null,
    acknowledged: 0,
  });
});

it("keeps a restarted journal fenced across unavailable and contradictory peer evidence", async () => {
  const domestic = await restartedDomestic();
  const { epoch } = await domestic.status();
  const peer = {
    origin: "overseas",
    epoch: "remote",
    sequence: 0,
    received: null,
  };
  const ahead = { origin: "cn", epoch, sequence: 1, hash: "a".repeat(64) };
  const responses = [
    Response.redirect("https://untrusted.test/", 302),
    new Response(" ".repeat(4096) + JSON.stringify(peer)),
    Response.json({ ...peer, compactedThrough: -1 }),
    Response.json({ ...peer, sequence: 1, compactedThrough: 1 }),
    Response.json({ ...peer, received: ahead }),
    Response.json(peer),
  ];
  vi.stubGlobal("fetch", async () => responses.shift());
  for (const failure of [
    { status: "blocked", stage: "peer-status", httpStatus: 302 },
    { status: "retry", stage: "peer-status" },
    { status: "blocked", stage: "reconcile", httpStatus: 409 },
    { status: "blocked", stage: "reconcile", httpStatus: 409 },
    { status: "blocked", stage: "reconcile", httpStatus: 409 },
    { status: "blocked", stage: "reconcile", httpStatus: 409 },
  ]) {
    expect(await domestic.run()).toEqual({ ...failure, direction: "pull" });
    expect(await domestic.status()).toMatchObject({
      fenced: true,
      acknowledged: 0,
    });
  }
});

it.each([
  { losePullReply: false, compressed: false },
  { losePullReply: true, compressed: false },
  { losePullReply: false, compressed: true },
])(
  "synchronizes both ways and recovers restarts (lost reply: $losePullReply, compressed journal: $compressed)",
  async ({ losePullReply, compressed }) => {
    const config = JSON.stringify({
      origin: ORIGIN,
      clientOrigin: "https://cn.test",
      secret,
    });
    const auth = environment({ AUTH_REGIONAL_AUTHORITY: config });
    const cookie = await makerOf(auth);
    const source = replica("overseas", auth),
      domestic = replica("cn", auth);
    const created = await route(
      source.env,
      saveRequest(cookie, "Source draft"),
    );
    expect(created.status).toBe(201);
    const id = (await created.json()).project.id;
    let redirectPeer = true;
    let rewoundPeer = false;
    let reportedReceipt: unknown;
    const pushEncodings: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        // Match workerd: unsupported redirect modes fail before any request.
        if (init?.redirect === "error")
          throw new TypeError("Unsupported edge redirect mode");
        const request = new Request(input, init);
        expect(new URL(request.url).origin).toBe(ORIGIN);
        if (new URL(request.url).pathname === "/api/project-sync/events")
          pushEncodings.push(request.headers.get("content-encoding"));
        if (redirectPeer) {
          expect(request.redirect).toBe("manual");
          return Response.redirect("https://untrusted.test/collect", 302);
        }
        if (new URL(request.url).pathname === "/api/auth/regional/identities")
          return auth.authDurable.fetch(request);
        if (
          rewoundPeer &&
          new URL(request.url).pathname === "/api/project-sync/pull"
        ) {
          reportedReceipt = (await request.json()).status.received;
          return Response.json({ error: "restore-fenced" }, { status: 409 });
        }
        const response = await route(source.env, request);
        if (
          rewoundPeer &&
          new URL(request.url).pathname === "/api/project-sync/status"
        )
          return Response.json({
            ...(await response.json()),
            sequence: 0,
            acknowledged: 0,
          });
        if (
          new URL(request.url).pathname === "/api/project-sync/pull" &&
          losePullReply
        ) {
          losePullReply = false;
          throw new Error("Pull reply lost after peer reconciliation");
        }
        return response;
      },
    );
    const report = async () =>
      (
        await route(
          { ...domestic.env, PROJECT_REGION: "cn" },
          new Request("https://cn.test/api/project-sync/run", {
            method: "POST",
            headers: { Authorization: "Bearer test-admin" },
          }),
        )
      ).json();
    const tick = async () => (await report()).status;
    const open = async (env: typeof domestic.env) => {
      const response = await route(
        env,
        new Request(`${ORIGIN}/api/projects/${id}`, {
          headers: { Cookie: cookie },
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()).project;
    };
    expect(await report()).toMatchObject({
      status: "blocked",
      direction: "pull",
      stage: "peer-pull",
      httpStatus: 302,
    });
    redirectPeer = false;
    if (losePullReply) expect(await tick()).toBe("retry");
    expect(await report()).toMatchObject({
      status: "sent",
      peerJournal: { used: expect.any(Number), limit: 1073741824 },
    });
    const current = await open(domestic.env);
    expect(current.name).toBe("Source draft");
    const journal = async (env: typeof domestic.env, suffix: string) =>
      (
        await route(
          env,
          new Request(`https://cn.test/api/project-sync/${suffix}`, {
            headers: { Authorization: `Bearer ${env.PROJECT_SYNC_TOKEN}` },
          }),
        )
      ).json();
    const legacyEvent = compressed
      ? (await journal(source.env, "events?after=0")).events[0]
      : null;
    if (compressed) {
      source.restart(true, true);
      domestic.restart(true, true);
      expect(await tick()).toBe("caught-up");
      expect((await journal(source.env, "status")).journalBytes).toBe(
        Buffer.byteLength(legacyEvent.payload),
      );
    }
    const before = await journal(domestic.env, "status");
    const saved = await route(
      domestic.env,
      new Request(`${ORIGIN}/api/projects/${id}`, {
        method: "PUT",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          "If-Match": current.saveToken,
        },
        body: JSON.stringify({
          name: "Domestic acknowledged",
          projectText: projectText("Domestic acknowledged"),
        }),
      }),
    );
    expect(saved.status).toBe(200);
    const newEventPath = `events?after=${before.sequence}`;
    const newEvent = compressed
      ? (await journal(domestic.env, newEventPath)).events[0]
      : null;
    if (newEvent) {
      const after = await journal(domestic.env, "status");
      expect(after.journalBytes - before.journalBytes).toBe(
        gzipSync(newEvent.payload, { level: 1 }).byteLength,
      );
    }
    expect(await tick()).toBe("sent");
    expect((await open(source.env)).name).toBe("Domestic acknowledged");
    domestic.restart();
    rewoundPeer = true;
    expect(await report()).toMatchObject({
      status: "blocked",
      direction: "pull",
      stage: "peer-pull",
      httpStatus: 409,
    });
    expect(reportedReceipt).toEqual(
      (await journal(domestic.env, "status")).received,
    );
    expect((await journal(domestic.env, "status")).fenced).toBe(true);
    rewoundPeer = false;
    expect(await tick()).toBe("caught-up");
    expect((await open(domestic.env)).name).toBe("Domestic acknowledged");
    expect((await open(source.env)).saveToken).toBe(
      (await open(domestic.env)).saveToken,
    );
    source.restart();
    expect(await tick()).toBe("caught-up");
    expect((await open(source.env)).name).toBe("Domestic acknowledged");
    if (compressed) {
      expect((await journal(source.env, "events?after=0")).events[0]).toEqual(
        legacyEvent,
      );
      expect((await journal(domestic.env, newEventPath)).events[0]).toEqual(
        newEvent,
      );
      const position = ({ epoch, sequence, payloadHash }: ProjectEvent) => ({
        epoch,
        sequence,
        hash: payloadHash,
      });
      const checkpoint = {
        cn: position(newEvent),
        overseas: position(legacyEvent),
      };
      const evidence = {
        archiveSha256: "f".repeat(64),
        capturedAt: Date.now() - 60000,
        restoredAt: Date.now() - 1000,
        restoreReader: "a".repeat(40),
        rollbackReader: "b".repeat(40),
        journalReader: 1,
      };
      const compact = (
        env: typeof domestic.env,
        dryRun: boolean,
        proof = checkpoint,
        recovery: unknown = evidence,
      ) =>
        route(
          env,
          new Request(`${ORIGIN}/api/project-sync/compact`, {
            method: "POST",
            headers: { Authorization: "Bearer test-admin" },
            body: JSON.stringify({ checkpoint: proof, dryRun, recovery }),
          }),
        );
      for (const env of [source.env, domestic.env]) {
        const start = await journal(env, "status");
        expect(start).toMatchObject({
          journalLimitBytes: 1024 ** 3,
          journalReader: 1,
        });
        const wrongCheckpoint = {
          ...checkpoint,
          overseas: { ...checkpoint.overseas, hash: "0".repeat(64) },
        };
        expect((await compact(env, false, wrongCheckpoint)).status).toBe(409);
        for (const invalid of [
          null,
          { ...evidence, journalReader: 0 },
          { ...evidence, capturedAt: Date.now() - 27 * 3600000 },
          { ...evidence, restoredAt: Date.now() + 3600000 },
        ]) {
          expect((await compact(env, false, checkpoint, invalid)).status).toBe(
            409,
          );
        }
        const preview = await compact(env, true);
        expect(preview.status).toBe(200);
        expect(await preview.json()).toMatchObject({
          outboundThrough: 1,
          inboundThrough: 1,
          events: 1,
          bytes: Buffer.byteLength(legacyEvent.payload),
        });
        expect(await journal(env, "status")).toEqual(start);
        const applied = await compact(env, false);
        expect(applied.status).toBe(200);
        expect(await applied.json()).toMatchObject({ events: 1 });
        expect(await (await compact(env, false)).json()).toMatchObject({
          events: 0,
          bytes: 0,
        });
        expect((await journal(env, "status")).journalBytes).toBe(
          start.journalBytes - Buffer.byteLength(legacyEvent.payload),
        );
      }
      expect(await journal(source.env, "events?after=0")).toMatchObject({
        error: "compacted-cursor",
        floor: 1,
      });
      const currentPeer = await journal(domestic.env, "status");
      const staleRequest = () =>
        route(
          source.env,
          new Request(`${ORIGIN}/api/project-sync/pull`, {
            method: "POST",
            headers: { Authorization: "Bearer overseas-peer" },
            body: JSON.stringify({
              status: { ...currentPeer, received: null },
            }),
          }),
        );
      const stalePull = await staleRequest();
      expect(stalePull.status).toBe(409);
      expect(await stalePull.json()).toMatchObject({
        error: "compacted-cursor",
      });
      expect((await journal(source.env, "status")).fenced).toBe(false);
      source.restart();
      expect((await staleRequest()).status).toBe(409);
      expect((await journal(source.env, "status")).fenced).toBe(true);
      domestic.restart();
      expect(await tick()).toBe("caught-up");
      const retry = await route(
        domestic.env,
        new Request(`${ORIGIN}/api/project-sync/events`, {
          method: "POST",
          headers: { Authorization: "Bearer cn-peer" },
          body: JSON.stringify({ event: legacyEvent }),
        }),
      );
      expect(retry.status).toBe(200);
      const versions = `${ORIGIN}/api/projects/${id}/versions`;
      const headers = { Cookie: cookie };
      const history = await (
        await route(domestic.env, new Request(versions, { headers }))
      ).json();
      expect(history.versions).toHaveLength(1);
      const prior = await route(
        domestic.env,
        new Request(`${versions}/${history.versions[0].versionId}/project`, {
          headers,
        }),
      );
      expect(prior.status).toBe(200);
      expect((await prior.json()).projectText).toBe(current.projectText);

      for (const [env, name] of [
        [source.env, "Concurrent overseas edit"],
        [domestic.env, "Concurrent domestic edit"],
      ] as const) {
        const { saveToken } = await open(env);
        const edited = await route(
          env,
          new Request(`${ORIGIN}/api/projects/${id}`, {
            method: "PUT",
            headers: { Cookie: cookie, Origin: ORIGIN, "If-Match": saveToken },
            body: JSON.stringify({ name, projectText: projectText(name) }),
          }),
        );
        expect(edited.status).toBe(200);
      }
      expect(await tick()).toBe("sent");
      expect(await tick()).toBe("caught-up");
      const conflictCheckpoint = {
        cn: position((await journal(domestic.env, "events?after=1")).events[0]),
        overseas: position(
          (await journal(source.env, "events?after=1")).events[0],
        ),
      };
      for (const env of [source.env, domestic.env]) {
        const applied = await compact(env, false, conflictCheckpoint);
        expect(applied.status).toBe(200);
        expect(await applied.json()).toMatchObject({ events: 1 });
        const openConflict = await route(
          env,
          new Request(`${ORIGIN}/api/projects/${id}`, { headers }),
        );
        expect(openConflict.status).toBe(409);
        const { conflicts } = await openConflict.json();
        expect(
          conflicts.map((branch: { name: string }) => branch.name).sort(),
        ).toEqual(["Concurrent domestic edit", "Concurrent overseas edit"]);
      }
      const fresh = await route(source.env, saveRequest(cookie, "Batch"));
      const batchId = (await fresh.json()).project.id;
      const url = ORIGIN + "/api/projects/" + batchId;
      const readBatch = async (env: typeof domestic.env) =>
        (await route(env, new Request(url, { headers }))).json();
      for (let index = 0; index < 11; index++) {
        const name = "Batch " + index;
        const edit = await route(
          source.env,
          new Request(url, {
            method: "PUT",
            headers: {
              Cookie: cookie,
              Origin: ORIGIN,
              "If-Match": (await readBatch(source.env)).project.saveToken,
            },
            body: JSON.stringify({ name, projectText: projectText(name) }),
          }),
        );
        expect(edit.status).toBe(200);
      }
      const tip = (await journal(source.env, "status")).sequence;
      const latest = position(
        (await journal(source.env, "events?after=" + (tip - 1))).events[0],
      );
      const batchProof = { ...conflictCheckpoint, overseas: latest };
      expect((await compact(source.env, false, batchProof)).status).toBe(409);
      for (let i = 0; i < 12; i++) expect(await tick()).toBe("sent");
      expect(await tick()).toBe("caught-up");
      const original = await readBatch(domestic.env);
      for (const env of [source.env, domestic.env]) {
        expect(
          await (await compact(env, true, batchProof)).json(),
        ).toMatchObject({ events: 11 });
        expect(
          await (await compact(env, false, batchProof)).json(),
        ).toMatchObject({ events: 8 });
      }
      source.restart();
      domestic.restart();
      expect((await compact(source.env, false, batchProof)).status).toBe(409);
      expect(await tick()).toBe("caught-up");
      for (const env of [source.env, domestic.env]) {
        expect(
          await (await compact(env, false, batchProof)).json(),
        ).toMatchObject({ events: 3 });
        expect(
          await (await compact(env, false, batchProof)).json(),
        ).toMatchObject({ events: 0 });
        expect(await readBatch(env)).toEqual(original);
      }
      const userId = JSON.parse(legacyEvent.payload).ownerUserId;
      for (const env of [source.env, domestic.env]) {
        const retire = () =>
          env.PROJECTS.getByName().fetch("https://resources/retire-account", {
            method: "POST",
            body: JSON.stringify({ userId }),
          });
        // The first pass may have eight compacted heads to retire.
        expect((await retire()).status).toBe(env === source.env ? 503 : 200);
        expect((await retire()).status).toBe(200);
        expect((await retire()).status).toBe(200);
        expect((await journal(env, "status")).journalBytes).toBe(0);
        expect(
          await (await compact(env, true, batchProof)).json(),
        ).toMatchObject({ events: 0 });
      }
      expect(
        (await journal(source.env, "events?after=" + (tip - 1))).events[0],
      ).toMatchObject({
        payload: "",
        payloadHash: latest.hash,
        erasedOwner: userId,
        sequence: tip,
      });
      const delayed = await route(
        domestic.env,
        new Request(ORIGIN + "/api/project-sync/events", {
          method: "POST",
          headers: { Authorization: "Bearer cn-peer" },
          body: JSON.stringify({ event: legacyEvent }),
        }),
      );
      expect(delayed.status).toBe(200);
      expect((await journal(domestic.env, "status")).journalBytes).toBe(0);
      for (const projectId of [id, batchId]) {
        expect(
          (
            await route(
              domestic.env,
              new Request(ORIGIN + "/api/projects/" + projectId, { headers }),
            )
          ).status,
        ).toBe(403);
      }
      const retiredPull = await route(
        source.env,
        new Request(ORIGIN + "/api/project-sync/pull", {
          method: "POST",
          headers: { Authorization: "Bearer overseas-peer" },
          body: JSON.stringify({
            status: {
              ...(await journal(domestic.env, "status")),
              received: { origin: "overseas", ...checkpoint.overseas },
            },
          }),
        }),
      );
      expect(await retiredPull.json()).toMatchObject({
        error: "compacted-cursor",
      });
      expect(await (await compact(source.env, true)).json()).toMatchObject({
        error: "unverified-checkpoint",
      });
    }
    const refused = await route(
      source.env,
      new Request(`${ORIGIN}/api/project-sync/pull`, {
        method: "POST",
        body: "{}",
      }),
    );
    expect(refused.status).toBe(401);
    // Pushes cross the border gzipped; receivers bound the inflated size.
    expect(pushEncodings).toContain("gzip");
    const inflated = await route(
      source.env,
      new Request(`${ORIGIN}/api/project-sync/pull`, {
        method: "POST",
        headers: {
          Authorization: "Bearer overseas-peer",
          "Content-Encoding": "gzip",
        },
        body: await gzipBody(JSON.stringify({ status: "a".repeat(8192) })),
      }),
    );
    expect(inflated.status).toBe(413);
    if (!compressed) {
      // A valid receipt can still be hashing when the next request proves
      // this store was restored behind an acknowledged write.
      const peer = await journal(source.env, "status");
      const submit = (sequence: number) =>
        route(
          domestic.env,
          new Request(ORIGIN + "/api/project-sync/pull", {
            method: "POST",
            headers: { Authorization: "Bearer cn-peer" },
            body: JSON.stringify({
              status: { ...peer, received: { ...peer.received, sequence } },
            }),
          }),
        );
      const [, ahead] = await Promise.all([
        submit(peer.received.sequence),
        submit(peer.received.sequence + 1),
      ]);
      expect(ahead.status).toBe(409);
      expect((await journal(domestic.env, "status")).fenced).toBe(true);
    }
  },
);
