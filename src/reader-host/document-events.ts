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
