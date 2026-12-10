import { useEffect } from "react";

const modalSelector = '[aria-modal="true"], dialog:modal';

function isVisible(element: Element): boolean {
  return (
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === "visible"
  );
}

function stackingLevels(modal: HTMLElement): number[] {
  const levels: number[] = [];
  for (
    let element: HTMLElement | null = modal;
    element;
    element = element.parentElement
  ) {
    const zIndex = Number(getComputedStyle(element).zIndex);
    if (Number.isFinite(zIndex)) levels.unshift(zIndex);
  }
  return levels;
}

function topModal(): HTMLElement | undefined {
  const native =
    document.activeElement?.closest<HTMLElement>("dialog:modal") ??
    [...document.querySelectorAll<HTMLElement>("dialog:modal")].at(-1);
  if (native) return native;
  const visible = [
    ...document.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
  ].filter(isVisible);
  if (visible.length < 2) return visible[0];
  // Custom overlays have their own backdrop layers. A dirty-work guard over
  // Agent approval, for example, paints above the approval despite DOM order.
  return visible
    .map((modal) => ({ modal, levels: stackingLevels(modal) }))
    .sort((left, right) => {
      const length = Math.max(left.levels.length, right.levels.length);
      for (let i = 0; i < length; i++) {
        const difference = (left.levels[i] ?? 0) - (right.levels[i] ?? 0);
        if (difference) return difference;
      }
      return 0;
    })
    .at(-1)?.modal;
}

function canFocus(
  element: HTMLElement | SVGElement | null | undefined,
): boolean {
  return Boolean(
    element &&
    isVisible(element) &&
    !element.matches(":disabled") &&
    !element.closest("[inert]"),
  );
}

export function isEditorModalTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(modalSelector) !== null;
}

function tabStops(modal: HTMLElement): HTMLElement[] {
  return Array.from(
    modal.querySelectorAll<HTMLElement>(
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
    ),
  ).filter((element) => element.tabIndex >= 0 && canFocus(element));
}

/** Own keyboard focus across the loading, loaded and nested modal surfaces. */
export function useEditorModalFocus(): void {
  useEffect(() => {
    type FocusElement = HTMLElement | SVGElement;
    let outside: FocusElement | null = null;
    const stack: {
      modal: HTMLElement;
      opener: FocusElement | null;
      lastFocus: FocusElement | null;
    }[] = [];

    function focusModal(modal: HTMLElement, preferred?: FocusElement | null) {
      const initial = modal.querySelector<HTMLElement>(
        "[data-modal-initial-focus], [autofocus]",
      );
      const target =
        preferred && modal.contains(preferred) && canFocus(preferred)
          ? preferred
          : initial && canFocus(initial)
            ? initial
            : (tabStops(modal)[0] ?? modal);
      if (target === modal && !modal.hasAttribute("tabindex"))
        modal.tabIndex = -1;
      target.focus({ preventScroll: true });
    }

    function sync() {
      const next = topModal();
      const active = stack.at(-1);
      if (active?.modal === next) return;
      if (next) {
        const previous = stack.findIndex(({ modal }) => modal === next);
        if (previous >= 0) {
          const [closed] = stack.splice(previous + 1);
          if (
            document.activeElement === next ||
            !next.contains(document.activeElement)
          )
            focusModal(next, closed?.opener);
          return;
        }
        const replacing = active && !isVisible(active.modal);
        const opener = replacing
          ? active.opener
          : active
            ? active.lastFocus
            : outside;
        // A resolved chunk replaces its loading dialog in the same slot.
        if (replacing) stack.pop();
        stack.push({ modal: next, opener, lastFocus: null });
        if (!next.contains(document.activeElement)) focusModal(next);
        return;
      }
      const [first] = stack.splice(0);
      if (!first) return;
      const trigger = first.opener;
      const summary = trigger?.closest("details")?.querySelector("summary");
      const target = canFocus(trigger)
        ? trigger
        : canFocus(summary)
          ? summary
          : document.querySelector<SVGElement>(
              '[data-testid="schematic-canvas"]',
            );
      target?.focus({ preventScroll: true });
    }

    function onFocus(event: FocusEvent) {
      sync();
      const target = event.target;
      if (!(target instanceof HTMLElement || target instanceof SVGElement))
        return;
      const active = stack.at(-1);
      if (!active) {
        if (target !== document.body) outside = target;
      } else if (active.modal.contains(target)) {
        // A form can move focus to its own dialog to commit a field on blur.
        // Keep that field as the return target for a confirmation it opens.
        if (target !== active.modal || !active.lastFocus)
          active.lastFocus = target;
      } else {
        focusModal(active.modal, active.lastFocus);
      }
    }

    function onTab(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      sync();
      const active = stack.at(-1);
      if (!active) return;
      const stops = tabStops(active.modal);
      const index = stops.findIndex((stop) => stop === document.activeElement);
      const next = index + (event.shiftKey ? -1 : 1);
      if (index !== -1 && next >= 0 && next < stops.length) return;
      event.preventDefault();
      focusModal(active.modal, event.shiftKey ? stops.at(-1) : stops[0]);
    }

    // Lazy imports mount outside the originating click. Track those DOM
    // transitions while leaving ordinary drawing mutations alone.
    const observer = new MutationObserver((records) => {
      const active = stack.at(-1);
      const hasModal = (node: Node) =>
        node instanceof Element &&
        (node.matches(modalSelector) || node.querySelector(modalSelector));
      if (
        records.some((record) =>
          record.type === "attributes"
            ? record.target instanceof Element &&
              record.target.matches("dialog, [aria-modal]")
            : [...record.addedNodes].some(hasModal),
        ) ||
        (active && !active.modal.isConnected)
      )
        sync();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "hidden"],
    });
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onTab, true);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement || focused instanceof SVGElement)
      outside = focused === document.body ? null : focused;
    sync();
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onTab, true);
    };
  }, []);
}
