import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import worker from "./index";
import {
  adminOf,
  route,
  ORIGIN,
  rejectOne,
  ownerAccountOf,
  environment,
  submitOne,
  wiredProjectText,
  type Harness,
} from "./gallery.test-support";

const hosts = [
  "https://analog-canvas.tokenzhang.com",
  "https://analog-canvas-origin.tokenzhang.com",
];
function get(env: Harness, url: string) {
  return worker.fetch(new Request(url), {
    ...env,
    ASSETS: {
      fetch: async () =>
        new Response(
          '<head><title>Analog Canvas</title>\n    <meta\n      name="description"\n      content="About the site"\n    /></head><div id="root"></div>',
          { headers: { "content-type": "text/html", etag: "old" } },
        ),
    },
  } as unknown as Parameters<typeof worker.fetch>[1]);
}

it("publishes escaped latest-entry metadata on the receiving public host only", async () => {
  const env = environment();
  const id = await submitOne(env, '张 "OTA" & <$&>', {
    text: wiredProjectText("OTA"),
  });
  for (const host of hosts) {
    const url = host + "/g/" + id;
    const response = await get(env, url + "/?track=1");
    const html = await response.text();
    expect(html).toContain(
      '<meta property="og:title" content="张 &quot;OTA&quot; &amp; &lt;$&amp;&gt;">',
    );
    expect(html).toContain('<link rel="canonical" href="' + url + '">');
    expect(html).toContain('property="og:image" content="' + url + "/");
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('<div id="root"></div>');
    // One description: the circuit's in place of the shell's.
    expect(html.match(/name="description"/gu)).toHaveLength(1);
    expect(html).not.toContain("About the site");
    expect(html).not.toMatch(/track=|@example|projectText/);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.has("etag")).toBe(false);
  }
});

vi.mock("./gallery-social-assets", async () => {
  const { readFileSync } = await import("node:fs");
  const bytes = (path: string) => readFileSync("packages/exporters/" + path);
  return {
    wasm: new WebAssembly.Module(bytes("vendor/resvg-wasm/resvg_bg.wasm")),
    fonts: ["ICMSchematic-Regular", "ICMSchematic-Bold", "cjk/ICMCJK-A"].map(
      (name) => bytes("fonts/" + name + ".ttf"),
    ),
  };
});

const page = (env: Harness, id: string) =>
  get(env, hosts[0] + "/g/" + id).then((r) => r.text());
async function imageUrl(env: Harness, id: string) {
  const html = await page(env, id);
  return /property="og:image" content="([^"]+)"/u.exec(html)![1]!;
}
it("renders a real PNG, rechecks publication on hits and never counts a View", async () => {
  const env = environment(),
    cookie = await adminOf(env);
  const id = await submitOne(env, "张 放大器 " + "W".repeat(40), {
    cookie,
    text: wiredProjectText(),
  });
  const url = await imageUrl(env, id);
  const response = await get(env, url);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const bytes = Buffer.from(await response.arrayBuffer());
  const { PNG } = createRequire(import.meta.url)("pngjs");
  const { width, height, data } = PNG.sync.read(bytes);
  expect([width, height]).toEqual([1200, 630]);
  const dark = (top: number, bottom: number) =>
    data.subarray(4800 * top, 4800 * bottom).filter((x: number) => x < 80)
      .length;
  expect(dark(0, 15)).toBe(0);
  expect(dark(30, 490)).toBeGreaterThan(500);
  expect(dark(510, 620)).toBeGreaterThan(500);
  expect(
    Buffer.from(await (await get(env, url)).arrayBuffer()).equals(bytes),
  ).toBe(true);
  const api = ORIGIN + "/api/gallery/" + id;
  expect(
    (await (await route(env, new Request(api + "?summary=1"))).json()).entry
      .views,
  ).toBe(0);
  const headers = {
    Origin: ORIGIN,
    Cookie: cookie,
    "content-type": "application/json",
  };
  expect(
    (
      await route(
        env,
        new Request(api, {
          method: "PUT",
          headers,
          body: JSON.stringify({
            name: "Revised",
            projectText: wiredProjectText("New", 260),
          }),
        }),
      )
    ).ok,
  ).toBe(true);
  const current = await imageUrl(env, id);
  expect(current).not.toBe(url);
  // Share circuit asks for the picture without naming a version (#3173).
  const shared = await get(env, new URL("social.png", current).href);
  expect(shared.status).toBe(302);
  expect(new URL(shared.headers.get("location")!, current).href).toBe(current);
  expect((await get(env, url)).status).toBe(404);
  expect((await get(env, current)).ok).toBe(true);
  expect(
    (
      await route(
        env,
        new Request(api + "/recycle", { method: "POST", headers }),
      )
    ).ok,
  ).toBe(true);
  expect((await get(env, current)).status).toBe(404);
  expect(await page(env, id)).not.toMatch(/og:|Revised/u);
});
it("keeps dataset credit separate from the importing account", async () => {
  const env = environment();
  const id = "ag-308";
  const response = await route(
    env,
    new Request(ORIGIN + "/api/gallery/sources/analoggenie/entries", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: await ownerAccountOf(env),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        entries: [{ id, name: "Example", projectText: wiredProjectText() }],
      }),
    }),
  );
  expect(response.ok).toBe(true);
  expect(await page(env, id)).toContain(
    'name="author" content="AnalogGenie (redrawn)"',
  );
});

it("does not disclose a hidden address, private drawing, malformed path or stale credit", async () => {
  const env = environment();
  const id = await submitOne(env, "Private address");
  const old = await imageUrl(env, id);
  const sql = env.galleryStoreStates.get("gallery")!.storage.sql;
  // Historical rows may predate grants, display name hygiene or SVG storage.
  sql.exec(
    "UPDATE gallery_entries SET open_circuit=NULL, author=? WHERE id=?",
    "secret@example.test",
    id,
  );
  expect(await page(env, id)).not.toContain("secret");
  expect(await page(env, id)).toContain('name="author" content="Contributor"');
  sql.exec("UPDATE gallery_entries SET author=? WHERE id=?", "Other maker", id);
  const newCredit = await imageUrl(env, id);
  expect(newCredit).not.toBe(old);
  sql.exec("UPDATE gallery_entries SET name=? WHERE id=?", "New title", id);
  expect(await imageUrl(env, id)).not.toBe(newCredit);
  expect((await get(env, old)).status).toBe(404);
  sql.exec("UPDATE gallery_entries SET svg_text='' WHERE id=?", id);
  expect(await page(env, id)).not.toContain("og:image");
  await rejectOne(env, id, "Fixture");
  for (const path of [id, "missing", "bad%22", id + "/r/abc"]) {
    expect(await page(env, path)).not.toMatch(/og:|Private address/u);
  }
  expect((await get(env, old)).status).toBe(404);
});

it("lets only named preview bots follow entry and social image paths", async () => {
  const robots = await (
    await get(environment(), hosts[0] + "/robots.txt")
  ).text();
  expect(robots).toContain(
    "User-agent: Twitterbot\nUser-agent: Discordbot\nAllow: /g/\nDisallow: /g/*/\nAllow: /g/*/social-*.png$",
  );
  expect(robots).toContain(
    "User-agent: *\nContent-Signal: search=yes\nDisallow: /g/",
  );
});

it("keeps the last character of a maximum-length title in both the card and the PNG", async () => {
  const env = environment();
  const id = await submitOne(env, "Long title", { text: wiredProjectText() });
  const sql = env.galleryStoreStates.get("gallery")!.storage.sql;
  const credit = "W".repeat(39);
  async function sample(last: string) {
    const title = "W".repeat(119) + last;
    sql.exec(
      "UPDATE gallery_entries SET open_circuit=NULL, name=?, author=? WHERE id=?",
      title,
      credit + "A",
      id,
    );
    const html = await page(env, id);
    expect(html).toContain('property="og:title" content="' + title + '"');
    expect(html).toContain('name="twitter:title" content="' + title + '"');
    expect(html).toContain(
      'name="twitter:description" content="Circuit by ' + credit + 'A"',
    );
    return Buffer.from(
      await (await get(env, await imageUrl(env, id))).arrayBuffer(),
    );
  }
  const first = await sample("I");
  expect(first.equals(await sample("X"))).toBe(false);
  sql.exec("UPDATE gallery_entries SET author=? WHERE id=?", credit + "B", id);
  const other = await get(env, await imageUrl(env, id));
  expect(Buffer.from(await other.arrayBuffer()).equals(await sample("X"))).toBe(
    false,
  );
});
