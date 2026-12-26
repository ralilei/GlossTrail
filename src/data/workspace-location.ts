import { isSafeRelativePath } from './contracts';

// Version 1 bindings and unscoped historical records have no root field.
// Their implicit path must never follow a change to the new-library suggestion.
export const DEFAULT_WORKSPACE_ROOT = 'ob-ebook';
export const NEW_LIBRARY_ROOT = 'GlossTrail';

export interface WorkspaceLocationSource {
  readonly workspaceRoot?: string;
}

function isStrictWorkspaceRoot(value: unknown): value is string {
  return isSafeRelativePath(value) && !value.includes(':');
}

export function isWorkspaceRoot(value: unknown): value is string {
  return isStrictWorkspaceRoot(value);
}

export function assertWorkspaceRoot(root: string): void {
  if (!isWorkspaceRoot(root)) throw new Error('invalid-workspace-root');
}

export function normalizeWorkspaceRoot(input: string): string {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    /^[\\/]/.test(input) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(input)
  ) {
    throw new Error('invalid-workspace-root');
  }
  const normalized = input.replace(/\\/g, '/');
  assertWorkspaceRoot(normalized);
  return normalized;
}

export function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function workspaceRootOf(source: WorkspaceLocationSource): string {
  const root = source.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  assertWorkspaceRoot(root);
  return root;
}
