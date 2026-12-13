import type { CircuitProject } from "@icm/model";
import { scanGalleryDuplicates } from "./gallery-duplicates";
import { scanGalleryTopologyMatches } from "./gallery-topology-match";
import {
  scanMyCircuitDuplicates,
  scanMyCircuitTopologyMatches,
  type MyCircuitTopologyOptions,
} from "./my-circuit-duplicates";

type WorkerMessage =
  | "scan"
  | { type: "topology"; project: CircuitProject }
  | { type: "my-duplicates" }
  | ({
      type: "my-topology";
      project: CircuitProject;
    } & MyCircuitTopologyOptions);

// Terminating this dedicated worker cancels both computation and in-flight reads.
self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  if (event.data === "scan") {
    void scanGalleryDuplicates((report) => self.postMessage(report));
    return;
  }
  if (event.data.type === "my-duplicates") {
    void scanMyCircuitDuplicates((report) => self.postMessage(report));
    return;
  }
  if (event.data.type === "my-topology") {
    const { project, excludeProjectId, excludeGalleryEntryId } = event.data;
    void scanMyCircuitTopologyMatches(
      project,
      (report) => self.postMessage(report),
      { excludeProjectId, excludeGalleryEntryId },
    );
    return;
  }
  void scanGalleryTopologyMatches(event.data.project, (report) =>
    self.postMessage(report),
  );
};
