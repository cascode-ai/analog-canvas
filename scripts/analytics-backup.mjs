import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const BACKUP_PATH = "/api/analytics-sync/backup/v2";
const SQLITE_NAME = /^[a-z][a-z0-9_]*$/u;

function parseManifest(bytes) {
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString());
  } catch {
    throw new Error("Cannot parse the analytics backup manifest");
  }
  if (
    manifest?.format !== "canvas-analytics-backup-v2" ||
    !/^[a-f0-9-]{36}$/u.test(manifest.snapshot) ||
    !Array.isArray(manifest.schema) ||
    !manifest.tables ||
    !Object.entries(manifest.tables).every(
      ([table, rows]) =>
        SQLITE_NAME.test(table) && Number.isSafeInteger(rows) && rows >= 0,
    ) ||
    !Array.isArray(manifest.parts) ||
    !manifest.parts.every(
      (part, index) =>
        part.index === index &&
        Object.hasOwn(manifest.tables, part.table) &&
        Number.isSafeInteger(part.rows) &&
        part.rows > 0 &&
        Number.isSafeInteger(part.bytes) &&
        part.bytes > 0 &&
        /^[a-f0-9]{64}$/u.test(part.sha256),
    )
  ) {
    throw new Error("Invalid analytics backup manifest");
  }
  return manifest;
}

function matchesPart(part, bytes) {
  return (
    bytes?.length === part.bytes &&
    createHash("sha256").update(bytes).digest("hex") === part.sha256
  );
}

async function readIfPresent(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function publishFile(path, bytes, publish) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await publish(temporary, path);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

const partPath = (directory, part) =>
  join(directory, `part-${part.index}.json`);
const manifestPath = (directory) => join(directory, "manifest.json");

async function capture(origin, directory) {
  const endpoint = new URL(origin);
  if (
    (endpoint.protocol !== "https:" &&
      (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1")) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error(
      "Use the deployment's HTTPS origin or the local 127.0.0.1 origin",
    );
  }
  const token = process.env.PROJECT_SYNC_TOKEN;
  if (!token) throw new Error("PROJECT_SYNC_TOKEN is required for capture");
  const request = async (method, query = "") => {
    const response = await fetch(new URL(BACKUP_PATH + query, endpoint), {
      method,
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok)
      throw new Error(`Analytics backup HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const saved = await readIfPresent(manifestPath(directory));
  const manifestBytes = saved ?? (await request("POST"));
  const manifest = parseManifest(manifestBytes);
  if (!saved) await publishFile(manifestPath(directory), manifestBytes, link);
  for (const part of manifest.parts) {
    const path = partPath(directory, part);
    if (matchesPart(part, await readIfPresent(path))) continue;
    const query = new URLSearchParams({
      snapshot: manifest.snapshot,
      part: String(part.index),
    });
    const bytes = await request("GET", `?${query}`);
    if (!matchesPart(part, bytes))
      throw new Error(
        `Analytics backup part ${part.index} failed its checksum`,
      );
    await publishFile(path, bytes, rename);
  }
}

async function verify(directory) {
  const manifest = parseManifest(await readFile(manifestPath(directory)));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("BEGIN");
    for (const definition of manifest.schema) {
      if (!/^CREATE (TABLE|(?:UNIQUE )?INDEX)\b/iu.test(definition.sql))
        throw new Error("Unexpected SQL in analytics backup schema");
      db.prepare(definition.sql).run();
    }
    const schemaTables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all()
      .map(({ name }) => name);
    if (
      ![
        "visitors",
        "analytics_meta",
        "analytics_sync_meta",
        "analytics_outbox",
      ].every((table) => Object.hasOwn(manifest.tables, table)) ||
      schemaTables.join(",") !== Object.keys(manifest.tables).sort().join(",")
    ) {
      throw new Error(
        "Analytics backup manifest and schema have different or missing tables",
      );
    }
    const inserts = new Map(
      Object.keys(manifest.tables).map((table) => {
        const columns = db
          .prepare(`PRAGMA table_info("${table}")`)
          .all()
          .map(({ name }) => name);
        if (!columns.length || !columns.every((name) => SQLITE_NAME.test(name)))
          throw new Error(`Invalid analytics backup schema for ${table}`);
        const fields = columns.map((column) => `"${column}"`).join(", ");
        const statement = db.prepare(
          `INSERT INTO "${table}" (${fields}) VALUES (${columns.map(() => "?").join(", ")})`,
        );
        return [table, { columns, statement }];
      }),
    );
    for (const part of manifest.parts) {
      const bytes = await readIfPresent(partPath(directory, part));
      if (!matchesPart(part, bytes))
        throw new Error(
          `Analytics backup part ${part.index} is missing or corrupt`,
        );
      let rows;
      try {
        rows = JSON.parse(bytes.toString());
      } catch {
        throw new Error(`Invalid JSON in analytics backup part ${part.index}`);
      }
      if (!Array.isArray(rows) || rows.length !== part.rows)
        throw new Error(
          `Wrong row count in analytics backup part ${part.index}`,
        );
      const { columns, statement } = inserts.get(part.table);
      for (const row of rows) {
        if (
          !row ||
          Object.keys(row).length !== columns.length ||
          !columns.every((column) => Object.hasOwn(row, column))
        )
          throw new Error(`Invalid row in analytics backup part ${part.index}`);
        statement.run(...columns.map((column) => row[column]));
      }
    }
    for (const [table, expected] of Object.entries(manifest.tables)) {
      if (
        db.prepare(`SELECT COUNT(*) AS rows FROM "${table}"`).get().rows !==
        expected
      )
        throw new Error(`Wrong restored row count for ${table}`);
    }
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok")
      throw new Error("Analytics backup failed SQLite quick_check");
    db.exec("COMMIT");
    const visitors = db
      .prepare("SELECT value FROM analytics_meta WHERE key = 'visitor_total'")
      .get();
    const lifetimeVisitors = Number(visitors?.value);
    if (!Number.isSafeInteger(lifetimeVisitors) || lifetimeVisitors < 0)
      throw new Error(
        "Analytics backup is missing a valid lifetime visitor count",
      );
    console.log(
      JSON.stringify({
        snapshot: manifest.snapshot,
        capturedAt: manifest.capturedAt,
        parts: manifest.parts.length,
        rows: Object.values(manifest.tables).reduce(
          (sum, rows) => sum + rows,
          0,
        ),
        bytes: manifest.parts.reduce((sum, part) => sum + part.bytes, 0),
        lifetimeVisitors,
        tables: manifest.tables,
        restored: true,
      }),
    );
  } finally {
    db.close();
  }
}

try {
  const [command, first, second] = process.argv.slice(2);
  if (command === "capture" && first && second) {
    await capture(first, second);
    await verify(second);
  } else if (command === "verify" && first && !second) {
    await verify(first);
  } else {
    throw new Error(
      "Usage: node scripts/analytics-backup.mjs capture <origin> <private-directory> | verify <private-directory>",
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
