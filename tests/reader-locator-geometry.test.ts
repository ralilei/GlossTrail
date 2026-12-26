import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { buildSectionTextMap, captureEpubTextLocator, locateEpubTextLocator, rangeForEpubTextLocation } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, epubImagePointFromLocator, epubImagePointHints } from "../src/data/contracts";

const ast = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = ast.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw Error(`Missing function ${name}`);
  return node.getText(ast);
}
const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const originalBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  const rect = (range: Range) => {
    const text = range.toString();
    const ink = !range.collapsed && text.replace(/[\s​]/g, "").length > 0;
    const left = ink ? text.startsWith("Current") ? 350 : 650 : 40;
    return new DOMRect(left, 10, ink ? 80 : 0, 20);
  };
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function (this: Range) { return [rect(this)]; } });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: function (this: Range) { return rect(this); } });
});
afterEach(() => {
  if (originalRects) Object.defineProperty(Range.prototype, "getClientRects", originalRects);
  else Reflect.deleteProperty(Range.prototype, "getClientRects");
  if (originalBounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalBounds);
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function fixture(body: string, progressSelection?: unknown) {
  const flow = document.createElement("div"), clip = document.createElement("div");
  flow.innerHTML = `<section data-section-index="0">${body}</section>`;
  document.body.append(flow, clip);
  const section = flow.querySelector("section")!, target = flow.querySelector("#target")!;
  const range = document.createRange();
  range.setStart(target.firstChild!, 0); range.collapse(true);
  const selection = document.getSelection()!;
  selection.removeAllRanges(); selection.addRange(range);
  const map = buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
  const locator = captureEpubTextLocator(map, range, "resume");
  expect(locator).not.toBeNull();
  const resolved = locateEpubTextLocator(map, locator!);
  expect(resolved).toMatchObject({ status: "exact", start: 0, end: 0 });
  if (resolved.status !== "exact") throw Error("Expected a qualified unique text point");
  const updatePage = vi.fn();
  const dependencies = { buildSectionTextMap, rangeForEpubTextLocation, EPUB_TEXT_NORMALIZATION,
    suppressV3ProgrammaticScroll: (_reader: unknown, action: () => void) => action(),
    updateV3ReaderPageUI: updatePage, jumpV3ReaderSection: vi.fn(), epubImagePointFromLocator,
    v3CurrentResumeSelection: () => progressSelection };
  const helpers = ["v3LocatorRangeRect", "applyV3LocatorResolution"].map(declaration).join("\n");
  const apply = new Function(...Object.keys(dependencies), `${helpers}\nreturn applyV3LocatorResolution;`)(...Object.values(dependencies));
  const jumpTo = vi.fn((spread: number) => [spread, 3]);
  const reader = { _v3Sections: [{ sourceHref: map.spineHref }], pager: { flow, clip, scrollMode: false, sw: 300, cols: 1, jumpTo } };
  const resolution = { status: resolved.status, payload: { href: map.spineHref, sectionIndex: 0, start: resolved.start, end: resolved.end } };
  return { apply: () => apply(reader, resolution), jumpTo, updatePage, section, locator, range, selection, target,
    applyScroll: (progress: number) => {
      Object.assign(reader.pager, { scrollMode: true, total: 4 });
      const scrollTo = vi.fn();
      Object.defineProperties(clip, { clientHeight: { value: 100 }, scrollHeight: { value: 400 }, scrollTo: { value: scrollTo } });
      expect(apply(reader, resolution, progress)).toBe(true);
      return scrollTo;
    },
  };
}

describe("Reader locator geometry block boundary (controlled DOM, not Native)", () => {
  it.each([
    ["DIV", '<div id="target">​<p>Later unique prose.</p></div>'],
    ["blockquote", '<blockquote id="target">​<p>Later unique prose.</p></blockquote>'],
    ["LI", '<ul><li id="target">​<p>Later unique prose.</p></li></ul>'],
    ["empty paragraph", '<div id="target">​<p></p><em>Later unique prose.</em></div>'],
  ])("does not borrow geometry across a following block inside %s", (_name, body) => {
    const f = fixture(body);
    const before = f.section.innerHTML, saved = structuredClone(f.locator);
    expect(f.apply()).toBe(false);
    expect(f.jumpTo).not.toHaveBeenCalled();
    expect(f.updatePage).not.toHaveBeenCalled();
    expect(f.locator).toEqual(saved);
    expect(f.section.innerHTML).toBe(before);
    expect(f.selection.anchorNode).toBe(f.target.firstChild);
    expect(f.selection.anchorOffset).toBe(0);
  });

  it("does not let a same-chapter image point qualify a saved scroll fraction for text at offset zero", () => {
    const candidate = { href: "OPS/chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
      ...epubImagePointHints({ cfiPath: "/6/2!/4/2/2", offset: 0, sourceSha256: "a".repeat(64) }),
    };
    const f = fixture('<p id="target">Current unique prose.</p>', { payload: candidate });
    expect(f.applyScroll(0.8)).toHaveBeenCalledWith({ top: 10, behavior: "instant" });
  });

  it("continues through empty and inline nodes within the same text block", () => {
    const f = fixture('<p id="target">​<span></span><em>Current unique prose.</em></p><p>Later unique prose.</p>');
    f.target.insertBefore(document.createTextNode(""), f.target.querySelector("em"));
    const saved = structuredClone(f.locator);
    expect(f.apply()).toBe(true);
    expect(f.jumpTo).toHaveBeenCalledOnce();
    expect(f.jumpTo).toHaveBeenCalledWith(1);
    expect(f.updatePage).toHaveBeenCalledOnce();
    expect(f.locator).toEqual(saved);
    expect(f.range.collapsed).toBe(true);
    expect(f.selection.anchorNode).toBe(f.target.firstChild);
    expect(f.selection.anchorOffset).toBe(0);
  });
});
