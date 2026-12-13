import { FOLLOW_GLOBAL } from "../netlist-export/model-selection";
import { useLayoutEffect, useRef } from "react";
import {
  EditorState,
  Annotation,
  StateEffect,
  StateField,
  Transaction,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  drawSelection,
  highlightActiveLine,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  insertNewlineAndIndent,
  redo,
} from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  syntaxHighlighting,
  syntaxTree,
  indentUnit,
} from "@codemirror/language";
import { json, jsonParseLinter } from "@codemirror/lang-json";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { linter } from "@codemirror/lint";
import {
  parseComponentPropertyCode,
  type ComponentPropertyCodeContext,
} from "./component-property-code";
import {
  propertyCodeChanges,
  propertyCodeSpans,
  reflectedPropertyCode,
  type PropertyCodeSpan,
} from "./component-property-code-assists";
import {
  colorToRgb,
  MIRROR_OPTIONS,
  parseCanvasColor,
  ROTATION_OPTIONS,
} from "./component-property-fields";
import {
  colorPopoverPlacement,
  type ScreenBox,
} from "./color-popover-placement";
import { COMMON_COLOR_PRESETS } from "./color-presets";
import { NO_INTERNAL_MARK } from "./component-visual-variants";
import type { CurrentControlOption } from "./current-control-options";

type PropertyCodeParseResult = { ok: true } | { ok: false; message: string };

export interface PropertyJsonEditorAdapter {
  parse(source: string): PropertyCodeParseResult;
  spans(source: string): PropertyCodeSpan[];
  changes(
    source: string,
    values: Readonly<Record<string, unknown>>,
  ): readonly { from: number; to: number; insert: string }[];
  reflected?(
    source: string,
    direction: "left-right" | "top-bottom",
  ): readonly { from: number; to: number; insert: string }[];
  mixedValues?: boolean;
}

interface Props {
  value: string;
  readOnly?: boolean;
  historyKey: number;
  context?: ComponentPropertyCodeContext;
  adapter?: PropertyJsonEditorAdapter;
  defaultForeground: string;
  ariaLabel?: string;
  onChange(source: string): void;
  onConfirmParameter?(source: string, name: string): void;
  onPreviewControlNet?: (netId: string | null) => void;
  controlAction?: {
    active: boolean;
    message: string;
    compact?: boolean;
    onReverse?: () => void;
    terminals?: {
      positive: string;
      negative: string;
      options: readonly CurrentControlOption[];
      onChange(positive: string): void;
    };
    onClick(): void;
  };
}
const externalUpdate = Annotation.define<boolean>();
const refreshDecorations = StateEffect.define<null>();
const LINE_COLOR_PRESETS = [
  { label: "Black", value: "#000000" },
  ...COMMON_COLOR_PRESETS,
] as const;

/** Lazy loaded: selecting a component does not make the canvas shell depend on CodeMirror. */
export default function ComponentPropertyJsonEditor(props: Props) {
  const parent = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const historyKey = useRef(props.historyKey);
  const createState = useRef<(source: string) => EditorState>(() =>
    EditorState.create(),
  );

  useLayoutEffect(() => {
    if (!parent.current) return;
    const read = () => latest.current;
    const tokenField = StateField.define<DecorationSet>({
      create: (state) => jsonDecorations(state, read),
      update: (value, transaction) =>
        transaction.docChanged ||
        syntaxTree(transaction.startState) !== syntaxTree(transaction.state) ||
        transaction.effects.some((effect) => effect.is(refreshDecorations))
          ? jsonDecorations(transaction.state, read)
          : value,
      provide: (field) => EditorView.decorations.from(field),
    });
    createState.current = (source) =>
      EditorState.create({
        doc: source,
        extensions: [
          json(),
          EditorState.readOnly.of(read().readOnly ?? false),
          EditorView.editable.of(!read().readOnly),
          indentUnit.of("  "),
          history(),
          drawSelection(),
          highlightActiveLine(),
          bracketMatching(),
          closeBrackets(),
          syntaxHighlighting(defaultHighlightStyle),
          linter((view) => {
            const syntax = jsonParseLinter()(view);
            if (syntax.length) return syntax;
            const source = view.state.doc.toString();
            const parsed = editorParse(source, read());
            if (parsed.ok) return [];
            const span = editorSpans(source, read())
              .sort((a, b) => b.field.path.length - a.field.path.length)
              .find(({ field }) => parsed.message.includes(field.path));
            return [
              {
                from: span?.from ?? 0,
                to: span?.to ?? Math.min(1, source.length),
                severity: "error" as const,
                message: parsed.message,
              },
            ];
          }),
          tokenField,
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            "aria-label": read().ariaLabel ?? "Editable Canvas property code",
            spellcheck: "false",
          }),
          keymap.of([
            {
              key: "Enter",
              run: (view) => {
                const props = read();
                const source = view.state.doc.toString();
                const { from, to } = view.state.selection.main;
                const parameter = placementParameterAt(source, props, from, to);
                if (parameter && props.onConfirmParameter)
                  props.onConfirmParameter(source, parameter);
                else props.onChange(source);
                return true;
              },
              shift: insertNewlineAndIndent,
              preventDefault: true,
            },
            { key: "Mod-Shift-z", run: redo, preventDefault: true },
            ...historyKeymap,
            ...closeBracketsKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged &&
              !update.transactions.some((transaction) =>
                transaction.annotation(externalUpdate),
              )
            ) {
              const props = read();
              const source = update.state.doc.toString();
              if (
                props.onConfirmParameter &&
                update.startState.doc.eq(update.state.doc)
              ) {
                let confirmed = false;
                update.changes.iterChangedRanges((from, to) => {
                  if (confirmed || from === to) return;
                  const parameter = placementParameterAt(
                    source,
                    props,
                    from,
                    to,
                  );
                  if (!parameter) return;
                  confirmed = true;
                  props.onConfirmParameter?.(source, parameter);
                });
                if (confirmed) return;
              }
              props.onChange(source);
            }
          }),
        ],
      });
    const view = new EditorView({
      parent: parent.current,
      state: createState.current(read().value),
    });
    viewRef.current = view;
    return () => {
      document
        .querySelectorAll(".component-property-color-popover")
        .forEach((element) => element.remove());
      viewRef.current = null;
      view.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (historyKey.current !== props.historyKey) {
      historyKey.current = props.historyKey;
      view.setState(createState.current(props.value));
    } else if (view.state.doc.toString() !== props.value) {
      const current = view.state.doc.toString();
      let from = 0;
      let suffix = 0;
      while (
        from < Math.min(current.length, props.value.length) &&
        current[from] === props.value[from]
      )
        from++;
      while (
        suffix < Math.min(current.length, props.value.length) - from &&
        current[current.length - 1 - suffix] ===
          props.value[props.value.length - 1 - suffix]
      )
        suffix++;
      view.dispatch({
        changes: {
          from,
          to: current.length - suffix,
          insert: props.value.slice(from, props.value.length - suffix),
        },
        annotations: [
          Transaction.addToHistory.of(false),
          externalUpdate.of(true),
        ],
      });
    }
  }, [props.value, props.historyKey, props.context, props.adapter]);

  const controlDecorationKey = JSON.stringify({
    ...props.controlAction,
    canReverse: Boolean(props.controlAction?.onReverse),
  });
  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: refreshDecorations.of(null) });
  }, [
    props.context,
    props.adapter,
    props.defaultForeground,
    controlDecorationKey,
  ]);

  return <div className="component-json-editor" ref={parent} />;
}

function editorParse(source: string, props: Props): PropertyCodeParseResult {
  if (props.adapter) return props.adapter.parse(source);
  return props.context
    ? parseComponentPropertyCode(source, props.context)
    : { ok: false, message: "Property editor context is unavailable" };
}

function editorSpans(source: string, props: Props): PropertyCodeSpan[] {
  return props.adapter
    ? props.adapter.spans(source)
    : propertyCodeSpans(source, props.context);
}

function placementParameterAt(
  source: string,
  props: Props,
  from: number,
  to: number,
) {
  const defaults = props.context?.instance.netlist?.placementDefaults;
  if (!defaults) return undefined;
  const field = editorSpans(source, props).find(
    (span) =>
      typeof span.value === "string" &&
      from >= span.from &&
      to <= span.to &&
      defaults.some(
        (name) => span.field.path.toLowerCase() === `parameters.${name}`,
      ),
  )?.field;
  return field?.path.slice("parameters.".length);
}

function editorChanges(
  source: string,
  props: Props,
  values: Readonly<Record<string, unknown>>,
) {
  if (props.adapter) return props.adapter.changes(source, values);
  return props.context
    ? propertyCodeChanges(source, props.context, values)
    : [];
}

function editorReflected(
  source: string,
  props: Props,
  direction: "left-right" | "top-bottom",
) {
  if (props.adapter?.reflected)
    return props.adapter.reflected(source, direction);
  return props.context
    ? reflectedPropertyCode(source, props.context, direction)
    : [];
}

/** Marks and widgets are visual only; the editable document remains plain JSON. */
function jsonDecorations(state: EditorState, read: () => Props): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const classes: Record<string, string> = {
    PropertyName: "key",
    String: "string",
    Number: "number",
    True: "boolean",
    False: "boolean",
    Null: "boolean",
    "{": "bracket",
    "}": "bracket",
    "[": "bracket",
    "]": "bracket",
  };
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Property" && read().controlAction) {
        const name = node.node.getChild("PropertyName");
        const value = node.node.lastChild;
        if (
          name &&
          value?.name === "Object" &&
          state.sliceDoc(name.from, name.to) === '"control"' &&
          node.node.parent?.parent?.name === "JsonText"
        ) {
          const compact =
            read().controlAction?.compact &&
            value.to - value.from > 2 &&
            state.sliceDoc(value.to - 1, value.to) === "}";
          ranges.push(
            compact
              ? Decoration.replace({
                  widget: new ControlPickWidget(read().controlAction!, read),
                }).range(value.from + 1, value.to - 1)
              : Decoration.widget({
                  widget: new ControlPickWidget(read().controlAction!, read),
                  side: 1,
                }).range(value.from + 1),
          );
          if (compact) return false;
        }
      }
      const token = classes[node.name];
      if (token && node.to > node.from)
        ranges.push(
          Decoration.mark({ class: `cm-json-${token}` }).range(
            node.from,
            node.to,
          ),
        );
    },
  });
  const source = state.doc.toString();
  const spans = editorSpans(source, read()).filter(
    (span) =>
      !(
        read().controlAction?.compact && span.field.path.startsWith("control.")
      ),
  );
  const documentValid = editorParse(source, read()).ok;
  for (const field of [
    { path: "display.visualAnnotation", label: "visual annotation" },
    { path: "display.value", label: "value" },
    { path: "appearance.inputPolarity", label: "input polarity" },
    { path: "appearance.inputsSwapped", label: "inputs" },
    { path: "appearance.outputsSwapped", label: "outputs" },
    { path: "appearance.supplyPins", label: "supply pins" },
    ...spans
      .filter(
        (span) =>
          // A batch lists one switch per component where they differ.
          // and a coupled inductor one per coupling, for its arrow.
          (span.field.path.startsWith("display.parameters.") ||
            /^display\.(?:visualAnnotation|value)\./u.test(span.field.path) ||
            /^coupling\..+\.arrow$/u.test(span.field.path)) &&
          span.field.kind === "boolean",
      )
      .map((span) => span.field),
  ]) {
    const span = spans.find(({ field: item }) => item.path === field.path);
    if (!span) continue;
    const valueValid =
      typeof span.value === "boolean" ||
      (read().adapter?.mixedValues === true && span.value === "");
    ranges.push(
      Decoration.widget({
        widget: new DisplayToggleWidget(
          field.path,
          field.label,
          typeof span.value === "boolean" ? span.value : "mixed",
          !valueValid || !documentValid,
          read,
        ),
        side: 1,
      }).range(span.to),
    );
    // A note beside the switch while a field it depends on is on: a MOS's
    // ×m switch says the shown W/L carries its ×m (#1434).
    const note = span.field.note;
    if (
      note &&
      spans.find(({ field: item }) => item.path === note.whenTrue)?.value ===
        true
    )
      ranges.push(
        Decoration.widget({
          widget: new InlineNoteWidget(note.text, note.title),
          side: 2,
        }).range(span.to),
      );
  }
  const internalMark = spans.find(
    ({ field }) => field.path === "appearance.internalMark",
  );
  if (internalMark) {
    const valueValid =
      typeof internalMark.value === "string" &&
      internalMark.value.trim().length > 0 &&
      internalMark.value.length <= 64;
    ranges.push(
      Decoration.widget({
        widget: new InternalMarkWidget(
          typeof internalMark.value === "string"
            ? internalMark.value
            : NO_INTERNAL_MARK,
          !valueValid || !documentValid,
          read,
        ),
        side: 1,
      }).range(internalMark.to),
    );
  }
  const rotation = spans.find(({ field }) => field.kind === "rotation");
  if (rotation?.field.kind === "rotation") {
    const valueValid = ROTATION_OPTIONS.some(
      ({ value }) => value === rotation.value,
    );
    ranges.push(
      Decoration.widget({
        widget: new PlacementActionWidget(
          rotation.field.path,
          "rotation",
          rotation.value,
          !valueValid || !documentValid,
          read,
        ),
        side: 1,
      }).range(rotation.to),
    );
  }
  const mirror = spans.find(({ field }) => field.kind === "mirror");
  if (mirror) {
    const valueValid = MIRROR_OPTIONS.some(
      ({ value }) => value === mirror.value,
    );
    for (const [action, side] of [
      ["mirror-left-right", 1],
      ["mirror-top-bottom", 2],
    ] as const)
      ranges.push(
        Decoration.widget({
          widget: new PlacementActionWidget(
            mirror.field.path,
            action,
            mirror.value,
            !valueValid || !documentValid,
            read,
          ),
          side,
        }).range(mirror.to),
      );
  }
  for (const foreground of spans.filter(
    ({ field }) => field.kind === "color",
  )) {
    let color = read().defaultForeground;
    let inherited = false;
    let mixed = false;
    let colorValid = true;
    try {
      if (foreground.value === "" && read().adapter?.mixedValues) {
        mixed = true;
      } else {
        const parsed = parseCanvasColor(
          foreground.value,
          foreground.field.path,
        );
        inherited = parsed === "auto";
        color = inherited
          ? foreground.field.path === "appearance.fillColor"
            ? "transparent"
            : read().defaultForeground
          : parsed;
      }
    } catch {
      colorValid = false;
    }
    ranges.push(
      Decoration.widget({
        widget: new ForegroundColorWidget(
          foreground.field.path,
          foreground.field.label,
          color,
          inherited,
          mixed,
          !colorValid || !documentValid,
          read,
        ),
        side: 1,
      }).range(foreground.to),
    );
  }
  for (const span of spans) {
    const at = source[span.to] === "," ? span.to + 1 : span.to;
    if (
      span.field.description &&
      (span.field.path !== "netlistTarget" || span.value === FOLLOW_GLOBAL)
    )
      ranges.push(
        Decoration.widget({
          widget: new PropertyUnit(span.field.description),
          side: 2,
        }).range(at),
      );
    if (span.field.kind === "choice")
      ranges.push(
        Decoration.widget({
          widget: new PropertyChoiceSelect(
            span,
            documentValid,
            (span.field.options ?? []).map(
              (option) =>
                documentValid &&
                editorChanges(source, read(), {
                  [span.field.path]: option.value,
                }).length > 0,
            ),
            read,
          ),
          side: 1,
        }).range(span.to),
      );
  }
  return Decoration.set(ranges, true);
}

class ControlPickWidget extends WidgetType {
  constructor(
    private readonly action: NonNullable<Props["controlAction"]>,
    private readonly read: () => Props,
  ) {
    super();
  }
  override eq(other: ControlPickWidget): boolean {
    return (
      this.action.active === other.action.active &&
      this.action.message === other.action.message &&
      this.action.compact === other.action.compact &&
      JSON.stringify(this.action.terminals) ===
        JSON.stringify(other.action.terminals) &&
      Boolean(this.action.onReverse) === Boolean(other.action.onReverse)
    );
  }
  toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = "component-control-pick";
    wrapper.dataset.testid = "component-control-pick";
    wrapper.contentEditable = "false";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = this.action.active ? "Cancel pick" : "Pick";
    button.setAttribute(
      "aria-label",
      this.action.active ? "Cancel pick" : "Pick control on canvas",
    );
    button.title = this.action.message;
    button.addEventListener("click", () =>
      this.read().controlAction?.onClick(),
    );
    wrapper.append(button);
    if (this.action.active) {
      const status = document.createElement("span");
      status.setAttribute("aria-live", "polite");
      status.textContent = this.action.message;
      wrapper.append(status);
    }
    if (this.action.onReverse && !this.action.active) {
      const reverse = document.createElement("button");
      reverse.type = "button";
      reverse.textContent = "Reverse";
      reverse.setAttribute("aria-label", "Reverse control current");
      reverse.addEventListener("click", () =>
        this.read().controlAction?.onReverse?.(),
      );
      wrapper.append(reverse);
    }
    const terminals = this.action.terminals;
    if (terminals) {
      const positive = terminals.options.find(
        (item) => item.value === terminals.positive,
      );
      for (const side of ["positive", "negative"] as const) {
        const row = document.createElement("label");
        row.className = "component-control-terminal";
        row.textContent = side === "positive" ? "+ " : "− ";
        const selected = document.createElement("span");
        selected.textContent =
          terminals.options.find((item) => item.value === terminals[side])
            ?.label ?? "Select terminal";
        const picker = document.createElement("span");
        picker.className = "cm-netlist-target-picker";
        const arrow = document.createElement("span");
        arrow.className = "cm-netlist-target-arrow";
        arrow.setAttribute("aria-hidden", "true");
        const select = document.createElement("select");
        select.className = "cm-netlist-target-select";
        select.setAttribute(
          "aria-label",
          `${side === "positive" ? "Positive" : "Negative"} terminal options`,
        );
        select.disabled =
          this.action.active || (side === "negative" && !positive);
        const choices =
          side === "positive"
            ? terminals.options
            : terminals.options.filter((item) =>
                positive?.partners.includes(item.value),
              );
        const empty = document.createElement("option");
        empty.value = "";
        empty.textContent = "Select terminal";
        select.append(empty);
        for (const item of choices) {
          const option = document.createElement("option");
          option.value = item.value;
          option.textContent = item.label;
          select.append(option);
        }
        select.value = terminals[side];
        select.addEventListener("change", () => {
          // A legal partner is determined by the selected positive terminal.
          // Clearing either list clears the control; no half-pair is persisted.
          const latest = this.read().controlAction?.terminals;
          if (latest && select.value !== latest[side])
            latest.onChange(
              select.value
                ? side === "positive"
                  ? select.value
                  : latest.positive
                : "",
            );
        });
        picker.append(arrow, select);
        row.append(selected, picker);
        wrapper.append(row);
      }
    }
    return wrapper;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class PropertyUnit extends WidgetType {
  constructor(private readonly unit: string) {
    super();
  }

  override eq(other: PropertyUnit): boolean {
    return this.unit === other.unit;
  }

  toDOM(): HTMLElement {
    const unit = document.createElement("span");
    unit.className = "cm-property-unit";
    unit.contentEditable = "false";
    unit.textContent = ` // ${this.unit}`;
    return unit;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class PropertyChoiceSelect extends WidgetType {
  private closePreviewMenu: (() => void) | null = null;

  constructor(
    private readonly span: PropertyCodeSpan,
    private readonly enabled: boolean,
    private readonly optionEnabled: readonly boolean[],
    private readonly read: () => Props,
  ) {
    super();
  }

  override eq(other: PropertyChoiceSelect): boolean {
    return (
      this.span.field.path === other.span.field.path &&
      this.span.field.label === other.span.field.label &&
      this.span.field.help === other.span.field.help &&
      JSON.stringify(this.span.field.options) ===
        JSON.stringify(other.span.field.options) &&
      this.span.value === other.span.value &&
      this.enabled === other.enabled &&
      JSON.stringify(this.optionEnabled) === JSON.stringify(other.optionEnabled)
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const picker = document.createElement("span");
    picker.className = "cm-netlist-target-picker";
    picker.contentEditable = "false";
    picker.dataset.disabled = String(!this.enabled);
    const label = this.span.field.label;
    picker.title = this.enabled
      ? (this.span.field.help ?? `Choose ${label.toLowerCase()}`)
      : `Fix the property JSON before changing ${label.toLowerCase()}`;
    const arrow = document.createElement("span");
    arrow.className = "cm-netlist-target-arrow";
    arrow.setAttribute("aria-hidden", "true");

    const options = this.span.field.options ?? [];
    const applyOption = (value: string): void => {
      const option = options.find((item) => String(item.value) === value);
      if (!option) return;
      const changes = editorChanges(view.state.doc.toString(), this.read(), {
        [this.span.field.path]: option.value,
      });
      if (changes.length)
        view.dispatch({ changes, userEvent: "input.property-control" });
    };
    const netControl =
      this.span.field.path === "control.positiveNetId" ||
      this.span.field.path === "control.negativeNetId" ||
      this.span.field.path.startsWith("supplies.");
    if (netControl || options.some((option) => option.preview)) {
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "cm-netlist-target-select";
      trigger.disabled = !this.enabled;
      trigger.setAttribute(
        "aria-label",
        netControl ? `${label} options` : `Show ${label} previews`,
      );
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");
      const togglePreviewMenu = async () => {
        if (this.closePreviewMenu) {
          this.closePreviewMenu();
          return;
        }
        const { showPropertyOptionPreviewMenu } =
          await import("./property-option-preview-menu");
        if (!trigger.isConnected) return;
        trigger.setAttribute("aria-expanded", "true");
        this.closePreviewMenu = showPropertyOptionPreviewMenu({
          anchor: trigger,
          label,
          options,
          optionEnabled: this.optionEnabled,
          value: this.span.value,
          onSelect: applyOption,
          ...(netControl
            ? {
                onPreview: (value: string | null) =>
                  this.read().onPreviewControlNet?.(
                    value === null
                      ? null
                      : (options.find((option) => option.value === value)
                          ?.previewNetId ??
                          (value || null)),
                  ),
              }
            : {}),
          onClose: () => {
            trigger.setAttribute("aria-expanded", "false");
            this.closePreviewMenu = null;
          },
        });
      };
      trigger.addEventListener("click", () => void togglePreviewMenu());
      picker.append(arrow, trigger);
      return picker;
    }

    const select = document.createElement("select");
    select.className = "cm-netlist-target-select";
    select.contentEditable = "false";
    select.setAttribute(
      "aria-label",
      this.span.field.path === "netlistTarget"
        ? "Target netlist options"
        : `${label} options`,
    );
    select.disabled = !this.enabled;
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const [index, option] of options.entries()) {
      const element = document.createElement("option");
      element.value = String(option.value);
      element.textContent = option.label;
      element.disabled = !this.optionEnabled[index];
      if (option.source) {
        let group = groups.get(option.source);
        if (!group) {
          group = document.createElement("optgroup");
          group.label = option.source;
          groups.set(option.source, group);
          select.append(group);
        }
        group.append(element);
      } else select.append(element);
    }
    if (!options.some((option) => option.value === this.span.value)) {
      const authored = document.createElement("option");
      authored.value = String(this.span.value);
      authored.textContent = String(this.span.value);
      select.append(authored);
    }
    select.value = String(this.span.value);
    select.addEventListener("change", () => applyOption(select.value));
    // The JSON already shows the name. Keep the native, keyboard-accessible
    // menu over a compact arrow instead of displaying its value a second time.
    picker.append(arrow, select);
    return picker;
  }

  override destroy(): void {
    this.closePreviewMenu?.();
    this.closePreviewMenu = null;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/** A short read-only note beside an inline control. */
class InlineNoteWidget extends WidgetType {
  constructor(
    private readonly text: string,
    private readonly title: string,
  ) {
    super();
  }

  override eq(other: InlineNoteWidget): boolean {
    return other.text === this.text && other.title === this.title;
  }

  toDOM(): HTMLElement {
    const note = document.createElement("span");
    note.className = "cm-property-inline-note";
    note.contentEditable = "false";
    note.textContent = this.text;
    note.title = this.title;
    return note;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class DisplayToggleWidget extends WidgetType {
  constructor(
    private readonly path: string,
    private readonly label: string,
    private readonly checked: boolean | "mixed",
    private readonly disabled: boolean,
    private readonly read: () => Props,
  ) {
    super();
  }

  override eq(other: DisplayToggleWidget): boolean {
    return (
      other.path === this.path &&
      other.checked === this.checked &&
      other.disabled === this.disabled
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const toggle = document.createElement("span");
    toggle.className = "cm-property-inline-toggle";
    toggle.contentEditable = "false";
    toggle.setAttribute("role", "switch");
    const swapsPolarity =
      this.path === "appearance.inputsSwapped" ||
      this.path === "appearance.outputsSwapped";
    toggle.setAttribute(
      "aria-label",
      swapsPolarity
        ? `Swap the + and - ${this.label}`
        : this.path === "appearance.inputPolarity"
          ? "Toggle input polarity marks"
          : `Toggle ${this.label} visibility`,
    );
    toggle.setAttribute(
      "aria-checked",
      String(this.checked === "mixed" ? false : this.checked),
    );
    toggle.dataset.mixed = String(this.checked === "mixed");
    toggle.setAttribute("aria-disabled", String(this.disabled));
    toggle.tabIndex = this.disabled ? -1 : 0;
    toggle.title = this.disabled
      ? `Fix the property JSON before changing ${
          swapsPolarity
            ? `${this.label} polarity`
            : this.path === "appearance.inputPolarity"
              ? "input polarity marks"
              : "visibility"
        }`
      : `${
          this.path === "appearance.inputPolarity"
            ? "Input polarity marks"
            : this.label === "visual annotation"
              ? "Visual annotation"
              : this.label === "value"
                ? "Value"
                : this.path === "appearance.supplyPins"
                  ? "Supply pins"
                  : this.label
        } · ${
          this.checked === "mixed"
            ? "Mixed"
            : swapsPolarity
              ? this.checked
                ? "Swapped"
                : "Default"
              : this.checked
                ? "Shown"
                : "Hidden"
        }`;
    const apply = (): void => {
      if (this.disabled) return;
      const source = view.state.doc.toString();
      const current = editorSpans(source, this.read()).find(
        ({ field }) => field.path === this.path,
      );
      if (
        !current ||
        (typeof current.value !== "boolean" && current.value !== "")
      )
        return;
      const changes = editorChanges(source, this.read(), {
        [this.path]: current.value === true ? false : true,
      });
      if (changes.length !== 1) return;
      view.dispatch({ changes, userEvent: "input.property-toggle" });
    };
    toggle.addEventListener("click", apply);
    toggle.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        apply();
      }
    });
    return toggle;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class InternalMarkWidget extends WidgetType {
  constructor(
    private readonly value: string,
    private readonly disabled: boolean,
    private readonly read: () => Props,
  ) {
    super();
  }

  override eq(other: InternalMarkWidget): boolean {
    return other.value === this.value && other.disabled === this.disabled;
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("span");
    const empty = this.value === NO_INTERNAL_MARK;
    button.className = "cm-property-inline-placement cm-property-inline-mark";
    button.contentEditable = "false";
    button.dataset.empty = String(empty);
    button.setAttribute("role", "button");
    button.setAttribute(
      "aria-label",
      empty ? "Use A internal mark" : "Remove internal mark",
    );
    button.setAttribute("aria-disabled", String(this.disabled));
    button.tabIndex = this.disabled ? -1 : 0;
    button.textContent = empty ? "A" : "×";
    button.title = this.disabled
      ? "Fix the property JSON before changing the internal mark"
      : empty
        ? "Internal mark · Use A"
        : `Internal mark · ${this.value} · Remove`;
    const apply = (): void => {
      if (this.disabled) return;
      const source = view.state.doc.toString();
      const current = editorSpans(source, this.read()).find(
        ({ field }) => field.path === "appearance.internalMark",
      );
      if (!current || typeof current.value !== "string") return;
      const changes = editorChanges(source, this.read(), {
        "appearance.internalMark":
          current.value === NO_INTERNAL_MARK ? "A" : NO_INTERNAL_MARK,
      });
      if (changes.length !== 1) return;
      view.dispatch({ changes, userEvent: "input.property-internal-mark" });
    };
    button.addEventListener("click", apply);
    button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        apply();
      }
    });
    return button;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class PlacementActionWidget extends WidgetType {
  constructor(
    private readonly path: string,
    private readonly action:
      "rotation" | "mirror-left-right" | "mirror-top-bottom",
    private readonly value: unknown,
    private readonly disabled: boolean,
    private readonly read: () => Props,
  ) {
    super();
  }

  override eq(other: PlacementActionWidget): boolean {
    return (
      other.path === this.path &&
      other.action === this.action &&
      other.value === this.value &&
      other.disabled === this.disabled
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("span");
    button.className = "cm-property-inline-placement";
    button.contentEditable = "false";
    button.dataset.action = this.action;
    button.setAttribute("role", "button");
    button.setAttribute(
      "aria-label",
      this.action === "rotation"
        ? "Rotate clockwise 90 degrees"
        : this.action === "mirror-left-right"
          ? "Mirror left to right"
          : "Mirror top to bottom",
    );
    button.setAttribute("aria-disabled", String(this.disabled));
    button.tabIndex = this.disabled ? -1 : 0;
    button.title = this.disabled
      ? "Fix the property JSON before changing placement"
      : this.action === "rotation"
        ? `Rotate clockwise 90° · current ${String(this.value)}°`
        : this.action === "mirror-left-right"
          ? "Mirror left/right · Shift+R"
          : "Mirror top/bottom · Ctrl+R";
    if (this.action !== "rotation")
      button.append(
        mirrorActionIcon(this.action === "mirror-top-bottom" ? 90 : 0),
      );
    const apply = (): void => {
      if (this.disabled) return;
      const source = view.state.doc.toString();
      const current = editorSpans(source, this.read()).find(
        ({ field }) => field.path === this.path,
      );
      if (!current) return;
      if (this.action === "rotation") {
        const index = ROTATION_OPTIONS.findIndex(
          ({ value }) => value === current.value,
        );
        if (index < 0) return;
        const next =
          ROTATION_OPTIONS[(index + 2) % ROTATION_OPTIONS.length]!.value;
        const changes = editorChanges(source, this.read(), {
          [this.path]: next,
        });
        if (changes.length !== 1) return;
        view.dispatch({ changes, userEvent: "input.property-placement" });
      } else {
        const changes = editorReflected(
          source,
          this.read(),
          this.action === "mirror-left-right" ? "left-right" : "top-bottom",
        );
        if (changes.length !== 1) return;
        view.dispatch({ changes, userEvent: "input.property-placement" });
      }
    };
    button.addEventListener("click", apply);
    button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        apply();
      }
    });
    return button;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/** One canonical double arrow; the vertical control is the same geometry rotated. */
function mirrorActionIcon(rotation: 0 | 90): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.classList.add("cm-property-inline-mirror-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const group = document.createElementNS(namespace, "g");
  if (rotation) group.setAttribute("transform", "rotate(90 8 8)");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute(
    "d",
    "M 2.5 8 H 13.5 M 5.5 5 L 2.5 8 L 5.5 11 M 10.5 5 L 13.5 8 L 10.5 11",
  );
  group.append(path);
  svg.append(group);
  return svg;
}

class ForegroundColorWidget extends WidgetType {
  constructor(
    private readonly path: string,
    private readonly label: string,
    private readonly color: string,
    private readonly inherited: boolean,
    private readonly mixed: boolean,
    private readonly disabled: boolean,
    private readonly read: () => Props,
  ) {
    super();
  }

  override eq(other: ForegroundColorWidget): boolean {
    return (
      other.path === this.path &&
      other.label === this.label &&
      other.color === this.color &&
      other.inherited === this.inherited &&
      other.mixed === this.mixed &&
      other.disabled === this.disabled
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("span");
    button.className = "cm-property-inline-color";
    button.dataset.colorPath = this.path;
    button.contentEditable = "false";
    button.setAttribute("role", "button");
    button.setAttribute("aria-label", `Edit ${this.label.toLowerCase()} color`);
    button.setAttribute("aria-disabled", String(this.disabled));
    button.tabIndex = this.disabled ? -1 : 0;
    button.title = this.disabled
      ? `Fix the property JSON before changing ${this.label.toLowerCase()} color`
      : this.mixed
        ? `${this.label} color · Mixed`
        : this.inherited
          ? `${this.label} color · ${this.path === "appearance.fillColor" ? "Transparent" : `Auto (${this.color})`}`
          : `${this.label} color · ${this.color}`;
    button.dataset.inherited = this.inherited ? "true" : "false";
    button.dataset.mixed = this.mixed ? "true" : "false";
    button.style.setProperty("--component-inline-color", this.color);
    button.addEventListener("click", () => {
      if (!this.disabled)
        showForegroundColorPopover(
          view,
          this.read,
          button,
          this.path,
          this.label,
        );
    });
    button.addEventListener("keydown", (event) => {
      if (!this.disabled && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        showForegroundColorPopover(
          view,
          this.read,
          button,
          this.path,
          this.label,
        );
      }
    });
    return button;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function showForegroundColorPopover(
  view: EditorView,
  read: () => Props,
  anchor: HTMLElement,
  path: string,
  labelText: string,
): void {
  document
    .querySelectorAll(".component-property-color-popover")
    .forEach((element) => element.remove());

  const span = editorSpans(view.state.doc.toString(), read()).find(
    ({ field }) => field.path === path,
  );
  if (!span) return;

  let parsed: "auto" | `#${string}`;
  const mixed = span.value === "" && read().adapter?.mixedValues === true;
  try {
    parsed = mixed ? "auto" : parseCanvasColor(span.value, path);
  } catch {
    return;
  }
  const inherited = parsed === "auto";
  const effective = inherited
    ? path === "appearance.fillColor"
      ? "#ffffff"
      : read().defaultForeground
    : parsed;
  const channels = colorToRgb(effective);
  const popover = document.createElement("div");
  popover.className = "component-property-color-popover";
  popover.setAttribute("popover", "auto");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", `${labelText} color settings`);
  popover.style.setProperty("--component-inline-color", effective);

  const close = (): void => {
    if (popover.matches(":popover-open")) popover.hidePopover();
    else popover.remove();
  };
  const apply = (value: [number, number, number] | "auto"): void => {
    const changes = editorChanges(view.state.doc.toString(), read(), {
      [path]: value,
    });
    if (changes.length !== 1) return;
    view.dispatch({ changes, userEvent: "input.property-color" });
  };

  const header = document.createElement("header");
  const title = document.createElement("strong");
  title.textContent = `${labelText} color`;
  const current = document.createElement("span");
  current.textContent = mixed
    ? "Mixed"
    : inherited
      ? path === "appearance.fillColor"
        ? "Transparent"
        : `Auto · ${effective}`
      : effective;
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "component-property-color-popover-close";
  closeButton.setAttribute(
    "aria-label",
    `Close ${labelText.toLowerCase()} color settings`,
  );
  closeButton.textContent = "×";
  closeButton.addEventListener("click", close);
  header.append(title, current, closeButton);

  const presets = document.createElement("div");
  presets.className = "component-property-color-popover-presets";
  presets.setAttribute("aria-label", `${labelText} presets`);
  for (const preset of LINE_COLOR_PRESETS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "component-property-color-popover-swatch";
    button.setAttribute(
      "aria-label",
      `Use ${preset.label} for ${labelText.toLowerCase()}`,
    );
    button.setAttribute(
      "aria-pressed",
      String(!mixed && !inherited && effective.toLowerCase() === preset.value),
    );
    button.title = `${preset.label} · ${preset.value}`;
    button.style.setProperty("--component-swatch-color", preset.value);
    const fill = document.createElement("span");
    fill.setAttribute("aria-hidden", "true");
    button.append(fill);
    button.addEventListener("click", () => {
      apply(colorToRgb(preset.value));
      close();
    });
    presets.append(button);
  }

  const custom = document.createElement("div");
  custom.className = "component-property-color-popover-custom";
  const rgb = document.createElement("div");
  rgb.className = "component-property-color-popover-rgb";
  rgb.setAttribute("aria-label", `${labelText} custom RGB`);
  const label = document.createElement("label");
  label.textContent = "RGB";
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "decimal";
  input.value = `[${channels.join(",")}]`;
  input.placeholder = "[220,38,38]";
  input.setAttribute("aria-label", `${labelText} RGB`);
  input.addEventListener("input", () => {
    const next = parseRgbTuple(input.value);
    input.setAttribute("aria-invalid", String(next === null));
    if (!next) return;
    channels.splice(0, channels.length, ...next);
    apply(next);
  });
  input.addEventListener("change", () => {
    input.value = `[${channels.join(",")}]`;
    input.setAttribute("aria-invalid", "false");
  });
  label.append(input);
  rgb.append(label);
  custom.append(rgb);
  const reset = document.createElement("button");
  reset.type = "button";
  reset.textContent = path === "appearance.fillColor" ? "Transparent" : "Auto";
  reset.setAttribute("aria-label", `Reset ${labelText.toLowerCase()} color`);
  reset.addEventListener("click", () => {
    apply("auto");
    close();
  });
  popover.append(header, presets, custom);
  popover.append(reset);
  // The settings follow their swatch while open (#2181): a resized or
  // rotated window, or a scrolled panel, places them again; a swatch
  // scrolled out of sight closes them. An edit redraws the swatch, so it is
  // found again by its path.
  let frame = 0;
  let followed = anchor;
  const place = (): void => {
    frame = 0;
    if (!popover.isConnected) return stopFollowing();
    const swatch = followed.isConnected
      ? followed
      : view.dom.querySelector<HTMLElement>(
          `[data-color-path="${CSS.escape(path)}"]`,
        );
    if (swatch) followed = swatch;
    const box = popover.getBoundingClientRect();
    const placement = swatch
      ? colorPopoverPlacement({
          anchor: swatch.getBoundingClientRect(),
          size: { width: box.width, height: box.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          visible: visibleArea(swatch),
        })
      : null;
    if (!placement) return close();
    popover.style.left = `${placement.left}px`;
    popover.style.top = `${placement.top}px`;
    popover.style.visibility = "visible";
  };
  const schedule = (): void => {
    frame ||= requestAnimationFrame(place);
  };
  const stopFollowing = (): void => {
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    window.visualViewport?.removeEventListener("resize", schedule);
  };
  popover.addEventListener("toggle", () => {
    if (popover.matches(":popover-open")) return;
    stopFollowing();
    popover.remove();
  });
  document.body.append(popover);
  popover.style.visibility = "hidden";
  popover.showPopover();
  place();
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  window.visualViewport?.addEventListener("resize", schedule);
}

/** The part of the viewport a swatch's scrolling ancestors show. */
function visibleArea(element: HTMLElement): ScreenBox {
  const area = {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };
  for (
    let parent = element.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const rect = parent.getBoundingClientRect();
    area.left = Math.max(area.left, rect.left);
    area.top = Math.max(area.top, rect.top);
    area.right = Math.min(area.right, rect.right);
    area.bottom = Math.min(area.bottom, rect.bottom);
  }
  return area;
}

function parseRgbTuple(source: string): [number, number, number] | null {
  let normalized = source.trim().replace(/^rgb\s*=\s*/iu, "");
  if (normalized.startsWith("[") !== normalized.endsWith("]")) return null;
  if (normalized.startsWith("[")) normalized = normalized.slice(1, -1);
  const parts = normalized.split(",");
  if (parts.length !== 3 || parts.some((value) => value.trim() === ""))
    return null;
  const values = parts.map((value) => Number(value.trim()));
  if (
    values.length !== 3 ||
    values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  )
    return null;
  return values as [number, number, number];
}
