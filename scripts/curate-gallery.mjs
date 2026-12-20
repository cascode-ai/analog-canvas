/** Validate a visual audit by default; --apply explicitly writes metadata only. */
import { readFile, mkdir, appendFile } from "node:fs/promises";
import path from "node:path";
import { apiToken, missingApiToken } from "./api-token.mjs";
import {
  GALLERY_CONCEPTS,
  writableGalleryPlatformClassification,
} from "../apps/editor/src/gallery-concepts.ts";
const args = process.argv.slice(2);
const value = (key) => {
  const index = args.indexOf(key);
  if (index < 0) return undefined;
  const next = args[index + 1];
  if (!next || next.startsWith("--"))
    throw new Error(`Missing value for ${key}.`);
  return next;
};
const reportPath = args.includes("--report") ? value("--report") : null;
const revertPath = args.includes("--revert") ? value("--revert") : null;
if (!reportPath === !revertPath)
  throw new Error(
    "Use --report <review.json> or --revert <receipt.jsonl>. Default is validation only.",
  );
const report = reportPath
  ? JSON.parse(await readFile(reportPath, "utf8"))
  : revertReport(await readFile(revertPath, "utf8"));

/**
 * Classification-only items that restore each applied classification's
 * before state, pinned to the revision its write produced, so an entry
 * changed since is skipped.
 */
function revertReport(text) {
  const records = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const written = new Map(
    records
      .filter(
        (r) =>
          r.status === "before-write" && r.update?.classification !== undefined,
      )
      .map((r) => [r.id, r.before]),
  );
  const entries = records
    .filter((r) => r.status === "applied" && written.has(r.id))
    .map(({ id, after }) => ({
      id,
      previewRevision: after.entry.previewRevision,
      curationRevision: after.entry.curationRevision,
      classification: written.get(id).platformClassification ?? null,
    }));
  return { total: entries.length, entries };
}
const taxonomy = JSON.parse(
  await readFile(
    new URL("../config/gallery-taxonomy.json", import.meta.url),
    "utf8",
  ),
);
// The taxonomy's canonical tags (#2756).
const knownTags = new Set(GALLERY_CONCEPTS.map((concept) => concept.tag));
const ids = new Set();
// A classification-only item writes a platform classification (or null to
// remove it) and nothing else; it pins the curation revision it was made at.
const classificationOnly = (item) =>
  item.classification !== undefined &&
  item.tags === undefined &&
  item.addTags === undefined;
for (const item of report.entries) {
  if (ids.has(item.id) || !item.id || !item.previewRevision)
    throw new Error(`Invalid/duplicate entry: ${item.id}`);
  ids.add(item.id);
  if (
    item.classification !== undefined &&
    item.classification !== null &&
    !writableGalleryPlatformClassification(item.classification)
  )
    throw new Error(`Invalid classification: ${item.id}`);
  if (classificationOnly(item)) {
    if (
      !Number.isSafeInteger(item.curationRevision) ||
      item.issues !== undefined
    )
      throw new Error(`Invalid classification item: ${item.id}`);
    continue;
  }
  if (item.imageReviewed !== true)
    throw new Error(`Unreviewed entry: ${item.id}`);
  const hasTags = Array.isArray(item.tags);
  const hasAddTags = Array.isArray(item.addTags);
  if (hasTags === hasAddTags)
    throw new Error(`Specify either tags or addTags: ${item.id}`);
  const checkedTags = hasTags ? item.tags : item.addTags;
  if (
    checkedTags.length > 12 ||
    (hasAddTags && checkedTags.length === 0) ||
    new Set(checkedTags).size !== checkedTags.length ||
    checkedTags.some((tag) => !knownTags.has(tag))
  )
    throw new Error(`Invalid tags: ${item.id}`);
  if (item.preserveAttention === true) {
    if (
      item.issues !== undefined &&
      (!Array.isArray(item.issues) || item.issues.length > 0)
    )
      throw new Error(`Invalid findings: ${item.id}`);
  } else if (
    !Array.isArray(item.issues) ||
    item.issues.some(
      (issue) =>
        !taxonomy.issueKinds.includes(issue.kind) ||
        !issue.detail?.trim() ||
        issue.detail.length > 500,
    )
  ) {
    throw new Error(`Invalid findings: ${item.id}`);
  }
}
if (ids.size !== report.total)
  throw new Error(`Incomplete review: ${ids.size}/${report.total}`);
console.log(
  JSON.stringify({
    reviewed: ids.size,
    needsAttention: report.entries.filter(
      (e) => e.preserveAttention !== true && (e.issues?.length ?? 0) > 0,
    ).length,
    classifications: report.entries.filter(
      (e) => e.classification !== undefined,
    ).length,
    mode: args.includes("--apply") ? "apply" : "validate-only",
  }),
);
if (args.includes("--apply")) {
  const cookieFile = args.includes("--cookie-file")
    ? value("--cookie-file")
    : null;
  const tokenFile = args.includes("--token-file")
    ? value("--token-file")
    : null;
  const inlineToken = args.includes("--token") ? value("--token") : null;
  if (cookieFile && (tokenFile || inlineToken))
    throw new Error(
      "Use either --cookie-file or --token/--token-file, not both.",
    );
  const explicitToken = inlineToken
    ? inlineToken.trim()
    : tokenFile
      ? (await readFile(tokenFile, "utf8")).trim()
      : null;
  const envToken = !cookieFile && !explicitToken ? apiToken() : null;
  const token = explicitToken || envToken;
  const originArg = args.includes("--origin") ? value("--origin") : null;
  const receipt = args.includes("--receipt") ? value("--receipt") : null;
  if (!originArg || !receipt)
    throw new Error(
      "Apply requires --origin and --receipt. Keep the receipt as a before/after backup.",
    );
  if (!cookieFile && !token)
    throw new Error(
      `${missingApiToken()} Or pass --cookie-file, --token or --token-file.`,
    );
  const origin = new URL(originArg).origin;
  if (!origin.startsWith("https://") && !origin.startsWith("http://127.0.0.1:"))
    throw new Error("Use HTTPS or loopback.");
  const cookie = cookieFile
    ? (await readFile(cookieFile, "utf8")).trim()
    : null;
  const authHeaders = token
    ? { Authorization: `Bearer ${token}` }
    : { Cookie: cookie, Origin: origin };
  const concurrencyRaw = args.includes("--concurrency")
    ? Number(value("--concurrency"))
    : 1;
  const concurrency = Math.max(
    1,
    Math.min(
      10,
      Number.isFinite(concurrencyRaw) ? Math.floor(concurrencyRaw) : 1,
    ),
  );
  await mkdir(path.dirname(receipt), { recursive: true });
  let receiptChain = Promise.resolve();
  const logReceipt = (record) => {
    receiptChain = receiptChain.then(() =>
      appendFile(receipt, JSON.stringify(record) + "\n"),
    );
    return receiptChain;
  };
  let applied = 0,
    skipped = 0,
    conflicts = 0;
  let cursor = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && cursor < report.entries.length) {
      const item = report.entries[cursor++];
      try {
        const response = await fetch(
          `${origin}/api/gallery/${item.id}?summary=1`,
          {
            headers: cookie ? { Cookie: cookie } : {},
          },
        );
        if (!response.ok)
          throw new Error(`Read failed ${item.id}: ${response.status}`);
        const { entry } = await response.json();
        const existingTags = Array.isArray(entry.tags) ? entry.tags : [];
        const onlyClassification = classificationOnly(item);
        let nextTags;
        if (onlyClassification) {
          nextTags = existingTags;
        } else if (Array.isArray(item.addTags)) {
          const toAdd = item.addTags.filter(
            (tag) => !existingTags.includes(tag),
          );
          if (existingTags.length + toAdd.length > 12) {
            await logReceipt({
              id: item.id,
              status: "tags-full",
              existingCount: existingTags.length,
              addCount: toAdd.length,
            });
            conflicts++;
            continue;
          }
          nextTags =
            toAdd.length === 0 ? existingTags : [...existingTags, ...toAdd];
        } else {
          nextTags = item.tags;
        }
        const preserveAttention =
          onlyClassification || item.preserveAttention === true;
        const attention = preserveAttention
          ? undefined
          : item.issues.length
            ? { status: "needs-attention", issues: item.issues }
            : null;
        const tagsMatch =
          JSON.stringify(existingTags) === JSON.stringify(nextTags);
        const attentionMatch =
          preserveAttention ||
          JSON.stringify(entry.attention ?? null) === JSON.stringify(attention);
        const classificationMatch =
          item.classification === undefined ||
          JSON.stringify(entry.platformClassification ?? null) ===
            JSON.stringify(item.classification);
        if (
          tagsMatch &&
          attentionMatch &&
          classificationMatch &&
          entry.previewRevision === item.previewRevision
        ) {
          skipped++;
          continue;
        }
        const additiveTagOnly =
          Array.isArray(item.addTags) && preserveAttention;
        const expectedRevision = onlyClassification
          ? item.curationRevision
          : additiveTagOnly
            ? (item.curationRevision ?? entry.curationRevision ?? 0)
            : (item.curationRevision ?? 0);
        if (
          entry.previewRevision !== item.previewRevision ||
          (entry.curationRevision ?? 0) !== expectedRevision
        ) {
          await logReceipt({ id: item.id, status: "changed-since-review" });
          conflicts++;
          continue;
        }
        const update = {
          ...(onlyClassification ? {} : { tags: nextTags }),
          ...(preserveAttention ? {} : { attention }),
          ...(item.classification !== undefined
            ? { classification: item.classification }
            : {}),
          expectedPreviewRevision: item.previewRevision,
          expectedCurationRevision: expectedRevision,
          source: "visual-audit",
        };
        // Save the original metadata before attempting the write, so interrupted runs remain recoverable.
        await logReceipt({
          id: item.id,
          status: "before-write",
          before: entry,
          update,
        });
        const written = await fetch(
          `${origin}/api/gallery/${item.id}/curation`,
          {
            method: "PATCH",
            headers: {
              ...authHeaders,
              "content-type": "application/json",
            },
            body: JSON.stringify(update),
          },
        );
        if (written.status === 409) {
          conflicts++;
          await logReceipt({ id: item.id, status: "conflict" });
          continue;
        }
        if (!written.ok)
          throw new Error(`Write failed ${item.id}: ${written.status}`);
        await logReceipt({
          id: item.id,
          status: "applied",
          after: await written.json(),
        });
        applied++;
      } catch (error) {
        failure ??= error;
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await receiptChain;
  if (failure) throw failure;
  console.log(JSON.stringify({ applied, skipped, conflicts }));
}
