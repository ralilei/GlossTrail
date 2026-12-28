import { matchesBookSource } from "../data/source-bytes";
import { workspacePaths } from "../data/v3-paths";
import JSZip from "jszip";
import { flattenEpubNavigation, type EpubNavigationItemLike, type EpubPageListItemLike } from "../epub-toc";
import { indexProjectedEpubText, captureEpubTextLocatorAt, locateEpubTextLocator, type EpubTextIndex } from "../anchor";
import type { VaultAdapter } from "../data/adapter-contracts";
import {
  createDomainError, epubImagePointFromLocator, epubMemberToHref, errorResult, invalidInput, isEmptyEpubPoint, isEpubImageCfiPath, isJsonObject,
  isPublicationRuntimeToken, isResult, isSafeRelativePath, isStableId, okResult, operationContextError, securityRejected, validateEpubTextLocator,
  validatePublicationSourceRef, type JsonObject, type LocatorResolution, type LocatorV3,
  type NavigationEntry, type OperationContext, type PublicationMetadata, type PublicationNavigation, type PublicationRuntimeTarget, type PublicationSourceRef,
  type Result, type SelectionSnapshot, type TypedEpubTextLocator,
} from "../data/contracts";
import type {
  PublicationAdapter, PublicationCoverSource, PublicationContentNode, PublicationContentTag, PublicationHandle,
  PublicationOpenOptions, PublicationContentSection, PublicationSourceLocatorRequest,
  PublicationCaptureResult, PublicationCaptureSource, PublicationLocatorResolveOptions,
} from "../data/publication-contracts";

import { type ChapterPresentationCache, isPrimaryEpubSpineItem, needsEpubPresentationSpan, presentEpubSection, projectEpubPresentation, readEpubNodePresentation, safeEpubLanguage, unavailableEpubImage } from "../epub-presentation";
import { MAX_RASTER_IMAGE_BYTES, rasterImageDimensions, type RasterImageDimensions } from "./raster-image-dimensions";

const SHA256_HEX = /^[a-fA-F0-9]{64}$/;
const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";
const RASTER_MIME: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};
const CONTENT_TAGS: ReadonlySet<string> = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "strong", "em", "b", "i",
  "blockquote", "pre", "code", "br", "div", "span",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "sup", "sub",
]);
const DROP_TAGS: ReadonlySet<string> = new Set([
  "script", "style", "template", "noscript", "iframe", "object", "embed", "svg", "math",
  "form", "input", "button", "select", "textarea", "video", "audio", "head", "link", "meta",
]);

interface ParsedSpineItem {
  idref: string;
  href: string;
  member: string;
  mediaType: string;
  linear: string;
  cfiBase: string;
}

interface CheckedArchive {
  zip: JSZip;
  packagePath: string;
  metadata: PublicationMetadata;
  spine: readonly ParsedSpineItem[];
  navPath: string | null;
  ncxPath: string | null;
  rasterFiles: ReadonlyMap<string, string>;
  cover: DeclaredCover | null;
  language?: string;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function hasParserError(doc: Document): boolean {
  if (!doc.documentElement || doc.documentElement.localName === "parsererror") return true;
  return doc.getElementsByTagName("parsererror").length > 0;
}

function parseXml(text: string, label: string): Document {
  const doc = new DOMParser().parseFromString(stripBom(text), "application/xml");
  if (hasParserError(doc)) throw new Error(`malformed ${label} XML`);
  return doc;
}

function parseChapterDocument(text: string, mediaType: string): Document {
  const clean = stripBom(text);
  if (mediaType === "text/html") return new DOMParser().parseFromString(clean, "text/html");
  const xml = new DOMParser().parseFromString(clean, "application/xhtml+xml");
  if (!hasParserError(xml)) return xml;
  return new DOMParser().parseFromString(clean, "text/html");
}

function directChildrenByLocalName(parent: Element | null | undefined, localName: string): Element[] {
  if (!parent) return [];
  const target = localName.toLowerCase();
  const children: Element[] = [];
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName.toLowerCase() === target) children.push(child);
  }
  return children;
}

function allDescendantsByLocalName(root: Document | Element | null | undefined, localName: string): Element[] {
  if (!root) return [];
  const target = localName.toLowerCase();
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc) return [];
  const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
  const found: Element[] = [];
  for (let node = walker.nextNode() as Element | null; node; node = walker.nextNode() as Element | null) {
    if (node !== root && node.localName.toLowerCase() === target) found.push(node);
  }
  return found;
}

function firstDescendantByLocalName(root: Document | Element | null | undefined, localName: string): Element | null {
  if (!root) return null;
  const target = localName.toLowerCase();
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc) return null;
  const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
  for (let node = walker.nextNode() as Element | null; node; node = walker.nextNode() as Element | null) {
    if (node !== root && node.localName.toLowerCase() === target) return node;
  }
  return null;
}

function epubTypeTokens(element: Element): string[] {
  const raw = element.getAttributeNS(EPUB_OPS_NS, "type")
    ?? element.getAttribute("epub:type")
    ?? element.getAttribute("type")
    ?? "";
  return raw.trim().split(/\s+/).filter(Boolean);
}

/** Resolve a raw EPUB reference against one known decoded ZIP member, never a guessed URI base. */
function resourceMember(raw: string, baseMember: string): string {
  if (!raw || !isSafeRawReference(raw)) throw new Error("unsafe EPUB resource reference");
  const parts = baseMember.split("/").slice(0, -1);
  for (const segment of raw.split("/")) {
    if (!segment) throw new Error("empty EPUB path segment");
    const decoded = decodeURIComponent(segment);
    if (/[\\/\p{Cc}\p{Cf}]/u.test(decoded)
      || (decoded === "." || decoded === "..") && decoded !== segment) {
      throw new Error("hidden EPUB separator or dot segment");
    }
    if (decoded === ".") continue;
    if (decoded === "..") {
      if (!parts.length) throw new Error("EPUB resource escapes archive root");
      parts.pop();
    } else parts.push(decoded);
  }
  const member = parts.join("/");
  epubMemberToHref(member); // Check the decoded member, without decoding it a second time.
  return member;
}

function isSafeRawReference(raw: string): boolean {
  return !/[\\?#\p{Cc}\p{Cf}]/u.test(raw) && !raw.startsWith("/")
    && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw);
}

/** Fragment splitting precedes decoding: %23 in a member name is not a fragment delimiter. */
function navigationTarget(raw: string, navMember: string): { href: string; fragment: string | null } | null {
  try {
    const hash = raw.indexOf("#");
    const path = hash < 0 ? raw : raw.slice(0, hash);
    const rawFragment = hash < 0 ? "" : raw.slice(hash + 1);
    if (/[\\#\p{Cc}\p{Cf}]/u.test(rawFragment)) throw new Error("unsafe EPUB navigation fragment");
    const member = path ? resourceMember(path, navMember) : navMember;
    const fragment = rawFragment ? decodeURIComponent(rawFragment) : null;
    if (fragment && /[\\\p{Cc}\p{Cf}]/u.test(fragment)) throw new Error("unsafe decoded EPUB fragment");
    return { href: epubMemberToHref(member), fragment };
  } catch {
    // A malformed TOC entry remains missing; forgiving legacy normalization must never make it available.
    return null;
  }
}

function cancelled(context: OperationContext): boolean {
  return context.signal.aborted;
}

function failure<T>(context: OperationContext, cause: unknown): Result<T> {
  return errorResult(context.operationId, createDomainError("failed", {
    message: "EPUB parsing or cleanup failed", cause,
  }));
}

function stopped<T>(context: OperationContext, cause?: unknown): Result<T> {
  return errorResult(context.operationId, createDomainError("cancelled", { message: "EPUB operation cancelled", cause }));
}

function validBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && bytes[2] === 0x03 && bytes[3] === 0x04;
}

async function validateArchive(bytes: Uint8Array): Promise<CheckedArchive> {
  if (!validBytes(bytes)) throw new Error("invalid EPUB ZIP bytes");
  const zip = await JSZip.loadAsync(bytes);
  // JSZip exposes sanitized names; reject altered originals, but this is not a raw duplicate-ZIP scanner.
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const original = (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName;
    if (original !== undefined && original !== entry.name) throw new Error("EPUB ZIP member was sanitized");
    epubMemberToHref(entry.name);
  }
  const container = zip.file("META-INF/container.xml");
  if (!container) throw new Error("EPUB container is missing");
  const containerDoc = parseXml(await container.async("string"), "EPUB container");
  const packageReference = firstDescendantByLocalName(containerDoc, "rootfile")?.getAttribute("full-path");
  if (!packageReference || !isSafeRelativePath(packageReference) || packageReference.includes(":")) {
    throw new Error("EPUB package is missing or unsafe");
  }
  const packagePath = resourceMember(packageReference, "");
  const packageEntry = zip.file(packagePath);
  if (!packageEntry) throw new Error("EPUB package is missing or unsafe");
  const packageDoc = parseXml(await packageEntry.async("string"), "EPUB package");
  const packageEl = packageDoc.documentElement;
  if (!packageEl || packageEl.localName.toLowerCase() !== "package") throw new Error("EPUB package is incomplete");

  const metadataEl = firstDescendantByLocalName(packageEl, "metadata");
  const manifestEl = firstDescendantByLocalName(packageEl, "manifest");
  const spineEl = firstDescendantByLocalName(packageEl, "spine");
  const title = firstDescendantByLocalName(metadataEl, "title")?.textContent?.trim();
  const manifest = allDescendantsByLocalName(manifestEl, "item");
  const itemrefs = allDescendantsByLocalName(spineEl, "itemref");
  if (!title || !manifest.length || !itemrefs.length || !spineEl) throw new Error("EPUB package is incomplete");

  const creator = allDescendantsByLocalName(metadataEl, "creator")
    .map((node) => node.textContent?.trim() ?? "")
    .find(Boolean);
  const metadata: PublicationMetadata = {
    title,
    authors: creator ? [creator] : [],
    format: "epub",
  };

  interface ManifestResource {
    id: string;
    href: string;
    member: string;
    mediaType: string;
    properties: string[];
    element: Element;
  }
  const resources = new Map<string, ManifestResource>();
  const rasterFiles = new Map<string, string>();
  let navPath: string | null = null;
  let ncxFallbackPath: string | null = null;

  for (const item of manifest) {
    const href = item.getAttribute("href");
    if (!href) throw new Error("EPUB manifest path is unsafe");
    const member = resourceMember(href, packagePath);
    if (!zip.file(member)) {
      throw new Error("EPUB manifest resource is missing or unsafe");
    }
    const id = item.getAttribute("id") ?? "";
    const mediaType = item.getAttribute("media-type") ?? "";
    const properties = (item.getAttribute("properties") ?? "").split(/\s+/).filter(Boolean);
    const extension = member.split(".").pop()?.toLowerCase() ?? "";
    const mime = RASTER_MIME[extension];
    if (mime && mediaType === mime) rasterFiles.set(member, mime);
    if (navPath === null && properties.includes("nav")) navPath = href;
    if (ncxFallbackPath === null && mediaType === "application/x-dtbncx+xml") ncxFallbackPath = href;
    if (id && !resources.has(id)) {
      resources.set(id, { id, href, member, mediaType, properties, element: item });
    }
  }

  let spineNodeIndex = 0;
  let elementPos = 0;
  for (let child = packageEl.firstElementChild; child; child = child.nextElementSibling) {
    if (child === spineEl) {
      spineNodeIndex = elementPos;
      break;
    }
    elementPos++;
  }
  const spineChapterPrefix = `/${(spineNodeIndex + 1) * 2}`;
  const spine: ParsedSpineItem[] = itemrefs.map((itemref, index) => {
    const idref = itemref.getAttribute("idref") ?? "";
    const resource = idref ? resources.get(idref) : undefined;
    if (!resource) throw new Error("EPUB spine references a missing resource");
    return {
      idref,
      href: resource.href,
      member: resource.member,
      mediaType: resource.mediaType,
      linear: itemref.getAttribute("linear") ?? "yes",
      cfiBase: `${spineChapterPrefix}/${(index + 1) * 2}`,
    };
  });

  const tocAttr = spineEl.getAttribute("toc")?.trim() ?? "";
  const ncxPath = (tocAttr ? resources.get(tocAttr)?.href : undefined) ?? ncxFallbackPath;

  const coverImages = manifest.filter((item) =>
    (item.getAttribute("properties") ?? "").split(/\s+/).includes("cover-image"));
  let coverItem: Element | undefined;
  if (coverImages.length) {
    // An ambiguous EPUB3 declaration must not fall back to an EPUB2 or first-image guess.
    if (coverImages.length === 1) coverItem = coverImages[0];
  } else {
    const declarations = allDescendantsByLocalName(metadataEl, "meta")
      .filter((item) => item.getAttribute("name") === "cover");
    const id = declarations.length === 1 ? declarations[0].getAttribute("content") : null;
    const matches = id ? manifest.filter((item) => item.getAttribute("id") === id) : [];
    if (matches.length === 1) coverItem = matches[0];
  }
  const candidatePath = coverItem ? resourceMember(coverItem.getAttribute("href")!, packagePath) : null;
  // Shared members must not let another manifest item's MIME legitimize an unsupported cover declaration.
  const coverMime = coverItem?.getAttribute("media-type");
  const cover = candidatePath && rasterFiles.get(candidatePath) === coverMime
    ? { path: candidatePath, mime: coverMime! } : null;

  return {
    zip,
    packagePath,
    metadata,
    spine,
    navPath,
    ncxPath,
    rasterFiles,
    cover,
    language: safeEpubLanguage(firstDescendantByLocalName(metadataEl, "language")?.textContent),
  };
}

interface ParsedNavigation {
  navMember: string | undefined;
  tocItems: EpubNavigationItemLike[];
  pageList: EpubPageListItemLike[];
}

function parseNavOl(olEl: Element): EpubNavigationItemLike[] {
  const items: EpubNavigationItemLike[] = [];
  for (const li of directChildrenByLocalName(olEl, "li")) {
    const link = directChildrenByLocalName(li, "a")[0];
    const span = directChildrenByLocalName(li, "span")[0];
    const nestedOl = directChildrenByLocalName(li, "ol")[0];
    const label = (link?.textContent ?? span?.textContent ?? "").trim();
    const href = link?.getAttribute("href") ?? "";
    const id = li.getAttribute("id") ?? undefined;
    items.push({
      id,
      href,
      label,
      subitems: nestedOl ? parseNavOl(nestedOl) : [],
    });
  }
  return items;
}

function parseNcxNavPoints(parentEl: Element): EpubNavigationItemLike[] {
  const items: EpubNavigationItemLike[] = [];
  for (const point of directChildrenByLocalName(parentEl, "navPoint")) {
    const navLabel = directChildrenByLocalName(point, "navLabel")[0];
    const labelEl = directChildrenByLocalName(navLabel, "text")[0] ?? navLabel;
    const contentEl = directChildrenByLocalName(point, "content")[0];
    const label = (labelEl?.textContent ?? "").trim();
    const href = contentEl?.getAttribute("src") ?? "";
    const id = point.getAttribute("id") ?? undefined;
    items.push({
      id,
      href,
      label,
      subitems: parseNcxNavPoints(point),
    });
  }
  return items;
}

function parsePageLabel(raw: string): number | string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : trimmed;
}

async function parseEpubNavigation(archive: CheckedArchive): Promise<ParsedNavigation> {
  const navReference = archive.navPath ?? archive.ncxPath;
  if (!navReference) return { navMember: undefined, tocItems: [], pageList: [] };
  const navMember = resourceMember(navReference, archive.packagePath);
  const entry = archive.zip.file(navMember);
  if (!entry) throw new Error("EPUB navigation resource is missing");
  const rawText = await entry.async("string");
  const isNavDocument = archive.navPath !== null;
  if (isNavDocument) {
    const doc = parseChapterDocument(rawText, "application/xhtml+xml");
    const navs = allDescendantsByLocalName(doc, "nav");
    const tocNav = navs.find((nav) => epubTypeTokens(nav).includes("toc"));
    const tocOl = tocNav ? directChildrenByLocalName(tocNav, "ol")[0] : undefined;
    const tocItems = tocOl ? parseNavOl(tocOl) : [];
    const pageListNav = navs.find((nav) => epubTypeTokens(nav).includes("page-list"));
    const pageList: EpubPageListItemLike[] = [];
    if (pageListNav) {
      for (const li of allDescendantsByLocalName(pageListNav, "li")) {
        const link = firstDescendantByLocalName(li, "a") ?? (li.localName.toLowerCase() === "a" ? li : null);
        const href = link?.getAttribute("href");
        const page = parsePageLabel(link?.textContent ?? "");
        if (href && page !== null) pageList.push({ href, page });
      }
    }
    return { navMember, tocItems, pageList };
  }

  const doc = parseXml(rawText, "EPUB NCX navigation");
  const navMap = firstDescendantByLocalName(doc, "navMap");
  const tocItems = navMap ? parseNcxNavPoints(navMap) : [];
  const pageListEl = firstDescendantByLocalName(doc, "pageList");
  const pageList: EpubPageListItemLike[] = [];
  if (pageListEl) {
    for (const target of allDescendantsByLocalName(pageListEl, "pageTarget")) {
      const contentEl = firstDescendantByLocalName(target, "content");
      const navLabel = firstDescendantByLocalName(target, "navLabel");
      const labelText = (firstDescendantByLocalName(navLabel, "text")?.textContent ?? navLabel?.textContent ?? target.getAttribute("value") ?? "");
      const href = contentEl?.getAttribute("src");
      const page = parsePageLabel(labelText);
      if (href && page !== null) pageList.push({ href, page });
    }
  }
  return { navMember, tocItems, pageList };
}

function matchesRasterSignature(bytes: Uint8Array, mime: string): boolean {
  if (mime === "image/png") return bytes.length >= 8
    && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  if (mime === "image/jpeg") return bytes.length >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/gif") return bytes.length >= 6
    && ["GIF87a", "GIF89a"].includes(String.fromCharCode(...bytes.subarray(0, 6)));
  return mime === "image/webp" && bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF"
    && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP";
}

const BASE64_ASCII = new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const asciiDecoder = new TextDecoder();
async function rasterDataUrl(bytes: Uint8Array, mime: string): Promise<string> {
  const prefix = `data:${mime};base64,`;
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return prefix + native.call(bytes);
  if (bytes.length <= 8192) return prefix + btoa(String.fromCharCode(...bytes));
  // Older webviews need not duplicate a full image into Blob / FileReader buffers.
  // Flush whole triples, padding only the final quartet. All output is ASCII.
  const ascii = new Uint8Array(16384), parts = [prefix];
  const full = bytes.length - bytes.length % 3, chunkBytes = (ascii.length / 4) * 3;
  let i = 0;
  while (i < full) {
    const stop = Math.min(i + chunkBytes, full);
    let used = 0;
    while (i < stop) {
      const a = bytes[i++], b = bytes[i++], c = bytes[i++];
      ascii[used++] = BASE64_ASCII[a >>> 2];
      ascii[used++] = BASE64_ASCII[((a & 3) << 4) | (b >>> 4)];
      ascii[used++] = BASE64_ASCII[((b & 15) << 2) | (c >>> 6)];
      ascii[used++] = BASE64_ASCII[c & 63];
    }
    parts.push(asciiDecoder.decode(used === ascii.length ? ascii : ascii.subarray(0, used)));
    // Yield after each MiB of encoded output, even if only the padded tail remains.
    if ((parts.length - 1) % 64 === 0 && i < bytes.length) {
      const scheduler = typeof window === "undefined" ? { setTimeout } : window;
      await new Promise(resolve => scheduler.setTimeout(resolve, 0));
    }
  }
  if (i < bytes.length) {
    const a = bytes[i], b = bytes[i + 1] ?? 0;
    parts.push(String.fromCharCode(BASE64_ASCII[a >>> 2], BASE64_ASCII[((a & 3) << 4) | (b >>> 4)],
      i + 1 < bytes.length ? BASE64_ASCII[(b & 15) << 2] : 61, 61));
  }
  return parts.join("");
}

interface RasterImageAsset extends Partial<RasterImageDimensions> { src: string }

async function readRasterImageBytes(zip: JSZip, path: string, mime: string | undefined): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (!mime) return null;
  const entry = zip.file(path);
  if (!entry) throw new Error("manifest image vanished from EPUB archive");
  const bytes = await entry.async("uint8array");
  if (bytes.length > MAX_RASTER_IMAGE_BYTES || !matchesRasterSignature(bytes, mime)) return null;
  return { bytes, mime };
}

async function readRasterImage(archive: CheckedArchive, path: string): Promise<RasterImageAsset | null> {
  const asset = await readRasterImageBytes(archive.zip, path, archive.rasterFiles.get(path));
  if (!asset) return null;
  const { bytes, mime } = asset;
  // Header metadata is only a layout hint. Failure to prove a complete, bounded
  // supported header leaves sizing to the browser without changing image use.
  const dimensions = rasterImageDimensions(bytes, mime);
  return { src: await rasterDataUrl(bytes, mime), ...(dimensions ?? {}) };
}

type DeclaredCover = { path: string; mime: string; projected?: RasterImageAsset | null };

async function readDeclaredCover(cover: DeclaredCover | null, source: JSZip | Uint8Array,
  context: OperationContext): Promise<string | null> {
  if (!cover || cancelled(context)) return null;
  if (cover.projected !== undefined) return cover.projected && cover.projected.src;
  // Reopen has verified the same digest. Inflate only the declared member
  // when the spine projection has no copy of this image.
  const zip = source instanceof Uint8Array ? await JSZip.loadAsync(source) : source;
  if (cancelled(context)) return null;
  const image = await readRasterImageBytes(zip, cover.path, cover.mime);
  return image && !cancelled(context) ? rasterDataUrl(image.bytes, image.mime) : null;
}

function showLoadingCover(cover: DeclaredCover | null, source: JSZip | Uint8Array,
  context: OperationContext, show: PublicationOpenOptions["onLoadingCover"]): void {
  if (!show) return;
  void readDeclaredCover(cover, source, context).then(src => {
    if (src && !cancelled(context)) show(src);
  }).catch(() => { /* A missing decoration does not fail the open. */ });
}

function inlineSibling(node: Node | null): boolean {
  if (!node) return false;
  if (node.nodeType === 3) return !!node.textContent?.trim();
  return node.nodeType === 1 && ["em", "strong", "b", "i", "span", "a", "code", "img"]
    .includes((node as Element).localName.toLowerCase());
}

type ProjectedElement = Extract<PublicationContentNode, { kind: "element" | "image" }>;
type ProjectElement = (source: Element, projected: ProjectedElement) => void;

function presentable(nodes: readonly PublicationContentNode[]): boolean {
  return nodes.some((node) => node.kind === "text" ? !!node.text.trim()
    : node.kind === "image" || presentable(node.children));
}

/** CFI element steps count original element siblings, never sanitized/rendered wrappers.
 * Optional ID assertions are deliberately omitted: the versioned source digest binds the path. */
function imageCfiPath(element: Element, chapterBase: string, elementSteps: WeakMap<Element, number>): string | undefined {
  const base = /^\/\d+\/\d+/.exec(chapterBase)?.[0];
  if (!base) return undefined;
  const steps: number[] = [];
  for (let current: Element | null = element; current?.parentElement; current = current.parentElement) {
    if (!elementSteps.has(current)) {
      // An illustrated index can have thousands of sibling images. Number each
      // original sibling list once instead of rescanning it for every CFI.
      let step = 0;
      for (let child = current.parentElement.firstElementChild; child; child = child.nextElementSibling) elementSteps.set(child, step += 2);
    }
    steps.push(elementSteps.get(current)!);
  }
  const path = `${base}!/${steps.reverse().join("/")}`;
  return isEpubImageCfiPath(path) ? path : undefined;
}

// Await only uncached images. Untrusted XHTML can be much deeper than the
// flattened presentation, so keep the traversal stack off the JS call stack.
async function contentNodes(
  root: Node,
  sectionUrl: string,
  archive: CheckedArchive,
  context: OperationContext,
  imageCache: Map<string, RasterImageAsset | null>,
  project: ProjectElement,
  chapterBase: string,
  textProofOnly = false,
): Promise<PublicationContentNode[]> {
  const presentationCache: ChapterPresentationCache & { elementSteps: WeakMap<Element, number> } = {
    inheritedLanguage: new WeakMap(), ordinaryParent: new WeakMap(), elementSteps: new WeakMap(),
  };
  const parents: {
    source: Element; tag: PublicationContentTag | null; nodes: PublicationContentNode[]; preserveWhitespace: boolean;
  }[] = [];
  let nodes: PublicationContentNode[] = [];
  let preserveWhitespace = false;
  let next = root.firstChild;
  while (next || parents.length) {
    if (cancelled(context)) return [];
    if (!next) {
      const parent = parents.pop()!;
      if (parent.tag !== null) {
        const projected: ProjectedElement = { kind: "element", tag: parent.tag, children: nodes };
        if (!textProofOnly) {
          projectEpubPresentation(parent.source, projected, archive.language, presentationCache);
          project(parent.source, projected);
        }
        parent.nodes.push(projected);
      }
      nodes = parent.nodes;
      preserveWhitespace = parent.preserveWhitespace;
      next = parent.source.nextSibling;
      continue;
    }
    const child = next;
    next = child.nextSibling;
    if (child.nodeType === 3) {
      const text = child.textContent ?? "";
      if (preserveWhitespace) {
        if (text) nodes.push({ kind: "text", text });
      } else if (text.trim()) {
        nodes.push({ kind: "text", text: text.replace(/\s+/g, " ") });
      } else if (inlineSibling(child.previousSibling) && inlineSibling(child.nextSibling)) {
        // EPUB indentation between blocks is layout noise, but inline gaps are readable spaces.
        nodes.push({ kind: "text", text: " " });
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.localName.toLowerCase();
    if (DROP_TAGS.has(tag)) continue;
    if (tag === "img") {
      const raw = element.getAttribute("src") ?? "";
      let path: string;
      try {
        path = resourceMember(raw, sectionUrl);
      } catch {
        // A zero-text display marker must not promote an unsafe image to locator/navigation proof.
        nodes.push(unavailableEpubImage(element.getAttribute("alt") ?? ""));
        continue;
      }
      if (!archive.rasterFiles.has(path)) {
        nodes.push(unavailableEpubImage(element.getAttribute("alt") ?? ""));
        continue;
      }
      let raster = imageCache.get(path);
      if (raster === undefined) {
        if (textProofOnly) {
          // Preserve decompression/signature failures without building data URLs.
          await readRasterImageBytes(archive.zip, path, archive.rasterFiles.get(path));
          raster = null;
        } else raster = await readRasterImage(archive, path);
        imageCache.set(path, raster);
      }
      if (raster) {
        const image: ProjectedElement = { kind: "image", src: raster.src, alt: element.getAttribute("alt") ?? "",
          ...(raster.width === undefined || raster.height === undefined ? {} : { width: raster.width, height: raster.height }) };
        projectEpubPresentation(element, image, archive.language, presentationCache);
        const role = readEpubNodePresentation(image)?.image;
        if (role === "inline" || role === "illustration") {
          const cfiPath = imageCfiPath(element, chapterBase, presentationCache.elementSteps);
          if (cfiPath) image.imageCfiPath = cfiPath;
        }
        project(element, image);
        nodes.push(image);
      } else nodes.push(unavailableEpubImage(element.getAttribute("alt") ?? ""));
      continue;
    }
    // Unknown wrappers write straight into their parent's output. Display-only
    // spans retain semantic relationships without introducing a new block LF.
    const outputTag = CONTENT_TAGS.has(tag) ? tag as PublicationContentTag
      : tag === "a" || element.hasAttribute("id") || needsEpubPresentationSpan(element) ? "span" : null;
    parents.push({ source: element, tag: outputTag, nodes, preserveWhitespace });
    if (outputTag !== null) nodes = [];
    preserveWhitespace ||= tag === "pre";
    next = element.firstChild;
  }
  return nodes;
}

function hasImage(nodes: readonly PublicationContentNode[]): boolean {
  return nodes.some((node) => node.kind === "image"
    || node.kind === "element" && hasImage(node.children));
}

function fallbackText(nodes: readonly PublicationContentNode[]): string {
  return nodes.map((node) => {
    if (node.kind === "text") return node.text;
    if (node.kind === "image") return "";
    const text = fallbackText(node.children);
    return /^(?:h[1-6]|p|li|blockquote|pre|div|br)$/.test(node.tag) ? `${text}\n\n` : text;
  }).join("").trim();
}

interface LocatorSection {
  map: EpubTextIndex;
  imageResume: boolean;
  imagePaths: ReadonlyMap<string, string>; // CFI path -> already projected local raster (no byte copy)
}

interface OpenReaderLocatorIndex {
  source: PublicationSourceRef;
  generation: number;
  signal: AbortSignal;
  identity: PublicationCaptureSource;
  indicesFor: (href: string) => number[];
  sections: readonly LocatorSection[];
}

function buildLocatorSection(nodes: readonly PublicationContentNode[], href: string): LocatorSection {
  const map = indexProjectedEpubText(nodes, href);
  const imagePaths = new Map<string, string>();
  function visit(children: readonly PublicationContentNode[]) {
    for (const node of children) {
      if (node.kind === "element") visit(node.children);
      else if (node.kind === "image" && node.imageCfiPath) imagePaths.set(node.imageCfiPath, node.src);
    }
  }
  visit(nodes);
  return { map, imageResume: hasImage(nodes) && !map.text.trim(), imagePaths };
}

function indexSpine(paths: readonly string[]) {
  const byHref = new Map<string, number[]>();
  paths.forEach((href, index) => {
    const matches = byHref.get(href);
    if (matches) matches.push(index); else byHref.set(href, [index]);
  });
  return (href: string) => byHref.get(href) ?? [];
}

function resolveIndexedLocator(
  locator: TypedEpubTextLocator, indices: readonly number[], sectionAt: (index: number) => LocatorSection,
  verifiedCapture = false, sourceSha256?: string,
): LocatorResolution {
  const { href } = locator.payload;
  const image = epubImagePointFromLocator(locator.payload);
  if (image && image.sourceSha256 !== sourceSha256) return { status: "source-changed", reason: "image-resume-source-unverified" };
  if (!indices.length) return { status: "missing", reason: "chapter-not-found" };
  if (indices.length > 1) return { status: "ambiguous", candidates: indices.map(sectionIndex => ({ href, sectionIndex })), reason: "duplicate-spine-href" };
  const sectionIndex = indices[0], selected = sectionAt(sectionIndex);
  if (image) {
    if (!selected.imagePaths.has(image.cfiPath)) return { status: "missing", reason: "image-resume-target-not-found" };
    return { status: "exact", payload: { href, sectionIndex, image: { ...image } } };
  }
  if (isEmptyEpubPoint(locator.payload) && selected.imageResume) return {
    status: "approximate", payload: { href, sectionIndex, scope: "chapter" }, reason: "image-only-chapter-resume" };
  const located = locateEpubTextLocator(selected.map, locator, { verifiedSource: verifiedCapture });
  if (located.status === "ambiguous") return { status: "ambiguous",
    candidates: located.candidates.map(candidate => ({ href, sectionIndex, ...candidate })), reason: "multiple-quote-context-matches" };
  if (located.status === "missing") return located;
  const payload: JsonObject = { href, sectionIndex, start: located.start, end: located.end };
  return located.status === "exact" ? { status: "exact", payload, ...(located.reason ? { reason: located.reason } : {}) }
    : { status: "approximate", payload, reason: located.reason };
}

// Source-only checks (including staged restore) have no mounted Reader image.
// A raster signature identifies a file type, not a decodable image. Check only
// requested image points, never decode an entire spine to prove text locators.
async function proveSourcePoints(locators: readonly TypedEpubTextLocator[], indicesFor: (href: string) => number[],
  sectionAt: (index: number) => LocatorSection, sha: string, context: OperationContext): Promise<Result<readonly LocatorResolution[]>> {
  const targets = new Map<string, number[]>();
  const results = locators.map((locator, i) => {
    const result = resolveIndexedLocator(locator, indicesFor(locator.payload.href), sectionAt, false, sha);
    if (result.status === "exact" && result.payload.image) {
      const point = epubImagePointFromLocator(locator.payload)!;
      const src = sectionAt(result.payload.sectionIndex as number).imagePaths.get(point.cfiPath)!;
      const group = targets.get(src);
      if (group) group.push(i); else targets.set(src, [i]);
    }
    return result;
  });
  for (const [src, indices] of targets) {
    if (cancelled(context)) return stopped(context);
    let decoded = false;
    const image = typeof Image === "function" ? new Image() : null;
    if (image && typeof image.decode === "function") {
      image.src = src;
      try { await image.decode(); decoded = true; } catch { /* Local raster did not decode. */ }
    }
    if (!decoded) for (const i of indices) results[i] = { status: "missing", reason: "image-resume-decode-unconfirmed" };
  }
  return cancelled(context) ? stopped(context) : okResult(context.operationId, results);
}

interface OpenContent {
  bookMetadata: PublicationMetadata;
  navigation: PublicationNavigation;
  sections: PublicationContentSection[];
}

// One adapter-local entry. Cache data, never parser/DOM objects, Vault files, Book state or live handles.
// Count strings during serialization so a large data URL is rejected before JSON allocates its copy.
const REOPEN_CHAR_LIMIT = 4 * 1024 * 1024;
type PackedElement = [PublicationContentTag, readonly PublicationContentNode[], unknown?];
interface ReopenProjection {
  json: string;
  rasterSources: readonly string[];
  // An open handle owns these maps. After it closes, warm reopen can reuse
  // them until the runtime needs their memory back.
  locators?: WeakRef<readonly LocatorSection[]>;
}

function packForReopen(content: OpenContent, projectedImages: Iterable<RasterImageAsset | null>,
  locators: readonly LocatorSection[]): ReopenProjection | undefined {
  let budget = REOPEN_CHAR_LIMIT;
  const rasterSources: string[] = [];
  const imageIndices = new Map<string, number>();
  // Repeated uses of the same local raster share one URL in memory. Retain
  // that sharing across close and reopen without serializing the URL per image.
  for (const image of projectedImages) {
    if (!image || imageIndices.has(image.src)) continue;
    budget -= image.src.length;
    if (budget < 0) return undefined;
    imageIndices.set(image.src, rasterSources.length);
    rasterSources.push(image.src);
  }
  const structureLimit = budget;
  try {
    const json = JSON.stringify(content, function (this: unknown, key, raw: unknown) {
      let value = raw;
      if (key === "src" && typeof raw === "string") value = imageIndices.get(raw) ?? raw;
      else if (raw && typeof raw === "object" && "kind" in raw && Array.isArray(this)) {
        // Only node lists contain these variants. Skip repetitive field names
        // without dropping presentation, target tokens, links or extra fields.
        if (raw.kind === "text" && "text" in raw && Object.keys(raw).length === 2) value = raw.text;
        if (raw.kind === "element" && "tag" in raw && "children" in raw) {
          const styled = "epubPresentation" in raw;
          if (Object.keys(raw).length === (styled ? 4 : 3)) {
            value = styled ? [raw.tag, raw.children, raw.epubPresentation] : [raw.tag, raw.children];
          }
        }
      }
      budget -= key.length + 2 + (typeof value === "string" ? value.length : 1);
      if (budget < 0) throw new RangeError("EPUB reopen cache budget exceeded");
      return value;
    });
    if (json.length > structureLimit) return undefined;
    if (typeof WeakRef !== "function") return { json, rasterSources };
    let locatorBudget = structureLimit - json.length;
    for (const section of locators) {
      locatorBudget -= section.map.text.length + section.map.spineHref.length + 128;
      // The image strings are shared with rasterSources. Allow for the map
      // entries and CFI paths, including punctuation and object overhead.
      for (const path of section.imagePaths.keys()) locatorBudget -= path.length + 40;
      if (locatorBudget < 0) return { json, rasterSources };
    }
    return { json, rasterSources, locators: new WeakRef(locators) };
  } catch (cause) {
    if (cause instanceof RangeError) return undefined;
    throw cause;
  }
}

// Parsed JSON is private and generated by this adapter. Rewrite token *fields* only: identical
// strings in book prose, titles and alt text are content and must remain byte-for-byte intact.
function unpackForReopen(packed: ReopenProjection, runtimeScope: string) {
  const content = JSON.parse(packed.json) as OpenContent;
  const runtimeTargets = new Map<string, number>();
  const rebind = (token: string) => `er-${runtimeScope}-${token.slice(token.lastIndexOf("-") + 1)}`;
  function visit(nodes: readonly PublicationContentNode[], index: number) {
    const slots = nodes as Array<PublicationContentNode | string | PackedElement>;
    for (let at = 0; at < slots.length; at++) {
      const slot = slots[at];
      if (typeof slot === "string") {
        slots[at] = { kind: "text", text: slot };
        continue;
      }
      if (Array.isArray(slot)) {
        const element: PublicationContentNode = { kind: "element", tag: slot[0], children: slot[1] };
        if (slot.length === 3) Object.assign(element, { epubPresentation: slot[2] });
        slots[at] = element;
        visit(element.children, index);
        continue;
      }
      const node = slot;
      if (node.kind === "text") continue;
      if (node.targetToken) runtimeTargets.set(node.targetToken = rebind(node.targetToken), index);
      if (node.kind === "image") {
        const src = (node as { src: string | number }).src;
        if (typeof src === "number") node.src = packed.rasterSources[src];
      }
      if (node.kind === "element") {
        if (node.refToken) node.refToken = rebind(node.refToken);
        visit(node.children, index);
      }
    }
  }
  content.sections.forEach((section, index) => {
    section.runtimeScope = runtimeScope;
    if (section.targetToken) runtimeTargets.set(section.targetToken = rebind(section.targetToken), index);
    visit(section.nodes, index);
  });
  for (const entry of content.navigation.entries) if (entry.targetToken) entry.targetToken = rebind(entry.targetToken);
  return { content, runtimeTargets };
}

/** EPUB parser ownership stays inside this adapter; returned sections contain allowlisted data, not markup. */
export class EpubPublicationAdapter implements PublicationAdapter {
  readonly format = "epub" as const;

  private readonly paths;
  private reopen?: { id: string; path: string; sha: string; size: number; packed: ReopenProjection; cover: DeclaredCover | null };
  // Borrow only the latest eligible live Reader's existing maps. This slot owns no parser or source bytes.
  private openReaderLocatorIndex?: OpenReaderLocatorIndex;
  constructor(private readonly vault: VaultAdapter) { this.paths = workspacePaths(vault); }

  async inspectBytes(bytes: Uint8Array, context: OperationContext): Promise<Result<PublicationMetadata>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) {
      return errorResult(context.operationId, invalidInput("non-empty EPUB bytes are required"));
    }
    if (cancelled(context)) return stopped(context);
    try {
      const archive = await validateArchive(bytes);
      return cancelled(context) ? stopped(context) : okResult(context.operationId, archive.metadata);
    } catch (cause) {
      return cancelled(context) ? stopped(context, cause) : failure(context, cause);
    }
  }

  async inspect(source: PublicationSourceRef, context: OperationContext): Promise<Result<PublicationMetadata>> {
    const read = await this.readSource(source, context);
    return read.ok ? this.inspectBytes(read.value, context) : read;
  }

  async readCover(source: PublicationSourceRef, context: OperationContext, expectedSource?: PublicationCoverSource): Promise<Result<string | null>> {
    source = { ...source };
    context = { ...context };
    const proof = expectedSource === undefined ? undefined : { ...expectedSource };
    if (proof && (!Number.isSafeInteger(proof.byteSize) || proof.byteSize < 1
      || typeof proof.sha256 !== "string" || !SHA256_HEX.test(proof.sha256))) {
      return errorResult(context.operationId, invalidInput("invalid cover source identity"));
    }
    const read = await this.readSource(source, context);
    if (!read.ok) return read;
    try {
      // Only the late, sample-specific fallback pays for a whole-source digest.
      let bytes = read.value;
      if (proof) {
        bytes = new Uint8Array(bytes);
        const matches = await matchesBookSource(bytes, proof);
        if (cancelled(context)) return stopped(context);
        if (!matches) return errorResult(context.operationId, createDomainError("conflict", { message: "Cover source changed" }));
      }
      const archive = await validateArchive(bytes);
      const url = await readDeclaredCover(archive.cover, archive.zip, context);
      return cancelled(context) ? stopped(context) : okResult(context.operationId, url);
    } catch (cause) {
      return cancelled(context) ? stopped(context) : failure(context, cause);
    }
  }

  /** One-shot position proof: full archive identity/safety, but only referenced bodies are parsed. */
  async resolveSourceLocators(
    request: PublicationSourceLocatorRequest, context: OperationContext,
  ): Promise<Result<readonly LocatorResolution[]>> {
    context = { ...context };
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    const sourceError = validatePublicationSourceRef(request?.source);
    if (sourceError) return errorResult(context.operationId, sourceError);
    if (request.source.format !== "epub" || !/^library\/[^/]+\.epub$/.test(request.source.relativePath)
      || !ArrayBuffer.isView(request.bytes) || Object.prototype.toString.call(request.bytes) !== "[object Uint8Array]"
      || !request.bytes.length || typeof request.expectedSha256 !== "string" || !SHA256_HEX.test(request.expectedSha256)
      || !Number.isSafeInteger(request.expectedByteSize) || request.expectedByteSize < 1 || !Array.isArray(request.locators)) {
      return errorResult(context.operationId, invalidInput("invalid one-shot EPUB source proof request"));
    }
    const locators: TypedEpubTextLocator[] = [];
    for (const locator of request.locators) {
      const checked = validateEpubTextLocator(locator, true);
      if (!checked.ok) return errorResult(context.operationId, invalidInput("invalid typed EPUB proof locator"));
      locators.push(structuredClone(checked.value));
    }
    const { sourceId, relativePath } = request.source;
    const bytes = new Uint8Array(request.bytes), expectedSha256 = request.expectedSha256.toLowerCase();
    const expectedByteSize = request.expectedByteSize;
    if (cancelled(context)) return stopped(context);
    if (bytes.length !== expectedByteSize) return errorResult(context.operationId,
      createDomainError("source-changed", { message: "EPUB source byte size differs from BookDocument" }));
    try {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      if (cancelled(context)) return stopped(context);
      const sha = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (sha !== expectedSha256) return errorResult(context.operationId,
        createDomainError("source-changed", { message: "EPUB source differs from BookDocument", userAction: "repair" }));
      // Recheck identity after hashing. All lookups finish before an optional image decode,
      // so closing the Reader can release the index without waiting for this proof.
      const live = this.openReaderLocatorIndex;
      if (live && !live.signal.aborted && context.bookId === sourceId && context.generation === live.generation
        && live.source.sourceId === sourceId && live.source.relativePath === relativePath
        && live.identity.sha256 === sha && live.identity.byteSize === bytes.length) {
        // Source identity licenses reuse of maps, not the historical locator's stored range.
        return await proveSourcePoints(locators, live.indicesFor, index => live.sections[index], sha, context);
      }
      const archive = await validateArchive(bytes);
      if (cancelled(context)) return stopped(context);
      const paths = archive.spine.map(item => epubMemberToHref(item.member));
      const indicesFor = indexSpine(paths);
      const needed = new Set(locators.flatMap(locator => {
        const indices = indicesFor(locator.payload.href);
        return indices.length === 1 ? indices : [];
      }));
      const maps = new Map<number, LocatorSection>();
      // Empty text ranges with no context may refer to an image-only chapter.
      // Image CFI locators use the same empty point and still need image bytes.
      const textProofOnly = locators.every(locator => !isEmptyEpubPoint(locator.payload));
      const imageCache = new Map<string, RasterImageAsset | null>();
      for (const index of needed) {
        if (cancelled(context)) break;
        const item = archive.spine[index];
        const entry = archive.zip.file(item.member);
        if (!entry) throw new Error("EPUB spine resource is missing");
        const doc = parseChapterDocument(await entry.async("string"), item.mediaType);
        if (cancelled(context)) break;
        const body = firstDescendantByLocalName(doc, "body") ?? doc.documentElement;
        try {
          // Same image validation and allowlisted text coordinate profile as ordinary open; no nav tokens.
          const nodes = body ? await contentNodes(
            body, item.member, archive, context, imageCache, () => undefined, item.cfiBase, textProofOnly,
          ) : [];
          maps.set(index, buildLocatorSection(nodes, paths[index]));
        } finally {
          body?.replaceChildren();
        }
      }
      return cancelled(context) ? stopped(context)
        : await proveSourcePoints(locators, indicesFor, index => maps.get(index)!, sha, context);
    } catch (cause) {
      return cancelled(context) ? stopped(context, cause) : failure(context, cause);
    }
  }

  async open(
    source: PublicationSourceRef,
    context: OperationContext,
    options?: PublicationOpenOptions,
  ): Promise<Result<PublicationHandle>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    const { expectedSha256, locatorSourceSha256, onLoadingCover } = options ?? {};
    if (expectedSha256 !== undefined && !SHA256_HEX.test(expectedSha256)) {
      return errorResult(context.operationId, invalidInput("expected BookDocument source SHA-256 is invalid"));
    }
    if (locatorSourceSha256 !== undefined && !SHA256_HEX.test(locatorSourceSha256)) {
      return errorResult(context.operationId, invalidInput("locator BookDocument source SHA-256 is invalid"));
    }
    // Capture provenance before Vault/parser awaits; callers can mutate their input objects.
    source = { ...source };
    context = { ...context };
    const read = await this.readSource(source, context);
    if (!read.ok) return read;
    try {
      const sourceBytes = new Uint8Array(read.value);
      let locatorSourceVerified = false;
      let captureSource: PublicationCaptureSource | undefined;
      if (expectedSha256 !== undefined || locatorSourceSha256 !== undefined) {
        const digest = await crypto.subtle.digest("SHA-256", sourceBytes);
        if (cancelled(context)) return stopped(context);
        const sha = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (expectedSha256 !== undefined && sha !== expectedSha256.toLowerCase()) {
          return errorResult(context.operationId, createDomainError("source-changed", {
            message: "EPUB source differs from BookDocument", userAction: "repair",
          }));
        }
        // The digest and parser consume the same owned snapshot. A changed source
        // stays readable, but its old range cannot disambiguate repeated context.
        locatorSourceVerified = sha === locatorSourceSha256?.toLowerCase();
        captureSource = { sha256: sha, byteSize: sourceBytes.byteLength };
      }
      const runtimeScope = crypto.randomUUID().replace(/-/g, "");
      const readerSource = locatorSourceVerified && context.bookId === source.sourceId ? captureSource : undefined;
      const cached = this.reopen;
      if (readerSource && cached && cached.id === source.sourceId && cached.path === source.relativePath
        && cached.sha === readerSource.sha256 && cached.size === readerSource.byteSize) {
        showLoadingCover(cached.cover, sourceBytes, context, onLoadingCover);
        const { content, runtimeTargets } = unpackForReopen(cached.packed, runtimeScope);
        const sections = content.sections;
        const locatorSections = cached.packed.locators?.deref()?.slice()
          ?? sections.map(section => buildLocatorSection(section.nodes, section.sourceHref));
        if (cached.packed.locators && typeof WeakRef === "function") {
          cached.packed.locators = new WeakRef(locatorSections);
        }
        return this.openHandle(source, context, locatorSourceSha256, captureSource, locatorSourceVerified, content, runtimeScope, runtimeTargets,
          indexSpine(sections.map(section => section.sourceHref)), locatorSections);
      }
      const archive = await validateArchive(sourceBytes);
      if (cancelled(context)) return stopped(context);
      const bookMetadata = archive.metadata;
      const spineMembers = archive.spine.map((item) => item.member);
      const spinePaths = spineMembers.map(epubMemberToHref);
      const indicesFor = indexSpine(spinePaths);
      const parsedNav = await parseEpubNavigation(archive);
      if (cancelled(context)) return stopped(context);
      const navMember = parsedNav.navMember;
      const toc = flattenEpubNavigation(parsedNav.tocItems);
      const rawHrefs: string[] = [];
      const collectHrefs = (items: readonly EpubNavigationItemLike[]) => {
        for (const item of items) {
          // Keep flatten's entry order/labels, but retain raw references before its forgiving trim/decode.
          if (typeof item.label === "string" && item.label.trim() && typeof item.href === "string" && item.href.trim()) {
            rawHrefs.push(item.href);
          }
          collectHrefs(Array.isArray(item.subitems) ? item.subitems as EpubNavigationItemLike[] : []);
        }
      };
      collectHrefs(parsedNav.tocItems);
      const sections: PublicationContentSection[] = [];
      const fragmentTokens: Map<string, string>[] = [];
      const runtimeTargets = new Map<string, number>();
      let nextToken = 0;
      const makeToken = (sectionIndex: number): string => {
        const token = `er-${runtimeScope}-${nextToken++}`;
        runtimeTargets.set(token, sectionIndex);
        return token;
      };
      const references: { node: Extract<PublicationContentNode, { kind: "element" }>; raw: string; member: string }[] = [];
      const locatorSections: LocatorSection[] = [];
      const imageCache = new Map<string, RasterImageAsset | null>();
      for (const [index, item] of archive.spine.entries()) {
        if (cancelled(context)) break;
        const entry = archive.zip.file(item.member);
        if (!entry) throw new Error("EPUB spine resource is missing");
        const doc = parseChapterDocument(await entry.async("string"), item.mediaType);
        if (cancelled(context)) break;
        const fragments = new Map<string, number>();
        // Count IDs even in the head and excluded subtrees: a duplicate there
        // still invalidates a body target. No CSS engine or retained NodeList is needed.
        const elements = doc.createTreeWalker(doc, 1 /* SHOW_ELEMENT */);
        let body: Element | null = null;
        for (let element = elements.nextNode() as Element | null; element; element = elements.nextNode() as Element | null) {
          if (!body && element.localName.toLowerCase() === "body") body = element;
          const id = element.getAttribute("id");
          if (id) fragments.set(id, (fragments.get(id) ?? 0) + 1);
        }
        body ??= doc.documentElement;
        try {
          const tokens = new Map<string, string>();
          fragmentTokens.push(tokens);
          const uniqueSection = indicesFor(spinePaths[index]).length === 1;
          const project: ProjectElement = (element, node) => {
            const id = element.getAttribute("id");
            const link = node.kind === "element" && element.localName.toLowerCase() === "a";
            if (!(uniqueSection && id) && !link) return;
            const readable = node.kind === "image" || presentable(node.children);
            if (uniqueSection && readable && id && fragments.get(id) === 1) {
              node.targetToken = makeToken(index);
              tokens.set(id, node.targetToken);
            }
            if (readable && link) {
              const raw = element.getAttribute("href");
              if (raw) references.push({ node, raw, member: spineMembers[index] });
            }
          };
          const nodes = body
            ? await contentNodes(body, spineMembers[index], archive, context, imageCache, project, item.cfiBase) : [];
          const targetToken = uniqueSection && presentable(nodes) ? makeToken(index) : undefined;
          const bodyId = body?.getAttribute("id");
          if (targetToken && bodyId && fragments.get(bodyId) === 1) tokens.set(bodyId, targetToken);
          const section: PublicationContentSection = { sourceHref: spinePaths[index], text: fallbackText(nodes), nodes, runtimeScope,
            ...(targetToken ? { targetToken } : {}) };
          presentEpubSection(section, body, isPrimaryEpubSpineItem(item.linear), archive.language);
          sections.push(section);
          // Preserve parser-validated locator data privately; exported JSON cannot change proof.
          locatorSections.push(buildLocatorSection(nodes, spinePaths[index]));
        } finally {
          // Projection and locator data now own everything the Reader will use. Detach the
          // parsed body so nothing retains source chapter DOM nodes across chapters or after open().
          body?.replaceChildren();
        }
      }
      const targetFor = (raw: string, baseMember: string): PublicationRuntimeTarget | null => {
        const target = navigationTarget(raw, baseMember);
        const indices = target ? indicesFor(target.href) : [];
        if (!target || indices.length !== 1) return null;
        const sectionIndex = indices[0];
        const token = target.fragment ? fragmentTokens[sectionIndex]?.get(target.fragment)
          : sections[sectionIndex]?.targetToken;
        return token ? { token, sectionIndex } : null;
      };
      for (const reference of references) {
        const target = targetFor(reference.raw, reference.member);
        if (target) reference.node.refToken = target.token;
      }
      const entries: NavigationEntry[] = toc.items.length
        ? toc.items.map((item, index) => {
          const target = navMember ? targetFor(rawHrefs[index], navMember) : null;
          return {
            id: item.id, label: item.label, kind: "toc", level: item.level,
            availability: target ? "available" : "missing",
            ...(target ? { sectionIndex: target.sectionIndex, targetToken: target.token } : {}),
          };
        })
        : archive.spine.map((_item, index) => {
          const targetToken = sections[index]?.targetToken;
          return {
            id: `spine-${index}`, label: `Section ${index + 1}`, kind: "toc", level: 0,
            isSectionFallback: true,
            availability: targetToken ? "available" : "missing",
            ...(targetToken ? { sectionIndex: index, targetToken } : {}),
          };
        });
      for (const [index, page] of parsedNav.pageList.entries()) {
        if (typeof page?.href !== "string" || typeof page.page !== "string" && typeof page.page !== "number") continue;
        const target = navMember ? targetFor(page.href, navMember) : null;
        entries.push({ id: `page-${index}`, label: String(page.page), kind: "page-list", level: 0,
          availability: target ? "available" : "missing",
          ...(target ? { sectionIndex: target.sectionIndex, targetToken: target.token } : {}) });
      }
      const navigation: PublicationNavigation = { entries };
      // Discard raw source references and fragment identity after projecting safe handle-local tokens.
      fragmentTokens.length = 0;
      references.length = 0;
      if (cancelled(context)) {
        return stopped(context);
      }
      if (!sections.some((section) => section.text || hasImage(section.nodes))) {
        return failure(context, new Error("EPUB has no readable spine content"));
      }
      const content = { bookMetadata, navigation, sections };
      if (readerSource) {
        const { cover } = archive;
        if (cover) cover.projected = imageCache.get(cover.path);
        showLoadingCover(cover, archive.zip, context, onLoadingCover);
        const packed = packForReopen(content, imageCache.values(), locatorSections);
        this.reopen = packed ? { id: source.sourceId, path: source.relativePath, sha: readerSource.sha256,
          size: readerSource.byteSize, packed, cover } : undefined;
      }
      return this.openHandle(source, context, locatorSourceSha256, captureSource, locatorSourceVerified, content,
        runtimeScope, runtimeTargets, indicesFor, locatorSections);
    } catch (cause) {
      return cancelled(context) ? stopped(context, cause) : failure(context, cause);
    }
  }

  private openHandle(source: PublicationSourceRef, context: OperationContext, locatorSourceSha256: string | undefined,
    captureSource: PublicationCaptureSource | undefined, locatorSourceVerified: boolean, content: OpenContent,
    runtimeScope: string, runtimeTargets: Map<string, number>, indicesFor: (href: string) => number[],
    locatorSections: readonly LocatorSection[]): Result<PublicationHandle> {
    const { bookMetadata } = content;
    let navigation: PublicationNavigation | undefined = content.navigation;
    let sections: PublicationContentSection[] | undefined = content.sections;
    const sectionAt = (index: number) => locatorSections[index];
    let closed = false;
    const callError = (callContext: OperationContext) => {
      const invalid = operationContextError(callContext);
      if (invalid) return invalid;
      if (cancelled(callContext)) return createDomainError("cancelled", { message: "EPUB operation cancelled" });
      if (closed || callContext.generation !== context.generation || callContext.bookId !== context.bookId) {
        return createDomainError("stale", { message: "EPUB handle is closed or belongs to another generation/book" });
      }
      return null;
    };
    const capturedResult = (locator: LocatorV3, callContext: OperationContext): PublicationCaptureResult => ({
      ...okResult(callContext.operationId, locator),
      ...(captureSource ? { captureSource: { ...captureSource } } : {}),
    });
    const captureLocator = async (selection: SelectionSnapshot, callContext: OperationContext): Promise<PublicationCaptureResult> => {
      const error = callError(callContext);
      if (error) return errorResult(callContext.operationId, error);
      if (selection?.format !== "epub" || !isJsonObject(selection.payload)) {
        return errorResult(callContext.operationId, invalidInput("EPUB selection must be JSON-safe"));
      }
      const { sourceId, generation, purpose, ...payload } = selection.payload;
      const checked = validateEpubTextLocator({ kind: "epub-text", payload }, purpose === "resume");
      if (!checked.ok || !isStableId(sourceId) || !Number.isSafeInteger(generation) || (generation as number) < 0
        || purpose !== "highlight" && purpose !== "resume") {
        return errorResult(callContext.operationId, invalidInput("invalid EPUB selection provenance, range, quote, or purpose"));
      }
      if (sourceId !== source.sourceId || generation !== context.generation) {
        return errorResult(callContext.operationId, createDomainError("stale", { message: "selection belongs to another source/generation" }));
      }
      // Reading/recovery may continue on changed bytes, but a newly captured
      // locator must not later masquerade as belonging to the canonical Book source.
      if (locatorSourceSha256 !== undefined && !locatorSourceVerified) return errorResult(callContext.operationId,
        createDomainError("source-changed", { message: "EPUB capture source differs from BookDocument", userAction: "repair" }));
      const candidate = { kind: checked.value.kind, payload: {
        ...checked.value.payload, range: { ...checked.value.payload.range }, quote: { ...checked.value.payload.quote },
      } };
      const indices = indicesFor(candidate.payload.href);
      if (indices.length !== 1) return errorResult(callContext.operationId,
        invalidInput("selection href must identify one current spine section"));
      const index = indices[0];
      const image = epubImagePointFromLocator(candidate.payload);
      if (image) {
        if (image.sourceSha256 === captureSource?.sha256 && locatorSections[index].imagePaths.has(image.cfiPath)) {
          return capturedResult(candidate, callContext);
        }
        return errorResult(callContext.operationId, invalidInput("image selection is not confirmed by current safe content"));
      }
      if (isEmptyEpubPoint(candidate.payload)) {
        if (purpose === "resume" && locatorSections[index].imageResume) {
          return capturedResult(candidate, callContext);
        }
      } else {
        const { start, end } = candidate.payload.range;
        const actual = captureEpubTextLocatorAt(locatorSections[index].map, start, end, purpose);
        if (actual && actual.payload.quote.exact === candidate.payload.quote.exact
          && actual.payload.quote.prefix === candidate.payload.quote.prefix
          && actual.payload.quote.suffix === candidate.payload.quote.suffix) {
          return capturedResult(candidate, callContext);
        }
      }
      return errorResult(callContext.operationId, invalidInput("selection is not confirmed by current safe content"));
    };
    const resolveLocator = async (
      locator: LocatorV3, callContext: OperationContext, resolveOptions?: PublicationLocatorResolveOptions,
    ): Promise<Result<LocatorResolution>> => {
      const error = callError(callContext);
      if (error) return errorResult(callContext.operationId, error);
      const originalSource = resolveOptions?.captureSource;
      if (originalSource !== undefined && (!isJsonObject(originalSource)
        || Object.keys(originalSource).some(key => key !== "sha256" && key !== "byteSize")
        || typeof originalSource.sha256 !== "string" || !SHA256_HEX.test(originalSource.sha256)
        || !Number.isSafeInteger(originalSource.byteSize) || originalSource.byteSize <= 0)) {
        return errorResult(callContext.operationId, invalidInput("invalid locator capture source"));
      }
      // Current bytes matching the Book cannot attest where a historical locator
      // was captured. Only the original record's matching tuple qualifies its range.
      const verifiedCapture = locatorSourceVerified && captureSource !== undefined && originalSource !== undefined
        && originalSource.sha256.toLowerCase() === captureSource.sha256 && originalSource.byteSize === captureSource.byteSize;
      if (locator?.kind !== "epub-text") return errorResult(callContext.operationId,
        createDomainError("unsupported", { message: "this handle resolves EPUB locators only" }));
      const checked = validateEpubTextLocator(locator, true);
      if (!checked.ok) return errorResult(callContext.operationId, invalidInput("invalid typed EPUB locator"));
      return okResult(callContext.operationId, resolveIndexedLocator(
        checked.value, indicesFor(checked.value.payload.href), sectionAt, verifiedCapture, captureSource?.sha256));
    };
    let readerIndex: OpenReaderLocatorIndex | undefined = locatorSourceVerified && captureSource && context.bookId === source.sourceId
      ? { source, generation: context.generation, signal: context.signal, identity: captureSource,
        indicesFor, sections: locatorSections }
      : undefined;
    const handle: PublicationHandle = {
      metadata: () => bookMetadata,
      navigation: () => navigation ?? { entries: [] },
      content: () => sections ?? [],
      resolveNavigationTarget: async (token, callContext) => {
        const error = callError(callContext);
        if (error) return errorResult(callContext.operationId, error);
        const sectionIndex = isPublicationRuntimeToken(token, runtimeScope) ? runtimeTargets.get(token) : undefined;
        return sectionIndex === undefined
          ? errorResult(callContext.operationId, invalidInput("unknown or foreign EPUB runtime target"))
          : okResult(callContext.operationId, { token, sectionIndex });
      },
      search: async (_query, callContext) => errorResult(callContext.operationId,
        createDomainError("unsupported", { message: "search is not available in G2" })),
      captureLocator,
      resolveLocator,
      close: async (callContext) => {
        if (closed) return okResult(callContext.operationId, undefined);
        closed = true;
        if (readerIndex && this.openReaderLocatorIndex === readerIndex) this.openReaderLocatorIndex = undefined;
        readerIndex = undefined;
        runtimeTargets.clear();
        locatorSections = [];
        // Consumers may still hold the closed handle. Its returned arrays are
        // independent, so release the handle's references without clearing those arrays.
        navigation = undefined;
        sections = undefined;
        return okResult(callContext.operationId, undefined);
      },
    };
    if (readerIndex) this.openReaderLocatorIndex = readerIndex;
    return okResult(context.operationId, handle);
  }

  private async readSource(source: PublicationSourceRef, context: OperationContext): Promise<Result<Uint8Array>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    const sourceError = validatePublicationSourceRef(source);
    if (sourceError) return errorResult(context.operationId, sourceError);
    if (source.format !== "epub" || !/^library\/[^/]+\.epub$/.test(source.relativePath)) {
      return errorResult(context.operationId, invalidInput("G2 EPUB source must be a direct library child"));
    }
    const path = this.paths.v3VaultPath(source.relativePath);
    if (typeof path !== "string") return errorResult(context.operationId, path);
    context = { ...context };
    if (cancelled(context)) return stopped(context);
    try {
      const exists = await this.vault.exists(path, context);
      if (cancelled(context)) return stopped(context);
      if (!isResult(exists) || exists.operationId !== context.operationId) {
        return errorResult(context.operationId, securityRejected("invalid EPUB source existence Result"));
      }
      if (!exists.ok) return exists;
      if (typeof exists.value !== "boolean") return errorResult(context.operationId, securityRejected("invalid EPUB source existence value"));
      // Only a negative existence proof means absent. A later read failure can be an I/O/rename race.
      if (!exists.value) return errorResult(context.operationId, createDomainError("missing", {
        message: "EPUB source file is missing", userAction: "repair",
      }));
      const read = await this.vault.read(path, context);
      if (cancelled(context)) return stopped(context);
      if (!isResult(read) || read.operationId !== context.operationId || (read.ok && !(read.value instanceof Uint8Array))) {
        return errorResult(context.operationId, securityRejected("invalid EPUB read receipt"));
      }
      return read;
    } catch (cause) {
      return failure(context, cause);
    }
  }
}
