import { sha256Hex } from "@icm/derived";
import type { DurableObjectStateLike, SqlStorage } from "./worker";

const SNAPSHOT_LIFETIME_MS = 60 * 60 * 1000;
const MAX_PART_ROWS = 2_000;
const MAX_PART_BYTES = 8 * 1024 * 1024;
// Keep individual SQLite rows below the ceiling on both runtimes.
const STORAGE_BLOCK_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

type Part = {
  index: number;
  table: string;
  rows: number;
  bytes: number;
  sha256: string;
};

type Manifest = {
  format: "canvas-analytics-backup-v2";
  snapshot: string;
  capturedAt: string;
  expiresAt: number;
  schema: { name: string; sql: string }[];
  tables: Record<string, number>;
  parts: Part[];
};

export function analyticsBackupSchema(sql: SqlStorage, tables: string[]) {
  return sql
    .exec<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE tbl_name IN (${tables.map(() => "?").join(",")}) AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
      ...tables,
    )
    .toArray();
}

class OversizedBackupRow extends Error {}

/** One temporary, immutable export. Only the capture reads the live tables. */
export class AnalyticsBackups {
  private readonly sql: SqlStorage;

  constructor(
    private readonly storage: DurableObjectStateLike["storage"],
    private readonly tables: string[],
  ) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS analytics_backup_manifest (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        body TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS analytics_backup_blocks (
        part INTEGER NOT NULL,
        offset INTEGER NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY (part, offset)
      ) WITHOUT ROWID
    `);
    const previous = this.readManifest();
    if (previous && previous.expiresAt <= Date.now())
      this.storage.transactionSync(() => this.clear());
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "POST") return this.capture();
    const query = new URL(request.url).searchParams;
    const manifest = this.activeManifest();
    if (!manifest || query.get("snapshot") !== manifest.snapshot)
      return Response.json(
        { error: "backup-snapshot-not-found" },
        { status: 404 },
      );
    if (request.method === "DELETE") {
      this.storage.transactionSync(() => this.clear());
      return new Response(null, { status: 204 });
    }
    const index = query.get("part");
    const part =
      index && /^(0|[1-9][0-9]*)$/u.test(index)
        ? manifest.parts[Number(index)]
        : undefined;
    if (!part)
      return Response.json({ error: "backup-part-not-found" }, { status: 404 });
    const blocks = this.sql
      .exec<{ body: ArrayBuffer }>(
        "SELECT body FROM analytics_backup_blocks WHERE part = ? ORDER BY offset",
        part.index,
      )
      .toArray();
    if (
      blocks.reduce((bytes, block) => bytes + block.body.byteLength, 0) !==
      part.bytes
    )
      return Response.json(
        { error: "backup-part-incomplete" },
        { status: 500 },
      );
    return new Response(new Blob(blocks.map(({ body }) => body)), {
      headers: { "content-type": "application/json" },
    });
  }

  async expire(): Promise<void> {
    const current = this.activeManifest();
    if (current) {
      await this.storage.setAlarm(current.expiresAt);
    } else {
      this.storage.transactionSync(() => this.clear());
    }
  }

  private activeManifest(): Manifest | undefined {
    const manifest = this.readManifest();
    if (manifest && manifest.expiresAt > Date.now()) return manifest;
  }

  private readManifest(): Manifest | undefined {
    const stored = this.sql
      .exec<{ body: string }>("SELECT body FROM analytics_backup_manifest")
      .toArray()[0];
    if (stored) return JSON.parse(stored.body) as Manifest;
  }

  private clear(): void {
    this.sql.exec("DELETE FROM analytics_backup_blocks");
    this.sql.exec("DELETE FROM analytics_backup_manifest");
  }

  private async capture(): Promise<Response> {
    const previous = this.readManifest();
    if (previous) {
      if (previous.expiresAt > Date.now()) return Response.json(previous);
      this.storage.transactionSync(() => this.clear());
    }
    const expiresAt = Date.now() + SNAPSHOT_LIFETIME_MS;
    // Schedule cleanup before storing any copy, even if the caller disconnects.
    await this.storage.setAlarm(expiresAt);
    try {
      return this.storage.transactionSync(() => {
        const concurrent = this.activeManifest();
        if (concurrent) return Response.json(concurrent);
        this.clear();
        const manifest: Manifest = {
          format: "canvas-analytics-backup-v2",
          snapshot: crypto.randomUUID(),
          capturedAt: new Date().toISOString(),
          expiresAt,
          schema: analyticsBackupSchema(this.sql, this.tables),
          tables: {},
          parts: [],
        };
        for (const table of this.tables)
          manifest.tables[table] = this.captureTable(table, manifest.parts);
        this.sql.exec(
          "INSERT INTO analytics_backup_manifest VALUES (1, ?)",
          JSON.stringify(manifest),
        );
        return Response.json(manifest, { status: 201 });
      });
    } catch (error) {
      if (error instanceof OversizedBackupRow)
        return Response.json(
          { error: "backup-row-too-large" },
          { status: 413 },
        );
      throw error;
    }
  }

  private captureTable(table: string, parts: Part[]): number {
    let rows: string[] = [];
    let bytes = 2; // The JSON array brackets.
    let rowCount = 0;
    const flush = () => {
      if (!rows.length) return;
      const body = `[${rows.join(",")}]`;
      const payload = encoder.encode(body);
      const index = parts.length;
      for (
        let offset = 0;
        offset < payload.length;
        offset += STORAGE_BLOCK_BYTES
      ) {
        this.sql.exec(
          "INSERT INTO analytics_backup_blocks VALUES (?, ?, ?)",
          index,
          offset,
          payload.slice(offset, offset + STORAGE_BLOCK_BYTES).buffer,
        );
      }
      parts.push({
        index,
        table,
        rows: rows.length,
        bytes,
        sha256: sha256Hex(body),
      });
      rows = [];
      bytes = 2;
    };
    for (const row of this.sql.exec<unknown>(`SELECT * FROM "${table}"`)) {
      const json = JSON.stringify(row);
      const rowBytes = encoder.encode(json).length;
      if (rowBytes + 2 > MAX_PART_BYTES) throw new OversizedBackupRow();
      if (
        rows.length === MAX_PART_ROWS ||
        bytes + rowBytes + 1 > MAX_PART_BYTES
      )
        flush();
      bytes += rowBytes + (rows.length ? 1 : 0);
      rows.push(json);
      rowCount++;
    }
    flush();
    return rowCount;
  }
}
