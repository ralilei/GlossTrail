import type { VaultAdapter } from "./adapter-contracts";
import { createDomainError, errorResult, okResult, securityRejected, type DomainError, type OperationContext, type Result } from "./contracts";
import { workspacePaths } from "./v3-paths";

export type LibraryImportDirectoryIssue =
  | { readonly kind: "invalid-library-import-entry"; readonly directory: string; readonly path: string }
  | { readonly kind: "library-import-directory-unavailable"; readonly directory: string };

export function libraryImportDirectoryIssue(
  error: DomainError | undefined,
): LibraryImportDirectoryIssue | undefined {
  const cause = error?.cause;
  if (
    !cause ||
    typeof cause !== 'object' ||
    !('kind' in cause) ||
    !('directory' in cause) ||
    typeof cause.directory !== 'string'
  ) {
    return undefined;
  }

  if (
    cause.kind === 'invalid-library-import-entry' &&
    'path' in cause &&
    typeof cause.path === 'string'
  ) {
    return { kind: cause.kind, directory: cause.directory, path: cause.path };
  }
  if (cause.kind === 'library-import-directory-unavailable') {
    return { kind: cause.kind, directory: cause.directory };
  }
  return undefined;
}

export async function readLibraryImportDirectory(
  vault: Pick<VaultAdapter, 'workspaceRoot' | 'list'>,
  context: OperationContext,
): Promise<Result<readonly { path: string; relative: string }[]>> {
  const paths = workspacePaths(vault);
  const directory = `${paths.V3_ROOT}/library`;
  const listed = await vault.list(directory, context);

  if (context.signal.aborted) {
    return errorResult(context.operationId, createDomainError('cancelled'));
  }

  const unavailable = {
    kind: 'library-import-directory-unavailable',
    directory,
  } as const;

  if (!listed.ok) {
    return errorResult(context.operationId, { ...listed.error, cause: { ...unavailable, error: listed.error } });
  }

  const invalidListing = () => errorResult<never>(context.operationId, securityRejected('Invalid import destination listing', unavailable));
  if (!Array.isArray(listed.value)) return invalidListing();
  const epubPath = paths.pattern(/^(library\/[^/]+\.epub)$/);
  const result: { path: string; relative: string }[] = [];
  for (const entry of listed.value as readonly unknown[]) {
    // Validate in listing order so the first invalid entry remains actionable.
    if (!entry || typeof entry !== 'object' || !('path' in entry) || typeof entry.path !== 'string') {
      return invalidListing();
    }
    const path = entry.path;
    const relative = epubPath.exec(path)?.[1];

    if (!('kind' in entry) || entry.kind !== 'file' || !relative) {
      const issue: LibraryImportDirectoryIssue = path.startsWith(`${directory}/`)
        ? { kind: 'invalid-library-import-entry', directory, path } : unavailable;
      return errorResult(context.operationId, securityRejected('Unknown V3 library entry', issue));
    }

    result.push({ path, relative });
  }

  return okResult(context.operationId, result);
}
