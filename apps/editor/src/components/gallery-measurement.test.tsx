import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GalleryMeasurement } from "./gallery-measurement";

type Data = ComponentProps<typeof GalleryMeasurement>["data"];

const reading = (
  label: string,
  value: string,
  judgment: "pass" | "failed" = "pass",
) => ({ name: label, label, value, actual: 1, judgment });

function summary(
  card: { label: string; value: string }[] | null,
  readings: ReturnType<typeof reading>[],
) {
  return renderToStaticMarkup(
    <GalleryMeasurement
      data={
        {
          simVerified: true,
          entry: {
            id: "ota",
            ...(card && {
              card: { source: "measured", metrics: [], conditions: ["tt"] },
              cardReadings: card,
            }),
          },
          report: {
            source: "Simulated",
            status: "pass",
            folderId: "folder",
            conditions: ["tt", "VDD 1.8 V"],
            readings,
          },
        } as unknown as Data
      }
    />,
  );
}

const GAIN = reading("Gain", "54.0123 dB");
const UGF = reading("UGF", "72.04 MHz");
const PM = reading("PM", "61.2°");

it("names only the test's readings that the card's own figures leave out", () => {
  const repeated = summary([GAIN, UGF], [GAIN, UGF]);
  expect(repeated).not.toContain("<strong>");
  expect(repeated).toContain("Simulated");
  expect(repeated).toContain("Original test pass");
  // A condition the card already states is not said twice.
  expect(repeated).not.toContain("tt ·");
  expect(repeated).toContain("VDD 1.8 V");

  const more = summary([GAIN, UGF], [GAIN, UGF, PM]);
  expect(more).toContain("61.2°");
  expect(more).not.toContain("54.0 dB");
});

it("keeps a failed reading in sight, and every reading of a card without figures", () => {
  expect(summary([GAIN], [{ ...GAIN, judgment: "failed" }])).toContain(
    "54.0 dB",
  );
  expect(summary(null, [GAIN, UGF])).toMatch(/54\.0 dB.*72\.0 MHz/u);
});
