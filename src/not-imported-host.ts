import type { Vault, TFile, TFolder, TAbstractFile } from "obsidian";
import { isStableId, type OperationContext, type Result } from "./data/contracts";
import type { VaultAdapter } from "./data/adapter-contracts";
import { isBookNoteOwnershipLeaf } from "./data/book-note-ownership";
import { libraryImportDirectoryIssue, readLibraryImportDirectory } from "./data/library-import-directory";
import type { ReaderDataService } from "./data/reader-data-contracts";
import { validateBookDocumentV3, validateWorkspaceMarkerV3 } from "./data/v3-models";
import { matchesBookSource } from "./data/source-bytes";
import { uiText } from "./i18n";
import { isSupportedBookFilePath, type NotImportedScanBook, type NotImportedScanResult } from "./not-imported-scan";
import { portableSourcePathKey } from "./data/v3-paths";

function isFile(node: TAbstractFile | null): node is TFile {
  return !!node && "stat" in node && !("children" in node);
}

function isFolder(node: TAbstractFile | null): node is TFolder {
  return !!node && "children" in node && Array.isArray(node.children);
}

type CandidateFileStamp = {
  key: string;
  path: string;
  mtime: number;
  ctime: number;
  byteSize: number;
  sha256: string;
};

export function isManagedLibraryEpubPath(path: unknown, root: string): boolean {
  if (typeof path !== 'string' || path.includes(':') || !isSupportedBookFilePath(path)) return false;
  const separator = path.lastIndexOf('/');
  return separator >= 0 && path.slice(0, separator) === `${root}/library`;
}

export function observeCandidateFiles(
  result: NotImportedScanResult,
  vault: Vault,
  books: readonly NotImportedScanBook[],
  root: string,
): { result: NotImportedScanResult; files: WeakMap<TFile, CandidateFileStamp> } {
  const files = new WeakMap<TFile, CandidateFileStamp>();
  if (result.status !== 'complete') return { result, files };

  const registeredSources = new Set(
    books.map((book) => portableSourcePathKey(`${root}/${book.source.path}`)),
  );
  const rows = result.rows.map((row) => {
    if (row.kind !== 'file') return row;
    const deletablePaths: string[] = [];
    for (const path of row.paths) {
      if (!isManagedLibraryEpubPath(path, root) || registeredSources.has(portableSourcePathKey(path))) continue;
      const file = vault.getAbstractFileByPath(path);
      if (!isFile(file) || file.path !== path || !file.stat || file.stat.size !== row.byteSize) continue;
      deletablePaths.push(path);
      files.set(file, {
        key: row.key,
        path,
        mtime: file.stat.mtime,
        ctime: file.stat.ctime,
        byteSize: row.byteSize,
        sha256: row.sha256,
      });
    }
    return { ...row, deletablePaths };
  });
  return { result: { ...result, rows }, files };
}

export function requireCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new DOMException('Operation cancelled', 'AbortError');
}

export function checkedResult<T>(result: Result<T>, context: OperationContext): T {
  if (!result || result.operationId !== context.operationId) {
    throw new Error(uiText('Could not verify the operation result.'));
  }
  if (!result.ok) throw new Error(result.error.message || result.error.code);
  return result.value;
}

export async function readCandidateImportDirectory(
  vault: Pick<VaultAdapter, 'workspaceRoot' | 'list'>,
  context: OperationContext,
  current: () => boolean,
) {
  const isCurrent = () => !context.signal.aborted && current();
  requireCurrent(isCurrent);
  const result = await readLibraryImportDirectory(vault, context);
  requireCurrent(isCurrent);

  if (!result.ok) {
    const issue = libraryImportDirectoryIssue(result.error);
    if (issue) return issue;
    checkedResult(result, context);
  }
}

export async function loadCandidateBook(
  service: ReaderDataService,
  bookId: string,
  context: OperationContext,
) {
  const result = await service.loadBook(bookId, { ...context, bookId });
  const checked = validateBookDocumentV3(checkedResult(result, context));
  if (!checked.ok || checked.value.bookId !== bookId) throw new Error(uiText('Book metadata is invalid'));
  return checked.value;
}

export async function readCandidateRegistry(
  vault: Vault,
  service: ReaderDataService,
  workspaceId: string,
  context: OperationContext,
  current: () => boolean,
) {
  const verificationError = () => new Error(uiText('The reading workspace could not be verified.'));
  requireCurrent(current);

  const markerPath = `${service.workspaceRoot}/workspace/workspace.json`;
  const markerFile = vault.getAbstractFileByPath(markerPath);
  if (!isFile(markerFile) || markerFile.path !== markerPath) throw verificationError();
  const markerBytes = await vault.readBinary(markerFile);
  const marker = validateWorkspaceMarkerV3(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(markerBytes)));
  if (!marker.ok || marker.value.workspaceId !== workspaceId || vault.getAbstractFileByPath(markerPath) !== markerFile) throw verificationError();
  requireCurrent(current);

  const listRole = (name: string) => {
    const path = `${service.workspaceRoot}/workspace/${name}`;
    const folder = vault.getAbstractFileByPath(path);
    if (!isFolder(folder) || folder.path !== path) throw verificationError();
    return { path, members: folder.children.slice() };
  };
  const bookDir = listRole('books'), stateDir = listRole('states');
  const acceptedIds = new Set<string>();
  const books: NotImportedScanBook[] = [];
  const issues: string[] = [];

  for (const file of bookDir.members) {
    const leaf = file.path.slice(bookDir.path.length + 1);
    if (isBookNoteOwnershipLeaf(leaf)) continue;
    const id = leaf.endsWith('.json') ? leaf.slice(0, -5) : '';
    if (!isStableId(id) || file.path !== `${bookDir.path}/${id}.json` || acceptedIds.has(id)) {
      issues.push(file.path);
      continue;
    }
    acceptedIds.add(id);
    try {
      const document = await loadCandidateBook(service, id, context);
      // Keep only discovery metadata; reading assets stay with their own service.
      books.push({
        bookId: document.bookId,
        metadata: { title: document.metadata.title },
        source: document.source,
        libraryMetadata: document.libraryMetadata,
      });
    } catch {
      issues.push(file.path);
    }
    requireCurrent(current);
  }

  for (const file of stateDir.members) {
    const id = /^([A-Za-z0-9_-]+)\.json$/.exec(file.path.slice(stateDir.path.length + 1))?.[1];
    if (id && !acceptedIds.has(id)) issues.push(file.path);
  }
  return { books, issues };
}

export async function readCandidateFile(
  vault: Vault,
  path: string,
  expected: { byteSize: number; sha256: string },
  current: () => boolean,
): Promise<Uint8Array> {
  requireCurrent(current);
  const file = vault.getAbstractFileByPath(path);
  const changed = () => new Error(uiText('The file changed. Refresh the list and try again.'));
  if (!isFile(file) || file.path !== path || file.stat?.size !== expected.byteSize) throw changed();
  const { mtime, ctime } = file.stat;
  const bytes = new Uint8Array(await vault.readBinary(file));
  if (!await matchesBookSource(bytes, expected) || vault.getAbstractFileByPath(path) !== file || file.path !== path
    || file.stat.mtime !== mtime || file.stat.ctime !== ctime || file.stat.size !== expected.byteSize) throw changed();
  requireCurrent(current);
  return bytes;
}
