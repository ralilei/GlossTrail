import { afterEach, expect, it, vi } from "vitest";
import type { HomeLibraryBook } from "../src/home-library-model";
import { createHomeLibraryVaultDrawer } from "../src/home-library-vault-drawer";
import { LIBRARY_HOST_BOTTOM_INSET, mountLibraryMobileInsets } from "../src/library-mobile-insets";
import { mountLibraryOverlayViewport } from "../src/library-overlay-viewport";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren();
});

function viewportFixture() {
  const prior = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const visual = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 390, height: 844 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: visual });
  cleanups.push(() => {
    if (prior) Object.defineProperty(window, "visualViewport", prior); else Reflect.deleteProperty(window, "visualViewport");
  });
  const added = vi.spyOn(visual, "addEventListener"), removed = vi.spyOn(visual, "removeEventListener");
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++frameId, callback); return frameId; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  const flush = () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); };
  const move = (geometry: Partial<Pick<typeof visual, "offsetLeft" | "offsetTop" | "width" | "height">>) => {
    Object.assign(visual, geometry);
    visual.dispatchEvent(new Event("resize")); visual.dispatchEvent(new Event("scroll"));
  };
  return { frames, flush, move, added, removed };
}

const edge = (host: HTMLElement, side: string) => host.style.getPropertyValue(`--obe-home-library-overlay-${side}`);

it("intersects changing viewport geometry and does not subtract keyboard height from an already resized host", () => {
  const f = viewportFixture(), root = document.createElement("section"), panel = document.createElement("div");
  document.body.append(root); root.append(panel);
  const priorResize = Object.getOwnPropertyDescriptor(window, "ResizeObserver");
  let rootResized = () => {};
  const disconnect = vi.fn();
  const observe = vi.fn();
  Object.defineProperty(window, "ResizeObserver", { configurable: true, value: class {
    constructor(callback: () => void) { rootResized = callback; }
    observe = observe;
    disconnect = disconnect;
  } });
  cleanups.push(() => {
    if (priorResize) Object.defineProperty(window, "ResizeObserver", priorResize); else Reflect.deleteProperty(window, "ResizeObserver");
  });
  let rect = { x: 0, y: 80, width: 390, height: 720 };
  const measure = vi.spyOn(root, "getBoundingClientRect").mockImplementation(() => DOMRect.fromRect(rect));
  const unbind = mountLibraryOverlayViewport(root, panel); cleanups.push(unbind);
  expect(observe).toHaveBeenCalledWith(root);
  expect(measure).toHaveBeenCalledTimes(1);
  f.move({ offsetTop: 120, height: 410 });
  expect(f.frames.size).toBe(1);
  f.flush();
  expect(measure).toHaveBeenCalledTimes(2);
  expect(edge(panel, "top")).toBe("40px");
  expect(edge(panel, "bottom")).toBe("270px");

  rect = { ...rect, y: 120, height: 410 };
  rootResized(); f.flush();
  expect(edge(panel, "top")).toBe("0px");
  expect(edge(panel, "bottom")).toBe("0px");
  expect(panel.hasAttribute("data-viewport-tight")).toBe(false);

  // A floating bar is measured from the same bottom edge, not added to the clip.
  // The remaining 225px is usable; adding the 95px clip again would mark it tight.
  rect = { ...rect, height: 410 };
  root.style.setProperty(LIBRARY_HOST_BOTTOM_INSET, "185px");
  f.move({ height: 315 }); f.flush();
  expect(edge(panel, "bottom")).toBe("95px");
  expect(panel.hasAttribute("data-viewport-tight")).toBe(false);
  f.move({ height: 180 }); f.flush();
  expect(panel.hasAttribute("data-viewport-tight")).toBe(true);

  f.move({ height: 205 });
  unbind();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(f.frames.size).toBe(0);
  expect(f.removed.mock.calls.map(([name]) => name)).toEqual(["resize", "scroll"]);
  const reads = measure.mock.calls.length;
  f.move({ height: 844 }); f.flush();
  expect(measure).toHaveBeenCalledTimes(reads);
  expect(edge(panel, "bottom")).toBe("");
  expect(root.style.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET)).toBe("185px");
});

it("accounts for a real geometry publication from a floating bar with a bottom gap", () => {
  const f = viewportFixture(), root = document.createElement("section"), panel = document.createElement("div");
  const toolbar = document.createElement("div"); toolbar.className = "mobile-navbar";
  document.body.append(root, toolbar); root.append(panel);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 390, height: 844 }));
  vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: 768, width: 390, height: 64 }));
  const insets = mountLibraryMobileInsets(root); cleanups.push(() => insets.dispose());
  cleanups.push(mountLibraryOverlayViewport(root, panel));
  expect(root.style.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET)).toBe("76px");
  expect(edge(panel, "bottom")).toBe("0px");
  expect(panel.hasAttribute("data-viewport-inset-bottom")).toBe(true);
  f.move({ height: 500 }); f.flush();
  expect(root.style.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET)).toBe("0px");
  expect(edge(panel, "bottom")).toBe("344px");
});

const ready = <T>(value: T) => ({ status: "ready" as const, value });
const book = (bookId: string, title: string): HomeLibraryBook => ({ bookId, title, authors: [], libraryMembership: ready("active"),
  reading: ready({ hasResume: false, hasHistory: false }), intent: ready({ wanted: false, completed: false }),
  source: ready("available"), notes: ready({ highlights: 0, withNotes: 0 }) });
const key = (node: HTMLElement, code: string, init?: KeyboardEventInit) => node.dispatchEvent(new KeyboardEvent("keydown", {
  key: code, bubbles: true, cancelable: true, ...init,
}));
const input = (node: HTMLInputElement, value: string, isComposing = false) => {
  node.value = value; node.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing }));
};
const compose = (node: HTMLInputElement, event: "compositionstart" | "compositionend") => node.dispatchEvent(new CompositionEvent(event, { bubbles: true }));
const settle = async () => { for (let at = 0; at < 6; at++) await Promise.resolve(); };

it.each([false, true])("enters and exits the Vault input independently of closing (mobile=%s)", async mobile => {
  const f = viewportFixture(), root = document.createElement("main"); document.body.append(root);
  root.classList.toggle("obe-home-library-mobile", mobile);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 390, height: 844 }));
  const surfaces = createLibrarySurfaceHostFixture(root, mobile), onClose = vi.fn(), importFile = vi.fn();
  const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: surfaces.surfaceHost, uiText: text => text, isCurrent: () => true, onClose, importFile,
    scan: async () => ({ status: "complete", rows: [], issues: [] }) });
  cleanups.push(() => { drawer.dispose(); surfaces.dispose(); });
  drawer.open("trigger"); await settle();
  const find = <T extends HTMLElement>(name: string) => surfaces.scope.querySelector<T>(`[data-focus="${name}"]`)!;
  const search = find<HTMLInputElement>("vault-search");
  expect(document.activeElement).toBe(find("vault-close"));
  expect(f.added).toHaveBeenCalledTimes(mobile ? 2 : 0);
  search.focus(); compose(search, "compositionstart"); input(search, "zhong", true);
  expect(key(search, "Enter", { isComposing: true })).toBe(true);
  expect(document.activeElement).toBe(search);
  input(search, "中文", true); compose(search, "compositionend");
  if (mobile) {
    expect(key(search, "Escape")).toBe(false);
    expect(document.activeElement).not.toBe(search);
    expect(surfaces.scope.querySelector('[data-action="vault-hide-keyboard"]')).toBeNull();
    expect(search.value).toBe("中文"); expect(drawer.isOpen).toBe(true);
  }
  expect(importFile).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
  find("vault-close").click(); expect(onClose).toHaveBeenCalledWith("trigger", true);
  expect(f.removed).toHaveBeenCalledTimes(mobile ? 2 : 0);
});

it.each(["home", "library"] as const)("keeps %s Vault and Library search focus, IME, list, state and viewport owners independent", async route => {
  const { createHomeLibraryUi } = await import("../src/home-library-ui");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = viewportFixture(), root = document.createElement("main"); document.body.append(root);
  root.classList.add("obe-home-library-mobile");
  const surfaces = createLibrarySurfaceHostFixture(root, true);
  const importFile = vi.fn(async () => true), openBook = vi.fn();
  const ui = createHomeLibraryUi({ root, surfaceHost: surfaces.surfaceHost, mobile: true, snapshot: { workspaceKey: "fixture", status: "ready", books: [book("a", "中文书"), book("b", "Other book")] },
    uiText: (label, ...args) => args.reduce<string>((text, value, at) => text.replace(`{${at}}`, String(value)), label), isCurrent: () => true,
    scanNotImported: async () => ({ status: "complete", issues: [], rows: [{ kind: "file", key: "a", title: "中文文件", byteSize: 32, sha256: "a".repeat(64), paths: ["Books/中文.epub", "Copies/中文.epub"] },
      { kind: "file", key: "b", title: "Other file", byteSize: 32, sha256: "b".repeat(64), paths: ["Books/Other.epub"] }] }),
    onImportNotImported: importFile, onOpenBook: openBook, onImport: vi.fn() });
  cleanups.push(() => { ui.dispose(); surfaces.dispose(); });
  if (route === "library") ui.showLibrary();
  vi.spyOn(ui.element, "getBoundingClientRect").mockImplementation(() => DOMRect.fromRect({ x: 0, y: 40, width: 390, height: 780 }));
  const find = <T extends HTMLElement = HTMLElement>(key: string) => surfaces.scope.querySelectorAll<T>(`[data-focus="${key}"]`)[0]!;
  const modalFor = (kind: string) => surfaces.modalContainers().find(modal => modal.dataset.libraryPanel === kind);
  expect(f.added).not.toHaveBeenCalled();
  find("library-actions").click(); find("import-from-vault").click(); await settle();
  expect(document.activeElement).toBe(find("vault-close"));
  const vaultModal = modalFor("vault")!;
  vi.spyOn(vaultModal, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 0, y: 40, width: 390, height: 780 }));
  const vault = vaultModal.querySelector<HTMLElement>(".obe-home-library-vault-drawer-host")!;
  const vaultList = vault.querySelector<HTMLElement>(".obe-home-library-vault-scroll")!;
  expect(vaultList.querySelectorAll("article")).toHaveLength(2);
  const vaultInput = find<HTMLInputElement>("vault-search"); vaultInput.focus();
  f.move({ offsetTop: 80, height: 390 }); f.flush();
  expect(edge(vaultModal, "top")).toBe("40px");
  expect(edge(vaultModal, "bottom")).toBe("350px");
  expect(modalFor("search")).toBeUndefined();
  compose(vaultInput, "compositionstart"); input(vaultInput, "zhong", true);
  expect(key(vaultInput, "Enter")).toBe(true);
  expect(key(vaultInput, "Escape", { keyCode: 229 })).toBe(true);
  expect(document.activeElement).toBe(vaultInput);
  expect(vaultList.querySelectorAll("article")).toHaveLength(2);
  input(vaultInput, "中文", true); compose(vaultInput, "compositionend");
  expect(vaultList.querySelectorAll("article")).toHaveLength(1);
  const checkbox = vaultList.querySelector<HTMLInputElement>('[data-action="vault-select"]')!; checkbox.click();
  const select = vaultList.querySelector<HTMLSelectElement>("select")!;
  select.value = "Copies/中文.epub"; select.dispatchEvent(new Event("change", { bubbles: true }));
  const row = vaultList.querySelector("article");
  vaultInput.focus(); vaultList.scrollTop = 56;
  f.move({ offsetTop: 0, height: 844 }); f.flush(); // System IME resized without moving DOM focus.
  expect(vaultModal.isConnected).toBe(true);
  expect(key(vaultInput, "Escape")).toBe(false); // Native system keyboard dismissal blurs input, not the panel.
  expect(document.activeElement).not.toBe(vaultInput);
  expect(surfaces.scope.querySelector('[data-action="vault-hide-keyboard"]')).toBeNull();
  expect(vaultInput.value).toBe("中文");
  expect(vaultList.querySelector("article")).toBe(row);
  expect(vaultList.scrollTop).toBe(56);
  expect(vaultList.querySelector<HTMLInputElement>('[data-action="vault-select"]')?.checked).toBe(true);
  expect(vaultList.querySelector("select")?.value).toBe("Copies/中文.epub");
  expect(importFile).not.toHaveBeenCalled();
  find("vault-close").click();
  expect(document.activeElement).toBe(find("library-actions"));
  expect(f.removed).toHaveBeenCalledTimes(2);
  expect(edge(vaultModal, "bottom")).toBe("");

  find(`${route}-search`).click();
  const searchModal = modalFor("search")!;
  vi.spyOn(searchModal, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 0, y: 40, width: 390, height: 780 }));
  const search = searchModal.querySelector<HTMLElement>(".obe-home-library-search-host")!;
  const bookResults = search.querySelector<HTMLElement>(".obe-home-library-search-results")!;
  const libraryInput = find<HTMLInputElement>("search");
  expect(document.activeElement).toBe(libraryInput);
  expect(libraryInput.value).toBe("");
  f.move({ offsetTop: 140, height: 175 }); f.flush();
  expect(searchModal.hasAttribute("data-viewport-tight")).toBe(true);
  compose(libraryInput, "compositionstart"); input(libraryInput, "zhong", true);
  expect(key(libraryInput, "Enter")).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(ui.captureSession().query).toBe("");
  input(libraryInput, "中文", true); compose(libraryInput, "compositionend");
  await vi.advanceTimersByTimeAsync(250);
  expect(bookResults.querySelector("[data-book]")?.getAttribute("data-book")).toBe("a");
  expect(key(libraryInput, "Enter")).toBe(false);
  expect(search.hidden).toBe(false);
  expect(searchModal.isConnected).toBe(true);
  expect(document.activeElement).not.toBe(libraryInput);
  expect(surfaces.scope.querySelector('[data-focus="hide-search-keyboard"]')).toBeNull();
  expect(libraryInput.value).toBe("中文");
  expect(openBook).not.toHaveBeenCalled();
  libraryInput.focus(); compose(libraryInput, "compositionstart"); input(libraryInput, "unfinished", true);
  find("search-close").click();
  expect(ui.captureSession().query).toBe("中文");
  expect(document.activeElement).toBe(find(`${route}-search`));
  expect(f.removed).toHaveBeenCalledTimes(4);
  expect(edge(searchModal, "bottom")).toBe("");
});

it("uses the mobile SDK Menu for filters without acquiring a viewport-panel lease", async () => {
  const { createHomeLibraryUi } = await import("../src/home-library-ui");
  const f = viewportFixture(), root = document.createElement("main"); document.body.append(root);
  root.classList.add("obe-home-library-mobile");
  const surfaces = createLibrarySurfaceHostFixture(root, true);
  const ui = createHomeLibraryUi({ root, surfaceHost: surfaces.surfaceHost, mobile: true, snapshot: { workspaceKey: "fixture", status: "ready", books: [book("a", "Book")] },
    uiText: key => key, isCurrent: () => true, onOpenBook: vi.fn(), onImport: vi.fn() });
  cleanups.push(() => { ui.dispose(); surfaces.dispose(); });
  ui.showLibrary();

  ui.element.querySelector<HTMLElement>('[data-focus="display-management"]')!.click();
  const displayMenu = surfaces.menuElements()[0]!;
  expect(displayMenu.dataset.surface).toBe("display");
  displayMenu.querySelector<HTMLButtonElement>('[data-menu-id="sort:added"]')!.click();
  await settle();
  expect(surfaces.menuElements()).toHaveLength(0);
  expect(ui.captureSession().sort).toBe("added");

  const openFilterMenu = () => {
    ui.element.querySelector<HTMLElement>('[data-focus="filters"]')!.click();
    return surfaces.menuElements()[0]!;
  };
  const filterMenu = openFilterMenu();
  expect(filterMenu.dataset.surface).toBe("filter");
  expect(surfaces.menuRequests).toHaveLength(2);
  expect(surfaces.panelRequests).toHaveLength(0);
  expect(surfaces.modalContainers()).toHaveLength(0);
  expect(document.querySelector('[data-library-panel="filter"], .obe-home-library-filter-header, [data-focus="filter-close"], [data-focus="filter-done"]')).toBeNull();
  expect(f.added).not.toHaveBeenCalled();

  filterMenu.querySelector<HTMLButtonElement>('[data-menu-id="status:reading"]')!.click();
  await settle();
  expect(surfaces.menuElements()).toHaveLength(0);
  expect(ui.captureSession().status).toBe("reading");

  const additionalMenu = openFilterMenu();
  additionalMenu.querySelector<HTMLButtonElement>('[data-menu-id="additional:withNotes"]')!.click();
  await settle();
  expect(surfaces.menuElements()).toHaveLength(0);
  expect(ui.captureSession()).toMatchObject({ status: "reading", withNotes: true });

  const resetMenu = openFilterMenu();
  const reset = resetMenu.querySelector<HTMLButtonElement>('[data-menu-id="clear-all-filters"]')!;
  expect(reset.disabled).toBe(false);
  reset.click();
  await settle();
  expect(surfaces.menuElements()).toHaveLength(0);
  expect(ui.captureSession()).toMatchObject({ status: "all", withNotes: false, missingSource: false });
  expect(f.added).not.toHaveBeenCalled();
  expect(f.removed).not.toHaveBeenCalled();
  expect(surfaces.panelRequests).toHaveLength(0);
});

it("accepts native keyboard height only for the owning field and does not inset a resized root again", () => {
  const f = viewportFixture(), root = document.createElement("section"), panel = document.createElement("div");
  const own = document.createElement("input"), other = document.createElement("input");
  own.type = "search"; other.type = "text";
  document.body.append(root, other); root.append(panel); panel.append(own);
  const resting = window.innerHeight;
  let height = resting - 40;
  vi.spyOn(root, "getBoundingClientRect").mockImplementation(() => DOMRect.fromRect({ y: 40, width: 390, height }));
  f.move({ height: resting });
  const afterLayout = vi.fn();
  const dispose = mountLibraryOverlayViewport(root, panel, { inputArea: panel, afterLayout });
  cleanups.push(dispose);
  const show = () => window.dispatchEvent(new CustomEvent("keyboardDidShow", { detail: { keyboardHeight: 300 } }));

  other.focus(); show(); f.flush();
  expect(edge(panel, "bottom")).toBe("0px");
  own.focus(); show(); f.flush();
  expect(edge(panel, "bottom")).toBe("300px");
  expect(afterLayout).toHaveBeenLastCalledWith({ top: 40, bottom: resting - 300 });

  height -= 300; f.move({ height: resting }); f.flush();
  expect(edge(panel, "bottom")).toBe("0px");
  expect(afterLayout).toHaveBeenLastCalledWith({ top: 40, bottom: resting - 300 });

  window.dispatchEvent(new Event("keyboardDidHide"));
  expect(f.frames.size).toBe(1);
  dispose();
  const updates = afterLayout.mock.calls.length;
  expect(f.frames.size).toBe(0);
  show(); f.flush();
  expect(afterLayout).toHaveBeenCalledTimes(updates);
  expect(edge(panel, "bottom")).toBe("");
});
