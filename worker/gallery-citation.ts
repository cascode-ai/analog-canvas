import { confirmedDrawing } from "./open-circuit";
import type { EntryRow, SqlStorage } from "./gallery-store";
import { galleryRights } from "./usage-policy";
import { withTestbench, withoutTestbench } from "./gallery-testbench";

const escapes: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "{": "\\textbraceleft{}",
  "}": "\\textbraceright{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};
function tex(value: string) {
  return value.replace(
    /[\\{}$%&#_^~]/gu,
    (char) => escapes[char] ?? "\\" + char,
  );
}

export function drawingAuthors(
  rights: ReturnType<typeof galleryRights> | undefined,
) {
  if (!rights || !("revision" in rights) || !rights.scope.includes("drawing"))
    return [];
  const drawing = rights.drawing ?? rights;
  const authors = [drawing.author, ...(drawing.contributors ?? [])];
  if (rights.scope.includes("drawing-fix"))
    authors.push(rights.fix?.author ?? rights.author);
  return [...new Set(authors.filter(Boolean))];
}

function formatCitation(
  title: string,
  authors: string[],
  date: string,
  revisionId: string,
  url: string,
) {
  const year = date?.match(/^\d{4}/u)?.[0];
  const name = title.trim() || "Untitled circuit";
  const note = "Analog Canvas circuit revision " + revisionId;
  return {
    url,
    text: [authors.join(", "), name, year, note, url]
      .filter(Boolean)
      .join(". "),
    bibtex: [
      "@misc{canvas" + revisionId + ",",
      ...(authors.length
        ? [
            "  author = {" +
              authors.map((a) => "{" + tex(a) + "}").join(" and ") +
              "},",
          ]
        : []),
      "  title = {{" + tex(name) + "}},",
      ...(year ? ["  year = {" + year + "},"] : []),
      "  note = {" + note + "},",
      "  url = {" + url + "}",
      "}",
    ].join("\n"),
  };
}

type Drawing = Pick<
  EntryRow,
  | "name"
  | "project_text"
  | "testbench_text"
  | "open_circuit"
  | "public_simulation"
>;

// Resolve access and bytes in one synchronous store read. No version allocation.
export function readRevision(
  sql: SqlStorage,
  entryId: string,
  revisionId: string,
  origin: string,
) {
  const key = { entryId, revisionId };
  const current = sql
    .exec<Drawing>(
      "SELECT name,project_text,testbench_text,open_circuit,public_simulation FROM gallery_entries WHERE id=? AND status='public'",
      entryId,
    )
    .toArray()[0];
  if (!current) return Response.json({ ...key, status: "restricted" });
  const live = galleryRights(entryId, current.open_circuit);
  const retained = (
    row: Drawing,
    status: "current" | "previous",
    rights: ReturnType<typeof galleryRights>,
  ) => {
    if (
      !("revision" in rights) ||
      rights.revision !== revisionId ||
      !rights.scope.includes("drawing")
    )
      return;
    const url = origin + "/g/" + entryId + "/r/" + revisionId;
    return Response.json({
      ...key,
      status,
      rights,
      citation: formatCitation(
        row.name,
        drawingAuthors(rights),
        rights.date,
        revisionId,
        url,
      ),
      projectText:
        status === "current" && row.public_simulation === 1
          ? withTestbench(row.project_text, row.testbench_text)
          : withoutTestbench(row.project_text),
    });
  };
  const active = retained(current, "current", live);
  if (active) return active;
  const previous = sql
    .exec<Drawing>(
      "SELECT name,project_text,open_circuit FROM gallery_entry_versions WHERE entry_id=? ORDER BY version_no DESC LIMIT 1",
      entryId,
    )
    .toArray()[0];
  if (previous) {
    const prior = retained(
      previous,
      "previous",
      galleryRights(entryId, previous.open_circuit),
    );
    if (prior) return prior;
  }
  const known =
    live.mode !== "dataset" &&
    confirmedDrawing(current.open_circuit, revisionId);
  return Response.json({ ...key, status: known ? "pruned" : "unconfirmed" });
}
