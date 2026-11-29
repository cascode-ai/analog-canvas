import "../../styles/gallery-entry.css";
import "../../styles/privacy.css";
import "./plugins.css";

import { usePageTitle } from "../../app/use-page-title";
import { GalleryChrome } from "../../components/gallery-chrome";
import { PluginCatalog } from "./plugin-catalog";
import { PLUGINS_REPOSITORY_URL } from "./plugin-listing";
import { sitePlugins } from "./site-plugins";

/**
 * `/plugins`: the plugins the committed index copy lists, the same page on
 * both sites, readable signed out.
 */
export function PluginsPage() {
  usePageTitle("Plugins");
  return (
    <main className="review-shell" data-testid="plugins-page">
      <GalleryChrome subtitle="Plugins" />
      <article className="page-body privacy-document plugins-page">
        <h1>Plugins</h1>
        <p className="privacy-updated">
          Plugins connect Analog Canvas to other tools. Each runs outside
          Canvas, uses only its published interfaces and released MCP, and is
          listed from the{" "}
          <a href={PLUGINS_REPOSITORY_URL}>plugins repository</a>. A listing is
          not an endorsement.
        </p>
        <p>
          To add, register, adopt or request a plugin, read{" "}
          <a href={sitePlugins.contributing}>CONTRIBUTING</a>. Report a problem
          with a plugin where its source lives.
        </p>
        <PluginCatalog listing={sitePlugins} />
      </article>
    </main>
  );
}
