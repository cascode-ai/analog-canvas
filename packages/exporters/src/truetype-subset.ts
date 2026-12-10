export type ReadSubsetWasm = () => Promise<BufferSource | WebAssembly.Module>;

interface SubsetExports {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(pointer: number): void;
  hb_blob_create(
    data: number,
    length: number,
    mode: number,
    user: number,
    destroy: number,
  ): number;
  hb_blob_destroy(blob: number): void;
  hb_blob_get_data(blob: number, length: number): number;
  hb_blob_get_length(blob: number): number;
  hb_face_create(blob: number, index: number): number;
  hb_face_destroy(face: number): void;
  hb_face_reference_blob(face: number): number;
  hb_set_add(set: number, codepoint: number): void;
  hb_subset_input_create_or_fail(): number;
  hb_subset_input_destroy(input: number): void;
  hb_subset_input_unicode_set(input: number): number;
  hb_subset_input_set(input: number, which: number): number;
  hb_subset_input_set_flags(input: number, flags: number): void;
  hb_subset_or_fail(face: number, input: number): number;
}

const HB_SUBSET_FLAGS_NO_HINTING = 0x1;
const HB_SUBSET_FLAGS_NO_LAYOUT_CLOSURE = 0x200;
const SUBSET_FLAGS =
  HB_SUBSET_FLAGS_NO_HINTING | HB_SUBSET_FLAGS_NO_LAYOUT_CLOSURE;
const HB_SUBSET_SETS_DROP_TABLE_TAG = 3;
/** Tables a browser does not read to draw the text: math layout, signatures. */
const DROPPED_TABLES = ["MATH", "DSIG", "meta", "BASE", "JSTF"];
const tableTag = (tag: string) =>
  [...tag].reduce(
    (value, character) => value * 256 + character.charCodeAt(0),
    0,
  );

const instances = new WeakMap<ReadSubsetWasm, Promise<SubsetExports>>();

async function subsetter(readWasm: ReadSubsetWasm): Promise<SubsetExports> {
  let instance = instances.get(readWasm);
  if (!instance) {
    instance = readWasm().then(async (wasm) => {
      const compiled =
        wasm instanceof WebAssembly.Module
          ? wasm
          : await WebAssembly.compile(wasm);
      const made = await WebAssembly.instantiate(compiled, {});
      return made.exports as unknown as SubsetExports;
    });
    instances.set(readWasm, instance);
    instance.catch(() => instances.delete(readWasm));
  }
  return instance;
}

/** The font holding only `codepoints`, as a TrueType file. */
export async function subsetTrueTypeFont(
  readWasm: ReadSubsetWasm,
  font: Uint8Array,
  codepoints: Iterable<number>,
  format: "svg" | "pdf",
): Promise<Uint8Array> {
  const hb = await subsetter(readWasm);
  const pointer = hb.malloc(font.byteLength);
  if (!pointer) throw new Error("HarfBuzz could not allocate font bytes");
  let face = 0;
  let input = 0;
  let subset = 0;
  try {
    new Uint8Array(hb.memory.buffer).set(font, pointer);
    // HB_MEMORY_MODE_WRITABLE: HarfBuzz may use the copy as it is.
    const blob = hb.hb_blob_create(pointer, font.byteLength, 2, 0, 0);
    face = hb.hb_face_create(blob, 0);
    hb.hb_blob_destroy(blob);
    input = hb.hb_subset_input_create_or_fail();
    if (!input) throw new Error("HarfBuzz could not start a subset");
    const unicodes = hb.hb_subset_input_unicode_set(input);
    for (const codepoint of codepoints) hb.hb_set_add(unicodes, codepoint);
    // Keep the SVG subset compact. PDF fonts carry hints and layout alternates.
    if (format === "svg") hb.hb_subset_input_set_flags(input, SUBSET_FLAGS);
    const dropped = hb.hb_subset_input_set(
      input,
      HB_SUBSET_SETS_DROP_TABLE_TAG,
    );
    for (const tag of DROPPED_TABLES) hb.hb_set_add(dropped, tableTag(tag));
    subset = hb.hb_subset_or_fail(face, input);
    if (!subset) throw new Error("HarfBuzz could not subset the font");
    const result = hb.hb_face_reference_blob(subset);
    try {
      const data = hb.hb_blob_get_data(result, 0);
      const length = hb.hb_blob_get_length(result);
      return new Uint8Array(hb.memory.buffer, data, length).slice();
    } finally {
      hb.hb_blob_destroy(result);
    }
  } finally {
    if (subset) hb.hb_face_destroy(subset);
    if (input) hb.hb_subset_input_destroy(input);
    if (face) hb.hb_face_destroy(face);
    hb.free(pointer);
  }
}
