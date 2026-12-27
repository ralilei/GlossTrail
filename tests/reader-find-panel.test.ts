import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import * as readerUi from "../src/reader-ui";
import { rangeForTextOffset, searchBlocks } from "../src/reader-actions/panels";
import { blockTexts, clearFoundIn, markFoundIn, type V3ActionHostView } from "../src/reader-actions/v3-bridge";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { activeTocItemIndex } from "../src/epub-toc";
import { isComposingKey } from "../src/keyboard-composition";
import { createEl } from "../src/document-elements";

it("uses original DOM offsets for repeated matches after a folded character", () => {
  const paragraph = document.createElement("p");
  const prefix = document.createTextNode("İ — ");
  const emphasis = document.createElement("em");
  emphasis.textContent = "Rare-";
  paragraph.append(prefix, emphasis, "Match, and rare-match.");
  const hits = searchBlocks([paragraph.textContent ?? ""], "RaRe-MaTcH");
  expect(hits.map(hit => hit.hit)).toEqual(["Rare-Match", "rare-match"]);
  expect(hits.map(hit => hit.matchIndex)).toEqual([4, 20]);
  const first = rangeForTextOffset(paragraph, hits[0].matchIndex, hits[0].hit.length);
  const second = rangeForTextOffset(paragraph, hits[1].matchIndex, hits[1].hit.length);
  expect(first?.startContainer).toBe(emphasis.firstChild);
  expect(first?.toString()).toBe("Rare-Match");
  expect(second?.toString()).toBe("rare-match");
  expect(rangeForTextOffset(paragraph, -1, 3)).toBeNull();
  expect(rangeForTextOffset(paragraph, 4, 999)).toBeNull();
});

it("does not count the removed Turkish combining dot in later matches", () => {
  const lowercase = String.prototype.toLocaleLowerCase;
  const locale = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
    return lowercase.call(this, "tr");
  });
  try {
    const text = "I\u0307 Rare-Match";
    const [hit] = searchBlocks([text], "Rare-Match");
    expect(hit).toMatchObject({ matchIndex: 3, hit: "Rare-Match" });
  } finally {
    locale.mockRestore();
  }
});

// For A/B runs only, load the exact same functions from a frozen baseline source file.
const env = (globalThis as any).process?.env;
const bench = env?.OB_EBOOK_FIND_BENCH === "1";
const inputSource = bench && env.OB_EBOOK_FIND_SOURCE ? readFileSync(env.OB_EBOOK_FIND_SOURCE, "utf8") : source;
const file = ts.createSourceFile("main.js", inputSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string): string {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw new Error(`Missing production function ${name}`);
  return node.getText(file);
}

function readerIcon() {
  return new Function("setIcon", `${declaration("v3ReaderIcon")}; return v3ReaderIcon;`)(setSdkIcon);
}

const descriptors = new Map<string, PropertyDescriptor | undefined>();
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  const helpers: Record<string, (this: HTMLElement, ...args: any[]) => any> = {
    createEl(tag: string, options: any = {}) {
      const el = this.ownerDocument.createElement(tag);
      if (options.cls) el.className = options.cls;
      if (options.text !== undefined) el.textContent = options.text;
      for (const key of ["type", "placeholder"]) if (options[key]) (el as any)[key] = options[key];
      this.append(el); return el;
    },
    createDiv(cls = "") { return (this as any).createEl("div", { cls }); },
    createSpan(options: any = {}) { return (this as any).createEl("span", options); },
    addClass(...names: string[]) { this.classList.add(...names); },
    empty() { this.replaceChildren(); },
    setText(text: string) { this.textContent = text; },
  };
  for (const [name, value] of Object.entries(helpers)) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const [name, value] of descriptors) {
    if (value) Object.defineProperty(HTMLElement.prototype, name, value);
    else delete (HTMLElement.prototype as any)[name];
  }
  descriptors.clear(); document.body.replaceChildren();
});

describe("search highlight projection in the Reader", () => {
  function highlightFixture() {
    const flow = document.createElement("div");
    flow.innerHTML = "<p>alpha <strong>beta</strong> be<em>ta</em></p>";
    document.body.append(flow);
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal("CSS", { ...window.CSS, highlights });
    vi.stubGlobal("Highlight", class extends Set<Range> {
      constructor(...ranges: Range[]) { super(ranges); }
    });
    cleanups.push(() => vi.unstubAllGlobals());
    const view: V3ActionHostView = { contentEl: flow, areaEl: flow, pager: { flow } };
    return { flow, highlights, view };
  }

  it("replaces the old search expiry and clears only the Reader search highlight", () => {
    const { view, highlights } = highlightFixture();
    const unrelated = new Set<Range>();
    highlights.set("unrelated", unrelated);
    markFoundIn(view, "alpha");
    expect([...highlights.get("obe-found")!].map(range => range.toString())).toEqual(["alpha"]);
    vi.advanceTimersByTime(3999);
    markFoundIn(view, " BETA ");
    // The existing renderer scans distinct text nodes and preserves original offsets.
    expect([...highlights.get("obe-found")!].map(range => range.toString())).toEqual(["beta"]);
    vi.advanceTimersByTime(1);
    expect(highlights.has("obe-found")).toBe(true);
    vi.advanceTimersByTime(3999);
    expect(highlights.has("obe-found")).toBe(false);
    expect(highlights.get("unrelated")).toBe(unrelated);
    expect(view._foundDocument).toBeNull();
  });

  it("does not publish empty, missing-flow or short-query search highlights", () => {
    const { view, highlights } = highlightFixture();
    markFoundIn(view, "inexistent");
    expect(highlights.has("obe-found")).toBe(false);
    expect(view._foundTimer).not.toBeNull();
    markFoundIn(view, "a");
    expect(highlights.has("obe-found")).toBe(false);
    expect(view._foundTimer).toBeNull();
    markFoundIn(view, "alpha");
    expect(highlights.has("obe-found")).toBe(true);
    view.pager!.flow = null;
    markFoundIn(view, "beta");
    expect(highlights.has("obe-found")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds native search highlights to 2000 exact UTF-16 ranges", () => {
    const { view, flow, highlights } = highlightFixture();
    flow.textContent = "😀 rare ".repeat(2100);
    markFoundIn(view, " RARE ");
    const ranges = [...highlights.get("obe-found")!];
    expect(ranges).toHaveLength(2000);
    expect(ranges[0].startOffset).toBe(3);
    expect(ranges.at(-1)?.startOffset).toBe(1999 * 8 + 3);
    expect(ranges.every(range => range.toString() === "rare")).toBe(true);
  });

  it("keeps search and its timer recoverable when the CSS registry throws", () => {
    const { view, highlights } = highlightFixture();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error("fixture CSS registry unavailable");
    vi.spyOn(highlights, "set").mockImplementationOnce(() => { throw failure; });
    expect(() => markFoundIn(view, "alpha")).not.toThrow();
    expect(warning).toHaveBeenCalledWith("GlossTrail: search highlight failed", failure);
    markFoundIn(view, "beta");
    expect(highlights.has("obe-found")).toBe(true);
    const oldSearch = vi.fn();
    view._findTimer = setTimeout(oldSearch, 1);
    vi.spyOn(highlights, "delete").mockImplementationOnce(() => { throw failure; });
    expect(() => clearFoundIn(view)).not.toThrow();
    expect(view._foundDocument).toBeNull();
    expect(view._foundTimer).toBeNull();
    expect(view._findTimer).toBeNull();
    vi.runAllTimers();
    expect(oldSearch).not.toHaveBeenCalled();
  });
});

function fixture(v3 = true) {
  const root = document.createElement("div"), panel = document.createElement("div"), flow = document.createElement("div");
  root.classList.add("obe-reader-v2");
  flow.innerHTML = "<p>这是中文检索和 alpha beta 正文</p><p>第二段 alpha</p>";
  panel.className = "obe-panel obe-panel-open";
  root.append(panel, flow); document.body.append(root);
  const session = { currentGeneration: 1 };
  const view: any = { contentEl: root, findPan: panel, panelOpen: "find", pager: { flow, spreadForBlock: vi.fn((block: number) => block), _blocks: () => flow.querySelectorAll("p,h1,h2,h3,h4"),
      sw: 390, total: 8, clip: { clientHeight: 600 }, spread: 0 },
    plugin: { _dataDisposed: false }, _v3Token: "host", _v3Session: session, _readerUiOverlay: { root: panel } };
  const jump = vi.fn<(...args: any[]) => any>(() => true);
  const close = vi.fn(() => {
    view.panelOpen = null; view._findOpening = null;
    if (view._readerUiOverlay?.root === panel) view._readerUiOverlay = null;
    view._v3FindSheet?.dispose(); view._v3FindSheet = null;
    panel.classList.remove("obe-panel-open");
  });
  const paint = vi.fn(), clear = vi.fn(() => { window.clearTimeout(view._findTimer); });
  const action = (parent: HTMLElement, label: string, run: () => unknown) => {
    const el = document.createElement("button"); el.textContent = label;
    el.addEventListener("click", () => run()); parent.append(el); return el;
  };
  const searchProbe = vi.fn(searchBlocks);
  const build = new Function("uiText", "isV3ReaderMode", "v3HostIsCurrent", "markFoundIn", "clearFoundIn", "v3ActionButton", "invokeV3UiAction", "blockTexts", "searchBlocks", "createReaderSheetUi", "v3ReaderIcon", "activeTocItemIndex", "isComposingKey", "createEl",
    `${["makeEl", "tocSpreadForBlock", "v3FindResultContext", "buildFindPanelFor"].map(declaration).join("\n")}\nreturn buildFindPanelFor;`)(
    (text: string, ...values: unknown[]) => text.replace(/\{(\d+)\}/g, (_: string, n: string) => String(values[Number(n)])),
    () => v3, (reader: any, token: string, owner: any, generation: number) => reader._v3Token === token && reader._v3Session === owner && owner.currentGeneration === generation,
    paint, clear, action, (run: () => unknown) => { void run(); }, blockTexts, searchProbe, readerUi.createReaderSheetUi, readerIcon(), activeTocItemIndex, isComposingKey, createEl,
  );
  const rebuild = () => build(view, panel, { close, jump });
  rebuild();
  cleanups.push(() => { view._v3FindSheet?.dispose(); view._v3FindSheet = null; root.remove(); });
  const input = () => panel.querySelector("input")!;
  const enter = (value: string) => { input().value = value; input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); };
  return { root, panel, flow, view, jump, close, paint, clear, searchProbe, rebuild, input, enter };
}

function largeSearchFixture() {
  const f = fixture();
  f.flow.innerHTML = Array.from({ length: 30 }, (_, chapter) => `<section data-section-index="${chapter}">${
    Array.from({ length: 100 }, (_, i) => `<p>Paragraph ${chapter * 100 + i}: ${i % 10 === 0 ? "search target" : "ordinary text"}.</p>`).join("")}</section>`).join("");
  f.view.tocItems = Array.from({ length: 30 }, (_, n) => ({ sectionIndex: n, block: n * 100, label: `Chapter ${n + 1}` }));
  f.view.pager.total = 750;
  f.view.pager.spreadForBlock = (i: number) => Math.floor(i / 4);
  return f;
}

// Includes query, result metadata and DOM creation; this host does not measure native paint/layout.
it.skipIf(!bench)("benchmarks a 300-hit search of a 3,000-paragraph EPUB", () => {
  vi.useRealTimers();
  const f = largeSearchFixture();
  const samples = [];
  let digest = "";
  for (let n = 0; n < 6; n++) {
    f.enter("");
    const start = performance.now();
    f.enter("search target");
    const elapsed = performance.now() - start;
    const rows = Array.from(f.panel.querySelectorAll(".obe-find-item"), el => el.textContent);
    expect(rows).toHaveLength(300);
    const hash = createHash("sha256").update(new TextEncoder().encode(JSON.stringify(rows))).digest("hex");
    if (digest) expect(hash).toBe(digest);
    digest = hash;
    if (n) samples.push(elapsed);
  }
  console.info(JSON.stringify({ samples, medianMs: [...samples].sort((a, b) => a - b)[2], rowsSha256: digest }));
}, 120_000);

it.skipIf(!bench || !(globalThis as any).gc)("measures the retained heap of a closed 300-hit search", async () => {
  vi.useRealTimers();
  const f = largeSearchFixture();
  const release = new Function("selOf", `${declaration("releaseV3ReaderOverlay")}; return releaseV3ReaderOverlay;`)(() => null);
  const heap = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    (globalThis as any).gc(); (globalThis as any).gc();
    return (globalThis as any).process.memoryUsage().heapUsed as number;
  };
  const before = await heap();
  f.enter("search target");
  // Count via the container: JSDOM can retain a querySelectorAll result (and all its
  // detached rows) in the selector cache, measuring the probe instead of the panel.
  expect(f.panel.getElementsByClassName("obe-toc-list")[0].childElementCount).toBe(300);
  f.view.panelOpen = null; f.view._findOpening = null;
  release(f.view);
  const after = await heap();
  expect(f.input().value).toBe("search target");
  console.info(JSON.stringify({ retainedHeapBytes: after - before, hiddenRows: f.panel.querySelectorAll(".obe-find-item").length }));
}, 120_000);

describe("G4 reader search opening and composition", () => {
  it("does not search or submit a Chinese composition before compositionend", () => {
    const f = fixture();
    expect(f.panel.parentElement).toBe(f.root); expect(f.flow.parentElement).toBe(f.root);
    expect(f.panel.classList.contains("obe-reader-sheet")).toBe(true);
    const header = f.panel.querySelector<HTMLElement>(".obe-reader-sheet-header")!;
    expect(header.querySelector(".obe-pan-title.obe-reader-sheet-title")?.textContent).toBe("Search");
    const close = header.querySelector<HTMLButtonElement>(".obe-reader-panel-close")!;
    expect(close.classList.contains("obe-reader-sheet-action")).toBe(true);
    expect(close.classList.contains("obe-reader-sheet-primary")).toBe(true);
    expect(close.querySelector("svg")?.getAttribute("data-lucide")).toBe("check");
    expect(f.panel.querySelector(".obe-toc-find.obe-reader-find-input-row")).not.toBeNull();
    expect(f.panel.querySelector(".obe-find-clear")?.getAttribute("aria-label")).toBe("Clear query");
    expect(f.panel.querySelector(".obe-find-off")).toBeNull();
    f.input().dispatchEvent(new CompositionEvent("compositionstart"));
    f.input().value = "中文";
    f.input().dispatchEvent(new InputEvent("input", { isComposing: true }));
    f.input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
    vi.advanceTimersByTime(500);
    expect(f.searchProbe).not.toHaveBeenCalled();
    f.input().dispatchEvent(new CompositionEvent("compositionend"));
    vi.advanceTimersByTime(180);
    expect(f.searchProbe).toHaveBeenCalledTimes(1);
    expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(1);
  });

  it("restores the original find title styling and V3 Search accessible name without renaming legacy", () => {
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.head.append(style);
    cleanups.push(() => style.remove());
    const f = fixture();
    const title = f.panel.querySelector<HTMLElement>(".obe-reader-sheet-header .obe-pan-title.obe-reader-sheet-title")!;
    expect(title.textContent).toBe("Search");
    const original = document.createElement("div"); original.className = "obe-pan-title"; f.root.append(original);
    const note = document.createElement("div"); note.className = "obe-reader-note-sheet";
    const noteTitle = document.createElement("div"); noteTitle.className = "obe-reader-sheet-title"; note.append(noteTitle); f.root.append(note);
    const actualStyle = getComputedStyle(title), originalStyle = getComputedStyle(original), noteStyle = getComputedStyle(noteTitle);
    expect(actualStyle.textAlign).toBe("start");
    // jsdom may preserve the CSS keyword instead of Chromium's computed number.
    const originalWeight = originalStyle.fontWeight === "bold" ? "700" : originalStyle.fontWeight;
    expect([originalStyle.fontSize, originalWeight, originalStyle.textTransform]).toEqual(["10px", "700", "uppercase"]);
    expect([actualStyle.fontSize, actualStyle.fontWeight]).toEqual(["17px", "600"]);
    expect([actualStyle.fontFamily, actualStyle.fontSize, actualStyle.fontWeight, actualStyle.letterSpacing,
      actualStyle.textTransform, actualStyle.color]).toEqual([noteStyle.fontFamily, noteStyle.fontSize,
      noteStyle.fontWeight, noteStyle.letterSpacing, noteStyle.textTransform, noteStyle.color]);
    expect(actualStyle.borderBottomWidth).toBe("0px");

    const sync = new Function("uiText", "claimV3ReaderOverlay", `${declaration("syncV3ReaderPanel")}; return syncV3ReaderPanel;`)(
      (key: string) => key,
      (reader: any, target: HTMLElement) => { reader._readerUiOverlay = { root: target }; return true; },
    );
    f.view._readerUi = {};
    f.view._readerUiOverlay = null;
    sync(f.view);
    expect(f.panel.getAttribute("aria-label")).toBe("Search");

    const legacy = fixture(false);
    expect(legacy.panel.querySelector(".obe-pan-title")?.textContent).toBe("Search the book");
    expect(legacy.panel.classList.contains("obe-reader-sheet")).toBe(false);
  });

  it("shows the hit section's nearest preceding chapter and current Reader page without navigation", () => {
    const f = fixture();
    f.flow.innerHTML = '<section data-section-index="0"><h1>First</h1><p>alpha first</p><h2>Second</h2><p>alpha second</p></section><section data-section-index="1"><p>alpha third</p></section>';
    f.view._v3Sections = [{ label: "Part one" }, { label: "Part two" }];
    f.view.tocItems = [{ label: "Chapter A", block: 0, sectionIndex: 0 }, { label: "Chapter B", block: 2, sectionIndex: 0 },
      { label: "Missing", block: 1, sectionIndex: 0, availability: "missing" }, { label: "Null block", block: null, sectionIndex: 0 }];
    f.view.pager.spreadForBlock.mockReturnValue(2); f.view.pager.spread = 7;
    f.view._v3Session.resolveLocator = vi.fn(() => { throw new Error("metadata must not resolve navigation"); });
    f.enter("alpha");
    const rows = Array.from(f.panel.querySelectorAll<HTMLElement>(".obe-find-item"));
    expect(rows.map(row => row.querySelector(".obe-find-text")?.textContent)).toEqual(["alpha first", "alpha second", "alpha third"]);
    expect(rows.map(row => row.querySelector(".obe-find-chapter")?.textContent)).toEqual(["Chapter A", "Chapter B", "Part two"]);
    expect(rows.map(row => row.querySelector(".obe-find-page")?.textContent)).toEqual(["Page 3", "Page 3", "Page 3"]);
    expect(f.view.pager.spread).toBe(7); expect(f.jump).not.toHaveBeenCalled(); expect(f.close).not.toHaveBeenCalled();
    expect(f.view._v3Session.resolveLocator).not.toHaveBeenCalled(); expect(f.panel.textContent).not.toContain("spr.");
  });
  it("measures all distinct result pages against one snapshot before inserting result rows", () => {
    const f = fixture();
    const used: NodeListOf<Element>[] = [];
    f.view.pager.spreadForBlock.mockImplementation((block: number, blocks: NodeListOf<Element>) => {
      expect(f.panel.querySelector(".obe-find-item")).toBeNull();
      expect(blocks[block]).toBe(f.flow.children[block]);
      used.push(blocks); return block;
    });
    f.enter("alpha");
    expect(used).toHaveLength(2); expect(used[0]).toBe(used[1]);
    f.enter("alpha");
    expect(used).toHaveLength(4); expect(used[2]).not.toBe(used[0]);
    expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(2);
  });
  it("does not borrow a preceding section or section zero for a hit without chapter metadata", () => {
    const f = fixture();
    f.flow.innerHTML = '<section data-section-index="0"><h1>Prior chapter</h1></section><section data-section-index="1"><p>alpha without title</p></section><p>alpha outside section</p>';
    f.view._v3Sections = [{ label: "Previous section" }, { label: "" }];
    f.view.tocItems = [{ label: "Previous chapter", block: 0, sectionIndex: 0 }];
    f.enter("alpha");
    expect(Array.from(f.panel.querySelectorAll(".obe-find-chapter")).map(node => node.textContent)).toEqual(["Chapter unavailable", "Chapter unavailable"]);
    expect(f.panel.textContent).not.toContain("Previous chapter");
  });
  it("does not take chapter metadata from a section outside its current flow", () => {
    const f = fixture(); const outer = document.createElement("section"); outer.dataset.sectionIndex = "0";
    f.root.append(outer); outer.append(f.flow);
    f.view._v3Sections = [{ label: "Outside section" }]; f.view.tocItems = [{ label: "Outside chapter", block: 0, sectionIndex: 0 }];
    f.enter("alpha");
    expect(Array.from(f.panel.querySelectorAll(".obe-find-chapter")).map(node => node.textContent)).toEqual(["Chapter unavailable", "Chapter unavailable"]);
  });
  it.each([{ sw: 0 }, { total: 0 }, { scrollMode: true, clip: { clientHeight: 0 } }])("keeps unmeasurable layout explicit (%j)", geometry => {
    const f = fixture(); Object.assign(f.view.pager, geometry); f.enter("alpha");
    expect(Array.from(f.panel.querySelectorAll(".obe-find-page")).map(node => node.textContent)).toEqual(["Page unavailable", "Page unavailable"]);
    expect(f.view.pager.spreadForBlock).not.toHaveBeenCalled();
  });
  it.each([undefined, null, NaN, Infinity, -1, 1.5, 8])("does not invent a page for invalid spread %s", spread => {
    const f = fixture(); f.view.pager.spreadForBlock.mockReturnValue(spread); f.enter("alpha");
    expect(Array.from(f.panel.querySelectorAll(".obe-find-page")).map(node => node.textContent)).toEqual(["Page unavailable", "Page unavailable"]);
  });
  it("keeps unknown layout explicit and recomputes chapter/page when a new flow is mounted", () => {
    const f = fixture(); f.view._v3LayoutInProgress = true; f.enter("alpha");
    expect(f.panel.querySelector(".obe-find-page")?.textContent).toBe("Page unavailable");
    f.view._v3LayoutInProgress = false;
    const next = document.createElement("div"); next.innerHTML = '<section data-section-index="0"><p>alpha moved</p></section>';
    f.flow.replaceWith(next); f.view.pager.flow = next; f.view.pager._blocks = () => next.querySelectorAll("p,h1,h2,h3,h4");
    f.view.pager.spreadForBlock.mockReturnValue(4); f.view._v3Sections = [{ label: "New chapter" }];
    f.rebuild();
    expect(f.panel.querySelector(".obe-find-chapter")?.textContent).toBe("New chapter");
    expect(f.panel.querySelector(".obe-find-page")?.textContent).toBe("Page 5");
  });
  it("reuses a hit block's metadata and preserves long chapter text as text", () => {
    const f = fixture(); const label = '<img src=x onerror="bad()"> a long chapter title';
    f.flow.innerHTML = '<section data-section-index="0"><p>alpha and alpha</p></section>';
    f.view._v3Sections = [{ label }]; f.enter("alpha");
    const chapters = Array.from(f.panel.querySelectorAll<HTMLElement>(".obe-find-chapter"));
    expect(chapters.map(node => node.textContent)).toEqual([label, label]);
    expect(chapters.map(node => node.title)).toEqual([label, label]); expect(f.panel.querySelector("img")).toBeNull();
    expect(f.view.pager.spreadForBlock).toHaveBeenCalledTimes(1);
  });
  it("keeps the legacy spread metadata contract", () => {
    const f = fixture(false); f.enter("alpha");
    expect(f.panel.querySelector(".obe-toc-where")?.textContent).toBe("spr. 1");
    expect(f.panel.querySelector(".obe-find-meta")).toBeNull();
  });
  it("clears a pending search and makes detached old results inert", () => {
    const f = fixture(); f.enter("alpha");
    const old = f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!;
    f.input().value = "beta"; f.input().dispatchEvent(new InputEvent("input"));
    f.panel.querySelector<HTMLButtonElement>(".obe-find-clear")!.click();
    vi.advanceTimersByTime(500); old.click();
    expect(f.jump).not.toHaveBeenCalled(); expect(f.close).not.toHaveBeenCalled();
    expect(f.input().value).toBe(""); expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(0);
  });

  it("keeps the legacy Clear highlight control outside the input", () => {
    const f = fixture(false);
    const legacyClear = f.panel.querySelector<HTMLButtonElement>(".obe-find-off")!;
    expect(legacyClear.textContent).toBe("Clear highlight");
    expect(f.panel.querySelector(".obe-find-clear")).toBeNull();
    f.enter("alpha"); legacyClear.click();
    expect(f.input().value).toBe(""); expect(f.view._findQuery).toBe("");
    expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(0);
  });

  it("refuses to clear during IME, then cancels queued results and restores input focus without scrolling", () => {
    const f = fixture(); f.enter("alpha");
    const input = f.input(), clear = f.panel.querySelector<HTMLButtonElement>(".obe-find-clear")!;
    const searchCount = f.searchProbe.mock.calls.length;
    const focus = vi.spyOn(input, "focus").mockImplementation(() => {});
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "中文";
    input.dispatchEvent(new InputEvent("input", { isComposing: true }));
    clear.click();
    expect(input.value).toBe("中文"); expect(focus).not.toHaveBeenCalled();
    input.dispatchEvent(new CompositionEvent("compositionend"));
    clear.click();
    expect(input.value).toBe(""); expect(f.view._findQuery).toBe("");
    expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(0);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    vi.advanceTimersByTime(500);
    expect(f.searchProbe).toHaveBeenCalledTimes(searchCount);
  });

  it("rejects old result clicks immediately on input, before debounce", () => {
    const f = fixture(); f.enter("alpha");
    const old = f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!;
    f.input().value = "beta"; f.input().dispatchEvent(new InputEvent("input")); old.click();
    expect(f.jump).not.toHaveBeenCalled();
    vi.advanceTimersByTime(180);
    f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!.click();
    expect(f.jump).toHaveBeenCalledWith(0);
  });

  it("invalidates old controls and timer when the panel is rebuilt", () => {
    const f = fixture(); f.enter("alpha");
    const oldInput = f.input(), oldRow = f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!;
    oldInput.dispatchEvent(new InputEvent("input")); f.rebuild();
    const count = f.searchProbe.mock.calls.length;
    oldRow.click(); oldInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    vi.advanceTimersByTime(500);
    expect(f.searchProbe).toHaveBeenCalledTimes(count); expect(f.jump).not.toHaveBeenCalled();
  });

  it.each(["closed", "flow", "session", "generation"])("rejects stale %s scope", (change) => {
    const f = fixture(); f.enter("alpha");
    const row = f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!;
    f.input().dispatchEvent(new InputEvent("input"));
    if (change === "closed") f.view.panelOpen = null;
    if (change === "flow") f.view.pager.flow = document.createElement("div");
    if (change === "session") f.view._v3Session = { currentGeneration: 1 };
    if (change === "generation") f.view._v3Session.currentGeneration++;
    const count = f.searchProbe.mock.calls.length;
    row.click(); vi.advanceTimersByTime(500);
    expect(f.jump).not.toHaveBeenCalled(); expect(f.searchProbe).toHaveBeenCalledTimes(count);
  });

  it("does not close on failed navigation and closes only after a successful jump", async () => {
    const f = fixture(); f.enter("alpha");
    f.jump.mockReturnValueOnce(false);
    f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!.click(); await Promise.resolve();
    expect(f.close).not.toHaveBeenCalled();
    f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!.click(); await Promise.resolve();
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it("does not close a later opening after an asynchronous jump", async () => {
    const f = fixture(); f.enter("alpha");
    let resolve!: (value: boolean) => void;
    f.jump.mockReturnValue(new Promise<boolean>((done) => { resolve = done; }));
    f.panel.querySelector<HTMLButtonElement>(".obe-find-item")!.click();
    f.rebuild(); resolve(true); await Promise.resolve();
    expect(f.close).not.toHaveBeenCalled();
  });

  it("retries the original query after a synchronous search failure", () => {
    const f = fixture(); vi.spyOn(console, "error").mockImplementation(() => {});
    f.searchProbe.mockImplementationOnce(() => { throw new Error("fixture corpus failure"); });
    f.enter("alpha");
    expect(f.panel.textContent).toContain("Could not search the book");
    const retry = Array.from(f.panel.querySelectorAll("button")).find((button) => button.textContent === "Retry")!;
    retry.click();
    expect(f.searchProbe.mock.calls.map((call) => call[1])).toEqual(["alpha", "alpha"]);
    expect(f.panel.querySelectorAll(".obe-find-item")).toHaveLength(2);
  });
});
