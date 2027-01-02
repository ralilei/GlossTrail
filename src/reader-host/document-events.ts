/**
 * A desktop leaf can be adopted by another document without closing the view.
 * Keep document-level listeners on the same document as the reader's elements.
 */
export function observeReaderDocument(
  root: HTMLElement,
  attach: (document: Document) => () => void,
): () => void {
  let owner = root.ownerDocument;
  let detach = attach(owner);
  let disposed = false;

  const sync = (): void => {
    if (disposed || root.ownerDocument === owner) return;
    detach();
    owner = root.ownerDocument;
    detach = attach(owner);
  };

  const unwatch = root.onWindowMigrated?.(sync);
  // An adopted element retains its own listeners even if the host does not
  // publish a migration event. Rebind before a new gesture or keyboard input.
  const fallbackEvents = ["pointerdown", "focusin", "keydown"] as const;
  for (const type of fallbackEvents) root.addEventListener(type, sync, true);

  return () => {
    if (disposed) return;
    disposed = true;
    unwatch?.();
    for (const type of fallbackEvents) root.removeEventListener(type, sync, true);
    detach();
  };
}

/** A native close tool may be re-created with only its localized name and icon.
 * Watch the host chrome, never book content or the rest of the workspace. */
export function observeReaderModalChrome(root: HTMLElement): (() => void) | undefined {
  const modal = root.parentElement;
  const shell = modal?.parentElement;
  const Observer = root.ownerDocument.defaultView?.MutationObserver;
  if (!Observer || !modal?.matches(".modal.obe-fullscreen-modal") || !shell?.matches(".obe-fullscreen-container")) return;

  const chrome = [shell, modal];
  const marked = new Set<Element>();
  const observer = new Observer(refresh);
  function clear() {
    observer.disconnect();
    for (const button of marked) button.removeAttribute("data-obe-close-icon");
    marked.clear();
  }
  function refresh() {
    clear();
    for (const parent of chrome) {
      observer.observe(parent, { childList: true });
      for (const child of Array.from(parent.children)) {
        if (child === root || child === modal || child.matches(".modal-container, .modal-bg")) continue;
        observer.observe(child, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
        for (const icon of Array.from(child.querySelectorAll("svg.lucide-x"))) {
          const button = icon.closest(".modal-header-button");
          if (button && child.contains(button) && button.closest(".modal-container") === shell) {
            button.setAttribute("data-obe-close-icon", "");
            marked.add(button);
          }
        }
      }
    }
  }
  refresh();
  return clear;
}
