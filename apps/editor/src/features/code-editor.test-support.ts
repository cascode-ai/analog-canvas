import { afterAll, beforeAll } from "vitest";

/** jsdom has no layout. These draft tests exercise editing, not hit testing. */
export function installEmptyTextLayout() {
  beforeAll(() => {
    Object.assign(Range.prototype, {
      getClientRects: () => [],
      getBoundingClientRect: () => new DOMRect(),
    });
  });
  afterAll(() => {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
}
