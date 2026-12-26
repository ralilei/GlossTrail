import { isDomainError, type BookId, type DomainError, type OperationContext, type Result } from "./contracts";
import { uiText } from "../i18n";
import { libraryImportDirectoryIssue, type LibraryImportDirectoryIssue } from "./library-import-directory";
import type { ReaderDataService, EpubImportOutcome, EpubImportInput } from "./reader-data-contracts";

export interface G2LibraryImportFile {
  name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type G2LibraryDuplicateChoice =
  | { kind: "cancel" }
  | { kind: "open"; bookId: BookId }
  | { kind: "copy" }
  | { kind: "resume"; attemptId: string; token: string };

export interface G2LibraryImportAttempt {
  bytes: Uint8Array;
  result: Result<EpubImportOutcome>;
}

export function formatG2LibraryImportDirectoryIssue(
  issue: LibraryImportDirectoryIssue,
  text = uiText,
): string {
  if (issue.kind === 'invalid-library-import-entry') {
    return text(
      'Import paused: {0} accepts only .epub files directly in that folder. Move {1} outside that folder, then refresh and retry.',
      issue.directory,
      issue.path,
    )
  }

  return text(
    'Import paused: could not verify the library folder {0}. Check the folder, then refresh and retry.',
    issue.directory,
  )
}

/** A destination blocker is not a failure of the selected EPUB. */
export class G2LibraryImportDirectoryBlocked extends Error {
  constructor(readonly issue: LibraryImportDirectoryIssue) {
    super(formatG2LibraryImportDirectoryIssue(issue))
  }
}

/** Keep parser diagnostics in console logs while presenting one safe G2 message. */
export function formatG2LibraryImportFailure(
  fileName: string,
  error?: DomainError,
): string {
  if (!/\.epub$/i.test(fileName.trim())) {
    return 'Only EPUB files can be imported: ' + fileName
  }

  if (
    error?.code === 'failed' &&
    error.message === 'EPUB parsing or cleanup failed'
  ) {
    return uiText(
      'Could not import EPUB: the file may be invalid, incomplete, or missing required metadata.',
    )
  }

  const directoryIssue = libraryImportDirectoryIssue(error)
  if (directoryIssue) return formatG2LibraryImportDirectoryIssue(directoryIssue)
  const cause: unknown = error?.cause
  if (error?.code === 'partial' && cause && typeof cause === 'object'
    && 'kind' in cause && cause.kind === 'interrupted-import' && 'cause' in cause && isDomainError(cause.cause)) {
    // Render only the typed summary, not the underlying parser or adapter exception.
    return uiText('Import of {0} stopped: {1}. Select the same EPUB again to review the attempt before continuing.',
      fileName, cause.cause.message || cause.cause.code)
  }

  return error
    ? `Could not import ${fileName}: ${error.message || error.code}`
    : `Could not import ${fileName}`
}

/** A closed Library must not start an import after file reading finishes. */
export async function importG2LibraryFile(
  file: G2LibraryImportFile,
  service: ReaderDataService,
  context: OperationContext,
  isCurrent: () => boolean = () => true,
  fromCandidate = false,
): Promise<G2LibraryImportAttempt | null> {
  const buffer = await file.arrayBuffer()
  if (context.signal.aborted || !isCurrent()) return null

  const bytes = new Uint8Array(buffer)
  const result = await service.importBook(
    {
      fileName: file.name,
      bytes,
      ...(fromCandidate ? { allowLooseSourceMatch: true } : {}),
    },
    context,
  )

  return { bytes, result }
}

/** Neither copying nor resuming after the Library closes may start an import. */
export function retryG2LibrarySeparateCopy(
  choice: G2LibraryDuplicateChoice,
  fileName: string,
  bytes: Uint8Array,
  service: ReaderDataService,
  context: OperationContext,
): Promise<Result<EpubImportOutcome> | null> {
  if (choice.kind !== 'copy' || context.signal.aborted) return Promise.resolve(null)

  return service.importBook(
    { fileName, bytes, duplicateDecision: 'separate-copy' },
    context,
  )
}

/** Only a confirmed modal choice binds the original attempt; matching bytes do not suffice. */
export function resumeG2LibraryImport(
  choice: G2LibraryDuplicateChoice,
  fileName: string,
  bytes: Uint8Array,
  service: ReaderDataService,
  context: OperationContext,
  fromCandidate = false,
): Promise<Result<EpubImportOutcome> | null> {
  if (choice.kind !== 'resume' || context.signal.aborted) return Promise.resolve(null)

  const resumeImport: EpubImportInput['resumeImport'] = {
    attemptId: choice.attemptId,
    token: choice.token,
  }

  return service.importBook(
    {
      fileName,
      bytes,
      resumeImport,
      ...(fromCandidate ? { allowLooseSourceMatch: true } : {}),
    },
    context,
  )
}
