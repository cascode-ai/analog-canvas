import type { SymbolDefinition, SymbolVariant } from "./schema.js";

/** Canvas contacts, including pins drawn at the variant's alternative position. */
export function drawnPinNames(resolved: {
  definition: SymbolDefinition;
  variant?: SymbolVariant;
}): string[] {
  const hidden = new Set(resolved.variant?.hiddenPinNames);
  for (const pin of resolved.variant?.auxiliaryPins ?? [])
    hidden.delete(pin.name);
  return resolved.definition.pins
    .filter(
      (pin) =>
        pin.presentation.visibility !== "implicit" && !hidden.has(pin.name),
    )
    .map((pin) => pin.name);
}

/** Contacts exposed by authored artwork before its graphical pins are mapped to formals. */
export function drawnArtworkPins(
  definition: SymbolDefinition,
  variantId?: string,
): Set<string> {
  const variant = definition.variants.find(
    (item) => item.id === (variantId ?? definition.defaultVariantId),
  );
  return new Set(
    drawnPinNames({ definition, ...(variant ? { variant } : {}) }),
  );
}
