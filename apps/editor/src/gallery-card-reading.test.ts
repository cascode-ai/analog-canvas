import { describe, expect, it } from "vitest";

import { galleryCardReadingValue } from "./gallery-card-reading";

describe("a card's simulated reading", () => {
  it("shows three significant figures", () => {
    expect(galleryCardReadingValue("1.16857 V")).toBe("1.17 V");
    expect(galleryCardReadingValue("11.9664 MHz")).toBe("12.0 MHz");
    expect(galleryCardReadingValue("87.4149°")).toBe("87.4°");
    expect(galleryCardReadingValue("1.49818 mA")).toBe("1.50 mA");
    expect(galleryCardReadingValue("-12.3456 dB")).toBe("-12.3 dB");
    expect(galleryCardReadingValue("0.0000324567 A")).toBe("0.0000325 A");
    expect(galleryCardReadingValue("3.24567e-7 A")).toBe("3.25e-7 A");
    expect(galleryCardReadingValue("0.123456")).toBe("0.123");
  });

  it("keeps whole digits and never adds any", () => {
    expect(galleryCardReadingValue("120.398 kHz")).toBe("120 kHz");
    expect(galleryCardReadingValue("1234.5 V/V")).toBe("1235 V/V");
    expect(galleryCardReadingValue("60 dB")).toBe("60 dB");
    expect(galleryCardReadingValue("1.2 V")).toBe("1.2 V");
    expect(galleryCardReadingValue("0.000100 A")).toBe("0.000100 A");
    expect(galleryCardReadingValue("-0.5 V")).toBe("-0.5 V");
  });

  it("leaves a reading that does not start with a number as written", () => {
    expect(galleryCardReadingValue("≥ 60.12345 dB")).toBe("≥ 60.12345 dB");
    expect(galleryCardReadingValue("12.3456abc")).toBe("12.3456abc");
    expect(galleryCardReadingValue("")).toBe("");
  });
});
