import { useRef, useState } from "react";
import type { GalleryFeedEntry } from "../gallery-client";
import { useDismissDetails } from "./dismiss-details";
import "./gallery-download.css";

export function GalleryDownload({
  entry,
}: {
  entry: Pick<GalleryFeedEntry, "id" | "revisionId"> & {
    publicationRevision?: number;
  };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = entry.revisionId;
  async function save(format: "project" | "zip") {
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({
        artifact: format,
        revisionId: revision ?? "unknown",
      });
      if (!revision)
        query.set("publication", String(entry.publicationRevision));
      const response = await fetch(
        "/api/gallery/" + encodeURIComponent(entry.id) + "?" + query,
        { credentials: "omit", cache: "no-store" },
      );
      // The Worker names the file (worker/gallery-download.ts).
      const name = /^attachment;.*filename\*=UTF-8''(\S+)/u.exec(
        response.headers.get("content-disposition") ?? "",
      )?.[1];
      if (!response.ok || !name) throw Error();
      const link = document.createElement("a");
      link.download = decodeURIComponent(name);
      link.href = URL.createObjectURL(await response.blob());
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch {
      setError(
        "Download unavailable for this revision. Check permissions and netlist readiness.",
      );
    } finally {
      setBusy(false);
    }
  }
  const root = useRef<HTMLDetailsElement>(null);
  useDismissDetails(root);
  return (
    <details ref={root} className="gallery-download">
      <summary>Download</summary>
      <div className="gallery-download-choices">
        <button
          type="button"
          disabled={busy}
          onClick={() => void save("project")}
        >
          Project (.json)
        </button>
        <button type="button" disabled={busy} onClick={() => void save("zip")}>
          Reproduction package (.zip)
        </button>
        {!revision && <span>Unconfirmed revision</span>}
        {error && <span role="alert">{error}</span>}
      </div>
    </details>
  );
}
