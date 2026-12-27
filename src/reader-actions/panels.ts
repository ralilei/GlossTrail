import { createEl } from "../document-elements";
import { activeTocItemIndex } from "../epub-toc";
import type { FindPanelPort, SearchHit, TocPanelPort } from "../cleanroom-contracts/reader-actions";

const FIND_HIT_LIMIT = 300;
const SNIPPET_CONTEXT = 60;
const HIGHLIGHT_KEY = "obe-found";
const MAX_FOUND_RANGES = 2_000;
const FOUND_MARK_TIMEOUT_MS = 4_000;

export interface ReaderSearchHit extends SearchHit {
  readonly pre: string;
  readonly hit: string;
  readonly post: string;
  readonly block: string;
  readonly textOffset: number;
}

// Lowercasing can expand a character (for example, İ outside Turkish).
// Keep the offset in the original DOM string even when this occurs upstream.
function lowercaseBoundaries(text: string): number[] {
  const boundaries = [0];
  let offset = 0;
  // Case rules for Turkish and Lithuanian can remove or insert a combining
  // mark based on its base letter. Map such clusters together.
  for (const [cluster] of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const length = cluster.toLocaleLowerCase().length;
    for (let index = 1; index < length; index++) boundaries.push(offset);
    offset += cluster.length;
    if (length) boundaries.push(offset);
  }
  return boundaries;
}

export function* textMatchOffsets(text: string, normalizedQuery: string, overlapping = false): Iterable<[number, number]> {
  if (!normalizedQuery) return;
  const folded = text.toLocaleLowerCase();
  let boundaries: number[] | undefined;
  for (let next = 0; next <= folded.length - normalizedQuery.length;) {
    const start = folded.indexOf(normalizedQuery, next);
    if (start < 0) return;
    let end = start + normalizedQuery.length;
    next = overlapping ? start + 1 : end;
    if (folded.length !== text.length) {
      boundaries ??= lowercaseBoundaries(text);
      // Require the original-string offsets to account for the complete fold.
      if (boundaries.length !== folded.length + 1) return;
      while (boundaries[end] === boundaries[end - 1]) end++;
    }
    yield [boundaries?.[start] ?? start, boundaries?.[end] ?? end];
  }
}

export function searchBlocks(blocks: readonly string[], query: string, limit = FIND_HIT_LIMIT): ReaderSearchHit[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : FIND_HIT_LIMIT;
  if (normalizedQuery.length < 2 || safeLimit === 0) return [];
  const hits: ReaderSearchHit[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length && hits.length < safeLimit; blockIndex++) {
    const block = String(blocks[blockIndex] ?? "");
    for (const [matchIndex, matchEnd] of textMatchOffsets(block, normalizedQuery, true)) {
      const start = Math.max(0, matchIndex - SNIPPET_CONTEXT);
      const end = Math.min(block.length, matchEnd + SNIPPET_CONTEXT);
      const preText = block.slice(start, matchIndex);
      const postText = block.slice(matchEnd, end);
      const pre = `${start > 0 ? "…" : ""}${preText}`;
      const post = `${postText}${end < block.length ? "…" : ""}`;
      const matchedText = block.slice(matchIndex, matchEnd);
      hits.push({
        blockIndex,
        matchIndex,
        snippet: `${pre}${matchedText}${post}`,
        pre,
        hit: matchedText,
        post,
        block,
        textOffset: matchIndex,
      });
      if (hits.length >= safeLimit) break;
    }
  }
  return hits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isElement(value: unknown): value is Element {
  return isRecord(value)
    && value.nodeType === 1
    && typeof value.tagName === "string"
    && typeof value.matches === "function";
}

function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function callable(target: unknown, names: readonly string[]): ((...args: unknown[]) => unknown) | null {
  for (const name of names) {
    const candidate = property(target, name);
    if (typeof candidate === "function") return candidate as (...args: unknown[]) => unknown;
  }
  return null;
}

function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return "";
}

function invoke(target: unknown, names: readonly string[], ...args: unknown[]): boolean {
  const handler = callable(target, names);
  if (!handler) return false;
  try {
    handler.apply(target, args);
    return true;
  } catch {
    return true;
  }
}

interface HighlightRecord {
  readonly container: HTMLElement;
  readonly ranges: Range[];
  timer?: ReturnType<typeof setTimeout>;
}

interface RuntimeHighlight {
  set(name: string, value: unknown): void;
  delete(name: string): boolean;
}

interface HighlightConstructor {
  new (...ranges: Range[]): unknown;
}

const marksByWindow = new WeakMap<Window, Map<HTMLElement, HighlightRecord>>();

function runtimeHighlightRegistry(view: Window): RuntimeHighlight | null {
  const css = (view as unknown as { CSS?: { highlights?: RuntimeHighlight } }).CSS;
  return css?.highlights ?? null;
}

function updateHighlightForWindow(view: Window): void {
  const registry = runtimeHighlightRegistry(view);
  const records = marksByWindow.get(view);
  if (!registry || !records) return;
  const ranges = Array.from(records.values()).flatMap((record) => record.ranges).slice(0, MAX_FOUND_RANGES);
  const Constructor = (view as unknown as { Highlight?: HighlightConstructor }).Highlight;
  if (ranges.length === 0) {
    registry.delete(HIGHLIGHT_KEY);
    return;
  }
  if (Constructor) {
    try {
      registry.set(HIGHLIGHT_KEY, new Constructor(...ranges));
    } catch {
      registry.delete(HIGHLIGHT_KEY);
    }
  }
}

function blockElement(container: HTMLElement, blockIndex: number): Element | null {
  if (container.getAttribute("data-block-index") === String(blockIndex)) return container;
  const indexed = container.querySelector(`[data-block-index="${blockIndex}"]`);
  if (indexed) return indexed;
  return container.children.item(blockIndex);
}

export function rangeForTextOffset(element: Element, offset: number, length: number): Range | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) return null;
  const doc = element.ownerDocument;
  const view = doc.defaultView;
  const showText = view?.NodeFilter.SHOW_TEXT ?? 4;
  const walker = doc.createTreeWalker(element, showText);
  const range = doc.createRange();
  let node = walker.nextNode();
  let remaining = offset;
  let startNode: Node | null = null;
  let startOffset = 0;
  while (node) {
    const nodeLength = node.textContent?.length ?? 0;
    if (remaining < nodeLength) {
      startNode = node;
      startOffset = remaining;
      break;
    }
    remaining -= nodeLength;
    node = walker.nextNode();
  }
  if (!startNode) return null;
  let endNode: Node | null = startNode;
  let endOffset = startOffset;
  let remainingLength = length;
  let cursorOffset = startOffset;
  while (endNode) {
    const available = (endNode.textContent?.length ?? 0) - cursorOffset;
    if (remainingLength <= available) {
      endOffset = cursorOffset + remainingLength;
      break;
    }
    remainingLength -= available;
    endNode = walker.nextNode();
    cursorOffset = 0;
  }
  if (!endNode) return null;
  try {
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  } catch {
    return null;
  }
}

export class FindPanelController implements FindPanelPort {
  searchBlocks(blocks: readonly string[], query: string, limit = FIND_HIT_LIMIT): SearchHit[] {
    return searchBlocks(blocks, query, limit);
  }

  markMatch(container: HTMLElement, hit: SearchHit): void {
    const view = container.ownerDocument.defaultView;
    if (!view || !runtimeHighlightRegistry(view)) return;
    const records = marksByWindow.get(view) ?? new Map<HTMLElement, HighlightRecord>();
    marksByWindow.set(view, records);
    let record = records.get(container);
    if (!record) {
      record = { container, ranges: [] };
      records.set(container, record);
    }
    if (record.ranges.length >= MAX_FOUND_RANGES) return;
    const element = blockElement(container, hit.blockIndex);
    if (!element) return;
    const extendedHit = hit as SearchHit & { textOffset?: number; hit?: string };
    const offset = typeof extendedHit.textOffset === "number" ? extendedHit.textOffset : hit.matchIndex;
    const length = typeof extendedHit.hit === "string" ? extendedHit.hit.length : 1;
    const range = rangeForTextOffset(element, offset, length);
    if (!range) return;
    record.ranges.push(range);
    if (record.timer) view.clearTimeout(record.timer);
    record.timer = view.setTimeout(() => {
      records.delete(container);
      updateHighlightForWindow(view);
    }, FOUND_MARK_TIMEOUT_MS);
    updateHighlightForWindow(view);
  }

  clearMarks(container: HTMLElement): void {
    const view = container.ownerDocument.defaultView;
    if (!view) return;
    const records = marksByWindow.get(view);
    const record = records?.get(container);
    if (!records || !record) return;
    if (record.timer) view.clearTimeout(record.timer);
    records.delete(container);
    updateHighlightForWindow(view);
  }

  render(panel: HTMLElement, options: Record<string, unknown>): void {
    buildFindPanel(panel, options, this);
  }
}

function blockTexts(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => typeof item === "string" ? item : textValue(item));
}

function findJump(options: Record<string, unknown>, blockIndex: number, hit?: SearchHit): void {
  const callback = callable(options, ["onJump", "jumpToBlock", "onSelect"]);
  if (callback) {
    callback.call(options, blockIndex, hit);
    return;
  }
  const host = options.host;
  if (invoke(host, ["jumpToBlock", "goToBlock", "navigateToBlock"], blockIndex)) return;
  const pager = property(host, "pager");
  const spreadForBlock = callable(pager, ["spreadForBlock"]);
  const goTo = callable(pager, ["goTo"]);
  if (spreadForBlock && goTo) {
    const spread = spreadForBlock.call(pager, blockIndex);
    if (typeof spread === "number") goTo.call(pager, spread);
  }
}

export function buildFindPanel(panel: HTMLElement, options: Record<string, unknown>, finder = new FindPanelController()): void {
  const doc = panel.ownerDocument;
  const previousInput = panel.querySelector<HTMLInputElement>("input");
  const previousQuery = previousInput?.value ?? "";
  const wasFocused = previousInput !== null && doc.activeElement === previousInput;
  const previousSelection = previousInput
    ? { start: previousInput.selectionStart, end: previousInput.selectionEnd }
    : null;
  panel.replaceChildren();
  panel.classList.add("obe-find-panel");
  const label = createEl(doc, "label");
  label.className = "obe-find-panel__label";
  label.textContent = typeof options.label === "string" ? options.label : "Find in book";
  const input = createEl(doc, "input");
  input.className = "obe-find-panel__input";
  input.type = "search";
  input.autocomplete = "off";
  input.setAttribute("aria-label", label.textContent);
  const initialQuery = typeof options.initialQuery === "string"
    ? options.initialQuery
    : typeof options.query === "string" ? options.query : previousQuery;
  input.value = initialQuery;
  label.append(input);
  const status = createEl(doc, "p");
  status.className = "obe-find-panel__status";
  const results = createEl(doc, "div");
  results.className = "obe-find-panel__results";
  results.setAttribute("role", "list");
  panel.append(label, status, results);

  const blocks = blockTexts(options.blocks ?? options.textBlocks);
  const rawLimit = options.limit;
  const limit = typeof rawLimit === "number" ? rawLimit : FIND_HIT_LIMIT;
  let composing = false;
  const update = (): void => {
    if (composing) return;
    results.replaceChildren();
    const query = input.value.trim();
    if (query.length < 2) {
      status.textContent = typeof options.prompt === "string" ? options.prompt : "Type at least 2 characters to search.";
      return;
    }
    const hits = finder.searchBlocks(blocks, query, limit) as ReaderSearchHit[];
    status.textContent = hits.length === 0
      ? (typeof options.emptyText === "string" ? options.emptyText : "No matches found.")
      : `${hits.length} ${hits.length === 1 ? "match" : "matches"}`;
    for (const hit of hits) {
      const row = createEl(doc, "button");
      row.className = "obe-find-panel__result";
      row.type = "button";
      row.dataset.blockIndex = String(hit.blockIndex);
      row.textContent = hit.snippet;
      row.addEventListener("click", () => findJump(options, hit.blockIndex, hit));
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          findJump(options, hit.blockIndex, hit);
        }
      });
      results.append(row);
    }
  };
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; update(); });
  input.addEventListener("input", update);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !composing) {
      const first = results.querySelector<HTMLButtonElement>("button");
      if (first) {
        event.preventDefault();
        first.click();
      }
    }
  });
  const restoreUiState = options.restoreUiState;
  if (typeof restoreUiState === "function") {
    try {
      const restore = restoreUiState as (this: Record<string, unknown>, state: {
        query: string;
        focused: boolean;
        selectionStart: number | null;
        selectionEnd: number | null;
      }) => unknown;
      const restored = restore.call(options, {
        query: input.value,
        focused: wasFocused,
        selectionStart: previousSelection?.start ?? null,
        selectionEnd: previousSelection?.end ?? null,
      });
      if (typeof restored === "string") input.value = restored;
      else if (isRecord(restored) && typeof restored.query === "string") input.value = restored.query;
    } catch {
      // A host state restoration callback is best-effort; the local query remains usable.
    }
  } else if (isRecord(restoreUiState) && typeof restoreUiState.query === "string") {
    input.value = restoreUiState.query;
  }
  update();
  if (wasFocused) {
    input.focus({ preventScroll: true });
    if (previousSelection && previousSelection.start !== null && previousSelection.end !== null) {
      input.setSelectionRange(previousSelection.start, previousSelection.end);
    }
  }
}

function itemRecord(item: unknown): Record<string, unknown> {
  return isRecord(item) ? item : {};
}

function tocItems(options: Record<string, unknown>): Record<string, unknown>[] {
  const items = options.items ?? options.toc ?? options.headings;
  return Array.isArray(items) ? items.map(itemRecord) : [];
}

function currentBlock(host: unknown): number {
  const callback = callable(host, ["currentBlockIndex"]);
  if (callback) {
    const result = numeric(callback.call(host));
    if (result !== null) return result;
  }
  const pager = property(host, "pager");
  const pagerCurrent = callable(pager, ["currentBlockIndex"]);
  if (pagerCurrent) {
    const result = numeric(pagerCurrent.call(pager));
    if (result !== null) return result;
  }
  return numeric(property(host, "blockIndex")) ?? -1;
}

function currentSpread(host: unknown): number | null {
  const pager = property(host, "pager");
  return numeric(property(pager, "currentSpread")) ?? numeric(property(pager, "spread"));
}

function tocActiveIndex(items: readonly Record<string, unknown>[], options: Record<string, unknown>): number {
  const host = options.host;
  const measure = callable(host, ["measureTargets"]);
  if (measure) {
    try {
      const measured = measure.call(host, items);
      if (typeof measured === "number" && measured >= 0 && measured < items.length) return measured;
      if (isRecord(measured) && typeof measured.activeIndex === "number") return measured.activeIndex;
    } catch {
      // A host-specific measurement can fail before the pager is ready; use block matching below.
    }
  }
  const blockItems: Array<{ block: number }> = [];
  const itemIndices: number[] = [];
  items.forEach((item, index) => {
    const block = numeric(item.block ?? item.blockIndex);
    if (block !== null) {
      blockItems.push({ block });
      itemIndices.push(index);
    }
  });
  if (blockItems.length === 0) return -1;
  const active = activeTocItemIndex(blockItems, currentBlock(host), currentSpread(host));
  return active < 0 ? -1 : itemIndices[active] ?? -1;
}

function tocTargetMissing(item: Record<string, unknown>, host: unknown): boolean {
  if (item.targetMissing === true || item.missing === true) return true;
  if (item.targetStatus === "file-missing" || item.targetStatus === "fragment-missing") return true;
  const block = numeric(item.block ?? item.blockIndex);
  const pager = property(host, "pager");
  const blockEl = callable(pager, ["blockEl"]);
  if (block !== null && blockEl) {
    try { return !blockEl.call(pager, block); } catch { return true; }
  }
  const target = item.target;
  if (isElement(target)) return !target.isConnected;
  const href = typeof item.href === "string" ? item.href : "";
  const hash = href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
  const flow = property(pager, "flow");
  if (hash && isElement(flow)) {
    let decoded = hash;
    try { decoded = decodeURIComponent(hash); } catch { /* Keep the literal fragment. */ }
    return Array.from(flow.querySelectorAll("[id]")).every((element) => element.id !== decoded);
  }
  return false;
}

function activateTocItem(options: Record<string, unknown>, item: Record<string, unknown>, index: number): void {
  const callback = callable(options, ["onSelect", "onNavigate", "onJump"]);
  if (callback) {
    callback.call(options, item, index);
    return;
  }
  const host = options.host;
  if (invoke(host, ["navigateToTocItem", "goToTocItem", "openTocItem"], item, index)) return;
  const block = numeric(item.block ?? item.blockIndex);
  if (block !== null && invoke(host, ["jumpToBlock", "goToBlock", "navigateToBlock"], block)) return;
  const pager = property(host, "pager");
  const spread = numeric(item.spread ?? item.page ?? item.bookPage);
  if (spread !== null && invoke(pager, ["goTo", "jumpTo"], spread)) return;
  if (block !== null) {
    const spreadForBlock = callable(pager, ["spreadForBlock"]);
    const goTo = callable(pager, ["goTo"]);
    if (spreadForBlock && goTo) {
      const targetSpread = spreadForBlock.call(pager, block);
      if (typeof targetSpread === "number") goTo.call(pager, targetSpread);
    }
  }
}

function isPanelHidden(panel: HTMLElement): boolean {
  for (let current: HTMLElement | null = panel; current; current = current.parentElement) {
    if (current.hidden || current.getAttribute("aria-hidden") === "true" || current.hasAttribute("inert")) return true;
    if (current.classList.contains("is-hidden") || current.classList.contains("obe-hidden")) return true;
  }
  return false;
}

export class TocPanelController implements TocPanelPort {
  render(panel: HTMLElement, options: Record<string, unknown>): void {
    panel.replaceChildren();
    panel.classList.add("obe-toc-panel");
    const doc = panel.ownerDocument;
    const heading = createEl(doc, "h2");
    heading.className = "obe-toc-panel__title";
    heading.textContent = typeof options.title === "string" ? options.title : "Contents";
    panel.append(heading);
    const items = tocItems(options);
    if (items.length === 0) {
      const empty = createEl(doc, "p");
      empty.className = "obe-toc-panel__empty";
      empty.textContent = typeof options.emptyText === "string" ? options.emptyText : "No table of contents is available.";
      panel.append(empty);
      return;
    }

    const list = createEl(doc, "div");
    list.className = "obe-toc-panel__items";
    list.setAttribute("role", "list");
    panel.append(list);
    const activeIndex = tocActiveIndex(items, options);
    const renderRows = (): void => {
      if (!panel.isConnected && panel.parentElement === null) return;
      list.replaceChildren();
      items.forEach((item, index) => {
        const row = createEl(doc, "button");
        row.className = "obe-toc-panel__item";
        row.type = "button";
        row.textContent = textValue(item.label ?? item.title ?? item.text);
        const level = numeric(item.level) ?? 0;
        row.style.paddingInlineStart = `${Math.max(0, Math.min(12, level)) * 1.25}em`;
        const missing = tocTargetMissing(item, options.host);
        row.setAttribute("aria-disabled", String(missing));
        if (missing) row.classList.add("obe-toc-panel__item--missing");
        if (index === activeIndex) {
          row.classList.add("obe-toc-panel__item--active");
          row.setAttribute("aria-current", "location");
          row.setAttribute("aria-selected", "true");
        }
        const activate = (): void => {
          if (!missing) activateTocItem(options, item, index);
        };
        row.addEventListener("click", activate);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            activate();
          }
        });
        list.append(row);
      });
    };

    const explicitlyClosed = (): boolean => options.isOpen === false || options.open === false;
    if (explicitlyClosed() || isPanelHidden(panel)) {
      const view = doc.defaultView;
      const Observer = view?.MutationObserver;
      let observer: MutationObserver | null = null;
      const tryRender = (force = false): void => {
        if (force || (!explicitlyClosed() && !isPanelHidden(panel))) {
          observer?.disconnect();
          observer = null;
          panel.removeEventListener("obe-panel-open", onOpen);
          renderRows();
        } else if (!panel.isConnected && panel.parentElement === null) {
          observer?.disconnect();
          observer = null;
          panel.removeEventListener("obe-panel-open", onOpen);
        }
      };
      const onOpen = (): void => tryRender(true);
      if (Observer) {
        observer = new Observer(() => tryRender());
        const attributes = { attributes: true, attributeFilter: ["hidden", "open", "inert", "aria-hidden", "class"] };
        for (let ancestor: HTMLElement | null = panel; ancestor; ancestor = ancestor.parentElement) {
          observer.observe(ancestor, attributes);
        }
        if (panel.parentElement) observer.observe(panel.parentElement, { childList: true });
      }
      panel.addEventListener("obe-panel-open", onOpen);
      view?.requestAnimationFrame(() => tryRender());
    } else {
      renderRows();
    }
  }
}
