import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSectionTextMap, captureEpubTextLocatorAt, locateEpubTextLocator } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, okResult, type LocatorResolution } from "../src/data/contracts";
import type { PublicationHandle, PublicationCaptureResult } from "../src/data/publication-contracts";
import type { ReaderDataService, ReadingStateSnapshot } from "../src/data/reader-data-contracts";
// @ts-ignore Vitest runs on Node, without ambient Node types in the plugin.
import { readFile } from "node:fs/promises";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { TypedEpubTextLocator } from "../src/data/contracts";
import { V3ReaderSession, bindRepeatedScrollPoint } from "../src/data/reader-session";
import * as runtime from "../src/v3-reader-orchestration.js";

const f2Bytes = new Uint8Array(await readFile("tests/fixtures/F2-Images.epub"));
const apply = Reflect.get(runtime, "applyV3LocatorResolution");
const capture = Reflect.get(runtime, "v3CurrentResumeSelection");
const captionHref = "OPS/images.xhtml";
const finalHref = "OPS/target.xhtml";
const maxTop = 360;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function fixture() {
  vi.useFakeTimers();
  const clip = document.createElement("div");
  clip.innerHTML = '<div><section data-section-index="0" class="obe-section"><p></p></section>'
    + '<section data-section-index="1" class="obe-section"><p>Unique terminal text.</p></section></div>';
  const flow = clip.firstElementChild as HTMLElement;
  const [caption, final] = Array.from(flow.querySelectorAll("section"));
  const repeat = "长图注需要全部可达。";
  caption.firstElementChild!.textContent = repeat.repeat(88);
  const visibleOffset = repeat.length * 25;
  const contents = buildSectionTextMap(caption, captionHref, undefined, EPUB_TEXT_NORMALIZATION);
  const locator = captureEpubTextLocatorAt(contents, visibleOffset, visibleOffset, "resume")!;
  const resolved = locateEpubTextLocator(contents, locator);
  expect(resolved.status).toBe("ambiguous");
  if (resolved.status !== "ambiguous") throw new Error("Expected a repeated caption locator");
  document.body.append(clip);
  const rect = (top: number, height: number) => new DOMRect(10, top - clip.scrollTop, 280, height);
  Object.defineProperties(clip, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 460 },
    scrollTo: { value: vi.fn(({ top }: ScrollToOptions) => { clip.scrollTop = Math.max(0, Math.min(maxTop, top ?? 0)); }) },
  });
  const rangeGeometry = (range: Range) => {
    const node = range.startContainer;
    const end = range.endOffset;
    const start = range.startOffset;
    if (node === caption.firstElementChild!.firstChild && start <= visibleOffset && visibleOffset < end) return [rect(460, 15)];
    if (node === final.firstElementChild!.firstChild && start === 0 && end > 0) return [rect(530, 15)];
    return [];
  };
  const original = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: function (this: Range) { return rangeGeometry(this); },
  });
  const restoreGeometry = () => {
    if (original) Object.defineProperty(Range.prototype, "getClientRects", original);
    else Reflect.deleteProperty(Range.prototype, "getClientRects");
  };
  vi.spyOn(clip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 300, 100));
  const status = vi.fn();
  const reader = {
    pager: { clip, flow, scrollMode: true, total: 5, spread: 0 },
    _v3Session: { currentBookId: "caption-book", currentGeneration: 4 }, _v3BookId: "caption-book",
    _v3Sections: [{ sourceHref: captionHref }, { sourceHref: finalHref }],
    updateUI: status,
  };
  const resolution = {
    status: "ambiguous", reason: "multiple-quote-context-matches",
    candidates: resolved.candidates.map(candidate => ({ ...candidate, sectionIndex: 0, href: captionHref })),
  };
  const stored = { kind: locator.kind, ...locator.payload };
  return { clip, reader, stored, resolution, status, restoreGeometry };
}

describe("R24 scroll reading-state resume", () => {
  it("restores a legacy repeated caption only at the independently confirmed last viewport", () => {
    const f = fixture();
    try {
      const before = structuredClone(f.stored);
      expect(apply(f.reader, f.resolution, 1, f.stored)).toBe(true);
      expect(f.clip.scrollTop).toBe(maxTop);
      expect(f.status).toHaveBeenCalledWith(4, 5);
      expect(f.stored).toEqual(before);
    } finally { f.restoreGeometry(); }
  });

  it.each(["earlier fraction", "changed context", "different repeat", "foreign book", "paged mode", "unverified source", "duplicate chapter"])(
    "protects the current position for %s", kind => {
      const f = fixture();
      try {
        const { reader, stored, resolution } = f;
        let progress = 1;
        if (kind === "earlier fraction") progress = 0.9;
        if (kind === "changed context") stored.quote.suffix += "different";
        if (kind === "different repeat") {
          stored.range.start += 10;
          stored.range.end += 10;
        }
        if (kind === "foreign book") reader._v3Session.currentBookId = "another-book";
        if (kind === "paged mode") reader.pager.scrollMode = false;
        if (kind === "unverified source") resolution.status = "source-changed";
        if (kind === "duplicate chapter") reader._v3Sections.push({ sourceHref: captionHref });
        expect(apply(reader, resolution, progress, stored)).toBe(false);
        expect(f.clip.scrollTo).not.toHaveBeenCalled();
        expect(f.status).not.toHaveBeenCalled();
        expect(f.clip.scrollTop).toBe(0);
      } finally { f.restoreGeometry(); }
    },
  );

  it("captures a unique visible last-chapter point when saving a terminal scroll viewport", () => {
    const f = fixture();
    try {
      const target = { scrollTop: 0, targetTop: maxTop };
      expect(capture(f.reader, target).payload.href).toBe(captionHref);
      expect(capture(f.reader, target, false, true).payload).toMatchObject({
        href: finalHref, range: { unit: "utf16", start: 0, end: 0 },
        quote: { suffix: "Unique terminal text.\n" },
      });
    } finally { f.restoreGeometry(); }
  });
});

describe("R24 session provenance", () => {
  const source = { path: "library/test.epub", sha256: "a".repeat(64), byteSize: 4 };
  const metadata = { title: "Historical test book", authors: [], format: "epub" as const };
  const locator = { kind: "epub-text" as const, payload: {
    href: captionHref, range: { unit: "utf16" as const, start: 100, end: 100 },
    quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "earlier", suffix: "later" },
  } };
  const bookId = "caption-book";
  const ctx = () => ({ operationId: "test-terminal-resume", generation: 0, signal: new AbortController().signal });
  const saved: ReadingStateSnapshot = {
    kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1,
    resume: { updatedAt: "2026-11-20T00:00:00Z", progress: 1, locator: { kind: locator.kind, ...locator.payload } },
    portableView: { readingMode: "scroll" },
  };
  const resolution: LocatorResolution = { status: "ambiguous", reason: "multiple-quote-context-matches",
    candidates: [{ href: captionHref, sectionIndex: 0, start: 100, end: 100 }, { href: captionHref, sectionIndex: 0, start: 110, end: 110 }],
  };
  const captured = (sha256 = source.sha256): PublicationCaptureResult => ({
    ...okResult(ctx().operationId, locator), captureSource: { sha256, byteSize: source.byteSize },
  });
  async function open(captureLocator: PublicationHandle["captureLocator"], state = saved) {
    const save = vi.fn();
    const handle: PublicationHandle = {
      metadata: () => metadata, navigation: () => ({ entries: [] }), captureLocator,
      search: async (_term, context) => okResult(context.operationId, []),
      close: async context => okResult(context.operationId, undefined),
      resolveLocator: async (_locator, context) => okResult(context.operationId, resolution),
    };
    const readerDataService = {
      loadBook: async () => okResult(ctx().operationId, {
        kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0, metadata, source,
        note: { path: "notes/sample.md", format: "reading-notes-v3" }, annotations: [],
        createdAt: "2026-11-20T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z",
      }),
      loadReadingState: async () => okResult(ctx().operationId, state),
      saveReadingState: save,
    } as unknown as ReaderDataService;
    const session = new V3ReaderSession({
      readerDataService,
      publicationService: {
        open: async (_source, context) => okResult(context.operationId, handle),
        inspect: async (_source, context) => okResult(context.operationId, metadata),
      },
    });
    expect((await session.load(bookId, ctx())).ok).toBe(true);
    return { session, save };
  }

  it("passes the proven terminal record for viewport corroboration without resolving or writing it", async () => {
    const copy = structuredClone(saved);
    const probe = vi.fn(async () => captured());
    const { session, save } = await open(probe);
    const result = await session.restoreReadingState(ctx(), { layoutReady: true });
    expect(probe).toHaveBeenCalledExactlyOnceWith({
      format: "epub", payload: { ...locator.payload, sourceId: bookId, generation: 1, purpose: "resume" },
    }, expect.objectContaining({ bookId, generation: 1 }));
    expect(result).toMatchObject({ ok: true, value: { resolution, terminalResume: saved.resume!.locator } });
    expect(saved).toEqual(copy);
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["wrong digest", "wrong byte size", "absent proof", "earlier progress"] as const)(
    "does not authorize terminal placement for %s", async fault => {
      const proof = fault === "wrong digest" ? captured("b".repeat(64)) : captured();
      if (fault === "wrong byte size") proof.captureSource!.byteSize++;
      if (fault === "absent proof") delete proof.captureSource;
      const probe = vi.fn(async () => proof);
      const state = structuredClone(saved);
      if (fault === "earlier progress") state.resume!.progress = 0.9;
      const { session, save } = await open(probe, state);
      const result = await session.restoreReadingState(ctx(), { layoutReady: true });
      expect(result).toMatchObject({ ok: true, value: { resolution } });
      expect(result).not.toHaveProperty("value.terminalResume");
      expect(probe).toHaveBeenCalledTimes(fault === "earlier progress" ? 0 : 1);
      expect(save).not.toHaveBeenCalled();
    },
  );

  it("fences a newer navigation while the terminal evidence is pending", async () => {
    let deliver!: (value: PublicationCaptureResult) => void;
    const pending = new Promise<PublicationCaptureResult>(resolve => { deliver = resolve; });
    const probe = vi.fn(() => pending);
    const { session, save } = await open(probe);
    const result = session.restoreReadingState(ctx(), { layoutReady: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    session.recordNavigation("explicit");
    deliver(captured());
    expect(await result).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(save).not.toHaveBeenCalled();
  });
});

// Recorded Q4b scroll point in the repository's synthetic F2. Its two 64-character
// context windows occur 67 times. No historical EPUB receipt exists in this state.
describe("repeated mid-chapter scroll positions", () => {
  const id = "old-caption";
  const digest = "861cd9a89110034bd3f647d0ee2d87ae9aa9a38697e2fa63b94cfbf6c2a7f2a6";
  const sentence = "长图注需要全部可达。";
  const locator = { kind: "epub-text" as const, payload: {
    href: "OEBPS/images.xhtml", range: { unit: "utf16" as const, start: 592, end: 592 },
    quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "",
      prefix: sentence.repeat(7).slice(-64), suffix: sentence.repeat(7).slice(0, 64) },
  } };
  const progress = 0.832374928119609;
  const ctx = () => ({ operationId: "caption-resume", generation: 0, signal: new AbortController().signal });
  const updatedAt = "2026-12-26T07:14:41.263Z";
  const receipt = { sha256: digest, byteSize: f2Bytes.byteLength };
  async function restore(point = locator, mode: "scroll" | "paged" = "scroll", bookDigest = digest, fraction = progress) {
    const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 7,
      resume: { updatedAt, progress: fraction, locator: { kind: point.kind, ...point.payload } },
      portableView: { readingMode: mode } };
    const initial = structuredClone(state);
    const save = vi.fn();
    const adapter = new EpubPublicationAdapter({
      exists: async (_path, context) => okResult(context.operationId, true),
      read: async (_path, context) => okResult(context.operationId, f2Bytes),
    } as VaultAdapter);
    const readerDataService = {
      loadBook: async () => okResult("caption-resume", {
        kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 0,
        metadata: { title: "Images", authors: [], format: "epub" },
        source: { path: "library/test.epub", sha256: bookDigest, byteSize: receipt.byteSize },
        note: { path: "notes/test.md", format: "reading-notes-v3" }, annotations: [], createdAt: updatedAt, updatedAt,
      }),
      loadReadingState: async () => okResult("caption-resume", state), saveReadingState: save,
    } as unknown as ReaderDataService;
    const session = new V3ReaderSession({ readerDataService, publicationService: {
      open: adapter.open.bind(adapter), inspect: adapter.inspect.bind(adapter),
    } });
    expect(await session.load(id, ctx())).toMatchObject({ ok: true });
    const result = await session.restoreReadingState(ctx(), { layoutReady: true });
    expect(result).toMatchObject({ ok: true, value: { kind: "resolved-resume" } });
    expect(save).not.toHaveBeenCalled();
    expect(state).toEqual(initial);
    if (!result.ok || result.value.kind !== "resolved-resume") throw new Error("missing resume");
    return result.value;
  }
  it("offers the old offset without declaring it exact, changing the state, or authorizing the last screen", async () => {
    const value = await restore();
    expect(value.resolution).toMatchObject({ status: "ambiguous", reason: "multiple-quote-context-matches" });
    if (value.resolution.status !== "ambiguous") throw new Error("expected repeated text");
    expect(value.resolution.candidates).toHaveLength(67);
    expect(value.legacyScrollPoint).toEqual({ locator, sectionIndex: 0 });
    expect(value.terminalResume).toBeUndefined();
  });
  it("resolves a new witnessed point at the original offset while leaving the original capture untouched", async () => {
    const point = bindRepeatedScrollPoint(locator, progress, receipt, receipt);
    expect(point.payload.sectionFingerprint).toContain(digest);
    expect(locator.payload).not.toHaveProperty("sectionFingerprint");
    expect((await restore(point)).resolution).toMatchObject({ status: "exact", payload: { start: 592, end: 592 } });
  });
  it.each(["unknown fingerprint", "changed digest", "changed size", "unverified book", "paged", "wrong offset"] as const)(
    "never offers or silently picks an unverified repeat for %s", async fault => {
      const point: TypedEpubTextLocator = structuredClone(locator);
      if (fault === "unknown fingerprint") point.payload.sectionFingerprint = "legacy-hint";
      if (fault === "changed digest" || fault === "changed size") {
        const other = fault === "changed digest" ? { ...receipt, sha256: "0".repeat(64) } : { ...receipt, byteSize: receipt.byteSize + 1 };
        point.payload.sectionFingerprint = bindRepeatedScrollPoint(locator, progress, other, other).payload.sectionFingerprint;
      }
      if (fault === "wrong offset") point.payload.range.start = point.payload.range.end = 593;
      const value = await restore(point, fault === "paged" ? "paged" : "scroll", fault === "unverified book" ? "0".repeat(64) : digest);
      expect(value.resolution.status).toBe("ambiguous");
      expect(value.legacyScrollPoint).toBeUndefined();
      expect(value.terminalResume).toBeUndefined();
    });
  it("does not tag unrelated selectors or infer evidence from the current Book", () => {
    for (const fraction of [undefined, 0, 1, NaN]) expect(bindRepeatedScrollPoint(locator, fraction, receipt, receipt)).toBe(locator);
    expect(bindRepeatedScrollPoint(locator, progress, undefined, receipt)).toBe(locator);
    expect(bindRepeatedScrollPoint(locator, progress, receipt, { ...receipt, byteSize: 1 })).toBe(locator);
    for (const extra of [{ cfi: "opaque" }, { sectionFingerprint: "other" }, { range: { ...locator.payload.range, end: 600 } },
      { quote: { ...locator.payload.quote, suffix: "x".repeat(64) } }]) {
      const other = { ...locator, payload: { ...locator.payload, ...extra } };
      expect(bindRepeatedScrollPoint(other, progress, receipt, receipt)).toBe(other);
    }
  });
});

describe("legacy scroll confirmation ownership", () => {
  const confirm = Reflect.get(runtime, "confirmLegacyScrollPoint");
  const dispose = Reflect.get(runtime, "disposeV3ReaderLoading");
  it("dismisses an outstanding question on close and ignores late confirmation", async () => {
    const loading: any = { plugin: {} };
    const reader = { plugin: { settings: {} }, _v3Loading: loading, _v3BookTitle: "Caption book" };
    loading.reader = reader;
    const answer = confirm(reader, loading);
    const modal = loading.scrollResumePrompt;
    expect(modal.contentEl.textContent).toContain("Caption book");
    const close = vi.spyOn(modal, "close").mockImplementation(() => modal.onClose());
    dispose(loading);
    expect(close).toHaveBeenCalledOnce();
    modal.contentEl.querySelector(".obe-confirm-modal__confirm").click();
    expect(await answer).toBe(false);
    expect(loading.scrollResumePrompt).toBeNull();
    expect(await confirm(reader, loading)).toBe(false);
  });
});
