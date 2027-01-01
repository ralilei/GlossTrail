import { createEl } from "./document-elements";
import { isWorkspaceRoot } from "./data/workspace-location";

type OwnedDocument = Document & { [DOCUMENT_OWNER_KEY]?: symbol };
type CssSupportWindow = Window & { CSS?: { supports?: (conditionText: string) => boolean } };

export interface WorkspaceExplorerVisibilityOptions {
  /** The Document containing an Obsidian file-explorer leaf. */
  doc: Document;
  /** Initial preference; the caller remains the owner of the setting. */
  defaultHidden: boolean;
  workspaceRoot?: string;
  /** A lifecycle fence checked immediately before changing the document marker. */
  isCurrent?: () => boolean;
}

export interface WorkspaceExplorerVisibility {
  /** Whether this document's CSS engine supports the exact :has() selector. */
  readonly cssSupported: boolean;
  /** Reapply the current preference after a public workspace layout change. */
  update(): void;
  /** Change only this document's visibility marker; no setting or data is persisted. */
  setHidden(hidden: boolean): void;
  setRoot(root: string): void;
  /** Restore visibility if this instance still owns the document marker. */
  dispose(): void;
}

export const WORKSPACE_EXPLORER_HIDDEN_CLASS = 'obe-v3-hide-workspace';
const ROOT_ATTRIBUTE = 'data-obe-v3-workspace-root';
const WORKSPACE_FOLDER_HAS_SUPPORT =
    'selector(:has(> .nav-folder-title[data-path="ob-ebook/workspace"]))';

const DOCUMENT_OWNER_KEY = Symbol.for(
  'ob-ebook.workspace-explorer-visibility.owner.v1',
);

function supportsWorkspaceFolderHas(doc: Document): boolean {
  const css = (doc.defaultView as CssSupportWindow | null)?.CSS;
  if (!css || typeof css.supports !== 'function') return false;
  try {
    return css.supports.call(css, WORKSPACE_FOLDER_HAS_SUPPORT) === true;
  } catch {
    return false;
  }
}

/** This handle only owns one Document's CSS marker; discovery and subscriptions stay with the host. */
export function installWorkspaceExplorerVisibility(
  options: WorkspaceExplorerVisibilityOptions,
): WorkspaceExplorerVisibility {
  const { doc, defaultHidden, isCurrent = () => true } = options;
  const ownedDoc = doc as OwnedDocument;
  const owner = Symbol('workspace-explorer-visibility');

  const cssSupported = supportsWorkspaceFolderHas(doc);
  let hidden = defaultHidden;
  let workspaceRoot = options.workspaceRoot ?? 'ob-ebook';
  if (!isWorkspaceRoot(workspaceRoot)) {
    throw new Error('invalid-workspace-root');
  }

  const style = createEl(doc, 'style');
  style.dataset.obeWorkspaceVisibility = 'true';

  const renderRule = (): void => {
    const target = JSON.stringify(`${workspaceRoot}/workspace`);
    const root = JSON.stringify(workspaceRoot);
    const rule = `body.${WORKSPACE_EXPLORER_HIDDEN_CLASS}[${ROOT_ATTRIBUTE}=${root}] .workspace-leaf-content[data-type="file-explorer"] .nav-folder:has(> .nav-folder-title[data-path=${target}]) { display: none !important; }`;
    if (style.textContent !== rule) style.textContent = rule;
  };

  renderRule();
  if (cssSupported) doc.head?.append(style);

  let disposed = false;
  let markedBody: HTMLElement | null = null;
  // A newer handle supersedes this token, so stale updates and disposal cannot clear its marker.
  Object.defineProperty(ownedDoc, DOCUMENT_OWNER_KEY, {
    configurable: true,
    writable: true,
    value: owner,
  });

  const stillOwnsDocument = (): boolean =>
    !disposed && ownedDoc[DOCUMENT_OWNER_KEY] === owner;

  const clearOwnedClass = (): void => {
    if (ownedDoc[DOCUMENT_OWNER_KEY] !== owner) return;

    const currentBody = doc.body;
    if (markedBody) {
      markedBody.classList.remove(WORKSPACE_EXPLORER_HIDDEN_CLASS);
      markedBody.removeAttribute(ROOT_ATTRIBUTE);
    }
    if (currentBody && currentBody !== markedBody) {
      currentBody.classList.remove(WORKSPACE_EXPLORER_HIDDEN_CLASS);
      currentBody.removeAttribute(ROOT_ATTRIBUTE);
    }
    markedBody = null;
  };

  const update = (): void => {
    if (!stillOwnsDocument()) return;
    // Caller code may synchronously install a replacement.
    if (!isCurrent() || !stillOwnsDocument()) {
      clearOwnedClass();
      return;
    }

    const body = doc.body;
    if (markedBody && markedBody !== body) {
      markedBody.classList.remove(WORKSPACE_EXPLORER_HIDDEN_CLASS);
      markedBody.removeAttribute(ROOT_ATTRIBUTE);
      markedBody = null;
    }

    if (!cssSupported || !hidden || !body) {
      clearOwnedClass();
      return;
    }

    body.setAttribute(ROOT_ATTRIBUTE, workspaceRoot);
    body.classList.add(WORKSPACE_EXPLORER_HIDDEN_CLASS);
    markedBody = body;
  };

  const setHidden = (nextHidden: boolean): void => {
    if (!stillOwnsDocument()) return;
    hidden = nextHidden;
    update();
  };

  const setRoot = (root: string): void => {
    if (!stillOwnsDocument() || !isWorkspaceRoot(root)) return;
    workspaceRoot = root;
    renderRule();
    update();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    style.remove();
    if (ownedDoc[DOCUMENT_OWNER_KEY] === owner) {
      clearOwnedClass();
      Reflect.deleteProperty(ownedDoc, DOCUMENT_OWNER_KEY);
    }
  };

  const handle: WorkspaceExplorerVisibility = {
    cssSupported,
    update,
    setHidden,
    setRoot,
    dispose,
  };

  update();
  return handle;
}
