import { describe, expect, it } from "vitest";

import { dateLabel, dateTimeLabel, timeLabel } from "./date-label";

/** Local times, so the labels hold in any time zone the suite runs in. */
const at = (year: number, month: number, day: number, hour = 9, minute = 5) =>
  new Date(year, month - 1, day, hour, minute).toISOString();
const now = new Date(2026, 11, 5, 12);

describe("the site's dates (#2758)", () => {
  it("abbreviate the month in English and leave this year's year out", () => {
    expect(dateLabel(at(2026, 11, 11), now)).toBe("Nov 11");
    expect(dateLabel(at(2026, 9, 3), now)).toBe("Sep 3");
    expect(dateLabel(at(2025, 11, 11), now)).toBe("Nov 11, 2025");
  });

  it("add the minute on a 24-hour clock", () => {
    expect(dateTimeLabel(at(2026, 11, 11, 14, 32), now)).toBe("Nov 11, 14:32");
    expect(dateTimeLabel(at(2026, 5, 1, 0, 7), now)).toBe("May 1, 00:07");
    expect(dateTimeLabel(at(2025, 11, 11, 14, 32), now)).toBe(
      "Nov 11, 2025, 14:32",
    );
  });

  it("read epoch milliseconds too, and the minute alone where the day goes without saying", () => {
    expect(dateLabel(Date.parse(at(2026, 11, 11)), now)).toBe("Nov 11");
    expect(timeLabel(at(2026, 11, 11, 14, 32))).toBe("14:32");
    expect(timeLabel(at(2026, 11, 11, 0, 7))).toBe("00:07");
  });

  it("keep what they cannot read as it came", () => {
    expect(dateLabel("someday", now)).toBe("someday");
    expect(dateTimeLabel("", now)).toBe("");
    expect(timeLabel("soon")).toBe("soon");
  });
});
