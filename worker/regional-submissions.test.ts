import { dedicationFor } from "../apps/editor/src/open-circuit";
import { afterEach, expect, it, vi } from "vitest";
import { pair } from "./regional-resource-actions.test-support";
import { callGallery } from "./gallery-requests";
import { routeGalleryRequest } from "./gallery";
import {
  ORIGIN,
  signIn,
  ownerAccountOf,
  wiredProjectText,
  saveRequest,
} from "./gallery.test-support";

afterEach(() => vi.unstubAllGlobals());

it.each(["truncated", "empty"])(
  "keeps a %s writer receipt unconfirmed until a retry reaches that same writer",
  async (failure) => {
    const { cn, overseas } = await pair();
    const transport = globalThis.fetch;
    let lost = true;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await transport(input, init);
        if (
          lost &&
          String(input).endsWith("/api/resource-actions/submission") &&
          response.ok
        ) {
          lost = false;
          if (failure === "empty")
            return Response.json({ ...(await response.json()), result: {} });
          return new Response('{"result":');
        }
        return response;
      },
    );
    const key = "overseas_" + crypto.randomUUID(),
      body = {
        name: "Truncated",
        description: "",
        projectText: wiredProjectText(),
      };
    const post = (site: typeof cn) =>
      site.call("/api/gallery/submissions/commit", "POST", key, body);
    const uncertain = await post(cn);
    expect(uncertain.status).toBe(503);
    expect(await uncertain.json()).toEqual({ error: "action-unconfirmed" });
    const original = await (await post(overseas)).json();
    expect(await (await post(cn)).json()).toEqual(original);
    expect((await (await overseas.call("/api/gallery")).json()).total).toBe(1);
  },
);

it("uses a commit endpoint that an older Gallery router refuses before mutation", async () => {
  const { cn, cnCookie } = await pair();
  const prepared = await cn.call("/api/gallery/submissions/intent", "POST");
  const { key } = await prepared.json();
  const body = {
    name: "Rolling release",
    description: "Synthetic",
    projectText: wiredProjectText(),
  };
  const request = () =>
    new Request(ORIGIN + "/api/gallery/submissions/commit", {
      method: "POST",
      headers: { cookie: cnCookie, origin: ORIGIN, "idempotency-key": key },
      body: JSON.stringify(body),
    });
  // The unchanged legacy Gallery router has no commit operation. A new
  // browser may reach an old entry during the regional release interval.
  expect((await routeGalleryRequest(request(), cn.env))?.status).toBe(404);
  const committed = await cn.route(request());
  expect(committed.status, await committed.clone().text()).toBe(201);
  const retried = await cn.route(request());
  expect(await retried.json()).toEqual(await committed.json());
});

it("requires a choice-aware writer before a submission, an explicit change, an import or a restore", async () => {
  const { cn } = await pair();
  const writes: string[] = [];
  cn.env.GALLERY = {
    getByName: () => ({
      fetch: async (input: string) => {
        const operation = new URL(input).pathname.slice(1);
        if (
          [
            "submit",
            "replace-entry",
            "import-entry",
            "restore-version",
          ].includes(operation)
        ) {
          writes.push(operation);
          return Response.json({ saved: true });
        }
        return Response.json({ error: "Unknown operation" }, { status: 404 });
      },
    }),
  };
  for (const [op, body] of [
    ["submit", {}],
    ["submit", { publicSimulation: false }],
    ["replace-entry", {}],
    ["replace-entry", { publicSimulation: false }],
    ["replace-entry", { publicSimulation: true }],
    ["import-entry", {}],
    ["restore-version", {}],
  ] as const)
    expect(await callGallery(cn.env, op, body)).toEqual({
      status: 503,
      payload: { error: "gallery-upgrading" },
    });
  expect(writes).toEqual([]);
  const { cn: upgraded } = await pair();
  for (const operation of [
    "submit",
    "replace-entry",
    "import-entry",
    "restore-version",
  ]) {
    const legacy = await upgraded.env.GALLERY.getByName("gallery").fetch(
      "https://gallery/" + operation,
      {
        method: "POST",
        body: JSON.stringify({
          entry: { name: "Unversioned", testbench_text: "Synthetic TB" },
        }),
      },
    );
    expect(legacy.status).toBe(503);
  }
  expect(
    (await (await upgraded.call("/api/gallery?source=community")).json()).total,
  ).toBe(0);
});

it("retries the same publication and explicit change after an older regional peer upgrades", async () => {
  const { cn, overseas } = await pair();
  const transport = globalThis.fetch;
  const actions: string[] = [];
  const older = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/resource-actions/")) {
      actions.push(path);
      if (!(await request.json()).path)
        return Response.json({ error: "invalid-command" }, { status: 400 });
    }
    return transport(input, init);
  };
  vi.stubGlobal("fetch", older);
  const body = {
    name: "Synthetic publication",
    description: "",
    projectText: wiredProjectText(),
  };
  const key = "overseas_77777777-7777-4777-8777-777777777777";
  const path = "/api/gallery/submissions/commit";
  const rejected = await cn.call(path, "POST", key, body);
  expect(rejected.status).toBe(503);
  expect(
    (await (await overseas.call("/api/gallery?source=community")).json()).total,
  ).toBe(0);
  // An older sender uses the existing authenticated path with a bare command.
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/api/resource-actions/submission")
        return transport(input, {
          ...init,
          body: JSON.stringify((await request.json()).simulationPublication),
        });
      return transport(input, init);
    },
  );
  expect((await cn.call(path, "POST", key, body)).status).toBe(503);
  expect(
    (await (await overseas.call("/api/gallery?source=community")).json()).total,
  ).toBe(0);
  vi.stubGlobal("fetch", transport);
  const created = await cn.call(path, "POST", key, body);
  expect(created.status).toBe(201);
  const id = (await created.json()).id;
  vi.stubGlobal("fetch", older);
  const update = () =>
    cn.call("/api/gallery/" + id, "PUT", "change-sharing", {
      ...body,
      publicSimulation: false,
    });
  expect((await update()).status).toBe(503);
  const choice = async (site: typeof cn) =>
    (await (await site.call("/api/gallery/" + id + "?summary=1")).json()).entry
      .publicSimulation;
  expect(await choice(overseas)).toBe(true);
  vi.stubGlobal("fetch", transport);
  expect((await update()).status).toBe(200);
  expect((await update()).status).toBe(200);
  expect(await choice(cn)).toBe(false);
  expect(await choice(overseas)).toBe(false);
  expect(actions).toEqual([
    "/api/resource-actions/submission",
    "/api/resource-actions/publication",
  ]);
});

it("keeps commit retries idempotent on a standalone deployment and refuses a missing key", async () => {
  const { cn } = await pair();
  Object.assign(cn.env, {
    RESOURCE_ACTION_PEER: undefined,
    RESOURCE_REGION: undefined,
  });
  const body = {
    name: "Standalone",
    description: "Synthetic",
    projectText: wiredProjectText(),
  };
  const path = "/api/gallery/submissions/commit";
  expect((await cn.call(path, "POST", undefined, body)).status).toBe(400);
  const { key } = await (
    await cn.call("/api/gallery/submissions/intent", "POST")
  ).json();
  const first = await cn.call(path, "POST", key, body);
  expect(first.status, await first.clone().text()).toBe(201);
  const retry = await cn.call(path, "POST", key, body);
  expect(await retry.json()).toEqual(await first.json());
});

it("refuses a regional commit when routing is incomplete or the deployment is standalone", async () => {
  const { cn } = await pair();
  const body = {
    name: "Keep fixed writer",
    description: "Synthetic",
    projectText: wiredProjectText(),
  };
  const path = "/api/gallery/submissions/commit";
  const key = "overseas_77777777-7777-4777-8777-777777777777";
  const peer = cn.env.RESOURCE_ACTION_PEER;
  Object.assign(cn.env, { RESOURCE_ACTION_PEER: undefined });
  expect((await cn.call(path, "POST", key, body)).status).toBe(503);
  Object.assign(cn.env, {
    RESOURCE_ACTION_PEER: peer,
    RESOURCE_REGION: undefined,
  });
  expect((await cn.call(path, "POST", key, body)).status).toBe(503);
  Object.assign(cn.env, { RESOURCE_ACTION_PEER: undefined });
  expect((await cn.call(path, "POST", key, body)).status).toBe(503);
  expect((await (await cn.call("/api/gallery")).json()).entries).toHaveLength(
    0,
  );
});

it("resolves an unsynchronized review at its writer without relaxing Owner permission", async () => {
  const { cn, overseas, publish, auth } = await pair();
  const id = await publish(cn);
  const revision = (await (await cn.call(`/api/gallery/${id}`)).json()).entry
    .previewRevision;
  const reviewer = await signIn(
    auth.source.authDurable,
    "reviewer@example.test",
  );
  const response = await cn.route(
    new Request(ORIGIN + `/api/gallery/${id}/reviews`, {
      method: "POST",
      headers: { cookie: await auth.connect(reviewer), origin: ORIGIN },
      body: JSON.stringify({
        revision,
        verdict: "issue",
        flags: ["wiring"],
        note: "Synthetic review",
        marks: [],
      }),
    }),
  );
  expect(response.status).toBe(200);
  const reviewId = (await response.json()).review.id;
  expect(
    (await (await overseas.call(`/api/gallery/${id}/reviews`)).json()).items,
  ).toHaveLength(0);
  const resolve = (cookie: string) =>
    overseas.route(
      new Request(ORIGIN + `/api/gallery/${id}/reviews/${reviewId}`, {
        method: "PATCH",
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify({ resolved: true }),
      }),
    );
  expect((await resolve(reviewer)).status).toBe(403);
  const resolved = await resolve(await ownerAccountOf(auth.source));
  expect(resolved.status, await resolved.clone().text()).toBe(200);
  expect(
    (await (await overseas.call(`/api/gallery/${id}/reviews`)).json()).items,
  ).toMatchObject([{ id: reviewId, resolved: true }]);
});

it("shares foreground time between the publication and its private binding", async () => {
  const { cn, overseas, cnCookie, beforeNextCatchup } = await pair({
    projects: true,
  });
  const draft = (await (await cn.route(saveRequest(cnCookie, "Bound"))).json())
    .project;
  const key = "cn_" + crypto.randomUUID(),
    body = {
      name: "Bound",
      description: "",
      projectText: wiredProjectText(),
      cloudProjectId: draft.id,
      expectedGalleryEntryId: null,
    };
  const send = () =>
    overseas.call("/api/gallery/submissions/commit", "POST", key, body);
  const local = await cn.call(
    "/api/gallery/submissions/commit",
    "POST",
    key,
    body,
  );
  expect(local.status).toBe(201);
  const transport = globalThis.fetch;
  let pulling = false;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    beforeNextCatchup(async () => {
      vi.advanceTimersByTime(19000);
    });
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/api/project-sync/pull")) {
          pulling = true;
          return new Promise<Response>(() => {});
        }
        return transport(input, init);
      },
    );
    const result = send();
    await vi.waitFor(() => expect(pulling).toBe(true), { timeout: 4000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await (await result).json()).toEqual({
      error: "action-propagation-pending",
    });
  } finally {
    vi.useRealTimers();
  }
});

it("reconciles a first publication from the opposite entrance after a lost reply", async () => {
  const { cn, overseas, cnCookie, loseNextReply } = await pair({
    projects: true,
  });
  const saved = await cn.route(
    saveRequest(cnCookie, "Unpublished private draft"),
  );
  expect(saved.status).toBe(201);
  const draft = (await saved.json()).project;
  const body = {
    name: "Retry publication",
    description: "Synthetic",
    projectText: wiredProjectText(),
    cloudProjectId: draft.id,
    expectedGalleryEntryId: null,
  };
  const key = "cn_11111111-1111-4111-8111-111111111111";
  loseNextReply();
  expect(
    (await overseas.call("/api/gallery/submissions", "POST", key, body)).status,
  ).toBe(503);
  cn.restart();
  const retry = await cn.call("/api/gallery/submissions", "POST", key, body);
  expect(retry.status, await retry.clone().text()).toBe(201);
  const result = await retry.json();
  // A restarted Project journal waits for the normal authenticated peer
  // reconciliation before it participates in foreign publication catch-up.
  Object.assign(cn.env, { PROJECT_SYNC_ADMIN_TOKEN: "synthetic-sync-admin" });
  const sync = await cn.route(
    new Request(ORIGIN + "/api/project-sync/run", {
      method: "POST",
      headers: { authorization: "Bearer synthetic-sync-admin" },
    }),
  );
  expect(await sync.json()).toMatchObject({ status: "sent" });
  const across = await overseas.call(
    "/api/gallery/submissions",
    "POST",
    key,
    body,
  );
  expect(across.status, await across.clone().text()).toBe(201);
  expect(await across.json()).toEqual(result);
  expect(
    (await (await overseas.call(`/api/projects/${draft.id}`)).json()).project
      .galleryEntryId,
  ).toBe(result.id);
  expect(
    (
      await cn.call("/api/gallery/submissions", "POST", key, {
        ...body,
        name: "Changed",
      })
    ).status,
  ).toBe(409);
  const next = await cn.call(
    "/api/gallery/submissions",
    "POST",
    "cn_22222222-2222-4222-8222-222222222222",
    { ...body, expectedGalleryEntryId: result.id },
  );
  expect(next.status).toBe(201);
  expect((await next.json()).id).not.toBe(result.id);
});

it.each(["/reviews", "/reviews/commit"])(
  "records one review for a retry across entrances through %s",
  async (reviewPath) => {
    const { cn, overseas, publish, auth, loseNextReply } = await pair();
    const id = await publish(cn);
    const revision = (await (await cn.call(`/api/gallery/${id}`)).json()).entry
      .previewRevision;
    const cookie = await signIn(
      auth.source.authDurable,
      "review-retry@example.test",
    );
    const cnCookie = await auth.connect(cookie);
    const body = {
      revision,
      kind: "issue",
      note: "One judgment",
      anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
    };
    const key = "overseas_33333333-3333-4333-8333-333333333333";
    const post = (site: typeof cn, intent: string, input = body) =>
      site.route(
        new Request(ORIGIN + `/api/gallery/${id}` + reviewPath, {
          method: "POST",
          headers: {
            cookie: site === cn ? cnCookie : cookie,
            origin: ORIGIN,
            "idempotency-key": intent,
          },
          body: JSON.stringify(input),
        }),
      );
    const transport = fetch;
    let timeOut = true;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        timeOut &&
        new URL(request.url).pathname === "/api/resource-actions/submission"
      ) {
        timeOut = false;
        throw new DOMException(
          "Connection timed out before writing",
          "TimeoutError",
        );
      }
      return transport(request);
    });
    const timedOut = await post(cn, key);
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toEqual({ error: "action-unconfirmed" });
    expect(
      (await (await overseas.call(`/api/gallery/${id}/reviews`)).json()).items,
    ).toEqual([]);

    loseNextReply();
    expect((await post(cn, key)).status).toBe(503);
    const saved = (
      await (await overseas.call(`/api/gallery/${id}/reviews`)).json()
    ).items;
    expect(saved).toMatchObject([
      {
        kind: "issue",
        revision,
        note: body.note,
        anchor: body.anchor,
        flags: [],
      },
    ]);
    overseas.restart();
    const retry = await post(overseas, key);
    expect(retry.status, await retry.clone().text()).toBe(200);
    const result = await retry.json();
    expect(result.review.id).toBe(saved[0].id);
    const across = await post(cn, key);
    expect(across.status, await across.clone().text()).toBe(200);
    expect(await across.json()).toEqual(result);
    expect(
      (await post(cn, key, { ...body, note: "Changed input" })).status,
    ).toBe(409);
    expect(
      (await (await cn.call(`/api/gallery/${id}/reviews`)).json()).items,
    ).toHaveLength(1);
    expect(
      (await post(overseas, "overseas_44444444-4444-4444-8444-444444444444"))
        .status,
    ).toBe(200);
    expect(
      (await (await overseas.call(`/api/gallery/${id}/reviews`)).json()).items,
    ).toHaveLength(2);
  },
);

it.each(["replica", "origin"])(
  "rejects an old draft at the %s writer",
  async (destination) => {
    const { cn, overseas, publish, auth } = await pair();
    const entry = `/api/gallery/${await publish(cn)}`;
    const reviews = entry + "/reviews";
    const reviewer = await signIn(
      auth.source.authDurable,
      "lagging-draft@example.test",
    );
    const read = (site: typeof cn) => site.route(new Request(ORIGIN + reviews));
    const { revision } = await (await read(overseas)).json();
    const writer = destination === "replica" ? overseas : cn;
    const writerCookie =
      destination === "replica" ? reviewer : await auth.connect(reviewer);
    const prepared = await writer.route(
      new Request(ORIGIN + reviews + "/intent", {
        method: "POST",
        headers: { cookie: writerCookie, origin: ORIGIN },
      }),
    );
    expect(prepared.status).toBe(200);
    const { key } = await prepared.json();
    const update = await cn.call(entry, "PUT", "publish-new-revision", {
      name: "New revision",
      projectText: wiredProjectText("New revision", 240),
    });
    expect(update.status, await update.clone().text()).toBe(200);
    const { previewRevision: newer } = await update.json();
    expect(newer).not.toBe(revision);
    expect(await (await read(overseas)).json()).toMatchObject({
      revision,
      items: [],
    });

    const post = await overseas.route(
      new Request(ORIGIN + reviews + "/commit", {
        method: "POST",
        headers: { cookie: reviewer, origin: ORIGIN, "idempotency-key": key },
        body: JSON.stringify({
          revision,
          kind: "issue",
          note: "This wire ends under the symbol.",
          anchor: {
            kind: "box",
            side: "redraw",
            x: 0.2,
            y: 0.3,
            w: 0.1,
            h: 0.1,
          },
        }),
      }),
    );
    expect(post.status, await post.clone().text()).toBe(409);
    expect(await post.json()).toEqual({
      error: "stale",
      previewRevision: newer,
    });
    for (const site of [cn, overseas])
      expect(await (await read(site)).json()).toMatchObject({
        revision: newer,
        items: [],
      });
  },
);

it("returns the existing pass when the same reviewer passes through the other writer", async () => {
  const { cn, overseas, publish, auth } = await pair();
  const entry = `/api/gallery/${await publish(cn)}`;
  const { revision } = await (await cn.call(entry + "/reviews")).json();
  const overseasReviewer = await signIn(
    auth.source.authDurable,
    "pass-once@example.test",
  );
  const cnReviewer = await auth.connect(overseasReviewer);
  const post = (site: typeof cn, cookie: string, key: string) =>
    site.route(
      new Request(ORIGIN + entry + "/reviews/commit", {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "idempotency-key": key },
        body: JSON.stringify({ revision, kind: "pass", note: "" }),
      }),
    );
  const initial = await post(
    cn,
    cnReviewer,
    "overseas_a2222222-2222-4222-8222-222222222222",
  );
  expect(initial.status).toBe(200);
  const { review } = await initial.json();
  const repeated = await post(
    overseas,
    overseasReviewer,
    "cn_b3333333-3333-4333-8333-333333333333",
  );
  expect(repeated.status, await repeated.clone().text()).toBe(200);
  expect(await repeated.json()).toMatchObject({
    review: { id: review.id, revision, kind: "pass" },
  });
  for (const site of [cn, overseas]) {
    const fresh = await (await site.call(entry + "/reviews")).json();
    expect(fresh.items).toMatchObject([
      { id: review.id, revision, kind: "pass" },
    ]);
  }
});

it("keeps a receipt available when a foreign drawing's revision check fails", async () => {
  const { cn, overseas, auth } = await pair();
  const published = await cn.call(
    "/api/gallery/submissions/commit",
    "POST",
    "cn_11111111-1111-4111-8111-111111111111",
    { name: "Unreplicated drawing", projectText: wiredProjectText() },
  );
  expect(published.status, await published.clone().text()).toBe(201);
  const { id, previewRevision: revision } = await published.json();
  const entry = `/api/gallery/${id}`;
  expect((await overseas.call(entry)).status).toBe(404);
  const reviewer = await signIn(
    auth.source.authDurable,
    "foreign-drawing@example.test",
  );
  const regionalReviewer = await auth.connect(reviewer);
  const transport = fetch;
  let publicationChecks = 0;
  let corruptPublicationCheck = true;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      url.pathname === "/api/resource-sync/gallery/status" &&
      url.searchParams.get("id") === id
    ) {
      publicationChecks++;
      if (corruptPublicationCheck)
        return Promise.resolve(new Response('{"epoch":'));
    }
    return transport(request);
  });
  const post = (site = overseas, cookie = reviewer, expected?: string) =>
    site.route(
      new Request(ORIGIN + entry + "/reviews/commit", {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "idempotency-key": "overseas_11111111-1111-4111-8111-111111111111",
          ...(expected ? { "x-canvas-reviewer": expected } : {}),
        },
        body: JSON.stringify({
          revision,
          kind: "comment",
          note: "Check the output.",
        }),
      }),
    );
  const refused = await post(overseas, reviewer, "different-account");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "account-changed" });
  expect(publicationChecks).toBe(0);

  const pending = await post();
  expect(pending.status, await pending.clone().text()).toBe(503);
  expect(await pending.json()).toEqual({ error: "review-version-unconfirmed" });

  corruptPublicationCheck = false;
  const committed = await post();
  expect(committed.status, await committed.clone().text()).toBe(200);
  const receipt = await committed.json();
  corruptPublicationCheck = true;
  const previousChecks = publicationChecks;
  const retry = await post(cn, regionalReviewer);
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect(await retry.json()).toEqual(receipt);
  expect(publicationChecks).toBe(previousChecks);
  const fresh = await (await overseas.call(entry + "/reviews")).json();
  expect(fresh.items).toMatchObject([
    { id: receipt.review.id, note: "Check the output." },
  ]);
});

it.each(["store", "peer"])(
  "declines regional review writes when an earlier %s lacks the checked route",
  async (older) => {
    const { cn, overseas, publish, auth } = await pair();
    const id = await publish(overseas);
    const reviews = `/api/gallery/${id}/reviews`;
    const { revision } = await (await cn.call(reviews)).json();
    const reviewer = await signIn(
      auth.source.authDurable,
      "rolling-review@example.test",
    );
    const cookie = await auth.connect(reviewer);
    const store = cn.env.GALLERY;
    const transport = fetch;
    if (older === "store") {
      cn.env.GALLERY = {
        getByName(name) {
          const target = store.getByName(name);
          return {
            fetch(input, init) {
              const operation = new URL(input).pathname;
              if (operation === "/review-submit-with-drawing-check")
                return Promise.resolve(
                  Response.json({ error: "not-found" }, { status: 404 }),
                );
              if (operation === "/review-submit") {
                const previous = JSON.parse(String(init?.body));
                delete previous.reviewDrawingReady;
                return target.fetch(input, {
                  ...init,
                  body: JSON.stringify(previous),
                });
              }
              return target.fetch(input, init);
            },
          };
        },
      };
    } else {
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          if (
            new URL(request.url).pathname ===
              "/api/resource-actions/submission" &&
            !(await request.clone().json()).path
          )
            return Response.json({ error: "invalid-command" }, { status: 400 });
          return transport(request);
        },
      );
    }
    const key =
      older === "store"
        ? "cn_a5555555-5555-4555-8555-555555555555"
        : "overseas_a6666666-6666-4666-8666-666666666666";
    const refused = await cn.route(
      new Request(ORIGIN + reviews + "/commit", {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "idempotency-key": key },
        body: JSON.stringify({
          revision,
          kind: "issue",
          note: "A rolling release.",
        }),
      }),
    );
    expect(refused.status, await refused.clone().text()).toBe(503);
    expect(await refused.json()).toEqual({ error: "gallery-upgrading" });
    for (const site of [cn, overseas])
      expect((await (await site.call(reviews)).json()).items).toEqual([]);
  },
);

it("rejects a delegated review whose grant changes account before authorization", async () => {
  const { cn, overseas, auth, publish } = await pair();
  const id = await publish(cn);
  const reviews = `/api/gallery/${id}/reviews`;
  const { revision } = await (await cn.call(reviews)).json();
  const first = await auth.connect(
    await signIn(auth.source.authDurable, "first-reviewer@example.test"),
  );
  const switched = await auth.connect(
    await signIn(auth.source.authDurable, "switched-reviewer@example.test"),
  );
  const authBinding = cn.env.AUTH!;
  cn.env.AUTH = {
    getByName(name) {
      const sessionStore = authBinding.getByName(name);
      return {
        fetch(input, init) {
          if (
            new URL(input instanceof Request ? input.url : input).pathname ===
            "/internal/resource-action-authorize"
          ) {
            const headers = new Headers(init?.headers);
            headers.set("cookie", switched);
            return sessionStore.fetch(input, { ...init, headers });
          }
          return sessionStore.fetch(input, init);
        },
      };
    },
  };
  const refused = await cn.route(
    new Request(ORIGIN + reviews + "/commit", {
      method: "POST",
      headers: {
        cookie: first,
        origin: ORIGIN,
        "idempotency-key": "overseas_a7777777-7777-4777-8777-777777777777",
      },
      body: JSON.stringify({
        revision,
        kind: "comment",
        note: "From the first reviewer.",
      }),
    }),
  );
  expect(refused.status, await refused.clone().text()).toBe(409);
  expect(await refused.json()).toEqual({ error: "account-changed" });
  expect((await (await overseas.call(reviews)).json()).items).toEqual([]);
});

it("keeps a bare retry key on one writer and refuses an unsigned peer submission", async () => {
  const { cn, overseas } = await pair();
  const body = {
    name: "Legacy key",
    description: "Synthetic",
    projectText: wiredProjectText(),
  };
  const first = await cn.call(
    "/api/gallery/submissions",
    "POST",
    "old-client-key",
    body,
  );
  expect(first.status, await first.clone().text()).toBe(201);
  const second = await overseas.call(
    "/api/gallery/submissions",
    "POST",
    "old-client-key",
    body,
  );
  expect(second.status, await second.clone().text()).toBe(201);
  expect(await second.json()).toEqual(await first.json());
  const forged = await cn.route(
    new Request(ORIGIN + "/api/resource-actions/submission", {
      method: "POST",
      headers: { "x-arena-account": "owner", authorization: "Bearer cn-sync" },
      body: JSON.stringify({
        path: "/api/gallery/submissions",
        body,
        commandId: "cn_66666666-6666-4666-8666-666666666666",
        target: "cn",
        user: { id: "owner", isOwner: true },
      }),
    }),
  );
  expect(forged.status).toBe(401);
});

it("publishes community submissions by the Owner's token across regions without same-origin", async () => {
  const { auth, cn, overseas } = await pair();
  const owner = await ownerAccountOf(auth.source);
  const { token } = (await (
    await auth.source.authDurable.fetch(
      new Request(ORIGIN + "/api/auth/owner-tokens", {
        method: "POST",
        headers: { origin: ORIGIN, cookie: owner },
        body: JSON.stringify({ label: "Regional batch publish" }),
      }),
    )
  ).json()) as { token: string };

  // Local writer (cn -> cn) and forwarded peer writer (cn -> overseas)
  for (const [label, key, peerCheck] of [
    ["Token local", "cn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", false],
    ["Token peer", "overseas_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", true],
  ] as const) {
    const res = await cn.route(
      new Request(ORIGIN + "/api/gallery/submissions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({
          name: label,
          description: "Published via owner token",
          tags: ["amplifier"],
          projectText: wiredProjectText(),
        }),
      }),
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const created = (await res.json()) as { id: string; status: string };
    expect(created.status).toBe("public");
    expect((await cn.call(`/api/gallery/${created.id}`)).status).toBe(200);
    if (peerCheck) {
      expect((await overseas.call(`/api/gallery/${created.id}`)).status).toBe(
        200,
      );
    }
  }

  // Reviews remain session-only: Owner token is rejected.
  const reviewRes = await cn.route(
    new Request(ORIGIN + "/api/gallery/some-entry/reviews", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ verdict: "ok" }),
    }),
  );
  expect(reviewRes.status).toBe(401);
});

it("confirms an AnalogGenie comment on the replica and replays just one receipt", async () => {
  const { cn, overseas, auth } = await pair();
  const path = "/api/gallery/ag-219/reviews";
  const imported = await overseas.route(
    new Request(ORIGIN + "/api/gallery/sources/analoggenie/entries", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: await ownerAccountOf(auth.source),
        "idempotency-key": "import-review",
      },
      body: JSON.stringify({
        entries: [
          { id: "ag-219", name: "Amplifier", projectText: wiredProjectText() },
        ],
      }),
    }),
  );
  expect((await imported.json()).results[0].ok).toBe(true);
  const { revision } = await (await overseas.call(path)).json();
  const { key } = await (await cn.call(path + "/intent", "POST")).json();
  const post = () =>
    cn.call(path + "/commit", "POST", key, {
      kind: "comment",
      revision,
      note: "test",
      anchor: null,
    });
  const first = await post();
  expect(first.ok, await first.clone().text()).toBe(true);
  const receipt = await first.json();
  expect(receipt.review).toMatchObject({ entryId: "ag-219", note: "test" });
  expect(await (await post()).json()).toEqual(receipt);
  expect((await (await cn.call(path)).json()).items).toHaveLength(1);
});

it("reconciles a confirmed retry after the original dedication expires", async () => {
  const { overseas, cn, auth, cookie } = await pair();
  const { user } = await (
    await auth.source.authDurable.fetch(
      new Request(ORIGIN + "/api/auth/me", { headers: { cookie } }),
    )
  ).json();
  const key = "overseas_" + crypto.randomUUID();
  const body = {
    name: "Confirmed",
    description: "d",
    projectText: wiredProjectText(),
  };
  const post = (time: number, site = overseas) =>
    site.call("/api/gallery/submissions/commit", "POST", key, {
      ...body,
      dedication: dedicationFor(body, user.id, "new", time),
    });
  const start = Date.now();
  const original = await post(start);
  expect(original.status).toBe(201);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 310000);
  try {
    const retry = await post(start + 310000, cn);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(await original.json());
    expect((await (await overseas.call("/api/gallery")).json()).total).toBe(1);
  } finally {
    clock.mockRestore();
  }
});
