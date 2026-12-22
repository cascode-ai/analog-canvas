import {
  diagnosticPresentationGroup,
  hasBlockingVisualDiagnostics,
} from "@icm/derived";
import type {
  Diagnostic,
  DiagnosticSeverity,
  GlobalNetTraceHop,
  HierarchyNetTraceView,
  HierarchyNetTraceHop,
  LiveDiagnosticSnapshot,
  VisualDiagnostic,
} from "@icm/derived";
import { useEffect, useMemo, useRef, useState } from "react";

import { DiagnosticList } from "./selection-inspector-details-list";
import { NetTraceHopList } from "./net-trace-hop-list";

export interface VisualDiagnosticSummary {
  all: readonly VisualDiagnostic[];
  structural: readonly VisualDiagnostic[];
  observations: readonly VisualDiagnostic[];
  blockingCount: number;
}

export function summarizeVisualDiagnostics(
  diagnostics: readonly VisualDiagnostic[],
): VisualDiagnosticSummary {
  return {
    all: diagnostics,
    structural: diagnostics.filter(
      (diagnostic) => diagnostic.category === "structural",
    ),
    observations: diagnostics.filter(
      (diagnostic) => diagnostic.category === "observation",
    ),
    blockingCount: diagnostics.filter((diagnostic) =>
      hasBlockingVisualDiagnostics([diagnostic]),
    ).length,
  };
}

export interface ProjectDiagnosticsSectionProps {
  snapshot: LiveDiagnosticSnapshot | null;
  checkStatus?: import("../../app/project-check").ProjectCheckStatus;
  checkError?: string | null;
  documentLabel(documentId: string): string;
  onSelectDiagnostic(diagnostic: Diagnostic): void;
  /**
   * Increment to expand and reveal the issues section from outside — the
   * statusbar badge's click. The section stays user-collapsible afterwards.
   */
  focusRequestToken?: number;
  /** Reports the section's expanded state — the canvas review-mode gate. */
  onOpenStateChange?(open: boolean): void;
  angledWireRepair?: {
    angledSegmentCount: number;
    repairableSegmentCount: number;
    repairableRouteCount: number;
    protectedRouteCount: number;
    onRepair(): void;
  };
}

export interface NetTraceSectionProps {
  trace: HierarchyNetTraceView;
  documentLabel(documentId: string): string;
  onNavigateHop(hop: HierarchyNetTraceHop | GlobalNetTraceHop): void;
}

type NetTraceHop = HierarchyNetTraceHop | GlobalNetTraceHop;

function netTraceHopDetail(hop: NetTraceHop): string {
  return hop.direction === "global"
    ? hop.foldedName
    : `${hop.frame.instanceId}.${hop.frame.parentMemberName ?? hop.frame.parentPinName}${hop.frame.childMemberName ? ` → ${hop.frame.childMemberName}` : ""}`;
}

function netTraceHopAction(hop: NetTraceHop): string {
  if (hop.direction === "global") return "Global";
  return hop.direction === "down" ? "Enter" : "Return";
}

/** Concrete hierarchy edges for the currently highlighted logical Net. */
export function NetTraceSection({
  trace,
  documentLabel,
  onNavigateHop,
}: NetTraceSectionProps) {
  return (
    <section
      aria-label="Hierarchy Net trace"
      className="diagnostics erc-diagnostics net-trace"
    >
      <h2>Hierarchy Net trace ({trace.highlights.length} Cells)</h2>
      <NetTraceHopList
        hops={trace.hops}
        onNavigateHop={onNavigateHop}
        renderLabel={(hop) => (
          <>
            <strong>{netTraceHopAction(hop)}</strong>: {netTraceHopDetail(hop)}{" "}
            → {documentLabel(hop.to.documentId)} / {hop.to.netId}
          </>
        )}
      />
    </section>
  );
}

type DiagnosticSeverityFilter = "all" | DiagnosticSeverity;

const DIAGNOSTIC_SEVERITY_FILTERS: readonly DiagnosticSeverityFilter[] = [
  "all",
  "error",
  "warning",
  "info",
];

function DiagnosticFilters({
  diagnostics,
  severityFilter,
  onSeverityFilterChange,
}: {
  diagnostics: readonly Diagnostic[];
  severityFilter: DiagnosticSeverityFilter;
  onSeverityFilterChange(filter: DiagnosticSeverityFilter): void;
}) {
  const filters = DIAGNOSTIC_SEVERITY_FILTERS.filter(
    (filter) =>
      filter === "all" ||
      diagnostics.some((diagnostic) => diagnostic.severity === filter),
  );
  return (
    <div className="diagnostic-filters" aria-label="Issue severities">
      {filters.map((filter) => {
        const count =
          filter === "all"
            ? diagnostics.length
            : diagnostics.filter((diagnostic) => diagnostic.severity === filter)
                .length;
        return (
          <button
            key={filter}
            type="button"
            data-testid={`diagnostic-severity-${filter}`}
            aria-pressed={severityFilter === filter}
            onClick={() => onSeverityFilterChange(filter)}
          >
            {filter === "all" ? "All" : filter} ({count})
          </button>
        );
      })}
    </div>
  );
}

/** Project-wide diagnostic workbench for compatible, locator-backed domains. */
export function ProjectDiagnosticsSection({
  snapshot,
  checkStatus = "current",
  checkError = null,
  documentLabel,
  onSelectDiagnostic,
  focusRequestToken = 0,
  onOpenStateChange,
  angledWireRepair,
}: ProjectDiagnosticsSectionProps) {
  const diagnostics = snapshot?.diagnostics ?? [];
  const [severityFilter, setSeverityFilter] =
    useState<DiagnosticSeverityFilter>("all");
  const [showObservations, setShowObservations] = useState(false);
  const [sectionOpen, setSectionOpen] = useState(
    () =>
      focusRequestToken > 0 ||
      diagnostics.some(
        (diagnostic) =>
          diagnostic.severity === "error" &&
          diagnosticPresentationGroup(diagnostic) === "actionable",
      ),
  );
  const [handledFocusToken, setHandledFocusToken] = useState(focusRequestToken);
  const sectionRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    onOpenStateChange?.(sectionOpen);
  }, [onOpenStateChange, sectionOpen]);
  useEffect(() => {
    if (focusRequestToken <= handledFocusToken) return;
    setHandledFocusToken(focusRequestToken);
    setSectionOpen(true);
    sectionRef.current?.scrollIntoView({ block: "nearest" });
  }, [focusRequestToken, handledFocusToken]);
  const observationCount = diagnostics.filter(
    (diagnostic) => diagnosticPresentationGroup(diagnostic) === "observation",
  ).length;
  const availableDiagnostics = useMemo(
    () =>
      showObservations
        ? diagnostics
        : diagnostics.filter(
            (diagnostic) =>
              diagnosticPresentationGroup(diagnostic) === "actionable",
          ),
    [diagnostics, showObservations],
  );
  const visibleDiagnostics = useMemo(
    () =>
      availableDiagnostics.filter(
        (diagnostic) =>
          severityFilter === "all" || diagnostic.severity === severityFilter,
      ),
    [availableDiagnostics, severityFilter],
  );
  const hasBlockingIssue = availableDiagnostics.some(
    (diagnostic) => diagnostic.severity === "error",
  );
  const previousBlockingRef = useRef(hasBlockingIssue);
  useEffect(() => {
    // Preserve the pre-existing behavior: a blocking issue APPEARING opens
    // the section; the user can still collapse it afterwards.
    if (hasBlockingIssue && !previousBlockingRef.current) setSectionOpen(true);
    previousBlockingRef.current = hasBlockingIssue;
  }, [hasBlockingIssue]);
  return (
    <section
      aria-label="Project diagnostics"
      className="diagnostics erc-diagnostics"
    >
      <details
        ref={sectionRef}
        open={sectionOpen || undefined}
        onToggle={(event) => setSectionOpen(event.currentTarget.open)}
      >
        <summary>
          <h2>
            Issues{" "}
            {checkStatus === "unchecked" || checkStatus === "failed"
              ? ""
              : `(${availableDiagnostics.length})`}
          </h2>
          <span>{hasBlockingIssue ? "Action required" : "Review"}</span>
        </summary>
        <div className="diagnostics-body">
          {angledWireRepair && angledWireRepair.angledSegmentCount > 0 ? (
            <div
              className="angled-wire-repair"
              data-testid="angled-wire-repair"
            >
              {angledWireRepair.repairableRouteCount > 0 ? (
                <button
                  type="button"
                  data-testid="repair-angled-wires"
                  onClick={angledWireRepair.onRepair}
                >
                  Straighten angled wires in this Cell (
                  {angledWireRepair.repairableSegmentCount})
                </button>
              ) : null}
              {angledWireRepair.protectedRouteCount > 0 ? (
                <p>
                  {angledWireRepair.protectedRouteCount} locked or trunk route
                  {angledWireRepair.protectedRouteCount === 1 ? "" : "s"} must
                  be repaired manually.
                </p>
              ) : null}
            </div>
          ) : null}
          {checkStatus !== "current" ? (
            <p data-testid="diagnostic-check-state" role="status">
              {checkStatus === "stale"
                ? "Last check is out of date. Use File → Check and Save to check again."
                : checkStatus === "failed"
                  ? `Check failed: ${checkError ?? "Unknown error"}. Saving is independent.`
                  : checkStatus === "checking"
                    ? "Checking…"
                    : "Not checked. Use File → Check and Save to check ERC and visual issues."}
            </p>
          ) : null}
          {observationCount > 0 ? (
            <button
              type="button"
              data-testid="diagnostic-observations-toggle"
              aria-pressed={showObservations}
              onClick={() => setShowObservations((current) => !current)}
            >
              {showObservations ? "Hide" : "Show"} non-blocking observations (
              {observationCount})
            </button>
          ) : null}
          <DiagnosticFilters
            diagnostics={availableDiagnostics}
            severityFilter={severityFilter}
            onSeverityFilterChange={setSeverityFilter}
          />
          {availableDiagnostics.length === 0 && checkStatus === "current" ? (
            <p data-testid="no-current-diagnostics">
              No current actionable diagnostics
            </p>
          ) : availableDiagnostics.length > 0 &&
            visibleDiagnostics.length === 0 ? (
            <p data-testid="no-matching-diagnostics">
              No diagnostics match the current filters
            </p>
          ) : null}
          <DiagnosticList
            findings={visibleDiagnostics}
            current={checkStatus === "current"}
            documentLabel={documentLabel}
            onSelectDiagnostic={onSelectDiagnostic}
          />
        </div>
      </details>
    </section>
  );
}
