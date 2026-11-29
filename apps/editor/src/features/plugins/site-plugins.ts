import index from "../../../../../config/plugins-index.json";
import { pluginListing } from "./plugin-listing";

/**
 * What the site's plugin page lists: the committed index copy, read when the
 * site is built, so a deploy shows exactly the copy it was built from.
 */
export const sitePlugins = pluginListing(index);
