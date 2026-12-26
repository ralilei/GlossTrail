import { describe, expect, it } from "vitest";
import { rasterImageDimensions } from "../src/publication/raster-image-dimensions";

function segment(marker: number, payload: readonly number[]): number[] {
  const length = payload.length + 2;
  return [0xff, marker, length >>> 8, length & 0xff, ...payload];
}

function pngChunk(type: string, data: readonly number[]): number[] {
  const body = [...type].map(character => character.charCodeAt(0)).concat(data);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return [data.length >>> 24, data.length >>> 16 & 0xff, data.length >>> 8 & 0xff, data.length & 0xff,
    ...body, crc >>> 24, crc >>> 16 & 0xff, crc >>> 8 & 0xff, crc & 0xff];
}

function jpeg(width: number, height: number,
  options: { orientation?: number; xmp?: string; eoi?: boolean; sof?: number } = {}): Uint8Array {
  const frame = [8, height >>> 8, height & 0xff, width >>> 8, width & 0xff, 1, 1, 0x11, 0];
  const exif = options.orientation === undefined ? [] : segment(0xe1, [
    0x45, 0x78, 0x69, 0x66, 0, 0, // Exif\0\0
    0x49, 0x49, 42, 0, 8, 0, 0, 0, // Little-endian TIFF header, IFD0 at byte 8
    1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, options.orientation, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const xmp = options.xmp === undefined ? [] : segment(0xe1, [
    ...new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0"), ...new TextEncoder().encode(options.xmp),
  ]);
  const scan = [1, 1, 0, 0, 63, 0];
  return Uint8Array.from([
    0xff, 0xd8, ...exif, ...xmp,
    ...segment(options.sof ?? 0xc0, frame), ...segment(0xda, scan),
    0x31, 0xff, 0x00, 0x32, ...(options.eoi === false ? [] : [0xff, 0xd9]),
  ]);
}

describe("bounded raster dimension hints", () => {
  it("reads complete baseline JPEG dimensions without decoding and honors EXIF orientation", () => {
    expect(rasterImageDimensions(jpeg(1200, 800), "image/jpeg")).toEqual({ width: 1200, height: 800 });
    expect(rasterImageDimensions(jpeg(1200, 800, { orientation: 6 }), "image/jpeg"))
      .toEqual({ width: 800, height: 1200 });
    expect(rasterImageDimensions(jpeg(1200, 800, { orientation: 2 }), "image/jpeg"))
      .toEqual({ width: 1200, height: 800 });
    const ordinaryXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:format="image/jpeg"/>'
      + '</rdf:RDF></x:xmpmeta>';
    expect(rasterImageDimensions(jpeg(1200, 800, { xmp: ordinaryXmp }), "image/jpeg"))
      .toEqual({ width: 1200, height: 800 });
    const xmpOrientation = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/" tiff:Orientation="6"/>'
      + '</rdf:RDF></x:xmpmeta>';
    expect(rasterImageDimensions(jpeg(1200, 800, { xmp: xmpOrientation }), "image/jpeg")).toBeUndefined();
    expect(rasterImageDimensions(jpeg(1200, 800, { orientation: 6, xmp: xmpOrientation }), "image/jpeg"))
      .toEqual({ width: 800, height: 1200 });
  });

  it("returns at the first scan instead of validating compressed image data", () => {
    const bytes = jpeg(1200, 800);
    bytes[25] = 0xff; bytes[26] = 0x17; // Deliberately malformed entropy; dimension metadata remains a hint, not decode proof.
    expect(rasterImageDimensions(bytes, "image/jpeg")).toEqual({ width: 1200, height: 800 });
  });

  it("does not guess dimensions for truncated, malformed, unsupported, or abnormal JPEGs", () => {
    expect(rasterImageDimensions(jpeg(1200, 800, { eoi: false }), "image/jpeg")).toBeUndefined();
    expect(rasterImageDimensions(jpeg(1200, 800, { orientation: 9 }), "image/jpeg")).toBeUndefined();
    expect(rasterImageDimensions(jpeg(1200, 800, { sof: 0xc9 }), "image/jpeg")).toBeUndefined();
    expect(rasterImageDimensions(jpeg(65535, 65535), "image/jpeg")).toBeUndefined();
    expect(rasterImageDimensions(jpeg(1200, 800), "image/png")).toBeUndefined();
  });

  it("reads bounded PNG IHDR dimensions only when the full chunk stream is structurally complete", () => {
    const png = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10,
      ...pngChunk("IHDR", [0, 0, 2, 88, 0, 0, 1, 44, 8, 2, 0, 0, 0]),
      ...pngChunk("IDAT", [1]), ...pngChunk("IEND", []),
    ]);
    expect(rasterImageDimensions(png, "image/png")).toEqual({ width: 600, height: 300 });
    expect(rasterImageDimensions(png.subarray(0, png.length - 8), "image/png")).toBeUndefined();
    const damagedHeader = png.slice(); damagedHeader[32] ^= 1;
    expect(rasterImageDimensions(damagedHeader, "image/png")).toBeUndefined();
  });
});
