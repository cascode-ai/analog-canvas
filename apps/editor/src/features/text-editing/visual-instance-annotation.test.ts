import { describe, expect, it } from "vitest";
import { executeTransaction, type SchematicEdit } from "@icm/edit-engine";
import {
  resolveAnnotationText,
  resolveDocumentStyleProfile,
} from "@icm/derived";
import {
  createEmptyDocument,
  flattenRichText,
  labelTextDocument,
  roleLabelFormat,
  type Annotation,
  type RichTextDocument,
  type SchematicDocument,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { copySelection } from "../clipboard/clipboard";
import { proposePaste } from "../clipboard/paste-proposal";
import { defaultInstanceLabel } from "../wiring/route-interaction-geometry";
import {
  instanceLabelAnnotationFor,
  missingDefaultInstanceDisplayAnnotations,
} from "../instance-display/default-instance-display";
import {
  createTextEditingSession,
  proposeTextEditingCommit,
  planTextReferenceArray,
  updateTextEditingSession,
} from "./text-editing";

const resolver = new InMemorySymbolResolver(builtInSymbols);
function fixture() {
  const document = createEmptyDocument("main", "Main");
  document.instances.push({
    id: "device-1",
    reference: "R1",
    symbolId: "resistor",
    placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "primitive", deviceClass: "resistor" },
      parameters: { value: "10k" },
    },
  });
  document.annotations.push({
    id: "visual-1",
    kind: "instance-label",
    binding: { kind: "instance-reference", instanceId: "device-1" },
    anchor: {
      kind: "object",
      objectId: "device-1",
      localOffset: { x: 40, y: -20 },
      fallbackPosition: { x: 140, y: 80 },
    },
    alignment: "end",
    rotation: 0,
    sizeScale: 1.5,
    locked: false,
  });
  return document;
}
function apply(document: SchematicDocument, edits: SchematicEdit[]) {
  const result = executeTransaction(
    document,
    {
      transactionId: `edit-${document.revision}`,
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "human", id: "test" },
      edits,
    },
    { symbolResolver: resolver },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.document;
}
function edit(
  document: SchematicDocument,
  content: RichTextDocument,
  displayAlias = true,
) {
  const session = updateTextEditingSession(
    createTextEditingSession(
      { owner: "annotation", object: document.annotations[0]! },
      document,
    ),
    { content },
  );
  const proposal = proposeTextEditingCommit(document, {
    ...session,
    displayAlias,
  });
  if (proposal.kind !== "update") throw new Error(proposal.kind);
  return apply(document, [...(proposal.beforeEdits ?? []), proposal.edit]);
}
const text = (value: string): RichTextDocument => ({
  runs: [{ kind: "text", value }],
});

describe("one visual annotation, one electrical authority", () => {
  it("creates ordered independent resistors from a bound Reference and keeps aliases literal", () => {
    const before = fixture();
    const after = edit(before, text("RLOAD<6:0>"), false);
    const ids = after.instanceGroups?.[0]?.memberIds;
    expect(
      ids?.map(
        (id) => after.instances.find((part) => part.id === id)?.reference,
      ),
    ).toEqual([
      "RLOAD6",
      "RLOAD5",
      "RLOAD4",
      "RLOAD3",
      "RLOAD2",
      "RLOAD1",
      "RLOAD0",
    ]);
    expect(ids?.[0]).toBe("device-1");
    expect(
      flattenRichText(resolveAnnotationText(after, after.annotations[0]!)),
    ).toBe("RLOAD<6:0>");
    const alias = edit(before, text("RLOAD<6:0>"), true);
    expect(alias.instances).toEqual(before.instances);
  });

  it.each(["R1<12:8>", "R2<7:0>"])(
    "preserves the authored numeric prefix of %s",
    (range) => {
      const after = edit(fixture(), text(range), false);
      expect(
        flattenRichText(resolveAnnotationText(after, after.annotations[0]!)),
      ).toBe(range);
    },
  );

  it("keeps the seed's bound label typography and refuses malformed array declarations", () => {
    const before = fixture();
    before.annotations[0]!.formatOverride = {
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "R1" }],
        },
      ],
    };
    const after = edit(before, text("RLOAD<6:0>"), false);
    expect(after.annotations[0]?.formatOverride?.runs[0]).toMatchObject({
      kind: "span",
      style: "bold",
    });
    expect(
      flattenRichText(resolveAnnotationText(after, after.annotations[0]!)),
    ).toBe("RLOAD<6:0>");
    expect(() => edit(before, text("RLOAD<6:x>"), false)).toThrow("blocked");
  });

  it("previews the same electrical prefix when the label omits a styled underscore", () => {
    const before = fixture();
    before.instances[0]!.reference = "R_load";
    before.annotations[0]!.formatOverride = {
      runs: [
        { kind: "text", value: "R" },
        {
          kind: "span",
          style: "subscript",
          children: [{ kind: "text", value: "load" }],
        },
      ],
    };
    const content = text("Rload<2:0>");
    const session = updateTextEditingSession(
      createTextEditingSession(
        { owner: "annotation", object: before.annotations[0]! },
        before,
      ),
      { content },
    );
    expect(planTextReferenceArray(before, session)?.members).toEqual([
      "R_load2",
      "R_load1",
      "R_load0",
    ]);
    expect(
      edit(before, content, false).instances.map((part) => part.reference),
    ).toEqual(["R_load2", "R_load1", "R_load0"]);
  });

  it("defaults to synchronized names and renames without moving or detaching the label", () => {
    const before = fixture();
    const session = createTextEditingSession(
      { owner: "annotation", object: before.annotations[0]! },
      before,
    );
    expect(session.displayAlias).toBe(false);
    const after = edit(before, text("R8"), false);
    // The Reference is exactly what was typed.
    expect(after.instances[0]!.reference).toBe("R8");
    expect(after.annotations[0]!.binding).toEqual({
      kind: "instance-reference",
      instanceId: "device-1",
    });
    expect(after.annotations[0]!.anchor).toEqual(before.annotations[0]!.anchor);
    expect(
      flattenRichText(resolveAnnotationText(after, after.annotations[0]!)),
    ).toBe("R8");
  });

  it.each<RichTextDocument>([
    text("R2"),
    text("input_pair_left"),
    {
      runs: [
        {
          kind: "math",
          latex: String.raw`R_1=\frac{1}{g_m}`,
          display: "inline",
        },
      ],
    },
    { runs: [{ kind: "math", latex: "R1", display: "inline" }] },
    {
      runs: [
        { kind: "text", value: "Input" },
        { kind: "line-break" },
        { kind: "text", value: "pair" },
      ],
    },
  ])(
    "edits arbitrary content in place, without renaming or creating a second label: %j",
    (content) => {
      const before = fixture();
      const after = edit(before, content);
      expect(after.instances).toEqual(before.instances);
      expect(after.annotations).toHaveLength(1);
      expect(after.annotations[0]).toMatchObject({
        id: "visual-1",
        content,
        anchor: before.annotations[0]!.anchor,
        alignment: "end",
        sizeScale: 1.5,
      });
      expect(after.annotations[0]).not.toHaveProperty("binding");
      expect(after.annotations[0]).not.toHaveProperty("formatOverride");
      // Authored text is not a missing default when re-placing or toggling display.
      expect(instanceLabelAnnotationFor(after, "device-1")).toBe(
        after.annotations[0],
      );
      expect(
        defaultInstanceLabel(
          after,
          after.instances[0]!,
          resolver,
          resolveDocumentStyleProfile(after.presentation),
        ),
      ).toBeNull();
      expect(
        missingDefaultInstanceDisplayAnnotations(
          after,
          after.instances[0]!,
          resolver,
          resolveDocumentStyleProfile(after.presentation),
        ),
      ).toEqual([]);
    },
  );

  // Text a part cannot be named becomes a display alias by itself: the label
  // shows what was typed and the netlist keeps the Reference.
  function commit(document: SchematicDocument, content: RichTextDocument) {
    const session = updateTextEditingSession(
      createTextEditingSession(
        { owner: "annotation", object: document.annotations[0]! },
        document,
      ),
      { content },
    );
    return proposeTextEditingCommit(document, session);
  }
  const secondResistor = (document: SchematicDocument) => {
    document.instances.push({
      ...structuredClone(document.instances[0]!),
      id: "device-2",
      reference: "R2",
    });
    return document;
  };

  it.each([
    ["a Greek letter", "Φ2"],
    ["a space", "Clock gen"],
    ["another part's name", "R2"],
    ["the wrong device letter", "C5"],
  ])("shows %s as a display alias and keeps the Reference", (_, typed) => {
    const before = secondResistor(fixture());
    const proposal = commit(before, text(typed));
    expect(proposal).toMatchObject({ kind: "update", aliasFor: "R1" });
    if (proposal.kind !== "update") throw new Error(proposal.kind);
    expect(proposal.beforeEdits).toBeUndefined();
    const after = apply(before, [proposal.edit]);
    expect(after.instances.map((item) => item.reference)).toEqual(["R1", "R2"]);
    expect(after.annotations[0]).not.toHaveProperty("binding");
    expect(flattenRichText(after.annotations[0]!.content!)).toBe(typed);
    // Reopened, the label edits as the alias it now is.
    expect(
      createTextEditingSession(
        { owner: "annotation", object: after.annotations[0]! },
        after,
      ).displayAlias,
    ).toBe(true);
  });

  it("says how long a part's name may be and keeps what was typed (#3163)", () => {
    expect(commit(fixture(), text(`R${"x".repeat(127)}`))).toMatchObject({
      kind: "update",
    });
    expect(commit(fixture(), text(`R${"x".repeat(128)}`))).toEqual({
      kind: "blocked",
      message:
        "A part's name can have at most 128 characters; this one has 129",
    });
  });

  it("exchanges two names once each label shows the other's (#3162)", () => {
    const before = secondResistor(fixture());
    before.annotations.push({
      ...structuredClone(before.annotations[0]!),
      id: "visual-2",
      binding: { kind: "instance-reference", instanceId: "device-2" },
      anchor: {
        kind: "object",
        objectId: "device-2",
        localOffset: { x: 40, y: -20 },
        fallbackPosition: { x: 140, y: 80 },
      },
    });
    const rename = (document: SchematicDocument, at: number, to: string) =>
      proposeTextEditingCommit(
        document,
        updateTextEditingSession(
          createTextEditingSession(
            { owner: "annotation", object: document.annotations[at]! },
            document,
          ),
          { content: text(to) },
        ),
      );
    const applied = (
      document: SchematicDocument,
      proposal: ReturnType<typeof rename>,
    ) => {
      if (proposal.kind !== "update") throw new Error(proposal.kind);
      return apply(document, [...(proposal.beforeEdits ?? []), proposal.edit]);
    };
    const first = rename(before, 0, "R2");
    expect(first).toMatchObject({ aliasFor: "R1" });
    const between = applied(before, first);
    // A third name is no exchange: it stays an alias or renames as before.
    expect(rename(between, 1, "R7")).not.toHaveProperty("exchanged");

    const second = rename(between, 1, "R1");
    expect(second).toMatchObject({ exchanged: ["R2", "R1"] });
    const after = applied(between, second);
    expect(after.instances.map((item) => item.reference)).toEqual(["R2", "R1"]);
    expect(after.annotations.map((item) => item.binding)).toEqual([
      { kind: "instance-reference", instanceId: "device-1" },
      { kind: "instance-reference", instanceId: "device-2" },
    ]);
    expect(
      after.annotations.map((item) =>
        flattenRichText(resolveAnnotationText(after, item)),
      ),
    ).toEqual(["R2", "R1"]);
    // One edit, so one Undo gives both names back.
    expect(after.revision).toBe(between.revision + 1);
  });

  it("draws an automatic alias typed as a name the way a name is drawn", () => {
    const proposal = commit(fixture(), text("Φ2"));
    if (proposal.kind !== "update") throw new Error(proposal.kind);
    const annotation = (
      proposal.edit as { annotation: { content?: RichTextDocument } }
    ).annotation;
    expect(annotation.content).toEqual(
      roleLabelFormat("device-reference", "Φ2"),
    );
    // A look of the author's own is kept as typed.
    const styled: RichTextDocument = {
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "Φ" }],
        },
        {
          kind: "span",
          style: "subscript",
          children: [{ kind: "text", value: "1p" }],
        },
      ],
    };
    const own = commit(fixture(), styled);
    if (own.kind !== "update") throw new Error(own.kind);
    expect(
      (own.edit as { annotation: { content?: RichTextDocument } }).annotation
        .content,
    ).toEqual(styled);
  });

  it.each([
    ["a name the label editor would not take as a new one", "Rθ", false],
    ["a name another part already uses", "R2", true],
  ])(
    "keeps an unchanged name bound when only its look changes: %s",
    (_, reference, duplicate) => {
      const before = duplicate ? secondResistor(fixture()) : fixture();
      before.instances[0]!.reference = reference;
      const styled: RichTextDocument = {
        runs: [
          {
            kind: "span",
            style: "bold",
            children: [{ kind: "text", value: reference }],
          },
        ],
      };
      const proposal = commit(before, styled);
      expect(proposal).toMatchObject({ kind: "update" });
      expect(proposal).not.toHaveProperty("aliasFor");
      if (proposal.kind !== "update") throw new Error(proposal.kind);
      expect(proposal.edit).toMatchObject({
        annotation: {
          binding: { kind: "instance-reference", instanceId: "device-1" },
        },
      });
    },
  );

  it("retains a live binding for formatting only, and rename rewrites only that projection", () => {
    const styled: RichTextDocument = {
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "R1" }],
        },
      ],
    };
    const before = edit(fixture(), styled, false);
    expect(before.annotations[0]).toMatchObject({
      binding: { kind: "instance-reference" },
      formatOverride: styled,
    });
    const after = apply(before, [
      {
        kind: "set_instance_reference",
        instanceId: "device-1",
        reference: "R7",
      },
    ]);
    expect(
      flattenRichText(resolveAnnotationText(after, after.annotations[0]!)),
    ).toBe("R7");
    expect(after.annotations[0]!.formatOverride?.runs[0]).toMatchObject({
      style: "bold",
    });
    const custom = edit(after, text("load"));
    const renamed = apply(custom, [
      {
        kind: "set_instance_reference",
        instanceId: "device-1",
        reference: "R8",
      },
    ]);
    expect(renamed.annotations[0]!.content).toEqual(text("load"));
  });

  it("keeps aliases explicit and restores the live binding when alias is disabled", () => {
    const custom = edit(edit(fixture(), text("load")), text("R1"));
    expect(custom.annotations[0]).not.toHaveProperty("binding");
    const session = {
      ...createTextEditingSession(
        { owner: "annotation", object: custom.annotations[0]! },
        custom,
      ),
      content: labelTextDocument("R_1", custom.presentation),
      displayAlias: false,
    };
    expect(session).toMatchObject({
      bound: false,
      visualInstanceId: "device-1",
    });
    expect(custom.annotations[0]!.content).toEqual(text("R1")); // cancel has no effect
    const proposal = proposeTextEditingCommit(custom, session);
    if (proposal.kind !== "update") throw new Error(proposal.kind);
    const restored = apply(custom, [proposal.edit]);
    expect(restored.annotations[0]).toMatchObject({
      id: "visual-1",
      anchor: custom.annotations[0]!.anchor,
      binding: { kind: "instance-reference", instanceId: "device-1" },
    });
    expect(restored.annotations[0]).not.toHaveProperty("content");
    expect(restored.annotations[0]!.formatOverride).toEqual(session.content);
    expect(restored.instances[0]!.reference).toBe("R1");
    const formatted = updateTextEditingSession(session, {
      content: {
        runs: [
          {
            kind: "span",
            style: "overbar",
            children: [{ kind: "text", value: "R1" }],
          },
        ],
      },
    });
    const styledRestore = proposeTextEditingCommit(custom, formatted);
    if (styledRestore.kind !== "update") throw new Error(styledRestore.kind);
    expect(apply(custom, [styledRestore.edit]).annotations[0]).toMatchObject({
      binding: { kind: "instance-reference", instanceId: "device-1" },
      formatOverride: formatted.content,
    });
  });

  it.each([false, true])(
    "names a copy freshly and keeps its label as drawn when the source display alias is %s",
    (custom) => {
      const content: RichTextDocument = {
        runs: [
          {
            kind: "math",
            latex: String.raw`\overline{R_1}`,
            display: "inline",
          },
        ],
      };
      const before = custom ? edit(fixture(), content) : fixture();
      const clipboard = copySelection(before, ["device-1"]);
      const proposal = proposePaste(before, clipboard!, { x: 200, y: 0 }, 1);
      const after = apply(before, proposal.edits);
      const copied = after.instances.find(
        (instance) => instance.id === proposal.instanceIds[0],
      )!;
      expect(copied.reference).toBe("R2");
      const label = instanceLabelAnnotationFor(after, copied.id)!;
      expect(label.anchor).toMatchObject({
        kind: "object",
        objectId: copied.id,
      });
      if (custom) {
        // The author's own formula reads on the copy as drawn.
        expect(label.content).toEqual(content);
      } else {
        expect(label.content).toBeUndefined();
        expect(flattenRichText(resolveAnnotationText(after, label))).toBe("R2");
      }
      expect(instanceLabelAnnotationFor(before, "device-1")?.content).toEqual(
        custom ? content : undefined,
      );
    },
  );

  it("prefers a visible legacy custom annotation without deleting hidden authored content", () => {
    const document = fixture();
    document.annotations[0]!.visible = false;
    const { binding: _, ...rest } = document.annotations[0]!;
    const custom: Annotation = {
      ...rest,
      id: "legacy-label",
      visible: true,
      content: text("load"),
    };
    document.annotations.push(custom);
    expect(instanceLabelAnnotationFor(document, "device-1")).toBe(custom);
    expect(document.annotations).toHaveLength(2);
  });
});
