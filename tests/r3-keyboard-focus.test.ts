import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createReaderUi, type ReaderUiOptions } from "../src/reader-ui";
import { createEpubImageViewer } from "../src/epub-image-viewer";
import { Paginator } from "../src/reader-layout/paginator";
import { releaseV3ReaderOverlay as release } from "../src/v3-reader-orchestration";

const styles = readFileSync("styles.css", "utf8");

const cleanups: Array<() => void> = [];
beforeEach(() => {
  // JSDOM does not lay out boxes or reject focus under CSS-hidden ancestors.
  // This explicit layout/focus port uses the real computed ancestor CSS: closed
  // panels have no boxes, not an always-rendered synthetic child rectangle.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    if (!this.isConnected || getComputedStyle(this).display === "contents") return [] as unknown as DOMRectList;
    for (let element: HTMLElement | null = this; element; element = element.parentElement) {
      if (getComputedStyle(element).display === "none") return [] as unknown as DOMRectList;
    }
    return [new DOMRect(20, 20, 80, 30)] as unknown as DOMRectList;
  });
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    if (this.getClientRects().length && getComputedStyle(this).visibility !== "hidden") focus.call(this, options);
  });
});
afterEach(() => { for (const dispose of cleanups.splice(0).reverse()) dispose(); document.getSelection()?.removeAllRanges(); document.body.replaceChildren(); vi.restoreAllMocks(); });

function fixture(scrollMode = false, columns = 1) {
  const before = document.createElement("button"), after = document.createElement("button"), root = document.createElement("main");
  const area = document.createElement("div"), clip = document.createElement("div"), flow = document.createElement("div");
  clip.className = "obe-clip"; flow.className = "obe-flow"; clip.append(flow); area.append(clip); root.append(area);
  document.body.append(before, root, after);
  flow.innerHTML = '<a href="#safe"><img alt="QA image" src="data:image/png;base64,AAAA"></a><button>Expand image</button><button data-obe-v3-highlight>BEFORE001</button>';
  const [link, expand, highlight] = Array.from(flow.children) as HTMLElement[];
  const page = document.createElement("span"), percent = document.createElement("span"), title = document.createElement("h2"); root.append(title, page, percent);
  const pager = new Paginator(); Object.assign(pager, { flow, clip, spread: 13, total: 22, sw: 400, cols: columns, scrollMode, _vAlign: "top" });
  Object.assign(flow, { removeClass: (name: string) => flow.classList.remove(name), toggleClass: (name: string, enabled: boolean) => flow.classList.toggle(name, enabled) });
  const positions = new Map<HTMLElement, number>([[link, 13], [expand, 13], [highlight, 14]]);
  let width = 400, paintedSpread: number | null = null;
  // Controlled rectangles and the default-Tab/scroll port below are NOT a layout
  // engine or Native evidence. Execute real Reader, image viewer and Paginator.
  clip.getBoundingClientRect = () => new DOMRect(20, 20, width, 300);
  flow.getBoundingClientRect = () => new DOMRect(20 - (paintedSpread ?? pager.spread) * width - clip.scrollLeft, 20, 8800, 300);
  for (const element of [link, expand, highlight]) element.getClientRects = () => [new DOMRect(
    30 + (positions.get(element)! - (paintedSpread ?? pager.spread)) * width - clip.scrollLeft, 30, width / columns - 30, 30,
  )] as unknown as DOMRectList;
  const options: ReaderUiOptions = { root, area, title, page, percent, actions: [], uiText: key => key, icon: () => {},
    getPosition: () => ({ current: pager.spread, total: pager.total, scrollMode: pager.scrollMode, ready: true }),
    getPaginationOffset: () => pager._spreadOffset(),
    navigate: vi.fn(), onObjectClick: () => false, clearSelection: vi.fn(), onSelectionGesture: vi.fn(), requestClose: vi.fn(), requestPage: vi.fn(),
    isCurrent: () => true, isProgrammaticScroll: () => false };
  const ui = createReaderUi(options); ui.bindClip(clip); cleanups.push(() => ui.dispose());
  const reader: any = { contentEl: root, areaEl: area, _readerUi: ui, plugin: {} };
  const candidates = () => Array.from(document.querySelectorAll<HTMLElement>('button,a[href],input,textarea,select,[tabindex]'))
    .filter(el => el.tabIndex >= 0 && !el.hasAttribute("disabled") && !el.closest('[hidden],[inert],[aria-hidden="true"]')
      && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
  const tab = (reverse = false) => {
    const active = document.activeElement as HTMLElement;
    const key = new KeyboardEvent("keydown", { key: "Tab", shiftKey: reverse, bubbles: true, cancelable: true }); active.dispatchEvent(key);
    if (!key.defaultPrevented) {
      const items = candidates(), index = items.indexOf(active), next = items[index + (reverse ? -1 : 1)];
      next?.focus();
      if (!pager.scrollMode && next && positions.has(next) && positions.get(next) !== pager.spread) clip.scrollLeft = 110;
      if (pager.scrollMode && next === highlight) { clip.scrollTop = 300; pager.spread = 14; }
    }
    return document.activeElement;
  };
  const preview = () => {
    const viewer = createEpubImageViewer({ root, image: link.querySelector("img")!, isCurrent: () => true, uiText: key => key, icon: () => {} });
    cleanups.push(() => viewer.dispose()); expect(viewer.show(expand)).toBe(true); expect(viewer.requestClose()).toBe(true); expect(document.activeElement).toBe(expand);
  };
  const sheet = () => {
    const panel = document.createElement("section"), editor = document.createElement("textarea"); panel.append(editor); root.append(panel);
    const id = ui.claimOverlay(panel, () => false, ui.menuButton)!; reader._readerUiOverlay = { id, root: panel, kind: "note" }; editor.focus();
    return { panel, editor, save: () => { release(reader, "note"); panel.remove(); } };
  };
  return { before, after, root, clip, flow, pager, ui, link, expand, highlight, page, reader, positions, tab, preview, sheet,
    reflow: (nextWidth: number) => { width = nextWidth; pager.sw = width; }, paintAs: (spread: number) => { paintedSpread = spread; } };
}

function searchPanel(f: ReturnType<typeof fixture>) {
  expect(styles).toContain(".obe-panel {");
  const style = document.createElement("style"); style.textContent = styles; f.root.append(style);
  const panel = document.createElement("div"); panel.className = "obe-panel obe-toc-panel obe-find-panel obe-reader-sheet obe-reader-find-sheet obe-panel-open";
  panel.innerHTML = '<div class="obe-reader-sheet-header"><div class="obe-pan-title obe-reader-sheet-title">Search</div></div><div class="obe-reader-sheet-body"><div class="obe-toc-find obe-reader-find-input-row"><input type="text" class="obe-toc-find-input"><button type="button" class="obe-find-clear" aria-label="Clear query"></button></div><div class="obe-find-info" role="status"></div><div class="obe-toc-list"></div></div>';
  // Actual buildDOM keeps panels after area, before the appended shared chrome.
  f.root.insertBefore(panel, f.ui.closeButton.parentElement!);
  const input = panel.querySelector("input")!, clear = panel.querySelector("button")!;
  return { panel, input, clear, close: () => panel.classList.remove("obe-panel-open") };
}

describe("R3 closed resident panel Tab regression (real DOM/CSS, controlled layout/focus port)", () => {
  it("skips CSS-hidden search input/clear after the last visible flow link on forward Tab", () => {
    const f = fixture(), search = searchPanel(f);
    expect(getComputedStyle(search.panel).display).toBe("flex"); search.close();
    expect(search.panel.hasAttribute("hidden")).toBe(false); expect(getComputedStyle(search.panel).display).toBe("none");
    expect(getComputedStyle(search.input).display).not.toBe("none"); expect(search.input.getClientRects()).toHaveLength(0);
    f.preview(); search.input.focus(); expect(document.activeElement).toBe(f.expand); // hidden focus must fail in the port
    for (let i = 0; i < 2; i++) {
      f.expand.focus(); expect(f.tab()).toBe(f.ui.closeButton); expect(f.clip.scrollLeft).toBe(0); expect(f.pager.spread).toBe(13);
    }
  });
  it("skips CSS-hidden resident panel in reverse without letting native Tab reach off-page flow", () => {
    const f = fixture(), search = searchPanel(f); search.close();
    expect(search.clear.getClientRects()).toHaveLength(0); expect(f.highlight.getClientRects()).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      f.ui.closeButton.focus(); expect(f.tab(true)).toBe(f.expand); expect(f.clip.scrollLeft).toBe(0); expect(f.pager.spread).toBe(13);
    }
  });
  it("retains rendered panel controls and off-page flow boxes in sequential order before fragment filtering", () => {
    const f = fixture(), search = searchPanel(f);
    expect(search.input.getClientRects()).toHaveLength(1); expect(f.highlight.getClientRects()).toHaveLength(1);
    f.expand.focus(); expect(f.tab()).toBe(search.input); expect(f.tab()).toBe(search.clear);
    f.ui.closeButton.focus(); expect(f.tab(true)).toBe(search.clear);
    search.close(); f.ui.closeButton.focus(); expect(f.tab(true)).toBe(f.expand); expect(f.clip.scrollLeft).toBe(0);
  });
});

describe("R3 Reader keyboard/focus controlled component regressions", () => {
  it("excludes the next-page highlight on first Tab after actual image preview close, including reverse traversal", () => {
    const f = fixture(); f.preview();
    expect(f.tab()).toBe(f.ui.closeButton); expect(f.clip.scrollLeft).toBe(0); expect(f.pager.spread).toBe(13);
    expect(f.tab(true)).toBe(f.expand); expect(f.tab(true)).toBe(f.link); expect(f.clip.scrollLeft).toBe(0);
  });
  it("also filters entry from outside Reader rather than allowing native focus to scroll to an off-page first link", () => {
    const f = fixture(); f.positions.set(f.link, 12); f.positions.set(f.expand, 12);
    f.root.focus(); expect(f.tab()).toBe(f.ui.closeButton); expect(f.clip.scrollLeft).toBe(0);
    f.ui.closeButton.focus(); expect(f.tab(true)).toBe(f.root);
  });
  it.each([1, 2])("keeps visible links/highlights keyboard-activatable across %i-column reflow and doubled-font-size geometry", columns => {
    const f = fixture(false, columns); f.positions.set(f.highlight, 13); f.reflow(800);
    f.link.focus(); expect(f.tab()).toBe(f.expand); expect(f.tab()).toBe(f.highlight); expect(f.tab(true)).toBe(f.expand);
    f.reflow(240); f.positions.set(f.highlight, 14); // enlarged typography moves the highlight to the next accepted page
    expect(f.tab()).toBe(f.ui.closeButton); expect(f.pager.spread).toBe(13);
    f.link.addEventListener("click", event => { event.preventDefault(); f.pager.jumpTo(14); });
    f.link.focus(); const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }); f.link.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false); f.link.click(); expect(f.pager.spread).toBe(14);
    f.ui.closeButton.focus(); expect(f.tab(true)).toBe(f.highlight); expect(f.clip.scrollLeft).toBe(0);
  });
  it("uses the accepted page while the preceding transform frame is still painted", () => {
    const f = fixture(); f.paintAs(12); f.link.focus();
    expect(f.tab()).toBe(f.expand); expect(f.tab()).toBe(f.ui.closeButton); expect(f.pager.spread).toBe(13);
    f.pager.jumpTo(14); f.ui.closeButton.focus(); expect(f.tab(true)).toBe(f.highlight);
  });
  it("uses link fragments rather than a multi-page bounding union and preserves explicit negative tabindex", () => {
    const f = fixture(); f.link.tabIndex = -1;
    f.highlight.getClientRects = () => [new DOMRect(-200, 30, 50, 30), new DOMRect(500, 30, 50, 30)] as unknown as DOMRectList;
    // Use painted rectangles for this port so the fragment positions are literal.
    f.flow.getBoundingClientRect = () => new DOMRect(20 - 13 * 400, 20, 8800, 300);
    f.expand.focus(); expect(f.tab()).toBe(f.ui.closeButton); expect(f.tab(true)).toBe(f.expand);
    expect(f.link.tabIndex).toBe(-1);
    f.highlight.getClientRects = () => [new DOMRect(410, 30, 40, 30)] as unknown as DOMRectList;
    expect(f.tab()).toBe(f.highlight); expect(f.clip.scrollLeft).toBe(0); // partially visible fragment, preventScroll
  });
  it("resets unexpected native scroll in paged clip/flow but unbinds that protection from a replaced clip", () => {
    const f = fixture(); f.clip.scrollLeft = 110; f.flow.scrollLeft = 30; f.flow.scrollTop = 10;
    f.flow.dispatchEvent(new Event("scroll")); expect(f.clip.scrollLeft).toBe(0); expect(f.flow.scrollLeft).toBe(0); expect(f.flow.scrollTop).toBe(0);
    const replacement = document.createElement("div"); f.root.append(replacement); f.ui.bindClip(replacement);
    f.clip.scrollLeft = 110; f.clip.dispatchEvent(new Event("scroll")); expect(f.clip.scrollLeft).toBe(110);
  });
  it("does not apply page filtering to continuous scrolling (offscreen Tab remains a scroll/navigation positive control)", () => {
    const f = fixture(true); f.expand.focus(); expect(f.tab()).toBe(f.highlight); expect(f.clip.scrollTop).toBe(300); expect(f.pager.spread).toBe(14);
  });
  it("clears native hidden-scroller residue when an explicit link/page jump applies its transform", () => {
    const f = fixture(); f.clip.scrollLeft = 110; f.flow.scrollLeft = 30; f.pager.jumpTo(14);
    expect(f.clip.scrollLeft).toBe(0); expect(f.flow.scrollLeft).toBe(0); expect(f.pager.spread).toBe(14);
    expect(f.flow.style.transform).toBe("translate3d(-5600px, 0, 0)");
  });
  it.each(["pointer", "keyboard"])("ordinary %s save returns the first subsequent Tab to Reader menu once, not host Back", input => {
    const f = fixture(), sheet = f.sheet();
    if (input === "keyboard") sheet.editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    sheet.save(); expect(document.activeElement).toBe(f.ui.menuButton);
    expect(f.ui.menuButton.dataset.readerMenuInput).toBe(input);
    expect(f.tab()).toBe(f.ui.menuButton); expect(f.ui.menuButton.dataset.readerMenuInput).toBe("keyboard");
    expect(f.tab()).toBe(f.after); // one-shot handoff, not a Reader keyboard trap
  });
  it.each(["pointer", "external-focus", "other-key"])("revokes the one-shot keyboard entry after a newer %s interaction", interaction => {
    const f = fixture(), sheet = f.sheet(); sheet.save();
    if (interaction === "pointer") f.ui.menuButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    if (interaction === "external-focus") { f.before.focus(); f.ui.menuButton.focus(); }
    if (interaction === "other-key") f.ui.menuButton.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    expect(f.tab()).toBe(f.after); expect(sheet.panel.isConnected).toBe(false);
  });
  it("keeps split Reader instances independent and releases ShiftTab without consuming a forward-only handoff", () => {
    const a = fixture(), b = fixture(); a.reflow(240); b.reflow(600);
    a.expand.focus(); expect(a.tab()).toBe(a.ui.closeButton); expect(b.pager.spread).toBe(13); expect(b.clip.scrollLeft).toBe(0);
    const sheet = b.sheet(); sheet.save(); expect(b.tab(true)).toBe(b.ui.positionButton);
    expect(b.tab()).toBe(b.ui.menuButton); expect(b.tab()).toBe(b.after);
  });
  it("preserves an external noncollapsed selection even when the closing editor has already blurred to body", () => {
    const f = fixture(), sheet = f.sheet(); sheet.editor.blur();
    const text = document.createTextNode("external disposable selection"); document.body.append(text);
    const range = document.createRange(); range.selectNodeContents(text); document.getSelection()!.addRange(range);
    sheet.save(); expect(document.activeElement).toBe(document.body); expect(document.getSelection()?.toString()).toBe(text.textContent);
  });
  it.each(["command", "successor-editor", "selection"])("late save release never steals %s ownership or revives the old sheet", external => {
    const f = fixture(), sheet = f.sheet();
    const target = document.createElement("textarea"); (external === "successor-editor" ? f.root : document.body).append(target); target.focus();
    if (external === "selection") { const text = document.createTextNode("external disposable selection"); document.body.append(text); const range = document.createRange(); range.selectNodeContents(text); document.getSelection()!.addRange(range); }
    const selection = document.getSelection()?.toString(); sheet.save(); expect(document.activeElement).toBe(target);
    expect(document.getSelection()?.toString()).toBe(selection); expect(sheet.panel.isConnected).toBe(false); expect(f.root.querySelector("textarea")).toBe(external === "successor-editor" ? target : null);
  });
});
