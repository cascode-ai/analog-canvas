import { resolveDocumentLogicalNets } from "@icm/derived";
import type {
  CircuitProject,
  HierarchyFrame,
  ObjectLocator,
  SchematicDocument,
} from "@icm/model";
import {
  locateSimulationText,
  type SimulationFileSourceMap,
} from "@icm/netlist";
import type {
  Prepared,
  Run,
  SimulationSourceLocation,
} from "@icm/simulation-service/contract";
import { simulationProbeHierarchyPath } from "./simulation-probe-options";

export type RuntimeDiagnosticCategory =
  | "timestep"
  | "singular-matrix"
  | "homotopy"
  | "convergence"
  | "floating-node"
  | "device-error"
  | "other";

export interface MappedRuntimeDiagnostic {
  readonly id: string;
  readonly severity: "error" | "warning" | "info";
  readonly category: RuntimeDiagnosticCategory;
  readonly title: string;
  readonly message: string;
  readonly recoveryHint: string;
  readonly rawText: string;
  readonly locator?: ObjectLocator | undefined;
  readonly targetLabel?: string | undefined;
  readonly source?: SimulationSourceLocation | undefined;
}

interface ParsedRuntimeEvent {
  readonly severity: "error" | "warning" | "info";
  readonly category: RuntimeDiagnosticCategory;
  readonly title: string;
  readonly recoveryHint: string;
  readonly rawText: string;
  readonly nodeTokens: readonly string[];
  readonly instanceToken?: string | undefined;
  readonly location?:
    { readonly file: string; readonly line: number } | undefined;
}

function lineOffset(text: string, oneBasedLine: number): number | null {
  if (oneBasedLine < 1) return null;
  let offset = 0;
  let current = 1;
  while (current < oneBasedLine) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return null;
    offset = next + 1;
    current += 1;
  }
  return offset;
}

function lineAndColumnAt(
  text: string,
  offset: number,
): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastBreak = i;
    }
  }
  return { line, column: clamped - lastBreak };
}

function lineEndOffset(text: string, startOffset: number): number {
  const clamped = Math.max(0, Math.min(text.length, startOffset));
  const nextBreak = text.indexOf("\n", clamped);
  return nextBreak < 0 ? text.length : nextBreak;
}

function lineTextAt(text: string, oneBasedLine: number): string | null {
  const start = lineOffset(text, oneBasedLine);
  if (start === null) return null;
  const end = text.indexOf("\n", start);
  return (end < 0 ? text.slice(start) : text.slice(start, end)).trim();
}

function cleanToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`(<[]+/u, "")
    .replace(/["'`>\],.;:!?]+$/u, "");
}

function resolveNodeTokenToLocator(
  token: string,
  project: CircuitProject,
  prepared: Prepared | undefined,
  activeDocumentId: string,
): { locator: ObjectLocator; label: string } | null {
  const cleaned = cleanToken(token);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const unwrapped =
    lower.startsWith("v(") && lower.endsWith(")")
      ? lower.slice(2, -1).trim()
      : lower;

  // 1. Exact lookup through `prepared.signalTargets` using canonical `simulationProbeHierarchyPath`
  const targets =
    prepared?.signalTargets?.[`v(${unwrapped})`] ??
    prepared?.signalTargets?.[lower] ??
    Object.entries(prepared?.signalTargets ?? {}).find(
      ([key]) =>
        key.toLowerCase() === `v(${unwrapped})` ||
        key.toLowerCase() === unwrapped,
    )?.[1];
  if (targets?.length) {
    const preferred =
      targets.find((item) => item.documentId === activeDocumentId) ??
      targets[0]!;
    const hierarchyPath =
      simulationProbeHierarchyPath(
        project,
        preferred.rootDocumentId,
        preferred.occurrence,
      ) ?? [];
    const doc = project.documents.find((d) => d.id === preferred.documentId);
    const logical = doc ? resolveDocumentLogicalNets(doc) : undefined;
    const netName =
      logical?.byBaseNetId.get(preferred.netId)?.name ?? unwrapped;
    return {
      locator: {
        documentId: preferred.documentId,
        hierarchyPath,
        kind: "net",
        objectId: preferred.netId,
      },
      label: `Net ${netName}`,
    };
  }

  // 2. Fallback: walk project documents (active doc first) matching logical net name
  const orderedDocs: SchematicDocument[] = [
    ...project.documents.filter((d) => d.id === activeDocumentId),
    ...project.documents.filter((d) => d.id !== activeDocumentId),
  ];
  const leafName = unwrapped.split(".").at(-1) ?? unwrapped;
  for (const doc of orderedDocs) {
    const logical = resolveDocumentLogicalNets(doc);
    for (const net of doc.nets) {
      const name = logical.byBaseNetId.get(net.id)?.name;
      if (
        name?.toLowerCase() === unwrapped ||
        name?.toLowerCase() === leafName ||
        net.id.toLowerCase() === unwrapped
      ) {
        return {
          locator: {
            documentId: doc.id,
            hierarchyPath: [],
            kind: "net",
            objectId: net.id,
          },
          label: `Net ${name ?? net.id}`,
        };
      }
    }
  }
  return null;
}

function matchInstanceInDoc(
  doc: SchematicDocument,
  tokenLower: string,
  allowSubcircuitPrefixStrip: boolean,
): SchematicDocument["instances"][number] | undefined {
  for (const inst of doc.instances) {
    const refLower = inst.reference?.toLowerCase();
    if (refLower === tokenLower || inst.id.toLowerCase() === tokenLower) {
      return inst;
    }
  }
  if (
    allowSubcircuitPrefixStrip &&
    tokenLower.startsWith("x") &&
    tokenLower.length > 2
  ) {
    const stripped = tokenLower.slice(1);
    for (const inst of doc.instances) {
      const refLower = inst.reference?.toLowerCase();
      if (refLower === stripped || inst.id.toLowerCase() === stripped) {
        return inst;
      }
    }
  }
  return undefined;
}

function childDocumentIdOf(
  inst: SchematicDocument["instances"][number],
): string | undefined {
  return inst.netlist?.binding?.kind === "subcircuit"
    ? inst.netlist.binding.childDocumentId
    : undefined;
}

function resolveInstanceTokenToLocator(
  token: string,
  project: CircuitProject,
  activeDocumentId: string,
): { locator: ObjectLocator; label: string } | null {
  const cleaned = cleanToken(token);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const segments = lower.split(".").filter(Boolean);
  if (segments.length === 0) return null;

  const orderedRoots: SchematicDocument[] = [
    ...project.documents.filter((d) => d.id === activeDocumentId),
    ...project.documents.filter((d) => d.id !== activeDocumentId),
  ];

  // 1. Hierarchical dotted path walk (e.g. `xdut.m1` or `m.xdut.xm1.msky130`)
  if (segments.length > 1) {
    for (const root of orderedRoots) {
      let currentDoc: SchematicDocument | undefined = root;
      const frames: HierarchyFrame[] = [];
      for (let i = 0; i < segments.length && currentDoc; i += 1) {
        const seg = segments[i]!;
        const isLast = i === segments.length - 1;
        const matched = matchInstanceInDoc(currentDoc, seg, true);
        if (!matched) {
          // Skip leading device-type prefix in ngspice paths like `m.xm1.msky130`
          if (i === 0 && seg.length === 1) continue;
          break;
        }
        const childId = childDocumentIdOf(matched);
        if (childId && !isLast) {
          const nextDoc = project.documents.find((d) => d.id === childId);
          if (nextDoc) {
            frames.push({
              parentDocumentId: currentDoc.id,
              instanceId: matched.id,
              childDocumentId: nextDoc.id,
            });
            currentDoc = nextDoc;
            continue;
          }
        }
        return {
          locator: {
            documentId: currentDoc.id,
            hierarchyPath: frames,
            kind: "instance",
            objectId: matched.id,
          },
          label: `Instance ${matched.reference || matched.id}`,
        };
      }
    }
  }

  // 2. Flat lookup on the leaf token (only strip leading `x` when result has >= 2 chars like `xm1` -> `m1`)
  const leaf = segments.at(-1)!;
  for (const doc of orderedRoots) {
    const matched = matchInstanceInDoc(doc, leaf, true);
    if (matched) {
      return {
        locator: {
          documentId: doc.id,
          hierarchyPath: [],
          kind: "instance",
          objectId: matched.id,
        },
        label: `Instance ${matched.reference || matched.id}`,
      };
    }
  }
  return null;
}

interface RawLineSource {
  readonly text: string;
  readonly severity?: "error" | "warning" | "info" | undefined;
  readonly location?:
    { readonly file: string; readonly line: number } | undefined;
}

function scanLineStream(
  lines: readonly RawLineSource[],
  emit: (event: ParsedRuntimeEvent) => void,
): void {
  for (let i = 0; i < lines.length; i += 1) {
    const entry = lines[i]!;
    const text = entry.text;
    const nextText = lines[i + 1]?.text ?? "";

    // 1. Timestep too small (ngspice + VACASK)
    if (/timestep too small/iu.test(text)) {
      const hasTroubleNext = /trouble with/iu.test(nextText);
      const combined = hasTroubleNext ? `${text} ${nextText}` : text;
      const nodeMatch = /trouble with node\s+["']?([^\s"',;]+)["']?/iu.exec(
        combined,
      );
      const instMatch =
        /trouble with\s+(?:[^\s]+-)?instance\s+["']?([^\s"',;]+)["']?/iu.exec(
          combined,
        );
      emit({
        severity: "error",
        category: "timestep",
        title: "Transient timestep too small",
        recoveryHint:
          "Check stiff transitions, missing supply decoupling, or floating gates near the highlighted node/device; try increasing `reltol` or setting a smaller `.tran` max step.",
        rawText: hasTroubleNext ? `${text} — ${nextText}` : text,
        nodeTokens: nodeMatch?.[1] ? [nodeMatch[1]] : [],
        instanceToken: instMatch?.[1],
        location: entry.location,
      });
      continue;
    }

    // 2. Singular matrix (ngspice + VACASK)
    const singularMatch =
      /singular matrix(?::\s*check nodes?\s+([^\s,;]+)(?:\s+and\s+([^\s,;]+))?|\s+at\s+node\s+["']?([^\s"',;]+)["']?)?/iu.exec(
        text,
      );
    if (singularMatch) {
      const nodeTokens = [
        singularMatch[1],
        singularMatch[2],
        singularMatch[3],
      ].filter((tok): tok is string => Boolean(tok));
      emit({
        severity: "error",
        category: "singular-matrix",
        title: "Singular matrix",
        recoveryHint:
          "A node has no DC path to ground, or voltage sources/inductors form a zero-impedance loop. Verify ground reference and series resistance at the highlighted node.",
        rawText: text,
        nodeTokens,
        location: entry.location,
      });
      continue;
    }

    // 3. Homotopy / source stepping / gmin stepping / general DC convergence failure
    if (
      /homotopy failed|gmin stepping failed|source stepping failed|no convergence|failed to converge|iteration limit reached/iu.test(
        text,
      )
    ) {
      const nodeMatch = /(?:node|check node)\s+["']?([^\s"',;]+)["']?/iu.exec(
        text,
      );
      const instMatch = /(?:instance|device)\s+["']?([^\s"',;]+)["']?/iu.exec(
        text,
      );
      const isHomotopy = /homotopy|gmin stepping|source stepping/iu.test(text);
      emit({
        severity: "error",
        category: isHomotopy ? "homotopy" : "convergence",
        title: isHomotopy
          ? "DC homotopy / stepping failed"
          : "Simulation failed to converge",
        recoveryHint:
          "Try `.options gmin=1e-10` or `.nodeset` on high-gain/latch nodes, and confirm supply ramps and bias currents are well-defined.",
        rawText: text,
        nodeTokens: nodeMatch?.[1] ? [nodeMatch[1]] : [],
        instanceToken: instMatch?.[1],
        location: entry.location,
      });
      continue;
    }

    // 4. Floating node / no DC path to ground warnings
    const isFloatingWarning =
      /(?:no dc path to ground|floating node|has only one connection|warning.*check node)/iu.test(
        text,
      );
    if (isFloatingWarning) {
      const floatingNodeMatch =
        /(?:(?:at|on|for)\s+)?node\s+["']?([a-z0-9_.:()-]+)["']?/iu.exec(
          text,
        ) ??
        /(?:no dc path to ground|floating node|check node)\b[^a-z0-9_.-]*(?:(?:at|on|for)\s+)?["']?([a-z0-9_.:()-]+)["']?/iu.exec(
          text,
        );
      emit({
        severity: "warning",
        category: "floating-node",
        title: "Floating node warning",
        recoveryHint:
          "Connect a high-value bleed resistor to ground or verify the missing wire connection on this net.",
        rawText: text,
        nodeTokens: floatingNodeMatch?.[1] ? [floatingNodeMatch[1]] : [],
        location: entry.location,
      });
      continue;
    }

    // 5. Device / subcircuit / model error with explicit token or file line
    const deviceErrMatch =
      /(?:unknown (?:subckt|model|device)|can't find model|could not find a valid modelname|not a valid .* line)[^a-z0-9_.-]*(?:for\s+)?["']?([a-z][a-z0-9_.]*)["']?/iu.exec(
        text,
      );
    if (deviceErrMatch || (entry.severity === "error" && entry.location)) {
      emit({
        severity: entry.severity ?? "error",
        category: "device-error",
        title: "Netlist / device runtime error",
        recoveryHint:
          "Inspect the referenced component's model name, pin count, or netlist card.",
        rawText: text,
        nodeTokens: [],
        instanceToken: deviceErrMatch?.[1],
        location: entry.location,
      });
    }
  }
}

function parseRuntimeEventsFromRun(run: Run): ParsedRuntimeEvent[] {
  const byKey = new Map<string, ParsedRuntimeEvent>();
  const emit = (event: ParsedRuntimeEvent) => {
    // Normalize base line before " — " so structured diagnostic + multi-line log collapse into the richer one
    const baseText = event.rawText.split(" — ")[0]!.toLowerCase();
    const key = `${event.category}|${baseText}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, event);
      return;
    }
    const existingRichness =
      existing.nodeTokens.length +
      (existing.instanceToken ? 1 : 0) +
      (existing.location ? 1 : 0);
    const nextRichness =
      event.nodeTokens.length +
      (event.instanceToken ? 1 : 0) +
      (event.location ? 1 : 0);
    if (nextRichness > existingRichness) {
      byKey.set(key, {
        ...event,
        location: event.location ?? existing.location,
      });
    }
  };

  // Scan structured diagnostics and raw log as separate streams so lookahead never crosses their boundary
  const diagLines: RawLineSource[] = (run.result?.diagnostics ?? [])
    .map((diag) => ({
      text: diag.text.trim(),
      severity: diag.severity,
      location: diag.location,
    }))
    .filter((entry) => entry.text.length > 0);
  const logLines: RawLineSource[] = (run.result?.log ?? "")
    .split(/\r?\n/u)
    .map((line) => ({ text: line.trim() }))
    .filter((entry) => entry.text.length > 0);

  scanLineStream(diagLines, emit);
  scanLineStream(logLines, emit);
  return [...byKey.values()];
}

function pathMatchesSourceMap(locationFile: string, mapPath: string): boolean {
  const normFile = locationFile.replace(/\\/gu, "/");
  const normMap = mapPath.replace(/\\/gu, "/");
  return normFile === normMap || normFile.endsWith(`/${normMap}`);
}

/**
 * Resolve runtime convergence/matrix/floating-node diagnostics through
 * `sourceMaps`, `prepared.signalTargets`, and project hierarchy so clicking a
 * diagnostic focuses the offending schematic net/instance or authored line.
 */
export function resolveRuntimeConvergenceDiagnostics({
  run,
  prepared,
  project,
  activeDocumentId,
  sourceMaps = [],
  preparedFileTexts = {},
  executedDeckText,
  authoredFileTexts,
  authoredFileDigests,
}: {
  readonly run: Run | undefined;
  readonly prepared: Prepared | undefined;
  readonly project: CircuitProject;
  readonly activeDocumentId: string;
  readonly sourceMaps?: readonly SimulationFileSourceMap[];
  /** Text of prepared source artifacts keyed by path (e.g. `run.cir`, `dut.cir`, `executed.cir`). */
  readonly preparedFileTexts?: Readonly<Record<string, string>>;
  readonly executedDeckText?: string | undefined;
  readonly authoredFileTexts?: Readonly<Record<string, string>>;
  readonly authoredFileDigests?: Readonly<Record<string, string>>;
}): MappedRuntimeDiagnostic[] {
  if (!run?.result) return [];
  const events = parseRuntimeEventsFromRun(run);
  return events.map((event, index) => {
    let locator: ObjectLocator | undefined;
    let targetLabel: string | undefined;
    let source: SimulationSourceLocation | undefined;

    // 1. Resolve file/line strictly against matching `sourceMaps` entry (no unsafe `sourceMaps[0]` fallback)
    if (event.location) {
      const map = sourceMaps.find((item) =>
        pathMatchesSourceMap(event.location!.file, item.path),
      );
      const fileText = map
        ? (preparedFileTexts[map.path] ??
          (pathMatchesSourceMap(event.location.file, "executed.cir") ||
          pathMatchesSourceMap(map.path, "executed.cir")
            ? executedDeckText
            : undefined))
        : pathMatchesSourceMap(event.location.file, "executed.cir")
          ? executedDeckText
          : undefined;
      if (map && fileText) {
        const offset = lineOffset(fileText, event.location.line);
        if (offset !== null) {
          const origin = locateSimulationText(map, offset);
          if (origin?.kind === "authored") {
            const authoredText = authoredFileTexts?.[origin.path];
            const pos = authoredText
              ? lineAndColumnAt(authoredText, origin.startOffset)
              : { line: 1, column: 1 };
            const endOffset = authoredText
              ? lineEndOffset(authoredText, origin.startOffset)
              : origin.startOffset;
            const digest = authoredFileDigests?.[origin.path];
            if (digest) {
              source = {
                scope: "authored",
                path: origin.path,
                textDigest: digest,
                startOffset: origin.startOffset,
                endOffset,
                line: pos.line,
                column: pos.column,
              };
            }
          }
        }
      }
      if (fileText) {
        const cardLine = lineTextAt(fileText, event.location.line);
        const firstToken = cardLine?.split(/\s+/u)[0];
        if (
          firstToken &&
          !firstToken.startsWith(".") &&
          !firstToken.startsWith("*")
        ) {
          const instHit = resolveInstanceTokenToLocator(
            firstToken,
            project,
            activeDocumentId,
          );
          if (instHit) {
            locator = instHit.locator;
            targetLabel = instHit.label;
          }
        }
      }
    }

    // 2. Resolve explicit instance token
    if (!locator && event.instanceToken) {
      const instHit = resolveInstanceTokenToLocator(
        event.instanceToken,
        project,
        activeDocumentId,
      );
      if (instHit) {
        locator = instHit.locator;
        targetLabel = instHit.label;
      }
    }

    // 3. Resolve explicit node tokens (supports multi-node `singular matrix: check nodes A and B`)
    if (!locator && event.nodeTokens.length > 0) {
      for (const token of event.nodeTokens) {
        const nodeHit = resolveNodeTokenToLocator(
          token,
          project,
          prepared,
          activeDocumentId,
        );
        if (nodeHit) {
          locator = nodeHit.locator;
          targetLabel = nodeHit.label;
          break;
        }
        const base = token.split("#")[0];
        if (base) {
          const instHit = resolveInstanceTokenToLocator(
            base,
            project,
            activeDocumentId,
          );
          if (instHit) {
            locator = instHit.locator;
            targetLabel = instHit.label;
            break;
          }
        }
      }
    }

    return {
      id: `${event.category}:${index}`,
      severity: event.severity,
      category: event.category,
      title: event.title,
      message: event.rawText,
      recoveryHint: event.recoveryHint,
      rawText: event.rawText,
      ...(locator ? { locator } : {}),
      ...(targetLabel ? { targetLabel } : {}),
      ...(source ? { source } : {}),
    };
  });
}
