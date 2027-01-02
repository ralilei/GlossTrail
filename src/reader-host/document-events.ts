import { createEl } from "../document-elements";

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

// Test the two length values in this window. Do not emulate indentation with
// generated text: it changes line breaks, selection geometry and page counts.
const indentation = new WeakMap<Document, { style: HTMLStyleElement; readers: number }>();

export function bindReaderIndentation(doc: Document): () => void {
  let entry = indentation.get(doc);
  if (!entry) {
    const css = doc.defaultView?.CSS;
    if (css?.supports && (!css.supports("text-indent", "2em") || !css.supports("text-indent", "0"))) {
      return () => {};
    }
    const style = createEl(doc, "style");
    style.dataset.obeReaderIndent = "";
    style.textContent = `
      .obe-reader-v2 .obe-epub-presentation[data-first-line-indent="two"] p.obe-epub-prose,
      .obe-reader-v2 .obe-epub-presentation[data-first-line-indent="auto"] p.obe-epub-prose.obe-epub-indent-zh {
        text-indent: 2em;
      }
      .obe-reader-v2 .obe-epub-presentation p.obe-epub-prose,
      .obe-reader-v2 .obe-epub-presentation p:not(.obe-epub-prose),
      .obe-reader-v2 .obe-epub-presentation :is(.obe-epub-code,.obe-epub-verse),
      .obe-reader-v2 .obe-epub-presentation table.obe-epub-table,
      .obe-epub-note-copy :is(.obe-epub-code,.obe-epub-verse,.obe-epub-table) {
        text-indent: 0;
      }`;
    doc.head.append(style);
    entry = { style, readers: 0 };
    indentation.set(doc, entry);
  }
  entry.readers++;
  return () => {
    if (--entry.readers === 0) {
      entry.style.remove();
      indentation.delete(doc);
    }
  };
}

// Only active panes participate. Never scan the workspace or the book on
// selection, and retire the previous window's anchors when a leaf moves.
const noticePanes = new WeakMap<Document, Set<HTMLElement>>();

export function setReaderNoticeAction(doc: Document, root: HTMLElement, action: "note" | "popup" | null): void {
  if (doc.body.classList.contains("is-mobile")) action = null;
  if ((root.dataset.obeNoticeAction ?? null) === action) return;
  const panes = noticePanes.get(doc) ?? new Set<HTMLElement>();
  if (action) {
    root.dataset.obeNoticeAction = action;
    panes.add(root);
    noticePanes.set(doc, panes);
  } else {
    delete root.dataset.obeNoticeAction;
    root.classList.remove("obe-reader-second-action");
    panes.delete(root);
  }
  doc.body.classList.toggle("obe-reader-notice-active", panes.size > 0);
  // Anchor names resolve to the last eligible element in tree order. Keep
  // the first pane separate regardless of the order the drafts opened.
  let first: HTMLElement | undefined;
  for (const pane of panes) {
    if (!first || (first.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_PRECEDING)) first = pane;
  }
  for (const pane of panes) pane.classList.toggle("obe-reader-second-action", pane !== first);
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
