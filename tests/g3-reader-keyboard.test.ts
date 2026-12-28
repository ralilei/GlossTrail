import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { isStableId } from "../src/data/contracts";
import { combinedRuntimeSource as source, findRuntimeClass, findRuntimeClassMethod } from "./helpers/runtime-sources";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { createMobileReaderSystemBarsOwner } from "../src/mobile-reader-system-bars";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string): string {
  const node = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw new Error(`missing actual function ${name}`);
  return node.getText(file);
}
function member(className: string, name: string): ts.ClassElement {
  if (name === "constructor") {
    const cls = findRuntimeClass(file, className);
    const ctor = cls.members.find((item) => ts.isConstructorDeclaration(item));
    if (ctor) return ctor;
  }
  const method = findRuntimeClassMethod(file, className, name);
  if (method) return method;
  throw new Error(`missing actual method ${className}.${name}`);
}
function load(names: string[], dependencies: Record<string, unknown> = {}): any {
  return Function(...Object.keys(dependencies), `${names.map(declaration).join("\n")}; return ${names[names.length - 1]};`)(...Object.values(dependencies));
}
class KeyboardModalHost {}
class KeyboardSourceFile {
  extension = "epub";
  constructor(public path: string) {}
}
const install = load(["readerHost", "docOf", "winOf", "installV3ReaderKeyboard"]);
const contentReady = load(["isV3ReaderMode", "readerContentReady"], { V3_VIEW_TYPE: "reader-v3" });
const hostCurrent = load(["v3HostIsCurrent"]);
const trackLoadingLayout = load(["v3ReaderLoadingIsCurrent", "trackV3ReaderLoadingLayout"]);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function fixture(modal = false, cold = false) {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 800, scale: 1, offsetLeft: 0, offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerWidth", 390); vi.stubGlobal("innerHeight", 800);
  const root = document.createElement("div"), area = document.createElement("div"), clip = document.createElement("div");
  const flow = document.createElement("div"), input = document.createElement("input");
  document.body.append(root); root.append(area, input); area.append(clip); clip.append(flow);
  const geometry = { width: 390, height: 800, left: 0, top: 0 };
  const bounds = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} });
  // jsdom has no layout engine. This disposable box model consumes the exact
  // CSS contract; renderer/Native acceptance must separately verify real pixels.
  const size = (element: HTMLElement, key: "width" | "height") => {
    const frozen = element.classList.contains("obe-v3-keyboard-frozen") || element.classList.contains("obe-v3-keyboard-clip");
    return frozen ? Number.parseFloat(element.style.getPropertyValue(`--obe-v3-keyboard-${key}`))
      : key === "width" ? geometry.width : geometry.height - 104;
  };
  root.getBoundingClientRect = () => bounds(geometry.left, geometry.top, geometry.width, geometry.height);
  for (const element of [area, clip]) {
    element.getBoundingClientRect = () => bounds(geometry.left, geometry.top + 52, size(element, "width"), size(element, "height"));
    Object.defineProperty(element, "clientWidth", { configurable: true, get: () => size(element, "width") });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => size(element, "height") });
  }
  Object.defineProperty(root, "offsetParent", { configurable: true, get: () => document.body });
  const session = { currentGeneration: 3, currentBookId: "book", isCurrent: (generation: number) => generation === 3 };
  const reader: any = { contentEl: root, containerEl: root, areaEl: area, plugin: {}, _v3Token: cold ? undefined : 1,
    _v3Session: cold ? null : session, _v3BookId: "book", _v3Sections: cold ? null : [], _v3IntentToken: 2,
    pager: { clip: cold ? null : clip, flow: cold ? null : flow, builtWidth: 390, builtHeight: 696, scrollMode: true, spread: 0, total: 8 },
    _v3KeyboardResize: vi.fn(), _settleResizeRelayoutRequest: vi.fn() };
  if (modal) reader.plugin._openReaderModal = reader;
  else reader.leaf = { view: reader };
  const rootObservers: Array<{ callback: () => void; target?: Element; disconnected?: boolean }> = [];
  class RootObserver {
    record: { callback: () => void; target?: Element; disconnected?: boolean };
    constructor(callback: () => void) { this.record = { callback }; rootObservers.push(this.record); }
    observe(target: Element) { this.record.target = target; }
    disconnect() { this.record.disconnected = true; }
  }
  vi.stubGlobal("ResizeObserver", RootObserver);
  const keyboard = cold ? null : install(reader);
  const hostResize = () => {
    const active = rootObservers.filter(observer => observer.target === root && !observer.disconnected);
    if (!active.length) throw new Error("missing live host root ResizeObserver");
    for (const observer of active) observer.callback();
  };
  cleanups.push(() => reader._v3Keyboard?.dispose());
  const focus = () => { reader._v3Keyboard?.prepare(); input.focus(); };
  const native = (name: string, payload: Record<string, unknown> = {}) =>
    window.dispatchEvent(Object.assign(new Event(name), payload));
  const resize = (height: number) => { viewport.height = height; viewport.dispatchEvent(new Event("resize")); };
  return { root, area, clip, flow, input, geometry, viewport, reader, keyboard, focus, native, resize, hostResize };
}

function spreadCallback(className: string, dependencies: Record<string, unknown>) {
  if (!member(className, "constructor").getText(file).includes("attachSpreadChangeSave(")) {
    throw new Error(`missing ${className} attachSpreadChangeSave wiring`);
  }
  const helper = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === "attachSpreadChangeSave");
  if (!helper) throw new Error("missing attachSpreadChangeSave");
  const compiled = ts.transpileModule(helper.getText(file), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return Function(...Object.keys(dependencies), `return function () {
    const pager = this.pager;
    function Paginator() { return pager; }
    ${compiled}
    return attachSpreadChangeSave(this).onSpreadChange;
  };`)(...Object.values(dependencies));
}

function attachLeafObserver(f: ReturnType<typeof fixture>) {
  let notify: (() => void) | undefined;
  class Observer {
    constructor(callback: () => void) { notify = callback; }
    observe = vi.fn(); disconnect = vi.fn();
  }
  const method = member("ReaderView", "onOpen").getText(file);
  const dependencies = { isV3ReaderMode: load(["isV3ReaderMode"], { V3_VIEW_TYPE: "reader-v3" }), readerContentReady: contentReady,
    v3HostIsCurrent: hostCurrent, trackV3ReaderLoadingLayout: trackLoadingLayout,
    legacyDataEnabled: () => false, ResizeObserver: Observer, window,
    subscribeUiLocale: vi.fn(), uiText: (key: string) => key, setV3ReaderStatus: vi.fn() };
  const Host = Function(...Object.keys(dependencies), `return class { ${method} };`)(...Object.values(dependencies));
  const busy = vi.fn();
  Object.assign(f.reader, { buildDOM: vi.fn(), _uiBindings: { bindAttribute: vi.fn() }, _localeUnsubscribe: () => {},
    app: { isMobile: true, workspace: { on: vi.fn() } }, registerEvent: vi.fn(), _laidOutWidth: 0,
    repaginate: vi.fn(() => { f.reader.pager.builtHeight = f.area.clientHeight; f.reader.pager.builtWidth = f.area.clientWidth; }),
    _setRelayout: busy, _settleResizeRelayoutRequest: function(request: any) {
      const actual = member("ReaderView", "_settleResizeRelayoutRequest").getText(file);
      const Settle = Function(`return class { ${actual} };`)();
      return Settle.prototype._settleResizeRelayoutRequest.call(this, request);
    } });
  const opening = Host.prototype.onOpen.call(f.reader);
  return { notify: () => { if (!notify) throw new Error("observer not installed"); notify(); }, busy, opening };
}

function attachModalObserver(f: ReturnType<typeof fixture>, isAndroidApp = true) {
  let notify: (() => void) | undefined;
  class Observer {
    constructor(callback: () => void) { notify = callback; }
    observe = vi.fn(); disconnect = vi.fn();
  }
  const opening = file.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "openV3ReaderHost");
  if (!opening) throw new Error("missing actual openV3ReaderHost");
  let block: ts.Statement | undefined;
  const walk = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(file) === "reader._v3Mobile"
      && node.thenStatement.getText(file).includes('failureSite = "mobile-resize-setup"')) block = node.thenStatement;
    ts.forEachChild(node, walk);
  };
  walk(opening);
  if (!block) throw new Error("missing actual modal resize block");
  f.reader._v3Mobile = true;
  f.reader._repaginate = vi.fn(() => { f.reader.pager.builtWidth = f.area.clientWidth; f.reader.pager.builtHeight = f.area.clientHeight; });
  const session = f.reader._v3Session;
  const dependencies = { reader: f.reader, session, ResizeObserver: Observer, window, Platform: { isAndroidApp }, readerContentReady: contentReady,
    trackV3ReaderLoadingLayout: trackLoadingLayout, invokeV3UiAction: (action: () => unknown) => action(),
    isCurrentOpening: (expected: unknown) => expected === session && hostCurrent(f.reader, 1, session, 3)
      && f.reader.plugin._openReaderModal === f.reader };
  Function(...Object.keys(dependencies), `let failureSite; ${block.getText(file)}`)(...Object.values(dependencies));
  return { notify: () => { if (!notify) throw new Error("modal observer not installed"); notify(); } };
}

function openingKeyboardLifecycle(dependencies: Record<string, unknown>) {
  const opening = file.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "openV3ReaderHost");
  if (!opening?.body) throw new Error("missing actual formal open body");
  const statements: ts.Statement[] = [];
  let readyStatements: readonly ts.Statement[] | undefined;
  const walk = (node: ts.Node) => {
    if (ts.isStatement(node)) statements.push(node);
    if (ts.isBlock(node) && node.statements.some(statement => statement.getText(file).startsWith("const initialLayout ="))) {
      readyStatements = node.statements;
    }
    ts.forEachChild(node, walk);
  };
  walk(opening.body);
  const pick = (prefix: string) => {
    const statement = statements.find(item => item.getText(file).startsWith(prefix));
    if (!statement) throw new Error(`missing actual opening statement ${prefix}`);
    return statement.getText(file);
  };
  if (!readyStatements) throw new Error("missing actual first-build block");
  const first = readyStatements.findIndex(statement => statement.getText(file).startsWith("const initialLayout ="));
  const end = readyStatements.findIndex(statement => statement.getText(file) === 'failureSite = "page-ui-toc";');
  if (first < 0 || end < first) throw new Error("missing actual first-layout readiness boundary");
  // Execute the actual token/session/load/first-build statements, including the
  // actual ownership guard and keyboard installation before layout is exposed.
  // Publication parsing and unrelated data subscriptions belong to formal P0.
  const lifecycle = [pick("const fileRequest = reader._v3FileRequest;"), pick("const scopedHost ="), pick("const fileIsCurrent ="), pick("const switchIsCurrent ="),
    pick("let verifiedRuntime;"), pick("const workspaceIsCurrent ="),
    pick("const token = nextV3ReaderToken(reader)"), pick("const isCurrentTarget ="), pick("const isCurrentOpening ="),
    pick("const runtimePlugin = reader.plugin;"), pick("const runtimeState = runtimePlugin._v3RuntimeState;"),
    pick("const runtime = runtimeState?.application;"), pick("const runtimeService = runtime?.readerDataService;"),
    pick("if (expectedWorkspaceId !== undefined) verifiedRuntime ="), pick("const initialIsCurrent ="),
    pick("reader._v3Session = session;"), pick('const context = g2Context("v3-open");'), pick("const opening = loading.requestId"), pick("opened = await opening;"),
    pick("const sections = opened.value.publication.content?.()"), pick("reader._v3Sections = sections;"),
    ...readyStatements.slice(first, end).map(statement => statement.getText(file))].join("\n");
  const bindings = { Modal: KeyboardModalHost, TFile: KeyboardSourceFile, isStableId, ...dependencies };
  return Function(...Object.keys(bindings), `${declaration("v3SourceFileRequestIsCurrent")}
    ${declaration("verifiedV3ReaderWorkspaceId")}
    return async function(reader, session, bookId, expectedWorkspaceId) {
      const switchRequest = reader._v3SwitchRequest, loading = {}; let opened; ${lifecycle}
    };`)(...Object.values(bindings));
}

describe("V3 host-local keyboard presentation (actual main AST)", () => {
  it.each([false, true])("rebinds the null-session original UI after actual cold-load and reused-UI switch lifecycle (modal=%s)", async modal => {
    const f = fixture(modal, true);
    f.reader.plugin.settings = { v3DataEnabled: true };
    if (modal) Object.setPrototypeOf(f.reader, KeyboardModalHost.prototype);
    f.reader.hlPopup = document.createElement("div"); f.root.append(f.reader.hlPopup);
    const menuButton = document.createElement("button"); f.root.append(menuButton);
    let options: any;
    const ui = { menuButton };
    const installUi = load(["isMobileHost", "installV3ReaderUi"], {
      createMobileReaderSystemBarsOwner,
      isV3ReaderMode: load(["isV3ReaderMode"], { V3_VIEW_TYPE: "reader-v3" }),
      installV3ReaderKeyboard: install, readerContentReady: contentReady,
      uiText: (key: string) => key, v3ReaderIcon: load(["v3ReaderIcon"], { setIcon: setSdkIcon }),
      createReaderUi: (input: any) => { options = input; return ui; },
    });
    installUi(f.reader);
    const beforeLoad = f.reader._v3Keyboard;
    expect(beforeLoad).toBeTruthy(); expect(f.reader._v3Session).toBeNull(); expect(f.reader.pager.clip).toBeNull();
    expect(beforeLoad.blocksResize()).toBe(false);
    const nextToken = load(["cancelV3ProjectionRefresh", "nextV3ReaderToken"], { clearV3SemanticReturn: vi.fn(), closeV3HighlightPopup: vi.fn(), window });
    const build = vi.fn(async (reader: any, token: number) => {
      expect(hostCurrent(reader, token, reader._v3Session, reader._v3Session.currentGeneration)).toBe(true);
      const clip = document.createElement("div"); const flow = document.createElement("div"); clip.append(flow);
      clip.getBoundingClientRect = f.clip.getBoundingClientRect;
      reader.areaEl.replaceChildren(clip); reader.pager.clip = clip; reader.pager.flow = flow;
      return [0, 8];
    });
    const open = openingKeyboardLifecycle({ nextV3ReaderToken: nextToken, installV3ReaderKeyboard: install,
      buildV3ReaderPages: build, settleLayout: vi.fn(), g2Context: (operation: string) => ({ operation }) });
    const sessionFor = (bookId: string, startGeneration: number) => ({
      currentBookId: null as string | null, currentGeneration: startGeneration,
      isCurrent(generation: number) { return generation === this.currentGeneration; },
      async load(id: string) {
        expect(id).toBe(bookId); this.currentGeneration++; await Promise.resolve(); this.currentBookId = id;
        return { ok: true, value: { generation: this.currentGeneration, publication: { content: () => [] } } };
      },
    });
    f.reader._v3SwitchRequest = 1;
    const first = sessionFor("book", 0); await open(f.reader, first, "book");
    const firstKeyboard = f.reader._v3Keyboard;
    expect(firstKeyboard).toBeTruthy(); expect(firstKeyboard).not.toBe(beforeLoad);
    expect(f.reader._readerUi).toBe(ui); expect(first.currentGeneration).toBe(1);
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    expect(firstKeyboard.blocksResize()).toBe(true); expect(options.isProgrammaticScroll()).toBe(true);
    expect(f.reader.pager.clip.style.getPropertyValue("--obe-v3-keyboard-height")).toBe("696px");
    f.reader._v3SwitchRequest++; f.reader._v3BookId = "next-book";
    const second = sessionFor("next-book", 10); await open(f.reader, second, "next-book");
    const switchedKeyboard = f.reader._v3Keyboard;
    expect(switchedKeyboard).toBeTruthy(); expect(switchedKeyboard).not.toBe(firstKeyboard);
    expect(f.reader._readerUi).toBe(ui); expect(options.isProgrammaticScroll()).toBe(false);
    expect(second.currentGeneration).toBe(11); expect(build).toHaveBeenCalledTimes(2);
    f.focus(); f.native("keyboardDidShow", { detail: { keyboardHeight: 300 } });
    expect(switchedKeyboard.blocksResize()).toBe(true); expect(options.isProgrammaticScroll()).toBe(true);
    expect(firstKeyboard.blocksResize()).toBe(false);
    expect(f.reader._v3Keyboard).toBe(switchedKeyboard);
    expect(f.reader.pager.clip.classList.contains("obe-v3-keyboard-clip")).toBe(true);
  });

  it.each(["current", "replaced-file", "runtime", "workspace-object"])("uses the actual nonempty file-route fence before binding the opening keyboard (%s)", async change => {
    const f = fixture(false, true), reader = f.reader, plugin = reader.plugin, leaf = reader.leaf;
    const path = "ob-ebook/library/keyboard.epub", file = new KeyboardSourceFile(path);
    const files = new Map([[path, file]]), service = {}, runtime = { readerDataService: service, vaultAdapter: { workspaceRoot: "ob-ebook" } };
    const runtimeState = { enabled: true, application: runtime };
    const workspaceId = "12345678-1234-4234-8234-123456789abc";
    Object.assign(plugin, { settings: { v3DataEnabled: true }, _v3RuntimeState: runtimeState,
      _readerUiRoute: 1, _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
      app: { workspace: {}, vault: { getAbstractFileByPath: (value: string) => files.get(value) } } });
    reader.app = plugin.app;
    reader._v3SwitchRequest = 1; reader._readerUi = {};
    const route = { opening: { route: 1, cancelled: false }, owner: { retired: false } };
    leaf._v3RouteOwner = route.owner;
    reader._v3FileRequest = { reader, plugin, leaf, path, file, route, runtimeState, runtime, service,
      workspaceId: plugin._v3WorkspaceId, expectedWorkspaceId: plugin._v3ExpectedWorkspaceId,
      workspaceRoot: runtime.vaultAdapter.workspaceRoot, switchRequest: reader._v3SwitchRequest, cancelled: false };
    const nextToken = load(["cancelV3ProjectionRefresh", "nextV3ReaderToken"], {
      clearV3SemanticReturn: vi.fn(), closeV3HighlightPopup: vi.fn(), window,
    });
    const build = vi.fn(async (_reader: any, _token: number, _sections: unknown, isCurrent: () => boolean) => {
      expect(typeof isCurrent).toBe("function"); expect(isCurrent()).toBe(true);
      await Promise.resolve();
      if (change === "replaced-file") files.set(path, new KeyboardSourceFile(path));
      if (change === "runtime") plugin._v3RuntimeState = { ...runtimeState };
      if (change === "workspace-object") plugin.app.workspace = {};
      expect(isCurrent()).toBe(change === "current");
      const clip = document.createElement("div"); reader.areaEl.replaceChildren(clip); reader.pager.clip = clip;
      return [0, 8];
    });
    const settled = vi.fn();
    const open = openingKeyboardLifecycle({ nextV3ReaderToken: nextToken, installV3ReaderKeyboard: install,
      buildV3ReaderPages: build, settleLayout: settled, g2Context: (operation: string) => ({ operation }) });
    const session = { currentBookId: "book", currentGeneration: 1,
      isCurrent(generation: number) { return this.currentGeneration === generation; },
      async load() { return { ok: true, value: { publication: { content: () => [] } } }; },
    };
    await open(reader, session, "book", workspaceId);
    expect(build).toHaveBeenCalledOnce();
    if (change === "current") {
      expect(reader._v3Keyboard).toBeTruthy(); expect(settled).not.toHaveBeenCalled();
    } else {
      expect(reader._v3Keyboard).toBeFalsy(); expect(settled).toHaveBeenCalledExactlyOnceWith(null);
    }
  });

  it("uses the narrow Lucide adapter including the More icon, without falling back to custom SVG", () => {
    const setIcon = vi.fn((element: HTMLElement, name: string) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "M2 2L8 8"); svg.append(path); svg.setAttribute("data-icon", name); element.append(svg);
    });
    const icon = load(["v3ReaderIcon"], { setIcon });
    const element = document.createElement("span");
    for (const [input, expected] of [["arrow-left", "undo-2"], ["arrow-right", "redo-2"], ["more", "ellipsis"], ["close", "x"]]) {
      element.replaceChildren(); icon(element, input);
      expect(setIcon).toHaveBeenLastCalledWith(element, expected);
      expect(element.querySelector("svg path")?.getAttribute("d")).toBeTruthy();
    }
  });

  it("ignores the first leaf resize at the measured width but still debounces an actual change", async () => {
    const f = fixture(false);
    const observer = attachLeafObserver(f);
    await observer.opening;
    observer.notify();
    expect(observer.busy).not.toHaveBeenCalled();
    expect(f.reader._resizeRelayoutRequest).toBeUndefined();
    f.geometry.width = 600;
    observer.notify();
    expect(observer.busy).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reader.repaginate).toHaveBeenCalledTimes(1);
    observer.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reader.repaginate).toHaveBeenCalledTimes(1);
  });

  it("the actual modal observer cancels deferred resize and permits one real resize after width invalidation", async () => {
    const f = fixture(true); const observer = attachModalObserver(f);
    f.focus(); f.geometry.height = 500; observer.notify(); expect(f.reader._rsT).not.toBeNull();
    f.native("keyboardWillShow", { keyboardHeight: 300 }); expect(f.reader._rsT).toBeNull();
    observer.notify(); await vi.advanceTimersByTimeAsync(200);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    f.geometry.width = 600; f.viewport.width = 600; observer.notify(); observer.notify();
    await vi.advanceTimersByTimeAsync(180);
    expect(f.reader._repaginate).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("hands a stable keyboard's later host-only vertical split to the production observer (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    await vi.advanceTimersByTimeAsync(600); // Native/VV and the host have settled, no shrink was required.
    expect(f.keyboard.blocksResize()).toBe(true);
    f.geometry.height = 650; f.hostResize();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(reflow).toHaveBeenCalledTimes(1);
    expect(f.reader._v3IntentToken).toBe(2);
    expect(f.area.clientHeight).toBe(546);
  });

  it.each([false, true])("settles the last continuously dragged host height without resetting the stable keyboard signal (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    await vi.advanceTimersByTimeAsync(600);
    f.geometry.height = 650; f.hostResize();
    await vi.advanceTimersByTimeAsync(100);
    f.reader._v3IntentToken = 7;
    f.geometry.height = 630; f.hostResize();
    await vi.advanceTimersByTimeAsync(239);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(true);
    expect(reflow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(reflow).toHaveBeenCalledTimes(1);
    expect(f.area.clientHeight).toBe(526); expect(f.clip.clientHeight).toBe(526);
    expect(f.reader._v3IntentToken).toBe(7); expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("does not mistake the initial Native host shrink animation for a vertical split (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 650; f.hostResize();
    await vi.advanceTimersByTimeAsync(180);
    f.geometry.height = 500; f.hostResize();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
    expect(reflow).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps even a late initial Native occlusion-boundary shrink out of the production resize chain (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    await vi.advanceTimersByTimeAsync(800);
    f.geometry.height = 500; f.hostResize(); await vi.advanceTimersByTimeAsync(1000);
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
    expect(reflow).not.toHaveBeenCalled();
  });

  it.each([false, true])("disposes a pending host-height classification without publishing resize into its replacement (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 }); await vi.advanceTimersByTimeAsync(600);
    f.geometry.height = 650; f.hostResize(); expect(vi.getTimerCount()).toBe(1);
    f.reader._v3Keyboard.dispose();
    const replacement = install(f.reader); f.focus(); f.native("keyboardDidShow", { keyboardHeight: 300 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.reader._v3Keyboard).toBe(replacement);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(true);
    expect(reflow).not.toHaveBeenCalled();
  });

  it.each([false, true])("pauses willHide polling without building the still-occluded height, then releases on rebound (modal=%s)", async modal => {
    const f = fixture(modal);
    if (modal) attachModalObserver(f);
    else await attachLeafObserver(f).opening;
    const reflow = modal ? f.reader._repaginate : f.reader.repaginate;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 500; f.hostResize(); await vi.advanceTimersByTimeAsync(600);
    f.native("keyboardWillHide"); await vi.advanceTimersByTimeAsync(2000);
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
    expect(reflow).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(reflow).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    // A late geometry rebound is sufficient even when didHide was never sent.
    f.geometry.height = 800; f.hostResize(); await vi.advanceTimersByTimeAsync(1000);
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(reflow).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });

  it("willHide alone cannot unlock before the occlusion animation, and observed rebound can release without didHide", () => {
    const f = fixture(); f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.native("keyboardWillHide"); vi.advanceTimersByTime(120);
    // Some WebViews deliver willHide before either viewport starts moving.
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(true);
    f.native("keyboardDidShow", { keyboardHeight: 300 });
    f.geometry.height = 500; f.resize(500);
    f.geometry.height = 800; f.resize(800);
    vi.advanceTimersByTime(240);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
  });

  it("observes the unfrozen host for leaf split changes and overlay intersection, not just the frozen area", async () => {
    const f = fixture(); const observer = attachLeafObserver(f); await observer.opening;
    const modal = document.createElement("div"); document.body.append(modal); f.reader._readerUiOverlay = { root: modal };
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 450; f.hostResize();
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("450px");
    expect(f.area.clientHeight).toBe(696);
    // VV/window width may stay unchanged when another leaf changes this host.
    f.geometry.width = 600; f.hostResize();
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reader.repaginate).toHaveBeenCalledTimes(1);
  });

  it("preparing and owned focus/hardware keyboard alone never freeze or block a real resize", () => {
    const f = fixture(); f.focus();
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    f.geometry.height = 650;
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.clientHeight).toBe(546);
  });

  it.each([false, true])("Native owns both payload shapes and preserves pager geometry (modal=%s)", modal => {
    const f = fixture(modal); f.focus();
    f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 500;
    f.native("keyboardDidShow", { detail: { keyboardHeight: 320 } });
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.getBoundingClientRect().height).toBe(696);
    expect(f.clip.getBoundingClientRect().height).toBe(f.reader.pager.builtHeight);
    expect(f.clip.clientHeight).toBe(696);
    expect(f.root.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.reader._v3KeyboardResize).not.toHaveBeenCalled();
  });

  it("ignores foreign-leaf focus and invalid Native heights", () => {
    const f = fixture(); const foreign = document.createElement("textarea"); document.body.append(foreign); foreign.focus();
    f.native("keyboardWillShow", { keyboardHeight: 300 }); f.resize(450);
    expect(f.keyboard.blocksResize()).toBe(false);
    f.focus();
    for (const height of [NaN, Infinity, -1, 0, 800, "300"]) f.native("keyboardDidShow", { keyboardHeight: height });
    expect(f.keyboard.blocksResize()).toBe(false);
  });

  it("VV fallback distinguishes keyboard from toolbar, scale, width and host-only shrink", () => {
    const f = fixture(); f.focus(); f.resize(740);
    expect(f.keyboard.blocksResize()).toBe(false);
    f.resize(800); f.geometry.height = 600;
    expect(f.keyboard.blocksResize()).toBe(false);
    f.geometry.height = 800; f.resize(500);
    expect(f.keyboard.blocksResize()).toBe(true);
    f.viewport.scale = 1.2;
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    f.viewport.scale = 1; f.viewport.height = 800; f.keyboard.prepare();
    f.viewport.width = 600; f.resize(500);
    expect(f.keyboard.blocksResize()).toBe(false);
  });

  it("clips a sheet from its normal frame, preserves that inset through a locked owner handoff, and restores on hide", () => {
    const f = fixture();
    const sheet = document.createElement("div"); sheet.className = "obe-reader-sheet obe-reader-note-sheet"; f.root.append(sheet);
    const frame = (top: number, height: number) => ({ left: 0, top, width: 390, height, right: 390, bottom: top + height, x: 0, y: top, toJSON() {} });
    sheet.getBoundingClientRect = () => frame(64, 736);
    f.reader._readerUiOverlay = { root: sheet }; f.keyboard.overlayChanged(); f.focus();
    f.native("keyboardWillShow", { keyboardHeight: 300 }); f.geometry.height = 500; f.hostResize();
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("64px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("436px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-local-left")).toBe("0px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-visible-width")).toBe("390px");
    const next = document.createElement("div"); next.className = "obe-reader-sheet obe-reader-find-sheet";
    next.getBoundingClientRect = () => frame(0, 200); f.root.append(next);
    f.reader._readerUiOverlay = { root: next }; f.keyboard.overlayChanged(); f.keyboard.prepare();
    expect(next.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("64px");
    expect(next.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("436px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("");
    f.native("keyboardDidShow", { keyboardHeight: 680 }); f.resize(120);
    expect(next.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("0px");
    expect(next.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("120px");
    f.geometry.height = 800; f.viewport.height = 800; f.native("keyboardDidHide"); vi.advanceTimersByTime(120);
    expect(next.classList.contains("obe-v3-keyboard-overlay")).toBe(false);
    expect(next.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("");
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
  });

  it.each(["note", "find"])("reserves only actual bottom occlusion for the %s surface, including a resized host and disposal", kind => {
    const f = fixture();
    const sheet = document.createElement("div"); sheet.className = `obe-reader-sheet obe-reader-${kind}-sheet`; f.root.append(sheet);
    sheet.getBoundingClientRect = () => ({ left: 0, top: 64, width: 390, height: 736, right: 390, bottom: 800, x: 0, y: 64, toJSON() {} });
    f.reader._readerUiOverlay = { root: sheet }; f.keyboard.overlayChanged(); f.focus();
    f.native("keyboardWillShow", { keyboardHeight: 300 });
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("436px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("300px");
    f.geometry.height = 500; f.hostResize();
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("0px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("436px");
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
    f.keyboard.dispose(); expect(sheet.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("");
  });
  it("keeps root-local surface reserve separate from nonzero viewport offsets and clears it on owner handoff", () => {
    const f = fixture(); f.geometry.top = 40; f.geometry.height = 700;
    const sheet = document.createElement("div"); sheet.className = "obe-reader-sheet obe-reader-note-sheet"; f.root.append(sheet);
    sheet.getBoundingClientRect = () => ({ left: 0, top: 96, width: 390, height: 644, right: 390, bottom: 740, x: 0, y: 96, toJSON() {} });
    f.reader._readerUiOverlay = { root: sheet }; f.keyboard.overlayChanged(); f.focus();
    f.native("keyboardWillShow", { keyboardHeight: 300 });
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("56px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("404px");
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("240px");
    const external = document.createElement("div"); document.body.append(external);
    f.reader._readerUiOverlay = { root: external }; f.keyboard.overlayChanged();
    expect(sheet.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("");
    expect(external.style.getPropertyValue("--obe-v3-keyboard-bottom-reserve")).toBe("");
    expect(external.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("460px");
  });
  it("supplies root-local coordinates for a contained panel while retaining the same viewport rectangle for external modals", () => {
    const f = fixture(); f.geometry.left = 80; f.geometry.top = 40; f.geometry.height = 700;
    const panel = document.createElement("div"); panel.className = "obe-panel"; f.root.append(panel);
    f.reader._readerUiOverlay = { root: panel }; f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 500; f.viewport.offsetLeft = 100; f.viewport.offsetTop = 70; f.resize(430);
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-visible-left")).toBe("100px");
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-visible-top")).toBe("70px");
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-local-left")).toBe("20px");
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("30px");
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("430px");
    const modal = document.createElement("div"); document.body.append(modal);
    f.reader._readerUiOverlay = { root: modal }; f.reader._v3Keyboard.overlayChanged();
    expect(panel.style.getPropertyValue("--obe-v3-keyboard-local-top")).toBe("");
    expect(panel.classList.contains("obe-v3-keyboard-overlay")).toBe(false);
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-top")).toBe("70px");
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("430px");
    f.reader._v3Keyboard.dispose();
    for (const name of ["top", "left", "width", "height"]) {
      expect(modal.style.getPropertyValue(`--obe-v3-keyboard-visible-${name}`)).toBe("");
    }
    for (const name of ["top", "left"]) {
      expect(modal.style.getPropertyValue(`--obe-v3-keyboard-local-${name}`)).toBe("");
    }
  });

  it("captures an external owned modal before focus and intersects occlusion without double subtraction", () => {
    const f = fixture(true); const modal = document.createElement("div"), textarea = document.createElement("textarea");
    modal.append(textarea); document.body.append(modal);
    const claim = load(["claimV3ReaderOverlay"]);
    f.reader._readerUi = { claimOverlay: vi.fn(() => 1) };
    expect(claim(f.reader, modal, () => true, "note")).toBe(true);
    textarea.focus(); f.native("keyboardWillShow", { detail: { keyboardHeight: 300 } });
    f.geometry.height = 500; f.resize(500);
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("500px");
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-top")).toBe("0px");
    expect(f.clip.clientHeight).toBe(696);
    f.geometry.top = 40; f.geometry.height = 460; f.viewport.offsetTop = 60; f.viewport.height = 440;
    f.keyboard.overlayChanged();
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-top")).toBe("60px");
    expect(modal.style.getPropertyValue("--obe-v3-keyboard-visible-height")).toBe("440px");
  });

  it("does not unlock on blur/willHide, survives input switch, releases after didHide/rebound with zero rebuild", async () => {
    const f = fixture(); const observer = attachLeafObserver(f); await observer.opening;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 }); f.geometry.height = 500;
    const second = document.createElement("textarea"); f.root.append(second); second.focus();
    f.native("keyboardWillHide"); vi.advanceTimersByTime(120);
    expect(f.keyboard.blocksResize()).toBe(true);
    f.native("keyboardDidShow", { keyboardHeight: 300 }); vi.advanceTimersByTime(600);
    expect(f.keyboard.blocksResize()).toBe(true);
    f.geometry.height = 800; f.native("keyboardDidHide"); vi.advanceTimersByTime(120);
    expect(f.keyboard.blocksResize()).toBe(false);
    await vi.advanceTimersByTimeAsync(800);
    expect(f.reader.repaginate).not.toHaveBeenCalled();
    expect(f.clip.classList.contains("obe-v3-keyboard-clip")).toBe(false);
  });

  it("bounded fallback rebound releases, but no blur event itself releases", () => {
    const f = fixture(); f.focus(); f.resize(500); f.input.blur();
    expect(f.keyboard.blocksResize()).toBe(true);
    f.resize(800); vi.advanceTimersByTime(239);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(f.keyboard.blocksResize()).toBe(false);
  });

  it("cancels a pending leaf resize and settles its actual busy owner before execution", async () => {
    const f = fixture(); const observer = attachLeafObserver(f); await observer.opening;
    f.geometry.height = 650; observer.notify();
    expect(f.reader._resizeTimer).not.toBeNull(); expect(observer.busy).toHaveBeenLastCalledWith(true);
    // Prepared baseline is the last stable, pre-keyboard box, not the shortened observer box.
    f.input.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    expect(f.reader._resizeTimer).toBeNull(); expect(f.reader._resizeRelayoutRequest).toBeNull();
    expect(observer.busy).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(800);
    expect(f.reader.repaginate).not.toHaveBeenCalled();
  });

  it("rechecks protection at timer execution and permits a single current-anchor real resize", async () => {
    const f = fixture(); const observer = attachLeafObserver(f); await observer.opening;
    f.focus(); f.geometry.height = 600; observer.notify();
    // The observer scheduled work before the discriminating VV signal arrived.
    f.viewport.height = 450;
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reader.repaginate).not.toHaveBeenCalled();
    expect(f.reader._resizeRelayoutRequest).toBeNull();
    f.geometry.width = 550; f.viewport.width = 550;
    observer.notify(); observer.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reader.repaginate).toHaveBeenCalledTimes(1);
    expect(f.reader._v3IntentToken).toBe(2);
  });

  it.each(["settle", "close", "fling", "expiry", "coalesced", "reflow", "other-book", "intent", "keyboard", "reset", "programmatic", "no-input",
    "untrusted", "no-motion", "clamp", "selection", "desktop"])("Android post-reflow scroll ownership (%s)", async mode => {
    const f = fixture(true);
    const save = vi.fn();
    const changed = spreadCallback("ReaderModal", {
      Platform: { isAndroidApp: mode !== "desktop" }, isV3ReaderMode: () => true, window,
      v3NavigationRecord: () => ({ reason: "scroll-stable", navigationToken: 7 }),
      v3NavigationRecordIsCurrent: () => true, scheduleV3ReadingPositionSave: save,
      scheduleV3SemanticReturnExpiry: vi.fn(), renderV3SemanticReturn: vi.fn(),
    }).call(f.reader);
    Object.defineProperty(f.clip, "scrollHeight", { configurable: true, value: 1800 });
    const reader = f.reader;
    reader._v3ProgrammaticScroll = true;
    reader._v3ProgrammaticScrollTimer = 5;
    reader._v3ReflowScrollTimer = mode === "programmatic" ? 4 : 5;
    const activity = reader.pager.onScrollActivity;
    f.clip.scrollTop = mode === "clamp" ? 1200 : 35;
    if (mode !== "no-input") activity(f.clip, { type: "touchmove", isTrusted: mode !== "untrusted", touches: [{}] });
    if (mode === "reset") activity(f.clip, null);
    if (mode === "selection") {
      f.flow.textContent = "selected";
      document.getSelection()!.selectAllChildren(f.flow);
      expect(document.getSelection()!.isCollapsed).toBe(false);
    }
    if (mode === "coalesced" || mode === "expiry") {
      f.clip.scrollTop = 111;
      activity(f.clip, { type: "scroll", isTrusted: true });
      if (mode === "expiry") reader._v3ProgrammaticScroll = false;
      f.clip.scrollTop = 209;
      activity(f.clip, { type: "touchmove", isTrusted: true, touches: [{}] });
    } else if (mode !== "no-motion") f.clip.scrollTop = f.clip.scrollHeight - f.clip.clientHeight;
    reader.pager.hasPendingScroll = true;
    activity(f.clip, { type: "scroll", isTrusted: true });
    if (mode === "selection") document.getSelection()!.removeAllRanges();
    expect(save).not.toHaveBeenCalled();
    if (mode === "fling") {
      reader._v3ProgrammaticScroll = false;
      f.clip.scrollTop -= 50;
      activity(f.clip, { type: "scroll", isTrusted: true });
    }
    if (mode === "close" || mode === "fling" || mode === "expiry") {
      reader._readerUiCloseRequest = {};
      reader._v3CommitPendingScroll?.();
      expect(save).toHaveBeenCalledOnce();
    }
    if (mode === "other-book") reader._v3BookId = "other";
    if (mode === "intent") reader._v3IntentToken++;
    if (mode === "reflow") reader._v3ProgrammaticScrollTimer++;
    if (mode === "keyboard") { f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 }); }
    await vi.advanceTimersByTimeAsync(140);
    reader.pager.hasPendingScroll = false;
    changed(7, 8);
    await vi.advanceTimersByTimeAsync(600);
    expect(save).toHaveBeenCalledTimes(["close", "fling", "expiry", "settle", "coalesced"].includes(mode) ? 1 : 0);
  });

  it.each(["settled", "close", "no-motion", "clamp", "old-clip", "expired", "new-intent", "new-restore",
    "touch", "wheel", "immediate", "early-inertia", "early-back", "reflow", "back", "search"])("Android confirmed legacy resume protects scroll saves (%s)", async mode => {
    const { reader, clip } = fixture(true);
    const save = vi.fn();
    const changed = spreadCallback("ReaderModal", {
      Platform: { isAndroidApp: true }, isV3ReaderMode: () => true, window,
      v3NavigationRecord: () => ({ reason: "scroll-stable", navigationToken: 7 }),
      v3NavigationRecordIsCurrent: () => true, scheduleV3ReadingPositionSave: save,
      scheduleV3SemanticReturnExpiry: vi.fn(), renderV3SemanticReturn: vi.fn(),
    }).call(reader);
    const activity = reader.pager.onScrollActivity;
    const scroll = () => activity(clip, { type: "scroll", isTrusted: true });
    const touch = () => activity(clip, { type: "touchmove", isTrusted: true, touches: [{}] });
    reader._v3LayoutNavigation = { kind: "locator", confirmedScrollResume: { awaitingInput: true, restoreTimer: 5 } };
    reader._v3ProgrammaticScrollTimer = 5;
    Object.defineProperty(clip, "scrollHeight", { configurable: true, value: 2227 });
    Object.defineProperty(clip, "clientHeight", { configurable: true, value: 464 });
    clip.scrollTop = 1445.5;
    reader.updateUI = vi.fn();
    if (mode === "immediate" || mode === "reflow" || mode.startsWith("early-")) reader._v3ProgrammaticScroll = true;
    if (mode === "reflow") reader._v3ReflowScrollTimer = reader._v3ProgrammaticScrollTimer = 6;
    if (mode === "search") reader._v3LayoutNavigation = { kind: "locator" };
    if (mode === "clamp") clip.scrollTop = 1763;
    if (mode === "wheel") activity(clip, { type: "wheel", isTrusted: true, deltaY: 12 });
    else if (!["settled", "close", "search"].includes(mode)) touch();
    if (mode === "old-clip") activity(clip, null);
    if (mode === "expired") await vi.advanceTimersByTimeAsync(501);
    if (mode === "new-intent") reader._v3IntentToken++;
    if (mode === "new-restore") reader._v3LayoutNavigation = { kind: "locator", confirmedScrollResume: { awaitingInput: true, restoreTimer: 5 } };
    if (mode === "clamp") {
      Object.defineProperty(clip, "clientHeight", { configurable: true, value: 488 });
      clip.scrollTop = 1739;
    } else if (mode !== "no-motion") clip.scrollTop = 1468.5;
    reader.pager.hasPendingScroll = true;
    scroll();
    if (mode.startsWith("early-")) {
      await vi.advanceTimersByTimeAsync(60);
      clip.scrollTop = 1490;
      scroll();
    }
    if (mode === "back" || mode === "early-back") {
      reader._readerUiCloseRequest = {};
      reader._v3CommitPendingScroll?.();
    }
    await vi.advanceTimersByTimeAsync(140);
    reader.pager.hasPendingScroll = false;
    changed(3, 5);
    expect(reader.updateUI).toHaveBeenCalledWith(3, 5);
    if (mode === "close") reader._v3CommitPendingScroll?.();
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledTimes(["touch", "wheel", "immediate", "early-inertia", "early-back", "reflow", "back", "search"].includes(mode) ? 1 : 0);
  });

  it("does not enqueue a second scroll save while a pending position drains on close", async () => {
    const f = fixture(true);
    const save = vi.fn();
    const changed = spreadCallback("ReaderModal", {
      Platform: { isAndroidApp: true }, isV3ReaderMode: () => true, window,
      v3NavigationRecord: () => ({ reason: "scroll-stable", navigationToken: 7 }),
      v3NavigationRecordIsCurrent: () => true, scheduleV3ReadingPositionSave: save,
      scheduleV3SemanticReturnExpiry: vi.fn(), renderV3SemanticReturn: vi.fn(),
    }).call(f.reader);
    Object.defineProperty(f.clip, "scrollHeight", { configurable: true, value: 1800 });
    f.reader.pager.hasPendingScroll = true;
    const activity = f.reader.pager.onScrollActivity;
    activity(f.clip, { type: "touchmove", isTrusted: true, touches: [{}] });
    f.clip.scrollTop = 320;
    activity(f.clip, { type: "scroll", isTrusted: true });
    expect(save).not.toHaveBeenCalled();
    f.reader._readerUiCloseRequest = {};
    f.reader._v3CommitPendingScroll();
    expect(save).toHaveBeenCalledOnce();
    f.reader.pager.hasPendingScroll = false;
    changed(1, 8);
    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(["ReaderView", "ReaderModal"])("%s scroll does not generate navigation, saves or return timing during keyboard", async className => {
    const f = fixture(className === "ReaderModal");
    const navigation = vi.fn(), save = vi.fn(), expiry = vi.fn(), render = vi.fn();
    const callback = spreadCallback(className, { isV3ReaderMode: load(["isV3ReaderMode"], { V3_VIEW_TYPE: "reader-v3" }), window,
      v3NavigationRecord: navigation, v3NavigationRecordIsCurrent: () => true,
      scheduleV3ReadingPositionSave: save, scheduleV3SemanticReturnExpiry: expiry, renderV3SemanticReturn: render });
    f.reader.updateUI = vi.fn(); const changed = callback.call(f.reader);
    changed(1, 8); // A queued pre-keyboard scroll may not create a later new intent.
    const accepted = { pending: true }; f.reader._v3AcceptedAttempt = accepted;
    const draft = { text: "IME draft" }; f.reader.draft = draft;
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    const pagerScroll = vi.fn(); f.clip.addEventListener("scroll", pagerScroll);
    f.clip.scrollTop = 200; f.clip.dispatchEvent(new Event("scroll"));
    expect(f.clip.scrollTop).toBe(0); expect(pagerScroll).not.toHaveBeenCalled();
    changed(2, 8); await vi.advanceTimersByTimeAsync(400);
    expect(navigation).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect(expiry).not.toHaveBeenCalled(); expect(render).not.toHaveBeenCalled();
    expect(f.reader._v3AcceptedAttempt).toBe(accepted); expect(f.reader.draft).toBe(draft);
    // Explicit latest-intent search must never be undone by the old scroll anchor.
    f.reader._v3IntentToken++; f.clip.scrollTop = 400; f.clip.dispatchEvent(new Event("scroll"));
    expect(f.clip.scrollTop).toBe(400);
  });

  it.each(["normal", "early-didHide", "budget-edge", "late-rebound"])("accepts the settled physical 20px system-bar change after Native hide (%s)", async order => {
    const f = fixture(true); const calls: string[] = [];
    const bars = createMobileReaderSystemBarsOwner({ mobileNavbar: {
      hideNavigation() { calls.push("hide"); },
      // A void bridge return does not mean the physical viewport has settled.
      restoreNavigation() { calls.push("restore"); },
    } }, document, () => true);
    cleanups.push(() => bars.dispose());
    bars.setVisible(false); await vi.waitFor(() => expect(calls).toEqual(["hide"]));
    bars.setVisible(true); await vi.waitFor(() => expect(calls).toEqual(["hide", "restore"]));
    attachModalObserver(f);
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    vi.stubGlobal("innerHeight", 780);
    f.geometry.height = 480; f.resize(480); f.hostResize();
    f.native("keyboardDidShow", { keyboardHeight: 300 }); f.native("keyboardWillHide");
    if (order !== "normal") {
      f.native("keyboardDidHide");
      await vi.advanceTimersByTimeAsync(order === "late-rebound" ? 2000 : order === "budget-edge" ? 960 : 480);
      expect(f.keyboard.blocksResize()).toBe(true);
      expect(f.reader._repaginate).not.toHaveBeenCalled();
    }
    f.geometry.height = 780; f.resize(780); f.hostResize();
    if (order === "normal") f.native("keyboardDidHide");
    await vi.advanceTimersByTimeAsync(120);
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.reader._repaginate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(240);
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.clip.classList.contains("obe-v3-keyboard-clip")).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.area.clientHeight).toBe(676); expect(f.clip.clientHeight).toBe(676);
    expect(f.reader._repaginate).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["hide", "restore"]); expect(vi.getTimerCount()).toBe(0);
    // The new normal becomes the baseline for the next keyboard cycle.
    f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 480; f.resize(480); f.hostResize();
    expect(f.area.clientHeight).toBe(676);
    f.geometry.height = 780; f.resize(780); f.native("keyboardDidHide");
    await vi.advanceTimersByTimeAsync(120);
    expect(f.keyboard.blocksResize()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.reader._repaginate).toHaveBeenCalledTimes(1);
  });

  it.each(["occlusion", "normal-height-change"])("restarts normal-frame settling after an observed interruption between polling samples (%s)", async condition => {
    const f = fixture(true); attachModalObserver(f);
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 480; f.resize(480); f.hostResize();
    vi.stubGlobal("innerHeight", 780);
    f.geometry.height = 780; f.resize(780); f.native("keyboardDidHide");
    await vi.advanceTimersByTimeAsync(120);
    expect(f.keyboard.blocksResize()).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    const interrupted = condition === "occlusion" ? 480 : 770;
    if (condition === "normal-height-change") vi.stubGlobal("innerHeight", interrupted);
    f.geometry.height = interrupted; f.resize(interrupted); f.hostResize();
    await vi.advanceTimersByTimeAsync(50);
    vi.stubGlobal("innerHeight", 780);
    f.geometry.height = 780; f.resize(780); f.hostResize();
    await vi.advanceTimersByTimeAsync(130);
    // Both resize events were observable between checks; the old sample cannot
    // count this as 240ms of uninterrupted normal geometry (only 130ms elapsed).
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.reader._repaginate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120);
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.clip.classList.contains("obe-v3-keyboard-clip")).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.area.clientHeight).toBe(676); expect(f.reader._repaginate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["moving-window", "new-show"])("requires a continuously settled normal frame and current didHide (%s)", async condition => {
    const f = fixture(true); attachModalObserver(f);
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 480; f.resize(480); f.hostResize();
    vi.stubGlobal("innerHeight", 780);
    f.geometry.height = 780; f.resize(780); f.native("keyboardDidHide");
    await vi.advanceTimersByTimeAsync(120);
    if (condition === "new-show") {
      f.native("keyboardWillShow", { keyboardHeight: 300 });
      f.geometry.height = 480; f.resize(480); f.hostResize();
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.keyboard.blocksResize()).toBe(true);
      expect(f.area.clientHeight).toBe(696); expect(f.reader._repaginate).not.toHaveBeenCalled();
    } else {
      vi.stubGlobal("innerHeight", 770); f.geometry.height = 770; f.resize(770); f.hostResize();
      await vi.advanceTimersByTimeAsync(240);
      expect(f.keyboard.blocksResize()).toBe(true);
      expect(f.area.clientHeight).toBe(696); expect(f.reader._repaginate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120);
      expect(f.keyboard.blocksResize()).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.area.clientHeight).toBe(666); expect(f.reader._repaginate).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["no-didHide", "unchanged-window", "occluded-vv", "large-window-change", "host-only-short"])("does not infer a restored system-bar frame from insufficient geometry (%s)", async condition => {
    const f = fixture(true); const calls: string[] = [];
    const bars = createMobileReaderSystemBarsOwner({ mobileNavbar: {
      hideNavigation() { calls.push("hide"); }, restoreNavigation() { calls.push("restore"); },
    } }, document, () => true);
    cleanups.push(() => bars.dispose());
    bars.setVisible(false); await vi.waitFor(() => expect(calls).toEqual(["hide"]));
    bars.setVisible(true); await vi.waitFor(() => expect(calls).toEqual(["hide", "restore"]));
    attachModalObserver(f);
    f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 });
    f.geometry.height = 480; f.resize(480); f.hostResize();
    f.native("keyboardWillHide");
    vi.stubGlobal("innerHeight", condition === "unchanged-window" ? 800 : condition === "large-window-change" ? 480 : 780);
    f.geometry.height = condition === "large-window-change" ? 480 : condition === "host-only-short" ? 760 : 780;
    f.resize(condition === "occluded-vv" ? 480 : condition === "large-window-change" ? 480 : 780);
    if (condition !== "no-didHide") f.native("keyboardDidHide");
    f.hostResize(); await vi.advanceTimersByTimeAsync(2000);
    expect(f.keyboard.blocksResize()).toBe(true);
    expect(f.area.clientHeight).toBe(696); expect(f.clip.clientHeight).toBe(696);
    expect(f.reader._repaginate).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });

  it("disposes listeners/styles/timers on token change and rejects late events for the replacement owner", () => {
    const f = fixture(); f.focus(); f.native("keyboardWillShow", { keyboardHeight: 300 }); f.native("keyboardWillHide");
    const nextToken = load(["cancelV3ProjectionRefresh", "nextV3ReaderToken"], { clearV3SemanticReturn: vi.fn(), closeV3HighlightPopup: vi.fn(), window });
    expect(nextToken(f.reader)).toBe(2);
    expect(f.reader._v3Keyboard).toBeNull(); expect(f.area.style.getPropertyValue("--obe-v3-keyboard-height")).toBe("");
    const replacement = install(f.reader); cleanups.push(() => replacement.dispose());
    f.native("keyboardDidHide"); f.reader.leaf.view = {};
    f.native("keyboardDidShow", { keyboardHeight: 300 }); f.resize(400); vi.advanceTimersByTime(2000);
    expect(f.reader._v3KeyboardResize).not.toHaveBeenCalled();
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
  });
});

// Task107 / USER-MOBILE-RESUME: diagnostic event/geometry probes, not mobile
// acceptance. The fixture supplies rectangles; it cannot reproduce OS chrome,
// CSS env(safe-area-inset-*), WebView compositing, or actual resume delivery.
describe("mobile resume event/geometry discrimination", () => {
  const resumeEvents = () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("resume"));
  };

  it.each([false, true])("does not rebuild unchanged ordinary reading on synthetic restore events (scroll=%s)", async scroll => {
    const f = fixture(true);
    f.reader.pager.scrollMode = scroll;
    attachModalObserver(f);
    f.clip.scrollTop = 173;
    f.reader.pager.spread = 3;
    const beforeRoot = f.root.style.cssText, beforeGlobal = document.documentElement.style.cssText;
    resumeEvents();
    f.resize(800); f.hostResize();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    expect(f.keyboard.blocksResize()).toBe(false);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.clip.scrollTop).toBe(173); expect(f.reader.pager.spread).toBe(3);
    expect(f.root.style.cssText).toBe(beforeRoot);
    expect(document.documentElement.style.cssText).toBe(beforeGlobal);
  });

  it.each([
    ["iOS", false, false, 48, 0],
    ["scroll mode", true, true, 48, 0],
    ["delayed host resize", true, false, 48, 2000],
    ["large expansion", true, false, 120, 0],
    ["contraction", true, false, -48, 0],
  ] as const)("M07 keeps normal repagination for %s despite a native hide", async (_, android, scroll, delta, delay) => {
    const f = fixture(true);
    f.reader.pager.scrollMode = scroll;
    f.reader._v3PresentationReady = { session: f.reader._v3Session };
    const bars = createMobileReaderSystemBarsOwner({ mobileNavbar: {
      hideNavigation: vi.fn(), restoreNavigation: vi.fn(),
    } }, document, () => true);
    cleanups.push(() => bars.dispose());
    f.reader._v3SystemBars = bars;
    const observer = attachModalObserver(f, android);
    bars.setVisible(false);
    await vi.advanceTimersByTimeAsync(delay);
    expect(bars.navigationTransition()?.phase).toBe("hide");
    f.geometry.height += delta;
    observer.notify();
    await vi.advanceTimersByTimeAsync(200);
    expect(f.reader._repaginate).toHaveBeenCalledOnce();
    expect(f.reader.pager.builtHeight).toBe(696 + delta);
  });

  it.each([false, true])("distinguishes event-only geometry from delivered area resize (scroll=%s)", async scroll => {
    const f = fixture(true);
    f.reader.pager.scrollMode = scroll;
    const observer = attachModalObserver(f);
    // Hypothesis probe: suppose the restored host is shorter but its area RO
    // notification has not arrived. These events alone do not enter reflow.
    f.geometry.height = 740;
    resumeEvents();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    expect(f.area.clientHeight).toBe(636);
    expect(f.reader.pager.builtHeight).toBe(696);
    // The same box, with actual area observer delivery, reaches the existing
    // production debounce. This does not assert that a real WebView loses RO.
    observer.notify(); observer.notify();
    await vi.advanceTimersByTimeAsync(179);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.reader._repaginate).toHaveBeenCalledOnce();
    expect(f.reader.pager.builtHeight).toBe(636);
    observer.notify();
    await vi.advanceTimersByTimeAsync(180);
    expect(f.reader._repaginate).toHaveBeenCalledOnce();
  });

  it("distinguishes offset-only host motion from a local paper size change", async () => {
    const f = fixture(true), observer = attachModalObserver(f);
    const before = f.area.getBoundingClientRect();
    f.geometry.top = 24; f.geometry.left = 12;
    resumeEvents(); f.hostResize(); observer.notify();
    await vi.advanceTimersByTimeAsync(2000);
    const after = f.area.getBoundingClientRect();
    expect(after.top - before.top).toBe(24); expect(after.left - before.left).toBe(12);
    expect(after.height).toBe(before.height); expect(after.width).toBe(before.width);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    // Offset-only occlusion needs host/chrome/visual-viewport rectangles from
    // the device; a dimensions-only reflow would not repair those coordinates.
  });

  it.each(["closing", "token", "session", "replacement", "detached"])("rejects late area delivery after %s", async reason => {
    const f = fixture(true), observer = attachModalObserver(f);
    f.geometry.height = 740;
    observer.notify(); // Queue while this host still owns the session.
    if (reason === "closing") f.reader._v3Closing = true;
    if (reason === "token") f.reader._v3Token++;
    if (reason === "session") f.reader._v3Session = {};
    if (reason === "replacement") f.reader.plugin._openReaderModal = {};
    if (reason === "detached") f.root.remove();
    resumeEvents(); observer.notify(); f.resize(740);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.reader._repaginate).not.toHaveBeenCalled();
    expect(f.reader.pager.builtHeight).toBe(696);
    expect(f.area.classList.contains("obe-v3-keyboard-frozen")).toBe(false);
    expect(f.reader._v3LoadingResizeRequest).toBeNull();
  });
});
