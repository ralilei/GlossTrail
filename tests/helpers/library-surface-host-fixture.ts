import type { App, Menu, MenuItem, Modal, Scope } from "obsidian";
import { createLibrarySurfaceHost, type LibraryMenuEntry, type LibraryPanelRequest, type LibraryMenuRequest,
  type LibrarySurfaceHost } from "../../src/library-surface-host";

interface MenuItemModel {
  title: string | DocumentFragment;
  icon?: string;
  checked?: boolean | null;
  disabled?: boolean;
  warning?: boolean;
  label?: boolean;
  onClick?: (event: MouseEvent | KeyboardEvent) => unknown;
}

class SyntheticScope {
  readonly parent: Scope | null;
  private readonly handlers = new Set<object>();
  constructor(parent: Scope | null = null) { this.parent = parent; }
  register(_modifiers: unknown, _key: string | null, _handler: unknown): object {
    const binding = {}; this.handlers.add(binding); return binding;
  }
  unregister(binding: object): void { this.handlers.delete(binding); }
}

class SyntheticMenuItem {
  constructor(private readonly model: MenuItemModel) {}
  setTitle(title: string | DocumentFragment) { this.model.title = title; return this; }
  setIcon(icon: string | null) { this.model.icon = icon || undefined; return this; }
  setChecked(checked: boolean | null) { this.model.checked = checked; return this; }
  setDisabled(disabled: boolean) { this.model.disabled = disabled; return this; }
  setWarning(warning: boolean) { this.model.warning = warning; return this; }
  setIsLabel(label: boolean) { this.model.label = label; return this; }
  onClick(callback: (event: MouseEvent | KeyboardEvent) => unknown) { this.model.onClick = callback; return this; }
}

class SyntheticMenu {
  readonly items: Array<MenuItemModel | null> = [];
  readonly element: HTMLElement;
  private hideCallbacks: Array<() => unknown> = [];
  private shown = false;
  private closed = false;
  private descriptorCursor = 0;
  constructor(private readonly document: Document, private readonly mount: HTMLElement, private readonly ids: readonly LibraryMenuEntry[], private readonly surface: string) {
    this.element = document.createElement("div"); this.element.className = "menu";
    this.element.setAttribute("role", "menu"); this.element.dataset.surface = surface;
  }
  addItem(configure: (item: MenuItem) => unknown) {
    const model: MenuItemModel = { title: "" };
    configure(new SyntheticMenuItem(model) as unknown as MenuItem);
    this.items.push(model); return this;
  }
  addSeparator() { this.items.push(null); return this; }
  onHide(callback: () => unknown) { this.hideCallbacks.push(callback); }
  showAtMouseEvent(event: MouseEvent) {
    return this.showAtPosition({ x: event.clientX, y: event.clientY }, this.document);
  }
  showAtPosition(position: { x: number; y: number }, target?: Document) {
    if (this.shown || this.closed) return this;
    const document = target || this.document;
    this.element.style.position = "fixed"; this.element.style.left = `${position.x}px`; this.element.style.top = `${position.y}px`;
    this.element.style.zIndex = "1000";
    for (let index = 0; index < this.items.length; index += 1) {
      const model = this.items[index];
      if (!model) {
        const separator = document.createElement("div"); separator.className = "menu-separator";
        separator.setAttribute("role", "separator"); this.element.append(separator); continue;
      }
      const label = typeof model.title === "string" ? model.title : model.title.textContent || "";
      const isGroupLabel = Boolean(model.label && this.ids[this.descriptorCursor]?.group === label);
      const descriptor = isGroupLabel ? undefined : this.ids[this.descriptorCursor++];
      if (model.label) {
        const heading = document.createElement("div"); heading.className = "menu-item is-label"; heading.textContent = label;
        heading.setAttribute("role", "presentation"); this.element.append(heading); continue;
      }
      const item = document.createElement("button"); item.type = "button"; item.className = "menu-item obe-home-library-menu-item";
      item.textContent = label; item.dataset.menuId = descriptor?.id || "";
      item.dataset.focus = descriptor?.id === "vault-import" ? "import-from-vault" : descriptor?.id || "";
      item.disabled = Boolean(model.disabled);
      if (model.checked !== undefined && model.checked !== null) {
        item.setAttribute("role", "menuitemcheckbox"); item.setAttribute("aria-checked", String(model.checked));
      } else item.setAttribute("role", "menuitem");
      if (model.warning) item.classList.add("is-warning");
      if (model.icon) item.dataset.icon = model.icon;
      item.addEventListener("click", event => { if (!item.disabled) model.onClick?.(event); });
      this.element.append(item);
    }
    this.shown = true; this.mount.append(this.element);
    this.element.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.close(); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const controls = Array.from(this.element.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      if (!controls.length) return;
      event.preventDefault();
      const at = controls.indexOf(this.document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1
        : (at + (event.key === "ArrowUp" ? -1 : 1) + controls.length) % controls.length;
      controls[next].focus({ preventScroll: true });
    });
    this.element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    return this;
  }
  hide() {
    if (this.closed) return this;
    this.closed = true; this.element.remove();
    for (const callback of this.hideCallbacks.splice(0)) callback();
    return this;
  }
  close() { this.hide(); }
}

class SyntheticModal {
  readonly app = {} as App;
  readonly scope = new SyntheticScope() as unknown as Scope;
  readonly containerEl: HTMLElement;
  readonly modalEl: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly contentEl: HTMLElement;
  shouldRestoreSelection = true;
  onOpen: () => unknown = () => {};
  onClose: () => unknown = () => {};
  private openState = false;
  constructor(document: Document, private readonly mount: HTMLElement) {
    this.containerEl = document.createElement("div"); this.containerEl.className = "modal-container";
    this.modalEl = document.createElement("div"); this.modalEl.className = "modal";
    const header = document.createElement("div"); header.className = "modal-header";
    this.titleEl = document.createElement("div"); this.titleEl.className = "modal-title";
    const close = document.createElement("button"); close.type = "button"; close.className = "modal-close-button";
    close.setAttribute("aria-label", "Close"); close.addEventListener("click", () => this.close());
    header.append(this.titleEl, close);
    this.contentEl = document.createElement("div"); this.contentEl.className = "modal-content";
    this.modalEl.append(header, this.contentEl); this.containerEl.append(this.modalEl);
    this.containerEl.addEventListener("click", event => { if (event.target === this.containerEl) this.close(); });
  }
  setTitle(title: string) { this.titleEl.textContent = title; return this; }
  open() {
    if (this.openState) return;
    this.openState = true; this.mount.append(this.containerEl); this.onOpen();
  }
  close() {
    if (!this.openState) return;
    this.openState = false; this.onClose(); this.containerEl.remove();
  }
}

export interface LibrarySurfaceHostFixture {
  readonly surfaceHost: LibrarySurfaceHost & { menuRequests: Array<readonly LibraryMenuEntry[]>; panelRequests: LibraryPanelRequest[] };
  readonly mount: HTMLElement;
  readonly menuRequests: Array<readonly LibraryMenuEntry[]>;
  readonly menuSelections: string[];
  readonly menuAnchors: HTMLElement[];
  readonly panelRequests: LibraryPanelRequest[];
  readonly modalContainers: () => HTMLElement[];
  readonly menuElements: () => HTMLElement[];
  readonly scope: {
    querySelector<T extends Element = Element>(selector: string): T | null;
    querySelectorAll<T extends Element = Element>(selector: string): T[];
  };
  dispose(): void;
}

/**
 * Runs the production LibrarySurfaceHost adapter against synthetic Obsidian SDK
 * Modal/Menu/Scope objects. Surfaces mount in a sibling host root, never through
 * the product's former leaf-overlay fallback.
 */
export function createLibrarySurfaceHostFixture(root: HTMLElement, mobile = false): LibrarySurfaceHostFixture {
  const document = root.ownerDocument;
  const mount = document.createElement("div"); mount.className = "library-surface-host-test-root";
  mount.dataset.testSurfaceHost = "true"; document.body.append(mount);
  const handles: Array<{ close(restoreFocus?: boolean): void }> = [];
  const menuRequests: Array<readonly LibraryMenuEntry[]> = [], menuSelections: string[] = [], menuAnchors: HTMLElement[] = [], panelRequests: LibraryPanelRequest[] = [];
  let nextPanel: LibraryPanelRequest | null = null;
  let nextMenuItems: readonly LibraryMenuEntry[] = [], nextMenuSurface = "page";
  const adapter = createLibrarySurfaceHost({ root, mobile, isCurrent: () => root.isConnected,
    createModal: () => {
      if (!nextPanel) throw new Error("Synthetic SDK Modal created without a panel request");
      nextPanel = null;
      return new SyntheticModal(document, mount) as unknown as Modal;
    },
    createMenu: () => {
      const ids = nextMenuItems; nextMenuItems = [];
      return new SyntheticMenu(document, mount, ids, nextMenuSurface) as unknown as Menu;
    },
    createScope: parent => new SyntheticScope(parent) as unknown as Scope,
  });
  const surfaceHost = {
    openPanel(request: LibraryPanelRequest) {
      panelRequests.push(request); nextPanel = request;
      const handle = adapter.openPanel(request); if (handle) handles.push(handle); return handle;
    },
    openMenu(request: LibraryMenuRequest) {
      menuRequests.push(request.items); menuAnchors.push(request.anchor); nextMenuItems = request.items;
      const action = request.anchor.dataset.action;
      nextMenuSurface = action === "display-menu" ? "display" : action === "filter-menu" ? "filter" : action === "page-menu" ? "page" : "book";
      const handle = adapter.openMenu({ ...request, onSelect(id) { menuSelections.push(id); request.onSelect(id); } });
      if (handle) handles.push(handle); return handle;
    },
    menuRequests, panelRequests,
  };
  const scope = {
    querySelector<T extends Element = Element>(selector: string): T | null {
      return root.querySelector<T>(selector) || mount.querySelector<T>(selector);
    },
    querySelectorAll<T extends Element = Element>(selector: string): T[] {
      return [...Array.from(root.querySelectorAll<T>(selector)), ...Array.from(mount.querySelectorAll<T>(selector))];
    },
  };
  return {
    surfaceHost: surfaceHost as LibrarySurfaceHost & { menuRequests: Array<readonly LibraryMenuEntry[]>; panelRequests: LibraryPanelRequest[] },
    mount, menuRequests, menuSelections, menuAnchors, panelRequests,
    modalContainers: () => Array.from(mount.querySelectorAll<HTMLElement>(".modal-container.obe-library-native-host")),
    menuElements: () => Array.from(mount.querySelectorAll<HTMLElement>(".menu[role=menu]")),
    scope,
    dispose() { for (const handle of handles.splice(0).reverse()) handle.close(false); mount.remove(); },
  };
}
