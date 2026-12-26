import { describe, expect, it, vi } from "vitest";
import {
  buildSectionTextMap,
  captureAnchor,
  captureEpubTextLocator,
  captureEpubTextLocatorAt,
  chapterBreadcrumbForRange,
  locateAnchor,
  locateEpubTextLocator,
  rangeForEpubTextLocation,
  rangeForLocation,
  stripLeadingBreadcrumbTitle,
  epubTextFragments, rawTextLength,
} from "../src/anchor";
import {
  EPUB_TEXT_NORMALIZATION, epubMemberToHref, isCanonicalEpubHref, validateEpubTextLocator, validateLocatorValue,
  type TypedEpubTextLocator,
} from "../src/data/contracts";

describe("anchor", () => {
  it("maps late ranges without enumerating the whole text index on every endpoint", () => {
    const root = document.createElement("section");
    for (let i = 0; i < 1024; i++) {
      const p = document.createElement("p");
      p.append(document.createTextNode(""), document.createTextNode("ab\r\n📖" + i), document.createTextNode(""), document.createElement("br"));
      root.append(p);
    }
    const map = buildSectionTextMap(root, "long.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
    const target = map.nodes[map.nodes.length - 2];
    let probes = 0;
    map.nodes = new Proxy(map.nodes, { get(nodes, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) probes++;
      return Reflect.get(nodes, key, receiver);
    } });
    const start = target.canonicalStart;
    const range = rangeForEpubTextLocation(map, start, start + 3)!;
    expect(range.startContainer).toBe(target.node);
    expect(range.startOffset).toBe(0);
    expect(range.endOffset).toBe(4);
    expect(probes).toBeLessThan(100);
    for (let i = 0; i < 4; i++) {
      expect(captureEpubTextLocator(map, range)?.payload.range).toMatchObject({ start, end: start + 3 });
    }
    probes = 0;
    expect(captureEpubTextLocator(map, range)?.payload.quote.exact).toBe("ab\n");
    expect(probes).toBeLessThan(100);
    const point = rangeForEpubTextLocation(map, start, start)!;
    expect(point.collapsed).toBe(true);
    expect(point.startContainer).toBe(target.node);
    expect(rangeForEpubTextLocation(map, start + 4, start + 5)).toBeNull();
  });

  it("keeps the first touching synthetic boundary and ignores runs of empty text nodes", () => {
    const root = document.createElement("section"), p = document.createElement("p");
    const first = document.createTextNode("a"), last = document.createTextNode("b");
    p.append(first, document.createElement("br"), document.createElement("br"));
    for (let i = 0; i < 9; i++) p.append(document.createTextNode(""));
    p.append(last); root.append(p);
    for (const profile of ["text-v1", EPUB_TEXT_NORMALIZATION] as const) {
      const map = buildSectionTextMap(root, "line.xhtml", undefined, profile);
      expect(map.text).toBe("a\n\nb\n");
      const atBreak = rangeForLocation(map, 2, 2)!;
      expect(atBreak.startContainer).toBe(p);
      expect(atBreak.startOffset).toBe(2);
      expect(rangeForLocation(map, 3, 4)!.startContainer).toBe(last);
      expect(rangeForLocation(map, 0, 1)!.endContainer).toBe(first);
      expect(rangeForLocation(map, 5, 5)!.startContainer).toBe(root);
    }
  });

  it("paints exact raw UTF-16 fragments across CRLF, empty nodes and structural breaks", () => {
    const root = document.createElement("section"), p = document.createElement("p");
    const first = document.createTextNode("甲\u00a0📚"), empty = document.createTextNode(""), last = document.createTextNode("x\r\ny\rz");
    p.append(first, empty, document.createElement("br"), last); root.append(p);
    const map = buildSectionTextMap(root, "chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
    expect(map.text).toBe("甲 📚\nx\ny\nz\n");
    expect(map.nodes.map(rawTextLength)).toEqual([first.length, 0, last.length]);
    expect(map.nodes[0].domToCanonical).toBeNull(); expect(map.nodes[2].domToCanonical).not.toBeNull();
    expect(epubTextFragments(map, 2, 7)).toEqual([
      { node: first, startOffset: 2, endOffset: 4 }, { node: last, startOffset: 0, endOffset: 3 },
    ]);
    expect(epubTextFragments(map, 4, 5)).toEqual([]);
    expect(epubTextFragments(map, 6, 7)).toEqual([{ node: last, startOffset: 1, endOffset: 3 }]);
    expect(epubTextFragments(map, 10, 11)).toEqual([]);
  });

  it("normalizes CRLF and NBSP without collapsing other whitespace", () => {
    document.body.innerHTML = '<section><p>甲 乙\r\n丙</p></section>';
    const section = document.querySelector("section");
    if (!section) throw new Error("section missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml", "sha256:test");
    expect(map.text).toBe("甲 乙\n丙\n");
  });

  it("builds a breadcrumb from the heading hierarchy at a selection", () => {
    document.body.innerHTML = [
      "<div id=flow>",
      "<section class=obe-section>",
      "<h1>第一编</h1>",
      "<h2>第一章</h2>",
      "<p>前一节</p>",
      "<h2>第二章</h2>",
      "<h3>注意力与记忆</h3>",
      "<p>目标摘录</p>",
      "</section>",
      "</div>",
    ].join("");
    const flow = document.querySelector("#flow");
    const text = flow?.querySelector("p:last-of-type")?.firstChild;
    if (!flow || !(text instanceof Text)) throw new Error("breadcrumb fixture missing");
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, text.nodeValue?.length ?? 0);

    expect(chapterBreadcrumbForRange(flow, range)).toBe("第一编 / 第二章 / 注意力与记忆");
  });

  it("resets the breadcrumb when a later top-level chapter starts", () => {
    document.body.innerHTML = [
      "<div id=flow>",
      "<section class=obe-section><h1>第一章</h1><p>一</p></section>",
      "<section class=obe-section><h1>第二章</h1><h2>小节</h2><p>二</p></section>",
      "</div>",
    ].join("");
    const flow = document.querySelector("#flow");
    const text = flow?.querySelector("section:nth-of-type(2) p")?.firstChild;
    if (!flow || !(text instanceof Text)) throw new Error("breadcrumb boundary fixture missing");
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);

    expect(chapterBreadcrumbForRange(flow, range)).toBe("第二章 / 小节");
  });

  it("removes only a duplicated book-title prefix from a breadcrumb", () => {
    expect(stripLeadingBreadcrumbTitle("禅与摩托车维修艺术 / 第一部 / 第一章", ["禅与摩托车维修艺术"])).toBe("第一部 / 第一章");
    expect(stripLeadingBreadcrumbTitle("第一章 / 小节", ["其他书"])).toBe("第一章 / 小节");
    expect(stripLeadingBreadcrumbTitle("《晚熟的人》 / 第一篇", ["晚熟的人"])).toBe("第一篇");
  });

  it("captures and locates a UTF-16 anchor through nested inline nodes", () => {
    document.body.innerHTML = '<section><p>中文 <em>📚 reading</em></p></section>';
    const section = document.querySelector("section");
    const text = section?.querySelector("em")?.firstChild;
    if (!section || !(text instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml", "sha256:test");
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, text.nodeValue?.length ?? 0);

    const anchor = captureAnchor(map, range, "sha256:test");
    expect(anchor?.exact).toBe("📚 reading");
    expect(anchor?.start).toBeGreaterThan(0);
    expect(anchor && locateAnchor(map, anchor)).toMatchObject({ status: "exact" });
  });

  it("returns ambiguous for repeated text without distinguishing context", () => {
    document.body.innerHTML = '<section><p>重复内容</p><p>重复内容</p></section>';
    const section = document.querySelector("section");
    if (!section) throw new Error("section missing");
    const map = buildSectionTextMap(section, "Text/chapter.xhtml", "sha256:current");
    const result = locateAnchor(map, {
      version: 1,
      format: "epub",
      spineHref: "Text/chapter.xhtml",
      start: 0,
      end: 4,
      exact: "重复内容",
      prefix: "",
      suffix: "",
      normalization: "text-v1",
      contentFingerprint: "sha256:old",
    });

    expect(result.status).toBe("ambiguous");
    if (result.status === "ambiguous") expect(result.candidates.length).toBe(2);
  });

  it("recovers a unique occurrence using prefix and suffix", () => {
    document.body.innerHTML = '<section><p>甲重复内容乙</p><p>丙重复内容丁</p></section>';
    const section = document.querySelector("section");
    if (!section) throw new Error("section missing");
    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    const result = locateAnchor(map, {
      version: 1,
      format: "epub",
      spineHref: "Text/chapter.xhtml",
      start: 0,
      end: 4,
      exact: "重复内容",
      prefix: "丙",
      suffix: "丁",
      normalization: "text-v1",
      contentFingerprint: "sha256:old",
    });

    expect(result).toMatchObject({ status: "exact" });
    if (result.status === "exact") expect(map.text.slice(result.start, result.end)).toBe("重复内容");
  });

  it("maps a located canonical range back to DOM text nodes", () => {
    document.body.innerHTML = '<section><p>中文 <em>📚 reading</em></p></section>';
    const section = document.querySelector("section");
    if (!section) throw new Error("section missing");
    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    const start = map.text.indexOf("reading");
    const range = rangeForLocation(map, start, start + "reading".length);

    expect(range?.toString()).toBe("reading");
  });

  it("canonicalizes BR as LF without changing inline or block boundaries", () => {
    document.body.innerHTML = "<section><p>甲<br>乙</p></section>";
    const section = document.querySelector("section");
    const first = section?.querySelector("p")?.firstChild;
    const last = section?.querySelector("p")?.lastChild;
    if (!section || !(first instanceof Text) || !(last instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    expect(map.text).toBe("甲\n乙\n");

    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.nodeValue?.length ?? 0);
    expect(captureAnchor(map, range, "sha256:test")?.exact).toBe("甲\n乙");
  });

  it("captures a same-section range through complex EPUB content", () => {
    document.body.innerHTML = [
      "<section>",
      "<p>alpha <em>inline</em></p>",
      "<blockquote><p>quote</p></blockquote>",
      "<pre>code</pre>",
      "<table><tbody><tr><td>cell</td></tr></tbody></table>",
      "</section>",
    ].join("");
    const section = document.querySelector("section");
    const start = section?.querySelector("p")?.firstChild;
    const end = section?.querySelector("td")?.firstChild;
    if (!section || !(start instanceof Text) || !(end instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.nodeValue?.length ?? 0);

    expect(captureAnchor(map, range, "sha256:test")?.exact).toBe("alpha inline\nquote\ncode\ncell");
  });

  it("rejects a range whose endpoint belongs to another section", () => {
    document.body.innerHTML = "<section id=\"one\"><p>one</p></section><section id=\"two\"><p>two</p></section>";
    const first = document.querySelector("#one");
    const start = first?.querySelector("p")?.firstChild;
    const end = document.querySelector("#two p")?.firstChild;
    if (!first || !(start instanceof Text) || !(end instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(first, "Text/one.xhtml");
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.nodeValue?.length ?? 0);

    expect(captureAnchor(map, range, "sha256:test")).toBeNull();
  });

  it("uses forward starts and backward ends across adjacent inline text nodes", () => {
    document.body.innerHTML = "<section><p><span>ab</span><span>cd</span></p></section>";
    const section = document.querySelector("section");
    const first = section?.querySelector("span")?.firstChild;
    const second = section?.querySelectorAll("span")[1]?.firstChild;
    if (!section || !(first instanceof Text) || !(second instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    const boundary = 2;
    const before = rangeForLocation(map, 0, boundary);
    const after = rangeForLocation(map, boundary, boundary + 2);

    expect(before?.endContainer).toBe(first);
    expect(before?.endOffset).toBe(first.length);
    expect(after?.startContainer).toBe(second);
    expect(after?.startOffset).toBe(0);

    const collapsed = rangeForLocation(map, boundary, boundary);
    expect(collapsed?.collapsed).toBe(true);
  });

  it("keeps paragraph and section boundary ranges ordered", () => {
    document.body.innerHTML = "<section><p>alpha</p><p>beta</p></section>";
    const section = document.querySelector("section");
    const firstParagraph = section?.querySelector("p");
    if (!section || !firstParagraph) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    const firstBoundary = map.text.indexOf("\n");
    const firstParagraphText = rangeForLocation(map, 0, firstBoundary);
    const betweenParagraphs = rangeForLocation(map, firstBoundary, firstBoundary + 1);
    const secondParagraphText = rangeForLocation(map, firstBoundary + 1, map.text.length - 1);
    const wholeSection = rangeForLocation(map, 0, map.text.length);

    expect(firstParagraphText?.toString()).toBe("alpha");
    expect(firstParagraphText?.endContainer).toBe(firstParagraph.firstChild);
    expect(firstParagraphText?.endOffset).toBe(firstParagraph.firstChild?.textContent?.length);
    expect(betweenParagraphs).not.toBeNull();
    expect(betweenParagraphs?.startContainer).toBe(firstParagraph);
    expect(betweenParagraphs?.startOffset).toBe(firstParagraph.childNodes.length);
    expect(betweenParagraphs?.endContainer).toBe(section);
    expect(betweenParagraphs?.endOffset).toBe(1);
    expect(secondParagraphText?.toString()).toBe("beta");
    expect(wholeSection?.toString()).toBe("alphabeta");
    expect(wholeSection?.endContainer).toBe(section);
    expect(wholeSection?.endOffset).toBe(section.childNodes.length);
  });

  it("maps BR and structural LF endpoints without creating an invalid range", () => {
    document.body.innerHTML = "<section><p>甲<br>乙</p></section>";
    const section = document.querySelector("section");
    const paragraph = section?.querySelector("p");
    const afterBreak = paragraph?.lastChild;
    if (!section || !paragraph || !(afterBreak instanceof Text)) throw new Error("fixture missing");

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    expect(map.text).toBe("甲\n乙\n");

    const brRange = rangeForLocation(map, 1, 2);
    const textAfterBreak = rangeForLocation(map, 2, 3);
    const wholeSection = rangeForLocation(map, 0, map.text.length);

    expect(brRange).not.toBeNull();
    expect(brRange?.startContainer).toBe(paragraph);
    expect(brRange?.startOffset).toBe(1);
    expect(brRange?.endContainer).toBe(paragraph);
    expect(brRange?.endOffset).toBe(2);
    expect(textAfterBreak?.toString()).toBe("乙");
    expect(textAfterBreak?.startContainer).toBe(afterBreak);
    expect(wholeSection?.toString()).toBe("甲乙");
    expect(wholeSection?.endContainer).toBe(section);
  });

  it("keeps CRLF and emoji ranges aligned to UTF-16 canonical offsets", () => {
    document.body.innerHTML = "<section><p></p></section>";
    const section = document.querySelector("section");
    const paragraph = section?.querySelector("p");
    if (!section || !paragraph) throw new Error("fixture missing");
    paragraph.append(document.createTextNode("A\r\n📚 B"));

    const map = buildSectionTextMap(section, "Text/chapter.xhtml");
    expect(map.text).toBe("A\n📚 B\n");

    const crlf = rangeForLocation(map, 1, 2);
    const emojiStart = map.text.indexOf("📚");
    const emoji = rangeForLocation(map, emojiStart, emojiStart + "📚".length);

    expect(crlf?.toString()).toBe("\r\n");
    expect(emoji?.toString()).toBe("📚");
  });
});

describe("DOM range construction", () => {
  it.each(["text-v1", EPUB_TEXT_NORMALIZATION] as const)(
    "creates only the result Range for same-Text endpoints (%s)", (profile) => {
      const root = document.createElement("section");
      const text = document.createTextNode("A\r\n📚B");
      root.append(text);
      const map = buildSectionTextMap(root, "chapter.xhtml", undefined, profile);
      const createRange = vi.spyOn(document, "createRange");
      const compare = vi.spyOn(Range.prototype, "compareBoundaryPoints");
      try {
        for (const [start, end, domStart, domEnd, expected] of [
          [1, 4, 1, 5, "\r\n📚"],
          [2, 2, 3, 3, ""],
        ] as const) {
          createRange.mockClear();
          const range = profile === EPUB_TEXT_NORMALIZATION
            ? rangeForEpubTextLocation(map, start, end) : rangeForLocation(map, start, end);
          expect(range?.toString()).toBe(expected);
          expect(range?.startContainer).toBe(text);
          expect(range?.endContainer).toBe(text);
          expect([range?.startOffset, range?.endOffset]).toEqual([domStart, domEnd]);
          expect(range?.collapsed).toBe(start === end);
          expect(createRange).toHaveBeenCalledTimes(1);
          expect(compare).not.toHaveBeenCalled();
        }
      } finally {
        createRange.mockRestore();
        compare.mockRestore();
      }
    },
  );

  it.each(["text-v1", EPUB_TEXT_NORMALIZATION] as const)(
    "creates only the result Range for same-Element BR endpoints (%s)", (profile) => {
      const root = document.createElement("section");
      root.innerHTML = "<p>A<br>B</p>";
      const paragraph = root.firstElementChild!;
      const map = buildSectionTextMap(root, "chapter.xhtml", undefined, profile);
      const createRange = vi.spyOn(document, "createRange");
      const compare = vi.spyOn(Range.prototype, "compareBoundaryPoints");
      try {
        const range = rangeForLocation(map, 1, 2);
        expect(range?.startContainer).toBe(paragraph);
        expect(range?.endContainer).toBe(paragraph);
        expect([range?.startOffset, range?.endOffset]).toEqual([1, 2]);
        expect(range?.collapsed).toBe(false);
        expect(range?.toString()).toBe("");
        expect(range?.cloneContents().firstChild?.nodeName).toBe("BR");
        expect(createRange).toHaveBeenCalledTimes(1);
        expect(compare).not.toHaveBeenCalled();
      } finally {
        createRange.mockRestore();
        compare.mockRestore();
      }
    },
  );

  it("keeps equal Element endpoints collapsed for the legacy root block LF", () => {
    const root = document.createElement("div");
    root.textContent = "A";
    const map = buildSectionTextMap(root, "chapter.xhtml");
    expect(map.text).toBe("A\n");
    const createRange = vi.spyOn(document, "createRange");
    const compare = vi.spyOn(Range.prototype, "compareBoundaryPoints");
    try {
      const range = rangeForLocation(map, 1, 2);
      expect(range?.startContainer).toBe(root);
      expect(range?.endContainer).toBe(root);
      expect([range?.startOffset, range?.endOffset]).toEqual([1, 1]);
      expect(range?.collapsed).toBe(true);
      expect(createRange).toHaveBeenCalledTimes(1);
      expect(compare).not.toHaveBeenCalled();
    } finally {
      createRange.mockRestore();
      compare.mockRestore();
    }
  });

  it.each(["detached", "parser-document", "adopted-root", "adopted-text"] as const)(
    "preserves same-node restoration for %s nodes", (state) => {
      const root = state === "parser-document"
        ? new DOMParser().parseFromString("<section>abcd</section>", "text/html").querySelector("section")!
        : document.createElement("section");
      root.textContent = "abcd";
      const text = root.firstChild!;
      const map = buildSectionTextMap(root, "chapter.xhtml");
      const foreign = document.implementation.createHTMLDocument("foreign");
      if (state === "adopted-root") foreign.body.appendChild(foreign.adoptNode(root));
      if (state === "adopted-text") foreign.body.appendChild(foreign.adoptNode(text));
      const range = rangeForLocation(map, 1, 3);
      expect(range?.toString()).toBe("bc");
      expect(range?.startContainer).toBe(text);
      expect(range?.endContainer).toBe(text);
      expect([range?.startOffset, range?.endOffset]).toEqual([1, 3]);
    },
  );

  it.each([[2, 4, "a"], [0, 4, "abc"], [3, 3, "a"]] as const)(
    "rejects stale Text endpoints %s..%s after shortening to %s", (start, end, value) => {
      const root = document.createElement("section");
      root.textContent = "abcd";
      const text = root.firstChild as Text;
      const map = buildSectionTextMap(root, "chapter.xhtml");
      text.data = value;
      expect(rangeForLocation(map, start, end)).toBeNull();
    },
  );

  it.each([false, true])("rejects stale Element BR endpoints (invalid start=%s)", (invalidStart) => {
    const root = document.createElement("section");
    root.innerHTML = "<p>A<br>B</p>";
    const paragraph = root.firstElementChild!;
    const map = buildSectionTextMap(root, "chapter.xhtml");
    if (invalidStart) paragraph.replaceChildren();
    else paragraph.replaceChildren(paragraph.firstChild!);
    expect(rangeForLocation(map, 1, 2)).toBeNull();
  });

  it.each(["ordered", "reversed", "disconnected", "foreign-document", "stale-end"] as const)(
    "preserves cross-node comparison and validation for %s endpoints", (state) => {
      const root = document.createElement("section");
      root.innerHTML = "<p><span>ab</span><em>cd</em></p>";
      const first = root.querySelector("span")!.firstChild!;
      const last = root.querySelector("em")!.firstChild as Text;
      const map = buildSectionTextMap(root, "chapter.xhtml");
      if (state === "reversed") root.querySelector("p")!.prepend(last.parentNode!);
      if (state === "disconnected") last.parentNode!.removeChild(last);
      if (state === "foreign-document") {
        const foreign = document.implementation.createHTMLDocument("foreign");
        foreign.body.appendChild(foreign.adoptNode(last));
      }
      if (state === "stale-end") last.data = "c";
      const createRange = vi.spyOn(document, "createRange");
      const compare = vi.spyOn(Range.prototype, "compareBoundaryPoints");
      try {
        const range = rangeForLocation(map, 0, 4);
        if (state === "ordered") {
          expect(range?.toString()).toBe("abcd");
          expect(range?.startContainer).toBe(first);
          expect(range?.endContainer).toBe(last);
          expect([range?.startOffset, range?.endOffset]).toEqual([0, 2]);
        } else expect(range).toBeNull();
        expect(createRange).toHaveBeenCalledTimes(state === "ordered" ? 3 : 2);
        expect(compare).toHaveBeenCalledTimes(state === "stale-end" ? 0 : 1);
      } finally {
        createRange.mockRestore();
        compare.mockRestore();
      }
    },
  );
});

const safeMap = (html: string, href = "OEBPS/chapter.xhtml") => {
  const root = document.createElement("section");
  root.innerHTML = html;
  return buildSectionTextMap(root, href, undefined, EPUB_TEXT_NORMALIZATION);
};
const requiredLocator = (value: TypedEpubTextLocator | null): TypedEpubTextLocator => {
  expect(value).not.toBeNull();
  if (!value) throw new Error("locator missing");
  return value;
};

describe("V3 safe-content UTF-16 anchor profile", () => {
  it("treats DIV and SECTION projection roots identically while preserving nested DIV boundaries", () => {
    for (const html of ["<p>A</p>", "<div><p>A</p></div>"]) {
      const section = safeMap(html);
      const root = document.createElement("div");
      root.innerHTML = html;
      const div = buildSectionTextMap(root, section.spineHref, undefined, EPUB_TEXT_NORMALIZATION);
      expect(div.text).toBe(section.text);
      for (const [start, end, purpose] of [[0, 1, "highlight"], [section.text.length, section.text.length, "resume"]] as const) {
        const expected = requiredLocator(captureEpubTextLocatorAt(section, start, end, purpose));
        expect(captureEpubTextLocatorAt(div, start, end, purpose)).toEqual(expected);
        expect(captureEpubTextLocator(div, rangeForEpubTextLocation(div, start, end)!, purpose)).toEqual(expected);
      }
    }
    const legacyRoot = document.createElement("div");
    legacyRoot.textContent = "A";
    expect(buildSectionTextMap(legacyRoot, "chapter.xhtml").text).toBe("A\n");
  });

  it("roundtrips DIV EOF through canonical point, DOM Range, and recapture", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>A</p>";
    const map = buildSectionTextMap(root, "chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
    const saved = requiredLocator(captureEpubTextLocatorAt(map, map.text.length, map.text.length, "resume"));
    const range = rangeForEpubTextLocation(map, saved.payload.range.start, saved.payload.range.end);
    expect(range).not.toBeNull();
    expect(captureEpubTextLocator(map, range!, "resume")).toEqual(saved);
  });

  it("keeps nested block LFs and whitespace while leaving legacy coalescing unchanged", () => {
    const map = safeMap("<div><blockquote><p>A  B<br>C</p></blockquote><ul><li>D</li></ul><pre> E  F\n</pre></div>");
    expect(map.text).toBe("A  B\nC\n\nD\n\n E  F\n\n\n");
    expect(buildSectionTextMap(map.root, map.spineHref).text).toBe("A  B\nC\nD\n E  F\n");
    expect(captureAnchor(map, rangeForLocation(map, 0, 1)!, "legacy")).toBeNull();
    const legacy = buildSectionTextMap(map.root, map.spineHref);
    expect(captureEpubTextLocatorAt(legacy, 0, 1)).toBeNull();
    const old = captureAnchor(legacy, rangeForLocation(legacy, 0, 1)!, "legacy");
    expect(old && locateAnchor(map, old)).toEqual({ status: "missing", reason: "unsupported-anchor" });
  });

  it("handles XML and HTML tag case without giving image, alt, or BR-only blocks real text", () => {
    const xml = new DOMParser().parseFromString('<section><div><p>x</p></div><P>Y</P></section>', "application/xml");
    expect(buildSectionTextMap(xml.documentElement, "c.xhtml", undefined, EPUB_TEXT_NORMALIZATION).text).toBe("x\n\nY\n");
    const map = safeMap('<div><p></p><p><br></p><img alt="not text"><script>hidden</script></div>');
    expect(map.text).toBe("\n");
    expect(captureEpubTextLocatorAt(map, 0, 1)).toBeNull();
    expect(captureEpubTextLocatorAt(map, 0, 0, "resume")).toBeNull();
    expect(captureEpubTextLocatorAt(safeMap("<p>  </p>"), 0, 2)).toBeNull();
  });

  it("builds parser-owned XML maps without a global Node constructor", () => {
    const xml = new DOMParser().parseFromString("<section><p>text<br/>end</p></section>", "application/xml");
    vi.stubGlobal("Node", undefined);
    try {
      const map = buildSectionTextMap(xml.documentElement, "chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
      expect(map.text).toBe("text\nend\n");
      expect(captureEpubTextLocatorAt(map, 0, 4)?.payload.quote.exact).toBe("text");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("roundtrips cross-node, CRLF, NBSP, emoji and structural boundary coordinates", () => {
    const map = safeMap("<div><p>A<em></em><br>B</p><pre>C</pre></div>");
    map.root.querySelector("em")!.appendChild(document.createTextNode("\r\n📚   "));
    const rebuilt = buildSectionTextMap(map.root, map.spineHref, undefined, EPUB_TEXT_NORMALIZATION);
    expect(rebuilt.text).toBe("A\n📚   \nB\nC\n\n");
    const selection = rangeForEpubTextLocation(rebuilt, 0, rebuilt.text.length);
    expect(selection).not.toBeNull();
    const locator = requiredLocator(captureEpubTextLocator(rebuilt, selection!));
    expect(locator.payload.quote.exact).toBe(rebuilt.text);
    expect(locateEpubTextLocator(rebuilt, locator)).toMatchObject({ status: "exact", start: 0, end: rebuilt.text.length });
    const emoji = rangeForEpubTextLocation(rebuilt, 2, 4);
    expect(emoji?.toString()).toBe("📚");
    expect(captureEpubTextLocator(rebuilt, emoji!)?.payload.range).toEqual({ unit: "utf16", start: 2, end: 4 });
  });

  it("rejects raw CRLF and surrogate splits before the legacy mapper can normalize them", () => {
    const map = safeMap("<p></p>");
    const text = document.createTextNode("A\r\n📚B");
    map.root.querySelector("p")!.appendChild(text);
    const rebuilt = buildSectionTextMap(map.root, map.spineHref, undefined, EPUB_TEXT_NORMALIZATION);
    for (const offset of [2, 4]) {
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, text.length);
      expect(captureEpubTextLocator(rebuilt, range)).toBeNull();
    }
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 4);
    expect(captureEpubTextLocator(rebuilt, range)).toBeNull();
    expect(rangeForEpubTextLocation(rebuilt, 1, 2)?.toString()).toBe("\r\n");
  });

  it.each([[-1, 1], [0, 99], [2, 1], [0.5, 1], [0, Infinity], [0, Number.MAX_SAFE_INTEGER + 1], [1, 2]])(
    "does not clamp unsafe canonical endpoints %s..%s", (start, end) => {
      const map = safeMap("<p>📚x</p>");
      expect(captureEpubTextLocatorAt(map, start, end)).toBeNull();
      expect(rangeForEpubTextLocation(map, start, end)).toBeNull();
    },
  );

  it("rejects DOM endpoints outside the section and keeps adjacent inline affinities", () => {
    const map = safeMap("<p><span>ab</span><em>cd</em></p>");
    const first = map.root.querySelector("span")!.firstChild!;
    const second = map.root.querySelector("em")!.firstChild!;
    expect(rangeForEpubTextLocation(map, 0, 2)?.endContainer).toBe(first);
    expect(rangeForEpubTextLocation(map, 2, 4)?.startContainer).toBe(second);
    const foreign = document.createElement("p");
    foreign.appendChild(document.createTextNode("other"));
    const outer = document.createElement("section");
    outer.append(map.root, foreign);
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(foreign.firstChild!, 1);
    expect(captureEpubTextLocator(map, range)).toBeNull();
  });

  it("shrinks 64-unit context windows inward instead of splitting surrogate pairs", () => {
    const map = safeMap("<span>📚" + "a".repeat(63) + "目标" + "b".repeat(63) + "📚</span>");
    const locator = requiredLocator(captureEpubTextLocatorAt(map, 65, 67));
    expect(locator.payload.quote.prefix).toBe("a".repeat(63));
    expect(locator.payload.quote.suffix).toBe("b".repeat(63));
    expect(validateEpubTextLocator(locator).ok).toBe(true);
  });

  it("requires complete unique context for text points and EOF, never empty-exact wildcards", () => {
    const map = safeMap("<p>hello📚</p>");
    for (const start of [0, 5, 7, map.text.length]) {
      expect(captureEpubTextLocatorAt(map, start, start, "highlight")).toBeNull();
      const locator = requiredLocator(captureEpubTextLocatorAt(map, start, start, "resume"));
      expect(locateEpubTextLocator(map, locator)).toMatchObject({ status: "exact", start, end: start });
      expect(rangeForEpubTextLocation(map, start, start)?.collapsed).toBe(true);
    }
    const eof = requiredLocator(captureEpubTextLocatorAt(map, map.text.length, map.text.length, "resume"));
    expect(locateEpubTextLocator(map, { ...eof, payload: { ...eof.payload,
      quote: { ...eof.payload.quote, prefix: "", suffix: "" } } })).toMatchObject({ status: "missing" });
    expect(locateEpubTextLocator(map, { ...eof, payload: { ...eof.payload,
      quote: { ...eof.payload.quote, prefix: "\n" } } })).toMatchObject({ status: "missing" });
  });

  it("recovers shifted full context, reports multiple matches including the saved offset, and ignores hints", () => {
    const map = safeMap("<span>" + "a".repeat(70) + "TARGET" + "b".repeat(70) + "</span>");
    const saved = requiredLocator(captureEpubTextLocatorAt(map, 70, 76));
    const shifted = safeMap("<span>insert" + map.text + "</span>");
    expect(locateEpubTextLocator(shifted, { ...saved, payload: { ...saved.payload, cfi: "opaque", sectionFingerprint: "old" } }))
      .toEqual({ status: "exact", start: 76, end: 82, reason: "recovered-by-context" });
    const repeat = safeMap("<span>" + "a".repeat(200) + "</span>");
    for (const end of [90, 91]) {
      const locator = requiredLocator(captureEpubTextLocatorAt(repeat, 90, end, "resume"));
      const result = locateEpubTextLocator(repeat, locator);
      expect(result.status).toBe("ambiguous");
      if (result.status === "ambiguous") expect(result.candidates.length).toBeGreaterThan(1);
    }
    expect(locateEpubTextLocator(safeMap("<p>different</p>"), saved)).toMatchObject({ status: "missing" });
    expect(locateEpubTextLocator({ ...map, spineHref: "other.xhtml" }, saved)).toEqual({ status: "missing", reason: "chapter-not-found" });
  });

  it.each([90, 91])("uses the exact saved canonical range only with verified same-source provenance (end=%s)", end => {
    const map = safeMap("<span>" + "a".repeat(200) + "</span>");
    const locator = requiredLocator(captureEpubTextLocatorAt(map, 90, end, "resume"));
    expect(locateEpubTextLocator(map, locator)).toMatchObject({ status: "ambiguous" });
    expect(locateEpubTextLocator(map, locator, { verifiedSource: true })).toEqual({ status: "exact", start: 90, end });
    const badRange = { ...locator, payload: { ...locator.payload, range: { unit: "utf16" as const, start: 0, end: end - 90 } } };
    expect(locateEpubTextLocator(map, badRange, { verifiedSource: true })).toMatchObject({ status: "ambiguous" });
    const badQuote = { ...locator, payload: { ...locator.payload, quote: { ...locator.payload.quote, suffix: "b".repeat(64) } } };
    expect(locateEpubTextLocator(map, badQuote, { verifiedSource: true })).toMatchObject({ status: "missing" });
  });

  it("matches an exhaustive canonical capture at overlapping quotes, surrogate-near edges and shifted offsets", () => {
    const original = safeMap(`<p>📚${"甲".repeat(140)}📚结尾</p>`);
    for (const [a, b] of [[0, 0], [2, 3], [68, 68], [68, 70], [142, 144]]) {
      const locator = requiredLocator(captureEpubTextLocatorAt(original, a, b, "resume"));
      for (const text of [original.text, `新增${original.text}`, original.text + original.text, "甲"]) {
        const map = { ...original, text };
        const candidates = [];
        for (let start = 0; start + b - a <= text.length; start++) {
          const end = start + b - a;
          const quote = captureEpubTextLocatorAt(map, start, end, "resume")?.payload.quote;
          if (quote && quote.exact === locator.payload.quote.exact && quote.prefix === locator.payload.quote.prefix
            && quote.suffix === locator.payload.quote.suffix) candidates.push({ start, end });
        }
        for (const verifiedSource of [false, true]) {
          const saved = candidates.find(c => c.start === a), match = candidates.length === 1 ? candidates[0] : verifiedSource && saved;
          expect(locateEpubTextLocator(map, locator, { verifiedSource })).toEqual(match ? {
            status: "exact", ...match, ...(match.start !== a ? { reason: "recovered-by-context" } : {}),
          } : candidates.length ? { status: "ambiguous", candidates } : { status: "missing", reason: "quote-context-not-found" });
        }
      }
    }
  });

  it("strictly validates typed payloads without narrowing the generic locator contract", () => {
    for (const kind of ["epub-text", "fb2-text", "pdf"])
      expect(validateLocatorValue({ kind, payload: { opaque: "G1" } }).ok).toBe(true);
    const locator = requiredLocator(captureEpubTextLocatorAt(safeMap("<p>abc</p>"), 0, 1));
    expect(validateEpubTextLocator({ ...locator, sourceId: "runtime" }).ok).toBe(false);
    expect(validateEpubTextLocator({ ...locator, node: document.createElement("p") }).ok).toBe(false);
    for (const payload of [
      { ...locator.payload, range: { unit: "utf16", start: -1, end: 0 } },
      { ...locator.payload, range: { unit: "utf16", start: 0, end: 2 } },
      { ...locator.payload, quote: { ...locator.payload.quote, exact: "\ud800" } },
      { ...locator.payload, quote: { ...locator.payload.quote, exact: "\udc00" } },
      { ...locator.payload, quote: { ...locator.payload.quote, prefix: "x".repeat(65) } },
      { ...locator.payload, quote: { ...locator.payload.quote, normalization: "text-v1" } },
      { ...locator.payload, cfi: "" }, { ...locator.payload, sectionFingerprint: "\ud800" },
      { ...locator.payload, sourceId: "runtime" }, { ...locator.payload, href: "../chapter.xhtml" },
    ]) expect(validateEpubTextLocator({ kind: "epub-text", payload }).ok).toBe(false);
  });

  it("separates once-decoded ZIP member names from canonical encoded hrefs", () => {
    const member = "Text/中文 100% #.xhtml";
    const href = "Text/%E4%B8%AD%E6%96%87%20100%25%20%23.xhtml";
    expect(epubMemberToHref(member)).toBe(href);
    expect(isCanonicalEpubHref(href)).toBe(true);
    expect(isCanonicalEpubHref("Text/literal%252F.xhtml")).toBe(true);
    for (const invalid of ["", "/x.xhtml", "//host/x", "https://host/x", "x\\y", "x?y", "x#y", "x\ny", "x//y",
      "x/../y", "x/%2E%2E/y", "x/%2Fy", "x/%5Cy", "x/%FF", "x/%", "x/%00", "x/%61", "x/%e4%b8%ad",
      "Text/中文.xhtml", "Text/a b.xhtml", "./x", "x/.", "x/..", "x/%2e"])
      expect(isCanonicalEpubHref(invalid), invalid).toBe(false);
  });
});
