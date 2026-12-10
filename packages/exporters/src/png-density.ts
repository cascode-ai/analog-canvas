const PHYS = 0x70485973; // pHYs
const IDAT = 0x49444154;
const HEADER_END = 33; // Signature and IHDR.
const CHUNK_OVERHEAD = 12;
const METRES_PER_INCH = 0.0254;

export function planPngDensity(dpi: number) {
  const pixelsPerMetre = Math.min(
    0xffffffff,
    Math.max(1, Math.round(dpi / METRES_PER_INCH)),
  );
  return { pixelsPerMetre, dpi: pixelsPerMetre * METRES_PER_INCH };
}

/** Replace the canvas's print density with a square-pixel density in metres. */
export function withPngDpi(png: Uint8Array, dpi: number): Uint8Array {
  const data = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let start = HEADER_END;
  let end = start;
  for (let offset = HEADER_END; offset + CHUNK_OVERHEAD <= png.length;) {
    const type = data.getUint32(offset + 4);
    if (type === IDAT) break;
    const next = offset + CHUNK_OVERHEAD + data.getUint32(offset);
    if (type === PHYS) {
      start = offset;
      end = next;
      break;
    }
    offset = next;
  }

  const chunk = new Uint8Array(21);
  const density = new DataView(chunk.buffer);
  const { pixelsPerMetre } = planPngDensity(dpi);
  density.setUint32(0, 9);
  density.setUint32(4, PHYS);
  density.setUint32(8, pixelsPerMetre);
  density.setUint32(12, pixelsPerMetre);
  density.setUint8(16, 1); // Metres.
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, 17)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  density.setUint32(17, ~crc);

  const result = new Uint8Array(png.length - (end - start) + chunk.length);
  result.set(png.subarray(0, start));
  result.set(chunk, start);
  result.set(png.subarray(end), start + chunk.length);
  return result;
}
