import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHomeLibraryUi, type HomeLibrarySession, type HomeLibraryUi, type HomeLibraryUiOptions } from "../src/home-library-ui";
import { createHomeLibraryVaultDrawer } from "../src/home-library-vault-drawer";
import { createI18n } from "../src/i18n";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import type { HomeLibraryBook, HomeLibrarySnapshot } from "../src/home-library-model";
import type { LibraryMenuRequest, LibraryPanelRequest, LibrarySurfaceHandle, LibrarySurfaceHost } from "../src/library-surface-host";
import type { NotImportedScanResult, NotImportedScanRow } from "../src/not-imported-scan";

const styles = readFileSync("styles.css", "utf8");
const ready = <T>(value: T) => ({ status: "ready" as const, value });
const uiText = (key: string, ...args: unknown[]) => args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), key);
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren();
});

function book(bookId: string, title: string, change: Partial<HomeLibraryBook> = {}): HomeLibraryBook {
  return { bookId, title, authors: [], libraryMembership: ready("active"), reading: ready({ hasResume: false, hasHistory: false }),
    intent: ready({ wanted: false, completed: false }), source: ready("available"), notes: ready({ highlights: 0, withNotes: 0 }), ...change };
}
function position(): HomeLibrarySession["library"] { return { top: 0, anchor: null, shelves: {}, focus: null }; }
function makeSurfaceHost(root: HTMLElement): LibrarySurfaceHost {
  let active: LibrarySurfaceHandle | null = null;
  return {
    openPanel(request: LibraryPanelRequest) {
      if (!request.isCurrent()) return null;
      active?.close(false);
      const shell = root.ownerDocument.createElement("div"); shell.dataset.testSurface = request.kind;
      root.ownerDocument.body.append(shell); shell.append(request.content);
      let closed = false;
      const lease: LibrarySurfaceHandle = {
        close(restoreFocus = true) {
          if (closed) return;
          closed = true; if (active === lease) active = null;
          request.content.remove(); shell.remove(); request.onClose(restoreFocus);
        },
      };
      active = lease; request.onOpen?.();
      shell.addEventListener("keydown", event => {
        if ((event as KeyboardEvent).key !== "Escape") return;
        if (!request.onEscape?.(event as KeyboardEvent)) lease.close(true);
      });
      return lease;
    },
    openMenu(_request: LibraryMenuRequest) { return null; },
  };
}
function mountLibrary(books: HomeLibraryBook[], options: Pick<HomeLibraryUiOptions, "mobile" | "session" | "mountCover" | "locale" | "onOpenStats"> & {
    uiText?: HomeLibraryUiOptions["uiText"]; stats?: HomeLibrarySnapshot["stats"];
  } = {}) {
  const root = document.createElement("div"); document.body.append(root);
  const snapshot: HomeLibrarySnapshot = { workspaceKey: "search-test", status: "ready", books, stats: options.stats };
  const openBook = vi.fn();
  const ui = createHomeLibraryUi({ root, surfaceHost: makeSurfaceHost(root), snapshot, isCurrent: () => true, uiText: options.uiText ?? uiText,
    mobile: options.mobile, session: options.session, mountCover: options.mountCover, locale: options.locale, onOpenStats: options.onOpenStats,
    icon: (node, name) => { node.dataset.icon = name; }, onOpenBook: openBook, onImport: vi.fn() });
  cleanups.push(() => { ui.closeSurfaces(); ui.dispose(); root.remove(); });
  return { root, ui, openBook };
}
function click(root: ParentNode, action: string): HTMLElement {
  const node = root.querySelector<HTMLElement>(`[data-action="${action}"]`);
  if (!node) throw new Error(`Missing UI action ${action}`);
  node.click(); return node;
}
function input(node: HTMLInputElement, value: string, composing = false) {
  node.value = value;
  node.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: composing }));
}
const settle = async () => { for (let attempt = 0; attempt < 12; attempt++) await Promise.resolve(); };
function scanResult(rows: NotImportedScanResult["rows"], status: NotImportedScanResult["status"] = "complete"): NotImportedScanResult {
  return { status, rows, issues: [] };
}
function fileRow(key: string, paths: string[], managedPaths: string[] = [], bookId?: string): Extract<NotImportedScanRow, { kind: "file" }> {
  return { kind: "file", key, title: "Edition", paths, currentWorkspaceLibraryPaths: managedPaths,
    sha256: "a".repeat(64), byteSize: 32, ...(bookId ? { bookId } : {}) };
}


describe("independent Library and Vault search content", () => {
  it("shows an empty hint, searches all active books, and keeps a compact accessible result row", () => {
    vi.useFakeTimers();
    const books = [
      book("off-filter", "Atlas Needle", { authors: ["Mira Author"], notes: ready({ highlights: 0, withNotes: 0 }) }),
      book("wanted", "A Wishlist", { intent: ready({ wanted: true, completed: false }), notes: ready({ highlights: 2, withNotes: 1 }) }),
    ];
    const session: HomeLibrarySession = { workspaceKey: "search-test", route: "library", query: "", status: "wanted",
      membership: "active", withNotes: true, missingSource: false, sort: "recent", mode: "list", home: position(), library: position() };
    const releaseCover = vi.fn(), mountCover = vi.fn(() => releaseCover);
    const f = mountLibrary(books, { session, mountCover }); f.ui.showLibrary();
    const trigger = f.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!;
    trigger.click();
    const host = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const panel = host.querySelector<HTMLElement>(".obe-home-library-search-panel")!;
    const header = host.querySelector<HTMLElement>(".obe-home-library-search-header")!;
    const search = host.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    const clear = host.querySelector<HTMLButtonElement>('[data-action="clear-search"]')!;
    expect(panel.getAttribute("aria-labelledby")).toBe(host.querySelector(".obe-home-library-search-visually-hidden")?.id);
    expect(header.querySelector(".obe-home-library-search-visually-hidden")).not.toBeNull();
    expect(header.querySelector<HTMLButtonElement>('[data-action="close-search"]')?.textContent).toBe("Cancel");
    expect(clear.hidden).toBe(true);
    expect(host.querySelector('[data-action="hide-search-keyboard"]')).toBeNull();
    expect(host.querySelectorAll('[data-action="search-result"]')).toHaveLength(0);
    expect(host.querySelector(".obe-home-library-search-empty")?.textContent).toBe("Search your library");
    input(search, " "); vi.advanceTimersByTime(200);
    expect(clear.hidden).toBe(false);
    expect(host.querySelector(".obe-home-library-search-empty")?.textContent).toBe("Search your library");
    clear.click(); expect(clear.hidden).toBe(true);

    input(search, "Atlas"); vi.advanceTimersByTime(200);
    const result = host.querySelector<HTMLButtonElement>('[data-action="search-result"]')!;
    expect(result.dataset.book).toBe("off-filter");
    expect(host.querySelector(".obe-home-library-search-status")?.textContent).toContain("1 matching book");
    expect(host.querySelector(".obe-home-library-search-status")?.textContent).not.toContain("1 matching books");
    expect(result.querySelector(".obe-home-library-search-result-cover")).not.toBeNull();
    expect(result.querySelector(".obe-home-library-book-title")?.textContent).toBe("Atlas Needle");
    expect(result.querySelector(".obe-home-library-book-author")?.textContent).toBe("Mira Author");
    expect(clear.hidden).toBe(false);
    expect(mountCover).toHaveBeenCalledWith(expect.any(HTMLElement), "off-filter");
    expect(styles).toMatch(/\.obe-home-library-search-panel\s*\{[^}]*flex:0 1 auto;[^}]*height:auto;/);
    expect(styles).toMatch(/\.obe-home-library-search-results\s*\{[^}]*flex:0 1 auto;[^}]*max-height:min\(360px,50vh\)/);

    const releasedBeforeClear = releaseCover.mock.calls.length;
    clear.click();
    expect(search.value).toBe(""); expect(clear.hidden).toBe(true); expect(document.activeElement).toBe(search);
    expect(host.querySelectorAll('[data-action="search-result"]')).toHaveLength(0);
    expect(releaseCover.mock.calls.length).toBeGreaterThan(releasedBeforeClear);
    click(host, "close-search");
    expect(f.ui.captureSession()).toMatchObject({ status: "wanted", withNotes: true, mode: "list", sort: "recent" });
    expect(document.activeElement).toBe(trigger);
  });

  it("commits a fast desktop edit before ArrowDown/Enter and keeps IME confirmation inert", async () => {
    vi.useFakeTimers();
    const f = mountLibrary([book("first", "Alpha title"), book("second", "Beta title")]); f.ui.showLibrary();
    f.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!.click();
    const host = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const search = host.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    const results = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-action="search-result"]'));
    input(search, "Alpha"); vi.advanceTimersByTime(200);
    expect(results().map(row => row.dataset.book)).toEqual(["first"]);
    input(search, "Beta"); // The 200ms render debounce is still pending.
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(f.ui.captureSession().query).toBe("Beta");
    expect(results().map(row => row.dataset.book)).toEqual(["second"]);
    expect(document.activeElement).toBe(results()[0]);
    results()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(); expect(f.openBook).toHaveBeenCalledWith("second", expect.anything());

    const direct = mountLibrary([book("first", "Alpha title"), book("second", "Beta title")]); direct.ui.showLibrary();
    direct.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!.click();
    const directHost = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const directInput = directHost.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    input(directInput, "Alpha"); vi.advanceTimersByTime(200); input(directInput, "Beta");
    directInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(); expect(direct.openBook).toHaveBeenCalledWith("second", expect.anything());

    const next = mountLibrary([book("ime", "Composed title")]); next.ui.showLibrary();
    next.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!.click();
    const imeHost = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const ime = imeHost.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    ime.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input(ime, "Composed", true);
    ime.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    const escape = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    ime.dispatchEvent(escape);
    expect(imeHost.hidden).toBe(false);
    expect(next.openBook).not.toHaveBeenCalled();
    ime.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); vi.advanceTimersByTime(200);
    ime.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(imeHost.hidden).toBe(true);
  });

  it("reveals 25 keyboard search results only inside the result scroller, including fast input and book open", async () => {
    vi.useFakeTimers();
    const f = mountLibrary(Array.from({ length: 25 }, (_, index) => book(`book-${index}`, `Needle Book ${index}`)));
    f.ui.showLibrary(); f.ui.scrollElement.scrollTop = 83; f.root.scrollTop = 31; document.documentElement.scrollTop = 41;
    f.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!.click();
    const host = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const search = host.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    const results = host.querySelector<HTMLElement>(".obe-home-library-search-results")!;
    const rect = (top: number, height: number): DOMRect => ({ x: 0, y: top, width: 320, height, top, bottom: top + height,
      left: 0, right: 320, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      if (this === results) return rect(100, 120);
      if (this.classList.contains("obe-home-library-search-result")) {
        const index = Number(this.dataset.book?.slice("book-".length));
        return rect(100 + index * 64 - results.scrollTop, 56);
      }
      return rect(0, 0);
    });
    Object.defineProperty(results, "clientHeight", { configurable: true, value: 120 });
    Object.defineProperty(results, "clientTop", { configurable: true, value: 0 });
    const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-action="search-result"]'));
    const outerScroll = () => [f.ui.scrollElement.scrollTop, f.root.scrollTop, document.documentElement.scrollTop];
    const unchangedOuter = outerScroll();

    input(search, "Needle");
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(f.ui.captureSession().query).toBe("Needle");
    expect(buttons()).toHaveLength(25);
    expect(document.activeElement).toBe(buttons()[0]);
    expect(results.scrollTop).toBe(0);
    expect(outerScroll()).toEqual(unchangedOuter);
    buttons()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(search);
    expect(results.scrollTop).toBe(0);

    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons()[24]);
    expect(results.scrollTop).toBeGreaterThan(0);
    expect(buttons()[24]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(220);
    expect(buttons()[24]!.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
    expect(outerScroll()).toEqual(unchangedOuter);
    const endScrollTop = results.scrollTop;
    buttons()[24]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons()[24]);
    expect(results.scrollTop).toBe(endScrollTop);

    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons()[0]);
    expect(results.scrollTop).toBe(0);
    expect(outerScroll()).toEqual(unchangedOuter);
    expect(styles).toMatch(/\.obe-home-library-search-result:focus-visible\s*\{[^}]*background:var\(--obe-bg/);

    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    const last = buttons()[24]!;
    expect(document.activeElement).toBe(last);
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(f.openBook).toHaveBeenCalledWith(last.dataset.book, expect.anything());
    expect(outerScroll()).toEqual(unchangedOuter);
  });

  it("keeps mobile search query, results and scroll after the search-key action blurs input", () => {
    vi.useFakeTimers();
    const f = mountLibrary([book("one", "Long list Needle"), book("two", "Needle second"), book("three", "Needle third")], { mobile: true });
    f.ui.showLibrary(); f.root.querySelector<HTMLButtonElement>('[data-focus="library-search"]')!.click();
    const host = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const search = host.querySelector<HTMLInputElement>('[data-focus="search"]')!, results = host.querySelector<HTMLElement>(".obe-home-library-search-results")!;
    input(search, "Needle"); vi.advanceTimersByTime(200); results.scrollTop = 28;
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(host.hidden).toBe(false);
    expect(f.ui.captureSession().query).toBe("Needle");
    expect(host.querySelectorAll('[data-action="search-result"]')).toHaveLength(3);
    expect(results.scrollTop).toBe(28);
    expect(document.activeElement).not.toBe(search);
    search.focus(); search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(host.hidden).toBe(false); expect(f.ui.captureSession().query).toBe("Needle");
    expect(host.querySelectorAll('[data-action="search-result"]')).toHaveLength(3); expect(results.scrollTop).toBe(28);
    expect(document.activeElement).not.toBe(search);
    expect(host.querySelector('[data-action="hide-search-keyboard"]')).toBeNull();
  });

  it.each([false, true])("opens Vault on an accessible non-input control and allows later search focus (mobile=%s)", async mobile => {
    const root = document.createElement("div"); root.className = "obe-home-library";
    if (mobile) root.classList.add("obe-home-library-mobile");
    document.body.append(root);
    const rows = [fileRow("needle", ["Books/Needle.epub"]), fileRow("other", ["Books/Other.epub"])];
    const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: makeSurfaceHost(root), uiText, isCurrent: () => true,
      scan: async () => scanResult(rows), importFile: vi.fn(async () => true), onClose: vi.fn() });
    cleanups.push(() => { drawer.close(false); drawer.dispose(); root.remove(); });
    drawer.open("trigger"); await settle();
    const content = document.body.querySelector<HTMLElement>(".obe-home-library-vault-drawer-host")!;
    const close = content.querySelector<HTMLButtonElement>('[data-focus="vault-close"]')!;
    const search = content.querySelector<HTMLInputElement>('[data-focus="vault-search"]')!;
    expect(document.activeElement).toBe(close);
    expect(document.activeElement).not.toBe(search);
    expect(content.querySelector('[data-action="vault-hide-keyboard"]')).toBeNull();
    search.focus(); input(search, "Needle");
    expect(document.activeElement).toBe(search);
    expect(Array.from(content.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"), node => node.dataset.candidateKey))
      .toEqual(["needle"]);
  });

  it("clears Vault search explicitly and keeps unselected multiple-copy guidance neutral", async () => {
    const root = document.createElement("div"); root.className = "obe-home-library"; document.body.append(root);
    const row = fileRow("ambiguous", ["Outside/First.epub", "Outside/Second.epub"]);
    const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: makeSurfaceHost(root), uiText, isCurrent: () => true,
      scan: async () => scanResult([row]), importFile: vi.fn(async () => true), onClose: vi.fn() });
    cleanups.push(() => { drawer.close(false); drawer.dispose(); root.remove(); });
    drawer.open("trigger"); await settle();
    const content = document.body.querySelector<HTMLElement>(".obe-home-library-vault-drawer-host")!;
    const search = content.querySelector<HTMLInputElement>('[data-focus="vault-search"]')!;
    const clear = content.querySelector<HTMLButtonElement>('[data-action="vault-clear-search"]')!;
    const cardFor = () => content.querySelector<HTMLElement>('[data-candidate-key="ambiguous"]')!;
    expect(clear.hidden).toBe(true);
    expect(cardFor().textContent).toContain("2 copies contain the same verified EPUB.");
    expect(cardFor().textContent).not.toContain("Choose a source file before importing.");
    const checkbox = cardFor().querySelector<HTMLInputElement>('[data-action="vault-select"]')!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(cardFor().textContent).toContain("Choose a source file before importing.");
    checkbox.checked = false; checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(cardFor().textContent).not.toContain("Choose a source file before importing.");

    input(search, "no-match");
    expect(clear.hidden).toBe(false); expect(content.querySelector(".obe-home-library-vault-empty")?.textContent).toContain("No files match your search.");
    clear.click();
    expect(search.value).toBe(""); expect(clear.hidden).toBe(true);
    expect(cardFor()).not.toBeNull();
  });

  it("clears archive source prompts only when the row/path evidence changes and retains real action failures", async () => {
    vi.useFakeTimers();
    const originalPath = "Workspace/library/Original.epub";
    const movedPath = "Workspace/library/Moved.epub";
    const changedAgainPath = "Workspace/library/Current.epub";
    const afterFailurePath = "Workspace/library/Later.epub";
    const before = fileRow("edition:stable-bytes", ["Archive/Copy.epub", originalPath], [originalPath], "removed-book");
    const moved = fileRow(before.key, ["Archive/Copy.epub", movedPath], [movedPath], "removed-book");
    const current = fileRow(before.key, ["Archive/Copy.epub", changedAgainPath], [changedAgainPath], "removed-book");
    const later = fileRow(before.key, ["Archive/Copy.epub", afterFailurePath], [afterFailurePath], "removed-book");
    const scans = [before, moved, current, current, later]; let at = 0;
    const scan = vi.fn(async () => scanResult([scans[Math.min(at++, scans.length - 1)]!]));
    const importFile = vi.fn(async () => { throw new Error("real dispatch failed"); });
    const root = document.createElement("div"); document.body.append(root);
    const ui = createHomeLibraryUi({ root, surfaceHost: makeSurfaceHost(root), snapshot: { workspaceKey: "search-test", status: "ready",
      books: [book("removed-book", "Edition", { libraryMembership: ready("removed"), source: ready("missing") })] },
      isCurrent: () => true, uiText, onOpenBook: vi.fn(), onImport: vi.fn(), scanNotImported: scan, onImportNotImported: importFile });
    cleanups.push(() => { ui.closeSurfaces(); ui.dispose(); root.remove(); });
    ui.showLibrary({ membership: "removed" }); await settle();
    const card = () => root.querySelector<HTMLElement>(`[data-candidate-key="${before.key}"]`)!;
    const putBack = () => card().querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!;
    expect(card().querySelector<HTMLSelectElement>("[data-source-choice]")?.value).toBe(originalPath);
    putBack().click(); await settle();
    expect(importFile).not.toHaveBeenCalled();
    expect(card().textContent).toContain("The selected source is no longer available. Choose a current path.");

    ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle();
    expect(card().textContent).not.toContain("The selected source is no longer available. Choose a current path.");
    const source = card().querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(source.value).toBe("");
    source.value = changedAgainPath; source.dispatchEvent(new Event("change", { bubbles: true }));
    putBack().click(); await settle();
    expect(importFile).toHaveBeenCalledOnce();
    expect(root.textContent).toContain("Action failed: real dispatch failed");

    ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle();
    expect(root.textContent).toContain("Action failed: real dispatch failed");
    expect(card().textContent).toContain("The selected source is no longer available. Choose a current path.");
  });

  it("uses plural book counts for 2+ books and refreshes closed Vault drawer static labels on locale change", async () => {
    let locale: "en" | "zh-CN" = "en";
    const dynamicText = (key: string, ...args: unknown[]) => {
      const template = locale === "zh-CN" ? (ZH_CN_UI_CATALOG as Record<string, string>)[key] ?? key : key;
      return args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), template);
    };
    const root = document.createElement("div"); document.body.append(root);
    const ui = createHomeLibraryUi({
      root, surfaceHost: makeSurfaceHost(root),
      snapshot: { workspaceKey: "plural-locale-test", status: "ready",
        books: [book("a", "Atlas One"), book("b", "Atlas Two")] },
      isCurrent: () => true, uiText: dynamicText,
      onOpenBook: vi.fn(), onImport: vi.fn(),
      scanNotImported: async () => scanResult([]), onImportNotImported: async () => true,
    });
    cleanups.push(() => { ui.closeSurfaces(); ui.dispose(); root.remove(); });
    expect(root.textContent).toContain("2 books");

    vi.useFakeTimers();
    root.querySelector<HTMLButtonElement>('[data-action="open-search"]')!.click();
    const searchInput = document.querySelector<HTMLInputElement>('[data-test-surface="search"] [data-focus="search"]')!;
    searchInput.value = "Atlas"; searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(200);
    expect(document.querySelector(".obe-home-library-search-status")?.textContent).toContain("2 matching books");
    document.querySelector<HTMLButtonElement>('[data-test-surface="search"] [data-action="close-search"]')!.click();

    // Locale switches after HomeLibraryUi mounted while Vault drawer has not been opened yet.
    locale = "zh-CN";
    ui.refresh();
    ui.openVaultImport();
    await settle();
    const vaultHost = document.querySelector<HTMLElement>('[data-test-surface="vault"]')!;
    expect(vaultHost.querySelector("h2")?.textContent).toBe("从 Vault 导入");
    expect(vaultHost.querySelector(".obe-home-library-vault-description")?.textContent).toBe("选择尚未导入书库的文件。");
    expect(vaultHost.querySelector<HTMLInputElement>('[data-focus="vault-search"]')?.placeholder).toBe("搜索 Vault 文件");
  });

  it("MN1 U01 refreshes the book status and spoken label, not a book titled New", () => {
    const i18n = createI18n({ initialLocale: "en", uiCatalogs: { ru: RU_UI_CATALOG } });
    const f = mountLibrary([book("a", "New")], { mobile: true, uiText: i18n.uiText, locale: i18n.getIntlLocale() });
    f.ui.showLibrary();
    const card = () => f.root.querySelector<HTMLElement>('[data-book-id="a"]')!;
    const progress = () => card().querySelector(".obe-home-library-book-progress")?.textContent;
    expect(progress()).toBe("New");
    expect(card().querySelector(".obe-home-library-book-title")?.textContent).toBe("New");
    i18n.setUiLocale("ru"); f.ui.refresh(i18n.getIntlLocale());
    expect(progress()).toBe("Новая");
    expect(card().querySelector(".obe-home-library-book-title")?.textContent).toBe("New");
    expect(card().querySelector('[data-action="read"]')?.getAttribute("aria-label")).toBe("Читать «New»: Новая");
    i18n.setUiLocale("en"); f.ui.refresh(i18n.getIntlLocale());
    expect(progress()).toBe("New");
  });

  it("refreshes localized search controls and book counts after a language change", () => {
    const i18n = createI18n({ initialLocale: "zh-CN", uiCatalogs: { ru: RU_UI_CATALOG, "zh-CN": ZH_CN_UI_CATALOG } });
    const f = mountLibrary(Array.from({ length: 8 }, (_, index) => book(`book-${index}`, `Book ${index}`)), {
      uiText: i18n.uiText, locale: i18n.getIntlLocale(), onOpenStats: vi.fn(),
      stats: { status: "ready", value: { enabled: true, scope: "local", hasRecords: true, todaySeconds: 60, weekSeconds: 60, weekDays: 1 } },
    });
    const entry = f.root.querySelector<HTMLButtonElement>('[data-focus="library-entry"]')!;
    expect(f.root.querySelector(".obe-home-library-count")?.textContent).toBe("8 本藏书");
    expect(entry.getAttribute("aria-label")).toContain("8 本藏书");
    expect(f.root.querySelector('[data-focus="stats"]')?.querySelector(".obe-home-library-button-label")?.textContent).toContain("本周 1 天");

    f.root.querySelector<HTMLButtonElement>('[data-focus="home-search"]')!.click();
    const host = document.body.querySelector<HTMLElement>(".obe-home-library-search-host")!;
    const search = host.querySelector<HTMLInputElement>('[data-focus="search"]')!;
    const close = host.querySelector<HTMLButtonElement>('[data-action="close-search"]')!;
    const clear = host.querySelector<HTMLButtonElement>('[data-action="clear-search"]')!;
    expect(search.placeholder).toBe("搜索书名或作者");
    input(search, "Needle");

    i18n.setUiLocale("ru");
    f.ui.refresh(i18n.getIntlLocale());

    expect(f.root.querySelector(".obe-home-library-header h1")?.textContent).toBe("Главная");
    expect(f.root.querySelector(".obe-home-library-count")?.textContent).toBe("Книг: 8");
    expect(f.root.querySelector('[data-focus="library-entry"]')?.getAttribute("aria-label")).toContain("Книг: 8");
    const statsLabel = f.root.querySelector<HTMLButtonElement>('[data-focus="stats"]')!;
    expect(statsLabel.querySelector(".obe-home-library-button-label")?.textContent).toContain("1 день на этой неделе");
    expect(statsLabel.getAttribute("aria-label")).toContain("1 день на этой неделе · Это устройство");
    expect(search.placeholder).toBe("Поиск по названию или автору");
    expect(search.getAttribute("aria-label")).toBe("Поиск по названию или автору");
    expect(search.value).toBe("Needle");
    expect(host.querySelector(".obe-home-library-search-visually-hidden")?.textContent).toBe("Поиск книг");
    expect(close.textContent).toBe("Отмена");
    expect(close.getAttribute("aria-label")).toBe("Отмена");
    expect(clear.getAttribute("aria-label")).toBe("Очистить поиск");
  });

  it.each([[0, "Книг: 0"], [1, "Книг: 1"], [2, "Книг: 2"], [5, "Книг: 5"], [11, "Книг: 11"], [21, "Книг: 21"]] as const)(
    "formats Russian shelf and spoken counts for %s books",
    (count, expected) => {
      const i18n = createI18n({ initialLocale: "ru", uiCatalogs: { ru: RU_UI_CATALOG, "zh-CN": ZH_CN_UI_CATALOG } });
      const f = mountLibrary(Array.from({ length: count }, (_, index) => book(`book-${index}`, `Book ${index}`)),
        { uiText: i18n.uiText, locale: i18n.getIntlLocale() });
      expect(f.root.querySelector(".obe-home-library-count")?.textContent).toBe(expected);
      expect(f.root.querySelector('[data-focus="library-entry"]')?.getAttribute("aria-label")).toContain(expected);
    }
  );
});
