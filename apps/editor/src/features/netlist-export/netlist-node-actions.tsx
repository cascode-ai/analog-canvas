import { useState } from "react";
import type { CircuitProject } from "@icm/model";
import type { PrintedNetlistNode } from "@icm/netlist";
import { resolveDocumentLogicalNets } from "@icm/derived";
import { logicalNetChoices } from "../logical-net-choices";

export function NetlistNodeActions({
  project,
  node,
  printedName,
  onReconnect,
  onRename,
}: {
  project: CircuitProject;
  node: PrintedNetlistNode;
  printedName: string;
  onReconnect(node: PrintedNetlistNode, netId: string): string | null;
  onRename(node: PrintedNetlistNode, name: string): string | null;
}) {
  const [error, setError] = useState<string | null>(null);
  const [rename, setRename] = useState<string | null>(null);
  const document = project.documents.find(
    (cell) => cell.id === node.documentId,
  );
  const instance = document?.instances.find(
    (part) => part.id === node.instanceId,
  );
  if (!document || !instance) return null;
  const logical = resolveDocumentLogicalNets(document);
  const current = node.netId ? logical.byId.get(node.netId) : undefined;
  const terminal = node.pinLabel
    ? `${instance.reference ?? instance.id}.${node.pinLabel}`
    : null;
  const choices = logicalNetChoices(document).filter(
    ({ netId }) => logical.byBaseNetId.get(netId)?.id !== node.netId,
  );
  return (
    <section className="netlist-node-actions" aria-label="Netlist node">
      <span className="netlist-node-identity">
        {document.name} · {terminal ?? "Net"} · {current?.name ?? printedName}
        {current?.name && current.name !== printedName
          ? ` → ${printedName}`
          : ""}
        {current?.scope === "global" ? " · Global" : ""}
        {node.projection === "generated-supply" ? " · Added on export" : ""}
        {node.projection === "no-connect" ? " · No Connect" : ""}
      </span>
      {node.endpoint && terminal && choices.length > 0 ? (
        <select
          aria-label={`Reconnect ${terminal}`}
          value=""
          onChange={(event) =>
            setError(onReconnect(node, event.currentTarget.value))
          }
        >
          <option value="" disabled>
            Reconnect pin…
          </option>
          {choices.map(({ netId, label }) => (
            <option key={netId} value={netId}>
              {label}
            </option>
          ))}
        </select>
      ) : null}
      {current?.name && current.name !== "0" && rename === null ? (
        <button
          type="button"
          onClick={() => {
            setError(null);
            setRename(current.name!);
          }}
        >
          Rename Net…
        </button>
      ) : null}
      {rename !== null ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const problem = onRename(node, rename);
            setError(problem);
            if (!problem) setRename(null);
          }}
        >
          <input
            aria-label="New Net name"
            value={rename}
            onChange={(event) => setRename(event.currentTarget.value)}
          />
          <button type="submit">Rename Net</button>
          <button
            type="button"
            onClick={() => {
              setRename(null);
              setError(null);
            }}
          >
            Cancel
          </button>
        </form>
      ) : null}
      {error ? <span role="alert">{error}</span> : null}
    </section>
  );
}
