// Keep nodes detached until the caller commits the complete UI. The owning
// window may differ from the focused one. Detached documents have no window.
const HTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const templates = new WeakMap<Document, Map<string, Element>>();

function importElement(doc: Document, namespace: string | null, tag: string): Element {
  let ownedTemplates = templates.get(doc);
  if (!ownedTemplates) templates.set(doc, ownedTemplates = new Map<string, Element>());
  const key = (namespace ?? "") + " " + tag;
  let template = ownedTemplates.get(key);
  if (!template) {
    // A detached document cannot call its own SDK helpers. Use an empty
    // template and import it so the new node has the destination realm.
    // Without SDK helpers, the DOM can provide an empty namespaced template.
    const host = typeof window === "undefined" ? undefined : window;
    if (namespace === HTML && doc.contentType === "text/html" && host?.createEl) {
      template = host.createEl(tag as keyof HTMLElementTagNameMap);
    } else if (namespace === SVG && host?.createSvg) {
      template = host.createSvg(tag as keyof SVGElementTagNameMap);
    } else {
      template = doc.implementation.createDocument(namespace, tag).documentElement;
    }
    ownedTemplates.set(key, template);
  }
  return doc.importNode(template, false);
}

export function createEl<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K];
export function createEl(doc: Document, tag: string): HTMLElement;
export function createEl(doc: Document, tag: string): HTMLElement {
  const view = doc.defaultView;
  if (view?.createEl) return view.createEl(tag as keyof HTMLElementTagNameMap);
  if (doc.contentType === "text/html") {
    return importElement(doc, HTML, tag.replace(/[A-Z]/g, letter => letter.toLowerCase())) as HTMLElement;
  }
  return importElement(doc, doc.contentType === "application/xhtml+xml" ? HTML : null, tag) as HTMLElement;
}

export function createSvg<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K): SVGElementTagNameMap[K] {
  const view = doc.defaultView;
  return view?.createSvg ? view.createSvg(tag) : importElement(doc, SVG, tag) as SVGElementTagNameMap[K];
}

export function createFragment(doc: Document): DocumentFragment {
  const view = doc.defaultView;
  return view?.createFragment ? view.createFragment() : doc.createRange().cloneContents();
}
