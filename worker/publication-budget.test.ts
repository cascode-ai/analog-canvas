import { expect, it } from "vitest";
import { publicationBudget } from "./publication-budget";

it("moves one row on a host that is always busy, and none behind a queue", () => {
  expect(publicationBudget(0, 0, 0)).toBe(16);
  expect(publicationBudget(0, 0, 60)).toBe(4);
  expect(publicationBudget(0, 0, 400)).toBe(1);
  expect(publicationBudget(3, 5, 400)).toBe(0);
  expect(publicationBudget(3, 0, 0)).toBe(0);
});
