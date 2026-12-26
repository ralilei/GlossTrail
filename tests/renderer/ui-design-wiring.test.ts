import { reflowDestination } from "../../src/reader-continuation";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as mainSource } from "../helpers/runtime-sources";
import { captureV3Selection, renderG2Content } from "../../src/data/g2-content-renderer";
import { EPUB_TEXT_NORMALIZATION, isStableId } from "../../src/data/contracts";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../../src/anchor";
import { createEpubNotePreviewUi } from "../../src/epub-presentation-note-ui";
import { findEpubNotePreviewTarget } from "../../src/epub-presentation";
import { createLocalReadingStatsUi } from "../../src/local-reading-stats-ui";
import { createLibrarySurfaceHostFixture } from "../helpers/library-surface-host-fixture";
import { createReaderSettingsUi } from "../../src/reader-settings-ui";
import { READER_STYLE_KEYS } from "../../src/reader-settings";
import { visibleReaderTextPoint } from "../../src/reader-ui";

const file = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const WORKSPACE = "wiring-workspace", DEVICE = "wiring-device";
const BOOK = "123e4567-e89b-12d3-a456-426614174001";
const NOTE_TOKEN = `er-${"0123456789abcdef".repeat(2)}-0`;
const palette = { bg: "#faf8f3", text: "#24231f", ui: "#f0ede5", border: "#d8d2c7", accent: "#5c48d9", muted: "#726e66" };
const fixtures = new Set<ReturnType<typeof makeReaderFixture>>();
const rangeGeometryCleanup: Array<() => void> = [];

afterEach(() => {
  for (const fixture of fixtures) fixture.cleanup();
  fixtures.clear();
  for (const restore of rangeGeometryCleanup.splice(0)) restore();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function functionSource(name: string): string {
  const statement = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!statement) throw new Error(`Missing main.js function ${name}`);
  return statement.getText(file);
}
function methodSource(name: string): string {
  let method: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) method = node;
    else if (!method) ts.forEachChild(node, visit);
  }
  visit(file);
  if (!method) throw new Error(`Missing main.js method ${name}`);
  return method.getText(file).replace(name, "function");
}
function compileFunction(text: string, bindings: Record<string, unknown> = {}): any {
  return new Function(...Object.keys(bindings), `return ${text};`)(...Object.values(bindings));
}
function readerUiProperty(name: string): ts.Expression {
  const installer = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === "installV3ReaderUi");
  if (!installer) throw new Error("Missing main.js installV3ReaderUi");
  let result: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (result) return;
    if (ts.isCallExpression(node) && node.expression.getText(file) === "createReaderUi"
      && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const property = node.arguments[0].properties.find((item): item is ts.PropertyAssignment =>
        ts.isPropertyAssignment(item) && item.name.getText(file) === name);
      result = property?.initializer;
    }
    if (!result) ts.forEachChild(node, visit);
  }
  visit(installer);
  if (!result) throw new Error(`Missing main.js Reader UI ${name} callback`);
  return result;
}
function readerAction(name: string): string {
  const installer = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === "installV3ReaderUi");
  if (!installer) throw new Error("Missing main.js installV3ReaderUi");
  let result: string | undefined;
  function visit(node: ts.Node) {
    if (result) return;
    if (ts.isCallExpression(node) && node.expression.getText(file) === "createReaderUi"
      && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const value = node.arguments[0].properties.find((item): item is ts.PropertyAssignment =>
        ts.isPropertyAssignment(item) && item.name.getText(file) === "actions")?.initializer;
      if (!value || !ts.isArrayLiteralExpression(value)) throw new Error("Reader UI actions are not a literal array");
      const action = value.elements.find((item) => ts.isObjectLiteralExpression(item)
        && item.properties.some((property) => ts.isPropertyAssignment(property) && property.name.getText(file) === "id"
          && ts.isStringLiteral(property.initializer) && property.initializer.text === name));
      if (action && ts.isObjectLiteralExpression(action)) {
        const run = action.properties.find((item): item is ts.PropertyAssignment =>
          ts.isPropertyAssignment(item) && item.name.getText(file) === "run");
        result = run?.initializer.getText(file);
      }
    }
    if (!result) ts.forEachChild(node, visit);
  }
  visit(installer);
  if (!result) throw new Error(`Missing main.js Reader UI action ${name}`);
  return result;
}
function domHelpers() {
  const readerHost = compileFunction(functionSource("readerHost"));
  const docOf = compileFunction(functionSource("docOf"), { readerHost });
  const winOf = compileFunction(functionSource("winOf"), { docOf });
  const selOf = compileFunction(functionSource("selOf"), { winOf });
  return {
    v3HostIsCurrent: compileFunction(functionSource("v3HostIsCurrent")),
    prepareV3ReaderOverlay: compileFunction(functionSource("prepareV3ReaderOverlay")),
    claimV3ReaderOverlay: compileFunction(functionSource("claimV3ReaderOverlay")),
    releaseV3ReaderOverlay: compileFunction(functionSource("releaseV3ReaderOverlay"), { selOf }),
    applyReaderOverlayTheme: compileFunction(functionSource("applyReaderOverlayTheme")),
  };
}
function deferred<T = void>() {
  let complete!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => { complete = next; reject = fail; });
  return { promise, resolve: (value?: T) => complete(value as T), reject };
}
function swipeDown(target: HTMLElement, startY = 20, endY = 100) {
  const doc = target.ownerDocument, win = doc.defaultView!;
  if (typeof win.PointerEvent === "function") {
    const Pointer = win.PointerEvent;
    const event = (type: string, y: number, buttons: number) => new Pointer(type, { bubbles: true, cancelable: true,
      pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, buttons, clientX: 24, clientY: y });
    target.dispatchEvent(event("pointerdown", startY, 1));
    doc.dispatchEvent(event("pointermove", endY, 1)); doc.dispatchEvent(event("pointerup", endY, 0));
    return;
  }
  const point = (clientY: number) => ({ identifier: 1, target, clientX: 24, clientY } as unknown as Touch);
  const dispatch = (type: string, node: EventTarget, touches: Touch[], changedTouches: Touch[] = []) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
    node.dispatchEvent(event);
  };
  const start = point(startY), end = point(endY);
  dispatch("touchstart", target, [start]); dispatch("touchmove", doc, [end]); dispatch("touchend", doc, [], [end]);
}
function makeLocalStatsHost() {
  const goalEdit = Object.freeze({});
  const view = { status: "ready" as const, enabled: true, recording: false, unsaved: false, today: "2026-11-09", goalEdit,
    data: { schemaVersion: 2 as const, workspaceKey: WORKSPACE, deviceScope: DEVICE, epoch: 0, revision: 1,
      days: { "2026-11-09": 62 }, goal: { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-11-09", minutes: 30 }] } } };
  const subscribers = new Set<(snapshot: typeof view) => void>();
  const stats = { activity: vi.fn(), saveGoal: vi.fn(async (_minutes: number, _edit: unknown) => ({ status: "saved" as const, view })),
    initialize: vi.fn(async () => view), setEnabled: vi.fn(async () => true), flush: vi.fn(async () => true), retry: vi.fn(async () => true) };
  return {
    view, subscribers, stats,
    snapshot: vi.fn(() => structuredClone(view)), refresh: vi.fn(),
    subscribe: vi.fn((callback: (snapshot: typeof view) => void) => { subscribers.add(callback); return () => subscribers.delete(callback); }),
    registerReader: vi.fn((_registration: unknown) => vi.fn()),
    dispose: vi.fn(async () => true), ready: new Promise(() => {}),
  };
}
function makeReaderFixture(mobile = false) {
  const root = document.createElement("main"); root.className = "obe-reader-v2";
  const toolbar = document.createElement("header"), menuButton = document.createElement("button");
  menuButton.type = "button"; menuButton.textContent = "Reader menu"; toolbar.append(menuButton);
  const area = document.createElement("div"); area.className = "obe-area";
  const flow = document.createElement("div"); flow.className = "obe-flow";
  flow.innerHTML = `<section data-section-index="0"><p>Before the note.</p><a data-obe-noteref data-obe-ref="${NOTE_TOKEN}" href="#note"><sup>1</sup></a>`
    + `<aside data-obe-id="${NOTE_TOKEN}"><p>Authored note body with <strong>emphasis</strong>.</p></aside></section>`;
  const reference = flow.querySelector<HTMLAnchorElement>("a[data-obe-noteref]")!;
  area.append(flow); root.append(toolbar, area); document.body.append(root);
  const surfaces = createLibrarySurfaceHostFixture(root, mobile);
  const host = makeLocalStatsHost(), owner = { key: WORKSPACE, host, panels: new Set<any>(), unsubscribe: vi.fn() };
  const plugin: any = { settings: { v3DataEnabled: true, theme: "sepia", einkMode: false, fontFamily: "georgia",
      fontSize: 18, lineHeight: 1.8, readMode: "pages", columns: "1", maxLineCh: 70,
      firstLineIndent: "none", textAlign: "left", vAlign: "top", timerEnabled: true, dailyGoalMin: 15 },
    _dataDisposed: false, _v3LocalStats: owner, _v3LocalStatsRetirement: Promise.resolve(), saveAll: vi.fn(async () => undefined),
    _v3WorkspaceId: WORKSPACE, _v3ExpectedWorkspaceId: WORKSPACE, _v3RuntimeState: { enabled: true },
    _getV3LocalReadingStats: vi.fn(() => plugin._v3LocalStats?.host || null), _openReaderModal: null };
  const session = { currentGeneration: 3, currentBookId: BOOK, isCurrent: vi.fn((generation: number) => generation === 3),
    resolveLocator: vi.fn(async () => ({ ok: true, value: {} })), dispose: vi.fn(async () => true) };
  let ownerId = 0;
  const active = new Map<number, { root: HTMLElement; dismiss: () => boolean | void; focus: HTMLElement | null }>();
  const reader: any = { plugin, app: { workspace: { activeLeaf: null, containerEl: document.createElement("div") } }, contentEl: root, areaEl: area,
    pager: { flow, clip: { scrollTop: 40, clientHeight: 100, scrollHeight: 1000,
      scrollTo(options: ScrollToOptions) { this.scrollTop = options.top ?? this.scrollTop; },
      getBoundingClientRect: () => ({ top: 10, bottom: 110, left: 0, right: 800, width: 800, height: 100 }) },
      cols: 1, total: 8, spread: 0, scrollMode: true, currentBlockIndex: () => 0,
      currentPct: 0.5, spreadForBlock: (block: number) => block,
      jumpTo: vi.fn(function(this: any, spread: number) { this.spread = spread; return [spread, this.total]; }), builtWidth: 800 },
    _v3BookId: BOOK, _v3Token: { id: "host-token" }, _v3Session: session, _v3Closing: false, _v3LayoutInProgress: false,
    _v3IntentToken: 0, _v3LayoutNavigation: null, _v3PresentationReady: null, _v3Loading: { ui: { active: false } },
    _readerUiOverlay: null, _readerUiCloseRequest: false, _hideHlPopup: vi.fn(), applyVars: vi.fn(), _applyTheme: vi.fn() };
  const readerUi = {
    menuButton, positionButton: menuButton, closeMenu: vi.fn(),
    claimOverlay: vi.fn((overlayRoot: HTMLElement, dismiss: () => boolean | void, focus: HTMLElement | null) => {
      const id = ++ownerId; active.set(id, { root: overlayRoot, dismiss, focus }); return id;
    }),
    releaseOverlay: vi.fn((id: number, restoreFocus: boolean) => {
      const claimed = active.get(id); active.delete(id); if (restoreFocus) claimed?.focus?.focus();
    }),
  };
  reader._readerUi = readerUi; reader.leaf = { view: reader };
  reader.app.workspace.activeLeaf = reader.leaf;
  plugin._openReaderModal = null; plugin._g2Readers = [reader];
  const helpers = domHelpers(), palette = { bg: "#faf8f3", text: "#24231f", ui: "#f0ede5", border: "#d8d2c7", accent: "#5c48d9", muted: "#726e66" };
  const uiText = (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_m, n) => String(args[Number(n)]));
  const icon = (element: HTMLElement, name: string) => { element.dataset.icon = name; };
  const status = vi.fn();
  const retryV3LocalReadingStats = compileFunction(functionSource("retryV3LocalReadingStats"));
  const openV3LocalReadingStatsSettings = compileFunction(functionSource("openV3LocalReadingStatsSettings"));
  const runtimeNavigate = vi.fn(async (_reader: unknown, _token: string, _progress: boolean) => true);
  const reflowV3OriginalReader = vi.fn(async (): Promise<void> => {});
  const reflowDeps = {
    ...helpers, createReaderSettingsUi, createEpubNotePreviewUi, findEpubNotePreviewTarget, createLocalReadingStatsUi,
    retryV3LocalReadingStats, openV3LocalReadingStatsSettings,
    READER_STYLE_KEYS, uiText, icon, v3ReaderIcon: icon, resolveReaderTheme: () => palette, getIntlLocale: () => "en",
    setV3ReaderStatus: status, reflowV3OriginalReader,
    getV3ReflowAnchor: compileFunction(functionSource("getV3ReflowAnchor"), {
      captureV3ReflowPoint: compileFunction(functionSource("captureV3ReflowPoint"), {
        v3ReaderTextViewport: compileFunction(functionSource("v3ReaderTextViewport")), visibleReaderTextPoint,
        v3SelectionFromRange: compileFunction(functionSource("v3SelectionFromRange"), { captureV3Selection }),
      }),
    }),
    navigateV3RuntimeTarget: runtimeNavigate,
    reflowV3ReaderPages: vi.fn(),
  };
  const openSettings = compileFunction(functionSource("openV3ReaderSettings"), reflowDeps);
  const openNote = compileFunction(functionSource("openV3BookNotePreview"), reflowDeps);
  plugin._openV3LocalReadingStats = compileFunction(methodSource("_openV3LocalReadingStats"), reflowDeps).bind(plugin);
  plugin._openV3LibraryReadingStats = compileFunction(methodSource("_openV3LibraryReadingStats"), reflowDeps).bind(plugin);
  plugin._closeV3LocalReadingStats = compileFunction(methodSource("_closeV3LocalReadingStats"), reflowDeps).bind(plugin);
  plugin._disposeV3LocalReadingStats = compileFunction(methodSource("_disposeV3LocalReadingStats"), reflowDeps).bind(plugin);
  const settingsAction = compileFunction(`(${readerAction("settings")})`, { reader, openV3ReaderSettings: openSettings }) as () => void;
  const noteDispatcher: (event: { target: Node }) => boolean = compileFunction(
    `(${readerUiProperty("onObjectClick").getText(file)})`, { reader, openV3BookNotePreview: openNote });
  const cleanup = () => {
    reader._v3SettingsUi?.dispose(); reader._v3SettingsUi = null;
    reader._v3NotePreview?.dispose(); reader._v3NotePreview = null;
    plugin._disposeV3LocalReadingStats?.();
    for (const panel of owner.panels) panel.dispose(); owner.panels.clear(); reader._v3StatsPanel = null;
    if (reader._readerUiOverlay) helpers.releaseV3ReaderOverlay(reader, undefined, false);
    surfaces.dispose(); root.remove();
  };
  const record = { root, toolbar, menuButton, area, flow, reference, reader, readerUi, plugin, host, owner, active, helpers, surfaces,
    openSettings, openNote, settingsAction, noteDispatcher, runtimeNavigate, reflowV3OriginalReader, status, cleanup };
  fixtures.add(record); return record;
}

function installHostLifecycleMethods(f: ReturnType<typeof makeReaderFixture>, factory: (options: any) => ReturnType<typeof makeLocalStatsHost>,
  requireApiVersion = vi.fn((version: string) => version === "1.8.7")) {
  const { plugin } = f;
  plugin.app = f.reader.app;
  const createHost = vi.fn(factory);
  const getHost = compileFunction(methodSource("_getV3LocalReadingStats"), {
    createLocalReadingStatsHost: createHost, isStableId, requireApiVersion,
  }).bind(plugin);
  const disposeHost = compileFunction(methodSource("_disposeV3LocalReadingStats"), {
    ...f.helpers, createReaderSettingsUi, createEpubNotePreviewUi, findEpubNotePreviewTarget,
    createLocalReadingStatsUi, READER_STYLE_KEYS, uiText: (key: string) => key, v3ReaderIcon: (element: HTMLElement, name: string) => { element.dataset.icon = name; },
    resolveReaderTheme: () => palette, getIntlLocale: () => "en", setV3ReaderStatus: vi.fn(),
    navigateV3RuntimeTarget: vi.fn(), reflowV3ReaderPages: vi.fn(),
  }).bind(plugin);
  plugin._getV3LocalReadingStats = getHost;
  plugin._disposeV3LocalReadingStats = disposeHost;
  return { createHost, getHost, disposeHost, requireApiVersion };
}

function installLocalStats(reader: any, host: ReturnType<typeof makeLocalStatsHost>, options: {
  ready?: boolean; presentation?: boolean; active?: boolean; modal?: boolean; focused?: boolean; visible?: boolean;
} = {}) {
  const capturedToken = reader._v3Token, capturedSession = reader._v3Session;
  const isV3ReaderMode = compileFunction(functionSource("isV3ReaderMode"), { V3_VIEW_TYPE: "ob-ebook-reader" });
  const readerContentReady = compileFunction(functionSource("readerContentReady"), { isV3ReaderMode });
  const v3HostIsCurrent = reader._v3HostIsCurrent || compileFunction(functionSource("v3HostIsCurrent"));
  const registrations: any[] = [], detach = vi.fn();
  host.registerReader.mockImplementation((registration: any) => { registrations.push(registration); return detach; });
  reader._v3HostIsCurrent = v3HostIsCurrent;
  reader.plugin._getV3LocalReadingStats = vi.fn(() => host);
  reader._v3PresentationReady = options.presentation === false ? null : {
    session: capturedSession, hostToken: capturedToken, generation: capturedSession.currentGeneration,
  };
  reader._v3Loading.ui.active = false;
  if (options.ready === false) reader._v3Sections = null;
  else reader._v3Sections = [{ sourceHref: "OPS/chapter.xhtml", nodes: [] }];
  const documentFocus = vi.spyOn(reader.contentEl.ownerDocument, "hasFocus").mockReturnValue(options.focused !== false);
  vi.spyOn(reader.contentEl, "getClientRects").mockReturnValue(options.visible === false ? [] : [{ width: 800, height: 600 } as DOMRect]);
  if (options.modal) { reader.leaf = null; reader.plugin._openReaderModal = reader; }
  else { reader.leaf = { view: reader }; reader.plugin._openReaderModal = null; reader.app.workspace.activeLeaf = options.active === false ? null : reader.leaf; }
  class TestMutationObserver {
    observe = vi.fn(); disconnect = vi.fn();
    constructor(_callback: MutationCallback) { observers.push(this); }
  }
  const observers: TestMutationObserver[] = [];
  const install = compileFunction(functionSource("installV3LocalReadingStats"), {
    v3HostIsCurrent, isV3ReaderMode, readerContentReady, MutationObserver: TestMutationObserver,
    crypto: { randomUUID: vi.fn().mockReturnValue(`session-${registrations.length + 1}`) },
  });
  install(reader);
  const registration = registrations.at(-1);
  return { registration, registrations, observers, documentFocus, detach, install };
}

function installSyntheticRangeGeometry(firstVisibleEnd = 10, visibleSectionIndex = 1) {
  // Deterministic DOM Range geometry for source-logic tests only; this is not Chromium or Obsidian visual evidence.
  const prototype = Object.getPrototypeOf(document.createRange()) as object;
  const original = Object.getOwnPropertyDescriptor(prototype, "getClientRects");
  const geometry = vi.fn(function(this: Range) {
    const element = this.startContainer.nodeType === 1 ? this.startContainer as Element : this.startContainer.parentElement;
    if (this.endOffset < firstVisibleEnd || element?.closest("section[data-section-index]")?.getAttribute("data-section-index") !== String(visibleSectionIndex)) return [];
    return [{ left: 0, right: 120, top: 20, bottom: 40, width: 120, height: 20 } as DOMRect];
  });
  Object.defineProperty(prototype, "getClientRects", { configurable: true, value: geometry });
  rangeGeometryCleanup.push(() => {
    if (original) Object.defineProperty(prototype, "getClientRects", original);
    else Reflect.deleteProperty(prototype, "getClientRects");
  });
  return geometry;
}

function makeReflowHarness() {
  const f = makeReaderFixture();
  const preceding = { kind: "element" as const, tag: "p" as const, children: [{ kind: "text" as const, text: "preceding section should not win" }] };
  const content = { kind: "element" as const, tag: "p" as const, children: [{ kind: "text" as const, text: "zero one two three four" }] };
  const sections = [
    { sourceHref: "OPS/chapter.xhtml", text: "preceding section should not win", nodes: [preceding] },
    { sourceHref: "OPS/chapter.xhtml", text: "zero one two three four", nodes: [content] },
  ];
  renderG2Content(f.flow, sections);
  f.reader._v3Sections = sections;
  f.reader._v3PresentationReady = { session: f.reader._v3Session, hostToken: f.reader._v3Token, generation: 3 };
  f.reader.pager.clip.getBoundingClientRect = vi.fn(() => ({ top: 10, bottom: 110, left: 0, right: 800, width: 800, height: 100 }));
  Object.defineProperty(f.area, "clientWidth", { configurable: true, value: 800 });
  const rangeGeometry = installSyntheticRangeGeometry();
  const visibleReaderTextPointPort = vi.fn((flow: HTMLElement, clip: HTMLElement) => visibleReaderTextPoint(flow, clip));
  const v3SelectionFromRange = compileFunction(functionSource("v3SelectionFromRange"), { captureV3Selection });
  const capturePoint = compileFunction(functionSource("captureV3ReflowPoint"), {
    v3ReaderTextViewport: compileFunction(functionSource("v3ReaderTextViewport")),
    visibleReaderTextPoint: visibleReaderTextPointPort, v3SelectionFromRange,
  });
  const getAnchor = compileFunction(functionSource("getV3ReflowAnchor"), { captureV3ReflowPoint: capturePoint });
  const geometryPort = vi.fn((_range: Range) => ({ top: 150, bottom: 170, left: 4, right: 80, width: 76, height: 20 }));
  const scrollPort = vi.fn((_reader: unknown, action: () => void) => action());
  const updatePage = vi.fn();
  const applyLocator = compileFunction(functionSource("applyV3LocatorResolution"), {
    buildSectionTextMap, rangeForEpubTextLocation, EPUB_TEXT_NORMALIZATION,
    v3LocatorRangeRect: geometryPort, suppressV3ProgrammaticScroll: scrollPort,
    updateV3ReaderPageUI: updatePage, jumpV3ReaderSection: vi.fn(),
  });
  const applyPoint = compileFunction(functionSource("applyV3ReflowPoint"), {
    applyV3LocatorResolution: applyLocator, buildSectionTextMap, rangeForEpubTextLocation, EPUB_TEXT_NORMALIZATION,
    v3LocatorRangeRect: geometryPort, suppressV3ProgrammaticScroll: scrollPort, updateV3ReaderPageUI: updatePage,
  });
  return { ...f, sections, rangeGeometry, visibleReaderTextPointPort, capturePoint, getAnchor, applyPoint, applyLocator,
    geometryPort, scrollPort, updatePage };
}

describe("production main.js local reading statistics host gates", () => {
  it("requires the captured live token/session and ready presentation before publishing a reader state", () => {
    const f = makeReaderFixture();
    const installed = installLocalStats(f.reader, f.host);
    const state = installed.registration.getState;
    expect(state()).toEqual({ ready: true, normal: true, active: true, visible: true, blocked: false });

    const token = f.reader._v3Token, session = f.reader._v3Session;
    f.reader._v3Token = { id: "replacement-token" };
    expect(state()).toMatchObject({ ready: false, normal: false, active: false, visible: false });
    f.reader._v3Token = token;

    f.reader._v3Session = { ...session };
    expect(state()).toMatchObject({ ready: false, normal: false, active: false, visible: false });
    f.reader._v3Session = session;

    f.reader._v3PresentationReady = { session, hostToken: {}, generation: 3 };
    expect(state()).toMatchObject({ ready: false, normal: true, active: true, visible: true });
    f.reader._v3PresentationReady = { session: {}, hostToken: token, generation: 3 };
    expect(state().ready).toBe(false);
    f.reader._v3PresentationReady = { session, hostToken: token, generation: 2 };
    expect(state().ready).toBe(false);

    f.reader._v3PresentationReady = { session, hostToken: token, generation: 3 };
    f.reader._v3Loading.ui.active = true;
    expect(state().ready).toBe(false);
    f.reader._v3Loading.ui.active = false;
    f.reader._v3Sections = null;
    expect(state().ready).toBe(false);
    session.isCurrent.mockReturnValue(false);
    expect(state()).toMatchObject({ ready: false, normal: false, active: false, visible: false });
  });

  it("checks the actual active leaf or modal, document focus, visibility, and every reader overlay blocker", () => {
    const f = makeReaderFixture();
    const installed = installLocalStats(f.reader, f.host);
    const state = installed.registration.getState;
    const lightweightPopup = document.createElement("div"); lightweightPopup.className = "obe-hl-popup obe-hl-popup-on";
    f.reader.hlPopup = lightweightPopup; f.root.append(lightweightPopup);
    expect(state().blocked).toBe(false);
    const leaf = f.reader.leaf;
    f.reader.app.workspace.activeLeaf = null;
    expect(state().active).toBe(false);
    f.reader.app.workspace.activeLeaf = { view: f.reader };
    expect(state().active).toBe(false);

    f.reader.leaf = null;
    f.plugin._openReaderModal = f.reader;
    expect(state().active).toBe(true);
    f.plugin._openReaderModal = {};
    expect(state().active).toBe(false);
    f.reader.leaf = leaf;
    f.plugin._openReaderModal = null;
    f.reader.app.workspace.activeLeaf = leaf;
    installed.documentFocus.mockReturnValue(false);
    expect(state().active).toBe(false);
    installed.documentFocus.mockReturnValue(true);
    const rects = vi.spyOn(f.root, "getClientRects");
    rects.mockReturnValue([] as unknown as DOMRectList);
    expect(state().visible).toBe(false);
    rects.mockReturnValue([{ width: 800, height: 600 } as DOMRect] as unknown as DOMRectList);
    expect(state().visible).toBe(true);

    const veil = document.createElement("div"); veil.dataset.readerUi = "menu-veil";
    const bookWideQuery = vi.spyOn(f.root, "querySelector");
    expect(state().blocked).toBe(false);
    expect(bookWideQuery).not.toHaveBeenCalled(); // Called during each accepted turn: never search the book for the Reader menu.
    const blockers: Array<() => void> = [
      () => { f.reader._readerUiCloseRequest = true; },
      () => { f.reader._readerUiOverlay = { kind: "settings" }; },
      () => { f.reader.panelOpen = "toc"; },
      () => { f.root.append(veil); },
      () => { f.owner.panels.add({}); },
      () => { f.plugin._v3BackupRestoreDialog = {}; },
    ];
    for (const block of blockers) {
      block();
      expect(state().blocked).toBe(true);
      f.reader._readerUiCloseRequest = false; f.reader._readerUiOverlay = null; f.reader.panelOpen = null;
      veil.remove(); f.owner.panels.clear(); f.plugin._v3BackupRestoreDialog = null;
    }
  });

  it("detaches an older registration and observer on replacement, then disposes the live reader bridge", async () => {
    const f = makeReaderFixture();
    const installed = installLocalStats(f.reader, f.host);
    const priorDetach = f.reader._v3StatsDetach, oldObserver = installed.observers[0];
    const previousActivity = f.reader._v3StatsActivity;
    installed.install(f.reader);
    expect(installed.registrations).toHaveLength(2);
    expect(installed.detach).toHaveBeenCalledOnce();
    expect(oldObserver.disconnect).toHaveBeenCalledOnce();
    expect(f.reader._v3StatsActivity).not.toBe(previousActivity);
    expect(f.reader._v3StatsDetach).not.toBe(priorDetach);

    const currentObserver = installed.observers[1];
    f.plugin._disposeV3LocalReadingStats();
    await f.plugin._v3LocalStatsRetirement;
    expect(installed.detach).toHaveBeenCalledTimes(2);
    expect(currentObserver.disconnect).toHaveBeenCalledOnce();
    expect(f.reader._v3StatsDetach).toBeNull();
    expect(f.reader._v3StatsActivity).toBeNull();
    expect(f.host.dispose).toHaveBeenCalledOnce();
  });

  it("forwards successive main-plugin owner retirements through startAfter when replacing workspace hosts", async () => {
    const f = makeReaderFixture();
    let releaseFirst!: () => void;
    const firstDispose = new Promise<void>(resolve => { releaseFirst = resolve; });
    f.host.dispose = vi.fn(() => firstDispose.then(() => true));
    const created: ReturnType<typeof makeLocalStatsHost>[] = [];
    const methods = installHostLifecycleMethods(f, (options) => {
      const host = makeLocalStatsHost();
      host.dispose = vi.fn(() => Promise.resolve(options.startAfter).then(() => true));
      created.push(host); return host;
    });

    expect(methods.getHost()).toBe(f.host);
    expect(methods.createHost).not.toHaveBeenCalled();
    f.plugin._v3WorkspaceId = f.plugin._v3ExpectedWorkspaceId = "replacement_workspace";
    const second = methods.getHost();
    expect(second).toBe(created[0]);
    expect(f.host.dispose).toHaveBeenCalledOnce();
    const firstRetirement = f.plugin._v3LocalStatsRetirement;
    expect(methods.createHost).toHaveBeenNthCalledWith(1, expect.objectContaining({
      workspaceKey: "replacement_workspace", startAfter: firstRetirement, requireApiVersion: methods.requireApiVersion,
    }));
    expect(methods.requireApiVersion).not.toHaveBeenCalled();

    f.plugin._v3WorkspaceId = f.plugin._v3ExpectedWorkspaceId = "third_workspace";
    expect(methods.getHost()).toBe(created[1]);
    const secondRetirement = f.plugin._v3LocalStatsRetirement;
    expect(methods.createHost).toHaveBeenNthCalledWith(2, expect.objectContaining({
      workspaceKey: "third_workspace", startAfter: secondRetirement, requireApiVersion: methods.requireApiVersion,
    }));
    let secondFinished = false; void firstRetirement.then(() => { secondFinished = true; });
    await Promise.resolve(); expect(secondFinished).toBe(false);
    releaseFirst();
    await secondRetirement;
    expect(secondFinished).toBe(true);
  });
});

describe("production Reader overlay and statistics wiring", () => {
  it("opens only the panel contained by a requested root and disposes the remaining owner resources", async () => {
    const f = makeReaderFixture(), otherRoot = document.createElement("section");
    document.body.append(otherRoot);
    f.menuButton.focus();
    expect(f.plugin._openV3LocalReadingStats(f.root, f.reader, null, { surfaceHost: f.surfaces.surfaceHost })).toBe(true);
    const readerPanel = f.reader._v3StatsPanel;
    expect(readerPanel).toBeTruthy();
    expect(readerPanel.element.closest('.modal-container[data-library-panel="stats"]')).not.toBeNull();
    expect(readerPanel.element.classList.contains("obe-reading-stats-native-content")).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-overlay")).toBeNull();
    expect(f.plugin._openV3LocalReadingStats(otherRoot)).toBe(false);
    const surfaces = createLibrarySurfaceHostFixture(otherRoot);
    const libraryScope = { surfaceHost: surfaces.surfaceHost, isCurrent: () => otherRoot.isConnected };
    expect(f.plugin._openV3LibraryReadingStats(otherRoot, null, libraryScope)).toBe(true);
    const otherPanel = [...f.owner.panels].find((panel) => panel !== readerPanel)!;
    expect(f.owner.panels.size).toBe(2);

    f.plugin._closeV3LocalReadingStats(f.root);
    expect(readerPanel.element.isConnected).toBe(false);
    expect(f.reader._v3StatsPanel).toBeNull();
    expect(f.reader._readerUiOverlay).toBeNull();
    expect(f.owner.panels.has(otherPanel)).toBe(true);
    expect(otherPanel.element.isConnected).toBe(true);

    // Library teardown may disconnect its root before calling the root-scoped close.
    otherRoot.remove();
    f.plugin._closeV3LocalReadingStats(otherRoot);
    expect(f.owner.panels.has(otherPanel)).toBe(false);
    expect(otherPanel.element.parentElement).toBeNull();

    document.body.append(otherRoot);
    expect(f.plugin._openV3LibraryReadingStats(otherRoot, null, libraryScope)).toBe(true);
    const globalPanel = [...f.owner.panels][0];
    f.plugin._closeV3LocalReadingStats();
    expect(f.owner.panels.size).toBe(0);
    expect(globalPanel.element.parentElement).toBeNull();
    expect(surfaces.modalContainers()).toHaveLength(0);
    surfaces.dispose();
    expect(f.host.refresh).toHaveBeenCalled();

    f.reader._v3StatsDetach = vi.fn();
    expect(f.plugin._openV3LocalReadingStats(f.root, f.reader, null, { surfaceHost: f.surfaces.surfaceHost })).toBe(true);
    f.plugin._disposeV3LocalReadingStats();
    await f.plugin._v3LocalStatsRetirement;
    expect(f.plugin._v3LocalStats).toBeNull();
    expect(f.owner.unsubscribe).toHaveBeenCalledOnce();
    expect(f.reader._v3StatsDetach).toBeNull();
    expect(f.reader._v3StatsPanel).toBeNull();
    expect(f.reader._readerUiOverlay).toBeNull();
    expect(f.owner.panels.size).toBe(0);
    expect(f.host.dispose).toHaveBeenCalledOnce();
  });

  it("uses the mobile SDK sheet, restricts down-swipes to the visible title, and cancels edits there", () => {
    const f = makeReaderFixture(true); f.menuButton.focus();
    expect(f.plugin._openV3LocalReadingStats(f.root, f.reader, null, { surfaceHost: f.surfaces.surfaceHost })).toBe(true);
    const modal = f.surfaces.modalContainers()[0], panel = modal.querySelector<HTMLElement>(".obe-reading-stats-native-content")!;
    expect(modal.classList.contains("obe-g2-library-sheet-host")).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-overlay")).toBeNull();
    const installed = installLocalStats(f.reader, f.host);
    expect(installed.registration.getState().blocked).toBe(true);
    swipeDown(panel.querySelector<HTMLElement>(".obe-reading-stats-body")!);
    expect(f.surfaces.modalContainers()).toHaveLength(1);
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-goal")!.click();
    expect(modal.querySelector(".modal")?.getAttribute("aria-label")).toBe("Daily goal");
    const input = panel.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "45"; input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    swipeDown(panel.querySelector<HTMLElement>(".obe-reading-stats-heading")!);
    expect(modal.querySelector(".modal")?.getAttribute("aria-label")).toBe("Reading statistics");
    expect(f.surfaces.modalContainers()).toHaveLength(1);
    expect(panel.querySelector(".obe-reading-stats-input")).toBeNull();
    expect(f.owner.panels.size).toBe(1); expect(f.host.stats.saveGoal).not.toHaveBeenCalled();
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-close")!.click();
    expect(f.surfaces.modalContainers()).toHaveLength(0);
    expect(f.owner.panels.size).toBe(0); expect(f.reader._readerUiOverlay).toBeNull();
    expect(installed.registration.getState().blocked).toBe(false);
    expect(document.activeElement).toBe(f.menuButton);
    installed.detach(); installed.observers.forEach(observer => observer.disconnect());
  });

  it("opens appearance/layout settings without acquiring the statistics host", () => {
    const f = makeReaderFixture();
    const stats = vi.spyOn(f.plugin, "_getV3LocalReadingStats");
    f.settingsAction();
    const settings = f.reader._v3SettingsUi;
    expect(Array.from(settings.panel.querySelectorAll('[role="tab"]'), (tab: Element) => tab.textContent)).toEqual(["Appearance", "Layout"]);
    expect(stats).not.toHaveBeenCalled();
  });

  it("does not expose Retry while a started reflow is still pending after save failure", async () => {
    const f = makeReaderFixture(), layout = deferred<void>(), saving = deferred<void>();
    f.plugin.saveAll = vi.fn().mockImplementationOnce(() => saving.promise)
      .mockImplementation(async () => { throw new Error("save-failed"); });
    f.reflowV3OriginalReader.mockImplementationOnce(() => layout.promise);
    f.settingsAction();
    const settings = f.reader._v3SettingsUi;
    settings.panel.querySelector('[data-setting="lineHeight"][data-value="2.1"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const firstAttempt = settings.whenSettled();
    let firstAttemptSettled = false;
    void firstAttempt.then(() => { firstAttemptSettled = true; });
    expect(f.plugin.saveAll).toHaveBeenCalledOnce();
    expect(f.reflowV3OriginalReader).toHaveBeenCalledOnce();

    try {
      saving.reject(new Error("save-failed"));
      for (let turn = 0; turn < 6; turn++) await Promise.resolve();
      (settings.panel.querySelector(".obe-reader-settings-retry") as HTMLButtonElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect({ layoutAttempts: f.reflowV3OriginalReader.mock.calls.length, firstAttemptSettled })
        .toEqual({ layoutAttempts: 1, firstAttemptSettled: false });
    } finally {
      layout.resolve();
      await settings.whenSettled();
    }
  });

  it("routes the actual noteref dispatcher to a safe preview; Close is inert and only explicit Go navigates", async () => {
    const f = makeReaderFixture();
    const stats = installLocalStats(f.reader, f.host);
    expect(stats.registration.getState().blocked).toBe(false);
    expect(f.noteDispatcher({ target: f.reference })).toBe(true);
    expect(stats.registration.getState().blocked).toBe(true);
    let note = f.reader._v3NotePreview;
    expect(note).toBeTruthy();
    expect(f.reader._readerUiOverlay).toMatchObject({ kind: "book-note", root: note.element });
    expect(note.panel.querySelector(".obe-epub-note-copy")?.textContent).toContain("Authored note body");
    expect(f.runtimeNavigate).not.toHaveBeenCalled();

    note.panel.querySelector(".obe-epub-note-close")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.runtimeNavigate).not.toHaveBeenCalled();
    expect(f.reader._v3NotePreview).toBeNull();
    expect(f.reader._readerUiOverlay).toBeNull();
    expect(stats.registration.getState().blocked).toBe(false);
    expect(document.activeElement).toBe(f.reference);

    expect(f.noteDispatcher({ target: f.reference })).toBe(true);
    note = f.reader._v3NotePreview;
    f.runtimeNavigate.mockResolvedValueOnce(false);
    note.panel.querySelector(".obe-epub-note-go")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.waitFor(() => expect(f.runtimeNavigate).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(note.panel.querySelector('[role="alert"]')?.textContent).toContain("Could not open"));
    expect(f.runtimeNavigate).toHaveBeenCalledWith(f.reader, NOTE_TOKEN, true);
    expect(f.reader._v3NotePreview).toBe(note);
    expect(f.reader._readerUiOverlay).toMatchObject({ kind: "book-note", root: note.element });

    note.panel.querySelector(".obe-epub-note-go")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.waitFor(() => expect(f.runtimeNavigate).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.reader._v3NotePreview).toBeNull());
    expect(f.reader._readerUiOverlay).toBeNull();
  });
});

describe("production Reader reflow locator wiring", () => {
  it("captures and reapplies the canonical UTF-16 visible point for the same section without resolving or saving", () => {
    const f = makeReflowHarness();
    const point = f.capturePoint(f.reader);
    expect(f.visibleReaderTextPointPort).toHaveBeenCalledWith(f.flow, f.reader.pager.clip);
    expect(f.rangeGeometry).toHaveBeenCalled();
    expect(point).toMatchObject({ status: "exact", payload: { sectionIndex: 1, href: "OPS/chapter.xhtml" } });
    expect(point.payload.start).toBe(9);
    expect(point.payload.end).toBe(9);
    expect(f.reader._v3Session.resolveLocator).not.toHaveBeenCalled();

    expect(f.applyPoint(f.reader, point)).toBe(true);
    expect(f.geometryPort).toHaveBeenCalledOnce();
    expect(f.scrollPort).toHaveBeenCalledOnce();
    expect(f.reader.pager.clip.scrollTop).toBe(180);
    expect(f.reader.pager.spread).toBe(1);
    expect(f.updatePage).toHaveBeenCalledWith(f.reader, 1, 8);
    expect(f.reader.pager.jumpTo).not.toHaveBeenCalled();
    expect(f.reader._v3Session.resolveLocator).not.toHaveBeenCalled();
    expect(f.plugin.saveAll).not.toHaveBeenCalled();
  });

  it("lets a locator navigation accepted during layout beat the captured visible point without a position write", async () => {
    const f = makeReflowHarness();
    const point = f.capturePoint(f.reader);
    expect(point?.payload).toMatchObject({ sectionIndex: 1, href: "OPS/chapter.xhtml", start: 9, end: 9 });
    f.geometryPort.mockReturnValueOnce({ top: 260, bottom: 280, left: 4, right: 80, width: 76, height: 20 });
    const layoutNavigation = { hostToken: f.reader._v3Token, session: f.reader._v3Session,
      generation: 3, intentToken: 0, kind: "previous" };
    f.reader._v3LayoutNavigation = layoutNavigation;
    let finishLayout!: (layout: [number, number]) => void;
    const buildPages = vi.fn(() => new Promise<[number, number]>(resolve => { finishLayout = resolve; }));
    const applyLocator = f.applyLocator, applyResolution = vi.fn((reader: any, resolution: any) => applyLocator(reader, resolution));
    const releaseVeil = vi.fn(), hidePopup = f.reader._hideHlPopup;
    const isV3ReaderMode = compileFunction(functionSource("isV3ReaderMode"), { V3_VIEW_TYPE: "ob-ebook-reader" });
    const readerContentReady = compileFunction(functionSource("readerContentReady"), { isV3ReaderMode });
    const v3HostIsCurrent = compileFunction(functionSource("v3HostIsCurrent"));
    const reflow = compileFunction(functionSource("reflowV3OriginalReader"), { reflowDestination,
      readerContentReady, getV3ReflowAnchor: f.getAnchor, v3HostIsCurrent,
      clearFoundIn: vi.fn(), beginV3ReaderReflowVeil: vi.fn(() => releaseVeil), buildV3ReaderPages: buildPages,
      applyV3LocatorResolution: applyResolution, applyV3ReflowPoint: f.applyPoint,
      suppressV3ProgrammaticScroll: f.scrollPort, updateV3ReaderPageUI: f.updatePage,
      buildV3ReaderTocPanel: vi.fn(), markFoundIn: vi.fn(), renderV3HighlightMarks: vi.fn(async () => undefined),
      refreshV3BookmarksPanel: vi.fn(), buildV3ContentsHighlights: vi.fn(),
    });

    const pending = reflow(f.reader);
    expect(buildPages).toHaveBeenCalledOnce();
    const locatorResolution = { status: "exact", payload: { sectionIndex: 1, href: "OPS/chapter.xhtml", start: 4, end: 8 } };
    f.reader._v3LayoutNavigation = { hostToken: f.reader._v3Token, session: f.reader._v3Session,
      generation: 3, intentToken: 0, kind: "locator", resolution: locatorResolution };
    finishLayout([0, 8]);
    await pending;

    expect(applyResolution).toHaveBeenCalledWith(f.reader, locatorResolution, undefined, undefined);
    expect(f.geometryPort).toHaveBeenCalledOnce();
    expect(f.reader.pager.jumpTo).not.toHaveBeenCalled();
    expect(f.reader.pager.clip.scrollTop).toBe(290);
    expect(f.reader.pager.spread).toBe(2);
    expect(f.reader._v3Session.resolveLocator).not.toHaveBeenCalled();
    expect(f.plugin.saveAll).not.toHaveBeenCalled();
    expect(releaseVeil).toHaveBeenCalledOnce();
    expect(f.reader._hideHlPopup).toBe(hidePopup);
    expect(f.visibleReaderTextPointPort).toHaveBeenCalledTimes(2);
  });

  it("does not reapply the captured point after a newer locator intent already navigated", async () => {
    const f = makeReflowHarness();
    const initialNavigation = { hostToken: f.reader._v3Token, session: f.reader._v3Session,
      generation: 3, intentToken: 0, kind: "previous" };
    f.reader._v3LayoutNavigation = initialNavigation;
    let finishLayout!: (layout: [number, number]) => void;
    const buildPages = vi.fn(() => new Promise<[number, number]>(resolve => { finishLayout = resolve; }));
    const applyPoint = vi.fn((reader: any, point: any) => f.applyPoint(reader, point));
    const applyResolution = vi.fn((reader: any, resolution: any) => f.applyLocator(reader, resolution));
    const releaseVeil = vi.fn();
    const isV3ReaderMode = compileFunction(functionSource("isV3ReaderMode"), { V3_VIEW_TYPE: "ob-ebook-reader" });
    const reflow = compileFunction(functionSource("reflowV3OriginalReader"), { reflowDestination,
      readerContentReady: compileFunction(functionSource("readerContentReady"), { isV3ReaderMode }),
      getV3ReflowAnchor: f.getAnchor, v3HostIsCurrent: compileFunction(functionSource("v3HostIsCurrent")),
      clearFoundIn: vi.fn(), beginV3ReaderReflowVeil: vi.fn(() => releaseVeil), buildV3ReaderPages: buildPages,
      applyV3LocatorResolution: applyResolution, applyV3ReflowPoint: applyPoint,
      suppressV3ProgrammaticScroll: f.scrollPort, updateV3ReaderPageUI: f.updatePage,
      buildV3ReaderTocPanel: vi.fn(), markFoundIn: vi.fn(), renderV3HighlightMarks: vi.fn(async () => undefined),
      refreshV3BookmarksPanel: vi.fn(), buildV3ContentsHighlights: vi.fn(),
    });

    const pending = reflow(f.reader);
    const resolution = { status: "exact", payload: { sectionIndex: 1, href: "OPS/chapter.xhtml", start: 4, end: 8 } };
    f.reader._v3IntentToken = 1;
    f.reader._v3LayoutNavigation = { hostToken: f.reader._v3Token, session: f.reader._v3Session,
      generation: 3, intentToken: 1, kind: "locator", resolution };
    f.geometryPort.mockReturnValueOnce({ top: 260, bottom: 280, left: 4, right: 80, width: 76, height: 20 });
    expect(f.applyLocator(f.reader, resolution)).toBe(true);
    finishLayout([0, 8]);
    await pending;

    expect(f.reader.pager.jumpTo).not.toHaveBeenCalled();
    expect(f.reader.pager.clip.scrollTop).toBe(290);
    expect(f.reader.pager.spread).toBe(2);
    expect(applyResolution).not.toHaveBeenCalled();
    expect(applyPoint).not.toHaveBeenCalled();
    expect(f.reader._v3Session.resolveLocator).not.toHaveBeenCalled();
    expect(f.plugin.saveAll).not.toHaveBeenCalled();
    expect(releaseVeil).toHaveBeenCalledOnce();
  });

  it("refreshes the reader position button back to enabled when loading overlay disposes", async () => {
    const { createReaderUi } = await import("../../src/reader-ui");
    const root = document.createElement("div"), area = document.createElement("div");
    const title = document.createElement("div"), page = document.createElement("span"), percent = document.createElement("span");
    root.className = "obe-reader-v2";
    root.append(title, area, page, percent);
    document.body.append(root);
    const clip = document.createElement("div"); clip.className = "obe-clip";
    const flow = document.createElement("div"); flow.className = "obe-flow";
    clip.append(flow); area.append(clip);

    let loadingActive = true;
    const reader: any = {
      contentEl: root,
      areaEl: area,
      pager: { spread: 0, total: 21, scrollMode: false, flow },
      plugin: {},
      _v3Closing: false,
      _v3Loading: {
        disposed: false,
        layouts: new Set(),
        reader: null as any,
        plugin: null as any,
        ui: { get active() { return loadingActive; }, dispose: () => { loadingActive = false; } },
      },
      _readerUi: null as any,
    };
    reader._v3Loading.reader = reader;
    reader._v3Loading.plugin = reader.plugin;
    reader.plugin._v3ReaderLoading = reader._v3Loading;

    reader._readerUi = createReaderUi({
      root,
      area,
      title,
      page,
      percent,
      uiText: key => key,
      icon: () => {},
      actions: [],
      getPosition: () => ({
        current: 0,
        total: 21,
        scrollMode: false,
        navMode: "click",
        ready: !reader._v3Loading?.ui.active && !reader.plugin._v3ReaderLoading?.ui.active,
      }),
      requestPage: vi.fn(),
      navigate: vi.fn(),
      onObjectClick: () => false,
      clearSelection: () => {},
      onSelectionGesture: () => {},
      requestClose: vi.fn(),
      isCurrent: () => true,
      isProgrammaticScroll: () => false,
    });
    reader._readerUi.bindClip(clip);
    reader._readerUi.setVisible(true);
    reader._readerUi.refresh("page");

    expect(reader._readerUi.positionButton.textContent).toContain("1 / 21");
    expect(reader._readerUi.positionButton.disabled).toBe(true);

    const disposeV3ReaderLoading = compileFunction(functionSource("disposeV3ReaderLoading"));
    disposeV3ReaderLoading(reader._v3Loading);

    expect(reader._v3Loading).toBeNull();
    expect(reader.plugin._v3ReaderLoading).toBeNull();
    expect(reader._readerUi.positionButton.disabled).toBe(false);
    reader._readerUi.dispose();
  });

});
