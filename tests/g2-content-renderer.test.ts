import { describe, expect, it, vi } from "vitest";
import { buildSectionTextMap } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION } from "../src/data/contracts";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import type { PublicationContentSection } from "../src/data/publication-contracts";

const section = (nodes: PublicationContentSection["nodes"]): PublicationContentSection =>
  ({ sourceHref: "chapter.xhtml", text: "", nodes });

describe("G2 allowlisted content renderer", () => {
  it.each([false, true])("renders in the owning Document without window factories (win=%s)", (hasWindow) => {
    const owner = document.implementation.createHTMLDocument("Reader");
    if (hasWindow) Object.defineProperty(owner, "win", { value: window });
    expect(Reflect.get(window, "createFragment")).toBeUndefined();
    expect(Reflect.get(window, "createEl")).toBeUndefined();
    const container = owner.createElement("div");
    renderG2Content(container, [section([
      { kind: "element", tag: "p", children: [
        { kind: "text", text: "<script>plain text</script>" },
        { kind: "element", tag: "strong", children: [{ kind: "text", text: " Bold" }] },
      ] },
      { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "cover" },
    ])]);
    expect(container.querySelector("strong")?.textContent).toBe(" Bold");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")?.alt).toBe("cover");
    for (const node of Array.from(container.querySelectorAll("section, p, strong, img"))) expect(node.ownerDocument).toBe(owner);
  });

  it.each([true, false])("publishes only a complete chapter batch, and only for the current reader (%s)", async current => {
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(30);
    try {
      const root = document.createElement("div"); root.textContent = "previous";
      const handoff = vi.fn(async () => { expect(root.textContent).toBe("previous"); return current; });
      const book = [section([{ kind: "text", text: "A" }]), section([{ kind: "text", text: "B" }])];
      expect(await renderG2Content(root, book, handoff)).toBe(current);
      expect(handoff).toHaveBeenCalledOnce(); expect(root.textContent).toBe(current ? "AB" : "previous");
    } finally { clock.mockRestore(); }
  });

  it("reserves page space only on a caption's immediate figure, including nested figures", () => {
    const root = document.createElement("div");
    const caption = { kind: "element", tag: "span", children: [], epubPresentation: { kind: "caption" } } as const;
    const figure = (children: PublicationContentSection["nodes"]) =>
      ({ kind: "element", tag: "div", children, epubPresentation: { kind: "figure" } } as const);
    renderG2Content(root, [section([figure([caption]), figure([]), figure([figure([caption])]), caption])]);
    expect(Array.from(root.querySelectorAll(".obe-epub-figure"), el => el.classList.contains("obe-epub-captioned")))
      .toEqual([true, false, false, true]);
    expect(root.querySelector("section")?.classList.contains("obe-epub-captioned")).toBe(false);
  });

  it("preserves rich text and safe embedded raster images without interpreting HTML", () => {
    const container = document.createElement("div");
    renderG2Content(container, [section([
      { kind: "element", tag: "p", children: [
        { kind: "text", text: "<script>alert(1)</script>" },
        { kind: "element", tag: "strong", children: [{ kind: "text", text: " Bold" }] },
      ] },
      { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "cover" },
    ])]);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("p strong")?.textContent).toBe(" Bold");
    expect(container.querySelector("p")?.textContent).toContain("<script>");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(container.querySelector("img")?.alt).toBe("cover");
  });

  it("uses bounded dimensions only for paged-illustration sizing variables", () => {
    const container = document.createElement("div");
    renderG2Content(container, [section([
      { kind: "image", src: "data:image/jpeg;base64,/9j/2Q==", alt: "plate", width: 800, height: 1200 },
      { kind: "image", src: "data:image/jpeg;base64,/9j/2Q==", alt: "paged plate", width: 1600, height: 900,
        epubPresentation: { image: "illustration" } } as unknown as PublicationContentSection["nodes"][number],
    ])]);
    const image = container.querySelector("img")!;
    expect([image.getAttribute("width"), image.getAttribute("height"), image.getAttribute("src")])
      .toEqual([null, null, "data:image/jpeg;base64,/9j/2Q=="]);
    expect(image.hasAttribute("style")).toBe(false);
    const pagedIllustration = container.querySelectorAll("img")[1];
    expect(pagedIllustration.dataset.obeImageSize).toBe("hinted");
    expect(pagedIllustration.style.getPropertyValue("--obe-epub-image-source-width")).toBe("1600px");
    expect(pagedIllustration.style.getPropertyValue("--obe-epub-image-ratio")).toBe(String(1600 / 900));

    const malformed = [
      { kind: "image", src: "data:image/jpeg;base64,/9j/2Q==", alt: "partial", width: 800 },
      { kind: "image", src: "data:image/jpeg;base64,/9j/2Q==", alt: "zero", width: 0, height: 10 },
      { kind: "image", src: "data:image/jpeg;base64,/9j/2Q==", alt: "huge", width: 32768, height: 32768 },
    ];
    for (const node of malformed) {
      expect(() => renderG2Content(container, [section([node as unknown as PublicationContentSection["nodes"][number]])])).toThrow("image dimensions");
      expect(container.querySelector("img")).toBe(image);
    }
  });

  it("preserves only generated section indices and never forwards EPUB hrefs as attributes", () => {
    const container = document.createElement("div");
    renderG2Content(container, [
      { sourceHref: "javascript:alert(1)", text: "first", nodes: [{ kind: "text", text: "one" }] },
      { sourceHref: "https://evil.invalid", text: "second", nodes: [{ kind: "text", text: "two" }] },
    ]);
    expect(Array.from(container.querySelectorAll("section"), (el) => [el.dataset.sectionIndex, el.textContent]))
      .toEqual([["0", "one"], ["1", "two"]]);
    expect(container.querySelector("section")?.attributes.length).toBe(2);
    expect(container.querySelector("section")?.className).toBe("obe-section");
    expect(container.querySelector("[href], [id], [data-source-href]")).toBeNull();
    expect(container.textContent).not.toContain("evil.invalid");
  });

  const provenance = { sourceId: "book-1", generation: 7, purpose: "highlight" as const };
  const textRange = (node: Node, start: number, end: number): Range => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  };

  it("renders serialized handle-scoped targets and cross-section references with no executable attributes", () => {
    const runtimeScope = "a".repeat(32);
    const origin = `er-${runtimeScope}-0`;
    const target = `er-${runtimeScope}-1`;
    const sections: PublicationContentSection[] = [
      { ...section([{ kind: "element", tag: "span", targetToken: origin, refToken: target,
        children: [{ kind: "element", tag: "sup", children: [{ kind: "text", text: "1" }] }] }]), runtimeScope },
      { ...section([{ kind: "element", tag: "p", targetToken: target, refToken: origin,
        children: [{ kind: "text", text: "Note and return" }] }]), runtimeScope },
    ];
    const container = document.createElement("div");
    renderG2Content(container, JSON.parse(JSON.stringify(sections)));
    expect(container.querySelector(`[data-obe-id="${origin}"]`)?.getAttribute("data-obe-ref")).toBe(target);
    expect(container.querySelector(`[data-obe-id="${target}"]`)?.getAttribute("data-obe-ref")).toBe(origin);
    expect(container.querySelectorAll(".obe-section")).toHaveLength(2);
    expect(container.querySelector("[href], [style], [onclick], [id]")).toBeNull();
  });

  it("rejects invalid runtime JSON, foreign/duplicate tokens and absent references atomically", () => {
    const runtimeScope = "a".repeat(32);
    const token = `er-${runtimeScope}-0`;
    const node = { kind: "element", tag: "span", children: [{ kind: "text", text: "link" }], targetToken: token } as const;
    const invalid: unknown[] = [
      { ...section([node]), runtimeScope: "unsafe" },
      { ...section([node]), runtimeScope: "b".repeat(32) },
      section([node]),
      { ...section([node, node]), runtimeScope },
      { ...section([{ ...node, refToken: `er-${runtimeScope}-1` }]), runtimeScope },
      { ...section([{ ...node, refToken: "javascript:alert(1)" }]), runtimeScope },
      { ...section([node]), runtimeScope, parser: document.createElement("div") },
      { ...section([{ ...node, refToken: null } as unknown as PublicationContentSection["nodes"][number]]), runtimeScope },
    ];
    const container = document.createElement("div");
    container.textContent = "keep";
    for (const candidate of invalid) {
      expect(() => renderG2Content(container, [candidate as PublicationContentSection])).toThrow();
      expect(container.textContent).toBe("keep");
    }
  });

  it("keeps UTF-16 capture unchanged through table/sup/sub, tokens and active highlight wrappers", () => {
    const container = document.createElement("div");
    const runtimeScope = "a".repeat(32);
    const sections = [{ ...section([{ kind: "element", tag: "table", children: [
      { kind: "element", tag: "tbody", children: [{ kind: "element", tag: "tr", children: [
        { kind: "element", tag: "td", children: [{ kind: "text", text: "A😀" }] },
        { kind: "element", tag: "td", children: [{ kind: "element", tag: "sup", children: [{ kind: "text", text: "Beta" }] }] },
      ] }] },
    ] }]), runtimeScope } satisfies PublicationContentSection];
    renderG2Content(container, sections);
    const sup = container.querySelector("sup")!;
    const first = captureV3Selection(container, sections, textRange(sup.firstChild!, 0, 4), provenance);
    expect(first?.payload.range).toEqual({ unit: "utf16", start: 3, end: 7 });
    expect(first?.payload.quote).toEqual({ normalization: "safe-content-utf16-v1", exact: "Beta", prefix: "A😀", suffix: "" });
    const highlight = document.createElement("span");
    highlight.className = "obe-hl";
    highlight.dataset.hlId = "annotation-1";
    highlight.append(sup.firstChild!);
    sup.append(highlight);
    expect(captureV3Selection(container, sections, textRange(highlight.firstChild!, 0, 4), provenance)).toEqual(first);
  });

  it("captures JSON-only UTF-16 selectors with context from the whole chapter", () => {
    const container = document.createElement("div");
    const sections: PublicationContentSection[] = [{ sourceHref: "OPS/space%20%23.xhtml", text: "not authoritative", nodes: [
      { kind: "element", tag: "p", children: [
        { kind: "text", text: "Alpha " },
        { kind: "element", tag: "strong", children: [{ kind: "text", text: "😀Beta\r\nTail" }] },
      ] },
      { kind: "element", tag: "p", children: [{ kind: "text", text: "After" }] },
    ] }];
    renderG2Content(container, sections);
    const range = textRange(container.querySelector("strong")!.firstChild!, 2, 6);
    const captured = captureV3Selection(container, sections, range, provenance);
    expect(captured).toEqual({ format: "epub", payload: {
      sourceId: "book-1", generation: 7, purpose: "highlight", href: "OPS/space%20%23.xhtml",
      range: { unit: "utf16", start: 8, end: 12 },
      quote: { normalization: "safe-content-utf16-v1", exact: "Beta", prefix: "Alpha 😀", suffix: "\nTail\nAfter\n" },
    } });
    expect(JSON.parse(JSON.stringify(captured))).toEqual(captured);
  });

  it("refreshes live capture offsets before observer delivery, after edits and on chapter replacement", async () => {
    const flow = document.createElement("div");
    const sections = [section([{ kind: "element", tag: "div", children: [
      { kind: "element", tag: "p", children: [{ kind: "text", text: "One\r\n" }, { kind: "element", tag: "br", children: [] }] },
      { kind: "element", tag: "p", children: [{ kind: "text", text: "A\r\n😀 Beta" }] },
    ] }])];
    document.body.append(flow);
    try {
      renderG2Content(flow, sections);
      const compare = (range: Range, purpose: "resume" | "highlight" = "highlight") => {
        const info = { ...provenance, purpose };
        const map = buildSectionTextMap(flow.firstElementChild!, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
        const expected = captureV3Selection(flow, sections, range, info, map);
        expect(captureV3Selection(flow, sections, range, info)).toEqual(expected);
        return expected;
      };
      const paragraphs = flow.querySelectorAll("p");
      const end = paragraphs[1].firstChild as Text;
      expect(compare(textRange(end, 6, 10))?.payload.quote).toMatchObject({ exact: "Beta" });
      expect(compare(textRange(end, 6, 6), "resume")).not.toBeNull();
      expect(compare(textRange(end, 2, 3))).toBeNull();
      expect(compare(textRange(end, 4, 5))).toBeNull();
      (paragraphs[0].firstChild as Text).data = "同期编辑";
      expect(compare(textRange(end, 6, 10))?.payload.quote).toMatchObject({ prefix: expect.stringContaining("同期编辑") });
      const split = end.splitText(6), mark = document.createElement("span");
      split.replaceWith(mark); mark.append(split);
      expect(compare(textRange(split, 0, 4))?.payload.quote).toMatchObject({ exact: "Beta" });
      paragraphs[0].remove();
      await Promise.resolve();
      expect(compare(textRange(split, 0, 4))?.payload.quote).toMatchObject({ prefix: "A\n😀 " });
      expect(compare(textRange(mark, 0, 1))?.payload.quote).toMatchObject({ exact: "Beta" });
      flow.replaceChildren();
      renderG2Content(flow, sections);
      expect(compare(textRange(flow.querySelectorAll("p")[1].firstChild!, 6, 10))?.payload.quote).toMatchObject({ prefix: expect.stringContaining("One") });
    } finally { flow.remove(); }
  });

  it("reads the current chapter when mutation observation is unavailable", () => {
    const doc = document.implementation.createHTMLDocument();
    const flow = doc.createElement("div"), sections = [section([{ kind: "text", text: "first" }])];
    doc.body.append(flow);
    renderG2Content(flow, sections);
    const text = flow.firstChild!.firstChild! as Text;
    const select = () => {
      const range = doc.createRange(); range.selectNodeContents(text);
      return captureV3Selection(flow, sections, range, provenance)?.payload.quote;
    };
    expect(select()).toMatchObject({ exact: "first" });
    text.data = "second";
    expect(select()).toMatchObject({ exact: "second" });
  });

  it("keeps raw endpoint and provenance validation when capturing with a same-phase chapter map", () => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "A\r\n😀 Beta" }])];
    renderG2Content(container, sections);
    const root = container.firstElementChild!;
    const text = root.firstChild!;
    const map = buildSectionTextMap(root, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const valid = textRange(text, 6, 10);
    const expected = captureV3Selection(container, sections, valid, provenance);
    expect(expected?.payload.range).toEqual({ unit: "utf16", start: 5, end: 9 });
    expect(captureV3Selection(container, sections, valid, provenance, map)).toEqual(expected);
    for (const [start, end] of [[2, 3], [3, 4], [4, 5]]) {
      expect(captureV3Selection(container, sections, textRange(text, start!, end!), provenance, map)).toBeNull();
    }
    expect(captureV3Selection(container, sections, valid, { ...provenance, sourceId: "../foreign" }, map)).toBeNull();
    expect(captureV3Selection(container, sections, valid, { ...provenance, generation: -1 }, map)).toBeNull();
    const point = textRange(text, 10, 10);
    expect(captureV3Selection(container, sections, point, provenance, map)).toBeNull();
    expect(captureV3Selection(container, sections, point, { ...provenance, purpose: "resume" }, map))
      .toEqual(captureV3Selection(container, sections, point, { ...provenance, purpose: "resume" }));
  });

  it.each(["root", "href", "profile"] as const)("rejects a supplied map from a different %s instead of falling back", (fault) => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(container, sections);
    const root = container.firstElementChild!;
    const mappedRoot = fault === "root" ? root.cloneNode(true) as Element : root;
    const map = buildSectionTextMap(mappedRoot, fault === "href" ? "other.xhtml" : sections[0].sourceHref,
      undefined, fault === "profile" ? "text-v1" : EPUB_TEXT_NORMALIZATION);
    expect(captureV3Selection(container, sections, textRange(root.firstChild!, 0, 3), provenance, map)).toBeNull();
  });

  it("rechecks the complete current chapter structure even with a supplied map", () => {
    const container = document.createElement("div");
    const foreign = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }]), { ...section([{ kind: "text", text: "two" }]), sourceHref: "other.xhtml" }];
    renderG2Content(container, sections); renderG2Content(foreign, sections);
    const root = container.firstElementChild!;
    const other = container.children[1] as HTMLElement;
    const map = buildSectionTextMap(root, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const range = textRange(root.firstChild!, 0, 3);
    expect(captureV3Selection(container, sections, range, provenance, map)).not.toBeNull();
    other.dataset.sectionIndex = "0";
    expect(captureV3Selection(container, sections, range, provenance, map)).toBeNull();
    other.dataset.sectionIndex = "1";
    const duplicate = root.cloneNode(true); container.append(duplicate);
    expect(captureV3Selection(container, sections, range, provenance, map)).toBeNull();
    container.removeChild(duplicate);
    const crossChapter = range.cloneRange(); crossChapter.setEnd(other.firstChild!, 1);
    expect(captureV3Selection(container, sections, crossChapter, provenance, map)).toBeNull();
    expect(captureV3Selection(container, sections, textRange(foreign.firstChild!.firstChild!, 0, 3), provenance, map)).toBeNull();
    const detached = range.cloneRange(); renderG2Content(container, sections);
    expect(captureV3Selection(container, sections, detached, provenance, map)).toBeNull();
  });

  it("reuses a validated chapter sequence and checks pending mutations before capture", async () => {
    const flow = document.createElement("div");
    const sections = Array.from({ length: 32 }, (_, index) => ({
      ...section([{ kind: "text", text: "one" }]), sourceHref: `chapter-${index}.xhtml`,
    }));
    document.body.append(flow);
    try {
      renderG2Content(flow, sections);
      const first = flow.firstElementChild!, last = flow.lastElementChild!;
      const capture = () => captureV3Selection(flow, sections, textRange(first.firstChild!, 0, 3), provenance);
      const read = vi.spyOn(last, "getAttribute");
      expect(capture()?.payload.quote).toMatchObject({ exact: "one" });
      const verifiedReads = read.mock.calls.length;
      expect(verifiedReads).toBeGreaterThan(0);
      for (let index = 0; index < 10; index++) expect(capture()).not.toBeNull();
      expect(read).toHaveBeenCalledTimes(verifiedReads);

      last.setAttribute("data-section-index", "0");
      expect(capture()).toBeNull();
      last.setAttribute("data-section-index", "31");
      expect(capture()).not.toBeNull();
      const unindexed = document.createElement("section");
      flow.append(unindexed);
      expect(capture()).not.toBeNull();
      unindexed.dataset.sectionIndex = "32";
      await Promise.resolve();
      expect(capture()).toBeNull();
      unindexed.remove();
      expect(capture()).not.toBeNull();
      flow.prepend(last);
      expect(capture()).toBeNull();
    } finally { flow.remove(); }
  });

  it("captures selections across inline nodes without using the plain-text fallback", () => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "element", tag: "p", children: [
      { kind: "text", text: "one " },
      { kind: "element", tag: "em", children: [{ kind: "text", text: "two" }] },
    ] }])];
    renderG2Content(container, sections);
    const range = textRange(container.querySelector("p")!.firstChild!, 1, 4);
    range.setEnd(container.querySelector("em")!.firstChild!, 2);
    expect(captureV3Selection(container, sections, range, provenance)?.payload.quote)
      .toEqual({ normalization: "safe-content-utf16-v1", exact: "ne tw", prefix: "o", suffix: "o\n" });
  });

  it("accepts moved complete chapter wrappers used by the column paginator", () => {
    const rendered = document.createElement("div");
    const flow = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }]), section([{ kind: "text", text: "two" }])];
    renderG2Content(rendered, sections);
    flow.append(...Array.from(rendered.childNodes));
    const range = textRange(flow.children[1].firstChild!, 0, 3);
    expect(captureV3Selection(flow, sections, range, provenance)?.payload.range)
      .toEqual({ unit: "utf16", start: 0, end: 3 });
  });

  it("captures generated chapters when STYLE and an end marker share the paginator flow", () => {
    const rendered = document.createElement("div");
    const flow = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }]), section([{ kind: "text", text: "two" }])];
    renderG2Content(rendered, sections);
    flow.append(document.createElement("style"), ...Array.from(rendered.childNodes), document.createElement("div"));
    for (const [index, root] of Array.from(flow.querySelectorAll("section")).entries()) {
      expect(captureV3Selection(flow, sections, textRange(root.firstChild!, 0, 3), provenance)?.payload.quote)
        .toEqual({ normalization: "safe-content-utf16-v1", exact: index === 0 ? "one" : "two", prefix: "", suffix: "" });
    }
  });

  it("rejects a duplicate wrapper ordinal rather than selecting the first wrapper", () => {
    const flow = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(flow, sections);
    const original = flow.firstElementChild!;
    flow.append(original.cloneNode(true));
    expect(captureV3Selection(flow, sections, textRange(original.firstChild!, 0, 3), provenance)).toBeNull();
  });

  it("rejects an inconsistent unselected chapter ordinal before mapping the host", () => {
    const flow = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }]), section([{ kind: "text", text: "two" }])];
    renderG2Content(flow, sections);
    (flow.children[1] as HTMLElement).dataset.sectionIndex = "0";
    expect(captureV3Selection(flow, sections, textRange(flow.firstChild!.firstChild!, 0, 3), provenance)).toBeNull();
  });

  it("rejects cross-chapter and foreign-host selections", () => {
    const container = document.createElement("div");
    const other = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }]), section([{ kind: "text", text: "two" }])];
    renderG2Content(container, sections);
    renderG2Content(other, sections);
    const range = textRange(container.children[0].firstChild!, 0, 3);
    range.setEnd(container.children[1].firstChild!, 1);
    expect(captureV3Selection(container, sections, range, provenance)).toBeNull();
    expect(captureV3Selection(container, sections, textRange(other.children[0].firstChild!, 0, 3), provenance)).toBeNull();
  });

  it("rejects detached ranges after reflow instead of capturing the new DOM", () => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(container, sections);
    const range = textRange(container.firstChild!.firstChild!, 0, 3);
    // A clone models the selected nodes surviving while layout replaces the host tree.
    const oldRange = range.cloneRange();
    renderG2Content(container, sections);
    expect(captureV3Selection(container, sections, oldRange, provenance)).toBeNull();
  });

  it.each(["01", "-1", "1", "9007199254740992", "not-an-index"])("rejects mismatched generated ordinal %s", (ordinal) => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(container, sections);
    (container.firstElementChild as HTMLElement).dataset.sectionIndex = ordinal;
    expect(captureV3Selection(container, sections, textRange(container.firstChild!.firstChild!, 0, 3), provenance)).toBeNull();
  });

  it("allows a text point only for resume, never a collapsed highlight", () => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(container, sections);
    const range = textRange(container.firstChild!.firstChild!, 3, 3);
    expect(captureV3Selection(container, sections, range, provenance)).toBeNull();
    expect(captureV3Selection(container, sections, range, { ...provenance, purpose: "resume" })?.payload.quote)
      .toEqual({ normalization: "safe-content-utf16-v1", exact: "", prefix: "one", suffix: "" });
  });

  it("rejects synthetic-only, blank, image and split-surrogate highlights", () => {
    const container = document.createElement("div");
    const sections = [section([
      { kind: "text", text: "😀 " },
      { kind: "element", tag: "br", children: [] },
      { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "not text" },
    ])];
    renderG2Content(container, sections);
    const text = container.firstChild!.firstChild!;
    expect(captureV3Selection(container, sections, textRange(text, 1, 2), provenance)).toBeNull();
    expect(captureV3Selection(container, sections, textRange(text, 2, 3), provenance)).toBeNull();
    const range = document.createRange();
    range.selectNode(container.querySelector("br")!);
    expect(captureV3Selection(container, sections, range, provenance)).toBeNull();
    range.selectNode(container.querySelector("img")!);
    expect(captureV3Selection(container, sections, range, provenance)).toBeNull();
  });

  it("rejects invalid runtime scope and unsafe href without repairing it", () => {
    const container = document.createElement("div");
    const sections = [section([{ kind: "text", text: "one" }])];
    renderG2Content(container, sections);
    const range = textRange(container.firstChild!.firstChild!, 0, 3);
    expect(captureV3Selection(container, sections, range, { ...provenance, sourceId: "../foreign" })).toBeNull();
    expect(captureV3Selection(container, sections, range, { ...provenance, generation: -1 })).toBeNull();
    expect(captureV3Selection(container, [{ ...sections[0], sourceHref: "OPS/a%2fb.xhtml" }], range, provenance)).toBeNull();
  });

  it("keeps the established nesting allowance and rejects cyclic/non-JSON node objects", () => {
    let node: PublicationContentSection["nodes"][number] = { kind: "text", text: "Deep text" };
    for (let depth = 0; depth < 32; depth++) node = { kind: "element", tag: "span", children: [node] };
    const container = document.createElement("div");
    renderG2Content(container, [section([node])]);
    expect(container.textContent).toBe("Deep text");
    expect(() => renderG2Content(container, [section([{ kind: "element", tag: "span", children: [node] }])])).toThrow("nesting limit");
    const cyclic = { kind: "element", tag: "span", children: [] as unknown[] };
    cyclic.children.push(cyclic);
    expect(() => renderG2Content(container, [section([cyclic as PublicationContentSection["nodes"][number]])])).toThrow();
    const notJson = Object.assign(() => undefined, { kind: "text", text: "function" });
    expect(() => renderG2Content(container, [section([notJson as unknown as PublicationContentSection["nodes"][number]])])).toThrow("unsafe");
    expect(container.textContent).toBe("Deep text");
  });

  it("rejects arbitrary tags and URLs atomically, keeping previous content", () => {
    const container = document.createElement("div");
    container.textContent = "original";
    expect(() => renderG2Content(container, [section([
      { kind: "element", tag: "iframe", children: [] },
    ] as unknown as PublicationContentSection["nodes"])] )).toThrow("unsafe");
    expect(container.textContent).toBe("original");
    expect(() => renderG2Content(container, [section([
      { kind: "image", src: "javascript:alert(1)", alt: "unsafe" },
    ])])).toThrow("unsafe");
    expect(container.querySelector("img")).toBeNull();
  });
});
