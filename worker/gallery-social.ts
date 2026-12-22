import { galleryEntryIdOfPath } from "../apps/editor/src/page-routes";
import { CANVAS_HOST } from "./arena-paths";
import { escapeHtml } from "./gallery-documents";
import { gallerySourceOfEntryId } from "./gallery-sources";
import { withGalleryStore } from "./gallery-datasets";
import { callGallery } from "./gallery-requests";
import type { GalleryEnv } from "./gallery-store";
import type { SocialPreview } from "./gallery-store-social";

import { BoundedLruCache } from "../packages/math-typesetting/src/bounded-lru";
const publicHosts = new Set([
  CANVAS_HOST,
  "analog-canvas-origin.tokenzhang.com",
]);

async function read(env: GalleryEnv, id: string, image = false) {
  const source = gallerySourceOfEntryId(id);
  const result = await callGallery<SocialPreview>(
    source ? withGalleryStore(env, source) : env,
    "social-preview",
    { id, image },
  );
  return result.status === 200 ? result.payload : null;
}
function head(url: string, { title, credit, version }: SocialPreview) {
  const name = escapeHtml(title),
    author = escapeHtml(credit);
  const image = url + "/social-" + version + ".png";
  const alt = `Schematic of ${name} by ${author}`;
  return `<title>${name} — Analog Canvas</title>
<link rel="canonical" href="${url}">
<meta name="author" content="${author}">
<meta name="description" content="Circuit by ${author}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Analog Canvas">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${name}">
<meta property="og:description" content="Circuit by ${author}">
<meta name="twitter:title" content="${name}">
<meta name="twitter:description" content="Circuit by ${author}">
${
  version
    ? `<meta property="og:image" content="${image}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${image}">
<meta name="twitter:image:alt" content="${alt}">`
    : ""
}`;
}

export async function socialHead(request: Request, env: GalleryEnv) {
  const url = new URL(request.url);
  const id = galleryEntryIdOfPath(url.pathname);
  if (!id || request.method !== "GET" || !publicHosts.has(url.host))
    return null;
  // A slow Gallery must not hold up editor startup indefinitely.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 800);
  });
  const preview = await Promise.race([read(env, id), deadline]).finally(() =>
    clearTimeout(timer),
  );
  return preview ? head("https://" + url.host + "/g/" + id, preview) : null;
}

const images = new BoundedLruCache<string, Uint8Array<ArrayBuffer>>({
  maxEntries: 64,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: (_, bytes) => bytes.byteLength,
});

/**
 * A circuit's picture by its version, or `/g/<id>/social.png`, which leads
 * to the version now public: a page that shares a circuit asks for that one
 * and never works out a version of its own (#3173).
 */
export async function socialImage(request: Request, env: GalleryEnv) {
  const url = new URL(request.url);
  const match =
    /^\/g\/([A-Za-z0-9_-]{1,64})\/social(?:-([a-f0-9]{64}))?\.png$/u.exec(
      url.pathname,
    );
  if (!match) return null;
  const missing = () =>
    new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  if (!["GET", "HEAD"].includes(request.method) || !publicHosts.has(url.host))
    return missing();
  const id = match[1]!,
    version = match[2];
  const preview = await read(env, id);
  if (!preview?.version) return missing();
  if (!version)
    return new Response(null, {
      status: 302,
      headers: {
        location: `/g/${id}/social-${preview.version}.png`,
        "cache-control": "no-store",
      },
    });
  if (preview.version !== version) return missing();
  const headers = {
    "content-type": "image/png",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (request.method === "HEAD") return new Response(null, { headers });
  const key = id + ":" + version;
  let bytes = images.get(key);
  if (!bytes) {
    const full = await read(env, id, true);
    if (!full || full.version !== version) return missing();
    const { renderSocial } = await import("./gallery-social-render");
    const png = images.get(key) ?? renderSocial(full);
    if (!png) return missing();
    images.set(key, png);
    bytes = png;
  }
  return new Response(bytes, { headers });
}
