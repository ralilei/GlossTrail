// source-bytes.ts
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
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
