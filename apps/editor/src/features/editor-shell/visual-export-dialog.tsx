import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DEFAULT_EXPORT_SCALE,
  DEFAULT_FORMAL_EXPORT_MARGIN,
  PNG_REFERENCE_DPI,
  planPngDensity,
  planPngRaster,
  type FormalExportSource,
} from "@icm/exporters";
import type { SchematicDocument } from "@icm/model";
import { visualClipboardObjectIds } from "../clipboard/visual-clipboard";
import type { VisualSelection } from "../selection/visual-selection";
import type { createEditorFileCommands } from "./editor-file-commands";
import type {
  VisualExportFormat,
  VisualExportSourceOptions,
} from "./editor-export-commands";
import "./visual-export.css";

type Background = NonNullable<VisualExportSourceOptions["background"]>;
type PngSize = "default" | "width" | "scale" | "dpi";
type Preview = {
  options: VisualExportSourceOptions;
  source?: FormalExportSource;
  error?: string;
};

export function VisualExportDialog({
  document,
  selection,
  commands,
  onClose,
}: {
  document: SchematicDocument;
  selection: VisualSelection;
  commands: ReturnType<typeof createEditorFileCommands>["visualExport"];
  onClose(): void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState<VisualExportFormat>("png");
  const [background, setBackground] = useState<Background>("white");
  const [margin, setMargin] = useState(String(DEFAULT_FORMAL_EXPORT_MARGIN));
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [size, setSize] = useState<PngSize>("default");
  const [width, setWidth] = useState("");
  const [scale, setScale] = useState(String(DEFAULT_EXPORT_SCALE));
  const [dpi, setDpi] = useState("300");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const selected = useMemo(
    () => visualClipboardObjectIds(document, selection),
    [document, selection],
  );
  const options = useMemo<VisualExportSourceOptions | null>(() => {
    const value = Number(margin);
    if (!margin.trim() || !Number.isFinite(value) || value < 0) return null;
    if (selectedOnly && !selected.size) return null;
    return {
      margin: value,
      background,
      ...(selectedOnly ? { objectIds: selected } : {}),
    };
  }, [background, margin, selected, selectedOnly]);
  const prepare = useEffectEvent(commands.prepare);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (!options) return;
    let current = true;
    void prepare(options).then(
      (source) => {
        if (current) setPreview({ options, source });
      },
      (error: unknown) => {
        if (current)
          setPreview({
            options,
            error: error instanceof Error ? error.message : String(error),
          });
      },
    );
    return () => {
      current = false;
    };
  }, [options]);

  const source = preview?.options === options ? preview.source : undefined;
  const sourceError = preview?.options === options ? preview.error : undefined;
  const scales: Record<PngSize, number> = {
    default: DEFAULT_EXPORT_SCALE,
    scale: Number(scale),
    width: Number(width) / (source?.bounds.width ?? 1),
    dpi: Number(dpi) / PNG_REFERENCE_DPI,
  };
  const requestedScale = scales[size];
  const validSize =
    format !== "png" ||
    size === "default" ||
    (Number.isFinite(requestedScale) &&
      requestedScale > 0 &&
      (size !== "width" || Number.isSafeInteger(Number(width))) &&
      (size !== "dpi" || Number.isSafeInteger(Number(dpi))));
  const raster =
    source && format === "png" && validSize
      ? planPngRaster(source.bounds, requestedScale, { fitToLimits: true })
      : undefined;
  const outputDpi =
    raster && size === "dpi" ? raster.scale * PNG_REFERENCE_DPI : undefined;
  const densityLabel =
    outputDpi === undefined
      ? undefined
      : raster?.reduced
        ? `≈ ${Number(planPngDensity(outputDpi).dpi.toPrecision(4))}`
        : String(Number(dpi));

  return (
    <dialog
      ref={dialog}
      className="visual-export-dialog"
      aria-labelledby={title}
      onClose={onClose}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!source || !validSize || saving) return;
          setSaving(true);
          setFailure(null);
          void commands
            .save(format, source, {
              ...(outputDpi === undefined
                ? { scale: requestedScale }
                : { dpi: Number(dpi) }),
              fitToLimits: size === "default" || raster?.reduced === true,
              transparent: background === "transparent",
            })
            .then((saved) => {
              if (saved) dialog.current?.close();
            })
            .catch((error: unknown) => {
              setFailure(
                error instanceof Error ? error.message : String(error),
              );
            })
            .finally(() => setSaving(false));
        }}
      >
        <h2 id={title}>Export options</h2>
        <fieldset disabled={saving}>
          <label>
            Format
            <select
              value={format}
              onChange={(event) =>
                setFormat(event.target.value as VisualExportFormat)
              }
            >
              <option value="png">PNG</option>
              <option value="svg">SVG</option>
              <option value="pdf">PDF</option>
            </select>
          </label>
          <label>
            Scope
            <select
              value={selectedOnly ? "selection" : "cell"}
              onChange={(event) =>
                setSelectedOnly(event.target.value === "selection")
              }
            >
              <option value="cell">Current Cell</option>
              <option value="selection" disabled={!selected.size}>
                Selected objects
              </option>
            </select>
          </label>
          <label>
            Background
            <select
              value={background}
              onChange={(event) =>
                setBackground(event.target.value as Background)
              }
            >
              <option value="white">White</option>
              <option value="transparent">Transparent</option>
              <option value="document">Drawing background</option>
            </select>
          </label>
          <label>
            Margin (drawing units)
            <input
              type="number"
              min="0"
              step="any"
              value={margin}
              onChange={(event) => setMargin(event.target.value)}
            />
          </label>
          {format === "png" ? (
            <>
              <label>
                PNG size
                <select
                  value={size}
                  onChange={(event) => setSize(event.target.value as PngSize)}
                >
                  <option value="default">Default (3×)</option>
                  <option value="width">By width</option>
                  <option value="scale">By scale</option>
                  <option value="dpi">By DPI</option>
                </select>
              </label>
              {size === "width" ? (
                <label>
                  Width (px)
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={width}
                    onChange={(event) => setWidth(event.target.value)}
                  />
                </label>
              ) : null}
              {size === "scale" ? (
                <label>
                  Scale
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={scale}
                    onChange={(event) => setScale(event.target.value)}
                  />
                </label>
              ) : null}
              {size === "dpi" ? (
                <label>
                  DPI
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={dpi}
                    onChange={(event) => setDpi(event.target.value)}
                  />
                </label>
              ) : null}
            </>
          ) : null}
        </fieldset>
        {raster ? (
          <output aria-label="Output size">
            {raster.width} × {raster.height} px
            {densityLabel === undefined ? "" : ` · ${densityLabel} DPI`}
            {raster.reduced ? " · maximum size" : ""}
          </output>
        ) : null}
        {options && !source && !sourceError ? (
          <p role="status">Measuring drawing…</p>
        ) : null}
        {sourceError || failure ? (
          <p role="alert">{failure ?? sourceError}</p>
        ) : null}
        <footer>
          <button
            type="button"
            disabled={saving}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button type="submit" disabled={!source || !validSize || saving}>
            {saving
              ? "Exporting…"
              : raster?.reduced && size !== "default"
                ? "Export at maximum size"
                : "Export"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
