import { afterEach, expect, it, vi } from "vitest";
import { pair } from "./regional-resource-actions.test-support";
import {
  ORIGIN,
  adminOf,
  environment,
  makerOf,
  ownerAccountOf,
  projectText,
  route,
  submitOne,
  type Harness,
} from "./gallery.test-support";

afterEach(() => vi.unstubAllGlobals());

/** An Owner API token for the account `cookie` signs in. */
async function ownerTokenOf(env: Harness, cookie: string): Promise<string> {
  const response = await env.authDurable.fetch(
    new Request(`${ORIGIN}/api/auth/owner-tokens`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookie },
      body: JSON.stringify({ label: "presentation-cli" }),
    }),
  );
  return ((await response.json()) as { token: string }).token;
}

it("pins and highlights a card one key at a time, for a maintainer's session or the Owner's token (#2758)", async () => {
  const env = environment();
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const id = await submitOne(env, "Presentation test ADC", { cookie: author });
  const change = (headers: Record<string, string>, body: unknown) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const session = (cookie: string, origin = ORIGIN) => ({ cookie, origin });
  const bearer = async (cookie: string) => ({
    Authorization: `Bearer ${await ownerTokenOf(env, cookie)}`,
  });
  const card = async () =>
    (
      await (
        await route(env, new Request(ORIGIN + "/api/gallery?source=community"))
      ).json()
    ).entries[0];
  expect((await change(session(""), { pinned: true })).status).toBe(401);
  expect((await change(session(author), { pinned: true })).status).toBe(403);
  expect((await change(session(author), { highlighted: true })).status).toBe(
    403,
  );
  expect(
    (await change(session(admin, "https://other.example"), { pinned: true }))
      .status,
  ).toBe(403);
  const maker = await change(await bearer(author), { pinned: true });
  expect(maker.status).toBe(403);
  expect(await maker.json()).toEqual({ error: "owner-only" });
  for (const body of [
    { field: "pinned", enabled: true },
    { pinned: true, highlighted: true },
    { pinned: "yes" },
    { name: true },
    {},
    [true],
  ]) {
    const refused = await change(session(admin), body);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid-fields" });
  }
  expect((await change(session(admin), { pinned: true })).status).toBe(200);
  const { pinnedAt } = await card();
  expect(Date.parse(pinnedAt)).not.toBeNaN();
  const owner = await bearer(await ownerAccountOf(env));
  expect((await change(owner, { highlighted: true })).status).toBe(200);
  // A pin keeps its time: pinning it again changes nothing.
  expect((await change(owner, { pinned: true })).status).toBe(200);
  expect(await card()).toMatchObject({ id, pinnedAt, highlighted: true });
  expect((await change(owner, { pinned: false })).status).toBe(200);
  expect((await card()).pinnedAt).toBeUndefined();
  expect((await card()).highlighted).toBe(true);
  expect((await change(session(admin), { highlighted: false })).status).toBe(
    200,
  );
  expect((await card()).highlighted).toBeUndefined();
});

it("keeps every list order strict and heads the wall only through pinned=1, the latest pin first (#2758)", async () => {
  const env = environment();
  const admin = await adminOf(env);
  const flash = await submitOne(env, "Flash ADC", { cookie: admin });
  await submitOne(env, "Pipeline ADC", { cookie: admin });
  const request = (path: string, init?: RequestInit) =>
    route(env, new Request(ORIGIN + path, init));
  // Seven of a dataset's circuits, one more than the head holds.
  const datasets = Array.from({ length: 7 }, (_, index) => `ag-${2752 + index}`);
  const imported = await request("/api/gallery/sources/analoggenie/entries", {
    method: "POST",
    headers: { cookie: await ownerAccountOf(env), origin: ORIGIN },
    body: JSON.stringify({
      entries: datasets.map((id, index) => ({
        id,
        name: `Dataset ADC ${index}`,
        createdAt: `2025-0${index + 1}-01T00:00:00Z`,
        tags: ["adc"],
        projectText: projectText(`Dataset ADC ${index}`),
      })),
    }),
  });
  expect(imported.status).toBe(200);
  expect(
    (
      await request(`/api/gallery/${flash}/like`, {
        method: "POST",
        headers: { cookie: admin, origin: ORIGIN },
      })
    ).status,
  ).toBe(200);
  const pin = async (id: string, pinned: boolean) => {
    // A millisecond apart, so their pin times order them.
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect(
      (
        await request(`/api/gallery/${id}/presentation`, {
          method: "PATCH",
          headers: { cookie: admin, origin: ORIGIN },
          body: JSON.stringify({ pinned }),
        })
      ).status,
    ).toBe(200);
  };
  const page = async (query: string, cursor = "", limit = 3) => {
    const response = await request(
      `/api/gallery?limit=${limit}&${query}&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      entries: { id: string; pinnedAt?: string }[];
      nextCursor: string | null;
    };
  };
  async function walk(query: string) {
    const ids: string[] = [];
    let cursor = "";
    do {
      const result = await page(query, cursor);
      ids.push(...result.entries.map((entry) => entry.id));
      expect(ids.length).toBeLessThanOrEqual(9);
      cursor = result.nextCursor ?? "";
    } while (cursor);
    return ids;
  }
  const head = async (query = "") => {
    const result = await page(`pinned=1${query}`, "", 50);
    expect(result.nextCursor).toBeNull();
    return result.entries.map((entry) => entry.id);
  };
  const orders = [
    "order=newest",
    "order=oldest",
    "order=likes",
    "order=random&seed=abc12",
    "order=parts",
    "order=fewest",
  ];
  const before = await Promise.all(orders.map(walk));
  expect(before[1]!.slice(0, 7)).toEqual(datasets);
  expect(await head()).toEqual([]);
  for (const id of [...datasets, flash]) await pin(id, true);
  // A download or an export pages the same circuits in the same order.
  expect(await Promise.all(orders.map(walk))).toEqual(before);
  // The six latest pins the filters keep, the latest first; the seventh
  // keeps its place in the list.
  expect(await head()).toEqual([flash, ...datasets.slice(2).reverse()]);
  expect(await head("&order=oldest")).toEqual(await head());
  expect(await head("&q=flash")).toEqual([flash]);
  expect(await head("&ai=0")).toEqual([flash]);
  expect(await head("&ai=dataset")).toEqual(datasets.slice(1).reverse());
  await pin(flash, false);
  expect(await head()).toEqual(datasets.slice(1).reverse());
  expect(await Promise.all(orders.map(walk))).toEqual(before);
});

it("confirms a presentation change at its publication origin and replica across a lost reply", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(overseas);
  const path = `/api/gallery/${id}/presentation`;
  const admin = await auth.connect(await adminOf(auth.source));
  const update = (change: Record<string, boolean>, key: string) =>
    cn.route(
      new Request(ORIGIN + path, {
        method: "PATCH",
        headers: { origin: ORIGIN, cookie: admin, "idempotency-key": key },
        body: JSON.stringify(change),
      }),
    );
  expect((await cn.call(path, "PATCH", "author", { pinned: true })).status).toBe(
    403,
  );
  loseNextReply();
  expect((await update({ pinned: true }, "pin")).status).toBe(503);
  cn.restart();
  expect((await update({ pinned: true }, "pin")).status).toBe(200);
  expect((await update({ highlighted: true }, "highlight")).status).toBe(200);
  expect((await update({ pinned: true }, "pin")).status).toBe(200);
  // The pin's time travels with the replica.
  const pinnedAt: unknown[] = [];
  for (const site of [cn, overseas]) {
    const wall = await (
      await site.call("/api/gallery?source=community")
    ).json();
    expect(wall.entries[0]).toMatchObject({ id, highlighted: true });
    pinnedAt.push(wall.entries[0].pinnedAt);
  }
  expect(typeof pinnedAt[0]).toBe("string");
  expect(pinnedAt[1]).toBe(pinnedAt[0]);
  expect((await update({ pinned: false }, "unpin")).status).toBe(200);
  expect((await update({ pinned: true }, "pin")).status).toBe(409);
  const card = (await (await cn.call(`/api/gallery/${id}?summary=1`)).json())
    .entry;
  expect(card.highlighted).toBe(true);
  expect(card.pinnedAt).toBeUndefined();

  // CN still shows the unpinned state when its forwarding route is disabled.
  const writerAdmin = await adminOf(auth.source);
  const locallyPinned = await overseas.route(
    new Request(ORIGIN + path, {
      method: "PATCH",
      headers: { origin: ORIGIN, cookie: writerAdmin },
      body: JSON.stringify({ pinned: true }),
    }),
  );
  expect(locallyPinned.status).toBe(200);
  cn.env.RESOURCE_ACTION_PEER = "";
  expect((await update({ pinned: false }, "fallback")).status).toBe(409);
  expect((await update({ pinned: false }, "unpin")).status).toBe(409);
});
