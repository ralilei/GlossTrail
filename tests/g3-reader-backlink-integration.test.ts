import { reflowDestination } from "../src/reader-continuation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import JSZip from "jszip";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { applyEpubPresentation } from "../src/epub-presentation";
import { readReaderPreferences } from "../src/reader-settings";
import { uiText as actualUiText } from "../src/i18n";
import { createV3CompositionInput } from "../src/data/v3-composition-input";
import { isJsonObject, EPUB_TEXT_NORMALIZATION, type OperationContext, type JsonObject } from "../src/data/contracts";
import { createBookNoteBacklinkV3, parseBookNoteBacklinkParamsV3 } from "../src/data/book-note-backlink-v3";
import { readingStateCopyProtectionDetail, readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { createV3Runtime } from "../src/data/v3-runtime";
import { V3ReaderSession } from "../src/data/reader-session";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { createReaderUi, visibleReaderTextPoint } from "../src/reader-ui";
import { Paginator } from "../src/reader-layout/paginator";
import { combinedRuntimeSource as mainSource, extractRuntimeClassMethod } from "./helpers/runtime-sources";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { readerLoadingSdkDom, realV3ReaderLoadingBindings, v3ReaderLoadingAstSources } from "./helpers/v3-reader-loading-ast";

const sourceFile = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const timestamp = "2026-10-04T00:00:00.000Z";
const workspaceId = "backlink-integration-workspace";
const platform = { kind: "desktop" as const, subscribeLifecycle: () => () => undefined };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fixtureBody = '<p>Opening paragraph appears here.</p><p>Backlink target quote is unique.</p><p>Final paragraph remains in place.</p>';
const targetQuote = "Backlink target quote is unique.";
const secondQuote = "Final paragraph remains in place.";
const testSettings = { fontFamily: "georgia", fontSize: 18, lineHeight: 1.6, columns: "1", readMode: "pages", vAlign: "top" };

function functionSource(name: string): string {
  const declaration = sourceFile.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!declaration) throw new Error(`missing source function ${name}`);
  return declaration.getText(sourceFile);
}

function methodSource(className: string, name: string): string {
  return extractRuntimeClassMethod(sourceFile, className, name);
}

function registeredProtocolCallback(scheme: string): string {
  let callback = "";
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "registerObsidianProtocolHandler"
      && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === scheme && node.arguments[1]) {
      callback = node.arguments[1].getText(sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!callback) throw new Error(`missing registered protocol callback ${scheme}`);
  return callback;
}

function registeredCallback(v3Open: (plugin: any, params: unknown) => unknown, legacyOpen: (vault: string, book: string, annotation: string) => unknown, receiver: any = { openAnnotationAt: legacyOpen }) {
  const callbackSource = registeredProtocolCallback("ob-ebook-open");
  const create = Function("openV3BookNoteBacklink", "openAnnotationAt", `return function bindProtocolHandler() { return (${callbackSource}); };`)(
    v3Open, legacyOpen,
  ) as () => (params: Record<string, unknown>) => void;
  return create.call(receiver);
}

const domDescriptors = new Map<string, PropertyDescriptor | undefined>();
function installDomHelpers() {
  const helpers: Record<string, (this: HTMLElement, ...args: any[]) => any> = {
    empty() { this.replaceChildren(); },
    addClass(...names: string[]) { this.classList.add(...names.flatMap((name) => name.split(/\s+/).filter(Boolean))); },
    removeClass(...names: string[]) { this.classList.remove(...names.flatMap((name) => name.split(/\s+/).filter(Boolean))); },
    toggleClass(name: string, enabled: boolean) { this.classList.toggle(name, enabled); },
    setText(text: string) { this.textContent = text; return this; },
    createDiv(cls = "") { const child = document.createElement("div"); child.className = cls; this.append(child); return child; },
    createEl(tag: string, options: any = {}) {
      const child = document.createElement(tag);
      if (options.text !== undefined) child.textContent = options.text;
      if (options.cls) child.className = options.cls;
      this.append(child);
      return child;
    },
  };
  for (const [name, value] of Object.entries(helpers)) {
    domDescriptors.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
  Object.defineProperty(document, "win", { configurable: true, value: {
    ...readerLoadingSdkDom(document),
    createFragment: () => document.createDocumentFragment(),
  } });
}

function installGeometry() {
  for (const name of ["offsetWidth", "clientWidth"] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(900);
  for (const name of ["offsetHeight", "clientHeight"] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const left = this.classList.contains("obe-end") ? Number(this.dataset.testEndLeft ?? 3600) : 0;
    return { left, right: left + 900, top: 0, bottom: 700, width: 900, height: 700, x: left, y: 0, toJSON() {} };
  });
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    queueMicrotask(() => callback(0));
    return 1;
  });
}

function variableSource(name: string): string {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations.find((item) => item.name.getText(sourceFile) === name);
    if (declaration) return `const ${declaration.getText(sourceFile)};`;
  }
  throw new Error(`missing source variable ${name}`);
}

function localizedCommandCheckSource(id: string): string {
  let callback = "";
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "addLocalizedCommand") {
      const spec = node.arguments[0];
      if (spec && ts.isObjectLiteralExpression(spec)) {
        const commandId = spec.properties.find((property) => ts.isPropertyAssignment(property)
          && property.name.getText(sourceFile) === "id");
        const check = spec.properties.find((property) => ts.isPropertyAssignment(property)
          && property.name.getText(sourceFile) === "checkCallback");
        if (commandId && ts.isPropertyAssignment(commandId) && ts.isStringLiteral(commandId.initializer)
          && commandId.initializer.text === id && check && ts.isPropertyAssignment(check)) callback = check.initializer.getText(sourceFile);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!callback) throw new Error(`missing command checkCallback ${id}`);
  return callback;
}

function productionPaginator() {
  // Keep presentation before measurement, as in main; a no-op would conceal
  // typography and locator-coordinate regressions in the rebuilt EPUB DOM.
  return Paginator as new () => any;
}

async function syntheticEpub(body = fixtureBody, identifier = "backlink-fixture"): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OPS/content.opf", `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">${identifier}</dc:identifier><dc:title>Backlink fixture</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-04T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
  zip.file("OPS/chapter.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Backlink fixture</title></head><body>${body}</body></html>`);
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

const operationContext = (bookId?: string): OperationContext => ({ operationId: `backlink-test-${crypto.randomUUID()}`,
  generation: 0, signal: new AbortController().signal, ...(bookId ? { bookId } : {}) });

type DataFixture = Awaited<ReturnType<typeof dataFixture>>;
async function dataFixture() {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId, createdAt: timestamp })));
  const runtimeResult = createV3Runtime("g3-backlink-integration", { v3DataEnabled: true }, createV3CompositionInput(vault, platform));
  if (!runtimeResult.ok || !runtimeResult.value.enabled) throw new Error(JSON.stringify(runtimeResult));
  const app = runtimeResult.value.application;
  const initialized = await app.readerDataService.initialize(operationContext());
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const imported = await app.readerDataService.importBook({ fileName: "backlink-fixture.epub", bytes: await syntheticEpub() }, operationContext());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error(JSON.stringify(imported));
  return { vault, app, bookId: imported.value.bookId,
    source: imported.value.book.source as unknown as { path: string; sha256: string; byteSize: number } };
}

async function addAnnotation(f: DataFixture, session: V3ReaderSession, paragraphIndex: number): Promise<string> {
  const opened = await session.load(f.bookId, operationContext(f.bookId));
  if (!opened.ok) throw new Error(JSON.stringify(opened));
  const sections = opened.value.publication.content?.();
  if (!sections) throw new Error("fixture publication has no content");
  const flow = document.createElement("div");
  renderG2Content(flow, sections);
  const paragraph = flow.querySelectorAll("p")[paragraphIndex];
  if (!paragraph) throw new Error(`missing fixture paragraph ${paragraphIndex}`);
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = captureV3Selection(flow, sections, range, {
    sourceId: f.bookId, generation: session.currentGeneration, purpose: "highlight",
  });
  if (!selection) throw new Error("fixture selection was not captured");
  const captured = await session.captureLocator(selection, operationContext(f.bookId));
  if (!captured.ok) throw new Error(JSON.stringify(captured));
  const projection = await session.queryBook(operationContext(f.bookId));
  if (!projection.ok) throw new Error(JSON.stringify(projection));
  const annotationId = crypto.randomUUID().toLowerCase();
  const result = await session.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: f.bookId,
    annotationId, expectedRevision: projection.value.book.revision as number, expectedSource: f.source,
    locator: captured.value as any, sectionPath: [], color: "yellow" }), operationContext(f.bookId));
  if (!result.ok || result.value.kind !== "annotation-created") throw new Error(JSON.stringify(result));
  return result.value.annotationId;
}

async function annotatedFixture(annotationCount = 1) {
  const f = await dataFixture();
  const session = new V3ReaderSession(f.app);
  const first = await addAnnotation(f, session, 1);
  const ids = [first];
  if (annotationCount > 1) ids.push(await addAnnotation(f, session, 2));
  const query = await session.queryBook(operationContext(f.bookId));
  if (!query.ok) throw new Error(JSON.stringify(query));
  expect(query.value.entries.filter((entry) => ids.includes(entry.annotationId)).map((entry) => entry.state)).toEqual(ids.map(() => "consistent"));
  const closed = await session.dispose(operationContext(f.bookId));
  if (!closed.ok) throw new Error(JSON.stringify(closed));
  return { ...f, annotationIds: ids };
}

async function reloadedFixture() {
  const f = await annotatedFixture(2);
  const session = new V3ReaderSession(f.app);
  const opened = await session.load(f.bookId, operationContext(f.bookId));
  if (!opened.ok) throw new Error(JSON.stringify(opened));
  const sections = opened.value.publication.content!();
  const flow = document.createElement("div"); renderG2Content(flow, sections);
  const range = document.createRange(); range.selectNodeContents(flow.querySelectorAll("p")[2]); range.collapse(true);
  const snapshot = captureV3Selection(flow, sections, range, { sourceId: f.bookId,
    generation: session.currentGeneration, purpose: "resume" });
  if (!snapshot) throw new Error("missing saved resume snapshot");
  const locator = await session.captureLocator(snapshot, operationContext(f.bookId));
  if (!locator.ok) throw new Error(JSON.stringify(locator));
  const existing = await session.queryReadingState(operationContext(f.bookId));
  if (!existing.ok) throw new Error(JSON.stringify(existing));
  expect(session.markReadingStateDirty({ payload: { expectedRevision: existing.value.revision, expectedSource: f.source,
    reason: "page", resume: { locator: locator.value as unknown as JsonObject } } }, operationContext(f.bookId)).ok).toBe(true);
  const saved = await session.flushReadingState(operationContext(f.bookId));
  if (!saved.ok) throw new Error(JSON.stringify(saved));
  await session.dispose(operationContext(f.bookId));
  const runtime = createV3Runtime("g3-backlink-reloaded", { v3DataEnabled: true }, createV3CompositionInput(f.vault, platform));
  if (!runtime.ok || !runtime.value.enabled) throw new Error(JSON.stringify(runtime));
  const app = runtime.value.application;
  expect(app).not.toBe(f.app);
  const initialized = await app.readerDataService.initialize(operationContext());
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  return { ...f, app, previousSession: session, savedResume: saved.value };
}

// Layout simulation is tied to DOM block identity, visibility, viewport width and the pager's real transform.
// It is not native CSS layout; unlike constant Range rectangles it can expose zero-size and reflow failures.
function coldGeometry() {
  const state = { visible: false, width: 900 };
  const box = (left: number, width: number, height: number): DOMRect => ({ x: left, y: 0, left, right: left + width,
    top: 0, bottom: height, width, height, toJSON() {} });
  const scoped = (element: HTMLElement) => !!element.closest("[data-cold-geometry]");
  const rect = (element: HTMLElement): DOMRect => {
    if (!scoped(element)) return box(0, 900, 700);
    if (!state.visible) return box(0, 0, 0);
    const flow = element.closest<HTMLElement>(".obe-flow");
    const translated = Number(flow?.style.transform.match(/translate(?:X|3d)\((-?[\d.]+)px/)?.[1] || 0);
    const paragraph = element.closest("p");
    const index = paragraph && Array.from(flow?.querySelectorAll("p") || []).indexOf(paragraph);
    const column = element.classList.contains("obe-end") ? 4 : index === 1 ? 2 : index === 2 ? 3 : 0;
    // A viewport resize does not change the old flow's declared columns until build reapplies its CSS.
    const count = Number(flow?.style.columnCount);
    const gap = Number.parseFloat(flow?.style.columnGap || "") || 0;
    const pitch = count > 0 ? (Number.parseFloat(flow!.style.width) + gap) / count
      : (Number.parseFloat(flow?.style.columnWidth || "") || state.width) + gap;
    return box(translated + column * pitch, paragraph ? pitch : state.width, 700);
  };
  for (const name of ["offsetWidth", "clientWidth"] as const) vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!.get!)
    .mockImplementation(function (this: HTMLElement) { return scoped(this) && !state.visible ? 0 : state.width; });
  for (const name of ["offsetHeight", "clientHeight"] as const) vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!.get!)
    .mockImplementation(function (this: HTMLElement) { return scoped(this) && !state.visible ? 0 : 700; });
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) { return rect(this); });
  return { state, rect, rangeRect: (range: Range) => {
    const element = range.startContainer.nodeType === 1 ? range.startContainer as HTMLElement : range.startContainer.parentElement!;
    const bounds = rect(element);
    return bounds.width ? box(bounds.left + 40, 80, 20) : box(0, 0, 0);
  } };
}

function projectionBookPath(f: DataFixture): string { return `${V3_ROOT}/workspace/books/${f.bookId}.json`; }
function sourceVaultPath(f: DataFixture): string { return `${V3_ROOT}/${f.source.path}`; }

function readerUiFunctions(mobile = false, rangeGeometry?: (range: Range) => DOMRect, notices: string[] = []): any {
  const platformApi = { isMobile: mobile };
  const platformIsMobile = Function("Platform", `${functionSource("isMobileHost")}; return isMobileHost;`)(platformApi);
  const functionNames = [
    "captureV3ReaderSource", "g2Context", "makeV3IntentToken", "v3IntentIsCurrent", "v3HostIsCurrent", "v3NoteRequestOwner", "v3SameSelector", "v3NavigationRecord",
    "v3NavigationRecordIsCurrent", "setV3ReaderStatus", "closeV3HighlightPopup", "suppressV3ProgrammaticScroll",
    "v3BacklinkRequestOwnsHost", "prepareV3BacklinkNavigation", "openV3BookNoteBacklink", "showV3NavigationChrome", "navigateV3ReaderLocator", "applyV3LocatorResolution",
    "nextV3ReaderToken", "resolveV3ReaderLayout", "closeOwnedV3ReaderHost", "failV3ReaderOpening", "buildV3ReaderPages", "openV3ReaderHost", "closeV3ReaderHost",
    "navigateV3ReaderHost", "isV3ReaderMode", "readerContentReady", "v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", "reflowV3OriginalReader",
    "v3NavigationFeedbackKey", "captureV3SemanticOrigin", "v3SemanticNavigationTarget", "commitV3SemanticReturn", "stopV3SemanticReturnTimer", "pauseV3SemanticReturnBudget", "resumeV3SemanticReturnBudget", "scheduleV3SemanticReturnExpiry", "cancelV3SemanticReturnRequest", "finishV3SemanticReturnRequest", "clearV3SemanticReturn", "currentV3SemanticReturn", "renderV3SemanticReturn",
    "v3CurrentResumeSelection", "v3SelectionFromRange", "v3SectionHasText", "v3SectionHasImage",
    "v3PositionAttemptSettled", "invokeV3UiAction", "openV3ReadingPositionResolution",
    "readerHost", "docOf", "winOf", "installV3ReaderKeyboard",
    "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
    "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies",
    "v3ReaderIcon", "installV3ReaderUi", "v3ChapterPagesRemaining",
    "v3OrdinaryOpeningIsCancelled", "releaseV3ReaderHostSurface", "disposeV3ReaderUi",
    "disposeV3ReaderLoading", "v3ReaderLoadingIsCurrent", "beginV3ReaderLoading", "adoptV3ReaderLoading",
    "showV3ReaderLoadingCover", "failV3ReaderLoading", "settleV3ReaderLoadingTask", "retryV3ReaderLoading",
    "finishV3ReaderLoading", "installV3LocalReadingStats", "startV3ReaderHost", "disposeV3ReaderSession", "v3LocatorRangeRect",
    "v3BufferedHighlightViews", "setV3MarkColor", "unwrapV3BufferedHighlightMarks", "renderV3BufferedHighlightMarks",
    "repaintV3BufferedReaders", "installV3BufferedWriteLifecycle", "readerRangeInsideFlow",
  ];
  const stateSaves = vi.fn((_reader: unknown, _reason: string, _navigationToken: number) => Promise.resolve(false));
  const pageUpdates = vi.fn((_reader: unknown, _page: number, _total: number) => undefined);
  const decoratedRange = (...args: Parameters<typeof rangeForEpubTextLocation>) => {
    const range = rangeForEpubTextLocation(...args);
    if (!range) return range;
    const left = range.toString() === targetQuote ? 1800 : range.toString() === secondQuote ? 2700 : 0;
    const rect = rangeGeometry ? rangeGeometry(range)
      : { left, right: left + 1, top: 0, bottom: 10, width: 1, height: 10, x: left, y: 0, toJSON() {} };
    return Object.assign(range, { getClientRects: () => rect.width ? [rect] : [], getBoundingClientRect: () => rect });
  };
  const deps = { reflowDestination,
    ...realV3ReaderLoadingBindings,
    createReaderUi, setIcon: setSdkIcon,
    isJsonObject, parseBookNoteBacklinkParamsV3, readingStateCopyProtectionDetail, isMobileHost: platformIsMobile, Notice: class { constructor(message: string) { notices.push(message); } },
    requestV3ReaderClose: vi.fn(async () => false), svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon,
    uiText: (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)] ?? "")),
    V3_VIEW_TYPE: "ob-ebook-reader", LIBRARY_VIEW_TYPE: "ob-ebook-library", V3ReaderSession, window, crypto: globalThis.crypto,
    visibleReaderTextPoint, MutationObserver: window.MutationObserver,
    recordV3Diagnostic: vi.fn(), beginV3OpeningEvidence: vi.fn(() => null), recordV3OpeningException: vi.fn(),
    ensureV3DiagnosticsStatusButton: vi.fn(),
    console: { error: vi.fn(), warn: vi.fn(), log: vi.fn(), debug: vi.fn() },
    buildSectionTextMap, rangeForEpubTextLocation: decoratedRange, EPUB_TEXT_NORMALIZATION,
    scheduleV3ReadingPositionSave: stateSaves,
    clearFoundIn: vi.fn(), hideFootnoteReturn: vi.fn(), showFootnoteReturn: vi.fn(), captureV3Selection, Modal: class {},
    refreshV3ReaderHostLocale: vi.fn(), updateV3SelectionActions: vi.fn(), updateV3ReaderPageUI: pageUpdates,
    buildV3ReaderTocPanel: vi.fn(), closeV3ReaderPanel: vi.fn(),
    jumpV3ReaderSection: vi.fn(() => false), ResizeObserver: class { observe = vi.fn(); disconnect = vi.fn(); },
    refreshV3BookProjection: vi.fn(async () => true), retainV3Draft: vi.fn(),
    renderV3HighlightMarks: vi.fn(async () => true), markFoundIn: vi.fn(),
  };
  const declarations = [variableSource("V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS"), variableSource("V3_HIGHLIGHT_COLORS"),
    ...functionNames.map(functionSource), v3ReaderLoadingAstSources(functionNames)].join("\n");
  const api = Function(...Object.keys(deps), `${declarations}\nreturn { ${functionNames.join(", ")} };`)(...Object.values(deps)) as Record<string, (...args: any[]) => any>;
  return { ...api, stateSaves, pageUpdates, deps };
}

function makeReader(plugin: any, ui: ReturnType<typeof readerUiFunctions>, mobile: boolean, bookId?: string) {
  const Paginator = productionPaginator();
  const area = document.createElement("div") as HTMLElement & { empty: () => void; addClass: (...names: string[]) => void; removeClass: (...names: string[]) => void };
  const containerEl = document.createElement("div"), contentEl = document.createElement("div");
  const titleEl = document.createElement("div"), locEl = document.createElement("span"), pctEl = document.createElement("span");
  const hlPopup = document.createElement("div"), modalEl = mobile ? document.createElement("div") : undefined;
  contentEl.append(titleEl, locEl, pctEl, area, hlPopup);
  if (modalEl) { modalEl.append(contentEl); containerEl.append(modalEl); }
  else containerEl.append(contentEl);
  const reader: any = {
    plugin, app: plugin.app, contentEl, containerEl, modalEl, titleEl, locEl, pctEl, hlPopup, _hideHlPopup: vi.fn(), _v3Token: 0, _v3IntentToken: 0, _v3BookId: bookId,
    _v3ActionsEnabled: false, areaEl: area, pager: new Paginator(), 
    _v3Status: { hidden: true, setText: vi.fn() }, _v3TocPanel: { empty: vi.fn() },
    _v3HighlightsPanel: { empty: vi.fn() }, _v3PendingPositionSaves: Promise.resolve(),
    _v3RetainedDrafts: new Map(), _v3NavigationEntries: [], _v3Sections: null,
    _v3HostKind: mobile ? "mobile" : "desktop", getViewType: () => "ob-ebook-reader",
  };
  if (mobile) reader._v3BookId = bookId;
  return reader;
}

function makeProtocolHarness(f: DataFixture, mobile: boolean, options: {
  rangeGeometry?: (range: Range) => DOMRect;
  notices?: string[];
  onReader?: (reader: any) => void;
  reveal?: (leaf: any) => Promise<void>;
  routeReturnsBeforeHost?: boolean;
} = {}) {
  const ui = readerUiFunctions(mobile, options.rangeGeometry, options.notices);
  const publicationOpen: any = vi.isMockFunction(f.app.publicationService.open)
    ? f.app.publicationService.open : vi.spyOn(f.app.publicationService, "open");
  const sourceOpensAtRoute: number[] = [];
  let existingLeaf: any = null;
  let pendingOperation: Promise<any> | undefined;
  let handler: (params: Record<string, unknown>) => void;
  const legacyOpen = vi.fn();
  const openBridge = vi.fn((plugin: any, params: unknown) => {
    pendingOperation = ui.openV3BookNoteBacklink(plugin, params);
    return pendingOperation;
  });
  const workspace = {
    containerEl: document.createElement("div"), activeLeaf: null as any,
    getLeavesOfType: vi.fn(() => existingLeaf ? [existingLeaf] : []),
    getActiveViewOfType: vi.fn(() => existingLeaf?.view || null),
    setActiveLeaf: vi.fn((leaf: any) => { workspace.activeLeaf = leaf; }),
    getLeaf: vi.fn(() => {
      if (!existingLeaf) {
        const reader = makeReader(plugin, ui, false);
        options.onReader?.(reader);
        const leaf: any = { view: reader, containerEl: reader.containerEl, setViewState: vi.fn(async (state: any) => {
          const task = ui.startV3ReaderHost(reader, state.state.bookId);
          if (options.routeReturnsBeforeHost) { void task.catch(() => undefined); return; }
          await task;
        }) };
        reader.leaf = leaf;
        existingLeaf = leaf;
      }
      return existingLeaf;
    }),
    revealLeaf: vi.fn((leaf: any) => options.reveal?.(leaf)),
  };
  const app: any = { isMobile: !mobile, workspace };
  const plugin: any = { app, settings: { ...testSettings, v3DataEnabled: true }, _v3RuntimeState: { enabled: true, application: f.app },
    _v3WorkspaceId: workspaceId, _v3Startup: Promise.resolve(), _v3BacklinkRequest: 0, _dataDisposed: false,
    _v3RetainedDrafts: new Map(), _g2Readers: new Set(), openAnnotationAt: legacyOpen };
  handler = registeredCallback(openBridge, legacyOpen, plugin);
  let modal: any;
  class ReaderModal extends ui.deps.Modal {
    constructor(modalApp: any, modalPlugin: any, _file: unknown, bookId: string) {
      super(modalApp);
      Object.assign(this, makeReader(modalPlugin, ui, true, bookId));
      (this as any).modalEl.replaceChildren((this as any).contentEl);
      modal = this;
      (this as any).app = modalApp;
      (this as any).plugin = modalPlugin;
      (this as any).close = vi.fn();
    }
    open() { (this as any)._opening = ui.startV3ReaderHost(this, (this as any)._v3BookId); }
  }
  const route = Function("Notice", "V3MobileReaderModal", "V3_VIEW_TYPE", "isMobileHost", "recordV3Diagnostic",
    "v3BacklinkRequestOwnsHost", "resolveV3ReaderLayout", "failV3ReaderOpening", "v3ReaderLoadingIsCurrent",
    "disposeV3ReaderLoading", "beginV3ReaderLoading", "adoptV3ReaderLoading", "uiText",
    `${functionSource("publishV3ReaderRoute")}; ${functionSource("captureV3ReaderSource")}; return ({${methodSource("ReadingLibraryPlugin", "openReaderForBook")}}).openReaderForBook;`)(
    class { constructor(_message: string) {} }, ReaderModal, "ob-ebook-reader", ui.deps.isMobileHost, ui.deps.recordV3Diagnostic,
    ui.v3BacklinkRequestOwnsHost, ui.resolveV3ReaderLayout, ui.failV3ReaderOpening, ui.v3ReaderLoadingIsCurrent,
    ui.disposeV3ReaderLoading, ui.beginV3ReaderLoading, ui.adoptV3ReaderLoading, ui.deps.uiText,
  ) as (bookId: string, request?: any, uiSource?: any) => any;
  plugin.openReaderForBook = vi.fn((bookId: string, request?: any, uiSource?: any) => {
    sourceOpensAtRoute.push(publicationOpen.mock.calls.length);
    return route.call(plugin, bookId, request, uiSource);
  });
  return {
    plugin, ui, handler, legacyOpen, openBridge, workspace, publicationOpen, sourceOpensAtRoute,
    get modal() { return modal; },
    get leaf() { return existingLeaf; },
    get pendingOperation() { return pendingOperation; },
    dispatch(params: Record<string, unknown>) {
      pendingOperation = undefined;
      handler(params);
      return Object.prototype.hasOwnProperty.call(params, "workspace") ? pendingOperation : undefined;
    },
    async openWarmHost(bookId: string) {
      if (mobile) {
        const warm = makeReader(plugin, ui, true, bookId);
        warm.close = vi.fn();
        plugin._openReaderModal = warm;
        await ui.openV3ReaderHost(warm, bookId);
        return warm;
      }
      const warm = makeReader(plugin, ui, false, bookId);
      const leaf: any = { view: warm, containerEl: warm.containerEl, setViewState: vi.fn(async () => undefined) };
      warm.leaf = leaf;
      existingLeaf = leaf;
      workspace.activeLeaf = leaf;
      await ui.openV3ReaderHost(warm, bookId);
      return warm;
    },
    async closeReader(reader: any) { return ui.closeV3ReaderHost(reader); },
    setPendingOperation(operation: Promise<any> | undefined) { pendingOperation = operation; },
    async run(params: Record<string, unknown>) {
      const operation = this.dispatch(params);
      if (!operation) throw new Error("registered protocol callback did not start the G3 handler");
      return operation;
    },
  };
}

function paramsFor(bookId: string, annotationId: string, workspace = workspaceId) {
  return { action: "ob-ebook-open", workspace, book: bookId, annotation: annotationId };
}

function expectAcceptedPositionSave(save: any, reader: any, reason: string): void {
  expect(save).toHaveBeenCalledExactlyOnceWith(reader, reason, expect.any(Number), true);
  expect(Number.isSafeInteger(save.mock.calls[0]?.[2])).toBe(true);
}

beforeEach(() => { installDomHelpers(); installGeometry(); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, descriptor] of domDescriptors) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, name);
  }
  domDescriptors.clear();
  Reflect.deleteProperty(document, "win");
});

describe("G3 Obsidian book-note backlink protocol and reader integration", () => {
  it("lands a reloaded cold backlink on its non-home DOM target after delayed restore and hidden-leaf reveal", async () => {
    const f = await reloadedFixture(); const geometry = coldGeometry();
    const layoutGate = deferred<void>(); const restoreGate = deferred<void>(); const revealGate = deferred<void>();
    const frame = vi.mocked(window.requestAnimationFrame).getMockImplementation()!; let layoutWaiting = false;
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => {
      if (!layoutWaiting) { layoutWaiting = true; void layoutGate.promise.then(() => frame(callback)); return 1; }
      return frame(callback);
    });
    const restore = V3ReaderSession.prototype.restoreReadingState; let restoring = false;
    const restoreSpy = vi.spyOn(V3ReaderSession.prototype, "restoreReadingState").mockImplementation(async function (this: V3ReaderSession, ...args) {
      restoring = true; await restoreGate.promise; return restore.apply(this, args);
    });
    let revealing = false;
    const harness = makeProtocolHarness(f, false, { rangeGeometry: geometry.rangeRect,
      onReader: (reader) => reader.areaEl.dataset.coldGeometry = "true",
      reveal: async () => { revealing = true; await revealGate.promise; geometry.state.visible = true; } });
    const operation = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    const loading = harness.plugin._v3ReaderLoading;
    expect(loading).toBeDefined();
    expect(loading.ui.element.parentElement).toBe(harness.workspace.containerEl);
    expect(loading.ui.element.dataset.state).toBe("loading");
    await vi.waitFor(() => expect(layoutWaiting).toBe(true)); expect(restoring).toBe(false);
    layoutGate.resolve();
    await vi.waitFor(() => expect(restoring).toBe(true));
    const reader = harness.leaf.view;
    expect(reader._v3Session).not.toBe(f.previousSession);
    const saved = await reader._v3Session.queryReadingState(operationContext(f.bookId));
    expect(saved).toMatchObject({ ok: true, value: f.savedResume });
    expect(reader.areaEl.clientWidth).toBe(0);
    restoreGate.resolve();
    await vi.waitFor(() => expect(revealing).toBe(true));
    expect(loading.hostReady).toBe(true);
    expect(loading.targetReady).toBe(false);
    expect(loading.ui.active).toBe(true);
    revealGate.resolve(); await harness.workspace.revealLeaf.mock.results[0].value;
    expect(await operation).toMatchObject({ status: "exact", annotationId: f.annotationIds[0] });
    expect(loading.disposed).toBe(true);
    expect(loading.ui.element.parentElement).toBeNull();
    expect(harness.plugin._v3ReaderLoading).toBeNull();
    expect(await restoreSpy.mock.results[0].value).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(reader.pager.spread).toBe(2);
    expect(reader.pager.builtWidth).toBe(900); expect(reader.pager.total).toBe(5);
    const target = reader.pager.flow.querySelectorAll("p")[1] as HTMLElement;
    expect(target.textContent).toBe(targetQuote);
    expect(geometry.rect(target).left).toBeGreaterThanOrEqual(0);
    expect(geometry.rect(target).right).toBeLessThanOrEqual(900);
    expect(reader.pager.currentBlockIndex()).toBe(1);
    geometry.state.width = 600;
    await harness.ui.reflowV3OriginalReader(reader);
    expect(reader.pager.builtWidth).toBe(600); expect(reader.pager.spread).toBe(2);
    const reflowed = reader.pager.flow.querySelectorAll("p")[1] as HTMLElement;
    expect(geometry.rect(reflowed).left).toBe(0); expect(reader.pager.currentBlockIndex()).toBe(1);
    expectAcceptedPositionSave(harness.ui.stateSaves, reader, "backlink");
    await reader._v3Session.dispose(operationContext(f.bookId));
  });

  it("gates only the obscured ready Reader while a cold backlink preflight is pending", async () => {
    const f = await annotatedFixture();
    const imported = await f.app.readerDataService.importBook({ fileName: "backlink-target-b.epub",
      bytes: await syntheticEpub(fixtureBody, "backlink-target-b") }, operationContext());
    if (!imported.ok || imported.value.kind !== "imported") throw new Error(JSON.stringify(imported));
    const targetFixture = { ...f, bookId: imported.value.bookId,
      source: imported.value.book.source as unknown as { path: string; sha256: string; byteSize: number } };
    const targetSession = new V3ReaderSession(f.app);
    const targetAnnotationId = await addAnnotation(targetFixture, targetSession, 1);
    await targetSession.dispose(operationContext(targetFixture.bookId));

    const harness = makeProtocolHarness(f, false);
    const readerA = await harness.openWarmHost(f.bookId);
    expect(readerA._v3PresentationReady).toMatchObject({ bookId: f.bookId, hostToken: readerA._v3Token,
      session: readerA._v3Session, generation: readerA._v3Session.currentGeneration });
    const toggleA = vi.fn(); readerA.togglePanel = toggleA; readerA._togglePanel = toggleA;
    harness.ui.installV3ReaderUi(readerA);
    expect(readerA._readerUi.canNavigate()).toBe(true);
    const activeView: { value: any } = { value: readerA };
    harness.workspace.getActiveViewOfType = vi.fn(() => activeView.value);
    const bindSearch = Function("V3ReaderView", "ReaderView", "readerContentReady", "isV3ReaderMode", "legacyDataEnabled", "autoFocus",
      `return function bindSearchCommand() { return (${localizedCommandCheckSource("search-in-book")}); };`)(class {}, class {}, harness.ui.readerContentReady,
      harness.ui.isV3ReaderMode, () => true, vi.fn()) as (this: any) => (checking: boolean) => boolean;
    const checkSearch = bindSearch.call(harness.plugin);

    const readerB = makeReader(harness.plugin, harness.ui, false);
    const leafB: any = { view: readerB, containerEl: readerB.containerEl, setViewState: vi.fn(async (state: any) => {
      readerB._v3BookId = state.state.bookId;
      readerB._v3LoadingRouted = true;
      await harness.ui.startV3ReaderHost(readerB, state.state.bookId);
    }) };
    readerB.leaf = leafB;
    harness.workspace.getLeaf = vi.fn(() => leafB);
    harness.workspace.getLeavesOfType = vi.fn(() => [harness.leaf, leafB]);

    const queryBook = f.app.readerDataService.queryBook;
    if (typeof queryBook !== "function") throw new Error("ReaderDataService queryBook capability is unavailable");
    const query = queryBook.bind(f.app.readerDataService);
    const preflightEntered = deferred<void>(), releasePreflight = deferred<void>();
    vi.spyOn(f.app.readerDataService, "queryBook").mockImplementation(async (bookId, context) => {
      if (bookId === targetFixture.bookId && context.operationId.startsWith("v3-backlink-preflight")) {
        preflightEntered.resolve(); await releasePreflight.promise;
      }
      return query(bookId, context);
    });
    let operation: Promise<any> | undefined;
    let readerC: any;
    try {
      operation = harness.run(paramsFor(targetFixture.bookId, targetAnnotationId));
      await preflightEntered.promise;
      const loading = harness.plugin._v3ReaderLoading;
      expect(loading.reader).toBeUndefined();
      expect(loading.ui.active).toBe(true);
      expect(loading.ui.element.parentElement).toBe(readerA.containerEl);
      expect(readerA.containerEl.contains(readerA.contentEl)).toBe(true);
      expect(loading.ui.element.parentElement.contains(readerA.contentEl)).toBe(true);
      expect(readerA._v3Loading).toBeNull();

      readerA._readerUi.refresh();
      expect(readerA._readerUi.canNavigate()).toBe(true);
      expect(readerA._readerUi.positionButton.disabled).toBe(true);
      expect(checkSearch.call(harness.plugin, true)).toBe(false);
      expect(checkSearch.call(harness.plugin, false)).toBe(false);
      expect(toggleA).not.toHaveBeenCalled();

      readerC = makeReader(harness.plugin, harness.ui, false, f.bookId);
      const leafC = { view: readerC }; readerC.leaf = leafC;
      harness.plugin._g2Readers.add(readerC);
      await harness.ui.startV3ReaderHost(readerC, f.bookId);
      harness.ui.installV3ReaderUi(readerC);
      const toggleC = vi.fn(); readerC.togglePanel = toggleC; readerC._togglePanel = toggleC;
      harness.ui.isV3ReaderMode(readerC);
      activeView.value = readerC;
      expect(checkSearch.call(harness.plugin, false)).toBe(true);
      expect(toggleC).toHaveBeenCalledExactlyOnceWith("find");
      expect(harness.plugin._v3ReaderLoading).toBe(loading);

      releasePreflight.resolve();
      expect(await operation).toMatchObject({ status: "exact", bookId: targetFixture.bookId,
        annotationId: targetAnnotationId, resolution: { status: "exact" } });
      expect(loading.disposed).toBe(true);
      expect(harness.plugin._v3ReaderLoading).toBeNull();
      activeView.value = readerA;
      readerA._readerUi.refresh();
      expect(readerA._readerUi.canNavigate()).toBe(true);
      expect(checkSearch.call(harness.plugin, false)).toBe(true);
      expect(toggleA).toHaveBeenCalledOnce();
    } finally {
      releasePreflight.resolve();
      if (operation) await operation.catch(() => undefined);
      for (const reader of [readerA, readerC, readerB]) {
        if (reader?._readerUi) harness.ui.disposeV3ReaderUi(reader);
        if (reader?._v3Session) await reader._v3Session.dispose(operationContext(reader._v3BookId)).catch(() => undefined);
      }
    }
  });

  it("reuses one still-opening same-book host for a newer URI instead of starting a concurrent source load", async () => {
    const f = await annotatedFixture(2);
    const restoreGate = deferred<void>(), restoreEntered = deferred<void>(), secondPreflight = deferred<void>();
    const restore = V3ReaderSession.prototype.restoreReadingState;
    vi.spyOn(V3ReaderSession.prototype, "restoreReadingState").mockImplementation(async function (this: V3ReaderSession, ...args) {
      restoreEntered.resolve(); await restoreGate.promise; return restore.apply(this, args);
    });
    const harness = makeProtocolHarness(f, false);
    const publicationOpen = vi.spyOn(f.app.publicationService, "open");
    const queryBook = f.app.readerDataService.queryBook;
    if (typeof queryBook !== "function") throw new Error("ReaderDataService queryBook capability is unavailable");
    const query = queryBook.bind(f.app.readerDataService);
    let preflightCount = 0;
    vi.spyOn(f.app.readerDataService, "queryBook").mockImplementation(async (bookId, context) => {
      if (context.operationId.startsWith("v3-backlink-preflight")) {
        preflightCount++;
        if (preflightCount === 2) secondPreflight.resolve();
      }
      return query(bookId, context);
    });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await restoreEntered.promise;
    const reader = harness.leaf.view;
    const session = reader._v3Session;
    expect(publicationOpen).toHaveBeenCalledOnce();
    const olderOwner = reader._v3Loading;
    const newer = harness.run(paramsFor(f.bookId, f.annotationIds[1]));
    await secondPreflight.promise;
    const currentOwner = harness.plugin._v3ReaderLoading;
    await vi.waitFor(() => expect(reader._v3BacklinkNavigation?.request?.annotationId).toBe(f.annotationIds[1]));
    expect(currentOwner).not.toBe(olderOwner);
    expect(currentOwner.predecessor).toBe(reader);
    expect(reader._v3HostOpening).toBeDefined();
    expect(reader._v3Session).toBe(session);
    expect(publicationOpen).toHaveBeenCalledOnce();
    restoreGate.resolve();
    expect(await older).toEqual({ status: "stale" });
    expect(await newer).toMatchObject({ status: "exact", bookId: f.bookId, annotationId: f.annotationIds[1] });
    expect(publicationOpen).toHaveBeenCalledOnce();
    expect(reader._v3Session).toBe(session);
    expect(harness.plugin._v3ReaderLoading).toBeNull();
    await session.dispose(operationContext(f.bookId));
  });

  it("clears a route-only loading layer after Store preflight rejects before creating any Reader or opening publication", async () => {
    const f = await annotatedFixture();
    const harness = makeProtocolHarness(f, false);
    const missingBook = "22222222-2222-4222-8222-222222222222";
    const open = vi.spyOn(f.app.publicationService, "open");
    const before = f.vault.calls.length;
    const operation = harness.run(paramsFor(missingBook, f.annotationIds[0]));
    const loading = harness.plugin._v3ReaderLoading;
    expect(loading.reader).toBeUndefined();
    expect(loading.ui.element.parentElement).toBe(harness.workspace.containerEl);
    const result = await operation;
    expect(result).toEqual({ status: "failed", reason: "missing" });
    expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(harness.leaf).toBeNull();
    expect(loading.disposed).toBe(true);
    expect(loading.ui.active).toBe(false);
    expect(loading.ui.element.parentElement).toBeNull();
    expect(harness.plugin._v3ReaderLoading).toBeNull();
    expect(f.vault.calls.slice(before).some((call) => call.method === "read" && call.path === sourceVaultPath(f))).toBe(false);
  });

  it("keeps a Reader-owned loading layer when the user Close request is vetoed", async () => {
    const f = await annotatedFixture();
    const harness = makeProtocolHarness(f, false);
    const reader = await harness.openWarmHost(f.bookId);
    const owner = harness.ui.beginV3ReaderLoading(harness.plugin, f.bookId, reader.containerEl, { target: reader.leaf });
    expect(harness.ui.adoptV3ReaderLoading(reader, f.bookId, reader._v3SwitchRequest)).toBe(owner);
    const close = owner.ui.element.querySelector(".obe-reader-loading-close") as HTMLButtonElement | null;
    if (!close) throw new Error("missing real loading Close control");
    close.click();
    await vi.waitFor(() => expect(harness.ui.deps.requestV3ReaderClose).toHaveBeenCalledOnce());
    await harness.ui.deps.requestV3ReaderClose.mock.results[0].value;
    expect(owner.disposed).toBe(false);
    expect(owner.ui.active).toBe(true);
    expect(owner.ui.element.parentElement).toBe(reader.containerEl);
    expect(harness.plugin._v3ReaderLoading).toBe(owner);
    expect(reader._v3Loading).toBe(owner);
    expect(reader._v3Closing).not.toBe(true);
    harness.ui.disposeV3ReaderLoading(owner);
    await reader._v3Session.dispose(operationContext(f.bookId));
  });

  it("keeps the real loading surface until host restore settles when backlink target readiness wins", async () => {
    const f = await reloadedFixture();
    const restoreGate = deferred<void>(), restoreEntered = deferred<void>(), revealGate = deferred<void>(), revealEntered = deferred<void>();
    const restore = V3ReaderSession.prototype.restoreReadingState;
    vi.spyOn(V3ReaderSession.prototype, "restoreReadingState").mockImplementation(async function (this: V3ReaderSession, ...args) {
      restoreEntered.resolve(); await restoreGate.promise; return restore.apply(this, args);
    });
    const harness = makeProtocolHarness(f, false, { routeReturnsBeforeHost: true,
      reveal: async () => { revealEntered.resolve(); await revealGate.promise; } });
    const operation = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await restoreEntered.promise;
    const loading = harness.plugin._v3ReaderLoading;
    const reader = harness.leaf.view;
    expect(loading.targetReady).toBe(false);
    expect(loading.hostReady).toBe(false);
    expect(loading.ui.active).toBe(true);
    await revealEntered.promise;
    revealGate.resolve();
    await vi.waitFor(() => expect(loading.targetReady).toBe(true));
    expect(loading.hostReady).toBe(false);
    expect(reader._v3PresentationReady).toBeNull();
    expect(loading.ui.active).toBe(true);
    expect(loading.surfaceRoot).toBe(reader.containerEl);
    expect(loading.revealRoot).toBeNull();
    expect(harness.workspace.containerEl.querySelector(".obe-reader-loading")).toBeNull();
    expect(reader.containerEl.querySelector(".obe-reader-loading")).not.toBeNull();
    restoreGate.resolve();
    expect(await operation).toMatchObject({ status: "exact", annotationId: f.annotationIds[0] });
    expect(loading.disposed).toBe(true);
    expect(loading.ui.element.parentElement).toBeNull();
    expect(harness.plugin._v3ReaderLoading).toBeNull();
    await reader._v3Session.dispose(operationContext(f.bookId));
  });

  it.each(["uri", "explicit"])("keeps newer %s navigation when an older cold backlink is awaiting reveal", async (later) => {
    const f = await reloadedFixture(); const geometry = coldGeometry(); const revealGate = deferred<void>();
    let reveals = 0;
    const harness = makeProtocolHarness(f, false, { rangeGeometry: geometry.rangeRect,
      onReader: (reader) => reader.areaEl.dataset.coldGeometry = "true",
      reveal: async () => { reveals += 1; if (reveals === 1) await revealGate.promise; geometry.state.visible = true; } });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await vi.waitFor(() => expect(reveals).toBe(1));
    const reader = harness.leaf.view;
    // The host may become visible before its reveal promise settles; the new intent owns that visible UI.
    geometry.state.visible = true;
    if (later === "uri") {
      expect(await harness.run(paramsFor(f.bookId, f.annotationIds[1]))).toMatchObject({ status: "exact", annotationId: f.annotationIds[1] });
      expect(reader.pager.spread).toBe(3);
    } else {
      await harness.ui.buildV3ReaderPages(reader, reader._v3Token, reader._v3Sections);
      for (let step = 0; step < 3; step += 1) harness.ui.navigateV3ReaderHost(reader, "next");
      expect(reader.pager.spread).toBe(3);
    }
    revealGate.resolve(); expect(await older).toEqual({ status: "stale" });
    expect(reader.pager.spread).toBe(3);
    expect(harness.ui.stateSaves.mock.calls.map((call: any[]) => call[1])).toEqual(later === "uri" ? ["backlink"] : ["page", "page", "page"]);
    const location = reader.pager.spread;
    await harness.ui.reflowV3OriginalReader(reader);
    expect(reader.pager.spread).toBe(location);
    await reader._v3Session.dispose(operationContext(f.bookId));
  });

  it("does not report exact or save a backlink when reveal leaves the cold viewport unmeasurable", async () => {
    const f = await reloadedFixture(); const geometry = coldGeometry();
    const harness = makeProtocolHarness(f, false, { rangeGeometry: geometry.rangeRect,
      onReader: (reader) => reader.areaEl.dataset.coldGeometry = "true", reveal: async () => undefined });
    expect(await harness.run(paramsFor(f.bookId, f.annotationIds[0]))).toMatchObject({ status: "failed", reason: "layout-unavailable" });
    expect(harness.ui.stateSaves).not.toHaveBeenCalled(); expect(harness.leaf.view._v3LayoutNavigation).toBeNull();
    await harness.leaf.view._v3Session.dispose(operationContext(f.bookId));
  });

  it("executes the registered callback only when an explicit workspace tuple is provided", () => {
    const openV3 = vi.fn();
    const openLegacy = vi.fn();
    const plugin = { openAnnotationAt: openLegacy };
    const callback = registeredCallback(openV3, openLegacy, plugin);

    callback.call(plugin, { action: "ob-ebook-open", workspace: workspaceId,
      book: "12345678-1234-4234-8234-123456789abc", annotation: "11111111-1234-4234-8234-123456789abc" });
    callback.call(plugin, { vault: "old-vault", book: "old-book", annotation: "old-annotation" });

    expect(openV3).toHaveBeenCalledExactlyOnceWith(plugin, expect.objectContaining({ workspace: workspaceId }));
    expect(openLegacy).not.toHaveBeenCalled();
  });

  it("validates decoded protocol DTOs, including foreign, unknown, missing, false and accessor fields", () => {
    const params = paramsFor("12345678-1234-4234-8234-123456789abc", "11111111-1234-4234-8234-123456789abc");
    expect(parseBookNoteBacklinkParamsV3(params, workspaceId)).toEqual({ ok: true, value: {
      workspaceId, bookId: params.book, annotationId: params.annotation,
    } });
    expect(parseBookNoteBacklinkParamsV3({ ...params, action: false }, workspaceId).ok).toBe(false);
    expect(parseBookNoteBacklinkParamsV3({ ...params, workspace: "foreign-workspace" }, workspaceId).ok).toBe(false);
    expect(parseBookNoteBacklinkParamsV3({ ...params, unexpected: true }, workspaceId).ok).toBe(false);
    expect(parseBookNoteBacklinkParamsV3({ action: "ob-ebook-open", workspace: workspaceId, book: params.book }, workspaceId).ok).toBe(false);
    const accessor = { action: "ob-ebook-open", workspace: workspaceId, book: params.book };
    Object.defineProperty(accessor, "annotation", { enumerable: true, get: () => { throw new Error("must not invoke callback getter"); } });
    expect(parseBookNoteBacklinkParamsV3(accessor, workspaceId).ok).toBe(false);
  });

  it.each([
    { host: "desktop", warm: false }, { host: "desktop", warm: true },
    { host: "mobile", warm: false }, { host: "mobile", warm: true },
  ])("uses real Store, Session, EPUB, BookNotes and paginator navigation for $host (warm=$warm)", async ({ host, warm }) => {
    const f = await annotatedFixture();
    const resolveSpy = vi.spyOn(V3ReaderSession.prototype, "resolveLocator");
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, host === "mobile", { notices });
    const reader = warm ? await harness.openWarmHost(f.bookId) : undefined;
    const noteLeaf = { view: { getViewType: () => "markdown" }, containerEl: document.createElement("div") };
    if (host === "desktop") harness.workspace.activeLeaf = noteLeaf;
    const identity = createBookNoteBacklinkV3({ workspaceId, bookId: f.bookId, annotationId: f.annotationIds[0] });
    expect(identity.ok).toBe(true);
    if (!identity.ok) throw new Error(identity.reason);
    const query: Record<string, string> = {};
    new URL(identity.value).searchParams.forEach((value, key) => { query[key] = value; });
    const callbackParams: Record<string, string> = { action: "ob-ebook-open", ...query };
    const originalWorkspace = callbackParams.workspace;
    const originalBook = callbackParams.book;
    const originalAnnotation = callbackParams.annotation;
    const startup = deferred<void>();
    harness.plugin._v3Startup = startup.promise;
    const operation = harness.run(callbackParams);
    callbackParams.workspace = "changed-after-callback";
    callbackParams.book = "00000000-0000-0000-0000-000000000000";
    callbackParams.annotation = "00000000-0000-0000-0000-000000000001";
    startup.resolve();
    const result = await operation;
    const hostFailure = harness.modal?._opening
      ? await harness.modal._opening.then(() => null, (error: unknown) => String((error as any)?.stack || error)) : null;

    expect(result, JSON.stringify({ errors: harness.ui.deps.console.error.mock.calls, hostFailure })).toMatchObject({ status: "exact", bookId: originalBook, annotationId: originalAnnotation,
      resolution: { status: "exact", payload: { href: "OPS/chapter.xhtml" } } });
    expect(notices).toEqual([]);
    expect(originalWorkspace).toBe(workspaceId);
    expect(harness.openBridge).toHaveBeenCalledOnce();
    expect(harness.legacyOpen).not.toHaveBeenCalled();
    const activeReader = reader || (host === "mobile" ? harness.modal : harness.leaf?.view);
    expect(activeReader.pager.flow.classList.contains("obe-epub-presentation")).toBe(true);
    expect(activeReader.pager.flow.dataset.firstLineIndent).toBe("none");
    expect(activeReader.pager.flow.querySelector("p")?.classList.contains("obe-epub-prose")).toBe(true);
    expect(activeReader.pager.spread).toBe(2);
    if (host === "desktop") {
      expect(harness.workspace.setActiveLeaf).toHaveBeenCalledWith(activeReader.leaf, { focus: true });
      expect(harness.workspace.activeLeaf).toBe(activeReader.leaf);
    }
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect(resolveSpy.mock.calls[0][0]).toMatchObject({ kind: "epub-text", payload: {
      href: "OPS/chapter.xhtml", range: { unit: "utf16", start: expect.any(Number), end: expect.any(Number) },
      quote: { exact: targetQuote },
    } });
    expect(resolveSpy.mock.calls[0][1].operationId).toContain("v3-locator-navigation");
    expect(resolveSpy.mock.calls[0][2]).toEqual({ origin: "highlight-backlink" });
    expectAcceptedPositionSave(harness.ui.stateSaves, activeReader, "backlink");
    if (warm) {
      expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
    } else {
      const expectedSource = sourceVaultPath(f);
      expect(harness.plugin.openReaderForBook).toHaveBeenCalledOnce();
      expect(harness.sourceOpensAtRoute).toEqual([0]);
      expect(harness.ui.deps.refreshV3BookProjection).toHaveBeenCalled();
      expect(f.vault.calls.some((call) => call.path === expectedSource)).toBe(true);
    }
    const closed = await activeReader._v3Session.dispose(operationContext(f.bookId));
    expect(closed.ok).toBe(true);
  });

  it("U4 classifies invalid, foreign, unavailable, detached, duplicate and tombstoned entries before cold source open", async () => {
    const f = await annotatedFixture();
    const pubOpen = vi.spyOn(f.app.publicationService, "open");
    const bookPath = projectionBookPath(f);
    const noteBinding = await f.app.workspaceStore.readBookNoteBinding!(f.bookId, operationContext(f.bookId));
    if (!noteBinding.ok) throw new Error(JSON.stringify(noteBinding));
    const notePath = noteBinding.value.notePath;
    const rawNote = f.vault.files.get(notePath)!.slice();
    const document = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!));
    const cases: Array<{ name: string; notice: string; before: () => void | Promise<void>; params: Record<string, unknown> }> = [
      { name: "invalid action", notice: "Could not open book: Invalid book-note link", before: () => undefined,
        params: { ...paramsFor(f.bookId, f.annotationIds[0]), action: false } },
      { name: "foreign workspace", notice: "Could not open book: This link belongs to another workspace", before: () => undefined,
        params: paramsFor(f.bookId, f.annotationIds[0], "another-workspace") },
      { name: "missing annotation", notice: "Highlight not found", before: () => undefined,
        params: paramsFor(f.bookId, "99999999-9999-4999-8999-999999999999") },
      { name: "detached annotation", notice: "Could not open book: The highlight is not available in a consistent state",
        before: () => { f.vault.files.delete(notePath); }, params: paramsFor(f.bookId, f.annotationIds[0]) },
      { name: "duplicate Markdown unit", notice: "Could not open book: Book data could not be verified",
        before: async () => {
        const parsed = await parseSemanticBookNoteV3(rawNote, f.bookId, workspaceId);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed));
        const unit = parsed.value.units.find((entry) => entry.annotationId === f.annotationIds[0]);
        if (!unit) throw new Error("missing annotation unit in real BookNotes file");
        const duplicate = rawNote.slice(unit.start, unit.end);
        const next = new Uint8Array(rawNote.length + duplicate.length);
        next.set(rawNote); next.set(duplicate, rawNote.length); f.vault.files.set(notePath, next);
      }, params: paramsFor(f.bookId, f.annotationIds[0]) },
      { name: "tombstoned annotation", notice: "Highlight not found", before: async () => {
        const parsed = await parseSemanticBookNoteV3(rawNote, f.bookId, workspaceId);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed));
        const entry = parsed.value.units.find((unit) => unit.annotationId === f.annotationIds[0]);
        if (!entry) throw new Error("missing live annotation entry hash");
        const current = { ...document, tombstones: [{ annotationId: f.annotationIds[0], status: "pending",
          expectedEntryHash: entry.entryHash, createdAt: timestamp }] };
        f.vault.files.set(bookPath, encoder.encode(JSON.stringify(current)));
      }, params: paramsFor(f.bookId, f.annotationIds[0]) },
    ];

    for (const testCase of cases) {
      f.vault.files.set(notePath, rawNote.slice());
      f.vault.files.set(bookPath, encoder.encode(JSON.stringify(document)));
      await testCase.before();
      const notices: string[] = [];
      const harness = makeProtocolHarness(f, false, { notices });
      const beforeCalls = f.vault.calls.length;
      await harness.run(testCase.params);
      expect(notices, testCase.name).toEqual([testCase.notice]);
      expect(harness.plugin.openReaderForBook, testCase.name).not.toHaveBeenCalled();
      expect(pubOpen, testCase.name).not.toHaveBeenCalled();
      expect(f.vault.calls.slice(beforeCalls).some((call) => call.path === sourceVaultPath(f)), testCase.name).toBe(false);
      expect(harness.legacyOpen, testCase.name).not.toHaveBeenCalled();
    }
  });

  it("U4 reports a missing book only when the Store-backed query proves its BookDocument is absent", async () => {
    const f = await annotatedFixture();
    const missingBookId = "77777777-7777-4777-8777-777777777777";
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const publicationOpen = vi.spyOn(f.app.publicationService, "open");
    const result = await harness.run(paramsFor(missingBookId, f.annotationIds[0]));

    expect(result).toMatchObject({ status: "failed", reason: "missing" });
    expect(notices).toEqual([`Book not found: ${missingBookId}`]);
    expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
    expect(publicationOpen).not.toHaveBeenCalled();
    expect(harness.legacyOpen).not.toHaveBeenCalled();
  });

  it.each([
    { code: "source-changed", summary: "Book data changed while opening the highlight" },
    { code: "conflict", summary: "Book data changed while opening the highlight" },
    { code: "cancelled", summary: "Opening the highlight was cancelled" },
    { code: "partial", summary: "Book data is incomplete" },
    { code: "failed", summary: "Could not open the highlight" },
    { code: "security-rejected", summary: "Book data could not be verified" },
  ] as const)("U4 maps typed $code without claiming the book is missing", async ({ code, summary }) => {
    const f = await annotatedFixture();
    const query = vi.spyOn(f.app.readerDataService, "queryBook").mockResolvedValue({
      ok: false, error: { code, retryable: false, message: "DOMAIN_MESSAGE_SECRET", cause: "CAUSE_SECRET" },
      operationId: "u4-typed-error",
    });
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));

    expect(result).toMatchObject({ status: "failed", reason: code });
    expect(notices).toEqual([`Could not open book: ${summary}`]);
    expect(notices.join(" ")).not.toMatch(/DOMAIN_MESSAGE_SECRET|CAUSE_SECRET|Book not found/);
    expect(query).toHaveBeenCalledOnce();
    expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
  });

  it("U4 keeps an arbitrary query exception out of the user-visible summary", async () => {
    const f = await annotatedFixture();
    vi.spyOn(f.app.readerDataService, "queryBook").mockRejectedValue(new Error("THROWN_MESSAGE_SECRET"));
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));

    expect(result).toMatchObject({ status: "failed", reason: "failed" });
    expect(notices).toEqual(["Could not open book: Could not open the highlight"]);
    expect(notices.join(" ")).not.toContain("THROWN_MESSAGE_SECRET");
    expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
  });

  it("does not fall back to legacy routing when a workspace tuple arrives with V3 disabled", async () => {
    const f = await annotatedFixture();
    const harness = makeProtocolHarness(f, false);
    harness.plugin.settings.v3DataEnabled = false;
    const previousCalls = f.vault.calls.length;
    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: "v3-unavailable" });
    expect(harness.plugin.openReaderForBook).not.toHaveBeenCalled();
    expect(harness.legacyOpen).not.toHaveBeenCalled();
    expect(f.vault.calls.slice(previousCalls).some((call) => call.path === sourceVaultPath(f))).toBe(false);
  });

  it("U4 reports a closed reader source as unavailable without querying its old Session or navigating", async () => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const oldSession = reader._v3Session as V3ReaderSession;
    const oldQuery = vi.spyOn(oldSession, "queryBook");
    const serviceQuery = vi.spyOn(f.app.readerDataService, "queryBook");
    const closed = await harness.closeReader(reader);
    expect(closed).toBeUndefined();
    expect(reader._v3Session).toBeNull();
    const previousCalls = f.vault.calls.length;
    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: "reader-unavailable" });
    expect(notices).toEqual(["Could not open book: The reader is unavailable"]);
    expect(oldQuery).not.toHaveBeenCalled();
    expect(serviceQuery).toHaveBeenCalledExactlyOnceWith(f.bookId,
      expect.objectContaining({ operationId: expect.stringContaining("v3-backlink-preflight") }));
    expect(f.vault.calls.slice(previousCalls).some((call) => call.path === sourceVaultPath(f))).toBe(false);
  });

  it("activates a hidden backlink target on hosts without revealLeaf", async () => {
    const f = await reloadedFixture(), geometry = coldGeometry();
    const harness = makeProtocolHarness(f, false, { rangeGeometry: geometry.rangeRect,
      onReader: reader => { reader.areaEl.dataset.coldGeometry = "true"; } });
    const activate = vi.fn((leaf: unknown) => {
      harness.workspace.activeLeaf = leaf;
      geometry.state.visible = true;
    });
    Object.assign(harness.workspace, { revealLeaf: undefined, setActiveLeaf: activate });
    expect(await harness.run(paramsFor(f.bookId, f.annotationIds[0])))
      .toMatchObject({ status: "exact", annotationId: f.annotationIds[0] });
    expect(activate).toHaveBeenCalledWith(harness.leaf, { focus: true });
    expect(harness.leaf.view.pager.spread).toBe(2);
  });

  it("does not let an obsolete cold route reveal over a newer warm URI", async () => {
    const gate = deferred<void>();
    const oldLeaf: any = { view: {}, setViewState: vi.fn(() => gate.promise) };
    const focus: string[] = [];
    const plugin: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true }, _v3BacklinkRequest: 1,
      app: { isMobile: true, workspace: { getLeavesOfType: () => [], getLeaf: () => oldLeaf,
        revealLeaf: () => focus.push("obsolete-cold") } } };
    const desktopPlatform = Function("Platform", `${functionSource("isMobileHost")}; return isMobileHost;`)({ isMobile: false });
    const route = Function("Notice", "V3MobileReaderModal", "V3_VIEW_TYPE", "isMobileHost", "recordV3Diagnostic", `${functionSource("publishV3ReaderRoute")}; ${functionSource("captureV3ReaderSource")}; return ({${methodSource("ReadingLibraryPlugin", "openReaderForBook")}}).openReaderForBook;`)(class {}, class {}, "ob-ebook-reader", desktopPlatform, vi.fn());
    const opened = route.call(plugin, "old-book", { id: 1 });
    plugin._v3BacklinkRequest = 2; focus.push("newer-warm");
    gate.resolve(); await opened._v3RouteReady;
    expect(focus).toEqual(["newer-warm"]);
    expect(oldLeaf.setViewState).toHaveBeenCalledWith(expect.objectContaining({ active: false }));
  });

  it.each(["removed", "finalized", "locator-replaced"])("refuses the already-observed same-revision %s target before dispatch", async (change) => {
    const f = await annotatedFixture(); const harness = makeProtocolHarness(f, false);
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    const resolve = vi.spyOn(session, "resolveLocator");
    const query = session.queryBook.bind(session);
    vi.spyOn(session, "queryBook").mockImplementation(async (ctx) => {
      const projection = await query(ctx);
      if (ctx.operationId.startsWith("v3-backlink-query-") && projection.ok) {
        const live = JSON.parse(decoder.decode(f.vault.files.get(projectionBookPath(f))!));
        const target = live.annotations.find((entry: any) => entry.annotationId === f.annotationIds[0]);
        if (change === "locator-replaced") target.locator.quote.exact = target.locator.quote.exact.replace(/./g, "X");
        else {
          live.annotations = [];
          if (change === "finalized") live.tombstones = [{ annotationId: f.annotationIds[0], status: "finalized",
            expectedEntryHash: projection.value.entries[0].entryHash, createdAt: live.updatedAt, finalizedAt: live.updatedAt }];
        }
        expect(validateBookDocumentV3(live).ok).toBe(true);
        f.vault.files.set(projectionBookPath(f), encoder.encode(JSON.stringify(live)));
      }
      return projection;
    });
    expect(await harness.run(paramsFor(f.bookId, f.annotationIds[0]))).toMatchObject({ status: "failed" });
    expect(resolve).not.toHaveBeenCalled(); expect(harness.ui.stateSaves).not.toHaveBeenCalled();
    expect(harness.workspace.revealLeaf).not.toHaveBeenCalled();
    await session.dispose(operationContext(f.bookId));
  });

  it("refuses a changed source identity observed after the fresh projection lookup", async () => {
    const f = await annotatedFixture();
    const harness = makeProtocolHarness(f, false);
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    const resolveSpy = vi.spyOn(session, "resolveLocator");
    const query = session.queryBook.bind(session);
    vi.spyOn(session, "queryBook").mockImplementation(async (context) => {
      const projection = await query(context);
      if (context.operationId.includes("v3-backlink-query") && projection.ok) {
        const path = projectionBookPath(f);
        const live = JSON.parse(decoder.decode(f.vault.files.get(path)!));
        live.source = { ...live.source, sha256: "b".repeat(64) };
        f.vault.files.set(path, encoder.encode(JSON.stringify(live)));
      }
      return projection;
    });
    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: expect.any(String) });
    expect(resolveSpy).not.toHaveBeenCalled();
    await session.dispose(operationContext(f.bookId));
  });

  it("U4 treats a missing Session projection as reader state, not proof of a missing BookDocument", async () => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    vi.spyOn(session, "queryBook").mockResolvedValue({ ok: false,
      error: { code: "missing", retryable: false, message: "no publication is open" }, operationId: "u4-session-missing" });

    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: "missing" });
    expect(notices).toEqual(["Could not open book: The reader is unavailable"]);
    await session.dispose(operationContext(f.bookId));
  });

  it("U4 classifies typed source-check failures without calling the book missing", async () => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const loadBook = vi.spyOn(f.app.readerDataService, "loadBook").mockResolvedValue({ ok: false,
      error: { code: "source-changed", retryable: false, message: "SOURCE_SECRET" }, operationId: "u4-source-check" });

    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: "source-changed" });
    expect(notices).toEqual(["Could not open book: Book data changed while opening the highlight"]);
    expect(notices.join(" ")).not.toContain("SOURCE_SECRET");
    expect(loadBook).toHaveBeenCalledOnce();
    await reader._v3Session.dispose(operationContext(f.bookId));
  });

  it.each([false, true])("U4 reports an unappliable semantic locator once without exposing locator internals (mobile=%s)", async (mobile) => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, mobile, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    reader._v3Sections = [];

    const result = await harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    expect(result).toMatchObject({ status: "failed", reason: "exact" });
    expect(notices).toEqual(["Could not open book: The highlight location is unavailable"]);
    expect(harness.ui.stateSaves).not.toHaveBeenCalled();
    await session.dispose(operationContext(f.bookId));
  });

  it.each([false, true])("U4 delegates a typed locator failure to the sanitized URI notice (mobile=%s)", async (mobile) => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, mobile, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    vi.spyOn(session, "resolveLocator").mockResolvedValue({ ok: false,
      error: { code: "failed", retryable: false, message: "LOCATOR_MESSAGE_SECRET" }, operationId: "u4-locator-failure" });

    expect(await harness.run(paramsFor(f.bookId, f.annotationIds[0]))).toMatchObject({ status: "failed", reason: "failed" });
    expect(notices).toEqual(["Could not open book: Could not open the highlight"]);
    expect(notices.join(" ")).not.toContain("LOCATOR_MESSAGE_SECRET");
    expect(harness.ui.stateSaves).not.toHaveBeenCalled();
    await session.dispose(operationContext(f.bookId));
  });

  it("U4 reports an unmeasurable backlink layout once through the URI owner", async () => {
    const f = await annotatedFixture();
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    Object.defineProperty(reader.areaEl, "clientWidth", { configurable: true, value: 0 });

    expect(await harness.run(paramsFor(f.bookId, f.annotationIds[0]))).toMatchObject({ status: "failed", reason: "layout-unavailable" });
    expect(notices).toEqual(["Could not open book: The highlight location is unavailable"]);
    expect(harness.ui.stateSaves).not.toHaveBeenCalled();
    await session.dispose(operationContext(f.bookId));
  });

  it("U4 keeps a newer URI silent when the stale older projection query fails", async () => {
    const f = await annotatedFixture(2);
    const notices: string[] = [];
    const harness = makeProtocolHarness(f, false, { notices });
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    const resolveSpy = vi.spyOn(session, "resolveLocator");
    const query = session.queryBook.bind(session);
    const entered = deferred<void>();
    const release = deferred<void>();
    let blockFirst = true;
    vi.spyOn(session, "queryBook").mockImplementation(async (context) => {
      const result = await query(context);
      if (context.operationId.includes("v3-backlink-query") && blockFirst) {
        blockFirst = false;
        entered.resolve();
        await release.promise;
        return { ok: false, error: { code: "failed", retryable: false, message: "OLDER_SECRET" },
          operationId: result.operationId };
      }
      return result;
    });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await entered.promise;
    const newer = harness.run(paramsFor(f.bookId, f.annotationIds[1]));
    const current = await newer;
    release.resolve();
    const stale = await older;
    expect(current).toMatchObject({ status: "exact", annotationId: f.annotationIds[1] });
    expect(stale).toEqual({ status: "stale" });
    expect(notices).toEqual([]);
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect((resolveSpy.mock.calls[0]?.[0] as any).payload.quote.exact).toBe(secondQuote);
    expectAcceptedPositionSave(harness.ui.stateSaves, reader, "backlink");
    expect(reader.pager.spread).toBe(3);
    await session.dispose(operationContext(f.bookId));
  });

  it("lets an explicit page navigation supersede a backlink whose locator resolution completes late", async () => {
    const f = await annotatedFixture();
    const harness = makeProtocolHarness(f, false);
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    const resolve = session.resolveLocator.bind(session);
    const entered = deferred<void>();
    const release = deferred<void>();
    const resolveSpy = vi.spyOn(session, "resolveLocator").mockImplementation(async (...args) => {
      const value = await resolve(...args);
      if (args[2]?.origin === "highlight-backlink") {
        entered.resolve();
        await release.promise;
      }
      return value;
    });
    const operation = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await entered.promise;
    harness.ui.navigateV3ReaderHost(reader, "next");
    release.resolve();
    expect(await operation).toEqual({ status: "stale" });
    expect(reader.pager.spread).toBe(1);
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect(harness.ui.stateSaves.mock.calls.map((call: any[]) => call[1])).toEqual(["page"]);
    expectAcceptedPositionSave(harness.ui.stateSaves, reader, "page");
    await session.dispose(operationContext(f.bookId));
  });

  it("lets a newer URI supersede an older backlink after its locator resolution returns", async () => {
    const f = await annotatedFixture(2);
    const harness = makeProtocolHarness(f, false);
    const reader = await harness.openWarmHost(f.bookId);
    const session = reader._v3Session as V3ReaderSession;
    const resolve = session.resolveLocator.bind(session);
    const entered = deferred<void>();
    const release = deferred<void>();
    let blockFirst = true;
    const resolveSpy = vi.spyOn(session, "resolveLocator").mockImplementation(async (...args) => {
      const value = await resolve(...args);
      if (args[2]?.origin === "highlight-backlink" && blockFirst) {
        blockFirst = false;
        entered.resolve();
        await release.promise;
      }
      return value;
    });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await entered.promise;
    const newer = harness.run(paramsFor(f.bookId, f.annotationIds[1]));
    const current = await newer;
    release.resolve();
    const stale = await older;
    expect(current).toMatchObject({ status: "exact", annotationId: f.annotationIds[1] });
    expect(stale).toEqual({ status: "stale" });
    expect(reader.pager.spread).toBe(3);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect((resolveSpy.mock.calls[0]?.[0] as any).payload.quote.exact).not.toBe(secondQuote);
    expect((resolveSpy.mock.calls[1]?.[0] as any).payload.quote.exact).toBe(secondQuote);
    expectAcceptedPositionSave(harness.ui.stateSaves, reader, "backlink");
    await session.dispose(operationContext(f.bookId));
  });

  it("does not route an obsolete cold preflight after a newer URI arrives", async () => {
    const f = await annotatedFixture(2);
    const resolveSpy = vi.spyOn(V3ReaderSession.prototype, "resolveLocator");
    const harness = makeProtocolHarness(f, false);
    const readerDataService: any = f.app.readerDataService;
    const query = readerDataService.queryBook.bind(readerDataService);
    const entered = deferred<void>();
    const release = deferred<void>();
    let blockFirst = true;
    vi.spyOn(readerDataService, "queryBook").mockImplementation(async (...args: any[]) => {
      const [bookId, context] = args as [string, OperationContext];
      const result = await query(bookId, context);
      if (context.operationId.includes("v3-backlink-preflight") && blockFirst) {
        blockFirst = false;
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await entered.promise;
    const newer = harness.run(paramsFor(f.bookId, f.annotationIds[1]));
    const current = await newer;
    release.resolve();
    const stale = await older;
    expect(current).toMatchObject({ status: "exact", annotationId: f.annotationIds[1] });
    expect(stale).toEqual({ status: "stale" });
    expect(harness.plugin.openReaderForBook).toHaveBeenCalledOnce();
    expect(harness.sourceOpensAtRoute).toEqual([0]);
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect((resolveSpy.mock.calls[0]?.[0] as any).payload.quote.exact).toBe(secondQuote);
    expectAcceptedPositionSave(harness.ui.stateSaves, harness.leaf.view, "backlink");
    await harness.ui.closeV3ReaderHost(harness.leaf.view);
  });

  it("keeps a newer URI queued during cold layout readiness and skips the superseded request", async () => {
    const f = await annotatedFixture(2);
    const resolveSpy = vi.spyOn(V3ReaderSession.prototype, "resolveLocator");
    const harness = makeProtocolHarness(f, false);
    const queuedFrames: FrameRequestCallback[] = [];
    const scheduleFrame = vi.mocked(window.requestAnimationFrame).getMockImplementation()!;
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => { queuedFrames.push(callback); return queuedFrames.length; });
    const older = harness.run(paramsFor(f.bookId, f.annotationIds[0]));
    await vi.waitFor(() => expect(queuedFrames.length).toBeGreaterThan(0));
    const reader = harness.leaf.view;
    expect(reader._v3Session).toBeInstanceOf(V3ReaderSession);
    const newer = harness.run(paramsFor(f.bookId, f.annotationIds[1]));
    // Both intents have arrived before the first layout frame. Release that gate,
    // then let subsequent frames run even if detached chapter construction yields.
    vi.mocked(window.requestAnimationFrame).mockImplementation(scheduleFrame);
    for (const frame of queuedFrames.splice(0)) scheduleFrame(frame);
    const current = await newer;
    const stale = await older;
    expect(current).toMatchObject({ status: "exact", annotationId: f.annotationIds[1] });
    expect(stale).toEqual({ status: "stale" });
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect((resolveSpy.mock.calls[0]?.[0] as any).payload.quote.exact).toBe(secondQuote);
    expectAcceptedPositionSave(harness.ui.stateSaves, reader, "backlink");
    expect(reader.pager.spread).toBe(3);
    await reader._v3Session.dispose(operationContext(f.bookId));
  });
});

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
