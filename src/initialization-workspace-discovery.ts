import { isSafeRelativePath } from "./data/contracts";
import { isBookNoteOwnershipLeaf } from "./data/book-note-ownership";
import { NEW_LIBRARY_ROOT, normalizeWorkspaceRoot } from "./data/workspace-location";
import { artifactRootForPath, internalArtifactNamespace, isV3ManagedPath, portableSourcePathKey, V3_ROOT } from "./data/v3-paths";

export interface DiscoveredWorkspace {
  readonly kind: "existing";
  readonly root: string;
  readonly workspaceId: string;
  readonly books: number;
  readonly removed?: number;
  /** Identity and records verify even though one or more original EPUBs do not. */
  readonly sourceIncomplete?: boolean;
}

export interface WorkspaceDiscovery {
  readonly workspaces: readonly DiscoveredWorkspace[];
  readonly uncertain: boolean;
}

export interface WorkspaceEvidenceIndex {
  readonly configDir?: string;
  getAllLoadedFiles?(): readonly { readonly path: string }[];
  getRoot?(): { readonly children?: readonly unknown[] };
  getFiles?(): readonly { readonly path: string }[];
}

const workspaceRole = /^(.+)\/workspace\/(workspace\.json|books(?:\/[^/]+)?|states(?:\/[^/]+)?|artifacts\/[^/]+\/bootstrap\.json)$/;

export function isWorkspaceEvidencePath(path: string): boolean {
  return /\/workspace(?:\/[^/]+)?$/.test(path) || workspaceRole.test(path);
}

type WorkspaceIndexEntry = { path: string; children?: unknown };

export function workspaceEvidenceRoots(
  paths: Iterable<string>,
  configDir?: string,
  emptyFolders?: ReadonlySet<string>,
): string[] {
  const uuidJson = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
  const candidates = new Map<string, {
    strong: boolean;
    booksBare: boolean;
    booksChild: boolean;
    statesBare: boolean;
    statesChild: boolean;
    emptyShell: boolean;
  }>();
  const sourceRoots = new Set<string>();
  const ensure = (root: string) => {
    let state = candidates.get(root);
    if (!state) {
      state = {
        strong: false,
        booksBare: false,
        booksChild: false,
        statesBare: false,
        statesChild: false,
        emptyShell: false,
      };
      candidates.set(root, state);
    }
    return state;
  };

  const configSegments = configDir && isSafeRelativePath(configDir) ? portableSourcePathKey(configDir).split('/') : [];
  for (const path of paths) {
    const sourceMatch = /^(.+)\/library\/[^/]+\.epub$/i.exec(path);
    if (sourceMatch) sourceRoots.add(sourceMatch[1]);

    const match = workspaceRole.exec(path);
    const shell = emptyFolders?.has(path) && /^(.+)\/workspace$/.exec(path);
    const root = match?.[1] || (shell && shell[1]);
    if (!root) continue;
    try { if (normalizeWorkspaceRoot(root) !== root) continue; } catch { continue; }
    const segments = portableSourcePathKey(root).split('/');
    if (segments.some(segment => segment === '.trash' || segment === '.git')) continue;
    if (configSegments.length && segments.some((_, at) => configSegments.every((part, offset) => segments[at + offset] === part))) continue;
    if (root.endsWith('/workspace/artifacts') || internalArtifactNamespace(root) || artifactRootForPath(root)) continue;
    if (isV3ManagedPath(root) && segments[0] !== V3_ROOT) continue;

    const role = match?.[2] ?? '';
    const state = ensure(root);
    if (shell) state.emptyShell = true;
    if (role === 'workspace.json') {
      state.strong = true;
    } else if (role === 'books') {
      state.booksBare = true;
    } else if (role.startsWith('books/')) {
      state.booksChild = true;
      const leaf = role.slice('books/'.length);
      if (uuidJson.test(leaf) || isBookNoteOwnershipLeaf(leaf)) state.strong = true;
    } else if (role === 'states') {
      state.statesBare = true;
    } else if (role.startsWith('states/')) {
      state.statesChild = true;
      if (uuidJson.test(role.slice('states/'.length))) state.strong = true;
    } else if (role.startsWith('artifacts/')) {
      if (artifactRootForPath(path)) state.strong = true;
    }
  }

  // Loose library EPUBs alone are not authority to hide a root or attach a library.
  const accepted: string[] = [];
  for (const [root, state] of candidates) {
    const emptyBooks = state.booksBare && !state.booksChild;
    const emptyStates = state.statesBare && !state.statesChild;
    const hasSourceSibling = sourceRoots.has(root);
    if (
      state.strong ||
      (hasSourceSibling && (state.emptyShell || emptyBooks || emptyStates)) ||
      (root !== V3_ROOT && root !== NEW_LIBRARY_ROOT && emptyBooks && emptyStates)
    ) {
      accepted.push(root);
    }
  }
  return accepted.sort();
}

export function indexedWorkspaceEvidenceRoots(vault: WorkspaceEvidenceIndex): string[] {
  const emptyFolders = new Set<string>();
  const incomplete = () => new Error('workspace-index-incomplete');
  const isEntry = (entry: unknown): entry is WorkspaceIndexEntry =>
    entry !== null && typeof entry === 'object' && 'path' in entry && typeof entry.path === 'string';
  const locate = (entry: WorkspaceIndexEntry) => {
    if (entry.path.endsWith('/workspace') && Array.isArray(entry.children) && entry.children.length === 0) emptyFolders.add(entry.path);
    return entry.path;
  };

  if (!vault.getAllLoadedFiles && vault.getRoot) {
    const children = vault.getRoot()?.children;
    if (!Array.isArray(children)) throw incomplete();
    const paths: string[] = [], stack: unknown[] = [...children as readonly unknown[]];
    const seen = new Set<WorkspaceIndexEntry>();
    while (stack.length) {
      const entry = stack.pop();
      if (!isEntry(entry) || seen.has(entry)) throw incomplete();
      seen.add(entry);
      paths.push(locate(entry));
      const members = entry.children;
      if (Array.isArray(members)) for (const child of members) stack.push(child);
    }
    return workspaceEvidenceRoots(paths, vault.configDir, emptyFolders);
  }
  const files: unknown = vault.getAllLoadedFiles ? vault.getAllLoadedFiles() : vault.getFiles?.();
  if (!Array.isArray(files) || !files.every(isEntry)) throw incomplete();
  return workspaceEvidenceRoots(files.map(locate), vault.configDir, emptyFolders);
}

export function foreignWorkspaceLibraryPath(
  path: string,
  workspaceRoot: string,
  roots: readonly string[],
): boolean {
  if (!roots.length || (roots.length === 1 && roots[0] === workspaceRoot)) return false;

  const activeKey = portableSourcePathKey(workspaceRoot);
  const pathKey = portableSourcePathKey(path);
  for (const root of roots) {
    if (root === workspaceRoot) continue;
    const rootKey = portableSourcePathKey(root);
    // A case-sensitive host can index two different roots with the same portable key.
    if (rootKey === activeKey) {
      if (path.startsWith(`${root}/library/`)) return true;
      continue;
    }
    if (pathKey.startsWith(`${rootKey}/library/`)) return true;
  }
  return false;
}
