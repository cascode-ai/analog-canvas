/**
 * Copies text, or text it loads only once there is a clipboard: a clipboard
 * item that waits for it keeps the click's permission to write, which Safari
 * drops once a fetch has run; a browser without one writes the text when it
 * arrives.
 */
export function copyText(
  text: string | (() => Promise<string>),
): Promise<void> {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard) return Promise.reject(new Error("No clipboard here."));
  if (typeof text === "string") return clipboard.writeText(text);
  if (typeof ClipboardItem === "undefined")
    return text().then((loaded) => clipboard.writeText(loaded));
  return clipboard.write([
    new ClipboardItem({
      "text/plain": text().then(
        (loaded) => new Blob([loaded], { type: "text/plain" }),
      ),
    }),
  ]);
}
