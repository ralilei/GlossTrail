import { createEl } from "../document-elements";
import { countUnmeasuredPages, lineGutter, ShortPageCache } from "./geometry";
import { setIcon } from "obsidian";
import type { ReaderLayoutEngine, ReaderLayoutSettings } from "../cleanroom-contracts/reader-layout";
import type { PublicationContentSection } from "../data/publication-contracts";
import { releaseEpubChapterSequence, renderG2Content } from "../data/g2-content-renderer";
import { releaseEpubCaptureIndex } from "../anchor";
import { applyEpubPresentation } from "../epub-presentation";
import { uiText } from "../i18n";
import { readReaderPreferences } from "../reader-settings";
import { appendChapterHtml, chapterBlocks } from "./chapter-content";
import { defaults, fontStacks } from "./preferences";

// A measured viewport can have spare space below already fitted columns.
// Reuse that column height only on return to the same paged viewport.
type PageFrame = Readonly<{ width: number; height: number; columnHeight: number }>;

type Spread = readonly [number, number];
type PageContent = string | readonly PublicationContentSection[];

interface MountedChapter {
  container: HTMLElement;
  clip: HTMLElement;
  flow: HTMLElement;
  content: HTMLElement | null;
  endMarker: HTMLElement;
  source: PageContent;
  structured: boolean;
  blocks: Element[];
  paginated?: boolean;
}

const EPSILON = 0.5;
const SCROLL_BLOCK_EPSILON = 0.05;
const SCROLL_DEBOUNCE_MS = 140;
const LONG_DESKTOP_SPREADS = 1024;
const PAGE_ATTRIBUTE = "attr(data-obe-page type(<number>), 0)";
const MOBILE_STRIP_HOST = ".obe-v3-reader-modal, body.is-mobile";
const MOBILE_UNPAGINATED_WIDTH = "calc(100% + 8192px)";

/** Block defaults apply once. Only the forced chapter boundary changes
 * between scrolling and pages. Preserve explicit breaks in HTML chapters. */
function configurePageBreaks(chapter: MountedChapter, paginated: boolean): void {
  if (chapter.paginated === paginated) return;
  const { flow } = chapter;
  const css = flow.ownerDocument.defaultView?.CSS;
  const setBreak = (selector: string, edge: "before" | "after" | "inside", value: string) => {
    const standard = "break-" + edge;
    const legacy = css?.supports?.(standard, value) === false;
    const property = legacy ? "-webkit-column-" + standard : standard;
    const supported = legacy ? (edge === "before" ? "always" : "avoid") : value;
    for (const block of Array.from(flow.querySelectorAll<HTMLElement>(selector))) {
      if (!chapter.structured && block.style.getPropertyValue(property)) continue;
      block.style.setProperty(property, edge === "before" && !paginated ? "" : supported);
    }
  };
  if (chapter.paginated === undefined) {
    setBreak("blockquote,pre,ul,ol,figure,table", "inside", "avoid");
    if (chapter.structured) {
      setBreak(".obe-epub-figure", "inside", "avoid-column");
      setBreak(".obe-epub-chapter-lead", "after", "avoid-column");
    }
  }
  if (chapter.structured && (paginated || chapter.paginated)) {
    setBreak(':scope > section.obe-epub-section[data-obe-epub-primary="true"]:not(:first-of-type)', "before", "column");
  }
  chapter.paginated = paginated;
}

function clipSize({ clip, container }: MountedChapter) {
  return {
    width: Math.max(1, clip.clientWidth || container.clientWidth || container.offsetWidth),
    height: Math.max(1, clip.clientHeight || container.clientHeight || container.offsetHeight),
  };
}

function resolveFontStack(family: string | undefined): string {
  if (family === "lora" || family === "inter" || family === "georgia") return fontStacks[family];
  if (family === "sans-serif") return fontStacks.inter;
  return fontStacks.georgia;
}

function yieldFrame(doc: Document): Promise<void> {
  const owner = doc.defaultView;
  const win = typeof owner?.requestAnimationFrame === "function" ? owner : window;
  return typeof win.requestAnimationFrame === "function"
    ? new Promise(resolve => win.requestAnimationFrame(() => resolve()))
    : Promise.resolve();
}

// A popout may close during a yield. Keep the continuation alive so the next
// ownership check can retire the detached render and unblock the build queue.
function yieldMacrotask(): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, 0));
}

function renderPresentationIcon(element: HTMLElement, name: string): void {
  try {
    setIcon(element, name);
  } catch {
    // Decorative fallback is handled cleanly by applyEpubPresentation.
  }
}

export class Paginator implements ReaderLayoutEngine {
  spread = 0;
  total = 1;
  sw = 0;
  scrollMode = false;
  cols: 1 | 2 = 1;
  widthMatchesAuto = false;
  builtWidth = 0;
  builtHeight = 0;
  _epubPages = false;
  _mobileEpubStrip = false;
  onSpreadChange: ReaderLayoutEngine["onSpreadChange"] = null;
  onScrollActivity: ((clip: HTMLElement, event: Event | null) => void) | null = null;

  private chapter: MountedChapter | null = null;
  private clipOverride: HTMLElement | null = null;
  private flowOverride: HTMLElement | null = null;
  private cachedBlocksFlow: HTMLElement | null = null;
  private cachedBlocks: Element[] | null = null;
  private blockObserver: MutationObserver | null = null;
  private generation = 0;
  private animatePages = true;
  private verticalAlign: "top" | "center" | "bottom" = "top";
  private columnPitch = 0;
  private readonly shortPages = new ShortPageCache();
  private scrollTimer: number | undefined;
  private scrollTimerWindow: Window | undefined;
  private lastScrollTop = 0;
  private activeClipForScroll: HTMLElement | null = null;

  get clip(): HTMLElement | null { return this.clipOverride ?? this.chapter?.clip ?? null; }
  set clip(value: HTMLElement | null) { this.clipOverride = value; }
  get flow(): HTMLElement | null { return this.flowOverride ?? this.chapter?.flow ?? null; }
  set flow(value: HTMLElement | null) {
    if (this.flowOverride === value) return;
    this.flowOverride = value;
    this.invalidateBlockCache();
  }
  get totalSpreads(): number { return this.total; }
  get currentSpread(): number { return this.spread; }
  get hasPendingScroll(): boolean { return this.scrollTimer !== undefined; }

  get currentPct(): number {
    // Progress interpolates between the first and last reachable spread.
    const last = this.totalSpreads - 1;
    return last > 0 ? this.currentSpread / last : 0;
  }

  async build(
    container: HTMLElement,
    content: PageContent,
    settings: ReaderLayoutSettings,
    savedSpread: number,
    isCurrent?: (() => boolean) | null,
    pageFrame?: PageFrame,
  ): Promise<Spread | null> {
    const generation = ++this.generation;
    const current = (): boolean => generation === this.generation && (isCurrent?.() ?? true);
    if (!current()) return null;

    const structured = Array.isArray(content);
    const reuse = this.chapter !== null
      && this.chapter.container === container
      && this.chapter.clip.parentElement === container
      && this.chapter.structured === structured
      && this.chapter.source === content;

    const doc = container.ownerDocument;
    const chapter = reuse && this.chapter ? this.chapter : this.createChapter(doc, container, content, structured);

    if (!current()) return null;

    if (!reuse && structured) {
      // The new flow stays detached until publication. Render into it once.
      const completed = await renderG2Content(
        chapter.flow,
        content as readonly PublicationContentSection[],
        async () => {
          await yieldMacrotask();
          return current();
        },
      );
      if (!completed || !current()) return null;
      chapter.flow.append(chapter.endMarker);
    }

    configurePageBreaks(chapter, settings.readMode !== "scroll");
    let initialSize: ReturnType<typeof clipSize> | undefined;
    let measureMountedMobile = false;
    if (!reuse) {
      await yieldFrame(doc);
      if (!current()) return null;
      this.detachChapter();
      this.clipOverride = null;
      this.flowOverride = null;
      // Bind the new paged viewport before attaching the book. Reading
      // scrollTop with an unstyled flow would lay out the entire publication.
      const pagedBook = structured && settings.readMode !== "scroll";
      if (!pagedBook) chapter.clip.append(chapter.flow);
      container.append(chapter.clip);
      this.chapter = chapter;
      this.bindScroll(chapter.clip);
      if (pagedBook) {
        // Keep the first mobile measurement with the text attached to
        // preserve Chromium's layout reuse on the first highlight.
        measureMountedMobile = Boolean(container.closest(MOBILE_STRIP_HOST));
        if (!measureMountedMobile) initialSize = clipSize(chapter);
        chapter.clip.append(chapter.flow);
      }
    }

    if (structured) {
      applyEpubPresentation(
        chapter.flow,
        readReaderPreferences(settings as Record<string, unknown>),
        (key: string) => uiText(key),
        renderPresentationIcon,
      );
    }

    if (measureMountedMobile) {
      // The clip is already sized by the host. A wider provisional text
      // column reduces wrapping during the synchronous size read. Restore
      // the original style before pagination and recheck the fitted viewport.
      const { style } = chapter.flow;
      const width = style.width;
      style.width = MOBILE_UNPAGINATED_WIDTH;
      try {
        initialSize = clipSize(chapter);
      } finally {
        style.width = width;
      }
    }
    this.invalidateCaches();
    const settled = await this.measureAndLayout(chapter, settings, current, pageFrame, initialSize);
    if (!settled || !current()) return null;

    this.spread = this.clamp(savedSpread);
    if (this._epubPages) this.applyEpubSpread(false, true);
    else this.applyTransform(false);
    return this.position();
  }

  _blocks(): Element[] {
    if (this.chapter && !this.chapter.structured && !this.flowOverride) {
      return this.chapter.blocks;
    }
    const flow = this.flow;
    if (!flow) return [];
    const Observer = flow.ownerDocument?.defaultView?.MutationObserver;
    if (!Observer) return this.collectStructuredBlocks(flow);
    if (this.cachedBlocksFlow === flow && this.cachedBlocks !== null && (this.blockObserver?.takeRecords().length ?? 0) === 0) {
      return this.cachedBlocks;
    }
    this.invalidateBlockCache();
    this.blockObserver = new Observer(() => { this.cachedBlocks = null; });
    this.blockObserver.observe(flow, { childList: true, subtree: true });
    this.cachedBlocksFlow = flow;
    this.cachedBlocks = this.collectStructuredBlocks(flow);
    return this.cachedBlocks;
  }

  _spreadOffset(): number {
    if (this.scrollMode) return this.chapter?.clip.scrollTop ?? 0;
    return this.spread * this.sw;
  }

  applyTransform(animate = false): void {
    if (this._epubPages) {
      this.applyEpubSpread(animate, false);
      return;
    }
    const { clip, flow } = this;
    if (!clip || !flow) return;
    const mobileJump = !animate && Boolean(clip.closest(".obe-v3-reader-modal"));
    if (this.scrollMode) {
      const viewHeight = clip.clientHeight || this.builtHeight || 1;
      const requestedTop = this.spread * viewHeight;
      if (typeof clip.scrollTo === "function") {
        if (mobileJump) {
          const hadInstant = clip.classList.contains("obe-reader-instant-position");
          clip.classList.add("obe-reader-instant-position");
          try {
            clip.scrollTo({ top: requestedTop, behavior: "auto" });
            clip.getBoundingClientRect();
          } finally {
            if (!hadInstant) clip.classList.remove("obe-reader-instant-position");
          }
        } else {
          clip.scrollTo({ top: requestedTop, behavior: animate ? "smooth" : "auto" });
        }
      } else {
        clip.scrollTop = requestedTop;
      }
      this.lastScrollTop = clip.scrollTop;
      return;
    }

    clip.scrollTop = 0;
    clip.scrollLeft = 0;
    flow.scrollTop = 0;
    flow.scrollLeft = 0;
    flow.style.top = `${this.verticalSpreadOffset()}px`;
    const transform = `translate3d(${-Math.round(this._spreadOffset())}px, 0, 0)`;
    if (!animate) {
      flow.classList.remove("obe-flow-anim");
      flow.getBoundingClientRect();
      flow.style.transform = transform;
      if (this.animatePages) {
        if (mobileJump) flow.getBoundingClientRect();
        const win = flow.ownerDocument.defaultView;
        win?.requestAnimationFrame?.(() => {
          if (this.flow === flow && this.clip === clip && flow.isConnected) {
            flow.classList.toggle("obe-flow-anim", this.animatePages);
          }
        });
      }
    } else {
      flow.classList.toggle("obe-flow-anim", this.animatePages);
      flow.style.transform = transform;
    }
  }

  goTo(target: number, animate = false): Spread {
    this.spread = this.clamp(target);
    this.applyTransform(animate);
    this.onSpreadChange?.(this.spread, this.total, true);
    return this.position();
  }

  jumpTo(target: number): Spread {
    return this.goTo(target, false);
  }

  private firstTextRect(range: Range): DOMRect | null {
    const flow = this.flow;
    if (!flow || range.collapsed || range.startContainer.nodeType !== 3 || range.endContainer.nodeType !== 3
      || !flow.contains(range.startContainer) || !flow.contains(range.endContainer)) return null;
    const doc = flow.ownerDocument;
    const walker = doc.createTreeWalker(range.commonAncestorContainer, 4);
    const fragment = doc.createRange();
    walker.currentNode = range.startContainer;
    // Measure text leaves individually. An inline element's box can precede
    // the glyph rectangles in getClientRects() for a range across elements.
    for (let node: Node | null = range.startContainer; node; node = walker.nextNode()) {
      const end = node === range.endContainer;
      fragment.setStart(node, node === range.startContainer ? range.startOffset : 0);
      fragment.setEnd(node, end ? range.endOffset : (node as Text).length);
      const rect = Array.from(fragment.getClientRects?.() ?? []).find(box => box.width > 0 && box.height > 0);
      if (rect || end) return rect ?? null;
    }
    return null;
  }

  positionForTextRange(range: Range): { spread: number; scrollTop: number | null } | null {
    const flow = this.flow;
    const clip = this.clip;
    const rect = this.firstTextRect(range);
    if (!flow || !clip || !rect || !clip.contains(flow) || this.total < 1) return null;
    if (this.scrollMode) {
      const height = clip.clientHeight;
      const max = clip.scrollHeight - height;
      const top = rect.top - clip.getBoundingClientRect().top + clip.scrollTop;
      if (height <= 0 || max < 0 || !Number.isFinite(top)) return null;
      const scrollTop = Math.max(0, Math.min(top, max));
      const spread = max > 0 && scrollTop >= max - EPSILON ? this.total - 1 : Math.round(scrollTop / height);
      return { spread: this.clamp(spread), scrollTop };
    }
    const width = (this.columnPitch || this.sw / this.cols) * this.cols;
    const left = rect.left - flow.getBoundingClientRect().left + (this._mobileEpubStrip ? flow.scrollLeft : 0);
    if (!(width > 0) || !Number.isFinite(left) || left < -1) return null;
    const spread = Math.floor(Math.max(0, left) / width);
    return spread < this.total ? { spread, scrollTop: null } : null;
  }

  jumpToTextRange(range: Range): Spread | null {
    const clip = this.clip;
    const target = this.positionForTextRange(range);
    if (!clip || !target) return null;
    const previous = this.spread;
    const previousTop = clip.scrollTop;
    this.spread = target.spread;
    if (target.scrollTop === null) this.applyTransform(false);
    else this.scrollToInstant(clip, target.scrollTop);

    const rect = this.firstTextRect(range);
    const viewport = clip.getBoundingClientRect();
    // Font metrics can extend a paged heading's text rectangle beyond its
    // line box at a page edge. Require most of the actual text fragment to
    // be visible there, while retaining the strict alignment for scroll jumps.
    const allowance = rect && target.scrollTop === null ? Math.max(1, Math.min(6, rect.height * 0.2)) : 1;
    const verticalMatch = rect && rect.top >= viewport.top - allowance && rect.bottom <= viewport.bottom + allowance
      && rect.top < viewport.bottom && rect.bottom > viewport.top;
    if (!rect || !verticalMatch || !(viewport.width > 0 && viewport.height > 0)
      || rect.left < viewport.left - 1 || rect.left >= viewport.right || rect.right <= viewport.left) {
      this.spread = previous;
      if (target.scrollTop === null) this.applyTransform(false);
      else this.scrollToInstant(clip, previousTop);
      return null;
    }
    if (target.scrollTop !== null) this.lastScrollTop = clip.scrollTop;
    this.onSpreadChange?.(this.spread, this.total, true);
    return this.position();
  }

  /** Scroll directly to a block element in scroll mode so targets inside tall chapters land inside the viewport. */
  scrollToBlock(blockIndex: number): Spread {
    if (!this.scrollMode) return this.jumpTo(this.spreadForBlock(blockIndex));
    const clip = this.clip;
    const flow = this.flow;
    const block = this.blockEl(blockIndex);
    if (!clip || !flow || !block) return this.jumpTo(this.spreadForBlock(blockIndex));

    const clipRect = clip.getBoundingClientRect();
    const rawRects = typeof block.getClientRects === "function" ? Array.from(block.getClientRects()) : [];
    const visibleRect = rawRects.find((rect) => rect.width > EPSILON && rect.height > EPSILON) ?? block.getBoundingClientRect();
    if (!(visibleRect.height > EPSILON || visibleRect.width > EPSILON)) return this.jumpTo(this.spreadForBlock(blockIndex));

    const viewHeight = clip.clientHeight || this.builtHeight || 1;
    const maxTop = Math.max(0, clip.scrollHeight - viewHeight);
    const requestedTop = Math.max(0, Math.min(visibleRect.top - clipRect.top + clip.scrollTop, maxTop));
    this.scrollToInstant(clip, requestedTop);
    const top = clip.scrollTop;
    this.lastScrollTop = top;
    const targetSpread = maxTop > 0 && top >= maxTop - EPSILON
      ? this.total - 1
      : Math.floor((top + SCROLL_BLOCK_EPSILON) / viewHeight);
    this.spread = this.clamp(targetSpread);
    this.onSpreadChange?.(this.spread, this.total, true);
    return this.position();
  }

  private scrollToInstant(clip: HTMLElement, top: number): void {
    if (typeof clip.scrollTo !== "function") {
      clip.scrollTop = top;
      return;
    }
    const mobile = Boolean(clip.closest(".obe-v3-reader-modal"));
    const hadInstant = clip.classList.contains("obe-reader-instant-position");
    if (mobile && !hadInstant) clip.classList.add("obe-reader-instant-position");
    try {
      clip.scrollTo({ top, behavior: "instant" });
      if (mobile) clip.getBoundingClientRect();
    } finally {
      if (mobile && !hadInstant) clip.classList.remove("obe-reader-instant-position");
    }
  }

  next(): Spread {
    return this.spread < this.total - 1 ? this.goTo(this.spread + 1, true) : this.position();
  }

  prev(): Spread {
    return this.spread > 0 ? this.goTo(this.spread - 1, true) : this.position();
  }

  blockEl(blockIndex: number): Element | null {
    const blocks = this._blocks();
    return blocks[blockIndex] ?? null;
  }

  spreadForBlock(blockIndex: number, blockSnapshot?: readonly Element[]): number {
    const blocks = blockSnapshot ?? this._blocks();
    const block = blocks[blockIndex];
    if (!block || !this.flow || !this.clip) return 0;
    const origin = this.flow.getBoundingClientRect();
    const extent = this.blockExtents(block, origin, this.stripOffset(this.flow));
    if (!extent) return 0;
    if (this.scrollMode) {
      const stride = this.clip.clientHeight || this.builtHeight || 1;
      return this.clamp(Math.floor((extent[0] + SCROLL_BLOCK_EPSILON) / stride));
    }
    const cols = Math.max(1, this.cols);
    const pitch = this.columnPitch || (this.sw > 0 ? this.sw / cols : 1);
    const columnIndex = Math.max(0, Math.round(extent[0] / pitch));
    return this.clamp(Math.floor(columnIndex / cols));
  }

  private firstBlockInWindow(flow: HTMLElement, start: number, _end: number, blockSnapshot?: readonly Element[]): number {
    const blocks = blockSnapshot ?? this._blocks();
    if (blocks.length === 0) return 0;
    const origin = flow.getBoundingClientRect();
    // A long paragraph may span this edge, and host CSS can move an earlier
    // sibling past a later one. Keep document order and measure each block once.
    const stripScroll = this.stripOffset(flow);
    const prototype = start > 0 && blocks.length >= 64 && flow.isConnected
      ? flow.ownerDocument.defaultView?.Element.prototype : undefined;
    let prior = 0;
    let skipped = -1;
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      // A browser-computed union bounds every nonempty fragment. A union
      // wholly before the start cannot contain the first visible fragment.
      if (prototype && block.getBoundingClientRect === prototype.getBoundingClientRect
        && block.getClientRects === prototype.getClientRects) {
        const bounds = block.getBoundingClientRect();
        const end = this.scrollMode ? bounds.bottom - origin.top : bounds.right - origin.left + stripScroll;
        if (end <= start + EPSILON) {
          skipped = index;
          continue;
        }
      }
      const extent = this.blockExtents(block, origin, stripScroll);
      if (!extent) continue;
      if (extent[1] > start + EPSILON) return index;
      if (extent[0] < start) prior = index;
    }
    // Only the empty-tail fallback needs actual fragment validity for blocks
    // whose rightmost (or bottommost) possible position was already excluded.
    for (let index = skipped; index > prior; index--) {
      const extent = this.blockExtents(blocks[index], origin, stripScroll);
      if (extent && extent[0] < start) return index;
    }
    return prior;
  }

  _blockIndexAtScroll(blockSnapshot?: readonly Element[]): number {
    const flow = this.flow;
    const clip = this.clip;
    if (!flow || !clip) return 0;
    const start = clip.scrollTop;
    const end = start + (clip.clientHeight || this.builtHeight || 0);
    return this.firstBlockInWindow(flow, start, end, blockSnapshot);
  }

  currentBlockIndex(blockSnapshot?: readonly Element[]): number {
    if (this.scrollMode) return this._blockIndexAtScroll(blockSnapshot);
    const flow = this.flow;
    if (!flow) return 0;
    const start = this._spreadOffset();
    return this.firstBlockInWindow(flow, start, start + this.sw, blockSnapshot);
  }

  releaseChapter(): void {
    ++this.generation;
    this.detachChapter();
    this.invalidateCaches();
    this.spread = 0;
    this.total = 1;
    this._epubPages = false;
    this._mobileEpubStrip = false;
  }

  dispose(): void {
    this.releaseChapter();
    this.onSpreadChange = null;
    this.onScrollActivity = null;
  }

  private createChapter(doc: Document, container: HTMLElement, source: PageContent, structured: boolean): MountedChapter {
    const clip = createEl(doc, "div");
    clip.className = "obe-clip";
    const flow = createEl(doc, "div");
    flow.className = "obe-flow";
    const endMarker = createEl(doc, "div");
    endMarker.className = "obe-end";
    endMarker.setAttribute("aria-hidden", "true");

    let content: HTMLElement | null = null;
    let blocks: Element[] = [];
    if (!structured) {
      content = createEl(doc, "article");
      content.className = "obe-chapter";
      appendChapterHtml(content, source as string);
      blocks = chapterBlocks(content);
      blocks.forEach((block, index) => block.setAttribute("data-block-index", String(index)));
      flow.append(content, endMarker);
    }

    return { container, clip, flow, content, endMarker, source, structured, blocks };
  }

  private collectStructuredBlocks(flow: HTMLElement): Element[] {
    const prose = Array.from(flow.querySelectorAll("p,h1,h2,h3,h4"));
    if (prose.length > 0) return prose;
    return Array.from(flow.querySelectorAll("section[data-section-index]"));
  }

  private async measureAndLayout(
    chapter: MountedChapter,
    settings: ReaderLayoutSettings,
    current: () => boolean,
    pageFrame?: PageFrame,
    initialSize?: ReturnType<typeof clipSize>,
  ): Promise<boolean> {
    const { container, clip, flow, content, endMarker, structured } = chapter;
    const scroll = settings.readMode === "scroll";
    clip.classList.toggle("obe-clip-scroll", scroll);

    const { width, height: viewportHeight } = initialSize ?? clipSize(chapter);
    const height = !scroll && structured && pageFrame?.width === width && pageFrame.height === viewportHeight
      && pageFrame.columnHeight > 0 && pageFrame.columnHeight < viewportHeight ? pageFrame.columnHeight : viewportHeight;
    const narrow = width <= 700;
    const cols: 1 | 2 = !scroll && settings.columns === "2" && !narrow ? 2 : 1;
    const gap = cols === 2 ? 48 : 0;
    const slot = width / cols;
    const columnWidth = slot - gap;
    const side = cols === 2 ? 48 : width <= 600 ? 26 : width <= 820 ? 42 : 60;
    const maxCh = Number(settings.maxLineCh) || 0;
    const fontSize = Number(settings.fontSize) || defaults.fontSize;
    const pad = lineGutter(columnWidth, side, maxCh, fontSize);
    this.widthMatchesAuto = maxCh > 0 && pad === side;

    const epubPages = !scroll && structured;
    const mobileStrip = epubPages && Boolean(container.closest(MOBILE_STRIP_HOST));
    this._epubPages = epubPages;
    this._mobileEpubStrip = mobileStrip;
    this.scrollMode = scroll;
    this.animatePages = settings.pageTurnAnimation !== false;
    this.verticalAlign = settings.vAlign ?? defaults.vAlign;
    this.cols = cols;
    this.builtWidth = width;
    this.builtHeight = height;

    const font = settings.fontFamily ?? defaults.fontFamily;
    const lineHeight = String(settings.lineHeight ?? defaults.lineHeight);
    const gutter = epubPages && width <= 600 ? Math.min(pad, Math.max(0, (columnWidth - 1) / 2)) : 0;
    // Separated columns make Chromium build a fragmented hit-test region for
    // the whole animated book. Keep the same inset inside each desktop section.
    const desktopPages = epubPages && !mobileStrip;
    const inset = gap / 2 + gutter;
    const columnGap = mobileStrip ? 2 * inset : 0;

    const vertical = container.closest(".obe-view") ? 0 : Math.min(20, Math.floor(height / 4));
    const textHeight = Math.max(1, height - 2 * vertical);
    const contentWidth = Math.max(1, columnWidth - pad * 2);

    flow.dir = "ltr";
    if (structured) {
      const flowW = mobileStrip ? 4000 * slot - columnGap : width;
      flow.classList.remove("obe-flow-anim", "obe-flow-long");
      // Prime the spread before layout. Switching transforms after measuring
      // the book makes Chromium revisit all fragments on open or first turn.
      const indexed = desktopPages && this.animatePages && typeof CSSPropertyRule === "function";
      // Chromium revisits every fragment after changing a flow's style attribute.
      // Keep the declaration stable when typed attributes are supported.
      const byAttribute = indexed && flow.ownerDocument.defaultView?.CSS?.supports?.("opacity", PAGE_ATTRIBUTE);
      if (byAttribute) flow.dataset.obePage = "0";
      else delete flow.dataset.obePage;
      flow.style.setProperty("--obe-page-x", byAttribute ? PAGE_ATTRIBUTE : indexed ? "0" : "");
      Object.assign(flow.style, {
        width: `${flowW}px`,
        height: scroll ? "auto" : `${height}px`,
        minHeight: scroll ? "100%" : "0px",
        boxSizing: "content-box",
        position: "relative",
        left: `${columnGap / 2}px`,
        top: "0px",
        margin: "0px",
        padding: scroll ? `${vertical}px 0` : "0px",
        columnWidth: scroll ? "auto" : `${slot - columnGap}px`,
        columnCount: desktopPages ? String(cols) : "auto",
        columnGap: scroll ? "normal" : `${columnGap}px`,
        columnFill: scroll ? "balance" : "auto",
        orphans: "1",
        widows: "1",
        overflow: mobileStrip ? "clip" : "visible",
        willChange: desktopPages ? "auto" : "transform",
        transform: scroll ? "none" : indexed ? `translateX(calc(var(--obe-page-x) * -${width}px))` : "translateX(0px)",
        fontFamily: resolveFontStack(font),
        fontSize: `${fontSize}px`,
        lineHeight,
      });
      flow.style.setProperty("--obe-flow-section-pad", `${desktopPages ? inset : 0}px`);
      flow.style.setProperty("--obe-flow-block-pad", `${gutter ? 0 : pad}px`);
    } else if (content) {
      Object.assign(flow.style, {
        width: scroll ? "100%" : `${width}px`,
        height: scroll ? "auto" : `${height}px`,
        boxSizing: "border-box",
        paddingInline: `${gap / 2}px`,
        paddingBlock: `${vertical}px`,
        columnWidth: scroll ? "auto" : `${columnWidth}px`,
        columnCount: scroll ? "auto" : String(cols),
        columnGap: `${gap}px`,
        columnFill: "auto",
        position: "relative",
        left: "0px",
        transform: "none",
        fontSize: `${fontSize}px`,
        lineHeight,
        fontFamily: resolveFontStack(font),
      });
      content.dir = "auto";
      Object.assign(content.style, {
        boxSizing: "border-box",
        margin: "0 auto",
        paddingInline: `${Math.min(pad - gap / 2, Math.max(0, (columnWidth - 1) / 2))}px`,
        maxWidth: maxCh > 0 ? `calc(${maxCh}ch + ${2 * Math.max(0, pad - gap / 2)}px)` : "none",
        position: "relative",
        top: "0px",
        display: "flow-root",
        textAlign: settings.textAlign ?? defaults.textAlign,
      });
    }

    flow.style.setProperty("--obe-epub-content-width", `${contentWidth}px`);
    flow.style.setProperty("--obe-epub-page-height", `${Math.max(1, textHeight - (structured ? 16 : 0))}px`);
    flow.style.setProperty("--obe-epub-image-height-budget", `${textHeight}px`);
    flow.style.setProperty("--obe-epub-text-align", settings.textAlign ?? defaults.textAlign);

    if (structured) {
      await yieldFrame(clip.ownerDocument);
      if (!current() || chapter.clip.parentElement !== container) return false;
      await yieldFrame(clip.ownerDocument);
      if (!current() || chapter.clip.parentElement !== container) return false;
      if (initialSize) {
        // Host CSS and late insets can change even a paged clip. Settle once
        // more using the mounted dimensions in that case, without guessing.
        const mounted = clipSize(chapter);
        if (mounted.width !== width || mounted.height !== viewportHeight) {
          return this.measureAndLayout(chapter, settings, current, pageFrame);
        }
      }
    }

    if (scroll) {
      this.sw = height;
      this.cols = 1;
      this.columnPitch = height;
      const viewHeight = clip.clientHeight || height;
      this.total = Math.max(1, Math.ceil((clip.scrollHeight - EPSILON) / viewHeight));
      flow.classList.toggle("obe-flow-anim", this.animatePages);
      return true;
    }

    if (epubPages) {
      const measureOccupied = (): number => {
        const flowRect = flow.getBoundingClientRect();
        const endRect = endMarker.getBoundingClientRect();
        if (endRect.height === 0 && endRect.left === 0 && flowRect.width === 0) {
          return countUnmeasuredPages(flow, endMarker, slot);
        }
        const offset = endRect.left - flowRect.left + (mobileStrip ? flow.scrollLeft : 0);
        return Math.max(1, Math.round(offset / slot) + 1);
      };
      let occupied = measureOccupied();
      if (mobileStrip) {
        const fit = (): void => { flow.style.width = `${occupied * slot - columnGap}px`; };
        fit();
        const confirmed = measureOccupied();
        if (confirmed > occupied) {
          occupied = confirmed;
          fit();
        }
      }
      this.sw = width;
      this.cols = cols;
      this.columnPitch = slot;
      this.total = Math.max(1, Math.ceil(occupied / cols));
      return true;
    }

    const totalCols = Math.max(1, Math.ceil((flow.scrollWidth - EPSILON) / slot));
    this.sw = slot * cols;
    this.cols = cols;
    this.columnPitch = slot;
    this.total = Math.max(1, Math.ceil(totalCols / cols));
    if (content && this.total === 1 && this.verticalAlign !== "top") {
      const used = content.getBoundingClientRect().height;
      if (used > 0 && used / textHeight < 0.35) {
        content.style.top = `${(textHeight - used) * (this.verticalAlign === "bottom" ? 1 : 0.5)}px`;
      }
    }
    return true;
  }

  private applyEpubSpread(animate: boolean, building: boolean): void {
    const clip = this.clip;
    const flow = this.flow;
    if (!clip || !flow) return;
    if (clip.scrollLeft) clip.scrollLeft = 0;
    if (clip.scrollTop) clip.scrollTop = 0;
    if (this._mobileEpubStrip) {
      if (flow.scrollLeft) flow.scrollLeft = 0;
      if (flow.scrollTop) flow.scrollTop = 0;
    }
    const top = `${this.verticalSpreadOffset()}px`;
    const x = -Math.round(this._spreadOffset());
    const indexed = flow.style.getPropertyValue("--obe-page-x");
    const turning = animate && this.animatePages;
    if (flow.style.top !== top) flow.style.top = top;
    if (turning && !flow.classList.contains("obe-flow-anim")) {
      this.enablePageAnimation(flow, indexed);
      flow.getBoundingClientRect();
    } else if (!turning && flow.classList.contains("obe-flow-anim")) {
      flow.classList.remove("obe-flow-anim");
    }
    if (indexed && flow.hasAttribute("data-obe-page")) flow.dataset.obePage = String(this.spread);
    else if (indexed) flow.style.setProperty("--obe-page-x", String(this.spread));
    else flow.style.transform = this._mobileEpubStrip ? `translate3d(${x}px, 0, 0)` : `translateX(${x}px)`;
    if (!building && !turning && this.animatePages) {
      // Commit a jump with the transition disabled before re-arming it.
      flow.getBoundingClientRect();
      this.enablePageAnimation(flow, indexed);
    }
  }

  private enablePageAnimation(flow: HTMLElement, indexed: string): void {
    // Mark long books only when arming transitions. A separate class change
    // between measurement and position restoration repaints every column.
    if (indexed && this.total >= LONG_DESKTOP_SPREADS) flow.classList.add("obe-flow-long", "obe-flow-anim");
    else flow.classList.add("obe-flow-anim");
  }

  private verticalSpreadOffset(): number {
    const mode = this.verticalAlign;
    const flow = this.flow;
    if (mode === "top" || !flow || !this.chapter?.structured) return 0;
    return this.shortPages.readSpread(this.spread, flow, () => this._blocks(), this.sw, mode);
  }

  private readonly onScroll = (event: Event): void => {
    const clip = this.clip;
    if (!this.scrollMode || !clip) return;
    this.scrollTimerWindow?.clearTimeout(this.scrollTimer);
    const win: Window = clip.ownerDocument.defaultView ?? window;
    this.scrollTimerWindow = win;
    this.scrollTimer = win.setTimeout(() => {
      this.scrollTimer = undefined;
      this.scrollTimerWindow = undefined;
      if (!this.scrollMode || this.clip !== clip) return;
      const viewHeight = clip.clientHeight || this.builtHeight || 1;
      const top = clip.scrollTop;
      const max = clip.scrollHeight - viewHeight;
      const target = max > 0 && top >= max - EPSILON
        ? this.total - 1
        : Math.round(top / viewHeight);
      const spread = this.clamp(target);
      const changed = spread !== this.spread;
      if (!changed && (top === this.lastScrollTop || !this.chapter?.structured)) return;
      this.lastScrollTop = top;
      this.spread = spread;
      this.onSpreadChange?.(spread, this.total, changed);
    }, SCROLL_DEBOUNCE_MS);
    this.onScrollActivity?.(clip, event);
  };

  private readonly onScrollInput = (event: Event): void => {
    const clip = this.activeClipForScroll;
    if (this.scrollMode && clip && clip === this.clip) this.onScrollActivity?.(clip, event);
  };

  private bindScroll(clip: HTMLElement): void {
    if (this.activeClipForScroll === clip) return;
    this.unbindScroll();
    clip.addEventListener("scroll", this.onScroll, { passive: true });
    clip.addEventListener("touchmove", this.onScrollInput, { passive: true });
    clip.addEventListener("wheel", this.onScrollInput, { passive: true });
    this.activeClipForScroll = clip;
    this.lastScrollTop = clip.scrollTop;
  }

  private unbindScroll(): void {
    this.scrollTimerWindow?.clearTimeout(this.scrollTimer);
    this.scrollTimer = undefined;
    this.scrollTimerWindow = undefined;
    if (this.activeClipForScroll) {
      this.activeClipForScroll.removeEventListener("scroll", this.onScroll);
      this.activeClipForScroll.removeEventListener("touchmove", this.onScrollInput);
      this.activeClipForScroll.removeEventListener("wheel", this.onScrollInput);
      this.onScrollActivity?.(this.activeClipForScroll, null);
      this.activeClipForScroll = null;
    }
  }

  private stripOffset(flow: HTMLElement): number {
    return !this.scrollMode && this._mobileEpubStrip ? flow.scrollLeft : 0;
  }

  private blockExtents(block: Element, origin: DOMRect, stripScroll: number): [number, number] | null {
    let start = Infinity;
    let end = -Infinity;
    // Index the native list in place. Materialising each DOMRectList dominates
    // deep lookups in long chapters, especially with fragmented columns.
    const rects = block.getClientRects?.();
    const count = rects?.length ?? 0;
    for (let i = 0; i < (count || 1); i++) {
      const rect = count ? rects[i] : block.getBoundingClientRect();
      if (rect.width <= EPSILON || rect.height <= EPSILON) continue;
      const a = this.scrollMode ? rect.top - origin.top : rect.left - origin.left + stripScroll;
      const b = this.scrollMode ? rect.bottom - origin.top : rect.right - origin.left + stripScroll;
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
    return Number.isFinite(start) ? [start, end] : null;
  }

  private clamp(value: number): number {
    return Number.isNaN(value) ? 0 : Math.max(0, Math.min(this.total - 1, Math.trunc(value)));
  }

  private position(): Spread {
    return [this.spread, this.total];
  }

  private invalidateCaches(): void {
    this.shortPages.clear();
  }

  private invalidateBlockCache(): void {
    this.blockObserver?.disconnect();
    this.blockObserver = null;
    this.cachedBlocksFlow = null;
    this.cachedBlocks = null;
  }

  private detachChapter(): void {
    this.unbindScroll();
    this.invalidateBlockCache();
    this.clipOverride = null;
    this.flowOverride = null;
    if (!this.chapter) return;
    releaseEpubCaptureIndex(this.chapter.flow);
    releaseEpubChapterSequence(this.chapter.flow);
    this.chapter.clip.remove();
    this.chapter = null;
  }
}
