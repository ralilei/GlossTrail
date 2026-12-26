import { isJsonObject, type JsonValue } from './contracts';
import { validateBookDocumentV3, type BookDocumentV3 } from './v3-models';

export function captureCoverageBook(value: unknown): BookDocumentV3 | undefined {
  try {
    if (!isJsonObject(value)) return undefined;
    const cloned = structuredClone(value);
    const checked = validateBookDocumentV3(cloned);
    return checked.ok ? checked.value : undefined;
  } catch {
    return undefined;
  }
}

export async function projectionNoteHash(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const object = value as { readonly [key: string]: JsonValue };
    // Emit keys directly so object enumeration cannot reorder integer-like keys.
    const fields = Object.keys(object).sort().map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`,
    );
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function projectionBookHash(book: BookDocumentV3): Promise<string> {
  const json = canonicalJson(book);
  return projectionNoteHash(new TextEncoder().encode(json));
}
