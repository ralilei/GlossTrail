import { isStableId } from "./contracts";
import { artifactBasename, isAssetImportRoot, isInternalArtifactRoot } from "./v3-paths";

export interface AssetImportFileFingerprint { path: string; byteSize: number; sha256: string }
export interface AssetImportCleanupTerminal {
  kind: "asset-import-cleanup-complete";
  version: 1;
  operationId: string;
  bookId: string;
  files: readonly AssetImportFileFingerprint[];
}

export const ASSET_IMPORT_CLEANUP_FILE = 'cleanup-complete.json';
export const ASSET_IMPORT_PROCESS_FILES = ['intent.json', 'result.json'] as const;

function hasExactAssetImportKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

export function isInternalAssetImportRoot(root: unknown): root is string {
  return typeof root === 'string' && isInternalArtifactRoot(root) && isAssetImportRoot(root);
}

export function encodeAssetImportCleanupTerminal(value: AssetImportCleanupTerminal): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    kind: value.kind,
    version: value.version,
    operationId: value.operationId,
    bookId: value.bookId,
    files: value.files.map((file) => ({
      path: file.path,
      byteSize: file.byteSize,
      sha256: file.sha256,
    })),
  }));
}

/** Completion is self-contained; the terminal never supplies object ownership or deletion authority. */
export function decodeAssetImportCleanupTerminal(
  bytes: Uint8Array,
  root: string,
): AssetImportCleanupTerminal | undefined {
  try {
    if (!isInternalAssetImportRoot(root) || bytes.length > 16384) return undefined;

    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    if (!hasExactAssetImportKeys(value, ['kind', 'version', 'operationId', 'bookId', 'files'])) {
      return undefined;
    }

    const record = value as Record<string, unknown>;
    const operationId = artifactBasename(root).slice('ob-ebook-asset-import-'.length);

    if (
      record.kind !== 'asset-import-cleanup-complete' ||
      record.version !== 1 ||
      record.operationId !== operationId ||
      !isStableId(record.bookId) ||
      !Array.isArray(record.files) ||
      record.files.length !== 2
    ) {
      return undefined;
    }

    const files: AssetImportFileFingerprint[] = [];
    for (let index = 0; index < record.files.length; index += 1) {
      const file: unknown = record.files[index];
      if (!file || typeof file !== 'object' || Array.isArray(file)) return undefined;
      if (!hasExactAssetImportKeys(file, ['path', 'byteSize', 'sha256'])) return undefined;

      const fingerprint = file as Record<string, unknown>;
      if (
        fingerprint.path !== `${root}/${ASSET_IMPORT_PROCESS_FILES[index]}` ||
        typeof fingerprint.byteSize !== 'number' ||
        !Number.isSafeInteger(fingerprint.byteSize) ||
        fingerprint.byteSize < 0 ||
        typeof fingerprint.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(fingerprint.sha256)
      ) {
        return undefined;
      }

      files.push({
        path: fingerprint.path,
        byteSize: fingerprint.byteSize,
        sha256: fingerprint.sha256,
      });
    }

    const terminal: AssetImportCleanupTerminal = {
      kind: 'asset-import-cleanup-complete',
      version: 1,
      operationId,
      bookId: record.bookId,
      files,
    };
    const encoded = encodeAssetImportCleanupTerminal(terminal);
    if (encoded.length !== bytes.length) return undefined;
    for (let index = 0; index < encoded.length; index += 1) {
      if (encoded[index] !== bytes[index]) return undefined;
    }
    return terminal;
  } catch {
    return undefined;
  }
}

/** Only the remaining suffix of intent → result is a reachable interrupted cleanup. */
export function matchesAssetImportCleanupSuffix(
  terminal: AssetImportCleanupTerminal,
  remaining: readonly AssetImportFileFingerprint[],
): boolean {
  if (remaining.length > terminal.files.length) return false;
  const suffixStart = terminal.files.length - remaining.length;
  return remaining.every((file, index) => {
    const expected = terminal.files[suffixStart + index];
    return file.path === expected.path &&
      file.byteSize === expected.byteSize &&
      file.sha256 === expected.sha256;
  });
}
