// @vitest-environment jsdom
import { installEmptyTextLayout } from "../code-editor.test-support";
import { EditorView } from "@codemirror/view";
import { createEmptyDocument } from "@icm/model";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AnnotationColorProperties } from "./annotation-color-properties";

installEmptyTextLayout();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("annotation color properties", () => {
  it("previews an instance label's inherited component ink while Auto", () => {
    const document = createEmptyDocument("cell", "Cell");
    const annotation: (typeof document.annotations)[number] = {
      id: "instance-label-R1",
      kind: "instance-label",
      content: { runs: [{ kind: "text", value: "R1" }] },
      anchor: {
        kind: "object",
        objectId: "R1",
        localOffset: { x: 0, y: -20 },
        fallbackPosition: { x: 0, y: -20 },
      },
      alignment: "middle",
      rotation: 0,
      locked: false,
    };
    const markup = renderToStaticMarkup(
      <AnnotationColorProperties
        annotation={annotation}
        inheritedColor="#dc2626"
        onApply={() => ({ ok: true })}
      />,
    );

    expect(markup).toContain('aria-label="Text properties"');
    expect(markup).toContain("Annotation property code");
    expect(markup).toContain("auto");
    expect(markup).toContain("placement");
    expect(markup).toContain("appearance");
    expect(markup).toContain("content");
  });

  it("shows the annotation-owned override instead of inherited ink", () => {
    const document = createEmptyDocument("cell", "Cell");
    const annotation: (typeof document.annotations)[number] = {
      id: "value",
      kind: "instance-value",
      content: { runs: [{ kind: "text", value: "10k" }] },
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
      textColor: "#2563eb",
    };
    const markup = renderToStaticMarkup(
      <AnnotationColorProperties
        annotation={annotation}
        inheritedColor="#dc2626"
        onApply={() => ({ ok: true })}
      />,
    );

    expect(markup).toContain("[37, 99, 235]");
    expect(markup).toContain("Copy JSON");
  });

  it("leaves a typed hex colour as typed, so its closing quote fits (#3163)", async () => {
    type Annotation = ReturnType<
      typeof createEmptyDocument
    >["annotations"][number];
    let shown: Annotation = {
      id: "value",
      kind: "instance-value",
      content: { runs: [{ kind: "text", value: "10k" }] },
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
    };
    function Panel() {
      const [annotation, setAnnotation] = useState(shown);
      shown = annotation;
      return (
        <AnnotationColorProperties
          annotation={annotation}
          inheritedColor="#000000"
          onApply={(next) => {
            setAnnotation(next);
            return { ok: true };
          }}
        />
      );
    }
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Panel />));
    await act(async () => vi.dynamicImportSettled());
    await vi.waitFor(() => {
      if (!host.querySelector(".cm-content")) throw new Error("editor loading");
    });
    const view = EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
    const source = () => view.state.doc.toString();
    await act(async () => {
      const from = source().indexOf('"auto"');
      view.dispatch({ changes: { from, to: from + 6, insert: '"#1f6fd6"' } });
    });
    expect(shown.textColor).toBe("#1f6fd6");
    expect(source()).toContain('"color": "#1f6fd6"');
    await act(async () => root.unmount());
  });
});
