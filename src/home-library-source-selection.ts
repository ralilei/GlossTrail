export interface HomeLibrarySourceCandidate {
  readonly paths: readonly string[];
  /** Read-only evidence from the current reading-workspace Library root. */
  readonly currentWorkspaceLibraryPaths?: readonly string[];
}

export interface HomeLibrarySourceSnapshot {
  readonly path?: string;
  readonly paths: readonly string[];
  readonly currentWorkspaceLibraryPaths: readonly string[];
}

export type HomeLibrarySourceRevalidation =
  | { readonly kind: "selected"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "changed"; readonly previousPath?: string };

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path) => right.includes(path));
}

function managedPaths(candidate: HomeLibrarySourceCandidate): string[] {
  const workspacePaths = candidate.currentWorkspaceLibraryPaths || [];
  return workspacePaths.filter((path) => candidate.paths.includes(path));
}

export function resolveHomeLibrarySource(
  candidate: HomeLibrarySourceCandidate,
  selectedPath?: string,
  requiresUserSelection = false,
): string | undefined {
  if (requiresUserSelection) return undefined;
  if (selectedPath && candidate.paths.includes(selectedPath)) return selectedPath;
  if (candidate.paths.length === 1) return candidate.paths[0];

  const managed = managedPaths(candidate);
  return managed.length === 1 ? managed[0] : undefined;
}

export function snapshotHomeLibrarySource(
  candidate: HomeLibrarySourceCandidate,
  path?: string,
): HomeLibrarySourceSnapshot {
  return {
    path: path && candidate.paths.includes(path) ? path : undefined,
    paths: [...candidate.paths],
    currentWorkspaceLibraryPaths: managedPaths(candidate),
  };
}

export function revalidateHomeLibrarySource(
  candidate: HomeLibrarySourceCandidate,
  previous: HomeLibrarySourceSnapshot,
  requiresUserSelection = false,
): HomeLibrarySourceRevalidation {
  const previousPath = previous.path;
  if (previousPath && !candidate.paths.includes(previousPath)) {
    return { kind: 'changed', previousPath };
  }

  const currentManagedPaths = managedPaths(candidate);
  if (
    !previousPath &&
    (!samePaths(previous.paths, candidate.paths) ||
      !samePaths(previous.currentWorkspaceLibraryPaths, currentManagedPaths))
  ) {
    return { kind: 'changed' };
  }

  if (requiresUserSelection) return { kind: 'missing' };
  if (previousPath) return { kind: 'selected', path: previousPath };

  const path = resolveHomeLibrarySource(candidate);
  return path ? { kind: 'selected', path } : { kind: 'missing' };
}
