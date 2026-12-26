import { reflowDestination } from "../src/reader-continuation";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import JSZip from "jszip";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { visibleReaderTextPoint } from "../src/reader-ui";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { EPUB_TEXT_NORMALIZATION, epubImagePointFromLocator, epubImagePointHints, okResult, errorResult, createDomainError } from "../src/data/contracts";
import { visibleEpubImagePoint, resolvedEpubImageRect, epubImagePointVisible, waitForEpubImagePosition } from "../src/reader-image-position";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { encodeEpubLocatorV3, decodeEpubLocatorV3, validateReadingStateV3 } from "../src/data/v3-models";

// Only geometry and storage/Session ports are controlled. EPUB parsing, source
// hash validation, Root selection/save, and schema1 publication capture/resolve are real code.
// This is SDK-shaped host evidence, not Native or browser layout acceptance.
const ast = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = ast.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing ${name}`);
  return node.getText(ast);
}
const names = ["v3SectionHasText", "v3SectionHasImage", "v3SelectionFromRange", "v3OwnedImagePlacement", "v3CurrentResumeSelection", "captureV3SemanticOrigin", "saveV3ReadingPosition",
  "v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", "reflowV3OriginalReader", "applyV3LocatorResolution", "jumpV3ReaderSection", "v3LocatorRangeRect"];
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const context = () => ({ operationId: "r3-image-resume", generation: 7, signal: new AbortController().signal });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII=";
const xml = (body: string) => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Self-authored QA</title></head><body>${body}</body></html>`;
async function epub(mixed = false, previous = false, frontMatter = false) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OPS/book.opf", '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">self-authored-r3-image</dc:identifier><dc:title>Self-authored QA</dc:title><dc:language>en</dc:language></metadata><manifest><item id="image" href="image.xhtml" media-type="application/xhtml+xml"/><item id="next" href="next.xhtml" media-type="application/xhtml+xml"/><item id="png" href="pixel.png" media-type="image/png"/></manifest><spine><itemref idref="image"/><itemref idref="next"/></spine></package>');
  zip.file("OPS/image.xhtml", xml(frontMatter ? '<h1 hidden="hidden" title="Cover label"/><div><div><div><img src="pixel.png" alt="Cover"/></div></div></div>'
    : `${mixed ? '<p>OFFSCREEN MIXED BEFORE 📚</p>' : ''}<p>\n<img src="pixel.png" alt="QA diagram"/>\n</p>${mixed ? '<p>OFFSCREEN MIXED AFTER</p>' : ''}`));
  zip.file("OPS/next.xhtml", xml('<p>NEXT CHAPTER MUST NOT REPLACE THE IMAGE.</p>'));
  if (previous) {
    const opf = await zip.file("OPS/book.opf")!.async("string");
    zip.file("OPS/book.opf", opf.replace("<manifest>", '<manifest><item id="previous" href="previous.xhtml" media-type="application/xhtml+xml"/>')
      .replace("<spine>", '<spine><itemref idref="previous"/>'));
    zip.file("OPS/previous.xhtml", xml('<p>PREVIOUS CHAPTER POST TEXT MUST NOT REPLACE THE IMAGE.</p>'));
    if (!mixed) zip.file("OPS/image.xhtml", xml([1, 2, 3].map(index => `<p>\n<img src="pixel.png" alt="QA diagram ${index}"/>\n</p>`).join("\n")));
  }
  zip.file("OPS/pixel.png", Uint8Array.from(atob(png), character => character.charCodeAt(0)));
  return zip.generateAsync({ type: "uint8array" });
}
const rect = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
async function fixture(mode: "paged" | "scroll", mixed = false, parallelText = false, withPrevious = false, frontMatter = false) {
  const bytes = await epub(mixed, withPrevious, frontMatter);
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const sourceRef = { sourceId: "r3-image-book", format: "epub" as const, relativePath: "library/r3-image-book.epub" };
  const storage = { exists: async () => okResult(context().operationId, true), read: async () => okResult(context().operationId, bytes) } as unknown as VaultAdapter;
  const adapter = new EpubPublicationAdapter(storage);
  async function open() {
    const opened = await adapter.open(sourceRef, context(), { expectedSha256: sha256 });
    if (!opened.ok) throw Error(`Synthetic EPUB open failed: ${opened.error.message}`);
    return opened.value;
  }
  const handle = await open(); restores.push(() => { void handle.close(context()); });
  const sections = handle.content!();
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(1);
  const area = document.createElement("main"), clip = document.createElement("div"), flow = document.createElement("div");
  clip.append(flow); area.append(clip); document.body.append(area); renderG2Content(flow, sections);
  let targetOffset = mode === "paged" && parallelText ? 400 : 200;
  const pager: any = { flow, clip, scrollMode: mode === "scroll", spread: 2, total: 8, sw: parallelText ? 200 : 100, cols: parallelText ? 2 : 1,
    _spreadOffset: () => pager.spread * pager.sw,
    // Reproduce Native's discriminating condition: legacy block search skips the
    // image and returns an OFFSCREEN paragraph from the next text chapter.
    currentBlockIndex: () => 1, blockEl: () => flow.querySelectorAll("section")[1].querySelector("p") };
  clip.getBoundingClientRect = () => rect(0, 0, parallelText ? 200 : 100, 100);
  area.getBoundingClientRect = () => rect(0, 0, 500, 500); // Area is intentionally larger than the clip.
  flow.getBoundingClientRect = () => rect(mode === "paged" ? -targetOffset : 0, mode === "scroll" ? -targetOffset : 0, pager.sw * pager.total, 800);
  Object.defineProperties(clip, { clientHeight: { configurable: true, value: 100 }, scrollHeight: { configurable: true, value: 800 } });
  clip.scrollTop = 200;
  const image = flow.querySelector("img")!;
  let imageVisible = true;
  image.getClientRects = () => [imageVisible ? rect(5, -50, 85, 250) : rect(300, 300, 85, 250)] as any;
  image.getBoundingClientRect = () => image.getClientRects()[0];
  for (const section of Array.from(flow.querySelectorAll("section"))) section.getBoundingClientRect = () => rect(0, -100, 400, 700);
  const previous = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function (this: Range) {
    if (this.collapsed || !this.toString().trim()) return [];
    const section = this.startContainer.parentElement?.closest("section");
    return [section?.dataset.sectionIndex === "1" ? rect(parallelText ? 0 : 310, 0, 80, 20) : rect(0, -200, 80, 20)];
  } });
  restores.push(() => { if (previous) Object.defineProperty(Range.prototype, "getClientRects", previous); else Reflect.deleteProperty(Range.prototype, "getClientRects"); });
  const statuses: string[] = [], capture = vi.fn(handle.captureLocator.bind(handle));
  let persisted: string | null = null;
  const session: any = { currentGeneration: 7, currentBookId: sourceRef.sourceId, captureLocator: capture,
    supportsBufferedWrites: false, readingStateDraft: null,
    queryReadingState: async () => persisted ? okResult(context().operationId, JSON.parse(persisted)) : errorResult(context().operationId, createDomainError("missing")),
    markReadingStateDirty: (patch: any) => { session.readingStateDraft = patch; return okResult(context().operationId, null); },
    flushReadingState: async () => {
      const { resume, portableView } = session.readingStateDraft.payload;
      const state = { revision: 1, resume, portableView };
      persisted = JSON.stringify(state); session.readingStateDraft = null;
      return okResult(context().operationId, state);
    } };
  const reader: any = { pager, areaEl: area, _v3Sections: sections, _v3BookId: sourceRef.sourceId, _v3Session: session,
    _v3BookDocument: { schemaVersion: 1, source: { path: sourceRef.relativePath, sha256, byteSize: bytes.length } }, plugin: {}, _v3Closing: false };
  const build = vi.fn(async (_reader: any, _token: any, _sections: any) => [pager.spread, pager.total]);
  const noop = () => {};
  const bindings = { reflowDestination, visibleReaderTextPoint, captureV3Selection, EPUB_TEXT_NORMALIZATION, g2Context: context,
    epubImagePointFromLocator, epubImagePointHints, visibleEpubImagePoint, resolvedEpubImageRect, epubImagePointVisible, waitForEpubImagePosition,
    buildSectionTextMap, rangeForEpubTextLocation,
    suppressV3ProgrammaticScroll: (_reader: any, action: () => void) => action(), updateV3ReaderPageUI: noop,
    readerContentReady: () => true, clearFoundIn: noop, beginV3ReaderReflowVeil: () => noop,
    buildV3ReaderPages: build, applyV3RuntimeTarget: () => { throw Error("Unexpected runtime target"); },
    buildV3ReaderTocPanel: noop, markFoundIn: noop, renderV3HighlightMarks: async () => new Set(),
    refreshV3BookmarksPanel: noop, buildV3ContentsHighlights: noop,
    v3NavigationRecordIsCurrent: () => true, v3HostIsCurrent: () => true, v3IntentIsCurrent: () => true,
    setV3ReaderStatus: (_reader: unknown, status: string) => statuses.push(status), v3DraftMap: () => new Map(),
    v3BeginStateCopyCanonicalCheck: () => null, v3ObserveStateCopyCanonicalResult: () => {},
    acknowledgeV3PositionCommit: () => false, V3_MAX_STATE_FOLLOWUP_FLUSHES: 4 };
  const api: any = new Function(...Object.keys(bindings), `${names.map(declaration).join("\n")}\nreturn {${names.join(",")}};`)(...Object.values(bindings));
  return { api, reader, sections, capture, handle, open, sha256, bytes, statuses, build,
    selection: (target: any = null) => api.v3CurrentResumeSelection(reader, target),
    imageVisible: (visible: boolean) => { imageVisible = visible; },
    paintOffset: (offset: number) => { targetOffset = offset; },
    state: () => persisted ? JSON.parse(persisted) : null,
    save: async () => {
      const record = { session, generation: 7, reason: "close" };
      reader._v3PositionAttempt = { record };
      return api.saveV3ReadingPosition(reader, record, Promise.resolve());
    } };
}

// Deterministic CSSOM port: positions are content coordinates, independent of
// the asserted result. Production capture/reflow/apply choose the new viewport.
function chapterGeometry(f: Awaited<ReturnType<typeof fixture>>, width: number, height: number, cols = 1) {
  const { pager } = f.reader, imageIndex = 1;
  Object.defineProperties(f.reader.areaEl, { clientWidth: { configurable: true, value: width } });
  Object.defineProperties(pager.clip, { clientHeight: { configurable: true, value: height }, scrollHeight: { configurable: true, value: height * 10 } });
  pager.sw = width; pager.cols = cols; pager.total = 10; pager.builtWidth = width;
  pager.clip.getBoundingClientRect = () => rect(0, 0, width, height);
  pager.flow.getBoundingClientRect = () => rect(pager.scrollMode ? 0 : -pager.spread * width, pager.scrollMode ? -pager.clip.scrollTop : 0, width * 10, height * 10);
  const positions = pager.scrollMode ? [0, height - 5, height * 8] : [0, width * 2 + 20, width * 7];
  for (const [index, node] of Array.from(pager.flow.querySelectorAll("section")).entries()) {
    const section = node as HTMLElement;
    const bounds = (ordinal = 0) => pager.scrollMode ? rect(0, positions[index] + ordinal * height * 2 - pager.clip.scrollTop, width - 10, index === imageIndex ? height * 2 : height - 5)
      : rect(positions[index] + ordinal * width - pager.spread * width, 0, width - 10, height);
    section.getBoundingClientRect = () => bounds();
    for (const [ordinal, paragraph] of Array.from(section.querySelectorAll("p")).entries()) {
      paragraph.getBoundingClientRect = () => bounds(ordinal);
      paragraph.getClientRects = () => [bounds(ordinal)] as any;
      for (const image of Array.from(paragraph.querySelectorAll("img"))) {
        image.getBoundingClientRect = () => bounds(ordinal); image.getClientRects = () => [bounds(ordinal)] as any;
      }
    }
  }
  pager.clip.scrollTo = vi.fn(({ top }: any) => { pager.clip.scrollTop = top; });
  pager.jumpTo = vi.fn((spread: number) => {
    pager.spread = Math.max(0, Math.min(pager.total - 1, spread));
    if (pager.scrollMode) pager.clip.scrollTop = pager.spread * height;
    return [pager.spread, pager.total];
  });
  // The legacy block lookup witnesses only the NEXT offscreen prose, not the image.
  pager.currentBlockIndex = () => 2;
  pager.blockEl = () => pager.flow.querySelectorAll("section")[2].querySelector("p");
  pager.spreadForBlock = () => 7;
  Object.defineProperty(pager, "currentPct", { configurable: true, get: () => pager.spread / 9 });
  f.reader._hideHlPopup = () => {};
}

describe("Task113 R3 visible image resume (synthetic EPUB / SDK-shaped host)", () => {
  it("saves the front-matter cover itself, not its hidden label or an offscreen spread", async () => {
    const f = await fixture("paged", false, false, false, true);
    const flow = f.reader.pager.flow as HTMLElement;
    const label = flow.querySelector("h1")!, image = flow.querySelector("img")!;
    // Controlled CSSOM model of a page-high raster that spills to the next
    // column if an empty heading is allowed to contribute its margins.
    image.getClientRects = () => [rect(getComputedStyle(label).display === "none" ? 5 : 105, 0, 85, 95)] as any;
    expect(await f.save()).toBe(true);
    const saved = f.state();
    expect(saved.resume.locator.payload).toMatchObject({ href: "OPS/image.xhtml", cfi: "epubcfi(/6/2!/4/4/2/2/2@50:0)" });
    label.getBoundingClientRect = vi.fn(() => rect(0, 0, 0, 0));
    (label.nextElementSibling as HTMLElement).getBoundingClientRect = () => rect(5, 0, 85, 95);
    f.reader.pager.jumpTo = vi.fn((spread) => [spread, f.reader.pager.total]);
    expect(f.api.jumpV3ReaderSection(f.reader, 0, null, { reason: null })).toBe(true);
    expect(f.reader.pager.jumpTo).toHaveBeenCalledWith(2);
    expect(label.getBoundingClientRect).not.toHaveBeenCalled();
    const reopened = await f.open();
    try {
      expect(await reopened.resolveLocator(saved.resume.locator, context())).toMatchObject({ ok: true, value: { status: "exact", payload: {
        href: "OPS/image.xhtml", sectionIndex: 0, image: { cfiPath: "/6/2!/4/4/2/2/2", offset: 0 },
      } } });
    } finally { await reopened.close(context()); }
    // A real blank or offscreen image is still not saveable and cannot erase
    // the preceding confirmed position. The label itself was never an anchor.
    label.hidden = false;
    expect(await f.save()).toBe(false);
    expect(f.capture).toHaveBeenCalledOnce();
    expect(f.statuses).toEqual(["Could not capture reading position"]);
    expect(f.state()).toEqual(saved);
  });

  it.each([[735, 500, 700], [845, 640, 2300]])("scroll close/reopen lands at the saved image and intra-image line (%s × %s, top=%s)", async (width, height, top) => {
    const f = await fixture("scroll", false, false, true);
    chapterGeometry(f, width, height); f.reader.pager.clip.scrollTop = top;
    expect(f.selection()?.payload.href).toBe("OPS/image.xhtml");
    expect(await f.save()).toBe(true);
    const state = f.state(); expect(state.resume.locator.payload.href).toBe("OPS/image.xhtml");
    await f.handle.close(context());
    const reopened = await f.open();
    try {
      const resolved = await reopened.resolveLocator(state.resume.locator, context());
      if (!resolved.ok) throw Error("Synthetic reopen failed");
      f.reader.pager.clip.scrollTop = 0;
      expect(f.api.applyV3LocatorResolution(f.reader, resolved.value)).toBe(true);
      expect(f.reader.pager.clip.scrollTop).toBeCloseTo(top, 3);
      const ordinal = Math.floor((top - (height - 5)) / (2 * height));
      const image = f.reader.pager.flow.querySelectorAll("img")[ordinal];
      expect(image.getBoundingClientRect().top).toBeCloseTo(height - 5 + ordinal * height * 2 - top, 3);
      expect(f.reader.pager.flow.querySelector("section p").getBoundingClientRect().bottom).toBeLessThanOrEqual(0);
      expect(f.state()).toEqual(state);
    } finally { await reopened.close(context()); }
  });

  it.each([
    [735, 845, 2, "paged"], [845, 735, 1, "paged"], [735, 845, 1, "paged"], [735, 845, 1, "scroll"],
  ] as const)("active image resize %s→%s (%s leaves, %s) preserves the same image occurrence", async (width, newWidth, cols, mode) => {
    const f = await fixture(mode, false, false, true);
    chapterGeometry(f, width, 500, cols);
    f.reader.pager.spread = 3; // A later occurrence of the same raster in the same chapter.
    if (mode === "scroll") f.reader.pager.clip.scrollTop = 2100;
    expect(f.selection()?.payload.href).toBe("OPS/image.xhtml");
    const point = f.api.captureV3ReflowPoint(f.reader);
    const navigation = f.reader._v3LayoutNavigation = { kind: "spread", spread: 2 };
    f.build.mockImplementation(async () => {
      renderG2Content(f.reader.pager.flow, f.sections);
      chapterGeometry(f, newWidth, 500, cols); return [f.reader.pager.spread, f.reader.pager.total];
    });
    await f.api.reflowV3OriginalReader(f.reader);
    expect(f.build).toHaveBeenCalledOnce(); expect(f.reader.pager.spread).toBe(mode === "scroll" ? 4 : 3);
    if (mode === "scroll") expect(f.reader.pager.clip.scrollTop).toBeCloseTo(2100);
    expect(point).toMatchObject({ status: "exact", payload: { sectionIndex: 1, href: "OPS/image.xhtml", image: { cfiPath: "/6/4!/4/4/2" } } });
    expect(f.selection()?.payload.href).toBe("OPS/image.xhtml");
    expect(f.reader._v3LayoutNavigation).toBe(navigation);
    expect(f.capture).not.toHaveBeenCalled(); expect(f.state()).toBeNull(); expect(f.statuses).toEqual([]);
  });
  it("preserves an exact right-leaf landing on save and narrower reflow instead of recapturing the left image", async () => {
    const f = await fixture("paged", false, false, true);
    const pager = f.reader.pager;
    chapterGeometry(f, 800, 500, 2);
    for (const [index, image] of Array.from(pager.flow.querySelectorAll("img") as NodeListOf<HTMLImageElement>).entries()) {
      image.getClientRects = () => [rect(1630 + index * 410 - pager.spread * 800, 0, 250, 400)] as any;
    }
    const cfiPath = "/6/4!/4/4/2";
    const point = { status: "exact", payload: { href: "OPS/image.xhtml", sectionIndex: 1,
      image: { cfiPath, offset: 0, sourceSha256: f.sha256 } } };
    pager.spread = 2;
    expect(f.selection()?.payload.cfi).toBe("epubcfi(/6/4!/4/2/2@50:0)");
    expect(f.api.applyV3LocatorResolution(f.reader, point)).toBe(true);
    expect(f.selection()?.payload.cfi).toBe(`epubcfi(${cfiPath}@50:0)`);
    f.reader._v3IntentToken = 1;
    expect(f.selection()?.payload.cfi).toBe("epubcfi(/6/4!/4/2/2@50:0)");
    expect(f.api.applyV3LocatorResolution(f.reader, point)).toBe(true);
    expect(await f.save()).toBe(true);
    expect(f.state().resume.locator.payload.cfi).toBe(`epubcfi(${cfiPath}@50:0)`);
    f.build.mockImplementation(async () => {
      renderG2Content(pager.flow, f.sections);
      chapterGeometry(f, 600, 500, 1); return [pager.spread, pager.total];
    });
    await f.api.reflowV3OriginalReader(f.reader);
    expect(pager.spread).toBe(3);
    expect(f.selection()?.payload.cfi).toBe(`epubcfi(${cfiPath}@50:0)`);
  });

  it("waits only for the verified image's decode before applying its position", async () => {
    const f = await fixture("scroll", false, false, true);
    chapterGeometry(f, 735, 500);
    const pager = f.reader.pager, position = { href: "OPS/image.xhtml", sectionIndex: 1,
      image: { cfiPath: "/6/4!/4/4/2", offset: 0.25, sourceSha256: f.sha256 } };
    const images = pager.flow.querySelectorAll("img") as NodeListOf<HTMLImageElement>;
    let decoded = false, settled = false;
    Object.defineProperty(images[1], "complete", { get: () => decoded });
    const wait = waitForEpubImagePosition(pager.flow, f.sections, position)!.then(() => { settled = true; });
    expect(f.api.applyV3LocatorResolution(f.reader, { status: "exact", payload: position })).toBe(false);
    images[0].dispatchEvent(new Event("load")); await Promise.resolve();
    expect(settled).toBe(false);
    decoded = true; images[1].dispatchEvent(new Event("load")); await wait;
    expect(f.api.applyV3LocatorResolution(f.reader, { status: "exact", payload: position })).toBe(true);
    expect(pager.clip.scrollTop).toBe(1745);
    pager.clip.scrollTop += 30; // No new intent yet; the physical movement alone unlocks the old landing.
    expect(epubImagePointFromLocator(f.selection()!.payload)?.offset).toBeCloseTo(0.28);
  });

  it("does not guess a reflow chapter when its href identifies multiple spine entries", async () => {
    const f = await fixture("paged", false, false, true);
    chapterGeometry(f, 735, 500, 2);
    f.sections[2].sourceHref = f.sections[1].sourceHref;
    expect(f.api.captureV3ReflowPoint(f.reader)).toBeNull();
    expect(f.capture).not.toHaveBeenCalled(); expect(f.state()).toBeNull();
  });

  it.each(["intent", "closing"])("does not reapply an image reflow point after a newer %s while layout is pending", async retired => {
    const f = await fixture("paged", false, false, true);
    chapterGeometry(f, 735, 500, 2);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.build.mockImplementation(async () => { await gate; chapterGeometry(f, 845, 500, 2); return [6, 10]; });
    const pending = f.api.reflowV3OriginalReader(f.reader);
    expect(f.build).toHaveBeenCalledOnce();
    if (retired === "intent") f.reader._v3IntentToken = 1;
    else f.reader._v3Closing = true;
    f.reader.pager.spread = 6;
    release(); await pending;
    expect(f.reader.pager.spread).toBe(6); expect(f.reader.pager.jumpTo).not.toHaveBeenCalled();
    expect(f.capture).not.toHaveBeenCalled(); expect(f.state()).toBeNull();
  });

  it.each(["paged", "scroll"] as const)("%s: never persists an offscreen next-chapter text point for a pure image viewport", async mode => {
    const f = await fixture(mode);
    expect(visibleReaderTextPoint(f.reader.pager.flow, f.reader.pager.clip)).toBeNull();
    expect(f.reader.pager.blockEl().closest("section").dataset.sectionIndex).toBe("1");
    expect(await f.save()).toBe(true);
    expect(f.state().resume).toMatchObject({ locator: { payload: { href: "OPS/image.xhtml", range: { start: 0, end: 0 }, quote: { exact: "", prefix: "", suffix: "" } } } });
    // The old wire must remain old: source hash validation is at publication open,
    // not a fabricated State2 capture receipt.
    expect(f.state().resume).not.toHaveProperty("captureSource");
    expect(f.state().resume.progress).toBe(2 / 7);
    expect(f.state().portableView.readingMode).toBe(mode);
    expect(f.capture).toHaveBeenCalledOnce();
    expect((await f.handle.close(context())).ok).toBe(true);
    const reopened = await f.open();
    try {
      const state = f.state();
      expect(await reopened.resolveLocator(state.resume.locator, context())).toMatchObject({ ok: true,
        value: { status: "exact", payload: { href: "OPS/image.xhtml", sectionIndex: 0,
          image: { cfiPath: "/6/2!/4/2/2", offset: mode === "scroll" ? 0.2 : 0 } } } });
    } finally { await reopened.close(context()); }
  });

  it.each(["paged", "scroll"] as const)("%s: mixed image-only viewport saves the illustration, not offscreen prose", async mode => {
    const f = await fixture(mode, true);
    expect(f.selection()?.payload.cfi).toMatch(/^epubcfi\(\/6\/2!\/4\/4\/2@50:/);
    expect(f.api.captureV3ReflowPoint(f.reader)).toMatchObject({ status: "exact", payload: { image: { cfiPath: "/6/2!/4/4/2" } } });
    expect(await f.save()).toBe(true);
    expect(f.state().resume.locator.payload.href).toBe("OPS/image.xhtml");
    expect(f.capture).toHaveBeenCalledOnce(); expect(f.statuses).toEqual([]);
  });

  it.each(["paged", "scroll"] as const)("%s: image/text side-by-side retains the real visible text positive control", async mode => {
    const f = await fixture(mode, false, true);
    expect(f.selection()).toMatchObject({ payload: { href: "OPS/next.xhtml", range: { start: 0, end: 0 }, quote: { suffix: "NEXT CHAPTER MUST NOT REPLACE THE IMAGE.\n" } } });
    expect(await f.save()).toBe(true);
    expect(f.state().resume.locator.payload.href).toBe("OPS/next.xhtml");
  });

  it.each(["paged", "scroll"] as const)("%s: section union bounds and larger area do not prove a visible image", async mode => {
    const f = await fixture(mode); f.imageVisible(false);
    expect(f.selection()).toBeNull(); expect(await f.save()).toBe(false);
    expect(f.state()).toBeNull();
  });

  it("uses the accepted logical paged clip during an older transform paint", async () => {
    const f = await fixture("paged"); f.paintOffset(100);
    // Projected clip begins at x=100: the old frame's x=5 image is not on the
    // accepted logical spread. Never fall back to its next legacy text block.
    expect(f.selection()).toBeNull();
  });

  it("uses the accepted smooth-scroll target for image visibility, not its old pixels", async () => {
    const f = await fixture("scroll");
    expect(f.selection({ scrollTop: 200, targetTop: 250 })?.payload.href).toBe("OPS/image.xhtml");
    expect(f.selection({ scrollTop: 200, targetTop: 600 })).toBeNull();
  });

  it("retains an immutable semantic Return image chapter origin when real image geometry exists", async () => {
    const f = await fixture("paged");
    const before = f.reader.pager.spread;
    const origin = await f.api.captureV3SemanticOrigin(f.reader);
    expect(origin).toMatchObject({ locator: { payload: { href: "OPS/image.xhtml", range: { start: 0, end: 0 } } }, spread: before });
    // A live Return may retain its own transient capture fact. State1 below still
    // has no durable receipt and cannot reconstruct one after reopening.
    expect(origin.captureSource).toEqual({ sha256: f.sha256, byteSize: f.bytes.length });
    expect(Object.isFrozen(origin.captureSource)).toBe(true);
    expect(Object.isFrozen(origin.locator.payload)).toBe(true);
    expect(f.reader.pager.spread).toBe(before); expect(f.state()).toBeNull();
  });

  it("does not infer visibility from an image's multicolumn union bounding box", async () => {
    const f = await fixture("paged");
    const image = f.reader.pager.flow.querySelector("img");
    image.getBoundingClientRect = () => rect(-100, 0, 300, 100);
    image.getClientRects = () => [rect(-100, 0, 80, 100), rect(200, 0, 80, 100)];
    expect(f.selection()).toBeNull(); expect(await f.save()).toBe(false);
  });

  it("ignores a DOM clone and refuses to save it if the indexed image is hidden", async () => {
    const f = await fixture("paged");
    const secondImage = f.reader.pager.flow.querySelector("img").cloneNode();
    secondImage.getClientRects = () => [rect(5, 5, 20, 20)];
    f.reader.pager.flow.querySelectorAll("section")[1].append(secondImage);
    expect(f.selection()?.payload.cfi).toBe("epubcfi(/6/2!/4/2/2@50:0)");
    f.imageVisible(false);
    expect(f.selection()).toBeNull(); expect(await f.save()).toBe(false);
  });

  it("rejects a DOM ordinal that no longer belongs to the rendered publication", async () => {
    const f = await fixture("paged");
    f.reader.pager.flow.querySelector("section").dataset.sectionIndex = "1";
    expect(f.selection()).toBeNull(); expect(await f.save()).toBe(false);
  });

  it("rejects stale generation through the real publication capture rather than saving an unqualified marker", async () => {
    const f = await fixture("paged"); f.reader._v3Session.currentGeneration = 8;
    expect(await f.save()).toBe(false); expect(f.state()).toBeNull();
    expect(f.capture).toHaveBeenCalledOnce();
  });

  it("retains the State1 wire and treats only the versioned spatial CFI as an image point", async () => {
    const f = await fixture("paged");
    const captured = await f.handle.captureLocator(f.selection()!, context());
    if (!captured.ok) throw new Error("fixture image capture failed");
    const flat = encodeEpubLocatorV3(captured.value, true);
    if (!flat.ok) throw new Error("fixture image serialization failed");
    expect(Object.keys(flat.value).sort()).toEqual(["cfi", "href", "kind", "quote", "range", "sectionFingerprint"]);
    expect(decodeEpubLocatorV3(JSON.parse(JSON.stringify(flat.value)), true)).toMatchObject({ ok: true, value: captured.value });
    const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "r3-image-book", revision: 1,
      resume: { locator: flat.value, updatedAt: "2026-12-03T00:00:00.000Z" } };
    expect(validateReadingStateV3(state).ok).toBe(true);
    const legacy = { ...flat.value, sectionFingerprint: "existing-opaque-hint" };
    const decoded = decodeEpubLocatorV3(legacy, true);
    if (!decoded.ok) throw new Error("legacy locator rejected");
    expect(await f.handle.resolveLocator(decoded.value, context())).toMatchObject({ ok: true, value: {
      status: "approximate", reason: "image-only-chapter-resume" } });
    expect(await f.handle.resolveLocator({ kind: "epub-text", payload: { ...captured.value.payload,
      cfi: "epubcfi(/6/2!/4/2@50:0)" } }, context())).toMatchObject({ ok: true, value: { status: "missing" } });
    expect(await f.handle.resolveLocator({ kind: "epub-text", payload: { ...captured.value.payload,
      sectionFingerprint: `ob-epub-image-v1:sha256:${"0".repeat(64)}` } }, context())).toMatchObject({ ok: true, value: { status: "source-changed" } });
    expect(await f.handle.captureLocator({ ...f.selection()!, payload: { ...f.selection()!.payload, purpose: "highlight" } }, context()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("records the existing publication boundary: mixed image has no valid empty image locator", async () => {
    const f = await fixture("scroll", true);
    const candidate = { format: "epub" as const, payload: { href: "OPS/image.xhtml", sourceId: "r3-image-book", generation: 7, purpose: "resume",
      range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" } } };
    expect(await f.handle.captureLocator(candidate, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
});
