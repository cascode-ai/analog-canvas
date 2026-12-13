import { installedProcess } from "@icm/model";
import { deviceModelChoices, currentModelChoice } from "./model-catalog";
import { ModelChoiceSelect } from "./model-choice-select";
import {
  lazy,
  Suspense,
  useMemo,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  planLogicalNetRename,
  type ProjectStructureEdit,
} from "@icm/edit-engine";
import {
  createNetlistCodeEditSession,
  netlistInstanceAtLine,
  netlistInstanceRanges,
  netlistNodeAtOffset,
} from "./netlist-code-edit";
import type {
  NetlistDiagnostic,
  PrintedNetlistInstance,
  PrintedNetlistNode,
} from "@icm/netlist";
import type { CircuitProject, ObjectLocator } from "@icm/model";
import { NetlistCodeSelect, NetlistCopyButton } from "./netlist-code-controls";
import { NetlistNodeActions } from "./netlist-node-actions";
import { PassiveConversionControl } from "./passive-conversion-control";
import { planNetlistNodeReconnect } from "./netlist-node-commands";
import type { SymbolResolver } from "@icm/symbols";
import { NETLIST_DRAFT_EXPORT_MESSAGE } from "../editor-shell/edit-blockers";
import {
  netlistMode,
  netlistModeOptions,
  type NetlistMode,
} from "./netlist-mode";
import type { NativeExternalTarget } from "../../hosts/native-external-links";
import { lazyChunk } from "../../components/chunk-load-fallback";
import {
  preparedNetlistDefaults,
  type ProcessValueConversion,
} from "./netlist-process";
import {
  NETLIST_PROFILE_IDS,
  NETLIST_PROFILE_LABELS,
  NETLIST_QUICK_TARGET_FAMILIES,
  type NetlistExportProfile,
  type NetlistProfileId,
  type NetlistQuickTargetFamily,
} from "./netlist-process-presets";
import {
  createDraftNetlistPreview,
  type DesignNetlistExportResult,
  unfinishedDrawingDiagnostics,
  type NetlistFormat,
  type NetlistNamingProfile,
} from "@icm/netlist";
import {
  codeViewportHeight,
  StaticCodeView,
} from "../project-code/static-code-view";
import type { CodeDraftDocument } from "../project-code/held-code-draft";
import { useAuthoringDocument } from "../user-components/use-authoring-document";

const ProjectTextEditor = lazy(
  () => import("../project-code/project-text-editor"),
);

// RNL's writer and symbol table load with the first RNL netlist mode.
const RnlNetlistView = lazyChunk("inline", () =>
  import("./rnl-netlist-view").then((module) => ({
    default: module.RnlNetlistView,
  })),
);

/**
 * What a finding is about, to tell equal messages apart: the part (and pin)
 * it names, and the Cell when that is not the one being exported.
 */
export function netlistIssueTarget(
  project: CircuitProject,
  locator: ObjectLocator,
  rootDocumentId: string,
): string | null {
  const document = project.documents.find(
    (item) => item.id === locator.documentId,
  );
  const endpoint = locator.endpoint;
  const instanceId =
    locator.kind === "instance"
      ? locator.objectId
      : endpoint?.kind === "terminal"
        ? endpoint.instanceId
        : null;
  const instance = instanceId
    ? document?.instances.find((item) => item.id === instanceId)
    : undefined;
  const part = instance
    ? `${instance.reference ?? instance.id}${
        endpoint?.kind === "terminal" ? `.${endpoint.pinName}` : ""
      }`
    : null;
  const cell =
    document && document.id !== rootDocumentId ? `in ${document.name}` : null;
  return [part, cell].filter(Boolean).join(" ") || null;
}

const staleNodeMessage =
  "The circuit or netlist changed. Select the node again.";

/** Live structural output. Diagnostics belong outside the copyable code. */
export function NetlistCodePanel({
  project,
  result,
  onRefresh,
  draftDocument,
  rootDocumentId,
  onRootChange,
  format,
  rnl = false,
  namingProfile,
  onModeChange,
  onReset,
  onCopy,
  onSaveFile,
  externalLinksEnabled,
  onOpenExternalLink,
  configurationError,
  onApply,
  onFocusInstance,
  onFocusNode,
  nodeEditing,
  selection,
  onNavigateDiagnostic,
  profiles,
  selectedProcess,
  onRestore,
  onProcessChange,
  onDeviceTargetChange,
}: {
  /**
   * Where the unapplied draft lives: the editor's, so closing or switching the
   * panel keeps it (#2193). Left out, the panel keeps one of its own.
   */
  draftDocument?: CodeDraftDocument | undefined;
  project: CircuitProject;
  result: DesignNetlistExportResult | null;
  onRefresh(): void;
  rootDocumentId?: string | undefined;
  onRootChange?(documentId: string): void;
  format: NetlistFormat;
  /** Show the drawing written into the netlist as RNL, read-only. */
  rnl?: boolean;
  namingProfile: NetlistNamingProfile;
  onModeChange(mode: NetlistMode): void;
  onReset(): void;
  /** Puts the current netlist on the clipboard, as the Netlist menu's Copy does. */
  onCopy(): void;
  onSaveFile?(): void;
  /** Whether the build may link outside itself; the RNL view's About link. */
  externalLinksEnabled?: boolean | undefined;
  onOpenExternalLink?: ((target: NativeExternalTarget) => void) | undefined;
  configurationError: string | null;
  onApply(edits: ProjectStructureEdit[]): boolean;
  onFocusInstance(instance: PrintedNetlistInstance | null): void;
  onFocusNode?(node: PrintedNetlistNode | null): void;
  nodeEditing?: { resolver: SymbolResolver; currentProject(): CircuitProject };
  /** Parts selected on the canvas: their printed lines are lit and shown. */
  selection?: {
    documentId: string;
    instanceIds: readonly string[];
    netId?: string | undefined;
  };
  /** Show a finding's object on the canvas. */
  onNavigateDiagnostic?(diagnostic: NetlistDiagnostic): void;
  profiles: Record<NetlistProfileId, NetlistExportProfile>;
  selectedProcess: NetlistProfileId;
  onRestore?(scope: import("./global-models").RestoreScope): void;
  onProcessChange(id: NetlistProfileId): void;
  onDeviceTargetChange(
    family: NetlistQuickTargetFamily,
    target: string,
    process: NetlistProfileId,
  ): void;
}) {
  const process = selectedProcess;
  const savedProcess = project.netlistSettings?.process;
  const unavailable =
    savedProcess && !installedProcess(savedProcess) ? savedProcess : undefined;
  const profile = profiles[process];
  const [processError, setProcessError] = useState<string | null>(null);
  const [processConversions, setProcessConversions] = useState<
    readonly ProcessValueConversion[]
  >([]);
  function applyProcessPlan(
    plan: () => {
      edits: ProjectStructureEdit[];
      conversions: readonly ProcessValueConversion[];
    },
  ) {
    try {
      const { edits, conversions } = plan();
      if (edits.length && !onApply(edits))
        throw new Error(
          "Could not apply device mappings. The circuit has not changed.",
        );
      setProcessError(null);
      setProcessConversions(conversions);
      return true;
    } catch (error) {
      setProcessError(
        error instanceof Error ? error.message : "Could not apply process",
      );
      setProcessConversions([]);
      return false;
    }
  }
  // What the process still owes this circuit: devices drawn before it was
  // chosen, or before the editor bound them at all, remain blocked until the
  // defaults are authored. Counting is the same plan the button applies, so
  // the number and the action cannot disagree.
  const preparedDefaults = useMemo(() => {
    if (configurationError) return null;
    try {
      return preparedNetlistDefaults(project, profile);
    } catch {
      return null;
    }
  }, [project, profile, configurationError]);
  const pendingDefaults = preparedDefaults?.instanceCount ?? 0;
  const { document: heldDraft, value: held } = useAuthoringDocument(
    () => null,
    draftDocument,
  );
  const dirty = held !== null;
  // A drawing that does not extract yet still shows what it says: a draft,
  // read-only, with ? where the drawing is silent and its flagged cards in
  // yellow. Copy and export keep waiting for the strict netlist.
  const draftPreview = useMemo(
    () =>
      !dirty && result?.status === "blocked"
        ? createDraftNetlistPreview(project, {
            format,
            namingProfile,
            includeNodeLocations: !rnl,
            ...(rootDocumentId ? { rootDocumentId } : {}),
          })
        : null,
    [project, format, namingProfile, rootDocumentId, result, rnl, dirty],
  );
  const unfinished = result
    ? unfinishedDrawingDiagnostics(result.diagnostics)
    : [];
  // Every finding that keeps this netlist from being taken away, not only the
  // first: blocking errors, or, when the text still prints, what makes the
  // drawing unfinished. Each one leads to its object on the canvas.
  const issues: NetlistDiagnostic[] = configurationError
    ? []
    : result?.status === "blocked"
      ? result.diagnostics.filter((item) => item.severity === "error")
      : unfinished;
  const modelWarnings =
    !configurationError && result?.status === "ready"
      ? result.diagnostics.filter(
          ({ code }) =>
            code === "MODEL_IMPLEMENTATION_MISSING" ||
            code === "MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED",
        )
      : [];
  const findings = [...issues, ...modelWarnings];
  const findingLabel = issues.length ? "issue" : "warning";
  const error = configurationError
    ? `Fix Netlist configuration: ${configurationError}`
    : result?.status === "blocked" && issues.length === 0
      ? "Resolve the Check Report findings before copying"
      : null;
  const exportRoot = rootDocumentId ?? project.topDocumentId;
  const source = result?.status === "ready" ? result.file.text : "";
  const editSession = useMemo(
    () =>
      result?.status === "ready"
        ? createNetlistCodeEditSession(project, result)
        : null,
    [project, result],
  );
  const revision = useMemo(
    () =>
      JSON.stringify([
        project.structureRevision,
        project.documents.map(({ id, revision }) => [id, revision]),
      ]),
    [project],
  );
  const draft = held?.text ?? source;
  const editBaseline = held?.base ?? source;
  const [applyError, setApplyError] = useState<string | null>(null);
  const dropDraft = () => heldDraft.set(null);

  const conflict =
    dirty && (source !== editBaseline || revision !== held.baseRevision);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const focusRef = useRef(onFocusInstance);
  focusRef.current = onFocusInstance;
  const nodeFocusRef = useRef(onFocusNode);
  nodeFocusRef.current = onFocusNode;
  const [cursorInstance, setCursorInstance] =
    useState<PrintedNetlistInstance | null>(null);
  const [cursorNode, setCursorNode] = useState<PrintedNetlistNode | null>(null);
  const focusInstance = (instance: PrintedNetlistInstance | null) => {
    setCursorInstance(instance);
    onFocusInstance(instance);
  };
  useEffect(
    () => () => {
      focusRef.current(null);
      nodeFocusRef.current?.(null);
    },
    [],
  );
  useLayoutEffect(() => {
    if (!dirty) setApplyError(null);
  }, [source]);
  function apply() {
    if (!dirty) return true;
    if (
      conflict ||
      !editSession ||
      (nodeEditing && nodeEditing.currentProject() !== project)
    )
      return false;
    const plan = editSession.plan(draftRef.current);
    if (!plan.ok) {
      setApplyError(plan.message);
      return false;
    }
    if (plan.edits.length && !onApply(plan.edits)) {
      setApplyError(
        "Edit rejected. Check the device prefix and duplicate names; the circuit keeps the last valid values.",
      );
      return false;
    }
    dropDraft();
    setApplyError(null);
    return true;
  }

  function refresh() {
    const pending = heldDraft.read();
    if (pending) heldDraft.set({ ...pending, applyManually: true });
    onRefresh();
    focusInstance(null);
  }
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const hasModelSources = Boolean(
    result?.status === "ready" && result.locations.modelSources?.length,
  );
  const manualApply = hasModelSources || Boolean(held?.applyManually);
  useEffect(() => {
    if (!dirty || conflict || manualApply) return;
    const timer = setTimeout(() => {
      if (
        !heldDraft.read()?.applyManually &&
        document.activeElement !== refreshButton.current
      )
        applyRef.current();
    }, 500);
    return () => clearTimeout(timer);
  }, [draft, dirty, conflict, manualApply, heldDraft]);
  const nodeLocations =
    draftPreview?.locations.nodes ??
    (!dirty && draft === source && result?.status === "ready"
      ? result.locations.nodes
      : undefined);
  useEffect(() => {
    nodeFocusRef.current?.(null);
  }, [nodeLocations]);

  function focus(
    position: number,
    characterOffset: number,
    externalSourceUpdate: boolean,
  ) {
    if (externalSourceUpdate) return;
    // onChange updates the ref synchronously before CodeMirror reports its
    // caret, including before React has rendered the unsaved draft.
    const node =
      nodeLocations && (draftPreview || draftRef.current === source)
        ? netlistNodeAtOffset(nodeLocations, characterOffset)
        : null;
    setCursorNode(node);
    onFocusNode?.(node);
    if (node?.netId) return focusInstance(null);
    if (draftPreview)
      return focusInstance(
        netlistInstanceAtLine(
          draftPreview.text,
          position,
          draftPreview.locations.instances,
        ),
      );
    if (result?.status !== "ready") return focusInstance(null);
    const plan = editSession!.analyze(draftRef.current);
    focusInstance(
      plan.ok
        ? netlistInstanceAtLine(draftRef.current, position, plan.instances)
        : null,
    );
  }
  // The code and the canvas light the same parts: those selected on the
  // canvas, and the one the cursor names here. A part picked on the canvas
  // takes over from the cursor's, and only a new pick scrolls the code.
  const selectedPassiveId =
    selection?.instanceIds.length === 1 ? selection.instanceIds[0] : undefined;
  const selectionKey = selection
    ? JSON.stringify([
        selection.documentId,
        selection.instanceIds,
        selection.netId,
      ])
    : "";
  useEffect(() => {
    if (selection?.instanceIds.length || selection?.netId)
      setCursorInstance(null);
    // Keyed by content: the same ids in a new array are the same pick.
  }, [selectionKey]);
  const highlightedRanges = useMemo(() => {
    let instances: readonly PrintedNetlistInstance[];
    if (draftPreview) instances = draftPreview.locations.instances;
    else {
      if (result?.status !== "ready") return [];
      const plan = editSession!.analyze(draft);
      if (!plan.ok) return [];
      instances = plan.instances;
    }
    return [
      ...(selection
        ? netlistInstanceRanges(
            instances,
            selection.documentId,
            selection.instanceIds,
          )
        : []),
      ...(cursorInstance
        ? netlistInstanceRanges(instances, cursorInstance.documentId, [
            cursorInstance.instanceId,
          ])
        : []),
      ...(selection?.netId
        ? (nodeLocations ?? []).flatMap((node) =>
            node.documentId === selection.documentId &&
            node.netId === selection.netId
              ? [
                  {
                    from: node.startOffset,
                    to: node.endOffset,
                    tone: "node" as const,
                  },
                ]
              : [],
          )
        : []),
      ...(draftPreview?.flagged ?? []).map((card) => ({
        from: card.startOffset,
        to: card.endOffset,
        tone: "warning" as const,
      })),
    ];
  }, [
    editSession,
    result,
    draft,
    draftPreview,
    selectionKey,
    cursorInstance,
    nodeLocations,
  ]);
  const focusedNode =
    !rnl && !draftPreview && cursorNode && nodeLocations?.includes(cursorNode)
      ? cursorNode
      : null;
  function applyNodeEdit(
    node: PrintedNetlistNode,
    plan: (resolver: SymbolResolver) => ProjectStructureEdit[] | string,
  ) {
    if (
      !nodeEditing ||
      heldDraft.read() ||
      node !== focusedNode ||
      nodeEditing.currentProject() !== project
    )
      return staleNodeMessage;
    const edits = plan(nodeEditing.resolver);
    if (typeof edits === "string") return edits;
    if (edits.length > 0 && !onApply(edits))
      return "The Net edit was rejected.";
    setCursorNode(null);
    onFocusNode?.(null);
    return null;
  }

  const editError = conflict
    ? "The canvas or Agent changed the netlist. Discard the draft to load the current netlist."
    : applyError;
  const shown = draftPreview ? draftPreview.text : draft;
  const invalid =
    !draftPreview && (!!error || issues.length > 0 || !!editError);
  const lineCount = shown.split(/\r\n?|\n/u).length;
  return (
    <section
      className="netlist-profile-code netlist-live-code"
      aria-label="Live netlist"
    >
      <div className="netlist-code-controls">
        <div className="netlist-code-selects">
          {onRootChange && project.documents.length > 1 ? (
            <label>
              <span>Entry</span>
              <select
                aria-label="Netlist entry Cell"
                value={rootDocumentId ?? ""}
                disabled={dirty}
                onChange={(event) => onRootChange(event.currentTarget.value)}
              >
                <option value="">Default Top</option>
                {project.documents.map((cell) => (
                  <option key={cell.id} value={cell.id}>
                    {cell.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <NetlistCodeSelect
            label="Format"
            ariaLabel="Netlist format"
            value={netlistMode(format, rnl)}
            options={netlistModeOptions}
            onChange={(value) => onModeChange(value as NetlistMode)}
          />
          <NetlistCodeSelect
            label="Process"
            ariaLabel="Netlist process"
            value={unavailable ?? process}
            disabled={dirty}
            options={[
              ...(unavailable
                ? [
                    {
                      value: unavailable,
                      label: "Missing package · " + unavailable,
                    },
                  ]
                : []),
              ...NETLIST_PROFILE_IDS.map((id) => ({
                value: id,
                label: NETLIST_PROFILE_LABELS[id],
              })),
            ]}
            onChange={(value) => {
              if (value === unavailable) return;
              const id = value as NetlistProfileId;
              onProcessChange(id);
            }}
          />
        </div>
        <div className="netlist-code-actions">
          {manualApply && dirty ? (
            <button
              type="button"
              aria-label={
                hasModelSources ? "Apply model edits" : "Apply netlist edits"
              }
              title={
                hasModelSources ? "Apply model edits" : "Apply netlist edits"
              }
              disabled={conflict}
              onClick={() => apply()}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path
                  d="m4 10 4 4 8-8"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            className="netlist-code-refresh"
            data-testid="refresh-netlist-panel"
            ref={refreshButton}
            aria-label="Refresh netlist"
            title="Regenerate the netlist from the circuit"
            onClick={refresh}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path
                d="M16 7a6.5 6.5 0 1 0 .3 5 M16 2v5h-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          {/* Copying is at hand beside the code it copies. An unapplied draft
              is not the circuit yet, so copying waits for Apply or Discard. */}
          <NetlistCopyButton
            testId="copy-netlist-panel"
            title={
              dirty
                ? NETLIST_DRAFT_EXPORT_MESSAGE
                : draftPreview
                  ? "Copy netlist · finish each ? first"
                  : "Copy netlist"
            }
            disabled={dirty || !!draftPreview}
            onCopy={onCopy}
          />
          {onSaveFile ? (
            <button
              type="button"
              aria-label="Save netlist file…"
              title={
                dirty ? NETLIST_DRAFT_EXPORT_MESSAGE : "Save netlist file…"
              }
              disabled={dirty || !!draftPreview}
              onClick={onSaveFile}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path
                  d="M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          ) : null}
        </div>
      </div>
      {rnl ? (
        <Suspense
          fallback={
            <div className="rnl-netlist" aria-label="RNL netlist">
              <p className="netlist-edit-hint">Writing RNL…</p>
            </div>
          }
        >
          <RnlNetlistView
            project={project}
            format={format}
            namingProfile={namingProfile}
            rootDocumentId={rootDocumentId}
            externalLinksEnabled={externalLinksEnabled}
            onOpenExternalLink={onOpenExternalLink}
          />
        </Suspense>
      ) : (
        <div
          className="netlist-code-viewport"
          data-line-count={lineCount}
          style={codeViewportHeight(lineCount)}
        >
          <Suspense
            fallback={
              <StaticCodeView
                ariaLabel="Loading Netlist code editor"
                value={shown}
                invalid={invalid}
              />
            }
          >
            <ProjectTextEditor
              ariaLabel="Netlist code"
              language="netlist"
              value={shown}
              readOnly={!!draftPreview}
              invalid={invalid}
              onChange={(text) => {
                draftRef.current = text;
                heldDraft.set(
                  text === editBaseline
                    ? null
                    : {
                        ...heldDraft.read(),
                        text,
                        base: editBaseline,
                        baseRevision: held?.baseRevision ?? revision,
                      },
                );
                setApplyError(null);
              }}
              onEnter={() => {
                if (!hasModelSources) apply();
              }}
              onModEnter={apply}
              onBlur={(event) => {
                onFocusNode?.(null);
                if (
                  !manualApply &&
                  event.relatedTarget !== refreshButton.current
                )
                  applyRef.current();
              }}
              onCursorChange={focus}
              highlightedRanges={highlightedRanges}
              revealHighlight={selectionKey}
            />
          </Suspense>
        </div>
      )}
      <div
        className="netlist-device-mapping"
        aria-label="Netlist output options"
      >
        {NETLIST_QUICK_TARGET_FAMILIES.map((family) => {
          const label =
            family === "resistor"
              ? "R"
              : family === "capacitor"
                ? "C"
                : family === "inductor"
                  ? "L"
                  : family.toUpperCase();
          const target = profile.devices[family].target;
          const choices = deviceModelChoices(
            project,
            rootDocumentId ?? project.topDocumentId,
            process,
            family,
          );
          if (!choices.some((choice) => choice.value === target))
            choices.push(currentModelChoice(family, target));
          return (
            <label
              key={family}
              title="Updates all devices following this family, including new placements"
            >
              <span>{label}</span>
              <ModelChoiceSelect
                label={`${label} netlist target`}
                value={target}
                choices={choices}
                disabled={dirty}
                onChange={(value) =>
                  onDeviceTargetChange(family, value, process)
                }
              />
            </label>
          );
        })}
        <div className="netlist-mapping-actions">
          {onRestore ? (
            <>
              <button
                type="button"
                className="netlist-default-action"
                disabled={dirty}
                aria-label="Follow global"
                popoverTarget="netlist-follow-global"
              >
                Follow…
              </button>
              <div
                id="netlist-follow-global"
                className="netlist-follow-options"
                popover="auto"
                role="group"
                aria-label="Follow global"
              >
                <strong>Follow global</strong>
                {selection?.instanceIds.length ? (
                  <button
                    type="button"
                    popoverTarget="netlist-follow-global"
                    popoverTargetAction="hide"
                    onClick={() => onRestore(selection)}
                  >
                    Selection
                  </button>
                ) : null}
                {NETLIST_QUICK_TARGET_FAMILIES.map((family) => (
                  <button
                    type="button"
                    key={family}
                    popoverTarget="netlist-follow-global"
                    popoverTargetAction="hide"
                    onClick={() => onRestore({ family })}
                  >
                    All {family.toUpperCase()}
                  </button>
                ))}
              </div>
            </>
          ) : null}
          {pendingDefaults > 0 ? (
            <button
              type="button"
              className="netlist-fill-defaults"
              data-testid="netlist-fill-defaults"
              disabled={dirty}
              title={`Fill missing models and values on the ${pendingDefaults} ${
                pendingDefaults === 1 ? "device" : "devices"
              } using the ${NETLIST_PROFILE_LABELS[process]} defaults`}
              onClick={() => {
                if (preparedDefaults) applyProcessPlan(() => preparedDefaults);
              }}
            >
              Fill {pendingDefaults}{" "}
              {pendingDefaults === 1 ? "device" : "devices"}
            </button>
          ) : null}
          <button
            type="button"
            className="netlist-default-action"
            disabled={dirty}
            onClick={onReset}
          >
            Default
          </button>
        </div>
      </div>
      {!dirty && selection && selectedPassiveId ? (
        <PassiveConversionControl
          key={`${selection.documentId}:${selectedPassiveId}`}
          documentId={selection.documentId}
          instanceId={selectedPassiveId}
          project={project}
          profile={profile}
          onApply={onApply}
        />
      ) : null}
      {!rnl && dirty ? (
        <div className="project-code-actions">
          <button
            type="button"
            onClick={() => {
              dropDraft();
              setApplyError(null);
              focusInstance(null);
            }}
          >
            Discard draft
          </button>
        </div>
      ) : null}
      {focusedNode && nodeEditing ? (
        <NetlistNodeActions
          key={JSON.stringify([
            focusedNode.documentId,
            focusedNode.startOffset,
            focusedNode.netId,
          ])}
          project={project}
          node={focusedNode}
          printedName={source.slice(
            focusedNode.startOffset,
            focusedNode.endOffset,
          )}
          onReconnect={(node, netId) =>
            applyNodeEdit(node, (resolver) =>
              planNetlistNodeReconnect(project, node, netId, resolver),
            )
          }
          onRename={(node, name) =>
            applyNodeEdit(node, () =>
              node.netId
                ? planLogicalNetRename(
                    project,
                    node.documentId,
                    node.netId,
                    name,
                  )
                : "Select an authored Net to rename.",
            )
          }
        />
      ) : null}
      {!rnl && !dirty && cursorNode && !focusedNode ? (
        <p role="status">{staleNodeMessage}</p>
      ) : null}
      {!rnl && editError ? <p role="alert">{editError}</p> : null}
      {unavailable ? (
        <p role="alert">
          Process package {unavailable} is unavailable. Existing calls retain
          their definitions. Choose an installed process to resume inheritance.
        </p>
      ) : null}
      {processError ? <p role="alert">{processError}</p> : null}
      {processConversions.length ? (
        <div
          className="netlist-edit-hint"
          data-testid="netlist-process-conversions"
        >
          <p>Values carried by the Process are approximate:</p>
          <ul>
            {processConversions.map((conversion) => (
              <li key={`${conversion.documentId}:${conversion.instanceId}`}>
                {conversion.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!rnl && draftPreview ? (
        <p className="netlist-edit-hint">
          Draft · each ? is something the drawing does not say yet
        </p>
      ) : null}
      {!rnl && error ? <p role="alert">{error}</p> : null}
      {!rnl && findings.length ? (
        <div
          className="netlist-issues"
          role={issues.length ? "alert" : "status"}
          data-testid="netlist-issues"
        >
          <p className="netlist-issues-heading">
            {findings.length} {findingLabel}
            {findings.length === 1 ? "" : "s"} · click one to show it on the
            canvas
          </p>
          <ul>
            {findings.map((issue, index) => {
              const target = netlistIssueTarget(
                project,
                issue.primary,
                exportRoot,
              );
              return (
                <li
                  className={
                    index >= issues.length ? "netlist-model-warning" : undefined
                  }
                  key={`${issue.code}\u0000${issue.primary.objectId}\u0000${index}`}
                >
                  <button
                    type="button"
                    className="netlist-issue"
                    data-testid="netlist-issue"
                    onClick={() => onNavigateDiagnostic?.(issue)}
                  >
                    <span className="netlist-issue-message">
                      {issue.message}
                    </span>
                    {target ? (
                      <span className="netlist-issue-target">{target}</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
