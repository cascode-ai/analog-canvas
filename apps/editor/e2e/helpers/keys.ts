/**
 * The key that moves the caret to the end of the line, as a person on the
 * test's platform presses it. On macOS, Chromium runs End as
 * scrollToEndOfDocument, which leaves the caret where it is; Command+Right
 * moves it. Elsewhere End does.
 */
export const lineEndKey =
  process.platform === "darwin" ? "Meta+ArrowRight" : "End";
