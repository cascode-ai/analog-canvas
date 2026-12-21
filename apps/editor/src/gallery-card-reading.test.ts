import { describe, expect, it } from "vitest";

import {
  galleryCardReading,
  galleryCardReadingValue,
} from "./gallery-card-reading";

describe("a card's simulated reading", () => {
  it("shows three significant figures", () => {
    expect(galleryCardReadingValue("1.16857 V")).toBe("1.17 V");
    expect(galleryCardReadingValue("11.9664 MHz")).toBe("12.0 MHz");
    expect(galleryCardReadingValue("87.4149°")).toBe("87.4°");
    expect(galleryCardReadingValue("1.49818 mA")).toBe("1.50 mA");
    expect(galleryCardReadingValue("-12.3456 dB")).toBe("-12.3 dB");
    expect(galleryCardReadingValue("3.24567e-7 dB")).toBe("3.25e-7 dB");
    expect(galleryCardReadingValue("0.123456")).toBe("0.123");
  });

  it("gives a unit an SI prefix scales its prefix, as on Production's cards", () => {
    expect(galleryCardReadingValue("0.0000158771 A")).toBe("15.9 µA");
    expect(galleryCardReadingValue("3.69964e-13 F")).toBe("370 fF");
    expect(galleryCardReadingValue("1.99298e-9 s")).toBe("1.99 ns");
    expect(galleryCardReadingValue("0.00180283 V/C")).toBe("1.80 mV/C");
    expect(galleryCardReadingValue("-0.408469 V")).toBe("-408 mV");
    expect(galleryCardReadingValue("5.69231e-13 V")).toBe("569 fV");
    expect(galleryCardReadingValue("1234.5 V")).toBe("1.23 kV");
    expect(galleryCardReadingValue("2.2 Ohm")).toBe("2.2 Ω");
    // Rounding up reaches the next prefix.
    expect(galleryCardReadingValue("0.0009996 A")).toBe("1.00 mA");
  });

  it("reads a solver's residue under a femto as 0", () => {
    expect(galleryCardReadingValue("2.22045e-16 V")).toBe("0 V");
    expect(galleryCardReadingValue("9.9e-17 A")).toBe("0 A");
    expect(galleryCardReadingValue("1e-15 F")).toBe("1 fF");
  });

  it("keeps whole digits and never adds any", () => {
    expect(galleryCardReadingValue("120.398 kHz")).toBe("120 kHz");
    expect(galleryCardReadingValue("1234.5 V/V")).toBe("1235 V/V");
    expect(galleryCardReadingValue("60 dB")).toBe("60 dB");
    expect(galleryCardReadingValue("1.8 V")).toBe("1.8 V");
    expect(galleryCardReadingValue("1e-8 s")).toBe("10 ns");
    expect(galleryCardReadingValue("0.000005 A")).toBe("5 µA");
    expect(galleryCardReadingValue("0 V")).toBe("0 V");
  });

  it("leaves out the unit 1 a ratio carries", () => {
    expect(galleryCardReadingValue("8.38099 1")).toBe("8.38");
    expect(galleryCardReadingValue("1.18103 1")).toBe("1.18");
  });

  it("leaves a reading that does not start with a number as written", () => {
    expect(galleryCardReadingValue("≥ 60.12345 dB")).toBe("≥ 60.12345 dB");
    expect(galleryCardReadingValue("12.3456abc")).toBe("12.3456abc");
    expect(galleryCardReadingValue("")).toBe("");
  });
});

describe("a card's reading in words", () => {
  const shown = (label: string, value: string) => {
    const reading = galleryCardReading({ label, value });
    return `${reading.label} ${galleryCardReadingValue(reading.value)}`;
  };

  it("takes the unit a measurement's name ends in", () => {
    expect(shown("bw hz", "86711400")).toBe("BW 86.7 MHz");
    expect(shown("gain midband db @ 1 MHz", "49.8546")).toBe(
      "gain midband @ 1 MHz 49.9 dB",
    );
    expect(shown("Vout nom v @ 2.0 V", "1.20")).toBe("Vout nom @ 2.0 V 1.20 V");
    expect(shown("line reg mv @ 2.0 V", "0.091")).toBe(
      "line reg @ 2.0 V 0.091 mV",
    );
    expect(shown("pm deg", "61.2")).toBe("PM 61.2°");
  });

  it("writes a unit once", () => {
    expect(shown("conv gain db @ 150 ns", "≥ -6 dB")).toBe(
      "conv gain @ 150 ns ≥ -6 dB",
    );
    expect(shown("gm ua v @ 0 V", "≥ 100 uA/V")).toBe("gm @ 0 V ≥ 100 uA/V");
    expect(shown("slope vv @ 0 V", "[0.8, 1.15] V/V")).toBe(
      "slope @ 0 V [0.8, 1.15] V/V",
    );
    expect(shown("tempco ppm c @ 25 °C", "≤ 100 ppm/C")).toBe(
      "tempco @ 25 °C ≤ 100 ppm/C",
    );
  });

  it("gives a whole sweep's result no single frequency", () => {
    expect(shown("UGBW @ 10 Hz", "10.2813 MHz")).toBe("UGBW 10.3 MHz");
    expect(shown("PM @ 10 Hz", "77.2543°")).toBe("PM 77.3°");
    expect(shown("Upper -3 dB bandwidth @ 1 kHz", "≥ 100 kHz")).toBe(
      "Upper -3 dB bandwidth ≥ 100 kHz",
    );
    // A gain does have one, and a sweep of something else says which point.
    expect(shown("Gain @ 10 Hz", "97.4135 dB")).toBe("Gain @ 10 Hz 97.4 dB");
    expect(shown("UGBW @ 0.9 V", "10 MHz")).toBe("UGBW @ 0.9 V 10 MHz");
  });

  it("leaves a label written for people as it is", () => {
    for (const [label, value] of [
      ["Bandgap voltage VBG @ 25 °C", "1.2 V"],
      ["Supply", "1.8 V"],
      ["Output Z", "4"],
      ["Midscale code 16 output voltage", "0.9 V"],
    ] as const)
      expect(galleryCardReading({ label, value })).toEqual({ label, value });
  });
});
