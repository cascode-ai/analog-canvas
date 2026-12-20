import { expect, it, vi } from "vitest";
import { VIEWS_SINCE } from "../apps/editor/src/gallery-views";
import { AuthDO, type AuthEnv } from "./auth";
import { accounts } from "./regional-auth.test-support";
import {
  makerOf,
  sqliteState,
  signIn,
  adminOf,
  ORIGIN,
  seatOf,
  ownerAccountOf,
  environment,
  wiredProjectText,
  route,
  submitOne,
  submissionRequest,
  projectText,
} from "./gallery.test-support";

const path = "/api/auth/portfolio";
function edit(cookie: string, fields: object) {
  return new Request(ORIGIN + path, {
    method: "POST",
    headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
    body: JSON.stringify(fields),
  });
}

it("serializes both regions' handle claims and protects former and reserved names", async () => {
  const h = accounts();
  const a = await makerOf(h.source),
    b = await adminOf(h.source);
  const regional = await h.connect(b);
  const update = (cookie: string, username: string, extra = {}) =>
    h.source.authDurable.fetch(edit(cookie, { username, ...extra }));
  for (const bad of [
    "Admin",
    "Official",
    "analogcanvas",
    "ai-designer-1",
    "a.b",
    "李雷",
    "ab",
    "a".repeat(31),
  ])
    expect((await update(a, bad)).status, bad).toBe(400);
  expect((await update("", "allowed")).status).toBe(401);
  const pair = await Promise.all([
    update(a, "Design_1"),
    h.call(path, regional, "POST", { username: "design_1" }),
  ]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const [winner, other] = pair[0]!.ok ? [a, b] : [b, a];
  expect(await (await update(winner, "New-name")).json()).toMatchObject({
    username: "new-name",
  });
  expect((await update(other, "DESIGN_1")).status).toBe(409);
  expect((await update(other, "unique", { userId: "other" })).status).toBe(400);
  for (const fields of [
    { website: "javascript:alert(1)" },
    { github: "https://github.com.evil.test/a" },
    { bio: "bad\x00text" },
    { affiliation: "a".repeat(200) },
  ])
    expect((await update(other, "unique", fields)).status).toBe(400);
});
it("counts Insights views over inclusive UTC days from the day counting began", async () => {
  const DAY = 86400000;
  const at = (n: number) => Date.parse(VIEWS_SINCE + "T12:00:00Z") + n * DAY;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(40));
  try {
    const env = environment(),
      cookie = await makerOf(env);
    const id = await submitOne(env, "Earlier", { cookie });
    // A second circuit that never gets views: counted in `quiet` only.
    await submitOne(env, "New", { cookie });
    const read = async (key: string) =>
      (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
    const card = (await read("bylines?ids=" + id)).cards[0];
    // A card's views travel with the wall's list, not with its byline.
    expect(card).not.toHaveProperty("opens");
    const path = "portfolio/" + card.username + "?insights=";
    expect(await read(path + 30)).toMatchObject({
      since: VIEWS_SINCE,
      daily: [],
      views: 0,
      // Circuits without views in the period are counted, not listed.
      entries: [],
      quiet: 2,
      reused: false,
    });
    const day = (n: number) =>
      new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    for (const [ago, count] of [
      [-1, 99],
      [0, 2],
      [29, 5],
      [30, 10],
      [41, 500],
      [90, 99],
    ] as const)
      env.gallerySql.exec(
        "INSERT INTO gallery_entry_opens VALUES(?,?,?)",
        id,
        day(ago),
        count,
      );
    expect(await read(path + 30)).toMatchObject({
      start: day(29),
      end: day(0),
      views: 7,
      daily: [
        { day: day(29), views: 5 },
        { day: day(0), views: 2 },
      ],
      entries: [{ id, views: 7, likes: 0, reuses: 0 }],
      quiet: 1,
    });
    expect(await read(path + 7)).toMatchObject({ views: 2 });
    // Ninety days reach past the first counted day; older rows stay out.
    expect(await read(path + 90)).toMatchObject({
      start: VIEWS_SINCE,
      views: 17,
    });
    expect(await read(path + 365)).toMatchObject({ error: "invalid-period" });
    vi.setSystemTime(at(-1));
    expect(await read(path + 7)).toMatchObject({
      start: VIEWS_SINCE,
      end: day(0),
      daily: [],
      views: 0,
    });
    vi.setSystemTime(at(40));
    await route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id + "/recycle", {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
      }),
    );
    expect(await read(path + 30)).toMatchObject({
      daily: [],
      views: 0,
      entries: [],
      quiet: 1,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("credits each direct pair once, across placements and kinds, without exposing withdrawn sources", async () => {
  const h = accounts(),
    env = h.source;
  const a = await makerOf(env),
    b = await adminOf(env);
  const read = async (key: string) =>
    (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
  const A = await submitOne(env, "Alpha", { cookie: a });
  const D = await submitOne(env, "Delta", { cookie: a });
  async function publish(cookie: string, name: string, links: string[]) {
    const receipts = [];
    for (const link of links) {
      const [id, kind] = link.split(":");
      const { revisionId } = (await read(id!)).entry;
      const response = await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "/copy", {
          method: "POST",
          headers: { origin: ORIGIN, cookie },
          body: JSON.stringify({ revisionId, kind }),
        }),
      );
      receipts.push((await response.json()).receipt);
    }
    const response = await route(
      env,
      submissionRequest(
        { name, sourceReceipts: receipts, projectText: projectText(name) },
        { cookie },
      ),
    );
    expect(response.status).toBe(201);
    return (await response.json()).id;
  }
  const B = await publish(b, "Beta", [
    A + ":branch",
    A + ":cell",
    A + ":cell",
    D + ":cell",
  ]);
  await publish(a, "Gamma", [B + ":branch"]);
  const write = async (id: string, cookie: string, data: object) =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id, {
        method: "PUT",
        headers: { origin: ORIGIN, cookie },
        body: JSON.stringify(data),
      }),
    );
  expect(
    (await write(A, a, { name: "Alpha v2", projectText: wiredProjectText() }))
      .ok,
  ).toBe(true);
  const revisionId = (await read(A)).entry.revisionId;
  const { receipt } = await (
    await route(
      env,
      new Request(ORIGIN + "/api/gallery/" + A + "/copy", {
        method: "POST",
        headers: { origin: ORIGIN, cookie: b },
        body: JSON.stringify({ revisionId, kind: "cell" }),
      }),
    )
  ).json();
  expect(
    (
      await write(B, b, {
        name: "Beta",
        projectText: wiredProjectText(),
        sourceReceipts: [receipt],
      })
    ).ok,
  ).toBe(true);
  await publish(a, "My variant", [A + ":branch"]);
  const wall = await read("?tier=all");
  expect(wall.entries.find((e: { id: string }) => e.id === A).reuseCount).toBe(
    2,
  );
  const tree = await read(A + "/tree");
  expect(tree.downstream).toHaveLength(2);
  expect(tree.downstream.find((e: { id: string }) => e.id === B)).toMatchObject(
    {
      name: "Beta",
      kinds: ["branch", "cell"],
      revisions: expect.arrayContaining([
        expect.objectContaining({ id: revisionId }),
      ]),
    },
  );
  expect((await read(B + "/tree")).upstream).toHaveLength(2);
  const handle = tree.current.username;
  expect(handle).toMatch(/^maker-[a-z0-9]+$/);
  expect(
    (
      await env.authDurable.fetch(
        edit(a, { username: "Alpha-D", bio: "Designer" }),
      )
    ).ok,
  ).toBe(true);
  const portfolio = await read("portfolio/" + handle);
  expect(portfolio).toMatchObject({ username: "alpha-d", bio: "Designer" });
  expect(portfolio.circuits).toHaveLength(4);
  expect(portfolio.reuses).toHaveLength(2);
  const overview = await read("portfolio/" + handle + "?overview=1");
  expect(overview.counts).toEqual({
    circuits: 4,
    reuses: 2,
    fixes: 0,
    reviews: 0,
  });
  expect(overview.entries).toEqual(portfolio.entries);
  for (const key of ["circuits", "reuses", "fixes", "reviews"])
    expect(overview).not.toHaveProperty(key);
  expect(portfolio.reuses[0]).toMatchObject({
    author: "owner",
    at: expect.any(String),
    id: B,
    sourceName: expect.any(String),
  });
  // No circuit has views, so none is listed; the Reuses column still shows.
  expect(await read("portfolio/" + handle + "?insights=30")).toMatchObject({
    entries: [],
    quiet: 4,
    reused: true,
  });
  expect(
    await read("portfolio/" + handle + "?insights=30&offset=30"),
  ).toMatchObject({ entries: [], reused: true });
  const people = await read("contributors");
  expect(people.total).toBe(2);
  expect(people.rows[0]).toMatchObject({
    rank: 1,
    username: "alpha-d",
    circuits: 4,
    reuses: 2,
    fixes: 0,
    reviews: 0,
  });
  expect(people.rows[1]).toMatchObject({ rank: 2, circuits: 1, reuses: 1 });
  expect(JSON.stringify(people)).not.toMatch(
    /actor|ownerUserId|provider|traffic|opens|email|likes|@example/,
  );
  expect(JSON.stringify(portfolio)).not.toMatch(
    /ownerUserId|@example|receipt|publisher|provider|actor/,
  );
  expect(
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + A + "/recycle", {
          method: "POST",
          headers: { origin: ORIGIN, cookie: a },
        }),
      )
    ).ok,
  ).toBe(true);
  const next = await read(B + "/tree");
  expect(next.unavailable).toBe(true);
  expect(JSON.stringify(next)).not.toContain("Alpha");
  expect((await read("portfolio/ALPHA-D")).reuses).toHaveLength(1);
  expect(await read("contributors?q=%40ALPHA")).toMatchObject({
    total: 1,
    rows: [{ username: "alpha-d", circuits: 3, reuses: 1 }],
  });
  expect(
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + B + "/recycle", {
          method: "POST",
          headers: { origin: ORIGIN, cookie: b },
        }),
      )
    ).ok,
  ).toBe(true);
  expect((await read(D + "/tree")).downstream).toEqual([]);
  expect((await read("portfolio/alpha-d")).reuses).toEqual([]);
  expect(
    (await read("?tier=all")).entries.find((e: { id: string }) => e.id === D)
      .reuseCount,
  ).toBeUndefined();
});
it("ranks visible contributors across pages with handle ties and a separate seat directory", async () => {
  const env = environment(),
    a = await makerOf(env),
    b = await adminOf(env),
    seat = await seatOf(env, 0);
  const id = await submitOne(env, "Community", { cookie: a });
  await submitOne(env, "Seat", { cookie: seat });
  const read = async (query: string) => {
    const response = await route(
      env,
      new Request(ORIGIN + "/api/gallery/contributors?" + query),
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    return response.json();
  };
  await env.authDurable.fetch(edit(a, { username: "zeta" }));
  await env.authDurable.fetch(edit(b, { username: "alpha" }));
  const second = await submitOne(env, "Same count", { cookie: b });
  env.gallerySql.exec(
    "UPDATE gallery_entries SET ai_generated=1 WHERE id=?",
    second,
  );
  for (let i = 0; i < 28; i++) {
    const key = "reviewer" + String(i).padStart(2, "0");
    env.authSql.exec(
      "INSERT INTO users(id,provider,provider_id,display_name,created_at) VALUES(?,'github',?,?,datetime())",
      key,
      key,
      key,
    );
    env.gallerySql.exec(
      "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility) VALUES(?,?,'v1',?,?,'issue',datetime(),'public')",
      key,
      id,
      key,
      key,
    );
  }
  // Searching must not claim unrelated GitHub handles. A user can still
  // claim that name explicitly before the unfiltered directory is opened.
  // A search finds anyone, even without the credit it ranks by.
  expect(await read("q=REVIEWER27")).toMatchObject({
    total: 1,
    rows: [{ username: "reviewer27" }],
    metrics: ["circuits", "reviews"],
    groups: ["people", "ai", "datasets"],
  });
  expect(
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/portfolio/reviewer00"),
      )
    ).status,
  ).toBe(404);
  // No one has reuses or fixes, so neither is a column; every group has
  // someone. Ranking by Circuits lists only the two with circuits.
  expect(await read("limit=1")).toMatchObject({
    total: 2,
    rows: [{ rank: 1, username: "alpha", circuits: 1 }],
    metrics: ["circuits", "reviews"],
    groups: ["people", "ai", "datasets"],
  });
  expect(await read("offset=1&limit=1")).toMatchObject({
    rows: [{ rank: 2, username: "zeta" }],
  });
  // Pagination is a partition of one deterministic eligible set. Repeating
  // a page or crossing its boundary must not duplicate a credited account.
  const pageOne = (await read("sort=reviews&limit=25")).rows as {
    username: string;
  }[];
  const pageTwo = (await read("sort=reviews&offset=25&limit=25")).rows as {
    username: string;
  }[];
  expect(pageOne).toHaveLength(25);
  expect(pageTwo).toHaveLength(3);
  expect(
    new Set([...pageOne, ...pageTwo].map((row) => row.username)).size,
  ).toBe(28);
  expect((await read("sort=reviews&limit=25")).rows).toEqual(pageOne);
  expect((await read("sort=reviews")).rows[0]).toMatchObject({
    rank: 1,
    username: "reviewer00",
    circuits: 0,
    reviews: 1,
  });
  expect(
    (await read("sort=reviews&offset=25")).rows.map(
      (r: { username: string }) => r.username,
    ),
  ).toEqual(["reviewer25", "reviewer26", "reviewer27"]);
  expect((await read("direction=asc")).rows[0].username).toBe("alpha");
  expect((await read("sort=reviews&limit=1234")).rows).toHaveLength(25);
  expect(await read("group=ai")).toMatchObject({
    total: 1,
    rows: [{ circuits: 1 }],
  });
  const actor = (
    await (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?summary=1"),
      )
    ).json()
  ).ownerUserId;
  await env.authDurable.fetch(
    edit(a, { account: actor, username: "zeta", visible: false, version: 1 }),
  );
  expect(await read("q=zeta")).toMatchObject({ total: 0, rows: [] });
  // Hidden zeta leaves alpha alone among those with circuits.
  expect((await read("")).total).toBe(1);
  // Additions can lag until the next ten-minute boundary.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const top = async () => (await read("sort=reviews")).rows[0];
    expect(await top()).toMatchObject({ username: "reviewer00", reviews: 1 });
    env.gallerySql.exec(
      "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility) VALUES('late',?,'v1','reviewer00','reviewer00','pass',datetime(),'public')",
      second,
    );
    expect(await top()).toMatchObject({ reviews: 1 });
    vi.setSystemTime(Date.now() + 600_000);
    expect(await top()).toMatchObject({ username: "reviewer00", reviews: 2 });
    // A withdrawn replica supersedes the active pass in the same round.
    env.gallerySql.exec(
      "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility,inactive) VALUES('replica',?,'v1','reviewer00','reviewer00','pass',datetime(),'public',1)",
      second,
    );
    expect(await top()).toMatchObject({ username: "reviewer00", reviews: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the latest report when more than a page refer to one target", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  const source = await submitOne(env, "Review target", { cookie });
  const older = await submitOne(env, "Another target", { cookie });
  env.authSql.exec(
    "INSERT INTO users(id,provider,provider_id,display_name,created_at) VALUES('critic','github','critic','critic',datetime())",
  );
  for (let i = 0; i < 102; i++) {
    const key = String(i).padStart(3, "0");
    env.gallerySql.exec(
      "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility) VALUES(?,?,'v1','critic','critic','issue',?,'public')",
      key,
      i === 0 ? older : source,
      key,
    );
  }
  await route(env, new Request(ORIGIN + "/api/gallery/contributors?q=critic"));
  const response = await route(
    env,
    new Request(ORIGIN + "/api/gallery/portfolio/critic?records=1"),
  );
  expect((await response.json()).reviews).toMatchObject([
    { id: source, recordId: "101" },
    { id: older, recordId: "000" },
  ]);
});

it("shows a review-only profile and recorded fixes without counting comments, blind rows or repeated reviews", async () => {
  const env = environment();
  const author = await makerOf(env),
    admin = await adminOf(env);
  const id = await submitOne(env, "Current mirror", { cookie: author });
  const url = ORIGIN + "/api/gallery/" + id;
  const headers = { cookie: admin, origin: ORIGIN };
  const revision = (await (await route(env, new Request(url))).json()).entry
    .previewRevision;
  for (const kind of ["issue", "pass", "comment"]) {
    const result = await route(
      env,
      new Request(url + "/reviews", {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind,
          revision,
          note: kind === "pass" ? "" : "Check the load",
        }),
      }),
    );
    expect(result.ok).toBe(true);
  }
  const { username } = await (
    await env.authDurable.fetch(new Request(ORIGIN + path, { headers }))
  ).json();
  const read = async () =>
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/portfolio/" + username),
      )
    ).json();
  expect(await read()).toMatchObject({
    circuits: [],
    reviews: [{ id }],
    fixes: [],
  });
  env.gallerySql.exec(
    "UPDATE entry_reviews SET visibility='blind' WHERE verdict='pass'",
  );
  const issue = (await read()).reviews[0];
  expect(issue).toMatchObject({
    id,
    kind: "issue",
    author: "maker",
    at: expect.any(String),
  });
  const reviewCount = async () =>
    (
      await (
        await route(
          env,
          new Request(ORIGIN + "/api/gallery/contributors?q=" + username),
        )
      ).json()
    ).rows;
  expect(await reviewCount()).toMatchObject([{ reviews: 1 }]);
  const withdraw = await route(
    env,
    new Request(url + "/reviews/" + issue.recordId, {
      method: "PATCH",
      headers: { ...headers, "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ action: "withdraw", revision }),
    }),
  );
  expect(withdraw.status).toBe(200);
  expect((await read()).reviews).toEqual([]);
  expect(await reviewCount()).toEqual([]);
  const fixed = await route(
    env,
    new Request(url, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        name: "Updated",
        projectText: wiredProjectText(),
      }),
    }),
  );
  expect(fixed.status).toBe(200);
  expect((await read()).fixes).toMatchObject([
    { id, author: "maker", at: expect.any(String) },
  ]);
  expect(
    (await (await route(env, new Request(url + "/tree"))).json()).current
      .fixers,
  ).toMatchObject([{ username }]);
  expect(
    (
      await (
        await route(env, new Request(ORIGIN + "/api/gallery/bylines?ids=" + id))
      ).json()
    ).cards[0].fixers,
  ).toMatchObject([{ username }]);
  expect(
    (
      await route(
        env,
        new Request(url + "/recycle", { method: "POST", headers }),
      )
    ).ok,
  ).toBe(true);
  expect(await read()).toMatchObject({ reviews: [], fixes: [] });
});
it("lets only the author pin six owned public cards without changing the wall", async () => {
  const store = environment();
  const env = environment({
    GALLERY: {
      getByName: () => ({
        fetch: (input, init) =>
          store.GALLERY.getByName("gallery").fetch(String(input), init),
      }),
    },
  });
  env.GALLERY = store.GALLERY;
  const cookie = await adminOf(env),
    other = await makerOf(env);
  const ids = [];
  for (let i = 0; i < 7; i++)
    ids.push(await submitOne(env, "Pin " + i, { cookie }));
  const parent = await submitOne(env, "Other author", { cookie: other });
  const delegated = await route(
    env,
    submissionRequest(
      {
        name: "Delegated child",
        parentEntryId: parent,
        projectText: projectText("Child"),
      },
      { cookie },
    ),
  );
  expect(delegated.status).toBe(201);
  const childId = (await delegated.json()).id;
  const pin = (id: string, user = cookie, pinned = true) =>
    env.authDurable.fetch(edit(user, { id, pinned }));
  const bylines = await (
    await route(
      env,
      new Request(
        ORIGIN + "/api/gallery/bylines?ids=" + parent + "," + childId,
      ),
    )
  ).json();
  expect(bylines.cards).toHaveLength(2);
  expect(bylines.cards[0].username).toBeTruthy();
  expect(bylines.cards[0].username).toBe(bylines.cards[1].username);
  expect((await pin(childId)).status).toBe(403);
  expect((await pin(childId, other)).status).toBe(200);
  expect((await pin(ids[0]!, other)).status).toBe(403);
  for (const id of ids.slice(0, 6)) expect((await pin(id)).status).toBe(200);
  expect((await pin(ids[6]!)).status).toBe(409);
  const username = (
    await (
      await env.authDurable.fetch(
        new Request(ORIGIN + path, { headers: { cookie } }),
      )
    ).json()
  ).username;
  const read = async () =>
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/portfolio/" + username),
      )
    ).json();
  expect((await read()).entries.map((item: { id: string }) => item.id)).toEqual(
    ids,
  );
  expect(
    (
      await (
        await route(env, new Request(ORIGIN + "/api/gallery?pinned=1"))
      ).json()
    ).entries,
  ).toEqual([]);
  expect((await pin(ids[0]!, cookie, false)).ok).toBe(true);
  expect((await pin(ids[6]!)).ok).toBe(true);
  await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + ids[1] + "/recycle", {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
    }),
  );
  expect((await read()).pins).toEqual(ids.slice(2));
  expect((await pin(ids[0]!)).ok).toBe(true);
});

it("keeps the creator and historical contributor separate from the new AI seat", async () => {
  const env = environment();
  const first = await seatOf(env, 2),
    second = await seatOf(env, 0);
  const read = async (key: string) =>
    (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
  const handle = async (cookie: string) =>
    (
      await (
        await env.authDurable.fetch(
          new Request(ORIGIN + path, { headers: { cookie } }),
        )
      ).json()
    ).username;
  const id = await submitOne(env, "Original seat", { cookie: first });
  const original = await read(id);
  const updated = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id, {
      method: "PUT",
      headers: { cookie: second, origin: ORIGIN },
      body: JSON.stringify({
        name: "Transfer",
        projectText: wiredProjectText(),
        takeOver: true,
      }),
    }),
  );
  expect(updated.ok).toBe(true);
  const one = await handle(first),
    two = await handle(second);
  expect(one).not.toBe(two);
  expect((await read("portfolio/" + one)).circuits).toEqual([id]);
  expect(await read("contributors?group=ai")).toMatchObject({
    rows: [{ username: one, circuits: 1 }],
  });
  // No seat has reuses, so ranking by them lists no one.
  expect(await read("contributors?group=ai&sort=reuses")).toMatchObject({
    total: 0,
    rows: [],
  });
  expect((await read("bylines?ids=" + id)).cards[0]).not.toHaveProperty(
    "opens",
  );
  expect((await read("portfolio/" + two)).circuits).toEqual([]);
  expect((await read(id)).entry).toMatchObject({
    aiGenerated: true,
    rights: { originalAuthor: original.entry.author },
  });
  expect((await read("bylines?ids=" + id)).cards[0]).toMatchObject({
    author: original.entry.author,
    username: one,
  });
  // A prior email seat could have transferred a drawing before creation grants.
  env.gallerySql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL,submitter_provider='email' WHERE id=?",
    id,
  );
  expect((await read("bylines?ids=" + id)).cards[0].username).toBeUndefined();
  expect((await read("portfolio/" + two)).circuits).toEqual([]);
  expect((await read("contributors?group=ai")).total).toBe(0);
});

it("keeps same-name and non-Latin authors, legacy text and dataset fixes distinct", async () => {
  const h = accounts(),
    env = h.source;
  const a = await makerOf(env),
    b = await adminOf(env);
  for (const cookie of [a, b]) {
    const result = await env.authDurable.fetch(
      new Request(ORIGIN + "/api/auth/profile", {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify({ displayName: "李雷" }),
      }),
    );
    expect(result.ok).toBe(true);
  }
  const left = await submitOne(env, "One", { cookie: a }),
    right = await submitOne(env, "Two", { cookie: b });
  const read = async (key: string) =>
    (
      await route(h.resources, new Request(ORIGIN + "/api/gallery/" + key))
    ).json();
  const username = async (id: string) =>
    (await read("bylines?ids=" + id)).cards[0].username;
  const one = await username(left),
    two = await username(right);
  expect(one).not.toBe(two);
  expect((await read("portfolio/" + one)).circuits).toEqual([left]);
  expect((await read("portfolio/" + two)).circuits).toEqual([right]);
  env.gallerySql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL,owner_user_id=NULL,submitter_provider=NULL WHERE id=?",
    left,
  );
  expect(await username(left)).toBeUndefined();
  expect((await read(left)).entry.author).toBe("李雷");
  env.gallerySql.exec(
    "UPDATE gallery_entries SET open_circuit=json_set(open_circuit,'$.drawing',NULL) WHERE id=?",
    right,
  );
  expect((await read(right + "/tree")).current.revisionId).toBeNull();
  const owner = await ownerAccountOf(env);
  const write = (key: string, cookie: string, method: string, body: object) =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/" + key, {
        method,
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (
      await write("sources/analoggenie/entries", owner, "POST", {
        entries: [
          {
            id: "ag-308",
            name: "AnalogGenie #308",
            description: "Dataset",
            tags: [],
            projectText: projectText(),
          },
        ],
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await write("ag-308", b, "PUT", {
        name: "Fix",
        projectText: wiredProjectText(),
      })
    ).ok,
  ).toBe(true);
  const dataset = (await read("bylines?ids=ag-308")).cards[0];
  expect(dataset.username).toBeUndefined();
  expect(dataset).not.toHaveProperty("opens");
  expect(dataset.fixers).toMatchObject([{ username: two }]);
  expect(
    await read("contributors?q=" + encodeURIComponent("李雷") + "&sort=fixes"),
  ).toMatchObject({ total: 1, rows: [{ username: two, fixes: 1 }] });
  expect(await read("contributors?group=datasets&q=AnalogGenie")).toMatchObject(
    {
      rows: [
        {
          key: "analoggenie",
          name: "AnalogGenie",
          license: expect.any(String),
          circuits: 1,
        },
      ],
    },
  );
  expect((await read("portfolio/" + two)).fixes).toMatchObject([
    { id: "ag-308" },
  ]);
});

it("opens an existing account store twice, retaining aliases and retiring names after deletion", async () => {
  const state = sqliteState();
  const config = { RESEND_API_KEY: "fixture" } as AuthEnv;
  const old = new AuthDO(state, config);
  const cookie = await signIn(old, "private-name".repeat(4) + "@example.com");
  // Pre-portfolio backup fixture. Only the original account and session remain.
  for (const ddl of [
    "DROP TRIGGER forget_portfolio",
    "DROP TABLE portfolios",
    "DROP TABLE portfolio_names",
  ])
    state.storage.sql.exec(ddl);
  const migrated = new AuthDO(state, config);
  const get = async (store: AuthDO) =>
    (
      await store.fetch(new Request(ORIGIN + path, { headers: { cookie } }))
    ).json();
  const first = await get(migrated);
  expect(first.username).toMatch(/^maker-/);
  expect(
    (
      await migrated.fetch(
        edit(cookie, { username: "trial", website: "https://example.org" }),
      )
    ).ok,
  ).toBe(true);
  // A profile from before the retired traffic setting keeps its alias,
  // details and version through the upgrade.
  state.storage.sql.exec("ALTER TABLE portfolios DROP COLUMN traffic");
  const again = new AuthDO(state, config);
  expect(await get(again)).toEqual({
    visible: true,
    firstShare: true,
    version: 1,
    username: "trial",
    website: "https://example.org",
  });
  const env = environment();
  env.AUTH = {
    getByName: () => ({
      fetch: (input, init) => again.fetch(new Request(input, init)),
    }),
  };
  const alias = () =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/portfolio/" + first.username),
    );
  expect(await (await alias()).json()).toMatchObject({
    username: "trial",
    displayName: "Contributor",
  });
  expect(
    (
      await again.fetch(
        new Request(ORIGIN + "/api/auth/account/delete", {
          method: "POST",
          headers: {
            cookie,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirm: "delete-account" }),
        }),
      )
    ).status,
  ).toBe(200);
  expect((await alias()).status).toBe(404);
  const next = await signIn(again, "another@example.com");
  expect((await again.fetch(edit(next, { username: "trial" }))).status).toBe(
    409,
  );
});
