import { afterEach, expect, it, vi } from "vitest";
import { createHomeLibraryUi, type HomeLibraryUiOptions } from "../src/home-library-ui";
import type { HomeLibraryBook } from "../src/home-library-model";
import type { LibraryMenuRequest, LibraryPanelRequest, LibrarySurfaceHost } from "../src/library-surface-host";
import type { NotImportedScanResult } from "../src/not-imported-scan";

// Keep the focused contract fixture separate from legacy content test fixtures.
// A sibling portal is essential: a leaf-descendant fake cannot catch delegated
// event handlers, focus lookups or cleanup that still assume the old layout.
function portalFixture() {
  type Surface = { type: "panel"; request: LibraryPanelRequest; portal: HTMLElement } | { type: "menu"; request: LibraryMenuRequest };
  let surface: Surface | null = null;
  const finish = (lease: Surface, restore: boolean, notify = true) => {
    if (surface !== lease) return;
    surface = null;
    if (lease.type === "panel") { lease.request.content.remove(); lease.portal.remove(); }
    if (notify) lease.request.onClose(restore && lease.request.isCurrent());
  };
  const host: LibrarySurfaceHost = {
    openPanel(request) {
      if (!request.isCurrent()) return null;
      if (surface) finish(surface, false);
      const portal = document.createElement("div"); portal.dataset.libraryPanel = request.kind;
      portal.className = "modal-container";
      portal.append(request.content); document.body.append(portal);
      const lease = surface = { type: "panel", request, portal };
      portal.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.defaultPrevented || !request.isCurrent()) return;
        if (request.onEscape?.(event)) return;
        event.preventDefault(); finish(lease, true);
      });
      request.onOpen?.();
      return { close: (restore = true) => finish(lease, restore) };
    },
    openMenu(request) {
      if (!request.isCurrent()) return null;
      if (surface) finish(surface, false);
      const lease = surface = { type: "menu", request };
      return { close: (restore = true) => finish(lease, restore) };
    },
  };
  return {
    host,
    get surface() { return surface; },
    choose(id: string) {
      expect(surface?.type).toBe("menu");
      if (surface?.type !== "menu") throw new Error("No active SDK menu request");
      const lease = surface;
      expect(lease.request.items.find(item => item.id === id)?.disabled).toBe(false);
      finish(lease, false, false); lease.request.onSelect(id);
    },
    dismiss(restore = true) { if (surface) finish(surface, restore); },
  };
}

function ready<T>(value: T) { return { status: "ready" as const, value }; }
const book: HomeLibraryBook = { bookId:"b", title:"Alpha book", authors:["Fixture author"], libraryMembership:ready("active"),
  reading:ready({hasHistory:true,hasResume:true,progress:0.5}), intent:ready({wanted:false,completed:false}),
  source:ready("available"), notes:ready({highlights:1,withNotes:1}) };
const candidate = (key: string) => ({ kind:"file" as const, key, title:key, paths:[`${key}.epub`], byteSize:42, sha256:"a".repeat(64) });
const complete = (...keys: string[]): NotImportedScanResult => ({ status:"complete", rows:keys.map(candidate), issues:[] });
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.useRealTimers(); document.body.replaceChildren(); });
function fixture(options: Partial<HomeLibraryUiOptions> = {}) {
  const root = document.createElement("main"); document.body.append(root);
  const portal = portalFixture(), openBook = vi.fn();
  const snapshot = { workspaceKey:"workspace-a", status:"ready" as const, books:[book] };
  const ui = createHomeLibraryUi({ root, surfaceHost:portal.host, snapshot, isCurrent:() => true, uiText:key => key,
    onOpenBook:openBook, onImport:vi.fn(), ...options });
  cleanups.push(() => ui.dispose());
  ui.showLibrary();
  return { ui, portal, snapshot, openBook, find: (focus: string) => document.querySelector<HTMLElement>(`[data-focus="${focus}"]`)! };
}
const settle = async () => { for (let at = 0; at < 12; at++) await Promise.resolve(); };
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(completion => { resolve = completion; });
  return { promise, resolve };
}
const escape = (node: HTMLElement) => node.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true}));

it("uses the injected portal for search, protects the IME from host Escape, and delegates content actions", async () => {
  vi.useFakeTimers({ toFake:["setTimeout", "clearTimeout"] });
  const f = fixture();
  f.find("library-search").click();
  const input = f.find("search") as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  expect(input.closest('[data-library-panel="search"]')).not.toBeNull();
  expect(f.ui.element.contains(input)).toBe(false);
  input.dispatchEvent(new CompositionEvent("compositionstart", {bubbles:true}));
  input.value = "alpha";
  input.dispatchEvent(new InputEvent("input", {bubbles:true, isComposing:true}));
  expect(escape(input)).toBe(true);
  expect(f.portal.surface?.type).toBe("panel");
  expect(f.openBook).not.toHaveBeenCalled();
  input.dispatchEvent(new CompositionEvent("compositionend", {bubbles:true}));
  await vi.advanceTimersByTimeAsync(250);
  const match = f.find("search-result:b");
  expect(match.closest('[data-library-panel="search"]')).not.toBeNull();
  match.click(); await settle();
  expect(f.openBook).toHaveBeenCalledExactlyOnceWith("b", expect.objectContaining({route:"library"}));
  expect(f.portal.surface).toBeNull();
  expect(match.isConnected).toBe(false);
});

it("replaces a search panel with the filter SDK Menu and restores only the current semantic trigger", () => {
  const f = fixture();
  f.find("library-search").click();
  const oldInput = f.find("search");
  f.find("filters").click();
  expect(oldInput.isConnected).toBe(false);
  expect(document.querySelectorAll("[data-library-panel]")).toHaveLength(0);
  expect(f.portal.surface?.type).toBe("menu");
  expect(document.querySelector('[data-library-panel="filter"], .obe-home-library-filter-header, [data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]')).toBeNull();
  f.portal.choose("status:reading");
  expect(f.portal.surface).toBeNull();
  expect(f.ui.captureSession().status).toBe("reading");
  f.ui.update({ ...f.snapshot, books:[{...book}] }); // The semantic trigger gets a new DOM occurrence.
  const trigger = f.find("filters");
  trigger.click();
  expect(f.portal.surface?.type).toBe("menu");
  f.portal.dismiss(true);
  expect(document.activeElement).toBe(trigger);
  expect(f.portal.surface).toBeNull();
  expect(f.ui.captureSession().status).toBe("reading");

  trigger.click();
  const outside = document.createElement("button"); document.body.append(outside); outside.focus();
  f.portal.dismiss(false); // Active-leaf transition or SDK owner retirement.
  expect(document.activeElement).toBe(outside);
  expect(document.querySelector("[data-library-panel]")).toBeNull();
});

it("closes the filter SDK Menu after single-select, multi-select and reset choices", () => {
  const f = fixture();
  const openFilter = () => {
    f.find("filters").click();
    const surface = f.portal.surface;
    expect(surface?.type).toBe("menu");
    if (surface?.type !== "menu") throw new Error("Filter must use the SDK Menu surface");
    expect(document.querySelector('[data-library-panel="filter"], .obe-home-library-filter-header, [data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]')).toBeNull();
    return surface.request;
  };
  const choose = (id: string) => {
    f.portal.choose(id);
    expect(f.portal.surface).toBeNull(); // The SDK presenter has collapsed before the selection is applied.
    expect(document.querySelector('[data-library-panel="filter"], .obe-home-library-filter-header, [data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]')).toBeNull();
  };

  let items = openFilter().items;
  expect(items.find(item => item.id === "status:all")?.checked).toBe(true);
  expect(items.find(item => item.id === "clear-all-filters")).toBeUndefined();
  choose("status:reading");
  expect(f.ui.captureSession().status).toBe("reading");

  items = openFilter().items;
  expect(items.find(item => item.id === "status:reading")?.checked).toBe(true);
  choose("status:wanted");
  expect(f.ui.captureSession().status).toBe("wanted");

  items = openFilter().items;
  expect(items.find(item => item.id === "additional:withNotes")?.checked).toBe(false);
  expect(items.find(item => item.id === "clear-all-filters")?.disabled).toBe(false);
  choose("additional:withNotes");
  expect(f.ui.captureSession()).toMatchObject({ status:"wanted", withNotes:true });

  items = openFilter().items;
  expect(items.find(item => item.id === "additional:withNotes")?.checked).toBe(true);
  expect(items.find(item => item.id === "additional:missingSource")?.checked).toBe(false);
  choose("additional:missingSource");
  expect(f.ui.captureSession()).toMatchObject({ status:"wanted", withNotes:true, missingSource:true });

  items = openFilter().items;
  expect(items.find(item => item.id === "clear-all-filters")?.disabled).toBe(false);
  choose("clear-all-filters");
  expect(f.ui.captureSession()).toMatchObject({ status:"all", withNotes:false, missingSource:false });
});

it("aborts a dismissed Vault scan and does not let its late result mutate a replacement visit", async () => {
  const prior = pending<NotImportedScanResult>(), importFile = vi.fn(async () => true);
  let signal: AbortSignal | undefined;
  const scan = vi.fn<(signal: AbortSignal) => Promise<NotImportedScanResult>>()
    .mockImplementationOnce(value => { signal = value; return prior.promise; })
    .mockResolvedValue(complete("replacement"));
  const f = fixture({mobile:true, scanNotImported:scan, onImportNotImported:importFile});
  f.find("library-actions").click(); f.portal.choose("vault-import");
  expect(f.find("vault-close").closest('[data-library-panel="vault"]')).not.toBeNull();
  expect(document.activeElement).toBe(f.find("vault-close"));
  f.portal.dismiss();
  expect(signal?.aborted).toBe(true);
  expect(document.activeElement).toBe(f.find("library-actions"));
  f.ui.openVaultImport(); await settle();
  prior.resolve(complete("obsolete")); await settle();
  const modal = document.querySelector('[data-library-panel="vault"]')!;
  expect(modal.textContent).toContain("replacement");
  expect(modal.textContent).not.toContain("obsolete");
  expect(importFile).not.toHaveBeenCalled();
  f.ui.update({ ...f.snapshot, workspaceKey:"workspace-b" });
  expect(f.portal.surface).toBeNull();
});

it("cancels stale Vault preflight before dispatch and ignores a late receipt after native dismissal", async () => {
  const preflight = pending<NotImportedScanResult>(), receipt = pending<boolean>();
  const scan = vi.fn<(signal: AbortSignal, fresh?: boolean) => Promise<NotImportedScanResult>>()
    .mockResolvedValueOnce(complete("candidate"))
    .mockImplementationOnce(() => preflight.promise)
    .mockResolvedValue(complete("candidate"));
  const dispatch = vi.fn((_row: unknown, _signal: AbortSignal, _path?: string) => receipt.promise);
  const f = fixture({ scanNotImported:scan, onImportNotImported:dispatch });
  const submit = () => {
    document.querySelector<HTMLElement>('[data-library-panel="vault"] [data-action="vault-select"]')!.click();
    f.find("vault-import-selected").click();
  };
  f.ui.openVaultImport(); await settle(); submit(); await settle();
  f.portal.dismiss(); preflight.resolve(complete("candidate")); await settle();
  expect(dispatch).not.toHaveBeenCalled();

  f.ui.openVaultImport(); await settle(); submit(); await settle();
  expect(dispatch).toHaveBeenCalledTimes(1);
  const [, signal] = dispatch.mock.calls[0];
  f.portal.dismiss(); expect(signal.aborted).toBe(true);
  f.ui.openVaultImport(); await settle(); receipt.resolve(true); await settle();
  const replacement = document.querySelector<HTMLInputElement>('[data-library-panel="vault"] [data-action="vault-select"]')!;
  expect(replacement.checked).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("keeps a semantic menu receipt after the SDK menu closes, without allowing a stale menu item to run twice", async () => {
  const completed = pending<unknown>(), run = vi.fn(() => completed.promise);
  const f = fixture({ getBookActions:() => [{id:"remove-book", label:"Remove", run}] });
  f.find("menu:b").click();
  const owner = f.portal.surface;
  expect(owner?.type).toBe("menu");
  if (owner?.type !== "menu") throw new Error("No active SDK menu request");
  f.portal.choose("remove-book");
  expect(f.portal.surface).toBeNull();
  expect(run).toHaveBeenCalledOnce();
  owner.request.onSelect("remove-book"); // Late sibling callback during a command must be ignored.
  expect(run).toHaveBeenCalledOnce();
  f.find("filters").click();
  expect(f.portal.surface?.type).toBe("menu");
  expect(document.querySelector('[data-library-panel="filter"], .obe-home-library-filter-header, [data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]')).toBeNull();
  completed.resolve({ kind:"home-library-undo", bookId:"b", bookTitle:book.title, run:vi.fn() }); await settle();
  expect(f.ui.element.querySelector('.obe-home-library-undo-host:not([hidden])')).not.toBeNull();
  expect(f.portal.surface?.type).toBe("menu");
  owner.request.onSelect("remove-book");
  expect(run).toHaveBeenCalledOnce();
});
