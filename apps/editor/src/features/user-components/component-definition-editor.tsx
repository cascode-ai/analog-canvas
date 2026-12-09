import { planComponentDefinitionEdit } from "./component-definition-plan";
import {
  publicationFromOrigin,
  type ComponentPublication,
} from "./component-publication";
import {
  saveLibraryComponent,
  captureLibraryComponent as componentLibraryCapture,
} from "./component-publication-host";
import { sameNameTarget } from "./component-publication-operation";
import { componentPublicationContent } from "./component-publication-content";
import { definitionError } from "./component-definition-error";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ComponentAuthoringWorkspace,
  registerComponentAuthoring,
} from "./component-authoring-workspace";
import { useAuthoringDocument } from "./use-authoring-document";
import type { ComponentAuthoringTarget } from "@icm/agent-adapter/component-resource";
import { ComponentAgentControls } from "./component-agent-controls";
import { ComponentLeaveConfirmation } from "./component-leave-confirmation";
import { ComponentDisplayName } from "./component-display-name";
import { InlineConfirm } from "../../components/inline-confirm";
import {
  NativeComponentEditor,
  type CircuitComponentAuthoring,
} from "./native-component-editor";
import type { ComponentDefinition, ComponentAuthoringDraft } from "@icm/model";
import { hasBuiltInSubcircuitInterface } from "@icm/devices";
import {
  buildCircuitComponentPackage,
  createCircuitComponentPackageProject,
  prepareLegacyCircuitRepair,
  prepareLegacyCircuitDraft,
  type LegacyCircuitRepair,
  type CircuitComponentPackage,
} from "@icm/edit-engine";
import {
  useLibraryCircuitAuthoring,
  readLibraryAuthoringDraft,
  isLibraryAuthoringDraft,
} from "./library-circuit-authoring";
import { serializeProject } from "@icm/project-protocol";
import { localComponentDefinition } from "./component-definition-edit";
import {
  AccountMenu,
  fetchSessionUser,
  type SessionUser,
} from "../../components/account";
import { SymbolArtwork } from "../component-insert/symbol-artwork";
import { DefinitionWorkspace } from "./definition-workspace";
import {
  parseSharedDefinition,
  componentCapability,
  type SharedComponent,
  type SharedDefinitionPayload,
} from "./component-library-contract";
import {
  manageSharedComponent,
  readCurrentComponent,
  readSameNameComponents,
  readSharedComponent,
  type SameNameComponent,
} from "./component-library-client";
import { ComponentLibraryError } from "./component-library-error";
import { readNativeComponent } from "../../hosts/native-component-library";
const readLibraryComponent = import.meta.env?.ICM_DESKTOP
  ? readNativeComponent
  : readSharedComponent;

const ProjectTextEditor = lazy(
  () => import("../project-code/project-text-editor"),
);

export interface ComponentDefinitionEditorProps {
  authoringIdentity: Omit<ComponentAuthoringTarget, "sessionId">;
  authoringRevision: string;
  onAgentEdit(): void;
  definition: ComponentDefinition;
  entry?: SharedComponent;
  publicationIntent?: "new" | "update" | undefined;
  draft?: ComponentAuthoringDraft;
  repairTarget?: { documentId: string; instanceId: string };
  mode: "new" | "instance" | "library";
  circuit?: CircuitComponentAuthoring;
  validateApply?(
    definition: ComponentDefinition,
    planner: typeof planComponentDefinitionEdit,
  ): string | null;
  onApplyDefinition(
    definition: ComponentDefinition,
    planner: typeof planComponentDefinitionEdit,
  ): string | null;
  onPlaceDefinition(definition: ComponentDefinition): string | null;
  onSaveDefinitionDraft(text: string): string | null;
  onSaveLibraryDraft(text: string, entry?: SharedComponent): string | null;
  onManaged(): void;
  onAssociateLibrary?(
    payload: CircuitComponentPackage | { definition: ComponentDefinition },
  ): string | null;
  onReloadLibrary(entry: SharedComponent): string | null;
  onPlaceCircuit(packaged: CircuitComponentPackage): void;
  onClose(): void;
  onBackToLibrary?: (() => void) | undefined;
  onCreateVariant?: (() => void) | undefined;
  isVariant?: boolean | undefined;
}

export default function ComponentDefinitionEditor(
  props: ComponentDefinitionEditorProps,
) {
  const latest = useRef(props);
  latest.current = props;
  const [savedArtwork] = useState(() => {
    const restored = isLibraryAuthoringDraft(props.draft)
      ? readLibraryAuthoringDraft(props.draft!)
      : undefined;
    return restored?.kind === "definition" ? restored : undefined;
  });
  const [workspace] = useState(
    () =>
      new ComponentAuthoringWorkspace(props.authoringIdentity, props.mode, () =>
        latest.current.onAgentEdit(),
      ),
  );
  const candidateRevision = useSyncExternalStore(
    workspace.subscribe,
    workspace.getRevision,
  );
  useLayoutEffect(() => registerComponentAuthoring(workspace), [workspace]);
  const initialSource = () =>
    savedArtwork?.text ??
    (!isLibraryAuthoringDraft(props.draft) ? props.draft?.text : undefined) ??
    JSON.stringify(props.definition, null, 2);
  const [definitionDocument] = useState(() =>
    workspace.document(
      "definition",
      initialSource(),
      props.draft
        ? "saved"
        : props.mode === "new" || props.isVariant
          ? "untouched"
          : "applied",
    ),
  );
  const { value: source, dirty: definitionDirty } = useAuthoringDocument(
    initialSource,
    definitionDocument,
  );
  const setSource = (text: string) => definitionDocument.set(text);
  const [localApplied, setLocalApplied] = useState<ComponentDefinition | null>(
    savedArtwork?.appliedDefinition ??
      (props.mode === "new" || props.isVariant ? null : props.definition),
  );
  const [localAppliedText, setLocalAppliedText] = useState(
    savedArtwork?.appliedText ??
      (props.mode === "new" || props.isVariant
        ? ""
        : JSON.stringify(props.definition, null, 2)),
  );
  const [record, setRecord] = useState(props.entry);
  const [publication, setPublication] = useState<ComponentPublication>(
    () =>
      (isLibraryAuthoringDraft(props.draft)
        ? readLibraryAuthoringDraft(props.draft!).publication
        : undefined) ?? {
        ...(!import.meta.env?.ICM_DESKTOP &&
        props.definition.libraryOrigin &&
        props.mode === "instance" &&
        !props.publicationIntent
          ? {
              kind: "update" as const,
              componentId: props.definition.libraryOrigin.componentId,
              expectedLibraryRevision: props.definition.libraryOrigin.revision,
            }
          : {
              kind:
                props.entry && props.publicationIntent === "update"
                  ? ("update" as const)
                  : ("new" as const),
              componentId:
                props.entry && props.publicationIntent === "update"
                  ? props.entry.id
                  : crypto.randomUUID(),
            }),
      },
  );
  const [user, setUser] = useState<SessionUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [publicationConflict, setPublicationConflict] = useState(false);
  const [duplicate, setDuplicate] = useState<{
    id: string;
    revision: number;
  } | null>(null);
  const [linkId, setLinkId] = useState("");
  const originResolved = useRef(false);
  const [originLoading, setOriginLoading] = useState(
    () =>
      !import.meta.env?.ICM_DESKTOP &&
      !!props.definition.libraryOrigin &&
      props.mode === "instance" &&
      !props.publicationIntent &&
      !isLibraryAuthoringDraft(props.draft),
  );
  useEffect(() => {
    const origin = props.definition.libraryOrigin;
    if (
      import.meta.env?.ICM_DESKTOP ||
      !authReady ||
      !user ||
      originResolved.current ||
      props.publicationIntent ||
      isLibraryAuthoringDraft(props.draft) ||
      props.mode !== "instance" ||
      !origin
    )
      return;
    originResolved.current = true;
    void readCurrentComponent(origin.componentId)
      .then((entry) => {
        setRecord(entry);
        if (entry.id !== origin.componentId) {
          // Its record was folded into another of the author's records.
          setPublication(
            entry.authorId === user.id || user.isAdmin
              ? {
                  kind: "update",
                  componentId: entry.id,
                  expectedLibraryRevision: entry.revision,
                }
              : { kind: "new", componentId: crypto.randomUUID() },
          );
          setNotice(
            "This component was merged into another record. Saving adds a version there.",
          );
          return;
        }
        setPublication(publicationFromOrigin(origin, entry, user));
        if (entry.authorId === user.id || user.isAdmin) {
          if (entry.revision !== origin.revision) {
            setPublicationConflict(true);
            setNotice(
              "The published version changed. Review it before updating.",
            );
          }
        }
      })
      .catch((error) => {
        setPublicationConflict(true);
        setNotice(definitionError(error));
      })
      .finally(() => setOriginLoading(false));
  }, [
    authReady,
    user,
    props.definition.libraryOrigin,
    props.publicationIntent,
    props.draft,
    props.mode,
  ]);
  const [pinNames, setPinNames] = useState(true);
  const [previewWarning, setPreviewWarning] = useState<string | null>(null);
  const libraryAuthoring = useLibraryCircuitAuthoring(
    record,
    (packaged) => {
      const placed = record
        ? componentLibraryCapture(record).then((captured) =>
            props.onPlaceCircuit({
              ...packaged,
              definition: {
                ...packaged.definition,
                libraryOrigin: captured.definition.libraryOrigin!,
              },
            }),
          )
        : Promise.resolve(props.onPlaceCircuit(packaged));
      void placed
        .then(props.onClose)
        .catch((error) => setNotice(definitionError(error)));
    },
    (text) => props.circuit!.onCopyText(text),
    {
      draft: props.draft,
      onSave: (text, entry) =>
        latest.current.onSaveLibraryDraft(
          JSON.stringify({
            ...JSON.parse(text),
            kind: "library-authoring",
            definition: entry?.definition ?? props.definition,
            publication,
          }),
          entry,
        ),
    },
  );
  const baseAuthoring = libraryAuthoring ?? props.circuit;
  const savedRepairCandidate = baseAuthoring?.project.modelSources
    ?.flatMap((source) => source.draft?.authoring ?? [])
    .find(
      (candidate) =>
        candidate.definitionId === baseAuthoring.definitionId &&
        candidate.legacyRepair,
    );
  const [repairIdentity] = useState(
    savedRepairCandidate?.legacyRepair?.identity ?? publication.componentId,
  );
  const [repair, setRepair] = useState<LegacyCircuitRepair | null>(() =>
    props.mode !== "new" &&
    !props.definition.electrical &&
    !props.definition.circuitBinding &&
    !props.definition.generatedFrom &&
    !hasBuiltInSubcircuitInterface(props.definition) &&
    !props.entry?.circuit &&
    baseAuthoring &&
    (!baseAuthoring.definitionId || savedRepairCandidate?.legacyRepair)
      ? prepareLegacyCircuitRepair(
          baseAuthoring.project,
          props.definition,
          repairIdentity,
        )
      : null,
  );
  const [repairScope] = useState<"class" | "selected">(
    savedRepairCandidate?.legacyRepair?.selected ? "selected" : "class",
  );
  const [connectionChangeNeeded, setConnectionChangeNeeded] = useState(false);
  const [disconnectPorts, setDisconnectPorts] = useState<string[]>(
    savedRepairCandidate?.legacyRepair?.disconnectPorts ?? [],
  );
  const authoring: CircuitComponentAuthoring | undefined =
    repair && baseAuthoring
      ? {
          ...baseAuthoring,
          project: repair.project,
          definitionId:
            savedRepairCandidate?.definitionId ?? repair.definitionId,
          symbolId: repair.symbolId,
          pendingRepair: true,
          onApply: (edit, dryRun = false) => {
            try {
              const prepared = prepareLegacyCircuitRepair(
                repair.expectedProject,
                props.definition,
                repairIdentity,
                {
                  implementation: edit,
                  disconnectPorts,
                  ...(repairScope === "selected" && props.repairTarget
                    ? { selected: props.repairTarget }
                    : {}),
                },
              );
              const result = baseAuthoring.onRepair(
                prepared.edits,
                prepared.definitionId,
                prepared.expectedProject,
                dryRun,
              );
              if (result.ok && !dryRun) setRepair(null);
              return {
                ...result,
                sourceRevision: prepared.project.modelSources!.find(
                  (source) => source.id === edit.source.id,
                )!.revision,
              };
            } catch (error) {
              const message = definitionError(error);
              if (message.includes("Connected legacy port"))
                setConnectionChangeNeeded(true);
              return { ok: false, message };
            }
          },
          onSaveDraft: (edits, definitionId) => {
            try {
              const prepared = prepareLegacyCircuitDraft(
                repair.expectedProject,
                props.definition,
                repairIdentity,
                edits,
                definitionId,
                repairScope === "selected" ? props.repairTarget : undefined,
                disconnectPorts,
              );
              const result = baseAuthoring.onSaveDraft(
                prepared.edits,
                definitionId,
              );
              if (result.ok) setRepair(prepared.repair);
              return {
                ...result,
                message: result.ok
                  ? "Saved circuit draft. Existing instances are unchanged."
                  : result.message,
              };
            } catch (error) {
              return { ok: false, message: definitionError(error) };
            }
          },
          onSetDefinition: () => ({
            ok: false,
            message: "Apply the circuit before editing metadata.",
          }),
          onRemoveDefinition: () => ({
            ok: false,
            message: "No applied circuit to remove.",
          }),
          onPlace: () =>
            setNotice("Apply the circuit before placing another instance."),
        }
      : baseAuthoring;
  const [definitionType, setDefinitionType] = useState(
    props.draft && (!isLibraryAuthoringDraft(props.draft) || savedArtwork)
      ? "json"
      : (authoring?.definitionId && (!repair || props.definition.subcircuit)) ||
          (props.mode === "new" && authoring)
        ? "circuit"
        : "json",
  );
  const [nativeDirty, setNativeDirty] = useState(false);
  const [viewingApplied, setViewingApplied] = useState(false);
  const [nativeDefinitionId, setNativeDefinitionId] = useState(
    authoring?.definitionId,
  );
  const [pendingLeave, setPendingLeave] = useState<{
    action: () => void;
    trigger: "back" | "close" | "variant" | "type";
  } | null>(null);
  const native = definitionType === "circuit" && authoring;
  const nativeOwner = native
    ? native.project.externalSubcircuitDefinitions.find(
        (definition) => definition.id === nativeDefinitionId,
      )
    : undefined;
  const nativeSource = native
    ? native.project.modelSources?.find(
        (model) => model.id === nativeOwner?.implementation?.sourceId,
      )
    : undefined;
  const nativeReady =
    !props.isVariant &&
    nativeOwner?.implementation?.kind === "source" &&
    !!nativeSource &&
    nativeSource.revision > 0 &&
    (!nativeSource.draft || viewingApplied);
  const dirty = native ? nativeDirty : definitionDirty;
  useLayoutEffect(() => workspace.setOperationPending(busy), [workspace, busy]);
  useLayoutEffect(
    () => workspace.activate(native ? "circuit" : "definition"),
    [workspace, !!native],
  );
  useLayoutEffect(() => {
    workspace.invalidate();
  }, [
    workspace,
    props.authoringRevision,
    user?.id,
    publication.kind,
    publication.componentId,
    publication.expectedLibraryRevision,
  ]);
  useEffect(() => {
    setPendingLeave(null);
  }, [candidateRevision]);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    if (!import.meta.env?.ICM_DESKTOP)
      void fetchSessionUser().then((next) => {
        if (active) {
          setUser(next);
          setAuthReady(true);
        }
      });
    return () => {
      active = false;
      dialog.current?.close();
    };
  }, []);
  const parsed = useMemo(() => {
    try {
      return {
        definition: parseSharedDefinition(JSON.parse(source)),
        error: null,
      };
    } catch (error) {
      return { definition: null, error: definitionError(error) };
    }
  }, [source]);
  const lastValidDefinition = useRef(parsed.definition);
  if (parsed.definition) lastValidDefinition.current = parsed.definition;
  const previewDefinition = parsed.definition ?? lastValidDefinition.current;
  const canUpdate =
    !!record &&
    (import.meta.env?.ICM_DESKTOP ||
      user?.isAdmin ||
      (record.authorId === user?.id &&
        (record.status === "shared" || record.status === "private")));
  const id = publication.componentId;
  const revision =
    publication.kind === "update"
      ? (publication.expectedLibraryRevision ?? record?.revision ?? 0)
      : 0;
  // A new component whose name the author already uses becomes a new
  // version of that record unless they choose a separate one.
  const [separate, setSeparate] = useState(false);
  const [sameName, setSameName] = useState<SameNameComponent | null>(null);
  // The name the lookup last answered for: until it answers for the current
  // one, saving waits, so the buttons cannot change under a person's click.
  const [sameNameChecked, setSameNameChecked] = useState<string | null>(null);
  // A failed lookup leaves the destination unknown: saving stops and asks again.
  const [sameNameFailure, setSameNameFailure] = useState<string | null>(null);
  const [sameNameAttempt, setSameNameAttempt] = useState(0);
  const candidateName = native
    ? (native.project.componentDefinitions?.find(
        (definition) => definition.symbol.id === native.symbolId,
      )?.symbol.name ??
      nativeOwner?.name ??
      "")
    : (parsed.definition?.symbol.name ?? "");
  useEffect(() => {
    if (
      import.meta.env?.ICM_DESKTOP ||
      !user ||
      publication.kind !== "new" ||
      !candidateName.trim()
    ) {
      setSameName(null);
      setSameNameChecked(null);
      setSameNameFailure(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void readSameNameComponents(candidateName, controller.signal)
        .then((entries) => {
          if (controller.signal.aborted) return;
          setSameName(entries[0] ?? null);
          setSameNameFailure(null);
          setSameNameChecked(candidateName);
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setSameName(null);
          setSameNameFailure(definitionError(error));
          setSameNameChecked(candidateName);
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [user?.id, publication.kind, candidateName, sameNameAttempt]);
  const versioning = publication.kind === "new" && !!sameName && !separate;
  /** Where this save goes; exact content keeps its duplicate refusal. */
  async function destinationFor(payload: SharedDefinitionPayload) {
    if (sameNameFailure) {
      setSameNameChecked(null);
      setSameNameAttempt((attempt) => attempt + 1);
      throw Error(
        `Could not check whether you already use this name: ${sameNameFailure}`,
      );
    }
    const target =
      !import.meta.env?.ICM_DESKTOP && versioning
        ? await sameNameTarget(payload)
        : undefined;
    return target
      ? { componentId: target.id, revision: target.revision, versioned: true }
      : { componentId: id, revision, versioned: false };
  }
  /** Already in Community: saving adds a public version. */
  const publicTarget = versioning
    ? sameName!.status === "shared"
    : publication.kind === "update" && record?.status !== "private";
  /** Save to my library never publishes and never withdraws a record. */
  const visibilityFor = (
    intent: "library" | "community",
    versioned: boolean,
  ) =>
    import.meta.env?.ICM_DESKTOP
      ? {}
      : intent === "community"
        ? { visibility: "public" as const }
        : publication.kind === "new" && !versioned
          ? { visibility: "private" as const }
          : {};
  function savedNotice(
    intent: "library" | "community",
    outcome: "created" | "updated" | "unchanged",
    saved: SharedComponent,
    associationError: string | null | undefined,
    draftError: string | null,
  ) {
    const done =
      outcome === "unchanged"
        ? "Already up to date."
        : intent === "community"
          ? "Published to Community."
          : saved.status === "private"
            ? outcome === "updated"
              ? "Saved a new version to my library."
              : "Saved to my library."
            : "Saved a new version. It stays public in Community.";
    return associationError
      ? `${done} Project association pending: ${associationError}`
      : draftError
        ? `${done} Draft: ${draftError}`
        : done;
  }
  function requestLeave(
    action: () => void,
    trigger: "back" | "close" | "variant" | "type" = "close",
  ) {
    if (workspace.snapshot()?.dirty ?? dirty)
      setPendingLeave({ action, trigger });
    else action();
  }
  function close() {
    if (busy) return;
    requestLeave(props.onClose);
  }
  function applyLocal(): ComponentDefinition | null {
    if (!parsed.definition || busy) return null;
    const definition = localComponentDefinition(
      parsed.definition,
      crypto.randomUUID(),
    );
    const origin =
      localApplied?.libraryOrigin ?? props.definition.libraryOrigin;
    if (origin) definition.libraryOrigin = origin;
    const error = latest.current.onApplyDefinition(
      definition,
      planComponentDefinitionEdit,
    );
    if (error) {
      setNotice(error);
      return null;
    }
    if (props.mode === "library" || isLibraryAuthoringDraft(props.draft)) {
      const error = saveArtworkDraft(record, definition, source);
      if (error) {
        setNotice(error);
        return null;
      }
    }
    setLocalApplied(definition);
    setLocalAppliedText(source);
    definitionDocument.markApplied();
    setNotice("Applied component definition.");
    return definition;
  }
  function placeLocal() {
    const definition =
      source !== localAppliedText || !localApplied
        ? applyLocal()
        : localApplied;
    if (!definition) return;
    const error = latest.current.onPlaceDefinition(definition);
    if (error) setNotice(error);
    else props.onClose();
  }
  function saveLocalDraft() {
    if (busy) return "Wait for publication to finish before saving the draft.";
    const error =
      props.mode === "library" || isLibraryAuthoringDraft(props.draft)
        ? saveArtworkDraft(record)
        : latest.current.onSaveDefinitionDraft(source);
    if (error) setNotice(error);
    else {
      definitionDocument.markSaved();
      setNotice("Saved authoring draft. Applied definitions are unchanged.");
    }
    return error;
  }
  function saveArtworkDraft(
    entry: SharedComponent | undefined,
    appliedDefinition = localApplied,
    appliedText = localAppliedText,
    destination = publication,
  ) {
    return latest.current.onSaveLibraryDraft(
      JSON.stringify({
        kind: "library-authoring",
        entry,
        definition: appliedDefinition ?? props.definition,
        publication: destination,
        definitionText: source,
        ...(appliedDefinition ? { appliedDefinition, appliedText } : {}),
      }),
      entry,
    );
  }
  function saveCircuitPublicationDraft(
    entry: SharedComponent | undefined,
    packaged: CircuitComponentPackage,
    destination = publication,
  ) {
    if (!native || !nativeDefinitionId) return "No applied native circuit.";
    return latest.current.onSaveLibraryDraft(
      JSON.stringify({
        kind: "library-authoring",
        entry,
        definition: packaged.definition,
        publication: destination,
        project: serializeProject(
          libraryAuthoring
            ? {
                ...native.project,
                componentDefinitions: native.project.componentDefinitions?.map(
                  (definition) =>
                    definition.symbol.id === packaged.definition.symbol.id
                      ? {
                          ...definition,
                          ...(packaged.definition.libraryOrigin
                            ? {
                                libraryOrigin:
                                  packaged.definition.libraryOrigin,
                              }
                            : {}),
                        }
                      : definition,
                ),
              }
            : createCircuitComponentPackageProject(
                packaged,
                `publication-${id}`,
              ),
        ),
        definitionId: nativeDefinitionId,
      }),
      entry,
    );
  }
  async function save(intent: "library" | "community" = "library") {
    if (native) {
      if (
        !nativeDefinitionId ||
        !nativeReady ||
        nativeDirty ||
        busy ||
        (!import.meta.env?.ICM_DESKTOP && !user) ||
        originLoading ||
        publicationConflict ||
        (publication.kind === "update" && !canUpdate)
      )
        return;
      setBusy(true);
      setNotice(null);
      try {
        const packaged = buildCircuitComponentPackage(
          viewingApplied
            ? {
                ...native.project,
                modelSources: native.project.modelSources?.map(
                  ({ draft: _draft, ...source }) => source,
                ),
              }
            : native.project,
          nativeDefinitionId,
          native.symbolId,
        );
        const pendingError = saveCircuitPublicationDraft(record, packaged);
        if (pendingError) throw Error(pendingError);
        const destination = await destinationFor(packaged);
        const result = await saveLibraryComponent({
          componentId: destination.componentId,
          revision: destination.revision,
          payload: packaged,
          ...visibilityFor(intent, destination.versioned),
        });
        const saved = result.entry;
        const captured = await componentLibraryCapture(saved);
        const associationError = import.meta.env?.ICM_DESKTOP
          ? null
          : componentPublicationContent(packaged) !==
              componentPublicationContent(captured)
            ? "The local definition changed. Recover the published snapshot before associating."
            : latest.current.onAssociateLibrary?.(captured);
        setRecord(saved);
        setPublication({
          kind: "update",
          componentId: saved.id,
          expectedLibraryRevision: saved.revision,
        });
        const draftError = saveCircuitPublicationDraft(
          saved,
          {
            ...packaged,
            definition: associationError
              ? packaged.definition
              : {
                  ...packaged.definition,
                  libraryOrigin: captured.definition.libraryOrigin!,
                },
          },
          {
            kind: "update",
            componentId: saved.id,
            expectedLibraryRevision: saved.revision,
          },
        );
        latest.current.onManaged();
        setNotice(
          import.meta.env?.ICM_DESKTOP
            ? draftError
              ? `Saved to the local library. Draft: ${draftError}`
              : "Saved to the local library."
            : savedNotice(
                intent,
                result.outcome,
                saved,
                associationError,
                draftError,
              ),
        );
        setSameName(null);
        setSeparate(false);
      } catch (error) {
        if (
          error instanceof ComponentLibraryError &&
          error.code === "COMPONENT_ALREADY_PUBLISHED"
        )
          setDuplicate(error.existing ?? null);
        setPublicationConflict(
          error instanceof ComponentLibraryError &&
            error.code !== "COMPONENT_ALREADY_PUBLISHED" &&
            [403, 409].includes(error.status),
        );
        setNotice(definitionError(error));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (
      !localApplied ||
      source !== localAppliedText ||
      busy ||
      (!import.meta.env?.ICM_DESKTOP && !user) ||
      originLoading ||
      publicationConflict ||
      (publication.kind === "update" && !canUpdate)
    )
      return;
    const conflict = latest.current.validateApply?.(
      localApplied,
      planComponentDefinitionEdit,
    );
    if (conflict) {
      setNotice(conflict);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const pendingError = saveArtworkDraft(
        record,
        localApplied,
        localAppliedText,
      );
      if (pendingError) throw Error(pendingError);
      const destination = await destinationFor({ definition: localApplied });
      const result = await saveLibraryComponent({
        componentId: destination.componentId,
        revision: destination.revision,
        payload: { definition: localApplied },
        ...visibilityFor(intent, destination.versioned),
      });
      const saved = result.entry;
      const captured = await componentLibraryCapture(saved);
      const associationError = import.meta.env?.ICM_DESKTOP
        ? null
        : componentPublicationContent({ definition: localApplied }) !==
            componentPublicationContent(captured)
          ? "The local definition changed. Recover the published snapshot before associating."
          : latest.current.onAssociateLibrary?.(captured);
      const associated = associationError
        ? localApplied
        : {
            ...localApplied,
            libraryOrigin: captured.definition.libraryOrigin!,
          };
      setLocalApplied(associated);
      setRecord(saved);
      setPublication({
        kind: "update",
        componentId: saved.id,
        expectedLibraryRevision: saved.revision,
      });
      latest.current.onManaged();
      const draftError = saveArtworkDraft(saved, associated, localAppliedText, {
        kind: "update",
        componentId: saved.id,
        expectedLibraryRevision: saved.revision,
      });
      if (!draftError) definitionDocument.markSaved(source);
      setNotice(
        import.meta.env?.ICM_DESKTOP
          ? draftError
            ? `Saved to the local library. Draft: ${draftError}`
            : "Saved to the local library."
          : savedNotice(
              intent,
              result.outcome,
              saved,
              associationError,
              draftError,
            ),
      );
      setSameName(null);
      setSeparate(false);
    } catch (error) {
      if (
        error instanceof ComponentLibraryError &&
        error.code === "COMPONENT_ALREADY_PUBLISHED"
      )
        setDuplicate(error.existing ?? null);
      setPublicationConflict(
        error instanceof ComponentLibraryError &&
          error.code !== "COMPONENT_ALREADY_PUBLISHED" &&
          [403, 409].includes(error.status),
      );
      setNotice(definitionError(error));
    } finally {
      setBusy(false);
    }
  }
  async function manage(status: "official" | "deleted" | "shared") {
    if (import.meta.env?.ICM_DESKTOP) return;
    if (!record || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      setRecord(await manageSharedComponent(record, status));
      props.onManaged();
      setNotice(
        status === "deleted"
          ? "Removed from the library."
          : status === "official"
            ? "Promoted to an official component."
            : "Restored to User Defined.",
      );
    } catch (error) {
      setNotice(definitionError(error));
    } finally {
      setBusy(false);
    }
  }
  async function associateExisting(
    componentId: string,
    expectedRevision?: number,
  ) {
    setBusy(true);
    try {
      const entry = await readSharedComponent(componentId);
      if (expectedRevision !== undefined && entry.revision !== expectedRevision)
        throw Error(
          "The existing component changed. Review it before associating.",
        );
      const captured = await componentLibraryCapture(entry);
      const candidate =
        native && nativeDefinitionId
          ? buildCircuitComponentPackage(
              native.project,
              nativeDefinitionId,
              native.symbolId,
            )
          : localApplied
            ? { definition: localApplied }
            : null;
      if (
        !candidate ||
        componentPublicationContent(candidate) !==
          componentPublicationContent(captured)
      )
        throw Error(
          "Apply the matching definition before associating this publication.",
        );
      const error = latest.current.onAssociateLibrary?.(captured);
      if (error) throw Error(error);
      const destination: ComponentPublication =
        entry.authorId === user?.id || user?.isAdmin
          ? {
              kind: "update",
              componentId: entry.id,
              expectedLibraryRevision: entry.revision,
            }
          : publication;
      const applied = localApplied
        ? { ...localApplied, libraryOrigin: captured.definition.libraryOrigin! }
        : null;
      setRecord(entry);
      setPublication(destination);
      setDuplicate(null);
      setLocalApplied(applied);
      const draftError = native
        ? saveCircuitPublicationDraft(
            entry,
            captured as CircuitComponentPackage,
            destination,
          )
        : saveArtworkDraft(entry, applied, localAppliedText, destination);
      setNotice(draftError ?? "Using the existing publication.");
    } catch (error) {
      setNotice(definitionError(error));
    } finally {
      setBusy(false);
    }
  }
  const commandRevision = workspace.getRevision();
  useLayoutEffect(() => {
    workspace.bindCommands(
      "definition",
      {
        canApply: !busy && !!parsed.definition,
        diagnostics: parsed.error ? [parsed.error] : [],
        publication,
        apply: (dryRun) => {
          if (busy) return "Wait for publication to finish before applying.";
          if (!parsed.definition)
            return parsed.error ?? "Fix the definition before applying.";
          const error = latest.current.validateApply?.(
            parsed.definition,
            planComponentDefinitionEdit,
          );
          if (error) return error;
          if (dryRun) return null;
          return applyLocal()
            ? null
            : "Could not apply the component definition.";
        },
        save: saveLocalDraft,
      },
      commandRevision,
    );
  });
  const confirmation = (trigger: "back" | "close" | "variant" | "type") =>
    pendingLeave?.trigger === trigger ? (
      <ComponentLeaveConfirmation
        onKeepEditing={() => setPendingLeave(null)}
        onDiscard={() => {
          const action = pendingLeave.action;
          setPendingLeave(null);
          action();
        }}
        onSave={() => {
          const action = pendingLeave.action;
          try {
            const current = workspace.snapshot();
            if (!current)
              throw Error("The editor is still preparing this candidate.");
            workspace.run(current.target, current.candidateRevision, "save");
            setPendingLeave(null);
            action();
          } catch (error) {
            setNotice(definitionError(error));
          }
        }}
      />
    ) : null;
  const sameNamePending =
    !import.meta.env?.ICM_DESKTOP &&
    !!user &&
    publication.kind === "new" &&
    !!candidateName.trim() &&
    sameNameChecked !== candidateName;
  const saveDisabled =
    (!import.meta.env?.ICM_DESKTOP && (!authReady || !user)) ||
    sameNamePending ||
    originLoading ||
    publicationConflict ||
    (publication.kind === "update" && !canUpdate) ||
    (native
      ? !nativeReady || nativeDirty
      : !localApplied || source !== localAppliedText) ||
    busy ||
    (publication.kind === "update" && record?.status === "deleted");
  const publishAction = (
    <>
      <button
        type="button"
        className="primary"
        disabled={saveDisabled}
        onClick={() => void save("library")}
      >
        {import.meta.env?.ICM_DESKTOP
          ? busy
            ? "Saving…"
            : publication.kind === "update"
              ? "Update local component"
              : "Save to local library"
          : busy
            ? "Saving…"
            : publication.kind === "update" &&
                user?.isAdmin &&
                record?.authorId !== user.id
              ? "Update component (admin)"
              : publicTarget
                ? "Save new version"
                : "Save to my library"}
      </button>
      {!import.meta.env?.ICM_DESKTOP && !publicTarget ? (
        <InlineConfirm
          disabled={saveDisabled}
          title="Everyone can see and place a Community component."
          confirmLabel="Publish to Community"
          cancelLabel="Keep private"
          onConfirm={() => save("community")}
        >
          Publish to Community…
        </InlineConfirm>
      ) : null}
    </>
  );
  const sameNameChoice =
    !import.meta.env?.ICM_DESKTOP && publication.kind === "new" && sameName ? (
      <p className="component-definition-note" role="status">
        {separate
          ? "Saves a separate component. "
          : `Saves a new version of your “${sameName.name}”${sameName.status === "shared" ? " in Community" : ""}. `}
        <button
          type="button"
          disabled={busy}
          onClick={() => setSeparate(!separate)}
        >
          {separate ? "Add a version instead" : "Save as new component"}
        </button>
      </p>
    ) : null;
  return (
    <dialog
      ref={dialog}
      className="component-definition-dialog"
      aria-label="Edit Component Definition"
      onCancel={(event) => {
        event.preventDefault();
        if (pendingLeave) setPendingLeave(null);
        else close();
      }}
      onCompositionStartCapture={() => workspace.setComposing(true)}
      onCompositionEndCapture={() => workspace.setComposing(false)}
      onKeyDownCapture={(event) => {
        if (native || !(event.ctrlKey || event.metaKey)) return;
        const key = event.key.toLowerCase();
        if (key !== "z" && key !== "y") return;
        event.preventDefault();
        event.stopPropagation();
        if (key === "y" || event.shiftKey) definitionDocument.redo();
        else definitionDocument.undo();
      }}
      onKeyDown={(event) => {
        if (
          !native &&
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          saveLocalDraft();
        }
      }}
    >
      <header>
        <strong>
          {props.isVariant
            ? "Create variant"
            : props.mode === "new"
              ? "Create Component"
              : props.mode === "library" && publication.kind === "new"
                ? "Create from Component"
                : "Edit Component"}
        </strong>
        {(props.mode === "new" || repair) && props.circuit ? (
          <div className="component-exit component-definition-type-row">
            <label className="component-definition-type">
              Definition type{" "}
              <select
                aria-label="Definition type"
                value={definitionType}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  requestLeave(() => {
                    workspace.discardCurrent();
                    setDefinitionType(next);
                  }, "type");
                }}
              >
                <option value="circuit">Circuit</option>
                <option value="json">Primitive / Artwork (advanced)</option>
              </select>
            </label>
            {confirmation("type")}
          </div>
        ) : null}
        <div className="component-definition-actions">
          {props.onCreateVariant ? (
            <div className="component-exit">
              <button
                type="button"
                disabled={busy}
                onClick={() => requestLeave(props.onCreateVariant!, "variant")}
              >
                Create variant…
              </button>
              {confirmation("variant")}
            </div>
          ) : null}
          {props.onBackToLibrary ? (
            <div className="component-exit component-exit-back">
              <button
                type="button"
                disabled={busy}
                aria-label="Back to library"
                title="Back to library"
                onClick={() => requestLeave(props.onBackToLibrary!, "back")}
              >
                ←
              </button>
              {confirmation("back")}
            </div>
          ) : null}
          {!import.meta.env?.ICM_DESKTOP && !user && authReady ? (
            <AccountMenu inEditor />
          ) : null}
          {!import.meta.env?.ICM_DESKTOP && (
            <ComponentAgentControls
              workspace={workspace}
              label={props.definition.symbol.name}
            />
          )}
          <div className="component-exit">
            <button
              type="button"
              aria-label="Close component editor"
              disabled={busy}
              onClick={close}
            >
              ×
            </button>
            {confirmation("close")}
          </div>
        </div>
      </header>
      {authoring ? (
        <div className="component-native-session" hidden={!native}>
          {repair && connectionChangeNeeded ? (
            <details className="component-repair-connections" open>
              <summary>Connection changes</summary>
              <p>
                {repairScope === "selected"
                  ? 1
                  : baseAuthoring!.project.documents
                      .flatMap((document) => document.instances)
                      .filter(
                        (instance) =>
                          instance.symbolId === props.definition.symbol.id,
                      ).length}{" "}
                instance(s) use this definition.
              </p>
              {(
                props.definition.subcircuit?.ports ??
                props.definition.symbol.pins.map((pin) => ({ name: pin.name }))
              ).map((port) => (
                <label key={port.name}>
                  <input
                    type="checkbox"
                    checked={disconnectPorts.includes(port.name)}
                    onChange={(event) =>
                      setDisconnectPorts(
                        event.currentTarget.checked
                          ? [...disconnectPorts, port.name]
                          : disconnectPorts.filter(
                              (name) => name !== port.name,
                            ),
                      )
                    }
                  />
                  Disconnect {port.name} and keep wires
                </label>
              ))}
            </details>
          ) : null}
          <NativeComponentEditor
            authoring={authoring}
            workspace={workspace}
            publication={publication}
            publicationAction={publishAction}
            legacyDefinition={repair ? props.definition : undefined}
            onDirtyChange={setNativeDirty}
            onRequestLeave={requestLeave}
            onApplied={setNativeDefinitionId}
            onAppliedViewChange={setViewingApplied}
          />
        </div>
      ) : null}
      {!native ? (
        <>
          {parsed.definition &&
          componentCapability({ definition: parsed.definition }) ===
            "symbol-only" ? (
            <p className="component-definition-note">
              Symbol only · add a circuit implementation to simulate.
            </p>
          ) : null}
          <ComponentDisplayName source={source} onChange={setSource} />
          <DefinitionWorkspace>
            <section
              className="component-definition-preview"
              aria-label="Component preview"
            >
              {previewDefinition ? (
                <>
                  {parsed.error ? (
                    <p role="status">Showing the last valid preview.</p>
                  ) : null}
                  <div className="component-definition-art">
                    <SymbolArtwork
                      fitContent
                      onPreviewWarning={setPreviewWarning}
                      symbol={previewDefinition.symbol}
                      className="component-definition-artwork"
                      paddingRatio={0.25}
                    />
                  </div>
                  {previewWarning ? (
                    <small role="status">{previewWarning}</small>
                  ) : null}
                  <label>
                    <input
                      type="checkbox"
                      checked={pinNames}
                      onChange={(event) => setPinNames(event.target.checked)}
                    />{" "}
                    Pin coordinates
                  </label>
                  {pinNames ? (
                    <ul>
                      {previewDefinition.symbol.pins.map((pin) => (
                        <li key={pin.name}>
                          <code>{pin.name}</code> ({pin.at.x}, {pin.at.y}) ·{" "}
                          {pin.direction}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                <p>Fix the code to update the preview.</p>
              )}
            </section>
            <section className="component-definition-code">
              <Suspense fallback={<p>Loading code editor…</p>}>
                <ProjectTextEditor
                  ariaLabel="Component definition code"
                  language="json"
                  value={source}
                  invalid={!!parsed.error}
                  onChange={setSource}
                  onModEnter={() => applyLocal()}
                />
              </Suspense>
            </section>
          </DefinitionWorkspace>
          {parsed.error ? <p role="alert">{parsed.error}</p> : null}
          {notice ? <p role="status">{notice}</p> : null}
          <footer className="component-definition-actions">
            <button
              type="button"
              onClick={() => applyLocal()}
              disabled={!parsed.definition || busy}
            >
              Apply
            </button>
            <button
              type="button"
              onClick={placeLocal}
              disabled={!parsed.definition || busy}
            >
              Place
            </button>
            {publishAction}
            <details>
              <summary>More</summary>
              <button type="button" onClick={saveLocalDraft} disabled={busy}>
                Save draft
              </button>
            </details>
          </footer>
        </>
      ) : null}
      {native && notice ? <p role="status">{notice}</p> : null}
      {sameNameChoice}
      {!import.meta.env?.ICM_DESKTOP &&
      props.mode === "instance" &&
      !props.definition.libraryOrigin ? (
        <div
          className="component-publication-destination"
          role="group"
          aria-label="Publication association"
        >
          <details>
            <summary>Associate existing publication</summary>
            <label>
              Existing component ID{" "}
              <input
                value={linkId}
                onChange={(event) => setLinkId(event.currentTarget.value)}
              />
              <button
                type="button"
                disabled={busy || !linkId}
                onClick={() => void associateExisting(linkId)}
              >
                Associate existing
              </button>
            </label>
          </details>
        </div>
      ) : null}
      {!import.meta.env?.ICM_DESKTOP && duplicate ? (
        <div
          className="component-definition-actions"
          role="group"
          aria-label="Existing publication"
        >
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void associateExisting(duplicate.id, duplicate.revision)
            }
          >
            Use existing
          </button>
          <button
            type="button"
            onClick={() => {
              setDuplicate(null);
              setNotice(null);
            }}
          >
            Continue editing
          </button>
        </div>
      ) : null}
      {publicationConflict ||
      (record &&
        publication.kind === "update" &&
        authReady &&
        user &&
        !canUpdate) ? (
        <div
          className="component-definition-actions"
          role="group"
          aria-label="Publication recovery"
        >
          <span className="component-definition-note">
            {import.meta.env?.ICM_DESKTOP
              ? "The local component changed. Reload its saved version or create a separate copy."
              : "Publication needs review. Reload the published version or create a separate copy."}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPublication({ kind: "new", componentId: crypto.randomUUID() });
              setSeparate(true);
              setPublicationConflict(false);
              setNotice(
                import.meta.env?.ICM_DESKTOP
                  ? "Saving will create a separate local component."
                  : "Publishing will create a separate component.",
              );
            }}
          >
            Create separate copy
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              requestLeave(() => {
                setBusy(true);
                void readLibraryComponent(id)
                  .then((entry) => {
                    const error = latest.current.onReloadLibrary(entry);
                    if (error) throw Error(error);
                  })
                  .catch((error) => {
                    setNotice(definitionError(error));
                    setBusy(false);
                  });
              })
            }
          >
            {import.meta.env?.ICM_DESKTOP
              ? "Reload local version"
              : "Reload published version"}
          </button>
        </div>
      ) : null}
      {user?.isAdmin && record && publication.kind === "update" ? (
        <footer className="component-definition-actions">
          <span>
            {record.author} · Revision {record.revision} · {record.status}
          </span>
          {record.status !== "official" && record.status !== "deleted" ? (
            <button
              type="button"
              disabled={busy || dirty}
              onClick={() => void manage("official")}
            >
              Promote to official
            </button>
          ) : null}
          {record.status !== "shared" ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void manage("shared")}
            >
              {record.status === "deleted"
                ? "Restore"
                : "Return to User Defined"}
            </button>
          ) : null}
          {record.status !== "deleted" ? (
            <InlineConfirm disabled={busy} onConfirm={() => manage("deleted")}>
              Delete component
            </InlineConfirm>
          ) : null}
        </footer>
      ) : null}
    </dialog>
  );
}
