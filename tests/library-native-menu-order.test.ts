import type { Menu, MenuItem, Modal } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { createHomeLibraryUi } from "../src/home-library-ui";
import type { HomeLibraryBook } from "../src/home-library-model";
import { createLibrarySurfaceHost } from "../src/library-surface-host";

// A real native menu has no item DOM in the view. Its hide notification and
// host-owned choice callback can arrive independently and in either order.
class NativeMenuFixture {
  readonly positionCalls: Array<{ position: { x: number; y: number; left?: boolean }; doc: Document }> = [];
  readonly eventCalls: Array<{ event: MouseEvent; phase: number }> = [];
  readonly items: Array<{ title: string; label: boolean; action: boolean }> = [];
  private hidden = false;
  private onHidden?: () => void;
  private readonly selections = new Map<string, () => void>();
  addItem(configure: (item: MenuItem) => void) {
    const entry = { title: "", label: false, action: false };
    const item = {
      setTitle(value: string) { entry.title = value; return this; },
      setIsLabel(value: boolean) { entry.label = value; return this; },
      setIcon() { return this; }, setChecked() { return this; }, setDisabled() { return this; },
      setWarning() { return this; }, onClick: (select: () => void) => {
        this.selections.set(entry.title, select); entry.action = true; return item;
      },
    };
    configure(item as unknown as MenuItem); this.items.push(entry); return this;
  }
  addSeparator() { return this; }
  showAtPosition(position: { x: number; y: number; left?: boolean }, doc: Document) {
    this.positionCalls.push({ position, doc }); return this;
  }
  showAtMouseEvent(event: MouseEvent) {
    this.eventCalls.push({ event, phase: event.eventPhase }); return this;
  }
  onHide(notify: () => void) { this.onHidden = notify; }
  close() { this.hide(); }
  hide() { if (!this.hidden) { this.hidden = true; this.onHidden?.(); } }
  choose(title: string) {
    const select = this.selections.get(title);
    if (!select) throw new Error(`No menu command: ${title}`);
    select(); // The native callback need not carry a renderer DOM gesture.
  }
}

const ready = <T,>(value: T) => ({ status: "ready" as const, value });
const book: HomeLibraryBook = { bookId: "b", title: "Book", authors: [], libraryMembership: ready("active"),
  reading: ready({ hasHistory: false, hasResume: false, progress: 0 }), intent: ready({ wanted: false, completed: false }),
  source: ready("available"), notes: ready({ highlights: 0, withNotes: 0 }) };
const snapshot = { status: "ready" as const, workspaceKey: "a", books: [book] };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); document.body.replaceChildren(); });

function fixture(mobile = false, iosApp = false, phone = false) {
  const root = document.createElement("main"), outside = document.createElement("button");
  document.body.append(root, outside);
  const menus: NativeMenuFixture[] = [], watchers = new Set<() => void>();
  const surfaceHost = createLibrarySurfaceHost({ root, mobile, iosApp, isCurrent: () => true,
    createMenu: () => {
      const menu = new NativeMenuFixture(); menus.push(menu); return menu as unknown as Menu;
    },
    createModal: () => { throw new Error("Unexpected modal"); }, createScope: () => { throw new Error("Unexpected scope"); },
    watchRetirement: retire => { watchers.add(retire); return () => { watchers.delete(retire); }; },
  });
  const importBooks = vi.fn(), setPreference = vi.fn(), original = vi.fn(), replacement = vi.fn();
  let action = original;
  const ui = createHomeLibraryUi({ root, surfaceHost, snapshot, mobile, phone, isCurrent: () => true, uiText: key => key,
    onOpenBook: vi.fn(), onImport: importBooks, onPreferencesChange: setPreference,
    getBookActions: () => [{ id: "wanted", label: "Wanted", run: action }],
  });
  cleanups.push(() => ui.dispose());
  const trigger = (key = "library-actions") => root.querySelector<HTMLButtonElement>(`[data-focus="${key}"]`)!;
  const open = (key?: string) => { const button = trigger(key); button.focus(); button.click(); return menus.at(-1)!; };
  return { ui, open, trigger, outside, importBooks, setPreference, original, replacement, menus, watchers,
    updateAction: () => { action = replacement; ui.update({ ...snapshot, books: [{ ...book, title: "Renamed" }] }); },
    retireLeaf: () => { for (const retire of [...watchers]) retire(); },
  };
}

const rendererTurn = () => new Promise<void>(resolve => setTimeout(resolve, 0));

it.each([
  ["home plus", "home", "library-actions", "Import books", "importBooks"],
  ["library plus", "library", "library-actions", "Import books", "importBooks"],
  ["book actions", "library", "menu:b", "Wanted", "original"],
  ["sort", "library", "display-management", "Title", "setPreference"],
] as const)("presents mobile %s during the original click and transfers one selection", async (_label, route, trigger, command, receipt) => {
  const f = fixture(true);
  if (route === "library") f.ui.showLibrary();
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 42, clientY: 66, detail: 1 });
  f.trigger(trigger).dispatchEvent(event);
  const menu = f.menus.at(-1)!;
  expect(f.menus).toHaveLength(1);
  expect(menu.eventCalls).toHaveLength(1);
  expect(menu.eventCalls[0].event).toBe(event);
  expect(menu.eventCalls[0].phase).toBe(Event.BUBBLING_PHASE);
  expect(menu.positionCalls).toHaveLength(0);
  expect(f.trigger(trigger).getAttribute("aria-expanded")).toBe("true");
  expect(f[receipt]).not.toHaveBeenCalled();
  menu.hide(); await rendererTurn();
  expect(f.trigger(trigger).getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(f.trigger(trigger));
  menu.choose(command); menu.choose(command);
  await rendererTurn();
  expect(f[receipt]).toHaveBeenCalledOnce();
  if (receipt === "setPreference") expect(f.ui.captureSession().sort).toBe("title");
  expect(f.trigger(trigger).getAttribute("aria-expanded")).toBe("false");
  expect(f.watchers.size).toBe(0);
});

it.each([
  ["desktop", false, false, false],
  ["iPad", true, true, false],
  ["iPhone", true, true, true],
  ["Android phone", true, false, true],
] as const)("keeps native Book menus and shows a heading only on phones (%s)", (_device, mobile, ios, phone) => {
  const f = fixture(mobile, ios, phone); f.ui.showLibrary();
  expect(f.open().items.some(item => item.label)).toBe(false); // The global plus menu is not book-scoped.
  const bookMenu = f.open("menu:b");
  const action = { title: "Wanted", label: false, action: true };
  expect(bookMenu.items).toEqual(phone ? [{ title: "Book", label: true, action: false }, action] : [action]);
  expect(bookMenu.eventCalls).toHaveLength(mobile ? 1 : 0);
  expect(bookMenu.positionCalls).toHaveLength(mobile ? 0 : 1);
  f.ui.closeSurfaces(); f.updateAction();
  expect(f.open("menu:b").items).toEqual(phone ? [{ title: "Renamed", label: true, action: false }, action] : [action]);
});

it("presents the iOS filter from the original tap and ignores a superseded selection", async () => {
  const f = fixture(true, true); f.ui.showLibrary();
  const tap = new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 34, clientY: 51 });
  f.trigger("filters").dispatchEvent(tap);
  const first = f.menus.at(-1)!;
  expect(first.eventCalls).toEqual([{ event: tap, phase: Event.BUBBLING_PHASE }]);
  window.dispatchEvent(new Event("blur"));
  expect(f.trigger("filters").getAttribute("aria-expanded")).toBe("true");
  first.hide(); await rendererTurn();
  const next = f.open("filters"); first.choose("With notes");
  expect(f.ui.captureSession().withNotes).toBe(false);
  next.hide(); await rendererTurn(); next.choose("With notes"); next.choose("With notes");
  expect(f.ui.captureSession().withNotes).toBe(true);
  expect(document.activeElement).toBe(f.trigger("filters"));
  expect(f.watchers.size).toBe(0);
});

it("cancels an event-presented mobile menu without transferring a command", async () => {
  const f = fixture(true), menu = f.open();
  expect(menu.eventCalls).toHaveLength(1);
  menu.hide();
  f.outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); f.outside.focus();
  await rendererTurn();
  menu.choose("Import books");
  expect(f.importBooks).not.toHaveBeenCalled();
  expect(f.trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(f.outside);
  expect(f.watchers.size).toBe(0);
});

it("uses the original mobile row context event and retains position presentation for the keyboard shortcut", () => {
  const f = fixture(true, true, true); f.ui.showLibrary();
  const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 42, clientY: 66 });
  const bookRow = f.trigger("menu:b").closest("article")!;
  bookRow.dispatchEvent(context);
  const touchMenu = f.menus.at(-1)!;
  expect(context.defaultPrevented).toBe(true);
  expect(touchMenu.eventCalls[0]?.event).toBe(context);
  expect(touchMenu.positionCalls).toHaveLength(0);
  expect(touchMenu.items[0]).toEqual({ title: "Book", label: true, action: false });
  f.ui.closeSurfaces();
  f.trigger("menu:b").dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
  const keyboardMenu = f.menus.at(-1)!;
  expect(keyboardMenu).not.toBe(touchMenu);
  expect(keyboardMenu.eventCalls).toHaveLength(0);
  expect(keyboardMenu.positionCalls[0]?.doc).toBe(document);
  keyboardMenu.choose("Wanted");
  expect(f.original).toHaveBeenCalledOnce();
});

it.each(['background', 'pagehide', 'leaf', 'dispose'] as const)('revokes the iOS menu on %s even after a harmless focus handoff', async reason => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  try {
    const f = fixture(true, true), menu = f.open();
    window.dispatchEvent(new Event('blur')); document.dispatchEvent(new Event('visibilitychange'));
    expect(f.trigger().getAttribute('aria-expanded')).toBe('true');
    if (reason === 'background') { hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange')); }
    else if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    else if (reason === 'leaf') f.retireLeaf(); else f.ui.dispose();
    hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange'));
    menu.choose('Import books'); await rendererTurn();
    expect(f.importBooks).not.toHaveBeenCalled(); expect(f.watchers.size).toBe(0);
  } finally { hidden.mockRestore(); }
});

it("keeps desktop position presentation and its owning document", () => {
  const f = fixture();
  vi.spyOn(f.trigger(), "getBoundingClientRect").mockReturnValue({ left: 10, bottom: 35 } as DOMRect);
  const menu = f.open();
  expect(menu.eventCalls).toHaveLength(0);
  expect(menu.positionCalls).toEqual([{ position: { x: 10, y: 35, left: true }, doc: document }]);
});

it.each(["home", "library"])("dispatches a later SDK receipt exactly once after hiding the %s plus menu", async (route) => {
  const f = fixture();
  if (route === "library") f.ui.showLibrary();
  const menu = f.open();
  expect(f.trigger().getAttribute("aria-expanded")).toBe("true");
  menu.hide();
  await rendererTurn();
  expect(f.trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(f.trigger());
  expect(f.importBooks).not.toHaveBeenCalled();
  menu.choose("Import books"); menu.choose("Import books");
  expect(f.importBooks).toHaveBeenCalledOnce();
  expect(f.watchers.size).toBe(0);
});

it.each(["click-first", "hide-first"])("still dispatches the same-turn %s ordering once", (ordering) => {
  const f = fixture(), menu = f.open();
  if (ordering === "hide-first") menu.hide();
  menu.choose("Import books"); menu.hide(); menu.choose("Import books");
  expect(f.importBooks).toHaveBeenCalledOnce();
  expect(f.trigger().getAttribute("aria-expanded")).toBe("false");
});

it("uses the displayed command snapshot across a rerender without reopening the menu or stealing external focus", async () => {
  const f = fixture(); f.ui.showLibrary();
  const oldTrigger = f.trigger("menu:b"), menu = f.open("menu:b");
  menu.hide(); f.outside.focus(); await rendererTurn();
  expect(document.activeElement).toBe(f.outside);
  f.updateAction();
  expect(f.trigger("menu:b")).not.toBe(oldTrigger);
  expect(f.trigger("menu:b").getAttribute("aria-expanded")).toBe("false");
  expect(f.menus).toHaveLength(1);
  menu.choose("Wanted");
  expect(f.original).toHaveBeenCalledOnce();
  expect(f.replacement).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(f.outside);
});

it("applies a display choice after a separate hide task and returns focus to the semantic trigger", async () => {
  const f = fixture(); f.ui.showLibrary();
  const trigger = f.trigger("display-management"), menu = f.open("display-management");
  trigger.blur(); menu.hide(); await rendererTurn();
  expect(document.activeElement).toBe(trigger);
  menu.choose("Grid view");
  expect(f.ui.captureSession().mode).toBe("grid");
  await Promise.resolve(); // Preference persistence is scheduled after the view updates.
  expect(f.setPreference).toHaveBeenCalledExactlyOnceWith({ mode: "grid", sort: "recent" });
  expect(document.activeElement).toBe(f.trigger("display-management"));
});

it("recognizes renderer Escape as an explicit cancellation even before the presenter hides", () => {
  const f = fixture(), menu = f.open();
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  f.trigger().dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(f.trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(f.trigger());
  expect(f.watchers.size).toBe(0);
  menu.choose("Import books");
  expect(f.importBooks).not.toHaveBeenCalled();
});

it.each(["close", "Escape", "outside pointer", "leaf", "window", "workspace", "replacement", "dispose"])(
  "revokes the hidden menu receipt on %s", async (reason) => {
    const f = fixture(), menu = f.open();
    menu.hide(); await rendererTurn();
    expect(f.importBooks).not.toHaveBeenCalled();
    switch (reason) {
      case "close": f.ui.closeSurfaces(); break;
      case "Escape": f.trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); break;
      case "outside pointer": f.outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); f.outside.focus(); break;
      case "leaf": f.retireLeaf(); break;
      case "window": window.dispatchEvent(new Event("blur")); break;
      case "workspace": f.ui.update({ ...snapshot, workspaceKey: "b" }); break;
      case "replacement": f.open(); break;
      case "dispose": f.ui.dispose(); break;
    }
    expect(f.watchers.size).toBe(reason === "replacement" ? 1 : 0);
    menu.choose("Import books");
    expect(f.importBooks).not.toHaveBeenCalled();
    if (reason === "outside pointer") expect(document.activeElement).toBe(f.outside);
    if (reason === "replacement") { f.menus.at(-1)!.choose("Import books"); expect(f.importBooks).toHaveBeenCalledOnce(); }
  });

it("never presents a menu retired during subscription and releases the late unsubscribe", () => {
  const root = document.createElement("main"), anchor = document.createElement("button");
  document.body.append(root); root.append(anchor);
  const menu = new NativeMenuFixture(), stop = vi.fn(), selected = vi.fn(), hidden = vi.fn(), closed = vi.fn();
  const surface = createLibrarySurfaceHost({ root, mobile: false, isCurrent: () => true,
    createMenu: () => menu as unknown as Menu,
    createModal: () => { throw new Error("Unexpected modal"); }, createScope: () => { throw new Error("Unexpected scope"); },
    watchRetirement: retire => { retire(); return stop; },
  });
  const handle = surface.openMenu({ anchor, items: [{ id: "open", label: "Open" }], isCurrent: () => true,
    onSelect: selected, onHide: hidden, onClose: closed });
  expect(handle).toBeNull();
  expect(menu.positionCalls).toHaveLength(0);
  expect(menu.eventCalls).toHaveLength(0);
  expect(stop).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledExactlyOnceWith(false);
  menu.choose("Open");
  expect(selected).not.toHaveBeenCalled(); expect(hidden).not.toHaveBeenCalled();
});

it("retires controls if the SDK opens their panel in a different owning document", () => {
  const root = document.createElement("main"), controls = document.createElement("section");
  document.body.append(root);
  const foreign = document.implementation.createHTMLDocument();
  const containerEl = document.createElement("div"), modalEl = document.createElement("div"), contentEl = document.createElement("div");
  containerEl.append(modalEl); modalEl.append(contentEl);
  const presenter = { containerEl, modalEl, contentEl, shouldRestoreSelection: true, setTitle: vi.fn(),
    onOpen: () => {}, onClose: () => {}, open() { foreign.body.append(this.containerEl); this.onOpen(); },
    close: vi.fn(function (this: { onClose(): void; containerEl: HTMLElement }) { this.onClose(); this.containerEl.remove(); }),
  };
  const stop = vi.fn(), opened = vi.fn(), closed = vi.fn();
  const surface = createLibrarySurfaceHost({ root, mobile: false, isCurrent: () => true,
    createMenu: () => { throw new Error("Unexpected menu"); }, createScope: () => { throw new Error("Unexpected scope"); },
    createModal: () => presenter as unknown as Modal, watchRetirement: () => stop,
  });
  const handle = surface.openPanel({ kind: "search", label: "Search", content: controls,
    isCurrent: () => true, onOpen: opened, onClose: closed });
  expect(handle).toBeNull();
  expect(presenter.close).toHaveBeenCalledOnce(); expect(presenter.shouldRestoreSelection).toBe(false);
  expect(controls.isConnected).toBe(false); expect(foreign.body.children).toHaveLength(0);
  expect(stop).toHaveBeenCalledOnce(); expect(opened).not.toHaveBeenCalled();
  expect(closed).toHaveBeenCalledExactlyOnceWith(false);
});
