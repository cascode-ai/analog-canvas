import { sha256Hex } from "@icm/derived";
import { drawingAuthors } from "./gallery-citation";
import { publicName } from "./open-circuit";
import { galleryRights } from "./usage-policy";
import type { EntryRow, SqlStorage } from "./gallery-store";

export interface SocialPreview {
  title: string;
  credit: string;
  version: string;
  svg: string | undefined;
}

export function socialPreview(sql: SqlStorage, id: string, image: boolean) {
  const row = sql
    .exec<
      Pick<
        EntryRow,
        "name" | "author" | "open_circuit" | "preview_revision"
      > & { svg?: string; available: number }
    >(
      `SELECT name,author,open_circuit,preview_revision, octet_length(svg_text) BETWEEN 1 AND 1500000 AS available
${image ? ", svg_text AS svg" : ""}
FROM gallery_entries WHERE id=? AND status='public'`,
      id,
    )
    .toArray()[0];
  if (!row) return Response.json(null, { status: 404 });
  const rights = galleryRights(id, row.open_circuit);
  const credit =
    ("credit" in rights ? rights.credit : drawingAuthors(rights).join(", ")) ||
    publicName(row.author);
  const version = row.available
    ? sha256Hex(JSON.stringify(["v1", row.preview_revision, row.name, credit]))
    : "";
  return Response.json({
    title: row.name,
    credit,
    version,
    svg: row.svg,
  } satisfies SocialPreview);
}
