import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import type { SchematicDocument } from "@icm/model";
import "./visual-export.css";

export function useSchematicPrint(
  drawing: SchematicDocument,
  {
    preparePrint,
    printFallback,
  }: { preparePrint: () => Promise<string>; printFallback: () => string },
  report: (message: string) => void,
) {
  const currentDrawing = useRef(drawing);
  const prepared = useRef<
    { drawing: SchematicDocument; svg: string } | undefined
  >(undefined);
  const busy = useRef(false);
  useLayoutEffect(() => {
    currentDrawing.current = drawing;
  }, [drawing]);

  const print = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const svg = await preparePrint();
      if (currentDrawing.current !== drawing) {
        report(
          "Drawing changed while preparing print. Print again to use the latest version.",
        );
        return;
      }
      prepared.current = { drawing, svg };
      window.print();
    } catch (error) {
      report(
        error instanceof Error
          ? error.message
          : "Drawing could not be prepared for print",
      );
    } finally {
      busy.current = false;
    }
  };
  const startPrint = useEffectEvent(() => void print());
  const printSvg = useEffectEvent(() =>
    prepared.current?.drawing === drawing
      ? prepared.current.svg
      : printFallback(),
  );
  const printFailure = useEffectEvent(report);

  useEffect(() => {
    let sheet: HTMLElement | undefined;
    const removeSheet = () => {
      sheet?.remove();
      sheet = undefined;
    };
    const prepareSheet = () => {
      removeSheet();
      sheet = document.createElement("section");
      sheet.className = "schematic-print-sheet";
      try {
        const svg = printSvg();
        if (svg.includes('data-role="formula-pending"'))
          throw new Error(
            "Drawing is still preparing. Use File → Print drawing… to print it when ready.",
          );
        // Formal SVG is serialized by the renderer with escaped document text.
        sheet.innerHTML = svg;
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Drawing could not be prepared for print";
        sheet.textContent = message;
        printFailure(message);
      }
      document.body.append(sheet);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "p"
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) startPrint();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("beforeprint", prepareSheet);
    window.addEventListener("afterprint", removeSheet);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("beforeprint", prepareSheet);
      window.removeEventListener("afterprint", removeSheet);
      removeSheet();
    };
  }, []);
  return print;
}
