/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GalleryShare } from "./gallery-share";

type ClipboardData = Record<string, Blob | Promise<Blob | string> | string>;

class TestClipboardItem {
  readonly types: string[];
  readonly data: ClipboardData;

  constructor(data: ClipboardData) {
    this.data = data;
    this.types = Object.keys(data);
  }
}

let root: Root;
let container: HTMLDivElement;
let write: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ClipboardItem", TestClipboardItem);
  write = vi.fn(async (items: TestClipboardItem[]) => {
    await Promise.all(
      items[0]!.types.map(async (type) => {
        const value = items[0]!.data[type];
        if (value instanceof Promise) await value;
      }),
    );
  });
  vi.stubGlobal("navigator", {
    clipboard: { write },
    share: undefined,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "not mocked" }, { status: 404 })),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = () => {
  act(() =>
    root.render(
      <GalleryShare
        entry={{
          id: "ota-1",
          name: "Five-transistor OTA",
          author: "Maker",
          description: "A textbook OTA.",
        }}
        credit={{ author: "Maker", fixers: [] }}
      />,
    ),
  );
};

const readBlob = (value: Blob | string | Promise<Blob | string>) =>
  new Promise<string>((resolve, reject) => {
    void Promise.resolve(value).then((blob) => {
      if (typeof blob === "string") return resolve(blob);
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    }, reject);
  });

describe("Gallery circuit sharing", () => {
  it("writes text, HTML and the public preview image in one clipboard item", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Blob(["png"], { type: "image/png" }), {
            status: 200,
          }),
      ),
    );
    render();

    await act(async () => {
      await container
        .querySelector<HTMLButtonElement>('button[aria-label="Share circuit"]')!
        .click();
    });

    expect(write).toHaveBeenCalledTimes(1);
    const [items] = write.mock.calls[0] as [TestClipboardItem[]];
    expect(items).toHaveLength(1);
    expect(items[0]!.types).toEqual(["text/plain", "text/html", "image/png"]);
    expect(await readBlob(items[0]!.data["text/plain"]!)).toBe(
      "Five-transistor OTA — Maker\nA textbook OTA.\nhttps://analog-canvas.tokenzhang.com/g/ota-1",
    );
    expect(await readBlob(items[0]!.data["text/html"]!)).toContain(
      'href="https://analog-canvas.tokenzhang.com/g/ota-1"',
    );
    expect(await items[0]!.data["image/png"]).toBeInstanceOf(Blob);
    // The Worker leads this address to the picture now public (#3173).
    expect(fetch).toHaveBeenCalledWith(
      "https://analog-canvas.tokenzhang.com/g/ota-1/social.png",
    );
  });

  it("keeps text and the link when the preview image cannot be loaded", async () => {
    render();

    await act(async () => {
      await container
        .querySelector<HTMLButtonElement>('button[aria-label="Share circuit"]')!
        .click();
    });

    expect(write).toHaveBeenCalledTimes(2);
    const [items] = write.mock.calls[1] as [TestClipboardItem[]];
    expect(items[0]!.types).toEqual(["text/plain", "text/html"]);
    expect(await readBlob(items[0]!.data["text/plain"]!)).toContain(
      "https://analog-canvas.tokenzhang.com/g/ota-1",
    );
  });
});
