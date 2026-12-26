import { isEpubImagePoint, type EpubImagePoint } from "./data/contracts";
import { renderedEpubImages } from "./data/g2-content-renderer";
import { chapterOutsideViewport } from "./reader-viewport";
import type { PublicationContentSection } from "./data/publication-contracts";

type Box = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom" | "width" | "height">;
type Geometry = { flow: HTMLElement; scrollMode?: boolean; cols?: number };
type ImageResolution = { href: string; sectionIndex: number; image: EpubImagePoint };

function usable(rect: Box | undefined): rect is Box {
  return !!rect && [rect.left, rect.top, rect.right, rect.bottom, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 0 && rect.height > 0;
}

function overlaps(rect: Box, clip: Box): boolean {
  return rect.right > clip.left + 0.5 && rect.left < clip.right - 0.5
    && rect.bottom > clip.top + 0.5 && rect.top < clip.bottom - 0.5;
}

function chaptersFor(flow: HTMLElement, sections: readonly PublicationContentSection[]): HTMLElement[] | null {
  const chapters = Array.from(flow.children).filter((element): element is HTMLElement => element.tagName === "SECTION"
    && element.hasAttribute("data-section-index"));
  return chapters.length === sections.length && chapters.every((chapter, index) => chapter.dataset.sectionIndex === String(index))
    ? chapters : null;
}

function imageCanPaint(element: HTMLImageElement): boolean {
  const view = element.ownerDocument.defaultView;
  if (!view) return false;
  if (typeof element.checkVisibility === "function") return element.checkVisibility({
    checkOpacity: true, checkVisibilityCSS: true,
  });
  const { visibility } = view.getComputedStyle(element);
  if (visibility && visibility !== "visible") return false;
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor);
    if (style.display === "none" || parseFloat(style.opacity) === 0 || style.getPropertyValue("content-visibility") === "hidden") return false;
  }
  return true;
}

function measuredImage(chapter: HTMLElement, index: number, clip?: Box) {
  const item = renderedEpubImages(chapter)[index];
  if (!item) return null;
  // Reject offscreen occurrences before accessing a potentially megabyte-sized
  // data URL or asking the decoder for dimensions. Only a single real box proves a point.
  const boxes = Array.from(item.element.getClientRects()).filter(usable);
  const rect = boxes.length === 1 ? boxes[0] : null;
  if (!rect || clip && !overlaps(rect, clip) || item.element.closest("section[data-section-index]") !== chapter
    || !item.element.complete || !(item.element.naturalWidth > 0) || !(item.element.naturalHeight > 0)
    || item.element.getAttribute("src") !== item.src
    || item.element.currentSrc && item.element.currentSrc !== item.src) return null;
  return { cfiPath: item.cfiPath, rect, element: item.element };
}

/** A single plate can occupy the whole visible chapter with normal book
 * margins and different width or aspect ratio from the viewport. */
function imageOccupiesChapter(chapter: HTMLElement, image: HTMLImageElement, rect: Box, clip: Box): boolean {
  const view = image.ownerDocument.defaultView;
  if (!view) return false;
  const position = rect.left + rect.width / 2;
  if (position < clip.left || position >= clip.right) return false;
  const boxes = Array.from(chapter.getClientRects()).filter(box => usable(box) && overlaps(box, clip));
  if (boxes.length !== 1) return false;
  const box = boxes[0];
  const pixels = (value: string) => Math.max(0, parseFloat(value) || 0);
  let start = 0, end = 0;
  for (let ancestor: HTMLElement | null = image; ancestor && ancestor !== chapter; ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor);
    start += pixels(style.marginTop || style.marginBlockStart);
    end += pixels(style.marginBottom || style.marginBlockEnd);
  }
  return rect.top <= Math.max(box.top + start, clip.top + start) + 0.5
    && rect.bottom >= Math.min(box.bottom - end, clip.bottom - end) - 0.5;
}

/** The first proven visible figure/inline image, ordered by column then top. Notes and decorations are not indexed. */
export function visibleEpubImagePoint(pager: Geometry, sections: readonly PublicationContentSection[], clip: Box,
  sourceSha256: unknown, visibleTextRect: Box | null, { singleChapterPlate = false } = {}): ImageResolution | null {
  if (!usable(clip) || typeof sourceSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sourceSha256)) return null;
  const chapters = chaptersFor(pager.flow, sections);
  if (!chapters) return null;
  const columnWidth = clip.width / (pager.scrollMode ? 1 : pager.cols || 1);
  const column = (rect: Box) => Math.floor(Math.max(0, rect.left - clip.left) / columnWidth);
  const top = (rect: Box) => Math.max(rect.top, clip.top);
  const order = (a: Box, b: Box) => column(a) - column(b) || top(a) - top(b);
  let first: (ImageResolution & { rect: Box; element: HTMLImageElement }) | undefined;
  let tied = false;
  let chaptersInView = 0, imagesInView = 0;
  for (const [sectionIndex, chapter] of chapters.entries()) {
    const images = renderedEpubImages(chapter);
    if ((!images.length && !singleChapterPlate) || chapterOutsideViewport(chapter, clip)) continue;
    chaptersInView++;
    for (let index = 0; index < images.length; index++) {
      const item = measuredImage(chapter, index, clip);
      if (!item || !imageCanPaint(item.element)) continue;
      // A column sliver is not the page's image: the CFI's horizontal point
      // must belong to this logical spread, not to an adjacent column.
      const x = item.rect.left + item.rect.width / 2;
      if (!pager.scrollMode && (x < clip.left || x >= clip.right)) continue;
      imagesInView++;
      const difference = first ? order(item.rect, first.rect) : -1;
      if (difference > 0.5) continue;
      if (first && Math.abs(difference) <= 0.5) {
        // Side-by-side images have a left-to-right order, coincident ones do not.
        if (Math.abs(item.rect.left - first.rect.left) <= 0.5) { tied = true; continue; }
        if (item.rect.left > first.rect.left) continue;
      }
      tied = false;
      first = { href: sections[sectionIndex].sourceHref, sectionIndex, rect: item.rect, element: item.element, image: {
        cfiPath: item.cfiPath, offset: pager.scrollMode ? (top(item.rect) - item.rect.top) / item.rect.height : 0,
        sourceSha256: sourceSha256.toLowerCase(),
      } };
    }
  }
  if (!first || tied || !isEpubImagePoint(first.image)
    || sections.some((section, index) => index !== first.sectionIndex && section.sourceHref === first.href)
    || (visibleTextRect && order(first.rect, visibleTextRect) >= 0)) return null;
  const { href, sectionIndex, image } = first;
  if (singleChapterPlate && (chaptersInView !== 1 || imagesInView !== 1
    || !imageOccupiesChapter(chapters[sectionIndex], first.element, first.rect, clip)
    || renderedEpubImages(chapters[sectionIndex]).filter(item => item.cfiPath === image.cfiPath).length !== 1)) return null;
  return { href, sectionIndex, image };
}

function resolvedEpubImage(flow: HTMLElement, sections: readonly PublicationContentSection[], value: unknown) {
  const resolution = value as Partial<ImageResolution> | null;
  const index = resolution?.sectionIndex;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || !sections[index]
    || !isEpubImagePoint(resolution?.image) || sections[index].sourceHref !== resolution.href
    || sections.some((section, position) => position !== index && section.sourceHref === resolution.href)) return null;
  const chapter = chaptersFor(flow, sections)?.[index];
  if (!chapter) return null;
  const path = resolution.image.cfiPath;
  const images = renderedEpubImages(chapter);
  const ordinal = images.findIndex(item => item.cfiPath === path);
  if (ordinal < 0 || images.findIndex((item, index) => index !== ordinal && item.cfiPath === path) !== -1) return null;
  return { chapter, ordinal, item: images[ordinal] };
}

export function resolvedEpubImageRect(flow: HTMLElement, sections: readonly PublicationContentSection[], value: unknown,
  requirePaint = false): Box | null {
  const resolved = resolvedEpubImage(flow, sections, value);
  if (!resolved || requirePaint && !imageCanPaint(resolved.item.element)) return null;
  return measuredImage(resolved.chapter, resolved.ordinal)?.rect ?? null;
}

/** Wait only for the confirmed target's own decode, not for a whole book of rasters. */
export function waitForEpubImagePosition(flow: HTMLElement | undefined, sections: readonly PublicationContentSection[], value: unknown): Promise<void> | undefined {
  const resolved = flow && resolvedEpubImage(flow, sections, value);
  const element = resolved?.item.element, view = element?.ownerDocument.defaultView;
  if (!element || !view || element.complete || element.getAttribute("src") !== resolved.item.src) return;
  return new Promise(resolve => {
    const finish = () => {
      view.clearTimeout(timer);
      element.removeEventListener("load", finish);
      element.removeEventListener("error", finish);
      resolve();
    };
    const timer = view.setTimeout(finish, 600);
    element.addEventListener("load", finish);
    element.addEventListener("error", finish);
    if (element.complete) finish();
  });
}

export function epubImagePointVisible(rect: Box | null, clip: Box, offset: number): boolean {
  if (!rect || !usable(clip) || !overlaps(rect, clip)) return false;
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height * offset;
  // CSSOM scroll offsets are quantized to device pixels. Keep the intra-image
  // line visible, not necessarily precisely on the viewport edge at book end.
  return x >= clip.left && x < clip.right && y >= clip.top - 1 && y < clip.bottom;
}
