import { useEffect } from "react";
import {
  BlockedMessage,
  useAgentStartMessage,
} from "../agent/agent-start-message";
import { SITE_REPOSITORY_URL } from "./site-resource-links";

/**
 * The Gallery Agent popover's task and copy action, loaded the first time the
 * popover opens so the wall's first paint does not carry the message.
 */
export default function GalleryAgentPanel({ open }: { open: boolean }) {
  const start = useAgentStartMessage(
    "Find SKY130 OTAs with a public AC Testbench and link the sources.",
  );
  const { copy, reset } = start;
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);
  return (
    <>
      <textarea
        aria-label="Task for your Agent"
        rows={3}
        value={start.task}
        onChange={(event) => start.edit(event.target.value)}
      />
      <div className="gallery-agent-actions">
        <button type="button" onClick={() => void start.copyMessage()}>
          Copy message
        </button>
        <span role="status">{copy === "copied" ? "Copied" : ""}</span>
        <a
          href={SITE_REPOSITORY_URL + "/blob/main/docs/agent/README.md"}
          target="_blank"
          rel="noreferrer"
        >
          Agent guide
        </a>
      </div>
      {copy === "blocked" ? <BlockedMessage message={start.message} /> : null}
    </>
  );
}
