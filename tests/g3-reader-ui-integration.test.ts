import { createEl } from "../src/document-elements";
import { isComposingKey } from "../src/keyboard-composition";
import { appendSummary } from "../src/reader-actions/summary";
import { releaseReaderModal } from "../src/reader-host/interaction-state";
import { reflowDestination, committedHighlightStatus, mobileSelectionCurrent } from "../src/reader-continuation";
import { mountFootnoteReturn } from "../src/reader-actions/footnote-control";
import { closeReaderPanel, toggleReaderPanel } from "../src/reader-host/panel-controller";
import { beginClipboardWrite } from "../src/clipboard-write";
import { pendingSelectionMatches } from "../src/reader-actions";
import { captureV3Translation } from "../src/reader-actions/v3-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import JSZip from "jszip";
import { createDomainError, errorResult, validateEpubTextLocator, type JsonObject, type OperationContext, EPUB_TEXT_NORMALIZATION } from "../src/data/contracts";
import { isProjectionCoverageV1, sameProjectionCoverage, readingStateCopyProtectionDetail, readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { validateReaderSelection } from "../src/selection-highlight";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { applyEpubPresentation } from "../src/epub-presentation";
import { createQuoteBacklinkV3 } from "../src/data/book-note-backlink-v3";
import { DEFAULT_QUOTE_BACKLINK, layoutDefaultV3Quote } from "../src/v3-default-quote";
import { readReaderPreferences } from "../src/reader-settings";
import { createV3CompositionInput } from "../src/data/v3-composition-input";
import { V3ReaderSession } from "../src/data/reader-session";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { createV3Runtime } from "../src/data/v3-runtime";
import { projectionBookHash } from "../src/data/projection-coverage-v1";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import * as anchor from "../src/anchor";
import { artifactBasename, artifactRootForPath, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { describeArtifacts, type ArtifactLocation } from "../src/data/internal-artifact-tools";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { combinedRuntimeSource as mainSource, findRuntimeClass, findRuntimeClassMethod } from "./helpers/runtime-sources";
import * as readerUi from "../src/reader-ui";
import { Paginator } from "../src/reader-layout/paginator";
import { measureEpubTargetSpreads } from "../src/reader-viewport";
import { getIntlLocale, getUiLocale, onUiLocaleChange, setUiLocale, uiText as actualUiText } from "../src/i18n";
import { readerLoadingSdkDom, realV3ReaderLoadingBindings, v3ReaderLoadingAstSources } from "./helpers/v3-reader-loading-ast";

const file = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const timestamp = "2026-10-04T00:00:00.000Z";
const platform = { kind: "desktop" as const, subscribeLifecycle: () => () => undefined };
const context = (bookId?: string): OperationContext => ({ operationId: "g3-ui-integration", generation: 0,
  signal: new AbortController().signal, ...(bookId ? { bookId } : {}) });
const encoder = new TextEncoder();

function isDescribedBookReplacementSlot(path: string, bookId: string, role: "candidate" | "preimage"): boolean {
  const root = artifactRootForPath(path);
  if (!root) return false;
  const basename = artifactBasename(root), prefix = "ob-ebook-staging-";
  if (!basename.startsWith(prefix)) return false;
  const described = describeArtifacts({ kind: "json-replacement", id: basename.slice(prefix.length), area: "books", bookId });
  return Array.isArray(described) && (described as readonly ArtifactLocation[])
    .some(location => location.slots.some(slot => slot.path === path && slot.role === role));
}

function functionSource(name: string): string {
  const statement = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!statement) throw new Error(`missing ${name}`);
  return statement.getText(file);
}

function methodSource(className: string, name: string): string {
  const method = findRuntimeClassMethod(file, className, name);
  if (method) return method.getText(file);
  throw new Error(`missing ${className}.${name}`);
}
function productionReaderActions(): Array<{ id: string; group: "primary" | "more" | "navigation"; label: string; icon: string; run: () => void }> {
  const declaration = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === "installV3ReaderUi");
  if (!declaration) throw new Error("missing installV3ReaderUi");
  const property = (object: ts.ObjectLiteralExpression, name: string) => object.properties.find((item) =>
    ts.isPropertyAssignment(item) && item.name.getText(file) === name);
  const actionLists: ts.ObjectLiteralExpression[][] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "createReaderUi") {
      const options = node.arguments[0];
      if (options && ts.isObjectLiteralExpression(options)) {
        const actionsProperty = property(options, "actions");
        if (actionsProperty && ts.isPropertyAssignment(actionsProperty) && ts.isArrayLiteralExpression(actionsProperty.initializer)) {
          actionLists.push(actionsProperty.initializer.elements.filter(ts.isObjectLiteralExpression));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration);
  const actionNodes = actionLists.at(-1);
  if (!actionNodes) throw new Error("missing production Reader actions");
  const stringValue = (action: ts.ObjectLiteralExpression, name: string): string => {
    const value = property(action, name);
    return value && ts.isPropertyAssignment(value) && ts.isStringLiteral(value.initializer) ? value.initializer.text : "";
  };
  return actionNodes.map((action) => ({ id: stringValue(action, "id"),
    group: stringValue(action, "group") as "primary" | "more" | "navigation",
    label: stringValue(action, "label"), icon: stringValue(action, "icon"), run: () => {} }));
}

function productionReaderObjectClickSource(): string {
  const declaration = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === "installV3ReaderUi");
  if (!declaration) throw new Error("missing installV3ReaderUi");
  let callback = "";
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "createReaderUi") {
      const options = node.arguments[0];
      if (options && ts.isObjectLiteralExpression(options)) {
        const property = options.properties.find((item) => ts.isPropertyAssignment(item)
          && item.name.getText(file) === "onObjectClick");
        if (property && ts.isPropertyAssignment(property)) callback = property.initializer.getText(file);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration);
  if (!callback) throw new Error("missing production Reader object click callback");
  return callback;
}

function commandCallbackSource(id: string): string {
  let callback = "";
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "addLocalizedCommand") {
      const spec = node.arguments[0];
      if (spec && ts.isObjectLiteralExpression(spec)) {
        const identifier = spec.properties.find((prop) => ts.isPropertyAssignment(prop) && prop.name.getText(file) === "id");
        if (identifier && ts.isPropertyAssignment(identifier) && ts.isStringLiteral(identifier.initializer) && identifier.initializer.text === id) {
          const prop = spec.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText(file) === "checkCallback");
          if (prop && ts.isPropertyAssignment(prop)) callback = prop.initializer.getText(file);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!callback) throw new Error(`missing command ${id}`);
  return callback;
}

function variableSource(name: string): string {
  for (const statement of file.statements) {
    if (ts.isClassDeclaration(statement) && statement.name?.text === name) return statement.getText(file);
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations.find((item) => item.name.getText(file) === name);
    if (declaration) return `const ${declaration.getText(file)};`;
  }
  throw new Error(`missing ${name}`);
}

const domDescriptors = new Map<string, PropertyDescriptor | undefined>();
const rangeDescriptors = new Map<string, PropertyDescriptor | undefined>();
function installDomHelpers() {
  const helpers: Record<string, (this: HTMLElement, ...args: any[]) => any> = {
    empty() { this.replaceChildren(); },
    addClass(...names: string[]) { this.classList.add(...names.flatMap((name) => name.split(/\s+/).filter(Boolean))); },
    removeClass(...names: string[]) { this.classList.remove(...names.flatMap((name) => name.split(/\s+/).filter(Boolean))); },
    toggleClass(name: string, enabled: boolean) { this.classList.toggle(name, enabled); },
    setText(text: string) { this.textContent = text; return this; },
    createSpan(options: any = {}) { return this.createEl("span", typeof options === "string" ? { cls: options } : options); },
    createDiv(cls = "") { const el = document.createElement("div"); el.className = cls; this.append(el); return el; },
    createEl(tag: string, options: any = {}) {
      const el = document.createElement(tag);
      if (options.text !== undefined) el.textContent = options.text;
      if (options.cls) el.className = options.cls;
      this.append(el); return el;
    },
  };
  for (const [name, value] of Object.entries(helpers)) {
    domDescriptors.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
}

function paginatorClass() {
  // Match main's real premeasurement imports: a no-op presentation stub would
  // hide typography/coordinate regressions in the rebuilt publication DOM.
  return Paginator;
}

const settings: any = { fontFamily: "georgia", fontSize: 18, lineHeight: 1.6, columns: "1", readMode: "pages", vAlign: "top" };
function installLayout() {
  for (const name of ["offsetWidth", "clientWidth"] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(900);
  for (const name of ["offsetHeight", "clientHeight"] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const left = this.classList.contains("obe-end") ? Number(this.dataset.testEndLeft ?? 3600) : 0;
    return { left, right: left + 900, top: 0, bottom: 700, width: 900, height: 700, x: left, y: 0, toJSON() {} };
  });
  const rangeRect = (range: Range): DOMRect => {
    const node = range.startContainer;
    const element = node.nodeType === 1 ? node as Element : node.parentElement;
    // Generated STYLE/SCRIPT text has no native drawable Range. Giving it the
    // page's rectangle makes visible-point capture select non-publication CSS.
    return element && !element.closest("style,script") ? element.getBoundingClientRect()
      : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} };
  };
  if (!rangeDescriptors.has("getClientRects")) rangeDescriptors.set("getClientRects", Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects"));
  if (!rangeDescriptors.has("getBoundingClientRect")) rangeDescriptors.set("getBoundingClientRect", Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect"));
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, writable: true, value(this: Range) {
    const rect = rangeRect(this);
    return rect.width > 0 && rect.height > 0 ? [rect] : [];
  } });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, writable: true, value(this: Range) { return rangeRect(this); } });
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { queueMicrotask(() => callback(0)); return 1; });
}

function selectionListenerSource() {
  let result = "";
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && node.left.getText(file) === "reader._v3SelectionListener"
      && ts.isArrowFunction(node.right)) result = node.right.getText(file);
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!result) throw new Error("missing real V3 selection listener");
  return result;
}

async function syntheticEpub(body: string | readonly string[] = '<p>Alpha <strong>Beta</strong> after.</p><p>Another paragraph.</p>'): Promise<Uint8Array> {
  const zip = new JSZip();
  const bodies = typeof body === "string" ? [body] : body;
  const chapters = bodies.map((content, index) => ({ content, id: `chapter-${index}`,
    href: index === 0 ? "chapter.xhtml" : `chapter-${index}.xhtml` }));
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OPS/content.opf", `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">ui-fixture</dc:identifier><dc:title>UI fixture</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-04T00:00:00Z</meta></metadata><manifest>${chapters.map(({ id, href }) => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${chapters.map(({ id }) => `<itemref idref="${id}"/>`).join("")}</spine></package>`);
  for (const { content, href } of chapters) {
    zip.file(`OPS/${href}`, `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>UI fixture</title></head><body>${content}</body></html>`);
  }
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

async function fixture(body?: string | readonly string[]) {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId: "ui-integration-workspace", createdAt: timestamp })));
  const result = createV3Runtime("g3-ui", { v3DataEnabled: true }, createV3CompositionInput(vault, platform));
  if (!result.ok || !result.value.enabled) throw new Error(JSON.stringify(result));
  const app = result.value.application;
  const initialized = await app.readerDataService.initialize(context());
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const imported = await app.readerDataService.importBook({ fileName: "ui-fixture.epub", bytes: await syntheticEpub(body) }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error(JSON.stringify(imported));
  const session = new V3ReaderSession(app);
  const opened = await session.load(imported.value.bookId, context(imported.value.bookId));
  if (!opened.ok) throw new Error(JSON.stringify(opened));
  return { vault, app, bookId: imported.value.bookId, session, opened };
}

function requiredEntry(projection: any, id: string): any {
  const entry = projection.entries.find((item: any) => item.annotationId === id);
  if (!entry) throw new Error(`missing projection entry ${id}`);
  return entry;
}

function actualNoteEditorImplementations(Notice: any) {
  class SdkModal {
    static last: any;
    contentEl = document.createElement("div");
    modalEl = document.createElement("div");
    constructor(_app: unknown) { this.modalEl.append(this.contentEl); SdkModal.last = this; }
    onOpen() {}
    onClose() {}
    open() { document.body.append(this.modalEl); this.onOpen(); }
    close() { this.modalEl.remove(); this.onClose(); }
  }
  const declarations = [
    variableSource("themes"), variableSource("hlColors"), variableSource("V3_HIGHLIGHT_COLORS"),
    functionSource("makeEl"), functionSource("isRecord"), functionSource("isElement"), functionSource("isHtmlElement"),
    functionSource("readerHost"), functionSource("docOf"), functionSource("winOf"),
    functionSource("uiControls"), functionSource("uiFocusables"), functionSource("captureUiState"), functionSource("restoreUiState"),
    functionSource("palette"), functionSource("resolveReaderTheme"), functionSource("applyReaderOverlayTheme"), functionSource("isMobileHost"),
    functionSource("autoFocus"), functionSource("blurOnTapOutside"), functionSource("subscribeUiLocale"),
    functionSource("v3ReaderIcon"), variableSource("V3NoteEditor"),
    variableSource("V3HighlightCommentModal"), variableSource("V3ReaderNoteSheet"),
  ].join("\n");
  const actual = Function("createEl", "isComposingKey", "Modal", "createReaderSheetUi", "getIntlLocale", "onUiLocaleChange", "setIcon", "uiText", "Notice", "Platform", "invokeV3UiAction",
    `${declarations}; return { Modal, ReaderNoteEditor: V3NoteEditor, HighlightCommentModal: V3HighlightCommentModal, V3ReaderNoteSheet, resolveReaderTheme };`)(
    createEl, isComposingKey, SdkModal, readerUi.createReaderSheetUi, getIntlLocale, onUiLocaleChange, setSdkIcon, actualUiText, Notice,
    { isMobile: false }, (action: () => unknown) => action(),
  );
  class NoteSheet extends actual.V3ReaderNoteSheet {
    static last: any;
    constructor(...args: any[]) { super(...args); NoteSheet.last = this; }
  }
  return { ...actual, NoteSheet };
}

function realNoteModalClass(implementations: ReturnType<typeof actualNoteEditorImplementations>) {
  return implementations.HighlightCommentModal;
}

function uiFunctions(realModal = false, mobile = false, android = false) {
  const names = [
    "dismissReaderPanel", "makeEl", "readerHost", "docOf", "winOf", "v3ReaderIcon", "readerPopupIcon", "v3ActionButton", "installV3ReaderKeyboard", "releaseV3ReaderOverlay", "prepareV3ReaderOverlay", "claimV3ReaderOverlay", "syncV3ReaderPopup", "syncV3ReaderPanel", "rebuildV3ChapterProgress",
    "configuredBacklinkLabel", "escapeReaderQuoteText", "formatV3ReaderQuote", "captureV3ReaderQuote", "copyV3ReaderQuote", "copyToClipboard",
    "readerQuoteTextForRange", "v3ReaderQuoteText", "cssHighlightsOf", "nativeHighlightConstructor", "selectionTextRanges", "textBoundaryOffset", "compareDomPoints", "rangeIntersectsTextNode",
    "readerRangeInsideFlow", "viewInFlight", "isV3ReaderMode", "readerContentReady", "highlightRowsForView", "readerMutationState", "readerMutationIsCurrent", "v3OriginalResult", "mutateV3OriginalHighlight", "saveV3OriginalSelection", "openV3OriginalNote", "openStoredHighlightEditWhenReady", "preparePendingSelection", "flushQueuedAnnotationRender", "openAttachedNoteForView", "snapshotHighlightPopupTarget", "ensureMobileHighlightPopupController", "mobileHighlightPopupButton", "mobilePopupActionOptions", "addMobileHighlightPrimaryActions", "renderMobileHighlightPopup", "closeHighlightSelectionMenu", "clearMobileHighlightPopupState", "resolveHighlightCss", "highlightHasNote", "showHighlightRemovalMenu", "addSelectionBarButtons", "addSelectionMoreButton", "addHighlightRemovalItems", "removeHighlightForView", "removeNoteForView", "confirmHighlightAction", "runHighlightAction", "renderV3RetainedDrafts", "v3BookHasPendingRecovery", "beginV3PendingRecovery", "v3PendingRecoveryIsCurrent", "setV3PendingRecoveryStatus", "recoverV3PendingBook", "renderV3PendingRecovery", "g2Context", "setV3ReaderStatus", "v3DraftKey", "v3DraftMap", "retainV3Draft", "clearV3Draft", "announceV3RetainedDraft",
    "mobileHighlightPopupSelectionIsTransient", "mobileHighlightPopupSelectionIsCurrent", "handleSelectionCheck", "showPopupImpl", "hidePopupImpl", "openHighlightEdit", "buildHighlightsList",
    "v3HostIsCurrent", "v3NoteRequestOwner", "beginV3NoteRequest", "v3NoteRequestIsCurrent", "v3NoteRequestForTarget", "captureV3NoteOpening", "v3BacklinkRequestOwnsHost", "failV3ReaderOpening", "v3LocatorRangeRect",
    "v3BufferedHighlightViews", "renderV3BufferedHighlightRows", "setV3MarkColor", "unwrapV3BufferedHighlightMarks", "renderV3BufferedHighlightMarks", "openV3PendingHighlightControls", "v3BufferedHighlightRow", "v3BufferedActionScope", "runV3BufferedHighlightAction", "resolveV3BufferedHighlight", "openV3BufferedHighlightNote", "acknowledgeV3HighlightPresentation", "installV3BufferedWriteLifecycle", "repaintV3BufferedReaders", "v3NativeSelectionMatches", "applyV3BufferedMutation",
    "v3EntryHasNote", "v3SameSelector", "v3RemovalTargetMatches", "makeV3IntentToken", "v3IntentIsCurrent", "notifyV3HighlightUi", "v3HighlightOperationIsCurrent", "v3HighlightFeedbackIsCurrent", "beginV3HighlightPreview", "applyV3OriginalPopupColor",
    "v3SelectionActionIsCurrent", "closeV3HighlightPopup", "captureV3SelectionAction", "v3PopupPanel", "v3PopupButton",
    "renderV3SelectionPopup", "renderV3HighlightControls", "openV3HighlightControls", "runV3SelectionAction",
    "v3HighlightRetryMap", "retainV3HighlightRetry", "clearV3HighlightRetry", "retryV3HighlightCreation",
    "refreshV3BookProjection", "updateV3SourceDiagnostic", "updateV3NoteDiagnostic", "unwrapV3HighlightMarks", "clearV3PaintedHighlights", "v3HighlightPaintScopeIsCurrent", "captureV3SingleRemovalDisplay", "v3HighlightFragmentsMatch", "v3CurrentHighlightPresentation", "tryV3HighlightColorPaint", "captureV3StoredActionScope", "applyV3HighlightColorReceipt", "bindV3PaintedMarkFallback", "renderV3HighlightMarks", "v3SectionHasText",
    "v3SectionHasImage", "v3SelectionFromRange", "v3CurrentResumeSelection", "v3NavigationRecordIsCurrent",
    "acknowledgeV3PositionCommit", "saveV3ReadingPosition", "v3PositionAttemptSettled", "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult", "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies", "openV3ReadingPositionResolution", "confirmV3Action", "readCurrentV3Entry", "v3MutationState", "queueV3ProjectionRefresh", "refreshV3MutationProjection", "captureV3RemovedNoteRecovery", "applyV3Mutation", "removeV3Note",
    "openV3NoteEditor", "createV3HighlightFromSelection", "changeV3HighlightColor", "removeV3Highlight",
    "followFootnote", "showFootnoteReturn", "hideFootnoteReturn", "applyV3RuntimeTarget", "navigateV3RuntimeTarget", "jumpV3OriginalReaderBlock", "jumpV3ReaderPage", "navigateV3ReaderHost", "showV3NavigationChrome", "navigateV3ReaderLocator", "applyV3LocatorResolution", "v3NavigationFeedbackKey", "captureV3SemanticOrigin", "v3SemanticNavigationTarget", "commitV3SemanticReturn", "pauseV3SemanticReturnBudget", "resumeV3SemanticReturnBudget", "stopV3SemanticReturnTimer", "scheduleV3SemanticReturnExpiry", "cancelV3SemanticReturnRequest", "finishV3SemanticReturnRequest", "v3SemanticReturnLabel", "popV3SemanticReturn", "clearV3SemanticReturn", "currentV3SemanticReturn", "renderV3SemanticReturn", "canActivateV3SemanticReturn", "returnV3ReaderNavigation", "prepareV3BacklinkNavigation", "v3NavigationRecord", "v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", "reflowV3OriginalReader", "buildV3ReaderPages", "suppressV3ProgrammaticScroll", "nextV3ReaderToken", "resolveV3ReaderLayout", "disposeV3ReaderSession", "closeV3ReaderHost",
    "v3OrdinaryOpeningIsCancelled", "releaseV3ReaderHostSurface", "disposeV3ReaderUi",
    "beginV3ReaderReflowVeil", "disposeV3ReaderReflowVeil",
    "disposeV3ReaderLoading", "v3ReaderLoadingIsCurrent", "beginV3ReaderLoading", "adoptV3ReaderLoading",
    "showV3ReaderLoadingCover", "failV3ReaderLoading", "settleV3ReaderLoadingTask", "retryV3ReaderLoading",
    "finishV3ReaderLoading", "installV3LocalReadingStats", "startV3ReaderHost",
  ];
  const declarations = [variableSource("V3_NOTE_STATUS_KEYS"), variableSource("V3_SOURCE_STATUS_KEYS"), variableSource("V3_HIGHLIGHT_COLORS"), variableSource("hlColors"), variableSource("V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS"), functionSource("invokeV3UiAction"), functionSource("v3ActionButton"), functionSource("clearV3ReadingDraft"), ...names.map(functionSource), v3ReaderLoadingAstSources(names)].join("\n");
  const notices: Array<{ message: string; duration?: number }> = [];
  const Notice = class { constructor(message: string, duration?: number) { notices.push({ message, duration }); } };
  const noteImplementations = actualNoteEditorImplementations(Notice);
  const dependencies = {
    createEl, isComposingKey, reflowDestination, committedHighlightStatus, mobileSelectionCurrent, mountFootnoteReturn, closeReaderPanel,
    ...realV3ReaderLoadingBindings, beginClipboardWrite, captureV3Translation, pendingSelectionMatches, Platform: { isAndroidApp: android },
    Notice, isProjectionCoverageV1, sameProjectionCoverage, projectionBookHash, measureEpubTargetSpreads,
    requestV3ReaderClose: vi.fn(async () => false),
    closeOwnedV3ReaderHost: vi.fn(),
    openV3ReaderHost: vi.fn(async () => undefined),
    DEFAULT_QUOTE_BACKLINK, layoutDefaultV3Quote, createQuoteBacklinkV3, createBookNoteBacklinkV3: () => ({ ok: false }), V3_VIEW_TYPE: "ob-ebook-reader", Modal: noteImplementations.Modal,
    V3ReaderNoteSheet: noteImplementations.NoteSheet, TranslateModal: class { open() {} },
    setIcon: setSdkIcon, CSS: { escape: (s: string) => s }, clearNativeReaderSelection: (r: any) => r.areaEl.ownerDocument.getSelection().removeAllRanges(), captureV3Selection, readingStateCopyProtectionDetail, readerDataCommandForIntent, EPUB_TEXT_NORMALIZATION, buildSectionTextMap, epubTextFragments: anchor.epubTextFragments,
    scheduleV3ReadingPositionSave: vi.fn(), clearFoundIn: vi.fn(), markFoundIn: vi.fn(), buildV3ReaderTocPanel: vi.fn(), updateV3ReaderPageUI: vi.fn(), jumpV3ReaderSection: vi.fn(), validateReaderSelection, paintSelectionOnView: vi.fn(), clearHighlightPointerGuard: vi.fn(),
    clearReaderSelectionPaint: vi.fn(), selectionRect: () => ({}),
    selOf: (el: HTMLElement) => el.ownerDocument.getSelection(), window,
    visibleReaderTextPoint: readerUi.visibleReaderTextPoint, MutationObserver: window.MutationObserver,
    bindMobileHighlightPopupKeyboard: vi.fn(), iconLabel: (el: HTMLElement, _icon: string, label: string) => el.textContent = label, svgIcon: vi.fn(), renderSvgIcon: vi.fn(), highlightColorName: (id: string) => id,
    newReaderAnnotationId: () => crypto.randomUUID(), noteDefaultHighlightColor: () => "yellow", uiResultMessage: () => "failed",
    resolveReaderTheme: noteImplementations.resolveReaderTheme, deferReaderOverlayCommit: (_r: any, _state: any, commit: () => void) => commit(),
    appendSummary, buildV3ContentsHighlights: vi.fn(),
    Menu: class {
      static last: any; items: any[] = [];
      element = document.createElement("div");
      hidden?: () => void;
      constructor() { (this.constructor as any).last = this; this.element.setAttribute("role", "menu"); }
      addItem(build: (item: any) => void) {
        const menu = this;
        const button = document.createElement("button"); button.setAttribute("role", "menuitem");
        const item = { title: "", action: () => {}, setTitle(title: string) { this.title = title; button.textContent = title; return this; },
          setIcon() { return this; }, setWarning() { return this; },
          onClick(action: () => void) { this.action = () => { menu.hide(); action(); }; return this; } };
        build(item); this.items.push(item); button.addEventListener("click", () => item.action()); this.element.append(button);
      }
      addSeparator() {}
      onHide(callback: () => void) { this.hidden = callback; return this; }
      showAtMouseEvent() { document.body.append(this.element); }
      hide() { this.element.remove(); const callback = this.hidden; this.hidden = undefined; callback?.(); }
    },
    rangeForEpubTextLocation: (...args: Parameters<typeof rangeForEpubTextLocation>) => {
      const range = rangeForEpubTextLocation(...args);
      if (!range) return range;
      const node = range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement!;
      const rect = node.getBoundingClientRect();
      return Object.assign(range, { getClientRects: () => [rect], getBoundingClientRect: () => rect });
    }, renderV3HighlightsPanel: vi.fn(),
    isMobileHost: () => mobile, positionHighlightPopup: vi.fn(),
    updateV3SelectionActions: vi.fn(), recordV3Diagnostic: vi.fn(), recordV3OpeningException: vi.fn(),
    ensureV3DiagnosticsStatusButton: vi.fn(), copyV3Diagnostics: vi.fn(),
    uiText: (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g,
      (_match, index: string) => String(args[Number(index)] ?? "")), console,
    crypto, ConfirmModal: class {
      constructor(_app: unknown, private readonly options: { onYes: () => void; onNo: () => void }) {}
      open() {
        const focusTarget = document.createElement("button"); document.body.append(focusTarget); focusTarget.focus();
        this.options.onYes(); focusTarget.remove();
      }
    },
    HighlightCommentModal: class {
      static last: any;
      initial: string;
      onDone: (value: string | null) => unknown;
      contentEl = document.createElement("div");
      constructor(_app: unknown, initial: string, onDone: (value: string | null) => unknown) {
        this.initial = initial; this.onDone = onDone; (this.constructor as typeof this.constructor & { last?: unknown }).last = this;
      }
      open() {}
    },
  };
  if (realModal) dependencies.HighlightCommentModal = realNoteModalClass(noteImplementations);
  const originalMethods = ["buildHlPopup", "_onSelectionCheck", "_applyPopupColor", "_currentHl", "_openHlEdit", "_hideHlPopup", "_showHlPopup", "buildHlPanel", "closePanel"].map((name) => methodSource("ReaderView", name)).join("\n");
  const module = Function(...Object.keys(dependencies), `${declarations}\nclass OriginalSelection { ${originalMethods} }; class OriginalMobilePanel { ${methodSource("ReaderModal", "_buildHlPanel")} }; return {${names.join(",")}, OriginalSelection, OriginalMobilePanel};`)(...Object.values(dependencies));
  return { ...module, notices, Modal: dependencies.HighlightCommentModal as any, NoteSheet: noteImplementations.NoteSheet,
    Menu: dependencies.Menu, stateSaves: dependencies.scheduleV3ReadingPositionSave };
}

const originalWin = Object.getOwnPropertyDescriptor(document, "win");
const originalGetSelection = Object.getOwnPropertyDescriptor(document, "getSelection");
let selectionRanges: Range[] = [];
const ownedReaderCleanups: Array<() => void> = [];
beforeEach(() => {
  selectionRanges = [];
  Object.defineProperty(document, "win", { configurable: true, value: {
    ...readerLoadingSdkDom(document),
    createFragment: () => document.createDocumentFragment(),
  } });
  Object.defineProperty(document, "getSelection", { configurable: true, value: () => ({
    get isCollapsed() { return selectionRanges.length === 0 || selectionRanges.every((range) => range.collapsed); },
    get rangeCount() { return selectionRanges.length; },
    toString: () => selectionRanges.map((range) => range.toString()).join(""),
    getRangeAt: (index: number) => selectionRanges[index],
    removeAllRanges: () => { selectionRanges = []; },
    addRange: (range: Range) => { selectionRanges.push(range); },
  }) });
});
afterEach(() => {
  for (const cleanup of ownedReaderCleanups.splice(0)) cleanup();
  // Restore Window timer spies before unpatching fake time, or a spy can reinstall its fake original.
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const [name, descriptor] of domDescriptors) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, name);
  }
  domDescriptors.clear();
  for (const [name, descriptor] of rangeDescriptors) {
    if (descriptor) Object.defineProperty(Range.prototype, name, descriptor);
    else Reflect.deleteProperty(Range.prototype, name);
  }
  rangeDescriptors.clear();
  if (originalWin) Object.defineProperty(document, "win", originalWin);
  else Reflect.deleteProperty(document, "win");
  if (originalGetSelection) Object.defineProperty(document, "getSelection", originalGetSelection);
  else Reflect.deleteProperty(document, "getSelection");
});

function installFixtureReaderUi(reader: any, ui: ReturnType<typeof uiFunctions>, onObjectClick: (event: MouseEvent | KeyboardEvent) => boolean = () => false) {
  const root = reader.contentEl as HTMLElement;
  for (const key of ["settPan", "tocPan", "findPan", "overlayEl", "hlPan"] as const) {
    reader[key] ||= document.createElement("div");
    if (!root.contains(reader[key])) root.append(reader[key]);
  }
  const title = document.createElement("div"), page = document.createElement("span"), percent = document.createElement("span");
  root.append(title, page, percent);
  reader.leaf = { view: reader };
  reader._readerUiOverlay = null;
  reader._readerUi = readerUi.createReaderUi({
    root, area: reader.areaEl, title, page, percent,
    uiText: (key) => key, icon: ui.v3ReaderIcon, actions: [],
    getPosition: () => ({ current: reader.pager.spread ?? 0, total: reader.pager.total ?? 1, scrollMode: reader.pager.scrollMode === true }),
    navigate: (direction) => { ui.navigateV3ReaderHost(reader, direction); },
    onObjectClick,
    clearSelection: () => reader.areaEl.ownerDocument.getSelection()?.removeAllRanges(),
    onSelectionGesture: () => {},
    requestClose: () => ui.closeV3ReaderHost(reader),
    isCurrent: () => reader.leaf?.view === reader
      && ui.v3HostIsCurrent(reader, reader._v3Token, reader._v3Session, reader._v3Session.currentGeneration),
    isProgrammaticScroll: () => reader._v3ProgrammaticScroll === true,
  });
  ownedReaderCleanups.push(() => {
    reader._readerUiNoteModal?._closeNow?.();
    reader._v3FindSheet?.dispose?.();
    ui.clearV3SemanticReturn(reader);
    reader._readerUi?.dispose();
    root.remove();
  });
}

async function builtReader(body?: string | readonly string[], realModal = false, mobile = false, android = false) {
  installDomHelpers(); installLayout();
  const f = await fixture(body);
  const ui = uiFunctions(realModal, mobile, android);
  const sections = f.opened.value.publication.content!();
  const area = document.createElement("div");
  const contentEl = document.createElement("div");
  const bottom = document.createElement("div"); bottom.className = "obe-bot";
  bottom.innerHTML = '<div class="obe-navbtn"></div><div class="obe-bot-center"></div><div class="obe-navbtn"></div>';
  contentEl.append(area, bottom);
  document.body.append(contentEl);
  const pager: any = new (paginatorClass())();
  const layout = await pager.build(area, sections, settings, 0);
  expect(layout).toEqual([0, 5]);
  const reader: any = {
    plugin: { app: {}, settings, _v3RetainedDrafts: new Map() }, app: {}, _v3Token: 1, _v3IntentToken: 1,
    _v3BookId: f.bookId, _v3Session: f.session, _v3ActionsEnabled: true, areaEl: area, contentEl,
    hlPan: document.createElement("div"), hlPopup: document.createElement("div"), _showHlPopup: vi.fn(), _hideHlPopup: vi.fn(), _openHlEdit(id: string) { this._editHlId = id; return ui.openV3HighlightControls(this, id); },
    pager: pager, _v3Sections: sections, 
    _v3Publication: f.opened.value.publication, _v3NavigationEntries: f.opened.value.publication.navigation().entries,
    _v3HighlightsPanel: document.createElement("div"), _v3Status: { hidden: true, setText: vi.fn() },
    _v3PendingCreationIds: new Map(),
  };
  for (const name of ["buildHlPopup", "_onSelectionCheck", "_applyPopupColor", "_currentHl", "_openHlEdit", "_hideHlPopup", "_showHlPopup", "buildHlPanel", "closePanel"]) reader[name] = ui.OriginalSelection.prototype[name];
  if (realModal) installFixtureReaderUi(reader, ui);
  else ownedReaderCleanups.push(() => contentEl.remove());
  reader.buildHlPopup();
  expect(await ui.refreshV3BookProjection(reader)).toBe(true);
  return { f, ui, reader, flow: pager.flow as HTMLElement, section: pager.flow.querySelector("section") as HTMLElement };
}

function installSemanticNavigationGeometry(reader: any) {
  const flow = reader.pager.flow as HTMLElement;
  const width = flow.getBoundingClientRect().width;
  // Range/element rectangles are viewport coordinates, including the live flow
  // transform. Content-space rectangles falsely make reflow capture page zero.
  Object.defineProperty(flow, "getBoundingClientRect", { configurable: true, value: () => {
    const left = Number(flow.style.transform.match(/translate(?:X|3d)\((-?[\d.]+)px/)?.[1] || 0);
    return { left, right: left + width, top: 0, bottom: 700, width, height: 700, x: left, y: 0, toJSON() {} };
  } });
  const blocks = Array.from(flow.querySelectorAll("p,h1,h2,h3,h4")) as HTMLElement[];
  blocks.forEach((block, index) => {
    const bounds = () => {
      const left = flow.getBoundingClientRect().left + index * reader.pager.sw;
      return { left, right: left + 100, top: 0, bottom: 20, width: 100, height: 20,
        x: left, y: 0, toJSON() {} };
    };
    for (const element of [block, ...Array.from(block.querySelectorAll("*"))]) {
      Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: bounds });
    }
  });
  vi.spyOn(reader.pager, "currentBlockIndex").mockImplementation(() => Math.min(reader.pager.spread, blocks.length - 1));
}

async function settleReaderUi() {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

function observeBufferedStateTickets(session: V3ReaderSession) {
  const completions: Promise<unknown>[] = [];
  const buffer = session.bufferReadingState.bind(session);
  const spy = vi.spyOn(session, "bufferReadingState").mockImplementation((patch, ctx) => {
    const result = buffer(patch, ctx);
    if (result.ok) completions.push(result.value.completion);
    return result;
  });
  return { completions, restore: () => spy.mockRestore() };
}

async function flushBufferedStateTickets(session: V3ReaderSession, reader: any, observer: ReturnType<typeof observeBufferedStateTickets>, expectedFlushOk = true) {
  const positionCompletions: Promise<boolean>[] = [...(reader._v3BufferedPositionCommits || [])];
  const flushed = await session.flushPendingWrites(context(reader._v3BookId));
  expect(flushed.ok).toBe(expectedFlushOk);
  const [tickets, positions] = await Promise.all([Promise.all(observer.completions), Promise.all(positionCompletions)]);
  return { flushed, tickets, positions };
}

function useLegacyMutationSeam(session: V3ReaderSession) {
  // Only dedicated tests of the prior immediate apply contract opt out; normal UI fixtures use Session buffering.
  Object.defineProperty(session, "supportsBufferedWrites", { configurable: true, value: false });
}

function selectRange(range: Range) {
  const selection = document.getSelection()!;
  selection.removeAllRanges(); selection.addRange(range);
}

function setNoteEditorDraft(editor: any, text: string) {
  const field = editor.contentEl.querySelector("textarea") as HTMLTextAreaElement;
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function blockSnapshot(section: HTMLElement) {
  return Array.from(section.querySelectorAll("p,blockquote,ul,ol,li,pre,h1,h2,h3,h4,div,strong,em,a,br"))
    .map((element) => ({ element, parent: element.parentElement, text: element.textContent }));
}

function canonical(section: HTMLElement) {
  return buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION).text;
}

function retainedDraftRenderer(ui: ReturnType<typeof uiFunctions>, invoke: (action: () => unknown) => void) {
  const uiText = (key: string) => key;
  const button = Function("uiText", "invokeV3UiAction", `${functionSource("v3ActionButton")}; return v3ActionButton;`)(uiText, invoke);
  return Function("beginClipboardWrite", "v3DraftKey", "uiText", "v3ActionButton", "v3DraftMap", "v3HighlightRetryMap", "setV3ReaderStatus",
    "g2Context", "retryV3HighlightCreation", "openV3NoteEditor", "v3HostIsCurrent", "refreshV3BookProjection",
    "acknowledgeV3PositionCommit", "v3PositionAttemptSettled", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
    "openV3ReadingPositionResolution",
    `${variableSource("V3_NOTE_STATUS_KEYS")} ${variableSource("V3_SOURCE_STATUS_KEYS")} ${functionSource("renderV3RetainedDrafts")}; return renderV3RetainedDrafts;`)(
    beginClipboardWrite, ui.v3DraftKey, uiText, button, ui.v3DraftMap, ui.v3HighlightRetryMap, ui.setV3ReaderStatus,
    ui.g2Context, ui.retryV3HighlightCreation, vi.fn(), ui.v3HostIsCurrent, ui.refreshV3BookProjection,
    ui.acknowledgeV3PositionCommit, ui.v3PositionAttemptSettled, ui.v3BeginStateCopyCanonicalCheck, ui.v3ObserveStateCopyCanonicalResult,
    ui.openV3ReadingPositionResolution,
  ) as (reader: any, parent?: HTMLElement) => void;
}

describe("mobile V3 non-animated Paginator presentation", () => {
  function pagerFixture(mobile = true, scrollMode = false) {
    installDomHelpers();
    const root = document.createElement("div"), clip = document.createElement("div"), flow = document.createElement("div");
    root.className = mobile ? "modal obe-v3-reader-modal" : "obe-reader-v2";
    clip.className = scrollMode ? "obe-clip obe-clip-scroll" : "obe-clip"; flow.className = "obe-flow obe-flow-anim";
    root.append(clip); clip.append(flow); document.body.append(root);
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.head.append(style);
    ownedReaderCleanups.push(() => style.remove());
    const pager: any = new (paginatorClass())();
    Object.assign(pager, { clip, flow, total: 5, sw: 100, cols: 1, animate: true, _vAlign: "top", scrollMode });
    Object.defineProperty(clip, "clientHeight", { value: 100 });
    return { root, clip, flow, pager };
  }

  it("keeps the pages fixture outside scroll-only transform overrides", () => {
    const { clip, flow, pager } = pagerFixture();
    expect(pager.scrollMode).toBe(false);
    expect(clip.classList.contains("obe-clip-scroll")).toBe(false);
    expect(flow.matches(".obe-clip-scroll .obe-flow")).toBe(false);
    flow.style.transform = "translate3d(-200px, 0, 0)";
    expect(getComputedStyle(flow).transform).toBe("translate3d(-200px, 0, 0)");
    const scroll = pagerFixture(true, true);
    expect(scroll.pager.scrollMode).toBe(true);
    expect(scroll.flow.matches(".obe-clip-scroll .obe-flow")).toBe(true);
  });

  it.each([false, true])("commits only mobile non-animated scroll jumps without changing deliberate smooth turns (mobile=%s)", mobile => {
    const { clip, pager } = pagerFixture(mobile, true);
    pager.scrollMode = true;
    let paintedTop = 0, queuedTop: number | undefined;
    const moves: Array<{ top: number; effective: string }> = [];
    Object.defineProperty(clip, "scrollTo", { configurable: true, value: (options: ScrollToOptions) => {
      const effective = options.behavior === "auto" ? getComputedStyle(clip).scrollBehavior : options.behavior || "auto";
      moves.push({ top: options.top!, effective });
      if (effective === "smooth") queuedTop = options.top;
      else { paintedTop = options.top!; queuedTop = undefined; }
    } });
    pager.jumpTo(2);
    expect(pager.spread).toBe(2);
    // Scroll-behavior is real CSS; offsets below model the UA's async smooth move,
    // not JSDOM paint or proof of a particular WebKit/device frame sequence.
    expect(paintedTop).toBe(mobile ? 200 : 0);
    expect(queuedTop).toBe(mobile ? undefined : 200);
    expect(moves[0]?.effective).toBe(mobile ? "auto" : "smooth");
    expect(clip.classList.contains("obe-reader-instant-position")).toBe(false);
    expect(getComputedStyle(clip).scrollBehavior).toBe("smooth");
    pager.next();
    expect(moves[1]).toEqual({ top: 300, effective: "smooth" });
  });

  it("releases only its own mobile instant-position class when scrolling throws", () => {
    const { clip, pager } = pagerFixture(true, true); pager.scrollMode = true;
    clip.scrollTo = () => { throw new Error("controlled scroll failure"); };
    expect(() => pager.jumpTo(2)).toThrow("controlled scroll failure");
    expect(clip.classList.contains("obe-reader-instant-position")).toBe(false);
    clip.classList.add("obe-reader-instant-position");
    expect(() => pager.jumpTo(2)).toThrow("controlled scroll failure");
    expect(clip.classList.contains("obe-reader-instant-position")).toBe(true);
  });

  it("commits a mobile page offset while animation is disabled before restoring its class", () => {
    const { flow, pager } = pagerFixture(); pager.scrollMode = false;
    flow.style.transform = "translate3d(0px, 0, 0)";
    let committed = flow.style.transform;
    const frames: FrameRequestCallback[] = [], transitions: string[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    pager._vOffset = () => 0; pager._spreadOffset = () => pager.spread * 100;
    const measure = flow.getBoundingClientRect.bind(flow);
    flow.getBoundingClientRect = () => {
      if (flow.classList.contains("obe-flow-anim") && committed !== flow.style.transform) transitions.push(flow.style.transform);
      committed = flow.style.transform; return measure();
    };
    pager.jumpTo(2);
    expect(committed).toBe("translate3d(-200px, 0, 0)");
    for (const callback of frames) callback(0);
    flow.getBoundingClientRect();
    expect(transitions).toEqual([]);
    expect(flow.classList.contains("obe-flow-anim")).toBe(true);
  });

  it("does not restore a retired mobile flow's animation onto its replacement", () => {
    const { clip, flow, pager } = pagerFixture(); pager.scrollMode = false;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    pager._vOffset = () => 0; pager._spreadOffset = () => pager.spread * 100;
    pager.jumpTo(2);
    const nextFlow = document.createElement("div"); nextFlow.className = "obe-flow";
    flow.replaceWith(nextFlow); pager.flow = nextFlow;
    for (const callback of frames) callback(0);
    expect(nextFlow.classList.contains("obe-flow-anim")).toBe(false);
    expect(nextFlow.parentElement).toBe(clip);
  });
});

describe("mobile V3 reflow entry-point presentation", () => {
  it.each(["reflowV3OriginalReader", "repaginateV3ReaderHost"])("keeps the mobile local veil through %s build and target restoration without saving", async name => {
    const { f, ui, reader } = await builtReader();
    // Unlike installLayout's size-only model, rebuilt blocks need stable per-block
    // offsets so the real spreadForBlock can restore a non-home target.
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      const flow = this.closest<HTMLElement>(".obe-flow"), paragraph = this.closest("p");
      const index = paragraph && flow ? Array.from(flow.querySelectorAll("p")).indexOf(paragraph) : 0;
      const translation = Number(flow?.style.transform.match(/translate(?:X|3d)\((-?[\d.]+)px/)?.[1] || 0);
      const left = (this.classList.contains("obe-end") ? 3600 : index * 900) + translation;
      return { left, right: left + 900, top: 0, bottom: 700, width: 900, height: 700, x: left, y: 0, toJSON() {} };
    });
    reader._v3Mobile = true; reader._v3IntentToken = 0; reader.pager.jumpTo(1);
    const block = reader.pager.currentBlockIndex(), before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    const deps = { ...ui, reflowDestination, window, console, visibleReaderTextPoint: readerUi.visibleReaderTextPoint,
      buildV3ReaderTocPanel: vi.fn(), updateV3ReaderPageUI: vi.fn(), clearFoundIn: vi.fn(), markFoundIn: vi.fn() };
    const reflowSources = ["v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", name].map(functionSource).join("\n");
    const reflow = Function(...Object.keys(deps), `${reflowSources}\nreturn ${name};`)(...Object.values(deps));
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const actualBuild = reader.pager.build.bind(reader.pager);
    vi.spyOn(reader.pager, "build").mockImplementation(async (...args: any[]) => {
      const result = await actualBuild(...args); held = true; await gate; return result;
    });
    const task = reflow(reader);
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      expect(reader._veil?.isConnected).toBe(true); expect(reader.areaEl.contains(reader._veil)).toBe(false);
      expect(reader.pager.spread).toBe(0);
      release(); await task;
      expect(reader.pager.currentBlockIndex()).toBe(block); expect(reader._v3ReflowVeil).toBeNull();
      expect(reader.contentEl.querySelector(".obe-veil")).toBeNull(); expect(reader._v3Session).toBe(f.session);
      expect(ui.stateSaves).not.toHaveBeenCalled();
      expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    } finally { release(); await task; await f.session.dispose(context(f.bookId)); }
  });
});

describe("production V3 Reader settings menu DOM", () => {
  it.each([
    { surface: "narrow mobile-sized Reader root", width: 360 },
    { surface: "wide desktop-sized Reader root", width: 900 },
  ])("renders the live Chinese settings action in the shared row on $surface", ({ width }) => {
    const previousLocale = getUiLocale(); setUiLocale("zh-CN");
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.head.append(style);
    const root = document.createElement("section"), area = document.createElement("div");
    const title = document.createElement("div"), page = document.createElement("span"), percent = document.createElement("span");
    root.style.width = `${width}px`; root.style.height = "760px"; root.append(area, title, page, percent); document.body.append(root);
    const productionIcon = Function("setIcon", `${functionSource("v3ReaderIcon")}; return v3ReaderIcon;`)(setSdkIcon);
    let ui: ReturnType<typeof readerUi.createReaderUi> | null = null;
    try {
      const actions = productionReaderActions();
      expect(actions.find((action) => action.id === "settings")).toMatchObject({ group: "primary", label: "Theme and settings", icon: "sliders" });
      expect(mainSource).toContain("installV3ReaderUi(host);");
      expect(mainSource.match(/(?<!function\s)createReaderFrame\(/g)).toHaveLength(2);
      ui = readerUi.createReaderUi({ root, area, title, page, percent, uiText: actualUiText, icon: productionIcon, actions,
        getPosition: () => ({ current: 1, total: 4, scrollMode: false, navMode: "click", ready: true }),
        navigate: () => {}, onObjectClick: () => false, clearSelection: () => {}, onSelectionGesture: () => {},
        requestClose: () => {}, isCurrent: () => true, isProgrammaticScroll: () => false });
      ui.openMenu();
      const menu = root.querySelector<HTMLElement>(".obe-reader-menu")!;
      const rootView = menu.querySelector<HTMLElement>('[data-reader-menu-view="root"]')!;
      const items = Array.from(rootView.querySelectorAll<HTMLButtonElement>("[data-reader-action]"));
      const settings = rootView.querySelector<HTMLButtonElement>('[data-reader-action="settings"]')!;
      const contents = rootView.querySelector<HTMLButtonElement>('[data-reader-action="toc"]')!;
      const settingsLabel = settings.querySelector<HTMLElement>(".obe-reader-menu-label")!;
      const contentsLabel = contents.querySelector<HTMLElement>(".obe-reader-menu-label")!;
      expect(getUiLocale()).toBe("zh-CN");
      expect(menu.parentElement?.parentElement).toBe(root);
      expect(getComputedStyle(menu).position).toBe("absolute"); expect(getComputedStyle(menu).right).toBe("16px");
      expect(items.map((item) => item.dataset.readerAction)).toEqual(["toc", "highlights", "find", "settings", "bookmark"]);
      expect(settings.getAttribute("role")).toBe("menuitem");
      expect(settingsLabel.textContent).toBe("主题与设置"); expect(contentsLabel.textContent).toBe("目录");
      expect(settings.firstElementChild?.matches("svg.lucide-sliders-horizontal")).toBe(true);
      expect(settings.lastElementChild).toBe(settingsLabel);
      expect(getComputedStyle(settings).display).toBe("flex"); expect(getComputedStyle(settings).alignItems).toBe("center");
      expect(getComputedStyle(settings).height).toBe("44px");
      expect(getComputedStyle(settings).height).toBe(getComputedStyle(contents).height);
      expect(getComputedStyle(settings).padding).toBe(getComputedStyle(contents).padding);
      expect(getComputedStyle(settings).gap).toBe(getComputedStyle(contents).gap);
      expect(getComputedStyle(settings).fontSize).toBe("14px");
      expect(getComputedStyle(settingsLabel).whiteSpace).toBe("nowrap");
      expect(getComputedStyle(settingsLabel).overflow).toBe("hidden");
      expect(getComputedStyle(settingsLabel).textOverflow).toBe("ellipsis");
      expect(getComputedStyle(settingsLabel).whiteSpace).toBe(getComputedStyle(contentsLabel).whiteSpace);
      expect(getComputedStyle(settings.querySelector("svg")!).width).toBe("20px");
      expect(root.style.width).toBe(`${width}px`);
    } finally {
      ui?.dispose(); root.remove(); style.remove(); setUiLocale(previousLocale);
    }
  });
});

describe("G3 reader UI against the real G3 factory and Session", () => {
  it.each([false, true])("note diagnostics preserve only a current recovery feedback receipt (superseded=%s)", async (superseded) => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!); selectRange(range);
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    reader.plugin.settings = { ...settings, v3DataEnabled: true };
    reader.plugin._v3RuntimeState = { enabled: true, application: f.app };
    const request = ui.beginV3PendingRecovery(reader); expect(request).not.toBeNull();
    expect(ui.setV3PendingRecoveryStatus(reader, request, "Recovering pending highlights…")).toBe(true);
    const args = reader._v3StatusArgs;
    if (superseded) reader._v3ProjectionRequest += 1;
    const missing = { ...reader._v3Projection, markdownStatus: "missing" };
    ui.updateV3NoteDiagnostic(reader, missing);
    if (superseded) {
      expect(ui.v3PendingRecoveryIsCurrent(reader, request)).toBe(false);
      expect(reader._v3StatusKey).toBe("Book note missing; highlight records were kept.");
      expect(reader._v3StatusArgs).not.toBe(args);
    } else {
      expect(ui.v3PendingRecoveryIsCurrent(reader, request)).toBe(true);
      expect(reader._v3StatusKey).toBe("Recovering pending highlights…"); expect(reader._v3StatusArgs).toBe(args);
      expect(reader._v3StatusTimer).toBeUndefined();
      ui.setV3PendingRecoveryStatus(reader, request, "Recovery is incomplete; pending highlights remain unresolved");
      ui.updateV3NoteDiagnostic(reader, missing);
      expect(reader._v3StatusKey).toBe("Recovery is incomplete; pending highlights remain unresolved");
    }
    reader._v3Projection = missing;
    const panel = document.createElement("div"); ui.renderV3RetainedDrafts(reader, panel);
    expect(panel.querySelector(".obe-v3-note-warning")).not.toBeNull();
    reader._v3PendingRecovery = null; await f.session.dispose(context(f.bookId));
  });

  it("routes ordinary feedback to Notice while keeping progress, receipts and panel drafts separate", async () => {
    const { f, ui, reader } = await builtReader();
    reader.panelOpen = "highlights";
    ui.retainV3Draft(reader, { kind: "note", bookId: f.bookId, annotationId: crypto.randomUUID(),
      text: "  retained **draft**\n", error: "failed" });
    const panel = reader.hlPan as HTMLElement, nodes = Array.from(panel.childNodes);
    const drafts = [...reader.plugin._v3RetainedDrafts.entries()];
    const now = vi.spyOn(Date, "now").mockReturnValue(10000);
    const schedule = vi.spyOn(window, "setTimeout");
    try {
      ui.setV3ReaderStatus(reader, "Note saved");
      expect(ui.notices).toEqual([{ message: "Note saved", duration: 4000 }]);
      expect(reader._v3Status.hidden).toBe(true); expect(reader._v3StatusUntil).toBe(14000);
      now.mockReturnValue(14001); expect(reader._v3StatusUntil > Date.now()).toBe(false);
      for (const key of ["Opening book…", "Recovering pending highlights…"]) {
        ui.setV3ReaderStatus(reader, key);
        expect(reader._v3Status.hidden).toBe(false); expect(reader._v3StatusUntil).toBe(Infinity);
      }
      expect(ui.notices).toHaveLength(1);
      for (const key of ["Highlight saved", "Highlight color changed", "Highlight removed", "Highlight and note removed"]) {
        ui.setV3ReaderStatus(reader, key);
        expect(reader._v3StatusKey).toBe(key); expect(reader._v3Status.hidden).toBe(true);
        expect(reader._v3StatusUntil).toBe(18001); expect(ui.notices).toHaveLength(1);
      }
      ui.setV3ReaderStatus(reader, "Could not refresh highlights: {0}", "same result");
      const args = reader._v3StatusArgs;
      ui.setV3ReaderStatus(reader, "Could not refresh highlights: {0}", "same result");
      expect(reader._v3StatusArgs).not.toBe(args); expect(reader._v3StatusArgs).toEqual(args);
      expect(reader._v3Status.hidden).toBe(true); expect(ui.notices).toHaveLength(3);
      expect(schedule).not.toHaveBeenCalled(); expect(reader._v3StatusTimer).toBeUndefined();
      reader.leaf = { view: {} };
      ui.setV3ReaderStatus(reader, "Could not save change: {0}", "departed owner");
      expect(ui.notices).toHaveLength(3);
      delete reader.leaf;
      expect(Array.from(panel.childNodes)).toEqual(nodes);
      expect([...reader.plugin._v3RetainedDrafts.entries()]).toEqual(drafts);
    } finally { now.mockRestore(); schedule.mockRestore(); await f.session.dispose(context(f.bookId)); }
  });

  it("keeps normal buffered progress silent without success receipts and preserves recoverable failures", async () => {
    const { f, ui, reader } = await builtReader();
    const pendingWrites = vi.spyOn(f.session, "pendingWrites", "get");
    const views = ui.v3BufferedHighlightViews(reader.plugin);
    pendingWrites.mockReturnValue([{ bookId: f.bookId, sequence: 1, kind: "reading-state", phase: "pending" }]);
    ui.setV3ReaderStatus(reader, "Changes waiting to save");
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3Status.setText).toHaveBeenLastCalledWith("Changes waiting to save");
    expect(reader._v3StatusUntil).toBe(Infinity);
    expect(ui.notices).toEqual([]);
    ui.repaintV3BufferedReaders(reader.plugin, f.bookId, reader);
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3StatusKey).toBe("Changes waiting to save");

    pendingWrites.mockReturnValue([]);
    views.set(2, { sequence: 2, phase: "saving", source: reader._v3Projection.book.source,
      intent: { kind: "set-color", bookId: f.bookId, annotationId: "pending-view", color: "yellow" } });
    ui.repaintV3BufferedReaders(reader.plugin, f.bookId, reader);
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3StatusKey).toBe("Changes waiting to save");
    views.clear();
    ui.repaintV3BufferedReaders(reader.plugin, f.bookId, reader);
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3StatusKey).toBeNull();
    expect(reader._v3StatusUntil).toBe(0);
    expect(reader._v3Status.setText).not.toHaveBeenCalledWith("Highlight saved");

    ui.setV3ReaderStatus(reader, "Saving changes…");
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3Status.setText).toHaveBeenLastCalledWith("Saving changes…");
    expect(reader._v3StatusUntil).toBe(Infinity);
    expect(ui.notices).toEqual([]);
    ui.repaintV3BufferedReaders(reader.plugin, f.bookId, reader);
    expect(reader._v3Status.hidden).toBe(true);
    expect(reader._v3StatusKey).toBeNull();
    expect(reader._v3Status.setText).not.toHaveBeenCalledWith("Highlight saved");

    const retainedError = "Could not save changes; pending changes were kept";
    ui.setV3ReaderStatus(reader, retainedError);
    expect(reader._v3Status.hidden).toBe(false);
    expect(reader._v3StatusUntil).toBe(Infinity);
    expect(ui.notices).toEqual([]);
    ui.repaintV3BufferedReaders(reader.plugin, f.bookId, reader);
    expect(reader._v3Status.hidden).toBe(false);
    expect(reader._v3StatusKey).toBe(retainedError);
    for (const normalProgress of ["Changes waiting to save", "Saving changes…"]) {
      ui.setV3ReaderStatus(reader, normalProgress);
      expect(reader._v3Status.hidden).toBe(false);
      expect(reader._v3StatusKey).toBe(retainedError);
      expect(reader._v3Status.setText).toHaveBeenLastCalledWith(retainedError);
    }
    expect(ui.notices).toEqual([]);

    pendingWrites.mockRestore();
    expect(f.session.pendingWrites).toEqual([]);
    expect(views.size).toBe(0);
    ui.setV3ReaderStatus(reader, "Could not save reading position: {0}", "retry conflict");
    expect(ui.notices).toEqual([{ message: "Could not save reading position: retry conflict", duration: 4000 }]);
    expect(reader._v3Status.hidden).toBe(true);
    await f.session.dispose(context(f.bookId));
  });

  function holdFixtureBookWrite(f: Awaited<ReturnType<typeof fixture>>) {
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.vault.hook = async (call, phase) => {
      if (!entered && call.method === "create" && phase === "before"
        && isDescribedBookReplacementSlot(call.path, f.bookId, "candidate")) {
        entered = true; await gate;
      }
    };
    return { entered: () => entered, release, cleanup() { release(); f.vault.hook = undefined; } };
  }

  it.each(["click", "Enter", "Space"] as const)("HLR-UI-PENDING %s opens the same ordinary highlight menu without query or flush", async input => {
    const { f, ui, reader, flow } = await builtReader();
    installFixtureReaderUi(reader, ui, Function("reader", "openV3PendingHighlightControls",
      `return (${productionReaderObjectClickSource()});`)(reader, ui.openV3PendingHighlightControls));
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    const write = holdFixtureBookWrite(f);
    let operation: Promise<unknown> | undefined, completed = false;
    try {
      operation = reader._applyPopupColor("yellow").then((result: unknown) => { completed = true; return result; });
      await vi.waitFor(() => expect(write.entered()).toBe(true));
      expect(f.session.pendingWrites).toMatchObject([{ kind: "create-highlight", phase: "saving" }]);
      await vi.waitFor(() => expect(flow.querySelector("[data-obe-v3-pending-highlight]")).not.toBeNull());
      const mark = flow.querySelector("[data-obe-v3-pending-highlight]") as HTMLElement;
      const sequence = Number(mark.getAttribute("data-obe-v3-pending-highlight"));
      const flush = vi.spyOn(f.session, "flushPendingWrites");
      const query = vi.spyOn(f.session, "queryBook");
      const ordinaryEdit = vi.spyOn(reader, "_openHlEdit");
      if (input === "click") {
        mark.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 180, clientY: 70 }));
      } else {
        mark.dispatchEvent(new KeyboardEvent("keydown", { key: input === "Enter" ? "Enter" : " ", bubbles: true, cancelable: true }));
      }
      expect(reader._v3BufferedHighlightControl?.record?.sequence).toBe(sequence);
      expect(reader.hlPopup.querySelector(".obe-hl-sw[aria-label='Blue']")).not.toBeNull();
      expect(reader.hlPopup.querySelector(".obe-hl-note")).not.toBeNull();
      expect(reader.hlPopup.querySelector(".obe-v3-highlight-pending-menu")).toBeNull();
      expect(reader.hlPopup.textContent).not.toMatch(/wait|sav/i);
      expect(reader._v3Status.hidden).toBe(true);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
      expect(mark.isConnected).toBe(true);
      expect(f.session.pendingWrites).toMatchObject([{ sequence, kind: "create-highlight", phase: "saving" }]);
      expect(flush).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(ordinaryEdit).not.toHaveBeenCalled();
      expect(completed).toBe(false);
      expect(ui.notices).toEqual([]);
      flush.mockRestore(); query.mockRestore(); ordinaryEdit.mockRestore();
    } finally {
      write.cleanup();
      await operation;
      await f.session.dispose(context(f.bookId));
    }
  });

  it("HLR-UI-CREATE-PREFLIGHT displays a local range before locator proof without admitting a write", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal("CSS", { ...window.CSS, highlights });
    vi.stubGlobal("Highlight", class extends Set<Range> { constructor(...ranges: Range[]) { super(ranges); } });
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    const headBefore = Array.from(document.head.children);
    let sameColorPreview: ReturnType<typeof ui.beginV3HighlightPreview> | undefined;
    let release!: () => void, entered!: () => void, held = false, completed = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const captureLocator = f.session.captureLocator.bind(f.session);
    const capture = vi.spyOn(f.session, "captureLocator").mockImplementation(async (snapshot, ctx) => {
      if (!held && ctx.operationId.startsWith("v3-original-selection-capture-")) { held = true; entered(); await gate; }
      return captureLocator(snapshot, ctx);
    });
    const write = holdFixtureBookWrite(f);
    const phases = new Set<string>();
    const unsubscribe = f.session.subscribePendingWrites(writes => {
      for (const entry of writes) if (entry.kind === "create-highlight") phases.add(entry.phase);
    });
    const operation = reader._applyPopupColor("yellow").then((result: unknown) => { completed = true; return result; });
    try {
      await entering;
      expect(reader._v3HighlightOperation?.phase).toBe("preparing");
      expect(reader._v3StatusKey).toBe("Preparing highlight…");
      expect(reader._v3Status.hidden).toBe(true);
      expect(reader._v3Status.setText).toHaveBeenCalledWith("Preparing highlight…");
      expect(ui.notices).toEqual([]);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(f.session.pendingWrites).toEqual([]);
      expect(uiFunctions().v3BufferedHighlightViews(reader.plugin).size).toBe(0);
      expect(flow.querySelector("[data-obe-v3-pending-highlight]")).toBeNull();
      expect(flow.querySelector("[data-obe-v3-highlight]")).toBeNull();
      expect(highlights.size).toBe(1);
      const [[paintName, paintedRanges]] = [...highlights];
      expect([...paintedRanges].map(item => item.toString()).join("")).toBe("Beta");
      expect(paintName).toBe("obe-highlight-preflight-yellow");
      expect(readFileSync("styles.css", "utf8")).toContain(`::highlight(${paintName}) { color:#172429; background-color:#f5d76e; }`);
      expect(Array.from(document.head.children)).toEqual(headBefore);
      expect(document.getSelection()?.toString()).toBe("Beta");
      expect(completed).toBe(false);
      sameColorPreview = ui.beginV3HighlightPreview(reader, "same-color-other-target", flow, "yellow", range);
      expect(highlights.get(paintName)?.size).toBe(2);

      release();
      await vi.waitFor(() => expect(write.entered()).toBe(true));
      await vi.waitFor(() => expect(flow.querySelector("[data-obe-v3-pending-highlight]")).not.toBeNull());
      expect(highlights.get(paintName)?.size).toBe(1);
      sameColorPreview.retire();
      expect(highlights.size).toBe(0);
      expect(Array.from(document.head.children)).toEqual(headBefore);
      expect([...phases]).toEqual(["pending", "saving"]);
      expect(reader._v3HighlightOperation?.phase).toBe("accepted");
      expect(reader._v3Status.setText).toHaveBeenCalledWith("Changes waiting to save");
      expect(reader._v3StatusKey).toBe("Saving changes…");
      expect(reader._v3Status.hidden).toBe(true);
      expect(completed).toBe(false);
      write.release();
      expect(await operation).toMatchObject({ status: "saved", renderStatus: "rendered" });
      expect(reader._v3StatusKey).toBe("Highlight saved");
      expect(f.session.pendingWrites).toEqual([]);
    } finally {
      sameColorPreview?.retire();
      release(); write.cleanup(); unsubscribe(); capture.mockRestore();
      try { await operation; await f.session.dispose(context(f.bookId)); }
      finally { vi.unstubAllGlobals(); }
    }
  });

  it("HLR-UI-PREVIEW-OWNER keeps a newer preview when an older action retires", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const sheet = document.createElement("style"); sheet.textContent = readFileSync("styles.css", "utf8"); document.head.append(sheet);
    const headBefore = Array.from(document.head.children);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    try {
      expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
      const entry = reader._v3Projection.entries[0];
      const mark = flow.querySelector("[data-obe-v3-highlight]") as HTMLElement;
      const old = ui.beginV3HighlightPreview(reader, entry.annotationId, flow, "blue");
      const next = ui.beginV3HighlightPreview(reader, entry.annotationId, flow, "green");
      old.retire();
      expect(old.isCurrent()).toBe(false);
      expect(next.isCurrent()).toBe(true);
      expect(getComputedStyle(mark).backgroundColor).toBe("rgb(139, 207, 155)");
      expect(reader._v3Projection.entries[0]).toBe(entry);
      expect(Array.from(document.head.children)).toEqual(headBefore);
      next.retire();
      expect(mark.getAttribute("data-obe-hl-color")).toBe("yellow");
      expect(getComputedStyle(mark).backgroundColor).toBe("rgb(245, 215, 110)");
      expect(mark.hasAttribute("data-obe-v3-highlight-preview")).toBe(false);
    } finally { sheet.remove(); await f.session.dispose(context(f.bookId)); }
  });

  it("HLR-UI-TRUSTED opens verified controls and confirms a quiet recolor without a full query", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
    const annotationId = reader._v3Projection.entries[0].annotationId;
    expect(ui.v3CurrentHighlightPresentation(reader)?.paintedIds.has(annotationId)).toBe(true);

    const queries = vi.spyOn(f.session, "queryBook");
    const captures = vi.spyOn(f.session, "captureLocator");
    try {
      reader._openHlEdit(annotationId);
      await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
      expect(queries).not.toHaveBeenCalled();
      expect(reader._v3NoteControlsSnapshot?.entry).toMatchObject({ annotationId, state: "consistent" });

      const changed = reader._applyPopupColor("green");
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(reader._v3StatusKey).toBe("Preparing highlight…");
      expect(await changed).toMatchObject({ status: "saved", renderStatus: "rendered" });
      await settleReaderUi();
      expect(queries).not.toHaveBeenCalled();
      expect(captures).not.toHaveBeenCalled();
    } finally { queries.mockRestore(); captures.mockRestore(); await f.session.dispose(context(f.bookId)); }
  });

  it("HLR-UI-COLOR-CONFLICT reports a stored Markdown conflict once with its specific reason", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    try {
      expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
      const entry = reader._v3Projection.entries[0];
      reader._openHlEdit(entry.annotationId);
      await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));

      const notePath = `ob-ebook/${reader._v3Projection.book.note.path}`;
      const noteBytes = f.vault.files.get(notePath);
      if (!noteBytes) throw new Error("stored BookNotes file is missing");
      const noteText = new TextDecoder().decode(noteBytes);
      const unitStart = noteText.indexOf(`<!-- ob-ebook:annotation:start annotationId="${entry.annotationId}" -->`);
      const unitEnd = noteText.indexOf(`<!-- ob-ebook:annotation:end annotationId="${entry.annotationId}" -->`, unitStart);
      expect(unitStart).toBeGreaterThanOrEqual(0);
      expect(unitEnd).toBeGreaterThan(unitStart);
      const unit = noteText.slice(unitStart, unitEnd);
      const quoteLine = unit.match(/^> .*$/m)?.[0];
      expect(quoteLine).toBeDefined();
      const editedUnit = unit.replace(quoteLine!, `${quoteLine} `);
      expect(editedUnit).not.toBe(unit);
      f.vault.files.set(notePath, encoder.encode(noteText.slice(0, unitStart) + editedUnit + noteText.slice(unitEnd)));

      const result = await reader._applyPopupColor("green");
      expect(result).toMatchObject({ status: "failed", reason: "conflict", error: {
        code: "conflict", message: "Color target Markdown hash changed or target is missing",
      } });
      expect(reader._v3StatusKey).toBe("Could not save change: {0}");
      expect(reader._v3StatusArgs).toEqual(["Color target Markdown hash changed or target is missing"]);
      expect(ui.notices).toEqual([{ message: "Could not save change: Color target Markdown hash changed or target is missing", duration: 4000 }]);
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  it.each(["book", "source", "flow"] as const)("HLR-UI-PROOF-FALLBACK uses a fresh query after %s presentation-scope drift", async change => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved", renderStatus: "rendered" });
    const entry = reader._v3Projection.entries[0], entryHash = entry.entryHash;
    expect(ui.v3CurrentHighlightPresentation(reader)?.paintedIds.has(entry.annotationId)).toBe(true);
    if (change === "book") {
      reader._v3Projection = { ...reader._v3Projection,
        book: { ...reader._v3Projection.book, revision: reader._v3Projection.book.revision + 1 } };
    } else if (change === "source") {
      const source = reader._v3Projection.book.source;
      reader._v3Projection = { ...reader._v3Projection,
        book: { ...reader._v3Projection.book, source: { ...source, sha256: source.sha256 === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) } } };
    } else {
      const replacement = flow.cloneNode(true) as HTMLElement;
      flow.replaceWith(replacement);
      reader.pager.flow = replacement;
    }
    expect(ui.v3CurrentHighlightPresentation(reader)).toBeNull();
    const queries = vi.spyOn(f.session, "queryBook");
    try {
      reader._openHlEdit(entry.annotationId);
      const controlsRequest = reader._v3ControlsRequest;
      await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
      expect(queries).toHaveBeenCalledOnce();
      expect(queries.mock.calls[0]![0].operationId).toMatch(/^v3-highlight-controls-query-/);
      await vi.waitFor(() => {
        expect(reader._v3ControlsRequest).toBe(controlsRequest);
        expect(reader.hlPopup.textContent).not.toContain("Checking highlight…");
        expect(reader._v3NoteControlsSnapshot?.entry).toMatchObject({ annotationId: entry.annotationId, entryHash });
        expect(reader._v3NoteControlsSnapshot?.state?.controlsRequest).toBe(controlsRequest);
      });
      expect(ui.v3CurrentHighlightPresentation(reader)).toBeNull();
    } finally { queries.mockRestore(); await f.session.dispose(context(f.bookId)); }
  });

  it("HLR-UI-PURE-COLOR updates only target style with no unrelated capture/unwrap or document changes", async () => {
    const { f, ui, reader, flow, section } = await builtReader();
    for (const target of [flow.querySelector("strong")!, flow.querySelector("p:nth-of-type(2)")!]) {
      const range = document.createRange(); range.selectNodeContents(target);
      selectRange(range); reader._onSelectionCheck();
      expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved", renderStatus: "rendered" });
    }
    const [targetEntry, otherEntry] = reader._v3Projection.entries;
    const targetMark = flow.querySelector(`[data-obe-v3-highlight="${targetEntry.annotationId}"]`) as HTMLElement;
    const otherMark = flow.querySelector(`[data-obe-v3-highlight="${otherEntry.annotationId}"]`) as HTMLElement;
    const expectedText = canonical(section);
    const notePath = `ob-ebook/${reader._v3Projection.book.note.path}`;
    const noteBefore = f.vault.files.get(notePath)?.slice();
    const sourcePath = `ob-ebook/${reader._v3Projection.book.source.path}`;
    const sourceBefore = f.vault.files.get(sourcePath)?.slice();
    const statePath = `ob-ebook/workspace/states/${f.bookId}.json`;
    const stateBefore = f.vault.files.get(statePath)?.slice();
    const bookRevision = reader._v3Projection.book.revision;
    reader._openHlEdit(targetEntry.annotationId);
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    const textNode = otherMark.firstChild!;
    const selection = document.getSelection()!, liveRange = document.createRange();
    liveRange.selectNodeContents(textNode); selection.removeAllRanges(); selection.addRange(liveRange);
    const rangeIdentity = { start: liveRange.startContainer, startOffset: liveRange.startOffset,
      end: liveRange.endContainer, endOffset: liveRange.endOffset, text: liveRange.toString() };
    const queries = vi.spyOn(f.session, "queryBook"), captures = vi.spyOn(f.session, "captureLocator");
    const removedMarks: string[] = [];
    const removeChild = Node.prototype.removeChild;
    const unwraps = vi.spyOn(Node.prototype, "removeChild").mockImplementation(function (this: Node, child: Node) {
      if (child instanceof HTMLElement && child.matches(".obe-hl[data-obe-v3-highlight]")) {
        removedMarks.push(child.getAttribute("data-obe-v3-highlight") || "");
      }
      return removeChild.call(this, child);
    });
    try {
      expect(ui.v3CurrentHighlightPresentation(reader)?.paintedIds).toEqual(new Set([targetEntry.annotationId, otherEntry.annotationId]));
      const result = await reader._applyPopupColor("green");
      expect(result).toMatchObject({ status: "saved", renderStatus: "rendered" });
      await settleReaderUi();
      expect(targetMark.getAttribute("data-obe-hl-color")).not.toBe(otherMark.getAttribute("data-obe-hl-color"));
      expect(otherMark.isConnected).toBe(true);
      expect(canonical(section)).toBe(expectedText);
      expect(selection.rangeCount).toBe(1);
      expect(selection.getRangeAt(0).startContainer).toBe(rangeIdentity.start);
      expect(selection.getRangeAt(0).startOffset).toBe(rangeIdentity.startOffset);
      expect(selection.getRangeAt(0).endContainer).toBe(rangeIdentity.end);
      expect(selection.getRangeAt(0).endOffset).toBe(rangeIdentity.endOffset);
      expect(selection.toString()).toBe(rangeIdentity.text);
      expect(captures).not.toHaveBeenCalled();
      expect(removedMarks).toEqual([]);
      expect(noteBefore).toEqual(f.vault.files.get(notePath));
      expect(sourceBefore).toEqual(f.vault.files.get(sourcePath));
      expect(stateBefore).toEqual(f.vault.files.get(statePath));
      expect(reader._v3Projection.book.revision).toBe(bookRevision + 1);
      expect(queries.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      unwraps.mockRestore(); queries.mockRestore(); captures.mockRestore();
      selection.removeAllRanges(); await f.session.dispose(context(f.bookId));
    }
  });

  it("HLR-UI-COLOR-GATES separates fresh preparation from admitted/writing status and closes before Book I/O", async () => {
    const { f, reader, flow, ui } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
    const annotationId = reader._v3Projection.entries[0].annotationId;
    reader._openHlEdit(annotationId);
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));

    // With an earlier full query still in flight the local receipt must not race its result.
    const originalRefresh = reader._v3ProjectionRefresh;
    reader._v3ProjectionRefresh = { ...originalRefresh, settled: false };
    let releaseFresh!: () => void, enteredFresh!: () => void;
    let freshHeld = false, completed = false;
    const freshGate = new Promise<void>(resolve => { releaseFresh = resolve; });
    const freshEntering = new Promise<void>(resolve => { enteredFresh = resolve; });
    const write = holdFixtureBookWrite(f);
    const queryBook = f.session.queryBook.bind(f.session);
    const queries = vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
      if (!freshHeld && ctx.operationId.startsWith("v3-original-action-query-")) {
        freshHeld = true; enteredFresh(); await freshGate;
      }
      return queryBook(ctx);
    });
    const operation = reader._applyPopupColor("green").then((result: unknown) => { completed = true; return result; });
    try {
      await freshEntering;
      expect(reader._v3HighlightOperation?.phase).toBe("preparing");
      expect(reader._v3StatusKey).toBe("Preparing highlight…");
      expect(reader._v3Status.hidden).toBe(true);
      expect(reader._v3Status.setText).toHaveBeenCalledWith("Preparing highlight…");
      expect(ui.notices).toEqual([]);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(f.session.pendingWrites).not.toContainEqual(expect.objectContaining({ kind: "set-color" }));
      expect(ui.v3BufferedHighlightViews(reader.plugin).size).toBe(0);
      expect(completed).toBe(false);

      releaseFresh();
      await vi.waitFor(() => expect(write.entered()).toBe(true));
      expect(f.session.pendingWrites).toMatchObject([{ kind: "set-color", phase: "saving" }]);
      expect(reader._v3HighlightOperation?.phase).toBe("accepted");
      expect(reader._v3Status.setText).toHaveBeenCalledWith("Changes waiting to save");
      expect(reader._v3StatusKey).toBe("Saving changes…");
      expect(reader._v3Status.hidden).toBe(true);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(ui.notices).toEqual([]);
      expect(completed).toBe(false);

      write.release();
      expect(await operation).toMatchObject({ status: "saved", renderStatus: "rendered" });
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(reader._v3StatusKey).toBe("Highlight saved");
      expect(queries.mock.calls.filter(([ctx]) => ctx.operationId.startsWith("v3-original-action-query-"))).toHaveLength(1);
    } finally {
      releaseFresh(); write.cleanup(); queries.mockRestore();
      await operation;
      await f.session.dispose(context(f.bookId));
    }
  });

  it("HLR-UI-DEFERRED-PRESENTATION retires saved display work only after range-safe paint acknowledgement", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const originalRange = document.createRange(); originalRange.selectNodeContents(flow.querySelector("strong")!);
    selectRange(originalRange); reader._onSelectionCheck();
    const write = holdFixtureBookWrite(f);
    const queries = vi.spyOn(f.session, "queryBook");
    const mutations = vi.spyOn(f.session, "bufferMutation");
    const captures = vi.spyOn(f.session, "captureLocator");
    let operation: Promise<unknown> | undefined;
    try {
      operation = reader._applyPopupColor("yellow");
      await vi.waitFor(() => expect(write.entered()).toBe(true));
      expect(f.session.pendingWrites).toMatchObject([{ kind: "create-highlight", phase: "saving" }]);
      const sequence = f.session.pendingWrites[0].sequence;
      await vi.waitFor(() => expect(flow.querySelector(`[data-obe-v3-pending-highlight="${sequence}"]`)).not.toBeNull());

      const laterRange = document.createRange(), laterText = flow.querySelector("p:nth-of-type(2)")!.firstChild!;
      laterRange.setStart(laterText, 0); laterRange.setEnd(laterText, laterText.textContent!.length);
      selectRange(laterRange); reader._onSelectionCheck();
      const selection = document.getSelection()!;
      const laterSelection = { start: laterRange.startContainer, startOffset: laterRange.startOffset,
        end: laterRange.endContainer, endOffset: laterRange.endOffset, text: laterRange.toString() };
      expect(reader._pendingSel?.text).toBe(laterSelection.text);

      write.release();
      expect(await operation).toMatchObject({ status: "saved" });
      expect(f.session.pendingWrites).toEqual([]);
      const record = ui.v3BufferedHighlightViews(reader.plugin).get(sequence);
      expect(record?.phase).toBe("saved");
      expect(record?.presented?.has(reader) ?? false).toBe(false);
      const annotationId = record?.intent.annotationId;
      expect(annotationId).toBeTruthy();
      expect(reader._v3HighlightPaintProof).toBeNull();
      const queryCount = queries.mock.calls.length, mutationCount = mutations.mock.calls.length;
      const captureCount = captures.mock.calls.length;

      const provisional = flow.querySelector(`[data-obe-v3-pending-highlight="${sequence}"]`) as HTMLElement;
      expect(provisional).not.toBeNull();
      expect(ui.openV3PendingHighlightControls(reader, provisional)).toBe(true);
      expect(reader.hlPopup.querySelector(".obe-v3-highlight-pending-menu")).toBeNull();
      expect(reader.hlPopup.querySelector(".obe-hl-sw[aria-label='Blue']")).not.toBeNull();
      expect(reader.hlPopup.textContent).not.toMatch(/wait|sav/i);
      expect(selection.toString()).toBe(laterSelection.text);
      expect(selection.getRangeAt(0).startContainer).toBe(laterSelection.start);
      expect(selection.getRangeAt(0).startOffset).toBe(laterSelection.startOffset);
      expect(selection.getRangeAt(0).endContainer).toBe(laterSelection.end);
      expect(selection.getRangeAt(0).endOffset).toBe(laterSelection.endOffset);

      selection.removeAllRanges(); reader._onSelectionCheck();
      await vi.waitFor(() => expect(ui.v3CurrentHighlightPresentation(reader)?.paintedIds.has(annotationId)).toBe(true));
      const capturesAfterCollapse = captures.mock.calls.slice(captureCount) as unknown as Array<[any, any]>;
      const canonicalCaptures = capturesAfterCollapse.filter(([, context]) => context?.operationId?.startsWith("v3-highlight-paint-"));
      expect(capturesAfterCollapse.length).toBeGreaterThan(0);
      expect(canonicalCaptures.length).toBeGreaterThan(0);
      expect(canonicalCaptures.every(([snapshot]) => snapshot?.payload?.sourceId === f.bookId
        && snapshot.payload.generation === f.session.currentGeneration && snapshot.payload.purpose === "highlight")).toBe(true);
      expect(queries).toHaveBeenCalledTimes(queryCount);
      expect(mutations).toHaveBeenCalledTimes(mutationCount);
      expect(ui.v3BufferedHighlightViews(reader.plugin).has(sequence)).toBe(false);
      expect(flow.querySelector(`[data-obe-v3-pending-highlight="${sequence}"]`)).toBeNull();
      expect(flow.querySelector(`[data-obe-v3-highlight="${annotationId}"]`)).not.toBeNull();
      expect(reader._v3PendingMarkClear).toBe(false);
    } finally {
      write.cleanup();
      await operation;
      captures.mockRestore(); queries.mockRestore(); mutations.mockRestore();
      await f.session.dispose(context(f.bookId));
    }
  });

  it.each(["success", "failed", "partial"] as const)("HLR-UI-CREATE-SETTLEMENT preserves real %s completion, failure, and retry responsibility", async outcome => {
    const { f, ui, reader } = await builtReader();
    // Establish the note through the original UI first; the second action then
    // exercises ordinary buffered admission, not first-note recovery authority.
    const firstRange = document.createRange(); firstRange.selectNodeContents(reader.pager.flow.querySelector("strong"));
    selectRange(firstRange); reader._onSelectionCheck();
    expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
    expect(ui.notices).toEqual([]);
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.vault.hook = async (call, phase) => {
      if (entered || call.method !== "activate" || !call.path.endsWith(".md")
        || phase !== (outcome === "partial" ? "after" : "before")) return;
      entered = true;
      await gate;
      if (outcome !== "success") return createDomainError("failed", { message: `controlled ${outcome} IO` });
    };
    let action: Promise<unknown> | undefined, flush: Promise<unknown> | undefined;
    try {
      const range = document.createRange(); range.selectNodeContents(reader.pager.flow.querySelector("p:nth-of-type(2)"));
      selectRange(range); reader._onSelectionCheck();
      action = reader._applyPopupColor("green");
      await vi.waitFor(() => expect(f.session.pendingWrites).toHaveLength(1));
      const admittedSequence = f.session.pendingWrites[0].sequence;
      await vi.waitFor(() => expect(reader.pager.flow.querySelector("[data-obe-v3-pending-highlight]")).not.toBeNull());
      expect(reader._v3Status.hidden).toBe(true);
      expect(ui.notices).toEqual([]);
      flush = f.session.flushPendingWrites(context(f.bookId));
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(f.session.pendingWrites[0].phase).toBe("saving");
      // The action surface retires at the user's intent; only the status/pending
      // record reports progress while persistence remains genuinely unsettled.
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
      expect(reader._v3StatusKey).toBe("Saving changes…");
      expect(reader._v3StatusKey).not.toBe("Highlight saved");
      expect(reader._v3Status.hidden).toBe(true);
      expect(ui.notices).toEqual([]);
      // Real selection can continue while persistence is held, without granting
      // the prior completion ownership of this later input.
      const nextRange = document.createRange(), nextText = reader.pager.flow.querySelector("p").firstChild;
      nextRange.setStart(nextText, 0); nextRange.setEnd(nextText, 5);
      selectRange(nextRange); reader._onSelectionCheck();
      const newerSelection = reader._pendingSel, newerSelectionToken = newerSelection?.selectionToken;
      expect(newerSelection?.text).toBe("Alpha");
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
      release();
      const result: any = await action;
      await flush;
      if (outcome === "success") {
        expect(result).toMatchObject({ status: "saved" });
        expect(f.session.pendingWrites).toEqual([]);
        expect(ui.v3BufferedHighlightViews(reader.plugin).size).toBe(1);
        const savedDisplay = ui.v3BufferedHighlightViews(reader.plugin).get(admittedSequence);
        expect(savedDisplay?.phase).toBe("saved");
        expect(savedDisplay?.presented?.has(reader) ?? false).toBe(false);
        expect((await f.session.queryBook(context(f.bookId))) as any).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([
          expect.objectContaining({ color: "green", state: "consistent" }),
        ]) } });
      } else {
        // The Book intent is already staged at Markdown activation. Even a
        // pre-activation IO refusal is therefore a real partial, not a rollback.
        expect(result).toMatchObject({ status: "partial", reason: "partial", error: { code: "partial" } });
        expect(f.session.pendingWrites[0].phase).toBe("failed");
        expect(ui.v3BufferedHighlightViews(reader.plugin).size).toBe(1);
        const failedDisplay = ui.v3BufferedHighlightViews(reader.plugin).get(admittedSequence);
        expect(failedDisplay).toMatchObject({ phase: "failed", error: { code: "partial" } });
        expect(failedDisplay?.result).toBeUndefined();
        expect(ui.v3HighlightRetryMap(reader).size).toBe(1);
      }
      expect(document.getSelection()?.toString()).toBe("Alpha");
      expect(reader._pendingSel).toBe(newerSelection);
      expect(reader._pendingSel?.selectionToken).toBe(newerSelectionToken);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
      expect(ui.notices).toEqual([]);
      expect(ui.notices.some((notice: any) => notice.message === "Note saved")).toBe(false);
    } finally {
      release(); f.vault.hook = undefined;
      await action; await flush;
      await f.session.dispose(context(f.bookId));
    }
  });

  it.each(["resolve", "reject"] as const)("does not overwrite another book's load error after a delayed diagnostic copy %s", async (outcome) => {
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const writeText = vi.fn(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }));
    const setStatus = vi.fn((reader: any, key: string) => { reader._v3StatusKey = key; });
    const copy = Function("beginClipboardWrite", "navigator", "serializeV3DiagnosticsForCopy", "setV3ReaderStatus",
      `${functionSource("copyV3Diagnostics")}; return copyV3Diagnostics;`)(
      beginClipboardWrite, { clipboard: { writeText } }, (_plugin: unknown, bookId: string) => JSON.stringify({ bookId, diagnostics: [] }), setStatus,
    ) as (reader: any) => Promise<void>;
    const reader: any = { plugin: {}, _v3BookId: "book-a", _v3Token: 1, _v3SwitchRequest: 1,
      _v3StatusKey: "Could not refresh highlights: {0}", _v3StatusArgs: ["failed"] };
    const pending = copy(reader);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ bookId: "book-a", diagnostics: [] }));
    reader._v3BookId = "book-b"; reader._v3Token = 2; reader._v3SwitchRequest = 2;
    reader._v3StatusKey = "Could not open book: {0}"; reader._v3StatusArgs = ["missing"];
    if (outcome === "reject") {
      const error = new Error("clipboard unavailable"); fail(error);
      await expect(pending).rejects.toBe(error);
    } else { finish(); await pending; }
    expect(setStatus).not.toHaveBeenCalled();
    expect(reader._v3StatusKey).toBe("Could not open book: {0}");
    expect(reader._v3StatusArgs).toEqual(["missing"]);
  });

  it("does not overwrite a newer failure in the same reader after diagnostic copy", async () => {
    let finish!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const setStatus = vi.fn();
    const copy = Function("beginClipboardWrite", "navigator", "serializeV3DiagnosticsForCopy", "setV3ReaderStatus",
      `${functionSource("copyV3Diagnostics")}; return copyV3Diagnostics;`)(
      beginClipboardWrite, { clipboard: { writeText } }, () => "{}", setStatus,
    ) as (reader: any) => Promise<void>;
    const reader: any = { plugin: {}, _v3BookId: "book-a", _v3Token: 1, _v3SwitchRequest: 1,
      _v3StatusKey: "Note saved; reader refresh is incomplete", _v3StatusArgs: [] };
    const pending = copy(reader);
    reader._v3StatusKey = "Could not refresh highlights: {0}"; reader._v3StatusArgs = ["failed"];
    finish(); await pending;
    expect(setStatus).not.toHaveBeenCalled();
    expect(reader._v3StatusKey).toBe("Could not refresh highlights: {0}");
  });
  it.each([
    { width: 393, height: 600, scoped: true, padding: 0, horizontal: 26, gutter: 26 },
    { width: 900, height: 700, scoped: true, padding: 0, horizontal: 60, gutter: 0 },
    { width: 393, height: 600, scoped: false, padding: 26, horizontal: 26, gutter: 0 },
    { width: 900, height: 700, scoped: false, padding: 40, horizontal: 60, gutter: 0 },
  ])("G4 vertical budget uses one V3 inset without changing unscoped padding ($width scoped=$scoped)", async ({ width, height, scoped, padding, horizontal, gutter }) => {
    const { f, reader } = await builtReader();
    try {
      for (const name of ["offsetWidth", "clientWidth"]) vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!.get!).mockReturnValue(width);
      for (const name of ["offsetHeight", "clientHeight"]) vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!.get!).mockReturnValue(height);
      reader.contentEl.classList.toggle("obe-reader-v2", scoped);
      // A real V3 host installs its shell before the first build; use a fresh
      // paginator rather than reusing the earlier unscoped fixture's STYLE node.
      reader.pager = new (paginatorClass())();
      await reader.pager.build(reader.areaEl, scoped ? reader._v3Sections : "<h3>Heading</h3><p>Legacy body</p>", settings, 0);
      const flow = reader.pager.flow;
      if (scoped) {
        expect(flow.style.paddingTop).toBe("0px");
        expect(flow.style.paddingBottom).toBe("0px");
        expect(flow.style.height).toBe(`${height}px`);
        expect(flow.style.getPropertyValue("--obe-flow-block-pad")).toBe(`${horizontal - gutter}px`);
        expect(readFileSync("styles.css", "utf8")).toContain("padding-inline: var(--obe-flow-block-pad");
        expect(flow.style.left).toBe("0px");
        expect(flow.style.columnGap).toBe("0px");
        expect(flow.style.getPropertyValue("--obe-flow-section-pad")).toBe(`${gutter}px`);
        expect(reader.pager.sw).toBe(width);
        expect(flow.style.columnCount).toBe("1");
        expect(flow.style.width).toBe(`${width}px`);
        expect(reader.pager.builtHeight).toBe(height);
      } else {
        expect(flow.style.paddingBlock).toBe("20px");
        expect(flow.style.columnWidth).toBe(`${width}px`);
      }
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  it("connects real Paginator STYLE/SECTION/end DOM to selection, create, paint and reading state", async () => {
    const { f, ui, reader, flow } = await builtReader();
    expect(Array.from(flow.children).map((element) => element.tagName)).toEqual(["SECTION", "DIV"]);
    expect(flow.lastElementChild?.classList.contains("obe-end")).toBe(true);
    expect(flow.classList.contains("obe-epub-presentation")).toBe(true);
    expect(flow.dataset.firstLineIndent).toBe("none");
    expect(flow.querySelector("p")?.classList.contains("obe-epub-prose")).toBe(true);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    const captured = ui.v3SelectionFromRange(reader, range);
    expect(captured?.payload.range).toEqual({ unit: "utf16", start: 6, end: 10 });
    selectRange(range);
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
    const navigationToken = f.session.recordNavigation("explicit");
    const tickets = observeBufferedStateTickets(f.session);
    try {
      expect(await ui.saveV3ReadingPosition(reader, { session: f.session, generation: f.session.currentGeneration,
        navigationToken, hostToken: reader._v3Token,
        intent: { hostToken: reader._v3Token, intentToken: reader._v3IntentToken }, reason: "page" })).toBe("buffered");
      const settled = await flushBufferedStateTickets(f.session, reader, tickets);
      expect(settled.tickets).toHaveLength(1);
      expect(settled.tickets[0]).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
      expect(["committed", "committed-cleanup-pending"]).toContain((settled.tickets[0] as any).value.kind);
      expect(settled.positions).toEqual([true]);
      expect(await f.session.queryReadingState(context(f.bookId))).toMatchObject({ ok: true, value: {
        revision: 1, resume: { locator: { href: "OPS/chapter.xhtml", range: { start: 0, end: 0 } } },
      } });
    } finally { tickets.restore(); await f.session.dispose(context(f.bookId)); }
  });

  it("debounces actual scroll events before recording one stable intent and never saves programmatic scroll", async () => {
    const { f, ui, reader } = await builtReader();
    const pager = reader.pager;
    domDescriptors.set("scrollTo", Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true,
      value: function(this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top ?? this.scrollTop; } });
    domDescriptors.set("scrollHeight", Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"));
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true,
      get: function(this: HTMLElement) { return Math.max(1, this.clientHeight) * 5; } });
    await pager.build(reader.areaEl, reader._v3Sections, { ...settings, readMode: "scroll" }, 0);
    const ctor = findRuntimeClass(file, "ReaderView").members.find(ts.isConstructorDeclaration);
    expect(ctor?.getText(file)).toContain("attachSpreadChangeSave(");
    const helper = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "attachSpreadChangeSave");
    if (!helper) throw new Error("missing attachSpreadChangeSave");
    const actualHelper = ts.transpileModule(helper.getText(file), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const saved = vi.fn();
    reader.updateUI = vi.fn();
    const ExistingPager = function () { return pager; };
    Function("Paginator", "Platform", "isV3ReaderMode", "scheduleV3ReadingPositionSave", "makeV3IntentToken",
      "v3NavigationRecordIsCurrent", "scheduleV3SemanticReturnExpiry", "renderV3SemanticReturn",
      `${functionSource("v3NavigationRecord")} ${actualHelper} return attachSpreadChangeSave;`)(
      ExistingPager, { isAndroidApp: false }, () => true, saved, ui.makeV3IntentToken,
      ui.v3NavigationRecordIsCurrent, ui.scheduleV3SemanticReturnExpiry, ui.renderV3SemanticReturn)(reader);
    try {
      vi.useFakeTimers();
      for (let index = 1; index <= 5; index++) {
        pager.clip.scrollTop = Math.min(index * pager.clip.clientHeight, pager.clip.scrollHeight - pager.clip.clientHeight);
        pager.clip.dispatchEvent(new Event("scroll"));
      }
      expect(saved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(saved).toHaveBeenCalledExactlyOnceWith(reader, "scroll-stable", expect.any(Number));
      saved.mockClear(); reader.updateUI.mockClear();
      const spread = pager.spread;
      pager.clip.scrollTop -= 12; pager.clip.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(pager.spread).toBe(spread); expect(reader.updateUI).not.toHaveBeenCalled();
      expect(saved).toHaveBeenCalledExactlyOnceWith(reader, "scroll-stable", expect.any(Number));
      saved.mockClear(); reader._v3ProgrammaticScroll = true;
      pager.clip.scrollTop = 0; pager.clip.dispatchEvent(new Event("scroll"));
      await vi.runOnlyPendingTimersAsync();
      expect(saved).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); await f.session.dispose(context(f.bookId)); }
  });

  it.each([false, true])("does not treat old painted ids as fresh completion after reused-highlight refresh fails (addNote=%s)", async (addNote) => {
    const { f, ui, reader, flow, section } = await builtReader();
    const first = document.createRange(); first.selectNodeContents(flow.querySelector("strong")!);
    selectRange(first);
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    expect(reader._v3PaintedAnnotationIds.has(entry.annotationId)).toBe(true);
    const again = rangeForEpubTextLocation(buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION),
      entry.locator.payload.range.start, entry.locator.payload.range.end)!;
    selectRange(again);
    const query = f.session.queryBook.bind(f.session);
    let queries = 0;
    vi.spyOn(f.session, "queryBook").mockImplementation(async (ctx) => {
      queries++;
      return queries === 1 ? { ok: false, operationId: ctx.operationId,
        error: createDomainError("failed", { message: "injected post-commit projection refresh" }) } : query(ctx);
    });
    expect(await ui.createV3HighlightFromSelection(reader, addNote)).toBe(false);
    expect(reader._v3QueryError.code).toBe("failed");
    expect(reader._v3StatusKey).not.toBe("Highlight saved");
    expect(ui.NoteSheet.last).toBeUndefined();
    const stored = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(stored).toMatchObject({ ok: true, value: { revision: 2, annotations: [expect.objectContaining({ annotationId: entry.annotationId })] } });
    if (!stored.ok) throw new Error(JSON.stringify(stored));
    expect((stored.value.annotations as unknown[])).toHaveLength(1);
    expect(queries).toBe(1);
    await f.session.dispose(context(f.bookId));
  });

  it("exposes a failed highlight retry using the same annotation ID and latest revision", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const selected = document.createRange(); selected.selectNodeContents(flow.querySelector("strong")!);
    selectRange(selected);
    useLegacyMutationSeam(f.session);
    const originalApply = f.session.apply.bind(f.session);
    const apply = vi.spyOn(f.session, "apply").mockImplementationOnce(async (_command, ctx) =>
      errorResult(ctx.operationId, createDomainError("failed", { message: "injected initial highlight failure" })));
    apply.mockImplementation((command, ctx) => originalApply(command, ctx));
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(false);
    const retry = [...reader._v3HighlightRetries.values()][0];
    expect(retry).toMatchObject({ bookId: f.bookId, retryReason: "failed", locator: { kind: "epub-text" } });
    const annotationId = retry.annotationId;
    document.getSelection()!.removeAllRanges();

    let pending: Promise<unknown> | undefined;
    const renderDrafts = retainedDraftRenderer(ui, (action) => {
      pending = Promise.resolve(action());
      void pending.catch(() => undefined);
    });
    const panel = document.createElement("div");
    renderDrafts(reader, panel);
    const retryButton = Array.from(panel.querySelectorAll("button"))
      .find((button) => button.textContent === "Retry highlight");
    expect(retryButton).toBeDefined();
    retryButton!.click();
    await pending;

    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[0]?.[0].annotationId).toBe(annotationId);
    expect(apply.mock.calls[1]?.[0].annotationId).toBe(annotationId);
    expect(reader._v3HighlightRetries.has(annotationId)).toBe(false);
    expect(reader._v3Projection.entries).toContainEqual(expect.objectContaining({ annotationId, state: "consistent" }));
    expect(flow.querySelector(`[data-hl-id="${annotationId}"]`)).not.toBeNull();
    const stored = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(stored).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({ annotationId })] } });
    if (stored.ok) expect(stored.value.annotations).toHaveLength(1);
    await f.session.dispose(context(f.bookId));
  });

  it.each(["projection", "selection", "paint-request"])("reports incomplete without throwing when final paint is superseded by %s", async (change) => {
    const { f, ui, reader, flow } = await builtReader();
    useLegacyMutationSeam(f.session);
    const selected = document.createRange(); selected.selectNodeContents(flow.querySelector("strong")!);
    selectRange(selected);
    const capture = f.session.captureLocator.bind(f.session);
    let injected = false, paintCalls = 0;
    vi.spyOn(f.session, "captureLocator").mockImplementation(async (snapshot, ctx) => {
      const result = await capture(snapshot, ctx);
      if (ctx.operationId.startsWith("v3-highlight-paint-") && ++paintCalls === 1) {
        injected = true;
        if (change === "projection") reader._v3Projection = { ...reader._v3Projection };
        else if (change === "paint-request") reader._v3HighlightPaintRequest += 1;
        else {
          const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!); selectRange(active);
        }
      }
      return result;
    });
    await expect(ui.createV3HighlightFromSelection(reader)).resolves.toBe(false);
    expect(injected).toBe(true); expect(reader._v3StatusKey).toContain("Highlight is incomplete");
    const stored = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(stored).toMatchObject({ ok: true, value: { revision: 2 } });
    if (!stored.ok) throw new Error(JSON.stringify(stored));
    expect(stored.value.annotations as unknown[]).toHaveLength(1);
    await f.session.dispose(context(f.bookId));
  });

  it.each([
    { name: "paragraphs", body: '<p>Alpha <strong>Beta</strong> after.</p><p>Another paragraph.</p>', from: "strong", to: "p:nth-of-type(2)", end: 7 },
    { name: "blockquotes", body: '<blockquote><p>Alpha <strong>Beta</strong> after.</p></blockquote><blockquote><p>Another paragraph.</p></blockquote>', from: "strong", to: "blockquote:nth-of-type(2) p", end: 7 },
    { name: "list items", body: '<ul><li>Alpha <strong>Beta</strong> after.</li><li>Another paragraph.</li></ul>', from: "strong", to: "li:nth-of-type(2)", end: 7 },
  ])("keeps canonical text and original block identities across cross-$name paint, unwrap and restart", async ({ body, from, to, end }) => {
    const { f, ui, reader, flow, section } = await builtReader(body);
    const beforeText = canonical(section);
    const beforeBlocks = blockSnapshot(section);
    const range = document.createRange();
    range.setStart(section.querySelector(from)!.firstChild!, 0);
    range.setEnd(section.querySelector(to)!.firstChild!, end);
    const snapshot = ui.v3SelectionFromRange(reader, range);
    expect(snapshot).not.toBeNull();
    selectRange(range);
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    expect(canonical(section)).toBe(beforeText);
    expect(blockSnapshot(section)).toEqual(beforeBlocks);
    expect(flow.querySelectorAll(`[data-hl-id="${entry.annotationId}"]`).length).toBeGreaterThan(1);
    const paintedRange = rangeForEpubTextLocation(buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION),
      entry.locator.payload.range.start, entry.locator.payload.range.end)!;
    expect(ui.v3SelectionFromRange(reader, paintedRange)?.payload).toEqual(snapshot.payload);
    ui.unwrapV3HighlightMarks(flow);
    expect(canonical(section)).toBe(beforeText);
    expect(blockSnapshot(section)).toEqual(beforeBlocks);
    const selectedAgain = rangeForEpubTextLocation(buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION),
      entry.locator.payload.range.start, entry.locator.payload.range.end)!;
    expect(ui.v3SelectionFromRange(reader, selectedAgain)?.payload).toEqual(snapshot.payload);
    await f.session.dispose(context(f.bookId));
    const restart = createV3Runtime("cross-block-restart", { v3DataEnabled: true }, createV3CompositionInput(f.vault, platform));
    if (!restart.ok || !restart.value.enabled) throw new Error(JSON.stringify(restart));
    await restart.value.application.readerDataService.initialize(context());
    const restarted = new V3ReaderSession(restart.value.application);
    expect(await restarted.load(f.bookId, context(f.bookId))).toMatchObject({ ok: true });
    expect(await restarted.resolveLocator(entry.locator, context(f.bookId))).toMatchObject({ ok: true, value: {
      status: "exact", payload: { start: snapshot.payload.range.start, end: snapshot.payload.range.end },
    } });
    reader._v3Session = restarted;
    await ui.refreshV3BookProjection(reader);
    expect(canonical(section)).toBe(beforeText);
    expect(blockSnapshot(section)).toEqual(beforeBlocks);
    await restarted.dispose(context(f.bookId));
  });

  it.each(["dismissal-only", "navigation"])("hands a committed direct Note to its current Reader request (%s)", async (change) => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    const previousSheet = ui.NoteSheet.last;
    const query = f.session.queryBook.bind(f.session);
    vi.spyOn(f.session, "queryBook").mockImplementation(async (ctx) => {
      const result = await query(ctx);
      if (result.ok && result.value.entries.length) {
        reader._hideHlPopup();
        if (change === "navigation") reader._v3IntentToken += 1;
      }
      return result;
    });
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    const saved = await ui.openAttachedNoteForView(reader, reader._currentHl(), null, reader._pendingSel);
    expect(saved).toMatchObject({ status: "saved", renderStatus: change === "navigation" ? "stale" : "rendered" });
    expect(reader._v3Projection.entries).toHaveLength(1);
    if (change === "navigation") expect(ui.NoteSheet.last).toBe(previousSheet);
    else {
      const sheet = ui.NoteSheet.last;
      expect(sheet).not.toBe(previousSheet);
      const textarea = sheet.contentEl.querySelector("textarea");
      const note = "Direct note after popup retirement";
      textarea.value = note;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      sheet.contentEl.querySelector(".obe-setup-btn-primary").click();
      await vi.waitFor(() => expect(reader._v3Projection.entries[0].noteMarkdown).toBe(note));
      const notePath = `ob-ebook/${reader._v3Projection.book.note.path}`;
      expect(new TextDecoder().decode(f.vault.files.get(notePath))).toContain(note);
    }
    await f.session.dispose(context(f.bookId));
  });

  it.each(["active", "new-selection", "dismissed", "navigation", "workspace", "ios"])("hands Android More its exact selection across an owned collapse (%s)", async (change) => {
    const { f, ui, reader, flow } = await builtReader(undefined, true, true, change !== "ios");
    reader.contentEl.append(reader.hlPopup);
    const text = flow.querySelector("p")!;
    const quote = text.textContent;
    const range = document.createRange(); range.selectNodeContents(text);
    selectRange(range); reader._onSelectionCheck();
    const button = (title: string) => reader.hlPopup.querySelector(`[aria-label="${title}"]`) as HTMLButtonElement;
    const more = button("More");
    const pointer = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    expect(more.dispatchEvent(pointer)).toBe(change === "ios");
    button("More").click();
    expect(reader.hlPopup.dataset.obeHlPopupLevel).toBe("more");
    const highlight = button("Highlight");
    document.getSelection()!.removeAllRanges(); reader._onSelectionCheck();
    if (change === "new-selection") {
      const replacement = document.createRange(); replacement.selectNodeContents(flow.querySelector("strong")!);
      // Click before the debounced selectionchange check gets a chance to run.
      selectRange(replacement);
    }
    if (change === "navigation") reader._v3IntentToken += 1;
    if (change === "workspace") reader.plugin._v3WorkspaceId = "replacement-workspace";
    if (change === "dismissed") document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    if (change === "active") {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      expect(reader._mobileHlPopupTransition).toBe(false);
      expect(reader.hlPopup.dataset.obeHlPopupLevel).toBe("more");
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
      highlight.click();
      await vi.waitFor(async () => {
        await f.session.flushPendingWrites(context(f.bookId));
        expect(reader._v3Projection.entries[0]?.locator.payload.quote.exact).toBe(quote);
      });
      const persisted = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
      expect(persisted).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({
        annotationId: reader._v3Projection.entries[0].annotationId, color: "yellow",
      })] } });
    } else {
      const capture = vi.spyOn(f.session, "captureLocator");
      highlight.click();
      expect(capture).not.toHaveBeenCalled();
      expect(reader._v3Projection.entries).toHaveLength(0);
    }
    reader._hideHlPopup();
    await f.session.dispose(context(f.bookId));
  });

  it("uses a captured semantic selection after the live range collapses and routes mark controls through the popup", async () => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    reader._readerUi?.dispose(); reader._readerUi = null;
    installFixtureReaderUi(reader, ui, Function("reader", "openV3PendingHighlightControls",
      `return (${productionReaderObjectClickSource()});`)(reader, ui.openV3PendingHighlightControls));
    reader.contentEl.append(reader.hlPopup);
    reader.app = {};
    reader.hlPopup.className = "obe-hl-popup";
    Object.assign(reader, { _pendingSel: null, _editHlId: null, _inFlight: new Map(),
      _showHlPopup: () => reader.hlPopup.classList.add("obe-hl-popup-on"),
      _hideHlPopup: ({ preservePending = false } = {}) => {
        ui.closeV3HighlightPopup(reader, !preservePending);
        reader.hlPopup.classList.remove("obe-hl-popup-on"); reader._editHlId = null;
        if (!preservePending) reader._pendingSel = null;
      } });
    for (const name of ["buildHlPopup", "_onSelectionCheck", "_applyPopupColor", "_currentHl", "_openHlEdit", "_hideHlPopup", "_showHlPopup", "buildHlPanel"]) {
      reader[name] = ui.OriginalSelection.prototype[name];
    }
    reader.buildHlPopup();
    const legacy = {
      openFile: vi.fn(), ensureBookRecord: vi.fn(), createReaderSession: vi.fn(), refreshProgress: vi.fn(),
      getProgress: vi.fn(), saveProgress: vi.fn(), saveNow: vi.fn(), refreshHighlights: vi.fn(),
      getHighlights: vi.fn(), addHighlight: vi.fn(), setHighlightColor: vi.fn(), removeHighlight: vi.fn(),
      ensureBookNote: vi.fn(), saveAll: vi.fn(), _saveLocalData: vi.fn(),
    };
    Object.assign(reader.plugin, legacy);

    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range);
    reader._onSelectionCheck();
    expect(reader._pendingSel.v3Snapshot).toBeDefined();
    expect(reader.contentEl.dataset.obeNoticeAction).toBe("popup");
    document.getSelection()!.removeAllRanges();
    (reader.hlPopup.querySelector('[aria-label="green"]') as HTMLElement).click();
    await vi.waitFor(() => expect(reader._v3Projection.entries[0]?.color).toBe("green"));
    const entry = reader._v3Projection.entries[0];
    const marker = flow.querySelector<HTMLElement>(`[data-hl-id="${entry.annotationId}"]`)!;
    marker.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    expect(reader.contentEl.dataset.obeNoticeAction).toBe("popup");
    (reader.hlPopup.querySelector('[aria-label="pink"]') as HTMLElement).click();
    await vi.waitFor(() => expect(reader._v3Projection.entries[0]?.color).toBe("pink"));
    flow.querySelector<HTMLElement>(`[data-hl-id="${entry.annotationId}"]`)!.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    (reader.hlPopup.querySelector('.obe-hl-note') as HTMLElement).click();
    await vi.waitFor(() => expect(ui.NoteSheet.last).toBeDefined());
    const note = ui.NoteSheet.last;
    expect(note.modalEl.parentElement).toBe(reader.contentEl);
    expect(note.modalEl.classList.contains("obe-reader-note-sheet")).toBe(true);
    expect(reader._readerUiOverlay?.root).toBe(note.modalEl);
    expect(reader.contentEl.dataset.obeNoticeAction).toBe("note");
    const noteText = "  **Edited** 📝\n";
    const textarea = note.contentEl.querySelector("textarea");
    textarea.value = noteText; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    (note.contentEl.querySelector(".obe-setup-btn-primary") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(reader._v3Projection.entries[0]?.noteMarkdown).toBe(noteText));

    const updatedMarker = flow.querySelector<HTMLElement>(`[data-hl-id="${entry.annotationId}"]`)!;
    updatedMarker.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    (reader.hlPopup.querySelector('.obe-hl-note') as HTMLElement).click();
    await vi.waitFor(() => expect(ui.NoteSheet.last).not.toBe(note));
    const edit = ui.NoteSheet.last;
    expect(edit.contentEl.querySelector("textarea").value).toBe(noteText);
    edit.contentEl.querySelector("textarea").value = "Revised 🧪";
    edit.contentEl.querySelector("textarea").dispatchEvent(new Event("input", { bubbles: true }));
    (edit.contentEl.querySelector(".obe-setup-btn-primary") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(reader._v3Projection.entries[0]?.noteMarkdown).toBe("Revised 🧪"));

    flow.querySelector<HTMLElement>(`[data-hl-id="${entry.annotationId}"]`)!.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    (reader.hlPopup.querySelector('.obe-hl-menu') as HTMLElement).click();
    ui.Menu.last.items.find((item: any) => item.title === "Remove highlight and note").action();
    await vi.waitFor(async () => expect(await f.app.readerDataService.loadBook(f.bookId, context(f.bookId))).toMatchObject({
      ok: true, value: { annotations: [], tombstones: [expect.objectContaining({ annotationId: entry.annotationId, status: "finalized" })] },
    }));
    for (const action of Object.values(legacy)) expect(action).not.toHaveBeenCalled();
    await f.session.dispose(context(f.bookId));
  });

  it("creates a pending Note through the original popup after its native selection is intentionally cleared", async () => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    reader.contentEl.append(reader.hlPopup);
    Object.assign(reader, { _pendingSel: null, _editHlId: null,
      _showHlPopup: () => reader.hlPopup.classList.add("obe-hl-popup-on"),
      _hideHlPopup: ({ preservePending = false } = {}) => {
        document.getSelection()!.removeAllRanges();
        ui.closeV3HighlightPopup(reader, !preservePending);
        reader.hlPopup.classList.remove("obe-hl-popup-on"); reader._editHlId = null;
        if (!preservePending) reader._pendingSel = null;
      } });
    for (const name of ["buildHlPopup", "_onSelectionCheck", "_applyPopupColor", "_currentHl", "_openHlEdit", "_hideHlPopup", "_showHlPopup", "buildHlPanel"]) {
      reader[name] = ui.OriginalSelection.prototype[name];
    }
    reader.buildHlPopup();
    reader.areaEl.addEventListener("mouseup", () => reader._onSelectionCheck());
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader.areaEl.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    const pending = reader._pendingSel;
    (reader.hlPopup.querySelector(".obe-hl-note") as HTMLElement).click();
    // Native selectionchange arrives during the asynchronous capture, not a new user selection.
    reader._onSelectionCheck();
    await vi.waitFor(() => expect(ui.NoteSheet.last).toBeDefined());
    expect(reader._v3Projection.entries).toHaveLength(1);
    expect(reader._v3Projection.entries[0].annotationId).toBe(pending.annotationId);
    expect(flow.querySelector(`[data-hl-id="${pending.annotationId}"]`)).not.toBeNull();
    const modal = ui.NoteSheet.last;
    modal.contentEl.querySelector("textarea").value = "  raw note\n";
    modal.contentEl.querySelector("textarea").dispatchEvent(new Event("input", { bubbles: true }));
    (modal.contentEl.querySelector(".obe-setup-btn-primary") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(reader._v3Projection.entries[0].noteMarkdown).toBe("  raw note\n"));
    await f.session.dispose(context(f.bookId)); reader.contentEl.remove();
  });

  it("does not let a late controls query revive a dismissed original popup or overwrite a newer marker target", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const root = document.createElement("div"); document.body.append(root); root.append(reader.areaEl, reader.hlPopup);
    const first = document.createRange(); first.selectNodeContents(flow.querySelector("strong")!);
    selectRange(first); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const firstId = reader._v3Projection.entries[0].annotationId;
    const second = document.createRange(); second.selectNodeContents(flow.querySelectorAll("p")[1]!);
    selectRange(second); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const secondId = reader._v3Projection.entries.find((entry: any) => entry.annotationId !== firstId).annotationId;
    const query = f.session.queryBook.bind(f.session);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delayed = false;
    vi.spyOn(f.session, "queryBook").mockImplementation(async (ctx) => {
      if (!delayed && ctx.operationId.includes("v3-highlight-controls-query")) { delayed = true; await gate; }
      return query(ctx);
    });
    flow.querySelector<HTMLElement>(`[data-hl-id="${firstId}"]`)!.click();
    reader._hideHlPopup();
    flow.querySelector<HTMLElement>(`[data-hl-id="${secondId}"]`)!.click();
    await vi.waitFor(() => {
      expect(reader._currentHl()?.id).toBe(secondId);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
    });
    release(); await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(reader._editHlId).toBe(secondId);
    expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
    reader._hideHlPopup();
    expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
    await f.session.dispose(context(f.bookId)); root.remove();
  });

  it("does not close the newer original popup after an older color mutation commits", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const root = document.createElement("div"); document.body.append(root); root.append(reader.areaEl, reader.hlPopup);
    for (const el of [flow.querySelector("strong")!, flow.querySelectorAll("p")[1]!]) {
      const range = document.createRange(); range.selectNodeContents(el); selectRange(range);
      expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    }
    const [first, second] = reader._v3Projection.entries;
    flow.querySelector<HTMLElement>(`[data-hl-id="${first.annotationId}"]`)!.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const bookPath = `${V3_ROOT}/workspace/books/${f.bookId}.json`;
    let dispatched = false;
    f.vault.hook = async (call, phase) => {
      if (!dispatched && phase === "before" && call.method === "rename" && call.next === bookPath) {
        dispatched = true; entered(); await gate;
      }
    };
    const completion: Promise<unknown>[] = [];
    const buffer = f.session.bufferMutation.bind(f.session);
    vi.spyOn(f.session, "bufferMutation").mockImplementation((command, ctx) => {
      const accepted = buffer(command, ctx);
      if (ctx.operationId.includes("v3-original-set-color") && accepted.ok) completion.push(accepted.value.completion);
      return accepted;
    });
    try {
      (reader.hlPopup.querySelector('[aria-label="green"]') as HTMLElement).click();
      await writing;
      expect(f.session.pendingWrites).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "set-color" })]));
      flow.querySelector<HTMLElement>(`[data-hl-id="${second.annotationId}"]`)!.click();
      await vi.waitFor(() => expect(reader._editHlId).toBe(second.annotationId));
      expect(completion).toHaveLength(1);
      release();
      expect(await completion[0]).toMatchObject({ ok: true, value: { kind: "color-updated", color: "green" } });
      await vi.waitFor(() => expect(reader._v3Projection.entries.find((entry: any) => entry.annotationId === first.annotationId).color).toBe("green"));
      expect(await f.app.readerDataService.loadBook(f.bookId, context(f.bookId))).toMatchObject({ ok: true,
        value: { annotations: expect.arrayContaining([expect.objectContaining({ annotationId: first.annotationId, color: "green" })]) } });
      expect(reader._editHlId).toBe(second.annotationId);
      expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true);
    } finally { release(); f.vault.hook = undefined; await f.session.dispose(context(f.bookId)); root.remove(); }
  });

  it("drains/disposes once and still executes the original mobile UI cleanup", async () => {
    const { f, ui, reader } = await builtReader();
    reader.contentEl = document.createElement("div"); reader.contentEl.append(reader.areaEl, reader.hlPopup);
    reader.modalEl = document.createElement("div"); reader.modalEl.className = "modal obe-fullscreen-modal obe-v3-reader-modal";
    reader.modalEl.append(reader.contentEl);
    reader._localeUnsubscribe = vi.fn(); const locale = reader._localeUnsubscribe;
    const resizeObs = { disconnect: vi.fn() }; reader._resizeObs = resizeObs;
    reader._inFlight = new Map();
    reader.plugin._openReaderModal = reader; reader.plugin.releaseReaderSession = vi.fn();
    reader._selHandler = vi.fn(); reader._selDoc = document; document.addEventListener("selectionchange", reader._selHandler);
    reader.docListeners = [[document, "selectionchange", reader._selHandler]];
    const dispose = vi.spyOn(f.session, "dispose");
    const Host = Function("releaseReaderModal", "isV3ReaderMode", "closeV3ReaderHost", "stopReadingTimer", "clearFoundIn", "clearHighlightPointerGuard", "Notice", "uiText", "window", "document",
      `return class { ${methodSource("ReaderModal", "onClose")} };`)(releaseReaderModal, () => true, ui.closeV3ReaderHost, vi.fn(), vi.fn(), vi.fn(), class {}, (key: string) => key, window, document);
    await Host.prototype.onClose.call(reader);
    document.dispatchEvent(new Event("selectionchange"));
    expect(dispose).toHaveBeenCalledOnce(); expect(locale).toHaveBeenCalledOnce();
    expect(resizeObs.disconnect).toHaveBeenCalledOnce();
    expect(reader._selHandler).not.toHaveBeenCalled(); expect(reader.contentEl.children).toHaveLength(0);
    expect(reader.modalEl.classList.contains("obe-v3-reader-modal")).toBe(false);
    expect(reader.plugin._openReaderModal).toBeNull(); expect(reader.plugin.releaseReaderSession).not.toHaveBeenCalled();
    expect(ui.isV3ReaderMode(reader)).toBe(true);
  });

  it("follows an exact safe footnote only after live-handle validation and captures its return locator", async () => {
    const { f, ui, reader, flow } = await builtReader('<p>Alpha <strong>Beta</strong> <a href="#tail"><sup>1</sup></a></p><p id="tail">Another paragraph.</p>');
    const ref = flow.querySelector<HTMLElement>("[data-obe-ref]")!;
    const token = ref.getAttribute("data-obe-ref")!;
    const target = flow.querySelector<HTMLElement>(`[data-obe-id="${token}"]`)!;
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ left: reader.pager.sw * 3, top: 0, right: reader.pager.sw * 3 + 1, bottom: 10, width: 1, height: 10, x: 0, y: 0, toJSON() {} }) });
    const resolve = vi.spyOn(reader._v3Publication, "resolveNavigationTarget");
    const jump = vi.spyOn(reader.pager, "jumpTo");
    expect(ui.followFootnote(reader, token)).toBe(true);
    await vi.waitFor(() => expect(jump).toHaveBeenCalledWith(3));
    expect(resolve).toHaveBeenCalledWith(token, expect.objectContaining({ operationId: expect.stringContaining("v3-ui-runtime-target") }));
    expect(ui.currentV3SemanticReturn(reader)?.locator).toMatchObject({ kind: "epub-text", payload: { href: "OPS/chapter.xhtml" } });
    expect(reader.contentEl.querySelectorAll(".obe-note-back[data-obe-v3-return]")).toHaveLength(1);
    expect(ui.stateSaves).toHaveBeenCalledWith(reader, "toc", expect.any(Number), true);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window preserves first A across A B C and alternates A with the actual return departure", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p><p>Fourth departure.</p>');
    installSemanticNavigationGeometry(reader);
    expect(ui.jumpV3OriginalReaderBlock(reader, 1, false)).toBe(true);
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
    const first = ui.currentV3SemanticReturn(reader);
    expect(ui.jumpV3OriginalReaderBlock(reader, 2, false)).toBe(true);
    await settleReaderUi();
    expect(ui.currentV3SemanticReturn(reader)).toBe(first);
    expect(reader._v3ReturnHistory).toEqual([first]);
    expect(reader._v3ReturnForward).toBeNull();
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader.pager.spread).toBe(0); expect(reader._v3ReturnPhase).toBe("forward");
    expect(reader._v3ReturnForward.originalPage).toBe(3);
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader.pager.spread).toBe(2); expect(reader._v3ReturnPhase).toBe("back");
    expect(ui.currentV3SemanticReturn(reader)).toBe(first);
    ui.navigateV3ReaderHost(reader, "next");
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader.pager.spread).toBe(0); expect(reader._v3ReturnForward.originalPage).toBe(4);
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader.pager.spread).toBe(3);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window falls back to the existing host bar without placing its numbered control in text", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p>');
    installSemanticNavigationGeometry(reader);
    ui.jumpV3OriginalReaderBlock(reader, 1, false);
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
    expect(reader.areaEl.querySelector("[data-obe-v3-return]")).toBeNull();
    const button = reader.contentEl.querySelector(".obe-bot > .obe-note-back[data-obe-v3-return]") as HTMLButtonElement;
    expect(button).not.toBeNull(); expect(button.tagName).toBe("BUTTON");
    expect(button.textContent).toBe("1"); expect(button.title).toBe("Back to page 1");
    expect(button.getAttribute("aria-label")).toBe("Back to page 1");
    expect(button.nextElementSibling?.className).toBe("obe-bot-center");
    expect(button.parentElement?.firstElementChild?.className).toBe("obe-navbtn");
    expect(button.parentElement?.lastElementChild?.className).toBe("obe-navbtn");
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window stays unarmed while idle and expires ten seconds after the first successful user page", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    expect(reader._v3ReturnHistory).toHaveLength(1);
    expect(reader._v3ReturnTimer).toBeNull(); expect(reader._v3ReturnDeadline).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).not.toBeNull();
    ui.navigateV3ReaderHost(reader, "prev");
    expect(reader._v3ReturnDeadline).toBe(Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // The owned Window timer must remove the entry without a current()/render() poll.
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).toBeNull();
    expect(reader._v3ReturnHistory).toEqual([]); expect(reader._v3ReturnTimer).toBeNull();
    expect(ui.currentV3SemanticReturn(reader)).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window renews only successful user pages, not no-op targeting, record creation or boundary hits", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, top = ui.currentV3SemanticReturn(reader);
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    expect(reader._v3ReturnDeadline).toBe(0);
    ui.navigateV3ReaderHost(reader, "next");
    const deadline = reader._v3ReturnDeadline;
    await vi.advanceTimersByTimeAsync(8_000);
    ui.navigateV3ReaderHost(reader, "prev");
    expect(reader._v3ReturnDeadline).toBe(deadline + 8_000);
    ui.v3NavigationRecord(reader, "scroll-stable");
    expect(reader._v3ReturnDeadline).toBe(deadline + 8_000);
    ui.navigateV3ReaderHost(reader, "prev");
    const boundaryDeadline = reader._v3ReturnDeadline, timer = reader._v3ReturnTimer;
    await vi.advanceTimersByTimeAsync(1_000);
    ui.navigateV3ReaderHost(reader, "prev");
    ui.jumpV3ReaderPage(reader, 0); await settleReaderUi();
    expect(reader._v3ReturnHistory).toBe(history); expect(history).toEqual([top]);
    expect(reader._v3ReturnDeadline).toBe(boundaryDeadline);
    expect(reader._v3ReturnTimer).not.toBeNull();
    expect(timer).not.toBeNull();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window keeps exactly its first origin across repeated jumps and clears R only after a new jump succeeds", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    const accepted: any[] = [];
    for (let index = 0; index < 24; index += 1) {
      ui.jumpV3OriginalReaderBlock(reader, index % 2 === 0 ? 1 : 0, false); await settleReaderUi();
      accepted.push(ui.currentV3SemanticReturn(reader));
    }
    expect(reader._v3ReturnHistory).toHaveLength(1);
    expect(accepted.every((entry) => entry === accepted[0])).toBe(true);
    ui.clearV3SemanticReturn(reader); reader.pager.jumpTo(0);
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, top = ui.currentV3SemanticReturn(reader);
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader._v3ReturnPhase).toBe("forward");
    const right = reader._v3ReturnForward;
    expect(await ui.navigateV3RuntimeTarget(reader, "foreign-token")).toBe(false);
    expect(reader._v3ReturnForward).toBe(right); expect(reader._v3ReturnPhase).toBe("forward");
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    expect(reader._v3ReturnHistory).toBe(history); expect(history).toEqual([top]);
    expect(reader._v3ReturnForward).toBeNull(); expect(reader._v3ReturnPhase).toBe("back");
    expect(reader._v3ReturnDeadline).toBe(0); expect(reader._v3ReturnTimer).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it("G4 history captures a GoToPage origin before its synchronous jump and ignores failed ordinary targets", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    const capture = vi.spyOn(f.session, "captureLocator");
    expect(ui.jumpV3ReaderPage(reader, 2)).toBe(true); expect(reader.pager.spread).toBe(2);
    const snapshot = capture.mock.calls[0]?.[0] as any;
    expect(snapshot.payload.quote.suffix).toContain("First origin.");
    expect(Object.isFrozen(snapshot)).toBe(true);
    await settleReaderUi();
    const top = ui.currentV3SemanticReturn(reader), deadline = reader._v3ReturnDeadline, timer = reader._v3ReturnTimer;
    expect(top.originalPage).toBe(1); expect(top.spread).toBe(0);
    expect(ui.stateSaves).toHaveBeenLastCalledWith(reader, "page", expect.any(Number), true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ui.jumpV3ReaderPage(reader, -1)).toBe(false);
    expect(await ui.navigateV3RuntimeTarget(reader, "foreign-token")).toBe(false);
    expect(reader._v3ReturnHistory).toEqual([top]);
    expect(reader._v3ReturnDeadline).toBe(deadline); expect(reader._v3ReturnTimer).toBe(timer);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window captures R before navigating and exposes the right entry only after owned success", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, top = history[0];
    const resolve = f.session.resolveLocator.bind(f.session);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    const resolving = vi.spyOn(f.session, "resolveLocator").mockImplementation(async (...args) => {
      const result = await resolve(...args); await gate; return result;
    });
    const pending = ui.returnV3ReaderNavigation(reader);
    expect(ui.returnV3ReaderNavigation(reader)).toBe(pending);
    await settleReaderUi();
    expect(resolving).toHaveBeenCalledOnce(); expect(reader._v3ReturnRequest.entry).toBe(top);
    expect(reader._v3ReturnForward).toBeNull(); expect(reader._v3ReturnPhase).toBe("back");
    expect(reader._v3ReturnTimer).toBeNull();
    expect(reader.contentEl.querySelector("button[data-obe-v3-return]").disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reader._v3ReturnHistory).toBe(history); expect(history).toHaveLength(1);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).not.toBeNull();
    release(); expect(await pending).toMatchObject({ ok: true });
    expect(history).toHaveLength(1); expect(reader.pager.spread).toBe(0);
    expect(reader._v3ReturnRequest).toBeNull(); expect(reader._v3ReturnTimer).toBeNull();
    expect(reader._v3ReturnDeadline).toBe(0); expect(reader._v3ReturnPhase).toBe("forward");
    expect(reader.contentEl.querySelector("button[data-obe-v3-return]").disabled).toBe(false);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window preserves endpoints and restores only the frozen remaining budget after a failed return", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p><p>Fourth departure.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, entries = [...history];
    ui.navigateV3ReaderHost(reader, "next");
    await vi.advanceTimersByTimeAsync(4_000);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(async (_locator, ctx) => {
      await gate; return errorResult(ctx.operationId, createDomainError("failed", { message: "controlled private failure" }));
    });
    const pending = ui.returnV3ReaderNavigation(reader);
    await vi.advanceTimersByTimeAsync(20_000); release();
    expect(await pending).toMatchObject({ ok: false, reason: "failed" });
    expect(reader._v3ReturnHistory).toBe(history); expect(history).toEqual(entries);
    expect(reader._v3ReturnDeadline).toBe(Date.now() + 6_000);
    expect(reader._v3ReturnForward).toBeNull(); expect(reader._v3ReturnPhase).toBe("back");
    expect(reader._v3ReturnRequest).toBeNull();
    expect(ui.notices.at(-1)?.message).toBe("Navigation target is unavailable");
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(history).toEqual([entries[0]]); expect(reader.pager.spread).toBe(0);
    expect(reader._v3ReturnDeadline).toBe(0);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window never lets a cancelled pending return overwrite a newer user page budget", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, entries = [...history];
    const resolve = f.session.resolveLocator.bind(f.session);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(async (...args) => {
      const result = await resolve(...args); await gate; return result;
    });
    const pending = ui.returnV3ReaderNavigation(reader);
    const deadline = reader._v3ReturnDeadline;
    await vi.advanceTimersByTimeAsync(3_000);
    ui.navigateV3ReaderHost(reader, "next");
    const timer = reader._v3ReturnTimer;
    expect(reader._v3ReturnRequest).toBeNull(); expect(reader._v3ReturnDeadline).toBe(Date.now() + 10_000);
    expect(deadline).toBe(0);
    expect(history).toEqual(entries);
    release(); expect(await pending).toMatchObject({ ok: false, reason: "stale" });
    expect(reader._v3ReturnTimer).toBe(timer); expect(reader._v3ReturnDeadline).toBe(Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(reader._v3ReturnHistory).toEqual([]);
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window rejects queued old timers and late return cleanup after a new explicit jump", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    const timers = vi.spyOn(window, "setTimeout");
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    ui.navigateV3ReaderHost(reader, "next");
    const expiredCallback = timers.mock.calls.find((call) => call[1] === 10_000)![0] as () => void;
    const resolve = f.session.resolveLocator.bind(f.session);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(async (...args) => {
      const result = await resolve(...args); await gate; return result;
    });
    const pending = ui.returnV3ReaderNavigation(reader);
    await vi.advanceTimersByTimeAsync(11_000);
    // A new semantic jump preserves A but disarms the old frozen budget.
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const history = reader._v3ReturnHistory, top = ui.currentV3SemanticReturn(reader);
    const timer = reader._v3ReturnTimer, deadline = reader._v3ReturnDeadline;
    expect(history).toEqual([top]); expect(top.locator.payload.quote.suffix).toContain("First origin.");
    expect(timer).toBeNull(); expect(deadline).toBe(0);
    expiredCallback(); release(); expect(await pending).toMatchObject({ ok: false, reason: "stale" });
    expect(reader._v3ReturnHistory).toBe(history); expect(history).toEqual([top]);
    expect(reader._v3ReturnTimer).toBe(timer); expect(reader._v3ReturnDeadline).toBe(deadline);
    expect(reader.pager.spread).toBe(1);
    await f.session.dispose(context(f.bookId));
  });

  it.each(["failed", "partial", "source-changed"])("G4 window right %s preserves R phase and frozen budget until exact success", async (failure) => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third departure.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0];
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    const right = reader._v3ReturnForward;
    ui.navigateV3ReaderHost(reader, "next"); await vi.advanceTimersByTimeAsync(4_000);
    const capture = vi.spyOn(f.session, "captureLocator");
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    const resolve = vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(async (_locator, ctx) => {
      await gate; return errorResult(ctx.operationId, createDomainError(failure as any, { message: "controlled right failure" }));
    });
    const saves = ui.stateSaves.mock.calls.length;
    const pending = ui.returnV3ReaderNavigation(reader);
    await vi.advanceTimersByTimeAsync(25_000); release();
    expect(await pending).toMatchObject({ ok: false, reason: failure });
    expect(capture).not.toHaveBeenCalled(); expect(reader.pager.spread).toBe(1);
    expect(reader._v3ReturnHistory).toEqual([first]); expect(reader._v3ReturnForward).toBe(right);
    expect(reader._v3ReturnPhase).toBe("forward"); expect(reader._v3ReturnDeadline).toBe(Date.now() + 6_000);
    expect(ui.stateSaves).toHaveBeenCalledTimes(saves);
    resolve.mockRestore();
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader.pager.spread).toBe(2); expect(reader._v3ReturnPhase).toBe("back");
    expect(reader._v3ReturnHistory).toEqual([first]); expect(reader._v3ReturnDeadline).toBe(0);
    expect(reader._v3ReturnTimer).toBeNull(); expect(ui.stateSaves).toHaveBeenCalledTimes(saves + 1);
    await f.session.dispose(context(f.bookId));
  });

  it.each(["runtime", "locator"])("G4 window pauses %s requests without recharging failures or stale cleanup", async (kind) => {
    const { f, ui, reader, flow } = await builtReader('<p id="origin">First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0];
    ui.navigateV3ReaderHost(reader, "next"); await vi.advanceTimersByTimeAsync(4_000);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    const failing = async (_target: any, ctx: any) => {
      await gate; return errorResult<never>(ctx.operationId, createDomainError("failed", { message: "controlled explicit failure" }));
    };
    const stub = kind === "runtime" ? vi.spyOn(reader._v3Publication, "resolveNavigationTarget").mockImplementationOnce(failing)
      : vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(failing);
    const token = flow.querySelector("p[data-obe-id]")!.getAttribute("data-obe-id")!;
    const pending = kind === "runtime" ? ui.navigateV3RuntimeTarget(reader, token)
      : ui.navigateV3ReaderLocator(reader, first.locator, { reason: "highlight" });
    expect(reader._v3ReturnTimer).toBeNull(); expect(reader._v3ReturnDeadline).toBe(0);
    await vi.advanceTimersByTimeAsync(25_000); release(); await pending;
    expect(reader._v3ReturnDeadline).toBe(Date.now() + 6_000); expect(reader._v3ReturnHistory).toEqual([first]);
    stub.mockRestore();
    await vi.advanceTimersByTimeAsync(5_999); expect(ui.currentV3SemanticReturn(reader)).toBe(first);
    await vi.advanceTimersByTimeAsync(1); expect(reader.contentEl.querySelector("[data-obe-v3-return]")).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it.each([false, true])("G4 window reuses the accepted backlink balance through locator completion (success=%s)", async (success) => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0];
    ui.navigateV3ReaderHost(reader, "next"); await vi.advanceTimersByTimeAsync(4_000);
    const binding = ui.prepareV3BacklinkNavigation(reader, { bookId: f.bookId, id: 1 });
    const pause = reader._v3ReturnPause;
    expect(pause.remaining).toBe(6_000); expect(reader._v3ReturnTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(25_000);
    if (!success) vi.spyOn(f.session, "resolveLocator").mockImplementationOnce(async (_locator, ctx) =>
      errorResult(ctx.operationId, createDomainError("failed", { message: "controlled final backlink failure" })));
    const saves = ui.stateSaves.mock.calls.length;
    const result = await ui.navigateV3ReaderLocator(reader, first.locator, { reason: "backlink", navigationBinding: binding });
    expect(result.ok).toBe(success); expect(reader._v3ReturnPause).toBeNull();
    expect(reader._v3ReturnHistory).toEqual([first]); expect(reader._v3ReturnPhase).toBe("back");
    expect(reader._v3ReturnDeadline).toBe(success ? 0 : Date.now() + 6_000);
    expect(ui.stateSaves).toHaveBeenCalledTimes(saves + Number(success));
    expect(reader.pager.spread).toBe(success ? 0 : 2);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window left capture is fenced before resolver when a newer page or close request wins", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0], original = f.session.captureLocator.bind(f.session);
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => { const result = await original(...args); await gate; return result; });
    const resolve = vi.spyOn(f.session, "resolveLocator");
    const pending = ui.returnV3ReaderNavigation(reader);
    ui.navigateV3ReaderHost(reader, "next");
    const deadline = reader._v3ReturnDeadline, timer = reader._v3ReturnTimer;
    release(); expect(await pending).toMatchObject({ ok: false, reason: "stale" });
    expect(resolve).not.toHaveBeenCalled(); expect(reader.pager.spread).toBe(2);
    expect(reader._v3ReturnHistory).toEqual([first]); expect(reader._v3ReturnTimer).toBe(timer);
    expect(reader._v3ReturnDeadline).toBe(deadline); expect(reader._v3ReturnForward).toBeNull();
    reader._readerUiCloseRequest = {};
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: false, reason: "blocked" });
    expect(resolve).not.toHaveBeenCalled();
    reader._readerUiCloseRequest = null;
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window optional ordinary origin failure navigates without inventing A and keeps an existing first A", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    const capture = f.session.captureLocator.bind(f.session);
    const failOrigin = async (_selection: any, ctx: any) => errorResult<never>(ctx.operationId,
      createDomainError("failed", { message: "controlled optional ordinary origin failure" }));
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementationOnce(failOrigin);
    expect(ui.jumpV3OriginalReaderBlock(reader, 2, false)).toBe(true); await settleReaderUi();
    expect(reader.pager.spread).toBe(2); expect(ui.currentV3SemanticReturn(reader)).toBeNull();
    reader.pager.jumpTo(0); captures.mockImplementation(capture);
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0];
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    expect(reader._v3ReturnPhase).toBe("forward");
    captures.mockImplementationOnce(failOrigin);
    ui.jumpV3OriginalReaderBlock(reader, 2, false); await settleReaderUi();
    expect(reader.pager.spread).toBe(2); expect(reader._v3ReturnHistory).toEqual([first]);
    expect(reader._v3ReturnPhase).toBe("back"); expect(reader._v3ReturnForward).toBeNull();
    expect(reader._v3ReturnDeadline).toBe(0); expect(reader._v3ReturnTimer).toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window every successful explicit jump or directional return disarms until the next user page", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    const first = reader._v3ReturnHistory[0];
    for (const action of [() => ui.returnV3ReaderNavigation(reader), () => ui.returnV3ReaderNavigation(reader),
      async () => { ui.jumpV3ReaderPage(reader, 2); await settleReaderUi(); return { ok: true }; }]) {
      ui.navigateV3ReaderHost(reader, "next");
      expect(reader._v3ReturnDeadline).toBe(Date.now() + 10_000);
      expect(await action()).toMatchObject({ ok: true });
      expect(reader._v3ReturnDeadline).toBe(0); expect(reader._v3ReturnTimer).toBeNull();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reader._v3ReturnHistory).toEqual([first]); expect(ui.currentV3SemanticReturn(reader)).not.toBeNull();
    }
    await f.session.dispose(context(f.bookId));
  });

  it("G4 window no-op right return preserves its phase and remaining budget without a save", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p>');
    installSemanticNavigationGeometry(reader); vi.useFakeTimers();
    ui.jumpV3OriginalReaderBlock(reader, 1, false); await settleReaderUi();
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: true });
    const right = reader._v3ReturnForward;
    ui.navigateV3ReaderHost(reader, "next"); await vi.advanceTimersByTimeAsync(2_000);
    const saves = ui.stateSaves.mock.calls.length, deadline = reader._v3ReturnDeadline;
    expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: false, reason: "no-op" });
    expect(reader._v3ReturnPhase).toBe("forward"); expect(reader._v3ReturnForward).toBe(right);
    expect(reader._v3ReturnDeadline).toBe(deadline); expect(ui.stateSaves).toHaveBeenCalledTimes(saves);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 history derives reflow page labels from fresh DOM with an honest original-page fallback", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader);
    ui.jumpV3OriginalReaderBlock(reader, 2, false);
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
    const top = ui.currentV3SemanticReturn(reader), history = reader._v3ReturnHistory;
    const timer = reader._v3ReturnTimer, deadline = reader._v3ReturnDeadline;
    const saves = ui.stateSaves.mock.calls.length;
    const resolve = vi.spyOn(f.session, "resolveLocator"), record = vi.spyOn(f.session, "recordNavigation");
    await ui.buildV3ReaderPages(reader, reader._v3Token, reader._v3Sections);
    const first = reader.pager.flow.querySelector("p");
    const left = reader.pager.sw * 2;
    Object.defineProperty(first, "getBoundingClientRect", { configurable: true, value: () => ({
      left, right: left + 100, top: 0, bottom: 20, width: 100, height: 20, x: left, y: 0,
    }) });
    ui.renderV3SemanticReturn(reader);
    let button = reader.contentEl.querySelector("[data-obe-v3-return]");
    expect(button.textContent).toBe("3"); expect(button.getAttribute("aria-label")).toBe("Back to page 3");
    Object.defineProperty(reader.areaEl, "clientWidth", { configurable: true, get: () => 0 });
    ui.renderV3SemanticReturn(reader);
    button = reader.contentEl.querySelector("[data-obe-v3-return]");
    expect(button.textContent).toBe("Original 1"); expect(button.title).toBe("Back to original page 1");
    history[history.length - 1] = Object.freeze({ ...top, originalPage: null });
    ui.renderV3SemanticReturn(reader);
    button = reader.contentEl.querySelector("[data-obe-v3-return]");
    expect(button.textContent).toBe("Back"); expect(button.title).toBe("Back to previous location");
    expect(resolve).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled();
    expect(ui.stateSaves).toHaveBeenCalledTimes(saves);
    expect(reader._v3ReturnHistory).toBe(history);
    expect(reader._v3ReturnTimer).toBe(timer); expect(reader._v3ReturnDeadline).toBe(deadline);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 history records a confirmed chapter crossing even when both chapter targets share a spread", async () => {
    const { f, ui, reader } = await builtReader(['<p>First chapter origin.</p>', '<p id="target">Second chapter.</p>']);
    installSemanticNavigationGeometry(reader);
    const target = reader.pager.flow.querySelector('section[data-section-index="1"] [data-obe-id]');
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, right: 100,
      top: 0, bottom: 20, width: 100, height: 20, x: 0, y: 0 }) });
    expect(await ui.navigateV3RuntimeTarget(reader, target.getAttribute("data-obe-id"))).toBe(true);
    expect(reader.pager.spread).toBe(0); expect(reader._v3ReturnHistory).toHaveLength(1);
    expect(ui.currentV3SemanticReturn(reader).locator.payload.href).toBe("OPS/chapter.xhtml");
    await f.session.dispose(context(f.bookId));
  });

  it("G4 history search records the actual target chapter when two chapters share a spread", async () => {
    const { f, ui, reader } = await builtReader(['<p>First chapter origin.</p>', '<p>Second chapter search match.</p>']);
    installSemanticNavigationGeometry(reader);
    const target = reader.pager.blockEl(1);
    expect(target.closest("section").getAttribute("data-section-index")).toBe("1");
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, right: 100,
      top: 0, bottom: 20, width: 100, height: 20, x: 0, y: 0 }) });
    expect(ui.jumpV3OriginalReaderBlock(reader, 1, false)).toBe(true);
    expect(reader.pager.spread).toBe(0);
    await vi.waitFor(() => expect(reader._v3ReturnHistory).toHaveLength(1));
    expect(ui.currentV3SemanticReturn(reader).locator.payload.href).toBe("OPS/chapter.xhtml");
    expect(ui.stateSaves).toHaveBeenCalledExactlyOnceWith(reader, "search", expect.any(Number), true);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 navigation keeps search synchronous and binds delayed frozen origins to their accepted target", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second origin.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader);
    const capture = f.session.captureLocator.bind(f.session);
    const releases: Array<() => void> = [];
    const snapshots: any[] = [];
    vi.spyOn(f.session, "captureLocator").mockImplementation(async (selection, ctx) => {
      if (ctx.operationId.startsWith("v3-navigation-origin")) {
        snapshots.push(selection);
        await new Promise<void>((resolve) => releases.push(resolve));
      }
      return capture(selection, ctx);
    });
    expect(ui.jumpV3OriginalReaderBlock(reader, 1, false)).toBe(true);
    expect(reader.pager.spread).toBe(1);
    expect(ui.stateSaves).toHaveBeenCalledExactlyOnceWith(reader, "search", expect.any(Number), true);
    expect(Object.isFrozen(snapshots[0])).toBe(true);
    expect(Object.isFrozen(snapshots[0].payload.range)).toBe(true);
    expect(Object.isFrozen(snapshots[0].payload.quote)).toBe(true);
    expect(snapshots[0].payload.quote.suffix).toContain("First origin.");
    expect(ui.jumpV3OriginalReaderBlock(reader, 2, false)).toBe(true);
    const latestIntent = reader._v3IntentToken;
    releases[1]!();
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)?.locator.payload.quote.prefix).toContain("First origin."));
    const latestSlot = ui.currentV3SemanticReturn(reader);
    expect(latestSlot.locator.payload.quote.suffix).toContain("Second origin.");
    releases[0]!(); await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reader._v3IntentToken).toBe(latestIntent);
    expect(ui.currentV3SemanticReturn(reader)).toBe(latestSlot);
    expect(reader.pager.spread).toBe(2);
    expect(reader.contentEl.querySelectorAll("[data-obe-v3-return]")).toHaveLength(1);
    await f.session.dispose(context(f.bookId));
  });

  it("G4 navigation shares the footnote/TOC/search window, returns after reflow, and rejects detached controls", async () => {
    const { f, ui, reader, flow } = await builtReader('<p>First origin.</p><p id="tail">Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader);
    const token = flow.querySelector<HTMLElement>("#unused,[data-obe-id]")!.getAttribute("data-obe-id")!;
    expect(await ui.navigateV3RuntimeTarget(reader, token)).toBe(true);
    // Same-page, same-chapter targeting is successful but must not manufacture history.
    expect(ui.currentV3SemanticReturn(reader)).toBeNull();
    ui.jumpV3OriginalReaderBlock(reader, 2, false);
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)?.requestToken).toBe(reader._v3IntentToken));
    const slot = ui.currentV3SemanticReturn(reader);
    expect(Object.isFrozen(slot)).toBe(true);
    expect(Object.isFrozen(slot.locator.payload)).toBe(true);
    const record = vi.spyOn(f.session, "recordNavigation");
    const saves = ui.stateSaves.mock.calls.length;
    expect(await ui.buildV3ReaderPages(reader, reader._v3Token, reader._v3Sections)).not.toBeNull();
    expect(ui.currentV3SemanticReturn(reader)).toBe(slot);
    expect(reader.contentEl.querySelectorAll(".obe-note-back[data-obe-v3-return]")).toHaveLength(1);
    expect(record).not.toHaveBeenCalled(); expect(ui.stateSaves).toHaveBeenCalledTimes(saves);
    installSemanticNavigationGeometry(reader);
    reader.pager.jumpTo(2);
    const resolve = vi.spyOn(f.session, "resolveLocator");
    const originCapture = vi.spyOn(f.session, "captureLocator");
    const pill = reader.contentEl.querySelector("[data-obe-v3-return]") as HTMLElement;
    const bubbled = vi.fn(); reader.areaEl.addEventListener("click", bubbled);
    pill.click();
    await vi.waitFor(() => expect(reader._v3ReturnPhase).toBe("forward"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(slot.locator, expect.anything(), expect.objectContaining({ origin: "explicit" }));
    expect(originCapture).toHaveBeenCalledOnce();
    expect(reader.pager.spread).toBe(0);
    expect(ui.stateSaves).toHaveBeenLastCalledWith(reader, "return", expect.any(Number), true);
    expect(bubbled).not.toHaveBeenCalled();
    pill.click(); expect(resolve).toHaveBeenCalledOnce();
    expect(reader.contentEl.querySelector("[data-obe-v3-return-direction=forward]")).not.toBeNull();
    await f.session.dispose(context(f.bookId));
  });

  it.each(["reflowV3OriginalReader", "repaginateV3ReaderHost"])(
    "G4 return waits for %s to replace detached flow before committing R or saving", async (reflowName) => {
      const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second text.</p><p>Third target.</p>');
      installSemanticNavigationGeometry(reader);
      const build = reader.pager.build.bind(reader.pager);
      vi.spyOn(reader.pager, "build").mockImplementation(async (...args: any[]) => {
        const layout = await build(...args);
        // A native replacement flow already has geometry when build resolves;
        // install the port before either reflow or Return consumes that result.
        installSemanticNavigationGeometry(reader);
        return layout;
      });
      ui.jumpV3OriginalReaderBlock(reader, 2, false);
      await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
      const slot = ui.currentV3SemanticReturn(reader);
      const oldFlow = reader.pager.flow;
      const savedSelections: any[] = [];
      const saves = vi.fn((r: any, reason: string) => {
        savedSelections.push({ reason, selection: ui.v3CurrentResumeSelection(r), flow: r.pager.flow,
          attached: r.areaEl.contains(r.pager.flow) });
      });
      const names = ["returnV3ReaderNavigation", "showV3NavigationChrome", "navigateV3ReaderLocator", "applyV3LocatorResolution",
        "v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", "buildV3ReaderPages", "reflowV3OriginalReader", "repaginateV3ReaderHost"];
      const deps = { ...ui, reflowDestination, window, console, buildSectionTextMap, EPUB_TEXT_NORMALIZATION, visibleReaderTextPoint: readerUi.visibleReaderTextPoint,
        rangeForEpubTextLocation: (...args: Parameters<typeof rangeForEpubTextLocation>) => {
          const range = rangeForEpubTextLocation(...args);
          if (!range) return range;
          const element = range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement!;
          const rect = element.getBoundingClientRect();
          return Object.assign(range, { getClientRects: () => [rect], getBoundingClientRect: () => rect });
        },
        updateV3ReaderPageUI: vi.fn(), buildV3ReaderTocPanel: vi.fn(), clearFoundIn: vi.fn(), markFoundIn: vi.fn(),
        scheduleV3ReadingPositionSave: saves,
      };
      const navigation = Function(...Object.keys(deps), `${names.map(functionSource).join("\n")} return {${names.join(",")}};`)(...Object.values(deps));
      const resolve = f.session.resolveLocator.bind(f.session);
      let release!: () => void;
      const gate = new Promise<void>((done) => { release = done; });
      vi.spyOn(f.session, "resolveLocator").mockImplementation(async (...args) => {
        const result = await resolve(...args); await gate; return result;
      });
      const frames: FrameRequestCallback[] = [];
      vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => { frames.push(callback); return frames.length; });
      const settle = async () => { for (let count = 0; count < 30; count += 1) await Promise.resolve(); };
      let returned = false;
      const returning = navigation.returnV3ReaderNavigation(reader).then((result: any) => { returned = true; return result; });
      const returnIntent = reader._v3IntentToken;
      let reflowed = false;
      const reflow = navigation[reflowName](reader).then(() => { reflowed = true; });
      await settle();
      expect(reader._v3IntentToken).toBe(returnIntent);
      expect(reader._v3LayoutInProgress).toBe(true);
      expect(reader.pager.flow).toBe(oldFlow);
      expect(reader.areaEl.contains(oldFlow)).toBe(false);
      const pendingButton = reader.contentEl.querySelector(".obe-bot > [data-obe-v3-return]") as HTMLButtonElement;
      expect(pendingButton).not.toBeNull(); expect(pendingButton.disabled).toBe(true);
      expect(reader.areaEl.querySelector("[data-obe-v3-return]")).toBeNull();
      release(); await settle();
      expect(returned).toBe(false);
      expect(ui.currentV3SemanticReturn(reader)).toBe(slot);
      expect(saves).not.toHaveBeenCalled();
      for (let attempt = 0; attempt < 50 && (!reflowed || !returned); attempt += 1) {
        const frame = frames.shift(); if (frame) frame(0);
        await settle();
        if (reader.pager.flow !== oldFlow) installSemanticNavigationGeometry(reader);
      }
      expect(await returning).toMatchObject({ ok: true }); await reflow;
      expect(reader.pager.flow).not.toBe(oldFlow);
      expect(reader.areaEl.contains(reader.pager.flow)).toBe(true);
      expect(reader.pager.spread).toBe(0);
      expect(reader._v3ReturnHistory).toEqual([slot]);
      expect(reader._v3ReturnPhase).toBe("forward");
      expect(savedSelections).toEqual([expect.objectContaining({ reason: "return", attached: true, flow: reader.pager.flow,
        selection: expect.objectContaining({ payload: expect.objectContaining({ quote: expect.objectContaining({ suffix: expect.stringContaining("First origin.") }) }) }) })]);
      await f.session.dispose(context(f.bookId));
    },
  );

  it.each(["approximate", "ambiguous", "missing", "source-changed", "source-missing"] as const)(
    "G4 navigation preserves the old return and position on %s and emits one typed Notice", async (status) => {
      const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p>');
      installSemanticNavigationGeometry(reader);
      ui.jumpV3OriginalReaderBlock(reader, 1, false);
      await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
      const slot = ui.currentV3SemanticReturn(reader);
      const saved = ui.stateSaves.mock.calls.length;
      const resolution: any = status === "approximate" ? { status, reason: "quote-moved", payload: { sectionIndex: 0, href: "OPS/chapter.xhtml", start: 0, end: 1 } }
        : status === "ambiguous" ? { status, candidates: [{ start: 0 }, { start: 2 }] } : { status, reason: "fixture" };
      vi.spyOn(f.session, "resolveLocator").mockResolvedValue({ ok: true, operationId: "typed-fixture", value: resolution });
      const notices = ui.notices.length;
      expect(await ui.returnV3ReaderNavigation(reader)).toMatchObject({ ok: false, reason: status });
      expect(ui.currentV3SemanticReturn(reader)).toBe(slot);
      expect(reader.pager.spread).toBe(1);
      expect(ui.stateSaves).toHaveBeenCalledTimes(saved);
      expect(ui.notices.slice(notices)).toEqual([{ message: ui.v3NavigationFeedbackKey(status), duration: 4000 }]);
      expect(reader.contentEl.querySelectorAll("[data-obe-v3-return]")).toHaveLength(1);
      await f.session.dispose(context(f.bookId));
    },
  );

  it("G4 navigation does not promote a late locator capture into a newer Session request", async () => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p><p>Third target.</p>');
    installSemanticNavigationGeometry(reader);
    const origin = await ui.captureV3SemanticOrigin(reader);
    const locator = origin.locator;
    const capture = f.session.captureLocator.bind(f.session);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (selection, ctx) => { await gate; return capture(selection, ctx); });
    const resolve = vi.spyOn(f.session, "resolveLocator");
    const pending = ui.navigateV3ReaderLocator(reader, locator, { reason: "highlight" });
    expect(resolve).toHaveBeenCalledOnce();
    ui.jumpV3OriginalReaderBlock(reader, 2, false);
    const token = reader._v3IntentToken;
    const record = vi.spyOn(f.session, "recordNavigation"); record.mockClear();
    release(); expect(await pending).toMatchObject({ ok: false, reason: "stale" });
    expect(record).not.toHaveBeenCalled(); expect(reader._v3IntentToken).toBe(token);
    expect(reader.pager.spread).toBe(2);
    await f.session.dispose(context(f.bookId));
  });

  it.each(["host", "session", "generation", "book", "close"])("G4 navigation clears return ownership on %s replacement", async (kind) => {
    const { f, ui, reader } = await builtReader('<p>First origin.</p><p>Second target.</p>');
    installSemanticNavigationGeometry(reader);
    ui.jumpV3OriginalReaderBlock(reader, 1, false);
    await vi.waitFor(() => expect(ui.currentV3SemanticReturn(reader)).not.toBeNull());
    if (kind === "host") ui.nextV3ReaderToken(reader);
    if (kind === "session") reader._v3Session = {};
    if (kind === "generation") f.session.cancel();
    if (kind === "book") reader._v3BookId = "another-book";
    if (kind === "close") await ui.closeV3ReaderHost(reader);
    expect(ui.currentV3SemanticReturn(reader)).toBeNull();
    expect(reader._v3ReturnHistory).toEqual([]);
    expect(reader._v3ReturnTimer).toBeNull();
    expect(reader.contentEl.querySelector("[data-obe-v3-return]")).toBeNull();
    if (kind !== "close") await f.session.dispose(context(f.bookId));
  });

  it("does not treat a DOM token as live membership or let a late runtime target override newer navigation", async () => {
    const { f, ui, reader, flow } = await builtReader('<p>Alpha <strong>Beta</strong></p><p id="tail">Another paragraph.</p>');
    const validToken = flow.querySelector<HTMLElement>("p[data-obe-id]")!.getAttribute("data-obe-id")!;
    const fakeToken = `er-${"f".repeat(32)}-0`;
    const fake = document.createElement("span"); fake.setAttribute("data-obe-id", fakeToken); flow.querySelector("section")!.append(fake);
    const jump = vi.spyOn(reader.pager, "jumpTo");
    expect(await ui.navigateV3RuntimeTarget(reader, fakeToken)).toBe(false);
    expect(jump).not.toHaveBeenCalled();
    const resolve = reader._v3Publication.resolveNavigationTarget.bind(reader._v3Publication);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    vi.spyOn(reader._v3Publication, "resolveNavigationTarget").mockImplementation(async (...args: unknown[]) => { await gate; return resolve(...args); });
    const pending = ui.navigateV3RuntimeTarget(reader, validToken);
    ui.makeV3IntentToken(reader);
    release(); expect(await pending).toBe(false);
    expect(jump).not.toHaveBeenCalled(); expect(ui.stateSaves).not.toHaveBeenCalled();
    await f.session.dispose(context(f.bookId));
  });

  it("keeps failed original Note paint incomplete until the original Retry action confirms the same annotation and opens its editor", async () => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    const root = document.createElement("div"); document.body.append(root); root.append(reader.contentEl); reader.contentEl.append(reader.hlPopup, reader.hlPan);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    const capture = f.session.captureLocator.bind(f.session);
    let failPaint = true;
    vi.spyOn(f.session, "captureLocator").mockImplementation((snapshot, ctx) => {
      if (ctx.operationId.startsWith("v3-highlight-paint-") && failPaint) {
        return Promise.resolve(errorResult(ctx.operationId, createDomainError("failed", { message: "single injected paint failure" })));
      }
      return capture(snapshot, ctx);
    });
    (reader.hlPopup.querySelector(".obe-hl-note") as HTMLElement).click();
    await vi.waitFor(() => expect(reader._v3StatusKey).toContain("Highlight is incomplete"));
    expect(ui.NoteSheet.last).toBeUndefined();
    const entry = reader._v3Projection.entries[0];
    expect(reader._v3HighlightRetries.get(entry.annotationId).addNote).toBe(true);
    reader.panelOpen = "highlights"; reader.buildHlPanel();
    const retryButtons = Array.from((reader.hlPan as HTMLElement).querySelectorAll("button")) as HTMLButtonElement[];
    const retryButton = retryButtons.find((button) => button.textContent === "Retry highlight");
    expect(retryButton).toBeDefined(); failPaint = false; retryButton!.click();
    await vi.waitFor(() => expect(ui.NoteSheet.last).toBeDefined());
    const book = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(book).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({ annotationId: entry.annotationId })] } });
    expect(book.ok && book.value.annotations).toHaveLength(1);
    expect(flow.querySelector(`[data-hl-id="${entry.annotationId}"]`)).not.toBeNull();
    ui.NoteSheet.last.close(); await f.session.dispose(context(f.bookId)); root.remove();
  });

  it.each([false, true])("hands off the original mobile removal controller to Confirm without invalidating the captured target (combined=%s)", async (combined) => {
    const { f, ui, reader, flow } = await builtReader(undefined, false, true);
    const root = document.createElement("div"); document.body.append(root); root.append(reader.areaEl, reader.hlPopup, reader.hlPan);
    reader.containerEl = root;
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId,
      annotationId: entry.annotationId, expectedEntryHash: entry.entryHash, userMarkdown: "mobile note" }), context(f.bookId))).toMatchObject({ ok: true });
    await ui.refreshV3BookProjection(reader);
    flow.querySelector<HTMLElement>(`[data-hl-id="${entry.annotationId}"]`)!.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    (reader.hlPopup.querySelector('[aria-label="Remove"]') as HTMLButtonElement).click();
    (reader.hlPopup.querySelector(`[aria-label="${combined ? "Remove highlight and note" : "Remove note"}"]`) as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      const book = await f.session.queryBook(context(f.bookId));
      expect(book.ok).toBe(true);
      if (book.ok) {
        if (combined) expect(book.value.entries).toHaveLength(0);
        else expect(book.value.entries[0].noteMarkdown).toBeNull();
      }
    });
    expect(reader._selectionMenu).toBeNull();
    expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(false);
    await f.session.dispose(context(f.bookId)); root.remove();
  });

  it("uses the committed reused annotation ID for an original Note action without duplicating or recoloring the existing highlight", async () => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    const root = document.createElement("div"); document.body.append(root); root.append(reader.contentEl); reader.contentEl.append(reader.hlPopup, reader.hlPan);
    let range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader, false, undefined, "green")).toBe(true);
    const original = reader._v3Projection.entries[0];
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId,
      annotationId: original.annotationId, expectedEntryHash: original.entryHash, userMarkdown: "existing note" }), context(f.bookId))).toMatchObject({ ok: true });
    await ui.refreshV3BookProjection(reader);
    ui.unwrapV3HighlightMarks(flow);
    range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    const pending = reader._pendingSel;
    (reader.hlPopup.querySelector(".obe-hl-note") as HTMLElement).click();
    await vi.waitFor(() => expect(ui.NoteSheet.last).toBeDefined());
    expect(ui.NoteSheet.last.contentEl.querySelector("textarea").value).toBe("existing note");
    expect(reader._v3Projection.entries).toHaveLength(1);
    expect(pending.annotationId).toBe(original.annotationId);
    expect(reader._v3Projection.entries[0].color).toBe("green");
    expect(flow.querySelector(`[data-hl-id="${original.annotationId}"]`)).not.toBeNull();
    ui.NoteSheet.last.close(); await f.session.dispose(context(f.bookId)); root.remove();
  });

  it.each([false, true])("keeps a failed reading-state draft reachable in the original panel and resumes navigation saves after Retry (mobile=%s)", async (mobile) => {
    const actionErrors = vi.spyOn(console, "error");
    const { f, ui, reader } = await builtReader('<p>First spread.</p><p>Second spread.</p><p>Third spread.</p><p>Fourth spread.</p>', false, mobile);
    if (mobile) {
      delete reader.buildHlPanel;
      reader._buildHlPanel = ui.OriginalMobilePanel.prototype._buildHlPanel;
    }
    installSemanticNavigationGeometry(reader);
    reader.panelOpen = "highlights";
    const root = document.createElement("div"); document.body.append(root); root.append(reader.areaEl, reader.hlPan);
    const schedule = Function("saveV3ReadingPosition", "setV3ReaderStatus", "console", "v3HostIsCurrent",
      "v3NavigationRecordIsCurrent", "makeV3IntentToken", "v3CurrentStateCopyProtection", "refreshV3ReadingStateCopies",
      `${functionSource("scheduleV3ReadingPositionSave")}; return scheduleV3ReadingPositionSave;`)(ui.saveV3ReadingPosition, ui.setV3ReaderStatus, console, ui.v3HostIsCurrent,
      ui.v3NavigationRecordIsCurrent, ui.makeV3IntentToken, ui.v3CurrentStateCopyProtection, ui.refreshV3ReadingStateCopies);
    const navigate = Function("v3NavigationRecord", "v3NavigationRecordIsCurrent", "suppressV3ProgrammaticScroll", "updateV3ReaderPageUI", "scheduleV3ReadingPositionSave",
      "scheduleV3SemanticReturnExpiry", "renderV3SemanticReturn",
      `${functionSource("navigateV3ReaderHost")}; return navigateV3ReaderHost;`)(ui.v3NavigationRecord, ui.v3NavigationRecordIsCurrent, ui.suppressV3ProgrammaticScroll, vi.fn(), schedule,
      ui.scheduleV3SemanticReturnExpiry, ui.renderV3SemanticReturn);
    const OriginalNav = Function("isV3ReaderMode", "navigateV3ReaderHost",
      `return class { ${methodSource(mobile ? "ReaderModal" : "ReaderView", mobile ? "_nav" : "nav")} };`)(ui.isV3ReaderMode, navigate);
    const nav = mobile ? OriginalNav.prototype._nav : OriginalNav.prototype.nav;
    const draftProgress = () => (f.session.readingStateDraft!.patch.payload.resume as { progress?: number }).progress;
    f.vault.hook = (call, phase) => phase === "before" && call.method === "state-activate"
      && call.path.endsWith(`/states/${f.bookId}.json`)
      ? createDomainError("failed", { message: "injected original-panel navigation flush failure" }) : undefined;
    nav.call(reader, "next"); await reader._v3PendingPositionSaves;
    expect(reader.pager.total).toBe(5); expect(reader.pager.spread).toBe(1);
    expect(reader._v3PositionAttempt.progress).toBe(0.25);
    const failedPositionCompletions = [...reader._v3BufferedPositionCommits];
    expect(failedPositionCompletions).toHaveLength(1);
    expect(await f.session.flushPendingWrites(context(f.bookId))).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(await Promise.all(failedPositionCompletions)).toEqual([false]);
    expect(f.session.readingStateDraft).toBeDefined();
    expect(draftProgress()).toBe(0.25);
    expect(reader.plugin._v3RetainedDrafts.has(`reading-state:${f.bookId}`)).toBe(true);
    const retry = Array.from((reader.hlPan as HTMLElement).querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Retry save");
    expect(retry).toBeDefined();
    expect(reader.hlPan.textContent).toContain("Copy draft");
    expect(reader.hlPan.textContent).toContain("No highlights yet.");

    // B is captured after A fails; retry must write A's frozen progress with A's locator.
    nav.call(reader, "next"); await reader._v3PendingPositionSaves;
    expect(reader.pager.spread).toBe(2); expect(reader._v3PositionAttempt.progress).toBe(0.5);
    expect(draftProgress()).toBe(0.25);
    f.vault.hook = undefined; retry!.click();
    await vi.waitFor(() => expect(f.session.readingStateDraft).toBeUndefined());
    await vi.waitFor(() => expect(reader.plugin._v3RetainedDrafts.has(`reading-state:${f.bookId}`)).toBe(false));
    expect(await f.session.queryReadingState(context(f.bookId))).toMatchObject({ ok: true,
      value: { revision: 1, resume: { progress: 0.25 } } });
    nav.call(reader, "next"); await reader._v3PendingPositionSaves;
    const savedPositionCompletions = [...reader._v3BufferedPositionCommits];
    expect(savedPositionCompletions).toHaveLength(1); expect(reader._v3PositionAttempt.progress).toBe(0.75);
    expect(await f.session.flushPendingWrites(context(f.bookId))).toMatchObject({ ok: true });
    expect(await Promise.all(savedPositionCompletions)).toEqual([true]);
    expect(await f.session.queryReadingState(context(f.bookId))).toMatchObject({ ok: true,
      value: { revision: 2, resume: { progress: 0.75 } } });
    expect(actionErrors.mock.calls.filter((args) => args.some((value) => value?.name === "ReferenceError"))).toEqual([]);
    await f.session.dispose(context(f.bookId)); root.remove();
  });

  it("omits persisted progress when an accepted one-spread pager has no reliable fraction", async () => {
    const { f, ui, reader } = await builtReader();
    const root = document.createElement("div"); document.body.append(root); root.append(reader.contentEl);
    const session = reader._v3Session;
    reader.pager.spread = 0; reader.pager.total = 1;
    const record = ui.v3NavigationRecord(reader, "page");
    expect(record).not.toBeNull();
    const attempt: { record: any; saved: boolean; outcome: string; progress?: number } = { record, saved: false, outcome: "pending" };
    reader._v3PositionAttempt = attempt;
    try {
      expect(await ui.saveV3ReadingPosition(reader, record, Promise.resolve())).toBe("buffered");
      expect(attempt.progress).toBeUndefined();
      const draft = session.readingStateDraft!;
      expect(Object.hasOwn(draft.patch.payload.resume as object, "progress")).toBe(false);
      const commits = [...reader._v3BufferedPositionCommits]; expect(commits).toHaveLength(1);
      expect(await session.flushPendingWrites(context(f.bookId))).toMatchObject({ ok: true });
      expect(await Promise.all(commits)).toEqual([true]);
      const stored = await session.queryReadingState(context(f.bookId));
      if (!stored.ok) throw new Error("One-spread position was not persisted");
      expect(stored.value.resume).toMatchObject({ locator: { kind: "epub-text" } });
      expect(Object.hasOwn(stored.value.resume as object, "progress")).toBe(false);
    } finally {
      await session.dispose(context(f.bookId)); root.remove();
    }
  });

  it.each(["textless-target", "invalid-geometry"])("keeps the safe scroll locator without inventing progress for %s", async (mode) => {
    const { f, ui, reader } = await builtReader("<p>Visible origin text.</p>");
    const pager = reader.pager;
    domDescriptors.set("scrollTo", Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(3500);
    await pager.build(reader.areaEl, reader._v3Sections, { ...settings, readMode: "scroll" }, 0);
    const before = ui.v3CurrentResumeSelection(reader)!;
    expect(before).not.toBeNull();
    pager.spread = 1;
    if (mode === "invalid-geometry") scrollHeight.mockReturnValue(0);
    const record = { ...ui.v3NavigationRecord(reader, "page"), scrollToSpread: true };
    const attempt: any = { record, saved: false, outcome: "pending" }; reader._v3PositionAttempt = attempt;
    try {
      expect(await ui.saveV3ReadingPosition(reader, record, Promise.resolve())).toBe("buffered");
      expect(attempt.selection).toEqual(before); expect(attempt.progress).toBeUndefined();
      const resume = f.session.readingStateDraft!.patch.payload.resume as any;
      expect(resume.locator.payload.range).toEqual(before.payload.range);
      expect(Object.hasOwn(resume, "progress")).toBe(false);
      const commits = [...reader._v3BufferedPositionCommits]; expect(commits).toHaveLength(1);
      expect(await f.session.flushPendingWrites(context(f.bookId))).toMatchObject({ ok: true });
      expect(await Promise.all(commits)).toEqual([true]);
      const saved = await f.session.queryReadingState(context(f.bookId));
      if (!saved.ok || !saved.value.resume) throw new Error("Fallback locator was not persisted");
      expect(saved.value.resume.locator.range).toEqual(before.payload.range);
      expect(Object.hasOwn(saved.value.resume, "progress")).toBe(false);
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  it("freezes each scroll intent before an older save drains and retries the newest snapshot without reading the live pager", async () => {
    const { f, ui, reader } = await builtReader("<p>Page zero.</p><p>Page one.</p><p>Page two.</p>");
    const pager = reader.pager;
    domDescriptors.set("scrollTo", Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(3500);
    await pager.build(reader.areaEl, reader._v3Sections, { ...settings, readMode: "scroll" }, 0);
    const clip = pager.clip as HTMLElement;
    Array.from(pager.flow.querySelectorAll("p")).forEach((paragraph: any, index) => {
      Object.defineProperty(paragraph, "getBoundingClientRect", { configurable: true, value: () => {
        const top = index * clip.clientHeight - clip.scrollTop;
        return { left: 0, right: 900, top, bottom: top + 40, width: 900, height: 40, x: 0, y: top, toJSON() {} };
      } });
    });
    let release!: () => void;
    const previous = new Promise<void>(resolve => { release = resolve; });
    const capture = f.session.captureLocator.bind(f.session);
    const captures = vi.spyOn(f.session, "captureLocator");
    let failCapture = true;
    captures.mockImplementation((snapshot, ctx) => failCapture
      ? Promise.resolve(errorResult(ctx.operationId, createDomainError("failed", { message: "injected snapshot capture failure" })))
      : capture(snapshot, ctx));
    const recordA = { ...ui.v3NavigationRecord(reader, "page"), scrollToSpread: true };
    pager.spread = 1;
    const attemptA: any = { record: recordA, saved: false, outcome: "pending" }; reader._v3PositionAttempt = attemptA;
    const a = ui.saveV3ReadingPosition(reader, recordA, previous);
    expect(attemptA.progress).toBe(0.25); expect(attemptA.selection.payload.range.start).toBeGreaterThan(0);
    const recordB = { ...ui.v3NavigationRecord(reader, "page"), scrollToSpread: true };
    pager.spread = 2;
    const attemptB: any = { record: recordB, saved: false, outcome: "pending" }; reader._v3PositionAttempt = attemptB;
    const b = ui.saveV3ReadingPosition(reader, recordB, a);
    expect(attemptB.progress).toBe(0.5);
    expect(attemptB.selection.payload.range.start).toBeGreaterThan(attemptA.selection.payload.range.start);
    expect([attemptB.selection, attemptB.selection.payload, attemptB.selection.payload.range,
      attemptB.selection.payload.quote, attemptB.expectedSource].every(Object.isFrozen)).toBe(true);
    expect(captures).not.toHaveBeenCalled();
    const livePagerReads = vi.fn(() => { throw new Error("Live pager read after snapshot"); });
    reader.pager = new Proxy({}, { get: livePagerReads });
    const source = reader._v3Projection.book.source;
    reader._v3Projection.book.source = { ...source, path: "ob-ebook/library/not-the-frozen-source.epub" };
    try {
      release(); expect(await a).toBe(false); expect(await b).toBe(false);
      expect(captures).toHaveBeenCalledTimes(1);
      expect(captures.mock.calls[0][0]).toBe(attemptB.selection);
      failCapture = false;
      expect(await ui.saveV3ReadingPosition(reader, recordB, Promise.resolve(), attemptB)).toBe(true);
      expect(captures).toHaveBeenCalledTimes(2); expect(captures.mock.calls[1][0]).toBe(attemptB.selection);
      expect(livePagerReads).not.toHaveBeenCalled();
      const stored = await f.session.queryReadingState(context(f.bookId));
      if (!stored.ok || !stored.value.resume) throw new Error("Retried snapshot was not persisted");
      expect(stored.value.revision).toBe(1); expect(stored.value.resume.progress).toBe(0.5);
      expect(stored.value.resume.locator.range).toEqual(attemptB.selection.payload.range);
      expect(stored.value.portableView?.readingMode).toBe("scroll");
    } finally {
      release(); reader.pager = pager; reader._v3Projection.book.source = source;
      await Promise.allSettled([a, b]); await f.session.dispose(context(f.bookId));
    }
  });

  it("freezes the target scroll locator with its fraction before desktop smooth scroll moves the viewport", async () => {
    const { f, ui, reader } = await builtReader("<p>Page zero visible text.</p><p>Page one target text.</p><p>Page two text.</p>");
    const pager = reader.pager;
    const scrollRequests: Array<{ top?: number; behavior?: string }> = [];
    domDescriptors.set("scrollTo", Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value(this: HTMLElement, options: ScrollToOptions) {
      scrollRequests.push({ top: options.top, behavior: options.behavior });
      // Model the desktop CSSOM smooth-scroll port: request acceptance does not synchronously move scrollTop.
    } });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(3500);
    const smoothStyle = document.createElement("style");
    smoothStyle.textContent = ".obe-clip.obe-clip-scroll { scroll-behavior: smooth; }";
    document.head.append(smoothStyle);
    try {
      await pager.build(reader.areaEl, reader._v3Sections, { ...settings, readMode: "scroll" }, 0);
      const clip = pager.clip as HTMLElement;
      const flow = pager.flow as HTMLElement;
      const paragraphs = Array.from(flow.querySelectorAll("p"));
      paragraphs.forEach((paragraph, index) => {
        const bounds = () => {
          const top = index * clip.clientHeight - clip.scrollTop;
          return { left: 0, right: 900, top, bottom: top + 40, width: 900, height: 40, x: 0, y: top, toJSON() {} };
        };
        for (const element of [paragraph, ...Array.from(paragraph.querySelectorAll("*"))]) {
          Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: bounds });
        }
      });
      expect(pager.scrollMode).toBe(true); expect(pager.total).toBe(5); expect(pager.spread).toBe(0);
      expect(window.getComputedStyle(clip).scrollBehavior).toBe("smooth");
      const oldSelection = ui.v3CurrentResumeSelection(reader)!;
      clip.scrollTop = clip.clientHeight;
      const targetSelection = ui.v3CurrentResumeSelection(reader)!;
      clip.scrollTop = 0;
      expect(targetSelection.payload.range).not.toEqual(oldSelection.payload.range);
      expect(`${targetSelection.payload.quote.prefix}${targetSelection.payload.quote.exact}${targetSelection.payload.quote.suffix}`)
        .toContain("Page one target text.");
      scrollRequests.length = 0;

      const scheduleDependencies: any = { ...ui };
      delete scheduleDependencies.scheduleV3ReadingPositionSave;
      const schedule = Function(...Object.keys(scheduleDependencies),
        `${functionSource("scheduleV3ReadingPositionSave")}; return scheduleV3ReadingPositionSave;`)(...Object.values(scheduleDependencies));
      const navigate = Function("v3NavigationRecord", "v3NavigationRecordIsCurrent", "suppressV3ProgrammaticScroll",
        "updateV3ReaderPageUI", "scheduleV3ReadingPositionSave", "scheduleV3SemanticReturnExpiry", "renderV3SemanticReturn",
        `${functionSource("navigateV3ReaderHost")}; return navigateV3ReaderHost;`)(ui.v3NavigationRecord, ui.v3NavigationRecordIsCurrent,
        ui.suppressV3ProgrammaticScroll, vi.fn(), schedule, ui.scheduleV3SemanticReturnExpiry, ui.renderV3SemanticReturn);
      navigate(reader, "next");
      expect(pager.spread).toBe(1); expect(clip.scrollTop).toBe(0);
      expect(scrollRequests).toEqual([{ top: clip.clientHeight, behavior: "auto" }]);
      await reader._v3PendingPositionSaves;
      const attempt = reader._v3PositionAttempt;
      expect(attempt.progress).toBe(0.25);
      expect(attempt.selection.payload.range).toEqual(targetSelection.payload.range);
      const draft = f.session.readingStateDraft!;
      const draftResume = draft.patch.payload.resume as { progress?: number; locator?: any } | null;
      expect(draftResume?.progress).toBe(0.25);
      expect(draftResume?.locator?.payload.range).toEqual(targetSelection.payload.range);
      const commits = [...reader._v3BufferedPositionCommits]; expect(commits).toHaveLength(1);
      expect(await f.session.flushPendingWrites(context(f.bookId))).toMatchObject({ ok: true });
      expect(await Promise.all(commits)).toEqual([true]);
      const stored = await f.session.queryReadingState(context(f.bookId));
      if (!stored.ok) throw new Error("Smooth-scroll target position was not persisted");
      const savedResume = stored.value.resume;
      if (!savedResume) throw new Error("Smooth-scroll reading state omitted resume");
      expect(savedResume.progress).toBe(0.25);
      expect(savedResume.locator.range).toEqual(targetSelection.payload.range);
      // Physical motion completes only after the synchronous accepted-position snapshot was asserted.
      clip.scrollTop = clip.clientHeight;
    } finally {
      if (reader._v3PendingPositionSaves) await reader._v3PendingPositionSaves;
      const commits = [...(reader._v3BufferedPositionCommits || [])];
      if (commits.length) {
        await f.session.flushPendingWrites(context(f.bookId));
        await Promise.all(commits);
      }
      smoothStyle.remove(); await f.session.dispose(context(f.bookId));
    }
  });

  it.each([false, true])("keeps the raw draft of an externally deleted annotation Copy-only in the original panel without resurrecting its unit (mobile=%s)", async (mobile) => {
    const { f, ui, reader, flow } = await builtReader(undefined, true, mobile);
    if (mobile) {
      delete reader.buildHlPanel;
      reader._buildHlPanel = ui.OriginalMobilePanel.prototype._buildHlPanel;
    }
    const root = document.createElement("div"); document.body.append(root); root.append(reader.contentEl); reader.contentEl.append(reader.hlPopup, reader.hlPan);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    expect(ui.openV3NoteEditor(reader, entry, reader._v3Projection)).toBe(true);
    const modal = ui.NoteSheet.last;
    const raw = "  unsent **input**\nsecond line  ";
    modal.contentEl.querySelector("textarea").value = raw;
    modal.contentEl.querySelector("textarea").dispatchEvent(new Event("input", { bubbles: true }));
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "remove-highlight", bookId: f.bookId,
      annotationId: entry.annotationId, expectedEntryHash: entry.entryHash }), context(f.bookId))).toMatchObject({ ok: true });
    await ui.refreshV3BookProjection(reader);
    // Obsidian can tear down a child editor with its host; this is not the editor's explicit Discard action.
    modal.onClose(); modal.contentEl.remove();
    reader.panelOpen = "highlights"; (reader.buildHlPanel || reader._buildHlPanel).call(reader);
    const buttons = Array.from((reader.hlPan as HTMLElement).querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons[0]?.classList.contains("obe-reader-panel-close")).toBe(true);
    expect(buttons.slice(1).map((button) => button.textContent)).toEqual(["Copy draft"]);
    const writeText = vi.fn(async () => undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const apply = vi.spyOn(f.session, "apply");
    try {
      buttons.find((button) => button.textContent === "Copy draft")!.click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(raw));
      expect(reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${entry.annotationId}`).text).toBe(raw);
      expect(apply).not.toHaveBeenCalled();
      expect(await f.app.readerDataService.loadBook(f.bookId, context(f.bookId))).toMatchObject({ ok: true, value: { annotations: [] } });
      expect((await f.session.queryBook(context(f.bookId))).ok).toBe(true);
      expect(reader._v3Projection.entries).toHaveLength(0);
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else Reflect.deleteProperty(navigator, "clipboard");
      await f.session.dispose(context(f.bookId)); root.remove();
    }
  });

  it.each([
    { flag: true, enabled: true, disposed: false, allowed: true },
    { flag: false, enabled: true, disposed: false, allowed: false },
    { flag: true, enabled: false, disposed: false, allowed: false },
    { flag: true, enabled: true, disposed: true, allowed: false },
  ])("guards the shared native Find command against disabled or disposed V3 state ($flag/$enabled/$disposed)", (mode) => {
    installDomHelpers();
    class V3Host {}
    const Toggle = Function("toggleReaderPanel", `${functionSource("requestReaderPanel")}; return class { ${methodSource("ReaderView", "togglePanel")} };`)(toggleReaderPanel);
    const target: any = Object.assign(new Toggle(), { _hideHlPopup: vi.fn(),
      _v3BookId: "book", _v3Sections: [{}], pager: { flow: document.createElement("div") },
      settPan: document.createElement("div"), tocPan: document.createElement("div"), findPan: document.createElement("div"),
      hlPan: document.createElement("div"), overlayEl: document.createElement("div") });
    const lookup = vi.fn(() => target);
    const plugin: any = { _dataDisposed: mode.disposed,
      settings: { v3DataEnabled: mode.flag }, _v3RuntimeState: { enabled: mode.enabled }, app: { workspace: { getActiveViewOfType: lookup } } };
    const isV3 = Function("V3_VIEW_TYPE", `${functionSource("isV3ReaderMode")}; return isV3ReaderMode;`)("v3");
    const ready = Function("isV3ReaderMode", `${functionSource("readerContentReady")}; return readerContentReady;`)(isV3);
    const command = Function("V3ReaderView", "readerContentReady", "isV3ReaderMode", "autoFocus",
      `return function() { return (${commandCallbackSource("search-in-book")}); };`)(V3Host, ready, isV3, vi.fn()).call(plugin);
    expect(command(true)).toBe(mode.allowed);
    expect(target.findPan.classList.contains("obe-panel-open")).toBe(false);
    if (mode.allowed) {
      expect(lookup).toHaveBeenCalledWith(V3Host);
      expect(command(false)).toBe(true);
      expect(target.findPan.classList.contains("obe-panel-open")).toBe(true);
    } else expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["none", "target", "selection", "book"])("keeps a captured native Menu deletion through empty selection cleanup but fences later %s changes", async (later) => {
    const { f, ui, reader, flow } = await builtReader('<p>Alpha <strong>Beta</strong> after.</p><p>Another paragraph.</p><p>New selection.</p>');
    const root = document.createElement("div"); document.body.append(root); root.append(reader.areaEl, reader.hlPopup, reader.hlPan);
    for (const target of [flow.querySelector("strong")!, flow.querySelectorAll("p")[1]!]) {
      const range = document.createRange(); range.selectNodeContents(target); selectRange(range);
      expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    }
    const [first, second] = reader._v3Projection.entries;
    const query = f.session.queryBook.bind(f.session);
    let releaseControls!: () => void; let releaseAction!: () => void;
    const controlsGate = new Promise<void>((done) => { releaseControls = done; });
    const actionGate = new Promise<void>((done) => { releaseAction = done; });
    let controlsHeld = false; let actionHeld = false;
    vi.spyOn(f.session, "queryBook").mockImplementation(async (ctx) => {
      if (!controlsHeld && ctx.operationId.startsWith("v3-highlight-controls-query-")) {
        controlsHeld = true; await controlsGate;
      }
      if (ctx.operationId.startsWith("v3-original-action-query-")) { actionHeld = true; await actionGate; }
      return query(ctx);
    });
    const apply = vi.spyOn(f.session, "apply");
    flow.querySelector<HTMLElement>(`[data-hl-id="${first.annotationId}"]`)!.click();
    flow.querySelector<HTMLElement>(`[data-hl-id="${second.annotationId}"]`)!.click();
    await vi.waitFor(() => expect(reader.hlPopup.classList.contains("obe-hl-popup-on")).toBe(true));
    releaseControls(); await new Promise((done) => window.setTimeout(done, 0));
    expect(reader._editHlId).toBe(second.annotationId);
    (reader.hlPopup.querySelector(".obe-hl-menu") as HTMLElement).click();
    const menu = ui.Menu.last;
    const remove = Array.from(menu.element.querySelectorAll("button")).find((button: any) => button.textContent === "Remove highlight") as HTMLButtonElement;
    // Lose the paint proof after opening the controls: exercise the slow preflight
    // where a later menu/selection can supersede a not-yet-dispatched removal.
    reader._v3HighlightPaintProof = null;
    remove.click();
    await vi.waitFor(() => expect(actionHeld).toBe(true));
    const epoch = reader._v3ControlsRequest;
    expect(reader._inFlight.size).toBeGreaterThan(0);
    reader._onSelectionCheck();
    expect(reader._v3ControlsRequest).toBe(epoch);
    let other: Awaited<ReturnType<typeof fixture>> | undefined;
    if (later === "target") {
      flow.querySelector<HTMLElement>(`[data-hl-id="${first.annotationId}"]`)!.click();
      await vi.waitFor(() => expect(reader._editHlId).toBe(first.annotationId));
    } else if (later === "selection") {
      const range = document.createRange(); range.selectNodeContents(flow.querySelectorAll("p")[2]!);
      selectRange(range); reader._onSelectionCheck();
      expect(reader._pendingSel.text).toBe("New selection.");
    } else if (later === "book") {
      other = await fixture(); reader._v3Token += 1; reader._v3BookId = other.bookId; reader._v3Session = other.session;
    }
    releaseAction();
    await vi.waitFor(() => expect(reader._inFlight.size).toBe(0));
    const book = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    if (later === "none") {
      expect(apply).toHaveBeenCalledOnce();
      expect(book).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({ annotationId: first.annotationId })] } });
      expect(book.ok && book.value.annotations).toHaveLength(1);
    } else {
      expect(apply).not.toHaveBeenCalled();
      expect(book.ok && book.value.annotations).toHaveLength(2);
      if (later === "target") expect(reader._editHlId).toBe(first.annotationId);
      if (later === "selection") expect(reader._pendingSel.text).toBe("New selection.");
    }
    await f.session.dispose(context(f.bookId)); if (other) await other.session.dispose(context(other.bookId)); root.remove();
  });

  it.each([false, true])("allows original-panel Note recovery after one postcommit projection failure without enabling normal writes or creating a second annotation (mobile=%s)", async (mobile) => {
    const { f, ui, reader, flow } = await builtReader(undefined, true, mobile);
    if (mobile) {
      delete reader.buildHlPanel;
      reader._buildHlPanel = ui.OriginalMobilePanel.prototype._buildHlPanel;
    }
    const root = document.createElement("div"); document.body.append(root); root.append(reader.contentEl); reader.contentEl.append(reader.hlPopup, reader.hlPan);
    reader.containerEl = root;
    const query = f.session.queryBook.bind(f.session);
    let failProjection = true;
    vi.spyOn(f.session, "queryBook").mockImplementation((ctx) => {
      if (failProjection && ctx.operationId.startsWith("v3-book-query-")) {
        failProjection = false;
        return Promise.resolve(errorResult(ctx.operationId, createDomainError("failed", { message: "single postcommit projection failure" })));
      }
      return query(ctx);
    });
    const admission = vi.spyOn(f.session, "bufferMutation");
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); reader._onSelectionCheck();
    (reader.hlPopup.querySelector('[aria-label="Note"]') as HTMLElement).click();
    await vi.waitFor(() => expect(reader._v3HighlightRetries?.size).toBe(1));
    expect(reader._v3ActionsEnabled).toBe(false); expect(reader._v3QueryError.code).toBe("failed");
    expect(ui.NoteSheet.last).toBeUndefined();
    const committed = await query(context(f.bookId));
    expect(committed.ok && committed.value.book.annotations).toHaveLength(1);
    if (!committed.ok) throw new Error("expected a committed BookDocument");
    const bookDocument = validateBookDocumentV3(committed.value.book);
    if (!bookDocument.ok) throw new Error("expected a valid committed BookDocument");
    const annotationId = bookDocument.value.annotations[0].annotationId;
    expect(reader._v3HighlightRetries.get(annotationId).addNote).toBe(true);
    expect((await reader._applyPopupColor("green")).status).toBe("failed");
    expect(admission).toHaveBeenCalledOnce();
    expect(reader._v3ActionsEnabled).toBe(false);
    reader.panelOpen = "highlights"; (reader.buildHlPanel || reader._buildHlPanel).call(reader);
    const retry = Array.from((reader.hlPan as HTMLElement).querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Retry highlight")!;
    expect(retry.disabled).toBe(false); retry.click();
    await vi.waitFor(() => expect(ui.NoteSheet.last).toBeDefined());
    expect(reader._v3ActionsEnabled).toBe(true); expect(reader._v3QueryError).toBeNull();
    expect(reader._v3HighlightRetries.has(annotationId)).toBe(false);
    expect(flow.querySelector(`[data-hl-id="${annotationId}"]`)).not.toBeNull();
    expect(admission).toHaveBeenCalledOnce();
    const restored = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(restored).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({ annotationId, color: "yellow" })] } });
    expect(restored.ok && restored.value.annotations).toHaveLength(1);
    ui.NoteSheet.last.close(); await f.session.dispose(context(f.bookId)); root.remove();
  });

  it("offers fresh projection recovery without a retained draft and never retries a failed query automatically", async () => {
    const { f, ui, reader } = await builtReader();
    f.vault.hook = (call, phase) => phase === "before" && call.method === "read" && call.path.includes("/workspace/books/")
      ? createDomainError("failed", { message: "Injected book read failure" }) : undefined;
    const applies = vi.spyOn(f.session, "apply"); const queries = vi.spyOn(f.session, "queryBook");
    expect(await ui.refreshV3BookProjection(reader)).toBe(false);
    expect(queries).toHaveBeenCalledOnce(); expect(reader._v3QueryError?.code).toBe("failed");
    expect(reader._v3ActionsEnabled).toBe(false);
    expect(reader.plugin._v3RetainedDrafts.size).toBe(0); expect(reader._v3HighlightRetries.size).toBe(0);
    const refresh = () => Array.from((reader.hlPan as HTMLElement).querySelectorAll<HTMLButtonElement>("button"))
      .find((item) => item.textContent === "Refresh")!;
    expect(refresh().disabled).toBe(false); refresh().click();
    await vi.waitFor(() => expect(queries).toHaveBeenCalledTimes(2));
    await queries.mock.results[1].value;
    expect(reader._v3ActionsEnabled).toBe(false);
    f.vault.hook = undefined; refresh().click();
    await vi.waitFor(() => expect(reader._v3QueryError).toBeNull());
    expect(reader._v3ActionsEnabled).toBe(true); expect(queries).toHaveBeenCalledTimes(3);
    expect(applies).not.toHaveBeenCalled(); await f.session.dispose(context(f.bookId));
  });

  it.each(["closing", "disposed", "session", "book", "session-disposed"])("disables recovery and refuses fresh queries for non-live %s state even when a retry is retained", async (reason) => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    const captured = await f.session.captureLocator(ui.v3SelectionFromRange(reader, range), context(f.bookId));
    if (!captured.ok) throw new Error("expected a current selector");
    const retry = { kind: "create-highlight", bookId: f.bookId, annotationId: crypto.randomUUID(),
      expectedRevision: reader._v3Projection.book.revision, expectedSource: reader._v3Projection.book.source,
      locator: captured.value, sectionPath: [], color: "yellow", addNote: true };
    ui.retainV3HighlightRetry(reader, retry, "failed"); reader._v3ActionsEnabled = false;
    let other: Awaited<ReturnType<typeof fixture>> | undefined;
    if (reason === "closing") reader._v3Closing = true;
    else if (reason === "disposed") reader.plugin._dataDisposed = true;
    else if (reason === "session") reader._v3Session = null;
    else if (reason === "book") { other = await fixture(); reader._v3Session = other.session; }
    else await f.session.dispose(context(f.bookId));
    const query = vi.spyOn(f.session, "queryBook");
    const otherQuery = other && vi.spyOn(other.session, "queryBook");
    reader.buildHlPanel();
    const button = (reader.hlPan as HTMLElement).querySelector<HTMLButtonElement>(".obe-v3-highlight-retry button")!;
    expect(button.disabled).toBe(true); button.click();
    const refresh = Array.from((reader.hlPan as HTMLElement).querySelectorAll<HTMLButtonElement>("button"))
      .find((item) => item.textContent === "Refresh")!;
    expect(refresh.disabled).toBe(true); refresh.click();
    expect(await ui.retryV3HighlightCreation(reader, retry)).toBe(false);
    expect(query).not.toHaveBeenCalled(); if (otherQuery) expect(otherQuery).not.toHaveBeenCalled();
    await f.session.dispose(context(f.bookId)); if (other) await other.session.dispose(context(other.bookId));
  });

  it.each([false, true])("preserves trusted marks through original collapsed-selection flush while capture is held (flushWhileActive=%s)", async (flushWhileActive) => {
    const { f, ui, reader, flow } = await builtReader();
    const initial = document.createRange(); initial.selectNodeContents(flow.querySelector("strong")!);
    selectRange(initial); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const oldMark = flow.querySelector("[data-obe-v3-highlight]"), proof = reader._v3HighlightPaintProof;
    const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!); selectRange(active);
    const selectedText = active.toString(), start = active.startContainer, end = active.endContainer;
    expect(await ui.refreshV3BookProjection(reader)).toBe(true);
    expect(reader._v3PendingMarkClear).toBe(true); expect(reader._v3NeedsHighlightPaint).toBe(true);
    expect(reader._v3HighlightPaintProof).toBe(proof); expect(flow.querySelector("[data-obe-v3-highlight]")).toBe(oldMark);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const capture = f.session.captureLocator.bind(f.session);
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
      const result = await capture(...args); entered(); await gate; return result;
    });
    try {
      if (flushWhileActive) {
        ui.flushQueuedAnnotationRender(reader);
        expect(captures).not.toHaveBeenCalled();
        expect(active.startContainer).toBe(start); expect(active.endContainer).toBe(end); expect(active.toString()).toBe(selectedText);
        expect(flow.querySelector("[data-obe-v3-highlight]")).toBe(oldMark);
        expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(true);
        expect(reader._v3HighlightPaintProof).toBe(proof);
      }
      document.getSelection()!.removeAllRanges();
      reader._onSelectionCheck(); // Actual original Reader method enters flushQueuedAnnotationRender.
      await entering;
      expect(flow.querySelector("[data-obe-v3-highlight]"), "collapse must not clear trusted display before asynchronous proof").toBe(oldMark);
      expect(reader._v3HighlightPaintProof).toBe(proof);
      expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(false);
      expect(reader._v3PaintedAnnotationIds.size).toBe(0);
      reader._onSelectionCheck(); expect(captures).toHaveBeenCalledOnce();
      release(); await captures.mock.results[0]!.value;
      await vi.waitFor(() => expect(reader._v3PaintedAnnotationIds.size).toBe(1));
      expect(reader._v3NeedsHighlightPaint).toBe(false); expect(reader._v3PendingMarkClear).toBe(false);
      expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1); expect(captures).toHaveBeenCalledOnce();
    } finally { release(); if (captures.mock.results[0]) await captures.mock.results[0].value; await f.session.dispose(context(f.bookId)); }
  });

  it("keeps a real pending clear without repaint intent on the original collapsed-selection flush", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const initial = document.createRange(); initial.selectNodeContents(flow.querySelector("strong")!);
    selectRange(initial); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!); selectRange(active);
    ui.clearV3PaintedHighlights(reader);
    expect(reader._v3PendingMarkClear).toBe(true); expect(reader._v3NeedsHighlightPaint).toBe(false);
    expect(reader._v3HighlightPaintProof).toBeNull(); expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
    const capture = vi.spyOn(f.session, "captureLocator");
    document.getSelection()!.removeAllRanges(); reader._onSelectionCheck();
    expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
    expect(reader._v3PendingMarkClear).toBe(false); expect(reader._v3HighlightPaintProof).toBeNull();
    expect(capture).not.toHaveBeenCalled(); await f.session.dispose(context(f.bookId));
  });

  it("restores trusted display after pending selection-write masking without treating old marks as fresh completion", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const first = document.createRange(); first.selectNodeContents(flow.querySelector("strong")!);
    selectRange(first); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const id = reader._v3Projection.entries[0].annotationId;
    const oldMark = flow.querySelector(`[data-obe-v3-highlight="${id}"]`), proof = reader._v3HighlightPaintProof;
    const next = document.createRange(); next.selectNodeContents(flow.querySelectorAll("p")[1]!);
    selectRange(next); reader._onSelectionCheck();
    expect(reader._pendingSel?.text).toBe("Another paragraph.");
    const capture = f.session.captureLocator.bind(f.session);
    let release!: () => void, entered!: () => void, held = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
      const result = await capture(...args);
      if (!held && args[1].operationId.startsWith("v3-highlight-paint-")) {
        held = true; entered(); await gate;
      }
      return result;
    });
    const pending = ui.saveV3OriginalSelection(reader, reader._pendingSel, "yellow");
    try {
      await entering;
      expect(held).toBe(true);
      expect(captures.mock.calls.some(([, context]) => context.operationId.startsWith("v3-highlight-paint-"))).toBe(true);
      expect(reader._v3HighlightPaintProof).toBe(proof);
      expect(reader._v3PendingSelectionWrite.paintReady).toBe(true);
      expect(flow.querySelector(`[data-obe-v3-highlight="${id}"]`), "an interaction mask is not invalidation of the prior display proof").toBe(oldMark);
      expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(false);
      expect(reader._v3PaintedAnnotationIds.size).toBe(0);
      release(); expect(await pending).toMatchObject({ status: "saved", renderStatus: "rendered" });
      expect(reader._v3PaintedAnnotationIds.size).toBe(2);
      expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(2);
    } finally { release(); await pending; await f.session.dispose(context(f.bookId)); }
  });

  it.each(["explicit-clear", "markdown-missing", "query-unavailable", "source-missing", "source-changed", "typed-failure", "selector-mismatch"] as const)(
    "does not restore %s display authority merely because its native-selection mask ends", async (reason) => {
      const { f, ui, reader, flow } = await builtReader();
      const initial = document.createRange(); initial.selectNodeContents(flow.querySelector("strong")!);
      selectRange(initial); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
      const oldMark = flow.querySelector("[data-obe-v3-highlight]");
      const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!);
      const selectedText = active.toString(), start = active.startContainer, end = active.endContainer;
      const projection = reader._v3Projection;
      const capture = f.session.captureLocator.bind(f.session);
      const captures = vi.spyOn(f.session, "captureLocator").mockImplementation((...args) => capture(...args));
      if (reason === "typed-failure" || reason === "selector-mismatch") {
        captures.mockImplementationOnce(async (...args) => {
          const result = await capture(...args); selectRange(active);
          if (reason === "typed-failure") return errorResult(args[1].operationId, createDomainError("failed", { message: "controlled active-range failure" }));
          if (!result.ok) throw new Error("expected genuine capture");
          const validated = validateEpubTextLocator(result.value);
          if (!validated.ok) throw new Error("expected typed EPUB capture");
          return { ...result, value: { ...validated.value, payload: { ...validated.value.payload,
            quote: { ...validated.value.payload.quote, exact: validated.value.payload.quote.exact + " mismatch" } } } };
        });
      } else selectRange(active);
      if (reason === "explicit-clear") ui.clearV3PaintedHighlights(reader);
      else {
        if (reason === "markdown-missing") reader._v3Projection = { ...projection, markdownStatus: "missing" };
        if (reason === "query-unavailable") reader._v3QueryError = { code: "failed" };
        if (reason === "source-missing" || reason === "source-changed") reader._v3Projection = { ...projection,
          diagnostics: [...projection.diagnostics, { kind: reason }] };
        expect(await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration)).toEqual(new Set());
      }
      expect(flow.querySelector("[data-obe-v3-highlight]")).toBe(oldMark);
      expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(true);
      expect(reader._v3HighlightPaintProof).toBeNull(); expect(reader._v3PaintedAnnotationIds.size).toBe(0);
      expect(active.startContainer).toBe(start); expect(active.endContainer).toBe(end); expect(active.toString()).toBe(selectedText);
      reader._v3Projection = projection; reader._v3QueryError = null;
      document.getSelection()!.removeAllRanges();
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const entering = new Promise<void>((resolve) => { entered = resolve; });
      captures.mockImplementationOnce(async (...args) => { const result = await capture(...args); entered(); await gate; return result; });
      const pending = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
      try {
        await entering;
        expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
        expect(reader._v3PaintedAnnotationIds.size).toBe(0);
        release(); expect((await pending).size).toBe(1);
        expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
        expect(captures).toHaveBeenCalledTimes(reason === "typed-failure" || reason === "selector-mismatch" ? 2 : 1);
      } finally { release(); await pending; await f.session.dispose(context(f.bookId)); }
    },
  );

  it.each([
    { name: "one chapter with four highlights", bodies: ['<p>Alpha Beta Gamma Delta.</p>'], perChapter: 4 },
    { name: "two chapters with two highlights each", bodies: ['<p>Alpha Beta.</p>', '<p>Gamma Delta.</p>'], perChapter: 2 },
  ])("maps each chapter once per synchronous paint phase, with real capture per entry: $name", async ({ bodies, perChapter }) => {
    // Spy before constructing the real-function harness so both injected main.js
    // calls and captureV3Selection's imported dependency are counted.
    const maps = vi.spyOn(anchor, "buildSectionTextMap");
    const { f, ui, reader, flow } = await builtReader(bodies);
    const roots = Array.from(flow.querySelectorAll<HTMLElement>("section[data-section-index]"));
    try {
      for (const root of roots) {
        const words = root.querySelector("p")!.firstChild!;
        const matches = [...words.textContent!.matchAll(/[A-Za-z]+/g)].slice(0, perChapter);
        expect(matches).toHaveLength(perChapter);
        for (const match of matches) {
          const sectionIndex = Number(root.dataset.sectionIndex);
          const map = buildSectionTextMap(root, reader._v3Sections[sectionIndex].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
          const range = rangeForEpubTextLocation(map, match.index!, match.index! + match[0].length)!;
          selectRange(range);
          expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
        }
      }
      const captures = vi.spyOn(f.session, "captureLocator");
      const publicationCaptures = vi.spyOn(f.opened.value.publication, "captureLocator");
      const expectedIds = reader._v3Projection.entries.map((entry: any) => entry.annotationId).sort();
      expect(expectedIds).toHaveLength(4);
      for (let pass = 0; pass < 2; pass++) {
        maps.mockClear(); captures.mockClear(); publicationCaptures.mockClear();
        const painted = await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
        const observed = {
          mapsPerChapter: roots.map((root) => maps.mock.calls.filter(([mappedRoot]) => mappedRoot === root).length),
          sessionCaptures: captures.mock.calls.length,
          publicationCaptures: publicationCaptures.mock.calls.length,
        };
        expect(observed, JSON.stringify({ pass, ...observed })).toEqual({
          mapsPerChapter: roots.map(() => 2), sessionCaptures: 4, publicationCaptures: 4,
        });
        expect([...painted].sort()).toEqual(expectedIds);
        expect([...reader._v3PaintedAnnotationIds].sort()).toEqual(expectedIds);
      }
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  it("does not start another pending locator capture between canonical paint and its Reader handoff", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange();
    range.selectNodeContents(flow.querySelector("strong")!);
    const text = range.toString();
    const selection = captureV3Selection(flow, reader._v3Sections, range, {
      sourceId: f.bookId, generation: f.session.currentGeneration, purpose: "highlight",
    });
    if (!selection) throw Error("Expected a pending highlight selector");
    const located = await f.session.captureLocator(selection, context(f.bookId));
    if (!located.ok) throw Error("Expected a pending highlight locator");
    document.getSelection()!.removeAllRanges();
    const record = {
      sequence: 1, phase: "saving", plugin: reader.plugin, workspaceId: reader.plugin._v3WorkspaceId,
      source: reader._v3Projection.book.source,
      intent: { kind: "create-highlight", bookId: f.bookId, annotationId: crypto.randomUUID(), color: "yellow", locator: located.value },
    };
    ui.v3BufferedHighlightViews(reader.plugin).set(record.sequence, record);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const capture = f.session.captureLocator.bind(f.session);
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
      await hold;
      return capture(...args);
    });
    try {
      expect(await ui.refreshV3BookProjection(reader)).toBe(true);
      expect(captures).toHaveBeenCalledOnce();
      expect(captures.mock.calls[0]![1].operationId).toMatch(/^v3-pending-highlight-paint-/);
      release();
      await vi.waitFor(() => expect(flow.querySelector("[data-obe-v3-pending-highlight]")?.textContent).toBe(text));
      expect(flow.querySelectorAll("[data-obe-v3-pending-highlight]")).toHaveLength(1);
      expect(flow.querySelector("[data-obe-v3-highlight]")).toBeNull();
      expect(ui.v3BufferedHighlightViews(reader.plugin).get(record.sequence)).toBe(record);
    } finally {
      release();
      await Promise.allSettled(captures.mock.results.map(result => result.value));
      await f.session.dispose(context(f.bookId));
    }
  });

  it("keeps trusted marks visible while real note-refresh captures are held, then commits fresh disjoint fragments without a blank interval", async () => {
    const { f, ui, reader, flow, section } = await builtReader('<p>Alpha Beta Gamma Delta.</p><p>Another paragraph.</p>');
    for (const [start, end] of [[6, 10], [11, 16]]) {
      const range = rangeForEpubTextLocation(buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION), start!, end!)!;
      selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    }
    const beforeText = canonical(section), blocks = blockSnapshot(section);
    const oldMarks = Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-v3-highlight]"));
    expect(oldMarks.map((mark) => mark.textContent)).toEqual(["Beta", "Gamma"]);
    const entry = reader._v3Projection.entries[0];
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId,
      annotationId: entry.annotationId, expectedEntryHash: entry.entryHash, userMarkdown: "edited attached note" }), context(f.bookId))).toMatchObject({ ok: true });
    const capture = f.session.captureLocator.bind(f.session);
    const releases: Array<() => void> = [], entered: Array<() => void> = [];
    const gates = [0, 1].map(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    const entries = [0, 1].map(() => new Promise<void>((resolve) => { entered.push(resolve); }));
    let calls = 0;
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
      const result = await capture(...args);
      expect(result.ok).toBe(true);
      const index = calls++; entered[index]!(); await gates[index]; return result;
    });
    const apply = vi.spyOn(f.session, "apply"), load = vi.spyOn(f.session, "load"), reading = vi.spyOn(f.session, "flushReadingState");
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(flow, { childList: true, subtree: true });
    const pending = ui.refreshV3BookProjection(reader);
    try {
      for (let index = 0; index < 2; index++) {
        await entries[index];
        expect(Array.from(flow.querySelectorAll("[data-obe-v3-highlight]")), `capture ${index + 1} must not expose unpainted text`).toEqual(oldMarks);
        expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(false);
        expect(reader._v3PaintedAnnotationIds.size, "old DOM is not fresh paint completion").toBe(0);
        expect(mutations, "no publication DOM mutation while proof is pending").toHaveLength(0);
        releases[index]!();
      }
      expect(await pending).toBe(true);
      expect(captures).toHaveBeenCalledTimes(2);
      expect(reader._v3PaintedAnnotationIds.size).toBe(2);
      expect(Array.from(flow.querySelectorAll("[data-obe-v3-highlight]")).map((mark) => mark.textContent)).toEqual(["Beta", "Gamma"]);
      expect(canonical(section)).toBe(beforeText); expect(blockSnapshot(section)).toEqual(blocks);
      expect(reader._v3Projection.entries[0].noteMarkdown).toBe("edited attached note");
      expect(apply).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled(); expect(reading).not.toHaveBeenCalled();
    } finally {
      releases.forEach((release) => release()); await pending; observer.disconnect(); await f.session.dispose(context(f.bookId));
    }
  });

  it.each(["removed", "detached", "markdown-missing", "query-unavailable", "source-changed"] as const)(
    "invalidates known %s marks before any unrelated real capture can stay pending", async (reason) => {
      const { f, ui, reader, flow } = await builtReader();
      for (const element of [flow.querySelector("strong")!, flow.querySelectorAll("p")[1]!]) {
        const range = document.createRange(); range.selectNodeContents(element); selectRange(range);
        expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
      }
      const [invalid, valid] = reader._v3Projection.entries;
      const validMark = flow.querySelector(`[data-obe-v3-highlight="${valid.annotationId}"]`);
      if (reason === "removed") reader._v3Projection = { ...reader._v3Projection,
        entries: reader._v3Projection.entries.filter((entry: any) => entry !== invalid) };
      if (reason === "detached") reader._v3Projection = { ...reader._v3Projection,
        entries: reader._v3Projection.entries.map((entry: any) => entry === invalid ? { ...entry, state: "detached" } : entry) };
      if (reason === "markdown-missing") reader._v3Projection = { ...reader._v3Projection, markdownStatus: "missing" };
      if (reason === "query-unavailable") reader._v3QueryError = { code: "failed" };
      if (reason === "source-changed") reader._v3Projection = { ...reader._v3Projection,
        diagnostics: [...reader._v3Projection.diagnostics, { kind: "source-changed" }] };
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const entering = new Promise<void>((resolve) => { entered = resolve; });
      const capture = f.session.captureLocator.bind(f.session);
      const captures = vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
        const result = await capture(...args); entered(); await gate; return result;
      });
      const pending = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
      try {
        if (reason !== "markdown-missing" && reason !== "query-unavailable") await entering;
        expect(flow.querySelector(`[data-obe-v3-highlight="${invalid.annotationId}"]`)).toBeNull();
        expect(reader._v3PaintedAnnotationIds.size).toBe(0);
        if (reason === "removed" || reason === "detached") {
          expect(flow.querySelector(`[data-obe-v3-highlight="${valid.annotationId}"]`)).toBe(validMark);
        } else expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
        release(); await pending;
        expect(captures).toHaveBeenCalledTimes(reason === "markdown-missing" || reason === "query-unavailable" ? 0
          : reason === "source-changed" ? 2 : 1);
      } finally { release(); await pending; await f.session.dispose(context(f.bookId)); }
    },
  );

  it.each(["typed-failure", "selector-mismatch"] as const)(
    "removes a newly rejected %s mark while the next real proof is held without spinning", async (fault) => {
      const { f, ui, reader, flow } = await builtReader();
      for (const element of [flow.querySelector("strong")!, flow.querySelectorAll("p")[1]!]) {
        const range = document.createRange(); range.selectNodeContents(element); selectRange(range);
        expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
      }
      const [rejected, accepted] = reader._v3Projection.entries;
      const retained = flow.querySelector(`[data-obe-v3-highlight="${accepted.annotationId}"]`);
      const capture = f.session.captureLocator.bind(f.session);
      let release!: () => void, entered!: () => void, count = 0;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const entering = new Promise<void>((resolve) => { entered = resolve; });
      const captures = vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
        const result = await capture(...args);
        if (++count === 1) {
          if (fault === "typed-failure") return errorResult(args[1].operationId, createDomainError("failed", { message: "controlled paint failure" }));
          if (!result.ok) throw new Error("expected genuine capture");
          const validated = validateEpubTextLocator(result.value);
          if (!validated.ok) throw new Error("expected typed EPUB capture");
          const locator = validated.value;
          return { ...result, value: { ...locator, payload: { ...locator.payload,
            quote: { ...locator.payload.quote, exact: locator.payload.quote.exact + " mismatch" } } } };
        }
        entered(); await gate; return result;
      });
      const pending = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
      try {
        await entering;
        expect(flow.querySelector(`[data-obe-v3-highlight="${rejected.annotationId}"]`)).toBeNull();
        expect(flow.querySelector(`[data-obe-v3-highlight="${accepted.annotationId}"]`)).toBe(retained);
        expect(reader._v3PaintedAnnotationIds.size).toBe(0); expect(captures).toHaveBeenCalledTimes(2);
        release(); expect(await pending).toEqual(new Set([accepted.annotationId]));
        expect(reader._v3NeedsHighlightPaint).toBe(true);
        await Promise.resolve(); expect(captures).toHaveBeenCalledTimes(2);
      } finally { release(); await pending; await f.session.dispose(context(f.bookId)); }
    },
  );

  it("clears retained trusted marks when the current real capture rejects unexpectedly", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const capture = f.session.captureLocator.bind(f.session);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
      await capture(...args); entered(); await gate; throw new Error("controlled current capture rejection");
    });
    const pending = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    const rejected = expect(pending).rejects.toThrow("controlled current capture rejection");
    try {
      await entering; expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
      release(); await rejected;
      expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
      expect(reader._v3PaintedAnnotationIds.size).toBe(0); expect(reader._v3NeedsHighlightPaint).toBe(true);
      expect(reader._v3HighlightPaintProof).toBeNull();
    } finally { release(); await rejected; await f.session.dispose(context(f.bookId)); }
  });

  it.each(["replace", "split", "text-change", "unselected-ordinal"] as const)(
    "rebuilds shared chapter maps after held real proof and rejects current authority loss (%s)", async (change) => {
      const maps = vi.spyOn(anchor, "buildSectionTextMap");
      const { f, ui, reader, flow, section } = await builtReader(['<p>Alpha Beta Gamma.</p>', '<p>Other chapter.</p>']);
      let release!: () => void;
      let pending: Promise<Set<string>> | undefined;
      try {
        for (const [start, end] of [[0, 5], [6, 10]]) {
          const map = buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
          selectRange(rangeForEpubTextLocation(map, start!, end!)!);
          expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
        }
        const entries = reader._v3Projection.entries;
        const expectedIds = entries.map((entry: any) => entry.annotationId).sort();
        const before = canonical(section);
        const publicationCaptures = vi.spyOn(f.opened.value.publication, "captureLocator");
        const capture = f.session.captureLocator.bind(f.session);
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => { enter = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const captures = vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
          const result = await capture(...args); enter(); await gate; return result;
        });
        maps.mockClear();
        const painting: Promise<Set<string>> = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
        pending = painting;
        await entered;
        expect(maps.mock.calls.filter(([root]) => root === section)).toHaveLength(1);
        expect(reader._v3PaintedAnnotationIds.size).toBe(0);
        const marks = Array.from(section.querySelectorAll<HTMLElement>("[data-obe-v3-highlight]"));
        if (change === "replace") {
          for (const mark of marks) mark.firstChild!.replaceWith(document.createTextNode(mark.textContent!));
        } else if (change === "split") {
          for (const mark of marks) (mark.firstChild as Text).splitText(2);
        } else if (change === "text-change") {
          marks[0]!.firstChild!.textContent = "Zlpha";
        } else {
          flow.querySelector<HTMLElement>('section[data-section-index="1"]')!.dataset.sectionIndex = "0";
        }
        release(); const painted = await painting;
        expect(captures).toHaveBeenCalledTimes(2); expect(publicationCaptures).toHaveBeenCalledTimes(2);
        expect(maps.mock.calls.filter(([root]) => root === section)).toHaveLength(2);
        if (change === "replace" || change === "split") {
          expect([...painted].sort()).toEqual(expectedIds);
          expect(reader._v3NeedsHighlightPaint).toBe(false);
          expect(canonical(section)).toBe(before);
          expect(Array.from(section.querySelectorAll("[data-obe-v3-highlight]")).map((mark) => mark.textContent).join(""))
            .toBe("AlphaBeta");
        } else {
          // Alpha contributes to Beta's quote prefix, so both selectors lose proof.
          expect(painted.size).toBe(0); expect(reader._v3PaintedAnnotationIds.size).toBe(0);
          expect(section.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
          expect(reader._v3NeedsHighlightPaint).toBe(true);
        }
      } finally { release?.(); await pending; await f.session.dispose(context(f.bookId)); }
    },
  );

  it.each([false, true])("remaps live text nodes after held proof and refuses changed canonical text (changed=%s)", async (changed) => {
    const { f, ui, reader, flow, section } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const beforeText = canonical(section), blocks = blockSnapshot(section);
    const capture = f.session.captureLocator.bind(f.session);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const captures = vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
      const result = await capture(...args); entered(); await gate; return result;
    });
    const pending = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    try {
      await entering;
      const text = flow.querySelector("[data-obe-v3-highlight]")!.firstChild!;
      text.replaceWith(document.createTextNode(changed ? "Zeta" : text.textContent!));
      release(); const painted = await pending;
      expect(captures).toHaveBeenCalledOnce();
      expect(painted.size).toBe(changed ? 0 : 1);
      expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(changed ? 0 : 1);
      expect(reader._v3NeedsHighlightPaint).toBe(changed);
      if (!changed) { expect(canonical(section)).toBe(beforeText); expect(blockSnapshot(section)).toEqual(blocks); }
    } finally { release(); await pending; await f.session.dispose(context(f.bookId)); }
  });

  it("a rejected older held paint cannot clear a newer synchronously committed set of marks", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const capture = f.session.captureLocator.bind(f.session);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
      await capture(...args); entered(); await gate; throw new Error("controlled stale capture rejection");
    });
    const oldPaint = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    const rejected = expect(oldPaint).rejects.toThrow("controlled stale capture rejection");
    try {
      await entering;
      expect(await ui.refreshV3BookProjection(reader)).toBe(true);
      const marks = Array.from(flow.querySelectorAll("[data-obe-v3-highlight]"));
      const painted = reader._v3PaintedAnnotationIds, proof = reader._v3HighlightPaintProof;
      expect(painted.size).toBe(1);
      release(); await rejected;
      expect(Array.from(flow.querySelectorAll("[data-obe-v3-highlight]"))).toEqual(marks);
      expect(reader._v3PaintedAnnotationIds).toBe(painted); expect(reader._v3HighlightPaintProof).toBe(proof);
      expect(reader._v3NeedsHighlightPaint).toBe(false);
    } finally { release(); await rejected; await f.session.dispose(context(f.bookId)); }
  });

  it("preserves raw UTF-16, CRLF, NBSP and canonical quote context through repeated fragment paints", async () => {
    const { f, ui, reader, flow, section } = await builtReader('<pre>A&#13;&#10;B&#160;😀tail</pre><p>Next paragraph.</p>');
    const text = section.querySelector("pre")!.firstChild!;
    expect(text.nodeValue).toBe("A\r\nB 😀tail");
    const beforeRaw = section.textContent;
    const beforeCanonical = canonical(section);
    const blocks = blockSnapshot(section);
    const range = document.createRange(); range.setStart(text, 1); range.setEnd(text, 7);
    const snapshot = ui.v3SelectionFromRange(reader, range);
    expect(snapshot.payload.quote.exact).toBe("\nB 😀");
    expect(snapshot.payload.range).toEqual({ unit: "utf16", start: 1, end: 6 });
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    for (let pass = 0; pass < 3; pass += 1) {
      await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
      expect(section.textContent).toBe(beforeRaw); expect(canonical(section)).toBe(beforeCanonical);
      expect(blockSnapshot(section)).toEqual(blocks);
      expect(flow.querySelector("[data-obe-v3-highlight]")?.textContent).toBe("\r\nB 😀");
      const map = buildSectionTextMap(section, "OPS/chapter.xhtml", undefined, EPUB_TEXT_NORMALIZATION);
      const selected = rangeForEpubTextLocation(map, 1, 6)!;
      expect(ui.v3SelectionFromRange(reader, selected).payload).toEqual(snapshot.payload);
      ui.unwrapV3HighlightMarks(flow);
      expect(section.textContent).toBe(beforeRaw); expect(canonical(section)).toBe(beforeCanonical);
    }
    await f.session.dispose(context(f.bookId));
  });

  it("protects a body Range but flushes queued marks after selection moves to another editor without collapsing", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!); selectRange(active);
    const selected = active.toString();
    ui.clearV3PaintedHighlights(reader);
    expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
    expect(reader._v3PendingMarkClear).toBe(true); expect(active.toString()).toBe(selected);
    await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    expect(reader._v3NeedsHighlightPaint).toBe(true);
    const foreign = document.createElement("div"); foreign.contentEditable = "true"; foreign.textContent = "Outside editor";
    const foreignRange = document.createRange(); foreignRange.setStart(foreign.firstChild!, 1); foreignRange.setEnd(foreign.firstChild!, 7);
    selectRange(foreignRange);
    ui.flushQueuedAnnotationRender(reader);
    await vi.waitFor(() => expect(reader._v3PaintedAnnotationIds.size).toBe(1));
    expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(false);
    expect(reader._v3PendingMarkClear).toBe(false); expect(reader._v3NeedsHighlightPaint).toBe(false);
    expect(document.getSelection()!.getRangeAt(0)).toBe(foreignRange);
    expect(foreignRange.startContainer).toBe(foreign.firstChild); expect(foreignRange.startOffset).toBe(1);
    expect(foreignRange.toString()).toBe("utside");
    ui.clearV3PaintedHighlights(reader);
    expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
    expect(reader._v3PendingMarkClear).toBe(false); expect(foreignRange.toString()).toBe("utside");
    await f.session.dispose(context(f.bookId));
  });

  it("finishes fresh paint if a foreign Range appears during asynchronous locator capture", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const foreign = document.createElement("div"); foreign.contentEditable = "true"; foreign.textContent = "Foreign editor";
    const foreignRange = document.createRange(); foreignRange.selectNodeContents(foreign);
    const capture = f.session.captureLocator.bind(f.session);
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => {
      selectRange(foreignRange); return capture(...args);
    });
    const painted = await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    expect(painted.size).toBe(1); expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(1);
    expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(false);
    expect(document.getSelection()!.getRangeAt(0)).toBe(foreignRange);
    expect(foreignRange.toString()).toBe("Foreign editor");
    await f.session.dispose(context(f.bookId));
  });

  it("prevents an older async paint from overwriting a current projection or active selection", async () => {
    const { f, ui, reader, flow, section } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const before = canonical(section);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const capture = f.session.captureLocator.bind(f.session);
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => { await gate; return capture(...args); });
    const oldPaint = ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    reader._v3Projection = { ...reader._v3Projection, entries: reader._v3Projection.entries.map((entry: any) => ({ ...entry, color: "blue" })) };
    await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    release(); await oldPaint;
    expect(flow.querySelector<HTMLElement>(".obe-hl")?.getAttribute("data-obe-hl-color")).toBe("blue");
    expect(flow.querySelector<HTMLElement>(".obe-hl")?.getAttribute("data-obe-hl-color")).not.toBe("yellow");
    const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!);
    const retainedMark = flow.querySelector("[data-obe-v3-highlight]");
    const selectedText = active.toString(), startContainer = active.startContainer, endContainer = active.endContainer;
    vi.spyOn(f.session, "captureLocator").mockImplementationOnce(async (...args) => { selectRange(active); return capture(...args); });
    await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    expect(flow.querySelector("[data-obe-v3-highlight]")).toBe(retainedMark);
    expect(flow.classList.contains("obe-v3-highlights-untrusted")).toBe(true);
    expect(reader._v3PaintedAnnotationIds.size).toBe(0);
    expect(active.startContainer).toBe(startContainer); expect(active.endContainer).toBe(endContainer);
    expect(active.toString()).toBe(selectedText);
    expect(reader._v3NeedsHighlightPaint).toBe(true);
    expect(canonical(section)).toBe(before);
    document.getSelection()!.removeAllRanges();
    reader._v3QueryError = { code: "failed" };
    await ui.renderV3HighlightMarks(reader, reader._v3Token, f.session, f.session.currentGeneration);
    expect(flow.querySelectorAll("[data-obe-v3-highlight]")).toHaveLength(0);
    await f.session.dispose(context(f.bookId));
  });

  it("repaints latest external color once selection collapses, without losing deferred paint intent", async () => {
    const { f, ui, reader, flow } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    const active = document.createRange(); active.selectNodeContents(flow.querySelector("p")!); selectRange(active);
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: entry.annotationId, color: "blue", expectedRevision: reader._v3Projection.book.revision }), context(f.bookId))).toMatchObject({ ok: true });
    await ui.refreshV3BookProjection(reader);
    expect(reader._v3PendingMarkClear).toBe(true); expect(reader._v3NeedsHighlightPaint).toBe(true);
    document.getSelection()!.removeAllRanges();
    const repaint = vi.spyOn(f.session, "captureLocator");
    const listener = () => ui.flushQueuedAnnotationRender(reader);
    listener(); listener();
    await vi.waitFor(() => expect(flow.querySelector<HTMLElement>(".obe-hl")?.getAttribute("data-obe-hl-color")).toBe("blue"));
    expect(repaint).toHaveBeenCalledOnce();
    expect(reader._v3NeedsHighlightPaint).toBe(false);
    expect(reader._v3PaintedAnnotationIds.has(entry.annotationId)).toBe(true);
    await f.session.dispose(context(f.bookId));
  });

  it("confirms dirty-note exit choices and ignores IME composition submit shortcuts", async () => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    ui.openV3NoteEditor(reader, entry, reader._v3Projection);
    const editor = ui.NoteSheet.last;
    const raw = "  draft **markdown**\n";
    const textarea = editor.contentEl.querySelector("textarea");
    textarea.value = raw; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    const applied = vi.spyOn(f.session, "apply");
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true }));
    await Promise.resolve();
    expect(applied).not.toHaveBeenCalled();

    expect(editor.contentEl.querySelector(".obe-setup-btn-quiet")).toBeNull();
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", bubbles:true, cancelable:true }));
    expect(editor._answered).toBe(false);
    expect(editor.contentEl.textContent).toContain("Save changes before closing?");
    expect(reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${entry.annotationId}`).text).toBe(raw);
    editor.contentEl.querySelector(".obe-v3-note-continue").click();
    expect(editor.contentEl.querySelector("textarea").value).toBe(raw);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    editor.contentEl.querySelector("textarea").dispatchEvent(escape);
    expect(editor.contentEl.textContent).toContain("Save changes before closing?");
    editor.contentEl.querySelector(".obe-v3-note-continue").click();
    editor.close();
    expect(editor.contentEl.textContent).toContain("Save changes before closing?");
    editor.contentEl.querySelector(".obe-v3-note-save").click();
    await vi.waitFor(() => expect(editor._answered).toBe(true));
    expect(reader._v3Projection.entries[0]?.noteMarkdown).toBe(raw);

    const savedEntry = reader._v3Projection.entries[0];
    ui.openV3NoteEditor(reader, savedEntry, reader._v3Projection);
    const discardEditor = ui.NoteSheet.last;
    const discardTextarea = discardEditor.contentEl.querySelector("textarea");
    discardTextarea.value = "another draft";
    discardTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(discardEditor.contentEl.querySelector(".obe-setup-btn-quiet")).toBeNull();
    discardTextarea.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", bubbles:true, cancelable:true }));
    discardEditor.contentEl.querySelector(".obe-v3-note-discard").click();
    expect(reader.plugin._v3RetainedDrafts.has(`note:${f.bookId}:${entry.annotationId}`)).toBe(false);
    expect(reader._v3Projection.entries[0]?.noteMarkdown).toBe(raw);
    applied.mockRestore();
    await f.session.dispose(context(f.bookId));
  });

  describe("R4 dispatched note presentation", () => {
    it("preserves a foreign collapsed editor focus acquired during held note preflight", async () => {
      const { f, ui, reader, flow } = await builtReader(undefined, true);
      const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
      selectRange(range); reader._onSelectionCheck();
      expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
      const entry = reader._v3Projection.entries[0];
      expect(ui.openV3NoteEditor(reader, entry, reader._v3Projection)).toBe(true);
      const editor = ui.NoteSheet.last, raw = "  original note across preflight 中文\n";
      setNoteEditorDraft(editor, raw);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entering = new Promise<void>(resolve => { entered = resolve; });
      const originalQuery = f.session.queryBook.bind(f.session);
      const query = vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
        if (ctx.operationId.startsWith("v3-note-save-query")) { entered(); await gate; }
        return originalQuery(ctx);
      });
      const foreign = document.createElement("textarea"); document.body.append(foreign);
      try {
        editor.complete(); await entering;
        expect(editor.contentEl.hidden).toBe(false); expect(reader._readerUiOverlay?.root).toBe(editor.contentEl);
        expect(editor.contentEl.querySelector(".obe-cmt-input").readOnly).toBe(true);
        foreign.value = "other editor"; foreign.focus(); foreign.setSelectionRange(3, 3);
        expect(document.activeElement).toBe(foreign); expect(document.getSelection()!.isCollapsed).toBe(true);
        release(); await vi.waitFor(() => expect(editor._closed).toBe(true));
        expect(document.activeElement).toBe(foreign);
        expect(foreign.selectionStart).toBe(3); expect(foreign.selectionEnd).toBe(3);
        expect(await originalQuery(context(f.bookId))).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([
          expect.objectContaining({ annotationId: entry.annotationId, noteMarkdown: raw }),
        ]) } });
      } finally { release(); query.mockRestore(); foreign.remove(); await f.session.dispose(context(f.bookId)); }
    });

    async function pendingNote(outcome: "success" | "failed" | "partial" | "unknown", handoffThrows = false, twoEntries = false) {
      const fixture = await builtReader(undefined, true), { f, ui, reader, flow } = fixture;
      const first = document.createRange(); first.selectNodeContents(flow.querySelector("strong")!);
      selectRange(first); reader._onSelectionCheck();
      expect(await reader._applyPopupColor("yellow")).toMatchObject({ status: "saved" });
      if (twoEntries) {
        const second = document.createRange(); second.selectNodeContents(flow.querySelector("p:nth-of-type(2)")!);
        selectRange(second); reader._onSelectionCheck();
        expect(await reader._applyPopupColor("green")).toMatchObject({ status: "saved" });
      }
      const entry = reader._v3Projection.entries[0];
      expect(ui.openV3NoteEditor(reader, entry, reader._v3Projection)).toBe(true);
      const editor = ui.NoteSheet.last;
      const raw = "    original raw draft 中文\n\n";
      setNoteEditorDraft(editor, raw);
      let release!: () => void, entered = false;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const originalApply = f.session.apply.bind(f.session);
      const apply = vi.spyOn(f.session, "apply").mockImplementation((command, ctx) => {
        f.vault.hook = async (call, phase) => {
          const target = outcome === "failed" ? call.method === "read" && call.path.includes("/workspace/books/")
            : call.method === "activate" && call.path.endsWith(".md");
          if (entered || !target || phase !== (outcome === "partial" || outcome === "unknown" ? "after" : "before")) return;
          entered = true; await gate;
          if (outcome === "failed" || outcome === "partial") return createDomainError("failed", { message: `controlled note ${outcome}` });
        };
        return originalApply(command, ctx).then(receipt => {
          // Model a lost completion receipt only after the real disposable IO
          // succeeded: the UI must retain an unknown draft, not infer success.
          if (outcome === "unknown" && receipt.ok) throw new Error("controlled lost completion receipt");
          return receipt;
        });
      });
      const handoffError = new Error("controlled UI handoff failure");
      const consoleError = handoffThrows ? vi.spyOn(console, "error").mockImplementation(() => {}) : null;
      if (handoffThrows) vi.spyOn(editor, "suspendForSave").mockImplementation(() => { throw handoffError; });
      ui.notices.length = 0;
      (editor.contentEl.querySelector(".obe-reader-note-done") as HTMLButtonElement).click();
      await vi.waitFor(() => expect(entered).toBe(true));
      const pending = [...reader._v3PendingNoteSaves][0] as any;
      expect(pending.application).toBeInstanceOf(Promise);
      expect(apply).toHaveBeenCalledOnce();
      expect(apply.mock.calls[0][0]).toMatchObject({ kind: "set-note", bookId: f.bookId, annotationId: entry.annotationId,
        payload: { expectedEntryHash: entry.entryHash, userMarkdown: raw } });
      expect(editor._submitting).toBe(true);
      expect(editor._closed).toBe(false);
      const key = `note:${f.bookId}:${entry.annotationId}`, scope = reader._v3NoteEditorScopes.get(key);
      // This is the schema1 editor's original UI owner, not a Book2 data scope.
      expect(scope.terminal).toBe(false); expect(scope.superseded).toBe(false);
      expect(reader._v3NoteEditorScopes.get(key)).toBe(scope);
      expect(reader.plugin._v3RetainedDrafts.get(key)).toMatchObject({ text: raw, expectedEntryHash: entry.entryHash, error: "pending" });
      if (handoffThrows) {
        expect(consoleError).toHaveBeenCalledWith("GlossTrail: note save UI handoff failed", handoffError);
        expect(reader._readerUiOverlay?.root).toBe(editor.contentEl);
      } else {
        expect(editor.contentEl.hidden).toBe(true);
        expect(reader._readerUiOverlay).toBeNull();
        expect(reader._readerUi.canNavigate()).toBe(true);
      }
      const settle = async () => {
        release();
        await vi.waitFor(() => expect(reader._v3PendingNoteSaves?.size || 0).toBe(0));
        await settleReaderUi();
      };
      const cleanup = async () => {
        release(); f.vault.hook = undefined;
        if (outcome === "unknown") await expect(pending.application).rejects.toThrow("controlled lost completion receipt");
        else await pending.application;
        await settle();
        await f.session.dispose(context(f.bookId));
      };
      return { ...fixture, entry, editor, raw, key, scope, apply, pending, settle, cleanup };
    }

    it.each(["menu", "focus", "gesture", "overlay", "close", "wheel"] as const)("never reclaims an old failed sheet after a completed %s round trip", async interaction => {
      const p = await pendingNote("failed"), { reader, editor } = p;
      const foreign = document.createElement("textarea"); document.body.append(foreign);
      try {
        const returned = editor._backgroundSaveReturn;
        expect(document.activeElement).toBe(reader._readerUi.menuButton);
        if (interaction === "menu") {
          reader._readerUi.openMenu(); reader._readerUi.closeMenu();
        } else if (interaction === "focus") { foreign.focus(); reader._readerUi.menuButton.focus(); }
        else if (interaction === "overlay") {
          const overlay = document.createElement("div"); reader.contentEl.append(overlay);
          const id = reader._readerUi.claimOverlay(overlay, () => false, reader._readerUi.menuButton);
          expect(id).not.toBeNull(); reader._readerUi.releaseOverlay(id); overlay.remove();
        } else if (interaction === "close") {
          reader._readerUi.setClosing(true); reader._readerUi.setClosing(false); reader._readerUi.menuButton.focus();
        } else if (interaction === "wheel") reader.areaEl.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 30 }));
        else {
          const down = Object.assign(new MouseEvent("pointerdown", { bubbles: true, button: 0 }), { pointerId: 41, pointerType: "mouse", isPrimary: true });
          const up = Object.assign(new MouseEvent("pointerup", { bubbles: true, button: 0 }), { pointerId: 41, pointerType: "mouse", isPrimary: true });
          reader.areaEl.dispatchEvent(down); document.dispatchEvent(up);
        }
        // Current state is back at its old values; only interaction history can
        // distinguish this from an untouched Reader. No data scope is minted.
        expect(reader._readerUiOverlay).toBeNull(); expect(document.activeElement).toBe(returned.focus);
        expect(reader._v3IntentToken).toBe(returned.intent); expect(reader._v3PositionAttempt).toBe(returned.position);
        expect(reader._pendingSel).toBe(returned.pending); expect(reader.pager.spread).toBe(returned.spread);
        expect(reader.pager.clip.scrollTop).toBe(returned.scrollTop);
        await p.settle();
        expect(editor._closed).toBe(true); expect(reader._readerUiOverlay).toBeNull();
        expect(reader.plugin._v3RetainedDrafts.get(p.key)).toMatchObject({ text: p.raw, error: "failed" });
        expect(document.activeElement).toBe(reader._readerUi.menuButton); expect(p.apply).toHaveBeenCalledOnce();
      } finally { foreign.remove(); await p.cleanup(); }
    });

    it("keeps the raw draft until durable completion, then emits the original host Note saved once", async () => {
      const p = await pendingNote("success");
      try {
        expect(p.reader.plugin._v3RetainedDrafts.has(p.key)).toBe(true);
        expect(p.ui.notices).toEqual([]);
        await p.settle();
        expect(p.reader.plugin._v3RetainedDrafts.has(p.key)).toBe(false);
        expect(p.ui.notices).toEqual([{ message: "Note saved", duration: 4000 }]);
        expect(p.editor._closed).toBe(true);
        expect(p.apply).toHaveBeenCalledOnce();
      } finally { await p.cleanup(); }
    });

    it.each(["success", "failed", "partial", "unknown"] as const)("hands back reading and selection while IO is held, then joins real %s", async outcome => {
      const p = await pendingNote(outcome), { f, ui, reader, editor } = p;
      try {
        // Repeating this editor's completion cannot dispatch a duplicate write.
        editor.complete();
        expect(p.apply).toHaveBeenCalledOnce();
        const spread = reader.pager.spread;
        ui.navigateV3ReaderHost(reader, "next");
        expect(reader.pager.spread).toBe(spread + 1);
        const next = document.createRange(); next.selectNodeContents(reader.pager.flow.querySelector("p:nth-of-type(2)"));
        selectRange(next); reader._onSelectionCheck();
        expect(reader._pendingSel?.text).toBe("Another paragraph.");
        await p.settle();
        expect(editor._closed).toBe(true);
        expect(reader._readerUiOverlay).toBeNull();
        expect(document.getSelection()?.toString()).toBe("Another paragraph.");
        const receipt = outcome === "unknown" ? null : await p.pending.application;
        if (outcome === "success") {
          expect(receipt).toMatchObject({ ok: true, value: { kind: "note-updated" } });
          expect(await f.session.queryBook(context(f.bookId))).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([
            expect.objectContaining({ annotationId: p.entry.annotationId, noteMarkdown: p.raw }),
          ]) } });
          // An active later selection may intentionally defer paint; it is a
          // committed recovery draft, never an unsent/failed successful write.
          const draft = reader.plugin._v3RetainedDrafts.get(p.key);
          if (draft) expect(draft).toMatchObject({ text: p.raw, committed: true });
          expect(ui.notices.filter((n: any) => n.message.startsWith("Note saved"))).toHaveLength(1);
        } else {
          if (outcome === "unknown") {
            await expect(p.pending.application).rejects.toThrow("controlled lost completion receipt");
            expect(await f.session.queryBook(context(f.bookId))).toMatchObject({ ok: true, value: { entries: expect.arrayContaining([
              expect.objectContaining({ annotationId: p.entry.annotationId, noteMarkdown: p.raw }),
            ]) } });
          } else expect(receipt).toMatchObject({ ok: false, error: { code: outcome } });
          expect(reader.plugin._v3RetainedDrafts.get(p.key)).toMatchObject({ text: p.raw,
            error: outcome === "unknown" ? "controlled lost completion receipt" : outcome });
          expect(reader.plugin._v3RetainedDrafts.get(p.key).committed).not.toBe(true);
          expect(ui.notices.some((n: any) => n.message.startsWith("Could not save change:"))).toBe(true);
          expect(ui.notices.some((n: any) => n.message.startsWith("Note saved"))).toBe(false);
        }
        expect(p.apply).toHaveBeenCalledOnce();
      } finally { await p.cleanup(); }
    });

    it.each((["new-sheet", "new-overlay", "new-host", "close", "book-switch", "workspace"] as const)
      .flatMap(replacement => (["success", "failed"] as const).map(outcome => ({ replacement, outcome }))))("late $outcome retains owned recovery without reclaiming $replacement", async ({ replacement, outcome }) => {
      const p = await pendingNote(outcome, false, replacement === "new-sheet");
      const { reader, ui, editor } = p;
      let replacementSheet: any, newOverlay: any, closing: Promise<unknown> | undefined;
      try {
        if (replacement === "new-sheet") {
          const nextEntry = reader._v3Projection.entries.find((item: any) => item.annotationId !== p.entry.annotationId);
          expect(ui.openV3NoteEditor(reader, nextEntry, reader._v3Projection)).toBe(true);
          replacementSheet = ui.NoteSheet.last;
          setNoteEditorDraft(replacementSheet, "new editor raw draft");
        } else if (replacement === "new-overlay") {
          newOverlay = document.createElement("div"); reader.contentEl.append(newOverlay);
          expect(ui.claimV3ReaderOverlay(reader, newOverlay, () => false, "page")).toBe(true);
        } else if (replacement === "new-host") reader.leaf.view = {};
        else if (replacement === "close") { closing = ui.closeV3ReaderHost(reader); await settleReaderUi(); }
        else if (replacement === "book-switch") { reader._v3Token++; reader._v3BookId = "next-book"; }
        else reader.plugin._v3WorkspaceId = "new-workspace";
        const focus = document.activeElement;
        await p.settle();
        const receipt = await p.pending.application;
        if (outcome === "failed") {
          expect(receipt).toMatchObject({ ok: false, error: { code: "failed" } });
          expect(reader.plugin._v3RetainedDrafts.get(p.key)).toMatchObject({ text: p.raw, error: "failed" });
        } else {
          expect(receipt).toMatchObject({ ok: true, value: { kind: "note-updated" } });
          const retained = reader.plugin._v3RetainedDrafts.get(p.key);
          if (retained) expect(retained).toMatchObject({ text: p.raw, committed: true });
        }
        expect(editor._closed).toBe(true);
        expect(document.activeElement).toBe(focus);
        if (replacementSheet) {
          expect(reader._readerUiNoteModal).toBe(replacementSheet);
          expect(reader._readerUiOverlay?.root).toBe(replacementSheet.contentEl);
          expect(replacementSheet._closed).toBe(false);
          expect(replacementSheet.contentEl.querySelector("textarea").value).toBe("new editor raw draft");
          expect([...reader.plugin._v3RetainedDrafts.values()]).toContainEqual(expect.objectContaining({ text: "new editor raw draft", error: "draft" }));
        } else if (newOverlay) expect(reader._readerUiOverlay?.root).toBe(newOverlay);
        if (outcome === "failed" || !["new-sheet", "new-overlay"].includes(replacement)) {
          expect(ui.notices.some((n: any) => n.message.startsWith("Note saved"))).toBe(false);
        }
        await closing;
      } finally { if (replacementSheet) replacementSheet._closeNow(); await p.cleanup(); await closing; }
    });

    it.each(["success", "failed"] as const)("late %s never replaces another host's newer same-note draft", async outcome => {
      const p = await pendingNote(outcome);
      const content = document.createElement("div"); document.body.append(content);
      const nextHost: any = { ...p.reader, contentEl: content, _readerUi: null, _readerUiOverlay: null,
        _readerUiNoteModal: null, _v3Keyboard: null, _v3NoteEditorScopes: new Map(), _v3Token: p.reader._v3Token + 1 };
      nextHost.leaf = { view: nextHost };
      let nextSheet: any;
      try {
        p.reader.leaf.view = nextHost;
        expect(p.ui.openV3NoteEditor(nextHost, p.entry, p.reader._v3Projection)).toBe(true);
        nextSheet = p.ui.NoteSheet.last;
        setNoteEditorDraft(nextSheet, "new host owns this exact raw draft\n");
        const newer = nextHost.plugin._v3RetainedDrafts.get(p.key), focus = document.activeElement;
        await p.settle();
        expect(nextHost.plugin._v3RetainedDrafts.get(p.key)).toBe(newer);
        expect(newer).toMatchObject({ text: "new host owns this exact raw draft\n", error: "draft" });
        expect(nextSheet._closed).toBe(false);
        expect(nextHost._readerUiNoteModal).toBe(nextSheet);
        expect(document.activeElement).toBe(focus);
        expect(p.editor._closed).toBe(true);
        expect(p.apply).toHaveBeenCalledOnce();
      } finally { nextSheet?._closeNow(); content.remove(); await p.cleanup(); }
    });

    it.each(["success", "failed"] as const)("a throwing presentation handoff still joins the real %s application once", async outcome => {
      const p = await pendingNote(outcome, true);
      try {
        await p.settle();
        expect(await p.pending.application).toMatchObject(outcome === "success" ? { ok: true, value: { kind: "note-updated" } }
          : { ok: false, error: { code: "failed" } });
        expect(p.apply).toHaveBeenCalledOnce();
        if (outcome === "failed") expect(p.reader.plugin._v3RetainedDrafts.get(p.key)).toMatchObject({ text: p.raw, error: "failed" });
      } finally { await p.cleanup(); }
    });
  });

  // Keep the established test identity; its actual V3 editor is now the Reader-owned root sheet.
  it.each(["conflict", "failed", "closing"])("retains and restores exact textarea markdown on %s after the real modal trim callback", async (failure) => {
    const { f, ui, reader, flow } = await builtReader(undefined, true);
    const range = document.createRange(); range.selectNodeContents(flow.querySelector("strong")!);
    selectRange(range); expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entry = reader._v3Projection.entries[0];
    ui.openV3NoteEditor(reader, entry, reader._v3Projection);
    const editor = ui.NoteSheet.last;
    const raw = "    indented code\n\n";
    const textarea = editor.contentEl.querySelector("textarea");
    textarea.value = raw; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    if (failure === "conflict") {
      expect(await f.app.bookNotes.patch({ bookId: f.bookId, annotationId: entry.annotationId,
        precondition: { kind: "update", expectedEntryHash: entry.entryHash },
        payload: { operation: "set-note", noteMarkdown: "External revision" } }, context(f.bookId))).toMatchObject({ ok: true });
    } else if (failure === "failed") {
      vi.spyOn(f.session, "apply").mockResolvedValue(errorResult("note-failed", createDomainError("failed", { message: "injected note write" })));
    } else reader._v3Closing = true;
    const onDone = vi.spyOn(editor, "onDone");
    editor.contentEl.querySelector(".obe-setup-btn-primary").click();
    await vi.waitFor(() => expect(editor._submitting).toBe(false));
    if (failure === "closing") {
      expect(onDone).not.toHaveBeenCalled();
      expect(editor.contentEl.querySelector("textarea").value).toBe(raw);
    } else expect(onDone).toHaveBeenCalledWith(raw.trim());
    const draft = reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${entry.annotationId}`);
    expect(draft.text).toBe(raw);
    expect(draft.error).toBe(failure === "closing" ? "draft" : failure);
    reader._v3Closing = false;
    editor._closeNow();
    expect(reader._readerUiNoteModal).toBeNull();
    expect(reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${entry.annotationId}`).text).toBe(raw);
    const clipboard = { writeText: vi.fn(async (_text: string) => undefined) };
    const draftDependencies = { ...ui, beginClipboardWrite, uiText: (key: string) => key };
    const renderDrafts = Function(...Object.keys(draftDependencies),
      `${["invokeV3UiAction", "v3ActionButton", "renderV3RetainedDrafts"].map(functionSource).join("\n")} return renderV3RetainedDrafts;`)(...Object.values(draftDependencies));
    const panel = document.createElement("div");
    document.body.append(panel);
    renderDrafts(reader, panel);
    expect(panel.querySelector(".obe-v3-draft-preview")?.textContent).toBe(raw);
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>("button"));
    const owner = panel.ownerDocument.defaultView!.navigator;
    const original = Object.getOwnPropertyDescriptor(owner, "clipboard");
    Object.defineProperty(owner, "clipboard", { configurable: true, value: clipboard });
    try {
      buttons.find((button) => button.textContent === "Copy draft")!.click();
      await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(raw));
    } finally {
      if (original) Object.defineProperty(owner, "clipboard", original);
      else Reflect.deleteProperty(owner, "clipboard");
    }
    buttons.find((button) => button.textContent === "Restore draft")!.click();
    expect(ui.NoteSheet.last.contentEl.querySelector("textarea").value).toBe(raw);
    await f.session.dispose(context(f.bookId));
  });
  it.each([
    { kind: "page", framesBeforeNavigation: 0, shrink: false },
    { kind: "highlight", framesBeforeNavigation: 0, shrink: false },
    { kind: "backlink", framesBeforeNavigation: 0, shrink: false },
    { kind: "page", framesBeforeNavigation: 2, shrink: false },
    { kind: "highlight", framesBeforeNavigation: 2, shrink: false },
    { kind: "backlink", framesBeforeNavigation: 2, shrink: false },
    { kind: "page", framesBeforeNavigation: 2, shrink: true },
    { kind: "page", framesBeforeNavigation: 2, shrink: false, queued: true },
    { kind: "highlight", framesBeforeNavigation: 2, shrink: false, queued: true },
    { kind: "backlink", framesBeforeNavigation: 2, shrink: false, queued: true },
  ])("preserves latest $kind navigation after $framesBeforeNavigation frames (shrink=$shrink, queued=$queued) through real rebuild without layout saves", async ({ kind, framesBeforeNavigation, shrink, queued }) => {
    const { f, ui, reader } = await builtReader();
    const pager = reader.pager;
    pager.jumpTo(1);
    const sourceRange = document.createRange(); sourceRange.selectNodeContents(pager.flow.querySelector("strong"));
    const selection = ui.v3SelectionFromRange(reader, sourceRange);
    const captured = await f.session.captureLocator(selection, context(f.bookId));
    if (!captured.ok) throw new Error(JSON.stringify(captured));
    let locatorLeft = 2700;
    const save = vi.fn();
    const names = ["v3NavigationRecord", "navigateV3ReaderHost", "showV3NavigationChrome", "navigateV3ReaderLocator", "applyV3LocatorResolution",
      "jumpV3ReaderSection", "buildV3ReaderPages", "repaginateV3ReaderHost"];
    const deps = { ...ui, reflowDestination, window, console, buildSectionTextMap, EPUB_TEXT_NORMALIZATION,
      rangeForEpubTextLocation: (...args: Parameters<typeof rangeForEpubTextLocation>) => {
        const range = rangeForEpubTextLocation(...args);
        const rect = { left: locatorLeft, right: locatorLeft + 1, top: 0, bottom: 10, width: 1, height: 10,
          x: locatorLeft, y: 0, toJSON() {} };
        return range && Object.assign(range, { getClientRects: () => [rect], getBoundingClientRect: () => rect });
      },
      suppressV3ProgrammaticScroll: (_reader: unknown, action: () => void) => action(),
      updateV3ReaderPageUI: vi.fn(), buildV3ReaderTocPanel: vi.fn(), scheduleV3ReadingPositionSave: save,
    };
    const navigation = Function(...Object.keys(deps), `${names.map(functionSource).join("\n")} return {${names.join(",")}};`)(...Object.values(deps));
    const frames: FrameRequestCallback[] = [];
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => { frames.push(callback); return frames.length; });
    let finished = false;
    const firstReflow = navigation.repaginateV3ReaderHost(reader);
    const pending = Promise.all([firstReflow, ...(queued ? [navigation.repaginateV3ReaderHost(reader)] : [])])
      .then(() => { finished = true; });
    const settleMicrotasks = async () => { for (let count = 0; count < 20; count += 1) await Promise.resolve(); };
    await settleMicrotasks();
    // Probe both the early detached old flow and the new STYLE/SECTION/end flow after measurement.
    for (let frame = 0; frame < framesBeforeNavigation; frame += 1) { expect(frames.length).toBeGreaterThan(0); frames.shift()!(0); await settleMicrotasks(); }
    expect(finished).toBe(false);
    expect(pager.flow.querySelector(".obe-end")).not.toBeNull();
    if (kind === "page") {
      navigation.navigateV3ReaderHost(reader, "next"); navigation.navigateV3ReaderHost(reader, "next");
    } else {
      expect(await navigation.navigateV3ReaderLocator(reader, captured.value,
        kind === "highlight" ? { reason: "highlight" } : {})).toMatchObject({ ok: true });
    }
    expect(pager.spread).toBe(3);
    const savesDuringNavigation = save.mock.calls.length;
    expect(savesDuringNavigation).toBe(kind === "page" ? 2 : kind === "highlight" ? 1 : 0);
    // The completed layout gives the semantic locator a new page; numeric page navigation stays on page 3.
    locatorLeft = 3600;
    if (shrink) pager.flow.querySelector(".obe-end").dataset.testEndLeft = "1800";
    for (let attempt = 0; attempt < 100 && !finished; attempt += 1) {
      const frame = frames.shift(); if (frame) frame(0);
      await settleMicrotasks();
    }
    expect(finished).toBe(true);
    await pending;
    expect(pager.total).toBe(shrink ? 3 : 5);
    expect(pager.spread).toBe(shrink ? 2 : kind === "page" ? 3 : 4);
    expect(save).toHaveBeenCalledTimes(savesDuringNavigation);
    await f.session.dispose(context(f.bookId));
  });

  it("captures rendered ranges, protects external note edits, applies color/removal, and retains/retries state drafts", async () => {
    installDomHelpers(); installLayout();
    const f = await fixture();
    const ui = uiFunctions();
    const sections = f.opened.value.publication.content!();
    const contentEl = document.createElement("div"), areaEl = document.createElement("div"), flow = document.createElement("div");
    renderG2Content(flow, sections);
    contentEl.append(areaEl); areaEl.append(flow); document.body.append(contentEl);
    expect(flow.textContent).toContain("Beta");
    const reader: any = {
      plugin: { app: {}, settings, _v3RetainedDrafts: new Map() }, app: {}, _v3Token: 1, _v3BookId: f.bookId,
      contentEl, _v3Session: f.session, _v3ActionsEnabled: true, areaEl, pager: {
        flow, scrollMode: false, spread: 0, cols: 1, sw: 900, clip: areaEl,
        currentBlockIndex: () => 0, blockEl: () => flow.querySelector("p"),
      }, _v3Sections: sections, _v3Publication: f.opened.value.publication, _v3NavigationEntries: f.opened.value.publication.navigation().entries,
      _v3HighlightsPanel: document.createElement("div"),
      _v3Status: { hidden: true, setText: vi.fn() },
       _v3PendingCreationIds: new Map(),
    };
    installFixtureReaderUi(reader, ui);
    const selectText = (selector: string) => {
      const target = flow.querySelector(selector);
      if (!target) throw new Error(`missing rendered target ${selector}`);
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = document.getSelection()!;
      selection.removeAllRanges(); selection.addRange(range);
    };
    const projection = async () => {
      const result = await f.session.queryBook(context(f.bookId));
      if (!result.ok) throw new Error(JSON.stringify(result));
      reader._v3Projection = result.value;
      return result.value;
    };
    const highlighted = async (selector: string, openNote = false) => {
      selectText(selector);
      expect(document.getSelection()?.toString()).not.toBe("");
      const created = await ui.createV3HighlightFromSelection(reader, openNote);
      expect(created, `${reader._v3StatusKey}: ${(reader._v3StatusArgs || []).join(",")}`).toBe(true);
      const current = await projection();
      const entry = current.entries.find((item: any) => item.state === "consistent");
      if (!entry) throw new Error("highlight create returned without a consistent projection entry");
      expect(flow.querySelector(`[data-hl-id="${entry.annotationId}"]`)).not.toBeNull();
      return entry;
    };

    const first = await highlighted("strong");
    ui.openV3NoteEditor(reader, first, reader._v3Projection);
    let editor = ui.NoteSheet.last;
    setNoteEditorDraft(editor, "Local **note**");
    expect(await editor.onDone("Local **note**")).toBe(true);
    editor._closeNow();
    let current = await projection();
    let liveFirst = requiredEntry(current, first.annotationId);
    expect(liveFirst).toMatchObject({ noteMarkdown: "Local **note**", entryHash: expect.stringMatching(/^sha256:/) });

    const external = await f.app.bookNotes.load(f.bookId, context(f.bookId));
    if (!external.ok) throw new Error(JSON.stringify(external));
    const externalHash = external.value.units.find((item) => item.annotationId === first.annotationId)!.entryHash;
    expect(await f.app.bookNotes.patch({ bookId: f.bookId, annotationId: first.annotationId,
      precondition: { kind: "update", expectedEntryHash: externalHash },
      payload: { operation: "set-note", noteMarkdown: "External **revision**" } }, context(f.bookId))).toMatchObject({ ok: true });
    ui.openV3NoteEditor(reader, liveFirst, current);
    editor = ui.NoteSheet.last;
    setNoteEditorDraft(editor, "Local draft must survive");
    expect(await editor.onDone("Local draft must survive")).toBe(false);
    editor._closeNow();
    expect(reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${first.annotationId}`)).toMatchObject({ text: "Local draft must survive" });
    current = await projection();
    liveFirst = requiredEntry(current, first.annotationId);
    expect(liveFirst.noteMarkdown).toBe("External **revision**");
    ui.openV3NoteEditor(reader, liveFirst, current, reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${first.annotationId}`));
    editor = ui.NoteSheet.last;
    reader._v3Closing = true;
    expect(await editor.onDone(null)).toBe(true);
    editor._closeNow();
    expect(reader.plugin._v3RetainedDrafts.get(`note:${f.bookId}:${first.annotationId}`)).toMatchObject({ text: "Local draft must survive" });
    reader._v3Closing = false;
    // Discard behavior is covered through the real Modal button path above; this API-focused check
    // only removes the in-memory fixture draft so it cannot imply that an ordinary close discards it.
    ui.clearV3Draft(reader, "note", f.bookId, first.annotationId);

    expect(await ui.changeV3HighlightColor(reader, liveFirst, "blue")).toBe(true);
    current = await projection();
    liveFirst = requiredEntry(current, first.annotationId);
    expect(liveFirst.color).toBe("blue");
    expect(await ui.removeV3Note(reader, liveFirst)).toBe(true);
    current = await projection();
    liveFirst = requiredEntry(current, first.annotationId);
    expect(liveFirst).toMatchObject({ state: "consistent", noteMarkdown: null });
    expect(await ui.removeV3Highlight(reader, liveFirst, false)).toBe(true);
    current = await projection();
    expect(current.entries.some((item: any) => item.annotationId === first.annotationId)).toBe(false);

    const second = await highlighted("p:nth-of-type(2)");
    ui.openV3NoteEditor(reader, second, reader._v3Projection);
    editor = ui.NoteSheet.last;
    setNoteEditorDraft(editor, "Attached note");
    expect(await editor.onDone("Attached note")).toBe(true);
    editor._closeNow();
    current = await projection();
    const liveSecond = requiredEntry(current, second.annotationId);
    const applied = vi.spyOn(f.session, "apply");
    expect(await ui.removeV3Highlight(reader, liveSecond, false)).toBe(false);
    expect(applied).not.toHaveBeenCalled();
    expect(await ui.removeV3Highlight(reader, liveSecond, true)).toBe(true);
    const removedBook = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
    expect(removedBook).toMatchObject({ ok: true, value: { annotations: [], tombstones: expect.arrayContaining([
      expect.objectContaining({ annotationId: second.annotationId, status: "finalized" }),
    ]) } });
    applied.mockRestore();

    reader._v3Projection = await projection();
    const session = f.session;
    const navigationToken = session.recordNavigation("explicit");
    const record = { session, generation: session.currentGeneration, navigationToken,
      intent: { hostToken: reader._v3Token, intentToken: reader._v3IntentToken }, hostToken: reader._v3Token, reason: "page" };
    const digest = vi.spyOn(crypto.subtle, "digest");
    const savedStateTickets = observeBufferedStateTickets(session);
    try {
      expect(await ui.saveV3ReadingPosition(reader, record)).toBe("buffered");
      const settled = await flushBufferedStateTickets(session, reader, savedStateTickets);
      expect(settled.tickets).toHaveLength(1);
      expect(settled.tickets[0]).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
      expect(["committed", "committed-cleanup-pending"]).toContain((settled.tickets[0] as any).value.kind);
      expect(settled.positions).toEqual([true]);
    } finally { savedStateTickets.restore(); }
    expect(digest).not.toHaveBeenCalled();
    expect(await session.queryReadingState(context(f.bookId))).toMatchObject({ ok: true, value: { revision: 1, resume: { locator: { href: "OPS/chapter.xhtml" } } } });
    digest.mockRestore();

    let failedWrites = 0;
    f.vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "state-activate" && call.path.endsWith(`/states/${f.bookId}.json`)) {
        failedWrites += 1;
        return createDomainError("failed", { message: "injected UI state save failure" });
      }
    };
    const failedToken = session.recordNavigation("explicit");
    const failedRecord = { ...record, navigationToken: failedToken,
      intent: { hostToken: reader._v3Token, intentToken: reader._v3IntentToken } };
    const failedStateTickets = observeBufferedStateTickets(session);
    try {
      expect(await ui.saveV3ReadingPosition(reader, failedRecord)).toBe("buffered");
      const settled = await flushBufferedStateTickets(session, reader, failedStateTickets, false);
      expect(settled.tickets).toHaveLength(1);
      expect(settled.tickets[0]).toMatchObject({ ok: false, error: { code: "failed" } });
      expect(settled.positions).toEqual([false]);
    } finally { failedStateTickets.restore(); }
    expect(failedWrites).toBeGreaterThan(0);
    expect(session.readingStateDraft).toMatchObject({ bookId: f.bookId, patch: { payload: { expectedRevision: 1 } } });
    expect(reader.plugin._v3RetainedDrafts.get(`reading-state:${f.bookId}`)).toMatchObject({ kind: "reading-state" });
    f.vault.hook = undefined;
    const failedStateWrite = f.session.pendingWrites.find((write) => write.kind === "reading-state" && write.phase === "failed");
    expect(failedStateWrite).toBeDefined();
    expect(f.session.discardPendingWrite(failedStateWrite!.sequence, context(f.bookId))).toMatchObject({ ok: true });
    expect(await session.flushReadingState(context(f.bookId))).toMatchObject({ ok: true, value: { revision: 2 } });
    ui.clearV3Draft(reader, "reading-state", f.bookId);
    expect(await session.queryReadingState(context(f.bookId))).toMatchObject({ ok: true, value: { revision: 2 } });

    f.vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "state-activate" && call.path.endsWith(`/states/${f.bookId}.json`)) {
        failedWrites += 1;
        return createDomainError("failed", { message: "injected close flush failure" });
      }
    };
    const closeToken = session.recordNavigation("explicit");
    const closeRecord = { ...record, navigationToken: closeToken,
      intent: { hostToken: reader._v3Token, intentToken: reader._v3IntentToken } };
    const closeStateTickets = observeBufferedStateTickets(session);
    try {
      expect(await ui.saveV3ReadingPosition(reader, closeRecord)).toBe("buffered");
      const settled = await flushBufferedStateTickets(session, reader, closeStateTickets, false);
      expect(settled.tickets).toHaveLength(1);
      expect(settled.tickets[0]).toMatchObject({ ok: false, error: { code: "failed" } });
      expect(settled.positions).toEqual([false]);
    } finally { closeStateTickets.restore(); }
    expect(await ui.closeV3ReaderHost(reader)).toBeUndefined();
    expect(reader._v3Session).toBeNull();
    expect(reader.plugin._v3RetainedDrafts.get(`reading-state:${f.bookId}`)).toMatchObject({ kind: "reading-state", patch: { payload: { expectedRevision: 2 } } });
    f.vault.hook = undefined;
    expect(await f.app.readerDataService.loadReadingState(f.bookId, context(f.bookId))).toMatchObject({ ok: true, value: { revision: 2 } });

    const restartedInput = createV3Runtime("restart-ui", { v3DataEnabled: true }, createV3CompositionInput(f.vault, platform));
    if (!restartedInput.ok || !restartedInput.value.enabled) throw new Error(JSON.stringify(restartedInput));
    expect(await restartedInput.value.application.readerDataService.initialize(context())).toMatchObject({ ok: true });
    const restarted = new V3ReaderSession(restartedInput.value.application);
    const opened = await restarted.load(f.bookId, context(f.bookId));
    if (!opened.ok) throw new Error(JSON.stringify(opened));
    const resolve = opened.value.publication.resolveLocator.bind(opened.value.publication);
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((done) => { started = done; });
    const gate = new Promise<void>((done) => { release = done; });
    opened.value.publication.resolveLocator = async (locator, ctx) => { started(); await gate; return resolve(locator, ctx); };
    const restoration = restarted.restoreReadingState(context(f.bookId), { layoutReady: true });
    await entered;
    const explicitNavigation = restarted.recordNavigation("explicit");
    release();
    expect(await restoration).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(restarted.isNavigationCurrent(restarted.currentGeneration, explicitNavigation)).toBe(true);
    expect(await restarted.dispose(context(f.bookId))).toMatchObject({ ok: true });
  });

  it("drains and retains a failed dirty state during book switch without pre-canceling the Session", async () => {
    installDomHelpers();
    const f = await fixture();
    const ui = uiFunctions();
    const sections = f.opened.value.publication.content!();
    const flow = document.createElement("div");
    renderG2Content(flow, sections);
    const text = flow.querySelector("strong")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 1); range.collapse(true);
    const selection = captureV3Selection(flow, sections, range, {
      sourceId: f.bookId, generation: f.session.currentGeneration, purpose: "resume",
    });
    if (!selection) throw new Error("missing typed switch reading-position selector");
    const locator = await f.session.captureLocator(selection, context(f.bookId));
    if (!locator.ok) throw new Error(JSON.stringify(locator));
    expect(f.session.markReadingStateDirty({ payload: {
      expectedRevision: 0, expectedSource: (f.opened.value.data as any).source, reason: "page",
      resume: { locator: locator.value as unknown as JsonObject },
    } }, context(f.bookId))).toMatchObject({ ok: true });

    const order: string[] = [];
    const originalDispose = f.session.dispose.bind(f.session);
    const dispose = vi.spyOn(f.session, "dispose").mockImplementation(async (ctx) => {
      order.push("dispose");
      return originalDispose(ctx);
    });
    const cancel = vi.spyOn(f.session, "cancel");
    f.vault.hook = (call, phase) => phase === "before" && call.method === "state-activate"
      && call.path.endsWith(`/states/${f.bookId}.json`)
      ? createDomainError("failed", { message: "injected switch state write failure" }) : undefined;
    class NextSession {
      currentBookId?: string;
      currentGeneration = 1;
      isCurrent = vi.fn(() => true);
      load = vi.fn(async (_bookId: string, ctx: OperationContext) => {
        order.push("load");
        return errorResult(ctx.operationId, createDomainError("failed", { message: "stop after old Session drained" }));
      });
    }
    const reader: any = {
      app: {}, plugin: { app: {}, settings: { v3DataEnabled: true }, _v3Startup: Promise.resolve(),
        _v3RuntimeState: { application: {} }, _v3RetainedDrafts: new Map() },
      contentEl: document.createElement("div"), containerEl: document.createElement("div"), hlPopup: document.createElement("div"), _v3Token: 4, _v3BookId: f.bookId, _v3Session: f.session, areaEl: { ownerDocument: document,
        empty: vi.fn(), addClass: vi.fn(), removeClass: vi.fn() }, _v3TocPanel: { empty: vi.fn() },
      _v3Status: { setText: vi.fn() }, _v3Projection: null, _v3HighlightsPanel: { empty: vi.fn() },
    };
    reader.leaf = { view: reader };
    const loadingBindings = { ...realV3ReaderLoadingBindings, Notice: class {}, svgIcon: setSdkIcon, renderSvgIcon: setSdkIcon,
      requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn() };
    const open = Function(
      ...Object.keys(loadingBindings),
      "Modal", "nextV3ReaderToken", "resolveV3ReaderLayout", "V3ReaderSession", "g2Context",
      "window", "uiText", "setV3ReaderStatus", "recordV3Diagnostic", "refreshV3ReaderHostLocale", "updateV3ReaderPageUI",
      "buildV3ReaderTocPanel", "closeV3ReaderPanel", "suppressV3ProgrammaticScroll", "updateV3SelectionActions",
      "disposeV3ReaderSession", "retainV3Draft", "refreshV3BookProjection", "applyV3LocatorResolution", "console", "clearFoundIn", "clearV3SemanticReturn",
      "beginV3OpeningEvidence", "recordV3OpeningException", "v3PositionAttemptSettled", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
      "refreshV3ReadingStateCopies", "installV3ReaderKeyboard", "installV3LocalReadingStats",
      `${v3ReaderLoadingAstSources()}\n${functionSource("v3BacklinkRequestOwnsHost")}\n${functionSource("installV3BufferedWriteLifecycle")}\n${functionSource("failV3ReaderOpening")}\n${functionSource("openV3ReaderHost")}; return openV3ReaderHost;`,
    )(
      ...Object.values(loadingBindings),
      class {}, ui.nextV3ReaderToken, ui.resolveV3ReaderLayout, NextSession, ui.g2Context,
      window, ui.uiText || ((key: string) => key), ui.setV3ReaderStatus, vi.fn(), vi.fn(), vi.fn(),
      vi.fn(), vi.fn(), (_reader: unknown, action: () => void) => action(), vi.fn(),
      ui.disposeV3ReaderSession, ui.retainV3Draft, vi.fn(async () => false), vi.fn(), { error: vi.fn() }, vi.fn(), vi.fn(),
      vi.fn(() => null), vi.fn(), ui.v3PositionAttemptSettled, ui.v3BeginStateCopyCanonicalCheck, ui.v3ObserveStateCopyCanonicalResult, ui.refreshV3ReadingStateCopies, ui.installV3ReaderKeyboard, ui.installV3LocalReadingStats,
    );

    await open(reader, "another-book");

    expect(cancel).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: expect.stringContaining("v3-switch") }));
    expect(order).toEqual(["dispose", "load"]);
    expect(reader.plugin._v3RetainedDrafts.get(`reading-state:${f.bookId}`)).toMatchObject({
      kind: "reading-state", patch: { payload: { expectedRevision: 0 } },
    });
    expect(await f.app.readerDataService.loadReadingState(f.bookId, context(f.bookId)))
      .toMatchObject({ ok: true, value: { revision: 0 } });
    expect(reader._v3BookId).toBe("another-book");
    expect(reader._v3Session).toBeInstanceOf(NextSession);
    f.vault.hook = undefined;
  });
});


describe("G3 local persisted color receipt", () => {
  async function readerWithTwoStoredHighlights() {
    const built = await builtReader();
    for (const selector of ["strong", "p:nth-of-type(2)"]) {
      const target = built.flow.querySelector(selector);
      if (!target) throw new Error(`missing ${selector}`);
      const range = document.createRange(); range.selectNodeContents(target); selectRange(range);
      expect(await built.ui.createV3HighlightFromSelection(built.reader)).toBe(true);
    }
    expect(await built.ui.refreshV3BookProjection(built.reader)).toBe(true);
    expect(built.reader._v3Projection.entries).toHaveLength(2);
    return built;
  }

  it.each(["no-event", "exact-own-event"] as const)("updates only the target from a real receipt without a presentation query (%s)", async mode => {
    const { f, ui, reader, flow } = await readerWithTwoStoredHighlights();
    const [target, unrelated] = reader._v3Projection.entries;
    const beforeProjection = reader._v3Projection;
    const beforeSnapshot = JSON.stringify(beforeProjection);
    const beforeMarks = new Map(Array.from(flow.querySelectorAll<HTMLElement>("[data-obe-v3-highlight]"))
      .map(mark => [mark.getAttribute("data-obe-v3-highlight"), { mark, color: mark.getAttribute("data-obe-hl-color") }]));
    const query = vi.spyOn(f.session, "queryBook");
    const captures = vi.spyOn(f.session, "captureLocator");
    const buffer = f.session.bufferMutation.bind(f.session);
    const buffered = vi.spyOn(f.session, "bufferMutation").mockImplementation((command, operation) => {
      const accepted = buffer(command, operation);
      if (mode !== "exact-own-event" || !accepted.ok || command.kind !== "set-color") return accepted;
      const completion = accepted.value.completion.then(async settled => {
        if (!settled.ok || settled.value.kind !== "color-updated" || !settled.value.book || !settled.value.noteHash) return settled;
        const oldCoverage = reader._v3Projection.coverage;
        if (!oldCoverage) return settled;
        const coverage = { ...oldCoverage, bookHash: await projectionBookHash(settled.value.book), noteHash: settled.value.noteHash };
        const state = reader._v3MutationStates.get(f.session);
        if (!state) throw new Error("color mutation state disappeared before its own event was acknowledged");
        reader._v3HighlightNotificationCoverage = coverage;
        reader._v3HighlightNotificationVersion = (reader._v3HighlightNotificationVersion || 0) + 1;
        ui.queueV3ProjectionRefresh(state, { payload: { kind: "refreshed", coverage } });
        return settled;
      });
      return { ...accepted, value: { ...accepted.value, completion } };
    });
    try {
      expect(await ui.changeV3HighlightColor(reader, target, "blue")).toBe(true);
      expect(query).not.toHaveBeenCalled();
      expect(captures).not.toHaveBeenCalled();
      expect(buffered).toHaveBeenCalledOnce();
      const command = buffered.mock.calls[0]![0];
      expect(command).toMatchObject({ kind: "set-color", bookId: f.bookId, annotationId: target.annotationId,
        payload: { expectedEntryHash: target.entryHash, expectedRevision: beforeProjection.book.revision,
          expectedBookHash: beforeProjection.coverage.bookHash } });
      expect(command.payload).not.toHaveProperty("expectedDocument");
      expect(JSON.stringify(beforeProjection)).toBe(beforeSnapshot);
      expect(reader._v3Projection).not.toBe(beforeProjection);
      expect(reader._v3Projection.entries.find((item: any) => item.annotationId === target.annotationId))
        .toMatchObject({ color: "blue", entryHash: target.entryHash });
      expect(reader._v3Projection.book.revision).toBeGreaterThan(beforeProjection.book.revision);
      const afterTargetMark = flow.querySelector<HTMLElement>(`[data-obe-v3-highlight="${target.annotationId}"]`);
      const afterUnrelatedMark = flow.querySelector<HTMLElement>(`[data-obe-v3-highlight="${unrelated.annotationId}"]`);
      expect(afterTargetMark).toBe(beforeMarks.get(target.annotationId)?.mark);
      expect(afterTargetMark?.getAttribute("data-obe-hl-color")).toBe("blue");
      expect(afterTargetMark?.hasAttribute("data-obe-v3-pending-color")).toBe(false);
      expect(afterUnrelatedMark).toBe(beforeMarks.get(unrelated.annotationId)?.mark);
      expect(afterUnrelatedMark?.getAttribute("data-obe-hl-color")).toBe(beforeMarks.get(unrelated.annotationId)?.color);
      const saved = await f.app.readerDataService.loadBook(f.bookId, context(f.bookId));
      expect(saved).toMatchObject({ ok: true, value: { annotations: expect.arrayContaining([
        expect.objectContaining({ annotationId: target.annotationId, color: "blue" }),
        expect.objectContaining({ annotationId: unrelated.annotationId, color: unrelated.color }),
      ]) } });
    } finally { buffered.mockRestore(); await f.session.dispose(context(f.bookId)); }
  });

  it("falls back to the full-read path when a concurrent notification has mixed coverage", async () => {
    const { f, ui, reader } = await readerWithTwoStoredHighlights();
    const target = reader._v3Projection.entries[0];
    const query = vi.spyOn(f.session, "queryBook");
    const buffer = f.session.bufferMutation.bind(f.session);
    const buffered = vi.spyOn(f.session, "bufferMutation").mockImplementation((command, operation) => {
      const accepted = buffer(command, operation);
      if (!accepted.ok || command.kind !== "set-color") return accepted;
      const completion = accepted.value.completion.then(settled => {
        if (settled.ok && settled.value.kind === "color-updated") {
          const state = reader._v3MutationStates.get(f.session);
          if (!state) throw new Error("color mutation state disappeared before its mixed event");
          reader._v3HighlightNotificationCoverage = null;
          reader._v3HighlightNotificationVersion = (reader._v3HighlightNotificationVersion || 0) + 1;
          ui.queueV3ProjectionRefresh(state, { payload: { kind: "diagnostic" } });
        }
        return settled;
      });
      return { ...accepted, value: { ...accepted.value, completion } };
    });
    try {
      expect(await ui.changeV3HighlightColor(reader, target, "green")).toBe(true);
      expect(query).toHaveBeenCalledOnce();
      expect(reader._v3Projection.entries.find((item: any) => item.annotationId === target.annotationId).color).toBe("green");
    } finally { buffered.mockRestore(); await f.session.dispose(context(f.bookId)); }
  });

  it("uses fresh current evidence when the display proof is missing", async () => {
    const { f, ui, reader } = await readerWithTwoStoredHighlights();
    const target = reader._v3Projection.entries[0];
    reader._v3HighlightPaintProof = null;
    const query = vi.spyOn(f.session, "queryBook");
    try {
      expect(await ui.changeV3HighlightColor(reader, target, "green")).toBe(true);
      expect(query).toHaveBeenCalledTimes(2);
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  it("resyncs rather than replaying a color click after its service prestate is stale", async () => {
    const { f, ui, reader } = await readerWithTwoStoredHighlights();
    const target = reader._v3Projection.entries[0];
    const before = reader._v3Projection;
    expect(await f.session.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: target.annotationId, color: "green", expectedRevision: before.book.revision,
      expectedBookHash: before.coverage.bookHash, expectedEntryHash: target.entryHash }), context(f.bookId)))
      .toMatchObject({ ok: true, value: { kind: "color-updated", color: "green" } });
    const query = vi.spyOn(f.session, "queryBook");
    try {
      expect(await ui.changeV3HighlightColor(reader, target, "blue")).toBe(false);
      expect(query).toHaveBeenCalledOnce();
      expect(reader._v3Projection.entries.find((item: any) => item.annotationId === target.annotationId)?.color).toBe("green");
    } finally { await f.session.dispose(context(f.bookId)); }
  });
});


describe("G4 bounded coverage queue and owned-read acknowledgement", () => {
  const proof = { kind: "book-notes-v1", bookId: "12345678-1234-4234-8234-123456789abc", workspaceId: "proof-workspace", notePath: "ob-ebook/notes/proof.md",
    bookHash: `sha256:${"a".repeat(64)}`, noteHash: `sha256:${"b".repeat(64)}` };
  it.each(["unknown", "missing", "diagnostic", "application", "different", "absent", "malformed", "workspace", "path", "nested"])("keeps %s sticky between matching notifications", mode => {
    const ui = uiFunctions(), state: any = { depth: 1, refreshQueued: false };
    const same = { bookId: proof.bookId, payload: { kind: "refreshed", coverage: proof } };
    ui.queueV3ProjectionRefresh(state, same); expect(state.queuedCoverage).toEqual(proof);
    let event: any = { bookId: proof.bookId, payload: { kind: "refreshed", coverage: proof } };
    if (mode === "unknown") event.payload.kind = "unknown";
    if (mode === "missing" || mode === "diagnostic") event.payload.kind = mode;
    if (mode === "application") event.payload.kind = "source-verified";
    if (mode === "different") event.payload.coverage = { ...proof, noteHash: `sha256:${"c".repeat(64)}` };
    if (mode === "absent") delete event.payload.coverage;
    if (mode === "malformed") event.payload.coverage = { ...proof, noteHash: "invalid" };
    if (mode === "workspace") event.payload.coverage = { ...proof, workspaceId: "other" };
    if (mode === "path") event.payload.coverage = { ...proof, notePath: "ob-ebook/notes/other.md" };
    ui.queueV3ProjectionRefresh(state, mode === "nested" ? undefined : event);
    ui.queueV3ProjectionRefresh(state, same);
    expect(state.refreshQueued).toBe(true); expect(state.queuedCoverage).toBeNull();
    expect(Object.keys(state).sort()).toEqual(["depth", "queuedCoverage", "refreshQueued"]);
  });
  it("copies a single bounded proof and never treats two absent proofs as matching", () => {
    const ui = uiFunctions(), state: any = { depth: 1, refreshQueued: false }, value = structuredClone(proof);
    ui.queueV3ProjectionRefresh(state, { payload: { kind: "refreshed", coverage: value } }); value.workspaceId = "changed";
    expect(state.queuedCoverage).toEqual(proof);
    for (let index = 0; index < 1000; index++) ui.queueV3ProjectionRefresh(state, { payload: { kind: "refreshed", coverage: proof } });
    expect(state.queuedCoverage).toEqual(proof); expect(Object.keys(state).length).toBe(3);
  });
  it.each(["same", "owner", "session", "generation", "request", "state", "failed", "cancelled", "continuation", "no-proof", "different"])("acknowledges only an actual owned fresh read (%s)", async mode => {
    const { f, ui, reader } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(reader.pager.flow.querySelector("strong"));
    selectRange(range); reader._onSelectionCheck();
    expect(reader._pendingSel?.v3Snapshot).toBeDefined();
    const created = await reader._applyPopupColor("yellow");
    expect(created).toMatchObject({ status: "saved", renderStatus: "rendered" });
    const snapshot = await f.session.queryBook(context(f.bookId)); if (!snapshot.ok || !snapshot.value.coverage) throw Error("No actual read coverage");
    const state: any = { depth: 1, refreshQueued: true, queuedCoverage: structuredClone(snapshot.value.coverage) };
    reader._v3MutationStates = new Map([[f.session, state]]); let current = true;
    vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
      if (mode === "owner") reader.leaf = { view: {} };
      if (mode === "session") reader._v3Session = Object.create(f.session);
      if (mode === "generation") f.session.cancel();
      if (mode === "request") reader._v3ProjectionRequest++;
      if (mode === "state") reader._v3MutationStates.set(f.session, { depth: 1, refreshQueued: true });
      if (mode === "continuation") current = false;
      if (mode === "failed" || mode === "cancelled") return errorResult(ctx.operationId, createDomainError(mode));
      if (mode === "different") state.queuedCoverage.noteHash = `sha256:${"c".repeat(64)}`;
      if (mode === "no-proof") { const { coverage: _coverage, ...projection } = snapshot.value; return { ...snapshot, value: projection }; }
      return structuredClone(snapshot);
    });
    const originalSession = reader._v3Session;
    try {
      await ui.refreshV3BookProjection(reader, reader._v3Token, f.session, () => current, state);
      expect(state.refreshQueued).toBe(mode !== "same");
    } finally { reader._v3Session = originalSession; await f.session.dispose(context(f.bookId)); }
  });
  it("an old finally cannot delete a newer state installed for the same session", async () => {
    const { f, ui, reader } = await builtReader(), replacement = { depth: 7, refreshQueued: true };
    useLegacyMutationSeam(f.session);
    vi.spyOn(f.session, "apply").mockImplementation(async (_command, ctx) => {
      reader._v3MutationStates.set(f.session, replacement);
      return { ok: true, operationId: ctx.operationId, value: { kind: "color-updated", bookId: f.bookId,
        annotationId: "11111111-1234-4234-8234-123456789abc", color: "green", revision: 0 } };
    });
    await ui.applyV3Mutation(reader, f.session, { kind: "set-color", bookId: f.bookId,
      annotationId: "11111111-1234-4234-8234-123456789abc", color: "green", expectedRevision: 0 }, "state-identity-probe");
    expect(reader._v3MutationStates.get(f.session)).toBe(replacement); expect(replacement.depth).toBe(7);
    await f.session.dispose(context(f.bookId));
  });
});


describe("G4 scoped projection refresh lifecycle", () => {
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }

  it("aborts only the superseded Reader query, not another same-book Reader or a direct Save query", async () => {
    const { f, ui, reader } = await builtReader();
    const held = gate(), contexts: OperationContext[] = [];
    const query = f.session.queryBook.bind(f.session);
    const projection = await query(context(f.bookId));
    const other: any = { ...reader, _v3ProjectionRefresh: null, _v3ProjectionRequest: 0 };
    other.leaf = { view: other }; reader.leaf = { view: reader };
    const spy = vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
      contexts.push(ctx); await held.promise; return projection;
    });
    const first = ui.refreshV3BookProjection(reader);
    const parallel = ui.refreshV3BookProjection(other);
    const saveContext = context(f.bookId);
    const save = f.session.queryBook(saveContext);
    const latest = ui.refreshV3BookProjection(reader);
    try {
      expect(contexts).toHaveLength(4);
      expect(contexts.map(ctx => ctx.signal.aborted)).toEqual([true, false, false, false]);
      const latestScope = reader._v3ProjectionRefresh;
      held.release();
      expect(await first).toBe(false);
      expect(reader._v3ProjectionRefresh).toBe(latestScope);
      expect(await latest).toBe(true);
      expect(await parallel).toBe(true);
      expect(await save).toBe(projection);
      expect(saveContext.signal.aborted).toBe(false);
    } finally {
      held.release(); await Promise.all([first, latest, parallel, save]); spy.mockRestore();
      await f.session.dispose(context(f.bookId));
    }
  });

  it.each(["token", "close"] as const)("cancels the projection on %s without cancelling accepted position saves", async mode => {
    const { f, ui, reader } = await builtReader();
    const held = gate(), positions = gate();
    const projection = { ok: true as const, value: reader._v3Projection, operationId: "held-projection" };
    let queryContext!: OperationContext;
    vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
      queryContext = ctx; await held.promise; return projection;
    });
    const cancel = vi.spyOn(f.session, "cancel");
    const dispose = vi.spyOn(f.session, "dispose");
    reader._v3PendingPositionSaves = positions.promise;
    const pending = ui.refreshV3BookProjection(reader);
    let closing: Promise<void> | undefined;
    try {
      if (mode === "token") ui.nextV3ReaderToken(reader);
      else closing = ui.closeV3ReaderHost(reader);
      expect(queryContext.signal.aborted).toBe(true);
      expect(reader._v3ProjectionRefresh).toBeNull();
      expect(cancel).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      positions.release(); held.release();
      expect(await pending).toBe(false);
      await closing;
    } finally {
      positions.release(); held.release(); await pending; await closing;
      await f.session.dispose(context(f.bookId));
    }
  });

  it("keeps loading pending for the latest refresh and its successor, ignoring older completion", async () => {
    const { f, ui, reader } = await builtReader();
    reader.leaf = { view: reader }; reader.plugin.settings = { ...reader.plugin.settings, v3DataEnabled: true };
    const firstGate = gate(), nextGate = gate();
    const projection = { ok: true as const, value: reader._v3Projection, operationId: "held-projection" };
    let calls = 0;
    vi.spyOn(f.session, "queryBook").mockImplementation(async () => {
      await (++calls === 1 ? firstGate.promise : nextGate.promise); return projection;
    });
    const disposed = vi.fn();
    const owner: any = { routed: false, reader, plugin: reader.plugin, bookId: f.bookId,
      token: reader._v3Token, session: f.session, generation: f.session.currentGeneration,
      hostReady: true, targetReady: true, ui: { dispose: disposed } };
    reader._v3Loading = owner;
    const first = ui.refreshV3BookProjection(reader);
    let settled = false;
    const finishing = ui.finishV3ReaderLoading(owner).then(() => { settled = true; });
    const latest = ui.refreshV3BookProjection(reader);
    try {
      firstGate.release(); await first;
      await Promise.resolve(); await Promise.resolve();
      expect(settled).toBe(false); expect(disposed).not.toHaveBeenCalled();
      nextGate.release(); expect(await latest).toBe(true); await finishing;
      expect(disposed).toHaveBeenCalledOnce(); expect(reader._v3Loading).toBeNull();
    } finally {
      firstGate.release(); nextGate.release(); await Promise.all([first, latest, finishing]);
      await f.session.dispose(context(f.bookId));
    }
  });

  it("allows recovery to adopt the synchronously claimed projection request before the query resumes", async () => {
    const { f, ui, reader } = await builtReader();
    const query = vi.spyOn(f.session, "queryBook");
    let expected = reader._v3ProjectionRequest;
    const pending = ui.refreshV3BookProjection(reader, reader._v3Token, f.session,
      () => reader._v3ProjectionRequest === expected);
    expected = reader._v3ProjectionRequest;
    try {
      expect(await pending).toBe(true); expect(query).toHaveBeenCalledOnce();
    } finally { await f.session.dispose(context(f.bookId)); }
  });

  function loadingOwner(reader: any, ui: any) {
    reader.leaf = { view: reader };
    reader.plugin.settings = { ...reader.plugin.settings, v3DataEnabled: true };
    const owner: any = { routed: false, reader, plugin: reader.plugin, bookId: reader._v3BookId,
      token: reader._v3Token, session: reader._v3Session, generation: reader._v3Session.currentGeneration,
      hostReady: true, targetReady: true, ui: { dispose: vi.fn(), fail: vi.fn(), setRetryable: vi.fn() } };
    reader._v3Loading = owner;
    expect(ui.v3ReaderLoadingIsCurrent(owner)).toBe(true);
    return owner;
  }

  it.each([false, true])("retires an obsolete held paint before it settles and consumes its late rejection=%s", async rejectLate => {
    const { f, ui, reader, section } = await builtReader();
    const range = document.createRange(); range.selectNodeContents(section.querySelector("strong")!); selectRange(range);
    expect(await ui.createV3HighlightFromSelection(reader)).toBe(true);
    const entered = gate(), held = gate();
    const capture = f.session.captureLocator.bind(f.session);
    let calls = 0, oldSettled = false, lateReturned = false;
    vi.spyOn(f.session, "captureLocator").mockImplementation(async (...args) => {
      const result = await capture(...args);
      if (++calls === 1) {
        entered.release(); await held.promise; lateReturned = true;
        if (rejectLate) throw new Error("controlled obsolete paint rejection");
      }
      return result;
    });
    const owner = loadingOwner(reader, ui);
    const old = ui.refreshV3BookProjection(reader).then((value: boolean) => { oldSettled = true; return value; });
    await entered.promise;
    const finishing = ui.finishV3ReaderLoading(owner);
    const latest = ui.refreshV3BookProjection(reader);
    try {
      expect(await latest).toBe(true);
      const latestScope = reader._v3ProjectionRefresh;
      await vi.waitFor(() => {
        expect(oldSettled).toBe(true); expect(owner.ui.dispose).toHaveBeenCalledOnce();
      });
      expect(lateReturned).toBe(false); expect(await old).toBe(false); await finishing;
      expect(reader._v3PaintedAnnotationIds.size).toBe(1);
      held.release(); await vi.waitFor(() => expect(lateReturned).toBe(true));
      expect(reader._v3ProjectionRefresh).toBe(latestScope);
      expect(reader._v3PaintedAnnotationIds.size).toBe(1);
      expect(owner.ui.fail).not.toHaveBeenCalled();
    } finally {
      held.release(); await Promise.all([old, latest, finishing]); await f.session.dispose(context(f.bookId));
    }
  });

  it.each(["typed", "exception"] as const)("settles the latest %s query failure with the existing readable-book policy", async mode => {
    const { f, ui, reader } = await builtReader();
    const held = gate();
    const error = createDomainError("failed", { message: "controlled projection failure" });
    vi.spyOn(f.session, "queryBook").mockImplementation(async ctx => {
      await held.promise;
      if (mode === "exception") throw new Error(error.message);
      return errorResult(ctx.operationId, error);
    });
    const owner = loadingOwner(reader, ui);
    const pending = ui.refreshV3BookProjection(reader);
    const finishing = ui.finishV3ReaderLoading(owner);
    try {
      expect(owner.ui.dispose).not.toHaveBeenCalled();
      held.release(); expect(await pending).toBe(false); await finishing;
      expect(owner.ui.dispose).toHaveBeenCalledOnce(); expect(owner.ui.fail).not.toHaveBeenCalled();
      expect(reader._v3StatusKey).toBe("Could not refresh highlights: {0}");
      if (mode === "typed") {
        expect(reader._v3QueryError).toBe(error); expect(reader._v3ActionsEnabled).toBe(false);
      }
    } finally { held.release(); await pending; await finishing; await f.session.dispose(context(f.bookId)); }
  });

  it("does not turn an unexpected latest refresh exception into loading success", async () => {
    const { f, ui, reader } = await builtReader();
    const held = gate(), error = new Error("controlled unexpected projection exception");
    const projection = { ok: true as const, value: reader._v3Projection, operationId: "held-projection" };
    vi.spyOn(f.session, "queryBook").mockImplementation(async () => { await held.promise; return projection; });
    Object.defineProperty(reader, "_v3BookDocument", { configurable: true, set() { throw error; } });
    const owner = loadingOwner(reader, ui);
    const pending = ui.refreshV3BookProjection(reader);
    const rejected = expect(pending).rejects.toBe(error);
    const finishing = ui.finishV3ReaderLoading(owner);
    held.release(); await rejected; await finishing;
    expect(owner.ui.fail).toHaveBeenCalledWith("Could not display book safely", false, undefined);
    expect(owner.ui.dispose).not.toHaveBeenCalled(); expect(owner.failed).toBe(true);
    ui.disposeV3ReaderLoading(owner); await f.session.dispose(context(f.bookId));
  });

  it.each(["owner", "runtime", "token", "session", "generation"] as const)("cannot remove loading after %s replacement while the latest query is pending", async mode => {
    const { f, ui, reader } = await builtReader();
    const held = gate();
    const projection = { ok: true as const, value: reader._v3Projection, operationId: "held-projection" };
    vi.spyOn(f.session, "queryBook").mockImplementation(async () => { await held.promise; return projection; });
    const owner = loadingOwner(reader, ui);
    reader.plugin._v3RuntimeState = owner.runtime = {};
    const pending = ui.refreshV3BookProjection(reader);
    const finishing = ui.finishV3ReaderLoading(owner);
    try {
      expect(owner.ui.dispose).not.toHaveBeenCalled();
      if (mode === "owner") reader.leaf.view = {};
      if (mode === "runtime") reader.plugin._v3RuntimeState = {};
      if (mode === "token") reader._v3Token++;
      if (mode === "session") reader._v3Session = {};
      if (mode === "generation") vi.spyOn(f.session, "currentGeneration", "get").mockReturnValue(owner.generation + 1);
      held.release(); await pending; await finishing;
      expect(owner.ui.dispose).not.toHaveBeenCalled(); expect(owner.ui.fail).not.toHaveBeenCalled();
    } finally {
      held.release(); await pending; await finishing; ui.disposeV3ReaderLoading(owner);
      vi.restoreAllMocks(); await f.session.dispose(context(f.bookId));
    }
  });
});
