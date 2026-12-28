// source-bytes.ts
// The SDK can supply bytes from a different Window. Use the intrinsic brand
// check without consulting a foreign value's own toStringTag getter.
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype) as object;
const viewLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length");

export function isByteView(value: unknown) {
  return ArrayBuffer.isView(value) && Reflect.get(typedArrayPrototype, Symbol.toStringTag, value) === "Uint8Array";
}

/** Compare complete views in place, including the last byte of a subarray. */
export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  const size = left.length;
  if (size !== right.length) return false;
  if (!viewLength?.get || !ArrayBuffer.isView(left) || !ArrayBuffer.isView(right)) {
    return left.every((byte, index) => byte === right[index]);
  }
  // A port may return a cross-window view or shadow its public length.
  // Never accept a prefix in place of the complete underlying view.
  if (viewLength.get.call(left) !== size || viewLength.get.call(right) !== size) return false;
  if (!size) return left.every((byte, index) => byte === right[index]);
  for (let i = 0; i < size; i++) if (left[i] !== right[i]) return false;
  return true;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function matchesBookSource(
  bytes: Uint8Array,
  source: { byteSize: number; sha256: string },
): Promise<boolean> {
  if (bytes.byteLength !== source.byteSize) return false;
  return (await sha256Hex(bytes)) === source.sha256.toLowerCase();
}
