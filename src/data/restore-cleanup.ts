import { artifactBasename, isRestoreActivationRoot } from "./v3-paths";

export function restoreCleanupPath(root: string): string {
  if (!isRestoreActivationRoot(root)) {
    throw new Error('invalid restore cleanup root');
  }
  return `${root}/${RESTORE_CLEANUP_FILE}`;
}

export const RESTORE_CLEANUP_FILE = "cleanup-complete.json";
export const RESTORE_PROCESS_FILES = ["backup-manifest.json", "marker.json", "activation.json", "settled.json"] as const;
export interface RestoreFileFingerprint { path: string; byteSize: number; sha256: string }
export interface RestoreCleanupTerminal {
  kind: "restore-cleanup-complete";
  version: 1;
  activationId: string;
  files: readonly RestoreFileFingerprint[];
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

/** This process record proves completion, not a right to delete the root. */
export function decodeRestoreCleanupTerminal(
  bytes: Uint8Array,
  root: string,
): RestoreCleanupTerminal | undefined {
  try {
    if (bytes.length > 16_384) {
      return undefined;
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isRestoreActivationRoot(root) || !exact(value, ['kind', 'version', 'activationId', 'files'])) {
      return undefined;
    }

    const activationId = artifactBasename(root).slice('ob-ebook-restore-activation-'.length);
    if (
      value.kind !== 'restore-cleanup-complete' ||
      value.version !== 1 ||
      value.activationId !== activationId ||
      !Array.isArray(value.files)
    ) {
      return undefined;
    }

    const records = value.files;
    if (records.length !== RESTORE_PROCESS_FILES.length && records.length !== 2) {
      return undefined;
    }

    const files: RestoreFileFingerprint[] = [];
    const offset = RESTORE_PROCESS_FILES.length - records.length;
    for (let i = 0; i < records.length; i += 1) {
      const record: unknown = records[i];
      if (!exact(record, ['path', 'byteSize', 'sha256'])) {
        return undefined;
      }
      const path = `${root}/${RESTORE_PROCESS_FILES[offset + i]}`;
      const { byteSize, sha256 } = record;
      if (
        record.path !== path ||
        typeof byteSize !== 'number' ||
        !Number.isSafeInteger(byteSize) ||
        byteSize < 0 ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sha256)
      ) {
        return undefined;
      }
      files.push({ path, byteSize, sha256 });
    }

    return { kind: 'restore-cleanup-complete', version: 1, activationId, files };
  } catch {
    return undefined;
  }
}

export function matchesRestoreCleanupSuffix(
  terminal: RestoreCleanupTerminal,
  remaining: readonly RestoreFileFingerprint[],
): boolean {
  if (remaining.length > terminal.files.length) {
    return false;
  }
  const offset = terminal.files.length - remaining.length;
  return remaining.every((file, index) => {
    const expected = terminal.files[offset + index];
    return file.path === expected.path && file.byteSize === expected.byteSize && file.sha256 === expected.sha256;
  });
}

export function encodeRestoreCleanupTerminal(
  root: string,
  files: readonly RestoreFileFingerprint[],
): Uint8Array {
  const activationId = artifactBasename(root).slice('ob-ebook-restore-activation-'.length);
  return new TextEncoder().encode(JSON.stringify({
    kind: 'restore-cleanup-complete',
    version: 1,
    activationId,
    files,
  }));
}
