import { createDomainError, isJsonObject, securityRejected, type DomainError, type Result } from "./contracts";
import { NOTE_UUID } from "./book-notes-v3-markdown";
import { sha256Hex } from "./source-bytes";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";

export interface Intent {
  kind: "ob-ebook-import";
  schemaVersion: 1 | 2;
  attemptId: string;
  workspaceId: string;
  markerHash: string;
  book: BookDocumentV3;
  state: ReturnType<typeof initialState>;
  duplicateDecision?: "separate-copy";
}
export interface Loaded { readonly root: string; readonly intent: Intent; readonly bytes: Uint8Array; readonly digest: string }

export const encoder = new TextEncoder();
export const decoder = new TextDecoder('utf-8', { fatal: true });

export function uuid(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function initialState(bookId: string) {
  return {
    kind: 'ob-ebook-reading-state',
    schemaVersion: 1,
    bookId,
    revision: 0,
  };
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`,
    ).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

export class ImportFailure extends Error {
  constructor(readonly detail: DomainError) {
    super(detail.message);
  }
}

export function stop(
  code: 'conflict' | 'stale' | 'cancelled' | 'unsupported',
  message: string,
): never {
  throw new ImportFailure(createDomainError(code, { message }));
}

export function take<T>(result: Result<T>): T {
  if (!result.ok) throw new ImportFailure(result.error);
  return result.value;
}

export function detail(cause: unknown): DomainError {
  return cause instanceof ImportFailure
    ? cause.detail
    : createDomainError('failed', {
        message: 'Import checkpoint operation failed',
        cause,
      });
}

export async function decodeImportDescriptor(
  root: string,
  attemptId: string,
  bytes: Uint8Array,
): Promise<Loaded> {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ImportFailure(securityRejected('Invalid import checkpoint JSON'));
  }

  const allowedKeys = new Set([
    'kind',
    'schemaVersion',
    'attemptId',
    'workspaceId',
    'markerHash',
    'book',
    'state',
    'duplicateDecision',
  ]);
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key)) ||
    value.kind !== 'ob-ebook-import' ||
    (value.schemaVersion !== 1 && value.schemaVersion !== 2) ||
    value.attemptId !== attemptId ||
    typeof value.workspaceId !== 'string' ||
    typeof value.markerHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.markerHash) ||
    (value.duplicateDecision !== undefined && value.duplicateDecision !== 'separate-copy')
  ) {
    throw new ImportFailure(securityRejected('Invalid import checkpoint identity or schema'));
  }

  const checkedBook = validateBookDocumentV3(value.book);
  if (!checkedBook.ok) {
    throw new ImportFailure(securityRejected('Invalid initial import documents'));
  }
  const { bookId, revision, annotations, bookmarks, tombstones, metadata, source, note } = checkedBook.value;
  if (
    !uuid(bookId) ||
    revision !== 0 ||
    annotations.length !== 0 ||
    bookmarks?.length ||
    tombstones?.length ||
    metadata.format !== 'epub' ||
    !/^library\/[^/]+\.epub$/.test(source.path) ||
    !/^notes\/[^/]+\.md$/.test(note.path) ||
    !/^[0-9a-f]{64}$/.test(source.sha256) ||
    source.byteSize <= 0 ||
    !same(value.state, initialState(bookId))
  ) {
    throw new ImportFailure(securityRejected('Invalid initial import documents'));
  }

  if (value.schemaVersion === 2 && !NOTE_UUID.test(bookId)) {
    throw new ImportFailure(securityRejected('Invalid Markdown book identity'));
  }

  return {
    root,
    intent: value as unknown as Intent,
    bytes: Uint8Array.from(bytes),
    digest: await sha256Hex(bytes),
  };
}

export function importTerminalMatches(bytes: Uint8Array, loaded: Loaded): boolean {
  try {
    const identity = {
      kind: 'ob-ebook-import-settled',
      attemptId: loaded.intent.attemptId,
      bookId: loaded.intent.book.bookId,
      descriptorHash: loaded.digest,
    };
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return same(value, { ...identity, schemaVersion: 1 }) ||
      same(value, {
        ...identity,
        schemaVersion: 2,
        descriptorRaw: decoder.decode(loaded.bytes),
      });
  } catch {
    return false;
  }
}
