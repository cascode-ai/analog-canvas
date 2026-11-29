import "../../src/features/plugins/plugins.css";

import { createRoot } from "react-dom/client";

import { PluginCatalog } from "../../src/features/plugins/plugin-catalog";
import { pluginListing } from "../../src/features/plugins/plugin-listing";

/** The plugin page's cards for a plugins index a spec passes in. */
export function mountPluginCatalogHarness(host: HTMLElement, index: unknown) {
  createRoot(host).render(<PluginCatalog listing={pluginListing(index)} />);
}
