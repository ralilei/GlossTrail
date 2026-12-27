// Keep nodes detached until the caller commits the complete UI. The owning
// window may differ from the focused one. Detached documents have no window.
export function createEl<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K];
export function createEl(doc: Document, tag: string): HTMLElement;
export function createEl(doc: Document, tag: string): HTMLElement {
  const view = doc.defaultView;
  return view?.createEl ? view.createEl(tag as keyof HTMLElementTagNameMap) : doc.createElement(tag);
}
