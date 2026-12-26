export interface RasterImageDimensions {
  width: number;
  height: number;
}

export const MAX_RASTER_IMAGE_BYTES = 8 * 1024 * 1024;

const MAX_DIMENSION = 32768;
const MAX_PIXELS = 268435456;

type MetadataResult =
  | { valid: false }
  | { valid: true; orientation: number | undefined };

export function isTrustedRasterImageDimensions(width: unknown, height: unknown): boolean {
  if (
    typeof width !== "number" || typeof height !== "number" ||
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION
  ) return false;
  return width * height <= MAX_PIXELS;
}

function u16be(b: Uint8Array, o: number): number {
  return b[o] * 256 + b[o + 1];
}

function u32be(b: Uint8Array, o: number): number {
  return b[o] * 0x1000000 + b[o + 1] * 0x10000 + b[o + 2] * 0x100 + b[o + 3];
}

function tiff16(b: Uint8Array, o: number, le: boolean): number {
  return le ? b[o] + b[o + 1] * 256 : u16be(b, o);
}

function tiff32(b: Uint8Array, o: number, le: boolean): number {
  return le
    ? b[o] + b[o + 1] * 0x100 + b[o + 2] * 0x10000 + b[o + 3] * 0x1000000
    : u32be(b, o);
}

function hasPrefix(b: Uint8Array, o: number, n: number, prefix: string): boolean {
  if (n < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (b[o + i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function parseExif(b: Uint8Array, start: number, length: number): MetadataResult {
  if (length < 8) return { valid: false };
  const a = b[start], c = b[start + 1];
  const le = a === 0x49 && c === 0x49;
  if (!le && !(a === 0x4d && c === 0x4d)) return { valid: false };
  if (tiff16(b, start + 2, le) !== 42) return { valid: false };

  const ifd = tiff32(b, start + 4, le);
  if (ifd < 8 || ifd > length - 2) return { valid: false };
  const count = tiff16(b, start + ifd, le);
  const entries = ifd + 2;
  const entriesLength = count * 12;
  if (entries > length - 4 || entriesLength > length - 4 - entries) {
    return { valid: false };
  }

  const next = tiff32(b, start + entries + entriesLength, le);
  if (next !== 0 && next > length - 2) return { valid: false };

  let orientation: number | undefined;
  let orientationSeen = false;
  for (let i = 0; i < count; i++) {
    const e = start + entries + i * 12;
    if (tiff16(b, e, le) !== 0x0112) continue;
    if (orientationSeen) return { valid: false };
    orientationSeen = true;
    if (tiff16(b, e + 2, le) !== 3 || tiff32(b, e + 4, le) !== 1) {
      return { valid: false };
    }
    orientation = tiff16(b, e + 8, le);
    if (orientation < 1 || orientation > 8) return { valid: false };
  }
  return { valid: true, orientation };
}

function localName(node: { localName: string | null; nodeName: string }): string {
  if (node.localName) return node.localName;
  const i = node.nodeName.lastIndexOf(":");
  return i < 0 ? node.nodeName : node.nodeName.slice(i + 1);
}

function parseXmp(b: Uint8Array, start: number, length: number): MetadataResult {
  if (typeof TextDecoder === "undefined" || typeof DOMParser === "undefined") {
    return { valid: false };
  }
  try {
    // subarray creates a bounded view without copying the XMP bytes.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(start, start + length));
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return { valid: false };

    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (
      !doc.documentElement ||
      doc.getElementsByTagName("parsererror").length !== 0
    ) return { valid: false };

    let orientation: number | undefined;
    const add = (raw: string | null): boolean => {
      if (raw === null) return false;
      const value = raw.trim();
      if (value.length !== 1) return false;
      const digit = value.charCodeAt(0);
      if (digit < 49 || digit > 56) return false;
      const n = digit - 48;
      if (orientation !== undefined && orientation !== n) return false;
      orientation = n;
      return true;
    };

    const elements = doc.getElementsByTagName("*");
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (localName(el).toLowerCase() === "orientation" && !add(el.textContent)) {
        return { valid: false };
      }
      for (let j = 0; j < el.attributes.length; j++) {
        const attr = el.attributes[j];
        if (localName(attr).toLowerCase() === "orientation" && !add(attr.value)) {
          return { valid: false };
        }
      }
    }
    return { valid: true, orientation };
  } catch {
    return { valid: false };
  }
}

function isSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf &&
    marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function parseJpeg(b: Uint8Array): RasterImageDimensions | undefined {
  const length = b.length;
  if (length < 4 || b[0] !== 0xff || b[1] !== 0xd8 ||
      b[length - 2] !== 0xff || b[length - 1] !== 0xd9) return undefined;

  const exifPrefix = "Exif\0\0";
  const xmpPrefix = "http://ns.adobe.com/xap/1.0/\0";
  let offset = 2, markers = 0, hasFrame = false;
  let width = 0, height = 0;
  let frameIds = new Set<number>();
  let exifSeen = false, xmpSeen = false;
  let exifOrientation: number | undefined, xmpOrientation: number | undefined;

  while (offset < length) {
    if (b[offset] !== 0xff) return undefined;
    while (offset < length && b[offset] === 0xff) offset++;
    if (offset >= length) return undefined;
    const marker = b[offset++];
    if (++markers > 4096) return undefined;
    if (marker === 0x01) continue;
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 ||
        (marker >= 0xd0 && marker <= 0xd7)) return undefined;

    if (offset > length - 2) return undefined;
    const segmentLength = u16be(b, offset);
    if (segmentLength < 2 || segmentLength > length - offset) return undefined;
    const data = offset + 2, dataLength = segmentLength - 2;
    const end = offset + segmentLength;

    if (isSof(marker)) {
      if (hasFrame || (marker !== 0xc0 && marker !== 0xc2) ||
          dataLength < 6 || b[data] !== 8) return undefined;
      const h = u16be(b, data + 1), w = u16be(b, data + 3), count = b[data + 5];
      if (count < 1 || count > 4 || dataLength !== 6 + 3 * count ||
          !isTrustedRasterImageDimensions(w, h)) return undefined;
      const ids = new Set<number>();
      for (let i = 0; i < count; i++) {
        const p = data + 6 + 3 * i, sampling = b[p + 1];
        const hs = sampling >> 4, vs = sampling & 15;
        if (ids.has(b[p]) || hs < 1 || hs > 4 || vs < 1 || vs > 4 || b[p + 2] > 3) {
          return undefined;
        }
        ids.add(b[p]);
      }
      hasFrame = true;
      width = w;
      height = h;
      frameIds = ids;
    } else if (marker === 0xe1) {
      if (hasPrefix(b, data, dataLength, exifPrefix)) {
        if (exifSeen) return undefined;
        exifSeen = true;
        const result = parseExif(b, data + exifPrefix.length, dataLength - exifPrefix.length);
        if (!result.valid) return undefined;
        exifOrientation = result.orientation;
      } else if (hasPrefix(b, data, dataLength, xmpPrefix)) {
        if (xmpSeen) return undefined;
        xmpSeen = true;
        const result = parseXmp(b, data + xmpPrefix.length, dataLength - xmpPrefix.length);
        if (!result.valid) return undefined;
        xmpOrientation = result.orientation;
      } else {
        return undefined;
      }
    } else if (marker === 0xda) {
      if (!hasFrame || dataLength < 1) return undefined;
      const count = b[data];
      if (count < 1 || count > frameIds.size || dataLength !== 4 + 2 * count) {
        return undefined;
      }
      const selected = new Set<number>();
      for (let i = 0; i < count; i++) {
        const id = b[data + 1 + 2 * i];
        if (!frameIds.has(id) || selected.has(id)) return undefined;
        selected.add(id);
      }
      if (exifOrientation !== undefined && xmpOrientation !== undefined &&
          exifOrientation !== xmpOrientation) return undefined;
      if (xmpOrientation !== undefined && xmpOrientation >= 5 &&
          exifOrientation !== xmpOrientation) return undefined;
      return exifOrientation !== undefined && exifOrientation >= 5
        ? { width: height, height: width }
        : { width, height };
    }
    offset = end;
  }
  return undefined;
}

function pngCrc32(b: Uint8Array, offset: number, length: number): number {
  let crc = 0xffffffff;
  for (let i = offset, end = offset + length; i < end; i++) {
    crc ^= b[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function parsePng(b: Uint8Array): RasterImageDimensions | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 8) return undefined;
  for (let i = 0; i < 8; i++) if (b[i] !== signature[i]) return undefined;

  let offset = 8, chunks = 0, seenIhdr = false;
  let width = 0, height = 0, colorType = -1;
  let seenPlte = false, seenIdat = false, idatEnded = false, idatLength = 0;

  while (offset < b.length) {
    if (chunks >= 4096 || b.length - offset < 12) return undefined;
    const n = u32be(b, offset), typeAt = offset + 4, data = offset + 8;
    if (n > b.length - data - 4) return undefined;
    const crcAt = data + n, end = crcAt + 4;
    for (let i = 0; i < 4; i++) if (!isLetter(b[typeAt + i])) return undefined;
    if (b[typeAt + 2] < 65 || b[typeAt + 2] > 90) return undefined;
    const type = String.fromCharCode(b[typeAt], b[typeAt + 1], b[typeAt + 2], b[typeAt + 3]);
    chunks++;

    if (!seenIhdr) {
      if (type !== "IHDR" || n !== 13) return undefined;
    } else if (type === "IHDR") {
      return undefined;
    }

    if (type === "IHDR") {
      if (chunks !== 1 || n !== 13 ||
          pngCrc32(b, typeAt, 4 + n) !== u32be(b, crcAt)) return undefined;
      width = u32be(b, data);
      height = u32be(b, data + 4);
      const depth = b[data + 8];
      colorType = b[data + 9];
      const compression = b[data + 10], filter = b[data + 11], interlace = b[data + 12];
      const validDepth = colorType === 0 ? [1, 2, 4, 8, 16].includes(depth)
        : colorType === 3 ? [1, 2, 4, 8].includes(depth)
        : colorType === 2 || colorType === 4 || colorType === 6 ? depth === 8 || depth === 16
        : false;
      if (!isTrustedRasterImageDimensions(width, height) || !validDepth ||
          compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return undefined;
      }
      seenIhdr = true;
    } else {
      if (seenIdat && type !== "IDAT") idatEnded = true;
      const knownCritical = type === "PLTE" || type === "IDAT" || type === "IEND";
      if (b[typeAt] >= 65 && b[typeAt] <= 90 && !knownCritical) return undefined;
      if (type === "eXIf") return undefined;

      if (type === "PLTE") {
        if (seenPlte || seenIdat || n === 0 || n > 768 || n % 3 !== 0 ||
            colorType === 0 || colorType === 4) return undefined;
        seenPlte = true;
      } else if (type === "IDAT") {
        if (idatEnded || (colorType === 3 && !seenPlte)) return undefined;
        seenIdat = true;
        idatLength += n;
      } else if (type === "IEND") {
        if (n !== 0 || end !== b.length || !seenIdat || idatLength === 0) {
          return undefined;
        }
        return { width, height };
      }
    }
    offset = end;
  }
  return undefined;
}

function isUint8Array(value: unknown): value is Uint8Array {
  return value !== null && typeof value === "object" &&
    ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]";
}

export function rasterImageDimensions(
  bytes: Uint8Array,
  mime: string,
): RasterImageDimensions | undefined {
  if (!isUint8Array(bytes) || bytes.length < 8 || bytes.length > MAX_RASTER_IMAGE_BYTES) {
    return undefined;
  }
  if (mime === "image/png") return parsePng(bytes);
  if (mime === "image/jpeg") return parseJpeg(bytes);
  return undefined;
}
