import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { GalleryPublishedNotice } from "./gallery-published-notice";

const shown = (hidden?: "recycled" | "rejected") =>
  renderToStaticMarkup(
    <GalleryPublishedNotice
      notice={{
        id: "ota",
        name: "OTA",
        updated: true,
        ...(hidden && { hidden }),
      }}
      onDismiss={() => {}}
    />,
  );

it("leads to the circuit on the wall, or to where a hidden one comes back (#3171)", () => {
  expect(shown()).toContain("Updated “OTA” in the Gallery. Find it");
  expect(shown()).toContain('href="/?entry=ota"');
  for (const [hidden, until] of [
    ["recycled", "until it is restored"],
    ["rejected", "until the Owner restores it"],
  ] as const) {
    expect(shown(hidden)).toContain(until);
    expect(shown(hidden)).toContain('href="/mine"');
    expect(shown(hidden)).not.toContain("View in Gallery");
  }
});
