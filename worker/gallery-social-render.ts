import { schematicTextAdvanceEm } from "@icm/derived";
import {
  initSync,
  Resvg,
} from "../packages/exporters/vendor/resvg-wasm/resvg.mjs";
import { fonts, wasm } from "./gallery-social-assets";
import { escapeHtml } from "./gallery-documents";
import type { SocialPreview } from "./gallery-store-social";

const titleWidth = (text: string) => schematicTextAdvanceEm(text, "bold");

// Aim for balanced lines, preferring a nearby word boundary. Unbroken
// identifiers and Han text may use the nearest glyph boundary instead.
function titleLines(title: string) {
  const width = titleWidth(title);
  const count = width <= 35 ? 1 : width <= 78 ? 2 : 3;
  const lines: string[] = [];
  let remaining = title;
  while (lines.length + 1 < count) {
    const glyphs = Array.from(remaining);
    const target = titleWidth(remaining) / (count - lines.length);
    let best = Infinity,
      split = 1,
      advance = 0;
    for (const [index, glyph] of glyphs.entries()) {
      advance += titleWidth(glyph);
      const distance = Math.abs(advance - target) + (/\s/u.test(glyph) ? 0 : 4);
      if (distance < best) {
        best = distance;
        split = index + 1;
      }
    }
    lines.push(glyphs.slice(0, split).join("").trim());
    remaining = glyphs.slice(split).join("").trim();
  }
  lines.push(remaining);
  return lines;
}

export function renderSocial({ svg, title, credit }: SocialPreview) {
  if (!svg || !svg.startsWith("<svg ")) return null;
  initSync({ module: wasm });
  const lines = titleLines(title);
  const size = Math.min(
    lines.length === 1 ? 38 : 32,
    1080 / Math.max(...lines.map(titleWidth)),
  );
  const leading = Math.ceil(size * 1.2);
  const top = 552 - (lines.length - 1) * leading;
  const rule = Math.floor(top - size - 12);
  const authorSize = Math.min(
    29,
    820 / schematicTextAdvanceEm(credit, "plain"),
  );
  const drawing = svg.replace(
    "<svg ",
    `<svg x="40" y="24" width="1120" height="${rule - 42}" `,
  );
  const scene = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
<rect width="1200" height="630" fill="white"/>
${drawing}
<path d="M48 ${rule}H1152" stroke="#d8dde2" stroke-width="2"/>
<g font-family="ICM Schematic">
${lines.map((line, i) => `<text x="48" y="${top + i * leading}" font-size="${size}" font-weight="bold" fill="#152231">${escapeHtml(line)}</text>`).join("")}
<text x="48" y="598" font-size="${authorSize}" fill="#394656">${escapeHtml(credit)}</text>
<text x="1152" y="598" font-size="26" font-weight="bold" text-anchor="end" fill="#2261a3">Analog Canvas</text>
</g></svg>`;
  const renderer = new Resvg(
    scene,
    JSON.stringify({
      font: {
        loadSystemFonts: false,
        defaultFontFamily: "ICM Schematic",
        sansSerifFamily: "ICM Schematic",
      },
    }),
    fonts,
  );
  try {
    const image = renderer.render();
    try {
      return image.asPng().slice();
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}
