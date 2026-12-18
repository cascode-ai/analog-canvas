import { AgentMark } from "./product-navigation";
import { SITE_PLUGINS_PATH, SITE_REPOSITORY_URL } from "./site-resource-links";
import { useId, useState } from "react";
export function GalleryGuides({ editorHref }: { editorHref: string }) {
  const share = useId();
  const agent = useId();
  const example =
    "Find SKY130 OTAs with a public AC Testbench and link the sources.";
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(example);
      setStatus("Copied");
    } catch {
      setStatus("Select the example above to copy it manually.");
    }
  }
  return (
    <>
      <button
        type="button"
        className="gallery-agent"
        popoverTarget={agent}
        aria-label="Agent"
        title="Explore with an Agent"
      >
        <AgentMark />
        <span className="gallery-agent-label">Agent</span>
      </button>
      <div
        className="product-panel"
        popover="auto"
        id={agent}
        role="group"
        aria-label="Explore with an Agent"
        onToggle={() => setStatus("")}
      >
        <strong>Search the public Gallery</strong>
        <p>{example}</p>
        <button type="button" onClick={() => void copy()}>
          Copy example
        </button>{" "}
        <span role="status">{status}</span>
        <p>
          Choose Agent in the Editor to connect. Paste the example in your own
          Agent chat.
        </p>
        <a href={editorHref}>Set up Agent in Editor</a>
        <a
          href={SITE_REPOSITORY_URL + "/blob/main/docs/agent/README.md"}
          target="_blank"
          rel="noreferrer"
        >
          Agent guide
        </a>
        <a href={SITE_PLUGINS_PATH}>Plugins</a>
      </div>
      <button type="button" className="gallery-share" popoverTarget={share}>
        Share to Gallery
      </button>
      <div
        popover="auto"
        className="product-panel"
        id={share}
        role="group"
        aria-label="Share and contribute"
      >
        <strong>Share and contribute</strong>
        <p>
          Publishing credits your public profile name. Sign in and confirm in
          the Editor to make a circuit public.
        </p>
        <a href={editorHref}>Open Editor to share a circuit</a>
        <a href="/?view=shelf">My shelf · Find a saved project</a>
        <a href="/review">Review · Help improve a circuit</a>
      </div>
    </>
  );
}
