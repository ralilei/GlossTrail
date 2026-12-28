// @ts-ignore Vitest runs on Node; this project does not include Node ambient types.
import { readFile } from "node:fs/promises";
// @ts-ignore This test uses a separate JavaScript realm without adding Node ambient types.
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { createPublicationService } from "../src/data/publication-service";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import {
  createDomainError, epubImagePointHints, epubMemberToHref, EPUB_TEXT_NORMALIZATION, errorResult, okResult, validateEpubTextLocator,
  type EpubSelectionPayload, type OperationContext, type PublicationSourceRef, type Result, type TypedEpubTextLocator,
} from "../src/data/contracts";
import { indexProjectedEpubText, buildSectionTextMap, captureEpubTextLocator, captureEpubTextLocatorAt, rangeForEpubTextLocation } from "../src/anchor";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { PublicationContentNode, PublicationContentSection, PublicationHandle } from "../src/data/publication-contracts";

const source: PublicationSourceRef = { sourceId: "book-1", format: "epub", relativePath: "library/book-1.epub" };
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "epub-test", generation: 0, signal });
const bytes = new Uint8Array(await readFile("tests/fixtures/epub-basic-zh-en.epub"));
const shaOf = async (data: Uint8Array): Promise<string> => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");
const expectedSha256 = await shaOf(bytes);
const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII=";
const pixelPng = () => Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
const jpegSegment = (marker: number, payload: readonly number[]) => {
  const length = payload.length + 2;
  return [0xff, marker, length >>> 8, length & 0xff, ...payload];
};
const jpegRaster = (width: number, height: number, orientation: number) => Uint8Array.from([
  0xff, 0xd8,
  ...jpegSegment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 42, 0, 8, 0, 0, 0,
    1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]),
  ...jpegSegment(0xc0, [8, height >>> 8, height & 0xff, width >>> 8, width & 0xff, 1, 1, 0x11, 0]),
  ...jpegSegment(0xda, [1, 1, 0, 0, 63, 0]), 0x31, 0xff, 0x00, 0x32, 0xff, 0xd9,
]);
const nodesWithTag = (nodes: readonly PublicationContentNode[], tag: string): PublicationContentNode[] =>
  nodes.flatMap((node) => node.kind === "element"
    ? [...(node.tag === tag ? [node] : []), ...nodesWithTag(node.children, tag)] : []);
const vault = (data = bytes): VaultAdapter => ({
  exists: vi.fn<VaultAdapter["exists"]>(async (_path, ctx) => okResult(ctx.operationId, true)),
  read: vi.fn(async (_path, ctx) => okResult(ctx.operationId, data)),
} as unknown as VaultAdapter);

// This is the renderer-equivalent allowlisted DOM, independent of the adapter's private map.
const sectionMap = (section: PublicationContentSection, rootTag = "section") => {
  const root = document.createElement(rootTag);
  const append = (parent: Element, nodes: readonly PublicationContentNode[]) => {
    for (const node of nodes) {
      if (node.kind === "text") parent.appendChild(document.createTextNode(node.text));
      else {
        const element = document.createElement(node.kind === "image" ? "img" : node.tag);
        parent.appendChild(element);
        if (node.kind === "element") append(element, node.children);
      }
    }
  };
  append(root, section.nodes);
  return buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
};
const chapterXml = (body: string) => '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>' + body + '</body></html>';
const contentZip = async (body: string) => {
  const zip = await JSZip.loadAsync(bytes);
  zip.file("OEBPS/chapter-1.xhtml", chapterXml(body));
  return zip;
};
const addNavigation = async (zip: JSZip, toc: string, pages = "") => {
  const opf = await zip.file("OEBPS/content.opf")!.async("string");
  zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest>'));
  zip.file("OEBPS/nav.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>'
    + '<nav epub:type="toc"><ol>' + toc + '</ol></nav>'
    + (pages ? '<nav epub:type="page-list"><ol>' + pages + '</ol></nav>' : "") + '</body></html>');
};
const openZip = async (zip: JSZip, ctx = context()): Promise<PublicationHandle> => {
  const data = await zip.generateAsync({ type: "uint8array" });
  const result = await new EpubPublicationAdapter(vault(data)).open(source, ctx);
  expect(result, result.ok ? "" : String(result.error.cause)).toMatchObject({ ok: true });
  if (!result.ok) throw new Error("EPUB open failed");
  return result.value;
};
const selectionFor = (locator: TypedEpubTextLocator, purpose: "highlight" | "resume" = "highlight") => ({
  format: "epub" as const,
  payload: { ...locator.payload, sourceId: source.sourceId, generation: 0, purpose } satisfies EpubSelectionPayload,
});
const currentLocator = (handle: PublicationHandle, exact: string, purpose: "highlight" | "resume" = "highlight") => {
  const section = handle.content!()[0];
  const map = sectionMap(section);
  const start = exact ? map.text.indexOf(exact) : map.text.length;
  const locator = captureEpubTextLocatorAt(map, start, start + exact.length, purpose);
  if (!locator) throw new Error("test locator capture failed");
  return locator;
};

describe("G2 EPUB publication adapter", () => {
  it("indexes projected text identically to the real DOM mapper, without a second DOM", () => {
    const nodes: PublicationContentNode[] = [{ kind: "element", tag: "div", children: [
      { kind: "element", tag: "p", children: [{kind:"text",text:"a\r\nb\rc\u00a0📚"}, {kind:"element",tag:"br",children:[]}] },
      { kind: "element", tag: "blockquote", children: [{kind:"element",tag:"br",children:[]}] },
      { kind: "element", tag: "p", children: [{kind:"image",src:"unused",alt:"not locator text"}] },
      { kind: "element", tag: "p", children: [{kind:"text",text:"  "}] },
    ] }];
    const section = { nodes, sourceHref:"chap.xhtml", text:"not the canonical text" };
    const dom = sectionMap(section), projected = indexProjectedEpubText(nodes, section.sourceHref);
    expect(projected.text).toBe(dom.text);
    expect(projected.text).toBe("a\nb\nc 📚\n\n\n  \n\n");
    for (let i = 0; i <= dom.text.length; i++) expect(captureEpubTextLocatorAt(projected,i,i,"resume"))
      .toEqual(captureEpubTextLocatorAt(dom,i,i,"resume"));
  });

  it("inspects fixture bytes and Vault source without exposing parser values", async () => {
    const storage = vault();
    const adapter = new EpubPublicationAdapter(storage);
    const inspected = await adapter.inspectBytes(bytes, context());
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.value.format).toBe("epub");
    expect(inspected.value.title.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(inspected.value))).toEqual(inspected.value);
    expect(await adapter.inspect(source, context())).toEqual(inspected);
    expect(storage.read).toHaveBeenCalledWith("ob-ebook/library/book-1.epub", expect.anything());
  });

  it("verifies SHA at open and exposes serializable TOC and allowlisted spine", async () => {
    const adapter = new EpubPublicationAdapter(vault());
    const service = createPublicationService("create", { adapters: [adapter] });
    expect(service.ok).toBe(true);
    if (!service.ok) return;
    const opened = await service.value.open(source, context(), { expectedSha256 });
    expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
    if (!opened.ok) return;
    const handle = opened.value;
    expect(handle.metadata().format).toBe("epub");
    expect(handle.navigation().entries.length).toBeGreaterThan(0);
    expect(handle.navigation().entries[0].kind).toBe("toc");
    expect(handle.navigation().entries[0].isSectionFallback).toBe(true);
    expect(handle.navigation().entries[0].sectionIndex).toBe(0);
    expect(JSON.parse(JSON.stringify(handle.navigation()))).toEqual(handle.navigation());
    const sections = handle.content?.();
    expect(sections?.length).toBeGreaterThan(0);
    expect(sections?.some((section) => /[一-鿿]/.test(section.text))).toBe(true);
    expect(sections?.some((section) => nodesWithTag(section.nodes, "h1").length > 0)).toBe(true);
    expect(sections?.some((section) => nodesWithTag(section.nodes, "p").length > 0)).toBe(true);
    expect(sections?.some((section) => nodesWithTag(section.nodes, "li").length > 0)).toBe(true);
    expect(JSON.parse(JSON.stringify(sections))).toEqual(sections);
    expect(await handle.search("word", context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await handle.captureLocator({ format: "epub", payload: {} }, context())).toMatchObject({ ok: false });
    expect(await handle.resolveLocator({ kind: "epub-text", payload: {} }, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect((await handle.close(context())).ok).toBe(true);
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("skips whole-source digest on ordinary open but verifies explicit SHA", async () => {
    const adapter = new EpubPublicationAdapter(vault());
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const opened = await adapter.open(source, context());
      expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
      expect(digest).not.toHaveBeenCalled();
      if (opened.ok) expect((await opened.value.close(context())).ok).toBe(true);
      const changed = await adapter.open(source, context(), { expectedSha256: "0".repeat(64) });
      expect(changed).toMatchObject({ ok: false, error: { code: "source-changed" } });
      expect(digest).toHaveBeenCalledOnce();
    } finally { digest.mockRestore(); }
  });

  it("rejects changed source, invalid SHA, unsafe paths and malformed bytes", async () => {
    const storage = vault();
    const adapter = new EpubPublicationAdapter(storage);
    const missing = await adapter.open(source, context(), { expectedSha256: "wrong" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("invalid-input");
    const changed = await adapter.open(source, context(), { expectedSha256: "0".repeat(64) });
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.error.code).toBe("source-changed");
    const escaped = await adapter.inspect({ ...source, relativePath: "../private.epub" }, context());
    expect(escaped.ok).toBe(false);
    expect(storage.read).toHaveBeenCalledTimes(1);
    const malformed = await adapter.inspectBytes(new Uint8Array([1, 2, 3]), context());
    expect(malformed.ok).toBe(false);
    const malformedOpen = await new EpubPublicationAdapter(vault(new Uint8Array([1, 2, 3])))
      .open(source, context(), { expectedSha256: await shaOf(new Uint8Array([1, 2, 3])) });
    expect(malformedOpen.ok).toBe(false);
    const brokenZip = await JSZip.loadAsync(bytes);
    brokenZip.remove("META-INF/container.xml");
    const broken = new Uint8Array(await brokenZip.generateAsync({ type: "uint8array" }));
    const brokenResult = await adapter.inspectBytes(broken, context());
    expect(brokenResult.ok).toBe(false);
    const incompleteZip = await JSZip.loadAsync(bytes);
    incompleteZip.remove("OEBPS/chapter-2.xhtml");
    const incomplete = new Uint8Array(await incompleteZip.generateAsync({ type: "uint8array" }));
    const incompleteResult = await adapter.inspectBytes(incomplete, context());
    expect(incompleteResult.ok).toBe(false);
  });

  it("normalizes a real EPUB TOC into navigable spine indices", async () => {
    const zip = await JSZip.loadAsync(bytes);
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>",
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest>'));
    zip.file("OEBPS/nav.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" '
      + 'xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>'
      + '<li><a href="chapter-2.xhtml">Second chapter</a></li></ol></nav></body></html>');
    const altered = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    const opened = await new EpubPublicationAdapter(vault(altered)).open(source, context(), {
      expectedSha256: await shaOf(altered),
    });
    expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
    if (!opened.ok) return;
    expect(opened.value.navigation().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Second chapter", kind: "toc", sectionIndex: 1, availability: "available" }),
    ]));
    expect((await opened.value.close(context())).ok).toBe(true);
  });

  it("releases each parsed chapter body before loading the next, retaining independently usable reader content", async () => {
    const parsedDocs: Document[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      const doc = originalParse.call(this, text, type);
      if (type === "application/xhtml+xml" || type === "text/html") parsedDocs.push(doc);
      return doc;
    });
    try {
      const result = await new EpubPublicationAdapter(vault()).open(source, context(), { expectedSha256 });
      if (!result.ok) throw new Error(result.error.message);
      const sections = result.value.content!();
      expect(sections.length).toBeGreaterThan(1);
      expect(parsedDocs).toHaveLength(sections.length);
      expect(parsedDocs.map((doc) => doc.body?.childNodes.length ?? 0)).toEqual(sections.map(() => 0));
      const flow = document.createElement("div"); renderG2Content(flow, sections);
      expect(flow.children.length).toBe(sections.length); expect(flow.textContent?.trim()).toBeTruthy();
      expect(await shaOf(bytes)).toBe(expectedSha256);
      expect((await result.value.close(context())).ok).toBe(true);
    } finally { parseSpy.mockRestore(); }
  });

  it("preserves rich text and a fixture-embedded raster image without leaking unsafe markup or URLs", async () => {
    const zip = await JSZip.loadAsync(bytes);
    zip.file("OEBPS/images/pixel.png", pixelPng());
    zip.file("OEBPS/images/fake.png", '<svg xmlns="http://www.w3.org/2000/svg"><script>badSvg</script></svg>');
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>",
      '<item id="pixel" href="images/pixel.png" media-type="image/png"/>'
      + '<item id="fake" href="images/fake.png" media-type="image/png"/></manifest>'));
    const chapter = await zip.file("OEBPS/chapter-1.xhtml")!.async("string");
    zip.file("OEBPS/chapter-1.xhtml", chapter.replace("</body>",
      '<script>evilScriptToken</script><style>evilStyleToken</style><template>evilTemplateToken</template>'
      + '<p onclick="evilClickToken">safe &amp; plain <em>gentle</em> <strong>bold</strong>'
      + '<a href="https://evil.invalid/link" onmouseover="evilHoverToken">safe link</a></p>'
      + '<img src="images/pixel.png" alt="Local pixel" onerror="evilImageToken"/>'
      + '<img src="https://evil.invalid/tracker.png"/>'
      + '<img src="data:image/png;base64,aGVsbG8="/>'
      + '<img src="images/fake.png"/><svg xmlns="http://www.w3.org/2000/svg"><text>badSvg</text></svg>'
      + '</body>'));
    const altered = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    const opened = await new EpubPublicationAdapter(vault(altered)).open(source, context(), {
      expectedSha256: await shaOf(altered),
    });
    expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
    if (!opened.ok) return;
    const section = opened.value.content?.()[0];
    expect(section).toBeDefined();
    if (!section) return;
    expect(nodesWithTag(section.nodes, "em")).toEqual(expect.arrayContaining([
      { kind: "element", tag: "em", children: [{ kind: "text", text: "gentle" }], epubPresentation: { language: "zh" } },
    ]));
    expect(nodesWithTag(section.nodes, "strong")).toHaveLength(1);
    const richParagraph = nodesWithTag(section.nodes, "p").find((node) =>
      JSON.stringify(node).includes("gentle"));
    expect(richParagraph?.kind).toBe("element");
    if (richParagraph?.kind !== "element") return;
    const emphasis = richParagraph.children.findIndex((node) => node.kind === "element" && node.tag === "em");
    expect(emphasis).toBeGreaterThanOrEqual(0);
    expect(richParagraph.children[emphasis + 1]).toEqual({ kind: "text", text: " " });
    expect(richParagraph.children[emphasis + 2]).toMatchObject({ kind: "element", tag: "strong" });
    expect(section.text).toContain("gentle bold");
    expect(section.text).toContain("safe & plain");
    expect(section.nodes.filter((node) => node.kind === "image")).toEqual([
      { kind: "image", src: `data:image/png;base64,${pngBase64}`, alt: "Local pixel", width: 1, height: 1,
        imageCfiPath: "/6/2!/4/26", epubPresentation: { language: "zh", image: "inline" } },
    ]);
    const serialized = JSON.stringify(section);
    expect(JSON.parse(serialized)).toEqual(section);
    expect(serialized).not.toMatch(/evilScriptToken|evilStyleToken|evilTemplateToken|evilClickToken|evilHoverToken|evilImageToken|badSvg|evil\.invalid|aGVsbG8|<p|<svg|onerror|onclick|\"href\":/);
    expect((await opened.value.close(context())).ok).toBe(true);
  });

  it("projects bounded JPEG dimensions after applying a proved EXIF orientation", async () => {
    const zip = await contentZip('<p><img src="images/plate.jpg" alt="portrait plate"/></p>');
    zip.file("OEBPS/images/plate.jpg", jpegRaster(1200, 800, 6));
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>",
      '<item id="plate" href="images/plate.jpg" media-type="image/jpeg"/></manifest>'));
    const opened = await openZip(zip);
    const findImage = (nodes: readonly PublicationContentNode[]): Extract<PublicationContentNode, { kind: "image" }> | undefined => {
      for (const node of nodes) {
        if (node.kind === "image") return node;
        if (node.kind === "element") {
          const nested = findImage(node.children);
          if (nested) return nested;
        }
      }
      return undefined;
    };
    const image = opened.content!().map(section => findImage(section.nodes)).find(Boolean);
    expect(image).toMatchObject({ kind: "image", alt: "portrait plate", width: 800, height: 1200 });
    if (image) expect(image.src).toMatch(/^data:image\/jpeg;base64,/);
    expect((await opened.close(context())).ok).toBe(true);
  });

  it.each(["open", "inspect"] as const)("%s reports only proved source absence and performs no read/hash", async (method) => {
    const storage = vault();
    vi.mocked(storage.exists).mockImplementationOnce(async (_path, ctx) => okResult(ctx.operationId, false));
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const adapter = new EpubPublicationAdapter(storage);
      const result = method === "open" ? await adapter.open(source, context(), { expectedSha256 }) : await adapter.inspect(source, context());
      expect(result).toMatchObject({ ok: false, error: { code: "missing", userAction: "repair" } });
      expect(storage.exists).toHaveBeenCalledWith("ob-ebook/library/book-1.epub", expect.anything());
      expect(storage.read).not.toHaveBeenCalled(); expect(digest).not.toHaveBeenCalled();
    } finally { digest.mockRestore(); }
  });

  it.each(["exists-error", "exists-throw", "read-error", "read-throw", "deleted-after-exists"])("does not misdiagnose %s as source absence", async (boundary) => {
    const storage = vault(); const injected = errorResult<never>(context().operationId, createDomainError("failed", { message: "V3 file missing: parser container is missing" }));
    if (boundary === "exists-error") vi.mocked(storage.exists).mockResolvedValueOnce(injected);
    if (boundary === "exists-throw") vi.mocked(storage.exists).mockRejectedValueOnce(new Error("file missing"));
    if (boundary === "read-error" || boundary === "deleted-after-exists") vi.mocked(storage.read).mockResolvedValueOnce(injected);
    if (boundary === "read-throw") vi.mocked(storage.read).mockRejectedValueOnce(new Error("file missing"));
    const result = await new EpubPublicationAdapter(storage).open(source, context(), { expectedSha256 });
    expect(result).toMatchObject({ ok: false, error: { code: "failed" } });
    if (boundary.endsWith("error") || boundary === "deleted-after-exists") expect(result).toBe(injected);
    expect(storage.read).toHaveBeenCalledTimes(boundary.startsWith("exists") ? 0 : 1);
  });

  it.each([null, { ok: true, value: "false", operationId: "epub-test" }, { ok: true, value: false, operationId: "foreign-op" }])("fails closed on malformed existence proof %j", async (proof) => {
    const storage = vault(); vi.mocked(storage.exists).mockResolvedValueOnce(proof as unknown as Result<boolean>);
    expect(await new EpubPublicationAdapter(storage).open(source, context(), { expectedSha256 })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("cancels after existence lookup without reading and captures source/context for native I/O", async () => {
    const storage = vault(); const controller = new AbortController();
    vi.mocked(storage.exists).mockImplementationOnce(async (_path, ctx) => { controller.abort(); return okResult(ctx.operationId, true); });
    expect(await new EpubPublicationAdapter(storage).open(source, context(controller.signal), { expectedSha256 })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(storage.read).not.toHaveBeenCalled();
    const capturedStorage = vault(); const sourceInput = { ...source }; const contextInput = context();
    vi.mocked(capturedStorage.exists).mockImplementationOnce(async (_path, ctx) => {
      sourceInput.relativePath = "library/foreign.epub"; contextInput.operationId = "mutated";
      return okResult(ctx.operationId, true);
    });
    const opened = await new EpubPublicationAdapter(capturedStorage).open(sourceInput, contextInput, { expectedSha256 });
    expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
    expect(capturedStorage.read).toHaveBeenCalledWith("ob-ebook/library/book-1.epub", expect.objectContaining({ operationId: "epub-test" }));
    if (opened.ok) expect((await opened.value.close(context())).ok).toBe(true);
  });

  it("honors cancellation before and after Vault reads and propagates errors", async () => {
    const controller = new AbortController();
    controller.abort();
    const storage = vault();
    const adapter = new EpubPublicationAdapter(storage);
    const stopped = await adapter.open(source, context(controller.signal), { expectedSha256 });
    expect(stopped.ok).toBe(false);
    if (!stopped.ok) expect(stopped.error.code).toBe("cancelled");
    expect(storage.read).not.toHaveBeenCalled();
    const later = new AbortController();
    const slowVault = vault();
    vi.mocked(slowVault.read).mockImplementationOnce(async (_path, ctx) => {
      later.abort();
      return okResult(ctx.operationId, bytes);
    });
    const aborted = await new EpubPublicationAdapter(slowVault).open(source, context(later.signal), { expectedSha256 });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe("cancelled");
    const duringParse = new AbortController();
    const pendingInspection = adapter.inspectBytes(bytes, context(duringParse.signal));
    queueMicrotask(() => duringParse.abort());
    const cancelledInspection = await pendingInspection;
    expect(cancelledInspection.ok).toBe(false);
    if (!cancelledInspection.ok) expect(cancelledInspection.error.code).toBe("cancelled");
    const errorVault = vault();
    vi.mocked(errorVault.read).mockImplementationOnce(async (_path, ctx) => errorResult(ctx.operationId, {
      code: "missing", retryable: false,
    }));
    const failed = await new EpubPublicationAdapter(errorVault).inspect(source, context());
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe("missing");
  });
});

describe("read-only EPUB cover capability", () => {
  const coverZip = async (
    manifest = '<item id="cover" href="images/pixel.png" media-type="image/png" properties="cover-image"/>',
    metadata = "",
  ) => {
    const zip = await JSZip.loadAsync(bytes);
    zip.file("OEBPS/images/pixel.png", pixelPng());
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", manifest + "</manifest>")
      .replace("</metadata>", metadata + "</metadata>"));
    return zip;
  };
  const readCoverZip = async (zip: JSZip, ctx = context()) =>
    new EpubPublicationAdapter(vault(await zip.generateAsync({ type: "uint8array" }))).readCover(source, ctx);
  const expectedCover = okResult(context().operationId, `data:image/png;base64,${pngBase64}`);

  it("checks late covers against the pinned bytes even across a same-size replacement", async () => {
    const original = await (await coverZip()).generateAsync({ type: "uint8array" });
    const changed = original.slice();
    changed[changed.length - 1] ^= 1;
    const fingerprint = { byteSize: original.length, sha256: await shaOf(original) };
    const adapter = new EpubPublicationAdapter(vault(original));
    const expected = { ...fingerprint };
    const reading = adapter.readCover(source, context(), expected);
    expected.sha256 = await shaOf(changed);
    expect(await reading).toEqual(expectedCover);
    const replaced = new EpubPublicationAdapter(vault(changed));
    expect(await replaced.readCover(source, context(), fingerprint)).toMatchObject({ok: false, error: {code: "conflict"}});
    expect(await adapter.readCover(source, context(), { ...fingerprint, byteSize: original.length + 1 }))
      .toMatchObject({ok: false, error: {code: "conflict"}});
  });
  it("reads only the EPUB byte window and admits a case-equivalent registered cover digest", async () => {
    const epub = await (await coverZip()).generateAsync({ type: "uint8array" });
    const padded = new Uint8Array(epub.byteLength + 4).fill(255);
    padded.set(epub, 2);
    const adapter = new EpubPublicationAdapter(vault(padded.subarray(2, -2)));
    const proof = { byteSize: epub.byteLength, sha256: (await shaOf(epub)).toUpperCase() };
    expect(await adapter.readCover(source, context(), proof)).toEqual(expectedCover);
    expect(await adapter.readCover(source, context(), { ...proof, sha256: " " + proof.sha256 }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("refuses an invalid late-cover proof before any Vault I/O", async () => {
    const storage = vault(bytes);
    const adapter = new EpubPublicationAdapter(storage);
    expect(await adapter.readCover(source, context(), {sha256: "bad", byteSize: bytes.length}))
      .toMatchObject({ok: false, error: {code: "invalid-input"}});
    expect(storage.exists).not.toHaveBeenCalled();
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("checks a requested source fingerprint before exposing a valid image", async () => {
    const archive = await (await coverZip()).generateAsync({ type: "uint8array" });
    const storage = vault(archive), adapter = new EpubPublicationAdapter(storage);
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(archive))), byte =>
      byte.toString(16).padStart(2, "0")).join("");
    const expected = { sha256, byteSize: archive.byteLength };
    expect(await adapter.readCover(source, context(), expected)).toEqual(expectedCover);
    expect(await adapter.readCover(source, context(), { ...expected, sha256: "0".repeat(64) }))
      .toMatchObject({ ok: false, error: { code: "conflict", message: "Cover source changed" } });
    expect(await adapter.readCover(source, context(), { ...expected, byteSize: expected.byteSize + 1 }))
      .toMatchObject({ ok: false, error: { code: "conflict", message: "Cover source changed" } });
    expect(await adapter.readCover(source, context(), { ...expected, sha256: "invalid" }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(storage.read).toHaveBeenCalledTimes(3);
  });

  it("offers a declared cover from the verified open bytes on the first and cached Reader open", async () => {
    const bytes = await (await coverZip()).generateAsync({ type: "uint8array" });
    const storage = vault(bytes), adapter = new EpubPublicationAdapter(storage);
    const sha = await shaOf(bytes);
    for (const generation of [1, 2]) {
      const ctx = { ...context(), bookId: source.sourceId, generation };
      const onLoadingCover = vi.fn();
      const opened = await adapter.open(source, ctx, { locatorSourceSha256: sha, onLoadingCover });
      if (!opened.ok) throw Error("Reader open failed", { cause: opened.error });
      await vi.waitFor(() => expect(onLoadingCover).toHaveBeenCalledExactlyOnceWith(`data:image/png;base64,${pngBase64}`));
      expect(storage.read).toHaveBeenCalledTimes(generation);
      expect((await opened.value.close(ctx)).ok).toBe(true);
    }
  });

  it("reads an EPUB3 properties token without open, inspect, chapter parsing, or full-source digest", async () => {
    const zip = await coverZip('<item id="cover" href="images/pixel.png" media-type="image/png" properties="other&#x9;cover-image other-token"/>');
    const storage = vault(await zip.generateAsync({ type: "uint8array" }));
    const adapter = new EpubPublicationAdapter(storage);
    const open = vi.spyOn(adapter, "open");
    const inspect = vi.spyOn(adapter, "inspect");
    const digest = vi.spyOn(crypto.subtle, "digest");
    const chapterTypes: string[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      if (type !== "application/xml") chapterTypes.push(type);
      return originalParse.call(this, text, type);
    });
    try {
      expect(await adapter.readCover(source, context())).toEqual(expectedCover);
      expect(storage.read).toHaveBeenCalledOnce();
      expect(chapterTypes).toEqual([]);
      for (const forbidden of [open, inspect, digest]) expect(forbidden).not.toHaveBeenCalled();
    } finally {
      for (const spy of [open, inspect, digest, parseSpy]) spy.mockRestore();
    }
  });

  it("supports EPUB2 metadata id references and gives EPUB3 declarations priority", async () => {
    const legacy = '<item id="legacy" href="images/legacy.png" media-type="image/png"/>';
    const meta = '<meta name="cover" content="legacy"/>';
    const zip = await coverZip(legacy, meta);
    zip.file("OEBPS/images/legacy.png", pixelPng());
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('version="3.0"', 'version="2.0"'));
    expect(await readCoverZip(zip)).toEqual(expectedCover);
    const prioritized = await coverZip(legacy + '<item id="cover" href="images/pixel.png" media-type="image/png" properties="cover-image"/>', meta);
    prioritized.file("OEBPS/images/legacy.png", "not a PNG");
    expect(await readCoverZip(prioritized)).toEqual(expectedCover);
    prioritized.file("OEBPS/images/pixel.png", "not a PNG either");
    expect(await readCoverZip(prioritized)).toEqual(okResult(context().operationId, null));
  });

  it.each([
    ["no declaration", '<item id="cover" href="images/pixel.png" media-type="image/png"/>', ""],
    ["non-token property", '<item id="cover" href="images/pixel.png" media-type="image/png" properties="not-cover-image"/>', ""],
    ["missing id", "", '<meta name="cover" content="missing"/>'],
    ["empty id", "", '<meta name="cover" content=""/>'],
    ["duplicate legacy declarations", '<item id="cover" href="images/pixel.png" media-type="image/png"/>', '<meta name="cover" content="cover"/><meta name="cover" content="cover"/>'],
    ["duplicate legacy ids", '<item id="cover" href="images/pixel.png" media-type="image/png"/><item id="cover" href="images/pixel.png" media-type="image/png"/>', '<meta name="cover" content="cover"/>'],
    ["ambiguous EPUB3 overrides valid legacy", '<item id="first" href="images/pixel.png" media-type="image/png" properties="cover-image"/><item id="second" href="images/pixel.png" media-type="image/png" properties="cover-image"/>', '<meta name="cover" content="first"/>'],
  ])("returns no cover rather than guessing for %s", async (_label, manifest, metadata) => {
    expect(await readCoverZip(await coverZip(manifest, metadata))).toEqual(okResult(context().operationId, null));
  });

  it.each([
    ["svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ["png", "image/png", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ["png", "image/jpeg", "not a JPEG"],
    ["bin", "image/png", "not a PNG"],
    ["png", "image/png", ""],
  ])("omits unsupported or disguised cover %s / %s", async (extension, mime, data) => {
    const zip = await coverZip(`<item id="cover" href="images/cover.${extension}" media-type="${mime}" properties="cover-image"/>`);
    zip.file(`OEBPS/images/cover.${extension}`, data);
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId, null));
  });

  it("does not borrow a safe MIME from another manifest item for an unsupported declared cover", async () => {
    const zip = await coverZip('<item id="cover" href="images/pixel.png" media-type="image/svg+xml" properties="cover-image"/>'
      + '<item id="image" href="images/pixel.png" media-type="image/png"/>');
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId, null));
  });

  it.each([
    ["jpg", "image/jpeg", [255, 216, 255, 0]],
    ["jpeg", "image/jpeg", [255, 216, 255, 0]],
    ["gif", "image/gif", [71, 73, 70, 56, 57, 97]],
    ["webp", "image/webp", [82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]],
  ] as const)("uses the existing %s MIME/signature/base64 rules", async (extension, mime, signature) => {
    const zip = await coverZip(`<item id="cover" href="images/cover.${extension}" media-type="${mime}" properties="cover-image"/>`);
    zip.file(`OEBPS/images/cover.${extension}`, new Uint8Array(signature));
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId,
      `data:${mime};base64,${btoa(String.fromCharCode(...signature))}`));
    zip.file(`OEBPS/images/cover.${extension}`, pixelPng());
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId, null));
  });

  it.each([8192, 8193, 12287, 12288, 12289, 24578])("encodes %i raster bytes exactly at quartet and chunk boundaries", async size => {
    const zip = await coverZip(), bytes = Uint8Array.from({ length: size }, (_, i) => i * 113);
    bytes.set(pixelPng()); zip.file("OEBPS/images/pixel.png", bytes);
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId, `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`));
  });

  async function transformCoverMember<T>(transform: (bytes: Uint8Array) => Uint8Array, run: () => Promise<T>): Promise<T> {
    const load = JSZip.loadAsync.bind(JSZip);
    const spy = vi.spyOn(JSZip, "loadAsync").mockImplementation(async (...args) => {
      const archive = await load(...args);
      const member = archive.file("OEBPS/images/pixel.png");
      if (member) {
        const decompress = member.async.bind(member);
        // Retain the real ZIP load, metadata and member validation. Model only
        // the byte carrier supplied by the decompressor for the declared cover.
        member.async = async (...options) => {
          const decoded = await decompress(...options);
          return options[0] === "uint8array" ? transform(decoded as Uint8Array) as typeof decoded : decoded;
        };
      }
      return archive;
    });
    try { return await run(); }
    finally { spy.mockRestore(); }
  }

  it("reads a cross-realm raster view without exposing adjacent bytes from its backing buffer", async () => {
    const zip = await coverZip();
    const ForeignBytes: Uint8ArrayConstructor = runInNewContext("Uint8Array");
    const transform = vi.fn((decoded: Uint8Array) => {
      const backing = new ForeignBytes(decoded.length + 5).fill(0x7f);
      backing.set(decoded, 2);
      const view = backing.subarray(2, 2 + decoded.length);
      expect(view).not.toBeInstanceOf(Uint8Array);
      expect(view.byteOffset).toBe(2);
      expect(view.byteLength).toBe(decoded.length);
      return view;
    });
    expect(await transformCoverMember(transform, () => readCoverZip(zip))).toEqual(expectedCover);
    expect(transform).toHaveBeenCalledOnce();
  });

  it.each([false, true])("uses the cover's native encoder receiver and handles its failure (throws=%s)", async throws => {
    const zip = await coverZip();
    const fault = new Error("fixture native encoder failure");
    let expectedReceiver: Uint8Array | undefined;
    const native = vi.fn(function (this: Uint8Array) {
      expect(this).toBe(expectedReceiver);
      expect(Array.from(this)).toEqual(Array.from(pixelPng()));
      if (throws) throw fault;
      return pngBase64;
    });
    const fallback = vi.spyOn(globalThis, "btoa");
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      const result = await transformCoverMember(bytes => {
        expectedReceiver = bytes;
        timer.mockClear();
        Object.defineProperty(bytes, "toBase64", { value: native });
        return bytes;
      }, () => readCoverZip(zip));
      if (throws) {
        expect(result).toMatchObject({ ok: false, error: { code: "failed", message: "EPUB parsing or cleanup failed" } });
        expect(!result.ok && result.error.cause === fault).toBe(true);
      } else expect(result).toEqual(expectedCover);
      expect(native).toHaveBeenCalledOnce();
      expect(fallback).not.toHaveBeenCalled();
      expect(timer).not.toHaveBeenCalled();
    } finally { fallback.mockRestore(); timer.mockRestore(); }
  });

  it.each([false, true])("keeps small-cover btoa output or exposes its typed failure (throws=%s)", async throws => {
    const zip = await coverZip();
    const fault = new Error("fixture btoa encoder failure");
    const encode = globalThis.btoa.bind(globalThis);
    const fallback = vi.spyOn(globalThis, "btoa").mockImplementation(binary => {
      if (throws) throw fault;
      return encode(binary);
    });
    try {
      const result = await transformCoverMember(bytes => {
        Object.defineProperty(bytes, "toBase64", { value: undefined });
        return bytes;
      }, () => readCoverZip(zip));
      if (throws) {
        expect(result).toMatchObject({ ok: false, error: { code: "failed", message: "EPUB parsing or cleanup failed" } });
        expect(!result.ok && result.error.cause === fault).toBe(true);
      } else expect(result).toEqual(expectedCover);
      expect(fallback).toHaveBeenCalledExactlyOnceWith(String.fromCharCode(...pixelPng()));
    } finally { fallback.mockRestore(); }
  });

  it.each([
    [3 * 256 * 1024, []],
    [3 * 256 * 1024 + 2, [0]],
    [6 * 256 * 1024 + 1, [0, 0]],
  ] as const)("preserves %i bytes and yields after each full MiB only with bytes remaining", async (length, expectedYields) => {
    const zip = await coverZip(), image = Uint8Array.from({ length }, (_, i) => i * 193);
    image.set(pixelPng()); zip.file("OEBPS/images/pixel.png", image);
    const btoaSpy = vi.spyOn(globalThis, "btoa").mockImplementation(() => { throw new Error("large raster used btoa"); });
    const delayed: Array<number | undefined> = [];
    const schedule = globalThis.setTimeout.bind(globalThis);
    let observing = false;
    const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (observing) delayed.push(delay);
      return schedule(callback, delay, ...args);
    });
    try {
      const result = await transformCoverMember(bytes => {
        Object.defineProperty(bytes, "toBase64", { value: undefined });
        observing = true;
        return bytes;
      }, () => readCoverZip(zip));
      observing = false;
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const parts = result.value!.split(",");
      expect(parts[0]).toBe("data:image/png;base64");
      expect(parts[1]).toHaveLength(4 * Math.ceil(image.length / 3));
      expect(parts[1].endsWith("=")).toBe(image.length % 3 !== 0);
      const decoded = Uint8Array.from(atob(parts[1]), char => char.charCodeAt(0));
      expect(await shaOf(decoded)).toBe(await shaOf(image));
      expect(btoaSpy).not.toHaveBeenCalled();
      expect(delayed).toEqual(expectedYields);
    } finally { btoaSpy.mockRestore(); timerSpy.mockRestore(); }
  });

  it("enforces the shared 8 MiB raster size boundary", async () => {
    const zip = await coverZip();
    const image = new Uint8Array(8 * 1024 * 1024 + 1); image.set(pixelPng());
    zip.file("OEBPS/images/pixel.png", image);
    expect(await readCoverZip(zip)).toEqual(okResult(context().operationId, null));
    zip.file("OEBPS/images/pixel.png", image.subarray(0, image.length - 1));
    const accepted = await readCoverZip(zip);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value?.startsWith("data:image/png;base64,")).toBe(true);
    expect(atob(accepted.value!.split(",")[1]).length).toBe(8 * 1024 * 1024);
  });

  it("resolves decoded ZIP membership relative to the OPF, including a safe parent path", async () => {
    const zip = await coverZip('<item id="cover" href="../Images/%E4%B8%AD%20%252F%23.png" media-type="image/png" properties="cover-image"/>');
    zip.file("Images/中 %2F#.png", pixelPng());
    expect(await readCoverZip(zip)).toEqual(expectedCover);
  });

  it("uses a nested OPF as the image base rather than container or archive root", async () => {
    const zip = await coverZip('<item id="cover" href="../../Images/pixel.png" media-type="image/png" properties="cover-image"/>');
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OPS/deep/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="../../OEBPS/chapter-1.xhtml"')
      .replace('href="chapter-2.xhtml"', 'href="../../OEBPS/chapter-2.xhtml"')
      .replace('href="styles.css"', 'href="../../OEBPS/styles.css"'));
    const container = await zip.file("META-INF/container.xml")!.async("string");
    zip.file("META-INF/container.xml", container.replace("OEBPS/content.opf", "OPS/deep/content.opf"));
    zip.file("Images/pixel.png", pixelPng()); zip.remove("OEBPS/content.opf");
    expect(await readCoverZip(zip)).toEqual(expectedCover);
  });

  it.each(["../../escape.png", "%2E%2E/pixel.png", "images%2Fpixel.png", "images%5Cpixel.png", "images/pixel.png?query",
    "images/pixel.png#fragment", "//host/pixel.png", "https://host/pixel.png", "data:image/png;base64,AAAA", "file:///pixel.png",
    "pixel%FF.png", "pixel%.png", "images//pixel.png", "images\\pixel.png", "pixel%00.png"])
  ("rejects unsafe cover resource reference %s", async (href) => {
    const zip = await coverZip(`<item id="cover" href="${href}" media-type="image/png" properties="cover-image"/>`);
    expect(await readCoverZip(zip)).toMatchObject({ ok: false, error: { code: "failed" } });
  });

  it("keeps malformed archives and missing manifest members as typed parsing errors", async () => {
    const zip = await coverZip(); zip.remove("OEBPS/images/pixel.png");
    expect(await readCoverZip(zip)).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(await new EpubPublicationAdapter(vault(new Uint8Array([1, 2, 3]))).readCover(source, context()))
      .toMatchObject({ ok: false, error: { code: "failed" } });
    const escaped = await coverZip(); escaped.file("../escaped.png", pixelPng());
    expect(await readCoverZip(escaped)).toMatchObject({ ok: false, error: { code: "failed" } });
  });

  it("validates source/context before I/O and preserves missing/read Results", async () => {
    const storage = vault(); const adapter = new EpubPublicationAdapter(storage);
    expect(await adapter.readCover({ ...source, relativePath: "../book.epub" }, context()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.readCover(source, { ...context(), generation: -1 }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(storage.exists).not.toHaveBeenCalled(); expect(storage.read).not.toHaveBeenCalled();
    vi.mocked(storage.exists).mockResolvedValueOnce(okResult(context().operationId, false));
    expect(await adapter.readCover(source, context())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(storage.read).not.toHaveBeenCalled();
    const injected = errorResult<Uint8Array>(context().operationId, createDomainError("security-rejected"));
    vi.mocked(storage.read).mockResolvedValueOnce(injected);
    expect(await adapter.readCover(source, context())).toBe(injected);
    vi.mocked(storage.read).mockRejectedValueOnce(new Error("read failed"));
    expect(await adapter.readCover(source, context())).toMatchObject({ ok: false, error: { code: "failed" } });
  });

  it("captures source/context and honors cancellation before I/O and after each asynchronous boundary", async () => {
    const data = await (await coverZip()).generateAsync({ type: "uint8array" });
    const storage = vault(data); const adapter = new EpubPublicationAdapter(storage);
    const before = new AbortController(); before.abort();
    expect(await adapter.readCover(source, context(before.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(storage.exists).not.toHaveBeenCalled();
    const sourceInput = { ...source }; const contextInput = context();
    vi.mocked(storage.exists).mockImplementationOnce(async (_path, ctx) => {
      sourceInput.relativePath = "library/foreign.epub"; contextInput.operationId = "mutated";
      return okResult(ctx.operationId, true);
    });
    expect(await adapter.readCover(sourceInput, contextInput)).toEqual(expectedCover);
    expect(storage.read).toHaveBeenCalledWith("ob-ebook/library/book-1.epub", expect.objectContaining({ operationId: context().operationId }));
    for (const boundary of ["exists", "read"] as const) {
      const controller = new AbortController();
      if (boundary === "exists") vi.mocked(storage.exists).mockImplementationOnce(async (_path, ctx) => { controller.abort(); return okResult(ctx.operationId, true); });
      else vi.mocked(storage.read).mockImplementationOnce(async (_path, ctx) => { controller.abort(); return okResult(ctx.operationId, data); });
      expect(await adapter.readCover(source, context(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    }
    const duringParse = new AbortController();
    const load = vi.spyOn(JSZip, "loadAsync").mockImplementationOnce(async (...args) => {
      load.mockRestore();
      const archive = await JSZip.loadAsync(...args); duringParse.abort(); return archive;
    });
    try {
      expect(await adapter.readCover(source, context(duringParse.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    } finally { load.mockRestore(); }
    const duringImage = new AbortController();
    const loadImage = vi.spyOn(JSZip, "loadAsync").mockImplementationOnce(async (...args) => {
      loadImage.mockRestore();
      const archive = await JSZip.loadAsync(...args);
      const entry = archive.file("OEBPS/images/pixel.png")!;
      const read = entry.async.bind(entry);
      entry.async = (async (type: "uint8array") => {
        const value = await read(type); duringImage.abort(); return value;
      }) as typeof entry.async;
      return archive;
    });
    try {
      expect(await adapter.readCover(source, context(duringImage.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    } finally { loadImage.mockRestore(); }
  });
});

describe("handle-local safe navigation and compatible structure", () => {
  it("distinguishes non-chapter-start TOC/page-list fragments and encoded cross-chapter footnotes/return origins", async () => {
    const member = "notes%2F space.xhtml";
    const encoded = epubMemberToHref(member);
    const zip = await contentZip('<p>Chapter start</p><p id="first">First target</p><p id="second">Second target '
      + '<a id="origin%23" href="' + encoded + '#note%2523"><sup>1</sup></a></p>');
    zip.file("OEBPS/" + member, chapterXml('<p>Notes intro</p><p id="note%23">Cross chapter note '
      + '<a href="chapter-1.xhtml#origin%2523">Return</a></p>'));
    zip.remove("OEBPS/chapter-2.xhtml");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('href="chapter-2.xhtml"', 'href="' + encoded + '"'));
    await addNavigation(zip, '<li><a href="chapter-1.xhtml#first">First</a></li><li><a href="chapter-1.xhtml#second">Second</a></li>',
      '<li><a href="chapter-1.xhtml#first">10</a></li><li><a href="chapter-1.xhtml#second">11</a></li>');
    const handle = await openZip(zip);
    Object.defineProperty(document, "win", { configurable: true, value: {
      createEl: (tag: string) => document.createElement(tag), createFragment: () => document.createDocumentFragment(),
    } });
    try {
      const sections = handle.content!();
      const container = document.createElement("div");
      renderG2Content(container, JSON.parse(JSON.stringify(sections)));
      const entries = handle.navigation().entries;
      expect(entries.map((entry) => entry.kind)).toEqual(["toc", "toc", "page-list", "page-list"]);
      expect(entries.every((entry) => entry.availability === "available" && entry.sectionIndex === 0)).toBe(true);
      expect(entries[0].targetToken).not.toBe(entries[1].targetToken);
      expect(entries[0].targetToken).toBe(entries[2].targetToken);
      expect(entries[1].targetToken).toBe(entries[3].targetToken);
      expect(container.querySelector(`[data-obe-id="${entries[0].targetToken}"]`)?.textContent).toBe("First target");
      expect(container.querySelector(`[data-obe-id="${entries[1].targetToken}"]`)?.textContent).toBe("Second target 1");
      const origin = container.querySelector("section:first-child [data-obe-ref]")!;
      const ref = origin.getAttribute("data-obe-ref")!;
      const target = container.querySelector(`[data-obe-id="${ref}"]`)!;
      expect(target.textContent).toBe("Cross chapter note Return");
      expect(target.closest("section")?.getAttribute("data-section-index")).toBe("1");
      expect(target.querySelector("[data-obe-ref]")?.getAttribute("data-obe-ref")).toBe(origin.getAttribute("data-obe-id"));
      expect(await handle.resolveNavigationTarget!(ref, context())).toEqual(okResult(context().operationId, { token: ref, sectionIndex: 1 }));
      expect(await handle.resolveNavigationTarget!(origin.getAttribute("data-obe-id")!, context())).toMatchObject({ ok: true, value: { sectionIndex: 0 } });
      expect(container.querySelector("[href], [id], [onclick], [style]")).toBeNull();
      const other = await openZip(zip);
      try {
        expect(await other.resolveNavigationTarget!(ref, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
        const forged = `er-${sections[0].runtimeScope}-999999`;
        expect(await handle.resolveNavigationTarget!(forged, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
        expect(await handle.resolveNavigationTarget!("javascript:alert(1)", context())).toMatchObject({ ok: false });
        expect(await handle.resolveNavigationTarget!(ref, { ...context(), generation: 1 })).toMatchObject({ ok: false, error: { code: "stale" } });
        const aborted = new AbortController(); aborted.abort();
        expect(await handle.resolveNavigationTarget!(ref, context(aborted.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
      } finally { await other.close(context()); }
      await handle.close(context());
      expect(handle.navigation().entries).toEqual([]);
      expect(handle.content!()).toEqual([]);
      expect(await handle.resolveNavigationTarget!(ref, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    } finally {
      Reflect.deleteProperty(document, "win");
      await handle.close(context());
    }
  });

  it("never turns missing, duplicate, dropped, empty, unsafe or redecoded references into chapter-start navigation", async () => {
    const invalid = ["#missing", "#duplicate", "#dropped", "#empty", "#image", "#literal%2F",
      "javascript:alert(1)", "https://host/chapter-1.xhtml#target", "madeup:chapter-1.xhtml#target",
      "../../OEBPS/chapter-1.xhtml#target", "%2E%2E/chapter-1.xhtml#target", "chapter-1.xhtml?query#target",
      "chapter-1.xhtml%23target", "chapter-1.xhtml#%00", "chapter-1.xhtml#%ZZ", "OEBPS%2Fchapter-1.xhtml#target"];
    const body = '<p id="target">Target</p><p id="duplicate">A</p><p id="duplicate">B</p>'
      + '<script id="dropped">not readable</script><p id="empty"></p><img id="image" src="missing.png" alt="no fallback"/>'
      + '<p id="literal%2F">Literal percent id</p>'
      + invalid.map((href) => '<a href="' + href + '">Unavailable reference</a>').join("");
    const zip = await contentZip(body);
    await addNavigation(zip, invalid.map((href, index) => '<li><a href="chapter-1.xhtml' + (href.startsWith("#") ? href : '#absent-' + index) + '">Missing ' + index + '</a></li>').join(""));
    const handle = await openZip(zip);
    try {
      const refs = nodesWithTag(handle.content!()[0].nodes, "span").filter((node) => node.kind === "element" && node.refToken);
      expect(refs).toEqual([]);
      for (const entry of handle.navigation().entries) {
        expect(entry.availability).toBe("missing");
        expect(entry).not.toHaveProperty("targetToken");
        expect(entry).not.toHaveProperty("sectionIndex");
      }
      expect(handle.content!()[0].text).not.toContain("not readable");
      expect(handle.content!()[0].text).not.toContain("no fallback");
    } finally { await handle.close(context()); }
  });

  it("exposes image navigation only for verified presentable raster nodes, without manufacturing text fallback", async () => {
    const zip = await contentZip('<p>Start</p><img id="picture%" src="images/pixel.png" alt="Raster"/>'
      + '<img id="invalid" src="images/fake.png" alt="Not a target"/>');
    zip.file("OEBPS/images/pixel.png", Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII="), (character) => character.charCodeAt(0)));
    zip.file("OEBPS/images/fake.png", "not raster bytes");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="pixel" href="images/pixel.png" media-type="image/png"/>'
      + '<item id="fake" href="images/fake.png" media-type="image/png"/></manifest>'));
    await addNavigation(zip, '<li><a href="chapter-1.xhtml#picture%25">Raster</a></li><li><a href="chapter-1.xhtml#invalid">Invalid</a></li>');
    const handle = await openZip(zip);
    try {
      const [valid, invalid] = handle.navigation().entries;
      expect(valid).toMatchObject({ availability: "available", sectionIndex: 0 });
      expect(invalid).toMatchObject({ availability: "missing" });
      expect(invalid).not.toHaveProperty("targetToken");
      const images = handle.content!()[0].nodes.filter((node) => node.kind === "image");
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({ targetToken: valid.targetToken });
      expect(handle.content!()[0].text).toBe("Start");
      expect(await handle.resolveNavigationTarget!(valid.targetToken!, context())).toMatchObject({ ok: true, value: { sectionIndex: 0 } });
    } finally { await handle.close(context()); }
  });

  it("revokes targets and content immediately on handle close and keeps repeat closes idempotent", async () => {
    const handle = await openZip(await contentZip('<p id="target">Target</p>'));
    const token = handle.content!()[0].targetToken!;
    expect(await handle.close(context())).toEqual(okResult(context().operationId, undefined));
    expect(handle.navigation().entries).toEqual([]);
    expect(handle.content!()).toEqual([]);
    expect(await handle.resolveNavigationTarget!(token, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(await handle.close(context())).toEqual(okResult(context().operationId, undefined));
  });

  it("rejects cross-chapter refs when the target spine identity is duplicated", async () => {
    const zip = await contentZip('<p id="target">Target</p><a href="chapter-1.xhtml#target">Unsafe duplicate reference</a>');
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('<itemref idref="c2"/>', '<itemref idref="c1"/>'));
    const handle = await openZip(zip);
    try {
      for (const section of handle.content!()) {
        expect(section).not.toHaveProperty("targetToken");
        expect(nodesWithTag(section.nodes, "span").every((node) => node.kind === "element" && !node.refToken)).toBe(true);
      }
    } finally { await handle.close(context()); }
  });

  it("preserves the preexisting flattened canonical text, quote/range and UTF-16 coordinates when retaining table/sup/sub", async () => {
    const body = '<p>Lead <sup>2</sup> <sub>x</sub></p><table onclick="evil" style="color:red"><caption>Cap</caption>'
      + '<tbody><tr><td colspan="999999">A <em>📚 B</em></td><td><p>C</p><p>D</p></td></tr></tbody></table><p>Tail</p>';
    const handle = await openZip(await contentZip(body));
    Object.defineProperty(document, "win", { configurable: true, value: {
      createEl: (tag: string) => document.createElement(tag), createFragment: () => document.createDocumentFragment(),
    } });
    try {
      const section = handle.content!()[0];
      const newTags = new Set(["table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "sup", "sub"]);
      const flattenPreviouslyUnknown = (nodes: readonly PublicationContentNode[]): PublicationContentNode[] => nodes.flatMap((node) => {
        if (node.kind !== "element") return [node];
        const children = flattenPreviouslyUnknown(node.children);
        return newTags.has(node.tag) ? children : [{ ...node, children }];
      });
      const baselineMap = sectionMap({ ...section, nodes: flattenPreviouslyUnknown(section.nodes) });
      const map = sectionMap(section);
      expect(map.text).toBe(baselineMap.text);
      // The old sanitizer suppresses the whitespace-only gap around SUP/SUB; do not silently "fix" this profile.
      expect(map.text).toBe("Lead 2x\nCapA 📚 BC\nD\nTail\n");
      const start = baselineMap.text.indexOf("📚 B");
      const oldLocator = captureEpubTextLocatorAt(baselineMap, start, start + 4)!;
      expect(await handle.captureLocator(selectionFor(oldLocator), context())).toEqual(okResult(context().operationId, oldLocator));
      expect(await handle.resolveLocator(oldLocator, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { start, end: start + 4 } } });
      const container = document.createElement("div");
      renderG2Content(container, handle.content!());
      expect(container.querySelector("table tbody tr td em")?.textContent).toBe("📚 B");
      expect(container.querySelector("[style], [onclick], [colspan], [rowspan]")).toBeNull();
      const renderedMap = buildSectionTextMap(container.firstElementChild!, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      expect(renderedMap.text).toBe(baselineMap.text);
      const range = rangeForEpubTextLocation(renderedMap, start, start + 4)!;
      const captured = captureV3Selection(container, handle.content!(), range, { sourceId: source.sourceId, generation: 0, purpose: "highlight" });
      expect(captured).toEqual(selectionFor(oldLocator));
      const highlight = document.createElement("span"); highlight.className = "obe-hl"; highlight.dataset.hlId = "annotation-1";
      const em = container.querySelector("em")!; highlight.append(em.firstChild!); em.append(highlight);
      const wrappedMap = buildSectionTextMap(container.firstElementChild!, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      expect(wrappedMap.text).toBe(baselineMap.text);
      expect(captureV3Selection(container, handle.content!(), rangeForEpubTextLocation(wrappedMap, start, start + 4)!,
        { sourceId: source.sourceId, generation: 0, purpose: "highlight" })).toEqual(selectionFor(oldLocator));
    } finally { Reflect.deleteProperty(document, "win"); await handle.close(context()); }
  });
});

describe("V3 EPUB capture and resolution", () => {
  it("accepts real DIV-root renderer capture against the private SECTION projection", async () => {
    const handle = await openZip(await contentZip("<p>A</p>"));
    try {
      const map = sectionMap(handle.content!()[0], "div");
      const locator = captureEpubTextLocator(map, rangeForEpubTextLocation(map, 0, 1)!);
      expect(locator).not.toBeNull();
      if (!locator) throw new Error("DIV locator missing");
      expect(await handle.captureLocator(selectionFor(locator), context())).toEqual(okResult(context().operationId, locator));
      const eof = captureEpubTextLocator(map, rangeForEpubTextLocation(map, map.text.length, map.text.length)!, "resume");
      expect(eof).not.toBeNull();
      if (!eof) throw new Error("DIV EOF missing");
      expect(await handle.captureLocator(selectionFor(eof, "resume"), context())).toEqual(okResult(context().operationId, eof));
    } finally { await handle.close(context()); }
  });

  it.each([
    ["chapter one.xhtml", "nav.xhtml"], ["中文.xhtml", "nav.xhtml"], ["100%.xhtml", "nav.xhtml"],
    ["chapter#one.xhtml", "nav.xhtml"], ["literal%2F.xhtml", "nav.xhtml"],
    ["chapter one.xhtml", "navigation/nested/nav.xhtml"], ["中文.xhtml", "navigation/nested/nav.xhtml"],
    ["100%.xhtml", "navigation/nested/nav.xhtml"], ["chapter#one.xhtml", "navigation/nested/nav.xhtml"],
    ["chapter one.xhtml", "navigation/náv %/nav.xhtml"],
  ])("resolves real NAV %s from actual member/base %s to the same canonical spine chapter", async (member, navName) => {
    const zip = await contentZip('<p id="target#中文%">NAV TARGET</p>');
    const chapter = await zip.file("OEBPS/chapter-1.xhtml")!.async("string");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    const chapterHref = epubMemberToHref(member);
    const relativeTarget = "../".repeat(navName.split("/").length - 1) + chapterHref;
    zip.file("OEBPS/" + member, chapter);
    zip.remove("OEBPS/chapter-1.xhtml");
    zip.file("OEBPS/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="' + chapterHref + '"')
      .replace("</manifest>", '<item id="nav" href="' + epubMemberToHref(navName) + '" media-type="application/xhtml+xml" properties="nav"/></manifest>'));
    zip.file("OEBPS/" + navName, '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
      + '<body><nav epub:type="toc"><ol><li><a href="' + relativeTarget + '#target%23%E4%B8%AD%E6%96%87%25">Encoded target</a>'
      + '<ol><li><a href="' + relativeTarget + '">Nested label</a></li></ol></li></ol></nav></body></html>');
    const handle = await openZip(zip);
    try {
      expect(handle.content!()[0].sourceHref).toBe("OEBPS/" + chapterHref);
      expect(handle.content!()[0].text).toBe("NAV TARGET");
      expect(handle.navigation().entries).toEqual([
        expect.objectContaining({ label: "Encoded target", level: 0, availability: "available", sectionIndex: 0 }),
        expect.objectContaining({ label: "Nested label", level: 1, availability: "available", sectionIndex: 0 }),
      ]);
      const saved = currentLocator(handle, "TARGET");
      expect(await handle.captureLocator(selectionFor(saved), context())).toEqual(okResult(context().operationId, saved));
      expect(await handle.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { href: "OEBPS/" + chapterHref, sectionIndex: 0 } } });
    } finally { await handle.close(context()); }
  });

  it("resolves a real nested NCX using the NCX member base rather than the package base", async () => {
    const zip = await contentZip('<p id="target">NCX TARGET</p>');
    const chapter = await zip.file("OEBPS/chapter-1.xhtml")!.async("string");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/中文 100%.xhtml", chapter);
    zip.remove("OEBPS/chapter-1.xhtml");
    zip.file("OEBPS/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="%E4%B8%AD%E6%96%87%20100%25.xhtml"')
      .replace("</manifest>", '<item id="ncx" href="navigation/nested/toc.ncx" media-type="application/x-dtbncx+xml"/></manifest>')
      .replace("<spine>", '<spine toc="ncx">'));
    zip.file("OEBPS/navigation/nested/toc.ncx", '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
      + '<head/><docTitle><text>Fixture</text></docTitle><navMap><navPoint id="toc-1" playOrder="1"><navLabel><text>NCX target</text></navLabel>'
      + '<content src="../../%E4%B8%AD%E6%96%87%20100%25.xhtml#target"/></navPoint></navMap></ncx>');
    const handle = await openZip(zip);
    try {
      expect(handle.content!()[0].sourceHref).toBe("OEBPS/%E4%B8%AD%E6%96%87%20100%25.xhtml");
      expect(handle.navigation().entries).toEqual([expect.objectContaining({ label: "NCX target", availability: "available", sectionIndex: 0 })]);
      expect(handle.content!()[0].text).toBe("NCX TARGET");
    } finally { await handle.close(context()); }
  });

  it.each([
    ["nav.xhtml", "chapter-1.xhtml#absent"], ["nav.xhtml", "../../OEBPS/chapter-1.xhtml"],
    ["nav.xhtml", "%2E%2E/OEBPS/chapter-1.xhtml"], ["nav.xhtml", "OEBPS\\chapter-1.xhtml"],
    ["nav.xhtml", "missing.xhtml"], ["nav.xhtml", "https://host/chapter-1.xhtml"],
    ["nav.xhtml", " chapter-1.xhtml"], ["nav.xhtml", "chapter-1.xhtml "],
    ["nav.xhtml", "chapter-1.xhtml&#10;"], ["nav.xhtml", "OEBPS%2Fchapter-1.xhtml"],
    ["navigation/nav.xhtml", "chapter-1.xhtml"],
  ])("does not mark unsafe, wrong-base or missing NAV target %s -> %s available", async (navName, target) => {
    const zip = await contentZip('<p id="target">TARGET</p>');
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="nav" href="' + navName + '" media-type="application/xhtml+xml" properties="nav"/></manifest>'));
    zip.file("OEBPS/" + navName, '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
      + '<body><nav epub:type="toc"><ol><li><a href="' + target + '">Missing target</a></li></ol></nav></body></html>');
    const handle = await openZip(zip);
    try {
      expect(handle.navigation().entries).toEqual([expect.objectContaining({ label: "Missing target", availability: "missing" })]);
      expect(handle.navigation().entries[0]).not.toHaveProperty("sectionIndex");
    } finally { await handle.close(context()); }
  });

  it.each(["spine", "fragment"] as const)("does not choose a first duplicate %s target for real NAV", async (duplicate) => {
    const zip = await contentZip('<p id="target">A</p>' + (duplicate === "fragment" ? '<p id="target">B</p>' : ""));
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    const updated = duplicate === "spine" ? opf.replace('<itemref idref="c2"/>', '<itemref idref="c1"/>') : opf;
    zip.file("OEBPS/content.opf", updated.replace("</manifest>", '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest>'));
    zip.file("OEBPS/nav.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
      + '<body><nav epub:type="toc"><ol><li><a href="chapter-1.xhtml#target">Duplicate target</a></li></ol></nav></body></html>');
    const handle = await openZip(zip);
    try {
      expect(handle.navigation().entries).toEqual([expect.objectContaining({ label: "Duplicate target", availability: "missing" })]);
      expect(handle.navigation().entries[0]).not.toHaveProperty("sectionIndex");
    } finally { await handle.close(context()); }
  });

  it("captures renderer-equivalent safe coordinates, verifies quotes, and exposes only JSON domain values", async () => {
    const handle = await openZip(await contentZip('<div><blockquote><p>A <em>📚 TARGET</em><br/>B&#160;C</p></blockquote><pre> code  here\n</pre></div>'));
    const section = handle.content!()[0];
    expect(section.sourceHref).toBe("OEBPS/chapter-1.xhtml");
    const map = sectionMap(section);
    expect(map.text).toBe("A 📚 TARGET\nB C\n\n code  here\n\n\n");
    expect(map.text).not.toBe(section.text);
    const saved = currentLocator(handle, "📚 TARGET");
    const locator = { ...saved, payload: { ...saved.payload, cfi: "opaque-cfi", sectionFingerprint: "opaque-fingerprint" } };
    const captured = await handle.captureLocator(selectionFor(locator), context());
    expect(captured).toEqual(okResult(context().operationId, locator));
    expect(captured.ok && validateEpubTextLocator(captured.value).ok).toBe(true);
    expect(JSON.parse(JSON.stringify(captured))).toEqual(captured);
    expect(captured.ok && Object.keys(captured.value.payload).sort()).toEqual(["cfi", "href", "quote", "range", "sectionFingerprint"]);
    const resolved = await handle.resolveLocator(locator, context());
    expect(resolved).toEqual(okResult(context().operationId, { status: "exact", payload: {
      href: section.sourceHref, sectionIndex: 0, start: saved.payload.range.start, end: saved.payload.range.end,
    } }));
    expect(JSON.parse(JSON.stringify(resolved))).toEqual(resolved);
    const badQuote = { ...locator, payload: { ...locator.payload, quote: { ...locator.payload.quote, exact: "X".repeat(locator.payload.quote.exact.length) } } };
    expect(await handle.captureLocator(selectionFor(badQuote), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const movedRange = { ...locator, payload: { ...locator.payload, range: {
      ...locator.payload.range, start: 0, end: locator.payload.quote.exact.length,
    } } };
    expect(await handle.captureLocator(selectionFor(movedRange), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(badQuote, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("uses one real package base and precise canonical archive-root href lookup", async () => {
    const zip = await contentZip("<p>Original</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    const container = await zip.file("META-INF/container.xml")!.async("string");
    const member = "Text/中文 100% #.xhtml";
    const href = "Text/%E4%B8%AD%E6%96%87%20100%25%20%23.xhtml";
    zip.file(member, chapterXml("<p>Canonical TARGET</p>"));
    zip.file("OPS/package space%/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="../../' + href + '"')
      .replace('href="chapter-2.xhtml"', 'href="../../OEBPS/chapter-2.xhtml"')
      .replace('href="styles.css"', 'href="../../OEBPS/styles.css"'));
    zip.file("META-INF/container.xml", container.replace("OEBPS/content.opf", "OPS/package%20space%25/content.opf"));
    zip.remove("OEBPS/content.opf");
    const handle = await openZip(zip);
    expect(handle.content!()[0].sourceHref).toBe(href);
    const locator = currentLocator(handle, "TARGET");
    expect(await handle.captureLocator(selectionFor(locator), context())).toEqual(okResult(context().operationId, locator));
    expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { href, sectionIndex: 0 } } });
    for (const notThisMember of ["other/" + href, href.replace("Text/", "text/"), "%E4%B8%AD%E6%96%87%20100%25%20%23.xhtml"])
      expect(await handle.resolveLocator({ ...locator, payload: { ...locator.payload, href: notThisMember } }, context()))
        .toMatchObject({ ok: true, value: { status: "missing", reason: "chapter-not-found" } });
    expect(await handle.resolveLocator({ ...locator, payload: { ...locator.payload, href: member } }, context()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("does not decode literal percent-encoded-looking member names twice or normalize Unicode identity", async () => {
    const zip = await contentZip("<p>Original</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/literal%2F-é.xhtml", chapterXml("<p>Literal TARGET</p>"));
    zip.file("OEBPS/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="literal%252F-e%CC%81.xhtml"'));
    const handle = await openZip(zip);
    const saved = currentLocator(handle, "TARGET");
    expect(saved.payload.href).toBe("OEBPS/literal%252F-e%CC%81.xhtml");
    expect(await handle.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "exact" } });
    expect(await handle.resolveLocator({ ...saved, payload: { ...saved.payload, href: "OEBPS/literal%252F-%C3%A9.xhtml" } }, context()))
      .toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await handle.close(context())).ok).toBe(true);
  });

  it.each(["../../escape.xhtml", "%2E%2E/chapter-1.xhtml", "a%2Fchapter-1.xhtml", "a%5Cchapter-1.xhtml", "chapter-1.xhtml?query",
    "chapter-1.xhtml#fragment", "//host/chapter-1.xhtml", "https://host/chapter-1.xhtml", "chapter%FF.xhtml", "chapter%.xhtml",
    "a//chapter.xhtml", "a\\chapter.xhtml", "chapter%00.xhtml"])('rejects unsafe manifest URI %s before opening', async (href) => {
    const zip = await contentZip("<p>text</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('href="chapter-1.xhtml"', 'href="' + href + '"'));
    const altered = await zip.generateAsync({ type: "uint8array" });
    const adapter = new EpubPublicationAdapter(vault(altered));
    expect(await adapter.open(source, context())).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(await adapter.inspectBytes(altered, context())).toMatchObject({ ok: false, error: { code: "failed" } });
  });

  it("does not choose the first repeated spine identity even with a matching quote", async () => {
    const zip = await contentZip("<p>Unique TARGET</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('<itemref idref="c2"/>', '<itemref idref="c1"/>'));
    const handle = await openZip(zip);
    const saved = currentLocator(handle, "TARGET");
    expect(await handle.captureLocator(selectionFor(saved), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(saved, context())).toEqual(okResult(context().operationId, {
      status: "ambiguous", candidates: [{ href: saved.payload.href, sectionIndex: 0 }, { href: saved.payload.href, sectionIndex: 1 }], reason: "duplicate-spine-href",
    }));
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("does not treat current-source verification as capture evidence for a legacy repeated locator", async () => {
    const data = await (await contentZip("<p>" + ("a".repeat(70) + "TARGET" + "b".repeat(70)).repeat(2) + "</p>")).generateAsync({ type: "uint8array" });
    const opened = await new EpubPublicationAdapter(vault(data)).open(source, context(), { locatorSourceSha256: await shaOf(data) });
    if (!opened.ok) throw new Error("Legacy ambiguity fixture did not open");
    try {
      const map = sectionMap(opened.value.content!()[0]), offset = map.text.lastIndexOf("TARGET");
      const unwitnessed = captureEpubTextLocatorAt(map, offset, offset, "resume")!;
      expect(await opened.value.resolveLocator(unwitnessed, context())).toMatchObject({ ok: true, value: { status: "ambiguous" } });
    } finally { await opened.value.close(context()); }
  });

  it.each(["matched", "absent", "changed-source"])("R4 verifies current bytes and the original capture tuple before using a saved repeated-context range (%s)", async mode => {
    const zip = await contentZip("<p>📚" + ("a".repeat(70) + "TARGET" + "b".repeat(70)).repeat(2) + "</p>");
    const originalBytes = await zip.generateAsync({ type: "uint8array" }), originalSha = await shaOf(originalBytes);
    const initial = await new EpubPublicationAdapter(vault(originalBytes)).open(source, context(), { locatorSourceSha256: originalSha });
    if (!initial.ok) throw new Error("R4 original EPUB did not open");
    const map = sectionMap(initial.value.content!()[0]), offset = map.text.lastIndexOf("TARGET");
    const saved = captureEpubTextLocatorAt(map, offset, offset, "resume")!;
    expect(saved).not.toBeNull(); expect(offset).toBeGreaterThan(70);
    const originalCapture = await initial.value.captureLocator(selectionFor(saved, "resume"), context());
    expect(originalCapture).toEqual({ ...okResult(context().operationId, saved), captureSource: { sha256: originalSha, byteSize: originalBytes.byteLength } });
    if (!originalCapture.ok || !originalCapture.captureSource) throw new Error("R4 original capture has no source receipt");
    const originalEvidence = structuredClone(originalCapture.captureSource);
    expect((await initial.value.close(context())).ok).toBe(true);
    let currentBytes = originalBytes;
    if (mode === "changed-source") {
      zip.file("OEBPS/chapter-2.xhtml", chapterXml("<p>An unrelated chapter changed, while all candidate context stayed identical.</p>"));
      currentBytes = await zip.generateAsync({ type: "uint8array" });
      expect(await shaOf(currentBytes)).not.toBe(originalSha);
    }
    const adapter = new EpubPublicationAdapter(vault(currentBytes));
    const options = mode === "absent" ? undefined : { locatorSourceSha256: originalSha };
    const opened = await adapter.open(source, context(), options);
    if (!opened.ok) throw new Error("R4 soft source verification must not reject an otherwise readable EPUB");
    try {
      const resolveOptions = { captureSource: originalEvidence };
      const resolved = await opened.value.resolveLocator(originalCapture.value, context(), resolveOptions);
      if (mode === "matched") {
        expect(resolved).toMatchObject({ ok: true, value: { status: "exact", payload: { start: offset, end: offset } } });
        expect(await opened.value.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "ambiguous" } });
        for (const start of [1, offset - 1, 9999]) {
          const invalid = { ...saved, payload: { ...saved.payload, range: { unit: "utf16" as const, start, end: start } } };
          expect(await opened.value.resolveLocator(invalid, context(), resolveOptions)).toMatchObject({ ok: true, value: { status: "ambiguous" } });
        }
        for (const captureSource of [{ ...originalEvidence, sha256: "0".repeat(64) }, { ...originalEvidence, byteSize: originalEvidence.byteSize + 1 }]) {
          expect(await opened.value.resolveLocator(saved, context(), { captureSource })).toMatchObject({ ok: true, value: { status: "ambiguous" } });
        }
        for (const captureSource of [{ ...originalEvidence, sha256: "invalid" }, { ...originalEvidence, byteSize: 0 },
          { ...originalEvidence, byteSize: 1.5 }, { ...originalEvidence, extra: true }]) {
          expect(await opened.value.resolveLocator(saved, context(), { captureSource })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
        }
      } else expect(resolved).toMatchObject({ ok: true, value: { status: "ambiguous" } });
      const captured = await opened.value.captureLocator(selectionFor(saved, "resume"), context());
      if (mode === "changed-source") expect(captured).toMatchObject({ ok: false, error: { code: "source-changed" } });
      else expect(captured).toEqual({ ...okResult(context().operationId, saved), ...(mode === "matched" ? { captureSource: originalEvidence } : {}) });
    } finally { expect((await opened.value.close(context())).ok).toBe(true); }
  });

  it.each(["text", "image"])("returns an owned capture-source receipt without changing locator payload (%s)", async kind => {
    const zip = await contentZip(kind === "text" ? "<p>TARGET</p>" : '<p><img src="images/pixel.png" alt="illustration"/></p>');
    if (kind === "image") {
      zip.file("OEBPS/images/pixel.png", pixelPng());
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="image" href="images/pixel.png" media-type="image/png"/></manifest>'));
    }
    const data = await zip.generateAsync({ type: "uint8array" }), sha = await shaOf(data);
    const opened = await new EpubPublicationAdapter(vault(data)).open(source, context(), { locatorSourceSha256: sha });
    if (!opened.ok) throw new Error("capture receipt fixture did not open");
    try {
      const locator: TypedEpubTextLocator = kind === "text" ? currentLocator(opened.value, "TARGET") : { kind: "epub-text", payload: {
        href: opened.value.content!()[0].sourceHref, range: { unit: "utf16", start: 0, end: 0 },
        quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
      } };
      const selection = selectionFor(locator, kind === "text" ? "highlight" : "resume");
      const first = await opened.value.captureLocator(selection, context());
      expect(first).toEqual({ ...okResult(context().operationId, locator), captureSource: { sha256: sha, byteSize: data.byteLength } });
      if (!first.captureSource) throw new Error("capture receipt missing");
      first.captureSource.sha256 = "0".repeat(64); first.captureSource.byteSize = 1;
      const second = await opened.value.captureLocator(selection, context());
      expect(second).toEqual({ ...okResult(context().operationId, locator), captureSource: { sha256: sha, byteSize: data.byteLength } });
      expect(second.captureSource).not.toBe(first.captureSource);
      expect(JSON.parse(JSON.stringify(second))).toEqual(second);
    } finally { await opened.value.close(context()); }
  });

  it("R4 hashes and parses one owned byte snapshot despite mutable Vault aliases during digest", async () => {
    const original = await (await contentZip("<p>" + ("a".repeat(70) + "TARGET" + "b".repeat(70)).repeat(2) + "</p>")).generateAsync({ type: "uint8array" });
    const sha = await shaOf(original), aliased = original.slice(), digest = crypto.subtle.digest.bind(crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const blocked = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
      await gate; return digest(algorithm, data);
    });
    try {
      const pending = new EpubPublicationAdapter(vault(aliased)).open(source, context(), { locatorSourceSha256: sha });
      await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
      aliased.fill(0); release();
      const opened = await pending;
      if (!opened.ok) throw new Error("R4 parser did not retain the digest-verified private snapshot");
      try {
        const map = sectionMap(opened.value.content!()[0]), offset = map.text.lastIndexOf("TARGET");
        const saved = captureEpubTextLocatorAt(map, offset, offset, "resume")!;
        const captured = await opened.value.captureLocator(selectionFor(saved, "resume"), context());
        expect(captured.captureSource).toEqual({ sha256: sha, byteSize: original.byteLength });
        expect(await opened.value.resolveLocator(saved, context(), { captureSource: captured.captureSource }))
          .toMatchObject({ ok: true, value: { status: "exact", payload: { start: offset } } });
      } finally { await opened.value.close(context()); }
    } finally { release(); blocked.mockRestore(); }
  });

  it("R4 captures the locator provenance option before asynchronous I/O and preserves the explicit hard SHA gate", async () => {
    const data = await (await contentZip("<p>" + ("a".repeat(70) + "TARGET" + "b".repeat(70)).repeat(2) + "</p>")).generateAsync({ type: "uint8array" });
    const sha = await shaOf(data), adapter = new EpubPublicationAdapter(vault(data));
    const options = { locatorSourceSha256: sha };
    const pending = adapter.open(source, context(), options); options.locatorSourceSha256 = "0".repeat(64);
    const opened = await pending;
    if (!opened.ok) throw new Error("R4 source snapshot did not open");
    try {
      const map = sectionMap(opened.value.content!()[0]), offset = map.text.lastIndexOf("TARGET");
      const saved = captureEpubTextLocatorAt(map, offset, offset, "resume")!;
      const captured = await opened.value.captureLocator(selectionFor(saved, "resume"), context());
      expect(captured.captureSource).toEqual({ sha256: sha, byteSize: data.byteLength });
      expect(await opened.value.resolveLocator(saved, context(), { captureSource: captured.captureSource }))
        .toMatchObject({ ok: true, value: { status: "exact", payload: { start: offset } } });
    } finally { await opened.value.close(context()); }
    expect(await adapter.open(source, context(), { locatorSourceSha256: sha, expectedSha256: "0".repeat(64) }))
      .toMatchObject({ ok: false, error: { code: "source-changed" } });
    const storage = vault(data);
    expect(await new EpubPublicationAdapter(storage).open(source, context(), { locatorSourceSha256: "invalid" }))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("R4 keeps duplicate spine href ambiguous even with verified source provenance", async () => {
    const zip = await contentZip("<p>Unique TARGET</p>"), opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace('<itemref idref="c2"/>', '<itemref idref="c1"/>'));
    const data = await zip.generateAsync({ type: "uint8array" });
    const opened = await new EpubPublicationAdapter(vault(data)).open(source, context(), { locatorSourceSha256: await shaOf(data) });
    if (!opened.ok) throw new Error("R4 duplicate-href EPUB did not open");
    try {
      const saved = currentLocator(opened.value, "TARGET");
      expect(await opened.value.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "ambiguous", reason: "duplicate-spine-href" } });
    } finally { await opened.value.close(context()); }
  });

  it("recovers only unique full quote/context and returns ambiguous or missing, never source-changed on mismatch", async () => {
    const initial = await openZip(await contentZip("<p>" + "a".repeat(70) + "TARGET" + "b".repeat(70) + "</p>"));
    const saved = currentLocator(initial, "TARGET");
    expect((await initial.close(context())).ok).toBe(true);
    const shifted = await openZip(await contentZip("<p>insert" + "a".repeat(70) + "TARGET" + "b".repeat(70) + "</p>"));
    expect(await shifted.resolveLocator(saved, context())).toEqual(okResult(context().operationId, {
      status: "exact", payload: { href: saved.payload.href, sectionIndex: 0, start: 76, end: 82 }, reason: "recovered-by-context",
    }));
    expect(await shifted.captureLocator(selectionFor(saved), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect((await shifted.close(context())).ok).toBe(true);
    const repeated = await openZip(await contentZip("<p>" + ("a".repeat(70) + "TARGET" + "b".repeat(70)).repeat(2) + "</p>"));
    expect(await repeated.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "ambiguous", candidates: [
      { href: saved.payload.href, sectionIndex: 0, start: 70, end: 76 },
      { href: saved.payload.href, sectionIndex: 0, start: 216, end: 222 },
    ] } });
    expect((await repeated.close(context())).ok).toBe(true);
    const changed = await openZip(await contentZip("<p>different</p>"));
    expect(await changed.resolveLocator(saved, context())).toMatchObject({ ok: true, value: { status: "missing", reason: "quote-context-not-found" } });
    expect((await changed.close(context())).ok).toBe(true);
  });

  it("captures text points/EOF only as resume, requiring complete context instead of empty quote wildcards", async () => {
    const handle = await openZip(await contentZip("<p>hello📚</p>"));
    const point = currentLocator(handle, "", "resume");
    expect(await handle.captureLocator(selectionFor(point, "resume"), context())).toEqual(okResult(context().operationId, point));
    expect(await handle.resolveLocator(point, context())).toMatchObject({ ok: true, value: { status: "exact", payload: { start: 8, end: 8 } } });
    expect(await handle.captureLocator(selectionFor(point, "highlight"), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const allEmpty = { ...point, payload: { ...point.payload, range: { unit: "utf16" as const, start: 0, end: 0 },
      quote: { ...point.payload.quote, exact: "", prefix: "", suffix: "" } } };
    expect(await handle.captureLocator(selectionFor(allEmpty, "resume"), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(allEmpty, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    const incomplete = { ...point, payload: { ...point.payload, quote: { ...point.payload.quote, prefix: "\n" } } };
    expect(await handle.resolveLocator(incomplete, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await handle.close(context())).ok).toBe(true);
  });

  it("allows presentable image-only resume as chapter-level approximate, never exact or highlight", async () => {
    const zip = await contentZip('<p><img src="images/pixel.png" alt="not canonical text"/></p><br/>');
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII=";
    zip.file("OEBPS/images/pixel.png", Uint8Array.from(atob(png), (character) => character.charCodeAt(0)));
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="image" href="images/pixel.png" media-type="image/png"/></manifest>'));
    const handle = await openZip(zip);
    expect(sectionMap(handle.content!()[0]).text).toBe("\n");
    const imagePoint: TypedEpubTextLocator = { kind: "epub-text", payload: {
      href: handle.content!()[0].sourceHref, range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
    } };
    expect(await handle.captureLocator(selectionFor(imagePoint, "resume"), context())).toEqual(okResult(context().operationId, imagePoint));
    expect(await handle.captureLocator(selectionFor(imagePoint), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(imagePoint, context())).toEqual(okResult(context().operationId, {
      status: "approximate", payload: { href: imagePoint.payload.href, sectionIndex: 0, scope: "chapter" }, reason: "image-only-chapter-resume",
    }));
    const syntheticRange = { ...imagePoint, payload: { ...imagePoint.payload, range: { unit: "utf16" as const, start: 0, end: 1 },
      quote: { ...imagePoint.payload.quote, exact: "\n" } } };
    expect(await handle.captureLocator(selectionFor(syntheticRange), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(syntheticRange, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await handle.close(context())).ok).toBe(true);
    zip.file("OEBPS/images/pixel.png", "not an image");
    const invalidImage = await openZip(zip); // The second chapter remains readable; first image is safely omitted.
    expect(await invalidImage.resolveLocator(imagePoint, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await invalidImage.close(context())).ok).toBe(true);
  });

  it("does not let exported content forge private image proof or mutable selections change captured quotes", async () => {
    const handle = await openZip(await contentZip("<p></p>"));
    const section = handle.content!()[0];
    (section.nodes as PublicationContentNode[]).push({ kind: "image", src: "data:image/png;base64,forged", alt: "forged" });
    const imagePoint: TypedEpubTextLocator = { kind: "epub-text", payload: {
      href: section.sourceHref, range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
    } };
    expect(await handle.captureLocator(selectionFor(imagePoint, "resume"), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator(imagePoint, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect((await handle.close(context())).ok).toBe(true);
    const textHandle = await openZip(await contentZip("<p>TARGET</p>"));
    const saved = currentLocator(textHandle, "TARGET");
    const input = selectionFor(saved);
    const capture = textHandle.captureLocator(input, context());
    input.payload.quote.exact = "MUTATE"; input.payload.range.start = 1;
    const result = await capture;
    expect(result).toMatchObject({ ok: true, value: { payload: { range: { start: 0, end: 6 }, quote: { exact: "TARGET" } } } });
    expect((await textHandle.close(context())).ok).toBe(true);
  });

  it("captures immutable open source/book/generation and rejects stale, closed and cancelled calls", async () => {
    const zip = await contentZip("<p>TARGET</p>");
    const storage = vault(await zip.generateAsync({ type: "uint8array" }));
    const sourceInput = { ...source };
    const ctx = { ...context(), bookId: "book-1", generation: 7 };
    vi.mocked(storage.exists).mockImplementationOnce(async (_path, callContext) => {
      sourceInput.sourceId = "foreign-source"; ctx.bookId = "foreign-book"; ctx.generation = 99;
      return okResult(callContext.operationId, true);
    });
    const opened = await new EpubPublicationAdapter(storage).open(sourceInput, ctx);
    expect(opened, opened.ok ? "" : String(opened.error.cause)).toMatchObject({ ok: true });
    if (!opened.ok) return;
    const handle = opened.value;
    const saved = currentLocator(handle, "TARGET");
    const goodContext = { ...context(), bookId: "book-1", generation: 7 };
    const goodSelection = { ...selectionFor(saved), payload: { ...selectionFor(saved).payload, generation: 7 } };
    expect(await handle.captureLocator(goodSelection, goodContext)).toEqual(okResult(goodContext.operationId, saved));
    for (const invalidContext of [{ ...goodContext, generation: 8 }, { ...goodContext, bookId: "other" }, { ...goodContext, bookId: undefined }]) {
      expect(await handle.captureLocator(goodSelection, invalidContext)).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(await handle.resolveLocator(saved, invalidContext)).toMatchObject({ ok: false, error: { code: "stale" } });
    }
    for (const payload of [{ ...goodSelection.payload, sourceId: "other" }, { ...goodSelection.payload, generation: 8 }])
      expect(await handle.captureLocator({ format: "epub", payload }, goodContext)).toMatchObject({ ok: false, error: { code: "stale" } });
    const controller = new AbortController(); controller.abort();
    const stoppedContext = { ...goodContext, signal: controller.signal };
    expect(await handle.captureLocator(goodSelection, stoppedContext)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await handle.resolveLocator(saved, stoppedContext)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    const detachedClose = handle.close;
    expect((await detachedClose(goodContext)).ok).toBe(true);
    expect(await handle.captureLocator(goodSelection, goodContext)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(await handle.resolveLocator(saved, goodContext)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect((await detachedClose(goodContext)).ok).toBe(true);
  });

  it("rejects invalid typed shape, old normalization, unsafe bounds and DOM-bearing selections", async () => {
    const handle = await openZip(await contentZip("<p>📚TARGET</p>"));
    const saved = currentLocator(handle, "TARGET");
    for (const payload of [
      {}, { ...saved.payload, sourceId: "runtime" }, { ...saved.payload, href: "./OEBPS/chapter-1.xhtml" },
      { ...saved.payload, range: { unit: "utf16", start: -1, end: 5 } },
      { ...saved.payload, range: { unit: "utf16", start: 2, end: 9 } },
      { ...saved.payload, quote: { ...saved.payload.quote, normalization: "text-v1" } },
      { ...saved.payload, quote: { ...saved.payload.quote, exact: "\ud800".repeat(6) } },
      { ...saved.payload, quote: { ...saved.payload.quote, prefix: "a".repeat(65) } },
      { ...saved.payload, cfi: "" },
    ]) expect(await handle.resolveLocator({ kind: "epub-text", payload }, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const outOfBounds = { ...saved, payload: { ...saved.payload, range: { unit: "utf16" as const, start: 100, end: 106 } } };
    expect(await handle.captureLocator(selectionFor(outOfBounds), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const surrogate = { ...saved, payload: { ...saved.payload, range: { unit: "utf16" as const, start: 1, end: 1 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "TARGET" } } };
    expect(await handle.captureLocator(selectionFor(surrogate, "resume"), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const domSelection = { ...selectionFor(saved), payload: { ...selectionFor(saved).payload, node: document.createElement("p") } };
    expect(await handle.captureLocator(domSelection as unknown as Parameters<PublicationHandle["captureLocator"]>[0], context()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await handle.resolveLocator({ kind: "pdf", payload: {} }, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect((await handle.close(context())).ok).toBe(true);
  });
});


describe("G4 one-shot source locator proof", () => {
  it("flattens deeply nested unknown wrappers without losing later siblings or overflowing the JS stack", async () => {
    const depth = 3000;
    const zip = await contentZip("<x-test>".repeat(depth) + "<p>可定位文字</p>" + "</x-test>".repeat(depth)
      + "<pre>  after  </pre><p>  final  paragraph</p>");
    const data = await zip.generateAsync({ type: "uint8array" });
    const handle = await openZip(zip);
    const map = sectionMap(handle.content!()[0]);
    expect(map.text).toBe("可定位文字\n  after  \n final paragraph\n");
    const locator = currentLocator(handle, "可定位文字");
    await handle.close(context());
    const adapter = new EpubPublicationAdapter(vault(data));
    expect(await adapter.resolveSourceLocators({
      source: { ...source }, bytes: data, expectedSha256: await shaOf(data), expectedByteSize: data.length, locators: [locator],
    }, context())).toMatchObject({ ok: true, value: [{ status: "exact", payload: { sectionIndex: 0, start: 0, end: 5 } }] });
  }, 30000);

  async function fixtureForProof() {
    const zip = await contentZip('<p>first a📚b last</p><script>not readable</script>');
    const data = await zip.generateAsync({ type: "uint8array" });
    const handle = await openZip(zip);
    const locator = currentLocator(handle, "a📚b");
    const second = structuredClone(locator);
    second.payload.href = handle.content!()[1].sourceHref;
    const map = sectionMap(handle.content!()[1]);
    const candidate = map.nodes.find(item => item.canonicalEnd - item.canonicalStart > 4)!;
    const captured = captureEpubTextLocatorAt(map, candidate.canonicalStart, candidate.canonicalStart + 4, "highlight")!;
    expect(captured).toBeTruthy();
    const expected = await handle.resolveLocator(captured, context());
    await handle.close(context());
    const storage = vault(data), adapter = new EpubPublicationAdapter(storage);
    return { storage, adapter, locator, second: captured, expected, request: { source: { ...source }, bytes: data,
      expectedSha256: await shaOf(data), expectedByteSize: data.length, locators: [captured, locator, structuredClone(locator)] } };
  }
  it("resolves related unique spines once, preserves original indices/input order and releases parsed DOM trees", async () => {
    const f = await fixtureForProof();
    const parsedChapters: Document[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      const doc = originalParse.call(this, text, type);
      if (type === "application/xhtml+xml" || type === "text/html") parsedChapters.push(doc);
      return doc;
    });
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const result = await f.adapter.resolveSourceLocators(f.request, context());
      expect(result).toMatchObject({ ok: true, operationId: context().operationId });
      if (!result.ok) throw Error("proof failed");
      expect(result.value).toHaveLength(3);
      expect(result.value[0]).toEqual(f.expected.ok ? f.expected.value : null);
      expect(result.value[1]).toMatchObject({ status: "exact", payload: { href: f.locator.payload.href, sectionIndex: 0, start: f.locator.payload.range.start, end: f.locator.payload.range.end } });
      expect(result.value[2]).toEqual(result.value[1]);
      expect(parsedChapters).toHaveLength(2);
      expect(parsedChapters.every((doc) => (doc.body?.childNodes.length ?? 0) === 0)).toBe(true);
      expect(digest).toHaveBeenCalledTimes(1);
      expect(f.storage.read).not.toHaveBeenCalled(); expect(f.storage.exists).not.toHaveBeenCalled();
    } finally { parseSpy.mockRestore(); digest.mockRestore(); }
  });
  it("proves canonical text around raster, unavailable and filtered content without encoding images", async () => {
    const zip = await contentZip('<p>before <img src="image.png" alt="local pixel"/> after</p>'
      + '<p>external <img src="https://invalid.example/external.png"/> and <img src="bad.png"/> references</p>'
      + '<svg xmlns="http://www.w3.org/2000/svg"><text>excluded</text></svg>');
    for (const name of ["image", "bad"]) {
      zip.file(`OEBPS/${name}.png`, name === "image" ? pixelPng() : Uint8Array.of(1, 2, 3));
    }
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>",
      '<item id="image" href="image.png" media-type="image/png"/>'
      + '<item id="bad" href="bad.png" media-type="image/png"/></manifest>'));
    const original = await openZip(zip);
    const locators = ["before", "after", "external", "references"].map(word => currentLocator(original, word));
    const expected = await Promise.all(locators.map(locator => original.resolveLocator(locator, context())));
    await original.close(context());
    const data = await zip.generateAsync({ type: "uint8array" });
    const storage = vault(data), adapter = new EpubPublicationAdapter(storage);
    const request = { source, bytes: data, expectedSha256: await shaOf(data), expectedByteSize: data.length, locators };
    const load = JSZip.loadAsync.bind(JSZip), rasterReads: string[] = [];
    let failRasterRead = false;
    const spy = vi.spyOn(JSZip, "loadAsync").mockImplementation(async (...args) => {
      const archive = await load(...args);
      for (const name of ["image", "bad"]) {
        const entry = archive.file(`OEBPS/${name}.png`)!;
        const read = entry.async.bind(entry);
        entry.async = (async (type: any) => {
          rasterReads.push(name);
          if (name === "image" && failRasterRead) throw new Error("fixture raster read failed");
          return read(type);
        }) as typeof entry.async;
      }
      return archive;
    });
    const encode = vi.spyOn(globalThis, "btoa");
    const encodeNative = typeof (Uint8Array.prototype as any).toBase64 === "function"
      ? vi.spyOn(Uint8Array.prototype as any, "toBase64") : undefined;
    try {
      expect(await adapter.resolveSourceLocators(request, context())).toEqual(okResult(
        context().operationId, expected.map(result => result.ok ? result.value : null)));
      expect(rasterReads).toEqual(["image", "bad"]);
      expect(encode).not.toHaveBeenCalled();
      if (encodeNative) expect(encodeNative).not.toHaveBeenCalled();
      failRasterRead = true;
      expect(await adapter.resolveSourceLocators(request, context())).toMatchObject({ ok: false, error: { code: "failed" } });
    } finally {
      encodeNative?.mockRestore();
      encode.mockRestore();
      spy.mockRestore();
    }
  });

  it.each(["sha", "size", "path", "malformed-locator", "cancelled"])("refuses %s before parsing or Vault access", async mode => {
    const f = await fixtureForProof(), controller = new AbortController();
    if (mode === "sha") f.request.expectedSha256 = "0".repeat(64);
    if (mode === "size") f.request.expectedByteSize++;
    if (mode === "path") f.request.source.relativePath = "../foreign.epub";
    if (mode === "malformed-locator") f.request.locators[0].payload.range.start = -1;
    if (mode === "cancelled") controller.abort();
    const zipLoad = vi.spyOn(JSZip, "loadAsync");
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString");
    try {
      expect(await f.adapter.resolveSourceLocators(f.request, context(controller.signal))).toMatchObject({ ok: false });
      expect(zipLoad).not.toHaveBeenCalled();
      expect(parseSpy).not.toHaveBeenCalled();
    } finally { zipLoad.mockRestore(); parseSpy.mockRestore(); }
    expect(f.storage.read).not.toHaveBeenCalled();
  });
  it("snapshots source bytes/locators/context before digest awaits", async () => {
    const f = await fixtureForProof(), ctx = context();
    const pending = f.adapter.resolveSourceLocators(f.request, ctx);
    f.request.bytes.fill(0); f.request.locators[0].payload.href = "foreign.xhtml";
    f.request.expectedSha256 = "f".repeat(64); f.request.source.relativePath = "library/foreign.epub";
    ctx.operationId = "foreign-operation"; ctx.generation = 99;
    const result = await pending;
    expect(result).toMatchObject({ ok: true, operationId: "epub-test" });
    if (result.ok) expect(result.value[0]).toEqual(f.expected.ok ? f.expected.value : null);
  });
  it.each(["chapter-read", "chapter-empty-cleanup", "cancel-during-read"])("cleans chapter DOM and preserves failures on %s", async mode => {
    const f = await fixtureForProof(), controller = new AbortController();
    const actualLoad = JSZip.loadAsync.bind(JSZip);
    const loadSpy = vi.spyOn(JSZip, "loadAsync").mockImplementationOnce(async (...args) => {
      const archive = await actualLoad(...args);
      const entry = archive.file("OEBPS/chapter-1.xhtml")!;
      const actualAsync = entry.async.bind(entry);
      entry.async = (async (type: any) => {
        if (mode === "chapter-read") throw Error("chapter read failed");
        const value = await actualAsync(type);
        if (mode === "cancel-during-read") controller.abort();
        return value;
      }) as typeof entry.async;
      return archive;
    });
    const parsedDocs: Document[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      const doc = originalParse.call(this, text, type);
      if (type === "application/xhtml+xml" || type === "text/html") {
        parsedDocs.push(doc);
        if (mode === "chapter-empty-cleanup" && doc.body) {
          vi.spyOn(doc.body, "replaceChildren").mockImplementationOnce(() => { throw Error("cleanup failed"); });
        }
      }
      return doc;
    });
    try {
      expect(await f.adapter.resolveSourceLocators(f.request, context(controller.signal))).toMatchObject({
        ok: false, error: { code: mode === "cancel-during-read" ? "cancelled" : "failed" },
      });
      if (mode !== "chapter-read") {
        expect(parsedDocs.length).toBeGreaterThan(0);
      }
    } finally { loadSpy.mockRestore(); parseSpy.mockRestore(); }
  });
  it.each(["missing-member", "unsafe-manifest", "unsafe-zip"])("rejects unreferenced global %s damage", async mode => {
    const f = await fixtureForProof(), zip = await JSZip.loadAsync(f.request.bytes);
    if (mode === "missing-member") zip.remove("OEBPS/chapter-2.xhtml");
    if (mode === "unsafe-manifest") zip.file("OEBPS/content.opf", (await zip.file("OEBPS/content.opf")!.async("string")).replace('href="chapter-2.xhtml"', 'href="%2e%2e/evil.xhtml"'));
    if (mode === "unsafe-zip") zip.file("../evil.txt", "evil");
    const data = await zip.generateAsync({ type: "uint8array" });
    expect(await f.adapter.resolveSourceLocators({ ...f.request, bytes: data, expectedByteSize: data.length, expectedSha256: await shaOf(data), locators: [f.locator] }, context())).toMatchObject({ ok: false });
  });
  it("leaves duplicate href ambiguous without loading either duplicated section", async () => {
    const f = await fixtureForProof(), zip = await JSZip.loadAsync(f.request.bytes);
    zip.file("OEBPS/content.opf", (await zip.file("OEBPS/content.opf")!.async("string")).replace('<itemref idref="c2"/>', '<itemref idref="c1"/>'));
    const data = await zip.generateAsync({ type: "uint8array" });
    const parsedChapters: Document[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      const doc = originalParse.call(this, text, type);
      if (type === "application/xhtml+xml" || type === "text/html") parsedChapters.push(doc);
      return doc;
    });
    try {
      const result = await f.adapter.resolveSourceLocators({ ...f.request, bytes: data, expectedByteSize: data.length, expectedSha256: await shaOf(data), locators: [f.locator] }, context());
      expect(result).toMatchObject({ ok: true, value: [{ status: "ambiguous", candidates: [{ sectionIndex: 0 }, { sectionIndex: 1 }], reason: "duplicate-spine-href" }] });
      expect(parsedChapters).toHaveLength(0);
    } finally { parseSpy.mockRestore(); }
  });
  it.each(["moved-range", "split-surrogate", "missing-href"])("preserves full-open locator semantics for %s without inventing exact coordinates", async mode => {
    const f = await fixtureForProof(), locator = structuredClone(f.locator);
    if (mode === "moved-range") { locator.payload.range.start--; locator.payload.range.end--; }
    if (mode === "split-surrogate") { locator.payload.range.start += 2; locator.payload.range.end += 2; }
    if (mode === "missing-href") locator.payload.href = "missing.xhtml";
    const opened = await f.adapter.open(source, context()); if (!opened.ok) throw Error("reference open failed");
    const expected = await opened.value.resolveLocator(locator, context()); await opened.value.close(context());
    const result = await f.adapter.resolveSourceLocators({ ...f.request, locators: [locator] }, context());
    expect(result.ok && result.value[0]).toEqual(expected.ok ? expected.value : null);
    if (mode === "missing-href") expect(result).toMatchObject({ ok: true, value: [{ status: "missing" }] });
    // The shared locator deliberately recovers full quote context, but these moved coordinates
    // cannot prove source order; BookNotes must require equality with the original requested range.
    if (mode !== "missing-href") expect(result).toMatchObject({ ok: true, value: [{ status: "exact", reason: "recovered-by-context",
      payload: { start: f.locator.payload.range.start, end: f.locator.payload.range.end } }] });
    if (mode !== "missing-href" && result.ok && (result.value[0].status === "exact" || result.value[0].status === "approximate")) {
      expect(result.value[0].payload.start).not.toBe(locator.payload.range.start);
    }
  });
  it.each(["valid-image", "bad-signature", "unsafe-reference"])("uses the same relevant image safety/profile as open for %s", async mode => {
    const zip = await contentZip(`<img src="${mode === "unsafe-reference" ? "https://foreign.test/pixel.png" : "images/pixel.png"}" alt="not locator text"/>`);
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="pixel" href="images/pixel.png" media-type="image/png"/></manifest>'));
    zip.file("OEBPS/images/pixel.png", mode === "bad-signature" ? new Uint8Array([1, 2, 3]) : pixelPng());
    const data = await zip.generateAsync({ type: "uint8array" }), adapter = new EpubPublicationAdapter(vault(data));
    const opened = await adapter.open(source, context()); if (!opened.ok) throw Error("reference image open failed");
    const locator: TypedEpubTextLocator = { kind: "epub-text", payload: { href: opened.value.content!()[0].sourceHref,
      range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" } } };
    const expected = await opened.value.resolveLocator(locator, context()); await opened.value.close(context());
    const result = await adapter.resolveSourceLocators({ source, bytes: data, expectedSha256: await shaOf(data), expectedByteSize: data.length, locators: [locator] }, context());
    expect(result.ok && result.value[0]).toEqual(expected.ok ? expected.value : null);
    if (mode === "valid-image") expect(result).toMatchObject({ ok: true, value: [{ status: "approximate", reason: "image-only-chapter-resume" }] });
    else expect(result).toMatchObject({ ok: true, value: [{ status: "missing" }] });
  });
  it.each([true, false])("requires the requested image to decode for source-only precision, live index=%s", async live => {
    const zip = await contentZip('<img src="good.png"/><img src="truncated.png"/>');
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="g" href="good.png" media-type="image/png"/><item id="b" href="truncated.png" media-type="image/png"/></manifest>'));
    zip.file("OEBPS/good.png", pixelPng()); zip.file("OEBPS/truncated.png", pixelPng().slice(0, 8));
    const data = await zip.generateAsync({ type: "uint8array" }), sha = await shaOf(data), ctx = { ...context(), bookId: source.sourceId };
    const adapter = new EpubPublicationAdapter(vault(data)), opened = await adapter.open(source, ctx, { locatorSourceSha256: sha });
    if (!opened.ok) throw Error("image fixture did not open");
    const section = opened.value.content!()[0], locators: TypedEpubTextLocator[] = section.nodes.flatMap(node => node.kind === "image" ? [{
      kind: "epub-text", payload: { ...epubImagePointHints({ cfiPath: node.imageCfiPath!, sourceSha256: sha, offset: 0.25 }), href: section.sourceHref,
        range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" } },
    }] : []);
    expect(locators).toHaveLength(2);
    if (!live) await opened.value.close(ctx);
    const decode = vi.fn(async function(this: HTMLImageElement) {
      if (this.src !== `data:image/png;base64,${pngBase64}`) throw new Error("truncated");
    });
    const previous = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode });
    try {
      const result = await adapter.resolveSourceLocators({ bytes: data, source, expectedByteSize: data.length, expectedSha256: sha,
        locators: [locators[0], locators[0], locators[1]] }, ctx);
      expect(result).toMatchObject({ ok: true, value: [{ status: "exact" }, { status: "exact" }, { status: "missing", reason: "image-resume-decode-unconfirmed" }] });
      expect(decode).toHaveBeenCalledTimes(2);
    } finally {
      if (previous) Object.defineProperty(HTMLImageElement.prototype, "decode", previous); else Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
      if (live) await opened.value.close(ctx);
    }
  });

  it("does not parse unrelated chapter bodies: position proof is deliberately narrower than complete open", async () => {
    const f = await fixtureForProof();
    const actualLoad = JSZip.loadAsync.bind(JSZip);
    let chapter2Reads = 0;
    const loadSpy = vi.spyOn(JSZip, "loadAsync").mockImplementation(async (...args) => {
      const archive = await actualLoad(...args);
      const chapter2 = archive.file("OEBPS/chapter-2.xhtml")!;
      chapter2.async = (async () => {
        chapter2Reads += 1;
        throw Error("unreferenced chapter content failure");
      }) as typeof chapter2.async;
      return archive;
    });
    const parsedChapters: Document[] = [];
    const originalParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
      const doc = originalParse.call(this, text, type);
      if (type === "application/xhtml+xml" || type === "text/html") parsedChapters.push(doc);
      return doc;
    });
    try {
      expect(await f.adapter.resolveSourceLocators({ ...f.request, locators: [f.locator] }, context())).toMatchObject({ ok: true, value: [{ status: "exact" }] });
      expect(parsedChapters).toHaveLength(1);
      expect(chapter2Reads).toBe(0);
      expect(await f.adapter.open(source, context())).toMatchObject({ ok: false, error: { code: "failed" } });
      expect(chapter2Reads).toBe(1);
    } finally { loadSpy.mockRestore(); parseSpy.mockRestore(); }
  });

  describe("live Reader locator maps", () => {
    const readerContext = (generation: number) => ({ ...context(), bookId: source.sourceId, generation });
    const createService = (storage: VaultAdapter) => {
      const result = createPublicationService("create", { adapters: [new EpubPublicationAdapter(storage)] });
      if (!result.ok) throw Error("EPUB service creation failed");
      return result.value;
    };
    const openReader = async (service: ReturnType<typeof createService>, ctx: OperationContext, sha: string) => {
      const opened = await service.open(source, ctx, { locatorSourceSha256: sha });
      if (!opened.ok) throw Error("Reader open failed", { cause: opened.error });
      return opened.value;
    };
    const readProof = async (storage: VaultAdapter, ctx: OperationContext, expectedSha256: string,
      expectedByteSize: number, locators: TypedEpubTextLocator[]) => {
      // Like BookNotes, pass the bytes read for this proof, not those used to open the Reader.
      const fresh = await storage.read("ob-ebook/library/book-1.epub", ctx);
      if (!fresh.ok) throw Error("fixture read failed", { cause: fresh.error });
      return { source: { ...source }, bytes: fresh.value, expectedSha256, expectedByteSize, locators };
    };

    it("reopens unchanged bytes without unzipping or parsing, with independent content, target tokens and fresh source checks", async () => {
      const make = async (word: string) => (await contentZip(`<p id="here">${word}</p><a href="#here">go</a>`))
        .generateAsync({ type: "uint8array" });
      const original = await make("alpha"), changed = await make("bravo"), sha = await shaOf(original);
      expect(original.length).toBe(changed.length);
      const storage = vault(original), service = createService(storage), firstCtx = readerContext(1), next = readerContext(2);
      const first = await openReader(service, firstCtx, sha), token = first.content!()[0].targetToken!;
      const locator = currentLocator(first, "alpha"); first.content!()[0].text = "untrusted caller edit";
      expect((await first.close(firstCtx)).ok).toBe(true);
      const zipLoad = vi.spyOn(JSZip, "loadAsync"), digest = vi.spyOn(crypto.subtle, "digest");
      try {
        const reopened = await openReader(service, next, sha);
        expect(zipLoad).not.toHaveBeenCalled(); expect(storage.read).toHaveBeenCalledTimes(2); expect(digest).toHaveBeenCalledOnce();
        const section = reopened.content!()[0]; expect(section.text).toContain("alpha"); expect(section.targetToken).not.toBe(token);
        const container = document.createElement("div"); renderG2Content(container, reopened.content!());
        expect(await reopened.resolveNavigationTarget!(container.querySelector<HTMLElement>("[data-obe-ref]")!.dataset.obeRef!, next))
          .toMatchObject({ ok: true, value: { sectionIndex: 0 } });
        expect(await reopened.resolveNavigationTarget!(reopened.navigation().entries[0].targetToken!, next)).toMatchObject({ ok: true });
        expect(await reopened.resolveNavigationTarget!(token, next)).toMatchObject({ ok: false });
        expect(await reopened.resolveLocator(locator, next)).toMatchObject({ ok: true, value: { status: "exact" } });
        expect((await reopened.close(next)).ok).toBe(true);
        vi.mocked(storage.read).mockImplementation(async (_path, ctx) => okResult(ctx.operationId, changed));
        expect(await service.open(source, next, { expectedSha256: sha, locatorSourceSha256: sha })).toMatchObject({ ok: false, error: { code: "source-changed" } });
        const replacement = await openReader(service, next, sha);
        expect(zipLoad).toHaveBeenCalledOnce(); expect(replacement.content!()[0].text).toContain("bravo");
        expect((await replacement.close(next)).ok).toBe(true);
      } finally { zipLoad.mockRestore(); digest.mockRestore(); }
    });

    it("rebuilds released locator maps from the checked reopen projection", async () => {
      const data = await (await contentZip("<p>first target last</p>")).generateAsync({ type: "uint8array" });
      const storage = vault(data), service = createService(storage), sha = await shaOf(data);
      const firstCtx = readerContext(1), first = await openReader(service, firstCtx, sha);
      const locator = currentLocator(first, "target");
      const next = readerContext(2);
      await first.close(firstCtx);
      const originalDeref = WeakRef.prototype.deref;
      let evicted = false;
      const weak = vi.spyOn(WeakRef.prototype, "deref").mockImplementation(function (this: WeakRef<object>) {
        const value = originalDeref.call(this);
        if (Array.isArray(value) && Array.isArray(value[0]?.map?.nodes) === false
          && value[0]?.map?.profile === EPUB_TEXT_NORMALIZATION) {
          evicted = true;
          return undefined;
        }
        return value;
      });
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      try {
        const reopened = await openReader(service, next, sha);
        try {
          expect(evicted).toBe(true);
          expect(zipLoad).not.toHaveBeenCalled();
          expect(storage.read).toHaveBeenCalledTimes(2);
          expect(await reopened.resolveLocator(locator, next)).toMatchObject({ ok: true, value: { status: "exact" } });
        } finally { await reopened.close(next); }
      } finally { weak.mockRestore(); zipLoad.mockRestore(); }
    });

    it("reopens repeated rasters from a bounded projection while retaining handle-local content and image points", async () => {
      const zip = await contentZip('<p>readable</p>' + '<figure><img src="image.png"/></figure>'.repeat(20));
      const image = new Uint8Array(256 * 1024);
      image.set(pixelPng());
      zip.file("OEBPS/image.png", image);
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace("</manifest>",
        '<item id="image" href="image.png" media-type="image/png"/></manifest>'));
      const data = await zip.generateAsync({ type: "uint8array" }), sha = await shaOf(data);
      const storage = vault(data), service = createService(storage), firstCtx = readerContext(1), next = readerContext(2);
      const first = await openReader(service, firstCtx, sha);
      function imagesIn(nodes: readonly PublicationContentNode[]): Array<Extract<PublicationContentNode, { kind: "image" }>> {
        return nodes.flatMap(node => node.kind === "element" ? imagesIn(node.children) : node.kind === "image" ? [node] : []);
      }
      const firstSections = first.content!();
      const images = imagesIn(firstSections[0].nodes);
      expect(images).toHaveLength(20);
      expect(images[0].src.length * images.length).toBeGreaterThan(4 * 1024 * 1024);
      const expectedSrc = images[0].src;
      const expectedPaths = images.map(image => image.imageCfiPath);
      const token = firstSections[0].targetToken;
      images[0].src = "caller cannot replace the cached image";
      await first.close(firstCtx);
      expect(first.content!()).toEqual([]);
      expect(firstSections[0].targetToken).toBe(token);
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      try {
        const reopened = await openReader(service, next, sha);
        const secondSections = reopened.content!();
        const secondImages = imagesIn(secondSections[0].nodes);
        expect(zipLoad).not.toHaveBeenCalled();
        expect(storage.read).toHaveBeenCalledTimes(2);
        expect(secondSections[0].targetToken).not.toBe(token);
        expect(secondImages.map(image => image.imageCfiPath)).toEqual(expectedPaths);
        expect(secondImages.every(image => image.src === expectedSrc)).toBe(true);
        const flow = document.createElement("div");
        renderG2Content(flow, secondSections);
        expect(flow.querySelectorAll("img")).toHaveLength(20);
        expect((await reopened.close(next)).ok).toBe(true);
      } finally {
        zipLoad.mockRestore();
      }
    });

    it("reopens a densely formatted chapter within the same budget without losing text, presentation or link identity", async () => {
      const body = '<p id="start" lang="zh">原文 <strong>er-literal-7</strong><a href="#start">返回</a></p>'
        + '<blockquote><p lang="fr">déjà <em>vu</em><br/>📖</p></blockquote>'.repeat(1250)
        + '<pre>' + "x".repeat(1_920_000) + '</pre>';
      const data = await (await contentZip(body)).generateAsync({ type: "uint8array", compression: "DEFLATE" });
      const storage = vault(data), service = createService(storage), sha = await shaOf(data);
      const firstCtx = readerContext(1), first = await openReader(service, firstCtx, sha);
      const snapshot = (section: PublicationContentSection) => JSON.stringify(section.nodes, (key, value: unknown) =>
        (key === "targetToken" || key === "refToken") && typeof value === "string"
          ? value.replace(section.runtimeScope!, "scope") : value);
      const before = first.content!()[0], expected = snapshot(before);
      expect(JSON.stringify(before).length).toBeGreaterThan(4 * 1024 * 1024);
      expect(expected).toContain("refToken");
      expect(expected).toContain("epubPresentation");
      expect(expected).toContain("er-literal-7");
      expect((await first.close(firstCtx)).ok).toBe(true);
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      try {
        const next = readerContext(2), reopened = await openReader(service, next, sha);
        const after = reopened.content!()[0];
        expect(zipLoad).not.toHaveBeenCalled();
        expect(after.runtimeScope).not.toBe(before.runtimeScope);
        expect(after.text === before.text && snapshot(after) === expected).toBe(true);
        expect(after.nodes[1]).not.toBe(before.nodes[1]);
        expect((await reopened.close(next)).ok).toBe(true);
      } finally { zipLoad.mockRestore(); }
    }, 30_000);

    it("does not cache an oversized projection, or serve a cached book after deletion", async () => {
      // Stored both as fallback text and in its text node; compressed EPUB size is not a memory bound.
      const data = await (await contentZip(`<p>${"x".repeat(2_200_000)}</p>`)).generateAsync({ type: "uint8array", compression: "DEFLATE" });
      const storage = vault(data), service = createService(storage), sha = await shaOf(data);
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      try {
        for (const generation of [1, 2]) {
          const ctx = readerContext(generation), handle = await openReader(service, ctx, sha);
          expect((await handle.close(ctx)).ok).toBe(true);
        }
        expect(zipLoad).toHaveBeenCalledTimes(2);
        const smallStorage = vault(), smallService = createService(smallStorage), ctx = readerContext(3);
        const small = await openReader(smallService, ctx, expectedSha256); expect((await small.close(ctx)).ok).toBe(true);
        vi.mocked(smallStorage.exists).mockImplementation(async (_path, c) => okResult(c.operationId, false));
        expect(await smallService.open(source, readerContext(4), { locatorSourceSha256: expectedSha256 })).toMatchObject({ ok: false, error: { code: "missing" } });
      } finally { zipLoad.mockRestore(); }
    });

    it("uses one fresh read and digest on live hit, avoiding ZIP load and chapter parses", async () => {
      const zip = new JSZip();
      const indices = Array.from({ length: 12 }, (_, index) => index);
      zip.file("mimetype", "application/epub+zip");
      zip.file("META-INF/container.xml", '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>');
      zip.file("OEBPS/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
        + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">synthetic</dc:identifier>'
        + '<dc:title>Synthetic large EPUB</dc:title><dc:language>en</dc:language></metadata><manifest>'
        + indices.map(i => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join("")
        + "</manifest><spine>" + indices.map(i => `<itemref idref="c${i}"/>`).join("") + "</spine></package>");
      const repeated = `<p>${"before ".repeat(12)}repeat-target${" after".repeat(12)}</p>`;
      for (const i of indices) {
        const paragraphs = Array.from({ length: 48 }, (_, p) => `<p>Chapter ${i}, paragraph ${p}. ${"Synthetic test text. ".repeat(24)}</p>`);
        const body = `<p>unique-target-${i} end</p>${paragraphs.join("")}${repeated}${repeated}`;
        zip.file(`OEBPS/c${i}.xhtml`, chapterXml(body).replace("<body>", "<head><title>Chapter</title></head><body>"));
      }
      const data = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
      const sha = await shaOf(data), storage = vault(data), service = createService(storage), ctx = readerContext(7);
      const handle = await openReader(service, ctx, sha);
      const locatorAt = (index: number, quote: string) => {
        const map = sectionMap(handle.content!()[index]);
        const start = map.text.indexOf(quote);
        return captureEpubTextLocatorAt(map, start, start + quote.length, "highlight")!;
      };
      const locators = [locatorAt(10, "unique-target-10"), locatorAt(0, "unique-target-0"),
        locatorAt(5, "unique-target-5"), locatorAt(5, "repeat-target"), locatorAt(5, "unique-target-5")];
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      let chapterParses = 0;
      const originalParse = DOMParser.prototype.parseFromString;
      const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text: string, type: DOMParserSupportedType) {
        if (type === "application/xhtml+xml" || type === "text/html") chapterParses += 1;
        return originalParse.call(this, text, type);
      });
      const digest = vi.spyOn(crypto.subtle, "digest");
      try {
        const hit = await service.resolveSourceLocators!(await readProof(storage, ctx, sha, data.length, locators), ctx);
        expect(hit).toMatchObject({ ok: true, value: [
          { status: "exact", payload: { sectionIndex: 10 } }, { status: "exact", payload: { sectionIndex: 0 } },
          { status: "exact", payload: { sectionIndex: 5 } }, { status: "ambiguous", reason: "multiple-quote-context-matches" },
          { status: "exact", payload: { sectionIndex: 5 } },
        ] });
        expect(storage.read).toHaveBeenCalledTimes(2); // Initial Reader open + this proof's read.
        expect(digest).toHaveBeenCalledOnce();
        expect(zipLoad).not.toHaveBeenCalled(); expect(chapterParses).toBe(0);

        const coldCtx = readerContext(8); // Same bytes, no eligible live Reader in this generation.
        const cold = await service.resolveSourceLocators!(await readProof(storage, coldCtx, sha, data.length, locators), coldCtx);
        expect(cold).toEqual(hit);
        expect(storage.read).toHaveBeenCalledTimes(3); expect(digest).toHaveBeenCalledTimes(2);
        expect(zipLoad).toHaveBeenCalledOnce(); expect(chapterParses).toBe(3);
      } finally {
        zipLoad.mockRestore(); parseSpy.mockRestore(); digest.mockRestore();
        expect((await handle.close(ctx)).ok).toBe(true);
      }
    });

    it("does not trust a live Reader when a new read returns changed, same-size EPUB bytes", async () => {
      const old = await (await contentZip("<p>old needle here</p>")).generateAsync({ type: "uint8array" });
      const next = await (await contentZip("<p>new target here</p>")).generateAsync({ type: "uint8array" });
      expect(next.length).toBe(old.length);
      let current = old;
      const storage = vault(old), service = createService(storage), ctx = readerContext(7), sha = await shaOf(old);
      vi.mocked(storage.read).mockImplementation(async (_path, ctx) => okResult(ctx.operationId, current.slice()));
      const handle = await openReader(service, ctx, sha);
      const locators = [currentLocator(handle, "needle")];
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      try {
        current = next;
        expect(await service.resolveSourceLocators!(await readProof(storage, ctx, sha, old.length, locators), ctx))
          .toMatchObject({ ok: false, error: { code: "source-changed" } });
        expect(zipLoad).not.toHaveBeenCalled();
        // Even if the BookDocument is legitimately rebound, the old Reader maps are not its maps.
        expect(await service.resolveSourceLocators!(await readProof(storage, ctx, await shaOf(next), next.length, locators), ctx))
          .toMatchObject({ ok: true, value: [{ status: "missing", reason: "quote-context-not-found" }] });
        expect(zipLoad).toHaveBeenCalledOnce();
        expect(storage.read).toHaveBeenCalledTimes(3);
      } finally { zipLoad.mockRestore(); expect((await handle.close(ctx)).ok).toBe(true); }
    });

    it("rechecks liveness after digest and revokes reuse on close without evicting a newer Reader", async () => {
      const data = await (await contentZip("<p>first target last</p>")).generateAsync({ type: "uint8array" });
      const sha = await shaOf(data), storage = vault(data), service = createService(storage), firstCtx = readerContext(7);
      const first = await openReader(service, firstCtx, sha);
      const locators = [currentLocator(first, "target")];
      const request = await readProof(storage, firstCtx, sha, data.length, locators);
      const actualDigest = crypto.subtle.digest.bind(crypto.subtle);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const digest = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
        await gate;
        return actualDigest(...args);
      });
      const zipLoad = vi.spyOn(JSZip, "loadAsync");
      let second: PublicationHandle | undefined;
      const secondCtx = readerContext(8);
      try {
        const inFlight = service.resolveSourceLocators!(request, firstCtx);
        expect(digest).toHaveBeenCalledOnce();
        expect(await first.close(firstCtx)).toMatchObject({ ok: true });
        release();
        const afterClose = await inFlight;
        expect(afterClose).toMatchObject({ ok: true, value: [{ status: "exact" }] });
        expect(zipLoad).toHaveBeenCalledOnce();

        second = await openReader(service, secondCtx, sha);
        zipLoad.mockClear();
        expect((await first.close(firstCtx)).ok).toBe(true); // Repeating old close cannot evict the reopened Reader.
        expect(await service.resolveSourceLocators!(await readProof(storage, secondCtx, sha, data.length, locators), secondCtx))
          .toEqual(afterClose);
        expect(zipLoad).not.toHaveBeenCalled();
        expect(await service.resolveSourceLocators!(await readProof(storage, firstCtx, sha, data.length, locators), firstCtx))
          .toEqual(afterClose);
        expect(zipLoad).toHaveBeenCalledOnce(); // A request for the original generation has no live maps.
      } finally {
        release();
        digest.mockRestore(); zipLoad.mockRestore();
        expect((await first.close(firstCtx)).ok).toBe(true);
        if (second) expect((await second.close(secondCtx)).ok).toBe(true);
      }
    });
  });

  describe("Native resource isolation, zero Blob URLs & EPUB2/EPUB3 edge cases", () => {
    function urlRegistry() {
      const live = new Map<string, number>();
      const created: { url: string; size: number; type: string }[] = [];
      const revoke = vi.fn((url: string) => { live.delete(url); });
      const constructors = [...new Set([URL, window.URL])];
      const descriptors = constructors.map(target => ({ target,
        create: Object.getOwnPropertyDescriptor(target, "createObjectURL"),
        revoke: Object.getOwnPropertyDescriptor(target, "revokeObjectURL") }));
      for (const target of constructors) {
        Object.defineProperty(target, "createObjectURL", { configurable: true, value: (blob: Blob) => {
          const url = `blob:native-${created.length}`;
          created.push({ url, size: blob.size, type: blob.type });
          live.set(url, blob.size);
          return url;
        } });
        Object.defineProperty(target, "revokeObjectURL", { configurable: true, value: revoke });
      }
      return { live, created, revoke,
        restore: () => {
          for (const { target, create, revoke: previousRevoke } of descriptors) {
            if (create) Object.defineProperty(target, "createObjectURL", create);
            else Reflect.deleteProperty(target, "createObjectURL");
            if (previousRevoke) Object.defineProperty(target, "revokeObjectURL", previousRevoke);
            else Reflect.deleteProperty(target, "revokeObjectURL");
          }
        } };
    }
    async function resourceZip() {
      const zip = await contentZip('<p id="target">first a📚b last</p><img src="images/pixel.png"/>');
      zip.file("OEBPS/images/pixel.png", pixelPng());
      zip.file("OEBPS/styles.css", 'p::before { content: "资源📚"; } p { background: url("images/pixel.png"); }');
      zip.file("OEBPS/print.css", "p { color: black; }");
      zip.file("OEBPS/content.opf", (await zip.file("OEBPS/content.opf")!.async("string"))
        .replace("</manifest>", '<item id="pixel" href="images/pixel.png" media-type="image/png"/>'
          + '<item id="print" href="print.css" media-type="text/css"/></manifest>'));
      return zip;
    }

    it.each(["inspectBytes", "inspect", "readCover", "open"] as const)("allocates zero Blob URLs across %s and leaves foreign URLs untouched", async operation => {
      const zip = await resourceZip(), data = await zip.generateAsync({ type: "uint8array" });
      const adapter = new EpubPublicationAdapter(vault(data)), urls = urlRegistry();
      const foreign = URL.createObjectURL(new Blob(["foreign"]));
      try {
        if (operation === "open") {
          const handle = await openZip(zip), locator = currentLocator(handle, "a📚b");
          expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: true, value: { status: "exact" } });
          expect((await handle.close(context())).ok).toBe(true);
          expect(await handle.resolveLocator(locator, context())).toMatchObject({ ok: false, error: { code: "stale" } });
        } else if (operation === "readCover") {
          expect(await adapter.readCover(source, context())).toEqual(okResult(context().operationId, null));
        } else {
          expect(await (operation === "inspect" ? adapter.inspect(source, context()) : adapter.inspectBytes(data, context())))
            .toMatchObject({ ok: true, value: { title: "M0 Fixture Book", format: "epub" } });
        }
        expect(urls.created).toHaveLength(1); // Only the test's foreign URL was ever created.
        expect([...urls.live]).toEqual([[foreign, 7]]);
        expect(urls.revoke).not.toHaveBeenCalled();
      } finally { urls.restore(); }
    });

    it("preserves cancellation and parse cause when unzip or chapter reads reject during abort", async () => {
      const f = await fixtureForProof(), data = await (await resourceZip()).generateAsync({ type: "uint8array" });
      const request = { ...f.request, bytes: data, expectedByteSize: data.length, expectedSha256: await shaOf(data) };
      for (const operation of ["inspectBytes", "open", "proof"] as const) {
        const controller = new AbortController(), parseError = Error(`aborted ${operation}`);
        if (operation === "inspectBytes") {
          const spy = vi.spyOn(JSZip, "loadAsync").mockImplementationOnce(async () => {
            await Promise.resolve(); controller.abort(); throw parseError;
          });
          try {
            const result = await new EpubPublicationAdapter(vault(data)).inspectBytes(data, context(controller.signal));
            expect(result).toMatchObject({ ok: false, error: { code: "cancelled", cause: parseError } });
          } finally { spy.mockRestore(); }
        } else {
          const actualLoad = JSZip.loadAsync.bind(JSZip);
          const spy = vi.spyOn(JSZip, "loadAsync").mockImplementationOnce(async (...args) => {
            const archive = await actualLoad(...args);
            const entry = archive.file("OEBPS/chapter-1.xhtml")!;
            entry.async = (async () => {
              await Promise.resolve(); controller.abort(); throw parseError;
            }) as typeof entry.async;
            return archive;
          });
          try {
            const adapter = new EpubPublicationAdapter(vault(data)), ctx = context(controller.signal);
            const result = operation === "proof" ? await adapter.resolveSourceLocators(request, ctx) : await adapter.open(source, ctx);
            expect(result).toMatchObject({ ok: false, error: { code: "cancelled", cause: parseError } });
          } finally { spy.mockRestore(); }
        }
      }
    });

    it("parses EPUB3 nested nav.xhtml, heading spans, relative percent-encoded hrefs, and page-list labels", async () => {
      const zip = new JSZip();
      zip.file("mimetype", "application/epub+zip");
      zip.file("META-INF/container.xml", '<container><rootfiles><rootfile full-path="OPS/sub/content.opf"/></rootfiles></container>');
      zip.file("OPS/sub/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
        + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB3 Edge Book</dc:title><dc:creator>Ada</dc:creator><dc:language>en-US</dc:language></metadata>'
        + '<manifest><item id="nav" href="nav/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        + '<item id="c1" href="../Text/ch%201.xhtml" media-type="application/xhtml+xml"/>'
        + '<item id="c2" href="../Text/ch%202.xhtml" media-type="application/xhtml+xml"/></manifest>'
        + '<spine><itemref idref="c1"/><itemref idref="c2" linear="no"/></spine></package>');
      zip.file("OPS/sub/nav/nav.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>'
        + '<nav epub:type="toc"><ol>'
        + '<li><span>Part One</span><ol><li><a href="../../Text/ch%201.xhtml#p1">Chapter 1</a></li></ol></li>'
        + '<li><a href="../../Text/ch%202.xhtml">Chapter 2</a></li>'
        + '</ol></nav>'
        + '<nav epub:type="page-list"><ol><li><a href="../../Text/ch%201.xhtml#p1">iv</a></li><li><a href="../../Text/ch%202.xhtml">12</a></li></ol></nav>'
        + '</body></html>');
      zip.file("OPS/Text/ch 1.xhtml", chapterXml('<p id="p1">First</p>'));
      zip.file("OPS/Text/ch 2.xhtml", chapterXml('<p>Second appendix</p>'));
      const handle = await openZip(zip);
      try {
        expect(handle.metadata()).toEqual({ title: "EPUB3 Edge Book", authors: ["Ada"], format: "epub" });
        const entries = handle.navigation().entries;
        expect(entries).toEqual([
          expect.objectContaining({ label: "Chapter 1", kind: "toc", level: 1, availability: "available", sectionIndex: 0 }),
          expect.objectContaining({ label: "Chapter 2", kind: "toc", level: 0, availability: "available", sectionIndex: 1 }),
          expect.objectContaining({ label: "iv", kind: "page-list", availability: "available", sectionIndex: 0 }),
          expect.objectContaining({ label: "12", kind: "page-list", availability: "available", sectionIndex: 1 }),
        ]);
        expect((handle.content!()[0] as { epubPresentation?: { primary?: boolean } }).epubPresentation?.primary).toBe(true);
        expect((handle.content!()[1] as { epubPresentation?: { primary?: boolean } }).epubPresentation?.primary).toBe(false);
      } finally { await handle.close(context()); }
    });

    it.each(["spine-toc", "mime-fallback"] as const)("parses EPUB2 NCX navMap and pageList via %s", async (mode) => {
      const zip = new JSZip();
      zip.file("mimetype", "application/epub+zip");
      zip.file("META-INF/container.xml", '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>');
      zip.file("OEBPS/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="2.0">'
        + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB2 NCX Book</dc:title><dc:creator>Leo</dc:creator></metadata>'
        + '<manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
        + '<item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>'
        + '<item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest>'
        + `<spine${mode === "spine-toc" ? ' toc="ncx"' : ""}><itemref idref="c1"/><itemref idref="c2"/></spine></package>`);
      zip.file("OEBPS/toc.ncx", '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
        + '<navMap><navPoint id="n1"><navLabel><text>Book Part</text></navLabel><content src="ch1.xhtml"/>'
        + '<navPoint id="n2"><navLabel><text>Section 1.1</text></navLabel><content src="ch1.xhtml#sec11"/></navPoint>'
        + '</navPoint><navPoint id="n3"><navLabel><text>Chapter Two</text></navLabel><content src="ch2.xhtml"/></navPoint></navMap>'
        + '<pageList><pageTarget id="pt1" type="normal" value="5"><navLabel><text>5</text></navLabel><content src="ch1.xhtml#sec11"/></pageTarget></pageList></ncx>');
      zip.file("OEBPS/ch1.xhtml", chapterXml('<p>Intro</p><p id="sec11">Nested section</p>'));
      zip.file("OEBPS/ch2.xhtml", chapterXml('<p>End</p>'));
      const handle = await openZip(zip);
      try {
        expect(handle.metadata()).toEqual({ title: "EPUB2 NCX Book", authors: ["Leo"], format: "epub" });
        expect(handle.navigation().entries).toEqual([
          expect.objectContaining({ id: "n1", label: "Book Part", kind: "toc", level: 0, availability: "available", sectionIndex: 0 }),
          expect.objectContaining({ id: "n2", label: "Section 1.1", kind: "toc", level: 1, availability: "available", sectionIndex: 0 }),
          expect.objectContaining({ id: "n3", label: "Chapter Two", kind: "toc", level: 0, availability: "available", sectionIndex: 1 }),
          expect.objectContaining({ id: "page-0", label: "5", kind: "page-list", availability: "available", sectionIndex: 0 }),
        ]);
      } finally { await handle.close(context()); }
    });

    it("falls back to HTML parsing for non-well-formed chapters while rejecting malformed container or OPF XML, and honors shifted spineNodeIndex + BOM", async () => {
      const brokenContainer = await contentZip("<p>Ok</p>");
      brokenContainer.file("META-INF/container.xml", "<container><rootfiles>");
      expect(await new EpubPublicationAdapter(vault(await brokenContainer.generateAsync({ type: "uint8array" }))).inspectBytes(
        await brokenContainer.generateAsync({ type: "uint8array" }), context(),
      )).toMatchObject({ ok: false, error: { code: "failed" } });

      const brokenOpf = await contentZip("<p>Ok</p>");
      brokenOpf.file("OEBPS/content.opf", "<package><metadata><dc:title>Unclosed");
      expect(await new EpubPublicationAdapter(vault()).inspectBytes(
        await brokenOpf.generateAsync({ type: "uint8array" }), context(),
      )).toMatchObject({ ok: false, error: { code: "failed" } });

      const zip = new JSZip();
      zip.file("mimetype", "application/epub+zip");
      zip.file("META-INF/container.xml", "\uFEFF<container><rootfiles><rootfile full-path=\"OEBPS/content.opf\"/></rootfiles></container>");
      zip.file("OEBPS/content.opf", "\uFEFF" + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
        + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>HTML Fallback + CFI</dc:title><dc:language>en</dc:language></metadata>'
        + '<guide/>'
        + '<manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="img" href="pixel.png" media-type="image/png"/></manifest>'
        + '<spine><itemref idref="c1"/></spine></package>');
      zip.file("OEBPS/pixel.png", pixelPng());
      zip.file("OEBPS/c1.xhtml", "\uFEFF<html><body><p>Before&nbsp;entity<br>After</p><img src=\"pixel.png\" alt=\"Pixel\"/></body></html>");
      const handle = await openZip(zip);
      try {
        const section = handle.content!()[0];
        expect(section.text).toContain("Before entity");
        expect(section.text).toContain("After");
        const image = section.nodes.find((node) => node.kind === "image");
        expect(image).toMatchObject({ kind: "image", imageCfiPath: "/8/2!/4/4" }); // spineNodeIndex=3 -> (3+1)*2=8
      } finally { await handle.close(context()); }
    });
  });
});
