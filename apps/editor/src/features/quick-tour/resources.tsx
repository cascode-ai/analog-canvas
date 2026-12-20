import { useEffect, useRef } from "react";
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
import { Projects } from "./references";
import {
  BlockedMessage,
  useAgentStartMessage,
} from "../../agent/agent-start-message";

const repo = SITE_REPOSITORY_URL + "/blob/main/";
const titles = {
  files: "Reference designs",
  agent: "Set up your local Agent",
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
  ["book", "Reference designs", "Open the 5T or Miller OTA.", "files"],
  ["spark", "Local Agent setup", "Connect, edit and simulate.", "agent"],
  ["share", "Sharing guide", "Publish a circuit others can build on.", "share"],
  ["message", "Ask the community", "Learn and build analog together.", "ask"],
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
function AgentDraft() {
  const start = useAgentStartMessage();
  return (
    <>
      <p>
        Paste this into Claude Code, Codex or another Agent that runs tools. It
        connects to Canvas; you approve once in the browser.
      </p>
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
        {start.copy === "copied" ? "Copied" : ""}
      </p>
    </>
  );
}
function Community() {
  return (
    <>
      <p>
        Analog design is learned in conversation. Bring a circuit you are stuck
        on, review someone else’s, and help decide what Analog Canvas does next.
      </p>
      <div className="launch">
        <Discord join />
      </div>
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
      {panel === "resources" && <Resources open={open} />}
      {panel === "agent" && <AgentDraft />}
      {panel === "ask" && <Community />}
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
