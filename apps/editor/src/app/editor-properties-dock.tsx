import { CellInstanceDefinition } from "../features/hierarchy/cell-instance-definition";
import {
  Suspense,
  useMemo,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";

import { CanvasCrossingsSection } from "../features/editor-shell/canvas-crossings-section";
import { CanvasFontSection } from "../features/editor-shell/canvas-font-section";
import { KeptDocumentStyleSection } from "../features/editor-shell/kept-document-style-section";
import { ToolIcon } from "../features/editor-shell/tool-icon";
import { PlacementTrayPanel } from "../features/component-insert/placement-tray-panel";
import { InstanceSymbolLayoutRow } from "../features/properties/component-structure-properties";
import { PropertyActionRow } from "../features/properties/property-action-row";
import { ComponentIdentityProperties } from "../features/properties/component-identity-properties";
import { NetNameProperties } from "../features/properties/net-name-properties";
import { BodyFillProperties } from "../features/properties/body-fill-properties";
import {
  AnnotationActionsSection,
  EndpointActionsSection,
  GroupPropertiesSection,
  MosBulkConnectionSection,
  RouteActionsSection,
  RoutingGuidanceSection,
} from "../features/selection/selection-context-actions";
import {
  NetTraceSection,
  ProjectDiagnosticsSection,
  SelectionInspectorDetails,
} from "../features/selection/selection-inspector-details";
import {
  LazyAgentPropertiesSection,
  // Selection-only editors load when their Properties section is opened.
  LazyAnnotationColorProperties as AnnotationColorProperties,
  LazyComponentPropertyCodeEditor as ComponentPropertyCodeEditor,
  LazyDocumentSettingsSection as DocumentSettingsSection,
  LazyDraftingPropertiesPanel as DraftingPropertiesPanel,
  LazyInstanceArrayCreation as InstanceArrayCreation,
  LazyInstanceGroupProperties as InstanceGroupProperties,
} from "./lazy-editor-dialogs";

interface ComponentPropertiesModel {
  cellDefinition?: ComponentProps<typeof CellInstanceDefinition> | null;
  code: ComponentProps<typeof ComponentPropertyCodeEditor>;
  cellSymbolLayout: Omit<
    ComponentProps<typeof InstanceSymbolLayoutRow>,
    "instanceSymbolId"
  > | null;
  identity: ComponentProps<typeof ComponentIdentityProperties>;
  signalFlow: boolean;
  onOpenModel?: (() => void) | undefined;
  parameters: NonNullable<
    ComponentProps<typeof ComponentPropertyCodeEditor>["details"]
  >["parameters"];
}

export interface EditorPropertiesDockProps {
  open: boolean;
  shelfRef: RefObject<HTMLButtonElement | null>;
  onToggle: () => void;
  summary: string;
  hasInspectableSelection: boolean;
  onConvertSignal?: (() => void) | undefined;
  agentIndicator: { status: string; terminal: boolean } | null;
  documentSettings: ComponentProps<typeof DocumentSettingsSection> | null;
  onToggleDocumentSettings: () => void;
  mosBulk: ComponentProps<typeof MosBulkConnectionSection>;
  routingGuidance: ComponentProps<typeof RoutingGuidanceSection>;
  groupProperties: ComponentProps<typeof GroupPropertiesSection>;
  keptStyle: ComponentProps<typeof KeptDocumentStyleSection>;
  component: ComponentPropertiesModel | null;
  instanceGroup?: ComponentProps<typeof InstanceGroupProperties>;
  instanceArray?: ComponentProps<typeof InstanceArrayCreation>;
  bodyFill?: ComponentProps<typeof BodyFillProperties>;
  annotationText: ComponentProps<typeof AnnotationColorProperties> | null;
  netName: ComponentProps<typeof NetNameProperties> | null;
  drafting: ComponentProps<typeof DraftingPropertiesPanel> | null;
  /** Shown while a text or a part is selected. */
  canvasFont: ComponentProps<typeof CanvasFontSection> | null;
  /** Shown while a wire is selected. */
  canvasCrossings: ComponentProps<typeof CanvasCrossingsSection> | null;
  placementTray: ComponentProps<typeof PlacementTrayPanel>;
  routeActions: ComponentProps<typeof RouteActionsSection>;
  endpointActions: ComponentProps<typeof EndpointActionsSection>;
  annotationActions: ComponentProps<typeof AnnotationActionsSection>;
  diagnostics: ComponentProps<typeof ProjectDiagnosticsSection>;
  netTrace: ComponentProps<typeof NetTraceSection> | null;
  importReview: ComponentProps<typeof SelectionInspectorDetails> | null;
  agent: ComponentProps<typeof LazyAgentPropertiesSection> | null;
}

/** Persistent Properties shelf and its cross-domain inspector sections. */
export function EditorPropertiesDock({
  open,
  shelfRef,
  onToggle,
  summary,
  hasInspectableSelection,
  onConvertSignal,
  agentIndicator,
  documentSettings,
  onToggleDocumentSettings,
  mosBulk,
  routingGuidance,
  groupProperties,
  keptStyle,
  component,
  instanceGroup,
  instanceArray,
  bodyFill,
  annotationText,
  netName,
  drafting,
  canvasFont,
  canvasCrossings,
  placementTray,
  routeActions,
  endpointActions,
  annotationActions,
  diagnostics,
  netTrace,
  importReview,
  agent,
}: EditorPropertiesDockProps) {
  // Defer mounting heavy lazy editors (e.g. CodeMirror) until the Properties
  // shelf is opened for the first time, then keep them mounted across
  // subsequent close/reopen toggles so live unsaved drafts are preserved.
  const [hasOpened, setHasOpened] = useState(open);
  if (open && !hasOpened) {
    setHasOpened(true);
  }
  const parameters = component?.parameters;
  const modelTarget = component?.identity.modelTarget;
  const signalFlow = component?.signalFlow;
  const details = useMemo(
    () =>
      parameters === undefined
        ? undefined
        : {
            parameters,
            ...(modelTarget ? { modelTarget } : {}),
            signalFlow: signalFlow ?? false,
          },
    [parameters, modelTarget, signalFlow],
  );
  return (
    <aside
      className={open ? "selection-dock open" : "selection-dock"}
      // Fit View insets the camera by the docks that float over the
      // canvas, so the drawing lands where it can be seen.
      data-canvas-overlay="true"
      aria-label="Properties"
      role="complementary"
    >
      <section className="selection-shelf" aria-label="Selection">
        <button
          type="button"
          ref={shelfRef}
          className="selection-shelf-header"
          data-testid="selection-shelf"
          aria-label={summary ? `Properties · ${summary}` : "Properties"}
          aria-expanded={open}
          onClick={onToggle}
        >
          <span className="selection-shelf-title">
            <ToolIcon name="inspect" />
            <span>Properties</span>
            {agentIndicator ? (
              <span
                className={`agent-shelf-indicator ${agentIndicator.terminal ? "terminal" : ""}`}
                title={`Agent: ${agentIndicator.status}`}
                aria-label={`Agent: ${agentIndicator.status}`}
              />
            ) : null}
          </span>
          <span className="selection-shelf-summary">
            {summary}
            {hasInspectableSelection ? (
              <span className="selection-shelf-indicator" aria-hidden="true" />
            ) : null}
          </span>
        </button>
        <div className="selection-panel" hidden={!open}>
          {open || hasOpened ? (
            <>
              {/* A MOS's body connection leads, above its JSON. */}
              <MosBulkConnectionSection {...mosBulk} />
              {!hasInspectableSelection ? (
                <p className="inspect-empty">Select an object to inspect.</p>
              ) : null}
              <GroupPropertiesSection {...groupProperties} />
              {component ? (
                <section
                  className="property-section component-properties"
                  aria-label="Component properties"
                >
                  <Suspense fallback={<p role="status">Loading properties…</p>}>
                    <ComponentPropertyCodeEditor
                      key={component.code.instance.id}
                      {...component.code}
                      {...(details ? { details } : {})}
                    />
                  </Suspense>
                </section>
              ) : null}
              {/* One row per setting, definitions before the instance's own;
                multi-row folds close the section. */}
              <div className="property-section instance-property-tools">
                {component?.cellDefinition ? (
                  <CellInstanceDefinition {...component.cellDefinition} />
                ) : null}
                {component?.onOpenModel ? (
                  <PropertyActionRow label="Model">
                    <button type="button" onClick={component.onOpenModel}>
                      Open shared model source…
                    </button>
                  </PropertyActionRow>
                ) : null}
                {component?.cellSymbolLayout ? (
                  <InstanceSymbolLayoutRow
                    {...component.cellSymbolLayout}
                    instanceSymbolId={component.code.instance.symbolId}
                  />
                ) : null}
                {component?.identity.propertyTerminals?.length ? (
                  <ComponentIdentityProperties
                    {...component.identity}
                    fieldsMovedToCode
                  />
                ) : null}
                {bodyFill ? <BodyFillProperties {...bodyFill} /> : null}
                {instanceGroup || instanceArray ? (
                  <Suspense fallback={null}>
                    {instanceGroup ? (
                      <InstanceGroupProperties
                        key={instanceGroup.group.id}
                        {...instanceGroup}
                      />
                    ) : null}
                    {instanceArray ? (
                      <InstanceArrayCreation
                        key={instanceArray.seed.id}
                        {...instanceArray}
                      />
                    ) : null}
                  </Suspense>
                ) : null}
              </div>
              {onConvertSignal ? (
                <button type="button" onClick={onConvertSignal}>
                  Convert to bus…
                </button>
              ) : null}
              <KeptDocumentStyleSection {...keptStyle} />
              <RoutingGuidanceSection {...routingGuidance} />
              {!groupProperties.active && annotationText ? (
                <Suspense fallback={<p role="status">Loading properties…</p>}>
                  <AnnotationColorProperties
                    key={annotationText.annotation.id}
                    {...annotationText}
                  />
                </Suspense>
              ) : null}
              {!groupProperties.active && netName ? (
                <NetNameProperties {...netName} />
              ) : null}
              {!groupProperties.active && drafting ? (
                <Suspense fallback={<p role="status">Loading properties…</p>}>
                  <DraftingPropertiesPanel
                    key={drafting.object.id}
                    {...drafting}
                  />
                </Suspense>
              ) : null}
              {canvasFont ? <CanvasFontSection {...canvasFont} /> : null}
              {canvasCrossings ? (
                <CanvasCrossingsSection {...canvasCrossings} />
              ) : null}
              <PlacementTrayPanel {...placementTray} />
              {!groupProperties.active ? (
                <>
                  <RouteActionsSection {...routeActions} />
                  <EndpointActionsSection {...endpointActions} />
                  <AnnotationActionsSection {...annotationActions} />
                </>
              ) : null}
              <button
                type="button"
                aria-expanded={documentSettings !== null}
                onClick={onToggleDocumentSettings}
              >
                Document settings
              </button>
              {documentSettings ? (
                <Suspense fallback={<p role="status">Loading properties…</p>}>
                  <DocumentSettingsSection {...documentSettings} />
                </Suspense>
              ) : null}
              <ProjectDiagnosticsSection {...diagnostics} />
              {netTrace ? <NetTraceSection {...netTrace} /> : null}
              {importReview ? (
                <section className="import-review" aria-label="Import Review">
                  <h2>Import Review</h2>
                  <SelectionInspectorDetails {...importReview} />
                </section>
              ) : null}
              <Suspense fallback={null}>
                {agent ? <LazyAgentPropertiesSection {...agent} /> : null}
              </Suspense>
            </>
          ) : null}
        </div>
      </section>
    </aside>
  );
}
