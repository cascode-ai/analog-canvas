import { useCallback, useEffect, useRef, useState } from "react";
import { renderAgentStartMessage } from "./start-guidance.generated";

/**
 * The Claim-free start message the Gallery and the quick tour hand over: the
 * Agent opens its own Canvas task with open_canvas, and the person approves
 * that tab in the browser. Only the Editor's Agent panel issues Claims.
 */
export function useAgentStartMessage(initialTask: string) {
  const [task, setTask] = useState(initialTask);
  // "blocked": the browser refused the clipboard; show BlockedMessage.
  const [copy, setCopy] = useState<"idle" | "copied" | "blocked">("idle");
  const message = renderAgentStartMessage(window.location.origin, task.trim());
  const edit = useCallback((next: string) => {
    setTask(next);
    setCopy("idle");
  }, []);
  const reset = useCallback(() => setCopy("idle"), []);
  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message);
      setCopy("copied");
    } catch {
      setCopy("blocked");
    }
  }
  return { task, message, copy, edit, reset, copyMessage };
}

/** The whole message, selected for a copy by hand after the browser refused. */
export function BlockedMessage({ message }: { message: string }) {
  const text = useRef<HTMLTextAreaElement>(null);
  useEffect(() => text.current?.select(), []);
  return (
    <>
      <textarea
        ref={text}
        aria-label="Agent message"
        readOnly
        rows={6}
        value={message}
      />
      <p role="alert">
        Copy was blocked. The message is selected; press Ctrl+C or ⌘C.
      </p>
    </>
  );
}
