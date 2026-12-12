import { useLayoutEffect, useState, type RefObject } from "react";

/** Keep the same image or rows mounted, including scroll position and selection. */
export function useReviewExpansion(panel: RefObject<HTMLElement | null>) {
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!expanded || !element) return;
    element.popover = "manual";
    element.showPopover();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExpanded(false);
        event.preventDefault();
      }
      event.stopPropagation();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      element.hidePopover();
      element.removeAttribute("popover");
    };
  }, [expanded, panel]);
  return { expanded, setExpanded };
}
