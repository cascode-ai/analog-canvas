import type { ngspiceWorkerHost } from "./ngspice-worker-host";
import type {
  BrowserNgspiceWorkerReply,
  BrowserNgspiceWorkerRequest,
} from "./browser-ngspice-protocol";

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export async function bytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`${basename(url)}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export const files = (
  urls: Record<string, string>,
  nameOf: (path: string) => string = basename,
) =>
  Promise.all(
    Object.entries(urls).map(async ([path, url]) => ({
      name: nameOf(path),
      bytes: await bytes(url),
    })),
  );

/** Feed the shared host from a module Worker. */
export function registerNgspiceWorker(
  handle: ReturnType<typeof ngspiceWorkerHost>,
) {
  // The Worker's own scope; the program's lib is the page's DOM, not webworker.
  const scope = self as unknown as {
    onmessage:
      ((event: MessageEvent<BrowserNgspiceWorkerRequest>) => void) | null;
    postMessage(message: BrowserNgspiceWorkerReply): void;
  };
  scope.onmessage = (event) =>
    void handle(event.data, (message) => scope.postMessage(message));
}
