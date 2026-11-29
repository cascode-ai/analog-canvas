import { SITE_PLUGINS_PATH } from "../../components/site-resource-links";
import type { NativeExternalTarget } from "../../hosts/native-external-links";

/**
 * The plugin page, in a new tab, from File › Import and File › Export: where
 * converters for other tools are listed. The desktop app opens the site's
 * page in the system browser, through its fixed list of links; left out
 * where the build links nowhere outside itself.
 */
export function PluginsLink({
  externalLinksEnabled = true,
  onOpenExternalLink,
}: {
  externalLinksEnabled?: boolean | undefined;
  onOpenExternalLink?: ((target: NativeExternalTarget) => void) | undefined;
}) {
  if (!externalLinksEnabled && !onOpenExternalLink) return null;
  return (
    <a
      className="plugins-link"
      href={SITE_PLUGINS_PATH}
      data-native-external-link={onOpenExternalLink ? "plugins" : undefined}
      onClick={
        onOpenExternalLink
          ? (event) => {
              event.preventDefault();
              onOpenExternalLink("plugins");
            }
          : undefined
      }
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Plugins for other tools (opens in a new tab)"
    >
      Plugins for other tools
    </a>
  );
}
