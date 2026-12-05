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
} from "./gallery.test-support";

it("only a Gallery administrator can independently pin and highlight a published card", async () => {
  const env = environment();
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const id = await submitOne(env, "Presentation test ADC", { cookie: author });
  const change = (
    cookie: string,
    field: string,
    enabled: boolean,
    origin = ORIGIN,
  ) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ field, enabled }),
      }),
    );
  const card = async () =>
    (
      await (
        await route(env, new Request(ORIGIN + "/api/gallery?source=community"))
      ).json()
    ).entries[0];
  expect((await change("", "pinned", true)).status).toBe(401);
  expect((await change(author, "pinned", true)).status).toBe(403);
  expect((await change(author, "highlighted", true)).status).toBe(403);
  expect(
    (await change(admin, "pinned", true, "https://other.example")).status,
  ).toBe(403);
  expect((await change(admin, "name", true)).status).toBe(400);
  expect((await change(admin, "pinned", true)).status).toBe(200);
  expect((await card()).pinned).toBe(true);
  expect((await change(admin, "highlighted", true)).status).toBe(200);
  expect(await card()).toMatchObject({ id, pinned: true, highlighted: true });
  expect((await change(admin, "pinned", false)).status).toBe(200);
  expect((await card()).pinned).toBeUndefined();
  expect((await card()).highlighted).toBe(true);
  expect((await change(admin, "pinned", true)).status).toBe(200);
  expect((await change(admin, "highlighted", false)).status).toBe(200);
  expect((await card()).pinned).toBe(true);
  expect((await card()).highlighted).toBeUndefined();
});

it("promotes a page-two ADC once across stores and preserves the reader's order within both groups", async () => {
  const env = environment();
  const admin = await adminOf(env);
  const flash = await submitOne(env, "Flash ADC", { cookie: admin });
  await submitOne(env, "Pipeline ADC", { cookie: admin });
  const sar = "ag-2752",
    asynchronous = "ag-2753";
  const request = (path: string, init?: RequestInit) =>
    route(env, new Request(ORIGIN + path, init));
  const imported = await request("/api/gallery/sources/analoggenie/entries", {
    method: "POST",
    headers: { cookie: await ownerAccountOf(env), origin: ORIGIN },
    body: JSON.stringify({
      entries: [
        {
          id: sar,
          name: "SAR ADC",
          createdAt: "2025-02-01T00:00:00Z",
          tags: ["adc"],
          projectText: projectText("SAR"),
        },
        {
          id: asynchronous,
          name: "Asynchronous ADC",
          createdAt: "2025-01-01T00:00:00Z",
          tags: ["adc"],
          projectText: projectText("Async"),
        },
      ],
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
  const change = async (id: string, enabled: boolean) =>
    expect(
      (
        await request(`/api/gallery/${id}/presentation`, {
          method: "PATCH",
          headers: { cookie: admin, origin: ORIGIN },
          body: JSON.stringify({ field: "pinned", enabled }),
        })
      ).status,
    ).toBe(200);
  const page = async (query: string, cursor = "", limit = 2) => {
    const response = await request(
      `/api/gallery?limit=${limit}&${query}&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      entries: { id: string }[];
      nextCursor: string | null;
    };
  };
  async function walk(query: string, limit = 2) {
    const ids: string[] = [];
    let cursor = "";
    do {
      const result = await page(query, cursor, limit);
      ids.push(...result.entries.map((entry) => entry.id));
      expect(ids.length).toBeLessThanOrEqual(4);
      cursor = result.nextCursor ?? "";
    } while (cursor);
    return ids;
  }
  const orders = [
    "order=newest",
    "order=oldest",
    "order=likes",
    "order=random&seed=abc12",
    "order=random&seed=other",
    "order=parts",
    "order=fewest",
  ];
  const before = await Promise.all(orders.map((query) => walk(query)));
  expect(before[0]!.slice(2)).toEqual([sar, asynchronous]);
  await change(sar, true);
  expect((await page("order=newest")).entries[0]?.id).toBe(sar);
  expect(await walk("order=newest&q=flash")).toEqual([flash]);
  expect(await walk("order=newest&tags=adc")).toEqual([sar, asynchronous]);
  expect(await walk("order=newest&ai=0")).not.toContain(sar);
  const restored = await walk("order=newest");
  expect(restored).toEqual([sar, ...before[0]!.filter((id) => id !== sar)]);
  await change(flash, true);
  for (const [index, query] of orders.entries()) {
    const order = before[index]!;
    const pinned = [sar, flash];
    expect(await walk(query, 1)).toEqual([
      ...order.filter((id) => pinned.includes(id)),
      ...order.filter((id) => !pinned.includes(id)),
    ]);
  }
  await change(sar, false);
  await change(flash, false);
  expect(await walk("order=newest")).toEqual(before[0]);
});
afterEach(() => vi.unstubAllGlobals());

it("confirms a presentation change at its publication origin and replica across a lost reply", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(overseas);
  const path = `/api/gallery/${id}/presentation`;
  const admin = await auth.connect(await adminOf(auth.source));
  const update = (field: string, enabled: boolean, key: string) =>
    cn.route(
      new Request(ORIGIN + path, {
        method: "PATCH",
        headers: { origin: ORIGIN, cookie: admin, "idempotency-key": key },
        body: JSON.stringify({ field, enabled }),
      }),
    );
  expect(
    (await cn.call(path, "PATCH", "author", { field: "pinned", enabled: true }))
      .status,
  ).toBe(403);
  loseNextReply();
  expect((await update("pinned", true, "pin")).status).toBe(503);
  cn.restart();
  expect((await update("pinned", true, "pin")).status).toBe(200);
  expect((await update("highlighted", true, "highlight")).status).toBe(200);
  expect((await update("pinned", true, "pin")).status).toBe(200);
  for (const site of [cn, overseas]) {
    const wall = await (
      await site.call("/api/gallery?source=community")
    ).json();
    expect(wall.entries[0]).toMatchObject({
      id,
      pinned: true,
      highlighted: true,
    });
  }
  expect((await update("pinned", false, "unpin")).status).toBe(200);
  expect((await update("pinned", true, "pin")).status).toBe(409);
  const card = (await (await cn.call(`/api/gallery/${id}?summary=1`)).json())
    .entry;
  expect(card.highlighted).toBe(true);
  expect(card.pinned).toBeUndefined();

  // CN still shows the unpinned state when its forwarding route is disabled.
  const writerAdmin = await adminOf(auth.source);
  const locallyPinned = await overseas.route(
    new Request(ORIGIN + path, {
      method: "PATCH",
      headers: { origin: ORIGIN, cookie: writerAdmin },
      body: JSON.stringify({ field: "pinned", enabled: true }),
    }),
  );
  expect(locallyPinned.status).toBe(200);
  cn.env.RESOURCE_ACTION_PEER = "";
  expect((await update("pinned", false, "fallback")).status).toBe(409);
  expect((await update("pinned", false, "unpin")).status).toBe(409);
});
