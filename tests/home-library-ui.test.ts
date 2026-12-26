import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
const styles = readFileSync("styles.css", "utf8");
import { createHomeLibraryUi, type HomeLibraryAction, type HomeLibraryNotImportedActionRow, type HomeLibrarySession, type HomeLibraryUi, type HomeLibraryUiOptions } from "../src/home-library-ui";
import { type HomeLibraryBook, type HomeLibrarySnapshot } from "../src/home-library-model";
import type { NotImportedScanResult } from "../src/not-imported-scan";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";

const ready = <T>(value: T) => ({ status: "ready" as const, value });
const text = (key: string, ...args: unknown[]) => args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), key);
function book(id: string, change: Partial<HomeLibraryBook> = {}): HomeLibraryBook {
  return { bookId: id, title: id, authors: [], libraryMembership: ready("active" as const), reading: ready({ hasResume: false, hasHistory: false }), intent: ready({ wanted: false, completed: false }),
    source: ready("available" as const), notes: ready({ highlights: 0, withNotes: 0 }), ...change };
}
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); vi.useRealTimers(); vi.restoreAllMocks(); document.getSelection()?.removeAllRanges(); document.body.replaceChildren(); });
function fixtureSurfaceHost(root: HTMLElement) { return createLibrarySurfaceHostFixture(root); }
function fixture(entries: HomeLibraryBook[] = [book("first"), book("second")], extra: Partial<HomeLibraryUiOptions> = {}) {
  const host = document.createElement("div"); document.body.append(host);
  const snapshot: HomeLibrarySnapshot = { workspaceKey: "workspace-A", status: "ready", books: entries };
  let current = true;
  const open = vi.fn(), importBooks = vi.fn(), stats = vi.fn(), maintenance = vi.fn();
  const surfaceFixture = fixtureSurfaceHost(host), surfaceHost = surfaceFixture.surfaceHost;
  const ui = createHomeLibraryUi({ root: host, snapshot, surfaceHost, isCurrent: () => current, uiText: text, icon: (node, name) => { node.dataset.icon = name; },
    onOpenBook: open, onImport: importBooks, onOpenStats: stats, onOpenMaintenance: maintenance, ...extra });
  cleanups.push(() => { ui.dispose(); surfaceFixture.dispose(); });
  const find = <T extends HTMLElement = HTMLButtonElement>(key: string): T =>
    surfaceFixture.scope.querySelectorAll<HTMLElement>("[data-focus]").find(node => node.dataset.focus === key)! as T;
  const click = (name: string) => {
    const surface = name === "manage-removed" ? "page"
      : name.startsWith("mode:") || name.startsWith("sort:") ? "display"
        : name.startsWith("status:") || name.startsWith("additional:") || name === "clear-all-filters" ? "filter" : null;
    const menu = surfaceFixture.scope.querySelector<HTMLElement>('[role="menu"]');
    const managementClose = surfaceFixture.scope.querySelector<HTMLButtonElement>('[data-action="close-removed-management"]');
    if (name === "manage-removed" && !menu && managementClose) { managementClose.click(); return; }
    const item = find(name);
    if (surface && (!menu || !item?.isConnected)) {
      if (menu) key(menu, "Escape");
      click(surface === "display" ? "display-management" : surface === "page" ? "library-actions" : "filters");
    } else if (name === "manage-removed" && !menu) click("library-actions");
    (find(name) as HTMLButtonElement).click();
  };
  const visibleIds = () => {
    const scope = ui.scrollElement.querySelector<HTMLElement>(".obe-home-library-results");
    if (scope) return Array.from(scope.querySelectorAll<HTMLElement>("[data-book-id]")).map(node => node.dataset.bookId);
    if (ui.captureSession().route === "home") return Array.from(ui.scrollElement.querySelectorAll<HTMLElement>(".obe-home-library-home-page [data-book-id]"), node => node.dataset.bookId);
    return [];
  };
  const searchIds = () => surfaceFixture.scope.querySelectorAll<HTMLElement>(".obe-home-library-search-result[data-book]").map(node => node.dataset.book);
  const menuItems = () => surfaceFixture.scope.querySelectorAll<HTMLButtonElement>(".obe-home-library-menu-item");
  const openNotImported = () => click("manage-removed");
  return { host, ui, snapshot, surfaceHost, surfaceFixture, openNotImported, open, importBooks, stats, maintenance, find, click, visibleIds, searchIds, menuItems, stale() { current = false; } };
}
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const settleBatch = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
async function openVaultImportDrawer(f: ReturnType<typeof fixture>) {
  if (f.ui.captureSession().route !== "library") f.ui.showLibrary();
  f.click("library-actions"); f.click("import-from-vault"); await settle();
  return f.surfaceFixture.scope.querySelector<HTMLElement>(".obe-home-library-vault-drawer")!;
}
function selectAllVaultFiles(drawer: HTMLElement) {
  for (const checkbox of Array.from(drawer.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]'))) {
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  }
}
function key(target: EventTarget, value: string, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event;
}
function input(f: ReturnType<typeof fixture>, value: string, composing = false) {
  const searchHost = f.surfaceFixture.scope.querySelector<HTMLElement>(".obe-home-library-search-host");
  if (!searchHost || searchHost.hidden) f.click(f.ui.captureSession().route === "home" ? "home-search" : "library-search");
  const node = f.find("search") as HTMLInputElement; node.value = value;
  node.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: composing })); return node;
}
function closeSearch(f: ReturnType<typeof fixture>) {
  if (!f.surfaceFixture.scope.querySelector<HTMLElement>(".obe-home-library-search-host")?.hidden) f.click("search-close");
}
function scanResult(rows: NotImportedScanResult["rows"], status: NotImportedScanResult["status"] = "complete"): NotImportedScanResult {
  return { status, rows, issues: [] };
}
function candidateFile(path: string, fill = "a") {
  const sha256 = fill.repeat(64), title = path.split("/").pop() || path;
  return { kind: "file" as const, key: `file:32:${sha256}`, title, paths: [path], sha256, byteSize: 32 };
}
function openCandidateList(f: ReturnType<typeof fixture>) {
  f.openNotImported();
}
function pointer(target: EventTarget, type: string, x: number, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, isPrimary: true, clientX: x, clientY: y }); target.dispatchEvent(event);
}

describe("home/library local page controller", () => {
  it("shares the sorting control's square geometry without adding a resting surface on mobile", () => {
    const css = document.createElement("style"); css.textContent = styles; document.head.append(css);
    cleanups.push(() => css.remove());
    const mobile = fixture(undefined, { mobile: true });
    const measure = (node: HTMLElement) => {
      const s = getComputedStyle(node);
      return [s.width, s.height, s.borderRadius, s.boxShadow, s.backgroundImage, s.backgroundColor];
    };
    const actions = (route: string) => [mobile.find(`${route}-search`), mobile.find("library-actions"), mobile.find("menu:first")];
    const home = actions("home").map(measure);
    mobile.ui.showLibrary();
    const sorting = measure(mobile.find("display-management"));
    expect(sorting).toEqual(["44px", "44px", "12px", "none", "none", "rgba(0, 0, 0, 0)"]);
    const library = [...actions("library"), mobile.find("filters")].map(measure);
    const geometry = [...home, ...library];
    expect(geometry).toEqual(geometry.map(() => sorting));
    const desktop = fixture(); desktop.ui.showLibrary();
    expect(measure(desktop.find("library-search")).slice(0, 3)).toEqual(["auto", "auto", "50%"]);
  });

  it("has one real import action in the confirmed zero-book home, and no synthetic cards or stats", () => {
    const f = fixture([]);
    expect(f.ui.element.textContent).toContain("Start with your first book");
    expect(f.ui.element.querySelectorAll('[data-action="import"]')).toHaveLength(1);
    expect(f.ui.element.querySelectorAll("[data-book-id]")).toHaveLength(0);
    expect(f.ui.element.querySelector('[data-action="stats"]')).toBeNull();
    f.click("state:import"); expect(f.importBooks).toHaveBeenCalledOnce();
  });
  it("shows exactly two newly registered books without fake resume or 0%", () => {
    const f = fixture(); expect(f.ui.element.textContent).toContain("Recently added");
    expect(f.ui.element.textContent).not.toContain("Continue reading"); expect(f.ui.element.textContent).not.toContain("0%");
    expect(f.visibleIds()).toEqual(["first", "second"]);
  });
  it("asks for notes only for rendered list rows or the active filter's eligible rows", () => {
    const request = vi.fn(), unknown = { status: "unknown" } as const;
    const f = fixture([
      book("alpha", { notes: unknown }),
      book("beta", { notes: unknown, intent: ready({ wanted: true, completed: false }) }),
      book("removed", { notes: unknown, libraryMembership: ready("removed") }),
    ], { onNeedNoteSummaries: request, batchSize: 1, preferences: { mode: "grid", sort: "title" } });
    expect(request).not.toHaveBeenCalled();
    f.ui.showLibrary(); expect(request).not.toHaveBeenCalled();
    f.click("mode:list"); expect(request.mock.lastCall).toEqual([["alpha"]]);
    f.click("more-results"); expect(request.mock.lastCall).toEqual([["alpha", "beta"]]);
    f.click("mode:grid"); f.click("status:wanted");
    f.click("additional:withNotes"); expect(request.mock.lastCall).toEqual([["beta"]]);
    expect(f.visibleIds()).toEqual([]);
    f.ui.update({ ...f.snapshot, books: f.snapshot.books.map(row => row.bookId === "beta"
      ? { ...row, notes: ready({ highlights: 1, withNotes: 1 }) } : row) });
    expect(f.visibleIds()).toEqual(["beta"]);
    request.mockClear(); f.ui.showHome(); f.ui.refresh(); expect(request).not.toHaveBeenCalled();
  });
  it.each([false, true])("defers the cold shelf until classification, then keeps it on refresh (resume=%s)", resumed => {
    const removed = book("removed", { libraryMembership: ready("removed") });
    const f = fixture([book("pending", { reading: { status: "loading" } }), removed]);
    expect(f.ui.element.querySelector('.obe-home-library-section, .obe-home-library-state, .obe-home-library-skeleton')).toBeNull();
    expect(f.ui.element.querySelector('[role="status"].obe-home-library-visually-hidden')?.textContent).toBe("Library is still being checked");
    expect(f.find("library-entry").disabled).toBe(false);
    const books = [resumed ? book("pending", { reading: ready({ hasResume: true, hasHistory: true, progress: 0.03 }) }) : book("pending"), removed];
    for (const status of ["ready", "loading"] as const) {
      f.ui.update({ ...f.snapshot, status, books });
      const shelves = f.ui.element.querySelectorAll<HTMLElement>("[data-shelf]");
      expect(Array.from(shelves, shelf => shelf.dataset.shelf)).toEqual([resumed ? "reading" : "recent"]);
      expect(f.visibleIds()).toEqual(["pending"]);
      expect(f.ui.element.querySelector('.obe-home-library-book-progress')?.textContent).toBe(resumed ? "3%" : undefined);
      expect(f.find("library-entry").textContent).toContain("1 book");
      expect(f.ui.element.querySelector('.obe-home-library-notice')).toBeNull();
    }
  });
  it("shows verified unread books when another book has a failed state without a permanent loading placeholder", () => {
    const f = fixture([
      book("failed", { reading: { status: "error", message: "controlled state failure" } }),
      book("verified-unread"),
    ]);
    expect(f.ui.element.textContent).toContain("Recently added");
    expect(f.ui.element.querySelector('.obe-home-library-wish-card[data-book-id="verified-unread"]')).not.toBeNull();
    expect(f.ui.element.querySelector('[data-book-id="failed"]')).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-home-pending")).toBeNull();
    expect(f.ui.element.textContent).not.toContain("Library is still being checked");
  });
  it("shows an unavailable state, not an endless loading placeholder, when no Home group is verifiable", () => {
    const f = fixture([book("failed", { reading: { status: "error", message: "controlled state failure" } })]);
    expect(f.ui.element.querySelector(".obe-home-library-home-pending")).toBeNull();
    expect(f.ui.element.textContent).toContain("Reading state unavailable");
    expect(f.ui.element.textContent).not.toContain("Library is still being checked");
    expect(f.ui.element.textContent).not.toContain("Start with your first book");
  });
  it("hides removed books from the active library and keeps their management separate", async () => {
    const active = book("active", { reading: ready({ hasResume: true, hasHistory: true }) });
    const removed = book("removed", { libraryMembership: ready("removed"), reading: ready({ hasResume: true, hasHistory: true }) });
    const missing = { kind: "missing" as const, key: "removed-record", bookId: removed.bookId, title: removed.title, paths: [] as const, byteSize: 32, sha256: "b".repeat(64) };
    const scan = vi.fn(async () => scanResult([missing]));
    const f = fixture([active, removed], { scanNotImported: scan });
    expect(f.visibleIds()).toEqual(["active"]);
    expect(f.ui.element.querySelector(".obe-home-library-entry-label")?.textContent).toContain("1 book");
    expect(f.ui.element.textContent).not.toContain("2 books"); expect(f.ui.element.querySelector('[role="tab"]')).toBeNull();
    f.ui.showLibrary(); expect(f.visibleIds()).toEqual(["active"]);
    expect(f.ui.element.textContent).toContain("1 book"); f.openNotImported(); await settle();
    expect(f.ui.element.querySelector('[role="tab"]')).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-removed-record")?.textContent).toContain("removed");
    expect(f.ui.captureSession().membership).toBe("active"); expect(scan).toHaveBeenCalledOnce();
    f.ui.showHome(); expect(f.visibleIds()).toEqual(["active"]);
    f.ui.showLibrary(); expect(f.visibleIds()).toEqual(["active"]);
  });
  it.each(["home", "library"] as const)("returns from the removed-record archive to the originating %s plus", async route => {
    const f = fixture([book("removed", { libraryMembership: ready("removed") })], { scanNotImported: async () => scanResult([]) });
    f.ui.showLibrary(); f.ui.scrollElement.scrollTop = 91;
    const libraryPosition = f.ui.captureSession().library;
    f.ui.showHome(); f.ui.scrollElement.scrollTop = 41;
    const homePosition = f.ui.captureSession().home;
    if (route === "library") f.ui.showLibrary();
    expect(f.ui.captureSession().route).toBe(route);
    f.click("library-actions");
    expect(f.menuItems().map(item => item.textContent)).toContain("Removed books and saved records");
    expect(f.surfaceFixture.menuRequests.at(-1)?.find(item => item.id === "manage-removed")).toMatchObject({ separatorBefore: true });
    f.click("manage-removed"); await settle();
    const archivedSession = f.ui.captureSession();
    expect(archivedSession.route).toBe(route);
    expect(archivedSession.home.top).toBe(homePosition.top);
    expect(archivedSession.library.top).toBe(libraryPosition.top);
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Removed books and saved records");
    expect(f.find("manage-removed-back").getAttribute("aria-label")).toBe(route === "home" ? "Back to home" : "Back to library");
    expect(document.activeElement).toBe(f.find("manage-removed-back"));
    f.find("manage-removed-back").click();
    expect(f.ui.captureSession().route).toBe(route);
    expect(document.activeElement).toBe(f.find("library-actions"));
    expect(f.ui.element.querySelector(route === "home" ? ".obe-home-library-home-page" : ".obe-home-library-library-page")).not.toBeNull();
    f.click("library-actions");
    expect(f.menuItems().map(item => item.textContent)).toContain("Removed books and saved records");
    key(f.ui.element, "Escape");
  });
  it("keeps the active shelf search and anchor when opening and closing removed-book management", async () => {
    const f = fixture([book("active"), book("other", { libraryMembership: ready("removed") })], {
      scanNotImported: async () => scanResult([{ kind: "missing", key: "removed", bookId: "other", title: "other", paths: [], byteSize: 32, sha256: "a".repeat(64) }]),
    });
    f.ui.showLibrary(); input(f, "active"); closeSearch(f);
    expect(f.ui.captureSession().query).toBe("active"); expect(f.ui.element.querySelector('[role="tab"]')).toBeNull();
    f.openNotImported(); await settle();
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Removed books and saved records");
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(f.ui.scrollElement.querySelector(".obe-home-library-results")).toBeNull();
    expect(f.visibleIds()).toEqual([]);
    f.click("manage-removed"); expect(f.ui.element.querySelector(".obe-home-library-removed-record")).toBeNull();
    expect(f.ui.captureSession().query).toBe("active"); expect(f.visibleIds()).toEqual(["active"]);
  });
  it("keeps ordinary unregistered EPUBs in the Vault drawer, not the removed-book manager", async () => {
    const scan = vi.fn(async () => scanResult([candidateFile("Books/Loose.epub")]));
    const f = fixture(undefined, { scanNotImported: scan, onImportNotImported: async () => true }); f.ui.showLibrary();
    expect(scan).not.toHaveBeenCalled(); expect(f.ui.element.querySelector('[role="tab"]')).toBeNull();
    f.click("library-actions"); f.find("manage-removed").focus(); f.click("manage-removed"); await settle();
    expect(document.activeElement).toBe(f.find("manage-removed-back"));
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Removed books and saved records");
    const management = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removed-content")!;
    expect(management.textContent).not.toContain("Books/Loose.epub");
    expect(management.querySelector(".obe-home-library-candidate")).toBeNull();
    expect(management.textContent).toContain("There are no items in this list yet.");
    f.click("manage-removed"); expect(f.ui.element.querySelector(".obe-home-library-removed-content")).toBeNull();
    expect(document.activeElement).toBe(f.find("library-actions"));
    const drawer = await openVaultImportDrawer(f);
    expect(drawer.textContent).toContain("Books/Loose.epub"); expect(scan).toHaveBeenCalledTimes(2);
    drawer.querySelector<HTMLButtonElement>('[data-action="close-vault-import"]')!.click();
    f.click("back"); expect(f.ui.captureSession().route).toBe("home");
  });
  it("shows an empty removed-management section without first-book onboarding", async () => {
    const f = fixture([], { scanNotImported: async () => scanResult([]) }); f.ui.showLibrary(); f.openNotImported(); await settle();
    const management = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removed-content")!;
    expect(management.textContent).toContain("There are no items in this list yet.");
    expect(management.textContent).not.toContain("Start with your first book"); f.click("manage-removed");
    expect(f.ui.captureSession().membership).toBe("active");
  });
  it("switches to visible removed-book management instead of appending it below a long shelf", async () => {
    const books = Array.from({ length: 24 }, (_, at) => book(`book-${at}`));
    const f = fixture(books, { batchSize: 6, scanNotImported: async () => scanResult([
      { kind: "missing", key: "removed-record", title: "Recovered records", bookId: "removed", paths: [], byteSize: 32, sha256: "b".repeat(64) },
    ]) });
    f.ui.showLibrary(); f.ui.scrollElement.scrollTop = 140; f.find("read:book-1").focus(); f.ui.captureSession();
    f.openNotImported(); await settle();
    expect(f.ui.scrollElement.querySelector(".obe-home-library-results")).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-removed-content")?.textContent).toContain("Recovered records");
    expect(f.visibleIds()).toEqual([]); expect(f.ui.scrollElement.scrollTop).toBe(0);
    expect(document.activeElement).toBe(f.find("manage-removed-back"));
    f.find("manage-removed-back").click();
    expect(f.ui.scrollElement.querySelector(".obe-home-library-results")).not.toBeNull();
    expect(f.ui.scrollElement.scrollTop).toBe(140); expect(f.visibleIds()).toHaveLength(6);
    expect(document.activeElement).toBe(f.find("library-actions"));
  });
  it("shows only persisted progress and keeps read, reading, new, and unknown states distinct", () => {
    const f = fixture([
      book("zero", { reading: ready({ hasResume: true, hasHistory: true, progress: 0 }) }),
      book("reading", { reading: ready({ hasResume: true, hasHistory: true, progress: 0.427 }) }),
      book("actual-full", { reading: ready({ hasResume: true, hasHistory: true, progress: 1 }) }),
      book("complete", { reading: ready({ hasResume: true, hasHistory: true }), intent: ready({ wanted: false, completed: true }) }),
      book("history", { reading: ready({ hasResume: false, hasHistory: true }) }),
      book("new"), book("resume-unknown", { reading: ready({ hasResume: true, hasHistory: true }) }),
      book("loading", { reading: { status: "loading" } }), book("error", { reading: { status: "error" } }),
      book("wanted", { intent: ready({ wanted: true, completed: false }) }),
    ]);
    f.ui.showLibrary();
    const progress = (id: string) => f.ui.element.querySelector<HTMLElement>(`[data-book-id="${id}"] .obe-home-library-book-progress`)!.textContent;
    expect(progress("zero")).toBe("0%"); // explicit stored zero is not the unknown state
    expect(progress("reading")).toBe("42%");
    expect(progress("actual-full")).toBe("100%"); // only the explicit stored end value, never completion inference
    expect(progress("complete")).toBe("Completed"); expect(progress("complete")).not.toContain("100%");
    expect(progress("history")).toBe("Reading progress unavailable");
    expect(progress("resume-unknown")).toBe("Reading progress unavailable");
    expect(progress("new")).toBe("New"); expect(progress("new")).not.toBe("Not started");
    expect(progress("wanted")).toBe("Want to read");
    expect(progress("loading")).toBe("Reading state loading…"); expect(progress("error")).toBe("Reading state unavailable");
    expect(f.visibleIds()).toHaveLength(10);
  });
  it("shows distinct real identities and accessible actions in Home shelves, list and grid", async () => {
    const ids = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd", "87654321-1234-4234-8234-123456789abc"];
    const same = { title: "Shared title", authors: ["Same author"] };
    const entries = [book(ids[0], { ...same, reading: ready({ hasResume: true, hasHistory: true }) }),
      book(ids[1], { ...same, intent: ready({ wanted: true, completed: false }) }),
      book(ids[2], { ...same, reading: ready({ hasResume: true, hasHistory: true }), intent: ready({ wanted: false, completed: true }) }), book("ordinary")];
    const before = structuredClone(entries), f = fixture(entries);
    for (const show of [() => {}, () => f.ui.showLibrary(), () => f.click("mode:grid")]) {
      show();
      const labels = Array.from(f.ui.element.querySelectorAll<HTMLElement>(".obe-home-library-book-identity"));
      expect(labels).toHaveLength(3); expect(new Set(labels.map(node => node.textContent)).size).toBe(3);
      for (const label of labels) {
        const card = label.closest<HTMLElement>("article[data-book-id]")!, id = card.dataset.bookId!;
        const prefix = label.textContent!.slice("Book ID: ".length);
        expect(label.isConnected).toBe(true); expect(label.hidden).toBe(false); expect(label.closest('[aria-hidden="true"]')).toBeNull();
        expect(getComputedStyle(label).display).not.toBe("none"); expect(id.startsWith(prefix)).toBe(true);
        if (id.startsWith("12345678")) expect(prefix.length).toBeGreaterThan(8);
        expect(card.getAttribute("aria-label")).toContain(label.textContent);
        for (const control of Array.from(card.querySelectorAll("button[data-action]"))) expect(control.getAttribute("aria-label")).toContain(label.textContent);
      }
      expect(f.ui.element.querySelector('[data-book-id="ordinary"] .obe-home-library-book-identity')).toBeNull();
    }
    f.click(`read:${ids[0]}`); await settle();
    expect(f.open).toHaveBeenCalledOnce(); expect(f.open).toHaveBeenCalledWith(ids[0], expect.objectContaining({ route: "library" }));
    expect(entries).toEqual(before);
  });
  it("retains full-snapshot collision labels when a status filter hides the other book", () => {
    const ids = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd"];
    const same = { title: "Shared title", authors: ["Same author"] };
    const f = fixture([book(ids[0], { ...same, reading: ready({ hasResume: true, hasHistory: true }) }), book(ids[1], same)]);
    f.ui.showLibrary(); const before = f.ui.element.querySelector('[data-book-id] .obe-home-library-book-identity')!.textContent;
    f.click("filters"); f.click("status:reading"); expect(f.visibleIds()).toEqual([ids[0]]);
    expect(f.ui.element.querySelector(".obe-home-library-book-identity")!.textContent).toBe(before);
    f.click("mode:grid"); f.ui.refresh();
    expect(f.ui.element.querySelector(".obe-home-library-book-identity")!.textContent).toBe(before);
  });
  it("adds identity copy only for actual collisions and removes it when the snapshot no longer collides", () => {
    const one = book("first-id", { title: "Shared", authors: ["Author"] }), two = book("second-id", { title: "Shared", authors: ["Author"] });
    const f = fixture([one]); expect(f.ui.element.querySelector(".obe-home-library-book-identity")).toBeNull();
    f.ui.update({ ...f.snapshot, books: [one, two] }); f.ui.showLibrary();
    expect(f.ui.element.querySelectorAll(".obe-home-library-book-identity")).toHaveLength(2);
    f.ui.update({ ...f.snapshot, books: [one] });
    expect(f.ui.element.querySelector(".obe-home-library-book-identity")).toBeNull();
    expect(f.find(`read:${one.bookId}`).getAttribute("aria-label")).not.toContain("Book ID:");
  });
  it("only focuses search when explicitly requested, not on normal library entry", () => {
    const f = fixture(); f.click("library-entry");
    expect(document.activeElement).not.toBe(f.find("search"));
    f.ui.showHome(); f.click("home-search"); expect(document.activeElement).toBe(f.find("search"));
    expect(f.surfaceFixture.scope.querySelectorAll("input[type=search]")).toHaveLength(1);
  });
  it("keeps page filters and shelf position independent from shared search across both routes", () => {
    vi.useFakeTimers();
    const reading = book("reading", { title: "Reading Atlas", reading: ready({ hasResume: true, hasHistory: true }), notes: ready({ highlights: 2, withNotes: 1 }) });
    const wanted = book("wanted", { title: "Wishlist", intent: ready({ wanted: true, completed: false }) });
    const f = fixture([reading, wanted]); f.ui.showLibrary(); f.ui.scrollElement.scrollTop = 73;
    f.click("filters"); f.click("status:reading"); f.click("additional:withNotes");
    expect(f.visibleIds()).toEqual(["reading"]); expect(f.find("filters").dataset.active).toBe("true");
    expect(f.find("filters").querySelector(".obe-home-library-filter-count")?.textContent).toBe("2");
    key(f.ui.element, "Escape");

    input(f, "no-such-title"); vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual([]); expect(f.visibleIds()).toEqual(["reading"]);
    closeSearch(f);
    expect(document.activeElement).toBe(f.find("library-search")); expect(f.ui.scrollElement.scrollTop).toBe(73);
    expect(f.ui.captureSession()).toMatchObject({ query: "no-such-title", status: "reading", withNotes: true });

    f.click("library-search"); expect((f.find("search") as HTMLInputElement).value).toBe("no-such-title");
    f.click("clear-search"); expect(f.ui.captureSession().query).toBe(""); expect(f.searchIds()).toEqual([]);
    expect(f.surfaceFixture.scope.querySelector(".obe-home-library-search-empty")?.textContent).toBe("Search your library");
    closeSearch(f); expect(f.visibleIds()).toEqual(["reading"]); expect(f.ui.captureSession().status).toBe("reading");

    input(f, "Wishlist"); vi.advanceTimersByTime(200); expect(f.searchIds()).toEqual(["wanted"]); closeSearch(f);
    f.ui.showHome(); f.click("home-search");
    expect((f.find("search") as HTMLInputElement).value).toBe("Wishlist"); expect(f.searchIds()).toEqual(["wanted"]);
    expect(f.ui.captureSession().status).toBe("reading"); closeSearch(f);
  });
  it("uses the SDK filter menu, applies status and additional conditions with AND, and resets only filters", () => {
    vi.useFakeTimers();
    const reading = book("reading-good", { title: "Needle A", reading: ready({ hasResume: true, hasHistory: true }),
      notes: ready({ highlights: 1, withNotes: 1 }), source: ready("missing" as const) });
    const noNotes = book("reading-no-notes", { title: "Needle B", reading: ready({ hasResume: true, hasHistory: true }),
      notes: ready({ highlights: 1, withNotes: 0 }), source: ready("missing" as const) });
    const available = book("reading-available", { title: "Needle C", reading: ready({ hasResume: true, hasHistory: true }),
      notes: ready({ highlights: 1, withNotes: 1 }), source: ready("available" as const) });
    const unread = book("unread", { title: "Needle D", notes: ready({ highlights: 1, withNotes: 1 }), source: ready("missing" as const) });
    const wanted = book("wanted", { title: "Needle E", reading: ready({ hasResume: false, hasHistory: true }),
      intent: ready({ wanted: true, completed: false }), notes: ready({ highlights: 1, withNotes: 1 }), source: ready("missing" as const) });
    const completed = book("completed", { title: "Needle F", reading: ready({ hasResume: false, hasHistory: true }),
      intent: ready({ wanted: false, completed: true }), notes: ready({ highlights: 1, withNotes: 1 }), source: ready("missing" as const) });
    const f = fixture([completed, unread, available, wanted, noNotes, reading], { scanNotImported: async () => scanResult([]) }); f.ui.showLibrary();

    const filterButton = () => f.find("filters");
    expect(filterButton().getAttribute("aria-haspopup")).toBe("menu");
    expect(filterButton().querySelector('[data-icon="sliders-horizontal"]')).not.toBeNull();
    expect(filterButton().dataset.active).toBe("false");
    expect(filterButton().querySelector<HTMLElement>(".obe-home-library-filter-count")?.hidden).toBe(true);
    f.click("filters");
    expect(f.surfaceFixture.menuRequests).toHaveLength(1);
    expect(f.surfaceFixture.panelRequests).toHaveLength(0);
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(f.surfaceFixture.menuElements()).toHaveLength(1);
    const initialRequest = f.surfaceFixture.menuRequests.at(-1)!;
    expect(initialRequest.map(item => item.id)).toEqual([
      "status:all", "status:reading", "status:wanted", "status:completed",
      "additional:withNotes", "additional:missingSource",
    ]);
    expect(initialRequest.some(item => item.id === "clear-all-filters")).toBe(false);
    expect([...new Set(initialRequest.map(item => item.group))]).toEqual(["Reading status", "Record status"]);
    expect(initialRequest.filter(item => item.id.startsWith("status:") && item.checked)).toEqual([initialRequest[0]]);
    expect(f.menuItems().map(item => item.dataset.focus)).toEqual(initialRequest.map(item => item.id));
    expect(f.menuItems().every(item => !item.disabled)).toBe(true);
    expect(document.activeElement).toBe(f.find("status:all"));
    key(f.surfaceFixture.menuElements()[0]!, "End");
    expect(document.activeElement).toBe(f.find("additional:missingSource"));
    key(f.surfaceFixture.menuElements()[0]!, "Escape");
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(document.activeElement).toBe(filterButton());

    f.click("display-management"); f.click("sort:title"); f.click("mode:grid");
    expect(f.ui.captureSession()).toMatchObject({ sort: "title", mode: "grid" });
    input(f, "Needle"); vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual(["reading-good", "reading-no-notes", "reading-available", "unread", "wanted", "completed"]);
    closeSearch(f);
    f.find("read:reading-good").focus(); f.ui.scrollElement.scrollTop = 72;
    const anchorId = f.ui.captureSession().library.anchor?.bookId;
    expect(anchorId).toBe("reading-good");

    const choose = (id: string) => {
      f.click("filters");
      const request = f.surfaceFixture.menuRequests.at(-1)!;
      const statuses = request.filter(item => item.id.startsWith("status:"));
      expect(statuses.filter(item => item.checked).map(item => item.id)).toEqual([`status:${f.ui.captureSession().status}`]);
      expect(f.surfaceFixture.menuElements()).toHaveLength(1);
      f.click(id);
      expect(f.surfaceFixture.menuElements()).toHaveLength(0);
      expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
      expect(document.activeElement).toBe(filterButton());
    };
    choose("status:reading");
    expect(f.visibleIds()).toEqual(["reading-good", "reading-no-notes", "reading-available"]);
    expect(f.find("filters").dataset.active).toBe("true");
    expect(f.find("filters").querySelector(".obe-home-library-filter-count")?.textContent).toBe("1");
    expect(f.find("filters").querySelector<HTMLElement>(".obe-home-library-filter-count")?.hidden).toBe(false);
    expect(f.ui.element.querySelector("[data-library-count]")?.getAttribute("aria-label")).toContain("Currently reading books");
    expect(f.ui.element.querySelector(".obe-home-library-toolbar-count-compact")?.textContent).toBe("3 books");

    choose("additional:withNotes");
    expect(f.visibleIds()).toEqual(["reading-good", "reading-available"]);
    choose("additional:missingSource");
    expect(f.visibleIds()).toEqual(["reading-good"]);
    expect(f.ui.element.querySelector("[data-library-count]")?.getAttribute("aria-label")).toContain("2 filters");
    expect(f.find("filters").querySelector(".obe-home-library-filter-count")?.textContent).toBe("3");

    for (const [status, expected] of [["all", ["reading-good", "unread", "wanted", "completed"]],
      ["wanted", ["wanted"]], ["completed", ["completed"]]] as const) {
      choose(`status:${status}`);
      expect(f.visibleIds()).toEqual(expected);
    }
    f.click("filters");
    const activeRequest = f.surfaceFixture.menuRequests.at(-1)!;
    expect(activeRequest.map(item => item.id)).toEqual([
      "clear-all-filters", "status:all", "status:reading", "status:wanted", "status:completed",
      "additional:withNotes", "additional:missingSource",
    ]);
    expect(activeRequest[0]).toMatchObject({ id: "clear-all-filters", label: "Reset", disabled: false });
    expect(activeRequest[1]).toMatchObject({ id: "status:all", separatorBefore: true });
    const activeMenu = f.surfaceFixture.menuElements()[0]!;
    const activeItems = f.menuItems();
    expect(activeItems[0]?.dataset.focus).toBe("clear-all-filters");
    expect(activeItems[0]?.disabled).toBe(false);
    expect(document.activeElement).toBe(activeItems[0]);
    const children = Array.from(activeMenu.children);
    expect(children.indexOf(activeItems[0]!)).toBe(0);
    expect(children.slice(1, children.indexOf(f.find("status:all"))).some(node => node.getAttribute("role") === "separator")).toBe(true);
    expect(children.slice(children.indexOf(f.find("status:completed")) + 1,
      children.indexOf(f.find("additional:withNotes"))).some(node => node.getAttribute("role") === "separator")).toBe(true);
    expect(activeRequest.filter(item => item.id.startsWith("status:") && item.checked).map(item => item.id)).toEqual(["status:completed"]);
    expect(activeRequest.filter(item => item.id.startsWith("additional:") && item.checked).map(item => item.id))
      .toEqual(["additional:withNotes", "additional:missingSource"]);

    f.click("clear-all-filters");
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(document.activeElement).toBe(filterButton());
    expect(f.ui.captureSession()).toMatchObject({ query: "Needle", status: "all", withNotes: false, missingSource: false,
      sort: "title", mode: "grid" });
    expect(f.visibleIds()).toEqual(["reading-good", "reading-no-notes", "reading-available", "unread", "wanted", "completed"]);
    expect(f.ui.scrollElement.scrollTop).toBe(72);
    expect(f.ui.captureSession().library.anchor?.bookId).toBe(anchorId);
    expect(f.ui.element.querySelector("[role=grid]")).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-grid")).not.toBeNull();
    expect(f.ui.element.querySelector("[data-library-count]")?.getAttribute("aria-label")).toBe("6 books");
    expect(f.ui.element.querySelector(".obe-home-library-toolbar-count-compact")?.textContent).toBe("6 books");
    expect(filterButton().dataset.active).toBe("false");
    expect(filterButton().querySelector<HTMLElement>(".obe-home-library-filter-count")?.hidden).toBe(true);
    f.click("library-search");
    expect((f.find("search") as HTMLInputElement).value).toBe("Needle");
    expect(f.searchIds()).toEqual(["reading-good", "reading-no-notes", "reading-available", "unread", "wanted", "completed"]);
    closeSearch(f);

    f.click("filters");
    expect(f.surfaceFixture.menuRequests.at(-1)?.some(item => item.id === "clear-all-filters")).toBe(false);
    expect(f.surfaceFixture.menuElements()).toHaveLength(1);
    key(f.surfaceFixture.menuElements()[0]!, "Escape");
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(document.activeElement).toBe(filterButton());
    f.click("display-management");
    const displayRequest = f.surfaceHost.menuRequests.at(-1)!;
    expect([...new Set(displayRequest.map(item => item.group).filter((group): group is string => Boolean(group)))])
      .toEqual(["Sort", "Display"]);
    expect(f.menuItems().find(item => item.textContent === "Title")?.getAttribute("aria-checked")).toBe("true");
  });
  it("marks one native checked choice per display group without adding duplicate check icons", () => {
    const f = fixture(); f.ui.showLibrary(); f.click("display-management");
    expect(f.surfaceHost.menuRequests).toHaveLength(1);
    const selected = f.menuItems().filter(item => item.getAttribute("aria-checked") === "true");
    expect(selected.map(item => item.dataset.focus)).toEqual(["sort:recent", "mode:list"]);
    const request = f.surfaceHost.menuRequests.at(-1)!;
    expect(request.filter(item => item.checked).map(item => item.id)).toEqual(["sort:recent", "mode:list"]);
    expect(request.some(item => item.icon === "check")).toBe(false);
    expect(selected.every(item => item.querySelector('[data-icon="check"]') === null)).toBe(true);
  });
  it("opens a search result through the book host and restores the caller anchor", async () => {
    vi.useFakeTimers();
    const f = fixture([book("first"), book("second", { title: "Second Title" })]); f.ui.showLibrary();
    f.ui.scrollElement.scrollTop = 64; f.find("read:first").focus(); f.ui.captureSession();
    input(f, "Second"); vi.advanceTimersByTime(200); expect(f.searchIds()).toEqual(["second"]);
    f.click("search-result:second"); await settle();
    expect(f.open).toHaveBeenCalledWith("second", expect.objectContaining({ route: "library" }));
    const context = f.open.mock.calls[0]![1];
    expect(context.session.query).toBe("Second"); expect(context.session.library.top).toBe(64);
    f.ui.restoreSession(context.session, true);
    expect(f.ui.captureSession().route).toBe("library"); expect(f.ui.scrollElement.scrollTop).toBe(64);
    expect(document.activeElement).toBe(f.find("read:first"));
  });
  it("uses the display menu for list/grid and preserves result order and anchor", () => {
    const f = fixture([book("z"), book("a")]); f.ui.showLibrary();
    f.find("read:z").focus(); const before = f.visibleIds(); f.click("mode:grid");
    expect(f.visibleIds()).toEqual(before); expect(f.ui.captureSession().library.anchor?.bookId).toBe("z");
    expect(f.ui.element.querySelector("[role=grid]")).toBeNull(); expect(f.ui.captureSession().mode).toBe("grid");
    f.click("display-management"); expect(f.menuItems().find(item => item.textContent === "Grid view")?.getAttribute("aria-checked")).toBe("true");
    key(f.ui.element, "Escape"); f.click("mode:list"); expect(f.visibleIds()).toEqual(before);
  });
  it("debounces shared search, waits for Chinese IME composition, and keeps results out of page filters", () => {
    vi.useFakeTimers();
    const f = fixture([book("one", { title: "Thinking Fast", authors: ["Daniel"] }), book("two", { title: "Slow" })]); f.ui.showLibrary();
    f.click("library-search"); const search = f.find("search");
    search.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input(f, "慢", true); vi.advanceTimersByTime(500);
    expect(f.searchIds()).toEqual([]); expect(f.ui.captureSession().query).toBe("");
    expect(f.surfaceFixture.scope.querySelector(".obe-home-library-search-empty")?.textContent).toBe("Search your library");
    f.click("clear-search"); expect((f.find("search") as HTMLInputElement).value).toBe("慢");
    search.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    vi.advanceTimersByTime(199); expect(f.searchIds()).toEqual([]); expect(f.ui.captureSession().query).toBe("");
    vi.advanceTimersByTime(1); expect(f.searchIds()).toEqual([]); expect(f.ui.captureSession().query).toBe("慢");
    input(f, "Slow"); vi.advanceTimersByTime(100); input(f, "Thinking"); vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual(["one"]); expect(f.ui.captureSession().query).toBe("Thinking");
    input(f, "Daniel"); vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual(["one"]); expect(f.ui.captureSession().query).toBe("Daniel");
    expect(f.visibleIds()).toEqual(["two", "one"]);
    closeSearch(f); expect(f.visibleIds()).toEqual(["two", "one"]);
  });
  it("does not run a queued search after leaving the page or disposing the owner", () => {
    vi.useFakeTimers(); const f = fixture(); f.ui.showLibrary(); input(f, "first"); f.ui.showHome();
    vi.advanceTimersByTime(200); expect(f.ui.captureSession().route).toBe("home");
    f.ui.showLibrary(); input(f, "second"); f.ui.dispose(); vi.advanceTimersByTime(200);
    expect(f.host.childElementCount).toBe(0);
  });
  it("keeps four native reading-status choices single-select and outside tab/grid semantics", () => {
    const f = fixture([
      book("wanted", { intent: ready({ wanted: true, completed: false }) }),
      book("read", { reading: ready({ hasResume: true, hasHistory: true }) }),
      book("completed", { intent: ready({ wanted: false, completed: true }) }),
    ]);
    f.ui.showLibrary(); expect(f.find("status:all")).toBeUndefined();
    for (const [status, expected] of [["all", ["read", "completed", "wanted"]], ["reading", ["read"]],
      ["wanted", ["wanted"]], ["completed", ["completed"]]] as const) {
      f.click("filters");
      const menu = f.surfaceFixture.menuElements()[0]!;
      expect(menu.getAttribute("role")).toBe("menu");
      expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
      expect(menu.querySelector("[role=tablist], [role=grid]")).toBeNull();
      const request = f.surfaceFixture.menuRequests.at(-1)!;
      const statuses = request.filter(item => item.id.startsWith("status:"));
      expect(statuses.map(item => item.id)).toEqual(["status:all", "status:reading", "status:wanted", "status:completed"]);
      expect(statuses.filter(item => item.checked).map(item => item.id)).toEqual([`status:${f.ui.captureSession().status}`]);
      expect(f.menuItems().some(item => item.dataset.focus === `status:${status}`)).toBe(true);
      f.click(`status:${status}`);
      expect(f.surfaceFixture.menuElements()).toHaveLength(0);
      expect(document.activeElement).toBe(f.find("filters"));
      expect(f.ui.captureSession().status).toBe(status);
      expect(f.visibleIds()).toEqual(expected);
    }
  });
  it("keeps known books on loading/failure and does not turn an unknown total into zero", () => {
    const f = fixture(); f.ui.update({ ...f.snapshot, status: "error", message: "controlled read failure" });
    expect(f.ui.element.textContent).toContain("Count unavailable"); expect(f.ui.element.textContent).toContain("controlled read failure");
    expect(f.visibleIds()).toHaveLength(2); expect(f.ui.element.textContent).not.toContain("Start with your first book");
    f.ui.update({ ...f.snapshot, status: "loading", books: [] }); expect(f.ui.element.textContent).toContain("Loading…");
    expect(f.ui.element.textContent).not.toContain("0 books");
  });
  it("does not call a missing-source book readable and uses the host's actual recovery choice", async () => {
    const missing = book("missing", { source: ready("missing" as const) });
    const choice = vi.fn(), f = fixture([missing], { onOpenMissingBook: choice }); f.ui.showLibrary(); f.click("read:missing"); await settle();
    expect(choice).toHaveBeenCalledOnce(); expect(f.open).not.toHaveBeenCalled();
    expect(f.ui.element.textContent).toContain("Original unavailable");
    const noChoice = fixture([missing]); noChoice.ui.showLibrary(); noChoice.click("read:missing"); await settle();
    expect(noChoice.open).not.toHaveBeenCalled(); expect(noChoice.ui.element.textContent).toContain("Use the available note or recovery actions");
  });
  it("keeps read, review and more as independent controls without nested buttons", async () => {
    const review = vi.fn(), f = fixture([book("one", { notes: ready({ highlights: 12, withNotes: 3 }) })], { onOpenReview: review });
    f.ui.showLibrary(); f.click("review:one"); await settle();
    expect(review).toHaveBeenCalledOnce(); expect(f.open).not.toHaveBeenCalled();
    f.click("menu:one"); expect(f.surfaceFixture.menuElements()).toHaveLength(1); expect(f.open).not.toHaveBeenCalled();
    expect(f.ui.element.querySelector("button button")).toBeNull(); expect(f.ui.element.textContent).toContain("12 highlights, including 3 with notes");
  });
  it.each(["home", "library"])("keeps direct card reading without a redundant book-menu Read action on %s", async route => {
    const f = fixture([book("one")], { getBookActions: () => [{ id: "wanted", label: "Add to want to read", run() {} }] });
    if (route === "library") f.ui.showLibrary();
    f.click("menu:one");
    expect(f.menuItems().map(item => item.textContent?.trim())).toEqual(["Add to want to read"]);
    expect(f.open).not.toHaveBeenCalled();
    key(f.ui.element, "Escape"); f.click("read:one"); await settle();
    expect(f.open).toHaveBeenCalledWith("one", expect.objectContaining({ route }));
  });
  it("dispatches the exact action rendered even if the host membership changes before redraw", async () => {
    let removed = false;
    const remove = vi.fn(async () => undefined), restore = vi.fn(async () => undefined);
    const f = fixture([book("one")], { getBookActions: () => [removed
      ? { id: "restore", label: "Put back in library", run: restore }
      : { id: "remove", label: "Remove from library", run: remove }] });
    f.ui.showLibrary(); f.click("menu:one");
    const shown = f.menuItems()[0]!;
    expect(shown.textContent).toContain("Remove from library");
    removed = true; // Host state changes, but the rendered menu has not been replaced.
    shown.click(); await settle();
    expect(f.surfaceFixture.menuSelections).toEqual(["remove"]);
    expect(remove).toHaveBeenCalledOnce(); expect(restore).not.toHaveBeenCalled();
    shown.click(); expect(f.surfaceFixture.menuSelections).toEqual(["remove"]);
    expect(remove).toHaveBeenCalledOnce(); expect(restore).not.toHaveBeenCalled();
  });
  it("refreshes an already-open put-back menu to expose original recovery when the source disappears", async () => {
    let f!: ReturnType<typeof fixture>, sourceAvailable = true;
    const row = () => book("removed", { libraryMembership: ready("removed" as const), source: ready(sourceAvailable ? "available" as const : "missing" as const) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const recoverSource = vi.fn(async () => { sourceAvailable = true; publish(); });
    const putBack = vi.fn(async () => { sourceAvailable = false; publish(); throw new Error("original EPUB is missing"); });
    const getBookActions = () => sourceAvailable
      ? [{ id: "restore-book", label: "Put back in library", run: putBack }]
      : [{ id: "restore-original", label: "Restore original EPUB", run: recoverSource }];
    f = fixture([row()], { getBookActions }); f.ui.showLibrary({ membership: "removed" }); f.click("menu:removed");
    f.menuItems().find(item => item.textContent?.includes("Put back in library"))!.click(); await settle();
    expect(putBack).toHaveBeenCalledOnce();
    expect(f.menuItems().some(item => item.textContent?.includes("Put back in library"))).toBe(false);
    expect(f.menuItems().some(item => item.textContent?.includes("Restore original EPUB"))).toBe(true);
    f.menuItems().find(item => item.textContent?.includes("Restore original EPUB"))!.click(); await settle();
    expect(recoverSource).toHaveBeenCalledOnce(); expect(sourceAvailable).toBe(true);
  });

  it("retires a rejected stale undo and exposes original recovery before put-back in the Removed filter", async () => {
    let f!: ReturnType<typeof fixture>, membership: "active" | "removed" = "active", sourceAvailable = true;
    const row = () => book("one", { libraryMembership: ready(membership), source: ready(sourceAvailable ? "available" as const : "missing" as const) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const recoverSource = vi.fn(async () => { sourceAvailable = true; publish(); });
    const putBack = vi.fn(async () => { membership = "active"; publish(); });
    const remove = vi.fn(async () => {
      membership = "removed"; publish();
      return { kind: "home-library-undo" as const, bookId: "one", bookTitle: "one", run: async () => { throw new Error("original EPUB is missing"); } };
    });
    const getBookActions = () => membership !== "removed" ? [{ id: "remove", label: "Remove from library", run: remove }]
      : sourceAvailable ? [{ id: "restore", label: "Put back in library", run: putBack }]
        : [{ id: "restore-original", label: "Restore original EPUB", run: recoverSource }];
    f = fixture([row()], { getBookActions });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems()[0]!.click(); await settle();
    expect(f.find("undo-removal")).toBeDefined();
    sourceAvailable = false; publish(); // The source disappears while the old one-use Undo is still visible.
    f.click("undo-removal"); await settle();
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    expect(f.ui.element.textContent).toContain("original EPUB is missing");
    f.openNotImported(); expect(f.visibleIds()).toEqual([]);
    expect(f.ui.element.querySelector('.obe-home-library-removed-record[data-book-id="one"]')).not.toBeNull();
    f.click("menu:one");
    expect(f.menuItems().some(item => item.textContent?.includes("Put back in library"))).toBe(false);
    f.menuItems().find(item => item.textContent?.includes("Restore original EPUB"))!.click(); await settle();
    expect(recoverSource).toHaveBeenCalledOnce(); expect(membership).toBe("removed");
    f.click("menu:one"); f.menuItems().find(item => item.textContent?.includes("Put back in library"))!.click(); await settle();
    expect(putBack).toHaveBeenCalledOnce(); expect(membership).toBe("active");
  });
  it("executes removal and its one-use undo through the actual menu with a simulated host", async () => {
    let f!: ReturnType<typeof fixture>, membership: "active" | "removed" = "active";
    const row = () => book("one", { title: "One book", libraryMembership: ready(membership) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const undo = vi.fn(async () => {
      if (membership !== "removed") throw new Error("Removal can no longer be undone safely");
      membership = "active"; publish();
    });
    const remove = vi.fn(async () => {
      if (membership !== "active") throw new Error("Book is no longer on the active shelf");
      membership = "removed"; publish();
      return { kind: "home-library-undo" as const, bookId: "one", bookTitle: "One book", run: undo };
    });
    f = fixture([row()], { getBookActions: () => [{ id: "remove-book", label: "Remove from library", run: remove }] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems()[0].click(); await settle();
    expect(remove).toHaveBeenCalledOnce(); expect(membership).toBe("removed");
    expect(f.visibleIds()).toEqual([]); expect(f.ui.element.textContent).toContain("One book was moved out of your library.");
    f.click("undo-removal"); await settle();
    expect(undo).toHaveBeenCalledOnce(); expect(membership).toBe("active"); expect(f.visibleIds()).toEqual(["one"]);
  });
  it("keeps a removed book's data-only backup separate from restoring it", async () => {
    let f!: ReturnType<typeof fixture>, membership: "active" | "removed" = "removed";
    const row = () => book("removed", { title: "Missing book", libraryMembership: ready(membership), source: ready("missing" as const) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const backup = vi.fn(async () => undefined);
    const restore = vi.fn(async () => { membership = "active"; publish(); });
    f = fixture([row()], { getBookActions: () => [
      { id: "restore-book", label: "Put back in library", run: restore },
      { id: "backup-book", label: "Back up reading data", run: backup },
    ] });
    f.ui.showLibrary({ membership: "removed" }); expect(f.visibleIds()).toEqual([]);
    expect(f.ui.element.querySelector('.obe-home-library-removed-record[data-book-id="removed"]')).not.toBeNull();
    f.click("menu:removed");
    expect(f.surfaceFixture.menuElements()[0]?.textContent).toContain("The original book is unavailable; a backup can include saved reading data only.");
    f.menuItems().find(item => item.textContent?.includes("Back up reading data"))!.click(); await settle();
    expect(backup).toHaveBeenCalledOnce(); expect(membership).toBe("removed"); expect(f.visibleIds()).toEqual([]);
    expect(f.ui.element.querySelector('.obe-home-library-removed-record[data-book-id="removed"]')).not.toBeNull();
    f.click("menu:removed"); f.menuItems().find(item => item.textContent?.includes("Put back in library"))!.click(); await settle();
    expect(restore).toHaveBeenCalledOnce(); expect(membership).toBe("active");
    expect(f.visibleIds()).toEqual([]); f.click("manage-removed");
    expect(f.visibleIds()).toEqual(["removed"]);
  });
  it.each([false, true])("keeps the missing-source locate choice separate from ordinary reading (capability=%s)", async canLocate => {
    const choice = vi.fn(), f = fixture([book("missing", { source: ready("missing" as const) })], { onOpenMissingBook: canLocate ? choice : undefined });
    f.ui.showLibrary(); f.click("menu:missing");
    const locate = f.menuItems().find(item => item.textContent?.trim().startsWith("Locate original"))!;
    expect(locate).toBeDefined(); expect(locate.disabled).toBe(!canLocate);
    expect(f.menuItems().some(item => item.textContent?.trim() === "Read")).toBe(false);
    locate.click(); await settle(); expect(choice).toHaveBeenCalledTimes(canLocate ? 1 : 0); expect(f.open).not.toHaveBeenCalled();
  });
  it.each([
    ["menu:first", 430, 494],
    ["menu:second", 210, 344],
  ] as const)("passes %s app-viewport anchor coordinates to the SDK Menu", (focus, x, y) => {
    const f = fixture([book("first"), book("second")], {
      getBookActions: () => [{ id: "wanted", label: "Add to want to read", icon: "bookmark", run() {} }],
    });
    f.ui.showLibrary();
    Object.defineProperties(f.ui.element, {
      clientWidth: { configurable: true, value: 393 },
      clientHeight: { configurable: true, value: 500 },
      getBoundingClientRect: { configurable: true, value: () => ({ left: 100, top: 50, right: 493, bottom: 550,
        width: 393, height: 500, x: 100, y: 50, toJSON() {} }) },
    });
    Object.defineProperty(f.find(focus), "getBoundingClientRect", { configurable: true,
      value: () => ({ left: x, top: y - 44, right: x + 44, bottom: y, width: 44, height: 44, x, y: y - 44, toJSON() {} }) });
    f.click(focus);
    const menu = f.surfaceFixture.menuElements()[0]!;
    expect(menu).toBeDefined();
    expect(menu.parentElement).toBe(f.surfaceFixture.mount);
    expect(menu.closest(".obe-home-library")).toBeNull();
    expect(menu.style.left).toBe(`${x}px`);
    expect(menu.style.top).toBe(`${y}px`);
    expect(f.menuItems().map(item => item.textContent?.trim())).toEqual(["Add to want to read"]);
  });
  it("uses the explicit platform signal for search and keeps filters native on a narrow toolbar", () => {
    const desktop = fixture([book("one")]);
    expect(desktop.ui.element.dataset.mobile).toBe("false");
    const mobile = fixture([book("one")], { mobile: true });
    expect(mobile.ui.element.dataset.mobile).toBe("true"); expect(mobile.ui.element.classList.contains("obe-home-library-mobile")).toBe(true);
    mobile.ui.showLibrary(); mobile.click("library-search");
    expect(mobile.surfaceFixture.panelRequests.at(-1)?.kind).toBe("search");
    expect(mobile.surfaceFixture.modalContainers()).toHaveLength(1);
    expect(mobile.surfaceFixture.scope.querySelector(".obe-home-library-search-input")).not.toBeNull();
    expect(mobile.surfaceFixture.panelRequests.at(-1)?.kind).toBe("search");
    expect(mobile.surfaceFixture.modalContainers()).toHaveLength(1);
    const toolbar = Array.from(styles.matchAll(/(?:^|\n)\.obe-home-library-list-toolbar\s*\{([^}]+)\}/g)).at(-1)?.[1] || "";
    const tools = Array.from(styles.matchAll(/\.obe-home-library-list-toolbar \.obe-home-library-tools\s*\{([^}]+)\}/g)).at(-1)?.[1] || "";
    expect(toolbar).toMatch(/flex-wrap:\s*nowrap/); expect(tools).toMatch(/flex-wrap:\s*nowrap/);
    expect(styles).toMatch(/\.obe-home-library-header\.obe-home-library-list-toolbar\s*\{[^}]*grid-template-columns:44px 1fr/);
    Object.defineProperty(mobile.ui.element, "clientWidth", { configurable: true, value: 340 }); window.dispatchEvent(new Event("resize"));
    expect(mobile.ui.element.dataset.layout).toBe("narrow");
    closeSearch(mobile);
    const panelsBeforeFilter = mobile.surfaceFixture.panelRequests.length;
    mobile.click("filters");
    expect(mobile.surfaceFixture.menuElements()).toHaveLength(1);
    expect(mobile.surfaceFixture.menuRequests.at(-1)?.map(item => item.id)).toEqual([
      "status:all", "status:reading", "status:wanted", "status:completed",
      "additional:withNotes", "additional:missingSource",
    ]);
    expect(mobile.surfaceFixture.panelRequests).toHaveLength(panelsBeforeFilter);
    expect(mobile.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(mobile.find("filters").querySelector('[data-icon="sliders-horizontal"]')).not.toBeNull();
    key(mobile.surfaceFixture.menuElements()[0]!, "Escape");
    expect(mobile.surfaceFixture.menuElements()).toHaveLength(0);
    expect(document.activeElement).toBe(mobile.find("filters"));
  });
  it("hides only zero-note summaries while retaining highlight review and mark actions", () => {
    const entries = [
      book("highlights-no-notes", { notes: ready({ highlights: 4, withNotes: 0 }) }),
      book("no-highlights", { notes: ready({ highlights: 0, withNotes: 0 }) }),
      book("unknown", { notes: { status: "unknown" } }),
      book("failed", { notes: { status: "error", message: "controlled query failure" } }),
      book("with-notes", { notes: ready({ highlights: 3, withNotes: 1 }) }),
    ];
    const f = fixture(entries, {
      onOpenReview: vi.fn(),
      getBookActions: () => [{ id: "wanted", label: "Add to want to read", run() {} }],
    });
    f.ui.showLibrary();
    expect(f.visibleIds()).toHaveLength(entries.length); // zero notes never removes the book
    const row = (id: string) => f.ui.element.querySelector(`[data-book-id="${id}"]`)!;
    expect(row("highlights-no-notes").querySelector('[data-action="review"]')).not.toBeNull();
    expect(row("highlights-no-notes").querySelector(".obe-home-library-note-summary")).toBeNull();
    expect(row("highlights-no-notes").querySelector(".obe-home-library-note-state")).toBeNull();
    expect(row("highlights-no-notes").querySelector('[data-action="book-menu"]')).not.toBeNull();
    expect(row("no-highlights").querySelector('[data-action="review"]')).toBeNull();
    expect(row("no-highlights").querySelector(".obe-home-library-note-summary")).toBeNull();
    expect(row("no-highlights").querySelector('[data-action="book-menu"]')).not.toBeNull();
    expect(row("with-notes").querySelector('[data-action="review"]')).not.toBeNull();
    expect(row("with-notes").querySelector(".obe-home-library-note-summary")?.textContent).toContain("3 highlights, including 1 with notes");
    for (const id of ["unknown", "failed"]) {
      expect(row(id).querySelector(".obe-home-library-note-state")).toBeNull();
      expect(row(id).querySelector(".obe-home-library-note-summary")).toBeNull();
      expect(row(id).querySelector('[data-action="book-menu"]')).not.toBeNull();
    }
    f.click("menu:highlights-no-notes");
    expect(f.menuItems().some(item => item.textContent?.includes("Notes and exports"))).toBe(true);
    expect(f.menuItems().some(item => item.textContent?.includes("Add to want to read"))).toBe(true);
    key(f.ui.element, "Escape");
    f.click("menu:no-highlights");
    expect(f.menuItems().some(item => item.textContent?.includes("Notes and exports"))).toBe(false);
    expect(f.menuItems().some(item => item.textContent?.includes("Add to want to read"))).toBe(true);
    key(f.ui.element, "Escape");
    f.click("menu:unknown");
    expect(f.menuItems().some(item => item.textContent?.includes("Notes and exports"))).toBe(true);
    expect(f.menuItems().some(item => item.textContent?.includes("Add to want to read"))).toBe(true);
    key(f.ui.element, "Escape");
    f.click("menu:failed");
    expect(f.menuItems().some(item => item.textContent?.includes("Retry note summary"))).toBe(false);
    expect(f.menuItems().some(item => item.textContent?.includes("Notes and exports"))).toBe(true);
    key(f.ui.element, "Escape");
    f.click("menu:with-notes");
    expect(f.menuItems().some(item => item.textContent?.includes("Notes and exports"))).toBe(true);
  });
  it("moves backup and restore into the plus menu without merging unrelated statistics actions", async () => {
    const f = fixture(); f.ui.showLibrary(); f.click("library-actions");
    expect(f.menuItems().map(node => node.textContent)).toEqual(["Import books", "Backup and restore"]);
    expect(f.menuItems().some(node => node.textContent?.includes("Reading statistics"))).toBe(false);
    const maintenance = f.menuItems().find(node => node.textContent?.includes("Backup and restore"))!; maintenance.click(); await settle();
    expect(f.maintenance).toHaveBeenCalledOnce(); expect(f.stats).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled();
  });
  it("keeps device, sample, Vault, and backup entry points in the single plus menu", async () => {
    const sample = vi.fn(async () => undefined), scan = vi.fn(async () => scanResult([]));
    const f = fixture([], { onImportSample: sample, scanNotImported: scan, onImportNotImported: async () => true });
    f.ui.showLibrary(); f.click("library-actions");
    expect(f.menuItems().map(node => node.textContent)).toEqual([
      "Import books", "Import sample book", "Import from Vault", "Backup and restore", "Removed books and saved records",
    ]);
    f.menuItems()[1]!.click(); await settle();
    expect(sample).toHaveBeenCalledOnce(); expect(f.importBooks).not.toHaveBeenCalled();
  });
  it("shares the right-side plus menu and offers a sample only after a confirmed empty-readable-library check", () => {
    const sample = vi.fn(), usable = book("usable", { source: ready("available" as const) });
    const f = fixture([usable], { onImportSample: sample });
    for (const route of ["home", "library"] as const) {
      if (route === "home") f.ui.showHome(); else f.ui.showLibrary();
      const plus = f.find("library-actions");
      expect(plus.parentElement?.classList.contains("obe-home-library-header-actions")).toBe(true);
      f.click("library-actions"); expect(f.menuItems().map(item => item.textContent)).not.toContain("Import sample book");
      key(f.ui.element, "Escape");
    }
    const recordsOnly = fixture([book("records", { source: ready("missing" as const) })], { onImportSample: sample });
    recordsOnly.ui.showLibrary(); recordsOnly.click("library-actions");
    expect(recordsOnly.menuItems().map(item => item.textContent)).toContain("Import sample book");
    const removedOnly = fixture([book("removed", { libraryMembership: ready("removed"), source: ready("available" as const) })], { onImportSample: sample });
    removedOnly.ui.showHome(); removedOnly.click("library-actions");
    expect(removedOnly.menuItems().map(item => item.textContent)).toContain("Import sample book");
    expect(removedOnly.menuItems().map(item => item.textContent)).toContain("Removed books and saved records");
    const pendingSource = fixture([book("pending", { source: { status: "loading" } })], { onImportSample: sample });
    pendingSource.ui.showHome(); pendingSource.click("library-actions");
    expect(pendingSource.menuItems().map(item => item.textContent)).not.toContain("Import sample book");
    const loading = fixture([], { onImportSample: sample }); loading.ui.update({ ...loading.snapshot, status: "loading" });
    loading.click("library-actions"); expect(loading.menuItems().map(item => item.textContent)).not.toContain("Import sample book");
  });
  it("shows only a real enabled statistics summary, and never imports the Demo fixture", async () => {
    const f = fixture(); expect(f.ui.element.querySelector(".obe-home-library-stats-summary")).toBeNull();
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: true, scope: "local", hasRecords: true, todaySeconds: 90, weekSeconds: 121, weekDays: 2, unsaved: true }) });
    expect(f.find("stats").textContent).toContain("Today 1 min"); expect(f.find("stats").textContent).toContain("This device");
    expect(f.find("stats").textContent).toContain("Statistics not yet saved");
    f.click("stats"); await settle(); expect(f.stats).toHaveBeenCalledOnce();
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: true, scope: "shared", hasRecords: true, todaySeconds: 180, weekSeconds: 241, weekDays: 3 }) });
    expect(f.find("stats").textContent).toContain("Today 3 min"); expect(f.find("stats").textContent).toContain("Synced statistics");
    expect(f.find("stats").getAttribute("aria-label")).toContain("Synced statistics");
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: false, scope: "local", hasRecords: true, todaySeconds: 90, weekSeconds: 121, weekDays: 2 }) });
    expect(f.find("stats").textContent).toContain("Reading statistics · This device");
    expect(f.find("stats").textContent).not.toContain("Today");
    f.click("stats"); expect(f.stats).toHaveBeenCalledTimes(2);
  });
  it("keeps the original statistics entry available for a known zero, but not unknown or failed reads", () => {
    const f = fixture();
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: true, scope: "local", hasRecords: false, todaySeconds: 0, weekSeconds: 0, weekDays: 0 }) });
    expect(f.find("stats").textContent).toContain("Today 0 min");
    expect(f.find("stats").textContent).toContain("0 days this week");
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: true, scope: "local", hasRecords: true, todaySeconds: 60, weekSeconds: 60, weekDays: 1 }) });
    expect(f.find("stats").textContent).toContain("Today 1 min · 1 day this week");
    expect(f.find("stats").textContent).not.toContain("1 days this week");
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: true, scope: "local", hasRecords: true, todaySeconds: 180, weekSeconds: 300, weekDays: 3 }) });
    expect(f.find("stats").textContent).toContain("Today 3 min · 3 days this week");
    f.ui.update({ ...f.snapshot, stats: { status: "unknown" } });
    expect(f.ui.element.querySelector(".obe-home-library-stats-summary")).toBeNull();
    f.ui.update({ ...f.snapshot, stats: { status: "error", message: "Storage read failed" } });
    expect(f.ui.element.querySelector(".obe-home-library-stats-summary")).toBeNull();
    f.ui.update({ ...f.snapshot, stats: ready({ enabled: false, scope: "local", hasRecords: false, todaySeconds: 0, weekSeconds: 0, weekDays: 0 }) });
    expect(f.find("stats").textContent).toContain("Reading statistics · This device");
    expect(f.find("stats").textContent).not.toContain("Today");
  });
  it("leaves unknown notes out of a confirmed count and labels partial filter results", async () => {
    const f = fixture([book("unknown", { notes: { status: "unknown" } }), book("has", { notes: ready({ highlights: 1, withNotes: 1 }) })]);
    f.ui.showLibrary(); f.click("filters"); f.click("additional:withNotes"); await settle();
    expect(f.visibleIds()).toEqual(["has"]); expect(f.ui.element.textContent).toContain("Partial results");
    f.click("filters");
    expect(f.surfaceFixture.menuRequests.at(-1)?.find(item => item.id === "additional:withNotes")?.checked).toBe(true);
    f.click("additional:withNotes"); expect(f.visibleIds()).toHaveLength(2);
  });
  it("closes the SDK Menu on activation, preserves facts, and reopens with a retry after failure", async () => {
    let fail = true, resolve: (() => void) | undefined;
    const run = vi.fn(async () => { await new Promise<void>(done => { resolve = done; }); if (fail) throw new Error("controlled save failure"); });
    const getBookActions = (): HomeLibraryAction[] => [{ id: "wanted", label: "Want to read", checked: false, run }];
    const f = fixture([book("one")], { getBookActions }); f.ui.showLibrary(); f.click("menu:one");
    f.menuItems().at(-1)!.click();
    expect(f.surfaceFixture.menuSelections).toEqual(["wanted"]);
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(run).toHaveBeenCalledOnce(); expect(f.ui.captureSession().status).toBe("all");
    resolve!(); await settle();
    const failureMenu = f.surfaceFixture.menuElements()[0]!;
    expect(failureMenu.textContent).toContain("controlled save failure");
    expect(f.menuItems().find(item => item.dataset.menuId === "wanted")?.getAttribute("aria-checked")).toBe("false");
    const retry = f.menuItems().find(item => item.dataset.menuId === "__retry")!;
    expect(retry.textContent).toBe("Retry"); fail = false; retry.click();
    expect(f.surfaceFixture.menuSelections).toEqual(["wanted", "__retry"]);
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    resolve!(); await settle();
    expect(run).toHaveBeenCalledTimes(2); expect(f.surfaceFixture.menuElements()).toHaveLength(0);
  });
  it("keeps checked state independent of focus and returns from a child menu through its explicit Back action", async () => {
    const f = fixture([book("one")], { getBookActions: () => [{ id: "sub", label: "More", children: [{ id: "yes", label: "Checked", checked: true, run() {} }, { id: "no", label: "Other", run() {} }] }] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems().at(-1)!.click();
    expect(f.surfaceFixture.menuSelections).toEqual(["sub"]);
    const checked = f.menuItems().find(item => item.dataset.menuId === "yes")!;
    expect(checked.getAttribute("aria-checked")).toBe("true");
    key(f.surfaceFixture.menuElements()[0]!, "End"); expect(document.activeElement).toBe(f.menuItems().at(-1));
    expect(checked.getAttribute("aria-checked")).toBe("true");
    const back = f.menuItems().find(item => item.dataset.menuId === "__back")!;
    back.click(); expect(f.surfaceFixture.menuSelections).toEqual(["sub", "__back"]);
    expect(f.menuItems().some(item => item.dataset.menuId === "sub")).toBe(true);
    key(f.surfaceFixture.menuElements()[0]!, "Escape"); await settle();
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(document.activeElement).toBe(f.find("menu:one"));
  });
  it("anchors right-click and Shift+F10 to the same book context", async () => {
    const f = fixture(); f.ui.showLibrary();
    const firstTrigger = f.find("menu:first");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true }); f.find("read:first").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true); expect(f.surfaceFixture.menuAnchors.at(-1)).toBe(firstTrigger);
    expect(f.surfaceFixture.menuElements()).toHaveLength(1);
    key(f.surfaceFixture.menuElements()[0]!, "Escape"); await settle();
    const secondTrigger = f.find("menu:second"); key(f.find("read:second"), "F10", true);
    expect(f.surfaceFixture.menuAnchors.at(-1)).toBe(secondTrigger);
    expect(f.surfaceFixture.menuElements()).toHaveLength(1);
    key(f.surfaceFixture.menuElements()[0]!, "Escape"); await settle();
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
  });
  it("suppresses a drag's trailing mouse click and text-selection clicks, but permits keyboard activation", async () => {
    const f = fixture(); f.ui.showLibrary(); const target = f.find("read:first");
    pointer(target, "pointerdown", 10, 10); pointer(target, "pointermove", 60, 10); pointer(window, "pointerup", 60, 10);
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); expect(f.open).not.toHaveBeenCalled();
    const range = document.createRange(); range.selectNodeContents(target); document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    expect(document.getSelection()!.isCollapsed).toBe(false);
    expect(f.ui.scrollElement.contains(document.getSelection()!.anchorNode)).toBe(true);
    target.click(); expect(f.open).not.toHaveBeenCalled(); document.getSelection()!.removeAllRanges();
    target.click(); await settle(); expect(f.open).toHaveBeenCalledOnce();
  });
  it("preserves query, per-page scroll and neighbor focus on removal, and resets on workspace replacement", () => {
    const f = fixture(); f.ui.showLibrary(); f.ui.scrollElement.scrollTop = 80; f.find("read:first").focus();
    const state = f.ui.captureSession(); expect(state.library.anchor?.bookId).toBe("first");
    f.ui.update({ ...f.snapshot, books: [book("second")] }); expect(document.activeElement).toBe(f.find("read:second"));
    f.ui.showHome(); f.ui.restoreSession(state); expect(f.ui.captureSession().route).toBe("library");
    f.ui.update({ ...f.snapshot, workspaceKey: "workspace-B" });
    expect(f.ui.captureSession()).toMatchObject({ workspaceKey: "workspace-B", route: "home", query: "", status: "all" });
    f.ui.restoreSession(state); expect(f.ui.captureSession().workspaceKey).toBe("workspace-B");
  });
  it("drops legacy historyOnly state from restored sessions instead of hiding books or activating a filter", () => {
    const position = { top: 0, anchor: null, shelves: {}, focus: null };
    const legacy = { workspaceKey: "workspace-A", route: "library", query: "", status: "all", membership: "active",
      withNotes: false, missingSource: false, historyOnly: true, sort: "recent", mode: "list", home: position, library: position };
    const oldSession = legacy as unknown as HomeLibrarySession;
    const books = [book("unread"), book("history", { reading: ready({ hasHistory: true, hasResume: false }) })];
    const f = fixture(books, { session: oldSession });
    for (const restore of [() => {}, () => f.ui.restoreSession(oldSession)]) {
      restore();
      expect(f.visibleIds()).toEqual(expect.arrayContaining(["unread", "history"]));
      expect(f.visibleIds()).toHaveLength(2);
      expect("historyOnly" in f.ui.captureSession()).toBe(false);
      expect(f.find("filters").dataset.active).toBe("false");
    }
  });
  it("restores a captured Home archive origin without reopening the transient archive on a new UI owner", async () => {
    const books = [book("removed", { libraryMembership: ready("removed") })];
    const scanNotImported = async () => scanResult([]);
    const f = fixture(books, { scanNotImported });
    f.ui.showHome(); f.click("library-actions"); f.click("manage-removed"); await settle();
    const captured = f.ui.captureSession();
    expect(captured.route).toBe("home");
    const replacement = fixture(books, { session: captured, scanNotImported });
    expect(replacement.ui.captureSession().route).toBe("home");
    expect(replacement.ui.element.querySelector(".obe-home-library-management-view")).toBeNull();
    f.ui.showLibrary();
    expect(f.ui.captureSession().route).toBe("library");
    expect(f.ui.element.querySelector(".obe-home-library-management-view")).toBeNull();
    f.ui.update({ ...f.snapshot, workspaceKey: "workspace-B" });
    expect(f.ui.captureSession()).toMatchObject({ workspaceKey: "workspace-B", route: "home" });
    expect(f.ui.element.querySelector(".obe-home-library-management-view")).toBeNull();
  });
  it("keeps legacy removed-archive sessions on the Library route by default", () => {
    const position = { top: 0, anchor: null, shelves: {}, focus: null };
    const legacy = { workspaceKey: "workspace-A", route: "library" as const, query: "", status: "all" as const, membership: "removed" as const,
      withNotes: false, missingSource: false, sort: "recent" as const, mode: "list" as const, home: position, library: position };
    const f = fixture([book("removed", { libraryMembership: ready("removed") })], {
      session: legacy as HomeLibrarySession, scanNotImported: async () => scanResult([]),
    });
    expect(f.ui.element.querySelector(".obe-home-library-management-view")).not.toBeNull();
    expect(f.ui.captureSession().route).toBe("library");
    expect(f.find("manage-removed-back").getAttribute("aria-label")).toBe("Back to library");
    f.find("manage-removed-back").click();
    expect(f.ui.captureSession().route).toBe("library");
    expect(document.activeElement).toBe(f.find("library-actions"));
    f.ui.update({ ...f.snapshot, workspaceKey: "workspace-B" });
    expect(f.ui.captureSession()).toMatchObject({ workspaceKey: "workspace-B", route: "home" });
    expect(f.ui.element.querySelector(".obe-home-library-management-view")).toBeNull();
  });
  it("keeps the menu and return focus on the selected shelf when one book has two marks", async () => {
    const f = fixture([book('both', { intent: ready({ wanted: true, completed: true }) })]);
    const trigger = (shelf: string) => f.ui.element.querySelector<HTMLButtonElement>(`[data-shelf="${shelf}"] [data-action="book-menu"]`)!;
    expect(trigger('wanted')).toBeTruthy(); trigger('completed').focus(); trigger('completed').click();
    expect(f.surfaceFixture.menuAnchors.at(-1)).toBe(trigger('completed'));
    f.ui.update(f.snapshot); key(f.surfaceFixture.menuElements()[0]!, 'Escape'); await settle();
    expect(document.activeElement).toBe(trigger('completed')); expect(trigger('wanted').getAttribute('aria-expanded')).toBe('false');
  });
  it("opens Home at the most recently read book but preserves a swipe during a passive refresh", () => {
    const reading = (id: string, time: string) => book(id, { reading: ready({ hasResume: true, hasHistory: true, lastReadAt: time }) });
    const older = reading("older", "2026-01-01"), newer = reading("newer", "2026-02-01");
    const f = fixture([older]);
    const shelf = () => f.ui.element.querySelector<HTMLElement>('[data-shelf="reading"]')!;
    // Model the hydrated first card moving right when a more recent book arrives.
    const rect = (left: number) => ({ left, right: left + 200, top: 0, bottom: 80, width: 200, height: 80 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      const track = this.parentElement;
      return rect(track?.dataset.shelf === 'reading' ? Array.from(track.children).indexOf(this) * 200 - track.scrollLeft : 0);
    });
    f.ui.update({ ...f.snapshot, books: [older, newer] });
    expect(shelf().firstElementChild?.getAttribute('data-book-id')).toBe('newer'); expect(shelf().scrollLeft).toBe(0);
    shelf().scrollLeft = 123; f.ui.scrollElement.scrollTop = 77;
    const state = f.ui.captureSession(); f.ui.refresh(); expect(shelf().scrollLeft).toBe(123);
    f.ui.showLibrary(); f.ui.showHome(); expect(shelf().scrollLeft).toBe(0);
    f.ui.restoreSession(state); expect(f.ui.scrollElement.scrollTop).toBe(77); expect(shelf().scrollLeft).toBe(0);
  });
  it.each([false, true])("opens Home at the top from the Library back button and stays there during hydration (mobile=%s)", mobile => {
    const f = fixture(undefined, { mobile, onRetry: vi.fn() });
    const scroll = f.ui.scrollElement;
    let cardTop = 400;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      if (this === scroll) return new DOMRect(0, 0, 360, 320);
      if (this.dataset.bookId) return new DOMRect(0, cardTop - scroll.scrollTop, 112, 140);
      return new DOMRect(0, 0, 360, 0);
    });
    Object.defineProperties(scroll, { scrollHeight: { value: 600 }, clientHeight: { value: 320 } });
    expect(scroll.scrollTop).toBe(0);
    scroll.scrollTop = 280; // Previous Home visit was at its bottom with a book in view.
    f.find("read:first").focus();
    const readingReturn = f.ui.captureSession();
    expect(readingReturn.home.anchor?.bookId).toBe("first");
    f.ui.update(f.snapshot); f.ui.refresh();
    expect(scroll.scrollTop).toBe(280);
    f.ui.showLibrary();
    f.click("back");
    expect(scroll.scrollTop).toBe(0);
    expect(document.activeElement).toBe(scroll.querySelector("h1"));
    cardTop += 64; // A late state update can insert a section before the old card.
    f.ui.update(f.snapshot);
    expect(scroll.scrollTop).toBe(0);
    expect(f.ui.captureSession().home).toMatchObject({ top: 0, anchor: null });
    f.click("library-actions");
    expect(f.menuItems().map(item => item.textContent)).not.toContain("Refresh list");

    cardTop -= 64;
    f.ui.restoreSession(readingReturn);
    expect(scroll.scrollTop).toBe(280);
    expect(document.activeElement).toBe(f.find("read:first"));
  });
  it("starts the newly sorted library at its first row without changing the view or filter", () => {
    const f = fixture([book('Z', { addedAt: '2026-02-01' }), book('A', { addedAt: '2026-01-01' })]);
    f.ui.showLibrary(); expect(f.visibleIds()).toEqual(['Z', 'A']);
    f.ui.scrollElement.scrollTop = 400; f.find('read:Z').focus(); f.click('sort:title');
    expect(f.visibleIds()).toEqual(['A', 'Z']); expect(f.ui.scrollElement.scrollTop).toBe(0);
    expect(f.ui.captureSession()).toMatchObject({ mode: 'list', status: 'all', library: { top: 0, anchor: null } });
    expect(document.activeElement).toBe(f.find('display-management'));
    f.ui.update({ ...f.snapshot, books: [...f.snapshot.books, book('0')] });
    expect(f.visibleIds()[0]).toBe('0'); expect(f.ui.scrollElement.scrollTop).toBe(0);
  });
  it("keeps local state and focus independent from another leaf on passive updates", () => {
    const f = fixture(); f.ui.showLibrary(); const neighbor = document.createElement("input"); document.body.append(neighbor); neighbor.focus();
    f.ui.update({ ...f.snapshot, books: [book("second")] }); expect(document.activeElement).toBe(neighbor);
    expect(f.ui.captureSession().route).toBe("library");
  });
  it.each(["update", "refresh", "workspace"] as const)("preserves another leaf's text selection when a stale Library button retains focus (%s)", operation => {
    const f = fixture(); f.ui.showLibrary(); f.find("read:first").focus();
    const reader = document.createElement("p"); reader.textContent = "Reader passage"; document.body.append(reader);
    const range = document.createRange(); range.selectNodeContents(reader);
    const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    // Selecting a non-focusable Reader surface need not move activeElement away
    // from the old Library control. That control alone no longer owns focus.
    expect(document.activeElement).toBe(f.find("read:first"));
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    if (operation === "refresh") f.ui.refresh();
    else f.ui.update({ ...f.snapshot, workspaceKey: operation === "workspace" ? "workspace-B" : f.snapshot.workspaceKey });
    expect(focus).not.toHaveBeenCalled();
    expect(selection.isCollapsed).toBe(false); expect(selection.toString()).toBe("Reader passage");
    expect(selection.getRangeAt(0)).toBe(range); expect(range.commonAncestorContainer).toBe(reader);
    // An explicit host return, unlike a passive snapshot, may reclaim focus.
    f.ui.restoreSession(undefined, true);
    expect(f.ui.element.contains(document.activeElement)).toBe(true);
  });
  it.each([
    ["update", false], ["refresh", false], ["update", true], ["refresh", true],
  ] as const)("distinguishes renewed Library focus from reselecting the same Reader range (%s, reselected=%s)", (operation, reselected) => {
    const f = fixture(); f.ui.showLibrary(); const target = f.find("read:first"); target.focus();
    const reader = document.createElement("p"); reader.textContent = "Reader passage"; document.body.append(reader);
    const range = document.createRange(); range.selectNodeContents(reader);
    const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    // Host event port: some browsers retain an external range when a button
    // receives focus. JSDOM collapses it, so deliver the retained-range focusin
    // state explicitly; this is not Native browser qualification.
    target.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    document.dispatchEvent(new Event("selectionchange")); // A queued old event must not revoke renewed focus.
    if (reselected) pointer(reader, "pointerdown", 10, 10); // New gesture; identical endpoints are not old ownership.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    if (operation === "refresh") f.ui.refresh(); else f.ui.update(f.snapshot);
    if (reselected) {
      expect(focus).not.toHaveBeenCalled(); expect(selection.toString()).toBe("Reader passage");
      expect(selection.getRangeAt(0)).toBe(range);
    } else {
      expect(focus).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(f.find("read:first"));
    }
  });
  it("batches a long result set and retains a focused rendered book across refresh", () => {
    const entries = Array.from({ length: 8 }, (_, i) => book(`book-${i}`)), f = fixture(entries, { batchSize: 3 });
    f.ui.showLibrary(); expect(f.visibleIds()).toHaveLength(3); f.click("more-results"); expect(f.visibleIds()).toHaveLength(6);
    f.find("read:book-5").focus(); f.ui.update(f.snapshot); expect(f.visibleIds()).toHaveLength(6); expect(document.activeElement).toBe(f.find("read:book-5"));
  });
  it("registers each real cover occurrence separately and releases owned registrations", () => {
    const released = vi.fn(), mountCover = vi.fn((_element: HTMLElement, _bookId: string) => released);
    const f = fixture([book("one")], { mountCover });
    expect(mountCover).toHaveBeenCalledTimes(2); expect(mountCover.mock.calls[0][0]).not.toBe(mountCover.mock.calls[1][0]);
    f.ui.showLibrary(); expect(released).toHaveBeenCalledTimes(2); f.ui.dispose(); expect(released).toHaveBeenCalledTimes(3);
  });
  it("retains loaded cover nodes when appending cards and releases them on sort and mode changes", () => {
    const registered = new Set<HTMLElement>();
    const f = fixture([book("first"), book("second"), book("third")], {
      batchSize: 1,
      mountCover(node) {
        registered.add(node);
        return () => { expect(registered.delete(node)).toBe(true); };
      },
    });
    const check = () => expect([...registered]).toEqual(Array.from(f.ui.scrollElement.querySelectorAll(".obe-home-library-cover")));
    f.ui.showLibrary(); check();
    const initial = f.find("read:first").querySelector(".obe-home-library-cover");
    f.click("more-results"); check();
    expect(f.find("read:first").querySelector(".obe-home-library-cover")).toBe(initial);
    expect(f.find("more-results").getAttribute("aria-label")).toBe("Show more books (2 of 3)");
    f.click("sort:title"); check();
    expect(initial?.isConnected).toBe(false);
    f.click("mode:grid"); check();
    while (f.find("more-results")) { f.click("more-results"); check(); }
    expect(f.visibleIds()).toEqual(["first", "second", "third"]);
    expect(document.activeElement).toBe(f.find("read:third"));
    f.ui.dispose(); expect(registered.size).toBe(0);
  });
  it.each(["list", "grid"] as const)("keeps unchanged %s covers only for passive updates owned by this workspace", mode => {
    const mounted = new Set<HTMLElement>(), releases = vi.fn();
    const f = fixture([book("a"), book("b"), book("c")], {
      preferences: { mode }, onOpenReview: vi.fn(),
      mountCover(node) {
        mounted.add(node);
        return () => { expect(mounted.delete(node)).toBe(true); releases(); };
      },
    });
    f.ui.showLibrary(); releases.mockClear();
    const first = f.find("read:a"), changed = f.find("read:b");
    f.ui.update({ ...f.snapshot, books: [book("a"), book("b", {
      reading: ready({ hasHistory: true, hasResume: true, progress: 0.75 }),
      notes: ready({ highlights: 2, withNotes: 1 }),
    })] });
    expect(f.find("read:a")).toBe(first); expect(changed.isConnected).toBe(false);
    expect(f.find("read:b").getAttribute("aria-label")).toContain("75%");
    if (mode === "list") expect(f.find("review:b")).toBeDefined();
    expect(mounted.size).toBe(2); expect(releases).toHaveBeenCalledTimes(2);
    expect([...mounted].every(node => node.isConnected)).toBe(true);

    // A duplicate changes both identity labels even if the original row is unchanged.
    const duplicate = [book("a"), book("b", { title: "a" })];
    f.ui.update({ ...f.snapshot, books: duplicate });
    expect(first.isConnected).toBe(false);
    expect(f.find("read:a").getAttribute("aria-label")).toContain("Book ID: a");
    const labeled = f.find("read:a");
    f.ui.update({ ...f.snapshot, books: duplicate, status: "loading" });
    expect(labeled.isConnected).toBe(false);
    f.ui.update(f.snapshot); const old = f.find("read:a");
    f.ui.update({ ...f.snapshot, workspaceKey: "other" });
    expect(old.isConnected).toBe(false);
    f.ui.dispose(); expect(mounted.size).toBe(0);
  });

  it("opens the collection from its title and chevron without paging or view-all buttons", () => {
    const f = fixture([book('marked', { intent: ready({ wanted: true, completed: false }) }), book('unmarked')]);
    const link = f.find('all:wanted'); expect(link.closest('h2')).not.toBeNull();
    expect(link.textContent).toBe('Reading wishlist'); expect(link.querySelector('[data-icon="chevron-right"]')).not.toBeNull();
    expect(f.ui.element.querySelector('[data-action="shelf-scroll"]')).toBeNull();
    expect(f.ui.element.textContent).not.toMatch(/View all .* books/);
    link.click(); expect(f.ui.captureSession().status).toBe('wanted'); expect(f.visibleIds()).toEqual(['marked']);
  });
  it.each([false,true])('pans with a desktop mouse drag but leaves touch to the native scroller (mobile=%s)', mobile => {
    const f = fixture([book('one')], { mobile });
    const track = f.ui.element.querySelector<HTMLElement>('[data-shelf]')!;
    Object.defineProperties(track, { clientWidth: {value: 200}, scrollWidth: {value: 600} });
    let target = f.find('read:one');
    const drag = (type: string, x: number) => {
      const event = new Event(type, { bubbles:true, cancelable:true });
      Object.assign(event, { pointerId:1, isPrimary:true, button:0, buttons:type==='pointerup'?0:1, pointerType:mobile?'touch':'mouse', clientX:x, clientY:20 }); target.dispatchEvent(event); return event;
    };
    drag('pointerdown',180); expect(drag('pointermove',60).defaultPrevented).toBe(!mobile);
    expect(track.scrollLeft).toBe(mobile ? 0 : 120);
    if (!mobile) {
      f.ui.update(f.snapshot); target = f.find('read:one'); drag('pointermove',40);
      expect(target.closest<HTMLElement>('[data-shelf]')!.scrollLeft).toBe(140);
    }
    drag('pointerup',60); expect(target.closest('[data-shelf]')?.hasAttribute('data-dragging')).toBe(false);
    target.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1})); expect(f.open).not.toHaveBeenCalled();
    drag('pointerdown',80); drag('pointerup',80); target.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1})); expect(f.open).toHaveBeenCalledOnce();
  });
  it('pans a desktop shelf with the mouse wheel and lets page scrolling resume at its edge', () => {
    const f = fixture(), track = f.ui.element.querySelector<HTMLElement>('[data-shelf]')!;
    let left=0; Object.defineProperties(track,{ clientWidth:{value:200}, scrollWidth:{value:500},
      scrollLeft:{get:()=>left,set:(n:number)=>{ left=Math.max(0,Math.min(300,n)); }} });
    const wheel = (deltaY:number, extras:WheelEventInit={}) => { const ev = new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY,...extras}); track.dispatchEvent(ev); return ev.defaultPrevented; };
    expect(wheel(80)).toBe(true); expect(left).toBe(80); expect(wheel(300)).toBe(true); expect(left).toBe(300);
    expect(wheel(10)).toBe(false); expect(wheel(-20,{ctrlKey:true})).toBe(false); expect(wheel(-20,{deltaX:12})).toBe(false); expect(left).toBe(300);
  });
  it("drops optional note counts before medium-width identity copy, without removing review text (CSS contract)", () => {
    const medium = styles.match(/@container obe-home-library \(max-width:959px\) \{([\s\S]*?)\}\s*(?=@container)/)![1];
    expect(medium).toMatch(/\.obe-home-library-note-summary\s*\{\s*display:\s*none/);
    expect(medium).not.toContain(".obe-home-library-button-label");
    const f = fixture([book("one", { notes: ready({ highlights: 12, withNotes: 3 }) })], { onOpenReview: vi.fn() });
    f.ui.showLibrary();
    expect(f.find("review:one").getAttribute("aria-label")).toContain("one");
    expect(f.find("review:one").textContent).toBe("Notes and exports");
    expect(f.ui.element.querySelector(".obe-home-library-note-summary")!.textContent).toContain("12 highlights");
  });
  it("calculates responsive grid columns from this root instead of the window", () => {
    const f = fixture(); Object.defineProperty(f.ui.element, "clientWidth", { configurable: true, value: 393 });
    f.ui.showLibrary(); f.click("mode:grid"); window.dispatchEvent(new Event("resize"));
    expect(f.ui.element.dataset.layout).toBe("compact");
    expect(f.ui.element.querySelector<HTMLElement>(".obe-home-library-grid")!.style.getPropertyValue("--obe-home-library-columns")).toBe("2");
  });
  it("fences disposed/stale actions and does not let old cleanup remove a replacement UI", async () => {
    const f = fixture(); f.ui.showLibrary(); const old = f.find("read:first"); f.stale(); old.click(); expect(f.open).not.toHaveBeenCalled();
    f.ui.dispose(); old.click(); expect(f.open).not.toHaveBeenCalled();
    const fresh = createHomeLibraryUi({ root: f.host, snapshot: f.snapshot, surfaceHost: f.surfaceHost, isCurrent: () => true, uiText: text, onOpenBook: f.open, onImport: f.importBooks });
    cleanups.push(() => fresh.dispose()); f.ui.dispose(); expect(fresh.element.isConnected).toBe(true); await settle();
  });
  it("does not apply an old pending menu completion or failure after a workspace switch", async () => {
    let reject: (reason: Error) => void = () => undefined;
    const f = fixture([book("one")], { getBookActions: () => [{ id: "slow", label: "Slow", run: () => new Promise((_resolve, fail) => { reject = fail; }) }] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems().at(-1)!.click();
    f.ui.update({ ...f.snapshot, workspaceKey: "workspace-B" }); reject(new Error("old owner")); await settle();
    expect(f.ui.element.textContent).not.toContain("old owner"); expect(f.ui.captureSession().workspaceKey).toBe("workspace-B");
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
  });
  it("does not replace an owned IME input when a fresh snapshot arrives", () => {
    vi.useFakeTimers(); const f = fixture(); f.ui.showLibrary(); f.click("library-search"); const search = f.find("search") as HTMLInputElement; search.focus();
    search.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); input(f, "first", true);
    f.ui.update({ ...f.snapshot, partial: true }); f.ui.refresh();
    expect(f.find("search")).toBe(search); expect(search.value).toBe("first"); expect(f.visibleIds()).toHaveLength(2);
    search.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual(["first"]); expect(f.visibleIds()).toHaveLength(2); expect((f.find("search") as HTMLInputElement).value).toBe("first");
    expect(document.activeElement).toBe(f.find("search")); expect(f.ui.element.textContent).toContain("Partial results");
  });
  it("retains a debounced search draft across data refresh and navigation without filtering the shelf", () => {
    vi.useFakeTimers(); const f = fixture(); f.ui.showLibrary(); input(f, "first");
    f.ui.update({ ...f.snapshot, partial: true }); expect((f.find("search") as HTMLInputElement).value).toBe("first");
    f.ui.showHome(); vi.advanceTimersByTime(200); f.ui.showLibrary();
    expect(f.ui.captureSession().query).toBe("first"); expect(f.visibleIds()).toEqual(["first", "second"]);
    f.click("library-search");
    expect((f.find("search") as HTMLInputElement).value).toBe("first"); expect(f.searchIds()).toEqual(["first"]);
  });
  it.each([false, true])("does not let settled async menu work steal focus from a neighboring leaf (failure=%s)", async fail => {
    let settleAction: (() => void) | undefined;
    const run = vi.fn(async () => { await new Promise<void>(resolve => { settleAction = resolve; }); if (fail) throw new Error("controlled error"); });
    const replacement = vi.fn(); let refreshed = false;
    const f = fixture([book("one")], { getBookActions: () => [{ id: "async", label: "Async", run: refreshed ? replacement : run }] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems().at(-1)!.click();
    expect(f.surfaceFixture.menuSelections).toEqual(["async"]);
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    const neighbor = document.createElement("input"); document.body.append(neighbor); neighbor.focus(); settleAction!(); await settle();
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    expect(document.activeElement).toBe(neighbor);
    if (fail) {
      refreshed = true; f.ui.update({ ...f.snapshot, partial: true });
      expect(f.ui.element.querySelector('[role="alert"]')?.textContent).toContain('controlled error');
      expect(document.activeElement).toBe(neighbor); expect(f.surfaceFixture.menuElements()).toHaveLength(0);
      const retry = f.find('menu-retry') as HTMLButtonElement; retry.click(); retry.click();
      expect(run).toHaveBeenCalledTimes(2); expect(replacement).not.toHaveBeenCalled();
      fail = false; settleAction!(); await settle();
      expect(f.ui.element.textContent).not.toContain('controlled error');
    }
  });
  it("passes app-viewport anchor coordinates to the SDK Menu, not leaf-local coordinates", () => {
    for (const [focus, x, y] of [["menu:first", 430, 494], ["menu:second", 210, 344]] as const) {
      const f = fixture([book("first"), book("second")], {
        getBookActions: () => [{ id: "wanted", label: "Add to want to read", run() {} }],
      });
      f.ui.showLibrary();
      vi.spyOn(f.ui.element, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 493, bottom: 550,
        width: 393, height: 500, x: 100, y: 50, toJSON() {} });
      vi.spyOn(f.find(focus), "getBoundingClientRect").mockReturnValue({ left: x, top: y - 44, right: x + 44, bottom: y,
        width: 44, height: 44, x, y: y - 44, toJSON() {} });
      f.click(focus);
      const menu = f.surfaceFixture.menuElements()[0]!;
      expect(menu.parentElement).toBe(f.surfaceFixture.mount);
      expect(menu.closest(".obe-home-library")).toBeNull();
      expect(menu.style.left).toBe(`${x}px`); expect(menu.style.top).toBe(`${y}px`);
      expect(f.menuItems().map(item => item.textContent?.trim())).toEqual(["Add to want to read"]);
    }
  });
  it("anchors below the sticky toolbar and restores to the nearest surviving neighbor", () => {
    const withNotes = ready({ highlights: 1, withNotes: 1 });
    const entries = [book("a"), book("b", { notes: withNotes }), book("c"), book("d"), book("e", { notes: withNotes })];
    const f = fixture(entries); f.ui.showLibrary();
    const scroll = f.ui.scrollElement, original = HTMLElement.prototype.getBoundingClientRect;
    const rect = (top: number, bottom: number): DOMRect => ({ x: 0, y: top, left: 0, top, right: 400, bottom, width: 400, height: bottom - top, toJSON() {} } as DOMRect);
    const tops: Record<string, number> = { a: 80, b: 105, c: 170, d: 230, e: 290 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === scroll) return rect(100, 600);
      if (this.classList.contains("obe-home-library-list-toolbar")) return rect(100, 152);
      const id = this.dataset.bookId;
      if (id && tops[id] !== undefined) return rect(tops[id]!, tops[id]! + 40);
      return original.call(this);
    });
    const state = f.ui.captureSession();
    expect(state.library.anchor?.bookId).toBe("c");
    expect(state.library.anchor?.offset).toBe(18);
    expect(state.library.anchor?.neighbors).toEqual(["d", "b", "e", "a"]);
    f.click("filters"); f.click("additional:withNotes");
    expect(f.visibleIds()).toEqual(["b", "e"]);
    expect(scroll.scrollTop).toBe(0); // B, the closest surviving book above C, wins over distant E.
  });
  it("preserves the next book at a batch boundary and moves focus when the last show-more control disappears", () => {
    const entries = Array.from({ length: 4 }, (_, i) => book(`book-${i}`)), f = fixture(entries, { batchSize: 3 }); f.ui.showLibrary();
    f.find("read:book-2").focus(); const state = f.ui.captureSession(); expect(state.library.anchor!.neighbors[0]).toBe("book-3");
    f.ui.update({ ...f.snapshot, books: entries.filter(entry => entry.bookId !== "book-2") });
    expect(document.activeElement).toBe(f.find("read:book-3"));
    // A fresh independent page still has a show-more boundary; the restored anchor above correctly expanded the old page.
    const next = fixture(entries, { batchSize: 3 }); next.ui.showLibrary(); next.click("more-results");
    expect(next.visibleIds()).toHaveLength(4); expect(document.activeElement).toBe(next.find("read:book-3"));
  });
  it("actually disables duplicate host actions until the real callback settles", async () => {
    let done: (() => void) | undefined; const open = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
    const f = fixture(undefined, { onOpenBook: open }); f.ui.showLibrary(); f.click("read:first");
    expect((f.find("read:first") as HTMLButtonElement).disabled).toBe(true); expect((f.find("library-actions") as HTMLButtonElement).disabled).toBe(true);
    f.click("read:second"); expect(open).toHaveBeenCalledOnce(); done!(); await settle();
    expect((f.find("read:second") as HTMLButtonElement).disabled).toBe(false);
  });
  it("keeps removed-record viewing and recovery separate from EPUB candidates and counts", async () => {
    vi.useFakeTimers();
    const missing = book("removed-missing", { title: "Removed Missing", libraryMembership: ready("removed"), source: ready("missing") });
    const result = scanResult([
      candidateFile("Books/Fresh.epub"),
      { kind: "missing", key: `missing:32:${"b".repeat(64)}:${missing.bookId}`, bookId: missing.bookId, title: missing.title,
        paths: [], byteSize: 32, sha256: "b".repeat(64) },
      { kind: "conflict", key: `conflict:16:${"e".repeat(64)}`, title: "Changed original",
        paths: ["Books/Changed.epub"], byteSize: 16, sha256: "e".repeat(64) },
    ]);
    const scan = vi.fn(async () => result), opened = vi.fn(), imports: HomeLibraryNotImportedActionRow[] = [];
    const viewRecords = vi.fn(async (_bookId: string, _signal: AbortSignal) => { opened(_bookId); });
    const f = fixture([missing], { scanNotImported: scan,
      onViewNotImportedRecords: viewRecords,
      onImportNotImported: async (row, _signal, selectedPath) => { imports.push(row); expect(selectedPath).toBeUndefined(); return true; },
    });
    f.ui.showLibrary(); input(f, "parent-only query"); vi.advanceTimersByTime(200); closeSearch(f);
    expect(f.ui.captureSession().query).toBe("parent-only query");
    openCandidateList(f); await settle();
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Removed books and saved records");
    expect(f.ui.element.querySelectorAll("h1")).toHaveLength(1);
    expect(f.ui.scrollElement.querySelector("input")).toBeNull();
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(f.ui.element.textContent).not.toContain("Books/Fresh.epub");
    expect(f.ui.element.textContent).toContain("Removed Missing");
    expect(f.ui.element.textContent).toContain("Books/Changed.epub");
    expect(f.ui.element.querySelector(".obe-home-library-result-count")).toBeNull();
    const conflict = f.ui.element.querySelector<HTMLElement>('.obe-home-library-candidate[data-kind="conflict"]')!;
    expect(conflict.textContent).toContain("Original changed"); expect(conflict.textContent).toContain("Books/Changed.epub");
    expect(conflict.querySelectorAll("[data-action]")).toHaveLength(0);
    expect(conflict.dataset.candidateKey).toBeUndefined();
    expect(scan).toHaveBeenCalledOnce();

    const missingRow = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removed-record")!;
    expect(missingRow.dataset.candidateKey).toBeUndefined();
    missingRow.querySelector<HTMLButtonElement>('[data-action="view-not-imported"]')!.click(); await settle();
    expect(opened).toHaveBeenCalledOnce(); expect(viewRecords).toHaveBeenCalledWith(missing.bookId, expect.any(AbortSignal));
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Removed books and saved records");
    const refreshedMissingRow = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removed-record")!;
    refreshedMissingRow.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(imports).toHaveLength(1); expect(imports[0]).toMatchObject({ kind: "missing", bookId: missing.bookId, title: missing.title });
    expect(f.ui.element.querySelector(".obe-home-library-removed-record")).toBeNull();

    f.click("manage-removed");
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Library");
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(f.ui.captureSession().query).toBe("parent-only query");
    const legacy = fixture([book("legacy")]); legacy.ui.showLibrary(); legacy.click("library-actions");
    expect(legacy.menuItems().map(item => item.textContent)).not.toContain("Pending import");
    expect(legacy.menuItems().map(item => item.textContent)).not.toContain("Not imported");
  });
  it("offers individual file deletion only for the loose paths in a grouped row, and record deletion only on missing Books", async () => {
    const removed = book('off', { libraryMembership: ready('removed'), source: ready('missing') });
    const paths = ['Inbox/book.epub', 'Workspace/library/copy.epub', 'Workspace/library/another.epub'];
    const row = { ...candidateFile(paths[0]!), paths, deletablePaths: paths.slice(1) };
    const missing = { kind: 'missing' as const, key: 'missing-off', paths: [] as const, bookId: removed.bookId,
      title: removed.title, byteSize: 32, sha256: 'f'.repeat(64) };
    const file = vi.fn(), records = vi.fn();
    const f = fixture([removed], { scanNotImported: async () => scanResult([row, missing]), onImportNotImported: async () => true,
      onDeleteNotImportedFile: file, onDeleteNotImportedRecords: records });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    expect(f.ui.element.querySelector('article [data-danger=true]')).toBeNull();
    expect(f.ui.element.querySelector('.obe-home-library-workspace-files h2')?.textContent).toBe("Workspace files available for deletion");
    expect(f.ui.element.querySelector('[data-candidate-key] [data-action="import-not-imported"]')).toBeNull();
    const trigger = f.ui.element.querySelector<HTMLButtonElement>('[data-action=candidate-menu]')!;
    trigger.click();
    const controls = f.menuItems();
    expect(controls.map(node => node.textContent?.trim())).toEqual(paths.slice(1).map(path => `Delete file: ${path}`));
    expect(controls.every(node => node.classList.contains("is-warning"))).toBe(true);
    controls[1]!.click(); await settle();
    expect(file).toHaveBeenCalledWith(expect.objectContaining({key: row.key}), paths[2], expect.any(AbortSignal));
    expect(f.surfaceFixture.menuElements()).toHaveLength(0); f.click(`menu:${removed.bookId}`);
    const record = f.menuItems().find(item => item.textContent?.trim() === 'Delete records')!;
    expect(record.classList.contains("is-warning")).toBe(true);
    record.click(); await settle(); expect(records).toHaveBeenCalledWith(expect.objectContaining({ bookId: removed.bookId }), expect.any(AbortSignal));
  });
  it("separates record deletion from workspace-only file actions even with a lagging shelf", async () => {
    const bookWithRecords = book('off', { libraryMembership: ready('removed'), source: ready('available') });
    const outside = 'Inbox/A.epub', inside = 'Custom/library/A-copy.epub';
    const row = { ...candidateFile(outside), bookId: bookWithRecords.bookId, paths: [outside, inside],
      registeredOriginalMissing: true as const, deletablePaths: [inside] };
    const records = vi.fn(), file = vi.fn(), putBack = vi.fn();
    const f = fixture([bookWithRecords], { scanNotImported: async () => scanResult([row]), onDeleteNotImportedRecords: records, onDeleteNotImportedFile: file,
      getBookActions: projection => projection.source.status === 'ready' && projection.source.value === 'available'
        ? [{ id: 'restore-book', label: 'Put back in library', run: putBack }] : [] });
    f.ui.showLibrary(); openCandidateList(f); await settle(); f.click(`menu:${bookWithRecords.bookId}`);
    expect(f.menuItems().some(node => node.textContent?.trim() === 'Put back in library')).toBe(false);
    expect(f.surfaceFixture.menuElements()[0]?.textContent).toContain('a backup can include saved reading data only');
    const dangerous = f.menuItems().filter(node => node.classList.contains("is-warning"));
    expect(dangerous.map(node => node.textContent?.trim())).toEqual([`Delete file: ${inside}`, 'Delete records']);
    dangerous[1]!.click(); await settle();
    expect(records).toHaveBeenCalledWith(row, expect.any(AbortSignal)); expect(file).not.toHaveBeenCalled();
  });
  it("opens loose-file actions from the keyboard, returns focus and retires stale paths on rescan", async () => {
    vi.useFakeTimers();
    const first = { ...candidateFile('Workspace/library/one.epub'), deletablePaths: ['Workspace/library/one.epub'] };
    const next = { ...candidateFile('Workspace/library/two.epub'), deletablePaths: ['Workspace/library/two.epub'] };
    const remove = vi.fn();
    let finish!: (result: NotImportedScanResult) => void;
    const scan = vi.fn().mockResolvedValueOnce(scanResult([first]))
      .mockImplementationOnce(() => new Promise<NotImportedScanResult>(resolve => { finish = resolve; }));
    const f = fixture([], { scanNotImported: scan, onDeleteNotImportedFile: remove });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const trigger = f.ui.element.querySelector<HTMLButtonElement>('[data-action=candidate-menu]')!;
    trigger.focus(); key(trigger, 'F10', true); expect(f.menuItems()[0]?.textContent?.trim()).toBe('Delete file: Workspace/library/one.epub');
    key(document.activeElement!, 'Escape'); await settle(); expect(document.activeElement).toBe(trigger);
    f.ui.refreshNotImported(); vi.advanceTimersByTime(200); await settle();
    f.ui.element.querySelector<HTMLButtonElement>('[data-action=candidate-menu]')!.click();
    const stale = f.menuItems()[0]!;
    expect(stale?.textContent?.trim()).toBe('Delete file: Workspace/library/one.epub');
    finish(scanResult([next])); await settle();
    expect(f.surfaceFixture.menuElements()).toHaveLength(0); stale.click(); expect(remove).not.toHaveBeenCalled();
    expect(f.ui.element.querySelector('.obe-home-library-candidate-path')?.textContent).toBe('Workspace/library/two.epub');
  });
  it("prefers the read-only records port and keeps the legacy review callback as fallback", async () => {
    const removed = book("removed-records", { libraryMembership: ready("removed"), source: ready("missing") });
    const row = { kind: "missing" as const, key: `missing:32:${"f".repeat(64)}:${removed.bookId}`, bookId: removed.bookId,
      title: removed.title, paths: [] as const, byteSize: 32, sha256: "f".repeat(64) };
    const viewRecords = vi.fn(async (_bookId: string, _signal: AbortSignal) => undefined), legacyReview = vi.fn(async () => undefined);
    const f = fixture([removed], { scanNotImported: async () => scanResult([row]),
      onViewNotImportedRecords: viewRecords, onOpenReview: legacyReview });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const record = f.ui.element.querySelector<HTMLElement>(`.obe-home-library-removed-record[data-record-key="${row.key}"]`)!;
    record.querySelector<HTMLButtonElement>('[data-action="view-not-imported"]')!.click(); await settle();
    expect(viewRecords).toHaveBeenCalledTimes(1); expect(viewRecords).toHaveBeenCalledWith(removed.bookId, expect.any(AbortSignal));
    expect(legacyReview).not.toHaveBeenCalled();
  });
  it("aborts a drawer-owned record view on close and suppresses its late failure", async () => {
    const removed = book("removed-records", { libraryMembership: ready("removed"), source: ready("missing") });
    const row = { kind: "missing" as const, key: "record-view", bookId: removed.bookId, title: removed.title,
      paths: [] as const, byteSize: 32, sha256: "f".repeat(64) };
    let signal!: AbortSignal, reject!: (error: Error) => void;
    const viewRecords = vi.fn((_bookId: string, owner: AbortSignal) => {
      signal = owner; return new Promise<void>((_resolve, fail) => { reject = fail; });
    });
    const f = fixture([removed], { scanNotImported: async () => scanResult([row]), onViewNotImportedRecords: viewRecords });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    f.ui.element.querySelector<HTMLButtonElement>('[data-action="view-not-imported"]')!.click();
    expect(signal.aborted).toBe(false); f.click("manage-removed");
    expect(signal.aborted).toBe(true); reject(new Error("late saved-record view failure")); await settle();
    expect(f.ui.element.textContent).not.toContain("late saved-record view failure");
    expect(f.ui.element.querySelector(".obe-home-library-removed-content")).toBeNull();
  });
  it("labels a verified file with the one removed record that owns its exact bytes", async () => {
    const removed = book("removed-a", { title: "Edition A", libraryMembership: ready("removed"), source: ready("missing") });
    const file = candidateFile("Books/Shared.epub");
    const row = { ...file, title: removed.title, bookId: removed.bookId };
    const imported: HomeLibraryNotImportedActionRow[] = [], backup = vi.fn(async () => undefined);
    const removeOriginal = vi.fn(async () => undefined);
    const f = fixture([removed], { scanNotImported: async () => scanResult([row]),
      onImportNotImported: async candidate => { imported.push(candidate); return true; },
      onOpenRemovedBookBackup: backup,
      getBookActions: () => [{ id: "delete-original", label: "Delete original file", run: removeOriginal }] });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const card = Array.from(f.ui.element.querySelectorAll<HTMLElement>(".obe-home-library-candidate"))
      .find(node => node.textContent?.includes("Books/Shared.epub"))!;
    const choice = card.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!;
    expect(choice.textContent).toBe("Put back in library"); expect(choice.getAttribute("aria-label")).toContain("Edition A");
    const registeredMenu = card.querySelector<HTMLButtonElement>(`[data-focus="menu:${removed.bookId}"]`)!;
    registeredMenu.click();
    expect(f.menuItems().some(item => item.textContent?.includes("Back up reading data"))).toBe(true);
    expect(f.menuItems().some(item => item.textContent?.includes("Delete original file"))).toBe(true);
    f.menuItems().find(item => item.textContent?.includes("Back up reading data"))!.click(); await settle();
    expect(backup).toHaveBeenCalledOnce();
    const refreshedCard = Array.from(f.ui.element.querySelectorAll<HTMLElement>(".obe-home-library-candidate"))
      .find(node => node.textContent?.includes("Books/Shared.epub"))!;
    refreshedCard.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(imported).toHaveLength(1); expect(imported[0]).toMatchObject({ kind: "file", bookId: removed.bookId, title: removed.title,
      paths: ["Books/Shared.epub"], sha256: file.sha256, byteSize: file.byteSize });
  });
  it("defaults the unique managed source and requires an explicit choice among outside copies", async () => {
    vi.useFakeTimers();
    const managedPath = "Workspace/library/Novel.epub";
    const managed = { ...candidateFile("Archive/Novel.epub"), title: "Managed novel", bookId: "managed-book",
      paths: ["Archive/Novel.epub", managedPath], currentWorkspaceLibraryPaths: [managedPath] };
    const ambiguous = { ...candidateFile("Archive/Ambiguous.epub", "b"), title: "Ambiguous novel", bookId: "ambiguous-book",
      paths: ["Archive/Ambiguous.epub", "Inbox/Ambiguous.epub"] };
    const importFile = vi.fn(async (_row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, _path?: string) => true);
    const f = fixture([
      book("managed-book", { title: "Managed novel", libraryMembership: ready("removed"), source: ready("missing") }),
      book("ambiguous-book", { title: "Ambiguous novel", libraryMembership: ready("removed"), source: ready("missing") }),
    ], { scanNotImported: async () => scanResult([managed, ambiguous]), onImportNotImported: importFile });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const cardFor = (key: string) => f.ui.element.querySelector<HTMLElement>(`.obe-home-library-candidate[data-candidate-key="${key}"]`)!;
    const managedCard = cardFor(managed.key);
    expect(managedCard.querySelector<HTMLSelectElement>("[data-source-choice]")?.value).toBe(managedPath);
    managedCard.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(importFile.mock.calls.map(call => call[2])).toEqual([managedPath]);

    const ambiguousCard = cardFor(ambiguous.key);
    const source = ambiguousCard.querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(source.value).toBe("");
    const putBack = ambiguousCard.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!;
    expect(putBack.disabled).toBe(false);
    putBack.click(); await settle();
    expect(importFile).toHaveBeenCalledOnce();
    const focusedSource = cardFor(ambiguous.key).querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(document.activeElement).toBe(focusedSource);
    expect(f.ui.element.textContent).toContain("Choose a source file before importing.");
    focusedSource.value = "Inbox/Ambiguous.epub"; focusedSource.dispatchEvent(new Event("change", { bubbles: true }));
    cardFor(ambiguous.key).querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(importFile.mock.calls.map(call => call[2])).toEqual([managedPath, "Inbox/Ambiguous.epub"]);
  });
  it("requires reselecting a moved source instead of switching to its replacement", async () => {
    vi.useFakeTimers();
    const originalPath = "Workspace/library/Original.epub", replacementPath = "Workspace/library/Replacement.epub";
    const original = { ...candidateFile("Archive/Copy.epub"), bookId: "moving-book", paths: ["Archive/Copy.epub", originalPath],
      currentWorkspaceLibraryPaths: [originalPath] };
    const replacement = { ...original, paths: ["Archive/Copy.epub", replacementPath], currentWorkspaceLibraryPaths: [replacementPath] };
    let scans = 0;
    const scan = vi.fn(async () => scanResult(++scans === 1 ? [original] : [replacement]));
    const importFile = vi.fn(async (_row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, _path?: string) => true);
    const f = fixture([book("moving-book", { libraryMembership: ready("removed"), source: ready("missing") })], {
      scanNotImported: scan, onImportNotImported: importFile,
    });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const findCard = () => f.ui.element.querySelector<HTMLElement>(`.obe-home-library-candidate[data-candidate-key="${original.key}"]`)!;
    expect(findCard().querySelector<HTMLSelectElement>("[data-source-choice]")?.value).toBe(originalPath);
    f.ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle();
    expect(findCard().querySelector<HTMLSelectElement>("[data-source-choice]")?.value).toBe("");
    const putBack = findCard().querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!;
    expect(putBack.disabled).toBe(false);
    putBack.click(); await settle();
    const source = findCard().querySelector<HTMLSelectElement>("[data-source-choice]")!;
    expect(document.activeElement).toBe(source);
    expect(source.value).toBe("");
    expect(importFile).not.toHaveBeenCalled();
    expect(f.ui.element.textContent).toContain("The selected source is no longer available. Choose a current path.");
    source.value = replacementPath; source.dispatchEvent(new Event("change", { bubbles: true }));
    findCard().querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(importFile.mock.calls.map(call => call[2])).toEqual([replacementPath]);
  });
  it("rejects a put-back when a candidate's verified bytes change during preflight", async () => {
    const path = "Workspace/library/Novel.epub";
    const original = { ...candidateFile(path), bookId: "versioned-book", currentWorkspaceLibraryPaths: [path] };
    const changed = { ...candidateFile(path, "b"), bookId: "versioned-book", currentWorkspaceLibraryPaths: [path] };
    let scans = 0;
    const scan = vi.fn(async (_signal: AbortSignal, _fresh?: boolean) => scanResult(++scans === 1 ? [original] : [changed]));
    const importFile = vi.fn(async () => true);
    const f = fixture([book("versioned-book", { libraryMembership: ready("removed"), source: ready("missing") })], {
      scanNotImported: scan, onImportNotImported: importFile,
    });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    f.ui.element.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan.mock.calls[1]?.[1]).toBe(true);
    expect(importFile).not.toHaveBeenCalled();
    expect(f.ui.element.textContent).toContain("Some selected files are no longer available. The list was refreshed.");
    expect(f.ui.element.querySelector(`.obe-home-library-candidate[data-candidate-key="${changed.key}"]`)).not.toBeNull();
  });
  it("keeps recovery available from the confirmed candidate while the shelf and background rescan lag", async () => {
    vi.useFakeTimers();
    const retained = { ...candidateFile("Inbox/Original.epub"), bookId: "retained", registeredOriginalMissing: true as const };
    let finishBackground!: (result: NotImportedScanResult) => void;
    let finishPartialPreflight!: (result: NotImportedScanResult) => void;
    let finishCompletePreflight!: (result: NotImportedScanResult) => void;
    let scanCount = 0;
    const scan = vi.fn((_signal: AbortSignal, _fresh?: boolean) => {
      switch (++scanCount) {
        case 1: return Promise.resolve(scanResult([retained]));
        case 2: return new Promise<NotImportedScanResult>(resolve => { finishBackground = resolve; });
        case 3: return new Promise<NotImportedScanResult>(resolve => { finishPartialPreflight = resolve; });
        case 4: return Promise.resolve(scanResult([retained]));
        case 5: return new Promise<NotImportedScanResult>(resolve => { finishCompletePreflight = resolve; });
        default: return Promise.resolve(scanResult([]));
      }
    });
    const restore = vi.fn(async () => true), records = vi.fn();
    const f = fixture([], { scanNotImported: scan, onImportNotImported: restore, onDeleteNotImportedRecords: records });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    const findRestore = () => f.ui.element.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]');
    expect(findRestore()?.textContent).toBe("Restore and add to library");
    f.ui.element.querySelector<HTMLButtonElement>('[data-action="candidate-menu"]')!.click();
    expect(f.menuItems().some(item => item.textContent?.includes("Delete records"))).toBe(true);
    key(document.activeElement!, 'Escape');
    f.ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle();
    expect(scan).toHaveBeenCalledTimes(2);
    expect(findRestore()?.disabled).toBe(false);
    const backgroundSignal = scan.mock.calls[1]![0];

    findRestore()!.click(); await settle();
    expect(scan).toHaveBeenCalledTimes(3);
    expect(scan.mock.calls[2]?.[1]).toBe(true);
    expect(backgroundSignal.aborted).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    finishPartialPreflight(scanResult([retained], "partial")); await settle();
    expect(restore).not.toHaveBeenCalled();
    expect(findRestore()?.disabled).toBe(true);
    finishBackground(scanResult([])); await settle();
    expect(f.ui.element.textContent).toContain("Inbox/Original.epub");

    f.find("manage-refresh").click(); await settle();
    expect(scan).toHaveBeenCalledTimes(4);
    expect(findRestore()?.disabled).toBe(false);
    findRestore()!.click(); await settle();
    expect(scan).toHaveBeenCalledTimes(5);
    expect(scan.mock.calls[4]?.[1]).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    finishCompletePreflight(scanResult([retained])); await settle();
    expect(restore).toHaveBeenCalledWith(retained, expect.any(AbortSignal), "Inbox/Original.epub");
    expect(findRestore()).toBeNull();
  });
  it("shows concrete paths and reasons for partial scans instead of a confirmed empty list", async () => {
    const f = fixture(undefined, { scanNotImported: async () => ({ status: "partial", rows: [], issues: [
      { kind: "read-failed", path: "Books/Unreadable.epub" },
    ] }) });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    expect(f.ui.element.textContent).toContain("Partial scan: some files could not be checked.");
    expect(f.ui.element.querySelector(".obe-home-library-removed-content")?.textContent).toContain("There are no items in this list yet.");
    expect(f.ui.element.textContent).toContain("Books/Unreadable.epub");
    expect(f.ui.element.textContent).toContain("A book file could not be read");
    const refreshes = f.ui.element.querySelectorAll<HTMLButtonElement>('[data-action="refresh-not-imported"]');
    expect(refreshes).toHaveLength(1); expect(refreshes[0]?.dataset.focus).toBe("manage-refresh");
    expect(refreshes[0]?.closest(".obe-home-library-management-header")).not.toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-removed-content [data-action=refresh-not-imported]")).toBeNull();
    expect(f.ui.element.textContent).not.toContain("No unimported books found.");
  });
  it("shows scan failures and allows retry without an unhandled rejection", async () => {
    const recovered = { ...candidateFile("Books/Recovered.epub"), deletablePaths: ["Books/Recovered.epub"] };
    const scan = vi.fn()
      .mockRejectedValueOnce(new Error("controlled scan failure"))
      .mockResolvedValueOnce(scanResult([recovered]));
    const f = fixture(undefined, { scanNotImported: scan, onDeleteNotImportedFile: vi.fn() }); f.ui.showLibrary(); openCandidateList(f); await settle();
    expect(f.ui.element.textContent).toContain("Could not scan book files: controlled scan failure");
    const refreshes = f.ui.element.querySelectorAll<HTMLButtonElement>('[data-action="refresh-not-imported"]');
    expect(refreshes).toHaveLength(1); expect(refreshes[0]?.dataset.focus).toBe("manage-refresh");
    expect(f.ui.element.querySelector(".obe-home-library-removed-content [data-action=refresh-not-imported]")).toBeNull();
    f.find("manage-refresh").click(); await settle();
    expect(scan).toHaveBeenCalledTimes(2); expect(f.ui.element.textContent).toContain("Books/Recovered.epub");
  });
  it("keeps one header-only refresh available for retries and prevents concurrent scans", async () => {
    let finish!: (result: NotImportedScanResult) => void;
    const scan = vi.fn(() => new Promise<NotImportedScanResult>(resolve => { finish = resolve; }));
    const f = fixture([], { scanNotImported: scan }); f.ui.showLibrary(); openCandidateList(f); await settle();
    const header = f.ui.element.querySelector<HTMLElement>(".obe-home-library-management-header")!;
    const refresh = f.find("manage-refresh") as HTMLButtonElement;
    expect(header.querySelectorAll('[data-action="refresh-not-imported"]')).toHaveLength(1);
    expect(f.ui.element.querySelectorAll('[data-action="refresh-not-imported"]')).toHaveLength(1);
    expect(header.querySelectorAll('[data-action="open-search"],[data-action="page-menu"]')).toHaveLength(0);
    expect(f.ui.element.querySelector(".obe-home-library-removed-content [data-action=refresh-not-imported]")).toBeNull();
    expect(f.ui.element.textContent).toContain("Scanning book files…");
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.disabled).toBe(true); refresh.click(); expect(scan).toHaveBeenCalledOnce();
    finish(scanResult([])); await settle();
    expect((f.find("manage-refresh") as HTMLButtonElement).disabled).toBe(false);
    expect(f.find("manage-refresh").getAttribute("aria-busy")).toBe("false");
  });
  it("cancels a superseded candidate scan and ignores its late result", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [], resolvers: Array<(value: NotImportedScanResult) => void> = [];
    const workspaceFile = (path: string, fill?: string) => ({ ...candidateFile(path, fill), deletablePaths: [path] });
    const scan = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) return Promise.resolve(scanResult([workspaceFile("Books/initial.epub")]));
      return new Promise<NotImportedScanResult>(resolve => resolvers.push(resolve));
    });
    const f = fixture(undefined, { scanNotImported: scan, onDeleteNotImportedFile: vi.fn() }); f.ui.showLibrary(); openCandidateList(f); await settle();
    expect(f.ui.element.textContent).toContain("Books/initial.epub");
    f.ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle(); expect(scan).toHaveBeenCalledTimes(2);
    f.ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle(); expect(scan).toHaveBeenCalledTimes(3);
    expect(signals[1].aborted).toBe(true);
    resolvers[0](scanResult([workspaceFile("Books/stale.epub", "c")]));
    resolvers[1](scanResult([workspaceFile("Books/current.epub", "d")])); await settle();
    expect(f.ui.element.textContent).toContain("Books/current.epub");
    expect(f.ui.element.textContent).not.toContain("Books/stale.epub");
    expect(signals[2].aborted).toBe(false);
    f.ui.refreshNotImported(); vi.advanceTimersByTime(160); await settle(); expect(scan).toHaveBeenCalledTimes(4);
    f.click("manage-removed"); expect(signals[3].aborted).toBe(true);
    resolvers[2](scanResult([workspaceFile("Books/after-leave.epub", "e")])); await settle();
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Library");
    expect(f.ui.element.textContent).not.toContain("Books/after-leave.epub");
  });
  it("aborts a removed-book recovery on closing its management section and ignores the late failure", async () => {
    let finishPreflight!: (result: NotImportedScanResult) => void;
    let reject!: (error: Error) => void, operationSignal: AbortSignal | undefined;
    const removed = book("added", { libraryMembership: ready("removed"), source: ready("missing") });
    const result = scanResult([{ ...candidateFile("Books/Added.epub"), bookId: removed.bookId, registeredOriginalMissing: true as const }]);
    let scanCount = 0;
    const scan = vi.fn((_signal: AbortSignal, fresh?: boolean) => ++scanCount === 1
      ? Promise.resolve(result) : new Promise<NotImportedScanResult>(resolve => { finishPreflight = resolve; }));
    const importCandidate = vi.fn(async (_row: HomeLibraryNotImportedActionRow, signal: AbortSignal) => {
      operationSignal = signal; await new Promise<void>((_resolve, fail) => { reject = fail; });
      return true;
    });
    const f = fixture([removed], { scanNotImported: scan, onImportNotImported: importCandidate });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    f.ui.element.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(scan).toHaveBeenCalledTimes(2); expect(scan.mock.calls[1]?.[1]).toBe(true);
    expect(importCandidate).not.toHaveBeenCalled(); expect(operationSignal).toBeUndefined();
    finishPreflight(result); await settle();
    expect(importCandidate).toHaveBeenCalledOnce(); expect(operationSignal?.aborted).toBe(false);
    f.click("manage-removed"); expect(operationSignal?.aborted).toBe(true);
    reject(new Error("late import failure")); await settle();
    expect(f.ui.element.querySelector("h1")?.textContent).toBe("Library");
    expect(f.ui.element.textContent).not.toContain("late import failure");
  });
  it("defers watcher refresh during removed-book recovery without aborting its operation signal", async () => {
    vi.useFakeTimers();
    const removed = book("added", { libraryMembership: ready("removed"), source: ready("missing") });
    const result = scanResult([{ ...candidateFile("Books/Added.epub"), bookId: removed.bookId, registeredOriginalMissing: true as const }]);
    let finish!: () => void, operationSignal!: AbortSignal;
    const scan = vi.fn(async (_signal: AbortSignal, _fresh?: boolean) => result);
    const importCandidate = vi.fn(async (_row: HomeLibraryNotImportedActionRow, signal: AbortSignal) => {
      operationSignal = signal; await new Promise<void>(resolve => { finish = resolve; });
      return true;
    });
    const f = fixture([removed], { scanNotImported: scan, onImportNotImported: importCandidate });
    f.ui.showLibrary(); openCandidateList(f); await settle();
    f.ui.element.querySelector<HTMLButtonElement>('[data-action="import-not-imported"]')!.click(); await settle();
    expect(scan).toHaveBeenCalledTimes(2); expect(scan.mock.calls[1]?.[1]).toBe(true);
    expect(importCandidate).toHaveBeenCalledOnce(); expect(operationSignal.aborted).toBe(false);
    f.ui.refreshNotImported(); vi.advanceTimersByTime(500);
    expect(operationSignal.aborted).toBe(false); expect(scan).toHaveBeenCalledTimes(2);
    f.ui.update({ ...f.snapshot, books: [book("published-during-import")] });
    expect(operationSignal.aborted).toBe(false); expect(scan).toHaveBeenCalledTimes(2);
    finish(); await settle(); vi.advanceTimersByTime(160); await settle();
    expect(operationSignal.aborted).toBe(false); expect(scan).toHaveBeenCalledTimes(3);
    f.click("manage-removed");
  });
  it("reports preference persistence failure without reverting a newer choice", async () => {
    const f = fixture(undefined, { onPreferencesChange: async () => { throw new Error("disk unavailable"); } });
    f.ui.showLibrary(); f.click("mode:grid"); await settle();
    expect(f.ui.captureSession().mode).toBe("grid"); expect(f.ui.element.textContent).toContain("View preference was not saved");
  });
  it("places shelf removal and put-back after ordinary actions but before deletion", async () => {
    const f = fixture([
      book("active"), book("removed", { libraryMembership: ready("removed" as const) }),
    ], { getBookActions: row => row.bookId === "active" ? [
      { id: "mark", label: "Add a mark", run() {} },
      { id: "remove-book", label: "Remove from library", run() {} },
      { id: "trash-original", label: "Delete original file", danger: true, run() {} },
    ] : [
      { id: "backup", label: "Back up reading data", run() {} },
      { id: "restore-book", label: "Put back in library", run() {} },
      { id: "trash-original", label: "Delete original file", danger: true, run() {} },
    ] });
    f.ui.showLibrary(); f.click("menu:active");
    expect(f.menuItems().map(item => item.textContent?.trim())).toEqual([
      "Add a mark", "Remove from library", "Delete original file",
    ]);
    key(f.surfaceFixture.menuElements()[0]!, "Escape"); await settle();
    expect(f.surfaceFixture.menuElements()).toHaveLength(0);
    f.ui.showLibrary({ membership: "removed" }); f.click("menu:removed");
    expect(f.menuItems().map(item => item.textContent?.trim())).toEqual([
      "Back up reading data", "Put back in library", "Delete original file",
    ]);
  });
  it("waits for both receipts, keeps the undo status busy, and prevents duplicate submission", async () => {
    const title = "A very long book title that must never squeeze the undo control";
    let membership: "active" | "removed" = "active", f!: ReturnType<typeof fixture>;
    let finishRemoval!: () => void, finishUndo!: () => void;
    const removalReceipt = new Promise<void>(resolve => { finishRemoval = resolve; });
    const undoReceipt = new Promise<void>(resolve => { finishUndo = resolve; });
    const row = () => book("one", { title, libraryMembership: ready(membership) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const undo = vi.fn(() => { membership = "active"; publish(); return undoReceipt; });
    const remove = vi.fn(async () => {
      await removalReceipt;
      membership = "removed"; publish();
      return { kind: "home-library-undo" as const, bookId: "one", bookTitle: title, run: undo };
    });
    f = fixture([row()], { getBookActions: () => membership === "active"
      ? [{ id: "remove-book", label: "Remove from library", run: remove }] : [] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems()[0]!.click(); await settle();
    expect(remove).toHaveBeenCalledOnce();
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    expect(f.ui.element.textContent).not.toContain(`${title} was moved out of your library.`);

    finishRemoval(); await settleBatch();
    const notice = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removal-undo")!;
    const undoButton = notice.querySelector<HTMLButtonElement>('[data-action="undo-removal"]')!;
    const status = notice.querySelector<HTMLElement>("[role='status']")!;
    expect(status.textContent).toBe(`${title} was moved out of your library.`);
    expect(status.textContent?.split(title)).toHaveLength(2);
    expect(undoButton.textContent?.trim()).toBe("Undo");
    expect(undoButton.getAttribute("aria-label")).toBe(`Undo removing ${title}`);

    undoButton.click();
    expect(undo).toHaveBeenCalledOnce();
    expect(membership).toBe("active");
    expect(status.textContent).toBe("Working…");
    expect(status.hasAttribute("aria-busy")).toBe(false);
    expect(undoButton.getAttribute("aria-busy")).toBe("true");
    expect(undoButton.disabled).toBe(true);
    undoButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    undoButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(undo).toHaveBeenCalledOnce();
    expect(status.textContent).not.toMatch(/restored|put back/i);

    finishUndo(); await settleBatch();
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    expect(f.visibleIds()).toContain("one");
  });
  it("keeps undo outside the scrolling list, across page changes, and expires only when unattended", async () => {
    vi.useFakeTimers();
    let membership: "active" | "removed" = "active", f!: ReturnType<typeof fixture>;
    const row = () => book("one", { title: "One book", libraryMembership: ready(membership) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row()] });
    const undo = vi.fn(async () => { membership = "active"; publish(); });
    const remove = vi.fn(async () => {
      membership = "removed"; publish();
      return { kind: "home-library-undo" as const, bookId: "one", bookTitle: "One book", run: undo };
    });
    f = fixture([row()], { getBookActions: () => membership === "active"
      ? [{ id: "remove-book", label: "Remove from library", run: remove }] : [] });
    f.ui.showLibrary(); f.click("menu:one"); f.menuItems()[0]!.click(); await settle();
    const notice = f.ui.element.querySelector<HTMLElement>(".obe-home-library-removal-undo")!;
    expect(notice).toBeDefined(); expect(f.ui.scrollElement.contains(notice)).toBe(false);
    const hostRule = styles.match(/\.obe-home-library-undo-host\s*\{([^}]+)\}/)?.[1] || "";
    expect(hostRule).toMatch(/position:\s*absolute/); expect(hostRule).toMatch(/pointer-events:\s*none/);
    expect(styles).toMatch(/\.obe-home-library-removal-undo\s*\{[^}]*pointer-events:\s*auto/);
    expect(notice.querySelector('[role="status"]')?.textContent).toBe("One book was moved out of your library.");
    const undoButton = notice.querySelector<HTMLButtonElement>("button")!;
    expect(undoButton.textContent?.trim()).toBe("Undo");
    expect(undoButton.getAttribute("aria-label")).toBe("Undo removing One book");
    expect(styles).toMatch(/\.obe-home-library-removal-undo button\s*\{[^}]*flex:\s*0 0 auto[^}]*min-width:\s*44px;\s*min-height:\s*44px/);
    expect(styles).toMatch(/\.obe-home-library-removal-undo > \[data-undo-status\]/);
    f.ui.showHome(); expect(notice.isConnected).toBe(true);
    f.ui.showLibrary(); expect(notice.isConnected).toBe(true);

    const undoHost = f.ui.element.querySelector<HTMLElement>(".obe-home-library-undo-host")!;
    undoHost.dispatchEvent(new Event("pointerenter")); vi.advanceTimersByTime(9_000);
    expect(undoButton.isConnected).toBe(true); // Hover pauses expiry.
    undoHost.dispatchEvent(new Event("pointerleave")); vi.advanceTimersByTime(4_000);
    undoButton.focus(); vi.advanceTimersByTime(9_000);
    expect(undoButton.isConnected).toBe(true); // Focus pauses expiry so keyboard users can activate it.
    const neighbor = document.createElement("input"); document.body.append(neighbor); neighbor.focus();
    vi.advanceTimersByTime(7_999); expect(undoButton.isConnected).toBe(true);
    vi.advanceTimersByTime(1); expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    expect(undo).not.toHaveBeenCalled(); expect(membership).toBe("removed");
  });
  it("does not attach an undo receipt to a different book's menu action", async () => {
    const f = fixture([book("first"), book("second")], { getBookActions: () => [{
      id: "remove-book", label: "Remove from library", run: async () => ({
        kind: "home-library-undo" as const, bookId: "second", bookTitle: "second", run: vi.fn(),
      }),
    }] });
    f.ui.showLibrary(); f.click("menu:first"); f.menuItems()[0]!.click(); await settle();
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-undo-host")?.hasAttribute("hidden")).toBe(true);
  });
  it("replaces an older undo offer with the latest book's scoped receipt", async () => {
    vi.useFakeTimers();
    const membership: Record<string, "active" | "removed"> = { first: "active", second: "active" };
    let f!: ReturnType<typeof fixture>;
    const row = (id: string) => book(id, { libraryMembership: ready(membership[id]!) });
    const publish = () => f.ui.update({ ...f.snapshot, books: [row("first"), row("second")] });
    const undo = {
      first: vi.fn(async () => { membership.first = "active"; publish(); }),
      second: vi.fn(async () => { membership.second = "active"; publish(); }),
    };
    const remove = (id: "first" | "second") => async () => {
      membership[id] = "removed"; publish();
      return { kind: "home-library-undo" as const, bookId: id, bookTitle: id, run: undo[id] };
    };
    f = fixture([row("first"), row("second")], { getBookActions: row => membership[row.bookId] === "active"
      ? [{ id: "remove-book", label: "Remove from library", run: remove(row.bookId as "first" | "second") }] : [] });
    f.ui.showLibrary(); f.click("menu:first"); f.menuItems()[0]!.click(); await settle();
    expect(f.ui.element.textContent).toContain("first was moved out of your library.");
    f.click("menu:second"); f.menuItems()[0]!.click(); await settle();
    expect(f.ui.element.textContent).toContain("second was moved out of your library.");
    expect(f.ui.element.textContent).not.toContain("first was moved out of your library.");
    const undoButton = f.find("undo-removal") as HTMLButtonElement; undoButton.focus(); expect(document.activeElement).toBe(undoButton);
    undoButton.click(); await settle();
    expect(f.ui.scrollElement.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(f.find("read:second"));
    expect(undo.first).not.toHaveBeenCalled(); expect(undo.second).toHaveBeenCalledOnce();
    expect(membership).toEqual({ first: "removed", second: "active" });
  });
  it("retires undo scope and its expiry timer on workspace replacement or disposal", async () => {
    vi.useFakeTimers();
    const remove = vi.fn(async () => ({ kind: "home-library-undo" as const, bookId: "first", bookTitle: "first", run: vi.fn() }));
    const f = fixture([book("first")], { getBookActions: () => [{ id: "remove-book", label: "Remove from library", run: remove }] });
    f.ui.showLibrary(); f.click("menu:first"); f.menuItems()[0]!.click(); await settle();
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).not.toBeNull();
    f.ui.update({ ...f.snapshot, workspaceKey: "workspace-B", books: [book("other")] });
    expect(f.ui.element.querySelector('[data-action="undo-removal"]')).toBeNull();
    vi.advanceTimersByTime(9_000); expect(f.ui.captureSession().workspaceKey).toBe("workspace-B");

    const removeNext = vi.fn(async () => ({ kind: "home-library-undo" as const, bookId: "next", bookTitle: "next", run: vi.fn() }));
    const next = fixture([book("next")], { getBookActions: () => [{ id: "remove-book", label: "Remove from library", run: removeNext }] });
    next.ui.showLibrary(); next.click("menu:next"); next.menuItems()[0]!.click(); await settle();
    expect(next.ui.element.querySelector('[data-action="undo-removal"]')).not.toBeNull();
    const pendingTimers = vi.getTimerCount(); expect(pendingTimers).toBeGreaterThan(0);
    next.ui.dispose(); expect(vi.getTimerCount()).toBe(pendingTimers - 1);
    vi.advanceTimersByTime(9_000); expect(next.host.childElementCount).toBe(0);
  });
  it("uses one plus menu and a collapsed single-row library toolbar", async () => {
    const active = book("active", { title: "Needle book", reading: ready({ hasResume: true, hasHistory: true }) });
    const file = candidateFile("Incoming/Needle.epub");
    const missing = { kind: "missing" as const, key: "missing-only-record", title: "Record without EPUB", paths: [] as const,
      bookId: "record-only", byteSize: 32, sha256: "f".repeat(64) };
    const scan = vi.fn(async () => scanResult([file, missing]));
    const f = fixture([active], { scanNotImported: scan, onImportNotImported: async () => true });
    f.ui.showLibrary();
    const heading = f.ui.element.querySelector<HTMLElement>(".obe-home-library-header h1")!;
    expect(heading.classList.contains("obe-home-library-visually-hidden")).toBe(true);
    const toolbar = f.ui.element.querySelector<HTMLElement>(".obe-home-library-list-toolbar")!;
    const tools = toolbar.querySelector<HTMLElement>(".obe-home-library-tools")!;
    expect(Array.from(tools.querySelectorAll<HTMLButtonElement>("button"), node => node.dataset.action))
      .toEqual(["open-search", "display-menu", "filter-menu", "page-menu"]);
    expect(f.find("back").getAttribute("aria-label")).toBe("Back to home");
    expect(f.find("library-actions").dataset.action).toBe("page-menu");
    expect(f.find("library-search").getAttribute("aria-haspopup")).toBe("dialog");
    expect(f.find("display-management").textContent).toBe("");
    expect(f.find("display-management").querySelector(".obe-home-library-icon")?.getAttribute("data-icon")).toBe("list-sort-descending");
    expect(f.find("display-management").getAttribute("aria-label")).toBe("Display settings");
    expect(f.find("display-management").title).toBe("Display settings");
    expect(styles).toMatch(/\[data-focus="display-management"\]\s*\{[^}]*width:\s*44px/);
    expect(f.ui.element.querySelector(".obe-home-library-toolbar-count")?.getAttribute("aria-label")).toBe("1 book");
    expect(f.ui.element.querySelector(".obe-home-library-toolbar-count-full")?.textContent).toBe("1 book");
    expect(styles).toMatch(/\.obe-home-library-list-toolbar\s*\{[^}]*position:\s*sticky/);
    expect(f.ui.scrollElement.querySelector("input[type=search]")).toBeNull();
    expect(f.ui.element.querySelector('[data-focus="status:all"]')).toBeNull();
    expect(f.ui.element.querySelector(".obe-home-library-filter-panel")).toBeNull();
    expect(f.find("filters").querySelector(".obe-home-library-button-label")).toBeNull();

    f.click("filters"); f.click("status:reading"); f.click("mode:grid");
    expect(f.ui.captureSession()).toMatchObject({ status: "reading", mode: "grid" });
    f.ui.scrollElement.scrollTop = 57; f.find("read:active").focus();
    expect(f.ui.captureSession().library.anchor?.bookId).toBe("active");
    vi.useFakeTimers(); input(f, "needle"); vi.advanceTimersByTime(200); closeSearch(f);
    expect(f.ui.captureSession()).toMatchObject({ query: "needle", status: "reading", mode: "grid" });
    expect(f.visibleIds()).toEqual(["active"]);
    const returnButton = f.find("library-actions");
    const drawer = await openVaultImportDrawer(f);
    expect(scan).toHaveBeenCalledOnce();
    expect(f.surfaceFixture.panelRequests.at(-1)?.kind).toBe("vault");
    expect(f.surfaceFixture.modalContainers()).toHaveLength(1);
    expect(drawer.querySelectorAll('[data-action="vault-select"]')).toHaveLength(1);
    expect(drawer.textContent).toContain("Needle.epub"); expect(drawer.textContent).toContain("Incoming/Needle.epub");
    expect(drawer.textContent).not.toContain("Record without EPUB");
    expect(f.ui.captureSession()).toMatchObject({ query: "needle", status: "reading", mode: "grid" });
    const vaultSearch = drawer.querySelector<HTMLInputElement>('[data-focus="vault-search"]')!;
    vaultSearch.value = "not a match"; vaultSearch.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(drawer.textContent).toContain("No files match your search.");
    expect(f.ui.captureSession().query).toBe("needle");
    drawer.querySelector<HTMLButtonElement>('[data-action="close-vault-import"]')!.click();
    expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(document.activeElement).toBe(returnButton);
    expect(f.ui.captureSession()).toMatchObject({ query: "needle", status: "reading", mode: "grid" });
    expect(f.ui.captureSession().library.anchor?.bookId).toBe("active");
    expect(f.ui.scrollElement.scrollTop).toBe(57);
  });
  it("uses instance-scoped dialog title IDs for concurrent UI owners", async () => {
    const options = { scanNotImported: async () => scanResult([]), onImportNotImported: async () => true };
    const first = fixture([], options), second = fixture([], options);
    const firstDrawer = await openVaultImportDrawer(first), secondDrawer = await openVaultImportDrawer(second);
    const firstTitle = firstDrawer.querySelector<HTMLElement>("h2")!, secondTitle = secondDrawer.querySelector<HTMLElement>("h2")!;
    const firstModal = first.surfaceFixture.modalContainers()[0]!, secondModal = second.surfaceFixture.modalContainers()[0]!;
    expect(firstTitle.id).not.toBe(secondTitle.id);
    expect(document.querySelectorAll(`[id="${firstTitle.id}"]`)).toHaveLength(1);
    expect(document.querySelectorAll(`[id="${secondTitle.id}"]`)).toHaveLength(1);
    expect(firstModal.contains(firstTitle)).toBe(true); expect(secondModal.contains(secondTitle)).toBe(true);
    expect(firstModal.querySelector(".modal.obe-library-native-modal")?.getAttribute("aria-label")).toBe("Import from Vault");
    expect(secondModal.querySelector(".modal.obe-library-native-modal")?.getAttribute("aria-label")).toBe("Import from Vault");
  });
  it("ignores a late drawer scan after close and a newer open", async () => {
    const signals: AbortSignal[] = [], resolvers: Array<(result: NotImportedScanResult) => void> = [];
    const scan = vi.fn((signal: AbortSignal) => {
      signals.push(signal); return new Promise<NotImportedScanResult>(resolve => resolvers.push(resolve));
    });
    const f = fixture([], { scanNotImported: scan, onImportNotImported: async () => true });
    const first = await openVaultImportDrawer(f);
    first.querySelector<HTMLButtonElement>('[data-action="close-vault-import"]')!.click();
    expect(signals[0]!.aborted).toBe(true);
    const second = await openVaultImportDrawer(f);
    resolvers[0]!(scanResult([candidateFile("Books/Stale.epub", "c")])); await settle();
    expect(second.textContent).not.toContain("Stale.epub");
    resolvers[1]!(scanResult([candidateFile("Books/Current.epub", "d")])); await settle();
    expect(second.textContent).toContain("Books/Current.epub"); expect(signals[1]!.aborted).toBe(false);
    second.querySelector<HTMLButtonElement>('[data-action="close-vault-import"]')!.click();
  });
  it("keeps record-only recovery off the Vault candidate count and distinguishes scan failure from empty", async () => {
    const missing = { kind: "missing" as const, key: "missing-only-record", title: "Saved record", paths: [] as const,
      bookId: "saved-record", byteSize: 32, sha256: "a".repeat(64) };
    const retryScan = vi.fn().mockRejectedValueOnce(new Error("vault read failed")).mockResolvedValue(scanResult([missing]));
    const f = fixture([book("saved-record", { libraryMembership: ready("removed"), source: ready("missing") })], {
      scanNotImported: retryScan, onImportNotImported: async () => true,
    });
    const drawer = await openVaultImportDrawer(f);
    expect(drawer.textContent).toContain("Could not scan book files: vault read failed");
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(true);
    drawer.querySelector<HTMLButtonElement>('[data-action="retry-vault-scan"]')!.click(); await settle();
    expect(retryScan).toHaveBeenCalledTimes(2);
    expect(drawer.textContent).toContain("No unimported EPUB files found.");
    expect(drawer.querySelectorAll('[data-action="vault-select"]')).toHaveLength(0);
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(true);
    drawer.querySelector<HTMLButtonElement>('[data-action="close-vault-import"]')!.click();

    f.ui.showLibrary({ membership: "removed" }); await settle();
    const record = f.ui.element.querySelector<HTMLElement>('.obe-home-library-removed-record[data-record-key="missing-only-record"]')!;
    expect(record.dataset.candidateKey).toBeUndefined();
    expect(record.querySelector('[data-action="import-not-imported"]')?.textContent).toBe("Restore and add to library");
    expect(f.ui.element.querySelector(".obe-home-library-result-count")).toBeNull();
  });
  it("keeps a disappeared selected source visible and blocks the batch until explicit unselection", async () => {
    const first = candidateFile("Books/A.epub"), second = candidateFile("Books/B.epub", "b");
    let available = [first, second];
    const scan = vi.fn(async () => scanResult(available));
    const importFile = vi.fn(async (_row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, selectedPath?: string) =>
      selectedPath === first.paths[0]);
    const f = fixture([], { scanNotImported: scan, onImportNotImported: importFile });
    const drawer = await openVaultImportDrawer(f);
    const firstRow = await (async () => {
      let found: HTMLElement | undefined;
      await vi.waitFor(() => { found = Array.from(drawer.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"))
        .find(row => row.textContent?.includes(first.paths[0])); expect(found).toBeDefined(); });
      return found!;
    })();
    const secondRow = Array.from(drawer.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"))
      .find(row => row.textContent?.includes(second.paths[0]))!;
    const checkbox = (row: HTMLElement) => row.querySelector<HTMLInputElement>('[data-action="vault-select"]')!;
    const submit = () => drawer.querySelector<HTMLButtonElement>('[data-action="vault-import-selected"]')!;
    checkbox(firstRow).click(); checkbox(secondRow).click();
    expect(drawer.querySelector(".obe-home-library-vault-selection")?.textContent).toBe("Selected 2 files");
    expect(submit().disabled).toBe(false);

    available = [first]; f.ui.refreshNotImported();
    let stale: HTMLElement | undefined;
    await vi.waitFor(() => {
      stale = Array.from(drawer.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"))
        .find(row => row.dataset.staleSource === "true");
      expect(stale).toBeDefined();
    });
    expect(stale!.textContent).toContain(second.paths[0]);
    expect(stale!.textContent).toContain("Some selected files are no longer available. The list was refreshed.");
    expect(checkbox(stale!).checked).toBe(true);
    expect(drawer.querySelector(".obe-home-library-vault-selection")?.textContent).toBe("Selected 2 files");
    expect(submit().disabled).toBe(true);
    const scroll = drawer.querySelector<HTMLElement>(".obe-home-library-vault-scroll")!;
    const footer = drawer.querySelector<HTMLElement>(".obe-home-library-vault-footer")!;
    expect(scroll.parentElement).toBe(drawer); expect(footer.parentElement).toBe(drawer);
    expect(scroll.nextElementSibling).toBe(footer);
    submit().click(); await settleBatch();
    expect(importFile).not.toHaveBeenCalled();

    checkbox(stale!).click();
    await vi.waitFor(() => expect(Array.from(drawer.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"))
      .some(row => row.dataset.staleSource === "true")).toBe(false));
    expect(drawer.querySelector(".obe-home-library-vault-selection")?.textContent).toBe("Selected 1 files");
    expect(submit().disabled).toBe(false);
    submit().click(); await settleBatch();
    expect(importFile.mock.calls.map(call => call[2])).toEqual([first.paths[0]]);
    expect(drawer.isConnected).toBe(false);
  });
  it("keeps successful batch items removed, chooses one source per grouped EPUB, and retries only failures", async () => {
    const grouped = { ...candidateFile("Books/Second.epub", "b"), paths: ["Books/Second.epub", "Copies/Second.epub"] };
    const files = [candidateFile("Books/First.epub"), grouped, candidateFile("Books/Third.epub", "c")];
    let available = [...files], failSecond = true;
    const scan = vi.fn(async () => scanResult(available));
    const importFile = vi.fn(async (row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, selectedPath?: string) => {
      if (row.key === files[1]!.key && failSecond) throw new Error("controlled import failure");
      available = available.filter(candidate => candidate.key !== row.key);
      return selectedPath !== undefined;
    });
    const f = fixture([], { scanNotImported: scan, onImportNotImported: importFile });
    const drawer = await openVaultImportDrawer(f); selectAllVaultFiles(drawer);
    expect(drawer.textContent).toContain("Selected 3 files");
    const groupedCard = drawer.querySelector<HTMLElement>(`[data-candidate-key="${grouped.key}"]`)!;
    const submit = drawer.querySelector<HTMLButtonElement>('[data-action="vault-import-selected"]')!;
    expect(groupedCard.querySelector('[data-source-choice="true"]')).not.toBeNull();
    expect(submit.disabled).toBe(false);
    f.click("vault-import-selected"); await settleBatch();
    expect(importFile).not.toHaveBeenCalled();
    expect(drawer.isConnected).toBe(true);
    expect(drawer.textContent).toContain("Choose a source file before importing.");
    expect(Array.from(drawer.querySelectorAll<HTMLInputElement>('[data-action="vault-select"]')).every(checkbox => checkbox.checked)).toBe(true);
    const preflightGroup = drawer.querySelector<HTMLElement>(`[data-candidate-key="${grouped.key}"]`)!;
    const preflightSource = preflightGroup.querySelector<HTMLSelectElement>('[data-source-choice="true"]')!;
    expect(document.activeElement).toBe(preflightSource);
    const source = preflightGroup.querySelector<HTMLSelectElement>('[data-source-choice="true"]')!;
    source.value = "Copies/Second.epub"; source.dispatchEvent(new Event("change", { bubbles: true }));
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(false);
    f.click("vault-import-selected"); await settleBatch();
    expect(importFile).toHaveBeenCalledTimes(3);
    expect(drawer.isConnected).toBe(true);
    expect(Array.from(drawer.querySelectorAll<HTMLElement>(".obe-home-library-vault-candidate"), row => row.dataset.candidateKey))
      .toEqual([files[1]!.key]);
    expect((drawer.querySelector('[data-action="vault-select"]') as HTMLInputElement).checked).toBe(true);
    expect(drawer.textContent).toContain("controlled import failure");
    expect(drawer.textContent).toContain("Selected 1 files");

    failSecond = false; f.click("vault-import-selected"); await settleBatch();
    expect(importFile).toHaveBeenCalledTimes(4);
    expect(importFile.mock.calls.map(call => call[2])).toEqual([
      "Books/First.epub", "Copies/Second.epub", "Books/Third.epub", "Copies/Second.epub",
    ]);
    expect(drawer.isConnected).toBe(false); expect(f.surfaceFixture.modalContainers()).toHaveLength(0);
    expect(document.activeElement).toBe(f.find("library-actions"));
    expect(available).toHaveLength(0);
  });
  it("revokes a failed item's authorization when its path now contains new bytes, then retries only that item", async () => {
    const first = candidateFile("Books/A.epub", "a"), failed = candidateFile("Books/B.epub", "b");
    const changed = candidateFile(failed.paths[0]!, "c");
    let available = [first, failed], failB = true;
    const writes: string[] = [];
    const scan = vi.fn(async () => scanResult(available));
    const importFile = vi.fn(async (row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, path?: string) => {
      if (row.key === failed.key && failB) throw new Error("controlled B parse failure");
      writes.push(path || ""); available = available.filter(candidate => candidate.key !== row.key); return true;
    });
    const f = fixture([], { scanNotImported: scan, onImportNotImported: importFile });
    const drawer = await openVaultImportDrawer(f); selectAllVaultFiles(drawer);
    f.click("vault-import-selected"); await settleBatch();
    expect(writes).toEqual([first.paths[0]]);
    expect(importFile.mock.calls.map(call => call[0].key)).toEqual([first.key, failed.key]);
    expect(drawer.isConnected).toBe(true);
    expect(drawer.querySelector<HTMLElement>(`[data-candidate-key="${failed.key}"]`)?.querySelector('[role="alert"]')?.textContent)
      .toContain("controlled B parse failure");

    const search = drawer.querySelector<HTMLInputElement>(".obe-home-library-vault-search-input")!;
    search.value = "unrelated"; search.dispatchEvent(new Event("input", { bubbles: true }));
    available = [changed]; f.ui.refreshNotImported(); await settleBatch();
    expect(drawer.querySelector(`[data-candidate-key="${changed.key}"]`)).toBeNull();
    expect(drawer.querySelector(".obe-home-library-vault-action-status")?.textContent).toContain(`File changed at ${failed.paths[0]}`);
    expect(importFile).toHaveBeenCalledTimes(2);
    search.value = ""; search.dispatchEvent(new Event("input", { bubbles: true }));
    const replacement = drawer.querySelector<HTMLElement>(`[data-candidate-key="${changed.key}"]`)!;
    expect(replacement).toBeDefined();
    expect(replacement.querySelector<HTMLInputElement>('[data-action="vault-select"]')?.checked).toBe(false);
    expect(replacement.querySelector<HTMLElement>("[data-reconfirmation-required]")?.textContent)
      .toBe(`File changed at ${failed.paths[0]}. Select it again to confirm the new version.`);
    expect(drawer.textContent).toContain("Importable: 0 · Needs attention: 1");
    expect(drawer.textContent).not.toContain("no longer available");
    expect(drawer.querySelector<HTMLElement>(".obe-home-library-vault-action-status")?.textContent).toBe("");
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(true);

    const replacementCheckbox = replacement.querySelector<HTMLInputElement>('[data-action="vault-select"]')!;
    replacementCheckbox.click();
    expect(replacement.querySelector("[data-reconfirmation-required]")).toBeNull();
    expect(drawer.textContent).toContain("Importable: 1 · Needs attention: 0");
    failB = false; f.click("vault-import-selected"); await settleBatch();
    expect(importFile.mock.calls.map(call => call[0].key)).toEqual([first.key, failed.key, changed.key]);
    expect(writes).toEqual([first.paths[0], changed.paths[0]]);
    expect(drawer.isConnected).toBe(false);
  });
  it("keeps a pre-submit changed selection blocking the batch until the old item is explicitly removed", async () => {
    const first = candidateFile("Books/A.epub", "a"), second = candidateFile("Books/B.epub", "b");
    const changed = candidateFile(second.paths[0]!, "c");
    let available = [first, second];
    const writes: string[] = [];
    const scan = vi.fn(async () => scanResult(available));
    const importFile = vi.fn(async (_row: HomeLibraryNotImportedActionRow, _signal: AbortSignal, path?: string) => {
      writes.push(path || ""); available = available.filter(candidate => candidate.paths[0] !== path); return true;
    });
    const f = fixture([], { scanNotImported: scan, onImportNotImported: importFile });
    const drawer = await openVaultImportDrawer(f); selectAllVaultFiles(drawer);

    available = [first, changed]; f.ui.refreshNotImported(); await settleBatch();
    const stale = drawer.querySelector<HTMLElement>(`[data-candidate-key="${second.key}"]`)!;
    const replacement = drawer.querySelector<HTMLElement>(`[data-candidate-key="${changed.key}"]`)!;
    expect(stale.dataset.staleSource).toBe("true");
    expect(stale.querySelector<HTMLInputElement>('[data-action="vault-select"]')?.checked).toBe(true);
    expect(replacement.querySelector<HTMLInputElement>('[data-action="vault-select"]')?.checked).toBe(false);
    expect(replacement.querySelector("[data-reconfirmation-required]")).not.toBeNull();
    expect(drawer.textContent).toContain("Selected 2 files");
    expect(drawer.textContent).toContain("Importable: 1 · Needs attention: 2");
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(true);
    expect(importFile).not.toHaveBeenCalled();

    replacement.querySelector<HTMLInputElement>('[data-action="vault-select"]')!.click();
    stale.querySelector<HTMLInputElement>('[data-action="vault-select"]')!.click();
    expect(drawer.querySelector(`[data-candidate-key="${second.key}"]`)).toBeNull();
    expect((drawer.querySelector('[data-action="vault-import-selected"]') as HTMLButtonElement).disabled).toBe(false);
    f.click("vault-import-selected"); await settleBatch();
    expect(writes).toEqual([first.paths[0], changed.paths[0]]);
    expect(importFile.mock.calls.map(call => call[0].key)).toEqual([first.key, changed.key]);
    expect(drawer.isConnected).toBe(false);
  });
  it("does not treat resolved void or explicit cancellation as an imported Vault file", async () => {
    const file = candidateFile("Books/Unconfirmed.epub");
    let outcome: "void" | "cancelled" = "void";
    const importFile = vi.fn(async () => outcome === "void" ? undefined as unknown as boolean : false);
    const f = fixture([], { scanNotImported: async () => scanResult([file]), onImportNotImported: importFile });
    const drawer = await openVaultImportDrawer(f); selectAllVaultFiles(drawer); f.click("vault-import-selected"); await settleBatch();
    expect(importFile).toHaveBeenCalledOnce(); expect(drawer.isConnected).toBe(true);
    expect(drawer.textContent).toContain("Could not verify the operation result.");
    expect((drawer.querySelector('[data-action="vault-select"]') as HTMLInputElement).checked).toBe(true);
    const checkbox = drawer.querySelector<HTMLInputElement>('[data-action="vault-select"]')!;
    checkbox.checked = false; checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    outcome = "cancelled"; f.click("vault-import-selected"); await settleBatch();
    expect(importFile).toHaveBeenCalledTimes(2); expect(drawer.isConnected).toBe(true);
    expect(drawer.textContent).toContain("Import stopped after 0 confirmed files.");
    expect((drawer.querySelector('[data-action="vault-select"]') as HTMLInputElement).checked).toBe(true);
  });

  it("MN1 U01 formats one English book for partial, compact and filtered labels", () => {
    const f = fixture([book("a", { reading: ready({ hasResume: true, hasHistory: true }) })], { locale: "en-US", mobile: true });
    f.ui.update({ ...f.snapshot, partial: true });
    expect(f.find("library-entry").getAttribute("aria-label")).toBe("My library: At least 1 book · partial results");
    f.ui.update({ ...f.snapshot, books: [...f.snapshot.books, book("b")] });
    expect(f.find("library-entry").getAttribute("aria-label")).toBe("My library: 2 books");
    f.ui.showLibrary(); f.click("filters"); f.click("status:reading");
    expect(f.ui.element.querySelector(".obe-home-library-toolbar-count-compact")?.textContent).toBe("1 book");
    expect(f.ui.element.querySelector("[data-library-count]")?.getAttribute("aria-label")).toMatch(/ · 1 book$/);
  });

  it("releases search covers without releasing the still-visible shelf covers", () => {
    vi.useFakeTimers();
    const leases: Array<{ node: HTMLElement; release: ReturnType<typeof vi.fn> }> = [];
    const f = fixture([book("first")], { mountCover: node => {
      const release = vi.fn();
      leases.push({ node, release });
      return release;
    } });
    input(f, "first");
    vi.advanceTimersByTime(200);
    expect(f.searchIds()).toEqual(["first"]);
    const search = leases.filter(lease => lease.node.isConnected && lease.node.closest(".obe-home-library-search-result"));
    const shelves = leases.filter(lease => lease.node.isConnected && lease.node.closest("[data-shelf]"));
    expect(search).toHaveLength(1);
    expect(shelves.length).toBeGreaterThan(0);
    closeSearch(f);
    expect(search[0]!.release).toHaveBeenCalledOnce();
    for (const lease of shelves) expect(lease.release).not.toHaveBeenCalled();
    f.ui.dispose();
    expect(search[0]!.release).toHaveBeenCalledOnce();
    for (const lease of shelves) expect(lease.release).toHaveBeenCalledOnce();
  });

  it("retires the live owner on the same root before mounting a replacement", () => {
    const f = fixture();
    f.ui.showLibrary();
    const old = f.find("read:first");
    f.click("library-search");
    expect(f.surfaceFixture.scope.querySelectorAll(".obe-home-library-search-host")).toHaveLength(1);
    const fresh = createHomeLibraryUi({ root: f.host, snapshot: { ...f.snapshot, workspaceKey: "workspace-B" },
      surfaceHost: f.surfaceHost, isCurrent: () => true, uiText: text, onOpenBook: f.open, onImport: f.importBooks });
    cleanups.push(() => fresh.dispose());
    expect(f.ui.element.isConnected).toBe(false);
    expect(f.host.querySelectorAll(":scope > .obe-home-library")).toHaveLength(1);
    expect(f.surfaceFixture.scope.querySelectorAll(".obe-home-library-search-host")).toHaveLength(0);
    expect(fresh.captureSession()).toMatchObject({ workspaceKey: "workspace-B", route: "home", query: "" });
    old.click();
    expect(f.open).not.toHaveBeenCalled();
    f.ui.dispose();
    expect(fresh.element.isConnected).toBe(true);
  });
});
