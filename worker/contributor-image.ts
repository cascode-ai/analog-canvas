import { escapeHtml } from "./gallery-documents";
import { contributorNames } from "./gallery-portfolio";
import type { GalleryEnv } from "./gallery-store";

const palette = ["#11665e", "#43589e", "#93455d", "#86531e"];

function portrait(raw: string, index: number) {
  const name =
    raw.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\uFFFE\uFFFF]/gu, "").trim() ||
    "Contributor";
  const chars = Array.from(name);
  const limit = /^[ -~]+$/u.test(name) ? 13 : 7;
  const short =
    chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : name;
  return `<svg x="${(index % 3) * 220}" y="${Math.floor(index / 3) * 52}" width="220" height="52" overflow="hidden">
    <title>${escapeHtml(name)}</title>
    <rect x="3" y="3" width="214" height="46" rx="10" fill="#edf3f6"/>
    <circle cx="27" cy="26" r="17" fill="${palette[index % palette.length]}"/>
    <text x="27" y="32" fill="white" text-anchor="middle" font-weight="bold">${escapeHtml(chars[0])}</text>
    <text x="52" y="32" font-family="Consolas, Menlo, monospace" fill="#172d42">${escapeHtml(short)}</text>
  </svg>`;
}

export async function contributorImage(env: GalleryEnv, method: string) {
  const names = await contributorNames(env).catch(() => null);
  const width = names?.length ? Math.min(3, names.length) * 220 : 320;
  const height = Math.ceil((names?.length || 1) / 3) * 52;
  const cells = names?.length
    ? names.map(portrait).join("")
    : `<rect width="100%" height="100%" fill="#edf3f6"/><text x="16" y="32" fill="#172d42">${names ? "View Gallery contributors" : "Directory unavailable"}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="sans-serif" font-size="18" role="img" aria-label="Circuit &amp; Community Contributors">${cells}</svg>`;
  return new Response(method === "HEAD" ? null : svg, {
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
}
