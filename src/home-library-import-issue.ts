import { formatG2LibraryImportDirectoryIssue } from "./data/g2-library-import";
import type { NotImportedScanResult } from "./not-imported-scan";

export type HomeLibraryImportDirectoryIssue = NonNullable<NotImportedScanResult["importDirectoryIssue"]>;
export type HomeLibraryUiText = (key: string, ...args: unknown[]) => string;

/** Share the typed host blocker boundary across archive and Vault flows. */
export function homeLibraryImportDirectoryIssueFrom(
  error: unknown,
): HomeLibraryImportDirectoryIssue | undefined {
  if (typeof error !== 'object' || error === null || !('issue' in error)) {
    return undefined;
  }

  const issue = (error as { issue?: unknown }).issue;
  if (typeof issue !== 'object' || issue === null) {
    return undefined;
  }

  const payload = issue as { kind?: unknown; directory?: unknown; path?: unknown };
  if (
    payload.kind === 'invalid-library-import-entry' &&
    typeof payload.directory === 'string' &&
    typeof payload.path === 'string'
  ) {
    return {
      kind: 'invalid-library-import-entry',
      directory: payload.directory,
      path: payload.path,
    };
  }

  if (
    payload.kind === 'library-import-directory-unavailable' &&
    typeof payload.directory === 'string'
  ) {
    return {
      kind: 'library-import-directory-unavailable',
      directory: payload.directory,
    };
  }

  return undefined;
}

export function homeLibraryImportDirectoryIssueText(
  issue: HomeLibraryImportDirectoryIssue,
  text: HomeLibraryUiText,
): string {
  return formatG2LibraryImportDirectoryIssue(issue, text);
}
