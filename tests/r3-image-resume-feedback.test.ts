import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, okResult } from "../src/data/contracts";
import { SAVED_READER_WORKSPACE_UNAVAILABLE, verifiedV3ReaderWorkspaceId } from "../src/v3-reader-orchestration";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";

const noticeKey = "Returned to the start of the image chapter.";
const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing ${name}`);
  return node.getText(file);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); document.body.replaceChildren(); vi.restoreAllMocks(); });
function element(tag: string) {
  const node: any = document.createElement(tag);
  node.addClass = (name: string) => node.classList.add(name);
  node.removeClass = (name: string) => node.classList.remove(name);
  node.empty = () => node.replaceChildren();
  node.setText = (text: string) => { node.textContent = text; };
  return node;
}

function fixture(scrollMode = false, textControl = false) {
  // Execute the WHOLE production openV3ReaderHost, including the async restore
  // continuation and real apply/jump/status. Only unrelated services, SDK loading
  // surfaces, publication I/O and CSSOM are explicit ports; no copied restore branch.
  const held = deferred<any>(), notices: Array<{ text: string; spread: number }> = [];
  const content = element("main"), area = element("div"), status = element("div");
  content.append(area, status); document.body.append(content);
  const state = { schemaVersion: 1, portableView: { readingMode: scrollMode ? "scroll" : "paged" }, resume: {
    locator: { kind: "epub-text", payload: { href: "OPS/images.xhtml", range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" } } },
  } };
  const resolution: any = { status: "approximate", reason: "image-only-chapter-resume", payload: { href: "OPS/images.xhtml", sectionIndex: 0, scope: "chapter" } };
  const sections = [{ sourceHref: "OPS/images.xhtml", nodes: textControl ? [{ kind: "text", text: "SELF-AUTHORED TEXT CONTROL" }]
    : [{ kind: "image", alt: "self-authored QA image", src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII=" }] }];
  const book = { schemaVersion: 1, metadata: { title: "Self-authored chapter-only QA" }, annotations: [] };
  const publication = { content: () => sections, metadata: () => ({ format: "epub" }), navigation: () => ({ entries: [] }) };
  const session: any = {
    currentGeneration: 7, currentBookId: "image-book", navigationToken: 11,
    isCurrent: (generation: number) => generation === session.currentGeneration,
    isNavigationCurrent: (generation: number, token: number) => session.isCurrent(generation) && token === session.navigationToken,
    load: vi.fn(async () => okResult("feedback-open", { data: book, publication, generation: 7 })),
    subscribeBook: vi.fn(() => okResult("feedback-open", () => {})),
    restoreReadingState: vi.fn(() => held.promise),
    // Restoration/feedback must never write or replay State.
    captureLocator: vi.fn(), markReadingStateDirty: vi.fn(), bufferReadingState: vi.fn(), flushReadingState: vi.fn(), recordNavigation: vi.fn(),
  };
  const leaf: any = {}, plugin: any = { settings: { v3DataEnabled: true }, app: {}, _v3RuntimeState: { enabled: true, application: { readerDataService: {} } } };
  const pager: any = { spread: 7, total: 10, sw: 100, cols: 1, scrollMode,
    jumpTo: vi.fn((spread: number) => { pager.spread = spread; if (scrollMode) pager.clip.scrollTop = spread * 100; return [spread, pager.total]; }) };
  const reader: any = { plugin, leaf, contentEl: content, areaEl: area, hlPopup: element("div"), _v3Status: status,
    _v3Token: 1, _v3IntentToken: 1, _v3BookId: "image-book", _v3Closing: false, pager };
  leaf.view = reader;
  cleanups.push(() => window.clearTimeout(reader._v3ProgrammaticScrollTimer));
  const loading: any = { ui: { setTitle: vi.fn() } };
  const build = vi.fn(async () => {
    const clip = element("div"), flow = element("div"), section = element("section"), block = element("p");
    section.dataset.sectionIndex = "0";
    if (textControl) block.append(document.createTextNode("SELF-AUTHORED TEXT CONTROL"));
    else {
      const image = element("img"), node = sections[0].nodes[0];
      if (!("src" in node)) throw Error("QA image source missing");
      image.src = node.src; image.alt = "self-authored QA image"; block.append(image);
    }
    section.append(block); flow.append(section); clip.append(flow); area.append(clip);
    clip.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    clip.scrollTop = 0;
    clip.scrollTo = vi.fn(({ top }: any) => { clip.scrollTop = top; });
    Object.defineProperties(clip, { clientHeight: { value: 100 }, scrollHeight: { value: 1000 } });
    flow.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 1000);
    block.getBoundingClientRect = () => new DOMRect(250, 250, 80, 20);
    Object.assign(pager, { flow, clip, builtWidth: 100 });
    return [pager.spread, pager.total];
  });
  const errors = vi.fn(), projection = vi.fn(async () => {});
  const noop = () => {};
  const bindings = {
    Modal: class {}, V3ReaderSession: function () { return session; },
    SAVED_READER_WORKSPACE_UNAVAILABLE, verifiedV3ReaderWorkspaceId,
    adoptV3ReaderLoading: () => loading, beginV3OpeningEvidence: () => null, recordV3Diagnostic: noop,
    clearFoundIn: noop, clearV3SemanticReturn: noop, cancelV3ProjectionRefresh: noop, updateV3SelectionActions: noop,
    nextV3ReaderToken: (target: any) => ++target._v3Token, refreshV3ReaderHostLocale: noop, closeV3ReaderPanel: noop,
    showV3ReaderLoadingCover: noop, v3ReaderLoadingIsCurrent: () => false, buildV3ReaderPages: build,
    updateV3ReaderPageUI: vi.fn(), buildV3ReaderTocPanel: noop, installV3BufferedWriteLifecycle: noop,
    refreshV3BookProjection: projection, refreshV3ReadingStateCopies: async () => {},
    v3BeginStateCopyCanonicalCheck: () => null, v3ObserveStateCopyCanonicalResult: noop,
    confirmV3ResumeUnavailable: vi.fn(async () => true), installV3LocalReadingStats: noop,
    resolveV3ReaderLayout: (_reader: any, value: any, resolve: (value: any) => void) => resolve(value),
    recordV3OpeningException: noop, failV3ReaderOpening: (_reader: any, error: unknown) => { throw error; },
    console: { debug: noop, error: errors }, V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS: 400,
    g2Context: (operationId: string) => ({ operationId, generation: 7, signal: new AbortController().signal }),
    uiText: (key: string) => key,
    Notice: class { constructor(text: string) { notices.push({ text, spread: pager.spread }); } },
    buildSectionTextMap, rangeForEpubTextLocation, EPUB_TEXT_NORMALIZATION,
  };
  const names = ["canResumeV3Backlink", "v3BacklinkRequestOwnsHost", "openV3ReaderHost", "v3ImageChapterFullyVisible", "applyV3LocatorResolution", "jumpV3ReaderSection", "v3LocatorRangeRect", "suppressV3ProgrammaticScroll", "setV3ReaderStatus", "v3HostIsCurrent", "v3NoteRequestOwner"];
  const api: any = new Function(...Object.keys(bindings), `${names.map(declaration).join("\n")}\nreturn {${names.join(",")}};`)(...Object.values(bindings));
  const finish = () => held.resolve(okResult("feedback-restore", { kind: "resolved-resume", state, resolution, generation: 7, navigationToken: 11 }));
  const begin = async () => {
    const pending = api.openV3ReaderHost(reader, "image-book");
    await vi.waitFor(() => expect(session.restoreReadingState).toHaveBeenCalledOnce());
    return { pending };
  };
  return { api, reader, session, pager, notices, state, resolution, status, errors, projection, held, finish, begin };
}
function assertNoWrites(f: ReturnType<typeof fixture>) {
  for (const method of ["captureLocator", "markReadingStateDirty", "bufferReadingState", "flushReadingState", "recordNavigation"]) expect(f.session[method]).not.toHaveBeenCalled();
  expect(f.state.resume.locator.payload).not.toHaveProperty("captureSource");
  expect(f.state.resume).not.toHaveProperty("captureSource");
}

describe("Task113 ordinary legacy image resume precision feedback (whole Root host, controlled ports)", () => {
  it.each([false, true])("announces a chapter fallback when an image is on another page (scroll=%s)", async scroll => {
    const f = fixture(scroll), before = structuredClone(f.state);
    const { pending } = await f.begin(); expect(f.notices).toEqual([]);
    const first = f.pager.flow.querySelector("img"), second = first.cloneNode(true);
    first.after(second); first.getBoundingClientRect = () => new DOMRect(5, 5, 90, 85);
    second.getBoundingClientRect = () => new DOMRect(scroll ? 5 : 105, scroll ? 105 : 5, 90, 85);
    f.finish(); await pending;
    expect(f.errors).not.toHaveBeenCalled();
    if (scroll) {
      expect(f.pager.jumpTo).not.toHaveBeenCalled();
      expect(f.pager.clip.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 250, behavior: "instant" });
      expect(f.pager.clip.scrollTop).toBe(250);
    } else expect(f.pager.jumpTo).toHaveBeenCalledExactlyOnceWith(2);
    expect(f.notices).toEqual([{ text: noticeKey, spread: 2 }]);
    expect(f.reader._v3StatusKey).toBe(noticeKey); expect(f.status.textContent).toBe(noticeKey);
    expect(f.status.getAttribute("aria-live")).toBe("polite");
    expect(f.reader._v3LayoutNavigation.resolution).toBe(f.resolution);
    expect(f.resolution.status).toBe("approximate"); expect(f.state).toEqual(before); assertNoWrites(f);
    // Reflow/Return use the same real apply function, not the opening receipt.
    expect(f.api.applyV3LocatorResolution(f.reader, f.resolution)).toBe(true);
    expect(f.notices).toHaveLength(1); assertNoWrites(f);
  });

  it.each(["intent", "token", "switch", "session", "generation", "navigation", "closing", "owner", "book", "disposed", "backlink"])("does not announce a restore retired by a newer %s", async kind => {
    const f = fixture(), { pending } = await f.begin();
    if (kind === "intent") f.reader._v3IntentToken++;
    else if (kind === "token") f.reader._v3Token++;
    else if (kind === "switch") f.reader._v3SwitchRequest++;
    else if (kind === "session") f.reader._v3Session = {};
    else if (kind === "generation") f.session.currentGeneration++;
    else if (kind === "navigation") f.session.navigationToken++;
    else if (kind === "closing") f.reader._v3Closing = true;
    else if (kind === "owner") f.reader.leaf.view = {};
    else if (kind === "book") f.reader._v3BookId = "newer-book";
    else if (kind === "disposed") f.reader.plugin._dataDisposed = true;
    else { f.reader.plugin._v3BacklinkRequest = 3; f.reader._v3PendingBacklink = { bookId: "image-book", id: 3 }; }
    f.finish(); await pending;
    expect(f.notices).toEqual([]); expect(f.pager.jumpTo).not.toHaveBeenCalled(); expect(f.pager.spread).toBe(7); assertNoWrites(f);
  });

  it.each(["different-key", "same-key-new-receipt"])("does not replace newer feedback published during restore (%s)", async kind => {
    const f = fixture(), { pending } = await f.begin();
    const key = kind === "different-key" ? "Note saved" : "Opening book…";
    f.api.setV3ReaderStatus(f.reader, key);
    const args = f.reader._v3StatusArgs, before = f.notices.slice();
    f.finish(); await pending;
    expect(f.pager.spread).toBe(2); expect(f.notices).toEqual(before);
    expect(f.reader._v3StatusKey).toBe(key); expect(f.reader._v3StatusArgs).toBe(args); assertNoWrites(f);
  });

  it.each([
    ["missing-dom", "Note saved"], ["missing-dom", "Opening book…"],
    ["href-index-mismatch", "Note saved"], ["href-index-mismatch", "Opening book…"],
  ] as const)("does not overwrite newer %s failure feedback receipt: %s", async (failure, key) => {
    const f = fixture(), { pending } = await f.begin();
    f.api.setV3ReaderStatus(f.reader, key, "newer feedback receipt");
    const args = f.reader._v3StatusArgs, before = f.notices.slice();
    if (failure === "missing-dom") f.reader.pager.flow.replaceChildren();
    else f.resolution.payload.href = "OPS/other.xhtml";
    f.finish(); await pending;
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.pager.jumpTo).not.toHaveBeenCalled(); expect(f.pager.spread).toBe(7);
    expect(f.reader._v3LayoutNavigation).toBeUndefined();
    expect(f.notices).toEqual(before); expect(f.reader._v3StatusKey).toBe(key);
    expect(f.reader._v3StatusArgs).toBe(args); expect(f.status.textContent).toBe(key); assertNoWrites(f);
  });

  it("does not steal status published synchronously while the chapter jump is accepted", async () => {
    const f = fixture(), { pending } = await f.begin();
    f.pager.jumpTo.mockImplementation((spread: number) => {
      f.pager.spread = spread; f.api.setV3ReaderStatus(f.reader, "Note saved"); return [spread, 10];
    });
    f.finish(); await pending;
    expect(f.pager.spread).toBe(2); expect(f.reader._v3StatusKey).toBe("Note saved");
    expect(f.notices.map(notice => notice.text)).toEqual(["Note saved"]); assertNoWrites(f);
  });

  it("does not announce success or change the current page when the chapter target disappeared", async () => {
    const f = fixture(), { pending } = await f.begin(); f.reader.pager.flow.replaceChildren();
    f.finish(); await pending;
    expect(f.pager.jumpTo).not.toHaveBeenCalled(); expect(f.pager.spread).toBe(7);
    expect(f.notices.map(notice => notice.text)).toEqual(["Saved reading position is unavailable"]);
    expect(f.reader._v3LayoutNavigation).toBeUndefined(); assertNoWrites(f);
  });

  it("does not announce an unrelated approximate resolution as image chapter recovery", async () => {
    const f = fixture(), { pending } = await f.begin(); f.resolution.reason = "anchor-context-not-found";
    f.finish(); await pending;
    expect(f.pager.jumpTo).not.toHaveBeenCalled();
    expect(f.notices.map(notice => notice.text)).toEqual(["Saved reading position is unavailable"]); assertNoWrites(f);
  });

  it("keeps exact text restoration silent instead of showing an image precision warning", async () => {
    const f = fixture(false, true), { pending } = await f.begin();
    Object.assign(f.resolution, { status: "exact", payload: { href: "OPS/images.xhtml", sectionIndex: 0, start: 0, end: 0 } });
    const previous = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [new DOMRect(450, 450, 80, 20)] });
    cleanups.push(() => { if (previous) Object.defineProperty(Range.prototype, "getClientRects", previous); else Reflect.deleteProperty(Range.prototype, "getClientRects"); });
    f.finish(); await pending;
    expect(f.pager.jumpTo).toHaveBeenCalledExactlyOnceWith(4); expect(f.notices).toEqual([]); assertNoWrites(f);
  });

  it.each(["Note saved", "Opening book…"])("preserves feedback published before restore starts: %s", async key => {
    const f = fixture();
    f.projection.mockImplementation(async () => { f.api.setV3ReaderStatus(f.reader, key); });
    const { pending } = await f.begin(), args = f.reader._v3StatusArgs, before = f.notices.slice();
    f.finish(); await pending;
    expect(f.pager.spread).toBe(2); expect(f.notices).toEqual(before);
    expect(f.reader._v3StatusKey).toBe(key); expect(f.reader._v3StatusArgs).toBe(args); assertNoWrites(f);
  });

  it.each(["runtime", "application", "service", "disabled"])("does not publish precision feedback from a retired %s", async kind => {
    const f = fixture(), { pending } = await f.begin();
    if (kind === "runtime") f.reader.plugin._v3RuntimeState = { ...f.reader.plugin._v3RuntimeState };
    else if (kind === "application") f.reader.plugin._v3RuntimeState.application = {};
    else if (kind === "service") f.reader.plugin._v3RuntimeState.application.readerDataService = {};
    else f.reader.plugin._v3RuntimeState.enabled = false;
    f.finish(); await pending;
    expect(f.notices).toEqual([]); assertNoWrites(f);
  });

  it.each(["intent", "generation", "owner", "backlink"])("does not publish after synchronous jump acceptance retires %s", async kind => {
    const f = fixture(), { pending } = await f.begin();
    f.pager.jumpTo.mockImplementation((spread: number) => {
      f.pager.spread = spread;
      if (kind === "intent") { f.reader._v3IntentToken++; f.pager.spread = 6; }
      else if (kind === "generation") f.session.currentGeneration++;
      else if (kind === "owner") f.reader.leaf.view = {};
      else { f.reader.plugin._v3BacklinkRequest = 4; f.reader._v3PendingBacklink = { bookId: "image-book", id: 4 }; }
      return [f.pager.spread, 10];
    });
    f.finish(); await pending;
    expect(f.notices).toEqual([]); expect(f.pager.jumpTo).toHaveBeenCalledOnce();
    expect(f.pager.spread).toBe(kind === "intent" ? 6 : 2); assertNoWrites(f);
  });

  it("rejects a chapter href/index mismatch without announcing chapter recovery", async () => {
    const f = fixture(), { pending } = await f.begin(); f.resolution.payload.href = "OPS/other.xhtml";
    f.finish(); await pending;
    expect(f.pager.jumpTo).not.toHaveBeenCalled(); expect(f.pager.spread).toBe(7);
    expect(f.notices.map(notice => notice.text)).toEqual(["Saved reading position is unavailable"]); assertNoWrites(f);
  });

  it.each([false, true])("silently restores a legacy cover or plate already entirely visible (scroll=%s)", async scroll => {
    const f = fixture(scroll), { pending } = await f.begin();
    f.pager.flow.querySelector("img").getBoundingClientRect = () => new DOMRect(10, 5, 80, 90);
    f.finish(); await pending;
    expect(f.pager.spread).toBe(2); expect(f.notices).toEqual([]);
    expect(f.reader._v3LayoutNavigation.resolution).toBe(f.resolution); assertNoWrites(f);
  });

  it("does not print storage details in recovery feedback", async () => {
    const f = fixture(), { pending } = await f.begin();
    f.held.resolve({ ok: false, error: { code: "io", message: "internal path and stack" } });
    await pending;
    expect(f.notices.map(notice => notice.text)).toEqual(["Saved reading position is unavailable"]); assertNoWrites(f);
  });

  it("names the actual fallback briefly in Chinese and Russian", () => {
    expect(ZH_CN_UI_CATALOG[noticeKey]).toBe("已返回图片所在章节的开头。");
    expect(RU_UI_CATALOG[noticeKey]).toBe("Открыто начало главы с изображениями.");
  });
});
