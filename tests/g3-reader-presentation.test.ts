import { createEl } from "../src/document-elements";
import { buildReadingSurface } from "../src/reader-host/reading-surface";
import { bindFallbackSwipe, fallbackKey } from "../src/reader-interaction";
import { readMenuSelection } from "../src/reader-host/interaction-state";
import { toggleReaderPanel } from "../src/reader-host/panel-controller";
import { getPluginDisplayName } from "../src/plugin-display-name";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source, findRuntimeClassMethod } from "./helpers/runtime-sources";
import { Paginator } from "../src/reader-layout/paginator";
import { veil } from "../src/reader-layout/viewport";
import { readingStateCopyProtectionDetail, workspaceActivationFailureDetail } from "../src/data/reader-data-contracts";
import { isInternalArtifactRoot } from "../src/data/v3-paths";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { createReaderContentsUi, createReaderUi } from "../src/reader-ui";
import { observeReaderDocument } from "../src/reader-host/document-events";
import { measureEpubTargetSpreads } from "../src/reader-viewport";
import { createMobileReaderSystemBarsOwner } from "../src/mobile-reader-system-bars";
import { activeTocItemIndex } from "../src/epub-toc";
import { mountBackupRestoreSettings } from "../src/backup-restore-ui";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const mountBackupRestoreSettingsEntry = Function("createEl", "uiText", `${functionSource("mountBackupRestoreSettingsEntry")}; return mountBackupRestoreSettingsEntry;`)(createEl, (key: string) => key);
function functionSource(name: string): string {
  const statement = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!statement) throw new Error(`missing ${name}`);
  return statement.getText(file);
}

function classMethodSource(className: string, methodName: string): string {
  const method = findRuntimeClassMethod(file, className, methodName);
  if (!method) throw new Error(`missing ${className}.${methodName}`);
  return method.getText(file);
}

const originalDescriptors = new Map<string, PropertyDescriptor | undefined>();
function installObsidianDomHelpers(): void {
  const prototype = HTMLElement.prototype as HTMLElement & Record<string, any>;
  const helpers: Record<string, (this: HTMLElement, ...args: any[]) => any> = {
    createDiv(options: string | { cls?: string; text?: string } = "") {
      const element = this.ownerDocument.createElement("div");
      const { cls, text } = typeof options === "string" ? { cls: options, text: undefined } : options;
      if (cls) element.className = cls;
      if (text !== undefined) element.textContent = text;
      this.appendChild(element);
      return element;
    },
    createEl(tag: string, options: { cls?: string; text?: string; attr?: Record<string, string> } = {}) {
      const element = this.ownerDocument.createElement(tag);
      if (options.cls) element.className = options.cls;
      if (options.text !== undefined) element.textContent = options.text;
      for (const [name, value] of Object.entries(options.attr || {})) element.setAttribute(name, value);
      this.appendChild(element);
      return element;
    },
    createSpan(options: { cls?: string; text?: string } = {}) {
      const element = this.ownerDocument.createElement("span");
      if (options.cls) element.className = options.cls;
      if (options.text !== undefined) element.textContent = options.text;
      this.appendChild(element);
      return element;
    },
    empty() { this.replaceChildren(); },
    setText(text: string) { this.textContent = text; return this; },
    appendText(text: string) { this.append(this.ownerDocument.createTextNode(text)); },
    addClass(...names: string[]) { this.classList.add(...names); },
    removeClass(...names: string[]) { this.classList.remove(...names.flatMap((name) => name.split(/\s+/).filter(Boolean))); },
    toggleClass(name: string, enabled?: boolean) { this.classList.toggle(name, enabled); },
  };
  for (const [name, helper] of Object.entries(helpers)) {
    originalDescriptors.set(name, Object.getOwnPropertyDescriptor(prototype, name));
    Object.defineProperty(prototype, name, { configurable: true, value: helper });
  }
}

afterEach(() => {
  for (const [name, descriptor] of originalDescriptors) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as HTMLElement & Record<string, unknown>)[name];
  }
  originalDescriptors.clear();
});

describe("G4 TOC operation-local block snapshot", () => {
  const Pager = Paginator;
  const buildToc = Function("createEl", "uiText", "activeTocItemIndex", "isV3ReaderMode",
    `${["makeEl", "tocSpreadForBlock", "buildTocPanelFor"].map(functionSource).join("\n")}\nreturn buildTocPanelFor;`)(
    createEl, (key: string) => key, activeTocItemIndex, (view: any) => view.v3,
  );
  function fixture(count = 7, scrollMode = false, cols = 1, v3 = true) {
    installObsidianDomHelpers();
    const flow = document.createElement("div"), clip = document.createElement("div"), panel = document.createElement("div");
    flow.getBoundingClientRect = () => new DOMRect(50, 70, 200, 300);
    Object.defineProperty(clip, "clientHeight", { configurable: true, value: 100 });
    clip.scrollTop = 100;
    const populate = (shift = 0) => {
      flow.replaceChildren();
      for (const position of [0, 100, 199.9, 200, 398.9]) {
        const block = document.createElement("p");
        block.textContent = `Block ${position}`;
        block.getBoundingClientRect = () => new DOMRect(50 + position + shift, 70 + position + shift, 20, 20);
        flow.append(block);
      }
    };
    populate();
    const pager = Object.assign(new Pager(), { flow, clip, scrollMode, cols, sw: 200, total: 10, spread: 1 });
    const enumerate = vi.spyOn(pager, "_blocks");
    const view = { pager, v3, tocItems: Array.from({ length: count }, (_, index) => ({
      label: `Chapter ${index}`, block: Math.min(4, Math.floor(index * 5 / count)), level: 0,
    })) };
    const close = vi.fn(), jump = vi.fn();
    return { view, pager, panel, enumerate, populate, close, jump,
      render: () => buildToc(view, panel, { close, jump }) as () => void };
  }

  it.each([1, 7, 51])("renders %s TOC entries with one fresh whole-flow scan per render", (count) => {
    const f = fixture(count);
    const render = f.render();
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.panel.querySelectorAll(".obe-toc-item")).toHaveLength(count);
    f.enumerate.mockClear();
    f.populate(200);
    render();
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.panel.querySelector(".obe-toc-where")?.textContent).toBe("2");
  });

  it.each([
    { scroll: false, cols: 1, pages: ["1", "2", "2", "2", "3"] },
    { scroll: false, cols: 2, pages: ["1", "1", "2", "2", "3"] },
    { scroll: true, cols: 1, pages: ["1", "2", "2", "3", "4"] },
  ])("preserves live spread arithmetic with one scan (scroll=$scroll cols=$cols)", ({ scroll, cols, pages }) => {
    const f = fixture(5, scroll, cols);
    f.render();
    expect(Array.from(f.panel.querySelectorAll(".obe-toc-where"), (element) => element.textContent)).toEqual(pages);
    expect(f.enumerate).toHaveBeenCalledTimes(1);
  });

  it("retains active chapter, missing/image targets and click/keyboard identity", () => {
    const f = fixture(5);
    const items: any[] = [
      { label: "First", block: 0 }, { label: "Current", block: 2 },
      { label: "Image", block: null, sectionIndex: 4, targetToken: "image-token" },
      { label: "Missing", block: null, availability: "missing" },
    ];
    f.view.tocItems = items;
    f.render();
    const rows = f.panel.querySelectorAll<HTMLElement>(".obe-toc-item");
    expect(rows[1]!.classList.contains("active")).toBe(true);
    expect(rows[3]!.getAttribute("aria-disabled")).toBe("true");
    rows[3]!.click(); rows[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(f.jump).not.toHaveBeenCalled();
    rows[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(f.jump).toHaveBeenCalledExactlyOnceWith(null, 4, "image-token");
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.enumerate).toHaveBeenCalledTimes(1);
  });

  it("keeps missing targets visible when current-position enumeration is unavailable", () => {
    const f = fixture(1);
    f.view.tocItems = [{ label: "Missing", block: null, availability: "missing" }] as any;
    f.enumerate.mockImplementationOnce(() => { throw new Error("position unavailable"); });
    expect(() => f.render()).not.toThrow();
    expect(f.panel.querySelector(".obe-toc-item")?.getAttribute("aria-disabled")).toBe("true");
  });

  it.each([false, true])("keeps default pager calls fresh outside a TOC operation (scroll=%s)", (scroll) => {
    const f = fixture(5, scroll);
    expect(f.pager.spreadForBlock(0)).toBe(0);
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    f.enumerate.mockClear();
    f.populate(200);
    expect(f.pager.spreadForBlock(0)).toBe(scroll ? 2 : 1);
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    f.enumerate.mockClear();
    f.pager.currentBlockIndex();
    expect(f.enumerate).toHaveBeenCalledTimes(1);
  });
});

function legacySpies() {
  return {
    openFile: vi.fn(), ensureBookRecord: vi.fn(), createReaderSession: vi.fn(),
    refreshProgress: vi.fn(), getProgress: vi.fn(), saveProgress: vi.fn(), saveNow: vi.fn(),
    refreshHighlights: vi.fn(), getHighlights: vi.fn(), addHighlight: vi.fn(),
    setHighlightColor: vi.fn(), removeHighlight: vi.fn(), ensureBookNote: vi.fn(),
    saveAll: vi.fn(), _saveLocalData: vi.fn(),
  };
}

class FakeModal { close = vi.fn(); }
function originalHost(mobile = false) {
  const events: Array<() => void> = [];
  const image = vi.fn();
  const panels = vi.fn();
  const navigate = vi.fn();
  const settings = vi.fn();
  const schedule = vi.fn();
  const pageJump = vi.fn();
  class GoToPageModal {
    static last: GoToPageModal;
    constructor(_app: unknown, _total: number, _spread: number, readonly choose: (page: number) => void) { GoToPageModal.last = this; }
    open() {}
  }
  class Menu {
    static last: any;
    items: any[] = [];
    constructor() { Menu.last = this; }
    addItem(build: (item: any) => void) {
      const item = { title: "", action: () => {}, setTitle(title: string) { this.title = title; return this; },
        setIcon() { return this; }, onClick(action: () => void) { this.action = action; return this; } };
      build(item); this.items.push(item); return this;
    }
    addSeparator() { return this; }
    showAtMouseEvent() {}
  }
  const deps: Record<string, any> = {
    createEl, buildReadingSurface, bindFallbackSwipe, fallbackKey, getPluginDisplayName, createReaderUi, createMobileReaderSystemBarsOwner, Modal: class {}, readingStateCopyProtectionDetail, setIcon: setSdkIcon,
    installV3ReaderUi: (reader: any) => Function(...Object.keys(deps), `${["isMobileHost", "readerHost", "docOf", "winOf", "v3ReaderIcon", "installV3ReaderKeyboard", "g2Context", "v3HostIsCurrent", "v3NoteRequestOwner", "v3PositionAttemptSettled", "invokeV3UiAction", "openV3ReadingPositionResolution", "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult", "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies", "v3BookmarkOperationMap", "v3BookmarkOperationKey", "v3ContentsBatchMap", "v3CurrentPageBookmarks", "v3BookmarkMenuState", "refreshV3BookmarkMenu", "installV3ReaderUi"].map(functionSource).join("\n")}; return installV3ReaderUi;`)(...Object.values(deps))(reader),
    navigateV3ReaderHost: (_reader: any, direction: string) => navigate(direction),
    openV3ReaderImage: (reader: any, img: HTMLImageElement) => image(img.src, reader.app, img),
    openV3ReaderSettings: () => settings(),
    requestV3ReaderClose: (reader: any) => reader.close(),
    openV3ReaderPageDialog: (reader: any) => new GoToPageModal(reader.app, reader.pager.total, reader.pager.spread,
      (page: number) => pageJump(reader, page - 1)).open(),
    reflowV3OriginalReader: vi.fn(), invokeV3UiAction: (action: () => unknown) => action(),
    v3ChapterPagesRemaining: Function(`${functionSource("v3ChapterPagesRemaining")}; return v3ChapterPagesRemaining;`)(),
    svgIcon: (el: HTMLElement, icon: string) => el.setAttribute("data-icon", icon), uiText: (key: string) => key,
    v3ReaderIcon: (el: HTMLElement, icon: string) => el.setAttribute("data-icon", icon),
    updateTimerBtn: vi.fn(), toggleTimerSession: vi.fn(), resetTimerSession: vi.fn(), Menu,
    ReadSettingsModal: class { open = settings; }, GoToPageModal, jumpV3ReaderPage: pageJump, isV3ReaderMode: () => true,
    autoFocus: vi.fn(), addBookFileMenu: vi.fn(),
    docOf: (el: HTMLElement) => el.ownerDocument, rememberHighlightPointer: vi.fn(), observeReaderDocument,
    followFootnote: vi.fn(), openImageLightbox: image, selOf: () => document.getSelection(),
    handleAreaNavClick: vi.fn(), resetSelectionFinalReconcile: vi.fn(), scheduleSelectionFinalReconcile: vi.fn(), selectionContainsPoint: vi.fn(() => false),
    clearReaderSelection: vi.fn(), bindMobileHighlightPopupKeyboard: vi.fn(), addSelectionBarButtons: vi.fn(), addSelectionMoreButton: vi.fn(),
    readerRangeInsideFlow: vi.fn(), captureV3ReaderQuote: vi.fn(), v3SelectionFromRange: vi.fn(), copyV3ReaderQuote: vi.fn(),
    openAttachedNoteForView: vi.fn(), hlColors: [], highlightColorName: vi.fn(),
    readMenuSelection, readerContentReady: () => true, window, isMobileHost: () => mobile,
    veil: { show: vi.fn(), hide: vi.fn() }, erRevealWhenSettled: vi.fn(), paintSelectionOnView: vi.fn(),
  };
  const frameHelpers = ["makeEl", "isRecord", "isHtmlElement", "bindContextMenu", "bindDesktopKeyboard", "bindTouchNavigation", "createReaderFrame"]
    .map(functionSource).join("\n");
  const method = classMethodSource(mobile ? "ReaderModal" : "ReaderView", mobile ? "_buildDOM" : "buildDOM");
  const Builder = Function(...Object.keys(deps), `${frameHelpers}\nreturn class { ${method} };`)(...Object.values(deps));
  const root = document.createElement("div"); document.body.append(root);
  const reader: any = Object.assign(new Builder(), {
    contentEl: root, containerEl: root, app: { workspace: { getActiveViewOfType: () => reader } },
    plugin: { settings: {}, openLibrary: vi.fn() }, pager: { flow: root, scrollMode: false, spread: 0, total: 5 }, file: null,
    docListeners: [], _v3BookId: "book", applyVars: vi.fn(), buildSettPanel: vi.fn(), buildTocPanel: vi.fn(), buildHlPanel: vi.fn(), buildFindPanel: vi.fn(),
    _buildSettPanel: vi.fn(), _buildTocPanel: vi.fn(), _buildHlPanel: vi.fn(), _buildFindPanel: vi.fn(),
    buildHlPopup: vi.fn(), _buildHlPopup: vi.fn(), _scheduleSelCheck: schedule,
    _openHlEdit: vi.fn(), _hideHlPopup: vi.fn(), togglePanel: panels, _togglePanel: panels,
    nav: navigate, _nav: navigate, close: vi.fn(), closePanel: vi.fn(), _closePanel: vi.fn(),
    registerDomEvent(el: HTMLElement, name: string, callback: EventListener) {
      el.addEventListener(name, callback); events.push(() => el.removeEventListener(name, callback));
    },
  });
  if (mobile) reader.plugin._openReaderModal = reader;
  else reader.leaf = { view: reader };
  (mobile ? reader._buildDOM : reader.buildDOM).call(reader);
  const choose = (label: string) => {
    reader._readerUi.menuButton.click();
    const find = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".obe-reader-menu-item"))
      .find((item) => !item.closest("[hidden],[inert]") && item.querySelector(".obe-reader-menu-label")?.textContent === label);
    let button = find();
    if (!button && label === "Re-flow the book") {
      Array.from(root.querySelectorAll<HTMLButtonElement>("[role=menuitem]"))
        .find((item) => item.textContent?.trim() === "More reading actions")?.click();
      button = find();
    }
    if (!button) throw new Error(`Missing reader action: ${label}; menu=${root.querySelector(".obe-reader-menu")?.outerHTML || "absent"}`);
    button.click();
  };
  return { reader, root, image, panels, navigate, settings, schedule, Menu, pageJump, GoToPageModal, choose,
    cleanup: () => { reader._readerUi?.dispose(); reader.releaseFrameDocument?.(); for (const remove of events) remove(); if (reader._selHandler) document.removeEventListener("selectionchange", reader._selHandler); if (reader._outsideHighlightPointerHandler) document.removeEventListener("pointerdown", reader._outsideHighlightPointerHandler); root.remove(); } };
}

describe("G3 original Reader presentation", () => {
  it("G4 contents sorts collections by publication order and semantic offsets, not href or creation time", () => {
    const order = Function("normalizeSpineHref", `${functionSource("v3ContentsOrderedRows")}; return v3ContentsOrderedRows;`)((href: string) => href);
    const reader = { _v3Sections: [{ sourceHref: "chapter10.xhtml" }, { sourceHref: "chapter2.xhtml" }] };
    const rows = [
      { id: "late", locator: { href: "chapter2.xhtml", range: { start: 0 } } },
      { id: "second", locator: { href: "chapter10.xhtml", range: { start: 20 } } },
      { id: "first", locator: { href: "chapter10.xhtml", range: { start: 4 } } },
      { id: "unavailable", locator: { href: "missing.xhtml", range: { start: 0 } } },
    ];
    expect(order(reader, rows, (row: any) => row.locator).map((row: any) => row.id)).toEqual(["first", "second", "late", "unavailable"]);
    expect(rows.map(row => row.id)).toEqual(["late", "second", "first", "unavailable"]);
    const bookmarks = rows.map(row => ({ bookmarkId: row.id, locator: { kind: "epub-text", payload: row.locator } }));
    expect(order(reader, bookmarks, (row: any) => row.locator).map((row: any) => row.bookmarkId)).toEqual(["first", "second", "late", "unavailable"]);
  });

  it.each(["success", "failed", "opening", "tab", "detail", "rebuild"])("G4 contents highlight navigation closes only its current successful opening (%s)", (scenario) => {
    const contents = document.createElement("section"), panel = document.createElement("div"), overlay = document.createElement("div");
    contents.append(panel); overlay.classList.add("obe-overlay-on");
    const close = vi.fn();
    const reader: any = { _v3OriginalHighlightsOpening: {}, _v3ContentsUi: { element: contents }, _v3ContentsList: {},
      _readerUiOverlay: { root: contents }, hlPan: panel, overlayEl: overlay, _v3Session: { currentGeneration: 1 },
      _v3Token: "host", _v3BookId: "book", plugin: {}, panelOpen: "highlights", closePanel: close };
    let success!: () => void;
    const navigate = vi.fn((_reader, _locator, options) => { success = options.onNavigationSuccess; return { ok: scenario !== "failed" }; });
    const run = Function("v3NoteRequestOwner", "v3HostIsCurrent", "navigateV3ReaderLocator",
      `${functionSource("navigateV3OriginalHighlight")}; return navigateV3OriginalHighlight;`)((value: unknown) => value, () => true, navigate);
    run(reader, { kind: "epub-text" });
    expect(panel.classList.contains("obe-panel-open")).toBe(false);
    if (scenario === "opening") reader._v3OriginalHighlightsOpening = {};
    if (scenario === "tab") reader.panelOpen = "bookmarks";
    if (scenario === "detail") reader._v3ContentsDetail = {};
    if (scenario === "rebuild") reader._v3ContentsList = {};
    if (scenario !== "failed") success();
    expect(close).toHaveBeenCalledTimes(scenario === "success" || scenario === "rebuild" ? 1 : 0);
    expect(navigate.mock.calls[0][2].reason).toBe("highlight");
  });

  it("positions the current active chapter on the first open and every reopen, without stale async takeover", async () => {
    installObsidianDomHelpers();
    let current = true, activeContentTop = 700;
    const panel = document.createElement("div"), highlights = document.createElement("div"), root = document.createElement("section");
    const focusOwner = document.createElement("button");
    root.append(focusOwner, panel, highlights); document.body.append(root); root.scrollTop = 71; focusOwner.focus();
    Object.defineProperty(panel, "clientHeight", { configurable: true, value: 300 });
    panel.getBoundingClientRect = () => new DOMRect(0, 100, 320, 300);
    const reader: any = { contentEl: root, tocPan: panel, hlPan: highlights, _readerUi: {}, _v3BookId: "book",
      _v3Token: "host", _v3Session: { currentGeneration: 1 }, plugin: { _v3WorkspaceId: "workspace", _dataDisposed: false },
      closePanel: vi.fn() };
    const ensureContents = Function("createReaderContentsUi", "v3HostIsCurrent", "v3ContentsHeader", "v3ContentsSelectionState",
      "startV3ContentsSelection", "cancelV3ContentsSelection", "deleteV3ContentsSelection", "invokeV3UiAction", "refreshV3BookmarksPanel", "uiText", "renderSvgIcon",
      `${functionSource("v3ReaderContentsState")}\n${functionSource("ensureV3ReaderContents")}; return ensureV3ReaderContents;`)(
      createReaderContentsUi, () => current, () => ({ title: "Book", position: "" }), () => ({ available: false }),
      vi.fn(), vi.fn(), vi.fn(), (action: () => unknown) => action(), vi.fn(), (key: string) => key, vi.fn());
    reader._tocRender = () => {
      panel.replaceChildren();
      const active = document.createElement("div");
      active.className = "obe-toc-item active";
      Object.defineProperty(active, "offsetTop", { configurable: true, get: () => activeContentTop });
      active.getBoundingClientRect = () => new DOMRect(0, 100 + activeContentTop - panel.scrollTop, 320, 40);
      panel.append(active);
    };
    const contents = ensureContents(reader);
    const state = reader._v3ContentsStates.get("workspace:book");
    try {
      contents.show("chapters");
      expect(panel.querySelector(".obe-toc-item.active")).not.toBeNull();
      expect(panel.scrollTop).toBe(600);
      expect(state.scrollTop.chapters).toBe(600);
      expect(document.activeElement).toBe(focusOwner);
      expect(root.scrollTop).toBe(71);

      contents.hide();
      activeContentTop = 1800; // The reader moved to another chapter while the sheet was closed.
      reader._tocRender(); // A layout rebuild may replace rows while the contents sheet is hidden.
      contents.show("chapters");
      expect(panel.scrollTop).toBe(1700);
      expect(state.scrollTop.chapters).toBe(1700);

      contents.hide();
      panel.scrollTop = 231;
      current = false; // A retired/cancelled host must not reclaim the scroll position.
      await Promise.resolve().then(() => contents.show("chapters"));
      expect(panel.scrollTop).toBe(231);
    } finally {
      contents.dispose();
      root.remove();
    }
  });

  it("models addClass arguments as individual DOM tokens rather than a CSS class string", () => {
    installObsidianDomHelpers();
    const element = document.createElement("button");
    expect(() => element.addClass("obe-setup-btn obe-setup-btn-quiet")).toThrow();
    expect(element.className).toBe("");
    element.addClass("obe-setup-btn", "obe-setup-btn-quiet");
    expect(Array.from(element.classList)).toEqual(["obe-setup-btn", "obe-setup-btn-quiet"]);
  });

  it.each([
    { name: "default", options: undefined, classes: ["obe-setup-btn", "obe-setup-btn-quiet"] },
    { name: "empty override", options: { className: "" }, classes: ["obe-setup-btn", "obe-setup-btn-quiet"] },
    { name: "custom", options: { className: "obe-primary obe-quiet" }, classes: ["obe-primary", "obe-quiet"] },
    { name: "mixed whitespace", options: { className: " \tobe-primary\r\n obe-quiet\f " }, classes: ["obe-primary", "obe-quiet"] },
  ])("builds the actual V3 action button with separate $name class tokens and unchanged events", ({ options, classes }) => {
    installObsidianDomHelpers();
    const invoke = vi.fn((action: () => unknown) => action());
    const createButton = Function("uiText", "invokeV3UiAction",
      `${functionSource("v3ActionButton")}; return v3ActionButton;`)((key: string) => key, invoke);
    const parent = document.createElement("div");
    const bubbled = vi.fn(); parent.addEventListener("click", bubbled);
    const action = vi.fn();
    const button: HTMLButtonElement = createButton(parent, "Copy diagnostics", action, options);
    expect(button.parentElement).toBe(parent);
    expect(button.textContent).toBe("Copy diagnostics");
    expect(button.type).toBe("button");
    expect(Array.from(button.classList)).toEqual(classes);
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    button.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledExactlyOnceWith(action);
    expect(action).toHaveBeenCalledOnce();
  });

  it("preserves the V3 action button title and rejects dispatch while disabled", () => {
    installObsidianDomHelpers();
    const invoke = vi.fn();
    const createButton = Function("uiText", "invokeV3UiAction",
      `${functionSource("v3ActionButton")}; return v3ActionButton;`)((key: string) => key, invoke);
    const action = vi.fn();
    const button: HTMLButtonElement = createButton(document.createElement("div"), "Retry", action,
      { className: "obe-setup-btn obe-setup-btn-quiet", disabled: true, title: "Retry opening" });
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Retry opening");
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(invoke).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it.each([false, true])("executes the real original builder and its selection, image, marker and navigation events (mobile=%s)", (mobile) => {
    installObsidianDomHelpers();
    const h = originalHost(mobile);
    try {
      expect(h.root.querySelectorAll(".obe-area")).toHaveLength(1);
      expect(h.root.querySelectorAll(".obe-hl-popup")).toHaveLength(1);
      expect(h.root.querySelector(".obe-v3-action-button")).toBeNull();
      expect(h.reader.areaEl).toBe(h.root.querySelector(".obe-area"));
      document.dispatchEvent(new Event("selectionchange"));
      expect(h.schedule).toHaveBeenCalled();
      const image = document.createElement("img"); image.src = "data:image/png;base64,YQ==";
      h.reader.areaEl.append(image); image.click();
      expect(h.image).toHaveBeenCalledWith(image.src, h.reader.app, image);
      const mark = document.createElement("span"); mark.className = "obe-hl"; mark.dataset.hlId = "annotation";
      h.reader.areaEl.append(mark); mark.click();
      expect(h.reader._openHlEdit).toHaveBeenCalledWith("annotation");
      h.reader._editHlId = "pending-query";
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(h.reader._hideHlPopup).toHaveBeenCalled();
      h.reader._editHlId = null;
      h.root.focus();
      h.root.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      expect(h.navigate).toHaveBeenCalledWith("next");
      h.choose("Search the book");
      expect(h.panels).toHaveBeenCalledWith("find");
      h.choose("Theme and settings");
      expect(h.settings).toHaveBeenCalledOnce();
      expect(h.root.querySelector(".obe-reader-save")).toBeNull();
      h.root.querySelector<HTMLButtonElement>(".obe-reader-close-button")!.click();
      expect(h.reader.close).toHaveBeenCalledOnce();
    } finally { h.cleanup(); }
  });

  it.each([false, true])("G4 history routes the original GoToPage control through semantic page navigation (mobile=%s)", (mobile) => {
    installObsidianDomHelpers();
    const h = originalHost(mobile);
    try {
      h.reader.pager.total = 5; h.reader.pager.spread = 1;
      h.reader._readerUi.refresh();
      h.reader._readerUi.positionButton.click();
      expect(h.GoToPageModal.last).toBeDefined();
      h.GoToPageModal.last.choose(4);
      expect(h.pageJump).toHaveBeenCalledExactlyOnceWith(h.reader, 3);
    } finally { h.cleanup(); }
  });

  it("opens the existing mobile Find panel rather than a new panel", () => {
    installObsidianDomHelpers();
    const View = Function("toggleReaderPanel", `${functionSource("requestReaderPanel")}; return class { ${classMethodSource("ReaderModal", "_togglePanel")} };`)(toggleReaderPanel);
    const view: any = Object.assign(new View(), { _hideHlPopup: vi.fn(), panelOpen: null,
      settPan: document.createElement("div"), tocPan: document.createElement("div"),
      hlPan: document.createElement("div"), findPan: document.createElement("div"), overlayEl: document.createElement("div") });
    view._togglePanel("find");
    expect(view.findPan.classList.contains("obe-panel-open")).toBe(true);
    expect(view.overlayEl.classList.contains("obe-overlay-on")).toBe(true);
  });

  it("maps only consistent Markdown quote/note rows and preserves an explicitly empty note", () => {
    const rows = Function("isV3ReaderMode", "createBookNoteBacklinkV3", `${functionSource("highlightRowsForView")}; return highlightRowsForView;`)(() => true, () => ({ ok: false }));
    const result = rows({ plugin: {}, _v3Projection: { markdownStatus: "available", entries: [
      { annotationId: "a", state: "consistent", excerpt: "Markdown quote", noteMarkdown: "", color: "pink", sectionPath: ["Chapter"], entryHash: "hash", locator: {} },
      { annotationId: "b", state: "orphan", excerpt: "must not appear as normal" },
    ] } });
    expect(result).toEqual([expect.objectContaining({ id: "a", text: "Markdown quote", comment: "", chapter: "Chapter", entryHash: "hash" })]);
  });

  it("keeps image-only V3 sections in the safe TOC and routes their section identity", () => {
    installObsidianDomHelpers();
    const jumpSection = vi.fn();
    const renderToc = vi.fn((reader: any, panel: HTMLElement, actions: { jump(block: number | null, sectionIndex: number, targetToken: string): void }) => {
      for (const item of reader.tocItems) {
        const row = panel.createDiv("obe-toc-item");
        row.setText(item.label);
        if (item.availability !== "missing") row.addEventListener("click", () => actions.jump(item.block, item.sectionIndex, item.targetToken));
      }
      return vi.fn();
    });
    const buildToc = Function("buildTocPanelFor", "closeV3ReaderPanel", "navigateV3RuntimeTarget", "invokeV3UiAction", "CSS",
      `${functionSource("v3ChapterTargetLookup")} ${functionSource("v3ReaderTocItems")} ${functionSource("buildV3ReaderTocPanel")}; return buildV3ReaderTocPanel;`)(
      renderToc, vi.fn(), jumpSection, (action: () => unknown) => action(), { escape: (value: string) => value },
    ) as (reader: any) => void;
    const tokens = [0, 1, 2].map((index) => `er-${"a".repeat(32)}-${index}`);
    const flow = document.createElement("div");
    flow.innerHTML = '<section data-section-index="0"><h1>Intro</h1><p>First</p></section><section data-section-index="1"><p>Second</p></section><section data-section-index="2"><img src="data:image/png;base64,YQ==" alt="cover"></section>';
    Array.from(flow.querySelectorAll("section")).forEach((section, index) => section.setAttribute("data-obe-id", tokens[index]!));
    const panel = document.createElement("div");
    const reader: any = {
      _v3Publication: { resolveNavigationTarget: vi.fn() }, tocPan: panel,
      _v3Sections: [{}, {}, {}, {}],
      _v3NavigationEntries: [
        { availability: "available", sectionIndex: 0, targetToken: tokens[0], label: "<img src=x onerror=bad()> Intro", level: 2 },
        { availability: "available", sectionIndex: 1, targetToken: tokens[1], label: "Chapter two", level: 1 },
        { availability: "available", sectionIndex: 2, targetToken: tokens[2], label: "Illustration", level: 0 },
        { availability: "missing", sectionIndex: 3, label: "Missing" },
        { availability: "available", sectionIndex: 8, label: "Out of range" },
        { availability: "available", sectionIndex: -1, label: "Invalid section" },
        { availability: "available", sectionIndex: 0, label: "   " },
      ],
      pager: { flow, _blocks: () => flow.querySelectorAll("p,h1,h2,h3,h4") },
    };

    const OriginalToc = Function("isV3ReaderMode", "buildV3ReaderTocPanel",
      `return class { ${classMethodSource("ReaderView", "buildTocPanel")} ${classMethodSource("ReaderModal", "_buildTocPanel")} };`)(() => true, buildToc);
    OriginalToc.prototype.buildTocPanel.call(reader);

    expect(reader.tocItems).toEqual([
      { label: "<img src=x onerror=bad()> Intro", block: 0, sectionIndex: 0, level: 2, targetToken: tokens[0] },
      { label: "Chapter two", block: 2, sectionIndex: 1, level: 1, targetToken: tokens[1] },
      { label: "Illustration", block: null, sectionIndex: 2, level: 0, targetToken: tokens[2] },
      { label: "Missing", block: null, level: 0, availability: "missing" },
    ]);
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain("<img src=x onerror=bad()> Intro");
    const rows = panel.querySelectorAll<HTMLElement>(".obe-toc-item");
    rows[0]?.click();
    rows[2]?.click();
    expect(jumpSection).toHaveBeenNthCalledWith(1, reader, tokens[0]);
    expect(jumpSection).toHaveBeenNthCalledWith(2, reader, tokens[2]);
    // Locale refresh re-enters the original mobile builder; exact target dispatch must survive it.
    OriginalToc.prototype._buildTocPanel.call(reader);
    panel.querySelectorAll<HTMLElement>(".obe-toc-item")[1]!.click();
    expect(jumpSection).toHaveBeenNthCalledWith(3, reader, tokens[1]);
  });

  it("uses the same measured token for TOC labels and jumps, never the current page of a hidden heading", () => {
    installObsidianDomHelpers();
    const api = Function("createEl", "measureEpubTargetSpreads", "uiText", "isV3ReaderMode", "CSS", "suppressV3ProgrammaticScroll", "updateV3ReaderPageUI",
      `${["makeEl", "v3ChapterTargetLookup", "v3ReaderTocItems", "buildV3ReaderTocPanel", "buildTocPanelFor", "applyV3RuntimeTarget"].map(functionSource).join("\n")};
       return { buildV3ReaderTocPanel, applyV3RuntimeTarget };`)(createEl, measureEpubTargetSpreads, (s: string) => s, () => true,
      { escape: (s: string) => s }, (_r: unknown, run: () => void) => run(), vi.fn());
    const flow = document.createElement("div"), clip = document.createElement("div"), panel = document.createElement("div");
    clip.append(flow);
    // Both the native hidden heading and a genuinely boxless fragment report the
    // viewport origin, while the section and its real inline target move with the flow.
    flow.innerHTML = `<section data-section-index="0" data-obe-id="cover"><h1 hidden></h1><img></section>
      <section data-section-index="1" data-obe-id="body"><p>Body <span data-obe-id="part">part</span></p></section>
      <section data-section-index="2" data-obe-id="end"><h1 hidden></h1><div>End</div><span data-obe-id="empty"></span></section>`;
    const ids = ["cover", "body", "part", "end", "empty"], indices = [0, 1, 1, 2, 2];
    const pager = { flow, clip, sw:390, total:2300, spread:3, _blocks:() => flow.querySelectorAll("p,h1"), jumpTo:vi.fn((s: number) => [s,2300]) };
    const reader = { pager, tocPan:panel, _v3Sections:[{}, {}, {}], _v3Publication:{resolveNavigationTarget:vi.fn()},
      _v3NavigationEntries:ids.map((id,i) => ({targetToken:id, label:id, sectionIndex:indices[i], availability:"available"})) };
    let drawn = 3; // paint frame can lag behind the accepted page during a slide
    flow.getBoundingClientRect = () => new DOMRect(26-drawn*pager.sw, 0, 338, 640);
    const starts = [0, 3, 5.8, 2220];
    ids.slice(0,4).forEach((id,i) => { flow.querySelector(`[data-obe-id="${id}"]`)!.getClientRects = () =>
      [new DOMRect(26+(starts[i]-drawn)*pager.sw-flow.scrollLeft, 0, 15, 25)] as any; });
    const render = () => {
      api.buildV3ReaderTocPanel(reader);
      const rows = Array.from(panel.querySelectorAll(".obe-toc-item"));
      return { pages:rows.map(row => row.querySelector(".obe-toc-where")?.textContent ?? null), active:rows.findIndex(row => row.classList.contains("active")) };
    };
    const pages = ["1", "4", "6", "2221", null];
    expect(render()).toEqual({ pages, active:1 });
    pager.spread = 2220; drawn = 2219.25; flow.scrollLeft = 13;
    expect(render()).toEqual({ pages, active:3 });
    pager.spread++; expect(render()).toEqual({ pages, active:-1 }); // unresolved next boundary
    starts[2] = 6.8; // repagination must not reuse page labels from the old layout
    expect(render().pages).toEqual(["1", "4", "7", "2221", null]);
    expect(api.applyV3RuntimeTarget(reader, 1, "part")).toBe(true);
    expect(pager.jumpTo).toHaveBeenLastCalledWith(6);
    expect(api.applyV3RuntimeTarget(reader, 0, "cover")).toBe(true);
    expect(pager.jumpTo).toHaveBeenLastCalledWith(0);
    expect(api.applyV3RuntimeTarget(reader, 2, "empty")).toBe(false);
    expect(api.applyV3RuntimeTarget(reader, 2, "part")).toBe(false);
    expect(pager.jumpTo).toHaveBeenCalledTimes(2);
  });

  it("G4 navigation renders missing TOC targets visibly without click or keyboard dispatch", () => {
    installObsidianDomHelpers();
    const render = Function("createEl", "uiText", "tocSpreadForBlock", "activeTocItemIndex", "isV3ReaderMode",
      `${["makeEl", "buildTocPanelFor"].map(functionSource).join("\n")}; return buildTocPanelFor;`)(createEl, (key: string) => key, () => null, () => -1, () => true);
    const panel = document.createElement("div");
    const close = vi.fn(), jump = vi.fn();
    render({ tocItems: [
      { label: "<img src=x onerror=bad()> Missing chapter", block: null, availability: "missing" },
      { label: "Available chapter", block: 0, sectionIndex: 0, targetToken: "safe-token" },
    ] }, panel, { close, jump });
    const rows = panel.querySelectorAll<HTMLElement>(".obe-toc-item");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Missing chapter");
    expect(rows[0]!.textContent).toContain("Unavailable: target is missing");
    expect(rows[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(rows[0]!.getAttribute("tabindex")).toBeNull();
    expect(panel.querySelector("img")).toBeNull();
    rows[0]!.click(); rows[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(close).not.toHaveBeenCalled(); expect(jump).not.toHaveBeenCalled();
    rows[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(close).toHaveBeenCalledOnce(); expect(jump).toHaveBeenCalledExactlyOnceWith(0, 0, "safe-token");
  });

  it("jumps to a non-text V3 section by its rendered page geometry", () => {
    const update = vi.fn();
    const jumpSection = Function("updateV3ReaderPageUI", "v3NavigationRecord", "scheduleV3ReadingPositionSave", "suppressV3ProgrammaticScroll",
      `${functionSource("jumpV3ReaderSection")}; return jumpV3ReaderSection;`)(update, vi.fn(() => null), vi.fn(), (_reader: unknown, action: () => void) => action()) as (reader: any, section: number, block: number | null) => void;
    const target = { getBoundingClientRect: () => ({ left: 2180, top: 0 }) };
    const section = { querySelector: vi.fn(() => target) };
    const flow = {
      querySelector: vi.fn(() => section),
      getBoundingClientRect: () => ({ left: 100, top: 0 }),
    };
    const pager = { flow, scrollMode: false, sw: 1000, clip: { clientWidth: 1000 }, jumpTo: vi.fn(() => [2, 5]) };
    const reader: any = { pager: pager };

    jumpSection(reader, 2, null);

    expect(pager.jumpTo).toHaveBeenCalledWith(2);
    expect(update).toHaveBeenCalledWith(reader, 2, 5);
  });

  it("uses paginator-only navigation and leaves V3 data write ports untouched", () => {
    const update = vi.fn();
    const navigate = Function("updateV3ReaderPageUI", "v3NavigationRecord", "scheduleV3ReadingPositionSave",
      `${functionSource("navigateV3ReaderHost")}; return navigateV3ReaderHost;`)(update, vi.fn(() => null), vi.fn()) as (reader: any, direction: string) => void;
    const legacy = legacySpies();
    const pager = {
      flow: {}, total: 4, next: vi.fn(() => [2, 4]), prev: vi.fn(() => [1, 4]),
    };
    const dataPorts = { apply: vi.fn(), saveReadingState: vi.fn() };
    const reader: any = { pager: pager, plugin: { ...legacy, _v3RuntimeState: { application: { readerDataService: dataPorts } } } };

    navigate(reader, "next");
    navigate(reader, "prev");

    expect(pager.next).toHaveBeenCalledOnce();
    expect(pager.prev).toHaveBeenCalledOnce();
    expect(update).toHaveBeenNthCalledWith(1, reader, 2, 4);
    expect(update).toHaveBeenNthCalledWith(2, reader, 1, 4);
    expect(dataPorts.apply).not.toHaveBeenCalled();
    expect(dataPorts.saveReadingState).not.toHaveBeenCalled();
    for (const action of Object.values(legacy)) expect(action).not.toHaveBeenCalled();
  });
});

describe("mobile V3 reflow veil ownership", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
  function fixture(mobile = true) {
    installObsidianDomHelpers();
    const names = ["disposeV3ReaderReflowVeil", "beginV3ReaderReflowVeil", "disposeV3ReaderUi"];
    const api = Function("veil", "isV3ReaderMode", "uiText", `${names.map(functionSource).join("\n")} return {${names.join(",")}};`)(
      veil, () => true, (key: string) => key);
    const root = document.createElement("div"), area = document.createElement("div"); root.append(area); document.body.append(root);
    const reader: any = { _v3Mobile: mobile, _v3Token: 1, _v3Session: { currentGeneration: 1 }, contentEl: root, areaEl: area };
    cleanups.push(() => { api.disposeV3ReaderReflowVeil(reader); root.remove(); });
    return { api, reader, root, area };
  }

  it("keeps one local opaque veil until every overlapping reflow settles and releases idempotently", () => {
    const { api, reader, root, area } = fixture();
    const first = api.beginV3ReaderReflowVeil(reader), veil = reader._veil;
    const second = api.beginV3ReaderReflowVeil(reader);
    expect(root.querySelectorAll(":scope > .obe-veil")).toHaveLength(1);
    expect(area.classList.contains("obe-veiled")).toBe(true);
    expect(veil.parentElement).toBe(root); expect(area.contains(veil)).toBe(false);
    expect(veil.querySelector(".obe-veil-status")?.textContent).toBe("Arranging pages…");
    first(); first();
    expect(veil.isConnected).toBe(true); expect(reader._veil).toBe(veil);
    expect(area.classList.contains("obe-veiled")).toBe(true);
    second(); second();
    expect(veil.isConnected).toBe(false); expect(reader._veil).toBeNull(); expect(reader._v3ReflowVeil).toBeNull();
    expect(area.classList.contains("obe-veiled")).toBe(false);
  });

  it.each(["token", "session", "generation", "root", "area", "host", "detached-veil"])(
    "does not let a retired %s owner release a replacement veil", change => {
      const { api, reader, root, area } = fixture();
      const first = api.beginV3ReaderReflowVeil(reader), oldVeil = reader._veil;
      if (change === "token") reader._v3Token++;
      if (change === "session") reader._v3Session = { currentGeneration: 1 };
      if (change === "generation") reader._v3Session.currentGeneration++;
      if (change === "root") reader.contentEl = document.createElement("div");
      if (change === "area") { reader.areaEl = document.createElement("div"); root.append(reader.areaEl); }
      if (change === "host") { const host = document.createElement("div"); root.append(host); host.append(area); }
      if (change === "detached-veil") oldVeil.remove();
      const second = api.beginV3ReaderReflowVeil(reader), nextVeil = reader._veil;
      expect(nextVeil).not.toBe(oldVeil); expect(oldVeil.isConnected).toBe(false);
      first(); first();
      expect(nextVeil.isConnected).toBe(true); expect(reader._veil).toBe(nextVeil);
      expect(reader.areaEl.classList.contains("obe-veiled")).toBe(true);
      second(); expect(nextVeil.isConnected).toBe(false);
      expect(reader.areaEl.classList.contains("obe-veiled")).toBe(false);
    },
  );

  it("disposes before a pending reflow settles without clearing a later owner", () => {
    const { api, reader } = fixture();
    const first = api.beginV3ReaderReflowVeil(reader), oldVeil = reader._veil;
    api.disposeV3ReaderReflowVeil(reader);
    expect(oldVeil.isConnected).toBe(false); expect(reader._v3ReflowVeil).toBeNull();
    const second = api.beginV3ReaderReflowVeil(reader), nextVeil = reader._veil;
    first(); expect(reader._veil).toBe(nextVeil); expect(nextVeil.isConnected).toBe(true);
    second(); expect(nextVeil.isConnected).toBe(false);
  });

  it("releases the captured veil before later UI cleanup throws and fences its pending completion", () => {
    const { api, reader } = fixture();
    const release = api.beginV3ReaderReflowVeil(reader), veil = reader._veil;
    const failure = new Error("controlled later UI cleanup failure");
    reader._v3SystemBars = { dispose() { throw failure; } };
    expect(() => api.disposeV3ReaderUi(reader)).toThrow(failure);
    expect(veil.isConnected).toBe(false); expect(reader._v3ReflowVeil).toBeNull();
    const next = api.beginV3ReaderReflowVeil(reader), nextVeil = reader._veil;
    release(); expect(nextVeil.isConnected).toBe(true); expect(reader._veil).toBe(nextVeil);
    next();
  });

  it("does not create a reflow veil on the desktop contrast path", () => {
    const { api, reader, root } = fixture(false);
    expect(api.beginV3ReaderReflowVeil(reader)).toBeNull(); expect(root.querySelector(".obe-veil")).toBeNull();
  });
});

describe("V3 reader surface ownership", () => {
  function surfaces() {
    return Function("V3_READER_HOST_SURFACES", "isV3ReaderMode",
      `${functionSource("syncV3ReaderHostSurface")}\n${functionSource("releaseV3ReaderHostSurface")}\n${functionSource("disposeV3ReaderReflowVeil")}\n${functionSource("disposeV3ReaderUi")}
       return { syncV3ReaderHostSurface, releaseV3ReaderHostSurface, disposeV3ReaderUi };`)(
      new WeakMap(), (reader: any) => reader.v3 !== false);
  }
  const host = () => document.createElement("div");

  it("paints only its current container and follows theme changes", () => {
    const api = surfaces(), container = host(), sibling = host();
    const reader: any = { containerEl: container }; reader.leaf = { view: reader };
    api.syncV3ReaderHostSurface(reader, "#faf8f3");
    expect(container.classList.contains("obe-reader-host-surface")).toBe(true);
    expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("#faf8f3");
    api.syncV3ReaderHostSurface(reader, "#171717");
    expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("#171717");
    expect(sibling.className).toBe(""); expect(sibling.style.cssText).toBe("");
    api.releaseV3ReaderHostSurface(reader);
    expect(container.className).toBe(""); expect(container.style.cssText).toBe("");
  });

  it("restores an original class, custom-property value and priority", () => {
    const api = surfaces(), container = host(), reader = { containerEl: container };
    container.className = "user-class obe-reader-host-surface";
    container.style.setProperty("--obe-reader-host-bg", "pink", "important");
    api.syncV3ReaderHostSurface(reader, "white"); api.syncV3ReaderHostSurface(reader, "black");
    api.releaseV3ReaderHostSurface(reader); api.releaseV3ReaderHostSurface(reader);
    expect(container.className).toBe("user-class obe-reader-host-surface");
    expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("pink");
    expect(container.style.getPropertyPriority("--obe-reader-host-bg")).toBe("important");
  });

  it("does not let an old owner erase a replacement and restores the original baseline", () => {
    const api = surfaces(), container = host();
    const first = { containerEl: container }, second = { containerEl: container };
    container.style.setProperty("--obe-reader-host-bg", "pink");
    api.syncV3ReaderHostSurface(first, "white"); api.syncV3ReaderHostSurface(second, "black");
    api.releaseV3ReaderHostSurface(first);
    expect(container.classList.contains("obe-reader-host-surface")).toBe(true);
    expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("black");
    api.releaseV3ReaderHostSurface(second);
    expect(container.className).toBe(""); expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("pink");
  });

  it.each(["legacy", "closing", "stale"])("does not acquire a %s reader", (kind) => {
    const api = surfaces(), container = host(), reader: any = { containerEl: container };
    if (kind === "legacy") reader.v3 = false;
    if (kind === "closing") reader._v3Closing = true;
    if (kind === "stale") reader.leaf = { view: {} };
    api.syncV3ReaderHostSurface(reader, "white");
    expect(container.className).toBe(""); expect(container.style.cssText).toBe("");
  });

  it("releases an old container before acquiring another", () => {
    const api = surfaces(), first = host(), second = host(), reader = { containerEl: first };
    api.syncV3ReaderHostSurface(reader, "white"); reader.containerEl = second;
    api.syncV3ReaderHostSurface(reader, "black");
    expect(first.className).toBe(""); expect(first.style.cssText).toBe("");
    expect(second.style.getPropertyValue("--obe-reader-host-bg")).toBe("black");
    api.releaseV3ReaderHostSurface(reader);
  });

  it.each([false, true])("cleans the host without an installed UI and through disposal faults (fault=%s)", (fault) => {
    const api = surfaces(), container = host(), reader: any = { containerEl: container };
    api.syncV3ReaderHostSurface(reader, "white");
    if (fault) reader._readerUi = { dispose: () => { throw new Error("dispose failed"); } };
    if (fault) expect(() => api.disposeV3ReaderUi(reader)).toThrow("dispose failed");
    else api.disposeV3ReaderUi(reader);
    expect(reader._readerUi).toBeNull(); expect(reader._v3HostSurface).toBeNull();
    expect(container.className).toBe(""); expect(container.style.cssText).toBe("");
  });

  it("does not overwrite a later external custom-property update", () => {
    const api = surfaces(), container = host(), reader = { containerEl: container };
    api.syncV3ReaderHostSurface(reader, "white");
    container.style.setProperty("--obe-reader-host-bg", "green", "important");
    api.releaseV3ReaderHostSurface(reader);
    expect(container.style.getPropertyValue("--obe-reader-host-bg")).toBe("green");
    expect(container.style.getPropertyPriority("--obe-reader-host-bg")).toBe("important");
  });
});

describe("V3 navigation chrome ownership", () => {
  const show = Function(`${["v3HostIsCurrent", "v3IntentIsCurrent", "showV3NavigationChrome"].map(functionSource).join("\n")}
    return showV3NavigationChrome;`)();
  it.each(["current", "host", "session", "generation", "book", "intent", "closing", "close-request", "host-close", "unloaded"])("only reveals the accepted %s owner", (kind) => {
    const session = { currentBookId: "book", currentGeneration: 1, isCurrent(generation: number) { return generation === this.currentGeneration; } };
    const reader: any = { _v3Token: 1, _v3IntentToken: 2, _v3Session: session, _v3BookId: "book",
      _readerUi: { setVisible: vi.fn() }, plugin: {} };
    const owner = { hostToken: 1, session, generation: 1, intent: { hostToken: 1, intentToken: 2 } };
    if (kind === "host") reader._v3Token++;
    if (kind === "session") reader._v3Session = {};
    if (kind === "generation") session.currentGeneration++;
    if (kind === "book") reader._v3BookId = "other";
    if (kind === "intent") reader._v3IntentToken++;
    if (kind === "closing") reader._v3Closing = true;
    if (kind === "close-request") reader._readerUiCloseRequest = {};
    if (kind === "host-close") reader._v3HostClosePromise = Promise.resolve();
    if (kind === "unloaded") reader.plugin._dataDisposed = true;
    show(reader, owner);
    if (kind === "current") expect(reader._readerUi.setVisible).toHaveBeenCalledExactlyOnceWith(true);
    else expect(reader._readerUi.setVisible).not.toHaveBeenCalled();
  });
});


describe("G4 Reader root retirement ownership", () => {
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
  function fixture(sessionPresent = true, uiFailure = false) {
    installObsidianDomHelpers();
    const leaves: any[] = [], root = document.createElement("div"), focus = document.createElement("button");
    root.append(focus); document.body.append(root);
    const plugin: any = { _g2Readers: new Set(), app: { workspace: { iterateAllLeaves(callback: (leaf: any) => void) { leaves.forEach(callback); } } } };
    const session = { publication: undefined, readingStateDraft: undefined };
    const reader: any = { plugin, contentEl: root, containerEl: root, areaEl: root, _readerUi: {},
      _v3SwitchRequest: 1, _v3Token: 1, _v3Session: sessionPresent ? session : null };
    const leaf: any = { view: reader }; reader.leaf = leaf; leaves.push(leaf); plugin._g2Readers.add(reader);
    const captured = Promise.resolve(reader);
    const owner: any = { plugin, leaf, token: Symbol("route"), kind: "ordinary", retired: false, promise: captured };
    const request = { reader, switchRequest: 1, routeToken: owner.token };
    const opening = { plugin, target: leaf, bookId: "book", route: 1, cancelled: false, routeToken: owner.token, request };
    leaf._v3OrdinaryRouteIntent = opening; leaf._v3RouteOwner = owner; leaf._v3RouteReady = captured;
    reader._v3OrdinaryRouteIntent = opening; reader._v3RouteOwner = owner; plugin._v3OrdinaryOpening = opening;
    const optional = ["publishV3ReaderRoute", "retireV3ReaderRoute", "v3ReaderSources", "captureV3ReaderSourceRetirement", "retireV3ReaderSources"];
    const declared = optional.filter(name => file.statements.some(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name));
    const bindings = {
      disposeV3ReaderLoading() {}, cancelV3ProjectionRefresh() {},
      disposeV3ReaderUi() { root.replaceChildren(); if (uiFailure) throw Error("controlled UI disposal"); },
      clearV3SemanticReturn() {}, updateV3SelectionActions() {}, resolveV3ReaderLayout() {},
      nextV3ReaderToken(target: any) { target._v3Token++; },
      disposeV3ReaderSession: vi.fn(async () => ({ ok: true, value: undefined })), retainV3Draft() {},
    };
    const close = Function("bindings", `const { ${Object.keys(bindings).join(",")} } = bindings;
      ${[...declared, "closeV3ReaderHost"].map(functionSource).join("\n")}
      return closeV3ReaderHost;`)(bindings);
    return { reader, leaf, plugin, owner, opening, captured, leaves, focus, root, close, bindings };
  }

  it("retires both leaf roots without changing an already captured route result", async () => {
    const f = fixture();
    await f.close(f.reader);
    expect(f.opening.request).toBeNull(); expect(f.opening.cancelled).toBe(true);
    expect(await f.leaf._v3RouteReady).toBeNull(); expect(f.leaf._v3RouteOwner).toBeNull();
    expect(f.owner.retired).toBe(true); expect(f.owner.promise).toBeNull();
    expect(await f.captured).toBe(f.reader);
  });

  it("does not clear a replacement intent or route published while old close drains", async () => {
    const f = fixture(); let release!: () => void;
    f.reader._v3PendingPositionSaves = new Promise<void>(resolve => { release = resolve; });
    const closing = f.close(f.reader);
    const nextReader = {}, nextPromise = Promise.resolve(nextReader), token = Symbol("next");
    const nextOwner = { ...f.owner, token, promise: nextPromise, retired: false };
    const nextOpening = { ...f.opening, route: 2, routeToken: token, request: { reader: nextReader } };
    f.leaf.view = nextReader; f.leaf._v3OrdinaryRouteIntent = nextOpening;
    f.leaf._v3RouteOwner = nextOwner; f.leaf._v3RouteReady = nextPromise; f.plugin._v3OrdinaryOpening = nextOpening;
    release(); await closing;
    expect(f.leaf._v3OrdinaryRouteIntent).toBe(nextOpening); expect(f.plugin._v3OrdinaryOpening).toBe(nextOpening);
    expect(f.leaf._v3RouteOwner).toBe(nextOwner); expect(f.leaf._v3RouteReady).toBe(nextPromise);
    expect(await nextPromise).toBe(nextReader); expect(f.owner.retired).toBe(true); expect(f.opening.request).toBeNull();
  });

  it("does not cancel an unbound new ordinary intent before the SDK replaces the old view", async () => {
    const f = fixture(), nextPromise = Promise.resolve(null), token = Symbol("unbound-next");
    const nextOpening = { plugin: f.plugin, target: f.leaf, bookId: "next", route: 2, cancelled: false, routeToken: token };
    const nextOwner = { ...f.owner, token, promise: nextPromise, retired: false };
    f.leaf._v3OrdinaryRouteIntent = nextOpening; f.leaf._v3RouteOwner = nextOwner; f.leaf._v3RouteReady = nextPromise;
    f.plugin._v3OrdinaryOpening = nextOpening;
    await f.close(f.reader);
    expect(f.plugin._v3OrdinaryOpening).toBe(nextOpening); expect(f.leaf._v3OrdinaryRouteIntent).toBe(nextOpening);
    expect(f.leaf._v3RouteOwner).toBe(nextOwner); expect(f.leaf._v3RouteReady).toBe(nextPromise);
    expect(f.opening.request).toBeNull(); expect(f.owner.retired).toBe(true);
  });

  it("retires aliased view, leaf and focus edges on live and deferred source owners", async () => {
    const f = fixture(), snapshot = { view: f.reader, leaf: f.leaf, focus: f.focus };
    const successor = { _readerUiSource: snapshot }, deferredLeaf = { _readerUiSource: snapshot, view: {} };
    f.plugin._g2Readers.add(successor); f.leaves.push(deferredLeaf);
    f.plugin._v3ReaderLoading = { source: snapshot };
    await f.close(f.reader);
    expect(snapshot).toEqual({ view: null, leaf: null, focus: null });
    expect(successor._readerUiSource).toBe(snapshot); expect(deferredLeaf._readerUiSource).toBe(snapshot);
    expect(f.plugin._v3ReaderLoading.source).toBe(snapshot);
  });

  it("retires a disconnected old focus without invalidating its still-live source view", async () => {
    const f = fixture(), view = {}, leaf = { view }, snapshot = { view, leaf, focus: f.focus };
    f.leaves.push({ _readerUiSource: snapshot, view: {} });
    await f.close(f.reader);
    expect(f.root.contains(f.focus)).toBe(false);
    expect(snapshot.view).toBe(view); expect(snapshot.leaf).toBe(leaf); expect(snapshot.focus).toBeNull();
  });

  it("leaves unrelated live source and focus unchanged", async () => {
    const f = fixture(), view = {}, leaf = { view }, focus = document.createElement("input"), snapshot = { view, leaf, focus };
    document.body.append(focus); f.leaves.push({ _readerUiSource: snapshot, view: {} });
    await f.close(f.reader);
    expect(snapshot).toEqual({ view, leaf, focus }); expect(focus.isConnected).toBe(true);
  });

  it.each([false, true])("retires roots through no-session and UI-failure close paths (uiFailure=%s)", async (uiFailure) => {
    const f = fixture(false, uiFailure), snapshot = { view: f.reader, leaf: f.leaf, focus: f.focus };
    f.leaves.push({ _readerUiSource: snapshot, view: {} });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await f.close(f.reader);
    expect(f.opening.request).toBeNull(); expect(f.owner.retired).toBe(true);
    expect(await f.leaf._v3RouteReady).toBeNull(); expect(snapshot).toEqual({ view: null, leaf: null, focus: null });
    expect(f.bindings.disposeV3ReaderSession).not.toHaveBeenCalled();
    if (uiFailure) expect(errors).toHaveBeenCalled(); else expect(errors).not.toHaveBeenCalled();
  });

  it("treats a retired pre-host loading source as unavailable without dereferencing its leaf", () => {
    const isCurrent = Function(`${functionSource("v3ReaderLoadingIsCurrent")}\nreturn v3ReaderLoadingIsCurrent;`)();
    const plugin: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true } };
    const owner = { plugin, source: { view: null, leaf: null, focus: null } }; plugin._v3ReaderLoading = owner;
    expect(isCurrent(owner)).toBe(false);
  });

  it("does not retire an owner's changed focus after a pending close", async () => {
    const f = fixture(), view = {}, leaf = { view }, snapshot: any = { view, leaf, focus: f.focus };
    f.leaves.push({ _readerUiSource: snapshot, view: {} });
    let release!: () => void; f.reader._v3PendingPositionSaves = new Promise<void>(resolve => { release = resolve; });
    const closing = f.close(f.reader), nextFocus = document.createElement("input"); document.body.append(nextFocus);
    snapshot.focus = nextFocus; release(); await closing;
    expect(snapshot.view).toBe(view); expect(snapshot.leaf).toBe(leaf); expect(snapshot.focus).toBe(nextFocus);
  });
});
