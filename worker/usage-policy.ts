import { rightsOf } from "./open-circuit";
import { gallerySourceOfEntryId } from "./gallery-sources";
import {
  GALLERY_DOWNLOAD_SCRIPT,
  SITE_USAGE_CONTACT,
  SITE_USAGE_NOTE,
} from "../apps/editor/src/usage-policy-note";

export function robotsTxt(): string {
  return [
    "# Analog Canvas usage policy",
    `# ${SITE_USAGE_NOTE}`,
    `# Download eligible circuits: ${GALLERY_DOWNLOAD_SCRIPT}`,
    "# Public Gallery reads have no request-rate cap or daily download quota.",
    `# Questions: ${SITE_USAGE_CONTACT}`,
    "",
    "User-agent: Twitterbot",
    "User-agent: Discordbot",
    "Allow: /g/",
    "Disallow: /g/*/",
    "Allow: /g/*/social-*.png$",
    "",
    "User-agent: *",
    "Content-Signal: search=yes",
    "Disallow: /g/",
    "",
  ].join("\n");
}

export function llmsUsagePolicy(): string {
  return [
    "## Usage policy",
    "",
    `- ${SITE_USAGE_NOTE}`,
    `- Download eligible circuits with ${GALLERY_DOWNLOAD_SCRIPT}, or read the API: GET /api/gallery?limit=60&cursor=… lists circuits, GET /api/gallery/{id} returns one with its Project.`,
    "- Public Gallery reads have no request-rate cap or daily download quota.",
    `- Questions: ${SITE_USAGE_CONTACT}.`,
    "",
  ].join("\n");
}

export function galleryRights(id: string, value?: string | null) {
  const source = gallerySourceOfEntryId(id);
  return source
    ? {
        mode: "dataset",
        license: source.license,
        credit: source.byline,
        source: source.homepage,
        dataset: source.key,
      }
    : rightsOf(value);
}
