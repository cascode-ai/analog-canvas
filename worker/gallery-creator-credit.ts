import { sha256Hex } from "@icm/derived";
import { AI_SEATS } from "./auth";
import type { DurableObjectStateLike, SqlStorage } from "./gallery-store";
import { humanProviders } from "./gallery-store-credit";
import { type Ledger, readLedger, publicName } from "./open-circuit";
import { locallyOwnedResources } from "./resource-ownership";

type Row = {
  id: string;
  revision: number;
  owner_user_id: string | null;
  human: number;
  author: string;
  open_circuit: string | null;
  parent_entry_id: string | null;
  inherited: number;
  ai_generated: number;
  /** Bylines of the kept earlier versions, as a JSON array. */
  versions: string;
  /** Another seat recorded a change: a possible take-over (#1499). */
  seat_edited: number;
};
const seatIds = AI_SEATS.map(({ userId }) => "'" + userId + "'").join(",");
function rows(sql: SqlStorage, key: string, page: boolean) {
  return sql
    .exec<Row>(
      `SELECT e.id,e.author,e.owner_user_id,e.open_circuit,e.parent_entry_id,c.seq AS revision,
  e.submitter_provider IN ${humanProviders} AS human,e.ai_generated,
  EXISTS(SELECT 1 FROM gallery_entries p WHERE p.id=e.parent_entry_id AND p.owner_user_id=e.owner_user_id AND p.status='public') AS inherited,
  (SELECT json_group_array(v.author) FROM gallery_entry_versions v WHERE v.entry_id=e.id) AS versions,
  EXISTS(SELECT 1 FROM entry_fixes f WHERE f.entry_id=e.id AND f.editor_id IN (${seatIds}) AND f.editor_id<>e.owner_user_id) AS seat_edited
  FROM gallery_entries e JOIN gallery_entry_changes c ON c.entry_id=e.id
  WHERE e.id ${page ? ">" : "="} ? AND e.status='public' AND ${locallyOwnedResources(sql, "e.id")}
  ORDER BY e.id LIMIT ${page ? 31 : 1}`,
      key,
    )
    .toArray();
}

// A seat's legacy work qualifies only when nothing suggests another seat
// made or took it over: the AI mark, the seat's own byline on the work and
// every kept version, and no other seat's fix or grant.
function seatOnly(row: Row, ledger: Ledger | null) {
  const seat = AI_SEATS.find(({ userId }) => userId === row.owner_user_id);
  if (!seat) return false;
  const names = [seat.displayName, seat.formerName];
  const otherSeat = (id: unknown) =>
    id !== seat.userId && AI_SEATS.some(({ userId }) => userId === id);
  return (
    row.ai_generated === 1 &&
    names.includes(row.author) &&
    (JSON.parse(row.versions) as string[]).every((name) =>
      names.includes(name),
    ) &&
    !row.seat_edited &&
    !ledger?.history.some((grant) =>
      otherSeat((grant as { publisher?: unknown }).publisher),
    )
  );
}

function evidence(row: Row) {
  const ledger = readLedger(row.open_circuit);
  if (ledger?.history[0]?.target === "new") return "creation";
  if (ledger?.legacyCredit) return "recorded";
  const seat = AI_SEATS.some(({ userId }) => userId === row.owner_user_id);
  if (
    // Only propose repairs that can restore the exact input bytes.
    (row.open_circuit !== null &&
      JSON.stringify(ledger) !== row.open_circuit) ||
    !row.owner_user_id ||
    (seat ? !seatOnly(row, ledger) : !row.human) ||
    (ledger && "originalActor" in ledger)
  )
    return "unresolved";
  if (row.parent_entry_id) return row.inherited ? "inherited" : "unresolved";
  return seat ? "seat" : "human";
}
const invalid = () =>
  Response.json({ error: "invalid-request" }, { status: 400 });
const conflict = () =>
  Response.json({ error: "credit-conflict" }, { status: 409 });
const key = /^[A-Za-z0-9_-]{1,100}$/u;

// Only an explicit Owner command can stamp an origin's existing attribution.
// The receipt travels with the publication and disappears with the work.
export function creatorCredit(
  state: DurableObjectStateLike,
  body: Record<string, unknown>,
) {
  const sql = state.storage.sql;
  if (typeof body.after === "string") {
    if (body.after && !key.test(body.after)) return invalid();
    const page = rows(sql, body.after, true);
    return Response.json({
      rows: page.slice(0, 30).map((row) => ({
        id: row.id,
        revision: row.revision,
        evidence: evidence(row),
      })),
      next: page.length > 30 ? page[29]!.id : null,
    });
  }
  const { id, revision, action } = (body.command ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof id !== "string" ||
    !key.test(id) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    (action !== "apply" && action !== "rollback")
  )
    return invalid();
  return state.storage.transactionSync(() => {
    const row = rows(sql, id, false)[0];
    if (!row) return conflict();
    const kind = evidence(row);
    const ledger: Ledger = readLedger(row.open_circuit) ?? {
      original: publicName(row.author),
      current: null,
      history: [],
    };
    const receipt = ledger.legacyCredit;
    if (receipt && receipt.applied !== row.revision) return conflict();
    if (action === "apply" && receipt?.revision === revision)
      return Response.json({ id, revision: row.revision });
    if (row.revision !== revision) return conflict();
    let value: string | null;
    if (action === "apply") {
      if (kind !== "human" && kind !== "inherited" && kind !== "seat")
        return conflict();
      // The entry change trigger advances this counter once in our transaction.
      const applied = sql
        .exec<{ seq: number }>(
          "SELECT seq+1 AS seq FROM gallery_change_counter WHERE id=1",
        )
        .one().seq;
      ledger.legacyCredit = {
        applied,
        actor: row.owner_user_id!,
        revision,
        empty: row.open_circuit === null,
        before: sha256Hex(JSON.stringify(ledger)),
      };
      value = JSON.stringify(ledger);
    } else {
      if (!receipt || kind !== "recorded") return conflict();
      delete ledger.legacyCredit;
      const prior = JSON.stringify(ledger);
      if (sha256Hex(prior) !== receipt.before) return conflict();
      value = receipt.empty ? null : prior;
    }
    sql.exec("UPDATE gallery_entries SET open_circuit=? WHERE id=?", value, id);
    const current = rows(sql, id, false)[0]!.revision;
    if (action === "apply" && current !== ledger.legacyCredit?.applied)
      throw Error("Unexpected credit revision");
    return Response.json({ id, revision: current });
  });
}
