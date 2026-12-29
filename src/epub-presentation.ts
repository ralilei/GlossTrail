import { createEl, createSvg } from "./document-elements";
import type { PublicationContentNode, PublicationContentSection } from "./data/publication-contracts";
import type { ReaderStylePreferences } from "./reader-settings";
import { applyReaderBookStyle } from "./reader-settings";

export interface EpubNodePresentation {
  language?: string;
  prose?: true;
  kind?: "figure" | "caption" | "verse" | "code" | "table" | "deleted" | "chapter-lead" | "epigraph" | "note-marker";
  note?: "noteref" | "footnote" | "endnote" | "endnotes";
  image?: "inline" | "illustration" | "marker" | "decorative";
  alignment?: "left" | "center" | "right" | "start" | "end" | "justify";
  hiddenEmptyHeading?: true;
  unavailableAlt?: string;
}
export interface EpubSectionPresentation {
  language?: string;
  primary: boolean;
  note?: "footnote" | "endnote" | "endnotes";
}
type PresentedNode = PublicationContentNode & { epubPresentation?: EpubNodePresentation };
type PresentedSection = PublicationContentSection & { epubPresentation?: EpubSectionPresentation };
const KINDS = ["figure", "caption", "verse", "code", "table", "deleted", "chapter-lead", "epigraph", "note-marker"];
// First match wins if a publisher supplies conflicting epub:type and role values.
const NOTE_TOKENS = [
  ['noteref', 'doc-noteref'],
  ['footnote', 'doc-footnote'],
  ['endnotes', 'rearnotes', 'doc-endnotes'],
  ['endnote', 'rearnote', 'doc-endnote'],
] as const;
const NOTES = NOTE_TOKENS.map(group => group[0]);
const EPUB_PRESENTATION_SPANS = new Set(['figure', 'figcaption', 's', 'del']);
const IMAGES = ["inline", "illustration", "marker", "decorative"];
const ALIGNMENTS = ["left", "center", "right", "start", "end", "justify"];
const IMAGE_ALIGNMENTS = ["left", "center", "right", "start", "end"];
const VIEWABLE_IMAGES = ["inline", "illustration"];

const EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';
const EPUB_XML_NS = 'http://www.w3.org/XML/1998/namespace';
const EMPTY_EPUB_SEMANTIC_TOKENS: readonly string[] = [];

export interface ChapterPresentationCache {
  inheritedLanguage: WeakMap<Element, string | undefined>;
  ordinaryParent: WeakMap<Element, boolean>;
}

export function isPrimaryEpubSpineItem(value: unknown): boolean {
  return value !== false && value !== 'no';
}

export function safeEpubLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  const language = value.trim();
  return /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(language) ? language : undefined;
}

function ownEpubLanguage(element: Element): string | null {
  return element.getAttribute('lang')
    ?? element.getAttributeNS(EPUB_XML_NS, 'lang')
    ?? element.getAttribute('xml:lang');
}

export function epubElementLanguage(element: Element, fallback?: string): string | undefined {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const language = ownEpubLanguage(current);
    if (language !== null) return safeEpubLanguage(language) ?? 'und';
  }
  return safeEpubLanguage(fallback);
}

function projectedEpubLanguage(
  element: Element,
  fallback: string | undefined,
  cache: ChapterPresentationCache | undefined,
): string | undefined {
  const parent = element.parentElement;
  if (!cache || !parent || element.hasAttribute('lang')
    || element.hasAttributeNS(EPUB_XML_NS, 'lang') || element.hasAttribute('xml:lang')) {
    return epubElementLanguage(element, fallback);
  }
  // Cached undefined means the inherited lookup already found no language.
  if (!cache.inheritedLanguage.has(parent)) {
    cache.inheritedLanguage.set(parent, epubElementLanguage(parent, fallback));
  }
  return cache.inheritedLanguage.get(parent);
}

function epubSemanticTokens(element: Element): readonly string[] {
  if (!element.hasAttributes()) return EMPTY_EPUB_SEMANTIC_TOKENS;
  const epub = element.getAttributeNS(EPUB_OPS_NS, 'type') ?? element.getAttribute('epub:type');
  const role = element.getAttribute('role');
  if (!epub && !role) return EMPTY_EPUB_SEMANTIC_TOKENS;
  return `${epub ?? ''} ${role ?? ''}`.split(/\s+/);
}

function epubNoteFromTokens(tokens: readonly string[]): EpubNodePresentation['note'] {
  if (!tokens.length) return undefined;
  for (const group of NOTE_TOKENS) {
    for (const token of group) if (tokens.includes(token)) return group[0];
  }
  return undefined;
}

export function epubNoteRole(element: Element): EpubNodePresentation['note'] {
  return epubNoteFromTokens(epubSemanticTokens(element));
}

function isEpubVerse(tokens: readonly string[]): boolean {
  return tokens.includes('z3998:poem') || tokens.includes('z3998:verse') || tokens.includes('z3998:stanza');
}

function isEpubEpigraph(tokens: readonly string[]): boolean {
  return tokens.includes('epigraph') || tokens.includes('doc-epigraph');
}

function epubTag(element: Element): string {
  return element.localName.toLowerCase();
}

export function needsEpubPresentationSpan(element: Element): boolean {
  const tag = epubTag(element);
  if (EPUB_PRESENTATION_SPANS.has(tag)) return true;
  const tokens = epubSemanticTokens(element);
  return epubNoteFromTokens(tokens) !== undefined || isEpubVerse(tokens) || isEpubEpigraph(tokens);
}

function isEpubHeading(tag: string): boolean {
  return /^h[1-6]$/.test(tag);
}

function isEpubWhitespaceText(node: Node): boolean {
  return node.nodeType === 3 && !(node.textContent ?? '').trim();
}

function someEpubDescendant(root: Element, matches: (element: Element) => boolean): boolean {
  const pending = [root];
  while (pending.length > 0) {
    const parent = pending.pop()!;
    for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
      if (matches(child)) return true;
      pending.push(child);
    }
  }
  return false;
}

function isEpubPublisherCaption(element: Element): boolean {
  const tag = epubTag(element);
  return tag === 'figcaption' || isEpubHeading(tag)
    || (tag === 'p' && element.classList.contains('tushuo'));
}

function isEpubChapterLead(element: Element): boolean {
  if (epubTag(element) !== 'p' || !element.hasAttribute('class') || !element.classList.contains('kaiti')
    || !element.classList.contains('right')) return false;
  const heading = element.previousElementSibling;
  return !!heading && isEpubHeading(epubTag(heading)) && !heading.previousElementSibling;
}

type EpubAlignmentValue = NonNullable<EpubNodePresentation['alignment']>;

function isEpubAlignmentValue(value: string): value is EpubAlignmentValue {
  return ALIGNMENTS.some((alignment) => alignment === value);
}

function explicitEpubAlignment(element: Element): EpubNodePresentation['alignment'] {
  let alignment: EpubNodePresentation['alignment'];
  const style = element.getAttribute('style');
  if (style) {
    for (const declaration of style.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0 || declaration.slice(0, colon).trim().toLowerCase() !== 'text-align') continue;
      const value = declaration.slice(colon + 1).replace(/\s*!important\s*$/i, '').trim().toLowerCase();
      if (isEpubAlignmentValue(value)) alignment = value;
    }
  }
  if (alignment !== undefined) return alignment;
  const value = element.getAttribute('align')?.trim().toLowerCase();
  return value !== undefined && isEpubAlignmentValue(value) ? value : undefined;
}

function isEpubSoloImageLink(link: Element): boolean {
  let foundImage = false;
  for (let child = link.firstChild; child; child = child.nextSibling) {
    if (isEpubWhitespaceText(child) || child.nodeType === 8) continue;
    if (foundImage || child.nodeType !== 1 || epubTag(child as Element) !== 'img') return false;
    foundImage = true;
  }
  return foundImage;
}

function hasEpubChatuImage(element: Element): boolean {
  // The compatibility clue deliberately matches literal XHTML local names.
  for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === 'img') return true;
    if (child.localName !== 'a') continue;
    for (let linked = child.firstElementChild; linked; linked = linked.nextElementSibling) {
      if (linked.localName === 'img') return true;
    }
  }
  return false;
}

function isEpubPublisherFigure(element: Element): boolean {
  if (epubTag(element) !== 'div') return false;
  if (element.classList.contains('chatu') && hasEpubChatuImage(element)) return true;

  let foundImage = false;
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3 && !isEpubWhitespaceText(child)) return false;
    if (child.nodeType !== 1) continue;
    const item = child as Element;
    const tag = epubTag(item);
    if (tag === 'img' || (tag === 'a' && isEpubSoloImageLink(item))) {
      if (foundImage) return false;
      foundImage = true;
    } else if (!isEpubPublisherCaption(item) || someEpubDescendant(item, (nested) => epubTag(nested) === 'img')) {
      return false;
    }
  }
  if (!foundImage) return false;
  const alignment = explicitEpubAlignment(element);
  return alignment !== undefined && IMAGE_ALIGNMENTS.some((value) => value === alignment);
}

function isEpubEmptyH1(element: Element): boolean {
  return epubTag(element) === 'h1' && !element.firstElementChild && !(element.textContent ?? '').trim();
}

const EPUB_TITLE_DESCENDANT_TAGS = new Set([
  'div', 'span', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'strong', 'i', 'em', 'small',
]);

function isEpubBoundedTitleBlock(element: Element, maxLength: number): boolean {
  const length = (element.textContent ?? '').trim().length;
  return length >= 1 && length <= maxLength
    && !someEpubDescendant(element, (nested) => !EPUB_TITLE_DESCENDANT_TAGS.has(epubTag(nested)));
}

function isEpubPublisherTitleBody(body: Element): boolean {
  if (epubTag(body) !== 'body') return false;
  let hasTitle = false;
  let hasImprint = false;
  for (let child = body.firstChild; child; child = child.nextSibling) {
    if (isEpubWhitespaceText(child) || child.nodeType === 8) continue;
    if (child.nodeType !== 1) return false;
    const block = child as Element;
    if (block.hasAttribute('hidden') && isEpubEmptyH1(block)) continue;
    if (epubTag(block) !== 'div') return false;

    if (!hasTitle && block.classList.contains('shuming') && isEpubBoundedTitleBlock(block, 512)) {
      hasTitle = true;
    } else if (!hasImprint && block.classList.contains('chubanshe') && isEpubBoundedTitleBlock(block, 128)) {
      hasImprint = true;
    } else {
      return false;
    }
  }
  return hasTitle && hasImprint;
}

function presentedEpubAlignment(
  element: Element,
  tag: string,
): EpubNodePresentation['alignment'] {
  if (tag !== 'div') return undefined;
  const titleBlock = element.classList.contains('shuming') || element.classList.contains('chubanshe');
  if (!titleBlock && !isEpubPublisherFigure(element)) return undefined;
  const explicit = explicitEpubAlignment(element);
  if (explicit !== undefined) return explicit;
  const parent = element.parentElement;
  return titleBlock && parent && isEpubPublisherTitleBody(parent) ? 'center' : undefined;
}

function isEpubFragmentLink(element: Element): boolean {
  return epubTag(element) === 'a' && (element.getAttribute('href') ?? '').includes('#');
}

function isEpubPublisherNoteMarker(element: Element): boolean {
  return epubTag(element) === 'span' && element.classList.contains('sbiao')
    && someEpubDescendant(element, isEpubFragmentLink);
}

const EPUB_IMAGE_MARKER_TOKENS = new Set([
  'backlink', 'doc-backlink', 'glossref', 'doc-glossref', 'pagebreak', 'doc-pagebreak',
]);
const EPUB_IMAGE_NOTE_LINK_CLASSES = ['footnote', 'endnote', 'noteref', 'footnote-ref', 'endnote-ref'];
const EPUB_IMAGE_MARKER_BOUNDARIES = new Set(['p', 'div', 'figure', 'section', 'body']);

function isEpubFunctionalImageMarker(element: Element): boolean {
  let foundFragmentLink = false;
  let foundSup = false;
  for (let current: Element | null = element; current; current = current.parentElement) {
    const tag = epubTag(current);
    const tokens = epubSemanticTokens(current);
    if (epubNoteFromTokens(tokens) === 'noteref' || isEpubPublisherNoteMarker(current)
      || tokens.some((token) => EPUB_IMAGE_MARKER_TOKENS.has(token))) return true;

    if (tag === 'sup') foundSup = true;
    if (isEpubFragmentLink(current)) {
      foundFragmentLink = true;
      const classes = current.classList;
      if (EPUB_IMAGE_NOTE_LINK_CLASSES.some((name) => classes.contains(name))) return true;
    }
    if (foundFragmentLink && foundSup) return true;
    if (EPUB_IMAGE_MARKER_BOUNDARIES.has(tag)) break;
  }
  return false;
}

function isEpubDecorativeImage(element: Element): boolean {
  const role = element.getAttribute('role');
  return role === 'presentation' || role === 'none' || element.closest('[aria-hidden="true"]') !== null;
}

function epubImageUnit(element: Element): Element {
  const link = element.parentElement;
  if (!link || epubTag(link) !== 'a') return element;
  for (let child = link.firstChild; child; child = child.nextSibling) {
    // Unlike figure discovery, image-unit promotion does not ignore comments in a link.
    if (child !== element && !isEpubWhitespaceText(child)) return element;
  }
  return link;
}

function isEpubIllustration(element: Element): boolean {
  const unit = epubImageUnit(element);
  const parent = unit.parentElement;
  if (!parent) return false;
  const tag = epubTag(parent);
  if (tag !== 'p' && tag !== 'div' && tag !== 'figure') return false;
  const publisherFigure = isEpubPublisherFigure(parent);
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child === unit) continue;
    if (child.nodeType === 3 && !isEpubWhitespaceText(child)) return false;
    if (child.nodeType !== 1) continue;
    const sibling = child as Element;
    if (epubTag(sibling) !== 'figcaption' && !(publisherFigure && isEpubPublisherCaption(sibling))) return false;
  }
  return true;
}

function epubImagePresentation(element: Element): NonNullable<EpubNodePresentation['image']> {
  if (isEpubFunctionalImageMarker(element)) return 'marker';
  if (isEpubDecorativeImage(element)) return 'decorative';
  return isEpubIllustration(element) ? 'illustration' : 'inline';
}

function epubPresentationKind(
  element: Element,
  tag: string,
  tokens: readonly string[],
): EpubNodePresentation['kind'] {
  if (tag === 'figure' || isEpubPublisherFigure(element)) return 'figure';
  if (tag === 'figcaption' || tag === 'caption') return 'caption';
  const parent = element.parentElement;
  if (parent && isEpubPublisherCaption(element) && isEpubPublisherFigure(parent)) return 'caption';
  if (isEpubEpigraph(tokens)) return 'epigraph';
  if (isEpubChapterLead(element)) return 'chapter-lead';
  if (isEpubPublisherNoteMarker(element)) return 'note-marker';
  if (isEpubVerse(tokens)) return 'verse';
  if (tag === 'pre' || tag === 'code') return 'code';
  if (tag === 'table') return 'table';
  if (tag === 's' || tag === 'del') return 'deleted';
  return undefined;
}

const EPUB_NON_PROSE_ANCESTOR_TAGS = new Set([
  'li', 'blockquote', 'pre', 'code', 'table', 'figcaption', 'figure', 'caption',
]);

function hasOrdinaryEpubParent(element: Element, cache?: ChapterPresentationCache): boolean {
  const parent = element.parentElement;
  if (!parent) return true;
  const cached = cache?.ordinaryParent.get(parent);
  if (cached !== undefined) return cached;

  let ordinary = true;
  for (let current: Element | null = parent; current; current = current.parentElement) {
    const tag = epubTag(current);
    if (EPUB_NON_PROSE_ANCESTOR_TAGS.has(tag) || isEpubHeading(tag)) { ordinary = false; break; }
    const tokens = epubSemanticTokens(current);
    if (isEpubVerse(tokens) || isEpubEpigraph(tokens) || isEpubPublisherFigure(current)
      || epubNoteFromTokens(tokens) !== undefined) {
      ordinary = false;
      break;
    }
  }
  cache?.ordinaryParent.set(parent, ordinary);
  return ordinary;
}

export function projectEpubPresentation(
  element: Element,
  node: PublicationContentNode,
  fallbackLanguage?: string,
  cache?: ChapterPresentationCache,
): void {
  if (node.kind === 'text') return;

  const presentation: EpubNodePresentation = {};
  const language = projectedEpubLanguage(element, fallbackLanguage, cache);
  if (language !== undefined) presentation.language = language;

  const tokens = epubSemanticTokens(element);
  const note = epubNoteFromTokens(tokens);
  if (note !== undefined) presentation.note = note;

  const tag = epubTag(element);
  const alignment = presentedEpubAlignment(element, tag);
  if (alignment !== undefined) presentation.alignment = alignment;

  if (tag === 'h1' && node.kind === 'element' && node.tag === 'h1' && node.children.length === 0) {
    const hidden = element.getAttribute('hidden');
    if (hidden !== null && hidden.toLowerCase() !== 'until-found'
      && !element.hasAttribute('id') && isEpubEmptyH1(element)) presentation.hiddenEmptyHeading = true;
  }

  const kind = epubPresentationKind(element, tag, tokens);
  if (kind !== undefined) presentation.kind = kind;

  if (tag === 'p') {
    const ordinaryParent = hasOrdinaryEpubParent(element, cache);
    if (ordinaryParent && note === undefined && kind === undefined && (element.textContent ?? '').trim()) {
      presentation.prose = true;
    }
  }
  if (node.kind === 'image') presentation.image = epubImagePresentation(element);

  if (Object.keys(presentation).length > 0) (node as PresentedNode).epubPresentation = presentation;
}

export function unavailableEpubImage(alt: string): PublicationContentNode {
  const node: PresentedNode = {
    kind: 'element',
    tag: 'span',
    children: [],
    epubPresentation: { unavailableAlt: alt },
  };
  return node;
}

export function presentEpubSection(
  section: PublicationContentSection,
  body: Element | null,
  primary: boolean,
  language?: string,
): void {
  const presentation: NonNullable<PresentedSection['epubPresentation']> = { primary };
  const inherited = body ? epubElementLanguage(body, language) : safeEpubLanguage(language);
  if (inherited !== undefined) presentation.language = inherited;
  const note = body ? epubNoteRole(body) : undefined;
  if (note !== undefined && note !== 'noteref') presentation.note = note;
  (section as PresentedSection).epubPresentation = presentation;
}

function isEpubPresentationRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

const NODE_PRESENTATION_KEYS = [
  'language', 'prose', 'kind', 'note', 'image', 'alignment', 'hiddenEmptyHeading', 'unavailableAlt',
];
const SECTION_PRESENTATION_KEYS = ['primary', 'language', 'note'];

function isOptionalEpubPresentationLanguage(value: unknown): boolean {
  return value === undefined ||
    (typeof value === 'string' && safeEpubLanguage(value) === value);
}

function isOptionalEpubPresentationMember(
  value: unknown,
  allowedValues: readonly string[],
): boolean {
  return value === undefined ||
    (typeof value === 'string' && allowedValues.includes(value));
}

export function readEpubNodePresentation(
  node: PublicationContentNode,
): EpubNodePresentation | undefined {
  const presentation = (node as PresentedNode).epubPresentation;
  if (presentation === undefined) return undefined;

  if (!isEpubPresentationRecord(presentation) || Object.keys(presentation).some(key => !NODE_PRESENTATION_KEYS.includes(key))) {
    throw new Error('unsafe EPUB presentation metadata');
  }

  if (
    !isOptionalEpubPresentationLanguage(presentation.language) ||
    (presentation.prose !== undefined && presentation.prose !== true) ||
    !isOptionalEpubPresentationMember(presentation.kind, KINDS) ||
    !isOptionalEpubPresentationMember(presentation.note, NOTES) ||
    !isOptionalEpubPresentationMember(presentation.image, IMAGES) ||
    !isOptionalEpubPresentationMember(presentation.alignment, ALIGNMENTS) ||
    (presentation.hiddenEmptyHeading !== undefined && (
      presentation.hiddenEmptyHeading !== true ||
      node.kind !== 'element' ||
      node.tag !== 'h1' ||
      !Array.isArray(node.children) ||
      node.children.length !== 0
    )) ||
    (presentation.unavailableAlt !== undefined && typeof presentation.unavailableAlt !== 'string')
  ) {
    throw new Error('unsafe EPUB presentation metadata');
  }

  return presentation;
}

export function renderEpubNodePresentation(
  element: HTMLElement,
  node: PublicationContentNode,
  inheritedLanguage = '',
): string {
  const presentation = readEpubNodePresentation(node);
  if (presentation === undefined) return inheritedLanguage;

  const { language, prose, kind, note, image, alignment, hiddenEmptyHeading, unavailableAlt } =
    presentation;

  if (hiddenEmptyHeading && node.kind === 'element' && !node.targetToken && !node.refToken) {
    element.hidden = true;
  }

  if (language !== undefined && (
    language !== inheritedLanguage || (node.kind !== 'text' && node.targetToken)
  )) {
    element.lang = language;
  }

  if (prose) {
    const indentChinese = /^zh(?:-|$)/i.test(language ?? '');
    if (!element.hasAttribute('class')) {
      element.className = indentChinese ? 'obe-epub-prose obe-epub-indent-zh' : 'obe-epub-prose';
    } else {
      element.classList.add('obe-epub-prose');
      if (indentChinese) element.classList.add('obe-epub-indent-zh');
    }
  }

  if (kind !== undefined) {
    element.classList.add(`obe-epub-${kind}`);
    element.dataset.obeEpubKind = kind;
    // Only a direct caption reserves space on the figure's page.
    if (kind === 'caption' && element.parentElement?.classList.contains('obe-epub-figure')) {
      element.parentElement.classList.add('obe-epub-captioned');
    }
    if (element.localName === 'pre' || element.localName === 'table') {
      element.dataset.readerUiInteractive = '';
    }
  }

  if (note !== undefined) element.dataset.obeEpubNote = note;
  if (alignment !== undefined) element.dataset.obeEpubAlign = alignment;

  if (note === 'noteref' && node.kind === 'element') {
    if (node.refToken) {
      element.dataset.obeNoteref = '';
    } else {
      element.dataset.obeNoteUnavailable = '';
      element.dataset.readerUiInteractive = '';
      element.setAttribute('role', 'link');
      element.setAttribute('aria-disabled', 'true');
      element.setAttribute('aria-label', 'Note target unavailable');
      element.title = 'Note target unavailable';
    }
  }

  if (image !== undefined) element.dataset.obeEpubImage = image;

  if (unavailableAlt !== undefined) {
    element.classList.add('obe-epub-image-unavailable');
    element.setAttribute('role', 'img');
    element.dataset.obeImageAlt = unavailableAlt;
    const message = unavailableAlt === '' ? 'Image unavailable' : `Image unavailable: ${unavailableAlt}`;
    element.setAttribute('aria-label', message);
    element.dataset.obeImageMessage = message;
  }

  return language ?? inheritedLanguage;
}

export function renderEpubSectionPresentation(
  element: HTMLElement,
  section: PublicationContentSection,
): void {
  const presentation = (section as PresentedSection).epubPresentation;
  if (presentation === undefined) return;

  if (!isEpubPresentationRecord(presentation) || typeof presentation.primary !== 'boolean'
    || Object.keys(presentation).some(key => !SECTION_PRESENTATION_KEYS.includes(key))
    || !isOptionalEpubPresentationLanguage(presentation.language)
    || !isOptionalEpubPresentationMember(presentation.note, ['footnote', 'endnote', 'endnotes'])) {
    throw new Error('unsafe EPUB section presentation');
  }

  element.classList.add('obe-epub-section');
  element.dataset.obeEpubPrimary = String(presentation.primary);
  if (typeof presentation.language === 'string') element.lang = presentation.language;
  if (typeof presentation.note === 'string') element.dataset.obeEpubNote = presentation.note;
}

interface EpubPresentationImageControl {
  flow: HTMLElement;
  image: HTMLImageElement;
  reference: Element;
  source: string;
}

const epubPresentationImageControls = new WeakMap<HTMLElement, EpubPresentationImageControl>();
const epubPresentationImageButtons = new WeakMap<HTMLImageElement, HTMLButtonElement>();

function epubPresentationImageSource(image: HTMLImageElement): string {
  return image.currentSrc || image.getAttribute('src') || '';
}

function epubPresentationIsViewableImage(image: HTMLImageElement): boolean {
  const kind = image.dataset.obeEpubImage;
  return VIEWABLE_IMAGES.some((allowed) => allowed === kind);
}

function epubPresentationMatchesImageControl(
  flow: HTMLElement,
  control: EpubPresentationImageControl,
): boolean {
  const { image, reference, source } = control;
  return control.flow === flow
    && flow.contains(image)
    && flow.contains(reference)
    && reference.contains(image)
    && epubPresentationImageSource(image) === source
    && epubPresentationIsViewableImage(image);
}

function epubPresentationRemoveImageButton(
  image: HTMLImageElement,
  button: HTMLButtonElement,
): void {
  epubPresentationImageControls.delete(button);
  if (epubPresentationImageButtons.get(image) === button) {
    epubPresentationImageButtons.delete(image);
  }
  button.remove();
}

function epubPresentationAddImageButtonIcon(
  button: HTMLButtonElement,
  document: Document,
  icon?: (element: HTMLElement, name: string) => void,
): void {
  if (icon) {
    icon(button, 'maximize');
  } else {
    const svg = createSvg(document, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    const path = createSvg(document, 'path');
    path.setAttribute('d', 'M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5');
    svg.appendChild(path);
    button.appendChild(svg);
  }

  // Host icon adapters may embed SVG title text. The control has zero canonical text.
  const walker = document.createTreeWalker(button, 0x4 /* NodeFilter.SHOW_TEXT */);
  const textNodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    textNodes.push(node);
  }
  for (const node of textNodes) {
    node.parentNode?.removeChild(node);
  }
}

function epubPresentationRefreshImageButtons(
  flow: HTMLElement,
  uiText: (key: string) => string,
  icon?: (element: HTMLElement, name: string) => void,
): void {
  const buttons = Array.from(flow.querySelectorAll<HTMLButtonElement>('button[data-obe-epub-open-image]'));
  for (const button of buttons) {
    const control = epubPresentationImageControls.get(button);
    if (control && !epubPresentationMatchesImageControl(flow, control)) {
      epubPresentationRemoveImageButton(control.image, button);
    }
  }

  const images = Array.from(flow.querySelectorAll<HTMLImageElement>('img[data-obe-epub-image]'));
  for (const image of images) {
    if (!epubPresentationIsViewableImage(image)) continue;
    const reference = image.closest('[data-obe-ref]');
    if (!reference || !flow.contains(reference)) continue;

    let button = epubPresentationImageButtons.get(image);
    if (button && (epubPresentationImageControls.get(button)?.flow !== flow || !flow.contains(button))) {
      epubPresentationRemoveImageButton(image, button);
      button = undefined;
    }

    if (!button) {
      button = createEl(flow.ownerDocument, 'button');
      button.type = 'button';
      button.className = 'obe-epub-image-open';
      button.dataset.obeEpubOpenImage = '';
      button.dataset.readerUiInteractive = '';
      reference.after(button);
      epubPresentationAddImageButtonIcon(button, flow.ownerDocument, icon);
      const source = epubPresentationImageSource(image);
      epubPresentationImageButtons.set(image, button);
      epubPresentationImageControls.set(button, { flow, image, reference, source });
    }

    button.setAttribute('aria-label', uiText('View large image'));
    button.title = uiText('View large image');
  }
}

export function findEpubImageViewerTarget(
  flow: HTMLElement,
  button: HTMLElement,
): HTMLImageElement | null {
  if (button.localName !== 'button' || !flow.isConnected || !flow.contains(button)) return null;
  const control = epubPresentationImageControls.get(button);
  return control && epubPresentationMatchesImageControl(flow, control) ? control.image : null;
}

export function applyEpubPresentation(
  flow: HTMLElement,
  preferences: ReaderStylePreferences,
  uiText: (key: string) => string,
  icon?: (element: HTMLElement, name: string) => void,
): void {
  applyReaderBookStyle(flow, preferences);
  flow.classList.add('obe-epub-presentation');
  flow.dataset.obeEpubMode = preferences.readMode;

  for (const element of Array.from(flow.querySelectorAll<HTMLElement>('[data-obe-note-unavailable]'))) {
    const message = uiText('Note target unavailable');
    const label = (element.textContent || '').trim();
    element.setAttribute('aria-label', label ? `${label}: ${message}` : message);
    element.setAttribute('title', message);
  }

  for (const element of Array.from(flow.querySelectorAll<HTMLElement>('.obe-epub-image-unavailable'))) {
    const alt = element.dataset.obeImageAlt || '';
    const message = uiText('Image unavailable') + (alt ? `: ${alt}` : '');
    element.setAttribute('aria-label', message);
    element.dataset.obeImageMessage = message;
  }

  epubPresentationRefreshImageButtons(flow, uiText, icon);
}

export interface EpubNotePreviewTarget {
  token: string;
  element: HTMLElement;
  label: string;
}

function epubPresentationIsRefToken(value: string | undefined): value is string {
  return value !== undefined && /^er-[a-f0-9]{32}-(?:0|[1-9]\d*)$/.test(value);
}

export function findEpubNotePreviewTarget(
  flow: HTMLElement,
  reference: HTMLElement,
): EpubNotePreviewTarget | null {
  if (!flow.contains(reference) || !reference.hasAttribute('data-obe-noteref')) return null;
  const token = reference.dataset.obeRef;
  if (!epubPresentationIsRefToken(token)) return null;

  let element: HTMLElement | null = null;
  for (const candidate of Array.from(flow.querySelectorAll<HTMLElement>('[data-obe-id]'))) {
    if (candidate.dataset.obeId !== token) continue;
    if (element) return null;
    element = candidate;
  }
  if (!element || (!(element.textContent || '').trim() && !element.querySelector('img'))) return null;

  return { token, element, label: (reference.textContent || '').trim() };
}

const epubPresentationNoteDroppedTags = new Set([
  'script', 'style', 'template', 'iframe', 'object', 'svg', 'button',
]);
const epubPresentationNoteAllowedTags = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i',
  'blockquote', 'pre', 'code', 'br', 'div', 'span', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'td', 'th', 'caption', 'sup', 'sub',
]);

function epubPresentationCopyNoteNode(node: Node, document: Document, depth: number): Node | null {
  if (depth > 64) throw new Error('EPUB note preview exceeds nesting limit');
  if (node.nodeType === node.TEXT_NODE) return document.createTextNode(node.textContent || '');
  if (node.nodeType !== node.ELEMENT_NODE) return null;

  const original = node as HTMLElement;
  const tag = original.localName.toLowerCase();
  if (epubPresentationNoteDroppedTags.has(tag)) return null;

  if (original.classList.contains('obe-epub-image-unavailable')) {
    const placeholder = createEl(document, 'span');
    placeholder.className = 'obe-epub-image-unavailable';
    placeholder.setAttribute('role', 'img');
    placeholder.setAttribute('aria-label', original.getAttribute('aria-label') || 'Image unavailable');
    placeholder.dataset.obeImageAlt = original.dataset.obeImageAlt || '';
    placeholder.dataset.obeImageMessage = original.dataset.obeImageMessage || 'Image unavailable';
    return placeholder;
  }

  if (tag === 'img') {
    const src = original.getAttribute('src');
    if (!src || !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(src)) return null;
    const image = createEl(document, 'img');
    image.setAttribute('src', src);
    image.setAttribute('alt', original.getAttribute('alt') ?? '');
    const kind = original.dataset.obeEpubImage;
    if (kind !== undefined && IMAGES.some((allowed) => allowed === kind)) {
      image.dataset.obeEpubImage = kind;
    }
    return image;
  }

  const token = original.dataset.obeRef;
  let copy: HTMLElement;
  if (epubPresentationIsRefToken(token)) {
    copy = createEl(document, 'a');
    copy.setAttribute('href', '#');
    copy.dataset.obeRef = token;
    copy.classList.add('obe-epub-preview-link');
  } else {
    copy = createEl(document, epubPresentationNoteAllowedTags.has(tag) ? tag : 'span');
  }

  const kind = original.dataset.obeEpubKind;
  if (kind !== undefined && KINDS.includes(kind) && original.classList.contains(`obe-epub-${kind}`)) {
    copy.classList.add(`obe-epub-${kind}`);
    copy.dataset.obeEpubKind = kind;
  }
  const language = safeEpubLanguage(original.lang);
  if (language !== undefined) copy.lang = language;

  for (const child of Array.from(original.childNodes)) {
    const copiedChild = epubPresentationCopyNoteNode(child, document, depth + 1);
    if (copiedChild) copy.appendChild(copiedChild);
  }
  return copy;
}

export function copyEpubNoteContent(source: HTMLElement, destination: HTMLElement): void {
  const root = epubPresentationCopyNoteNode(source, destination.ownerDocument, 0);
  if (root) destination.replaceChildren(root);
  else destination.replaceChildren();
}
