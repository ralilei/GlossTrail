import { createEl } from "../src/document-elements";
import { bindBookDrop } from "../src/reader-interaction";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { applyCoverWidth } from "../src/library-view/cover-layout";
import { combinedRuntimeSource as source, extractRuntimeClassMethod } from "./helpers/runtime-sources";
import { formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy, resumeG2LibraryImport } from "../src/data/g2-library-import";
import { isStableId } from "../src/data/contracts";
import { isSupportedBookFilePath } from "../src/not-imported-scan";
import { libraryIdentityLabels } from "../src/data/library-cover";
import { readingStateCopyProtectionDetail } from "../src/data/reader-data-contracts";
import { readReaderContentsLayout } from "../src/reader-ui";
import { getIntlLocale } from "../src/i18n";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { readerLoadingSdkDom, realV3ReaderLoadingBindings, v3ReaderLoadingAstSources } from "./helpers/v3-reader-loading-ast";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const originalDocumentWin = Object.getOwnPropertyDescriptor(document, "win");
beforeEach(() => {
  Object.defineProperty(document, "win", { configurable: true, value: readerLoadingSdkDom(document) });
});
afterEach(() => {
  if (originalDocumentWin) Object.defineProperty(document, "win", originalDocumentWin);
  else Reflect.deleteProperty(document, "win");
});
function member(className: string, name: string): string {
  return extractRuntimeClassMethod(file, className, name);
}
function functionSource(name: string): string {
  const statement = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!statement) throw new Error(`missing ${name}`);
  return statement.getText(file);
}
const fakeMakeEl = (doc: { createElement(tag: string): any }, tag: string, className?: string, parent?: any) => {
  const el = doc.createElement(tag);
  if (className) {
    if (typeof el.addClass === "function") el.addClass(className);
    else el.className = className;
  }
  if (parent) {
    if (typeof parent.append === "function") parent.append(el);
    else parent.children?.push(el);
  }
  return el;
};
function methodFunction(className: string, name: string, globals: Record<string, unknown> = {}): (...args: any[]) => any {
  const bindings = { createEl, ...realV3ReaderLoadingBindings, applyCoverWidth, Modal: class {}, Notice: class {}, uiText: (key: string) => key,
    svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon, isMobileHost: () => false, makeEl: fakeMakeEl,
    requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn(), ...globals };
  return Function(...Object.keys(bindings), `${v3ReaderLoadingAstSources()}\n${functionSource("configurationBlocksData")}\n${functionSource("initializationUiAvailable")}\nreturn ({${member(className, name)}}).${name}`)(...Object.values(bindings));
}
function declaredFunction(name: string, globals: Record<string, unknown> = {}): (...args: any[]) => any {
  const bindings = {
    ...realV3ReaderLoadingBindings,
    Modal: class {}, Notice: class {}, uiText: (key: string) => key,
    svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon, isMobileHost: () => false, requestV3ReaderClose: vi.fn(async () => false),
    closeOwnedV3ReaderHost: vi.fn(), installV3LocalReadingStats: vi.fn(),
    ...globals,
  };
  const helpers = v3ReaderLoadingAstSources();
  const bufferedLifecycle = name === "openV3ReaderHost" ? `${functionSource("installV3BufferedWriteLifecycle")}\n` : "";
  const disposal = name === "openV3ReaderHost" ? `${functionSource("disposeV3ReaderSession")}\n` : "";
  return Function(...Object.keys(bindings), `${helpers}\n${bufferedLifecycle}${disposal}${functionSource(name)}; return ${name};`)(...Object.values(bindings));
}
function stateCopyFunctions(): Record<string, (...args: any[]) => any> {
  const names = ["readerHost", "docOf", "winOf", "installV3ReaderKeyboard", "g2Context", "v3HostIsCurrent", "v3NoteRequestOwner", "v3PositionAttemptSettled", "invokeV3UiAction",
    "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
    "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies",
    "openV3ReadingPositionResolution"];
  const exported = names.filter((name) => name !== "g2Context");
  return Function("Modal", "readingStateCopyProtectionDetail", "uiText",
    `${names.map(functionSource).join("\n")}; return { ${exported.join(", ")} };`)(class {}, readingStateCopyProtectionDetail, (key: string) => key);
}
function diagnosticHarness() {
  const constants = file.statements.filter((item) => ts.isVariableStatement(item)
    && item.declarationList.declarations.some((declaration) => declaration.name.getText(file).startsWith("V3_DIAGNOSTIC_")))
    .map((item) => item.getText(file)).join("\n");
  const functions = ["v3DiagnosticDataProperty", "sanitizeV3DiagnosticSnapshot", "recordV3Diagnostic", "serializeV3DiagnosticsForCopy",
    "v3OpeningExceptionFields", "beginV3OpeningEvidence", "recordV3OpeningException", "v3NoteRequestOwner", "v3HostIsCurrent"]
    .map(functionSource).join("\n");
  class Modal {}
  return Function("Modal", "readReaderContentsLayout", `${constants}\n${functions}\nreturn { v3NoteRequestOwner, v3HostIsCurrent, recordV3Diagnostic, serializeV3DiagnosticsForCopy,
    beginV3OpeningEvidence, recordV3OpeningException };`)(Modal, readReaderContentsLayout);
}

class FakeElement {
  tagName = "div";
  text = "";
  value = "";
  files: unknown[] = [];
  clickCount = 0;
  children: FakeElement[] = [];
  classes = new Set<string>();
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: any) => unknown>>();
  style = { gridTemplateColumns: "", setProperty: vi.fn(), removeProperty: vi.fn() };
  get classList() {
    return {
      add: (...names: string[]) => { this.addClass(...names); },
      remove: (...names: string[]) => { this.removeClass(...names); },
      contains: (name: string) => this.hasClass(name),
      toggle: (name: string, force?: boolean) => {
        if (force === true || (force === undefined && !this.hasClass(name))) { this.addClass(name); return true; }
        this.removeClass(name); return false;
      },
    };
  }
  get ownerDocument() {
    const createEl = (tag: string) => Object.assign(new FakeElement(), { tagName: tag });
    return { createElement: createEl, defaultView: { createEl } };
  }
  append(...nodes: FakeElement[]): void { this.children.push(...nodes); }
  createDiv(className = ""): FakeElement { return this.createChild("div", className); }
  createSpan(options: { cls?: string; text?: string } = {}): FakeElement {
    const child = this.createChild("span", options.cls || "");
    if (options.text !== undefined) child.setText(options.text);
    return child;
  }
  createEl(tagName: string, options: { cls?: string; text?: string; attr?: Record<string, string> } = {}): FakeElement {
    const child = this.createChild(tagName, options.cls || "");
    if (options.text !== undefined) child.setText(options.text);
    for (const [name, value] of Object.entries(options.attr || {})) child.setAttribute(name, value);
    return child;
  }
  private createChild(tagName: string, className: string): FakeElement {
    const child = new FakeElement();
    child.tagName = tagName;
    child.addClass(className);
    this.children.push(child);
    return child;
  }
  setText(text: unknown): void { this.text = String(text); }
  addClass(...names: string[]): this { for (const name of names) for (const item of name.split(/\s+/)) if (item) this.classes.add(item); return this; }
  removeClass(...names: string[]): this { for (const name of names) this.classes.delete(name); return this; }
  hasClass(name: string): boolean { return this.classes.has(name); }
  setAttribute(name: string, value: unknown): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  addEventListener(name: string, listener: (event: any) => unknown): void {
    const listeners = this.listeners.get(name) || [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }
  async emit(name: string, event: any = {}): Promise<void> {
    await Promise.all((this.listeners.get(name) || []).map((listener) => Promise.resolve(listener(event))));
  }
  async click(): Promise<void> { this.clickCount++; await this.emit("click", { preventDefault: vi.fn() }); }
  empty(): void { this.children = []; this.text = ""; }
  replaceChildren(): void { this.empty(); }
}
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

describe("P0 first-exception evidence boundaries", () => {
  function hostFixture(stage: string, error: unknown, cleanupError?: Error) {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { application: {} } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 0, _v3SwitchRequest: 0,
      contentEl: { createDiv: () => new FakeElement() }, containerEl: document.createElement("div"), hlPopup: {},
      areaEl: { empty: vi.fn(), addClass: vi.fn(), removeClass: vi.fn() }, pager: { spread: 0, build: vi.fn(async () => {
        if (stage === "pages") throw error;
        return [0, 1];
      }) } };
    reader.leaf = { view: reader };
    const fault = (site: string) => { if (stage === site) throw error; };
    class Session {
      currentGeneration = 1;
      currentBookId = "book-1";
      isCurrent = () => true;
      isNavigationCurrent = () => true;
      load = async () => stage === "typed-load-failure" ? { ok: false, error: { code: "failed" } }
        : { ok: true, value: { generation: 1, data: { metadata: { title: "PRIVATE_TITLE" }, annotations: [] },
          publication: { content: () => { fault("publication-content"); return []; }, metadata: () => ({ format: "epub" }),
            navigation: () => ({ entries: [] }) } } };
      subscribeBook = () => ({ ok: true, value: () => undefined });
      restoreReadingState = async () => { fault("restore"); return { ok: true, value: { kind: "no-resume" } }; };
    }
    let scrollCalls = 0;
    const suppress = (_reader: any, action: () => void) => {
      scrollCalls++;
      if (cleanupError && scrollCalls === 2) throw cleanupError;
      action();
    };
    const pages = declaredFunction("buildV3ReaderPages", { suppressV3ProgrammaticScroll: suppress,
      hideFootnoteReturn: vi.fn(), renderV3SemanticReturn: vi.fn(), recordV3OpeningException: diag.recordV3OpeningException });
    const firstAtSettle: any[] = [];
    const globals: Record<string, unknown> = {
      ...stateCopyFunctions(), ...diag, V3ReaderSession: Session, nextV3ReaderToken: (host: any) => {
        const token = ++host._v3Token;
        fault("token-prepare");
        return token;
      },
      resolveV3ReaderLayout: (_host: any, value: any, resolve: any) => { firstAtSettle.push(plugin._v3Diagnostics?.phases?.["reader-load-result"]); resolve?.(value); },
      g2Context: (operationId: string) => ({ operationId }), window: { clearTimeout() {} },
      console: { error: vi.fn(), debug: vi.fn() }, clearFoundIn: () => { fault("host-prepare"); }, clearV3SemanticReturn() {},
      setV3ReaderStatus: (host: any, key: string) => { host._v3StatusKey = key; }, updateV3SelectionActions() {},
      refreshV3ReaderHostLocale() {}, closeV3ReaderPanel() {}, buildV3ReaderPages: pages,
      updateV3ReaderPageUI: () => { fault("page-ui-toc"); }, buildV3ReaderTocPanel() {},
      refreshV3BookProjection: async () => { fault("projection"); }, applyV3LocatorResolution: () => true,
      failV3ReaderOpening: declaredFunction("failV3ReaderOpening", { ...diag, console: { error: vi.fn() },
        Notice: class {}, uiText: (key: string) => key, closeOwnedV3ReaderHost: vi.fn() }),
    };
    return { reader, plugin, diag, firstAtSettle, open: declaredFunction("openV3ReaderHost", globals) };
  }

  it.each(["host-prepare", "publication-content", "pages", "page-ui-toc", "projection", "restore"])(
    "captures %s before settlement, retaining the load facts and rejecting later generic failure", async (stage) => {
      const error = new RangeError("PRIVATE_MESSAGE /private/book.epub HASH_SECRET NOTE_SECRET");
      Object.defineProperty(error, "stack", { value: `RangeError: ${error.message}\n    at native (main.js:3:4)\n    at owned (plugin:glosstrail:789:12)`, configurable: true });
      const f = hostFixture(stage, error);
      await f.open(f.reader, "book-1");
      const stored = f.plugin._v3Diagnostics.phases["reader-load-result"];
      expect(stored).toMatchObject({ code: "failed", failureSite: stage, exceptionClass: "RangeError", bundleLine: 789, bundleColumn: 12 });
      const firstFailed = f.firstAtSettle.find((item) => item?.code === "failed");
      expect(firstFailed).toEqual(stored);
      if (stage !== "host-prepare") expect(stored).toMatchObject({ sourceOpen: true, sessionCurrent: true, bookMatch: true });
      const copied = f.diag.serializeV3DiagnosticsForCopy(f.plugin, "book-1");
      expect(copied).not.toMatch(/PRIVATE_|HASH_SECRET|NOTE_SECRET|private\/book|native|owned|main.js|stack|cause/);
    });

  it.each(["book-switch-prepare", "token-prepare"])("captures %s while ownership is transitioning without inheriting the old book", async (stage) => {
    const f = hostFixture(stage === "book-switch-prepare" ? "host-prepare" : stage, new TypeError("PREPARE_SECRET"));
    f.diag.recordV3Diagnostic(f.plugin, { phase: "reader-load-result", bookId: "book-1", code: "ok", sourceOpen: true });
    await f.open(f.reader, stage === "book-switch-prepare" ? "book-2" : "book-1");
    expect(f.plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({ bookId: stage === "book-switch-prepare" ? "book-2" : "book-1",
      code: "failed", failureSite: "host-prepare", exceptionClass: "TypeError" });
    expect(f.plugin._v3Diagnostics.phases["reader-load-result"]).not.toHaveProperty("sourceOpen");
  });

  it("retains a pages exception ahead of a throwing finally cleanup", async () => {
    const original = new TypeError("ORIGINAL_SECRET");
    Object.defineProperty(original, "stack", { value: `TypeError: ${original.message}\n    at pages (plugin:glosstrail:111:22)`, configurable: true });
    const cleanup = new Error("CLEANUP_SECRET");
    Object.defineProperty(cleanup, "stack", { value: `Error: ${cleanup.message}\n    at cleanup (plugin:glosstrail:999:99)`, configurable: true });
    const f = hostFixture("pages", original, cleanup);
    await f.open(f.reader, "book-1");
    expect(f.plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({ failureSite: "pages",
      exceptionClass: "TypeError", bundleLine: 111, bundleColumn: 22, sourceOpen: true });
  });

  it("does not replace a new same-book opening or a closed/switched host with a late exception", () => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    const old = diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3OpeningException(reader, new TypeError("OLD_SECRET"), "pages", old);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({ exceptionClass: "TypeError" });
    reader._v3SwitchRequest++;
    const next = diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", code: "ok", bookId: "book-1", sourceOpen: true });
    diag.recordV3OpeningException(reader, new Error("LATE_SECRET"), "pages", old);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toEqual({ phase: "reader-load-result", code: "ok", bookId: "book-1", sourceOpen: true });
    reader._v3Closing = true;
    diag.recordV3OpeningException(reader, new Error("CLOSED_SECRET"), "restore", next);
    expect(plugin._v3Diagnostics.phases["reader-load-result"].code).toBe("ok");
    reader._v3Closing = false; reader._v3Token++;
    diag.recordV3OpeningException(reader, new Error("TOKEN_SECRET"), "restore", next);
    reader._v3Token--; reader.leaf.view = { plugin };
    diag.recordV3OpeningException(reader, new Error("HOST_SECRET"), "restore", next);
    reader.leaf.view = reader; plugin._dataDisposed = true;
    diag.recordV3OpeningException(reader, new Error("DISPOSED_SECRET"), "restore", next);
    plugin._dataDisposed = false; reader._v3BookId = "book-2";
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", code: "started", bookId: "book-2" });
    diag.recordV3OpeningException(reader, new Error("BOOK_SECRET"), "restore", next);
    expect(plugin._v3Diagnostics.bookId).toBe("book-2");
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).not.toHaveProperty("failureSite");
  });

  it.each(["session-dispose-start", "session-dispose-result"])("keeps the new book's first exception when old-book %s cleanup arrives", (phase) => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-2", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-2");
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", bookId: "book-2", code: "ok", sourceOpen: true, bookMatch: true });
    diag.recordV3OpeningException(reader, new TypeError("NEW_BOOK_SECRET"), "pages", binding);
    const first = plugin._v3Diagnostics.phases["reader-load-result"];
    diag.recordV3Diagnostic(plugin, { phase, bookId: "book-1", code: "failed", closing: true, disposed: true });
    expect(plugin._v3Diagnostics.bookId).toBe("book-2");
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toBe(first);
    expect(first).toMatchObject({ failureSite: "pages", exceptionClass: "TypeError", sourceOpen: true, bookMatch: true });
  });

  it.each(["capture", "begin"])("does not let a pending old reader %s adopt a registered same-plugin replacement", (stage) => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    plugin._v3OrdinaryOpening = { bookId: "book-1", target: reader.leaf, request: { reader, switchRequest: 1 } };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    const replacement = { plugin, _v3BookId: "book-1" };
    plugin._g2Readers = new Set([reader, replacement]);
    reader.leaf.view = replacement;
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", bookId: "book-1", code: "ok", sourceOpen: true });
    const current = plugin._v3Diagnostics.phases["reader-load-result"];
    if (stage === "begin") expect(diag.beginV3OpeningEvidence(reader, "book-1")).toBeNull();
    else {
      diag.recordV3OpeningException(reader, new TypeError("REPLACED_SECRET"), "pages", binding);
      const fail = declaredFunction("failV3ReaderOpening", { ...diag, console: { error: vi.fn() },
        Notice: class {}, uiText: (key: string) => key, closeOwnedV3ReaderHost: vi.fn() });
      fail(reader, new Error("OUTER_REPLACED_SECRET"), vi.fn());
    }
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toBe(current);
    expect(current).not.toHaveProperty("failureSite");
  });

  it("keeps the first snapshot on repeated pending route clicks", () => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1,
      getViewType: () => "ob-ebook-reader" };
    reader.leaf = { view: reader };
    plugin._v3OrdinaryOpening = { bookId: "book-1", target: reader.leaf, request: { reader, switchRequest: 1 } };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", code: "ok", bookId: "book-1", sourceOpen: true });
    diag.recordV3OpeningException(reader, new TypeError("FIRST_SECRET"), "pages", binding);
    const first = plugin._v3Diagnostics.phases["reader-load-result"];
    const route = methodFunction("ReadingLibraryPlugin", "openReaderForBook", { ...diag, isMobileHost: () => false,
      V3_VIEW_TYPE: "ob-ebook-reader", Notice: class {} });
    expect(route.call(plugin, "book-1")).toBe(reader.leaf);
    expect(route.call(plugin, "book-1")).toBe(reader.leaf);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toBe(first);
    expect(first).toMatchObject({ failureSite: "pages", exceptionClass: "TypeError", sourceOpen: true });
  });

  it("captures a swallowed projection query exception before status mutation without changing its false result", async () => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    const error = new TypeError("QUERY_SECRET");
    const session = { currentGeneration: 1, currentBookId: "book-1",
      isCurrent(generation: number) { return generation === this.currentGeneration; },
      queryBook: vi.fn(async () => { throw error; }) };
    reader._v3Session = session;
    diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", bookId: "book-1", code: "ok", sourceOpen: true, bookMatch: true });
    const status = vi.fn(() => expect(plugin._v3Diagnostics.phases["reader-load-result"])
      .toMatchObject({ failureSite: "projection", exceptionClass: "TypeError", sourceOpen: true, bookMatch: true }));
    const refresh = declaredFunction("refreshV3BookProjection", { ...diag, g2Context: () => ({}),
      console: { error: vi.fn() }, setV3ReaderStatus: status });
    await expect(refresh(reader, 1, session)).resolves.toBe(false);
    expect(status).toHaveBeenCalledOnce();
    expect(diag.serializeV3DiagnosticsForCopy(plugin, "book-1")).not.toContain("QUERY_SECRET");
  });

  it.each(["request", "generation"])("rejects a superseded projection %s exception within the same opening", async (stale) => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    let reject!: (error: Error) => void;
    const pending = new Promise((_resolve, fail) => { reject = fail; });
    const session = { currentGeneration: 1, currentBookId: "book-1",
      isCurrent(generation: number) { return generation === this.currentGeneration; },
      queryBook: vi.fn(() => pending) };
    reader._v3Session = session;
    diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3Diagnostic(plugin, { phase: "reader-load-result", bookId: "book-1", code: "ok", sourceOpen: true });
    const refresh = declaredFunction("refreshV3BookProjection", { ...diag, g2Context: () => ({}),
      console: { error: vi.fn() }, setV3ReaderStatus: vi.fn() });
    const result = refresh(reader, 1, session);
    if (stale === "request") reader._v3ProjectionRequest++;
    else session.currentGeneration++;
    reject(new TypeError("LATE_QUERY_SECRET"));
    await expect(result).resolves.toBe(false);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toEqual({ phase: "reader-load-result", bookId: "book-1", code: "ok", sourceOpen: true });
  });

  it.each(["runtime-unavailable", "typed-load-failure"])("ends evidence ownership after %s without changing typed feedback", async (stage) => {
    const f = hostFixture(stage, new Error("UNUSED_SECRET"));
    if (stage === "runtime-unavailable") f.plugin._v3RuntimeState.application = undefined;
    await f.open(f.reader, "book-1");
    expect(f.reader._v3OpeningEvidence).toBeNull();
    const summary = f.plugin._v3Diagnostics.phases["reader-load-result"];
    expect(summary.code).toBe(stage === "runtime-unavailable" ? "unavailable" : "failed");
    f.diag.recordV3OpeningException(f.reader, new TypeError("AFTER_OPENING_SECRET"), "projection", f.reader._v3OpeningEvidence);
    expect(f.plugin._v3Diagnostics.phases["reader-load-result"]).toBe(summary);
    expect(summary).not.toHaveProperty("failureSite");
  });

  it.each(["    at own (plugin:glosstrail:42:8)", "own@plugin:glosstrail:42:8"])("exports only an owned direct bundle frame %s", (frame) => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    const error = new SyntaxError("PRIVATE_MESSAGE");
    Object.defineProperty(error, "stack", { value: `SyntaxError: ${error.message}\n    at foreign (plugin:another:55:9)\n${frame}`, configurable: true });
    diag.recordV3OpeningException(reader, error, "pages", binding);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({ exceptionClass: "SyntaxError", bundleLine: 42, bundleColumn: 8 });
  });

  it("excludes owned-looking frames inside the full multiline error message", () => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    const message = "PRIVATE_MESSAGE\n    at supplied (plugin:glosstrail:4242:99)";
    const error = new Error(message);
    Object.defineProperty(error, "stack", { value: `Error: ${message}\n    at foreign (plugin:other:9:8)\n    at actual (plugin:glosstrail:300:7)`, configurable: true });
    diag.recordV3OpeningException(reader, error, "pages", binding);
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({
      exceptionClass: "Error", bundleLine: 300, bundleColumn: 7,
    });
    const copied = diag.serializeV3DiagnosticsForCopy(plugin, "book-1");
    expect(copied).not.toContain("PRIVATE_MESSAGE"); expect(copied).not.toContain("4242");
    expect(copied).not.toContain("supplied"); expect(copied).not.toContain("plugin:other");
  });

  it("omits coordinates when the complete message header cannot be read without a getter", () => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    const getter = vi.fn(() => "PRIVATE_MESSAGE");
    const error: any = { name: "TypeError", stack: "TypeError: PRIVATE_MESSAGE\n    at supplied (plugin:glosstrail:4242:99)" };
    Object.defineProperty(error, "message", { get: getter });
    diag.recordV3OpeningException(reader, error, "pages", binding);
    expect(getter).not.toHaveBeenCalled();
    const stored = plugin._v3Diagnostics.phases["reader-load-result"];
    expect(stored.exceptionClass).toBe("TypeError");
    expect(stored).not.toHaveProperty("bundleLine"); expect(stored).not.toHaveProperty("bundleColumn");
  });

  it.each([
    { label: "CRLF", message: "PRIVATE_MESSAGE", stack: "Error: PRIVATE_MESSAGE\r\n    at own (plugin:glosstrail:12:3)", hasPosition: true },
    { label: "empty own message", message: "", stack: "Error\n    at own (plugin:glosstrail:12:3)", hasPosition: true },
    { label: "mismatched header", message: "PRIVATE_MESSAGE", stack: "Error: DIFFERENT_MESSAGE\n    at own (plugin:glosstrail:12:3)", hasPosition: false },
    { label: "headerless stack", message: "PRIVATE_MESSAGE", stack: "own@plugin:glosstrail:12:3", hasPosition: false },
  ])("requires a proven complete header for $label", ({ message, stack, hasPosition }) => {
    const diag = diagnosticHarness();
    const plugin: any = { settings: { v3DataEnabled: true } };
    const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    diag.recordV3OpeningException(reader, { name: "Error", message, stack }, "pages", binding);
    const stored = plugin._v3Diagnostics.phases["reader-load-result"];
    if (hasPosition) expect(stored).toMatchObject({ bundleLine: 12, bundleColumn: 3 });
    else { expect(stored).not.toHaveProperty("bundleLine"); expect(stored).not.toHaveProperty("bundleColumn"); }
    const copied = diag.serializeV3DiagnosticsForCopy(plugin, "book-1");
    expect(copied).not.toContain("PRIVATE_MESSAGE"); expect(copied).not.toContain("DIFFERENT_MESSAGE");
    expect(copied).not.toContain("plugin:ob-ebook");
  });

  it.each(["    at foreign (/private/main.js:42:8)", "    at foreign (plugin:other:42:8)",
    "    at foreign (/private/.obsidian/plugins/other/main.js:42:8)", "Error PRIVATE@plugin:glosstrail:42:8",
    "    at foreign (plugin:ob-ebook-extra:42:8)", "    at own (plugin:glosstrail:0:8)",
    "    at own (plugin:glosstrail:9007199254740992:8)", "    at eval (eval at own (plugin:glosstrail:42:8), <anonymous>:1:2)"])(
    "omits unowned/ambiguous/invalid positions %s", (stack) => {
      const diag = diagnosticHarness();
      const plugin: any = { settings: { v3DataEnabled: true } };
      const reader: any = { plugin, _v3BookId: "book-1", _v3SwitchRequest: 1, _v3Token: 1 };
      reader.leaf = { view: reader };
      const binding = diag.beginV3OpeningEvidence(reader, "book-1");
      const name = "PRIVATE_UNKNOWN_CLASS", message = "PRIVATE_MESSAGE";
      diag.recordV3OpeningException(reader, { name, message, stack: `${name}: ${message}\n${stack}` }, "pages", binding);
      const stored = plugin._v3Diagnostics.phases["reader-load-result"];
      expect(stored).toMatchObject({ failureSite: "pages", exceptionClass: "unknown" });
      expect(stored).not.toHaveProperty("bundleLine"); expect(stored).not.toHaveProperty("bundleColumn");
    });

  it("rejects accessors, unknown fields/enums and raw payloads at both storage and copy with six bounded slots", () => {
    const diag = diagnosticHarness();
    const getter = vi.fn(() => "GETTER_SECRET");
    const plugin: any = { settings: { v3DataEnabled: true } };
    const value: any = { phase: "reader-load-result", bookId: "book-1", code: "failed", failureSite: "pages",
      exceptionClass: "TypeError", bundleLine: 12, bundleColumn: 34, message: "MESSAGE_SECRET", stack: "/private/main.js",
      cause: { body: "BODY_SECRET" }, title: "TITLE_SECRET", hash: "HASH_SECRET", URI: "URI_SECRET", note: "NOTE_SECRET",
      draft: "DRAFT_SECRET", payload: { unknown: "PAYLOAD_SECRET" } };
    Object.defineProperty(value, "closing", { enumerable: true, get: getter });
    diag.recordV3Diagnostic(plugin, value);
    expect(getter).not.toHaveBeenCalled();
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toEqual({ phase: "reader-load-result", bookId: "book-1", code: "failed",
      failureSite: "pages", exceptionClass: "TypeError", bundleLine: 12, bundleColumn: 34 });
    // Copy re-sanitizes potentially tampered in-memory values, without invoking accessors.
    plugin._v3Diagnostics.phases["reader-load-result"] = value;
    const copied = JSON.parse(diag.serializeV3DiagnosticsForCopy(plugin, "book-1"));
    expect(copied.diagnostics[0]).toEqual({ phase: "reader-load-result", bookId: "book-1", code: "failed",
      failureSite: "pages", exceptionClass: "TypeError", bundleLine: 12, bundleColumn: 34 });
    expect(getter).not.toHaveBeenCalled();
    for (const phase of ["query-result", "paint-capture-result", "note-present-result", "session-dispose-start", "session-dispose-result"])
      diag.recordV3Diagnostic(plugin, { phase, bookId: "book-1", code: "ok", failureSite: "pages", exceptionClass: "TypeError", bundleLine: 1 });
    for (let index = 0; index < 30; index++) diag.recordV3Diagnostic(plugin, { phase: "invented-phase", bookId: "book-1", code: "ok" });
    const bounded = JSON.parse(diag.serializeV3DiagnosticsForCopy(plugin, "book-1"));
    expect(bounded.diagnostics).toHaveLength(6);
    expect(bounded.diagnostics.filter((item: any) => item.failureSite)).toHaveLength(1);
    plugin._v3Diagnostics.phases["reader-load-result"] = { phase: "reader-load-result", bookId: "book-1", failureSite: "PRIVATE_SITE",
      exceptionClass: "PRIVATE_CLASS", bundleLine: -1, bundleColumn: 0 };
    expect(JSON.parse(diag.serializeV3DiagnosticsForCopy(plugin, "book-1")).diagnostics[3]).toEqual({ phase: "reader-load-result", bookId: "book-1" });
    const reader: any = { plugin, _v3BookId: "book-1", _v3Token: 1, _v3SwitchRequest: 1 };
    reader.leaf = { view: reader };
    const binding = diag.beginV3OpeningEvidence(reader, "book-1");
    const error = Object.defineProperties({}, { name: { get: getter }, stack: { get: getter }, message: { get: getter }, cause: { get: getter } });
    diag.recordV3OpeningException(reader, error, "pages", binding);
    expect(getter).not.toHaveBeenCalled();
    expect(plugin._v3Diagnostics.phases["reader-load-result"]).toMatchObject({ exceptionClass: "unknown" });
    expect(diag.serializeV3DiagnosticsForCopy(plugin, "book-1")).not.toContain("SECRET");
  });
});

describe("G3 read-only host boundaries", () => {
  it("registers a distinct desktop view and dispatches library bookId without legacy file routing", () => {
    expect(source).toContain("const reader = new V3ReaderView(typedLeaf, this);");
    expect(source).toContain("this._g2Readers.add(reader);");
    const route = member("ReadingLibraryPlugin", "openReaderForBook");
    expect(route).toContain("new V3MobileReaderModal(this.app, this, null, bookId)");
    expect(route).toContain("state: opening ? { bookId, _v3OpeningRoute: opening.route } : linkState");
    expect(route).toContain("bookId, workspaceId: backlinkRequest.workspaceId");
    expect(route).toContain("_v3BacklinkRoute: backlinkRequest.id");
    expect(route).toContain("type: V3_VIEW_TYPE");
    expect(route).not.toMatch(/openFile|ensureBookRecord|TFile|saveProgress/);
    const onOpen = member("V3ReaderView", "onOpen");
    const setState = member("V3ReaderView", "setState");
    expect(onOpen).toContain("super.onOpen()");
    expect(member("ReaderView", "onOpen")).toContain("this.buildDOM()");
    expect(setState).toContain("const opening = startV3ReaderHost(this, bookId, workspaceId, legacyRestore)");
    expect(setState).toContain("v3OrdinaryOpeningIsCancelled(this, bookId, route)");
    expect(`${onOpen}\n${setState}`).not.toMatch(/openFile|ensureBookRecord|buildV3ReaderHost/);
  });

  it("runs fullscreen safe-area and scoped chrome setup before starting the V3 reader host", () => {
    const mobile = member("ReaderModal", "_openReaderUi");
    const v3Start = mobile.indexOf("await startV3ReaderHost(this, this._v3BookId);");
    expect(v3Start).toBeGreaterThan(0);
    for (const setup of ["obe-fullscreen-modal", "--obe-extra-top", "obe-fullscreen-container", "this._buildDOM()"]) {
      expect(mobile.indexOf(setup)).toBeGreaterThanOrEqual(0);
      expect(mobile.indexOf(setup)).toBeLessThan(v3Start);
    }
    expect(mobile).not.toMatch(/ensureBookRecord|buildV3ReaderHost/);
    expect(mobile).not.toMatch(/closeWatch|sweepCloseButtons|docOf\(modalEl\)\.querySelectorAll/);
  });

  it("uses only Session and ReaderDataService for G3 actions, never legacy path writers", () => {
    const open = functionSource("openV3ReaderHost");
    const actions = ["createV3HighlightFromSelection", "changeV3HighlightColor", "removeV3Note", "removeV3Highlight",
      "navigateV3ReaderLocator", "saveV3ReadingPosition", "refreshV3BookProjection"].map(functionSource).join("\n");
    expect(`${open}\n${actions}`).not.toMatch(/saveProgress|refreshProgress|ensureBookRecord|extractEpub|innerHTML|openFile|addHighlight|setHighlightColor|removeHighlight|openFile/);
    expect(open).not.toContain("buildV3ReaderHost");
    expect(open).toContain("reader.areaEl");
    expect(open).toContain("reader.hlPopup");
    expect(open).toContain("new V3ReaderSession(runtime)");
    expect(open).toContain("session.load(bookId");
    expect(open).toContain("const initialIsCurrent = fileRequest || scopedHost ? () => isCurrentOpening(session) : null");
    expect(open).toContain("buildV3ReaderPages(reader, token, sections, initialIsCurrent)");
    expect(open).toContain("refreshV3BookProjection(reader, token, session, initialIsCurrent)");
    expect(actions).toContain("session.queryBook");
    expect(open).toContain("session.restoreReadingState");
    expect(open).toContain("session.subscribeBook");
    expect(functionSource("openV3ReaderHost")).toContain("reader._v3LayoutReady = new Promise");
    expect(functionSource("navigateV3ReaderLocator")).toContain("session.resolveLocator(locator");
    const close = functionSource("closeV3ReaderHost");
    expect(close).toContain("await reader._v3PendingPositionSaves");
    expect(close).not.toContain("session.cancel");
    expect(close).toContain("disposeV3ReaderSession(reader, session, \"v3-close\")");
    expect(functionSource("updateV3ReaderPageUI")).toContain("(reader.updateUI || reader._updateUI)?.call(reader, current, total)");
    expect(source).toContain("renderG2Content(chapter.flow, content,");
    expect(source).toContain("const structured = Array.isArray(content);");
    expect(source).toContain("if (!reuse && structured)");
  });

  it.each([[0, 1], [3, 5]])("opens the shared host with completed layout %s/%s without resetting newer navigation, exposes readiness, and restores through Session", async (current, total) => {
    const sections = [{ sourceHref: "chapter.xhtml", text: "Body", nodes: [{ kind: "text", text: "Body" }] }];
    let session: any;
    class FakeSession {
      currentBookId?: string;
      currentGeneration = 1;
      load = vi.fn(async (bookId: string) => {
        this.currentBookId = bookId;
        return { ok: true, value: {
          bookId, generation: 1,
          publication: { metadata: () => ({ format: "epub" }), content: () => sections, navigation: () => ({ entries: [] }) },
          data: { metadata: { title: "Book" }, annotations: [] },
        }, operationId: "host-open" };
      });
      isCurrent = vi.fn(() => true);
      isNavigationCurrent = vi.fn(() => true);
      subscribeBook = vi.fn((_listener: unknown, context: { operationId: string }) => ({ ok: true, value: vi.fn(), operationId: context.operationId }));
      restoreReadingState = vi.fn(async () => ({ ok: true, value: { kind: "no-resume", reason: "missing-state", generation: 1, navigationToken: 1 } }));
      dispose = vi.fn(async () => ({ ok: true, value: undefined, operationId: "host-close" }));
      constructor() { session = this; }
    }
    const reader: any = {
      plugin: { app: {}, settings: { v3DataEnabled: true }, _v3RuntimeState: { application: {} }, _v3Startup: Promise.resolve() },
      contentEl: { createDiv: () => new FakeElement() }, containerEl: document.createElement("div"), hlPopup: {}, closePanel: vi.fn(),
      areaEl: { empty: vi.fn(), addClass: vi.fn(), removeClass: vi.fn(), clientWidth: 0 },
      _v3Toc: { empty: vi.fn(), createEl: vi.fn(() => ({ value: "" })) },
      titleEl: { setText: vi.fn() }, _v3Status: { setText: vi.fn() }, _v3Page: { setText: vi.fn() },
      pager: { builtWidth: 0, currentPct: 0, spread: current, flow: {}, clip: {},
        build: vi.fn(async () => [current, total]), jumpTo: vi.fn(() => [0, total]) },
    };
    reader.leaf = { view: reader };
    const updatePage = vi.fn();
    const buildDiag = diagnosticHarness();
    const buildPages = Function("suppressV3ProgrammaticScroll", "hideFootnoteReturn", "renderV3SemanticReturn", "recordV3OpeningException",
      `${functionSource("buildV3ReaderPages")}; return buildV3ReaderPages;`)(
      (_reader: unknown, action: () => void) => action(), vi.fn(), vi.fn(), buildDiag.recordV3OpeningException,
    );
    const nextToken = Function("window", "closeV3HighlightPopup", "clearV3SemanticReturn", `${functionSource("cancelV3ProjectionRefresh")}\n${functionSource("nextV3ReaderToken")}; return nextV3ReaderToken;`)(
      { clearTimeout: vi.fn() }, vi.fn(), vi.fn(),
    );
    const resolveLayout = Function(`${functionSource("resolveV3ReaderLayout")}; return resolveV3ReaderLayout;`)();
    const copyFunctions = stateCopyFunctions();
    const loadingBindings = { ...realV3ReaderLoadingBindings, Notice: class {}, svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon,
      requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn(), installV3LocalReadingStats: vi.fn() };
    const loadingAst = `${v3ReaderLoadingAstSources()}\n${functionSource("installV3BufferedWriteLifecycle")}`;
    const openDiagnostics = diagnosticHarness();
    const failOpening = declaredFunction("failV3ReaderOpening", { ...openDiagnostics, console: { error: vi.fn() },
      Notice: class {}, uiText: (key: string) => key, closeOwnedV3ReaderHost: vi.fn() });
    const openHost = Function(
      ...Object.keys(loadingBindings),
      "buildV3ReaderPages", "nextV3ReaderToken", "resolveV3ReaderLayout", "V3ReaderSession",
      "g2Context", "window", "ResizeObserver", "uiText", "setV3ReaderStatus", "recordV3Diagnostic", "refreshV3ReaderHostLocale", "updateV3SelectionActions",
      "updateV3ReaderPageUI", "buildV3ReaderTocPanel", "closeV3ReaderPanel", "suppressV3ProgrammaticScroll",
      "refreshV3BookProjection", "applyV3LocatorResolution", "console", "Modal", "clearFoundIn", "clearV3SemanticReturn",
      "failV3ReaderOpening", "beginV3OpeningEvidence", "recordV3OpeningException", ...Object.keys(copyFunctions),
      `${loadingAst}\n${functionSource("openV3ReaderHost")}; return openV3ReaderHost;`,
    )(
      ...Object.values(loadingBindings),
      buildPages, nextToken, resolveLayout, FakeSession,
      (operationId: string) => ({ operationId, generation: 0, signal: new AbortController().signal }),
      { clearTimeout: vi.fn(), setTimeout: vi.fn(() => 1) }, class { observe = vi.fn(); disconnect = vi.fn(); }, (key: string) => key,
      (host: any, key: string) => { host._v3StatusKey = key; host._v3Status.setText(key); }, vi.fn(), vi.fn(), vi.fn(), updatePage, vi.fn(), vi.fn(),
      vi.fn(), vi.fn(async () => true), vi.fn(), { error: vi.fn(), debug: vi.fn() }, class {}, vi.fn(), vi.fn(),
      failOpening, openDiagnostics.beginV3OpeningEvidence, openDiagnostics.recordV3OpeningException, ...Object.values(copyFunctions),
    );

    await openHost(reader, "book-1");

    expect(reader._v3Token).toBe(1);
    expect(session.load).toHaveBeenCalledWith("book-1", expect.objectContaining({ operationId: "v3-open" }));
    expect(session.subscribeBook).toHaveBeenCalledOnce();
    expect(session.restoreReadingState).toHaveBeenCalledWith(expect.objectContaining({ operationId: "v3-state-restore" }), { layoutReady: true });
    await expect(reader._v3LayoutReady).resolves.toMatchObject({ bookId: "book-1", hostToken: 1, generation: 1 });
    expect(reader._v3BookTitle).toBe("Book");
    expect(reader._v3Status.hidden).toBe(true);
    expect(updatePage).toHaveBeenCalledExactlyOnceWith(reader, current, total);
    expect(reader.pager.jumpTo).not.toHaveBeenCalled();
  });

  it("serializes paginator builds so stale layout cannot overwrite a switched book", async () => {
    const firstBuild = deferred<[number, number]>();
    let activeBuilds = 0;
    let maximumActiveBuilds = 0;
    const pagerBuild = vi.fn()
      .mockImplementationOnce(async () => {
        activeBuilds += 1;
        maximumActiveBuilds = Math.max(maximumActiveBuilds, activeBuilds);
        try { return await firstBuild.promise; } finally { activeBuilds -= 1; }
      })
      .mockImplementation(async () => {
        activeBuilds += 1;
        maximumActiveBuilds = Math.max(maximumActiveBuilds, activeBuilds);
        try { return [0, 2] as [number, number]; } finally { activeBuilds -= 1; }
      });
    const reader: any = { _v3Token: 1, areaEl: { empty: vi.fn() }, pager: { build: pagerBuild }, plugin: { settings: {} } };
    const buildDiag = diagnosticHarness();
    const buildPages = Function("suppressV3ProgrammaticScroll", "hideFootnoteReturn", "renderV3SemanticReturn", "recordV3OpeningException",
      `${functionSource("buildV3ReaderPages")}; return buildV3ReaderPages;`)(
      (_reader: unknown, action: () => void) => action(), vi.fn(), vi.fn(), buildDiag.recordV3OpeningException,
    );
    const first = buildPages(reader, 1, []);
    await vi.waitFor(() => expect(pagerBuild).toHaveBeenCalledOnce());
    reader._v3Token = 2;
    const second = buildPages(reader, 2, []);
    await Promise.resolve();
    expect(pagerBuild).toHaveBeenCalledOnce();
    firstBuild.resolve([0, 1]);

    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toEqual([0, 2]);
    expect(maximumActiveBuilds).toBe(1);
    expect(reader.areaEl.empty).toHaveBeenCalledTimes(3);
  });

  it("refreshes V3 host labels through the locale subscription and unsubscribes", () => {
    const uiText = (key: string) => `translated:${key}`;
    const refresh = Function("uiText", `${functionSource("refreshV3ReaderHostLocale")}; return refreshV3ReaderHostLocale;`)(uiText);
    let onLocaleChange!: () => void;
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((_reader: unknown, listener: () => void) => {
      onLocaleChange = listener;
      return unsubscribe;
    });
    const bind = Function("subscribeUiLocale", "refreshV3ReaderHostLocale",
      `${functionSource("bindV3ReaderHostLocale")}; return bindV3ReaderHostLocale;`)(subscribe, refresh);
    const reader: any = {
      _v3Host: true,
      _v3LibraryButton: { setText: vi.fn(), setAttribute: vi.fn() },
      _v3PreviousButton: { setText: vi.fn(), setAttribute: vi.fn() },
      _v3NextButton: { setText: vi.fn(), setAttribute: vi.fn() },
      _v3Toc: { setAttribute: vi.fn() },
      _v3ReadOnlyMessage: { setText: vi.fn() },
      titleEl: { setText: vi.fn() },
      _v3BookTitle: "",
      _v3Status: { setText: vi.fn() },
      _v3StatusKey: "Opening book…",
      _v3StatusArgs: [],
    };

    bind(reader);
    onLocaleChange();

    expect(subscribe).toHaveBeenCalledOnce();
    expect(reader.titleEl.setText).toHaveBeenLastCalledWith("translated:GlossTrail");
    refresh({ ...reader, getDisplayText: () => "Custom reader" });
    expect(reader.titleEl.setText).toHaveBeenLastCalledWith("Custom reader");
    refresh({ ...reader, _v3BookTitle: "Existing title" });
    expect(reader.titleEl.setText).toHaveBeenLastCalledWith("Existing title");
    expect(reader._v3LibraryButton.setAttribute).not.toHaveBeenCalled();
    expect(reader._v3PreviousButton.setAttribute).not.toHaveBeenCalled();
    expect(reader._v3ReadOnlyMessage.setText).not.toHaveBeenCalled();
    expect(reader._v3Status.setText).toHaveBeenLastCalledWith("translated:Opening book…");
    reader._v3LocaleUnsubscribe();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("routes enabled desktop and mobile opens through stable bookId hosts", async () => {
    const body = member("ReadingLibraryPlugin", "openReaderForBook");
    let createdModal: any;
    class FakeModal { modalEl = document.createElement("div"); contentEl = document.createElement("div"); close = vi.fn(); constructor(_app: unknown) {} }
    class FakeReaderModal extends FakeModal {
      args: unknown[];
      plugin: any;
      _v3BookId: string;
      open = vi.fn();
      constructor(...args: unknown[]) {
        super(args[0]);
        this.args = args;
        this.plugin = args[1] as any;
        this._v3BookId = args[3] as string;
        createdModal = this;
      }
    }
    const platform = { isMobile: false };
    const isMobile = Function("Platform", `${functionSource("isMobileHost")}; return isMobileHost;`)(platform);
    const routeBindings = { ...realV3ReaderLoadingBindings, Modal: FakeModal, Notice: class { constructor(_message: string) {} },
      V3MobileReaderModal: FakeReaderModal, V3_VIEW_TYPE: "ob-ebook-reader", isMobileHost: isMobile, recordV3Diagnostic: vi.fn(),
      svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon, requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn(),
      uiText: (key: string) => key, v3BacklinkRequestOwnsHost: vi.fn(() => false),
      resolveV3ReaderLayout: vi.fn(), failV3ReaderOpening: vi.fn() };
    const routeModule = Function(...Object.keys(routeBindings),
      `${v3ReaderLoadingAstSources()}\n${functionSource("captureV3ReaderSource")}\nreturn { openReaderForBook: ({${body}}).openReaderForBook, disposeV3ReaderLoading };`)(...Object.values(routeBindings));
    const setViewState = vi.fn(async (_state: unknown) => {
      const session = { currentGeneration: 1, isCurrent: (generation: number) => generation === 1 };
      leaf.view = { plugin: desktop, _v3BookId: "book-1", _v3Closing: false, _v3Token: 1, _v3Session: session,
        _v3LayoutReady: Promise.resolve({ bookId: "book-1", session, hostToken: 1, generation: 1 }),
        getViewType: () => "ob-ebook-reader" };
    });
    const revealLeaf = vi.fn();
    const leaf: any = { setViewState, view: { getViewType: () => "ob-ebook-reader" } };
    const setActiveLeaf = vi.fn((selected: unknown) => { workspace.activeLeaf = selected; });
    const workspace: any = { containerEl: document.createElement("div"), getLeavesOfType: vi.fn(() => []),
      getLeaf: vi.fn(() => leaf), revealLeaf, setActiveLeaf };
    const desktop: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true }, _g2Readers: new Set(),
      app: { workspace }, openFile: vi.fn(), ensureBookRecord: vi.fn(), saveProgress: vi.fn() };
    const placeholder = leaf.view;
    routeModule.openReaderForBook.call(desktop, "book-1");
    expect(setActiveLeaf).toHaveBeenCalledExactlyOnceWith(leaf, { focus: true });
    expect(workspace.activeLeaf).toBe(leaf);
    const opened = await leaf._v3RouteReady;
    expect(opened).toBe(leaf.view);
    expect(opened).not.toBe(placeholder);
    const routedState = setViewState.mock.calls[0][0] as any;
    expect(routedState).toEqual({ type: "ob-ebook-reader",
      state: { bookId: "book-1", _v3OpeningRoute: expect.any(Number) }, active: false });
    expect(routedState.state._v3OpeningRoute).toBe(desktop._readerUiRoute);
    expect(setActiveLeaf).toHaveBeenCalledOnce();
    expect(revealLeaf).not.toHaveBeenCalled();
    expect(desktop.openFile).not.toHaveBeenCalled();
    expect(desktop.ensureBookRecord).not.toHaveBeenCalled();
    expect(desktop.saveProgress).not.toHaveBeenCalled();

    const mobile: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true }, _openReaderModal: null,
      _g2Readers: new Set(), app: { workspace: {} }, openFile: vi.fn(), ensureBookRecord: vi.fn(), saveProgress: vi.fn() };
    platform.isMobile = true;
    routeModule.openReaderForBook.call(mobile, "book-2");
    expect(createdModal.args).toEqual([mobile.app, mobile, null, "book-2"]);
    expect(createdModal.open).toHaveBeenCalledOnce();
    expect(createdModal._v3Loading.ui.element.parentElement).toBe(createdModal.modalEl);
    expect(mobile.openFile).not.toHaveBeenCalled();
    expect(mobile.ensureBookRecord).not.toHaveBeenCalled();
    expect(mobile.saveProgress).not.toHaveBeenCalled();
    routeModule.disposeV3ReaderLoading(desktop._v3ReaderLoading);
    routeModule.disposeV3ReaderLoading(mobile._v3ReaderLoading);
  });

  it("rejects flag-off route without touching either reader host", () => {
    const body = member("ReadingLibraryPlugin", "openReaderForBook");
    const showNotice = vi.fn();
    const open = Function("Notice", "uiText", `return ({${body}}).openReaderForBook`)(
      class { constructor(message: string) { showNotice(message); } },
      (key: string) => `translated:${key}`,
    );
    const plugin = { settings: { v3DataEnabled: false }, _v3RuntimeState: { enabled: true }, app: { isMobile: false, workspace: { getLeaf: vi.fn() } } };
    open.call(plugin, "book-1");
    expect(showNotice).toHaveBeenCalledExactlyOnceWith("translated:Reader unavailable");
    expect(plugin.app.workspace.getLeaf).not.toHaveBeenCalled();
  });
});

describe("G3 V3 Library presentation", () => {
  const uiText = (key: string, ...args: unknown[]) => key === "Books: {0}" ? `Books: ${args[0]}` : key;
  const g2Context = (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal });
  const quietConsole = { error: vi.fn(), warn: vi.fn(), log: vi.fn() };

  it("renders V3 list results with title-and-author search, title/author sorting, and bookId-only card routing", async () => {
    const books = [
      { bookId: "id-z", metadata: { title: "Shared", authors: ["Zed"] }, source: { path: "folder-secret.epub" } },
      { bookId: "id-a", metadata: { title: "Shared", authors: ["Ava"] }, source: { path: "elsewhere.epub" } },
      { bookId: "id-alpha", metadata: { title: "Alpha", authors: ["Smith"] }, source: { path: "another.epub" } },
    ];
    const listBooks = vi.fn(async (context: { operationId: string }) => ({
      ok: true as const, value: books, operationId: context.operationId,
    }));
    const grid = new FakeElement();
    const input = new FakeElement();
    const count = new FakeElement();
    const status = new FakeElement();
    const openReaderForBook = vi.fn();
    const searchSort = declaredFunction("searchSortG2LibraryBooks");
    const renderCard = methodFunction("LibraryView", "_renderG2LibraryCard");
    const renderBooks = methodFunction("LibraryView", "_renderG2LibraryBooks", {
      searchSortG2LibraryBooks: searchSort, libraryIdentityLabels,
      getIntlLocale: () => "en",
      uiText,
    });
    const refresh = methodFunction("LibraryView", "refreshG2Library", { g2Context, console: quietConsole });
    const controller = new AbortController();
    const library: any = {
      _g2Controller: controller,
      _g2Closed: false,
      _g2Service: { listBooks },
      _g2LibraryUi: { grid, input, count, status },
      _g2Books: [],
      _setG2LibraryStatus: vi.fn(),
      _renderG2LibraryBooks: renderBooks,
      _disposeG2LibraryCovers: methodFunction("LibraryView", "_disposeG2LibraryCovers"),
      _prepareG2LibraryCovers: methodFunction("LibraryView", "_prepareG2LibraryCovers"),
      _renderG2LibraryCard: renderCard,
      _scheduleG2CoverSizing: vi.fn(),
      plugin: { openReaderForBook },
    };

    await refresh.call(library);

    expect(listBooks).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operationId: "g2-list", signal: controller.signal,
    }));
    expect(grid.children.map((card) => card.getAttribute("data-obe-book-id"))).toEqual(["id-alpha", "id-a", "id-z"]);
    expect(count.text).toBe("Books: 3");
    await grid.children[0].emit("click");
    expect(openReaderForBook).toHaveBeenCalledExactlyOnceWith("id-alpha");

    input.value = "zed";
    renderBooks.call(library);
    expect(grid.children.map((card) => card.getAttribute("data-obe-book-id"))).toEqual(["id-z"]);
    expect(count.text).toBe("Books: 1");

    input.value = "folder-secret.epub";
    renderBooks.call(library);
    expect(grid.children.map((card) => card.getAttribute("data-obe-book-id"))).toEqual([null]);
    expect(grid.children[0].text).toBe("Nothing found");
    expect(openReaderForBook).toHaveBeenCalledOnce();
  });

  it("ignores a superseded V3 Library list response after a newer refresh", async () => {
    const older = deferred<any>();
    const newer = deferred<any>();
    const controller = new AbortController();
    const listBooks = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const refresh = methodFunction("LibraryView", "refreshG2Library", { g2Context, console: quietConsole });
    const render = vi.fn();
    const library: any = {
      _g2Controller: controller, _g2Closed: false, _g2Service: { listBooks },
      _g2Books: [], _setG2LibraryStatus: vi.fn(), _renderG2LibraryBooks: render,
      _showG2LibraryState: vi.fn(),
      _disposeG2LibraryCovers: methodFunction("LibraryView", "_disposeG2LibraryCovers"),
    };

    const oldRefresh = refresh.call(library);
    const newRefresh = refresh.call(library);
    newer.resolve({ ok: true, value: [{ bookId: "new-book", metadata: { title: "New", authors: [] } }] });
    await newRefresh;
    older.resolve({ ok: true, value: [{ bookId: "old-book", metadata: { title: "Old", authors: [] } }] });
    await oldRefresh;

    expect(library._g2Books.map((book: any) => book.bookId)).toEqual(["new-book"]);
    expect(render).toHaveBeenCalledOnce();
  });

  it("delegates Home/Library chrome and keeps ordinary V3 opening book-scoped, not path-based", () => {
    const mount = member("LibraryView", "_mountG2HomeLibraryUi");
    expect(mount).toContain("createHomeLibraryUi");
    expect(mount).toContain("onImport: () => this._pickG2LibraryFiles()");
    expect(mount).toContain("onOpenBook: (bookId, context) => this._openG2HomeBook(bookId, context)");
    const v3Library = [
      "openG2Library", "_buildG2LibraryPresentation", "_mountG2HomeLibraryUi", "_openG2HomeBook",
      "_setupG2LibraryDropZone", "refreshG2Library", "_renderG2LibraryBooks", "_renderG2LibraryCard", "_importG2LibraryFiles",
    ].map((name) => member("LibraryView", name)).join("\n");
    expect(v3Library).not.toMatch(/\b(getFiles|createBinary|openFile|TFile|progress|thumbCache|coverFits|saveAll|_saveLocalData|legacyBookFiles|loadThumb)\b/);
    expect(v3Library).not.toContain("obe-lib-chips");
    const openReaderForBook = vi.fn(), leaf = {}, focus = document.createElement("span"), session = { route: "library" };
    const library = { plugin: { openReaderForBook }, leaf, _g2ReturnFocus: focus };
    methodFunction("LibraryView", "_openG2HomeBook").call(library, "verified-book-id", { session });
    expect(openReaderForBook).toHaveBeenCalledExactlyOnceWith("verified-book-id", null, { leaf, view: library, focus });
    expect(library).toMatchObject({ _g2ReturningBook: "verified-book-id", _g2ReturnSession: session });
    const libOnOpen = member("LibraryView", "onOpen");
    expect(libOnOpen).toContain("this.openG2Library?.()");
    expect(libOnOpen).not.toContain("LibraryModal");
  });

  it.each([false, true])("retires obsolete workspace failure controls once Home is ready (hasBooks=%s)", async (hasBooks) => {
    const controller = new AbortController(), grid = new FakeElement(), create = vi.fn(async () => true);
    const input = new FakeElement(); input.tagName = "input";
    // This fixture owns only the view-to-component disposal contract. The real
    // form/retained callback behavior runs in initialization-ui and production P0.
    const mount = vi.fn((parent: FakeElement, current: () => boolean) => {
      const element = parent.createDiv("obe-initialization"), button = element.createEl("button", { cls: "obe-initialization-primary" });
      let live = true;
      button.addEventListener("click", () => { if (live && current()) return create(); });
      return { element, dispose: vi.fn(() => { live = false; }) };
    });
    const library: any = { _g2Closed: false, _g2Controller: controller,
      plugin: { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: false, reason: "workspace-uninitialized" },
        _createV3EmptyWorkspaceFromSettings: create, _mountV3InitializationUi: mount },
      _g2HomeUi: { element: new FakeElement(), update: vi.fn(), setFirstReadContent: vi.fn() }, _g2HomeSnapshot: { workspaceKey: "pending-workspace", status: "loading", books: [] },
      _g2LibraryUi: { grid }, _g2FileInput: input, _setG2LibraryStatus: vi.fn() };
    library._publishG2HomeLibrarySnapshot = methodFunction("LibraryView", "_publishG2HomeLibrarySnapshot");
    methodFunction("LibraryView", "_showG2LibraryState", { invokeV3UiAction: (action: () => Promise<unknown>) => action() })
      .call(library, "error", "Workspace is not initialized");
    const oldForm = mount.mock.results[0]!.value!, oldCreate = oldForm.element.children.find((child: FakeElement) => child.classes.has("obe-initialization-primary"));
    expect(oldCreate).toBeDefined(); expect(library._g2WorkspaceFailureOpening).toBeDefined();
    library.plugin._v3RuntimeState = { enabled: true };
    library._publishG2HomeLibrarySnapshot({ workspaceKey: "verified-workspace", status: "ready", books: hasBooks ? [{ bookId: "book-1" }] : [] });
    expect(grid.children).toHaveLength(0); expect((grid as any).hidden).toBe(true);
    expect(library._g2WorkspaceFailureOpening).toBeNull();
    expect(library._g2LibraryState.kind).toBe(hasBooks ? "books" : "empty");
    expect(library._g2Controller).toBe(controller); expect(library._g2FileInput).toBe(input);
    expect(library._g2HomeUi.setFirstReadContent).toHaveBeenLastCalledWith(null);
    expect(oldForm.dispose).toHaveBeenCalledOnce();
    await oldCreate!.click(); expect(create).not.toHaveBeenCalled();
  });

  it("sends the V3 picker and drop handlers through the EPUB-only import method", async () => {
    const importedFiles = vi.fn(async (_files: unknown[]) => undefined);
    const pick = methodFunction("LibraryView", "_pickG2LibraryFiles");
    const setupDrop = methodFunction("LibraryView", "_setupG2LibraryDropZone", {
      bindBookDrop,
      svgIcon: vi.fn(), renderSvgIcon: vi.fn(), uiText, Notice: class { constructor(_message: string) {} },
    });
    const refreshLocale = methodFunction("LibraryView", "refreshG2LibraryLocale", { uiText, getIntlLocale });
    const build = methodFunction("LibraryView", "_buildG2LibraryPresentation", {
      resolveLibraryTheme: () => ({ bg: "bg", text: "text", ui: "card", border: "border", accent: "accent", muted: "muted" }),
      uiText, svgIcon: vi.fn(), renderSvgIcon: vi.fn(), subscribeUiLocale: () => () => undefined,
    });
    const container = new FakeElement();
    const content = new FakeElement();
    const library: any = {
      containerEl: container, contentEl: content, modalEl: container, _g2Closed: false,
      plugin: { settings: { libCoverSize: 176 } },
      // This test owns the input/drop IO seam. The actual Home UI click/route
      // rendering is exercised by home-library-host; don't recreate its chrome here.
      _mountG2HomeLibraryUi: vi.fn(), _g2HomeUi: { refresh: vi.fn() },
      _setupG2LibraryDropZone: setupDrop,
      _applyG2LibraryCoverSize: methodFunction("LibraryView", "_applyG2LibraryCoverSize"),
      _pickG2LibraryFiles: pick,
      _importG2LibraryFiles: importedFiles,
      _renderG2LibraryBooks: vi.fn(),
      refreshG2LibraryLocale: refreshLocale,
    };

    build.call(library);
    expect(library._mountG2HomeLibraryUi).toHaveBeenCalledExactlyOnceWith("pending-workspace");
    expect(library._g2HomeUi.refresh).toHaveBeenCalledOnce();
    const fileInput = content.children.find((child) => child.tagName === "input");
    expect(fileInput?.getAttribute("accept")).toBe(".epub,application/epub+zip");
    const picked = { name: "picked.epub", arrayBuffer: vi.fn() };
    if (!fileInput) throw new Error("missing V3 Library file input");
    fileInput.files = [picked];
    await fileInput.emit("change");
    expect(importedFiles).toHaveBeenCalledExactlyOnceWith([picked]);
    library._pickG2LibraryFiles();
    expect(fileInput.clickCount).toBe(1);

    const dropHost = new FakeElement();
    const dropImport = vi.fn(async (_files: unknown[]) => undefined);
    const dropLibrary: any = { modalEl: dropHost, _g2LibraryUi: null, _g2Closed: false, _importG2LibraryFiles: dropImport };
    setupDrop.call(dropLibrary);
    const dropped = { name: "dropped.pdf", arrayBuffer: vi.fn() };
    const preventDefault = vi.fn();
    await dropHost.emit("drop", {
      dataTransfer: { types: ["Files"], items: [], files: [dropped], dropEffect: "" }, preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dropImport).toHaveBeenCalledExactlyOnceWith([dropped]);
    expect((dropLibrary as any)._importBooks).toBeUndefined();
  });

  it("rejects non-EPUBs before reading and imports EPUB bytes only through the G2 service", async () => {
    const controller = new AbortController();
    const invalidRead = vi.fn(async () => new ArrayBuffer(0));
    const bytes = new Uint8Array([7, 8, 9]);
    const importBook = vi.fn(async (_input: any, context: { operationId: string }) => ({
      ok: true as const,
      value: { kind: "imported" as const, bookId: "book-new", book: {} },
      operationId: context.operationId,
    }));
    const library: any = {
      _g2Controller: controller, _g2Closed: false,
      _g2Service: { importBook }, app: {},
      plugin: { openReaderForBook: vi.fn(), openFile: vi.fn(), saveProgress: vi.fn() },
      _setG2LibraryStatus: vi.fn(), refreshG2Library: vi.fn(),
      _g2CandidateScope: (_wsId: unknown, sig: AbortSignal) => ({
        host: {}, workspaceId: "ws", signal: sig, current: () => !sig.aborted && !library._g2Closed,
      }),
    };
    const importFiles = methodFunction("LibraryView", "_importG2LibraryFiles", {
      formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy,
      loadG2DuplicateChoices: vi.fn(), G2DuplicateModal: class {}, g2Context, console: quietConsole, uiText,
      isSupportedBookFilePath, isStableId,
      createG2LibraryImportChanges: (owner: any) => {
        const bookIds = new Set<string>();
        return {
          record(bookId: string) { bookIds.add(bookId); },
          get changed() { return bookIds.size > 0; },
          publish() { return bookIds.size > 0 ? owner.refreshG2Library() : Promise.resolve(); },
        };
      },
    });

    await importFiles.call(library, [
      { name: "book.pdf", arrayBuffer: invalidRead },
      { name: "story.EPUB ", arrayBuffer: async () => bytes.buffer },
    ]);

    expect(invalidRead).not.toHaveBeenCalled();
    expect(library._setG2LibraryStatus).toHaveBeenCalledWith("Only EPUB files can be imported: book.pdf");
    expect(importBook).toHaveBeenCalledOnce();
    expect(importBook.mock.calls[0][0]).toMatchObject({ fileName: "story.EPUB ", bytes });
    expect((importBook.mock.calls[0][1] as any).signal).toBe(controller.signal);
    expect(library.refreshG2Library).toHaveBeenCalledOnce();
    expect(library.plugin.openFile).not.toHaveBeenCalled();
    expect(library.plugin.saveProgress).not.toHaveBeenCalled();
  });

  it("uses duplicate choices for stable-ID open and separate-copy retry", async () => {
    const controller = new AbortController();
    const contextCalls: Array<{ operationId: string; signal: AbortSignal }> = [];
    const operationContext = (operationId: string, signal: AbortSignal) => {
      const context = { operationId, generation: 0, signal };
      contextCalls.push(context);
      return context;
    };
    const duplicate = (context: { operationId: string }) => ({
      ok: true as const, value: { kind: "duplicate-source" as const, existingBookIds: ["book-existing"] }, operationId: context.operationId,
    });
    const imported = (context: { operationId: string }) => ({
      ok: true as const, value: { kind: "imported" as const, bookId: "book-copy", book: {} }, operationId: context.operationId,
    });
    const selected: Array<{ kind: string; bookId?: string }> = [
      { kind: "open", bookId: "book-existing" }, { kind: "copy" },
    ];
    let modalIndex = 0;
    class FakeDuplicateModal {
      constructor(_app: unknown, _choices: unknown, private onChoose: (choice: unknown) => void) {}
      open() { this.onChoose(selected[modalIndex++]); }
    }
    const loadChoices = vi.fn(async (ids: readonly string[], _service: unknown, context: { operationId: string }) => ({
      ok: true as const, value: [{ bookId: ids[0], label: "Existing book" }], operationId: context.operationId,
    }));
    let importCalls = 0;
    const importBook = vi.fn(async (_input: any, context: { operationId: string }) => {
      importCalls++;
      return importCalls <= 2 ? duplicate(context) : imported(context);
    });
    const openReaderForBook = vi.fn();
    const library: any = {
      _g2Controller: controller, _g2Closed: false,
      _g2Service: { importBook }, app: {}, plugin: { openReaderForBook },
      _setG2LibraryStatus: vi.fn(), refreshG2Library: vi.fn(),
      _g2CandidateScope: (_wsId: unknown, sig: AbortSignal) => ({
        host: {}, workspaceId: "ws", signal: sig, current: () => !sig.aborted && !library._g2Closed,
      }),
    };
    const importFiles = methodFunction("LibraryView", "_importG2LibraryFiles", {
      formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy,
      loadG2DuplicateChoices: loadChoices, G2DuplicateModal: FakeDuplicateModal,
      g2Context: operationContext, console: quietConsole, uiText,
      isSupportedBookFilePath, isStableId,
      createG2LibraryImportChanges: (owner: any) => {
        const bookIds = new Set<string>();
        return {
          record(bookId: string) { bookIds.add(bookId); },
          get changed() { return bookIds.size > 0; },
          publish() { return bookIds.size > 0 ? owner.refreshG2Library() : Promise.resolve(); },
        };
      },
    });
    const file = { name: "same.epub", arrayBuffer: async () => new Uint8Array([5, 6]).buffer };

    await importFiles.call(library, [file, file]);

    expect(loadChoices).toHaveBeenCalledTimes(2);
    expect(loadChoices).toHaveBeenCalledWith(["book-existing"], library._g2Service, expect.objectContaining({
      operationId: "g2-duplicate-choices", signal: controller.signal,
    }));
    expect(openReaderForBook).toHaveBeenCalledExactlyOnceWith("book-existing");
    expect(importBook).toHaveBeenCalledTimes(3);
    expect(importBook.mock.calls[2][0]).toMatchObject({ fileName: "same.epub", duplicateDecision: "separate-copy" });
    expect((importBook.mock.calls[2][1] as any).signal).toBe(controller.signal);
    expect(library.refreshG2Library).toHaveBeenCalledOnce();
    expect(contextCalls.map((context) => context.operationId)).toEqual([
      "g2-import", "g2-duplicate-choices", "g2-import", "g2-duplicate-choices", "g2-import-copy",
    ]);
  });

  it.each([false, true])("continues only an explicitly selected interrupted import; closed=%s", async (close) => {
    const controller = new AbortController();
    const preview = { attemptId: "12345678-1234-4234-8234-123456789abc", token: "a".repeat(64), bookId: "book-existing", title: "Retained book", status: "pending" };
    const importBook = vi.fn().mockResolvedValueOnce({ ok: true, operationId: "first", value: { kind: "interrupted-import", imports: [preview] } })
      .mockResolvedValueOnce({ ok: true, operationId: "second", value: { kind: "imported", bookId: preview.bookId, book: {} } });
    const library: any = { _g2Controller: controller, _g2Closed: false, _g2Service: { importBook }, app: {},
      plugin: { openReaderForBook: vi.fn() }, _setG2LibraryStatus: vi.fn(), refreshG2Library: vi.fn(),
      _g2CandidateScope: (_wsId: unknown, sig: AbortSignal) => ({
        host: {}, workspaceId: "ws", signal: sig, current: () => !sig.aborted && !library._g2Closed,
      }),
    };
    let mode: unknown;
    class ImportChoiceModal {
      constructor(_app: unknown, readonly choices: any[], readonly choose: (choice: unknown) => void, interrupted: boolean) { mode = interrupted; }
      close() {}
      open() {
        expect(this.choices[0]).toMatchObject({ attemptId: preview.attemptId, token: preview.token, blocked: false });
        if (close) { controller.abort(); library._g2Closed = true; }
        this.choose({ kind: "resume", attemptId: preview.attemptId, token: preview.token });
      }
    }
    const loadChoices = vi.fn();
    const importFiles = methodFunction("LibraryView", "_importG2LibraryFiles", {
      formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy, resumeG2LibraryImport,
      loadG2DuplicateChoices: loadChoices, G2DuplicateModal: ImportChoiceModal, g2Context, console: quietConsole, uiText,
      isSupportedBookFilePath, isStableId,
      createG2LibraryImportChanges: (owner: any) => {
        const bookIds = new Set<string>();
        return {
          record(bookId: string) { bookIds.add(bookId); },
          get changed() { return bookIds.size > 0; },
          publish() { return bookIds.size > 0 ? owner.refreshG2Library() : Promise.resolve(); },
        };
      },
    });
    await importFiles.call(library, [{ name: "same.epub", arrayBuffer: async () => new Uint8Array([1, 2]).buffer }]);
    expect(mode).toBe(true);
    expect(loadChoices).not.toHaveBeenCalled();
    expect(importBook).toHaveBeenCalledTimes(close ? 1 : 2);
    if (!close) {
      expect(importBook.mock.calls[1][0]).toMatchObject({ resumeImport: { attemptId: preview.attemptId, token: preview.token } });
      expect(importBook.mock.calls[1][0]).not.toHaveProperty("duplicateDecision");
    }
    expect(library.plugin.openReaderForBook).not.toHaveBeenCalled();
  });

  function retainedInspectionPlugin() {
    return { settings: { v3DataEnabled: true }, _v3WorkspaceId: "workspace-a", _v3RuntimeState: { enabled: true } };
  }

  it.each(["imports", "json"])("shows retained %s after reopening without automatically adopting files", async (kind) => {
    function element(tag = "div"): any {
      const node: any = document.createElement(tag);
      node.empty = () => node.replaceChildren(); node.setText = (text: string) => { node.textContent = text; };
      node.addClass = (name: string) => node.classList.add(name); node.removeClass = (name: string) => node.classList.remove(name);
      node.createDiv = () => { const child = element(); node.append(child); return child; };
      node.createEl = (name: string, options: { text: string }) => { const child = element(name); child.textContent = options.text; node.append(child); return child; };
      return node;
    }
    const controller = new AbortController(); const node = element(); node.addClass("obe-hidden");
    const importBook = vi.fn(); const chooseFile = vi.fn();
    const library: any = { plugin: retainedInspectionPlugin(), _g2Controller: controller, _g2Closed: false, _g2ListGeneration: 4, _g2LibraryUi: { imports: node },
      _g2Service: { ...(kind === "imports"
        ? { queryImports: vi.fn(async () => ({ ok: true, value: { imports: [{ attemptId: "pending" }], issues: [{ path: "retained", reason: "invalid" }] } })) }
        : { queryJsonReplacements: vi.fn(async () => ({ ok: true, value: { replacements: [{ kind: "books", bookId: "retained-book", backupPath: "retained.json.old" }] } })) }), importBook },
      _g2FileInput: { click: chooseFile } };
    const refresh = methodFunction("LibraryView", "_refreshV3LibraryImports", {
      g2Context, uiText: (key: string, ...args: unknown[]) => key.replace("{0}", String(args[0])),
    });
    await refresh.call(library, 4);
    expect(node.classList.contains("obe-hidden")).toBe(false);
    expect(importBook).not.toHaveBeenCalled();
    if (kind === "imports") {
      expect(node.textContent).toContain("Interrupted imports: 1");
      expect(node.textContent).toContain("Unrecognized import records retained: 1");
      node.querySelector("button").click(); expect(chooseFile).toHaveBeenCalledTimes(1);
      controller.abort(); node.querySelector("button").click(); expect(chooseFile).toHaveBeenCalledTimes(1);
    } else {
      expect(node.textContent).toContain("Interrupted JSON replacements: 1");
      expect(node.textContent).toContain("retained.json.old");
      expect(node.querySelector("button")).toBeNull();
      expect(chooseFile).not.toHaveBeenCalled();
    }
  });

  it.each([
    "Book activity changed during JSON interruption inspection",
    "workspace changed during JSON interruption inspection",
    "ambiguous JSON staging identity across artifact layouts",
  ])("keeps the exact retained-JSON conflict reason visible: %s", async message => {
    const node = document.createElement("div") as any;
    node.empty = () => node.replaceChildren();
    node.addClass = (name: string) => node.classList.add(name);
    node.removeClass = (name: string) => node.classList.remove(name);
    node.createDiv = () => {
      const child = document.createElement("div") as any;
      child.setText = (text: string) => { child.textContent = text; };
      node.append(child); return child;
    };
    const inspect = vi.fn(async () => ({ ok: false, error: { code: "conflict", message } }));
    const importBook = vi.fn();
    const library: any = { plugin: retainedInspectionPlugin(), _g2Controller: new AbortController(), _g2Closed: false, _g2ListGeneration: 4,
      _g2LibraryUi: { imports: node }, _g2Service: { queryJsonReplacements: inspect, importBook } };
    const refresh = methodFunction("LibraryView", "_refreshV3LibraryImports", {
      g2Context, uiText: (key: string, ...args: unknown[]) => key.replace("{0}", String(args[0])),
    });
    await refresh.call(library, 4);
    expect(node.textContent).toContain("Could not inspect retained JSON replacements: conflict");
    expect(node.textContent).toContain(message);
    expect(inspect).toHaveBeenCalledOnce(); expect(importBook).not.toHaveBeenCalled();
    expect(node.querySelector("button")).toBeNull();
  });

  it.each(["newer-inspection", "service", "controller", "workspace", "runtime", "owner", "disabled", "disposed"])(
    "does not publish a stale retained-JSON error after %s changes", async changed => {
      const node = document.createElement("div") as any;
      node.empty = vi.fn(() => node.replaceChildren());
      node.addClass = vi.fn(); node.removeClass = vi.fn();
      node.createDiv = () => {
        const child = document.createElement("div") as any;
        child.setText = (text: string) => { child.textContent = text; };
        node.append(child); return child;
      };
      const pending = deferred<any>();
      const inspect = vi.fn(() => pending.promise);
      const plugin: any = { settings: { v3DataEnabled: true }, _v3WorkspaceId: "workspace-a", _v3RuntimeState: { enabled: true },
        app: { plugins: { plugins: {} } } };
      plugin.app.plugins.plugins["glosstrail"] = plugin;
      const library: any = { plugin, _g2Controller: new AbortController(), _g2Closed: false, _g2ListGeneration: 4,
        _g2LibraryUi: { imports: node }, _g2Service: { queryJsonReplacements: inspect } };
      const refresh = methodFunction("LibraryView", "_refreshV3LibraryImports", { g2Context, uiText });
      const refreshing = refresh.call(library, 4);
      if (changed === "newer-inspection") {
        inspect.mockImplementationOnce(async () => ({ ok: true, value: { replacements: [] } }));
        await refresh.call(library, 4); node.empty.mockClear();
      } else if (changed === "service") library._g2Service = {};
      else if (changed === "controller") library._g2Controller = new AbortController();
      else if (changed === "workspace") plugin._v3WorkspaceId = "workspace-b";
      else if (changed === "runtime") plugin._v3RuntimeState = { enabled: true };
      else if (changed === "owner") plugin.app.plugins.plugins["glosstrail"] = {};
      else if (changed === "disabled") plugin.settings.v3DataEnabled = false;
      else plugin._dataDisposed = true;
      pending.resolve({ ok: false, error: { code: "conflict", message: "Book activity changed during JSON interruption inspection" } });
      await refreshing;
      expect(node.empty).not.toHaveBeenCalled();
      expect(node.textContent).toBe("");
      expect(inspect).toHaveBeenCalledTimes(changed === "newer-inspection" ? 2 : 1);
    });

  it.each(["imports", "json"])("does not publish late %s inspection after Library close", async (kind) => {
    const controller = new AbortController();
    const node = document.createElement("div");
    const pending = deferred<any>();
    const importBook = vi.fn();
    const library: any = { plugin: retainedInspectionPlugin(), _g2Controller: controller, _g2Closed: false, _g2ListGeneration: 4,
      _g2LibraryUi: { imports: node }, _g2Service: { [kind === "imports" ? "queryImports" : "queryJsonReplacements"]: vi.fn(() => pending.promise), importBook },
      _g2FileInput: { click: vi.fn() } };
    const refresh = methodFunction("LibraryView", "_refreshV3LibraryImports", { g2Context, uiText });
    const refreshing = refresh.call(library, 4);
    controller.abort(); library._g2Closed = true;
    pending.resolve({ ok: true, value: { imports: [{ attemptId: "retained" }], issues: [], replacements: [{ bookId: "retained" }] } });
    await refreshing;
    expect(node.textContent).toBe("");
    expect(importBook).not.toHaveBeenCalled();
    expect(member("LibraryView", "refreshG2Library")).toContain("_refreshV3LibraryImports");
  });

  it("stops V3 Library file imports when close aborts pending byte reads", async () => {
    const controller = new AbortController();
    const pending = deferred<ArrayBuffer>();
    const importBook = vi.fn();
    const library: any = {
      _g2Controller: controller, _g2Closed: false,
      _g2Service: { importBook }, app: {}, plugin: { openReaderForBook: vi.fn() },
      _setG2LibraryStatus: vi.fn(), refreshG2Library: vi.fn(),
      _g2CandidateScope: (_wsId: unknown, sig: AbortSignal) => ({
        host: {}, workspaceId: "ws", signal: sig, current: () => !sig.aborted && !library._g2Closed,
      }),
    };
    const importFiles = methodFunction("LibraryView", "_importG2LibraryFiles", {
      formatG2LibraryImportFailure, importG2LibraryFile, retryG2LibrarySeparateCopy,
      loadG2DuplicateChoices: vi.fn(), G2DuplicateModal: class {}, g2Context, console: quietConsole, uiText,
      isSupportedBookFilePath, isStableId,
      createG2LibraryImportChanges: (owner: any) => {
        const bookIds = new Set<string>();
        return {
          record(bookId: string) { bookIds.add(bookId); },
          get changed() { return bookIds.size > 0; },
          publish() { return bookIds.size > 0 ? owner.refreshG2Library() : Promise.resolve(); },
        };
      },
    });
    const importing = importFiles.call(library, [{ name: "slow.epub", arrayBuffer: () => pending.promise }]);
    controller.abort();
    library._g2Closed = true;
    pending.resolve(new ArrayBuffer(4));

    await expect(importing).resolves.toBeUndefined();
    expect(importBook).not.toHaveBeenCalled();
    expect(library.refreshG2Library).not.toHaveBeenCalled();
    expect(library._setG2LibraryStatus).not.toHaveBeenCalled();
  });
});
