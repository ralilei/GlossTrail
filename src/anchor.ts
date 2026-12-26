import type { PublicationContentNode } from "./data/publication-contracts";
import type { EpubAnchorV1 } from "./annotation-format";
import {
  EPUB_QUOTE_CONTEXT_LENGTH, EPUB_TEXT_NORMALIZATION, isEpubTextRange, validateEpubTextLocator,
  type EpubTextQuote, type TypedEpubTextLocator,
} from "./data/contracts";

// Numeric DOM node types also work in parser documents without a global Node constructor.
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SAFE_BLOCK_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "DIV"]);
export type SectionTextProfile = "text-v1" | typeof EPUB_TEXT_NORMALIZATION;

const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGCAPTION",
  "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI",
  "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TBODY", "TD", "TFOOT",
  "TH", "THEAD", "TR", "UL",
]);
const IGNORED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

export interface TextNodeMapping {
  node: Text;
  canonicalStart: number;
  canonicalEnd: number;
  /** Null when raw UTF-16 offsets and canonical offsets coincide. */
  domToCanonical: number[] | null;
}

export interface SectionTextMap {
  root: Element;
  spineHref: string;
  profile?: SectionTextProfile;
  text: string;
  nodes: TextNodeMapping[];
  contentFingerprint?: string;
  boundaryOffsets?: Map<Element, number[]>;
}

/** JSON locators need canonical text, not DOM ranges or per-character DOM offset tables. */
export type EpubTextIndex = Pick<SectionTextMap, "spineHref" | "profile" | "text">;

export function indexProjectedEpubText(nodes: readonly PublicationContentNode[], spineHref: string): EpubTextIndex {
  const chunks: string[] = [];
  let nonemptyTextNodes = 0;
  const append = (children: readonly PublicationContentNode[]) => {
    for (const node of children) {
      if (node.kind === "text") {
        if (node.text.length) {
          nonemptyTextNodes++;
          chunks.push(node.text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " "));
        }
      } else if (node.kind === "element") {
        if (node.tag === "br") { chunks.push("\n"); continue; }
        const before = nonemptyTextNodes;
        append(node.children);
        // BR contributes LF but is not a text node. Image/BR-only blocks get no trailing LF.
        if (before !== nonemptyTextNodes && SAFE_BLOCK_TAGS.has(node.tag.toUpperCase())) chunks.push("\n");
      }
    }
  };
  append(nodes);
  return { spineHref, profile: EPUB_TEXT_NORMALIZATION, text: chunks.join("") };
}

interface ChapterHeading {
  level: number;
  title: string;
}

export type LocateResult =
  | { status: "exact"; start: number; end: number; reason?: string }
  | { status: "approximate"; start: number; end: number; reason: string }
  | { status: "ambiguous"; candidates: Array<{ start: number; end: number }> }
  | { status: "missing"; reason: string };

type EndpointAffinity = "start" | "end";

interface DomPoint {
  node: Node;
  offset: number;
}

interface SyntheticBoundary {
  start: number;
  end: number;
  before: DomPoint;
  after: DomPoint;
}

interface MutableMap {
  text: string;
  nodes: TextNodeMapping[];
  captureStarts?: Map<Node, number>;
  nonemptyNodes: number;
  endsWithLf: boolean;
  boundaryOffsets: Map<Element, number[]>;
  syntheticBoundaries: SyntheticBoundary[];
}

interface EndpointIndex {
  boundaries: SyntheticBoundary[];
  lookups: number;
  byText?: Map<Node, TextNodeMapping>;
}

const endpointIndexes = new WeakMap<SectionTextMap, EndpointIndex>();

function normalizeText(value: string): { text: string; domToCanonical: number[] | null } {
  // Only CRLF changes UTF-16 length. Lone CR and NBSP still normalize their character.
  if (!value.includes("\r\n")) return { text: value.replace(/\r/g, "\n").replace(/\u00a0/g, " "), domToCanonical: null };
  const chars: string[] = [];
  const domToCanonical = [0];
  let canonicalOffset = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "\r") {
      if (value[index + 1] === "\n") {
        chars.push("\n");
        canonicalOffset += 1;
        domToCanonical[index + 1] = canonicalOffset;
        domToCanonical[index + 2] = canonicalOffset;
        index += 1;
        continue;
      }
      chars.push("\n");
      canonicalOffset += 1;
      domToCanonical[index + 1] = canonicalOffset;
      continue;
    }
    const char = value[index] === " " ? " " : value[index];
    chars.push(char);
    canonicalOffset += char.length;
    domToCanonical[index + 1] = canonicalOffset;
  }
  return { text: chars.join(""), domToCanonical };
}

function appendText(map: MutableMap, node: Text): void {
  const start = map.text.length;
  const value = node.nodeValue || "";
  if (map.captureStarts) {
    map.captureStarts.set(node, start);
    if (value) {
      map.nonemptyNodes++;
      map.text += value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
    }
    return;
  }
  const normalized = normalizeText(value);
  map.text += normalized.text;
  if (normalized.text.length) {
    map.nonemptyNodes++;
    map.endsWithLf = normalized.text.endsWith("\n");
  }
  map.nodes.push({
    node,
    canonicalStart: start,
    canonicalEnd: map.text.length,
    domToCanonical: normalized.domToCanonical,
  });
}

function appendBoundary(map: MutableMap): { start: number; end: number } | null {
  return !map.text || map.endsWithLf ? null : appendLineBreak(map);
}

function appendLineBreak(map: MutableMap): { start: number; end: number } {
  const start = map.text.length;
  map.text += "\n";
  map.endsWithLf = true;
  return { start, end: map.text.length };
}

function walk(node: Node, map: MutableMap, parent?: Element, parentChildIndex?: number, profile: SectionTextProfile = "text-v1"): void {
  if (node.nodeType === TEXT_NODE) {
    appendText(map, node as Text);
    return;
  }
  if (node.nodeType !== ELEMENT_NODE) return;
  const element = node as Element;
  const tag = profile === EPUB_TEXT_NORMALIZATION ? element.tagName.toUpperCase() : element.tagName;
  if (IGNORED_TAGS.has(tag)) return;
  if (tag === "BR") {
    const boundary = appendLineBreak(map);
    if (map.captureStarts) return;
    const childIndex = parentChildIndex ?? 0;
    const before = parent
      ? { node: parent, offset: childIndex }
      : { node: element, offset: 0 };
    const after = parent
      ? { node: parent, offset: childIndex + 1 }
      : before;
    map.syntheticBoundaries.push({ ...boundary, before, after });
    map.boundaryOffsets.set(element, [boundary.start, boundary.end]);
    return;
  }
  const safeProfile = profile === EPUB_TEXT_NORMALIZATION;
  // The projection root is a host container, not publication content; nested DIVs still contribute their LF.
  const isBlock = (safeProfile ? !!parent && SAFE_BLOCK_TAGS.has(tag) : BLOCK_TAGS.has(tag));
  const before = map.nonemptyNodes;
  const boundaries = map.captureStarts ? undefined : [map.text.length];
  let childCount = 0;
  for (let child = element.firstChild; child; child = child.nextSibling) {
    walk(child, map, element, childCount++, profile);
    boundaries?.push(map.text.length);
  }
  // The separator after a block is structural. A DOM point at the end of the
  // block is before that separator, just like a text-node endpoint at the end.
  if (isBlock && (!safeProfile || map.nonemptyNodes !== before)) {
    const contentEnd = map.text.length;
    // Safe-content keeps every nested block LF, but never manufactures text for an empty/image block.
    const boundary = safeProfile ? appendLineBreak(map) : appendBoundary(map);
    if (!boundaries) return;
    boundaries[boundaries.length - 1] = contentEnd;
    if (boundary) {
      const childIndex = parentChildIndex ?? 0;
      const before = { node: element, offset: childCount };
      const after = parent
        ? { node: parent, offset: childIndex + 1 }
        : before;
      map.syntheticBoundaries.push({ ...boundary, before, after });
    }
  }
  if (boundaries) map.boundaryOffsets.set(element, boundaries);
}

export function buildSectionTextMap(
  root: Element, spineHref: string, contentFingerprint?: string, profile: SectionTextProfile = "text-v1",
): SectionTextMap {
  const map: MutableMap = {
    text: "",
    nodes: [],
    nonemptyNodes: 0,
    endsWithLf: false,
    boundaryOffsets: new Map(),
    syntheticBoundaries: [],
  };
  walk(root, map, undefined, undefined, profile);
  const sectionMap = {
    root,
    profile,
    spineHref,
    text: map.text,
    nodes: map.nodes,
    contentFingerprint,
    boundaryOffsets: map.boundaryOffsets,
  };
  endpointIndexes.set(sectionMap, { boundaries: map.syntheticBoundaries, lookups: 0 });
  return sectionMap;
}

function isWithin(root: Node, node: Node): boolean {
  return node === root || root.contains(node);
}

function mappingForNode(map: SectionTextMap, node: Node): TextNodeMapping | undefined {
  // Most transient selections only read two endpoints. Pay for a reverse
  // index only when the same snapshot is reused across multiple ranges.
  const index = endpointIndexes.get(map);
  if (index && map.nodes.length >= 64 && ++index.lookups > 4) {
    if (!index.byText) {
      index.byText = new Map();
      for (const mapping of map.nodes) index.byText.set(mapping.node, mapping);
    }
    return index.byText.get(node);
  }
  return map.nodes.find(item => item.node === node);
}

function pointToOffset(map: SectionTextMap, node: Node, offset: number): number | null {
  if (!isWithin(map.root, node)) return null;
  if (node.nodeType === TEXT_NODE) {
    const mapping = mappingForNode(map, node);
    if (!mapping) return null;
    const clamped = Math.max(0, Math.min(offset, rawTextLength(mapping)));
    return mapping.canonicalStart + (mapping.domToCanonical?.[clamped] ?? clamped);
  }

  const element = node as Element;
  const boundaries = map.boundaryOffsets?.get(element);
  if (boundaries) {
    const clamped = Math.max(0, Math.min(offset, boundaries.length - 1));
    return boundaries[clamped];
  }
  const children = Array.from(element.childNodes);
  const before = children.slice(0, Math.max(0, Math.min(offset, children.length)));
  let last = 0;
  for (const child of before) {
    const descendantText = collectTextNodes(child);
    if (descendantText.length) {
      const end = mappingForNode(map, descendantText[descendantText.length - 1]);
      if (end) last = end.canonicalEnd;
    }
  }
  if (!before.length) {
    const first = collectTextNodes(element)[0];
    const mapping = first && mappingForNode(map, first);
    return mapping?.canonicalStart ?? 0;
  }
  return last;
}

function collectTextNodes(root: Node): Text[] {
  const nodes: Text[] = [];
  const visit = (node: Node) => {
    if (node.nodeType === TEXT_NODE) {
      nodes.push(node as Text);
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    const element = node as Element;
    if (IGNORED_TAGS.has(element.tagName)) return;
    for (const child of Array.from(element.childNodes)) visit(child);
  };
  visit(root);
  return nodes;
}

function safeContextStart(text: string, start: number, length: number): number {
  let result = Math.max(0, start - length);
  if (result < text.length && isLowSurrogate(text.charCodeAt(result))) result += 1;
  return result;
}

function safeContextEnd(text: string, end: number, length: number): number {
  let result = Math.min(text.length, end + length);
  if (result > 0 && result < text.length && isLowSurrogate(text.charCodeAt(result))) result -= 1;
  return result;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function captureAnchor(
  map: SectionTextMap,
  range: Range,
  contentFingerprint: string,
  fallbackProgress?: number,
): EpubAnchorV1 | null {
  if (map.profile === EPUB_TEXT_NORMALIZATION) return null;
  const start = pointToOffset(map, range.startContainer, range.startOffset);
  const end = pointToOffset(map, range.endContainer, range.endOffset);
  if (start === null || end === null || end <= start) return null;

  const exact = map.text.slice(start, end);
  if (!exact) return null;
  const prefixStart = safeContextStart(map.text, start, 64);
  const suffixEnd = safeContextEnd(map.text, end, 64);
  return {
    version: 1,
    format: "epub",
    spineHref: map.spineHref,
    start,
    end,
    exact,
    prefix: map.text.slice(prefixStart, start),
    suffix: map.text.slice(end, suffixEnd),
    normalization: "text-v1",
    contentFingerprint,
    fallbackProgress,
  };
}

function contextMatches(text: string, start: number, end: number, anchor: EpubAnchorV1): boolean {
  const prefixStart = safeContextStart(text, start, anchor.prefix.length);
  const suffixEnd = safeContextEnd(text, end, anchor.suffix.length);
  return text.slice(prefixStart, start) === anchor.prefix && text.slice(end, suffixEnd) === anchor.suffix;
}

function findOccurrences(text: string, exact: string): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  if (!exact) return found;
  let from = 0;
  while (from <= text.length) {
    const start = text.indexOf(exact, from);
    if (start < 0) break;
    found.push({ start, end: start + exact.length });
    from = start + exact.length;
  }
  return found;
}

export function locateAnchor(map: SectionTextMap, anchor: EpubAnchorV1): LocateResult {
  if (map.profile === EPUB_TEXT_NORMALIZATION || anchor.format !== "epub" || anchor.version !== 1 || anchor.normalization !== "text-v1") {
    return { status: "missing", reason: "unsupported-anchor" };
  }
  if (map.spineHref !== anchor.spineHref) {
    return { status: "missing", reason: "chapter-not-found" };
  }

  const atSavedOffset = map.text.slice(anchor.start, anchor.end) === anchor.exact
    && contextMatches(map.text, anchor.start, anchor.end, anchor);
  if (atSavedOffset && (!map.contentFingerprint || !anchor.contentFingerprint || map.contentFingerprint === anchor.contentFingerprint)) {
    return { status: "exact", start: anchor.start, end: anchor.end };
  }

  const candidates = findOccurrences(map.text, anchor.exact).filter((candidate) => contextMatches(map.text, candidate.start, candidate.end, anchor));
  if (candidates.length === 1) {
    return {
      status: "exact",
      start: candidates[0].start,
      end: candidates[0].end,
      reason: atSavedOffset ? undefined : "recovered-by-context",
    };
  }
  if (candidates.length > 1) return { status: "ambiguous", candidates };

  if (typeof anchor.fallbackProgress === "number" && map.text.length > 0) {
    const start = Math.min(map.text.length, Math.max(0, Math.round(map.text.length * anchor.fallbackProgress)));
    return { status: "approximate", start, end: start, reason: "anchor-context-not-found" };
  }
  return { status: "missing", reason: "text-not-found" };
}

function isCanonicalBoundary(text: string, offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length
    && !(offset > 0 && offset < text.length && isLowSurrogate(text.charCodeAt(offset))
      && text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff);
}

function hasRealText(map: EpubTextIndex, start: number, end: number): boolean {
  // All synthesized characters in the safe-content profile are LF, never visible text.
  return map.text.slice(start, end).trim().length > 0;
}

function quoteAt(map: EpubTextIndex, start: number, end: number): EpubTextQuote {
  return {
    normalization: EPUB_TEXT_NORMALIZATION,
    exact: map.text.slice(start, end),
    prefix: map.text.slice(safeContextStart(map.text, start, EPUB_QUOTE_CONTEXT_LENGTH), start),
    suffix: map.text.slice(end, safeContextEnd(map.text, end, EPUB_QUOTE_CONTEXT_LENGTH)),
  };
}

/** Strict canonical capture used by JSON selections and by the DOM capture below. */
export function captureEpubTextLocatorAt(
  map: EpubTextIndex, start: number, end: number, purpose: "highlight" | "resume" = "highlight",
): TypedEpubTextLocator | null {
  if (map.profile !== EPUB_TEXT_NORMALIZATION || !isEpubTextRange({ unit: "utf16", start, end })
    || !isCanonicalBoundary(map.text, start) || !isCanonicalBoundary(map.text, end)) return null;
  const quote = quoteAt(map, start, end);
  if (start === end) {
    if (purpose !== "resume" || !(quote.prefix || quote.suffix)
      || !hasRealText(map, start - quote.prefix.length, end + quote.suffix.length)) return null;
  } else if (!hasRealText(map, start, end)) return null;
  const locator: TypedEpubTextLocator = { kind: "epub-text", payload: {
    href: map.spineHref, range: { unit: "utf16", start, end }, quote,
  } };
  return validateEpubTextLocator(locator).ok ? locator : null;
}

function validTextPoint(value: string, offset: number): boolean {
  return isCanonicalBoundary(value, offset) && !(value[offset - 1] === "\r" && value[offset] === "\n");
}

function strictPointToOffset(map: SectionTextMap, node: Node, offset: number): number | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || !isWithin(map.root, node)) return null;
  if (node.nodeType === TEXT_NODE) {
    const value = node.nodeValue ?? "";
    if (!validTextPoint(value, offset)) return null;
  } else if (node.nodeType !== ELEMENT_NODE || !map.boundaryOffsets?.has(node as Element)
    || offset > node.childNodes.length) return null;
  return pointToOffset(map, node, offset);
}

/** Reject raw CRLF/surrogate splits before the legacy point mapper can clamp them. */
export function captureEpubTextLocator(
  map: SectionTextMap, range: Range, purpose: "highlight" | "resume" = "highlight",
): TypedEpubTextLocator | null {
  const start = strictPointToOffset(map, range.startContainer, range.startOffset);
  const end = strictPointToOffset(map, range.endContainer, range.endOffset);
  return start === null || end === null ? null : captureEpubTextLocatorAt(map, start, end, purpose);
}

interface CaptureIndex {
  section: Element;
  starts: Map<Node, number>;
  text: string;
}

// Keep at most one chapter per mounted flow. A text-to-offset capture needs
// neither per-element boundaries nor synthetic DOM points for the reverse trip.
const recentCaptures = new WeakMap<HTMLElement, CaptureIndex & { observer: MutationObserver }>();

/** A host or pending command may keep a retired flow alive after the view closes. */
export function releaseEpubCaptureIndex(flow: HTMLElement): void {
  const index = recentCaptures.get(flow);
  if (!index) return;
  recentCaptures.delete(flow);
  index.observer.disconnect();
}

function captureIndex(flow: HTMLElement, section: Element): CaptureIndex {
  const previous = recentCaptures.get(flow);
  if (previous) {
    if (previous.section === section && previous.observer.takeRecords().length === 0) return previous;
    releaseEpubCaptureIndex(flow);
  }
  const starts = new Map<Node, number>();
  const map: MutableMap = { text: "", nodes: [], nonemptyNodes: 0, endsWithLf: false,
    boundaryOffsets: new Map(), syntheticBoundaries: [], captureStarts: starts };
  walk(section, map, undefined, undefined, EPUB_TEXT_NORMALIZATION);
  const index = { section, starts, text: map.text };
  const Observer = flow.ownerDocument.defaultView?.MutationObserver;
  if (Observer && flow.isConnected && starts.size <= 65536 && map.text.length <= 2 * 1024 * 1024) {
    let observer: MutationObserver | undefined;
    try {
      observer = new Observer(() => {
        if (recentCaptures.get(flow)?.observer !== observer) return;
        releaseEpubCaptureIndex(flow);
      });
      // Includes chapter removal/replacement and synchronously split highlight nodes.
      if (typeof observer.takeRecords !== "function" || typeof observer.disconnect !== "function") return index;
      observer.observe(flow, { subtree: true, characterData: true, childList: true });
      recentCaptures.set(flow, { ...index, observer });
    } catch {
      observer?.disconnect();
    }
  }
  return index;
}

/** Capture a live DOM selection. Element endpoints still need the full boundary map. */
export function captureRenderedEpubText(
  flow: HTMLElement, section: Element, href: string, range: Range, purpose: "highlight" | "resume",
): TypedEpubTextLocator | null {
  if (range.startContainer.nodeType !== TEXT_NODE || range.endContainer.nodeType !== TEXT_NODE) {
    return captureEpubTextLocator(buildSectionTextMap(section, href, undefined, EPUB_TEXT_NORMALIZATION), range, purpose);
  }
  const index = captureIndex(flow, section);
  const offsetAt = (node: Node, offset: number) => {
    const start = index.starts.get(node), text = node.nodeValue || "";
    if (start === undefined || !validTextPoint(text, offset)) return null;
    const firstPair = text.indexOf("\r\n");
    return start + (firstPair >= 0 && firstPair < offset ? text.slice(0, offset).replace(/\r\n/g, "\n").length : offset);
  };
  const start = offsetAt(range.startContainer, range.startOffset);
  const end = range.collapsed ? start : offsetAt(range.endContainer, range.endOffset);
  return start === null || end === null ? null : captureEpubTextLocatorAt({
    text: index.text, spineHref: href, profile: EPUB_TEXT_NORMALIZATION,
  }, start, end, purpose);
}

/** Full context, including section edges, is proof; an empty exact is never a wildcard. */
export function locateEpubTextLocator(
  map: EpubTextIndex, locator: TypedEpubTextLocator,
  options?: { verifiedSource: boolean },
): LocateResult {
  const checked = validateEpubTextLocator(locator);
  if (!checked.ok || map.profile !== EPUB_TEXT_NORMALIZATION) return { status: "missing", reason: "unsupported-locator" };
  const { href, range, quote } = checked.value.payload;
  if (href !== map.spineHref) return { status: "missing", reason: "chapter-not-found" };
  if (!quote.exact && !(quote.prefix || quote.suffix)) return { status: "missing", reason: "point-context-not-found" };
  const matches = (start: number, end: number) => {
    const current = captureEpubTextLocatorAt(map, start, end, "resume")?.payload.quote;
    return current?.exact === quote.exact && current.prefix === quote.prefix && current.suffix === quote.suffix;
  };
  // Verified source lineage allows the stored range to resolve even an ambiguous quote,
  // but never bypasses canonical boundary, real-text or full-context checks.
  if (options?.verifiedSource === true && matches(range.start, range.end)) {
    return { status: "exact", start: range.start, end: range.end };
  }
  const needle = quote.prefix + quote.exact + quote.suffix;
  const candidates: Array<{ start: number; end: number }> = [];
  for (let at = map.text.indexOf(needle); at !== -1; at = map.text.indexOf(needle, at + 1)) {
    const start = at + quote.prefix.length, end = start + quote.exact.length;
    // A substring alone does not prove the context is complete at either chapter edge.
    if (matches(start, end)) candidates.push({ start, end });
  }
  if (candidates.length > 1) return { status: "ambiguous", candidates };
  if (!candidates.length) return { status: "missing", reason: "quote-context-not-found" };
  const candidate = candidates[0];
  return { status: "exact", ...candidate,
    ...(candidate.start === range.start && candidate.end === range.end ? {} : { reason: "recovered-by-context" }) };
}

/** V3 rejects invalid endpoints instead of inheriting the legacy range clamping policy. */
export function rangeForEpubTextLocation(map: SectionTextMap, start: number, end: number): Range | null {
  if (map.profile !== EPUB_TEXT_NORMALIZATION || !isEpubTextRange({ unit: "utf16", start, end })
    || !isCanonicalBoundary(map.text, start) || !isCanonicalBoundary(map.text, end)) return null;
  return rangeForLocation(map, start, end);
}

function clampCanonicalOffset(map: SectionTextMap, offset: number): number | null {
  if (!Number.isFinite(offset)) return null;
  return Math.max(0, Math.min(offset, map.text.length));
}

function syntheticPointForOffset(
  map: SectionTextMap,
  offset: number,
  affinity: EndpointAffinity,
): DomPoint | undefined {
  const boundaries = endpointIndexes.get(map)?.boundaries;
  if (!boundaries) return undefined;
  // At consecutive structural LFs both boundaries touch the same offset.
  // Preserve document order by selecting the first one ending at or after it.
  let lo = 0, hi = boundaries.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (boundaries[mid].end < offset) lo = mid + 1; else hi = mid;
  }
  const boundary = boundaries[lo];
  if (!boundary || offset < boundary.start) return undefined;
  if (offset === boundary.start) {
    if (affinity === "end" && mappingForOffset(map, offset, affinity)?.canonicalEnd === offset) return undefined;
    return boundary.before;
  }
  if (offset === boundary.end) {
    if (affinity === "start" && mappingForOffset(map, offset, affinity)?.canonicalStart === offset) return undefined;
    return boundary.after;
  }
  return affinity === "start" ? boundary.before : boundary.after;
}

function mappingForOffset(
  map: SectionTextMap,
  offset: number,
  affinity: EndpointAffinity,
): TextNodeMapping | undefined {
  // Both ends of a mapping are monotone. An adjacent text boundary belongs
  // to the following node for starts and to the preceding node for ends.
  const nodes = map.nodes;
  let lo = 0, hi = nodes.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const end = nodes[mid].canonicalEnd;
    if (end < offset || (affinity === "start" && end === offset)) lo = mid + 1; else hi = mid;
  }
  let next = lo;
  while (next < nodes.length && nodes[next].canonicalStart === nodes[next].canonicalEnd) next++;
  const candidate = nodes[next];
  if (candidate && (affinity === "start" || candidate.canonicalStart <= offset)) return candidate;
  for (let previous = lo - 1; previous >= 0; previous--) {
    if (nodes[previous].canonicalStart < nodes[previous].canonicalEnd) return nodes[previous];
  }
  return candidate;
}

export function rawTextLength(mapping: TextNodeMapping): number {
  return mapping.domToCanonical ? mapping.domToCanonical.length - 1 : mapping.canonicalEnd - mapping.canonicalStart;
}

function domOffsetForCanonical(mapping: TextNodeMapping, relative: number): number {
  if (!mapping.domToCanonical) return relative;
  // Use the last source boundary for a normalized offset. In particular, this
  // keeps CRLF together instead of returning a point between CR and LF.
  let lo = 0, hi = mapping.domToCanonical.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (mapping.domToCanonical[mid] <= relative) lo = mid + 1; else hi = mid;
  }
  return Math.max(0, lo - 1);
}

/** Return only actual text touched by a canonical half-open interval; structural LFs have no node. */
export function epubTextFragments(map: SectionTextMap, start: number, end: number) {
  const fragments: { node: Text; startOffset: number; endOffset: number }[] = [];
  let lo = 0, hi = map.nodes.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (map.nodes[mid].canonicalEnd <= start) lo = mid + 1; else hi = mid;
  }
  for (let i = lo; i < map.nodes.length; i++) {
    const m = map.nodes[i];
    if (m.canonicalStart >= end) break;
    const from = Math.max(start, m.canonicalStart), to = Math.min(end, m.canonicalEnd);
    if (from < to) fragments.push({ node: m.node, startOffset: domOffsetForCanonical(m, from - m.canonicalStart),
      endOffset: domOffsetForCanonical(m, to - m.canonicalStart) });
  }
  return fragments;
}

function canonicalToDomPoint(
  map: SectionTextMap,
  offset: number,
  affinity: EndpointAffinity,
): DomPoint | null {
  const clamped = clampCanonicalOffset(map, offset);
  if (clamped === null) return null;

  const syntheticPoint = syntheticPointForOffset(map, clamped, affinity);
  if (syntheticPoint) return syntheticPoint;

  const mapping = mappingForOffset(map, clamped, affinity);
  if (mapping) {
    const relative = Math.max(0, Math.min(clamped - mapping.canonicalStart, mapping.canonicalEnd - mapping.canonicalStart));
    return { node: mapping.node, offset: domOffsetForCanonical(mapping, relative) };
  }

  // Empty sections and sections containing only ignored/empty nodes still have
  // valid element boundary points even though they have no text node endpoint.
  const rootBoundaries = map.boundaryOffsets?.get(map.root);
  if (rootBoundaries) {
    const rootOffset = affinity === "start" ? 0 : Math.min(map.root.childNodes.length, rootBoundaries.length - 1);
    return { node: map.root, offset: rootOffset };
  }
  return { node: map.root, offset: 0 };
}

function compareDomPoints(document: Document, left: DomPoint, right: DomPoint): number {
  // Same-node order depends only on offsets; the result Range still validates both endpoints.
  if (left.node === right.node) return left.offset - right.offset;
  const leftRange = document.createRange();
  leftRange.setStart(left.node, left.offset);
  leftRange.collapse(true);
  const rightRange = document.createRange();
  rightRange.setStart(right.node, right.offset);
  rightRange.collapse(true);
  return leftRange.compareBoundaryPoints(leftRange.START_TO_START, rightRange);
}

export function rangeForLocation(map: SectionTextMap, start: number, end: number): Range | null {
  const fromOffset = clampCanonicalOffset(map, start);
  const toOffset = clampCanonicalOffset(map, end);
  if (fromOffset === null || toOffset === null || fromOffset > toOffset) return null;

  const from = canonicalToDomPoint(map, fromOffset, "start");
  if (!from) return null;
  const document = map.root.ownerDocument;
  if (!document) return null;

  // At one canonical location the two affinity points can be on opposite
  // sides of an adjacent text-node or synthetic boundary. A DOM Range cannot
  // represent both positions simultaneously, so return an ordered collapse.
  if (fromOffset === toOffset) {
    const range = document.createRange();
    try {
      range.setStart(from.node, from.offset);
      range.collapse(true);
    } catch {
      return null;
    }
    return range;
  }

  const to = canonicalToDomPoint(map, toOffset, "end");
  if (!to) return null;
  try {
    if (compareDomPoints(document, from, to) > 0) return null;
  } catch {
    return null;
  }
  const range = document.createRange();
  try {
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
  } catch {
    return null;
  }
  return range;
}

function pointIsInsideOrAfterHeading(point: Range, heading: Element): boolean {
  if (heading.contains(point.startContainer)) return true;
  const document = heading.ownerDocument;
  if (!document) return false;
  const headingEnd = document.createRange();
  try {
    headingEnd.selectNodeContents(heading);
    headingEnd.collapse(false);
    return point.compareBoundaryPoints(point.START_TO_START, headingEnd) >= 0;
  } catch {
    return false;
  }
}

/**
 * Return the heading hierarchy that contains the start of a reader selection.
 *
 * EPUB spine items can contain more than one chapter, so using the first heading
 * in a `.obe-section` loses the hierarchy after the first chapter. Walking the
 * complete rendered flow keeps the breadcrumb tied to the actual DOM position
 * while remaining independent of pagination and device dimensions.
 */
export function chapterBreadcrumbForRange(
  flow: Element | null | undefined,
  range: Range | null | undefined,
  fallback = "",
): string {
  if (!flow || !range) return fallback;
  const headings = Array.from(flow.querySelectorAll("h1,h2,h3,h4,h5,h6"));
  const stack: ChapterHeading[] = [];
  for (const heading of headings) {
    if (!pointIsInsideOrAfterHeading(range, heading)) break;
    const title = (heading.textContent || "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    const level = Number(heading.tagName.slice(1));
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, title });
  }
  return stack.length ? stack.map((heading) => heading.title).join(" / ") : fallback;
}

function normalizedChapterTitle(value: string): string {
  return String(value || "")
    .replace(/[《》「」『』]/g, "")
    .replace(/\s+/g, "")
    .toLocaleLowerCase();
}

/** Remove a duplicated book-title prefix while preserving the chapter hierarchy. */
export function stripLeadingBreadcrumbTitle(
  breadcrumb: string,
  titles: readonly string[] = [],
): string {
  const parts = String(breadcrumb || "").split(" / ").map((part) => part.trim()).filter(Boolean);
  const candidates = new Set(titles.map(normalizedChapterTitle).filter(Boolean));
  while (parts.length > 1 && candidates.has(normalizedChapterTitle(parts[0]))) parts.shift();
  return parts.join(" / ");
}
