import {
  mosBulkKind,
  mosBulkPolicyNet,
  resolveCommittedDocumentLogicalNets,
} from "@icm/derived";
import type { MosBulkKind } from "@icm/derived";
import type { SchematicDocument } from "@icm/model";
import { routeElectricalConnections } from "@icm/model";
import type { SchematicClipboard } from "./clipboard";

/**
 * The copied MOS whose body stays on its own Cell's default when pasted back
 * into that Cell: the body sat on the Net that default names and no copied
 * wire draws it. A same-Cell copy of a rail is only a fragment of the rail,
 * so joining that fragment would tie the body to an unnamed copy and a later
 * cut would strand it. A copy into another Cell keeps each body on the Net
 * the copy brings, as copy capture records it.
 */
export function pastedBodiesOnCellDefault(
  document: SchematicDocument,
  clipboard: SchematicClipboard,
): ReadonlySet<string> {
  const bodies = new Set<string>();
  const wired = new Set(
    clipboard.routes.flatMap((route) =>
      routeElectricalConnections(route).flatMap(({ endpoints }) =>
        endpoints.flatMap((endpoint) =>
          endpoint.kind === "terminal" && endpoint.pinName === "B"
            ? [endpoint.instanceId]
            : [],
        ),
      ),
    ),
  );
  let logicalNets:
    ReturnType<typeof resolveCommittedDocumentLogicalNets> | undefined;
  const logicalId = (netId: string) =>
    logicalNets!.byBaseNetId.get(netId)?.id ?? netId;
  const defaults = new Map<MosBulkKind, string | undefined>();
  for (const instance of clipboard.instances) {
    const kind = mosBulkKind(instance);
    if (!kind || wired.has(instance.id)) continue;
    const net = clipboard.nets.find((candidate) =>
      candidate.terminals.some(
        (terminal) =>
          terminal.instanceId === instance.id && terminal.pinName === "B",
      ),
    );
    if (!net) continue;
    logicalNets ??= resolveCommittedDocumentLogicalNets(document);
    if (!defaults.has(kind)) {
      const policy = mosBulkPolicyNet(document, kind, logicalNets);
      defaults.set(kind, policy && logicalId(policy.id));
    }
    const target = defaults.get(kind);
    if (target && logicalId(net.id) === target) bodies.add(instance.id);
  }
  return bodies;
}
