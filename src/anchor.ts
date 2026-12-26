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
  boundaryOffsets: Map<Element, number[]>;
  syntheticBoundaries: SyntheticBoundary[];
}

const endpointIndexes = new WeakMap<SectionTextMap, SyntheticBoundary[]>();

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
  const normalized = normalizeText(node.nodeValue || "");
  const start = map.text.length;
  map.text += normalized.text;
  map.nodes.push({
    node,
    canonicalStart: start,
    canonicalEnd: map.text.length,
    domToCanonical: normalized.domToCanonical,
  });
}

function appendBoundary(map: MutableMap): { start: number; end: number } | null {
  if (!map.text || map.text.endsWith("\n")) return null;
  const start = map.text.length;
  map.text += "\n";
  return { start, end: map.text.length };
}

function appendLineBreak(map: MutableMap): { start: number; end: number } {
  const start = map.text.length;
  map.text += "\n";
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
  const firstTextNode = map.nodes.length;
  const boundaries = [map.text.length];
  let childCount = 0;
  for (let child = element.firstChild; child; child = child.nextSibling) {
    walk(child, map, element, childCount++, profile);
    boundaries.push(map.text.length);
  }
  // The separator after a block is structural. A DOM point at the end of the
  // block is before that separator, just like a text-node endpoint at the end.
  if (isBlock && (!safeProfile || map.nodes.slice(firstTextNode).some((item) => item.canonicalEnd > item.canonicalStart))) {
    const contentEnd = map.text.length;
    // Safe-content keeps every nested block LF, but never manufactures text for an empty/image block.
    const boundary = safeProfile ? appendLineBreak(map) : appendBoundary(map);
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
  map.boundaryOffsets.set(element, boundaries);
}

export function buildSectionTextMap(
  root: Element, spineHref: string, contentFingerprint?: string, profile: SectionTextProfile = "text-v1",
): SectionTextMap {
  const map: MutableMap = {
    text: "",
    nodes: [],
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
  endpointIndexes.set(sectionMap, map.syntheticBoundaries);
  return sectionMap;
}

function isWithin(root: Node, node: Node): boolean {
  return node === root || root.contains(node);
}

function pointToOffset(map: SectionTextMap, node: Node, offset: number): number | null {
  if (!isWithin(map.root, node)) return null;
  if (node.nodeType === TEXT_NODE) {
    const mapping = map.nodes.find((item) => item.node === node);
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
      const end = map.nodes.find((item) => item.node === descendantText[descendantText.length - 1]);
      if (end) last = end.canonicalEnd;
    }
  }
  if (!before.length) {
    const first = collectTextNodes(element)[0];
    const mapping = first && map.nodes.find((item) => item.node === first);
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

function strictPointToOffset(map: SectionTextMap, node: Node, offset: number): number | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || !isWithin(map.root, node)) return null;
  if (node.nodeType === TEXT_NODE) {
    const value = node.nodeValue ?? "";
    if (!isCanonicalBoundary(value, offset) || value[offset - 1] === "\r" && value[offset] === "\n") return null;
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

function hasTextStartAt(map: SectionTextMap, offset: number): boolean {
  return map.nodes.some((item) => item.canonicalStart === offset && item.canonicalEnd > item.canonicalStart);
}

function hasTextEndAt(map: SectionTextMap, offset: number): boolean {
  return map.nodes.some((item) => item.canonicalEnd === offset && item.canonicalEnd > item.canonicalStart);
}

function syntheticPointForOffset(
  map: SectionTextMap,
  offset: number,
  affinity: EndpointAffinity,
): DomPoint | undefined {
  const syntheticBoundaries = endpointIndexes.get(map);
  if (!syntheticBoundaries) return undefined;
  for (const boundary of syntheticBoundaries) {
    if (offset < boundary.start || offset > boundary.end) continue;
    if (offset === boundary.start) {
      if (affinity === "end" && hasTextEndAt(map, offset)) return undefined;
      return boundary.before;
    }
    if (offset === boundary.end) {
      // A text node beginning at this offset is the forward point for a start
      // endpoint. Endpoints retain the point after the synthetic character so
      // they do not split a BR or structural line break.
      if (affinity === "start" && hasTextStartAt(map, offset)) return undefined;
      return boundary.after;
    }
    return affinity === "start" ? boundary.before : boundary.after;
  }
  return undefined;
}

function mappingForOffset(
  map: SectionTextMap,
  offset: number,
  affinity: EndpointAffinity,
): TextNodeMapping | undefined {
  const nonEmpty = map.nodes.filter((item) => item.canonicalEnd > item.canonicalStart);
  if (affinity === "start") {
    const containing = nonEmpty.find((item) => offset >= item.canonicalStart && offset < item.canonicalEnd);
    if (containing) return containing;
    const next = nonEmpty.find((item) => item.canonicalStart >= offset);
    if (next) return next;
    return [...nonEmpty].reverse().find((item) => item.canonicalEnd <= offset);
  }

  for (let index = nonEmpty.length - 1; index >= 0; index -= 1) {
    const item = nonEmpty[index];
    if (offset > item.canonicalStart && offset <= item.canonicalEnd) return item;
  }
  const atStart = nonEmpty.find((item) => offset >= item.canonicalStart && offset < item.canonicalEnd);
  if (atStart) return atStart;
  for (let index = nonEmpty.length - 1; index >= 0; index -= 1) {
    if (nonEmpty[index].canonicalEnd <= offset) return nonEmpty[index];
  }
  return nonEmpty.find((item) => item.canonicalStart >= offset);
}

export function rawTextLength(mapping: TextNodeMapping): number {
  return mapping.domToCanonical ? mapping.domToCanonical.length - 1 : mapping.canonicalEnd - mapping.canonicalStart;
}

function domOffsetForCanonical(mapping: TextNodeMapping, relative: number): number {
  if (!mapping.domToCanonical) return relative;
  // Use the last source boundary for a normalized offset. In particular, this
  // keeps CRLF together instead of returning a point between CR and LF.
  for (let index = mapping.domToCanonical.length - 1; index >= 0; index -= 1) {
    if (mapping.domToCanonical[index] === relative) return index;
  }
  for (let index = 0; index < mapping.domToCanonical.length; index += 1) {
    if (mapping.domToCanonical[index] > relative) return Math.max(0, index - 1);
  }
  return mapping.domToCanonical.length - 1;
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
  const to = canonicalToDomPoint(map, toOffset, "end");
  if (!from || !to) return null;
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
