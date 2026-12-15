import { sourceReceipts } from "../../gallery-lineage";
import { testRelationship, testCredit } from "@icm/project-protocol";
import {
  action,
  cc0,
  statement,
  withdrawal,
  preview,
} from "../../open-circuit";
import { gallerySourceOfEntryId } from "../../gallery-sources";
import taxonomy from "../../../../../config/gallery-taxonomy.json";
import { useEffect, useState, type ReactNode } from "react";

import type { SubmissionGateReport } from "@icm/derived";
import type { CircuitProject } from "@icm/model";
import { galleryTagLabel } from "../../gallery-tag-label";
import { requestSignIn } from "../../components/sign-in-request";

import {
  describePublishOutcome,
  selectPublicTests,
  GALLERY_DESCRIPTION_LIMIT,
  type GalleryPublicationRecord,
  type GalleryPublishFields,
  type GalleryPublishOutcome,
  type GalleryQuota,
  type PublishSessionUser,
} from "./gallery-publish";
import { GalleryTopologyCheck } from "./gallery-topology-check";
import type { OwnReferenceImage } from "./own-reference";
import { REFERENCE_SAVED, uploadReferenceImage } from "../../reference-image";

/** " (in 3 h 12 min)" until the given time, or nothing once it has passed. */
function untilReset(resetsAt: string, now = Date.now()): string {
  const minutes = Math.ceil((Date.parse(resetsAt) - now) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return "";
  const hours = Math.floor(minutes / 60);
  return hours > 0
    ? ` (in ${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""})`
    : ` (in ${minutes} min)`;
}

/** Findings listed under one quality check before "… and N more". */
const LISTED_FINDINGS = 8;

/** The label findings a report advises on. */
function labelFindingCount(report: SubmissionGateReport | null): number {
  return (
    report?.failures.find((failure) => failure.code === "label-clearance")
      ?.count ?? 0
  );
}

function PublishOption({
  children,
  title,
  note,
  id,
}: {
  children: ReactNode;
  title: string;
  note: ReactNode;
  id: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="publish-option">
      <label>{children}</label>
      <button
        type="button"
        aria-label={title}
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        ⓘ
      </button>
      <p className="publish-gallery-note" id={id} hidden={!expanded}>
        {note}
      </p>
    </div>
  );
}

/** Suggested tags shown before the "More" chip opens the rest. */
const FOLDED_TAG_PRESETS = 3;
/** Suggested tags the open list shows at most. */
const TAG_PRESET_LIMIT = 12;

export interface PublishGalleryDialogProps {
  defaultName: string;
  publicationLinkLoading?: boolean;
  publicationLinkError?: string | null;
  publicationLinkNotice?: string | null;
  onRetryPublicationLink?: () => void;
  onLinkExisting?: (url: string) => Promise<void>;
  /** The signed-in user; null means there is nothing to publish with yet. */
  session?: PublishSessionUser | null;
  /** Quality-gate evaluation of the live Project. */
  gateReport?: SubmissionGateReport | null;
  /**
   * Arrange the labels the advice names, as one undoable edit (#2619);
   * answers the advice evaluated again, or null when nothing was applied.
   */
  onArrangeLabels?: (() => SubmissionGateReport | null) | undefined;
  /** Current Cell projected as the duplicate-comparison root. */
  reportSession?: Pick<
    import("../simulation/browser-simulation-session").BrowserSimulationSession,
    "latestAuthorReport"
  >;
  reviewProject?: CircuitProject;
  topologyProject?: CircuitProject | null;
  /** Bound Cloud Project ID, excluded from personal duplicate checks. */
  cloudProjectId?: string | null;
  /** Opened from the duplicate check's notice: show that check's results. */
  openedFromCheckNotice?: boolean | undefined;
  /** Present when the current Project is associated with a gallery entry the
   * signed-in user may update (owner, curator, or a fixer). */
  updateTarget?: { id: string; name: string } | null;
  /**
   * The Project was opened from a drawing not this account's own, a
   * reference dataset's or another account's circuit: whose (the dataset's
   * name or the byline), and whether this account may fix it (null until
   * the quota loads). Fixing changes the drawing alone and credits the fixer.
   */
  fix?: {
    of: string;
    edits: { allowed: boolean; contributions: number; needed: number } | null;
  } | null;
  /** The opened entry's stored fields, prefilled once in update mode. */
  updateDefaults?: {
    description: string;
    tags: readonly string[];
    aiGenerated?: boolean;
    publicSimulation?: boolean;
  } | null;
  /** Whether an Agent worked on this Project; the AI box's note says so. */
  agentEdited?: boolean;
  /** Today's allowance for new entries; absent until it has loaded. */
  quota?: GalleryQuota | null;
  /** The reader's own reference image (Edit › Reference image…), if any. */
  ownReference?: OwnReferenceImage | null;
  publish: (fields: GalleryPublishFields) => Promise<GalleryPublishOutcome>;
  publishUpdate?:
    | ((fields: GalleryPublishFields) => Promise<GalleryPublishOutcome>)
    | undefined;
  onPublished: (outcome: GalleryPublicationRecord) => void;
  /** Moderators and the entry's owner: open the version history instead.
   * Rendered only alongside an update target. */
  onShowHistory?: (() => void) | undefined;
  onClose: () => void;
  /**
   * What was typed last time the dialog was open. The dialog unmounts on
   * close, so without somewhere outside it to keep them, a mistaken click on
   * the backdrop threw away everything the person had written.
   */
  draft?: PublishGalleryDraft | null;
  onDraftChange?: ((draft: PublishGalleryDraft) => void) | undefined;
}

export interface PublishGalleryDraft {
  name: string;
  description: string;
  tags: readonly string[];
  aiGenerated?: boolean;
  simulationChoice?: boolean;
  editedFields?: {
    name: boolean;
    description: boolean;
    tags: boolean;
    aiGenerated?: boolean;
  };
}

/**
 * File > "Publish to Gallery…". Signing in is the whole gate: any signed-in
 * account publishes straight to the wall — no passphrase, no review queue.
 * The byline is the account's display name, which the server reads from the
 * session rather than from this form, so one account cannot publish under
 * another's name. Quality checks are advisory for every role: the list keeps
 * publishers informed, but the checker has false positives and sharing a
 * work-in-progress sketch is legitimate, so nothing here blocks Publish.
 */
export function PublishGalleryDialog({
  defaultName,
  publicationLinkLoading = false,
  publicationLinkError = null,
  publicationLinkNotice = null,
  onRetryPublicationLink,
  onLinkExisting,
  session = null,
  gateReport = null,
  onArrangeLabels,
  reportSession,
  reviewProject,
  topologyProject = null,
  cloudProjectId = null,
  openedFromCheckNotice = false,
  updateTarget = null,
  fix = null,
  updateDefaults = null,
  agentEdited = false,
  quota = null,
  ownReference = null,
  publish,
  publishUpdate,
  onPublished,
  onShowHistory,
  onClose,
  draft = null,
  onDraftChange,
}: PublishGalleryDialogProps) {
  const signedOut = session === null;
  const canUpdate = updateTarget !== null && publishUpdate !== undefined;
  const [mode, setMode] = useState<"update" | "new">(
    canUpdate ? "update" : "new",
  );
  const updating = canUpdate && mode === "update";
  // A fixed drawing changes alone: its name, description and tags stay.
  const fixing = updating && fix !== null;
  const dataset =
    updating && updateTarget ? gallerySourceOfEntryId(updateTarget.id) : null;
  const [name, setName] = useState(draft?.name ?? defaultName);
  const [nameEdited, setNameEdited] = useState(
    draft?.editedFields?.name ?? !!draft?.name,
  );
  useEffect(() => {
    if (!nameEdited) setName(defaultName);
  }, [defaultName, nameEdited]);
  const [description, setDescription] = useState(draft?.description ?? "");
  const [descriptionEdited, setDescriptionEdited] = useState(
    draft?.editedFields?.description ?? !!draft?.description,
  );
  const [tags, setTags] = useState<string[]>([...(draft?.tags ?? [])]);
  const [tagsEdited, setTagsEdited] = useState(
    draft?.editedFields?.tags ?? !!draft?.tags.length,
  );
  // The AI mark starts from the entry this Project was published as or
  // opened from. Publishing by hand never ticks it for the person, even
  // where an Agent worked on the Project: the note says so, and the choice
  // is theirs. An Agent's own publish is always marked, and so is all an AI
  // account publishes. A choice made here wins.
  const aiAccount = session?.seat !== undefined;
  const [simulationChoice, setSimulationChoice] = useState(
    draft?.simulationChoice,
  );
  const [includeSources, setIncludeSources] = useState(true);
  const [authorized, setAuthorized] = useState(true);
  const [latestId, setLatestId] = useState<string>();
  const [reportId, setReportId] = useState<string>();
  const shareReport = !!reportId && reportId === latestId;
  useEffect(() => {
    let active = true;
    void reportSession?.latestAuthorReport().then(
      (report) => {
        if (active) setLatestId(report?.folderId);
      },
      () => {
        if (active) setLatestId(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [reportSession, reviewProject]);
  const latest = reviewProject?.simulationFolders.find(
    (f) => f.id === latestId,
  );
  const publicSimulation =
    !fixing && ((simulationChoice ?? false) || shareReport);
  const [manualIds, setManualIds] = useState<string[]>([]);
  const selectedIds =
    shareReport && latest && !manualIds.includes(latest.id)
      ? [...manualIds, latest.id]
      : manualIds;
  const { selected, valid, partial } = selectPublicTests(
    reviewProject,
    selectedIds,
  );
  const selectionMissing = publicSimulation && !valid;
  const blocked = !!(
    reviewProject?.modelSources?.length ||
    reviewProject?.componentAuthoringDrafts?.length
  );
  const entryMarked = updateDefaults?.aiGenerated === true;
  const [aiEdited, setAiEdited] = useState(
    draft?.editedFields?.aiGenerated === true,
  );
  const [aiGenerated, setAiGenerated] = useState(
    draft?.editedFields?.aiGenerated === true
      ? draft.aiGenerated === true
      : entryMarked,
  );
  useEffect(() => {
    if (!aiEdited) setAiGenerated(entryMarked);
  }, [entryMarked, aiEdited]);
  // The reader's own reference image (Edit › Reference image…) goes with
  // the drawing only when they tick it, saying they may share it. A fix
  // changes the drawing alone.
  const [shareReference, setShareReference] = useState(false);
  const sharesReference = shareReference && ownReference !== null && !fixing;
  const [tagDraft, setTagDraft] = useState("");
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [linkInput, setLinkInput] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [arrangeNote, setArrangeNote] = useState<string | null>(null);

  function arrangeLabels(): void {
    if (!onArrangeLabels) return;
    const before = labelFindingCount(gateReport);
    const after = onArrangeLabels();
    if (!after) return;
    const left = labelFindingCount(after);
    setArrangeNote(
      left === 0
        ? "Labels arranged: none is drawn over a wire, a part or a label now."
        : left < before
          ? `Labels arranged: ${left} still drawn over something; move ${left === 1 ? "it" : "them"} by hand or publish as is.`
          : "No clearer spot found for these labels; move them by hand or publish as is.",
    );
  }

  // The update permission arrives with the session; default to updating the
  // opened entry unless the user already chose a mode.
  const [modeTouched, setModeTouched] = useState(false);
  useEffect(() => {
    if (canUpdate && !modeTouched) setMode("update");
  }, [canUpdate, modeTouched]);

  // Follow the chosen publication, preserving fields the author explicitly edited.
  useEffect(() => {
    if (!canUpdate || !updateDefaults) return;
    if (!descriptionEdited) setDescription(updateDefaults.description);
    if (!tagsEdited)
      setTags((previous) =>
        previous.length === updateDefaults.tags.length &&
        previous.every((tag, index) => tag === updateDefaults.tags[index])
          ? previous
          : [...updateDefaults.tags],
      );
  }, [canUpdate, updateDefaults, descriptionEdited, tagsEdited]);

  // Report the draft outward on every keystroke, so it survives whichever way
  // the dialog closes — backdrop, Escape, or Cancel.
  useEffect(() => {
    onDraftChange?.({
      name,
      description,
      tags,
      aiGenerated,
      ...(simulationChoice === undefined ? {} : { simulationChoice }),
      editedFields: {
        name: nameEdited,
        description: descriptionEdited,
        tags: tagsEdited,
        aiGenerated: aiEdited,
      },
    });
  }, [
    name,
    description,
    tags,
    aiGenerated,
    simulationChoice,
    nameEdited,
    descriptionEdited,
    tagsEdited,
    aiEdited,
    onDraftChange,
  ]);

  // The limit is shown, never enforced by clipping: a textarea maxLength cut
  // a pasted citation short without a word, and the text was published cut.
  const descriptionLength = description.trim().length;
  const descriptionTooLong = descriptionLength > GALLERY_DESCRIPTION_LIMIT;
  // An update replaces an entry and spends nothing; a new entry spends one.
  const quotaSpent =
    !updating && !!quota && !quota.exempt && quota.remaining <= 0;

  const hasDraft =
    description.trim().length > 0 ||
    tags.length > 0 ||
    tagDraft.trim().length > 0 ||
    name.trim() !== defaultName.trim();

  const presets = [...new Set(Object.values(taxonomy.tagsByGroup).flat())]
    .filter(
      (preset) =>
        !tags.includes(preset) &&
        preset.includes(tagDraft.trim().toLowerCase()),
    )
    .slice(0, TAG_PRESET_LIMIT);

  function addTag(raw: string): void {
    const tag = raw.replace(/\s+/gu, " ").trim().toLowerCase();
    if (!tag) return;
    setTagsEdited(true);
    setTags((previous) =>
      previous.includes(tag) || previous.length >= 12
        ? previous
        : [...previous, tag],
    );
    setTagDraft("");
  }

  async function submit(): Promise<void> {
    if (
      (!dataset && !authorized) ||
      selectionMissing ||
      blocked ||
      !session?.id
    )
      return;
    if (publicationLinkLoading || publicationLinkError || linkBusy) return;
    const pendingTag = tagDraft.replace(/\s+/gu, " ").trim().toLowerCase();
    const submittedTags =
      pendingTag && !tags.includes(pendingTag) && tags.length < 12
        ? [...tags, pendingTag]
        : tags;
    if (pendingTag) setTagsEdited(true);
    setTags(submittedTags);
    setTagDraft("");
    setBusy(true);
    setError(null);
    const send = updating ? (publishUpdate ?? publish) : publish;
    const marked = aiAccount || aiGenerated;
    const authorReport =
      publicSimulation && shareReport
        ? await reportSession?.latestAuthorReport()
        : undefined;
    if (
      publicSimulation &&
      shareReport &&
      (!authorReport || authorReport.folderId !== latestId)
    ) {
      setBusy(false);
      setError("Run a saved Testbench in Simulation before sharing a result.");
      return;
    }
    const outcome = await send({
      ...(authorReport ? { authorReport } : {}),
      ...(!dataset ? { dedicateAs: session.id } : {}),
      name,
      description,
      tags: submittedTags,
      ...(!includeSources ? { omitSourceReceipts: true } : {}),
      aiGenerated: marked,
      ...(!fixing ? { publicSimulation } : {}),
      ...(publicSimulation
        ? { simulationFolderIds: selected.map((f) => f.id) }
        : {}),
    });
    if (outcome.status === "published") {
      const referenceFailed =
        sharesReference &&
        (await uploadReferenceImage(outcome.id, ownReference.file)) !==
          REFERENCE_SAVED;
      onPublished({
        id: outcome.id,
        name: name.trim(),
        description: description.trim(),
        tags: submittedTags,
        aiGenerated: marked,
        publicSimulation,
        ...(publicSimulation && partial ? { partialTests: true } : {}),
        updated: updating,
        ...(outcome.previewRevision === undefined
          ? {}
          : { previewRevision: outcome.previewRevision }),
        ...(referenceFailed ? { referenceFailed } : {}),
      });
      return;
    }
    setBusy(false);
    setError(describePublishOutcome(outcome));
  }

  return (
    <div
      className="insert-dialog-backdrop"
      onPointerDown={(event) => {
        // A stray click beside a form someone has been writing in is far more
        // likely a miss than a decision to abandon it. Cancel and Escape are
        // still there, and both now keep the draft.
        if (event.target !== event.currentTarget || busy || hasDraft) return;
        onClose();
      }}
    >
      <section
        className="publish-gallery-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="publish-gallery-title"
        data-testid="publish-gallery-dialog"
      >
        <header className="publish-gallery-header">
          <h2 id="publish-gallery-title">Publish circuit</h2>
          {!signedOut && (
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close dialog"
            >
              ×
            </button>
          )}
        </header>
        {signedOut ? (
          // Nothing to fill in until there is an account to publish under:
          // the byline, the ownership, and the credential all come from it.
          <div className="publish-gallery-signin" data-testid="publish-signin">
            <p>
              Publishing needs an account, so the circuit carries your name and
              stays yours to edit or withdraw.
            </p>
            {/* The page's one sign-in (#2157): every way this site offers,
                GitHub, Google or an emailed code, and the regional login. */}
            <div className="publish-gallery-signin-actions">
              <button
                type="button"
                data-testid="publish-signin-open"
                onClick={() => {
                  onClose();
                  requestSignIn();
                }}
              >
                Sign in
              </button>
            </div>
          </div>
        ) : (
          <>
            {publicationLinkLoading ? (
              <p role="status">Loading linked publication…</p>
            ) : null}
            {publicationLinkError ? (
              <p role="alert">
                {publicationLinkError}{" "}
                <button type="button" onClick={onRetryPublicationLink}>
                  Retry
                </button>
              </p>
            ) : null}
            {publicationLinkNotice ? <p>{publicationLinkNotice}</p> : null}
            {onLinkExisting &&
            !publicationLinkLoading &&
            !publicationLinkError ? (
              <details className="publish-gallery-link-existing">
                <summary>Use an existing Gallery publication…</summary>
                <p>
                  Paste its Gallery link to use this draft as the source.
                  Updating keeps the public link, likes, author and history. The
                  previous Shelf draft stays saved.
                </p>
                <input
                  aria-label="Existing Gallery link"
                  autoComplete="off"
                  placeholder="/g/…"
                  value={linkInput}
                  onChange={(event) => setLinkInput(event.currentTarget.value)}
                />
                <button
                  type="button"
                  disabled={busy || linkBusy || !linkInput.trim()}
                  onClick={() => {
                    setLinkBusy(true);
                    setError(null);
                    void onLinkExisting(linkInput)
                      .then(() => {
                        setMode("update");
                        setModeTouched(false);
                      })
                      .catch((cause: unknown) =>
                        setError(
                          cause instanceof Error
                            ? cause.message
                            : "Could not link this publication.",
                        ),
                      )
                      .finally(() => setLinkBusy(false));
                  }}
                >
                  {linkBusy ? "Loading…" : "Use this publication"}
                </button>
              </details>
            ) : null}
            {canUpdate ? (
              <div className="publish-gallery-mode" data-testid="publish-mode">
                <label>
                  <input
                    dir="auto"
                    type="radio"
                    name="publish-mode"
                    checked={mode === "update"}
                    onChange={() => {
                      if (mode !== "update") {
                        setSimulationChoice(undefined);
                        setManualIds([]);
                        setReportId(undefined);
                      }
                      setMode("update");
                      setModeTouched(true);
                    }}
                  />
                  {fix
                    ? `Fix ${fix.of}’s “${updateTarget?.name}” (replaces its drawing)`
                    : `Update “${updateTarget?.name}” (replaces that entry)`}
                </label>
                <label>
                  <input
                    dir="auto"
                    type="radio"
                    name="publish-mode"
                    checked={mode === "new"}
                    onChange={() => {
                      if (mode !== "new") {
                        setSimulationChoice(undefined);
                        setManualIds([]);
                        setReportId(undefined);
                      }
                      setMode("new");
                      setModeTouched(true);
                    }}
                  />
                  Publish as a new entry
                </label>
                {onShowHistory && !fix ? (
                  <button
                    type="button"
                    className="publish-gallery-history-link"
                    data-testid="publish-history"
                    onClick={onShowHistory}
                  >
                    Version history…
                  </button>
                ) : null}
              </div>
            ) : null}
            {fix && fix.edits && !fix.edits.allowed ? (
              <p
                className="publish-gallery-note"
                data-testid="publish-fix-locked"
              >
                Fixing {fix.of}&apos;s drawing opens once you have published{" "}
                {fix.edits.needed} circuits of your own (you have{" "}
                {fix.edits.contributions}). Until then, publish it as a new
                entry.
              </p>
            ) : null}
            {fixing ? (
              <p className="publish-gallery-note" data-testid="publish-fix">
                Only the drawing changes: {fix!.of}&apos;s name, description and
                byline stay, and the circuit shows “fixed by{" "}
                {session?.displayName}”.
              </p>
            ) : null}
            <div className="publish-gallery-fields" hidden={fixing}>
              <label>
                Circuit name
                <input
                  dir="auto"
                  aria-label="Circuit name"
                  autoComplete="off"
                  value={name}
                  maxLength={120}
                  autoFocus
                  onChange={(event) => {
                    setNameEdited(true);
                    setName(event.currentTarget.value);
                  }}
                />
              </label>
              <label>
                <span className="publish-field-title">
                  Description{" "}
                  <span
                    id="publish-gallery-description-count"
                    className="publish-gallery-count"
                    data-over={descriptionTooLong ? "true" : "false"}
                    data-testid="publish-description-count"
                  >
                    {descriptionTooLong
                      ? `${descriptionLength} / ${GALLERY_DESCRIPTION_LIMIT} characters · shorten to publish`
                      : `${descriptionLength} / ${GALLERY_DESCRIPTION_LIMIT}`}
                  </span>
                </span>
                <textarea
                  dir="auto"
                  aria-label="Description"
                  aria-describedby="publish-gallery-description-count"
                  aria-invalid={descriptionTooLong}
                  value={description}
                  rows={2}
                  placeholder="Describe your circuit (optional)"
                  onChange={(event) => {
                    setDescriptionEdited(true);
                    setDescription(event.currentTarget.value);
                  }}
                />
              </label>
              <div className="publish-gallery-tags" data-testid="publish-tags">
                <span className="publish-field-title">
                  Tags{" "}
                  <span className="publish-gallery-optional">
                    {tags.length} / 12
                  </span>
                </span>
                {tags.length > 0 ? (
                  <div className="publish-gallery-tag-chips">
                    {tags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="publish-gallery-tag"
                        data-testid={`publish-tag-${tag}`}
                        title="Remove tag"
                        onClick={() => {
                          setTagsEdited(true);
                          setTags((previous) =>
                            previous.filter((candidate) => candidate !== tag),
                          );
                        }}
                      >
                        {galleryTagLabel(tag)} ×
                      </button>
                    ))}
                  </div>
                ) : null}
                <input
                  dir="auto"
                  aria-label="Add tag"
                  autoComplete="off"
                  placeholder="Add a tag and press Enter"
                  value={tagDraft}
                  maxLength={32}
                  onChange={(event) => setTagDraft(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === ",") {
                      event.preventDefault();
                      addTag(tagDraft);
                    }
                  }}
                />
                <div className="publish-gallery-tag-presets">
                  {(presetsOpen
                    ? presets
                    : presets.slice(0, FOLDED_TAG_PRESETS)
                  ).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      data-testid={`publish-preset-${preset.replace(/\s/gu, "-")}`}
                      onClick={() => addTag(preset)}
                    >
                      + {galleryTagLabel(preset)}
                    </button>
                  ))}
                  {presets.length > FOLDED_TAG_PRESETS ? (
                    <button
                      type="button"
                      aria-expanded={presetsOpen}
                      aria-label={
                        presetsOpen
                          ? "Fewer tag suggestions"
                          : "More tag suggestions"
                      }
                      data-testid="publish-presets-more"
                      onClick={() => setPresetsOpen(!presetsOpen)}
                    >
                      {presetsOpen ? "Less" : "More …"}
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="publish-options">
              {dataset ? (
                <p>
                  Save the drawing correction under the existing{" "}
                  <a href={dataset.homepage}>{dataset.name}</a> terms (
                  {dataset.license}).
                </p>
              ) : (
                <details className="publish-scope">
                  <summary>
                    Publish options{" "}
                    <span>
                      {fixing ? "Drawing changes only" : "All sheets"}
                      {reviewProject?.documents.length === 1 &&
                      reviewProject.documents[0] &&
                      !fixing
                        ? " · " + reviewProject.documents[0].name
                        : null}
                      {publicSimulation ? " + testbenches" : null}
                    </span>
                  </summary>
                  <p className="publish-gallery-note">
                    {reviewProject
                      ? preview(
                          { ...reviewProject, simulationFolders: selected },
                          publicSimulation,
                          fixing,
                        )
                      : fixing
                        ? "Only your drawing changes are dedicated."
                        : "All sheets and public details"}
                  </p>
                </details>
              )}
              {reviewProject &&
                !dataset &&
                (sourceReceipts(reviewProject, updating)?.length ? (
                  <PublishOption
                    title="Public sources"
                    id="publish-copy-note"
                    note="Credit this Branch or inserted Cells. Save to Cloud to keep credit in this browser for up to 30 days. Use the same account and region."
                  >
                    <input
                      type="checkbox"
                      aria-describedby="publish-copy-note"
                      checked={includeSources}
                      onChange={(event) =>
                        setIncludeSources(event.currentTarget.checked)
                      }
                    />{" "}
                    Credit Gallery sources
                  </PublishOption>
                ) : (
                  <p className="publish-gallery-note">
                    No confirmed Gallery source.
                  </p>
                ))}
              {blocked ? (
                <p role="alert">
                  Remove embedded model sources and private component drafts
                  before publishing. You can still save privately.
                </p>
              ) : null}

              {!fixing && (
                <>
                  {latest && (
                    <PublishOption
                      title="Latest run details"
                      id="publish-report-note"
                      note="Shares the selected folder files, measurements, Specs and runtime digests as an author report. Raw waveforms stay local."
                    >
                      <input
                        type="checkbox"
                        checked={shareReport}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setReportId(checked ? latest.id : undefined);
                        }}
                      />{" "}
                      Share {latest.name} files and latest report
                    </PublishOption>
                  )}
                  <PublishOption
                    title="Testbench details"
                    id="publish-simulation-note"
                    note="Drawn stimuli remain visible on all sheets. Review all sheets and rights before publishing."
                  >
                    <input
                      type="checkbox"
                      data-testid="publish-simulation"
                      aria-describedby="publish-simulation-note"
                      checked={publicSimulation}
                      onChange={(event) => {
                        setSimulationChoice(event.currentTarget.checked);
                        if (!event.currentTarget.checked) {
                          setManualIds([]);
                          setReportId(undefined);
                        }
                      }}
                    />{" "}
                    Select Testbenches to share
                  </PublishOption>
                  {publicSimulation && (
                    <fieldset>
                      <legend>Share selected folders only</legend>
                      {reviewProject?.simulationFolders.map((folder) => (
                        <label key={folder.id} style={{ display: "block" }}>
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(folder.id)}
                            onChange={(event) => {
                              if (folder.id === latestId)
                                setReportId(undefined);
                              const checked = event.currentTarget.checked;
                              if (checked) setSimulationChoice(true);
                              setManualIds((prev) =>
                                !checked
                                  ? prev.filter((id) => id !== folder.id)
                                  : [...prev, folder.id],
                              );
                            }}
                          />{" "}
                          {folder.name} -{" "}
                          {testRelationship(reviewProject, folder)}{" "}
                          <small>{testCredit(folder)}</small>
                        </label>
                      ))}
                      <p className="publish-gallery-note">
                        All files in selected folders will be public. Remove
                        restricted files first. Save your full Project privately
                        before publishing a subset.
                      </p>
                    </fieldset>
                  )}
                  <PublishOption
                    title="AI label details"
                    id="publish-gallery-ai-note"
                    note={
                      aiAccount
                        ? "An AI account's circuits always carry it"
                        : agentEdited
                          ? "An Agent worked on this Project"
                          : "Shows an AI tag on the card"
                    }
                  >
                    <input
                      type="checkbox"
                      data-testid="publish-ai"
                      aria-describedby="publish-gallery-ai-note"
                      checked={aiAccount || aiGenerated}
                      disabled={aiAccount}
                      onChange={(event) => {
                        setAiEdited(true);
                        setAiGenerated(event.currentTarget.checked);
                      }}
                    />{" "}
                    <span>
                      AI-generated
                      {agentEdited && !aiAccount && (
                        <span className="publish-gallery-optional">
                          {" "}
                          · Agent activity
                        </span>
                      )}
                    </span>
                  </PublishOption>
                </>
              )}
              {!dataset && (
                <PublishOption
                  title="CC0 details"
                  id="publish-cc0-note"
                  note={
                    <>
                      {statement} {withdrawal} Private saves are separate.
                    </>
                  }
                >
                  <input
                    type="checkbox"
                    data-testid="publish-authority"
                    aria-describedby="publish-cc0-note"
                    checked={authorized}
                    onChange={(event) =>
                      setAuthorized(event.currentTarget.checked)
                    }
                  />
                  <span>
                    I have the right to irrevocably release{" "}
                    {fixing ? "my drawing changes" : "this work"} under{" "}
                    <a href={cc0} target="_blank" rel="noreferrer">
                      CC0 1.0
                    </a>
                    .
                  </span>
                </PublishOption>
              )}
            </div>
            {ownReference && !fixing ? (
              <label
                className="publish-gallery-reference"
                data-testid="publish-reference"
              >
                <input
                  type="checkbox"
                  checked={shareReference}
                  onChange={(event) =>
                    setShareReference(event.currentTarget.checked)
                  }
                />
                <img src={ownReference.url} alt="Your reference image" />
                <span>
                  Publish my reference image with it
                  <span className="publish-gallery-optional">
                    I may share it separately, outside the CC0 dedication
                  </span>
                </span>
              </label>
            ) : null}
            {gateReport && gateReport.failures.length > 0 ? (
              <details
                className="publish-gallery-gates"
                data-testid="publish-gallery-gates"
              >
                <summary>
                  {gateReport.failures.length} quality{" "}
                  {gateReport.failures.length === 1 ? "warning" : "warnings"}
                  <span>Publishing allowed</span>
                </summary>
                <ul>
                  {gateReport.failures.map((failure) => (
                    <li
                      key={failure.code}
                      data-testid={`publish-gate-${failure.code}`}
                    >
                      {failure.message}
                      {failure.count > 1 ? ` (${failure.count})` : ""}
                      {failure.findings?.length
                        ? null
                        : failure.examples.length > 0
                          ? ` — ${failure.examples.join(", ")}`
                          : ""}
                      {failure.code === "label-clearance" && onArrangeLabels ? (
                        <>
                          {" "}
                          <button
                            type="button"
                            className="publish-gallery-gate-action"
                            data-testid="publish-arrange-labels"
                            disabled={busy}
                            onClick={arrangeLabels}
                          >
                            Arrange labels
                          </button>
                        </>
                      ) : null}
                      {failure.findings?.length ? (
                        <ul className="publish-gallery-findings">
                          {failure.findings
                            .slice(0, LISTED_FINDINGS)
                            .map((finding, index) => (
                              <li key={`${finding.code}-${index}`}>
                                {finding.subject ? `${finding.subject}: ` : ""}
                                {finding.message}
                              </li>
                            ))}
                          {failure.count > LISTED_FINDINGS ? (
                            <li>
                              … and {failure.count - LISTED_FINDINGS} more
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {arrangeNote ? (
              <p
                className="publish-gallery-note"
                role="status"
                data-testid="publish-arrange-note"
              >
                {arrangeNote}
              </p>
            ) : null}
            {topologyProject && (
              <details className="publish-checks" open={openedFromCheckNotice}>
                <summary>Check duplicates</summary>
                <div className="publish-check-body">
                  <GalleryTopologyCheck
                    project={topologyProject}
                    openedFromCheckNotice={openedFromCheckNotice}
                    excludeProjectId={cloudProjectId}
                    excludeGalleryEntryId={updateTarget?.id ?? null}
                  />
                </div>
              </details>
            )}
            <p className="publish-gallery-note" hidden={fixing}>
              {updating
                ? `Publishing as ${session?.displayName} · Updates the entry in place`
                : `Publishing as ${session?.displayName} · Public immediately`}
            </p>
            {!updating && quota && !quota.exempt ? (
              <p
                className="publish-gallery-note"
                data-testid="publish-quota"
                data-spent={quotaSpent ? "true" : "false"}
              >
                {quotaSpent
                  ? `Today's ${quota.limit} new entries are published`
                  : `${quota.remaining} of ${quota.limit} new entries left today`}
                {` · resets at 00:00 UTC${untilReset(quota.resetsAt)}`}
              </p>
            ) : null}
          </>
        )}
        {error ? (
          <p role="alert" className="publish-gallery-error">
            {error}
          </p>
        ) : null}
        <div
          className="publish-gallery-actions"
          role="group"
          aria-label="Publication actions"
        >
          <button type="button" disabled={busy} onClick={onClose}>
            {signedOut ? "Close" : "Cancel"}
          </button>
          {signedOut ? null : (
            <button
              type="button"
              className="publish-gallery-primary"
              disabled={
                (!dataset && !authorized) ||
                selectionMissing ||
                blocked ||
                busy ||
                linkBusy ||
                publicationLinkLoading ||
                !!publicationLinkError ||
                name.trim() === "" ||
                descriptionTooLong ||
                quotaSpent
              }
              onClick={() => void submit()}
            >
              {busy ? "Publishing…" : dataset ? "Save dataset fix" : action}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
