import {
  resolveDocumentLogicalNets,
  resolveDocumentRoutingGeometry,
  resolveEndpointConnection,
} from "@icm/derived";
import type { HierarchyFrame, Point, SchematicDocument } from "@icm/model";
import type { Prepared, Run } from "@icm/simulation-service/contract";
import type { OperatingPointResult } from "@icm/spice-run";
import { resolveInstanceSymbol, type SymbolResolver } from "@icm/symbols";
import { instanceVisibleHitBox } from "../../canvas/instance-geometry";
import { formatSiValue } from "./waveform-data";

type DeviceOpExpression =
  Prepared["deviceOperatingPoints"][number]["values"][number]["expression"];

export type MosOperatingRegion = "cut-off" | "triode" | "saturation";

export interface OperatingPointNetBadge {
  readonly netId: string;
  readonly label: string;
  readonly vectorName: string;
  readonly voltageV: number;
  readonly voltageText: string;
  readonly anchor: Point;
}

export interface OperatingPointDeviceBadge {
  readonly instanceId: string;
  readonly reference: string;
  readonly idA?: number | undefined;
  readonly vgsV?: number | undefined;
  readonly vdsV?: number | undefined;
  readonly vthV?: number | undefined;
  readonly vdsatV?: number | undefined;
  readonly gmS?: number | undefined;
  readonly region?: MosOperatingRegion | undefined;
  readonly summaryText: string;
  readonly secondaryText?: string | undefined;
  readonly details: readonly string[];
  readonly anchor: Point;
}

/**
 * Pure ephemeral canvas overlay snapshot derived from a `.op` simulation run.
 * Never persisted into or mutating `SchematicDocument` / `CircuitProject`.
 */
export interface OperatingPointOverlaySnapshot {
  readonly runId: string;
  readonly documentId: string;
  readonly stale: boolean;
  readonly nets: readonly OperatingPointNetBadge[];
  readonly devices: readonly OperatingPointDeviceBadge[];
}

export function findOperatingPointAnalysis(
  run: Run | undefined,
): OperatingPointResult | undefined {
  const analyses = run?.result?.data?.analyses;
  if (!analyses?.length) return undefined;
  for (const item of analyses) {
    if (item.analysis === "op") return item;
  }
  return undefined;
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

/**
 * Infer MOSFET operating region handling NMOS, enhancement & BSIM4 PMOS
 * (where `vth` may be reported positive while `vgs`/`vds` are negative),
 * and depletion-mode MOSFETs (`vth < 0` for NMOS).
 */
export function inferMosOperatingRegion(metrics: {
  readonly polarity?: "nmos" | "pmos" | undefined;
  readonly vgsV?: number | undefined;
  readonly vdsV?: number | undefined;
  readonly vthV?: number | undefined;
  readonly vdsatV?: number | undefined;
  readonly idA?: number | undefined;
  readonly regionCode?: number | undefined;
}): MosOperatingRegion | undefined {
  const code = finiteOrUndefined(metrics.regionCode);
  if (code !== undefined) {
    const rounded = Math.round(code);
    if (rounded === 0) return "cut-off";
    if (rounded === 1) return "triode";
    if (rounded === 2 || rounded === 3) return "saturation";
  }
  const vgsV = finiteOrUndefined(metrics.vgsV);
  const vthV = finiteOrUndefined(metrics.vthV);
  const vdsV = finiteOrUndefined(metrics.vdsV);
  const vdsatV = finiteOrUndefined(metrics.vdsatV);
  if (vgsV === undefined || vthV === undefined) return undefined;

  const isPmos =
    metrics.polarity === "pmos" ||
    (metrics.polarity === undefined &&
      vgsV < 0 &&
      (vdsV === undefined ? vthV < 0 : vdsV < 0));

  if (isPmos) {
    // BSIM3/BSIM4 PMOS often reports |Vth| > 0 while Vgs < 0, Vds < 0
    const vsg = -vgsV;
    const vthMag = Math.abs(vthV);
    if (vsg < vthMag) return "cut-off";
    if (vdsV === undefined) return undefined;
    const vsd = Math.abs(vdsV);
    const overdrive = vdsatV !== undefined ? Math.abs(vdsatV) : vsg - vthMag;
    return vsd < overdrive ? "triode" : "saturation";
  }

  // NMOS (supports both enhancement Vth > 0 and depletion Vth < 0)
  if (vgsV < vthV) return "cut-off";
  if (vdsV === undefined) return undefined;
  const overdrive = vdsatV !== undefined ? Math.abs(vdsatV) : vgsV - vthV;
  return Math.abs(vdsV) < overdrive ? "triode" : "saturation";
}

function sameOccurrence(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

function netAnchorPoint(
  document: SchematicDocument,
  resolver: SymbolResolver,
  routingGeometry: ReturnType<typeof resolveDocumentRoutingGeometry>,
  netId: string,
): Point | null {
  let bestSegment: { midpoint: Point; length: number } | null = null;
  for (const route of document.routes) {
    if (route.netId !== netId) continue;
    const geom = routingGeometry.routes.get(route.id);
    if (!geom) continue;
    for (const segment of geom.segments) {
      const length = Math.hypot(
        segment.to.x - segment.from.x,
        segment.to.y - segment.from.y,
      );
      if (!bestSegment || length > bestSegment.length) {
        bestSegment = {
          midpoint: {
            x: (segment.from.x + segment.to.x) / 2,
            y: (segment.from.y + segment.to.y) / 2,
          },
          length,
        };
      }
    }
  }
  if (bestSegment) return bestSegment.midpoint;

  const junction = document.junctions.find((item) => item.netId === netId);
  if (junction) return { ...junction.position };

  const net = document.nets.find((item) => item.id === netId);
  const terminal = net?.terminals[0];
  if (terminal) {
    const conn = resolveEndpointConnection(document, resolver, {
      kind: "terminal",
      ...terminal,
    });
    if (conn) return { ...conn.gridLanding };
  }
  return null;
}

function deviceAnchorPoint(
  document: SchematicDocument,
  resolver: SymbolResolver,
  instanceId: string,
): Point | null {
  const instance = document.instances.find((item) => item.id === instanceId);
  if (!instance) return null;
  const resolved = resolveInstanceSymbol(resolver, instance);
  if (resolved) {
    const bounds = instanceVisibleHitBox(instance, resolved);
    if (bounds) {
      return { x: bounds.x + bounds.width + 6, y: bounds.y + 4 };
    }
  }
  if (!instance.placement) return null;
  return {
    x: instance.placement.position.x + 28,
    y: instance.placement.position.y - 16,
  };
}

function evalCompiledExpression(
  expr: DeviceOpExpression,
  vectorByProbeId: ReadonlyMap<string, string>,
  probeByLower: ReadonlyMap<string, { name: string; value: number }>,
): number | undefined {
  switch (expr.kind) {
    case "acquisition": {
      const vec = vectorByProbeId.get(expr.acquisitionId);
      if (!vec) return undefined;
      const lower = vec.toLowerCase();
      return (
        probeByLower.get(lower)?.value ??
        (lower.startsWith("v(") && lower.endsWith(")")
          ? probeByLower.get(lower.slice(2, -1))?.value
          : undefined)
      );
    }
    case "constant":
      return expr.value;
    case "negate": {
      const v = evalCompiledExpression(
        expr.operand,
        vectorByProbeId,
        probeByLower,
      );
      return v === undefined ? undefined : -v;
    }
    case "absolute":
    case "magnitude": {
      const v = evalCompiledExpression(
        expr.operand,
        vectorByProbeId,
        probeByLower,
      );
      return v === undefined ? undefined : Math.abs(v);
    }
    case "real":
      return evalCompiledExpression(
        expr.operand,
        vectorByProbeId,
        probeByLower,
      );
    case "imaginary":
    case "phase":
    case "db20":
      return undefined;
    case "add": {
      const l = evalCompiledExpression(
        expr.left,
        vectorByProbeId,
        probeByLower,
      );
      const r = evalCompiledExpression(
        expr.right,
        vectorByProbeId,
        probeByLower,
      );
      return l !== undefined && r !== undefined ? l + r : undefined;
    }
    case "subtract": {
      const l = evalCompiledExpression(
        expr.left,
        vectorByProbeId,
        probeByLower,
      );
      const r = evalCompiledExpression(
        expr.right,
        vectorByProbeId,
        probeByLower,
      );
      return l !== undefined && r !== undefined ? l - r : undefined;
    }
    case "multiply": {
      const l = evalCompiledExpression(
        expr.left,
        vectorByProbeId,
        probeByLower,
      );
      const r = evalCompiledExpression(
        expr.right,
        vectorByProbeId,
        probeByLower,
      );
      return l !== undefined && r !== undefined ? l * r : undefined;
    }
    case "divide": {
      const l = evalCompiledExpression(
        expr.left,
        vectorByProbeId,
        probeByLower,
      );
      const r = evalCompiledExpression(
        expr.right,
        vectorByProbeId,
        probeByLower,
      );
      return l !== undefined && r !== undefined && r !== 0 ? l / r : undefined;
    }
  }
}

interface MutableDeviceMetrics {
  polarity?: "nmos" | "pmos";
  idA?: number;
  vgsV?: number;
  vdsV?: number;
  vthV?: number;
  vdsatV?: number;
  gmS?: number;
  regionCode?: number;
}

function assignMetric(
  target: MutableDeviceMetrics,
  parameter: string,
  value: number,
  onlyIfUnset = false,
): void {
  const key = parameter.toLowerCase();
  if (
    key === "id" ||
    key === "i" ||
    key === "ic" ||
    key === "ids" ||
    key === "ide"
  ) {
    if (!onlyIfUnset || target.idA === undefined) target.idA = value;
  } else if (key === "vgs" || key === "vbe") {
    if (!onlyIfUnset || target.vgsV === undefined) target.vgsV = value;
  } else if (key === "vds" || key === "vce") {
    if (!onlyIfUnset || target.vdsV === undefined) target.vdsV = value;
  } else if (key === "vth" || key === "vto") {
    if (!onlyIfUnset || target.vthV === undefined) target.vthV = value;
  } else if (key === "vdsat") {
    if (!onlyIfUnset || target.vdsatV === undefined) target.vdsatV = value;
  } else if (key === "gm") {
    if (!onlyIfUnset || target.gmS === undefined) target.gmS = value;
  } else if (key === "region") {
    if (!onlyIfUnset || target.regionCode === undefined)
      target.regionCode = value;
  }
}

/**
 * Parse top-level rawfile device probes (`@m1[id]`, `i(v1)`, `v1#branch`).
 * Hierarchical dotted paths (e.g. `@m.x2.m1[id]`) are skipped here so they
 * never cross-contaminate sibling subcircuit instances.
 */
function parseTopLevelDeviceMetricVector(
  vectorName: string,
): { refCandidates: string[]; parameter: string } | null {
  const lower = vectorName.trim().toLowerCase();
  const atMatch = /^@([^[\]]+)\[([^\]]+)\]$/u.exec(lower);
  if (atMatch) {
    const devPath = atMatch[1]!;
    const parameter = atMatch[2]!;
    if (devPath.includes(".")) return null;
    const candidates = [devPath];
    if (devPath.startsWith("x") && devPath.length > 1) {
      candidates.push(devPath.slice(1));
    }
    return { refCandidates: candidates, parameter };
  }
  const currentMatch = /^i\(([^)]+)\)$/u.exec(lower);
  if (currentMatch) {
    const dev = currentMatch[1]!.trim();
    if (dev.includes(".")) return null;
    return {
      refCandidates: [
        dev,
        ...(dev.startsWith("x") && dev.length > 1 ? [dev.slice(1)] : []),
      ],
      parameter: "i",
    };
  }
  const branchMatch = /^(.+)#branch$/u.exec(lower);
  if (branchMatch) {
    const dev = branchMatch[1]!.trim();
    if (dev.includes(".")) return null;
    return { refCandidates: [dev], parameter: "i" };
  }
  return null;
}

function lookupProbeForVector(
  vectorKey: string,
  probeByLower: ReadonlyMap<string, { name: string; value: number }>,
): { name: string; value: number } | undefined {
  const lower = vectorKey.toLowerCase();
  const direct = probeByLower.get(lower);
  if (direct) return direct;
  if (lower.startsWith("v(") && lower.endsWith(")")) {
    return probeByLower.get(lower.slice(2, -1));
  }
  return probeByLower.get(`v(${lower})`);
}

/**
 * Extract node voltages and device operating-point badges for `activeDocument`
 * from a finished `.op` simulation run. Read-only: never mutates the schematic.
 */
export function extractOperatingPointOverlay({
  run,
  prepared,
  activeDocument,
  resolver,
  hierarchyPath = [],
  stale = false,
}: {
  readonly run: Run | undefined;
  readonly prepared: Prepared | undefined;
  readonly activeDocument: SchematicDocument;
  readonly resolver: SymbolResolver;
  readonly hierarchyPath?: readonly HierarchyFrame[];
  readonly stale?: boolean;
}): OperatingPointOverlaySnapshot | null {
  const op = findOperatingPointAnalysis(run);
  if (!op || !run) return null;

  const occurrence = hierarchyPath.map((frame) => frame.instanceId);
  const isRootLevel = occurrence.length === 0;
  const routingGeometry = resolveDocumentRoutingGeometry(
    activeDocument,
    resolver,
  );
  const logicalNets = resolveDocumentLogicalNets(activeDocument);

  const probeByLower = new Map<string, { name: string; value: number }>();
  for (const probe of op.probes) {
    if (!Number.isFinite(probe.value)) continue;
    probeByLower.set(probe.name.toLowerCase(), {
      name: probe.name,
      value: probe.value,
    });
  }

  // 1. Node voltages -> active document nets
  const netBadgesById = new Map<string, OperatingPointNetBadge>();
  const recordNetVoltage = (
    netId: string,
    vectorName: string,
    voltageV: number,
  ) => {
    if (netBadgesById.has(netId)) return;
    const anchor = netAnchorPoint(
      activeDocument,
      resolver,
      routingGeometry,
      netId,
    );
    if (!anchor) return;
    const logical = logicalNets.byBaseNetId.get(netId);
    const label = logical?.name ?? netId;
    netBadgesById.set(netId, {
      netId,
      label,
      vectorName,
      voltageV,
      voltageText: formatSiValue(voltageV, "V", 3),
      anchor,
    });
  };

  // Primary mapping: exact `prepared.signalTargets` (supports both `v(node)` and bare `node` in `.op`)
  const signalTargets = prepared?.signalTargets ?? {};
  for (const [vectorKey, targets] of Object.entries(signalTargets)) {
    const probe = lookupProbeForVector(vectorKey, probeByLower);
    if (!probe) continue;
    for (const target of targets) {
      if (
        target.documentId === activeDocument.id &&
        sameOccurrence(target.occurrence, occurrence)
      ) {
        recordNetVoltage(target.netId, probe.name, probe.value);
      }
    }
  }

  // Fallback mapping (root sheet only so top-level nets never stamp onto child cells)
  if (isRootLevel) {
    for (const net of activeDocument.nets) {
      if (netBadgesById.has(net.id)) continue;
      const logical = logicalNets.byBaseNetId.get(net.id);
      const candidates = [logical?.name, net.id].filter(
        (name): name is string => Boolean(name),
      );
      for (const name of candidates) {
        const lower = name.toLowerCase();
        const hit = probeByLower.get(`v(${lower})`) ?? probeByLower.get(lower);
        if (hit) {
          recordNetVoltage(net.id, hit.name, hit.value);
          break;
        }
      }
    }
  }

  // 2. Device operating points -> active document instances
  const metricsByInstanceId = new Map<string, MutableDeviceMetrics>();
  const authoritativeInstances = new Set<string>();
  const ensureMetrics = (instanceId: string): MutableDeviceMetrics => {
    let existing = metricsByInstanceId.get(instanceId);
    if (!existing) {
      existing = {};
      metricsByInstanceId.set(instanceId, existing);
    }
    return existing;
  };

  const instanceByLowerRef = new Map<
    string,
    SchematicDocument["instances"][number]
  >();
  for (const inst of activeDocument.instances) {
    if (inst.reference) {
      instanceByLowerRef.set(inst.reference.toLowerCase(), inst);
    }
    instanceByLowerRef.set(inst.id.toLowerCase(), inst);
  }

  // Primary: authoritative compiled `prepared.deviceOperatingPoints`
  const vectorByProbeId = new Map<string, string>(
    (prepared?.vectors ?? []).map((item) => [item.probeId, item.vector]),
  );
  for (const target of prepared?.deviceOperatingPoints ?? []) {
    if (target.documentId !== activeDocument.id) continue;
    if (target.occurrence && !sameOccurrence(target.occurrence, occurrence)) {
      continue;
    }
    const inst = activeDocument.instances.find(
      (candidate) => candidate.id === target.instanceId,
    );
    if (!inst) continue;
    const metrics = ensureMetrics(inst.id);
    metrics.polarity = target.polarity;
    authoritativeInstances.add(inst.id);
    for (const entry of target.values) {
      const value = evalCompiledExpression(
        entry.expression,
        vectorByProbeId,
        probeByLower,
      );
      if (value !== undefined && Number.isFinite(value)) {
        assignMetric(metrics, entry.parameter, value);
      }
    }
  }

  // Secondary (root sheet only, never overwriting authoritative compiled metrics)
  if (isRootLevel) {
    for (const probe of op.probes) {
      if (!Number.isFinite(probe.value)) continue;
      const parsed = parseTopLevelDeviceMetricVector(probe.name);
      if (!parsed) continue;
      for (const candidate of parsed.refCandidates) {
        const inst = instanceByLowerRef.get(candidate);
        if (inst) {
          const metrics = ensureMetrics(inst.id);
          if (
            !metrics.polarity &&
            inst.symbolId.toLowerCase().includes("pmos")
          ) {
            metrics.polarity = "pmos";
          } else if (
            !metrics.polarity &&
            inst.symbolId.toLowerCase().includes("nmos")
          ) {
            metrics.polarity = "nmos";
          }
          assignMetric(
            metrics,
            parsed.parameter,
            probe.value,
            authoritativeInstances.has(inst.id),
          );
          break;
        }
      }
    }
  }

  const devices: OperatingPointDeviceBadge[] = [];
  for (const [instanceId, metrics] of metricsByInstanceId.entries()) {
    const inst = activeDocument.instances.find(
      (item) => item.id === instanceId,
    );
    if (!inst) continue;
    const anchor = deviceAnchorPoint(activeDocument, resolver, instanceId);
    if (!anchor) continue;
    const region = inferMosOperatingRegion(metrics);
    const details: string[] = [];
    if (metrics.idA !== undefined)
      details.push(`Id=${formatSiValue(metrics.idA, "A", 3)}`);
    if (metrics.vgsV !== undefined)
      details.push(`Vgs=${formatSiValue(metrics.vgsV, "V", 3)}`);
    if (metrics.vdsV !== undefined)
      details.push(`Vds=${formatSiValue(metrics.vdsV, "V", 3)}`);
    if (metrics.gmS !== undefined)
      details.push(`gm=${formatSiValue(metrics.gmS, "S", 3)}`);
    if (metrics.vdsatV !== undefined)
      details.push(`Vdsat=${formatSiValue(metrics.vdsatV, "V", 3)}`);
    if (region) details.push(region);
    if (details.length === 0) continue;

    const compact: string[] = [];
    if (metrics.idA !== undefined)
      compact.push(formatSiValue(metrics.idA, "A", 3));
    if (metrics.gmS !== undefined)
      compact.push(`gm ${formatSiValue(metrics.gmS, "S", 3)}`);
    if (region) {
      compact.push(
        region === "saturation" ? "sat" : region === "triode" ? "tri" : "off",
      );
    }
    const secondary: string[] = [];
    if (metrics.vgsV !== undefined)
      secondary.push(`Vgs ${formatSiValue(metrics.vgsV, "V", 3)}`);
    if (metrics.vdsV !== undefined)
      secondary.push(`Vds ${formatSiValue(metrics.vdsV, "V", 3)}`);
    if (metrics.vdsatV !== undefined)
      secondary.push(`Vdsat ${formatSiValue(metrics.vdsatV, "V", 3)}`);

    const summaryText =
      compact.length > 0 ? compact.join(" · ") : secondary.join(" · ");
    const secondaryText =
      compact.length > 0 && secondary.length > 0
        ? secondary.join(" · ")
        : undefined;

    devices.push({
      instanceId,
      reference: inst.reference || inst.id,
      ...(metrics.idA !== undefined ? { idA: metrics.idA } : {}),
      ...(metrics.vgsV !== undefined ? { vgsV: metrics.vgsV } : {}),
      ...(metrics.vdsV !== undefined ? { vdsV: metrics.vdsV } : {}),
      ...(metrics.vthV !== undefined ? { vthV: metrics.vthV } : {}),
      ...(metrics.vdsatV !== undefined ? { vdsatV: metrics.vdsatV } : {}),
      ...(metrics.gmS !== undefined ? { gmS: metrics.gmS } : {}),
      ...(region ? { region } : {}),
      summaryText,
      ...(secondaryText ? { secondaryText } : {}),
      details,
      anchor,
    });
  }

  return {
    runId: run.id,
    documentId: activeDocument.id,
    stale,
    nets: [...netBadgesById.values()],
    devices,
  };
}
