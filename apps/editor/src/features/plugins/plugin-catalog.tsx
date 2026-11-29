import {
  PLUGIN_KINDS,
  type PluginEntry,
  type PluginInstall,
  type PluginKind,
  type PluginListing,
  type PluginPairing,
} from "./plugin-listing";

const KIND_TITLES: Readonly<Record<PluginKind, string>> = {
  eda: "EDA tools",
  agent: "Agent Skills and MCP servers",
  tool: "Command-line tools",
};

/** A web address as written, without its scheme. */
const shown = (url: string) => url.replace(/^https:\/\//u, "");

/** The step, with the interface version the plugin uses. */
function pairing({ interface: key, version, step }: PluginPairing): string {
  return step === key ? `${key} ${version}` : `${step} (${key} ${version})`;
}

function Install({ install }: { install: PluginInstall }) {
  switch (install.type) {
    case "command":
      return <code>{install.command}</code>;
    case "link":
      return <a href={install.url}>{shown(install.url)}</a>;
    case "readme":
      return (
        <>
          No release yet: see Install in its <a href={install.url}>README</a>
        </>
      );
    case "release":
      return (
        <>
          <a href={install.download}>
            {install.download.slice(install.download.lastIndexOf("/") + 1)}
          </a>{" "}
          · <a href={install.sums}>SHA256SUMS.txt</a>
          {install.sha256 ? (
            <span className="plugin-digest">
              SHA-256 <code>{install.sha256}</code>
            </span>
          ) : null}
        </>
      );
  }
}

function PluginCard({ plugin }: { plugin: PluginEntry }) {
  return (
    <article
      className="plugin-card"
      aria-label={plugin.name}
      data-testid="plugin-card"
    >
      <header>
        <h3>{plugin.name}</h3>
        <span className="plugin-status" data-status={plugin.status}>
          {plugin.status === "active" ? "Active" : "Needs a maintainer"}
        </span>
      </header>
      <p>{plugin.description}</p>
      <dl>
        <dt>Runs in</dt>
        <dd>{plugin.runsIn}</dd>
        <dt>Install</dt>
        <dd>
          <Install install={plugin.install} />
        </dd>
        <dt>Pairs with</dt>
        <dd>{plugin.pairsWith.map(pairing).join(" · ") || "—"}</dd>
        <dt>Maintainers</dt>
        <dd>{plugin.maintainers.join(", ") || "Not listed"}</dd>
        <dt>Source</dt>
        <dd>
          <a href={plugin.source}>{shown(plugin.source)}</a>
        </dd>
      </dl>
    </article>
  );
}

/**
 * The plugin cards, grouped by kind. Every field is text: React writes an
 * author's markup as characters, and links come only from the `https:`
 * addresses the listing checked.
 */
export function PluginCatalog({ listing }: { listing: PluginListing }) {
  if (!listing.plugins.length)
    return <p className="plugin-empty">No plugins are listed yet.</p>;
  return PLUGIN_KINDS.map((kind) => {
    const plugins = listing.plugins.filter((plugin) => plugin.kind === kind);
    return plugins.length ? (
      <section
        key={kind}
        className="plugin-group"
        aria-label={KIND_TITLES[kind]}
      >
        <h2>{KIND_TITLES[kind]}</h2>
        <div className="plugin-cards">
          {plugins.map((plugin) => (
            <PluginCard key={plugin.id} plugin={plugin} />
          ))}
        </div>
      </section>
    ) : null;
  });
}
