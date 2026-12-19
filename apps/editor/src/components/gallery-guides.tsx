import { AgentMark } from "./product-navigation";
import { lazy, Suspense, useId, useState } from "react";

// The task and copy action load as the popover first opens, never with the
// wall; a chunk lost to a redeploy says so in the popover.
const GalleryAgentPanel = lazy(() =>
  import("./gallery-agent-panel").catch(() => ({
    default: () => (
      <p role="alert">This panel could not load. Refresh the page.</p>
    ),
  })),
);
export function GalleryGuides({ editorHref }: { editorHref: string }) {
  const share = useId();
  const agent = useId();
  // Null until the Agent popover first opens.
  const [agentOpen, setAgentOpen] = useState<boolean | null>(null);
  return (
    <>
      <button
        type="button"
        className="gallery-agent"
        popoverTarget={agent}
        aria-label="Agent"
        title="Use an Agent"
      >
        <AgentMark />
        <span className="gallery-agent-label">Agent</span>
      </button>
      <div
        className="product-panel gallery-agent-panel"
        popover="auto"
        id={agent}
        role="group"
        aria-label="Use an Agent"
        onToggle={(event) =>
          setAgentOpen(event.currentTarget.matches(":popover-open"))
        }
      >
        <strong>Use an Agent</strong>
        <p>
          Paste this message into Claude Code, Codex or another Agent that runs
          tools. It opens the Editor and asks you to approve once.
        </p>
        {agentOpen === null ? null : (
          <Suspense fallback={null}>
            <GalleryAgentPanel open={agentOpen} />
          </Suspense>
        )}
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
