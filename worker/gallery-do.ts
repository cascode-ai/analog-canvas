import { socialPreview } from "./gallery-store-social";
import { readRevision } from "./gallery-citation";
import { copyEntry } from "./gallery-lineage";
import { installShelf, shelfLayout } from "./shelf-layout";
import {
  publicationStoreOperation,
  publicationWireOperation,
  CHECKED_REVIEW_SUBMIT,
} from "./gallery-publication-protocol";
import {
  maintenanceCommand,
  maintenanceState,
} from "./gallery-maintenance-command";
import {
  submissionCommand,
  type SubmissionReceipt,
} from "./gallery-submission-command";
import {
  publicationCommand,
  publicationFingerprint,
  publicationProjectBindings,
  type PublicationReceipt,
} from "./gallery-publication-command";
// Community example gallery: publish-first with an admin recycle bin.
//
// Trust boundary: the only accepted input is Project JSON that passes the
// strict protocol boundary (`parseProject`, rolling-window upgrade applied).
// Everything served back — canonical Project text and the preview SVG — is
// derived server-side from that validated model; no client-supplied markup
// is ever stored or echoed. Signing in is the whole publishing gate: any
// signed-in account publishes straight to the wall, and every entry records
// the submitting account's email and provider so it stays traceable. An
// admin session can reject with an author-visible reason, recycle (soft,
// restorable), hard-delete from the bin only, and batch re-serialize every
// entry to keep
// long-lived records inside the rolling schema window. Previews are stored
// independently so browsing survives an entry the current window can no
// longer open.

import { prepareLikeCommand, applyLikeCommand } from "./gallery-like-command";
import {
  type DurableObjectStateLike,
  type SqlStorage,
  svgPreviewDimensions,
} from "./gallery-store";
import { lifecycleCommand } from "./gallery-lifecycle-command";
import {
  cardCredits,
  circuitTree,
  contributorActors,
  contributorCountsByActor,
  portfolioInsights,
  portfolioWorks,
  previewCounts,
  technicalCredit,
  ownedWorks,
} from "./gallery-store-credit";
import { reviewCommand } from "./gallery-review-command";
import {
  SOL_FROM_ASTRA_MIGRATION,
  moveSolFromAstra,
  renameOwner,
  syncAiSeatBylines,
} from "./gallery-store-bylines";
import {
  allIds,
  galleryProjectFormat,
  galleryProjectFormatByDigest,
  projectFormatWriterKey,
  labelLooksRead,
  labelLooksStore,
  moveStoredTestbenches,
  publishLegacySimulation,
  netlistSources,
  refreshNetlistable,
  schemaConverge,
} from "./gallery-store-maintenance";
import {
  circuitStats,
  galleryStats,
  installTransistorCounts,
  recountTransistors,
  refreshTransistorCounts,
} from "./gallery-store-stats";
import { entryChanges, installEntryChanges } from "./gallery-store-changes";
import { managedPresentationInStore } from "./gallery-presentation";
import {
  authorCounts,
  catalog,
  hasPublicVerified,
  list,
  ownerData,
  tagCounts,
  toggleLike,
  installSearchRevision,
  type GalleryWallStatistics,
} from "./gallery-store-wall";
import {
  cloudProjectCreate,
  cloudProjectDelete,
  cloudProjectFavorite,
  cloudProjectList,
  cloudProjectOpen,
  cloudProjectPreview,
  cloudProjectPreviewStore,
  cloudProjectUpdate,
  cloudProjectVersions,
} from "./gallery-store-cloud-projects";
import {
  aiSeatEntries,
  contributions,
  entry,
  recordView,
  importEntry,
  mine,
  preview,
  previewAccess,
  quota,
  replaceEntry,
  submit,
  updateEntry,
  updateEntryDetails,
} from "./gallery-store-entries";
import {
  boardChange,
  boardCreate,
  boardEntries,
  boardPreview,
  boardRead,
  mainBoardId,
  entryPreview,
  forgetBoardAccount,
  installBoards,
} from "./gallery-store-boards";
import {
  curate,
  deleteAccount,
  deleteEntry,
  recycleDuplicates,
  recycled,
  reject,
  rejected,
  setStatus,
} from "./gallery-store-moderation";
import {
  deleteOrphanGalleryData,
  pruneGalleryEntryVersions,
  restoreVersion,
  version,
  versions,
  publicVersionPreview,
  reviewVersionPreviews,
} from "./gallery-store-versions";
import {
  installBackupRevisions,
  schemaBackup,
  schemaRestore,
} from "./gallery-store-backup";
import {
  GalleryRevisionCache,
  installWallRevisions,
  wallStatisticsRevision,
} from "./gallery-store-wall-cache";
import {
  comparisonCount,
  comparisonPart,
  importComparison,
  installComparisons,
  listComparisons,
} from "./gallery-store-comparisons";
import {
  entryReviews,
  installReviews,
  resolveReview,
  retagReview,
  reviewIssues,
  reviewPeople,
  reviewQueue,
  submitReview,
  submitReviewReply,
} from "./gallery-store-reviews";
import { installFixes } from "./gallery-store-fixes";
import {
  bookmarks,
  installBookmarks,
  toggleBookmark,
} from "./gallery-store-bookmarks";
import {
  deleteReference,
  installReferences,
  removeOrphanReferences,
  readReference,
  setReference,
} from "./gallery-store-references";
import {
  RegionalProjectDO,
  type ProjectRegionConfig,
} from "./regional-projects";
import { includesProjectOwner, projectExpansion } from "./project-region-scope";
import { creatorCredit } from "./gallery-creator-credit";
import { countScheduledChanges } from "./resource-replica";
import { locallyOwnedResources } from "./resource-ownership";
import { isRecord } from "./gallery-store";
import {
  installRetiredAccounts,
  retireAccount,
  retiredAccount,
  validAccountId,
} from "./retired-accounts";
import { installDiscovery, refreshDiscovery } from "./gallery-store-discovery";
import {
  installClassification,
  refreshClassification,
} from "./gallery-store-classification";
import { installGalleryCards, refreshGalleryCards } from "./gallery-store-card";
import {
  galleryCardModel,
  type GalleryCardModelEnv,
} from "./gallery-card-model";
import {
  currentGalleryCardEvidence,
  galleryCardCoverage,
  galleryCardReplicaJobs,
  migrateNativeGalleryCardJobs,
  refreshGalleryCardModels,
  requeueAhujaWorkingPoint,
  savedGalleryCardAnswer,
  storeGalleryCardReceipt,
} from "./gallery-store-card-model";
import {
  installSimulationChecks,
  nextSimulationCheck,
  queueSimulationChecks,
  recordLocalSimulationCheck,
  recordSimulationCheck,
  simulationCheckInput,
  simulationCheckInputs,
  simulationCheckProgress,
} from "./gallery-store-simulation-checks";

const TOKENZHANG_BYLINE_MIGRATION = "2026-08-26-tokenzhang-to-zhishuai-zhang";
const TOKENZHANG_BYLINE = "Zhishuai Zhang";
const MAGIC_LI_BYLINE_MIGRATION = "2026-09-19-3187863239-netizen-to-magic-li";
const MAGIC_LI_LEGACY_BYLINE = "3187863239-netizen";
const MAGIC_LI_BYLINE = "Magic Li";
const VERSION_RETENTION_MIGRATION = "2026-11-15-gallery-version-retention-1";
const PREVIEW_DIMENSIONS_MIGRATION = "2026-09-02-gallery-preview-dimensions";

/**
 * Storage-only Durable Object: it owns the schema and dispatches each
 * operation to the gallery-store*.ts modules. Policy lives in
 * `routeGalleryRequest` (gallery.ts) and the route modules it calls.
 */
export class GalleryDO {
  private cardModelWork:
    | {
        historical: boolean;
        promise: ReturnType<typeof refreshGalleryCardModels>;
      }
    | undefined;
  private readonly regionalProjects: RegionalProjectDO | undefined;
  private readonly sql: SqlStorage;
  private readonly reuseCache = new GalleryRevisionCache<
    Record<string, number>
  >(wallStatisticsRevision);
  private readonly wallStatisticsCache =
    new GalleryRevisionCache<GalleryWallStatistics>(wallStatisticsRevision);
  private readonly hasVerifiedCache = new GalleryRevisionCache<boolean>(
    wallStatisticsRevision,
  );
  // Keep only the serialized vectors, never profiles. Allow 50k actors
  // at ~120 characters each without raising other wall caches' limits.
  // Additions can lag ten minutes. Withdrawals advance the wall revision.
  private readonly contributorCountsCache = new GalleryRevisionCache<string>(
    (sql) =>
      wallStatisticsRevision(sql) + ":" + Math.floor(Date.now() / 600_000),
    6 * 1_048_576,
  );
  /**
   * This start of the object. A restart — a deploy, or a point-in-time
   * restore that also rewinds the revisions — restarts a capture too.
   */
  private readonly backupEpoch = crypto.randomUUID();

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env?: Partial<ProjectRegionConfig> & GalleryCardModelEnv,
  ) {
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS gallery_copies(receipt TEXT PRIMARY KEY,user_id TEXT NOT NULL,source TEXT NOT NULL,expires INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS gallery_entries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        author TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        recycled_at TEXT,
        owner_user_id TEXT,
        submitter_email TEXT,
        submitter_provider TEXT,
        project_text TEXT NOT NULL,
        svg_text TEXT NOT NULL,
        preview_revision TEXT NOT NULL DEFAULT '',
        preview_width REAL,
        preview_height REAL
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_entries_status_created
      ON gallery_entries(status, created_at)
    `);
    // Covers both the public contributor roll-up and exact-author feeds.
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_entries_status_author
      ON gallery_entries(status, author)
    `);
    // One thumb per account per circuit, so the primary key is the rule.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS gallery_likes (
        entry_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        liked_at TEXT NOT NULL,
        PRIMARY KEY (entry_id, user_id)
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_likes_entry
      ON gallery_likes(entry_id)
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_entries_owner_created
      ON gallery_entries(owner_user_id, created_at)
    `);
    // The daily quota used to live in its own counter table, which survived
    // deletion and so could not be given back. It now counts the entries
    // themselves; the old table is dropped rather than left to accumulate.
    this.sql.exec("DROP TABLE IF EXISTS gallery_submissions");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS gallery_entry_versions (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        name TEXT NOT NULL,
        author TEXT NOT NULL,
        description TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        schema_version INTEGER NOT NULL,
        project_text TEXT NOT NULL,
        svg_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_entry_versions_entry
      ON gallery_entry_versions(entry_id, version_no)
    `);
    // A signed-in account's private, stable Projects. Save updates one row;
    // each changed save keeps the three preceding revisions separately.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cloud_projects (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        schema_version INTEGER NOT NULL,
        project_text TEXT NOT NULL,
        preview_svg TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_cloud_projects_user
      ON cloud_projects(user_id, updated_at)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cloud_project_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        project_text TEXT NOT NULL,
        preview_svg TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID
    `);
    this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_project_versions
      ON cloud_project_versions(project_id, revision)`);
    // One-time conversion of the retired rolling workspace shelf. Old rows
    // become stable Projects at revision 1; no compatibility route remains.
    try {
      this.sql.exec(`
        INSERT OR IGNORE INTO cloud_projects
          (id, user_id, name, created_at, updated_at, revision,
           schema_version, project_text)
        SELECT id, user_id, name, saved_at, saved_at, 1,
               schema_version, project_text
        FROM workspace_slots
      `);
      this.sql.exec("DROP TABLE workspace_slots");
    } catch {
      // Fresh databases never had the retired table.
    }
    // Additive columns for pre-existing databases.
    for (const alteration of [
      // The retired pin flag (#2755), always 0 once pinned_at replaced it.
      // Every store keeps it, so a store's columns match its replica's.
      "ALTER TABLE gallery_entries ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN open_circuit TEXT",
      "ALTER TABLE gallery_entry_versions ADD COLUMN open_circuit TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN public_simulation INTEGER",
      "ALTER TABLE gallery_entry_versions ADD COLUMN public_simulation INTEGER",
      // When a maintainer pinned the entry; NULL when it is not pinned.
      "ALTER TABLE gallery_entries ADD COLUMN pinned_at TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN highlighted INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN verified INTEGER NOT NULL DEFAULT 0",
      // The card readings a maintainer hid (JSON "all" or names); NULL: none.
      "ALTER TABLE gallery_entries ADD COLUMN hidden_readings TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN curation_json TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE gallery_entry_versions ADD COLUMN curation_json TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE gallery_entries ADD COLUMN reject_reason TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN reviewed_at TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN reviewed_by TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN tags TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE gallery_entries ADD COLUMN submitter_email TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN submitter_provider TEXT",
      "ALTER TABLE gallery_entries ADD COLUMN netlistable INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN netlistable_version INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN component_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN component_count_version INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE gallery_entries ADD COLUMN preview_revision TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE gallery_entries ADD COLUMN preview_width REAL",
      "ALTER TABLE gallery_entries ADD COLUMN preview_height REAL",
      "ALTER TABLE gallery_entries ADD COLUMN ai_generated INTEGER NOT NULL DEFAULT 0",
      // Parent circuit id when this entry is a subcomponent extracted from a
      // drawn block cell of a parent entry (#2658); NULL for top-level entries.
      "ALTER TABLE gallery_entries ADD COLUMN parent_entry_id TEXT",
      // A like's hearts: one, but for the Owner's accounts, which may give
      // more (toggleLike).
      "ALTER TABLE gallery_likes ADD COLUMN hearts INTEGER NOT NULL DEFAULT 1",
      // The private testbench (#1545). A column of each row rather than a
      // table: it goes wherever its entry or version goes (history,
      // take-over, deletion) and rides in every backup page as it is.
      "ALTER TABLE gallery_entries ADD COLUMN testbench_text TEXT",
      "ALTER TABLE gallery_entry_versions ADD COLUMN testbench_text TEXT",
      "ALTER TABLE cloud_projects ADD COLUMN preview_svg TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE cloud_projects ADD COLUMN gallery_entry_id TEXT",
      "ALTER TABLE cloud_projects ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0",
      // A platform classification (#2756), written only at the owning
      // region and replicated; NULL until one is recorded.
      "ALTER TABLE gallery_entries ADD COLUMN classification_json TEXT",
    ]) {
      try {
        this.sql.exec(alteration);
      } catch {
        // Column already present.
      }
    }
    // Counts and contributor roll-ups scan metadata across the filtered wall.
    // Cover those reads without visiting wide rows containing Project/SVG text.
    // Keep after the additive columns for existing databases. No query, cursor,
    // permission, freshness or result ordering changes; SQLite maintains this
    // index atomically with the same writes that update Gallery metadata.
    // The part count and the AI mark joined the counts and filters later, so
    // the index that covers them was rebuilt with each. Without the AI mark,
    // every page's AI and Human counts read it off the row, walking each
    // entry's Project and SVG text: about 139,000 pages of a 1,269-entry
    // Gallery per click, against about 100 with it. The orders by parts and
    // by name sort the page's ids off it too (#1615), so it also holds the
    // part count's rule version, the time and the name.
    this.sql.exec("DROP INDEX IF EXISTS idx_gallery_entries_feed_stats");
    this.sql.exec("DROP INDEX IF EXISTS idx_gallery_entries_feed_stats_parts");
    this.sql.exec("DROP INDEX IF EXISTS idx_gallery_entries_feed_stats_ai");
    const ensureCoveringIndex = (
      name: string,
      requiredColumn: string,
      createSql: string,
    ) => {
      const existing = this.sql
        .exec<{ sql: string | null }>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
          name,
        )
        .toArray()[0]?.sql;
      if (existing && !existing.includes(requiredColumn)) {
        this.sql.exec(`DROP INDEX IF EXISTS ${name}`);
      }
      this.sql.exec(createSql);
    };
    ensureCoveringIndex(
      "idx_gallery_entries_feed_stats_wall",
      "verified",
      `CREATE INDEX IF NOT EXISTS idx_gallery_entries_feed_stats_wall
       ON gallery_entries(status, owner_user_id, author, netlistable,
         ai_generated, parent_entry_id, tags, curation_json, component_count,
         component_count_version, created_at, name, pinned_at, public_simulation,
         verified)`,
    );
    // Looks up a parent entry's public subcomponents and counts without
    // scanning gallery_entries rows (#2658).
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_gallery_entries_parent
      ON gallery_entries(parent_entry_id, status, name, id)
    `);
    // Each entry's latest simulation check and the queue of checks (#1545).
    installSimulationChecks(this.sql);
    // Each dataset circuit's original figure and comparison verdict.
    installComparisons(this.sql);
    // Who passed or flagged which version of an entry.
    installReviews(this.sql);
    // Each change of an entry's drawing: who, how much, which issues.
    installFixes(this.sql);
    // Circuits each reader keeps for reference from Statistics.
    installBookmarks(this.sql);
    // Each community entry's reference image, if its author gave one.
    installReferences(this.sql);
    // What a cached search answer follows (#2160).
    installSearchRevision(this.sql);
    installWallRevisions(this.sql);
    // Which entries changed since a copy's last read, recorded as written.
    installEntryChanges(this.sql);
    // A tile's whole card, by id: a page's tiles and the Owner's lists read
    // it here, never the row, whose card fields sit behind its Project and
    // preview (about 100 kB, some 25 pages each; 30 cold tiles took about
    // 0.8 s on Production, 2026-10-13).
    ensureCoveringIndex(
      "idx_gallery_entries_card",
      "classification_json",
      `CREATE INDEX IF NOT EXISTS idx_gallery_entries_card
       ON gallery_entries(id, status, name, author, description, created_at,
         owner_user_id, schema_version, tags, curation_json, netlistable,
         preview_revision, preview_width, preview_height, component_count,
         component_count_version, ai_generated, simulation_check_json,
         parent_entry_id, pinned_at, highlighted, public_simulation,
         hidden_readings, verified,open_circuit,classification_json)`,
    );
    syncAiSeatBylines(this.state);
    // Keep the usual empty upgrade cheap on every store wake. A late
    // legacy row still needs conversion when this region owns it.
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_gallery_legacy_pin ON gallery_entries(pinned) WHERE pinned = 1",
    );
    // A flag pinned before pinned_at takes this start's time. Only rows this
    // region wrote: a copy learns the time from its origin. A store that may
    // not write keeps the flag until it may.
    try {
      this.state.storage.transactionSync(() =>
        this.sql.exec(
          `UPDATE gallery_entries SET pinned_at = ?, pinned = 0
           WHERE pinned = 1 AND ${locallyOwnedResources(this.sql)}`,
          new Date().toISOString(),
        ),
      );
    } catch (error) {
      if (!(
        error instanceof Error &&
        error.message.includes("RESOURCE_WRITES_DISABLED")
      ))
        throw error;
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS data_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    this.state.storage.transactionSync(() => {
      installGalleryCards(this.sql);
      installDiscovery(this.sql);
      installClassification(this.sql);
      if (this.env?.RESOURCE_REGION === "cn")
        migrateNativeGalleryCardJobs(this.sql);
      requeueAhujaWorkingPoint(this.sql);
    });
    installBoards(this.sql);
    installTransistorCounts(this.sql);
    // Reads carry no daily allowance any more: drop what counted it.
    this.sql.exec("DROP TABLE IF EXISTS gallery_daily_opens");
    // How often each circuit was opened each day, for the Owner's numbers:
    // counts only, never who. Included in the private activity backup scope.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS gallery_entry_opens (
        entry_id TEXT NOT NULL,
        day TEXT NOT NULL,
        opens INTEGER NOT NULL,
        PRIMARY KEY (entry_id, day)
      ) WITHOUT ROWID
    `);
    installShelf(this.sql);
    this.state.storage.transactionSync(() => installBackupRevisions(this.sql));
    this.state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          PREVIEW_DIMENSIONS_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      const rows = this.sql
        .exec<{ id: string; svg_text: string }>(
          `SELECT id, svg_text FROM gallery_entries
           WHERE preview_width IS NULL OR preview_height IS NULL`,
        )
        .toArray();
      for (const row of rows) {
        const dimensions = svgPreviewDimensions(row.svg_text);
        if (!dimensions) continue;
        this.sql.exec(
          `UPDATE gallery_entries SET preview_width = ?, preview_height = ?
           WHERE id = ?`,
          dimensions.width,
          dimensions.height,
          row.id,
        );
      }
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        PREVIEW_DIMENSIONS_MIGRATION,
        new Date().toISOString(),
      );
    });
    this.state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          TOKENZHANG_BYLINE_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      // Keep every surface consistent, including recycled entries and the
      // snapshots that can later be restored from version history.
      for (const table of ["gallery_entries", "gallery_entry_versions"]) {
        this.sql.exec(
          `UPDATE ${table} SET author = ?
           WHERE LOWER(REPLACE(TRIM(author), ' ', '')) = 'tokenzhang'`,
          TOKENZHANG_BYLINE,
        );
      }
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        TOKENZHANG_BYLINE_MIGRATION,
        new Date().toISOString(),
      );
    });
    this.state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          MAGIC_LI_BYLINE_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      // A restored snapshot must not bring the old public byline back, so the
      // current entries and their restorable histories move together.
      for (const table of ["gallery_entries", "gallery_entry_versions"]) {
        this.sql.exec(
          `UPDATE ${table} SET author = ?
           WHERE LOWER(TRIM(author)) = LOWER(?)`,
          MAGIC_LI_BYLINE,
          MAGIC_LI_LEGACY_BYLINE,
        );
      }
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        MAGIC_LI_BYLINE_MIGRATION,
        new Date().toISOString(),
      );
    });
    this.state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          VERSION_RETENTION_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      deleteOrphanGalleryData(this.sql);
      pruneGalleryEntryVersions(this.sql);
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        VERSION_RETENTION_MIGRATION,
        new Date().toISOString(),
      );
    });
    this.state.storage.transactionSync(() => {
      const applied = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM data_migrations WHERE id = ?",
          SOL_FROM_ASTRA_MIGRATION,
        )
        .toArray();
      if (applied.length > 0) return;
      const appliedAt = new Date().toISOString();
      moveSolFromAstra(this.sql, appliedAt);
      this.sql.exec(
        "INSERT INTO data_migrations(id, applied_at) VALUES (?, ?)",
        SOL_FROM_ASTRA_MIGRATION,
        appliedAt,
      );
    });
    // Direct publishing retired the review queue. An entry still waiting for
    // a reviewer would otherwise be stranded — listed nowhere, approvable by
    // nothing — so publish it, which is what its author asked for. An entry a
    // reviewer actually rejected keeps that decision.
    this.sql.exec(
      "UPDATE gallery_entries SET status = 'public' WHERE status = 'pending'",
    );
    installRetiredAccounts(this.sql);
    this.regionalProjects = env?.PROJECT_REGION
      ? new RegionalProjectDO(state, {
          ...env,
          PROJECT_REGION: env.PROJECT_REGION,
        })
      : undefined;
  }

  async fetch(request: Request): Promise<Response> {
    const wireOperation = new URL(request.url).pathname.slice(1);
    const checkedReview = wireOperation === CHECKED_REVIEW_SUBMIT;
    const operation = checkedReview
      ? "review-submit"
      : publicationStoreOperation(wireOperation);
    if (!checkedReview && wireOperation !== publicationWireOperation(operation))
      return Response.json({ error: "gallery-upgrading" }, { status: 503 });
    const result = await this.dispatch(operation, request);
    // A publication, verdict or incoming replica invalidates its local card in SQLite.
    // Finish recent writes before acknowledging them. The scheduled pass fills historical cards.
    if (
      [
        "submit",
        "import-entry",
        "replace-entry",
        "update-entry",
        "entry-details",
        "restore-version",
        "simulation-check-record",
        "simulation-check-record-local",
        "publish-legacy-simulation",
        "maintenance-command",
      ].includes(operation)
    ) {
      this.refreshPublicationCards();
    } else if (operation === "set-status" || operation === "lifecycle-command")
      this.refreshDerived();
    else if (operation === "curate") refreshClassification(this.sql, 64);
    return result;
  }

  /** Recent writes' searchable facts and classifications, before acknowledging them. */
  private refreshDerived(): void {
    refreshDiscovery(this.sql, 24);
    refreshClassification(this.sql, 64);
  }

  refreshPublicationCards(): void {
    this.refreshDerived();
    refreshGalleryCards(this.sql, 24);
    if (this.state.waitUntil)
      this.state.waitUntil(
        this.refreshCardModels(false).catch(() => {
          console.warn("Gallery card summary deferred to the scheduled writer");
        }),
      );
  }

  private async refreshCardModels(historical: boolean) {
    const model = galleryCardModel(this.env);
    if (!model) return;
    const current = this.cardModelWork;
    if (current && !historical) return;
    if (current?.historical) return current.promise;
    // The scheduled pass drains the migration in bounded batches. Writes
    // start recent work immediately and never wait on a model response.
    const run = () =>
      refreshGalleryCardModels(
        this.sql,
        model,
        historical ? 96 : 4,
        historical,
      );
    const batch = {
      historical,
      promise: current ? current.promise.then(run) : run(),
    };
    this.cardModelWork = batch;
    try {
      return await batch.promise;
    } finally {
      if (this.cardModelWork === batch) this.cardModelWork = undefined;
    }
  }

  private maintenancePage(
    body: Record<string, unknown>,
    kind: "marks" | "migrations",
    write: () => Response,
  ) {
    return this.env?.RESOURCE_REGION && body.scheduled === true
      ? countScheduledChanges(this.state, kind, write)
      : write();
  }

  private async dispatch(
    operation: string,
    request: Request,
  ): Promise<Response> {
    const body =
      request.method === "POST"
        ? ((await request.json()) as Record<string, unknown>)
        : {};
    if (operation === "retire-account") {
      if (!validAccountId(body.userId))
        return Response.json({ error: "invalid-user" }, { status: 400 });
      const userId = body.userId;
      // The Projects go first: their store notes the retired Project ids that
      // deleteAccount's own rows would take with them. Journal events still
      // to be erased then keep the job open, not the rest of the account.
      let erasing: Response | undefined;
      if (this.regionalProjects) {
        const projects = await this.regionalProjects.handle(operation, body);
        if (!projects.ok) {
          const { complete } = (await projects.clone().json()) as {
            complete?: boolean;
          };
          if (complete !== false) return projects;
          erasing = projects;
        }
      }
      const deleted = this.state.storage.transactionSync(() => {
        retireAccount(this.sql, userId);
        this.sql.exec("DELETE FROM gallery_copies WHERE user_id=?", userId);
        forgetBoardAccount(this.sql, userId);
        this.sql.exec("DELETE FROM entry_bookmarks WHERE user_id=?", userId);
        this.sql.exec("DELETE FROM entry_reviews WHERE reviewer_id=?", userId);
        this.sql.exec(
          "DELETE FROM entry_review_replies WHERE reviewer_id=?",
          userId,
        );
        return deleteAccount(this.state, userId);
      });
      return erasing ?? deleted;
    }
    const actor = isRecord(body.actor) ? body.actor.id : undefined;
    const submitting = isRecord(body.entry)
      ? body.entry.owner_user_id
      : undefined;
    if (
      retiredAccount(
        this.sql,
        actor ??
          body.userId ??
          body.ownerUserId ??
          body.reviewerId ??
          body.uploaderId ??
          body.editorId ??
          submitting,
      )
    )
      return Response.json({ error: "account-deleted" }, { status: 403 });
    if (
      ["submit", "review-submit", "review-reply"].includes(operation) &&
      body.submissionReceipt
    ) {
      return submissionCommand(
        this.state,
        body.submissionReceipt as SubmissionReceipt,
        () => {
          if (operation === "review-reply")
            return submitReviewReply(this.sql, body);
          if (operation === "review-submit")
            return submitReview(this.sql, body);
          return this.regionalProjects
            ? this.regionalProjects.publication("submit", body)
            : submit(this.state, body);
        },
      );
    }
    if (
      [
        "replace-entry",
        "reference-set",
        "reference-delete",
        "restore-version",
        "reject",
        "import-entry",
        "comparison-import",
      ].includes(operation) &&
      body.publicationReceipt
    ) {
      return publicationCommand(
        this.state,
        body.publicationReceipt as PublicationReceipt,
        () => {
          if (operation === "reference-set")
            return setReference(this.sql, body);
          if (operation === "reference-delete")
            return deleteReference(this.sql, body);
          if (operation === "restore-version")
            return restoreVersion(this.state, body);
          if (operation === "reject") return reject(this.sql, body);
          if (operation === "import-entry")
            return importEntry(this.state, body);
          if (operation === "comparison-import")
            return importComparison(this.sql, body);
          return this.regionalProjects
            ? this.regionalProjects.publication("replace-entry", body)
            : replaceEntry(this.state, body);
        },
      );
    }
    let participating = false;
    if (this.regionalProjects) {
      try {
        participating = includesProjectOwner(
          this.env?.PROJECT_REGION_USERS,
          String(body.userId ?? body.ownerUserId ?? ""),
          this.env?.PROJECT_SYNC_EXPANSION,
        );
      } catch {
        return Response.json(
          { error: "region-not-configured" },
          { status: 503 },
        );
      }
    }
    if (this.regionalProjects) {
      if (
        (participating && operation.startsWith("cloud-project-")) ||
        operation === "cloud-project-create-receipt" ||
        operation === "cloud-project-operation-next" ||
        operation === "cloud-project-region" ||
        operation.startsWith("sync-") ||
        operation === "submit" ||
        operation === "replace-entry"
      )
        return this.regionalProjects.handle(operation, body);
      if (
        ["schema-restore", "schema-converge"].includes(operation) ||
        (operation === "delete-account" &&
          (participating ||
            projectExpansion(this.env?.PROJECT_SYNC_EXPANSION) === "copy"))
      )
        return Response.json(
          { error: "regional-coordination-required" },
          { status: 409 },
        );
    }
    switch (operation) {
      case "creator-credit":
        return creatorCredit(this.state, body);
      case "maintenance-command":
        return maintenanceCommand(this.state, body);
      case "maintenance-state":
        return Response.json({
          state: maintenanceState(this.sql, body.command),
        });
      case "publication-state":
        return Response.json({
          state: publicationFingerprint(this.sql, String(body.id)),
          projectState: publicationProjectBindings(
            this.sql,
            String(body.id),
            typeof body.projectId === "string" ? body.projectId : undefined,
          ),
        });
      case "like-command-prepare":
        return prepareLikeCommand(this.state, body);
      case "like-command":
      case "like-command-state":
        return applyLikeCommand(this.state, body, operation === "like-command");
      case "review-command":
      case "review-command-state":
        return reviewCommand(this.state, body, operation === "review-command");
      case "lifecycle-command":
        return lifecycleCommand(this.state, body);
      case "submit":
        return submit(this.state, body);
      case "import-entry":
        return importEntry(this.state, body);
      case "public-count":
        return Response.json({
          count: this.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM gallery_entries WHERE status = 'public'",
            )
            .one().count,
          comparisons: comparisonCount(this.sql),
        });
      case "comparison-import":
        return importComparison(this.sql, body);
      case "comparison-list":
        return listComparisons(this.sql);
      case "comparison-netlist":
        return comparisonPart(this.sql, body, "netlist");
      case "comparison-figure":
        return comparisonPart(this.sql, body, "figure");
      case "reference-set":
        return setReference(this.sql, body);
      case "reference-delete":
        return deleteReference(this.sql, body);
      case "reference-read":
        return readReference(this.sql, body);
      case "review-submit":
        return submitReview(this.sql, body);
      case "review-entry":
        return entryReviews(this.sql, body);
      case "review-versions":
        return reviewVersionPreviews(this.sql, String(body.entryId));
      case "review-version-preview": {
        const preview = publicVersionPreview(
          this.sql,
          String(body.entryId),
          String(body.revision),
        );
        return preview
          ? Response.json(preview)
          : Response.json({ error: "not-found" }, { status: 404 });
      }
      case "review-queue":
        return reviewQueue(this.sql, body);
      case "review-issues":
        return reviewIssues(this.sql);
      case "review-resolve":
        return resolveReview(this.sql, body);
      case "review-retag":
        return retagReview(this.sql, body);
      case "review-people":
        return reviewPeople(this.sql);
      case "topology-inventory":
        return Response.json({
          ids: this.sql
            .exec<{ id: string }>(
              "SELECT id FROM gallery_entries WHERE status = 'public' ORDER BY id",
            )
            .toArray()
            .map((row) => row.id),
        });
      case "has-verified":
        return Response.json({
          hasVerified: hasPublicVerified(this.sql, this.hasVerifiedCache),
        });
      case "list-by-visible-sim":
      case "list":
        return list(
          this.sql,
          body,
          body.cacheStatistics === true ? this.wallStatisticsCache : undefined,
          this.hasVerifiedCache,
          this.reuseCache,
        );
      case "managed-presentation":
        return managedPresentationInStore(this.sql);
      case "catalog":
        return catalog(this.sql);
      case "read-revision":
        return readRevision(
          this.sql,
          String(body.id),
          String(body.revisionId),
          String(body.origin),
        );
      case "preview-counts":
        return Response.json(
          previewCounts(
            this.sql,
            String(body.actor),
            body.includeWorks === true,
          ),
        );
      case "technical-credit":
        return Response.json(technicalCredit(this.sql, String(body.actor)));
      case "contributor-counts": {
        const includeWorks = body.includeWorks === true;
        return new Response(
          this.contributorCountsCache.read(this.sql, String(includeWorks), () =>
            JSON.stringify(contributorCountsByActor(this.sql, includeWorks)),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }
      case "contributor-actors":
        return Response.json(contributorActors(this.sql, body.ids as string[]));
      case "portfolio-owned":
        return Response.json(ownedWorks(this.sql, String(body.actor)));
      case "portfolio-insights":
        return Response.json(
          portfolioInsights(
            this.sql,
            String(body.actor),
            Number(body.days),
            Number(body.offset),
            this.reuseCache,
          ),
        );
      case "portfolio-works":
        return Response.json(
          portfolioWorks(this.sql, String(body.actor), body.overview === true),
        );
      case "card-credits":
        return Response.json(cardCredits(this.sql, body.ids as string[]));
      case "circuit-tree":
        return Response.json(circuitTree(this.sql, String(body.id)));
      case "copy-entry":
        return copyEntry(this.sql, body);
      case "entry":
        return entry(this.sql, String(body.id), "public");
      case "any-entry":
        return entry(
          this.sql,
          String(body.id),
          null,
          String(body.viewerId ?? ""),
        );
      case "record-view":
        return recordView(
          this.sql,
          String(body.entryId),
          String(body.day),
          String(body.viewerId ?? ""),
        );
      case "social-preview":
        return socialPreview(this.sql, String(body.id), body.image === true);
      case "preview-access":
        return previewAccess(this.sql, String(body.id));
      case "preview":
        return preview(this.sql, String(body.id));
      case "set-status":
        return setStatus(
          this.state,
          String(body.id),
          String(body.status),
          String(body.at),
          typeof body.reviewerId === "string" ? body.reviewerId : null,
        );
      case "reject":
        return reject(this.sql, body);
      case "recycle-duplicates":
        return recycleDuplicates(this.state, body);
      case "delete":
        return deleteEntry(
          this.state,
          String(body.id),
          body.requireRecycled !== false,
        );
      case "delete-account":
        if (body.userId) forgetBoardAccount(this.sql, String(body.userId));
        return deleteAccount(this.state, String(body.userId ?? ""));
      case "board-create":
        return boardCreate(this.state, body);
      case "board-main":
        return Response.json({ id: mainBoardId(this.sql) });
      case "board-read":
        return boardRead(this.sql, String(body.id));
      case "board-change":
        return boardChange(this.state, body);
      case "board-preview":
        return boardPreview(
          this.sql,
          String(body.id),
          String(body.entryId),
          body.access === true,
        );
      // A reference dataset's store, for the circuits a board holds of it.
      case "board-entries":
        return boardEntries(this.sql, body.ids);
      case "board-entry-preview":
        return entryPreview(
          this.sql,
          String(body.entryId),
          body.access === true,
        );
      case "recycled":
        return recycled(this.sql);
      case "rejected":
        return rejected(this.sql);
      case "mine":
        return mine(this.sql, String(body.ownerUserId));
      case "ai-seat-entries":
        return aiSeatEntries(this.sql, body);
      case "quota":
        return quota(this.sql, String(body.ownerUserId), String(body.day));
      case "contributions":
        return contributions(this.sql, String(body.ownerUserId));
      case "all-ids":
        return allIds(this.sql);
      case "netlistable-refresh":
        return this.maintenancePage(body, "marks", () =>
          refreshNetlistable(this.sql, body),
        );
      case "refresh-discovery": {
        const limit = 32;
        // Classifications read no Project, so a pass holds more of them.
        const classifications = 256;
        const classified = refreshClassification(
          this.sql,
          classifications,
          true,
        );
        const discovered = refreshDiscovery(this.sql, limit, true);
        return Response.json({
          more: classified === classifications || discovered === limit,
        });
      }
      case "refresh-gallery-cards":
        return Response.json({
          updated: refreshGalleryCards(this.sql, 64, true),
          model: await this.refreshCardModels(true),
        });
      case "card-model-evidence": {
        const evidence = currentGalleryCardEvidence(this.sql, String(body.id));
        return evidence
          ? Response.json(evidence)
          : new Response(null, { status: 404 });
      }
      case "card-model-saved":
        return savedGalleryCardAnswer(
          this.sql,
          String(body.id),
          String(body.digest),
        );
      case "card-model-jobs":
        return galleryCardReplicaJobs(this.sql);
      case "card-model-coverage":
        return galleryCardCoverage(this.sql);
      case "card-model-receipt":
        return storeGalleryCardReceipt(this.sql, body);
      case "transistor-refresh":
        return refreshTransistorCounts(this.sql, body);
      case "transistor-recount":
        return recountTransistors(this.sql, body);
      case "circuit-stats":
        return circuitStats(this.sql, body);
      case "gallery-stats":
        return galleryStats(this.sql, body);
      case "publish-legacy-simulation":
        return this.maintenancePage(body, "migrations", () =>
          publishLegacySimulation(this.sql, body.limit),
        );
      case "orphan-references":
        return this.maintenancePage(body, "migrations", () =>
          removeOrphanReferences(
            this.sql,
            Number.isSafeInteger(body.limit) && Number(body.limit) > 0
              ? Number(body.limit)
              : undefined,
          ),
        );
      case "testbench-privacy":
        return this.maintenancePage(body, "migrations", () =>
          moveStoredTestbenches(this.sql, body),
        );
      case "simulation-checks-queue":
        return queueSimulationChecks(this.state, body);
      case "simulation-check-next":
        return nextSimulationCheck(this.state);
      case "simulation-check-record":
        return recordSimulationCheck(this.state, body);
      case "simulation-checks-progress":
        return simulationCheckProgress(this.sql, body.ownedOnly === true);
      case "simulation-check-inputs":
        return simulationCheckInputs(this.sql);
      case "simulation-check-input":
        return simulationCheckInput(this.sql, body);
      case "simulation-check-record-local":
        return recordLocalSimulationCheck(this.state, body);
      case "curate":
        return curate(this.state, body);
      case "tags-by-visible-sim":
      case "tags":
        return tagCounts(this.sql, body, this.hasVerifiedCache);
      case "authors":
        return authorCounts(this.sql);
      case "owner-data":
        return ownerData(this.sql, body);
      case "rename-owner":
        return renameOwner(this.state, body);
      case "update-entry":
        return updateEntry(this.sql, body);
      case "entry-details":
        return updateEntryDetails(this.state, body);
      case "label-looks-read":
        return labelLooksRead(this.sql, String(body.id), body.table);
      case "netlist-sources":
        return netlistSources(this.sql, body);
      case "entry-changes":
        return entryChanges(this.sql, body);
      case "label-looks-store":
        return labelLooksStore(this.sql, body);
      case "replace-entry":
        return replaceEntry(this.state, body);
      case "versions":
        return versions(this.sql, String(body.entryId));
      case "version":
        return version(this.sql, String(body.entryId), String(body.versionId));
      case "restore-version":
        return restoreVersion(this.state, body);
      case "toggle-bookmark":
        return toggleBookmark(this.sql, {
          userId: String(body.userId),
          id: String(body.id),
          at: String(body.at),
        });
      case "bookmarks":
        return bookmarks(this.sql, String(body.userId));
      case "toggle-like":
        return toggleLike(
          this.sql,
          String(body.id),
          String(body.userId),
          String(body.at),
          { owner: body.owner === true, take: body.take === true },
        );
      case "cloud-project-create":
        return cloudProjectCreate(this.sql, body);
      case "cloud-project-shelf":
        return shelfLayout(this.sql, body);
      case "cloud-project-favorite":
        return cloudProjectFavorite(this.sql, body);
      case "cloud-project-versions":
        return cloudProjectVersions(
          this.sql,
          String(body.userId),
          String(body.id),
          body.versionId,
        );
      case "cloud-project-check-update":
        return cloudProjectUpdate(this.state, body, true);
      case "cloud-project-update":
        return cloudProjectUpdate(this.state, body);
      case "cloud-project-list":
        return cloudProjectList(this.sql, String(body.userId));
      case "cloud-project-open":
        return cloudProjectOpen(this.sql, String(body.userId), String(body.id));
      case "cloud-project-delete":
        return cloudProjectDelete(
          this.state,
          String(body.userId),
          String(body.id),
        );
      case "cloud-project-preview":
        return cloudProjectPreview(
          this.sql,
          String(body.userId),
          String(body.id),
        );
      case "cloud-project-preview-store":
        return cloudProjectPreviewStore(
          this.sql,
          String(body.userId),
          String(body.id),
          Number(body.revision),
          String(body.previewSvg),
        );
      case "schema-backup":
        return schemaBackup(this.sql, this.backupEpoch, body);
      case "gallery-project-format":
        return galleryProjectFormat(this.sql, body);
      case "gallery-project-format-digest":
        return galleryProjectFormatByDigest(this.sql, body);
      case "gallery-project-format-key":
        return projectFormatWriterKey(this.sql, body);
      case "schema-converge":
        return schemaConverge(this.state, body.apply === true);
      case "schema-restore":
        if (this.env?.RESOURCE_REGION)
          return Response.json(
            { error: "regional-coordination-required" },
            { status: 409 },
          );
        return schemaRestore(this.state, body.backup);
      default:
        return Response.json({ error: "Unknown operation" }, { status: 404 });
    }
  }
}
