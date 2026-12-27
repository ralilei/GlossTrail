import { createEl } from "../document-elements";
import { ItemView, Notice } from "obsidian";
import type { LibraryStateKind, LibraryViewHost as LibraryViewHostContract } from "../cleanroom-contracts/library-view";
import { resolveLibraryTheme } from "../reader-layout";
import { onUiLocaleChange, uiText } from "../i18n";

export const LIBRARY_VIEW_TYPE = "ob-ebook-library";
const DEFAULT_COVER_WIDTH = 176;
const MIN_COVER_WIDTH = 110;
const MAX_COVER_WIDTH = 300;
const DROP_BINDING_COUNTS = new WeakMap<object, number>();
const DROP_HOST_OWNERS = new WeakMap<HTMLElement, LibraryViewHost>();

export interface LibraryViewPlugin {
  settings?: Record<string, unknown>;
  app?: unknown;
  _dataDisposed?: boolean;
  _g2Closed?: boolean;
  _g2DropBound?: boolean;
  _g2Controller?: AbortController | null;
  [key: string]: unknown;
}

export interface LibraryViewPort {
  readonly viewType: typeof LIBRARY_VIEW_TYPE;
  createLibraryView<T extends object>(leaf: unknown, plugin: T): LibraryViewHost & LibraryViewHarness;
}

/** Optional public helpers keep host integration narrow while allowing the V3 UI owner to stay external. */
export interface LibraryViewHarness {
  setGridElement(grid: HTMLElement): void;
  setupDropZone(host: HTMLElement, onFiles: (files: File[]) => Promise<void> | void): void;
  bindEmptyStateHarness(grid: HTMLElement, count: HTMLElement, onPickFiles: () => void): void;
  attachLifecycleHooks(events: string[]): void;
  isClosed(): boolean;
}

type DropEntry = { isFile?: boolean; isDirectory?: boolean };
type DropItem = DataTransferItem & { webkitGetAsEntry?: () => DropEntry | null };

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

function dispose(value: unknown): void {
  if (typeof value === "function") {
    try { void (value as () => unknown)(); } catch { /* Continue releasing remaining library resources. */ }
    return;
  }
  if (!record(value)) return;
  for (const method of ["dispose", "disconnect", "unsubscribe", "close"] as const) {
    const candidate = value[method];
    if (typeof candidate === "function") {
      try {
        void (candidate as () => unknown).call(value);
      } catch {
        // Closing a sibling V3 surface must not prevent this view from releasing its own resources.
      }
      return;
    }
  }
}

function transferHasFiles(transfer: DataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  const types = transfer.types as unknown as { contains?: (value: string) => boolean } | ArrayLike<string>;
  if (!types) return false;
  if ("contains" in types && typeof types.contains === "function") return types.contains("Files");
  return Array.from(types as ArrayLike<string>).some((type) => type === "Files");
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Unknown error";
}

/** Obsidian ItemView shell for the V3 Library/Home surface. */
export class LibraryViewHost extends ItemView implements LibraryViewHostContract, LibraryViewHarness {
  readonly plugin: LibraryViewPlugin;
  private _gridEl: HTMLElement | null = null;
  private _dropHost: HTMLElement | null = null;
  private _dropListeners: Array<readonly [string, EventListener]> = [];
  private _dragDepth = 0;
  private _dropOverlay: HTMLElement | null = null;
  private _onFiles: ((files: File[]) => Promise<void> | void) | null = null;
  private _ownsDropZone = false;
  private _closed = false;
  _g2Closed = false;
  _g2Controller: AbortController | null = null;
  private _controller: AbortController | null = null;
  private _ownsPluginState = false;
  private _lifecycleHooks: string[] | null = null;
  private _emptyPicker: (() => void) | null = null;
  private _localeUnsubscribe: (() => void) | null = null;

  constructor(leaf: unknown, plugin: LibraryViewPlugin) {
    super(leaf as never);
    this.plugin = plugin;
  }

  getViewType(): string {
    return LIBRARY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return uiText("Library");
  }

  getIcon(): string {
    return "library";
  }

  async onOpen(): Promise<void> {
    if (this.plugin._dataDisposed === true) return;

    const currentOwner = this.plugin._g2LibraryViewOwner;
    this._ownsPluginState = currentOwner === undefined || currentOwner === null || currentOwner === this;
    if (this._ownsPluginState) this.plugin._g2LibraryViewOwner = this;
    this.disposePriorOpenState();
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this._closed = false;
    this._g2Closed = false;
    const controller = new AbortController();
    this._controller = controller;
    this._g2Controller = controller;
    this._localeUnsubscribe = this.subscribeLocale();
    this.applyLibraryTheme();

    const existingGrid = this.contentEl.querySelector<HTMLElement>(".obe-library-grid");
    if (existingGrid) this.setGridElement(existingGrid);
    this.setupDropZone(this.containerEl, async (files) => {
      const importFiles = this.plugin._g2ImportDroppedFiles;
      if (typeof importFiles === "function" && !controller.signal.aborted) {
        await (importFiles as (files: File[], signal?: AbortSignal) => unknown).call(this.plugin, files, controller.signal);
      }
    });
    this.renderState("loading");

    const openLibrary = this.plugin.openG2Library;
    if (typeof openLibrary !== "function") {
      if (record(this.ownedField("_g2HomeHost"))) this.renderState("ready");
      else this.renderState("error", uiText("Library initialization is unavailable"));
      return;
    }

    try {
      await (openLibrary as (view: LibraryViewHost, signal: AbortSignal) => unknown).call(this.plugin, this, controller.signal);
      if (this._closed || this._g2Closed || this._controller !== controller || controller.signal.aborted) return;
      const homeHost = this.ownedField("_g2HomeHost");
      if (record(homeHost) && typeof homeHost.renderState === "function") {
        (homeHost.renderState as (state: { kind: LibraryStateKind }) => void).call(homeHost, { kind: "ready" });
      }
    } catch (error) {
      if (!this._closed && !this._g2Closed && this._controller === controller && !controller.signal.aborted) {
        this.renderState("error", safeErrorMessage(error));
      }
    }
  }

  close(): void {
    // Obsidian owns the leaf-close lifecycle and will call onClose().
  }

  applyCoverSize(options?: { readonly coverWidthPx: number }): void {
    const configured = options?.coverWidthPx ?? this.plugin.settings?.libCoverSize;
    const width = typeof configured === "number" && Number.isFinite(configured)
      ? Math.min(MAX_COVER_WIDTH, Math.max(MIN_COVER_WIDTH, configured))
      : DEFAULT_COVER_WIDTH;
    const grid = this._gridEl ?? this.contentEl.querySelector<HTMLElement>(".obe-library-grid");
    if (grid) {
      this._gridEl = grid;
      grid.style.gridTemplateColumns = `repeat(auto-fill,minmax(${width}px,1fr))`;
    }
  }

  setGridElement(grid: HTMLElement): void {
    this._gridEl = grid;
    this.applyCoverSize();
  }

  applyLibraryTheme(): void {
    const theme = resolveLibraryTheme(this.plugin.settings ?? {});
    const variables: Readonly<Record<string, string>> = {
      "--obe-lib-bg": theme.bg,
      "--obe-lib-text": theme.text,
      "--obe-lib-card": theme.ui,
      "--obe-lib-border": theme.border,
      "--obe-lib-accent": theme.accent,
      "--obe-lib-muted": theme.muted,
    };
    for (const [name, value] of Object.entries(variables)) this.contentEl.style.setProperty(name, value);
  }

  setupDropZone(host: HTMLElement, onFiles: (files: File[]) => Promise<void> | void): void {
    if (this._dropHost === host && this._dropListeners.length > 0) {
      this._onFiles = onFiles;
      return;
    }
    const existingOwner = DROP_HOST_OWNERS.get(host);
    if (existingOwner && existingOwner !== this) return;
    this.unbindDropZone();
    this._dropHost = host;
    this._onFiles = onFiles;
    this._dragDepth = 0;

    const overlay = createEl(host.ownerDocument, "div");
    overlay.className = "obe-library-drop-overlay";
    overlay.setAttribute("aria-hidden", "true");
    overlay.textContent = uiText("Drop EPUB files to add them");
    host.appendChild(overlay);
    this._dropOverlay = overlay;

    const onDragEnter: EventListener = (event) => {
      const dragEvent = event as DragEvent;
      if (!transferHasFiles(dragEvent.dataTransfer)) return;
      dragEvent.preventDefault();
      this._dragDepth += 1;
      if (this._dragDepth === 1) {
        host.classList.add("obe-library-drag-active");
        overlay.removeAttribute("aria-hidden");
      }
    };
    const onDragLeave: EventListener = (event) => {
      const dragEvent = event as DragEvent;
      if (!transferHasFiles(dragEvent.dataTransfer)) return;
      dragEvent.preventDefault();
      this._dragDepth = Math.max(0, this._dragDepth - 1);
      if (this._dragDepth === 0) this.clearDragState(host, overlay);
    };
    const onDragOver: EventListener = (event) => {
      const dragEvent = event as DragEvent;
      if (!transferHasFiles(dragEvent.dataTransfer)) return;
      dragEvent.preventDefault();
      if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = "copy";
    };
    const onDrop: EventListener = (event) => {
      const dragEvent = event as DragEvent;
      if (!transferHasFiles(dragEvent.dataTransfer)) return;
      dragEvent.preventDefault();
      this._dragDepth = 0;
      this.clearDragState(host, overlay);
      void this.dispatchDrop(dragEvent.dataTransfer);
    };

    const listeners: Array<readonly [string, EventListener]> = [
      ["dragenter", onDragEnter], ["dragleave", onDragLeave], ["dragover", onDragOver], ["drop", onDrop],
    ];
    for (const [type, listener] of listeners) host.addEventListener(type, listener);
    this._dropListeners = listeners;
    this._ownsDropZone = true;
    DROP_HOST_OWNERS.set(host, this);
    const activeBindings = (DROP_BINDING_COUNTS.get(this.plugin) ?? 0) + 1;
    DROP_BINDING_COUNTS.set(this.plugin, activeBindings);
    this.plugin._g2DropBound = true;
  }

  bindEmptyStateHarness(grid: HTMLElement, count: HTMLElement, onPickFiles: () => void): void {
    this._gridEl = grid;
    this._emptyPicker = onPickFiles;
    this.renderEmptyState(grid, count, onPickFiles);
  }

  renderState(kind: LibraryStateKind, message?: string): void {
    if (this._closed) return;
    const generationSignal = this._controller?.signal;
    const workspaceFailure = this.plugin._v3WorkspaceValidationFailed === true || message?.toLowerCase().includes("workspace") === true;
    if (kind === "error" && this.plugin.settings?.v3DataEnabled !== true && workspaceFailure) {
      if (message === "workspace-uninitialized" || message?.includes("workspace-uninitialized")) {
        const mount = this.plugin._mountV3InitializationUi;
        if (typeof mount === "function") {
          (mount as (element: HTMLElement, signal?: AbortSignal) => unknown).call(this.plugin, this.contentEl, generationSignal);
          return;
        }
      }
      const recovery = this.plugin.appendV3WorkspaceRecoveryActions;
      this.contentEl.replaceChildren();
      const status = createEl(this.contentEl.ownerDocument, "div");
      status.className = "obe-library-workspace-error";
      status.setAttribute("role", "alert");
      status.textContent = uiText("Workspace unavailable: {0}", message || uiText("Unknown error"));
      this.contentEl.appendChild(status);
      if (typeof recovery === "function") {
        (recovery as (element: HTMLElement, signal?: AbortSignal) => unknown).call(this.plugin, this.contentEl, generationSignal);
      }
      return;
    }

    const homeHost = this.ownedField("_g2HomeHost");
    if ((kind === "ready" || kind === "loading" || kind === "error") && record(homeHost)) {
      const publish = typeof homeHost.renderState === "function" ? homeHost.renderState : homeHost.setState;
      if (typeof publish === "function") {
        (publish as (snapshot: { kind: LibraryStateKind; message?: string }) => unknown).call(homeHost, {
          kind,
          ...(message ? { message } : {}),
        });
      }
      this.clearLegacyGrid();
      return;
    }

    if (kind === "empty") {
      const grid = this._gridEl ?? this.contentEl.querySelector<HTMLElement>(".obe-library-grid") ?? this.contentEl;
      this.renderEmptyState(grid, this.contentEl.querySelector<HTMLElement>(".obe-library-count"), this._emptyPicker);
      return;
    }

    if (kind === "loading") {
      this.renderStatus(uiText("Loading library…"), "status");
    } else if (kind === "ready") {
      this.contentEl.replaceChildren();
    } else {
      this.renderStatus(message || uiText("Library unavailable"), "alert");
    }
  }

  async refreshLibrary(): Promise<void> {
    if (this.plugin._dataDisposed === true || this._closed) return;
    this.applyLibraryTheme();
    const controller = this._controller;
    try {
      const refresh = this.plugin.refreshG2Library;
      if (typeof refresh === "function") {
        await (refresh as (signal?: AbortSignal) => unknown).call(this.plugin, controller?.signal);
        return;
      }
      const openLibrary = this.plugin.openG2Library;
      if (typeof openLibrary === "function") {
        await (openLibrary as (view: LibraryViewHost, signal: AbortSignal) => unknown).call(
          this.plugin,
          this,
          controller?.signal ?? new AbortController().signal,
        );
      }
    } finally {
      if (!this._closed && this._controller === controller) this.applyLibraryTheme();
    }
  }

  async onClose(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._g2Closed = true;

    this.setOwnedField("_g2Batch", null);
    this.setOwnedField("_g2Inspection", null);
    this.disposeField("_g2FilesystemWatchers");
    this.closeOwnedDialog("_closeV3BackupRestoreDialogForOwner");
    this.closeOwnedDialog("_closeV3LocalReadingStats");

    this.disposeField("_g2HomeHost");
    this.disposeField("_g2InitializationUi");
    this.lifecycle("insets");
    this.disposeField("_g2MobileBottomInsets");
    this.disposeField("_g2MobileInsets");
    this.lifecycle("home-ui");
    this.disposeField("_g2HomeUi");

    const controller = this._controller;
    controller?.abort();
    this._controller = null;
    this._g2Controller = null;
    this.disposeField("_g2CoverLoaders");
    this.disposeField("_g2ResizeObservers");
    this.disposeField("_g2Timers");
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this.disposeField("_g2LocaleSubscriptions");
    this.disposeField("_g2StateCopyNotices");
    this.unbindDropZone();

    if (this.plugin._g2LibraryViewOwner === this) this.plugin._g2LibraryViewOwner = null;
    this._ownsPluginState = false;
    this._gridEl = null;
    this._dropOverlay = null;
    this._emptyPicker = null;
    this._lifecycleHooks = null;
    this.contentEl.replaceChildren();
  }

  attachLifecycleHooks(events: string[]): void {
    this._lifecycleHooks = events;
  }

  isClosed(): boolean {
    return this._closed;
  }

  refreshLocale(): void {
    this.refreshDisplayLabels();
    if (this._gridEl?.querySelector(".obe-library-empty-state")) this.renderEmptyState(this._gridEl, null, this._emptyPicker);
  }

  private ownedField(field: string): unknown {
    const local = this as unknown as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(local, field)) return local[field];
    return this.plugin._g2LibraryViewOwner === this ? this.plugin[field] : undefined;
  }

  private setOwnedField(field: string, value: unknown): void {
    const local = this as unknown as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(local, field)) local[field] = value;
    else if (this.plugin._g2LibraryViewOwner === this) this.plugin[field] = value;
  }

  private disposePriorOpenState(): void {
    this.disposeField("_g2CoverCache");
    this.disposeField("_g2CoverObservers");
    this._controller?.abort();
    this._controller = null;
    this._g2Controller = null;
    this.unbindDropZone();
  }

  private disposeField(field: string): void {
    const local = this as unknown as Record<string, unknown>;
    const viewOwnsField = Object.prototype.hasOwnProperty.call(local, field);
    const pluginOwnsField = !viewOwnsField && this.plugin._g2LibraryViewOwner === this;
    const value = viewOwnsField ? local[field] : pluginOwnsField ? this.plugin[field] : undefined;
    if (Array.isArray(value) || value instanceof Set) {
      for (const item of value) {
        if (typeof item === "number") {
          window.clearTimeout(item);
          window.clearInterval(item);
        } else dispose(item);
      }
      if (Array.isArray(value)) value.length = 0;
      else value.clear();
    } else if (typeof value === "number") {
      window.clearTimeout(value);
      window.clearInterval(value);
    } else {
      dispose(value);
    }
    if (field.startsWith("_g2")) {
      if (viewOwnsField) local[field] = null;
      else if (pluginOwnsField) this.plugin[field] = null;
    }
  }

  private closeOwnedDialog(methodName: string): void {
    const method = this.plugin[methodName];
    if (typeof method === "function") {
      try {
        (method as (owner: LibraryViewHost) => unknown).call(this.plugin, this);
      } catch {
        // One auxiliary dialog cannot block the rest of the library teardown.
      }
    }
  }

  private lifecycle(name: string): void {
    this._lifecycleHooks?.push(name);
  }

  private clearDragState(host: HTMLElement, overlay: HTMLElement): void {
    host.classList.remove("obe-library-drag-active");
    overlay.setAttribute("aria-hidden", "true");
  }

  private async dispatchDrop(transfer: DataTransfer | null): Promise<void> {
    if (!transfer) return;
    const files = Array.from(transfer.files ?? []);
    const items = Array.from(transfer.items ?? []) as DropItem[];
    const accepted: File[] = [];
    let skippedDirectories = 0;
    for (let index = 0; index < files.length; index += 1) {
      const entry = items[index]?.webkitGetAsEntry?.();
      if (entry && (entry.isDirectory === true || entry.isFile === false)) {
        skippedDirectories += 1;
      } else {
        accepted.push(files[index]);
      }
    }
    if (skippedDirectories > 0) {
      new Notice(uiText("Skipped {0} folder(s); folders cannot be imported", skippedDirectories));
    }
    if (accepted.length === 0 || !this._onFiles) return;
    try {
      await this._onFiles(accepted);
    } catch (error) {
      new Notice(uiText("Could not import books: {0}", safeErrorMessage(error)));
    }
  }

  private unbindDropZone(): void {
    const host = this._dropHost;
    if (host && this._ownsDropZone) {
      for (const [type, listener] of this._dropListeners) host.removeEventListener(type, listener);
      host.classList.remove("obe-library-drag-active");
      this._dropOverlay?.remove();
      if (DROP_HOST_OWNERS.get(host) === this) DROP_HOST_OWNERS.delete(host);
      const activeBindings = Math.max(0, (DROP_BINDING_COUNTS.get(this.plugin) ?? 1) - 1);
      if (activeBindings > 0) {
        DROP_BINDING_COUNTS.set(this.plugin, activeBindings);
        this.plugin._g2DropBound = true;
      } else {
        DROP_BINDING_COUNTS.delete(this.plugin);
        this.plugin._g2DropBound = false;
      }
    }
    this._dropHost = null;
    this._dropListeners = [];
    this._dropOverlay = null;
    this._onFiles = null;
    this._ownsDropZone = false;
    this._dragDepth = 0;
  }

  private clearLegacyGrid(): void {
    const grid = this._gridEl;
    if (grid && grid !== this.contentEl && grid.isConnected) grid.replaceChildren();
  }

  private renderStatus(message: string, role: "status" | "alert"): void {
    this.contentEl.replaceChildren();
    const status = createEl(this.contentEl.ownerDocument, "div");
    status.className = role === "status" ? "obe-library-status" : "obe-library-error";
    status.setAttribute("role", role);
    status.textContent = message;
    this.contentEl.appendChild(status);
  }

  private renderEmptyState(grid: HTMLElement, count: HTMLElement | null, onPickFiles: (() => void) | null): void {
    grid.replaceChildren();
    if (count) count.textContent = uiText("Books: 0");

    const state = createEl(grid.ownerDocument, "section");
    state.className = "obe-library-empty-state";
    const artwork = createEl(grid.ownerDocument, "div");
    artwork.className = "obe-library-empty-art";
    artwork.setAttribute("aria-hidden", "true");
    const title = createEl(grid.ownerDocument, "h2");
    title.textContent = uiText("No books");
    const bookCount = createEl(grid.ownerDocument, "p");
    bookCount.className = "obe-library-count";
    bookCount.textContent = uiText("Books: 0");
    const picker = createEl(grid.ownerDocument, "div");
    picker.className = "obe-library-add-book";
    picker.setAttribute("role", "button");
    picker.setAttribute("tabindex", "0");
    picker.setAttribute("aria-label", uiText("Add a book"));
    picker.textContent = uiText("Add a book");
    const activate = () => (onPickFiles ?? this._emptyPicker)?.();
    picker.addEventListener("click", activate);
    picker.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
    state.append(artwork, title, bookCount, picker);
    grid.appendChild(state);
  }

  private subscribeLocale(): (() => void) | null {
    // A lightweight subscription updates only host-owned labels; Home UI owns its content translations.
    return onUiLocaleChange(() => this.refreshLocale());
  }

  private refreshDisplayLabels(): void {
    if (!this._dropOverlay?.isConnected) return;
    this._dropOverlay.textContent = uiText("Drop EPUB files to add them");
  }
}

export function createLibraryViewPort(): LibraryViewPort {
  return Object.freeze({
    viewType: LIBRARY_VIEW_TYPE,
    createLibraryView: <T extends { settings?: Record<string, unknown> }>(leaf: unknown, plugin: T) =>
      new LibraryViewHost(leaf, plugin as LibraryViewPlugin),
  });
}
