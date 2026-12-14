// The Bulk row's body Net choice for every selected MOS whose artwork does
// not draw B (#3023): the Cell default, or one named Net, without a wire.
import {
  hasExplicitMosBulkRoute,
  mosBulkKind,
  mosBulkPolicyNet,
  resolveMosBulkConnection,
  resolveMosBulkExportConnection,
  type MosBulkExportConnection,
  type MosBulkKind,
  type ResolvedDocumentLogicalNets,
} from "@icm/derived";
import type { SchematicEdit } from "@icm/edit-engine";
import type { Instance, SchematicDocument } from "@icm/model";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";
import {
  logicalNetChoiceForNet,
  type LogicalNetChoice,
} from "../logical-net-choices";

export interface MosBodyNetContext {
  readonly document: SchematicDocument;
  readonly logicalNets: ResolvedDocumentLogicalNets;
  /** The Cell's Nets as Cell Properties lists them, by name and scope. */
  readonly netChoices: readonly LogicalNetChoice[];
  readonly resolver: SymbolResolver;
}

export interface MosBodyNetOption {
  /** The Net to tie the bodies to, or null for the Cell default. */
  readonly netId: string | null;
  readonly label: string;
  /** Every selected body is there already. */
  readonly current: boolean;
}

export interface MosBodyNetChoice {
  /** The selected MOS the choice applies to. */
  readonly instanceIds: readonly string[];
  /** What the row names: M3.B, or 4 MOS bodies. */
  readonly terminal: string;
  /** Where export puts the bodies, by name: VDD, Several Nets, Unnamed Net. */
  readonly label: string;
  /** Why they are there, when every body shares the reason. */
  readonly status: MosBulkExportConnection["status"] | "mixed";
  /** The Cell default, then every named Net. */
  readonly options: readonly MosBodyNetOption[];
}

/** Sources by which the Cell default, not the body, picks the Net. */
const DEFAULT_SOURCES: ReadonlySet<string> = new Set([
  "cell-default",
  "supply-default",
  "export-default",
  "generated-supply",
]);

/**
 * A MOS whose artwork does not draw B joins its body Net by name alone, no
 * dashed wire (#2429): the drawing stays clean while the netlist keeps it.
 */
export function takesBodyNetByProperty(
  instance: Instance,
  resolver: SymbolResolver,
): boolean {
  if (!mosBulkKind(instance)) return false;
  const symbol = resolver.resolve(instance.symbolId, instance.symbolVariantId);
  return Boolean(
    symbol &&
    (!drawnPinNames(symbol).includes("B") ||
      symbol.variant?.hiddenPinNames.includes("B")),
  );
}

/** A dashed bulk wire or a NoConnect decides B; no property may. */
function bodyOwnsGeometry(document: SchematicDocument, instanceId: string) {
  return (
    hasExplicitMosBulkRoute(document, instanceId) ||
    document.noConnects.some(
      ({ endpoint }) =>
        endpoint.instanceId === instanceId && endpoint.pinName === "B",
    )
  );
}

/** The Net B is a member of in the drawing, if any. */
function bodyNetId(document: SchematicDocument, instanceId: string) {
  return document.nets.find((net) =>
    net.terminals.some(
      (terminal) =>
        terminal.instanceId === instanceId && terminal.pinName === "B",
    ),
  )?.id;
}

/**
 * The choice for the selected MOS that take a body Net by property and own
 * no B geometry, or null when none does. It reads each body where export
 * puts it, and offers Nets as Cell Properties lists them.
 */
export function mosBodyNetChoice(
  { document, logicalNets, netChoices, resolver }: MosBodyNetContext,
  instances: readonly Instance[],
): MosBodyNetChoice | null {
  const bodies = instances.flatMap((instance) => {
    if (
      !takesBodyNetByProperty(instance, resolver) ||
      bodyOwnsGeometry(document, instance.id)
    )
      return [];
    const connection = resolveMosBulkExportConnection(
      document,
      instance,
      logicalNets,
    );
    const choice = logicalNetChoiceForNet(netChoices, connection?.net?.id);
    return [
      {
        instance,
        status: connection?.status,
        onDefault: DEFAULT_SOURCES.has(connection?.status ?? ""),
        netId: choice?.netId,
        place: choice
          ? choice.named
            ? choice.label
            : "Unnamed Net"
          : connection?.status === "generated-supply"
            ? connection.name
            : "Unconnected",
      },
    ];
  });
  const [first] = bodies;
  if (!first) return null;
  const kinds = new Set<MosBulkKind>(
    bodies.flatMap(({ instance }) => mosBulkKind(instance) ?? []),
  );
  const [kind] = kinds;
  const policy =
    kinds.size === 1 && kind
      ? logicalNetChoiceForNet(
          netChoices,
          mosBulkPolicyNet(document, kind, logicalNets)?.id,
        )
      : undefined;
  const places = new Set(bodies.map(({ place }) => place));
  const statuses = new Set(bodies.map(({ status }) => status));
  const [status] = statuses;
  const onDefault = bodies.every((body) => body.onDefault);
  const tiedTo = new Set(
    bodies.map((body) => (body.onDefault ? undefined : body.netId)),
  );
  const [sharedNet] = tiedTo.size === 1 ? tiedTo : [];
  return {
    instanceIds: bodies.map(({ instance }) => instance.id),
    terminal:
      bodies.length === 1
        ? `${first.instance.reference ?? first.instance.id}.B`
        : `${bodies.length} MOS bodies`,
    label: places.size === 1 ? first.place : "Several Nets",
    status: statuses.size === 1 && status ? status : "mixed",
    options: [
      {
        netId: null,
        label: policy?.named
          ? `Cell default · ${policy.label}`
          : "Cell default",
        current: onDefault,
      },
      ...netChoices
        .filter((choice) => choice.named)
        .map((choice) => ({
          netId: choice.netId,
          label: choice.label,
          current: sharedNet !== undefined && sharedNet === choice.netId,
        }))
        .sort((a, b) =>
          a.label.localeCompare(b.label, "en", { numeric: true }),
        ),
    ],
  };
}

/**
 * The edits that tie each body to netId, or with null return it to the Cell
 * default. Shared with the Agent's property command.
 */
export function mosBodyNetEdits(
  instanceIds: readonly string[],
  netId: string | null,
): SchematicEdit[] {
  if (instanceIds.length === 0) return [];
  return [
    ...instanceIds.map((instanceId): SchematicEdit => ({
      kind: "set_property_terminal_net",
      instanceId,
      pinName: "B",
      netId,
    })),
    ...(netId === null
      ? [{ kind: "reconcile_mos_bulk" as const, instanceIds: [...instanceIds] }]
      : []),
  ];
}

/**
 * The Bulk menu's change. A body the change would leave as it is goes
 * unedited, because the engine refuses a no-op and with it the whole change.
 */
export function planMosBodyNet(
  document: SchematicDocument,
  instanceIds: readonly string[],
  netId: string | null,
): SchematicEdit[] {
  const changing = instanceIds.filter((id) => {
    const instance = document.instances.find((item) => item.id === id);
    if (!instance) return false;
    const binding = instance.mosBulkBinding;
    const memberOf = bodyNetId(document, id);
    if (netId !== null)
      return (
        memberOf !== netId ||
        binding?.origin !== "instance-override" ||
        binding.netId !== netId
      );
    const source = resolveMosBulkConnection(document, instance)?.status;
    return (
      source !== "cell-default" &&
      source !== "supply-default" &&
      (binding !== undefined || memberOf !== undefined)
    );
  });
  return mosBodyNetEdits(changing, netId);
}

/** The status line after a choice. */
export function mosBodyNetSummary(
  count: number,
  option: MosBodyNetOption,
): string {
  const bodies = count === 1 ? "the body" : `${count} bodies`;
  return option.netId === null
    ? `Returned ${bodies} to the Cell default`
    : `Tied ${bodies} to ${option.label}`;
}
