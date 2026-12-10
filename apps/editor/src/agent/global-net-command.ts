import type {
  AgentAuthoringCommand,
  AgentCommandPlan,
} from "@icm/agent-adapter";
import { resolveDocumentLogicalNets } from "@icm/derived";
import { planEnsureNamedNet } from "@icm/edit-engine";
import {
  deriveStableId,
  foldNetName,
  type SchematicDocument,
} from "@icm/model";

export function planGlobalNetCommand(
  document: SchematicDocument,
  command: Extract<
    AgentAuthoringCommand,
    { kind: "declare-global-net" | "remove-global-net" }
  >,
): AgentCommandPlan {
  const name = foldNetName(command.name);
  const claims = document.connectivityEvidence.flatMap((evidence) =>
    evidence.kind === "name-claim" &&
    evidence.owner.kind === "authored-global" &&
    foldNetName(evidence.name) === name
      ? [evidence]
      : [],
  );
  if (command.kind === "remove-global-net") {
    if (!claims.length)
      throw new Error(`No authored global Net named "${command.name}"`);
    return {
      edits: claims.map(({ id }) => ({
        kind: "remove_connectivity_evidence",
        evidenceId: id,
      })),
    };
  }

  const claim = claims[0];
  const global = [...resolveDocumentLogicalNets(document).byId.values()].find(
    (net) => net.scope === "global" && foldNetName(net.name ?? "") === name,
  );
  const existingNetId = claim?.netId ?? global?.baseNetIds[0];
  const netId =
    existingNetId ?? deriveStableId("authored-global-net", document.id, name);
  const evidenceId =
    claim?.id ?? deriveStableId("authored-global-claim", document.id, name);
  const powerDomain = command.powerDomain ?? claim?.powerDomain;
  const plan = planEnsureNamedNet(
    existingNetId
      ? document
      : { ...document, nets: [...document.nets, { id: netId }] },
    {
      candidateNetId: netId,
      name: claim?.name ?? global?.name ?? command.name,
      evidenceId,
      owner: { kind: "authored-global" },
      scope: "global",
      ...(powerDomain ? { powerDomain } : {}),
    },
  );
  if (!plan.ok) throw new Error(plan.message);
  return {
    edits: [
      ...(!existingNetId ? [{ kind: "create_base_net" as const, netId }] : []),
      ...plan.edits,
    ],
  };
}
