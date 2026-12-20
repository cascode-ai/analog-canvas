// Visual curation: tags and Needs attention, reviewed against the drawing.

import { describe, expect, it } from "vitest";
import { GALLERY_TAXONOMY_VERSION } from "../apps/editor/src/gallery-concepts";
import {
  type Harness,
  ORIGIN,
  adminOf,
  cookieHeaders,
  environment,
  makerOf,
  ownerAccountOf,
  pagedStoreBackup,
  projectText,
  route,
  signIn,
  submitOne,
} from "./gallery.test-support";

describe("Gallery visual curation", () => {
  async function update(
    env: Harness,
    id: string,
    cookie: string,
    overrides: Record<string, unknown> = {},
  ) {
    const current = (await (
      await route(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}`, {
          headers: cookieHeaders(cookie),
        }),
      )
    ).json()) as {
      entry: { previewRevision: string; curationRevision: number };
    };
    return route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/curation`, {
        method: "PATCH",
        headers: {
          ...cookieHeaders(cookie),
          "content-type": "application/json",
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          tags: [
            "amplifier",
            "differential pair",
            "cmos",
            "cascode",
            "feedback",
            "ota",
          ],
          attention: {
            status: "needs-attention",
            issues: [
              {
                kind: "suspected-disconnection",
                detail: "右侧输出导线与输出端口之间有可见间隙。",
              },
            ],
          },
          expectedPreviewRevision: current.entry.previewRevision,
          expectedCurationRevision: current.entry.curationRevision,
          ...overrides,
        }),
      }),
    );
  }
  it("preserves drawings while tagging, scopes attention to the author/admin, and permits resolution", async () => {
    const env = environment();
    const admin = await adminOf(env);
    const maker = await makerOf(env);
    const other = await signIn(env.authDurable, "other@example.com");
    const mine = await submitOne(env, "My amplifier", { cookie: maker });
    const theirs = await submitOne(env, "Other amplifier", { cookie: other });
    const before = env.gallerySql
      .exec<{ project_text: string; svg_text: string }>(
        "SELECT project_text, svg_text FROM gallery_entries WHERE id = ?",
        mine,
      )
      .one();
    expect((await update(env, mine, admin)).status).toBe(200);
    expect((await update(env, theirs, admin)).status).toBe(200);
    const after = env.gallerySql
      .exec<{ project_text: string; svg_text: string }>(
        "SELECT project_text, svg_text FROM gallery_entries WHERE id = ?",
        mine,
      )
      .one();
    expect(after).toEqual(before);
    const feed = async (cookie: string, query = "") =>
      (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery${query}`, {
            headers: cookieHeaders(cookie),
          }),
        )
      ).json()) as Promise<{
        entries: Array<{
          id: string;
          attention?: unknown;
          tags: string[];
        }>;
        total: number;
        filterCounts: { attention: number; netlistable: number; liked: number };
        authors: { author: string; ownerUserId: string; count: number }[];
      }>;
    const manyTags = Array.from({ length: 20 }, (_, i) => `absent${i}`);
    manyTags.push("ota");
    expect((await feed("", `?tags=${manyTags.join(",")}`)).total).toBe(2);
    const publicFeed = await feed("");
    expect(publicFeed.total).toBe(2);
    expect(publicFeed.filterCounts.attention).toBe(0);
    expect((await feed(admin, "?limit=1")).filterCounts.attention).toBe(2);
    expect((await feed(maker)).filterCounts.attention).toBe(1);
    expect((await feed(other)).filterCounts.attention).toBe(1);
    expect((await feed(maker, "?tags=absent")).filterCounts.attention).toBe(0);
    expect((await feed("", "?category=amplifiers")).total).toBe(2);
    expect(publicFeed.entries.every((e) => e.attention === undefined)).toBe(
      true,
    );
    expect(
      (await feed(maker, "?attention=1")).entries.map((e) => e.id),
    ).toEqual([mine]);
    expect((await feed(admin, "?attention=1")).total).toBe(2);
    const mineAuthors = (await feed(maker, "?attention=1")).authors;
    const otherAuthors = (await feed(other, "?attention=1")).authors;
    expect(mineAuthors).toHaveLength(1);
    expect(otherAuthors).toHaveLength(1);
    expect(mineAuthors[0]!.count).toBe(1);
    expect(mineAuthors[0]!.ownerUserId).not.toBe(otherAuthors[0]!.ownerUserId);
    expect((await feed(admin, "?attention=1&limit=1")).authors).toEqual(
      expect.arrayContaining([...mineAuthors, ...otherAuthors]),
    );
    expect((await feed(maker, "?attention=1&tags=absent")).authors).toEqual([]);
    // The tag counts beside the wall narrow with it: Needs attention counts
    // only what this viewer may see needing attention, Liked only their likes.
    const otaCount = async (cookie: string, query = "") => {
      const response = await route(
        env,
        new Request(`${ORIGIN}/api/gallery/tags${query}`, {
          headers: cookieHeaders(cookie),
        }),
      );
      if (response.status !== 200) return response.status;
      const { tags } = (await response.json()) as {
        tags: { tag: string; count: number }[];
      };
      return tags.find((item) => item.tag === "ota")?.count ?? 0;
    };
    expect(await otaCount("")).toBe(2);
    expect(await otaCount(admin, "?attention=1")).toBe(2);
    expect(await otaCount(maker, "?attention=1")).toBe(1);
    expect(await otaCount(maker, "?liked=1")).toBe(0);
    expect(await otaCount("", "?attention=1")).toBe(401);
    const like = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/${mine}/like`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: other },
      }),
    );
    expect(like.status).toBe(200);
    expect(await otaCount(other, "?liked=1")).toBe(1);
    expect(await otaCount("", "?liked=1")).toBe(0);
    expect(
      (await feed(other)).entries.find((e) => e.id === mine)?.attention,
    ).toBeUndefined();
    const publicEntry = (await (
      await route(env, new Request(`${ORIGIN}/api/gallery/${mine}`))
    ).json()) as { entry: { attention?: unknown } };
    expect(publicEntry.entry.attention).toBeUndefined();
    expect((await update(env, mine, other)).status).toBe(403);
    expect(
      (await route(env, new Request(`${ORIGIN}/api/gallery?attention=1`)))
        .status,
    ).toBe(401);
    expect(
      (
        await update(env, mine, maker, {
          attention: { status: "resolved", issues: [] },
        })
      ).status,
    ).toBe(200);
    expect((await feed(maker, "?attention=1")).total).toBe(0);
    expect((await feed(maker, "?attention=1")).authors).toEqual([]);
    expect((await feed(maker)).filterCounts.attention).toBe(0);
    expect((await feed(admin)).filterCounts.attention).toBe(1);
    expect(await otaCount(maker, "?attention=1")).toBe(0);
    expect(await otaCount(admin, "?attention=1")).toBe(1);
    expect((await update(env, mine, maker)).status).toBe(200);
    expect((await feed(maker, "?attention=1")).total).toBe(1);
  });
  it("narrows Needs attention by reason and counts each reason", async () => {
    const env = environment();
    const admin = await adminOf(env);
    const maker = await makerOf(env);
    const other = await signIn(env.authDurable, "other@example.com");
    const supply = await submitOne(env, "Global supply", { cookie: maker });
    const broken = await submitOne(env, "Broken wire", { cookie: other });
    const fixed = await submitOne(env, "Fixed overlap", { cookie: other });
    const pending = (issues: { kind: string; detail: string }[]) => ({
      attention: { status: "needs-attention", issues },
    });
    expect(
      (
        await update(
          env,
          supply,
          admin,
          pending([{ kind: "global-vdd", detail: ".global VDD" }]),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await update(
          env,
          broken,
          admin,
          pending([
            { kind: "suspected-disconnection", detail: "Gap at the output." },
            { kind: "global-vdd", detail: ".global VDD" },
          ]),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await update(env, fixed, admin, {
          attention: {
            status: "resolved",
            issues: [{ kind: "overlap", detail: "Labels overlapped." }],
          },
        })
      ).status,
    ).toBe(200);
    const feed = async (cookie: string, query: string) =>
      (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery${query}`, {
            headers: cookieHeaders(cookie),
          }),
        )
      ).json()) as {
        entries: { id: string }[];
        total: number;
        filterCounts: {
          attention: number;
          attentionKinds?: Record<string, number>;
        };
      };
    // Each reason counts the entries still needing attention for it; a
    // resolved finding counts for nothing.
    const all = await feed(admin, "?attention=1");
    expect(all.total).toBe(2);
    expect(all.filterCounts.attentionKinds).toEqual({
      "global-vdd": 2,
      "suspected-disconnection": 1,
    });
    // Choosing a reason narrows the wall, not the reason counts beside it.
    const wiring = await feed(
      admin,
      "?attention=1&reason=suspected-disconnection",
    );
    expect(wiring.entries.map((entry) => entry.id)).toEqual([broken]);
    expect(wiring.filterCounts.attentionKinds).toEqual(
      all.filterCounts.attentionKinds,
    );
    // An author counts only their own; an unknown reason narrows nothing.
    expect(
      (await feed(maker, "?attention=1")).filterCounts.attentionKinds,
    ).toEqual({ "global-vdd": 1 });
    expect((await feed(admin, "?attention=1&reason=nonsense")).total).toBe(2);
    expect((await feed(admin, "")).filterCounts.attentionKinds).toBeUndefined();
    // The tag counts beside the wall follow the reason too.
    const tagCount = async (query: string) => {
      const { tags } = (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/tags${query}`, {
            headers: cookieHeaders(admin),
          }),
        )
      ).json()) as { tags: { tag: string; count: number }[] };
      return tags.find((item) => item.tag === "ota")?.count ?? 0;
    };
    expect(await tagCount("?attention=1")).toBe(2);
    expect(await tagCount("?attention=1&reason=suspected-disconnection")).toBe(
      1,
    );
  });

  it("rejects outdated reviews and invalid attention without changing metadata", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    const id = await submitOne(env, "Review target", { cookie });
    expect(
      (
        await update(env, id, cookie, {
          attention: { status: "needs-attention", issues: [] },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await update(env, id, cookie, {
          expectedPreviewRevision: "old-revision",
        })
      ).status,
    ).toBe(409);
    expect((await update(env, id, cookie)).status).toBe(200);
    expect(
      (await update(env, id, cookie, { expectedCurationRevision: 0 })).status,
    ).toBe(409);
    expect(
      env.gallerySql
        .exec<{ curation_json: string }>(
          "SELECT curation_json FROM gallery_entries WHERE id = ?",
          id,
        )
        .one().curation_json,
    ).toContain('"revision":1');
  });
  it("rejects a review started before tags were republished with an identical drawing", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    const id = await submitOne(env, "Metadata race", { cookie });
    await update(env, id, cookie);
    const original = (await (
      await route(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}`, {
          headers: cookieHeaders(cookie),
        }),
      )
    ).json()) as { projectText: string; entry: { previewRevision: string } };
    const response = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}`, {
        method: "PUT",
        headers: {
          ...cookieHeaders(cookie),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Metadata race",
          description: "d",
          tags: ["new tag"],
          projectText: original.projectText,
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { previewRevision: string }).previewRevision,
    ).toBe(original.entry.previewRevision);
    expect(
      (await update(env, id, cookie, { expectedCurationRevision: 1 })).status,
    ).toBe(409);
    expect(
      env.gallerySql
        .exec<{ tags: string }>(
          "SELECT tags FROM gallery_entries WHERE id = ?",
          id,
        )
        .one().tags,
    ).toBe(",new tag,");
  });

  it("writes a platform classification without a version or a tag change, and its receipt reverses it", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    const id = await submitOne(env, "Untagged converter", { cookie });
    const read = async () =>
      (
        (await (
          await route(env, new Request(`${ORIGIN}/api/gallery/${id}?summary=1`))
        ).json()) as {
          entry: {
            tags: string[];
            curationRevision: number;
            classification: Record<string, unknown>;
            platformClassification?: Record<string, unknown>;
          };
        }
      ).entry;
    const versions = async () =>
      (
        (await (
          await route(
            env,
            new Request(`${ORIGIN}/api/gallery/${id}/versions`, {
              headers: cookieHeaders(cookie),
            }),
          )
        ).json()) as { versions: unknown[] }
      ).versions.length;
    const platform = {
      function: "adc",
      implementations: ["sar"],
      source: "agent",
      reviewed: false,
      by: "agent:test@1",
      at: "2026-12-20T00:00:00.000Z",
      taxonomyVersion: GALLERY_TAXONOMY_VERSION,
      receipt: "backfill-test",
    };
    const only = { tags: undefined, attention: undefined };
    const before = await read();
    const history = await versions();

    // Tags and attention alone save no version either.
    expect((await update(env, id, cookie, { tags: [] })).status).toBe(200);
    expect(
      (await update(env, id, cookie, { ...only, classification: platform }))
        .status,
    ).toBe(200);
    const written = await read();
    expect(written.tags).toEqual(before.tags);
    expect(written.platformClassification).toEqual(platform);
    expect(written.classification).toMatchObject({
      function: "adc",
      implementations: ["sar"],
      provenance: "platform",
    });
    expect(await versions()).toBe(history);

    // An empty curation, unknown concepts, a later taxonomy and stale
    // revisions change nothing.
    expect((await update(env, id, cookie, only)).status).toBe(400);
    for (const classification of [
      { ...platform, function: "sar" },
      { ...platform, implementations: ["adc"] },
      { ...platform, taxonomyVersion: GALLERY_TAXONOMY_VERSION + 1 },
      // `by` is public: never a person.
      { ...platform, by: "agent:someone@example.com" },
      { ...platform, source: "curator", by: "someone@example.com" },
    ])
      expect(
        (await update(env, id, cookie, { ...only, classification })).status,
      ).toBe(400);
    expect(
      (
        await update(env, id, cookie, {
          ...only,
          classification: null,
          expectedCurationRevision: 0,
        })
      ).status,
    ).toBe(409);
    expect((await read()).platformClassification).toEqual(platform);

    // The receipt's before state (no platform classification) restores it.
    expect(
      (
        await update(env, id, cookie, {
          ...only,
          classification: before.platformClassification ?? null,
        })
      ).status,
    ).toBe(200);
    const reversed = await read();
    expect(reversed.platformClassification).toBeUndefined();
    expect(reversed.classification).toEqual(before.classification);
    expect(reversed.tags).toEqual(before.tags);
    expect(await versions()).toBe(history);
  });

  it("includes curation in backups and restores without saving versions", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    const id = await submitOne(env, "Backed up review", { cookie });
    await update(env, id, cookie);
    await update(env, id, cookie, {
      attention: { status: "resolved", issues: [] },
    });
    const call = async (operation: string, body: unknown) =>
      (
        await env.GALLERY.getByName("gallery").fetch(
          `https://gallery/${operation}`,
          {
            method: "POST",
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          },
        )
      ).json() as Promise<any>;
    const backup = await pagedStoreBackup((query) =>
      call("schema-backup", query),
    );
    const current = (backup.tables.galleryEntries as any[]).find(
      (e: any) => e.id === id,
    ).curation_json;
    expect(JSON.parse(current).attention.status).toBe("resolved");
    expect(
      (backup.tables.galleryEntryVersions as any[]).filter(
        (e: any) => e.entry_id === id,
      ),
    ).toEqual([]);
    await update(env, id, cookie);
    await call("schema-restore", { backup });
    expect(
      env.gallerySql
        .exec<{ curation_json: string }>(
          "SELECT curation_json FROM gallery_entries WHERE id = ?",
          id,
        )
        .one().curation_json,
    ).toBe(current);
  });

  it("allows admins and Owner API tokens to curate reference dataset entries, preserves omitted attention, and refuses unauthorized callers", async () => {
    const env = environment();
    const ownerCookie = await ownerAccountOf(env);
    const adminCookie = await adminOf(env);
    const makerCookie = await makerOf(env);
    const mintToken = async (cookie: string) =>
      (
        (await (
          await env.authDurable.fetch(
            new Request(`${ORIGIN}/api/auth/owner-tokens`, {
              method: "POST",
              headers: { Origin: ORIGIN, Cookie: cookie },
              body: JSON.stringify({ label: "curation-cli" }),
            }),
          )
        ).json()) as { token: string }
      ).token;
    const ownerToken = await mintToken(ownerCookie);
    const makerToken = await mintToken(makerCookie);

    expect(
      (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              entries: [
                {
                  id: "ag-308",
                  name: "AnalogGenie #308",
                  tags: ["amplifier"],
                  projectText: projectText("AnalogGenie #308"),
                },
              ],
            }),
          }),
        )
      ).status,
    ).toBe(200);

    const read = async (headers: HeadersInit) =>
      (await (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/ag-308?summary=1`, { headers }),
        )
      ).json()) as {
        entry: {
          tags: string[];
          attention?: { status: string; issues: unknown[] } | null;
          previewRevision: string;
          curationRevision: number;
        };
      };

    const initial = await read({});
    const payload = {
      tags: ["amplifier", "small signal model"],
      attention: {
        status: "needs-attention",
        issues: [
          { kind: "other", detail: "Multiple sub-circuits on one sheet." },
        ],
      },
      expectedPreviewRevision: initial.entry.previewRevision,
      expectedCurationRevision: initial.entry.curationRevision,
    };

    // Refusals: non-admin session, non-owner API token, invalid bearer, cross-origin without bearer, ?source= mismatch.
    expect(
      (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
            method: "PATCH",
            headers: {
              ...cookieHeaders(makerCookie),
              Origin: ORIGIN,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          }),
        )
      ).status,
    ).toBe(403);
    const makerBearerRes = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${makerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(makerBearerRes.status).toBe(403);
    expect(await makerBearerRes.json()).toEqual({ error: "owner-only" });
    expect(
      (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
            method: "PATCH",
            headers: {
              Authorization: "Bearer acot_invalid",
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await route(
          env,
          new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
            method: "PATCH",
            headers: {
              ...cookieHeaders(adminCookie),
              Origin: "https://evil.example",
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          }),
        )
      ).status,
    ).toBe(403);
    const mismatchedSource = await route(
      env,
      new Request(
        `${ORIGIN}/api/gallery/community1/curation?source=analoggenie`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
      ),
    );
    expect(mismatchedSource.status).toBe(403);
    expect(await mismatchedSource.json()).toEqual({
      error: "dataset-read-only",
    });

    // Admin browser session curates the dataset entry (setting attention).
    const byAdmin = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
        method: "PATCH",
        headers: {
          ...cookieHeaders(adminCookie),
          Origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(byAdmin.status).toBe(200);

    // Owner API token appends a tag with omitted attention; existing attention stays intact.
    const byOwnerToken = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/ag-308/curation`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tags: ["amplifier", "small signal model", "multi circuit"],
          expectedPreviewRevision: initial.entry.previewRevision,
          expectedCurationRevision: 1,
        }),
      }),
    );
    expect(byOwnerToken.status).toBe(200);
    expect(
      (await byOwnerToken.json()) as Record<string, unknown>,
    ).toMatchObject({
      entry: {
        tags: ["amplifier", "small signal model", "multi circuit"],
        curationRevision: 2,
      },
    });
    const afterAsAdmin = await read(cookieHeaders(adminCookie));
    expect(afterAsAdmin.entry.attention).toEqual(payload.attention);
    const afterAsPublic = await read({});
    expect(afterAsPublic.entry.attention).toBeUndefined();
  });
});
