// Keep nodes detached until the caller commits the complete UI. The owning
// window may differ from the focused one. Detached documents have no window.
export function createEl<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K];
export function createEl(doc: Document, tag: string): HTMLElement;
export function createEl(doc: Document, tag: string): HTMLElement {
  const view = doc.defaultView;
  return view?.createEl ? view.createEl(tag as keyof HTMLElementTagNameMap) : doc.createElement(tag);
}

export function createSvg<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K): SVGElementTagNameMap[K] {
  const view = doc.defaultView;
  return view?.createSvg ? view.createSvg(tag) : doc.createElementNS("http://www.w3.org/2000/svg", tag);
}

export function createFragment(doc: Document): DocumentFragment {
  const view = doc.defaultView;
  return view?.createFragment ? view.createFragment() : doc.createDocumentFragment();
}
