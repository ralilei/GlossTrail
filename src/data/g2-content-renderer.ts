import { createEl, createFragment } from "../document-elements";
import type { PublicationContentNode, PublicationContentSection } from "./publication-contracts";
import { EPUB_TEXT_NORMALIZATION, isEpubImageCfiPath, isJsonObject, isPublicationRuntimeToken, isStableId, type EpubSelectionPayload, type SelectionSnapshot } from "./contracts";
import { captureEpubTextLocator, captureRenderedEpubText, type SectionTextMap } from "../anchor";
import { readEpubNodePresentation, renderEpubNodePresentation, renderEpubSectionPresentation } from "../epub-presentation";
import { isTrustedRasterImageDimensions } from "../publication/raster-image-dimensions";

type ContentContainer = HTMLElement | DocumentFragment;
type RenderedImage = { element: HTMLImageElement; cfiPath: string; src: string };
type RenderSession = { doc: Document; fragment: DocumentFragment; scope?: string; targets: Set<string>; refs: string[]; verifiedRasterUrls: Set<string> };

const TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "strong", "em", "b", "i",
  "blockquote", "pre", "code", "br", "div", "span", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "sup", "sub",
]);
const IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_IMAGE_URL_LENGTH = 11_000_000;
const MAX_DEPTH = 32;
const sectionImages = new WeakMap<Element, RenderedImage[]>();

export function renderedEpubImages(section: Element): readonly RenderedImage[] { return sectionImages.get(section) ?? []; }

function plainContentObject(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function applyRuntimeTarget(element: HTMLElement, token: string | undefined, scope: string | undefined, session: RenderSession) {
  if (token === undefined) return;
  if (!scope || !isPublicationRuntimeToken(token, scope) || session.targets.has(token)) throw new Error("unsafe or duplicate EPUB runtime target");
  session.targets.add(token);
  element.dataset.obeId = token;
}

function applyContentReference(element: HTMLElement, token: string | undefined, scope: string | undefined, session: RenderSession) {
  if (token === undefined) return;
  if (!scope || !isPublicationRuntimeToken(token, scope)) throw new Error("unsafe EPUB runtime reference");
  session.refs.push(token);
  element.dataset.obeRef = token;
  element.classList.add("obe-footnote-ref"); // Reserved presentation hook; never emit a source URL.
  element.setAttribute("role", "link"); element.tabIndex = 0;
  element.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || !element.isConnected) return;
    event.preventDefault(); event.stopPropagation(); element.click();
  });
}

function isValidRasterUrl(value: unknown, session: RenderSession): value is string {
  if (typeof value !== "string" || value.length > MAX_IMAGE_URL_LENGTH) return false;
  if (session.verifiedRasterUrls.has(value)) return true;
  if (!IMAGE.test(value)) return false;
  // The set belongs to one projection and only references existing strings.
  // Cap dictionary growth for galleries with many distinct images.
  if (session.verifiedRasterUrls.size < 256) session.verifiedRasterUrls.add(value);
  return true;
}

function renderNode(parent: HTMLElement, node: PublicationContentNode, session: RenderSession, images: RenderedImage[], scope: string | undefined,
  depth: number, inheritedLanguage: string): void {
  if (depth > MAX_DEPTH) throw new Error("EPUB content exceeds nesting limit");
  // Budget actual nodes, not both nodes and their child arrays in the generic JSON limit.
  if (!plainContentObject(node) || !isJsonObject(node.kind === "element" ? { ...node, children: [] } : node)) throw new Error("unsafe EPUB content node");
  switch (node.kind) {
    case "text":
      if (typeof node.text !== "string") break;
      readEpubNodePresentation(node);
      parent.appendChild(session.doc.createTextNode(node.text));
      return;
    case "image": {
      if (!isValidRasterUrl(node.src, session) || typeof node.alt !== "string") break;
      const hasWidth = node.width !== undefined, hasHeight = node.height !== undefined;
      if (hasWidth !== hasHeight || (hasWidth && !isTrustedRasterImageDimensions(node.width, node.height))) throw new Error("unsafe EPUB image dimensions");
      const presentation = readEpubNodePresentation(node), image = createEl(session.doc, "img");
      if (hasWidth && hasHeight && presentation?.image === "illustration") {
        image.dataset.obeImageSize = "hinted";
        image.style.setProperty("--obe-epub-image-source-width", `${node.width}px`);
        image.style.setProperty("--obe-epub-image-ratio", String(node.width! / node.height!));
      }
      image.alt = node.alt;
      image.src = node.src;
      applyRuntimeTarget(image, node.targetToken, scope, session);
      renderEpubNodePresentation(image, node, "", parent);
      if (node.imageCfiPath !== undefined) {
        const role = readEpubNodePresentation(node)?.image;
        if (!isEpubImageCfiPath(node.imageCfiPath) || (role !== "inline" && role !== "illustration")) throw new Error("unsafe EPUB image position metadata");
        images.push({ element: image, cfiPath: node.imageCfiPath, src: node.src });
      }
      parent.appendChild(image);
      return;
    }
    case "element": {
      if (!TAGS.has(node.tag) || !Array.isArray(node.children)) break;
      const element: HTMLElement = createEl(session.doc, node.tag);
      applyRuntimeTarget(element, node.targetToken, scope, session);
      const language = renderEpubNodePresentation(element, node, inheritedLanguage, parent);
      applyContentReference(element, node.refToken, scope, session);
      for (const child of node.children as readonly PublicationContentNode[]) {
        renderNode(element, child, session, images, scope, depth + 1, language);
      }
      parent.appendChild(element);
      return;
    }
  }
  throw new Error("unsafe EPUB content node");
}

function renderChapter(session: RenderSession, section: PublicationContentSection, index: number) {
  if (!plainContentObject(section) || !isJsonObject({ ...section, nodes: [] }) || !Array.isArray(section.nodes)) throw new Error("unsafe EPUB content section");
  if (section.runtimeScope !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(section.runtimeScope) || (session.scope !== undefined && session.scope !== section.runtimeScope)) {
      throw new Error("unsafe EPUB runtime scope");
    }
    session.scope = section.runtimeScope;
  }
  const chapter = createEl(session.doc, "section");
  chapter.className = "obe-section";
  chapter.dataset.sectionIndex = String(index);
  applyRuntimeTarget(chapter, section.targetToken, section.runtimeScope, session);
  renderEpubSectionPresentation(chapter, section);
  const language = chapter.lang, images: RenderedImage[] = [];
  for (const node of section.nodes as readonly PublicationContentNode[]) {
    renderNode(chapter, node, session, images, section.runtimeScope, 0, language);
  }
  if (images.length) sectionImages.set(chapter, images);
  session.fragment.appendChild(chapter);
}

/** The original content remains live until a complete, validated detached tree can replace it. */
export function renderG2Content(container: ContentContainer, sections: readonly PublicationContentSection[]): void;
export function renderG2Content(container: ContentContainer, sections: readonly PublicationContentSection[], yieldAndCheckOwner: () => Promise<boolean>): Promise<boolean>;
export function renderG2Content(container: ContentContainer, sections: readonly PublicationContentSection[],
  yieldAndCheckOwner?: () => Promise<boolean>): void | Promise<boolean> {
  const doc = container.ownerDocument;
  const session: RenderSession = { doc, fragment: createFragment(doc), targets: new Set(), refs: [], verifiedRasterUrls: new Set() };
  function publish() {
    if (session.refs.some(token => !session.targets.has(token))) throw new Error("missing EPUB runtime target");
    container.replaceChildren(session.fragment);
  }

  if (!yieldAndCheckOwner) {
    for (const [index, section] of sections.entries()) renderChapter(session, section, index);
    publish(); return;
  }
  return (async () => {
    let budgetStart = performance.now();
    for (const [index, section] of sections.entries()) {
      renderChapter(session, section, index);
      if (index + 1 < sections.length && performance.now() - budgetStart >= 24) {
        if (!await yieldAndCheckOwner()) return false;
        budgetStart = performance.now();
      }
    }
    publish(); return true;
  })();
}

function isGeneratedSection(node: Element): boolean { return node.tagName === "SECTION" && node.hasAttribute("data-section-index"); }

type ChapterSequence = { length: number; observer: MutationObserver };
const chapterSequences = new WeakMap<HTMLElement, ChapterSequence>();

export function releaseEpubChapterSequence(container: HTMLElement): void {
  const cached = chapterSequences.get(container);
  if (!cached) return;
  chapterSequences.delete(container);
  cached.observer.disconnect();
}

function hasCurrentChapterSequence(container: HTMLElement, start: Element, index: number, length: number): boolean {
  const cached = chapterSequences.get(container);
  if (cached) {
    if (cached.observer.takeRecords().length === 0) {
      // renderedSection already proved that start is a direct SECTION child
      // with this index. The cached validation proved that each index is unique.
      return cached.length === length && index < cached.length;
    }
    releaseEpubChapterSequence(container);
  }
  const Observer = container.ownerDocument.defaultView?.MutationObserver;
  const chapterLimit = 4096;
  let chapters: Element[] | undefined = Observer && container.isConnected && length >= 16 && length <= chapterLimit ? [] : undefined;
  let position = 0;
  for (let chapter = container.firstElementChild; chapter; chapter = chapter.nextElementSibling) {
    if (chapter.tagName !== "SECTION") continue;
    if (chapters?.length === chapterLimit) chapters = undefined;
    chapters?.push(chapter);
    if (!isGeneratedSection(chapter)) continue;
    if (chapter.getAttribute("data-section-index") !== String(position) || (position === index && chapter !== start)) return false;
    position++;
  }
  if (position !== length || index >= position) return false;

  if (Observer && chapters) {
    let observer: MutationObserver | undefined;
    try {
      observer = new Observer(() => {
        if (chapterSequences.get(container)?.observer === observer) releaseEpubChapterSequence(container);
      });
      // Observe the chapter list and direct chapter-marker changes only. Text
      // edits and highlight wrappers inside a chapter cannot change its index.
      if (typeof observer.takeRecords !== "function" || typeof observer.disconnect !== "function") return true;
      observer.observe(container, { childList: true });
      const options = { attributes: true, attributeFilter: ["data-section-index"] };
      for (const chapter of chapters) observer.observe(chapter, options);
      chapterSequences.set(container, { length, observer });
    } catch {
      observer?.disconnect();
    }
  }
  return true;
}

function renderedSection(container: HTMLElement, node: Node): HTMLElement | null {
  if (!container.contains(node)) return null;
  let current = node.nodeType === 1 ? node as HTMLElement : node.parentElement;
  while (current && current.parentElement !== container) current = current.parentElement;
  return current && isGeneratedSection(current) ? current : null;
}

/** Optional text maps belong only to the current synchronous, DOM-stable capture phase. */
export function captureV3Selection(
  container: HTMLElement, sections: readonly PublicationContentSection[], range: Range,
  provenance: Pick<EpubSelectionPayload, "sourceId" | "generation" | "purpose">, sectionMap?: SectionTextMap,
): SelectionSnapshot | null {
  if (!isStableId(provenance.sourceId) || !Number.isSafeInteger(provenance.generation)
    || provenance.generation < 0 || !["highlight", "resume"].includes(provenance.purpose)) return null;
  const start = renderedSection(container, range.startContainer), end = renderedSection(container, range.endContainer);
  if (!start || start !== end) return null;
  const ordinal = start.dataset.sectionIndex;
  if (!ordinal || !/^(0|[1-9]\d*)$/.test(ordinal)) return null;
  const index = Number(ordinal);
  // STYLE and paginator end-markers are not part of the chapter sequence.
  if (!Number.isSafeInteger(index) || !sections[index]) return null;
  if (!hasCurrentChapterSequence(container, start, index, sections.length)) return null;
  const href = sections[index].sourceHref;
  if (sectionMap && (sectionMap.root !== start || sectionMap.spineHref !== href || sectionMap.profile !== EPUB_TEXT_NORMALIZATION)) return null;
  const locator = sectionMap ? captureEpubTextLocator(sectionMap, range, provenance.purpose)
    : captureRenderedEpubText(container, start, href, range, provenance.purpose);
  return locator ? { format: "epub", payload: {
    ...locator.payload, sourceId: provenance.sourceId, generation: provenance.generation, purpose: provenance.purpose,
  } } : null;
}
