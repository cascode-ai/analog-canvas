import { useEffect, useRef, useState } from "react";
import {
  discordInviteUrl,
  DiscordMark,
} from "../../components/product-navigation";
import {
  SITE_BOARDS_PATH,
  SITE_PLUGINS_PATH,
  SITE_REPOSITORY_URL,
} from "../../components/site-resource-links";
import { Icon } from "./icon";
import { Projects, Comparison, loadStudy } from "./references";
import baseline from "./projects/5t-1pf.icproj.json?url";
import {
  BlockedMessage,
  useAgentStartMessage,
} from "../../agent/agent-start-message";

const repo = SITE_REPOSITORY_URL + "/blob/main/";
const titles = {
  files: "Reference designs",
  agent: "Set up your local Agent",
  runs: "AC comparison",
  share: "Share an Open Circuit",
  resources: "Tour resources",
  ask: "Ask the community",
};
export type Panel = keyof typeof titles;
type Open = (panel: Panel) => void;
export function Discord({ join = false }: { join?: boolean }) {
  const invite = discordInviteUrl();
  return invite ? (
    <a
      href={invite}
      target="_blank"
      rel="noreferrer"
      className={join ? "link" : undefined}
    >
      <DiscordMark />
      {join ? "Join Discord ↗" : "Discord"}
    </a>
  ) : null;
}
const tools = [
  ["book", "Reference designs", "Download the 5T or Miller OTA.", "files"],
  ["spark", "Local Agent setup", "Connect, edit and simulate.", "agent"],
  ["plot", "AC comparison", "Compare the saved AC sweeps.", "runs"],
  ["share", "Sharing guide", "Publish a circuit others can build on.", "share"],
  ["message", "Ask the community", "Bring a circuit question.", "ask"],
] as const;

export function Resources({
  open,
  detailed = false,
}: {
  open: Open;
  detailed?: boolean;
}) {
  return (
    <>
      {detailed && (
        <a className="file" href="/editor">
          <Icon name="edit" />
          <span>
            Draw or import<small>Start a circuit in the editor.</small>
          </span>
          <Icon name="arrow" />
        </a>
      )}
      {tools.map(([icon, name, text, key]) => (
        <button key={key} className="file" onClick={() => open(key)}>
          <Icon name={icon} />
          <span>
            {name}
            {detailed && <small>{text}</small>}
          </span>
          <Icon name="arrow" />
        </button>
      ))}
      {!detailed && (
        <>
          <div className="meta-links">
            {[
              ["Docs", repo + "docs/user/getting-started.md"],
              ["Devices", "/devices"],
              ["Plugins", SITE_PLUGINS_PATH],
              ["Boards", SITE_BOARDS_PATH],
            ].map(([text, url]) => (
              <a
                key={text}
                className="link"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                {text} ↗
              </a>
            ))}
          </div>
          <p className="note">
            Editor captures · Local Agent replay · Sample Gallery
          </p>
        </>
      )}
    </>
  );
}
/**
 * The tour's Agent task names the 5T OTA download and a file name import_file
 * accepts: the asset's own name carries a hash after `.icproj`.
 */
const agentTask = (project: string) =>
  `Download the SKY130 5T OTA project from ${project}, save it as 5t-1pf.icproj.json and open it with import_file. Check its saved AC test and run it at CL = 1 pF. In a separate copy change only CL to 2 pF, save and rerun. Plot both AC gain curves in one SVG. Compare gain at 1 kHz and the first falling 0 dB crossing. Keep the original Specs and show both run IDs. Do not publish.`;
function AgentDraft() {
  const start = useAgentStartMessage(
    agentTask(new URL(baseline, window.location.href).href),
  );
  return (
    <>
      <p>
        Paste this message into Claude Code, Codex or another Agent that runs
        tools. It opens the editor with the 5T OTA and asks you to approve once.
      </p>
      <textarea
        aria-label="Editable draft"
        value={start.task}
        onChange={(event) => start.edit(event.target.value)}
      />
      <div className="launch">
        <button className="btn" onClick={() => void start.copyMessage()}>
          <Icon name="copy" />
          Copy message
        </button>
        <a
          className="link"
          target="_blank"
          rel="noreferrer"
          href={repo + "docs/agent/README.md"}
        >
          Agent guide ↗
        </a>
      </div>
      {start.copy === "blocked" && <BlockedMessage message={start.message} />}
      <p className="note" role="status">
        {start.copy === "copied" ? "Copied. Review it before sending." : ""}
      </p>
    </>
  );
}
const question = `At SKY130 TT, 27 °C and 1.8 V, my 5T OTA crosses 0 dB at ${loadStudy.baselineMHz} MHz with 1 pF and ${loadStudy.loadedMHz} MHz with 2 pF. What would you check next to explain the difference?`;
function AskDraft() {
  const input = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(input.current!.value);
      setFeedback("Copied. Review it before sending.");
    } catch {
      input.current?.select();
      setFeedback("Use Ctrl+C or ⌘C to copy the selected text.");
    }
  }
  return (
    <>
      <p>
        Edit your question and remove private details before sharing on Discord.
      </p>
      <textarea
        ref={input}
        aria-label="Editable draft"
        defaultValue={question}
        onChange={() => setFeedback("")}
      />
      <div className="launch">
        <button className="btn" onClick={() => void copy()}>
          <Icon name="copy" />
          Copy question
        </button>
        <Discord join />
      </div>
      <p className="note">Nothing is sent automatically.</p>
      <p className="note" role="status">
        {feedback}
      </p>
    </>
  );
}
export function Dialog({
  panel,
  open,
  close,
}: {
  panel: Panel;
  open: Open;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.scrollTop = 0;
    node.querySelector("button")?.focus({ preventScroll: true });
  }, [panel]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="tour-title"
      onClose={close}
      onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        if (
          event.target === event.currentTarget &&
          (event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom)
        )
          event.currentTarget.close();
      }}
    >
      <button
        className="icon close"
        aria-label="Close"
        onClick={() => dialog.current?.close()}
      >
        <Icon name="close" />
      </button>
      <h2 id="tour-title">{titles[panel]}</h2>
      {panel === "files" && <Projects />}
      {panel === "runs" && <Comparison projects={() => open("files")} />}
      {panel === "resources" && <Resources open={open} />}
      {panel === "agent" && <AgentDraft />}
      {panel === "ask" && <AskDraft />}
      {panel === "share" && (
        <>
          <p>
            <b>Publish your work.</b> Sign in and select <b>Share to Gallery</b>
            . Check the AI label and confirm you can release your work under
            CC0.
          </p>
          <p>
            <b>Help others reproduce it.</b> Share Testbench includes saved
            inputs and Specs. Raw waveforms stay local.
          </p>
          <p>
            <b>Join the discussion.</b> Like a circuit, leave a comment or open
            an issue. Branch a design to try your own ideas.
          </p>
          <p className="note">
            The tour uses sample Gallery entries. Nothing is posted.
          </p>
          <div className="launch">
            <a className="btn" href="/">
              Explore Gallery ↗
            </a>
            <a
              className="link"
              target="_blank"
              rel="noreferrer"
              href={repo + "docs/specs/community-gallery.md"}
            >
              Read the terms ↗
            </a>
          </div>
        </>
      )}
    </dialog>
  );
}
