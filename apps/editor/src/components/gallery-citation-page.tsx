import {
  matchesGalleryRevision,
  type GalleryRevision as Result,
} from "../gallery-reader-scope";
import { useCallback, useEffect, useRef, useState } from "react";
import { downloadBlob } from "../hosts/download-link";
import { copyText } from "./copy-text";
import "./gallery-citation-page.css";

type Identity = { entryId: string; revisionId: string };
const messages = {
  current: "Current revision. Only publicly shared Testbenches are included.",
  previous: "Previous revision. Only the drawing is available.",
  pruned:
    "Files are unavailable. This revision has left the two-version history.",
  restricted: "This entry is withdrawn or restricted.",
  unconfirmed: "The Gallery could not confirm this revision.",
};
type Citation = { text: string; bibtex: string; url: string };
export default function CitationPage({ entryId, revisionId }: Identity) {
  const [result, setResult] =
    useState<Omit<Result, "entryId" | "revisionId" | "projectText">>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const endpoint = `/api/gallery/${entryId}/revisions/${revisionId}`;

  const read = useCallback(async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setNotice("");
    setBusy(true);
    try {
      const response = await fetch(endpoint, {
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const data: Result = await response.json();
      if (controller.signal.aborted) return;
      if (!matchesGalleryRevision(data, entryId, revisionId)) throw new Error();
      const { status } = data;
      if (status !== "previous" && status !== "current") {
        setResult({ status });
        return;
      }
      setResult({
        status,
        ...(data.rights ? { rights: data.rights } : {}),
        ...(data.citation ? { citation: data.citation } : {}),
      });
      return data;
    } catch {
      if (!controller.signal.aborted) {
        setResult(undefined);
        setNotice("Could not check this revision. Reload to try again.");
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [entryId, revisionId, endpoint]);

  useEffect(() => {
    void read();
    function hide() {
      pending.current?.abort();
      setResult(undefined);
      setNotice("");
    }
    function show(event: PageTransitionEvent) {
      if (event.persisted) void read();
    }
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      pending.current?.abort();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [read]);

  async function download() {
    const data = await read();
    if (data && (data.status === "current" || data.status === "previous")) {
      if (data.projectText)
        downloadBlob(
          new Blob([data.projectText], { type: "application/json" }),
          `${entryId}-${revisionId}.icproj.json`,
        );
      else setNotice("No Project file was returned.");
    }
  }
  async function copy(field: keyof Citation) {
    try {
      await copyText(async () => {
        const value = (await read())?.citation?.[field];
        if (!value) throw new Error();
        return value;
      });
      setNotice("Copied.");
    } catch {
      setNotice("Copy failed. Select the text manually if available.");
    }
  }

  return (
    <main className="gallery-citation">
      <article>
        <a href="/">Analog Canvas / Gallery</a>
        <h1>Cite a circuit</h1>
        <p>
          {result
            ? messages[result.status]
            : busy
              ? "Checking revision…"
              : null}
        </p>
        {result?.status === "pruned" && (
          <pre>
            /g/{entryId}/r/{revisionId}
          </pre>
        )}
        {result?.rights && "revision" in result.rights && (
          <>
            <p>
              CC0 1.0 · {result.rights.scope?.join(", ")}. Credit is voluntary.
            </p>
            {result.rights.separate?.map((item) => (
              <p key={item.scope}>
                {item.scope} · {item.source} · {item.credit} ·{" "}
                {item.terms.join(", ")}
              </p>
            ))}
          </>
        )}
        {result?.citation && (
          <>
            {(["text", "bibtex", "url"] as const).map((field) => (
              <section key={field}>
                <button disabled={busy} onClick={() => void copy(field)}>
                  Copy{" "}
                  {{ text: "plain text", bibtex: "BibTeX", url: "link" }[field]}
                </button>
                <pre>{result.citation?.[field]}</pre>
              </section>
            ))}
          </>
        )}
        <p role="status">{notice}</p>
        {result &&
          (result.status === "previous" || result.status === "current") && (
            <button disabled={busy} onClick={() => void download()}>
              Download Project
            </button>
          )}
        <p>
          This citation identifies a drawing. It does not verify a simulation
          run. Dataset and third-party terms apply separately.
        </p>
        <p>
          The Gallery keeps only the current and previous versions. Save the
          reproduction package separately for long-term access.
        </p>
      </article>
    </main>
  );
}
