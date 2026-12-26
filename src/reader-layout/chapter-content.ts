// Work in a detached document first. A book's markup must not install active
// content in the Obsidian document when it is attached for measurement.
const inactiveOnly = "script, style, link, base, meta, iframe, frame, object, embed, portal, form, input, button, textarea, select, template, foreignObject, animate, animateMotion, animateTransform, set";
const urlAttributes = new Set(["href", "src", "poster", "xlink:href", "background", "action", "formaction", "data", "codebase"]);

export function appendChapterHtml(target: HTMLElement, html: string): void {
  const Parser = target.ownerDocument.defaultView?.DOMParser ?? DOMParser;
  const content = new Parser().parseFromString(html, "text/html").body;
  for (const element of Array.from(content.querySelectorAll(inactiveOnly))) element.remove();
  for (const element of Array.from(content.querySelectorAll("*"))) {
    if (element.localName.includes("-") && element.namespaceURI === "http://www.w3.org/1999/xhtml") {
      element.replaceWith(...Array.from(element.childNodes));
      continue;
    }
    for (const { name, value } of Array.from(element.attributes)) {
      const url = urlAttributes.has(name) ? Array.from(value, c => c.charCodeAt(0) > 32 ? c : "").join("") : "";
      const scheme = /^([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase();
      if (name.startsWith("on") || ["is", "autofocus", "srcdoc", "ping", "srcset", "form"].includes(name)
        || (scheme && !["http", "https", "mailto", "app", "blob"].includes(scheme)
          && !(scheme === "data" && name === "src" && /^data:image\/(?:png|jpe?g|webp|gif|avif|svg\+xml)[;,]/i.test(url)))) {
        element.removeAttribute(name);
      }
    }
    if (element.localName === "a") element.setAttribute("rel", "noopener noreferrer");
  }
  target.append(...Array.from(content.childNodes));
}

export function chapterBlocks(content: HTMLElement): Element[] {
  const explicit = Array.from(content.querySelectorAll("[data-block-index], [data-obe-block]"));
  if (explicit.length) return explicit;
  const selector = "p, h1, h2, h3, h4, h5, h6, blockquote, li, pre, figure, table, hr, dt, dd";
  const blocks = Array.from(content.querySelectorAll(selector)).filter(element => !element.parentElement?.closest(selector));
  return blocks.length ? blocks : Array.from(content.children);
}
