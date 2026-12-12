import { expect, onTestFinished, vi } from "vitest";

/** For a test that deliberately provokes a diagnostic. Anything else still
 * goes to stderr, and extra, missing or changed calls fail the test. */
export function expectConsoleErrors(...expected: unknown[][]) {
  const report = console.error;
  const calls: unknown[][] = [];
  const spy = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      if (args[0] !== expected[calls.length]?.[0]) report(...args);
      calls.push(args);
    });
  onTestFinished(() => {
    spy.mockRestore();
    expect(calls).toEqual(expected);
  });
}
