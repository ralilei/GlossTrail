import { describe, expect, it } from "vitest";
import {
  activeTocItemIndex,
  attachEpubPageList,
  flattenEpubNavigation,
  normalizeEpubHref,
  normalizeEpubPageList,
  resolveEpubTocTargets,
} from "../src/epub-toc";

describe("epub toc", () => {
  it("normalizes relative paths, encoded characters, and fragments", () => {
    expect(normalizeEpubHref("../Text/chapter%20one.xhtml#part%201", "OEBPS/nav/toc.ncx")).toEqual({
      sourceHref: "OEBPS/Text/chapter one.xhtml",
      fragment: "part 1",
    });
  });

  it("flattens NCX-style nested navigation and preserves levels", () => {
    const result = flattenEpubNavigation([
      {
        id: "part-1",
        label: "第一部",
        href: "Text/part-1.xhtml",
        playOrder: 99,
        subitems: [
          { id: "chapter-1", label: "第一章", href: "Text/chapter-1.xhtml" },
          { id: "chapter-2", label: "第二章", href: "Text/chapter-2.xhtml#start" },
        ],
      },
    ], { baseHref: "OEBPS/toc.ncx" });

    expect(result.diagnostics).toEqual([]);
    expect(result.items).toMatchObject([
      { id: "part-1", label: "第一部", level: 0, order: 0, sourceHref: "OEBPS/Text/part-1.xhtml", fragment: null },
      { id: "chapter-1", label: "第一章", level: 1, order: 1, sourceHref: "OEBPS/Text/chapter-1.xhtml", fragment: null },
      { id: "chapter-2", label: "第二章", level: 1, order: 2, sourceHref: "OEBPS/Text/chapter-2.xhtml", fragment: "start" },
    ]);
    expect(result.items[0]).not.toHaveProperty("playOrder");
  });

  it("accepts EPUB3 children as well as NCX subitems", () => {
    const result = flattenEpubNavigation([
      {
        label: "Contents",
        href: "nav.xhtml",
        children: [
          { label: "Chapter", href: "chapter.xhtml" },
        ],
      },
    ]);

    expect(result.items.map(({ label, level }) => ({ label, level }))).toEqual([
      { label: "Contents", level: 0 },
      { label: "Chapter", level: 1 },
    ]);
  });

  it("reports invalid items without discarding valid descendants", () => {
    const result = flattenEpubNavigation([
      { label: "", href: "missing-label.xhtml", subitems: [{ label: "Child", href: "child.xhtml" }] },
      { label: "Valid", href: "valid.xhtml" },
    ]);

    expect(result.diagnostics).toEqual([{ code: "invalid-item", href: "missing-label.xhtml" }]);
    expect(result.items.map((item) => item.label)).toEqual(["Child", "Valid"]);
    expect(result.items[0].level).toBe(1);
  });

  it("resolves file targets and reports missing files", () => {
    const { items } = flattenEpubNavigation([
      { label: "One", href: "Text/one.xhtml" },
      { label: "Missing", href: "Text/missing.xhtml" },
    ]);
    const result = resolveEpubTocTargets(items, { spineHrefs: ["OEBPS/Text/one.xhtml"] });

    expect(result.items.map((item) => item.targetStatus)).toEqual(["resolved", "file-missing"]);
    expect(result.diagnostics).toEqual([
      { code: "missing-file", label: "Missing", href: "Text/missing.xhtml" },
    ]);
  });

  it("resolves same-file fragments independently", () => {
    const { items } = flattenEpubNavigation([
      { label: "Part 1", href: "body.xhtml#part-1" },
      { label: "Part 2", href: "body.xhtml#part-2" },
    ]);
    const result = resolveEpubTocTargets(items, {
      spineHrefs: ["body.xhtml"],
      fragmentExists: (_sourceHref, fragment) => fragment === "part-1" || fragment === "part-2",
    });

    expect(result.items.map((item) => [item.fragment, item.targetStatus])).toEqual([
      ["part-1", "resolved"],
      ["part-2", "resolved"],
    ]);
  });

  it("reports a missing fragment without rejecting other entries", () => {
    const { items } = flattenEpubNavigation([
      { label: "Found", href: "body.xhtml#found" },
      { label: "Missing", href: "body.xhtml#missing" },
    ]);
    const result = resolveEpubTocTargets(items, {
      spineHrefs: ["body.xhtml"],
      fragmentExists: (_sourceHref, fragment) => fragment === "found",
    });

    expect(result.items.map((item) => item.targetStatus)).toEqual(["resolved", "fragment-missing"]);
    expect(result.diagnostics).toEqual([
      { code: "missing-fragment", label: "Missing", href: "body.xhtml#missing" },
    ]);
  });

  it("calls fragment validators with their navigation options as the receiver", () => {
    const { items } = flattenEpubNavigation([
      { label: "Part", href: "part.xhtml#start" },
    ]);
    const options = {
      spineHrefs: ["part.xhtml"],
      fragmentExists(sourceHref: string, fragment: string) {
        return this === options && this.spineHrefs.includes(sourceHref) && fragment === "start";
      },
    };
    const result = resolveEpubTocTargets(items, options);
    expect(result.items.map(item => item.targetStatus)).toEqual(["resolved"]);
    expect(result.diagnostics).toEqual([]);
  });

  it("ignores malformed page-list entries without losing the following page", () => {
    const page = { href: "part.xhtml#start", page: "17" };
    const expected = normalizeEpubPageList([page]);
    expect(expected).toHaveLength(1);
    expect(normalizeEpubPageList([null, page, undefined])).toEqual(expected);
  });

  it("normalizes page-list entries and attaches book pages", () => {
    const { items } = flattenEpubNavigation([
      { label: "Chapter", href: "Text/chapter.xhtml#start" },
      { label: "Other", href: "Text/other.xhtml" },
    ]);
    const pageList = {
      pageList: [
        { href: "Text/chapter.xhtml#start", page: "17" },
        { href: "Text/other.xhtml", page: 24 },
        { href: "Text/ignored.xhtml", page: "not-a-page" },
      ],
    };

    expect(normalizeEpubPageList(pageList)).toEqual([
      { sourceHref: "Text/chapter.xhtml", fragment: "start", page: 17 },
      { sourceHref: "Text/other.xhtml", fragment: null, page: 24 },
    ]);
    expect(attachEpubPageList(items, pageList).map((item) => item.bookPage)).toEqual([17, 24]);
  });

  it("leaves bookPage empty when the EPUB has no page-list", () => {
    const { items } = flattenEpubNavigation([{ label: "Chapter", href: "chapter.xhtml" }]);

    expect(attachEpubPageList(items, null)[0].bookPage).toBeNull();
  });

  it("keeps the most recent chapter active after its target page", () => {
    const items = [{ block: 2 }, { block: 10 }, { block: 25 }];

    expect(activeTocItemIndex(items, 0)).toBe(-1);
    expect(activeTocItemIndex(items, 2)).toBe(0);
    expect(activeTocItemIndex(items, 18)).toBe(1);
    expect(activeTocItemIndex(items, 40)).toBe(2);
  });

  it("chooses the last item when multiple TOC entries share a block", () => {
    expect(activeTocItemIndex([{ block: 5 }, { block: 5 }, { block: 8 }], 5)).toBe(1);
  });

  it("switches to a chapter title that shares the current spread", () => {
    const items = [{ block: 2 }, { block: 10 }, { block: 25 }];
    const spreads = [0, 0, 1];

    expect(activeTocItemIndex(items, 2, 0, spreads)).toBe(1);
    expect(activeTocItemIndex(items, 10, 0, spreads)).toBe(1);
    expect(activeTocItemIndex(items, 18, 1, spreads)).toBe(2);
  });
});
