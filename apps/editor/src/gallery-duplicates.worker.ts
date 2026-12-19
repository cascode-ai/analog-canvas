import type { CircuitProject } from "@icm/model";
import { scanGalleryDuplicates } from "./gallery-duplicates";
import { scanGalleryTopologyMatches } from "./gallery-topology-match";
import {
  scanMyCircuitDuplicates,
  resumeDuplicates,
  type DuplicateReturn,
  scanMyCircuitTopologyMatches,
  type MyCircuitTopologyOptions,
} from "./my-circuit-duplicates";

type WorkerMessage =
  | "scan"
  | { type: "topology"; project: CircuitProject }
  | { type: "my-duplicates"; resume?: DuplicateReturn }
  | ({
      type: "my-topology";
      project: CircuitProject;
    } & MyCircuitTopologyOptions);

// Terminating this dedicated worker cancels both computation and in-flight reads.
self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  if (event.data === "scan") {
    void scanGalleryDuplicates((report) => self.postMessage(report));
    return;
  }
  if (event.data.type === "my-duplicates") {
    try {
      const response = await fetch("/api/auth/me", { cache: "no-store" });
      const account = response.ok && (await response.json()).user?.id;
      if (!account)
        throw new Error("Sign in to check your circuits for duplicates.");
      if (event.data.resume)
        self.postMessage(await resumeDuplicates(event.data.resume, account));
      else
        await scanMyCircuitDuplicates(
          (report) => self.postMessage(report),
          fetch,
          undefined,
          account,
        );
    } catch (error) {
      self.postMessage({
        failure:
          error instanceof Error ? error.message : "Check your circuits again.",
      });
    }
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
