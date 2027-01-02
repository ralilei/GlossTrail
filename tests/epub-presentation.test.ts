// @ts-ignore The project intentionally has no Node ambient declarations.
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, okResult, type OperationContext, type PublicationSourceRef } from "../src/data/contracts";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { PublicationContentNode, PublicationContentSection } from "../src/data/publication-contracts";
import { renderG2Content } from "../src/data/g2-content-renderer";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import {
  applyEpubPresentation, copyEpubNoteContent, epubElementLanguage, epubNoteRole, findEpubImageViewerTarget, findEpubNotePreviewTarget,
  isPrimaryEpubSpineItem, projectEpubPresentation, readEpubNodePresentation, renderEpubNodePresentation, safeEpubLanguage,
} from "../src/epub-presentation";
import { bindReaderIndentation } from "../src/reader-host/document-events";
import { readReaderPreferences } from "../src/reader-settings";

const source: PublicationSourceRef = { sourceId: "book-1", format: "epub", relativePath: "library/book-1.epub" };
const context = (): OperationContext => ({ operationId: "epub-presentation-test", generation: 0, signal: new AbortController().signal });
const fixtureBytes = new Uint8Array(await readFile("tests/fixtures/epub-basic-zh-en.epub"));
async function open(body: string, configure?: (zip: JSZip) => Promise<void>) {
  const zip = await JSZip.loadAsync(fixtureBytes);
  zip.file("OEBPS/chapter-1.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN"><head><title>Presentation fixture</title></head><body>' + body + "</body></html>");
  await configure?.(zip);
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const vault = { exists: vi.fn(async (_path: unknown, ctx: OperationContext) => okResult(ctx.operationId, true)),
    read: vi.fn(async (_path: unknown, ctx: OperationContext) => okResult(ctx.operationId, bytes)) } as unknown as VaultAdapter;
  const result = await new EpubPublicationAdapter(vault).open(source, context());
  expect(result.ok, result.ok ? "" : String(result.error.cause)).toBe(true); if (!result.ok) throw new Error("fixture open failed"); return result.value;
}
async function addTestImage(zip: JSZip) {
  zip.file("OEBPS/chart.png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=", { base64: true });
  const opf = await zip.file("OEBPS/content.opf")!.async("string");
  zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="chart" href="chart.png" media-type="image/png"/></manifest>'));
}
afterEach(() => { document.body.replaceChildren(); });

describe("EPUB presentation metadata", () => {
  it.each([
    ["rearnote", "endnote"], ["rearnotes", "endnotes"], ["doc-endnote doc-endnotes", "endnotes"],
    ["doc-endnotes footnote", "footnote"], ["footnote doc-noteref", "noteref"], ["commentary", undefined],
  ])("preserves the precedence of publisher note roles for %s", (role, expected) => {
    const el = document.createElement("span");
    el.setAttribute("role", role!);
    expect(epubNoteRole(el)).toBe(expected);
  });
  it("recognizes real parser booleans and raw OPF linear values without removing auxiliary entries", () => {
    expect([true, "yes", undefined].map(isPrimaryEpubSpineItem)).toEqual([true, true, true]);
    expect([false, "no"].map(isPrimaryEpubSpineItem)).toEqual([false, false]);
  });
  it("accepts only finite source alignment metadata", () => {
    const node = (alignment: unknown) => ({ kind: "element", tag: "div", children: [], epubPresentation: { alignment } }) as unknown as PublicationContentNode;
    expect(readEpubNodePresentation(node("center"))?.alignment).toBe("center");
    expect(() => readEpubNodePresentation(node('center; background-image:url("javascript:bad")'))).toThrow("unsafe EPUB presentation metadata");
  });
  it("retains explicit empty h1 hidden evidence without folding ordinary spacers or addressed headings", async () => {
    const handle = await open('<h1 hidden="hidden" title="Cover label"/><h1 title="Intentional spacer"/>'
      + '<h1 hidden="until-found"/><h1 hidden="hidden" id="anchor"/><h1 hidden="hidden">Actual heading</h1><p>Following text</p>');
    try {
      const sections = handle.content!(), flow = document.createElement("div");
      renderG2Content(flow, JSON.parse(JSON.stringify(sections)));
      const chapter = flow.firstElementChild!;
      const headings = Array.from(chapter.querySelectorAll("h1"));
      expect(headings.map(heading => heading.hidden)).toEqual([true, false, false, false, false]);
      expect(headings[0].hasAttribute("title")).toBe(false);
      expect(headings[3].hasAttribute("id")).toBe(false);
      const oldProjection = chapter.cloneNode(true) as HTMLElement;
      oldProjection.querySelector("h1")!.hidden = false;
      const oldMap = buildSectionTextMap(oldProjection, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      const newMap = buildSectionTextMap(chapter as HTMLElement, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      expect(newMap.text).toBe(oldMap.text);
      const start = oldMap.text.indexOf("Following text");
      const locator = captureEpubTextLocatorAt(oldMap, start, start, "resume")!;
      expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { start, end: start } } });
    } finally { expect((await handle.close(context())).ok).toBe(true); }
  });
  it("rejects forged hidden-empty-heading metadata outside an empty h1", () => {
    for (const node of [
      { kind: "element", tag: "h1", children: [], epubPresentation: { hiddenEmptyHeading: "true" } },
      { kind: "element", tag: "p", children: [], epubPresentation: { hiddenEmptyHeading: true } },
      { kind: "element", tag: "h1", children: [{ kind: "text", text: "must stay visible" }], epubPresentation: { hiddenEmptyHeading: true } },
    ]) expect(() => readEpubNodePresentation(node as unknown as PublicationContentNode)).toThrow("unsafe EPUB presentation metadata");
  });
  it("limits title-page class centering to a paired short title/imprint body and honors explicit alignment", () => {
    const project = (element: Element) => {
      const node: PublicationContentNode = { kind: "element", tag: "div", children: [] };
      projectEpubPresentation(element, node);
      const rendered = document.createElement("div"); renderEpubNodePresentation(rendered, node); return rendered;
    };
    const trustedBody = document.createElement("body");
    trustedBody.innerHTML = '<h1 hidden="hidden" title="扉页"></h1><div class="shuming"><div>滚雪球</div><div>副标题</div><div>作者与译者</div></div><div class="chubanshe">中信出版社</div>';
    const title = project(trustedBody.querySelector(".shuming")!);
    const imprint = project(trustedBody.querySelector(".chubanshe")!);
    expect(title.dataset.obeEpubAlign).toBe("center"); expect(imprint.dataset.obeEpubAlign).toBe("center");

    const proseBody = document.createElement("body");
    proseBody.innerHTML = '<div class="shuming">段落小标题</div><div class="chubanshe">正文内容</div><p>普通正文。</p>';
    expect(project(proseBody.querySelector(".shuming")!).dataset.obeEpubAlign).toBeUndefined();
    expect(project(proseBody.querySelector(".chubanshe")!).dataset.obeEpubAlign).toBeUndefined();

    const explicitBody = document.createElement("body");
    explicitBody.innerHTML = '<h1 hidden="hidden"></h1><div class="shuming" align="center" style="text-align:left !important">显式左对齐书名</div><div class="chubanshe">出版社</div>';
    expect(project(explicitBody.querySelector(".shuming")!).dataset.obeEpubAlign).toBe("left");
  });
  it("keeps publisher title precedence, ordinary paragraph cache evidence and div-only alignment", () => {
    const body = document.createElement("body");
    body.innerHTML = '<div class="shuming chubanshe">Title</div><div class="chubanshe">Press</div>';
    const title: PublicationContentNode = { kind: "element", tag: "div", children: [] };
    projectEpubPresentation(body.firstElementChild!, title);
    expect(readEpubNodePresentation(title)?.alignment).toBe("center");

    const parent = document.createElement("section"), paragraph = document.createElement("p");
    paragraph.setAttribute("align", "right"); paragraph.setAttribute("role", "doc-footnote");
    paragraph.textContent = "note"; parent.append(paragraph);
    const p: PublicationContentNode = { kind: "element", tag: "p", children: [] };
    const cache = { inheritedLanguage: new WeakMap<Element, string | undefined>(), ordinaryParent: new WeakMap<Element, boolean>() };
    projectEpubPresentation(paragraph, p, undefined, cache);
    expect(readEpubNodePresentation(p)).toEqual({ note: "footnote" });
    expect(cache.ordinaryParent.get(parent)).toBe(true);
    expect(cache.inheritedLanguage.has(parent)).toBe(true);
  });

  it("uses explicit ancestor/book language with local overrides and conservative unknown language", () => {
    const root = document.createElement("div"); root.lang = "zh-Hans";
    const p = document.createElement("p"); root.append(p);
    expect(epubElementLanguage(p, "en")).toBe("zh-Hans"); p.lang = "en-US"; expect(epubElementLanguage(p, "zh")).toBe("en-US");
    p.lang = ""; expect(epubElementLanguage(p, "zh")).toBe("und"); p.lang = "javascript:bad"; expect(epubElementLanguage(p, "zh")).toBe("und");
    expect(safeEpubLanguage("zh-CN")).toBe("zh-CN"); expect(safeEpubLanguage('zh" onclick="bad')).toBeUndefined();
  });
  it("marks only ordinary prose and never derives verse from an arbitrary publisher class", () => {
    const root = document.createElement("div"); root.innerHTML = '<p lang="zh">普通</p><blockquote><p>Quote</p></blockquote><ul><li><p>Item</p></li></ul><pre><p>Code</p></pre><div class="poem"><p>Unknown class</p></div>';
    const paragraphs = Array.from(root.querySelectorAll("p"));
    const flags = paragraphs.map(p => { const node: PublicationContentNode = { kind: "element", tag: "p", children: [] }; projectEpubPresentation(p, node); const rendered = document.createElement("p"); renderEpubNodePresentation(rendered, node); return rendered.classList.contains("obe-epub-prose"); });
    expect(flags).toEqual([true, false, false, false, true]);
  });
  it("preserves canonical LF/UTF-16 and legacy locator ranges through safe figure/verse/note/deleted spans and missing images", async () => {
    const handle = await open('<p>Lead 📚 <del>removed</del></p><figure><p>Figure text</p><figcaption>Caption <em>text</em></figcaption></figure>'
      + '<section epub:type="z3998:verse"><p>Verse<br/>line</p></section><aside epub:type="footnote" id="note"><p>Note text</p></aside>'
      + '<p><img id="missing-image" src="missing.png" alt="Missing image meaning"/></p><p>Tail</p>');
    const sections = handle.content!(), flow = document.createElement("div"); renderG2Content(flow, sections);
    const root = flow.querySelector("section")!;
    const before = root.cloneNode(true) as HTMLElement;
    // These source structures were previously flattened. Their new SPANs are display
    // relations, not block/LF additions; unwrapping them models the previous projection.
    for (const span of Array.from(before.querySelectorAll("span.obe-epub-figure,span.obe-epub-caption,span.obe-epub-verse,span.obe-epub-deleted,span[data-obe-epub-note]"))) span.replaceWith(...Array.from(span.childNodes));
    before.querySelectorAll(".obe-epub-image-unavailable").forEach(element => element.remove());
    const oldMap = buildSectionTextMap(before, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const newMap = buildSectionTextMap(root, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    expect(newMap.text).toBe(oldMap.text); expect(newMap.text).not.toContain("Missing image meaning");
    const start = oldMap.text.indexOf("Caption"); const locator = captureEpubTextLocatorAt(oldMap, start, start + 7, "highlight")!;
    expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { start, end: start + 7 } } });
    expect(flow.querySelector(".obe-epub-image-unavailable")?.getAttribute("aria-label")).toBe("Image unavailable: Missing image meaning");
    expect(flow.querySelector(".obe-epub-image-unavailable")?.hasAttribute("data-obe-id")).toBe(false);
    expect(flow.querySelector(".obe-epub-caption")?.textContent).toBe("Caption text"); expect(flow.querySelector("del,figure,aside,script,[style],[href]")).toBeNull();
    expect((await handle.close(context())).ok).toBe(true);
  });
  it("does not install unsupported indentation in a secondary document", () => {
    const other = document.implementation.createHTMLDocument();
    const supports = vi.fn((_property: string, value: string) => value !== "2em");
    Object.defineProperty(other, "defaultView", { value: { CSS: { supports } } });
    const release = bindReaderIndentation(other);
    expect(supports).toHaveBeenCalledWith("text-indent", "2em");
    expect(other.head.querySelector("style")).toBeNull();
    release();
  });
  it("applies automatic indent only to explicitly Chinese ordinary prose, preserving local unknown and semantic exceptions", async () => {
    const handle = await open('<p>中文</p><p lang="en">English</p><p lang="">Unknown</p><blockquote><p>引文</p></blockquote><figure><figcaption><p>图注</p></figcaption></figure><section epub:type="z3998:verse"><p>诗歌</p></section>');
    const flow = document.createElement("div"), host = document.createElement("div");
    host.className = "obe-reader-v2"; host.append(flow); document.body.append(host);
    const release = bindReaderIndentation(document);
    try {
      renderG2Content(flow, handle.content!());
      const ps = Array.from(flow.querySelectorAll<HTMLElement>("section[data-section-index='0'] p"));
      expect(ps[0].hasAttribute("lang")).toBe(false);
      expect(ps[0].closest("[lang]")?.getAttribute("lang")).toBe("zh-CN");
      expect(ps[1].lang).toBe("en"); expect(ps[2].lang).toBe("und");
      const indents = () => ps.map(p => getComputedStyle(p).textIndent.replace(/^0px$/, "0"));
      applyEpubPresentation(flow, readReaderPreferences({ firstLineIndent: "auto" }), key => key);
      expect(indents()).toEqual(["2em", "0", "0", "0", "0", "0"]);
      applyEpubPresentation(flow, readReaderPreferences({ firstLineIndent: "two" }), key => key);
      expect(indents()).toEqual(["2em", "2em", "2em", "0", "0", "0"]);
      expect(ps.every(p => !p.style.textIndent)).toBe(true);
      applyEpubPresentation(flow, readReaderPreferences({ firstLineIndent: "none" }), key => key);
      expect(indents()).toEqual(["0", "0", "0", "0", "0", "0"]);
    } finally { release(); host.remove(); }
    expect((await handle.close(context())).ok).toBe(true);
  });
  it("inherits inline language but preserves overrides, detached targets and whole-document ID ambiguity", async () => {
    const handle = await open('<p><em>继承</em><span lang="en"><i id="note">Note</i><b lang="">?</b></span></p>'
      + '<a href="#note">Note</a><a href="#duplicate">Ambiguous</a><p id="duplicate">Not a target</p>', async zip => {
      const path = "OEBPS/chapter-1.xhtml";
      zip.file(path, (await zip.file(path)!.async("string")).replace("<title>", '<title id="duplicate">'));
    });
    try {
      const flow = document.createElement("div"); renderG2Content(flow, handle.content!());
      const section = flow.firstElementChild!;
      const em = section.querySelector("em")!;
      expect(em.hasAttribute("lang")).toBe(false); expect(em.closest("[lang]")?.getAttribute("lang")).toBe("zh-CN");
      expect(section.querySelector("b")?.getAttribute("lang")).toBe("und");
      const note = section.querySelector<HTMLElement>("i")!;
      expect(note.lang).toBe("en"); expect(note.dataset.obeId).toBeTruthy();
      const copy = document.createElement("div"); copyEpubNoteContent(note, copy);
      expect(copy.firstElementChild?.getAttribute("lang")).toBe("en");
      expect(section.querySelectorAll("[data-obe-ref]")).toHaveLength(1);
      expect(section.querySelector("p:last-child")?.hasAttribute("data-obe-id")).toBe(false);
    } finally { expect((await handle.close(context())).ok).toBe(true); }
  });
  it("requires explicit noteref plus a unique safe target and does not guess from numbers", async () => {
    const handle = await open('<p><a epub:type="noteref" href="#fn">1</a> <a href="#fn">2</a> <a role="doc-noteref" href="#absent">3</a></p><aside epub:type="footnote" id="fn"><p>Safe note</p></aside>');
    const flow = document.createElement("div"); renderG2Content(flow, JSON.parse(JSON.stringify(handle.content!())));
    const references = Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-ref]"));
    expect(references).toHaveLength(2); expect(findEpubNotePreviewTarget(flow, references[0])?.element.textContent).toBe("Safe note");
    expect(findEpubNotePreviewTarget(flow, references[1])).toBeNull();
    const missing = flow.querySelector<HTMLElement>("[data-obe-note-unavailable]")!;
    expect(missing.textContent).toBe("3"); expect(missing.getAttribute("aria-disabled")).toBe("true");
    expect(missing.hasAttribute("data-reader-ui-interactive")).toBe(true); expect(missing.hasAttribute("data-obe-ref")).toBe(false);
    const duplicate = findEpubNotePreviewTarget(flow, references[0])!.element.cloneNode(true); flow.append(duplicate);
    expect(findEpubNotePreviewTarget(flow, references[0])).toBeNull(); expect((await handle.close(context())).ok).toBe(true);
  });
  it("keeps preview copies out of identity/search/highlight domains and never copies remote images or executable attributes", () => {
    const token = `er-${"a".repeat(32)}-1`, original = document.createElement("div"), copy = document.createElement("div");
    original.innerHTML = `<p id="source" data-section-index="0"><span class="obe-hl obe-found" data-obe-v3-highlight="x">Original</span> <span data-obe-ref="${token}">Go</span><img src="https://example.invalid/a.png" onerror="bad()"/><script>bad()</script></p>`;
    copyEpubNoteContent(original, copy);
    expect(copy.textContent).toBe("Original Go"); expect(copy.querySelector("[id],[data-section-index],[data-obe-id],[data-obe-v3-highlight],.obe-hl,.obe-found,[onerror],script,img")).toBeNull();
    expect(copy.querySelector("a")?.getAttribute("href")).toBe("#"); expect(copy.querySelector("a")?.dataset.obeRef).toBe(token);
    expect(original.querySelector("#source")).not.toBeNull();
  });
  it("publishes a note preview only after the whole copy succeeds and clears a dropped root", () => {
    const destination = document.createElement("div"), source = document.createElement("div");
    destination.textContent = "previous";
    let child = source;
    for (let depth = 0; depth < 65; depth++) child = child.appendChild(document.createElement("div"));
    expect(() => copyEpubNoteContent(source, destination)).toThrow("nesting limit");
    expect(destination.textContent).toBe("previous");
    copyEpubNoteContent(document.createElement("script"), destination);
    expect(destination.childNodes).toHaveLength(0);
  });
  it("resolves cross-file noterefs by runtime target even when another file has the same source ID", async () => {
    const handle = await open('<p><a role="doc-noteref" href="chapter-2.xhtml#same">1</a> <a href="#same">2</a></p><aside role="doc-footnote" id="same"><p>Local note</p></aside>', async zip => {
      zip.file("OEBPS/chapter-2.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Notes</title></head><body><aside role="doc-footnote" id="same"><p>Cross-file note</p></aside></body></html>');
    });
    const flow = document.createElement("div"); renderG2Content(flow, handle.content!());
    const refs = Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-ref]"));
    const target = findEpubNotePreviewTarget(flow, refs[0]); expect(target?.element.textContent).toBe("Cross-file note");
    expect(target?.element.closest<HTMLElement>("section")?.dataset.sectionIndex).toBe("1");
    expect(findEpubNotePreviewTarget(flow, refs[1])).toBeNull(); expect((await handle.close(context())).ok).toBe(true);
  });
  it("marks real parser auxiliary spine entries without removing or reordering their content", async () => {
    const handle = await open("<p>Main entry</p>", async zip => {
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace('<itemref idref="c2"/>', '<itemref idref="c2" linear="no"/>'));
    });
    const flow = document.createElement("div"); renderG2Content(flow, handle.content!());
    const sections = Array.from(flow.querySelectorAll<HTMLElement>("section[data-section-index]"));
    expect(sections).toHaveLength(2); expect(sections.map(section => section.dataset.obeEpubPrimary)).toEqual(["true", "false"]);
    expect(sections[0].textContent).toBe("Main entry"); expect(sections[1].textContent?.length).toBeGreaterThan(0);
    expect((await handle.close(context())).ok).toBe(true);
  });
  it("only treats direct or directly linked images as publisher figures", () => {
    for (const [markup, figure] of [["<img/>", true], ["<a><span/><img/></a>", true],
      ["<span><img/></span>", false], ["<a><span><img/></span></a>", false]] as const) {
      const wrapper = new DOMParser().parseFromString(`<div class="chatu">${markup}</div>`, "application/xml").documentElement;
      const node: PublicationContentNode = { kind: "element", tag: "div", children: [] };
      projectEpubPresentation(wrapper, node);
      const element = document.createElement("div"); renderEpubNodePresentation(element, node);
      expect(element.dataset.obeEpubKind === "figure", markup).toBe(figure);
    }
  });
  // These fixtures use a known 1×1 PNG. The only inline declarations permitted
  // on projected book nodes are generated numeric raster hints, not book CSS.
  function expectOnlyPixelGeometry(root: Element, count: number) {
    const styled = Array.from(root.querySelectorAll<HTMLElement>("[style]"));
    expect(styled).toHaveLength(count);
    for (const el of styled) {
      expect(el.matches('img[data-obe-epub-image="illustration"][data-obe-image-size="hinted"]')).toBe(true);
      expect(Array.from(el.style).sort().map(name => [name, el.style.getPropertyValue(name)]))
        .toEqual([["--obe-epub-image-ratio", "1"], ["--obe-epub-image-source-width", "1px"]]);
    }
  }
  it("projects centered image groups without centering prose or source notes", async () => {
    const handle = await open('<div align="center" class="image-single"><img src="chart.png" alt="" style="opacity:0;--obe-epub-image-ratio:99"/><h5>图4.1 迁移过程</h5>'
      + '<p class="tushuo">资料来源：原始报告</p></div>'
      + '<div align="left" class="image-single"><a href="#image-target"><img src="chart.png" alt=""/></a>'
      + '<h5>图4.2 左对齐图</h5><p class="tushuo">左对齐图片说明</p></div>'
      + '<div align="right" class="image-single"><a href="#image-target"><img src="chart.png" alt=""/></a>'
      + '<h5>图4.3 右对齐图</h5><p class="tushuo">右对齐图片说明</p></div>'
      + '<p id="image-target">链接目标</p><p>左对齐正文。</p>'
      + '<aside epub:type="footnote" id="note"><p>左对齐脚注。</p></aside>', addTestImage);
    const sections = handle.content!(), host = document.createElement("div"), flow = document.createElement("div"), style = document.createElement("style");
    host.className = "obe-reader-v2"; flow.style.setProperty("--obe-epub-text-align", "left"); host.append(flow); document.body.append(host);
    const css = await readFile("styles.css", "utf8");
    style.textContent = (css.match(/\.obe-reader-v2 \.obe-epub-presentation[^{}]+\{[^{}]*\}/g) ?? [])
      .filter((rule: string) => /obe-epub-align|obe-epub-figure|obe-epub-caption|p:not|p\.obe-epub-prose/.test(rule))
      .join("\n").replace("var(--obe-epub-text-align,left)", "left");
    document.head.append(style);
    try {
      renderG2Content(flow, sections);
      const section = flow.querySelector("section")!;
      const before = buildSectionTextMap(section, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      const textContent = flow.textContent;
      applyEpubPresentation(flow, readReaderPreferences({}), key => key);
      const figure = section.querySelector<HTMLElement>(".obe-epub-figure[data-obe-epub-align='center']")!;
      const image = figure.querySelector<HTMLImageElement>("img")!;
      const leftFigure = section.querySelector<HTMLElement>(".obe-epub-figure[data-obe-epub-align='left']")!;
      const rightFigure = section.querySelector<HTMLElement>(".obe-epub-figure[data-obe-epub-align='right']")!;
      const leftImage = leftFigure.querySelector<HTMLImageElement>("img")!;
      const rightImage = rightFigure.querySelector<HTMLImageElement>("img")!;
      const sourceNote = figure.querySelector<HTMLElement>("p.obe-epub-caption")!;
      const body = Array.from(section.querySelectorAll<HTMLElement>("p.obe-epub-prose"))
        .find(element => element.textContent === "左对齐正文。")!;
      const footnote = section.querySelector<HTMLElement>("[data-obe-epub-note='footnote'] p")!;
      expect(image.dataset.obeEpubImage).toBe("illustration");
      expect(leftImage.dataset.obeEpubImage).toBe("illustration"); expect(rightImage.dataset.obeEpubImage).toBe("illustration");
      expect(leftImage.parentElement?.matches("span[data-obe-ref]")).toBe(true);
      expect(figure.querySelector("h5.obe-epub-caption")?.textContent).toBe("图4.1 迁移过程");
      expect(sourceNote.textContent).toBe("资料来源：原始报告"); expect(sourceNote.classList.contains("obe-epub-prose")).toBe(false);
      expect(body.textContent).toBe("左对齐正文。"); expect(footnote.textContent).toBe("左对齐脚注。");
      expectOnlyPixelGeometry(section, 3);
      expect(section.querySelector(".shuming,.chubanshe,.image-single,[align]")).toBeNull();
      expect(getComputedStyle(figure).textAlign).toBe("center");
      expect(getComputedStyle(leftFigure).textAlign).toBe("left"); expect(getComputedStyle(rightFigure).textAlign).toBe("right");
      expect(getComputedStyle(leftImage).marginInlineStart).toBe("0px"); expect(getComputedStyle(leftImage).marginInlineEnd).toBe("auto");
      expect(getComputedStyle(rightImage).marginInlineStart).toBe("auto"); expect(getComputedStyle(rightImage).marginInlineEnd).toBe("0px");
      expect(getComputedStyle(sourceNote).textAlign).toBe("start"); expect(getComputedStyle(body).textAlign).toBe("left");
      expect(getComputedStyle(footnote).textAlign).toBe("start");
      expect(flow.textContent).toBe(textContent);
      expect(buildSectionTextMap(section, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION).text).toBe(before.text);
    } finally { style.remove(); host.remove(); expect((await handle.close(context())).ok).toBe(true); }
  });
  it("uses structural roles for linked illustrations and keeps inline images in prose", () => {
    const figure = document.createElement("figure"); figure.innerHTML = '<a href="#target"><img/></a><figcaption>Caption</figcaption>';
    const picture: PublicationContentNode = { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "diagram" };
    projectEpubPresentation(figure.querySelector("img")!, picture);
    const rendered = document.createElement("img"); renderEpubNodePresentation(rendered, picture); expect(rendered.dataset.obeEpubImage).toBe("illustration");
    const paragraph = document.createElement("p"); paragraph.innerHTML = "Text <img/> follows";
    const inline: PublicationContentNode = { kind: "image", src: "data:image/png;base64,iVBORw0KGgo=", alt: "symbol" };
    projectEpubPresentation(paragraph.querySelector("img")!, inline); renderEpubNodePresentation(rendered, inline); expect(rendered.dataset.obeEpubImage).toBe("inline");
  });
  it("localizes image failure plus alt meaning without adding canonical text, including in a note copy", async () => {
    const handle = await open('<p>Text<img src="missing.png" alt="图意"/></p>'), flow = document.createElement("div"); renderG2Content(flow, handle.content!());
    const original = flow.textContent;
    applyEpubPresentation(flow, readReaderPreferences({}), key => key === "Image unavailable" ? "图片不可用" : key);
    expect(flow.textContent).toBe(original); expect(flow.querySelector(".obe-epub-image-unavailable")?.getAttribute("aria-label")).toBe("图片不可用: 图意");
    const copy = document.createElement("div"); copyEpubNoteContent(flow, copy);
    expect(copy.querySelector(".obe-epub-image-unavailable")?.getAttribute("aria-label")).toBe("图片不可用: 图意");
    expect(copy.textContent).toBe(original); expect((await handle.close(context())).ok).toBe(true);
  });
  it("preserves only paired controlled display classes in a note copy, not arbitrary class/identity/search/highlight", () => {
    const original = document.createElement("div"), copy = document.createElement("div");
    original.innerHTML = '<span class="obe-epub-deleted publisher obe-hl obe-found" data-obe-epub-kind="deleted" id="delete-id" data-obe-v3-highlight="annotation">Deleted</span>'
      + '<span class="obe-epub-verse publisher" data-obe-epub-kind="verse">Line<br/>Next</span>'
      + '<span class="obe-epub-caption publisher" data-obe-epub-kind="caption">Caption</span>'
      + '<span class="obe-epub-deleted" data-obe-epub-kind="arbitrary">Not a controlled marker</span>';
    copyEpubNoteContent(original, copy);
    expect(copy.textContent).toBe(original.textContent);
    expect(copy.querySelectorAll(".obe-epub-deleted")).toHaveLength(1); expect(copy.querySelector(".obe-epub-verse br")).not.toBeNull();
    expect(copy.querySelector(".obe-epub-caption")?.textContent).toBe("Caption");
    expect(copy.querySelector("[id],.publisher,.obe-hl,.obe-found,[data-obe-v3-highlight]")).toBeNull();
    expect(Array.from(copy.querySelectorAll<HTMLElement>("[data-obe-epub-kind]"), element => element.dataset.obeEpubKind)).toEqual(["deleted", "verse", "caption"]);
  });
  it("adds one always-available zero-text linked-illustration control outside the link without changing canonical/locator", () => {
    const flow = document.createElement("div"), token = `er-${"c".repeat(32)}-1`;
    flow.innerHTML = `<section data-section-index="0"><p><span data-obe-ref="${token}"><img src="data:image/png;base64,iVBORw0KGgo=" data-obe-epub-image="illustration"/></span></p><p data-obe-id="${token}">Target text</p></section>`;
    document.body.append(flow); const section = flow.querySelector("section")!, before = buildSectionTextMap(section, "chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
    const previous = captureEpubTextLocatorAt(before, 0, 6, "highlight");
    const noisyIcon = (element: HTMLElement) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), title = document.createElementNS("http://www.w3.org/2000/svg", "title");
      title.textContent = "UI icon label must not enter the book"; svg.append(title); element.append(svg);
    };
    applyEpubPresentation(flow, readReaderPreferences({}), key => key, noisyIcon); applyEpubPresentation(flow, readReaderPreferences({}), key => key, noisyIcon);
    const buttons = flow.querySelectorAll<HTMLButtonElement>("button[data-obe-epub-open-image]"); expect(buttons).toHaveLength(1);
    const button = buttons[0], reference = flow.querySelector("[data-obe-ref]")!, image = flow.querySelector("img")!;
    expect(reference.contains(button)).toBe(false); expect(reference.nextSibling).toBe(button); expect(button.textContent).toBe(""); expect(button.hidden).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("View large image"); expect(button.querySelector("svg")).not.toBeNull();
    expect(findEpubImageViewerTarget(flow, button)).toBe(image);
    const after = buildSectionTextMap(section, "chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
    expect(after.text).toBe(before.text); expect(captureEpubTextLocatorAt(after, 0, 6, "highlight")).toEqual(previous);
    const noteCopy = document.createElement("div"); copyEpubNoteContent(section, noteCopy); expect(noteCopy.querySelector("button,[data-obe-epub-open-image]")).toBeNull();
  });
  it.each([
    { layout: "body", body: '<a href="#target"><img src="linked.png" alt="Linked test"/></a>', role: "inline" },
    { layout: "prose", body: '<p>Before <a href="#target"><img src="linked.png" alt="Linked test"/></a> after.</p>', role: "inline" },
    { layout: "illustration", body: '<p><a href="#target"><img src="linked.png" alt="Linked test"/></a></p>', role: "illustration" },
  ])("F12 gives the real parsed safe-linked $layout image an independent control without reclassifying it", async ({ body, role }) => {
    const handle = await open(body + '<p id="target">Linked target 📚</p>', async zip => {
      zip.file("OEBPS/linked.png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=", { base64: true });
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="linked" href="linked.png" media-type="image/png"/></manifest>'));
    });
    const sections = handle.content!(), flow = document.createElement("div");
    renderG2Content(flow, sections); document.body.append(flow);
    const section = flow.querySelector("section")!, image = section.querySelector<HTMLImageElement>("img")!;
    const reference = image.closest<HTMLElement>("[data-obe-ref]")!;
    expect(reference.getAttribute("role")).toBe("link"); expect(reference.tabIndex).toBe(0);
    expect(image.dataset.obeEpubImage).toBe(role);
    const refToken = reference.dataset.obeRef, before = buildSectionTextMap(section, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const locator = captureEpubTextLocatorAt(before, before.text.indexOf("Linked target"), before.text.indexOf("Linked target") + 6, "highlight")!;
    const identities = Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-id],[data-obe-ref]"), element => [element.dataset.obeId, element.dataset.obeRef]);
    applyEpubPresentation(flow, readReaderPreferences({}), key => key);
    applyEpubPresentation(flow, readReaderPreferences({}), key => key);
    const buttons = flow.querySelectorAll<HTMLButtonElement>("button[data-obe-epub-open-image]");
    expect(buttons).toHaveLength(1);
    const button = buttons[0];
    expect(reference.contains(button)).toBe(false); expect(reference.nextSibling).toBe(button);
    expect(button.hidden).toBe(false); expect(button.tabIndex).toBe(0); expect(button.textContent).toBe("");
    expect(button.getAttribute("aria-label")).toBe("View large image"); expect(findEpubImageViewerTarget(flow, button)).toBe(image);
    expect(image.dataset.obeEpubImage).toBe(role); expect(reference.dataset.obeRef).toBe(refToken);
    expect(Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-id],[data-obe-ref]"), element => [element.dataset.obeId, element.dataset.obeRef])).toEqual(identities);
    const after = buildSectionTextMap(section, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    expect(after.text).toBe(before.text); expect(captureEpubTextLocatorAt(after, locator.payload.range.start, locator.payload.range.end, "highlight")).toEqual(locator);
    expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact" } });
    expect((await handle.close(context())).ok).toBe(true);
  });
  it.each(["inline", "illustration"])("rejects cloned/old-flow %s controls and never rebinds an old control to a replaced image", (role) => {
    const token = `er-${"d".repeat(32)}-1`, flow = document.createElement("div");
    flow.innerHTML = `<p><span data-obe-ref="${token}"><img src="data:image/png;base64,iVBORw0KGgo=" data-obe-epub-image="${role}"/></span></p>`; document.body.append(flow);
    applyEpubPresentation(flow, readReaderPreferences({}), key => key); const oldButton = flow.querySelector<HTMLButtonElement>("button")!, original = flow.querySelector("img")!;
    const clone = flow.cloneNode(true) as HTMLElement; document.body.append(clone);
    expect(findEpubImageViewerTarget(clone, clone.querySelector("button")!)).toBeNull(); expect(findEpubImageViewerTarget(clone, oldButton)).toBeNull();
    const replacement = original.cloneNode() as HTMLImageElement; original.replaceWith(replacement);
    expect(findEpubImageViewerTarget(flow, oldButton)).toBeNull(); applyEpubPresentation(flow, readReaderPreferences({}), key => key);
    expect(oldButton.isConnected).toBe(false); expect(flow.querySelectorAll("button")).toHaveLength(1);
    expect(findEpubImageViewerTarget(flow, flow.querySelector("button")!)).toBe(replacement);
    flow.remove(); expect(findEpubImageViewerTarget(flow, flow.querySelector("button")!)).toBeNull();
  });
  it("does not add a second action to unlinked inline or illustration images", () => {
    const flow = document.createElement("div");
    flow.innerHTML = '<p>Inline <img src="data:image/png;base64,iVBORw0KGgo=" data-obe-epub-image="inline"/></p><p><img src="data:image/png;base64,iVBORw0KGgo=" data-obe-epub-image="illustration"/></p>';
    applyEpubPresentation(flow, readReaderPreferences({}), key => key); expect(flow.querySelector("button")).toBeNull();
  });
  it("projects the chapter lead and titled chart structure used by the reported EPUB without capturing adjacent prose", async () => {
    const handle = await open('<h2>4<br/>章名</h2><p class="kaiti right" style="position:fixed">地点，1999.8~1999.12</p>'
      + '<section epub:type="epigraph">题记<p>题记引文</p></section><p>正文📚</p>'
      + '<div class="chatu publisher-only"><h5 class="sigil_not_in_toc">股票年度涨幅</h5><img alt="Chart" src="chart.png"/></div>'
      + '<p class="kaiti right">后续正文</p><div class="chatu"><img alt="Photo" src="chart.png"/><p class="tushuo">图片说明</p></div>'
      + '<table><caption>真实表格</caption><tr><td>项目</td></tr></table>', addTestImage);
    const sections = handle.content!(), flow = document.createElement("div");
    renderG2Content(flow, JSON.parse(JSON.stringify(sections)));
    const section = flow.querySelector("section")!;
    expect(section.querySelector("h2 + .obe-epub-chapter-lead")?.textContent).toBe("地点，1999.8~1999.12");
    expect(section.querySelector(".obe-epub-epigraph > p")?.classList.contains("obe-epub-prose")).toBe(false);
    expect(Array.from(section.querySelectorAll(".obe-epub-prose"), node => node.textContent)).toEqual(["正文📚", "后续正文"]);
    const figure = section.querySelector("div.obe-epub-figure")!;
    expect(figure.querySelector("h5.obe-epub-caption")?.textContent).toBe("股票年度涨幅");
    expect(figure.querySelector("img")?.dataset.obeEpubImage).toBe("illustration");
    expect(section.querySelector('img[data-obe-epub-image="illustration"] + p.obe-epub-caption')?.textContent).toBe("图片说明");
    expect(section.querySelector("table.obe-epub-table > caption.obe-epub-caption")?.textContent).toBe("真实表格");
    expectOnlyPixelGeometry(section, 2);
    expect(section.querySelector(".chatu,.kaiti,.right,.publisher-only,.sigil_not_in_toc,.tushuo")).toBeNull();

    const previous = section.cloneNode(true) as HTMLElement;
    const epigraph = previous.querySelector(".obe-epub-epigraph")!;
    epigraph.replaceWith(...Array.from(epigraph.childNodes));
    const oldMap = buildSectionTextMap(previous, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const currentMap = buildSectionTextMap(section, sections[0].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    expect(currentMap.text).toBe(oldMap.text);
    const start = oldMap.text.indexOf("正文📚");
    const locator = captureEpubTextLocatorAt(oldMap, start, start + "正文📚".length, "highlight")!;
    expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact" } });
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("keeps semantic and legacy image note markers in the note action, without hiding real linked-image controls", async () => {
    const handle = await open('<p><a epub:type="noteref" href="#note"><img alt="Semantic marker" src="chart.png"/></a></p>'
      + '<p>正文<span class="sbiao"><span><a href="#note"><img alt="Legacy marker" src="chart.png"/></a></span></span>'
      + '<sup><a href="#note"><img alt="Superscript marker" src="chart.png"/></a></sup>'
      + '<a href="#note"><img alt="Inline illustration" src="chart.png"/></a>末尾</p>'
      + '<p><a href="#note"><img alt="Block illustration" src="chart.png"/></a></p>'
      + '<aside id="note" epub:type="footnote"><p>注释内容</p></aside>', addTestImage);
    const flow = document.createElement("div"); document.body.append(flow);
    renderG2Content(flow, JSON.parse(JSON.stringify(handle.content!())));
    applyEpubPresentation(flow, readReaderPreferences({}), key => key);
    applyEpubPresentation(flow, readReaderPreferences({}), key => key);
    const images = Array.from(flow.querySelectorAll("img"));
    expect(images.map(image => image.dataset.obeEpubImage)).toEqual(["marker", "marker", "marker", "inline", "illustration"]);
    const typedRef = images[0].closest<HTMLElement>("[data-obe-ref]")!;
    expect(findEpubNotePreviewTarget(flow, typedRef)?.element.textContent).toBe("注释内容");
    expect(images[1].closest(".obe-epub-note-marker")).not.toBeNull();
    for (const image of images.slice(0, 3)) expect(image.closest("[data-obe-ref]")?.nextElementSibling?.hasAttribute("data-obe-epub-open-image")).not.toBe(true);
    const controls = Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-epub-open-image]"));
    expect(controls.map(control => findEpubImageViewerTarget(flow, control))).toEqual(images.slice(3));
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("leaves EPUB 2 note links and decorative images out of the viewer, not every empty-alt plate", async () => {
    const handle = await open('<p>甲<a class="footnote" href="#target"><img src="chart.png" alt=""/></a>乙</p>'
      + '<ol><li id="target">说明</li></ol><p><a href="#target"><img role="presentation" src="chart.png"/></a></p>'
      + '<p><span aria-hidden="true"><img src="chart.png"/></span></p>'
      + '<p><a class="figure" href="#target"><img src="chart.png" alt=""/></a></p>'
      + '<p><a role="doc-backlink" href="#target"><img src="chart.png" alt="Back"/></a></p>', addTestImage);
    try {
      const flow = document.createElement("div"); document.body.append(flow);
      renderG2Content(flow, handle.content!()); applyEpubPresentation(flow, readReaderPreferences({}), key => key);
      const images = Array.from(flow.querySelectorAll("img"));
      expect(images.map(image => image.dataset.obeEpubImage)).toEqual(["marker", "decorative", "decorative", "illustration", "marker"]);
      const ref = images[0].closest<HTMLElement>("[data-obe-ref]")!;
      expect(ref.getAttribute("role")).toBe("link"); expect(ref.tabIndex).toBe(0);
      expect(flow.querySelector(`[data-obe-id="${ref.dataset.obeRef}"]`)?.textContent).toBe("说明");
      expect(ref.parentElement!.textContent).toBe("甲乙"); expect(ref.parentElement!.querySelector("button")).toBeNull();
      const controls = flow.querySelectorAll<HTMLButtonElement>("button[data-obe-epub-open-image]");
      expect(controls).toHaveLength(1); expect(findEpubImageViewerTarget(flow, controls[0])).toBe(images[3]);
    } finally { expect((await handle.close(context())).ok).toBe(true); }
  });

  it("rejects forged presentation CSS metadata atomically", () => {
    const section = { sourceHref: "book.xhtml", text: "", nodes: [{ kind: "element", tag: "p", children: [], epubPresentation: { kind: "javascript:evil", style: "bad" } }] } as unknown as PublicationContentSection;
    const root = document.createElement("div"); root.textContent = "keep";
    expect(() => renderG2Content(root, [section])).toThrow("unsafe EPUB presentation"); expect(root.textContent).toBe("keep");
  });
});
