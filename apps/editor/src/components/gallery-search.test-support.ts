import { act } from "react";
import { vi } from "vitest";

/** Let React process the debounced search, including a still pending fetch. */
export async function typeGallerySearch(
  input: HTMLInputElement,
  value: string,
  beforeDebounce?: () => void,
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      if (!setter) throw new Error("Input value setter missing");
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    beforeDebounce?.();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
  } finally {
    vi.useRealTimers();
  }
  await act(async () => vi.dynamicImportSettled());
}
