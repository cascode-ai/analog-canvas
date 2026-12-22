// The selection board (docs/specs/selection-boards.md): read by anyone, made by
// its first change, changed by signed-in accounts with every change recorded.

import { createEmptyProject } from "@icm/model";
import {
  CURRENT_PROJECT_FILE_VERSION,
  serializeProject,
} from "@icm/project-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AuthEnv } from "./auth";
import { entryIdOf, routeBoardsRequest } from "./boards";
import {
  environment,
  ORIGIN,
  projectText,
  signIn,
  sqliteState,
  type Harness,
} from "./gallery.test-support";
import workerEntry, { AuthDO as DeployedAuthDO } from "./index";

afterEach(() => vi.unstubAllGlobals());

/** A one-Cell drawing of the given parts, none of them wired. */
function partsProjectText(name: string, symbols: string[]): string {
  const project = createEmptyProject("parts", name);
  project.documents[0]!.instances = symbols.map((symbolId, index) => ({
    id: `P${index}`,
    symbolId,
    placement: {
      position: { x: index * 100, y: 0 },
      rotation: 0,
      mirror: "none",
    },
    reference: `P${index}`,
    netlist: { parameters: {} },
  }));
  return serializeProject(project);
}

function seed(
  env: Harness,
  id: string,
  name: string,
  status = "public",
  extra: { project?: string; tags?: string; sql?: Harness["gallerySql"] } = {},
) {
  (extra.sql ?? env.gallerySql).exec(
    `INSERT INTO gallery_entries
       (id, name, author, description, created_at, schema_version, status,
        project_text, svg_text, preview_revision, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    `${name} author`,
    "",
    "2026-10-01T00:00:00.000Z",
    CURRENT_PROJECT_FILE_VERSION,
    status,
    extra.project ?? projectText(name),
    `<svg viewBox="0 0 10 10"><title>${name}</title></svg>`,
    `rev-${id}`,
    extra.tags ?? "",
  );
}

/** The store of a reference dataset (config/gallery-sources.json), opened. */
async function datasetSql(env: Harness, key: string) {
  const name = `source:${key}`;
  await env.GALLERY.getByName(name).fetch("https://gallery/public-count", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  return env.galleryStoreStates.get(name)!.storage.sql;
}

async function call(
  env: Harness,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string | null;
  } = {},
) {
  const headers = new Headers({ "content-type": "application/json" });
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.origin !== null) headers.set("Origin", init.origin ?? ORIGIN);
  const response = await routeBoardsRequest(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? null : JSON.stringify(init.body),
    }),
    env,
  );
  if (!response) throw new Error(`no board route for ${path}`);
  return response;
}

async function json(response: Response) {
  return (await response.json()) as Record<string, any>;
}

describe("selection boards", () => {
  let env: Harness;
  let admin: string;
  let collaborator: string;

  beforeEach(async () => {
    env = environment();
    for (const [id, name] of [
      ["entry-a", "Five-transistor OTA"],
      ["entry-b", "Bandgap"],
      ["entry-c", "Comparator"],
      ["entry-d", "LDO"],
    ])
      seed(env, id!, name!);
    seed(env, "entry-hidden", "Recycled circuit", "recycled");
    admin = await signIn(env.authDurable, "owner@example.com");
    collaborator = await signIn(env.authDurable, "friend@example.com");
  });

  async function makeBoard(
    entries = ["entry-a", `${ORIGIN}/g/entry-b`],
    slots = 3,
    cookie = admin,
  ) {
    const response = await call(env, "/api/board/changes", {
      method: "POST",
      cookie,
      body: {
        changes: [
          { kind: "slots", slots },
          { kind: "rename", title: "Season 1" },
          ...entries.map((entry) => ({ kind: "add", entry })),
        ],
      },
    });
    expect(response.status).toBe(200);
  }

  it("shows one board, at /boards, that anyone reads and its first change makes", async () => {
    const empty = await json(await call(env, "/api/board", { origin: null }));
    expect(empty.board).toMatchObject({
      title: "Selection board",
      slots: 50,
      revision: 0,
      lockedAt: null,
    });
    expect(empty.items).toEqual([]);
    expect(empty.viewer).toMatchObject({ signedIn: false, canEdit: false });

    await makeBoard();
    const read = await json(await call(env, "/api/board", { origin: null }));
    expect(read.board).toMatchObject({
      title: "Season 1",
      slots: 3,
      lockedAt: null,
      revision: 1,
    });
    expect(read.board.createdById).toBeUndefined();
    expect(
      read.items.map((item: any) => [
        item.entryId,
        item.entry.name,
        item.entry.author,
      ]),
    ).toEqual([
      ["entry-a", "Five-transistor OTA", "Five-transistor OTA author"],
      ["entry-b", "Bandgap", "Bandgap author"],
    ]);
    expect(read.events.map((event: any) => event.action)).toEqual([
      "add",
      "add",
      "rename",
      "slots",
      "create",
    ]);

    const page = await call(env, "/boards", { origin: null });
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("x-robots-tag")).toBe("noindex");
    const html = await page.text();
    expect(html).toContain('<html lang="en">');
    expect(html).not.toMatch(/[一-鿿]/u);
    const old = await call(env, "/boards/AbCdEfGhIjKlMnOpQrStUvWx", {
      origin: null,
    });
    expect(old.status).toBe(301);
    expect(old.headers.get("location")).toBe(`${ORIGIN}/boards`);
    expect(
      (
        await call(env, "/api/board", {
          method: "POST",
          cookie: admin,
          body: { title: "Another" },
        })
      ).status,
    ).toBe(404);
  });

  it("lets any collaborator start the board, and keeps an earlier board as the board", async () => {
    await makeBoard(["entry-a"], 5, collaborator);
    let read = await json(await call(env, "/api/board"));
    expect(read.board.createdBy).toBe("friend");

    env = environment();
    seed(env, "entry-a", "Five-transistor OTA");
    const earlier = await env.GALLERY.getByName("gallery").fetch(
      "https://gallery/board-create",
      {
        method: "POST",
        body: JSON.stringify({
          id: "EarlierBoardKeptAsTheOne",
          title: "Earlier board",
          slots: 10,
          entries: ["entry-a"],
          actor: { id: "someone", name: "someone", admin: true },
        }),
      },
    );
    expect(earlier.status).toBe(200);
    read = await json(await call(env, "/api/board"));
    expect(read.board).toMatchObject({ title: "Earlier board", slots: 10 });
    expect(read.items.map((item: any) => item.entryId)).toEqual(["entry-a"]);
  });

  it("records who adds, replaces, notes, moves and removes", async () => {
    await makeBoard();
    const change = async (changes: unknown[]) =>
      call(env, `/api/board/changes`, {
        method: "POST",
        cookie: collaborator,
        body: { changes },
      });

    let board = await json(
      await change([
        { kind: "add", entry: `${ORIGIN}/g/entry-c`, note: "fast comparator" },
      ]),
    );
    const [first, second, third] = board.items;
    expect(third).toMatchObject({
      entryId: "entry-c",
      note: "fast comparator",
      addedBy: "friend",
    });
    expect(board.viewer).toMatchObject({
      signedIn: true,
      canEdit: true,
      canUnlock: true,
    });

    board = await json(
      await change([{ kind: "replace", itemId: second.id, entry: "entry-d" }]),
    );
    expect(board.items[1]).toMatchObject({
      id: second.id,
      entryId: "entry-d",
      addedBy: "friend",
    });
    board = await json(
      await change([{ kind: "note", itemId: first.id, note: "keep" }]),
    );
    board = await json(
      await change([{ kind: "move", itemId: third.id, to: 0 }]),
    );
    expect(board.items.map((item: any) => item.entryId)).toEqual([
      "entry-c",
      "entry-a",
      "entry-d",
    ]);
    board = await json(await change([{ kind: "remove", itemId: first.id }]));
    expect(
      board.items.map((item: any) => [item.position, item.entryId]),
    ).toEqual([
      [0, "entry-c"],
      [1, "entry-d"],
    ]);
    expect(
      board.events
        .slice(0, 5)
        .map((event: any) => [
          event.actor,
          event.action,
          event.entryId,
          event.previousEntryId,
        ]),
    ).toEqual([
      ["friend", "remove", null, "entry-a"],
      ["friend", "move", "entry-c", null],
      ["friend", "note", "entry-a", null],
      ["friend", "replace", "entry-d", "entry-b"],
      ["friend", "add", "entry-c", null],
    ]);
    expect(board.entryNames).toMatchObject({
      "entry-b": "Bandgap",
      "entry-d": "LDO",
    });
  });

  it("shares review marks and clears them when an entry is replaced", async () => {
    await makeBoard();
    const read = async () =>
      json(await call(env, "/api/board", { origin: null }));
    const [first, second] = (await read()).items;
    const review = (reviewed: boolean) => ({
      kind: "review",
      itemId: first.id,
      reviewed,
    });
    const change = async (changes: unknown[]) => {
      const response = await call(env, "/api/board/changes", {
        method: "POST",
        cookie: collaborator,
        body: { changes },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return json(response);
    };

    const marked = await change([review(true)]);
    expect(marked.events[0]).toMatchObject({
      action: "review",
      actor: "friend",
      itemId: first.id,
      entryId: "entry-a",
      detail: "true",
    });
    expect((await read()).items).toMatchObject([
      { id: first.id, reviewed: true },
      { id: second.id, reviewed: false },
    ]);
    const exported = await json(await call(env, "/api/board/export"));
    expect(exported.items).toMatchObject([
      { entryId: "entry-a", reviewed: true },
      { entryId: "entry-b", reviewed: false },
    ]);

    const cleared = await change([review(false)]);
    expect(cleared.items[0].reviewed).toBe(false);
    expect(cleared.events[0]).toMatchObject({
      action: "review",
      itemId: first.id,
      entryId: "entry-a",
      detail: "false",
    });
    const replaced = await change([
      review(true),
      { kind: "replace", itemId: first.id, entry: "entry-c" },
    ]);
    expect(replaced.items[0]).toMatchObject({
      id: first.id,
      entryId: "entry-c",
      reviewed: false,
    });
  });

  it("refuses a batch with a malformed review mark", async () => {
    await makeBoard();
    const read = async () =>
      json(await call(env, "/api/board", { origin: null }));
    const before = await read();
    const itemId = before.items[0].id;
    for (const malformed of [
      { kind: "review", itemId, reviewed: "true" },
      { kind: "review", reviewed: true },
    ]) {
      const response = await call(env, "/api/board/changes", {
        method: "POST",
        cookie: collaborator,
        body: {
          changes: [{ kind: "review", itemId, reviewed: true }, malformed],
        },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad-changes" });
    }
    const after = await read();
    expect(after.board.revision).toBe(before.board.revision);
    expect(after.items[0].reviewed).toBe(false);
  });

  it("takes an agent's changes under its account's API token", async () => {
    const minted = await env.authDurable.fetch(
      new Request(`${ORIGIN}/api/auth/owner-tokens`, {
        method: "POST",
        headers: {
          Cookie: collaborator,
          Origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "agent" }),
      }),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    const agent = (bearer: string) =>
      routeBoardsRequest(
        new Request(`${ORIGIN}/api/board/changes`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            changes: [
              { kind: "add", entry: "entry-a", note: "picked by an agent" },
              { kind: "add", entry: `${ORIGIN}/g/entry-b` },
            ],
          }),
        }),
        env,
      );
    const refused = await agent(`${token}x`);
    expect(refused?.status).toBe(401);
    expect(await refused!.json()).toEqual({ error: "bad-token" });
    const board = await json((await agent(token))!);
    expect(
      board.items.map((item: any) => [item.entryId, item.addedBy]),
    ).toEqual([
      ["entry-a", "friend"],
      ["entry-b", "friend"],
    ]);
    expect(board.board.createdBy).toBe("friend");
  });

  it("answers token-expired from the Worker once an API token's term ends (#2831)", async () => {
    const minted = await env.authDurable.fetch(
      new Request(`${ORIGIN}/api/auth/owner-tokens`, {
        method: "POST",
        headers: {
          Cookie: collaborator,
          Origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "ci", term: "30d" }),
      }),
    );
    const { token, expiresAt } = (await minted.json()) as {
      token: string;
      expiresAt: string;
    };
    const change = () =>
      workerEntry.fetch(
        new Request(`${ORIGIN}/api/board/changes`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            changes: [{ kind: "add", entry: "entry-a" }],
          }),
        }),
        env as unknown as Parameters<typeof workerEntry.fetch>[1],
      );
    expect((await change()).status).toBe(200);
    env.authDurable.now = () => new Date(expiresAt);
    const refused = await change();
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "token-expired" });
  });

  it("takes only public entries, each once, within the slots, all or none", async () => {
    await makeBoard();
    const change = async (changes: unknown[]) =>
      call(env, `/api/board/changes`, {
        method: "POST",
        cookie: collaborator,
        body: { changes },
      });
    const before = (await json(await call(env, "/api/board"))).board.revision;

    let refused = await change([{ kind: "add", entry: "entry-hidden" }]);
    expect(refused.status).toBe(404);
    expect(await json(refused)).toEqual({
      error: "entry-not-public",
      entryId: "entry-hidden",
    });
    refused = await change([{ kind: "add", entry: "entry-a" }]);
    expect(await json(refused)).toEqual({
      error: "entry-already-on-board",
      entryId: "entry-a",
    });
    refused = await change([
      { kind: "add", entry: "entry-c" },
      { kind: "add", entry: "entry-d" },
    ]);
    expect(await json(refused)).toEqual({ error: "board-full" });
    expect((await change([{ kind: "add", entry: "not a link" }])).status).toBe(
      400,
    );

    const after = await json(await call(env, "/api/board"));
    expect(after.board.revision).toBe(before);
    expect(after.items).toHaveLength(2);
  });

  it("refuses changes from signed-out readers and other sites", async () => {
    await makeBoard();
    const body = { changes: [{ kind: "add", entry: "entry-c" }] };
    expect(
      (await call(env, `/api/board/changes`, { method: "POST", body })).status,
    ).toBe(401);
    expect(
      (
        await call(env, `/api/board/changes`, {
          method: "POST",
          cookie: collaborator,
          origin: "https://elsewhere.example",
          body,
        })
      ).status,
    ).toBe(403);
  });

  it("locks the board until any collaborator unlocks it", async () => {
    await makeBoard();
    const change = async (cookie: string, changes: unknown[]) =>
      call(env, `/api/board/changes`, {
        method: "POST",
        cookie,
        body: { changes },
      });
    expect((await change(collaborator, [{ kind: "lock" }])).status).toBe(200);
    expect(
      await json(
        await change(collaborator, [{ kind: "add", entry: "entry-c" }]),
      ),
    ).toEqual({ error: "board-locked" });
    const unlocked = await json(
      await change(collaborator, [{ kind: "unlock" }]),
    );
    expect(unlocked.board.lockedAt).toBeNull();
    expect(unlocked.viewer.canUnlock).toBe(true);
  });

  it("serves previews only of the entries on the board, and exports the list", async () => {
    await makeBoard();
    const shown = await call(env, `/api/board/preview/entry-a?v=rev-entry-a`, {
      origin: null,
    });
    expect(shown.status).toBe(200);
    expect(shown.headers.get("content-type")).toBe("image/svg+xml");
    expect(await shown.text()).toMatch(/^<svg/u);
    expect(
      (await call(env, `/api/board/preview/entry-c`, { origin: null })).status,
    ).toBe(404);

    const exported = await json(
      await call(env, `/api/board/export`, { origin: null }),
    );
    expect(
      exported.items.map((item: any) => [
        item.position,
        item.entryId,
        item.url,
        item.name,
      ]),
    ).toEqual([
      [1, "entry-a", `${ORIGIN}/g/entry-a`, "Five-transistor OTA"],
      [2, "entry-b", `${ORIGIN}/g/entry-b`, "Bandgap"],
    ]);
  });

  it("holds reference datasets' circuits, read from their own stores", async () => {
    const circuitThink = await datasetSql(env, "circuitthink");
    const analogGenie = await datasetSql(env, "analoggenie");
    seed(env, "ct-001", "Folded cascode", "public", {
      sql: circuitThink,
      project: partsProjectText("Folded cascode", ["nmos", "nmos", "pmos"]),
      tags: ",folded cascode,",
    });
    seed(env, "ct-002", "Withdrawn", "recycled", { sql: circuitThink });
    seed(env, "ag-308", "Bandgap core", "public", {
      sql: analogGenie,
      project: partsProjectText("Bandgap core", ["opamp", "pnp"]),
    });
    // A wall entry by that id is not the dataset's circuit.
    seed(env, "ct-003", "Not in the dataset");

    await makeBoard(["entry-a", `${ORIGIN}/g/ct-001`], 4);
    let board = await json(await call(env, "/api/board"));
    expect(
      board.items.map((item: any) => [
        item.entryId,
        item.entry?.name,
        item.entry?.author,
        item.entry?.tagType,
        item.entry?.transistors,
        item.entry?.levels,
      ]),
    ).toEqual([
      [
        "entry-a",
        "Five-transistor OTA",
        "Five-transistor OTA author",
        null,
        0,
        "single",
      ],
      [
        "ct-001",
        "Folded cascode",
        "Folded cascode author",
        "Amplifiers",
        3,
        "single",
      ],
    ]);
    expect(board.entryNames["ct-001"]).toBe("Folded cascode");

    const change = async (changes: unknown[]) =>
      call(env, `/api/board/changes`, {
        method: "POST",
        cookie: collaborator,
        body: { changes },
      });
    for (const entry of ["ct-002", "ct-003", "ct-404", "zz-1"]) {
      const refused = await change([{ kind: "add", entry }]);
      expect(refused.status).toBe(404);
      expect(await json(refused)).toEqual({
        error: "entry-not-public",
        entryId: entry,
      });
    }
    expect(
      await json(await change([{ kind: "add", entry: "ct-001" }])),
    ).toEqual({ error: "entry-already-on-board", entryId: "ct-001" });

    board = await json(
      await change([
        { kind: "replace", itemId: board.items[0].id, entry: "ag-308" },
      ]),
    );
    expect(board.items[0].entry).toMatchObject({
      name: "Bandgap core",
      transistors: 1,
      levels: "multi",
    });
    expect(board.events[0]).toMatchObject({
      action: "replace",
      entryId: "ag-308",
      previousEntryId: "entry-a",
    });
    expect(board.entryNames).toMatchObject({
      "ag-308": "Bandgap core",
      "entry-a": "Five-transistor OTA",
    });

    const shown = await call(env, `/api/board/preview/ct-001?v=rev-ct-001`, {
      origin: null,
    });
    expect(shown.status).toBe(200);
    expect(await shown.text()).toMatch(/^<svg/u);
    expect(
      (await call(env, `/api/board/preview/ct-002`, { origin: null })).status,
    ).toBe(404);

    const exported = await json(
      await call(env, `/api/board/export`, { origin: null }),
    );
    expect(
      exported.items.map((item: any) => [
        item.entryId,
        item.url,
        item.name,
        item.type,
        item.transistors,
      ]),
    ).toEqual([
      ["ag-308", `${ORIGIN}/g/ag-308`, "Bandgap core", null, 1],
      ["ct-001", `${ORIGIN}/g/ct-001`, "Folded cascode", "Amplifiers", 3],
    ]);
  });

  it("forgets a deleted account's name on every board", async () => {
    await makeBoard();
    const me = await env
      .AUTH!.getByName("auth")
      .fetch(
        new Request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: admin } }),
      );
    const userId = ((await me.json()) as { user: { id: string } }).user.id;
    await env.GALLERY.getByName("gallery").fetch(
      "https://gallery/delete-account",
      {
        method: "POST",
        body: JSON.stringify({ userId }),
      },
    );
    const read = await json(await call(env, "/api/board"));
    expect(read.board.createdBy).toBe("(deleted account)");
    expect(new Set(read.events.map((event: any) => event.actor))).toEqual(
      new Set(["(deleted account)"]),
    );
  });

  it("names an entry by its id or any Canvas link to it", () => {
    expect(entryIdOf("tzded8fs4r")).toBe("tzded8fs4r");
    expect(entryIdOf("https://analog-canvas.tokenzhang.com/g/tzded8fs4r")).toBe(
      "tzded8fs4r",
    );
    expect(
      entryIdOf(
        "https://analog-canvas.tokenzhang.com/api/gallery/tzded8fs4r/preview.svg",
      ),
    ).toBe("tzded8fs4r");
    expect(entryIdOf("https://example.com/")).toBeNull();
    expect(entryIdOf("two words")).toBeNull();
    expect(entryIdOf("https://example.com/g/%ff")).toBeNull();
  });

  it("answers a malformed percent escape in its address with 404", async () => {
    const response = await call(env, "/api/board/%ff", { origin: null });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
  });

  it("returns a sign-in started on the board to the board", async () => {
    const auth = new DeployedAuthDO(sqliteState(), {
      GH_OAUTH_CLIENT_ID: "client",
      GH_OAUTH_CLIENT_SECRET: "secret",
    } as AuthEnv);
    const started = await auth.fetch(
      new Request(
        `${ORIGIN}/api/auth/github/start?return=${encodeURIComponent("/boards")}`,
      ),
    );
    const state = new URL(started.headers.get("location")!).searchParams.get(
      "state",
    )!;
    expect(decodeURIComponent(state.split(".")[1]!)).toBe("/boards");
  });

  it("draws each entry plain: no colour, no frames or notes", async () => {
    const raw = JSON.parse(partsProjectText("Coloured", ["nmos", "resistor"]));
    raw.documents[0].instances[0].color = "#dc2626";
    raw.documents[0].drafting = {
      ...(raw.documents[0].drafting ?? {}),
      objects: [
        {
          anchor: { kind: "free", position: { x: 0, y: 0 } },
          center: { x: 0, y: 0 },
          height: 100,
          id: "rectangle-1",
          kind: "rectangle",
          lineStyle: "solid",
          locked: false,
          rotation: 0,
          styleOverride: { color: "#2563eb", lineStyle: "dashed" },
          width: 100,
          zIndex: 0,
        },
      ],
    };
    seed(env, "entry-coloured", "Coloured", "public", {
      project: JSON.stringify(raw),
    });
    await makeBoard(["entry-coloured"]);
    const svg = await (
      await call(
        env,
        `/api/board/preview/entry-coloured?v=rev-entry-coloured`,
        { origin: null },
      )
    ).text();
    expect(svg).toMatch(/^<svg/u);
    expect(svg.toLowerCase()).not.toContain("#dc2626");
    expect(svg.toLowerCase()).not.toContain("#2563eb");
  });

  it("draws one plain preview per revision, whatever address asks for it", async () => {
    await makeBoard();
    const kept = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (key: Request) => kept.get(key.url)?.clone(),
        put: async (key: Request, response: Response) => {
          expect(kept.has(key.url)).toBe(false);
          kept.set(key.url, response);
        },
      },
    });
    const read = (query: string) =>
      call(env, `/api/board/preview/entry-a${query}`, { origin: null });
    const drawn = await (await read("")).text();
    expect(kept.size).toBe(1);
    // A kept image answers without its drawing leaving the store.
    env.gallerySql.exec(
      "UPDATE gallery_entries SET svg_text = '', project_text = '' WHERE id = 'entry-a'",
    );
    for (const [query, policy] of [
      ["", "no-store"],
      ["?v=old", "no-store"],
      [".svg/", "no-store"],
      ["?v=rev-entry-a&z=1", "private, max-age=86400"],
    ]) {
      const response = await read(query!);
      expect(response.headers.get("cache-control")).toBe(policy);
      expect(await response.text()).toBe(drawn);
    }
    expect(kept.size).toBe(1);
    env.gallerySql.exec(
      "UPDATE gallery_entries SET status = 'recycled' WHERE id = 'entry-a'",
    );
    expect((await read("?v=rev-entry-a")).status).toBe(404);
  });

  it("counts transistors and levels, and types each entry by its tags or by hand", async () => {
    seed(env, "entry-flat", "Flat pair", "public", {
      project: partsProjectText("Flat pair", [
        "nmos",
        "nmos",
        "pmos",
        "resistor",
      ]),
      tags: ",two stage,cmfb,",
    });
    seed(env, "entry-block", "With an op-amp", "public", {
      project: partsProjectText("With an op-amp", ["opamp", "pnp", "resistor"]),
      tags: ",bandgap,",
    });
    await makeBoard(["entry-flat", "entry-block"]);
    let board = await json(await call(env, "/api/board"));
    expect(board.types).toContain("Amplifiers");
    expect(board.types).not.toContain("Design Attributes");
    expect(
      board.items.map((item: any) => [
        item.entryId,
        item.type,
        item.entry.tagType,
        item.entry.transistors,
        item.entry.levels,
      ]),
    ).toEqual([
      ["entry-flat", null, "Amplifiers", 3, "single"],
      ["entry-block", null, "Bias & references", 1, "multi"],
    ]);

    const change = async (changes: unknown[]) =>
      call(env, `/api/board/changes`, {
        method: "POST",
        cookie: collaborator,
        body: { changes },
      });
    board = await json(
      await change([
        { kind: "type", itemId: board.items[1].id, type: "Power" },
      ]),
    );
    expect(board.items[1].type).toBe("Power");
    expect(board.events[0]).toMatchObject({
      actor: "friend",
      action: "type",
      entryId: "entry-block",
      detail: "Power",
    });
    expect(
      await json(
        await change([
          {
            kind: "type",
            itemId: board.items[1].id,
            type: "Design Attributes",
          },
        ]),
      ),
    ).toEqual({
      error: "bad-type",
    });
    const exported = await json(await call(env, `/api/board/export`));
    expect(
      exported.items.map((item: any) => [
        item.type,
        item.transistors,
        item.levels,
      ]),
    ).toEqual([
      ["Amplifiers", 3, "single"],
      ["Power", 1, "multi"],
    ]);
  });
});
