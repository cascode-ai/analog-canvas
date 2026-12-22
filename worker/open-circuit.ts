import type { GalleryOrigin } from "./gallery-lineage";
import type { CircuitProject } from "@icm/model";
import { dedicationFor, citation } from "../apps/editor/src/open-circuit";
import { sha256Hex } from "@icm/derived";
import type { EntryRow } from "./gallery-store";

export function confirmed(
  body: object,
  user: { id: string; displayName: string },
  target: string,
  fixing = false,
) {
  const input = body as Record<string, unknown>;
  const proof = input.dedication as
    ReturnType<typeof dedicationFor> | undefined;
  if (
    !proof ||
    !Number.isSafeInteger(proof.time) ||
    proof.time > Date.now() + 30000 ||
    Date.now() - proof.time > 300000
  )
    return null;
  const expected = dedicationFor(input, user.id, target, proof.time);
  if (
    Object.entries(expected).some(
      ([key, value]) =>
        JSON.stringify(proof[key as keyof typeof proof]) !==
        JSON.stringify(value),
    )
  )
    return null;
  return {
    ...expected,
    // A reader may confirm a working copy, but can dedicate only the
    // correction. The original drawing and details keep their own grants.
    ...(fixing ? { scope: ["drawing-fix"] } : {}),
    byline: publicName(user.displayName),
    received: new Date().toISOString(),
  };
}
/** Why `confirmed` refused: the browser now holds another account's session,
 * or the confirmation is not a usable one. */
export function refused(body: object, user: { id: string }) {
  const publisher = (body as { dedication?: { publisher?: unknown } })
    .dedication?.publisher;
  return typeof publisher === "string" && publisher !== user.id
    ? Response.json({ error: "account-changed" }, { status: 409 })
    : Response.json(
        { error: "open-circuit-confirmation-required" },
        { status: 400 },
      );
}
export function publicName(name: string) {
  return name.includes("@") ? "Contributor" : name;
}
type Grant = NonNullable<ReturnType<typeof confirmed>> & {
  /** A details or correction grant also named a dedicated drawing. */
  hadDrawing?: true;
  sourceRevision?: string;
  contributors?: string[];
  revision: string;
  content: string;
};
export type Ledger = {
  legacyCredit?: {
    actor: string;
    revision: number;
    applied: number;
    empty: boolean;
    before: string;
  };
  sources?: GalleryOrigin[];
  original: string;
  /** Private inherited account, independent of the grant signer and later owner. */
  originalActor?: string | null;
  current: string | null;
  drawing?: string | null;
  details?: string | null;
  fix?: string | null;
  testbenches?: string | null;
  separate?: {
    scope: string;
    source: string;
    terms: string[];
    credit?: string;
    url?: string;
  }[];
  history: Grant[];
};
export function readLedger(value?: string | null): Ledger | null {
  return value ? JSON.parse(value) : null;
}

export function confirmedDrawing(
  value: string | null | undefined,
  revisionId: string,
) {
  const grant = readLedger(value)?.history.find(
    (g) => g.revision === revisionId,
  );
  return grant?.hadDrawing || grant?.scope.includes("drawing");
}

function rememberDrawing(ledger: Ledger) {
  if (!ledger.drawing) return;
  const active = ledger.history.find((g) => g.revision === ledger.current);
  if (active && !active.scope.includes("drawing")) active.hadDrawing = true;
}
export function recordGrant(
  prior: EntryRow,
  receipt: unknown,
  row = prior,
  preserveTestbench = false,
  sources: readonly GalleryOrigin[] = [],
) {
  if (!receipt) return prior.open_circuit ?? null;
  const grant = receipt as Grant;

  const ledger: Ledger = readLedger(prior.open_circuit) ?? {
    original: publicName(prior.author),
    current: null,
    drawing: null,
    details: null,
    fix: null,
    testbenches: null,
    history: [],
  };
  // A first update can still preserve the pre-transfer owner of an older
  // creation grant. Never reconstruct an earlier owner from a later update.
  if (
    !("originalActor" in ledger) &&
    (grant.target === "new" ||
      (ledger.history.length === 1 && ledger.history[0]?.target === "new"))
  )
    ledger.originalActor = prior.owner_user_id ?? null;
  if (sources.length)
    ledger.sources = Array.from(
      new Map(
        [...(ledger.sources ?? []), ...sources].map((source) => [
          JSON.stringify(source),
          source,
        ]),
      ).values(),
    );
  const revision = crypto.randomUUID();
  const details = [row.name, row.description];
  const content = sha256Hex(
    JSON.stringify(
      grant.scope.includes("drawing-fix")
        ? [prior.open_circuit ? ledger.current : null, row.project_text]
        : grant.scope.includes("drawing")
          ? [
              ...details,
              row.tags,
              row.project_text,
              grant.scope.includes("testbenches") ? row.testbench_text : null,
            ]
          : details,
    ),
  );
  rememberDrawing(ledger);
  ledger.current = revision;
  if (grant.scope.includes("details")) ledger.details = revision;
  if (grant.scope.includes("drawing-fix")) ledger.fix = revision;
  if (grant.scope.includes("drawing")) {
    ledger.drawing = revision;
    ledger.fix = null;
    if (!preserveTestbench)
      ledger.testbenches = grant.scope.includes("testbenches")
        ? revision
        : null;
  }
  ledger.history.push({ ...grant, revision, content });
  return JSON.stringify(ledger);
}
export function restoreLedger(entry: EntryRow, version: string | null) {
  const ledger = readLedger(entry.open_circuit);
  if (!ledger) return version;
  rememberDrawing(ledger);
  const restored = readLedger(version);
  for (const prior of restored?.history ?? [])
    if (!ledger.history.some((g) => g.revision === prior.revision))
      ledger.history.push(prior);
  ledger.sources = restored?.sources ?? [];
  ledger.separate = restored?.separate ?? [];
  ledger.current = restored?.current ?? null;
  ledger.drawing = restored?.drawing ?? null;
  ledger.details = restored?.details ?? null;
  ledger.fix = restored?.fix ?? null;
  ledger.testbenches = restored?.testbenches ?? null;
  return JSON.stringify(ledger);
}
export function grantLedger(value?: string | null) {
  const ledger = readLedger(value);
  return ledger?.legacyCredit?.empty && !ledger.history.length ? null : ledger;
}
export function rightsOf(value?: string | null) {
  const ledger = grantLedger(value);
  if (!ledger) return { mode: "legacy", license: null };
  const contributions = ledger.history.map((g) => ({
    revision: g.revision,
    author: publicName(g.byline),
    scope: g.scope,
    content: g.content,
    terms: g.terms,
    license: g.license,
    date: g.received,
    ...(g.sourceRevision ? { sourceRevision: g.sourceRevision } : {}),
    ...(g.contributors ? { contributors: g.contributors.map(publicName) } : {}),
  }));
  const origin = {
    originalAuthor: publicName(ledger.original),
    contributions,
    ...(ledger.separate?.length ? { separate: ledger.separate } : {}),
  };
  const active = contributions.find((g) => g.revision === ledger.current);
  const details = contributions.find((g) => g.revision === ledger.details);
  const fix = contributions.find((g) => g.revision === ledger.fix);
  const drawing = contributions.find((g) => g.revision === ledger.drawing);
  const testbenches = contributions.find(
    (g) => g.revision === ledger.testbenches,
  );
  return active
    ? {
        ...origin,
        ...active,
        scope: [
          ...new Set([
            ...active.scope,
            ...(drawing ? ["drawing"] : []),
            ...(details ? ["details"] : []),
            ...(fix ? ["drawing-fix"] : []),
            ...(testbenches ? ["testbenches"] : []),
          ]),
        ],
        ...(testbenches && testbenches !== active ? { testbenches } : {}),
        ...(details && details !== active ? { details } : {}),
        ...(fix && fix !== active ? { fix } : {}),
        ...(drawing && drawing !== active ? { drawing } : {}),
        mode: "open-circuit",
        citation,
        exclusions: [
          "third-party rights",
          "models",
          "attachments",
          "prior grants",
        ],
      }
    : { ...origin, mode: "legacy", license: null };
}

export function restricted(project: CircuitProject, sharing: boolean) {
  return !!(
    project.modelSources?.length ||
    project.componentAuthoringDrafts?.length ||
    project.source.files.some((f) => f.content || f.originalContent) ||
    (sharing &&
      project.simulationFolders.some(
        ({ input }) =>
          input.drafts?.length ||
          input.files.some(
            (file) =>
              /\.(?:lib|model|osdi|va|vams)$/iu.test(file.path) ||
              file.text.split(/[\r\n\u2028\u2029]/u).some((line) => {
                if (!/^\s*\.(?:model|lib)(?:\s|$)/iu.test(line)) return false;
                // A mounted dependency is supplied by the execution Profile. No model bytes travel.
                const mount = /^\s*\.lib\s+"([^"]+)"\s+[\w.-]+\s*$/iu.exec(
                  line,
                )?.[1];
                return (
                  !mount ||
                  !input.dependencies.some((dep) => dep.mountPath === mount)
                );
              }),
          ),
      ))
  );
}
export function repeated(row: EntryRow, grant: unknown) {
  return (
    !!grant &&
    readLedger(row.open_circuit)?.history.some(
      (g) => g.digest === (grant as Grant).digest,
    )
  );
}
