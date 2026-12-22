// The Gallery store's one-time data migrations as the Durable Object starts.

import { CURRENT_PROJECT_FILE_VERSION } from "@icm/project-protocol";
import { describe, expect, it } from "vitest";
import { GalleryDO } from "./gallery";
import { AI_SEATS } from "./auth";
import {
  pagedStoreBackup,
  projectText,
  sqliteState,
} from "./gallery.test-support";

describe("gallery data migrations", () => {
  it("restores the Store likes exactly in empty and previously populated stores", async () => {
    const state = sqliteState();
    const store = new GalleryDO(state);
    const sql = state.storage.sql;
    sql.exec(
      `INSERT INTO gallery_entries
      (id,name,author,description,created_at,schema_version,status,project_text,svg_text)
      VALUES ('entry','Circuit','A','','2026-01-01',?,'public',?,'<svg/>')`,
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Circuit"),
    );
    sql.exec(
      "INSERT INTO gallery_likes VALUES ('entry','reader','2026-01-02',3)",
    );
    const call = async (action: string, body: unknown) =>
      (
        await store.fetch(
          new Request(`https://gallery/${action}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
    const backup = await pagedStoreBackup((query) =>
      call("schema-backup", query),
    );
    const likes = () =>
      call("schema-backup", { scope: "store", table: "galleryLikes" });
    sql.exec("DELETE FROM gallery_likes");
    sql.exec("DELETE FROM gallery_entries");
    await call("schema-restore", { backup });
    expect((await likes()).rows).toEqual(backup.tables.galleryLikes);
    sql.exec("UPDATE gallery_likes SET hearts=1");
    sql.exec(
      "INSERT INTO gallery_likes VALUES ('entry','stale','2026-01-03',1)",
    );
    expect(await call("schema-restore", { backup })).toMatchObject({
      restored: true,
      records: 2,
      tables: { galleryLikes: 1 },
    });
    expect(
      (await pagedStoreBackup((query) => call("schema-backup", query))).tables
        .galleryLikes,
    ).toEqual(backup.tables.galleryLikes);
    for (const galleryLikes of [
      undefined,
      [{ entry_id: "missing", user_id: "u", liked_at: "1" }],
    ]) {
      expect(
        await call("schema-restore", {
          backup: { ...backup, tables: { ...backup.tables, galleryLikes } },
        }),
      ).toMatchObject({ restored: false });
      expect((await likes()).rows).toEqual(backup.tables.galleryLikes);
    }
    backup.tables.galleryLikes = [];
    await call("schema-restore", { backup });
    expect((await likes()).rows).toEqual([]);
  });

  it("backfills intrinsic preview dimensions for existing entries once", () => {
    const state = sqliteState();
    new GalleryDO(state);
    state.storage.sql.exec(
      `INSERT INTO gallery_entries
       (id, name, author, description, created_at, schema_version, status,
        project_text, svg_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "legacy-preview",
      "Legacy preview",
      "Author",
      "",
      "2026-08-01T00:00:00.000Z",
      CURRENT_PROJECT_FILE_VERSION,
      "public",
      projectText("Legacy preview"),
      '<svg viewBox="-10 -20 320 180"></svg>',
    );
    state.storage.sql.exec(
      "DELETE FROM data_migrations WHERE id LIKE '%preview-dimensions%'",
    );

    new GalleryDO(state);
    expect(
      state.storage.sql
        .exec<{ preview_width: number; preview_height: number }>(
          `SELECT preview_width, preview_height FROM gallery_entries
           WHERE id = 'legacy-preview'`,
        )
        .one(),
    ).toEqual({ preview_width: 320, preview_height: 180 });
  });

  it.each([
    {
      byline: "tokenzhang",
      entry: "tokenzhang",
      version: "Token Zhang",
      renamed: "Zhishuai Zhang",
      migrations: "%",
    },
    {
      byline: "the Magic Li byline",
      entry: " 3187863239-NETIZEN ",
      version: "3187863239-netizen",
      renamed: "Magic Li",
      migrations: "%magic-li%",
    },
  ])(
    "renames $byline across entries and restorable versions once",
    ({ entry, version, renamed, migrations }) => {
      const state = sqliteState();
      new GalleryDO(state);
      state.storage.sql.exec(
        `INSERT INTO gallery_entries
         (id, name, author, description, created_at, schema_version, status,
          project_text, svg_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        "renamed-entry",
        "Renamed",
        entry,
        "",
        "2026-09-19T00:00:00.000Z",
        CURRENT_PROJECT_FILE_VERSION,
        "public",
        projectText("Renamed"),
        "<svg/>",
        "unrelated-entry",
        "Unrelated",
        "Another Contributor",
        "",
        "2026-09-19T00:00:00.000Z",
        CURRENT_PROJECT_FILE_VERSION,
        "recycled",
        projectText("Unrelated"),
        "<svg/>",
      );
      state.storage.sql.exec(
        `INSERT INTO gallery_entry_versions
         (id, entry_id, version_no, name, author, description, schema_version,
          project_text, svg_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        "renamed-version",
        "renamed-entry",
        1,
        "Renamed",
        version,
        "",
        CURRENT_PROJECT_FILE_VERSION,
        projectText("Renamed"),
        "<svg/>",
        "2026-09-19T00:00:00.000Z",
      );
      state.storage.sql.exec(
        "DELETE FROM data_migrations WHERE id LIKE ?",
        migrations,
      );

      new GalleryDO(state);
      expect(
        state.storage.sql
          .exec<{ id: string; author: string }>(
            "SELECT id, author FROM gallery_entries ORDER BY id",
          )
          .toArray(),
      ).toEqual([
        { id: "renamed-entry", author: renamed },
        { id: "unrelated-entry", author: "Another Contributor" },
      ]);
      expect(
        state.storage.sql
          .exec<{ author: string }>(
            "SELECT author FROM gallery_entry_versions WHERE id = 'renamed-version'",
          )
          .one().author,
      ).toBe(renamed);

      // Once: the old byline written again afterwards stays.
      state.storage.sql.exec(
        "UPDATE gallery_entries SET author = ? WHERE id = 'renamed-entry'",
        version,
      );
      new GalleryDO(state);
      expect(
        state.storage.sql
          .exec<{ author: string }>(
            "SELECT author FROM gallery_entries WHERE id = 'renamed-entry'",
          )
          .one().author,
      ).toBe(version);
    },
  );

  it("moves GPT-6 Astra's circuits after its 25th to GPT-6.1 Sol, once and after a restore", async () => {
    const state = sqliteState();
    const gallery = new GalleryDO(state);
    const [astra, sol] = ["ai-designer-2", "ai-designer-3"].map((seat) =>
      AI_SEATS.find((item) => item.seat === seat)!,
    );
    const sql = state.storage.sql;
    const insert = (
      id: string,
      owner: string,
      author: string,
      createdAt: string,
      status = "public",
    ) =>
      sql.exec(
        `INSERT INTO gallery_entries
         (id, name, author, description, created_at, schema_version, status,
          owner_user_id, project_text, svg_text, ai_generated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        id,
        id,
        author,
        "",
        createdAt,
        CURRENT_PROJECT_FILE_VERSION,
        status,
        owner,
        projectText(id),
        "<svg/>",
      );
    const version = (entryId: string) =>
      sql.exec(
        `INSERT INTO gallery_entry_versions
         (id, entry_id, version_no, name, author, description, schema_version,
          project_text, svg_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `${entryId}-v1`,
        entryId,
        1,
        entryId,
        "GPT-6 Astra",
        "",
        CURRENT_PROJECT_FILE_VERSION,
        projectText(entryId),
        "<svg/>",
        "2026-10-07T21:00:00.000Z",
      );
    const draft = (id: string, entryId: string | null) =>
      sql.exec(
        `INSERT INTO cloud_projects
         (id, user_id, name, created_at, updated_at, schema_version,
          project_text, gallery_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        astra!.userId,
        id,
        "2026-10-07T21:00:00.000Z",
        "2026-10-07T21:00:00.000Z",
        CURRENT_PROJECT_FILE_VERSION,
        projectText(id),
        entryId,
      );
    // GPT-6 Astra's 25th circuit, the 26th, a later withdrawn one, another
    // account's from the same evening, saved versions, and GPT-6 Astra's
    // Cloud Projects behind the 25th, the 26th and nothing.
    insert(
      "astra-25th",
      astra!.userId,
      "GPT-6 Astra",
      "2026-10-07T21:37:12.000Z",
    );
    insert(
      "sol-26th",
      astra!.userId,
      "GPT-6 Astra",
      "2026-10-07T22:05:40.000Z",
    );
    insert(
      "sol-withdrawn",
      astra!.userId,
      "GPT-6 Astra",
      "2026-10-08T09:44:00.000Z",
      "recycled",
    );
    insert("someone-else", "member-1", "Member", "2026-10-07T23:00:00.000Z");
    version("astra-25th");
    version("sol-26th");
    draft("draft-25th", "astra-25th");
    draft("draft-26th", "sol-26th");
    draft("draft-loose", null);
    const maintenance = async (action: string, body: unknown) =>
      (
        await gallery.fetch(
          new Request(`https://gallery/${action}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
    const before = await pagedStoreBackup((query) =>
      maintenance("schema-backup", query),
    );
    sql.exec("DELETE FROM data_migrations WHERE id LIKE '%gpt-6-1-sol%'");

    const moved = () => ({
      entries: sql
        .exec<{
          id: string;
          owner_user_id: string;
          author: string;
          ai_generated: number;
        }>(
          "SELECT id, owner_user_id, author, ai_generated FROM gallery_entries ORDER BY id",
        )
        .toArray(),
      versions: sql
        .exec<{ id: string; author: string }>(
          "SELECT id, author FROM gallery_entry_versions ORDER BY id",
        )
        .toArray(),
      drafts: sql
        .exec<{ id: string; user_id: string }>(
          "SELECT id, user_id FROM cloud_projects ORDER BY id",
        )
        .toArray(),
    });
    const expected = {
      entries: [
        {
          id: "astra-25th",
          owner_user_id: astra!.userId,
          author: "GPT-6 Astra",
          ai_generated: 1,
        },
        {
          id: "sol-26th",
          owner_user_id: sol!.userId,
          author: "GPT-6.1 Sol",
          ai_generated: 1,
        },
        {
          id: "sol-withdrawn",
          owner_user_id: sol!.userId,
          author: "GPT-6.1 Sol",
          ai_generated: 1,
        },
        {
          id: "someone-else",
          owner_user_id: "member-1",
          author: "Member",
          ai_generated: 0,
        },
      ],
      versions: [
        { id: "astra-25th-v1", author: "GPT-6 Astra" },
        { id: "sol-26th-v1", author: "GPT-6.1 Sol" },
      ],
      drafts: [
        { id: "draft-25th", user_id: astra!.userId },
        { id: "draft-26th", user_id: sol!.userId },
        { id: "draft-loose", user_id: astra!.userId },
      ],
    };
    const migrated = new GalleryDO(state);
    expect(moved()).toEqual(expected);

    // A backup from before the move, restored, moves again.
    await (
      await migrated.fetch(
        new Request("https://gallery/schema-restore", {
          method: "POST",
          body: JSON.stringify({ backup: before }),
        }),
      )
    ).json();
    expect(moved()).toEqual(expected);

    // Once: what GPT-6 Astra publishes after the move stays its own.
    insert(
      "astra-later",
      astra!.userId,
      "GPT-6 Astra",
      "2099-01-01T00:00:00.000Z",
    );
    new GalleryDO(state);
    expect(
      moved().entries.find((row) => row.id === "astra-later"),
    ).toMatchObject({ owner_user_id: astra!.userId, author: "GPT-6 Astra" });
  });

  it("keeps only the newest version of each history and removes orphaned data", () => {
    const state = sqliteState();
    new GalleryDO(state);
    for (const entryId of ["entry-a", "entry-b"]) {
      state.storage.sql.exec(
        `INSERT INTO gallery_entries
         (id, name, author, description, created_at, schema_version, status,
          project_text, svg_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entryId,
        entryId,
        "Author",
        "",
        "2026-08-01T00:00:00.000Z",
        CURRENT_PROJECT_FILE_VERSION,
        "public",
        projectText(entryId),
        "<svg/>",
      );
    }
    for (const [entryId, versionNo] of [
      ["entry-a", 1],
      ["entry-a", 2],
      ["entry-a", 3],
      ["entry-a", 4],
      ["entry-b", 1],
      ["entry-b", 2],
      ["entry-b", 3],
      ["missing-entry", 1],
    ] as const) {
      state.storage.sql.exec(
        `INSERT INTO gallery_entry_versions
         (id, entry_id, version_no, name, author, description,
          schema_version, project_text, svg_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `${entryId}-${versionNo}`,
        entryId,
        versionNo,
        `${entryId} v${versionNo}`,
        "Author",
        "",
        CURRENT_PROJECT_FILE_VERSION,
        projectText(`${entryId} v${versionNo}`),
        "<svg/>",
        `2026-08-${String(versionNo).padStart(2, "0")}T00:00:00.000Z`,
      );
    }
    state.storage.sql.exec(
      `INSERT INTO gallery_likes(entry_id, user_id, liked_at)
       VALUES ('missing-entry', 'legacy-user', '2026-08-01T00:00:00.000Z')`,
    );
    state.storage.sql.exec("DELETE FROM data_migrations");

    new GalleryDO(state);
    expect(
      state.storage.sql
        .exec<{ entry_id: string; version_no: number }>(
          `SELECT entry_id, version_no FROM gallery_entry_versions
           ORDER BY entry_id, version_no DESC`,
        )
        .toArray(),
    ).toEqual([
      { entry_id: "entry-a", version_no: 4 },
      { entry_id: "entry-b", version_no: 3 },
    ]);
    expect(
      state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM gallery_likes")
        .one().count,
    ).toBe(0);
  });

  it("rebuilds pre-existing covering indexes to include parent_entry_id and preserves it on schema-restore (#2658)", async () => {
    const state = sqliteState();
    const gallery = new GalleryDO(state);
    const sql = state.storage.sql;
    // Simulate older Production indexes predating parent_entry_id.
    sql.exec("DROP INDEX idx_gallery_entries_feed_stats_wall");
    sql.exec(`CREATE INDEX idx_gallery_entries_feed_stats_wall
      ON gallery_entries(status, owner_user_id, author, netlistable,
        ai_generated, tags, curation_json, component_count,
        component_count_version, created_at, name)`);
    sql.exec("DROP INDEX idx_gallery_entries_card");
    sql.exec(`CREATE INDEX idx_gallery_entries_card
      ON gallery_entries(id, status, name, author, description, created_at,
        owner_user_id, schema_version, tags, curation_json, netlistable,
        preview_revision, preview_width, preview_height, component_count,
        component_count_version, ai_generated, simulation_check_json)`);

    // Restarting GalleryDO upgrades both covering indexes in place.
    new GalleryDO(state);
    for (const indexName of [
      "idx_gallery_entries_feed_stats_wall",
      "idx_gallery_entries_card",
    ]) {
      const def = sql
        .exec<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
          indexName,
        )
        .one().sql;
      expect(def).toContain("parent_entry_id");
    }

    // schema-backup / schema-restore round-trips parent_entry_id cleanly.
    sql.exec(
      `INSERT INTO gallery_entries
       (id, name, author, description, created_at, schema_version, status,
        project_text, svg_text, parent_entry_id)
       VALUES ('p1', 'Parent', 'Alice', '', '2026-11-01T00:00:00.000Z', ?, 'public', ?, '<svg/>', NULL),
              ('c1', 'Child', 'Alice', '', '2026-11-01T00:00:01.000Z', ?, 'public', ?, '<svg/>', 'p1')`,
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Parent"),
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Child"),
    );
    const call = async (action: string, body: unknown) =>
      (
        await gallery.fetch(
          new Request(`https://gallery/${action}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
    const backup = await pagedStoreBackup((query) =>
      call("schema-backup", query),
    );
    sql.exec("DELETE FROM gallery_entries");
    await call("schema-restore", { backup });
    expect(
      sql
        .exec<{ id: string; parent_entry_id: string | null }>(
          "SELECT id, parent_entry_id FROM gallery_entries ORDER BY id",
        )
        .toArray(),
    ).toEqual([
      { id: "c1", parent_entry_id: "p1" },
      { id: "p1", parent_entry_id: null },
    ]);
  });

  it("keeps the circuits #2755 pinned as pins with a time, on restart and on restore (#2758)", async () => {
    const queries: string[] = [];
    const state = sqliteState(queries);
    const gallery = new GalleryDO(state);
    const sql = state.storage.sql;
    sql.exec(
      `INSERT INTO gallery_entries
       (id, name, author, description, created_at, schema_version, status,
        project_text, svg_text, pinned)
       VALUES ('flagged', 'Flagged', 'Alice', '', '2026-11-01T00:00:00.000Z', ?, 'public', ?, '<svg/>', 1),
              ('plain', 'Plain', 'Alice', '', '2026-11-01T00:00:01.000Z', ?, 'public', ?, '<svg/>', 0)`,
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Flagged"),
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Plain"),
    );
    const pins = () =>
      sql
        .exec<{ id: string; pinned: number; pinned_at: string | null }>(
          "SELECT id, pinned, pinned_at FROM gallery_entries ORDER BY id",
        )
        .toArray();
    // Restarting the store turns the flag into a pin time.
    new GalleryDO(state);
    const upgrade = queries.find((query) =>
      query.includes("UPDATE gallery_entries SET pinned_at = ?"),
    );
    expect(upgrade).toBeDefined();
    const plan = sql
      .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + upgrade, "2026-11-01")
      .toArray();
    expect(plan.map((step) => step.detail)).toContainEqual(
      expect.stringMatching(
        /^SEARCH gallery_entries USING .*INDEX .*pinned=\?/,
      ),
    );
    const [flagged, plain] = pins();
    expect(flagged).toMatchObject({ id: "flagged", pinned: 0 });
    expect(Date.parse(flagged!.pinned_at!)).not.toBeNaN();
    expect(plain).toEqual({ id: "plain", pinned: 0, pinned_at: null });

    // A backup taken before pin times restores its flagged circuit pinned.
    const call = async (action: string, body: unknown) =>
      (
        await gallery.fetch(
          new Request(`https://gallery/${action}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
    const backup = await pagedStoreBackup((query) =>
      call("schema-backup", query),
    );
    const legacy = {
      ...backup,
      tables: {
        ...backup.tables,
        galleryEntries: backup.tables.galleryEntries!.map((row) => {
          const { pinned_at: _pinnedAt, ...older } = row as Record<
            string,
            unknown
          >;
          return { ...older, pinned: older.id === "flagged" ? 1 : 0 };
        }),
      },
    };
    sql.exec("DELETE FROM gallery_entries");
    await call("schema-restore", { backup: legacy });
    const [restored, unpinned] = pins();
    expect(Date.parse(restored!.pinned_at!)).not.toBeNaN();
    expect(unpinned!.pinned_at).toBeNull();
  });

  it("rebuilds covering indexes and change triggers to include verified and round-trips verified in backups", async () => {
    const state = sqliteState();
    const gallery = new GalleryDO(state);
    const sql = state.storage.sql;
    // Simulate pre-verified covering indexes and change trigger.
    sql.exec("DROP INDEX idx_gallery_entries_feed_stats_wall");
    sql.exec(`CREATE INDEX idx_gallery_entries_feed_stats_wall
      ON gallery_entries(status, owner_user_id, author, netlistable,
        ai_generated, parent_entry_id, tags, curation_json, component_count,
        component_count_version, created_at, name, pinned_at, public_simulation)`);
    sql.exec("DROP INDEX idx_gallery_entries_card");
    sql.exec(`CREATE INDEX idx_gallery_entries_card
      ON gallery_entries(id, status, name, author, description, created_at,
        owner_user_id, schema_version, tags, curation_json, netlistable,
        preview_revision, preview_width, preview_height, component_count,
        component_count_version, ai_generated, simulation_check_json,
        parent_entry_id, pinned_at, highlighted, public_simulation,
        hidden_readings)`);
    sql.exec("DROP TRIGGER gallery_entry_changes_update");
    sql.exec(`CREATE TRIGGER gallery_entry_changes_update
      AFTER UPDATE OF id, name, hidden_readings ON gallery_entries
      BEGIN
        UPDATE gallery_change_counter SET seq = seq + 1 WHERE id = 1;
        INSERT OR REPLACE INTO gallery_entry_changes (entry_id, seq)
        VALUES (NEW.id, (SELECT seq FROM gallery_change_counter WHERE id = 1));
      END`);

    new GalleryDO(state);
    for (const indexName of [
      "idx_gallery_entries_feed_stats_wall",
      "idx_gallery_entries_card",
    ]) {
      const def = sql
        .exec<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
          indexName,
        )
        .one().sql;
      expect(def).toContain("verified");
    }
    const triggerDef = sql
      .exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'gallery_entry_changes_update'",
      )
      .one().sql;
    expect(triggerDef).toContain("verified");
    for (const trigger of [
      "gallery_entry_changes_update",
      "wall_gallery_entries_UPDATE",
    ]) {
      sql.exec("DROP TRIGGER " + trigger);
      sql.exec(
        "CREATE TRIGGER " +
          trigger +
          " AFTER UPDATE OF verified ON gallery_entries BEGIN SELECT 1; END",
      );
    }
    new GalleryDO(state);
    for (const name of [
      "gallery_entry_changes_update",
      "wall_gallery_entries_UPDATE",
    ]) {
      expect(
        sql
          .exec<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
            name,
          )
          .one().sql,
      ).toContain("open_circuit");
    }

    sql.exec(
      `INSERT INTO gallery_entries
       (id, name, author, description, created_at, schema_version, status,
        project_text, svg_text, verified)
       VALUES ('v1', 'Verified OTA', 'Alice', '', '2026-11-01T00:00:00.000Z', ?, 'public', ?, '<svg/>', 0),
              ('u1', 'Unverified OTA', 'Alice', '', '2026-11-01T00:00:01.000Z', ?, 'public', ?, '<svg/>', 0)`,
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Verified OTA"),
      CURRENT_PROJECT_FILE_VERSION,
      projectText("Unverified OTA"),
    );
    const call = async (action: string, body: unknown) =>
      (
        await gallery.fetch(
          new Request(`https://gallery/${action}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
    const initialChanges = (await call("entry-changes", { after: 0 })) as {
      latest: number;
    };
    sql.exec("UPDATE gallery_entries SET verified = 1 WHERE id = 'v1'");
    const delta = (await call("entry-changes", {
      after: initialChanges.latest,
    })) as {
      changes: Array<{ id: string; entry?: { verified?: boolean } }>;
    };
    expect(delta.changes).toEqual([
      expect.objectContaining({
        id: "v1",
        entry: expect.objectContaining({ verified: true }),
      }),
    ]);

    const backup = await pagedStoreBackup((query) =>
      call("schema-backup", query),
    );
    const legacyBackup = {
      ...backup,
      tables: {
        ...backup.tables,
        galleryEntries: (backup.tables.galleryEntries ?? []).map((row) => {
          const copy = { ...(row as Record<string, unknown>) };
          if (copy.id === "u1") delete copy.verified;
          return copy;
        }),
      },
    };
    sql.exec("DELETE FROM gallery_entries");
    await call("schema-restore", { backup: legacyBackup });
    expect(
      sql
        .exec<{ id: string; verified: number }>(
          "SELECT id, verified FROM gallery_entries ORDER BY id",
        )
        .toArray(),
    ).toEqual([
      { id: "u1", verified: 0 },
      { id: "v1", verified: 1 },
    ]);
  });
});
