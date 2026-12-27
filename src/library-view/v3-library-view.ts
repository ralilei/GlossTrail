import { createEl } from "../document-elements";
import { bindBookDrop } from "../reader-interaction";
import { ItemView, Notice, type WorkspaceLeaf } from "obsidian";
import { uiText } from "../i18n";
import { renderSvgIcon } from "../reader-actions";
import { v3LibraryMethods } from "../v3-library-orchestration.js";
import { appendV3WorkspaceRecoveryActions, initializationUiAvailable } from "../v3-plugin-orchestration.js";
import { applyCoverWidth } from "./cover-layout";
import { LIBRARY_VIEW_TYPE } from "./index";

interface V3LibraryPluginHost {
  settings: Record<string, unknown>;
  app?: {
    plugins?: { plugins?: Record<string, unknown> };
  };
  _dataDisposed?: boolean;
  _v3RuntimeState?: { enabled?: boolean; reason?: string } | null;
  _v3WorkspaceFailure?: { error?: { message?: string; code?: string } } | null;
  _closeV3BackupRestoreDialogForOwner?: (owner: unknown) => void;
  _closeV3LocalReadingStats?: (root: HTMLElement) => void;
  _openV3BackupRestoreDialog?: (options: Record<string, unknown>) => unknown;
  _mountV3InitializationUi?: (host: HTMLElement, isCurrent: () => boolean, options: Record<string, unknown>) => { dispose: () => void; element: HTMLElement };
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const el = createEl(doc, tag);
  if (className) el.className = className;
  if (parent) parent.append(el);
  return el;
}

/** ItemView shell powering V3 Library/Home, wired to v3LibraryMethods. */
export class V3LibraryView extends ItemView {
  plugin: V3LibraryPluginHost;
  modalEl?: HTMLElement;
  _grid: HTMLElement | null = null;
  _g2Closed = false;
  _g2Controller: AbortController | null = null;
  private _g2DropCleanup: (() => void) | null = null;
  _g2DropLabel: HTMLElement | null = null;
  _g2LibraryUi: {
    grid: HTMLElement;
    count: HTMLElement | null;
    dropLabel?: HTMLElement | null;
  } | null = null;
  _g2LibraryState: { kind: string; message?: string } | null = null;
  _g2WorkspaceFailureOpening: object | null = null;
  _g2FileImportBatch: unknown = null;
  _g2JsonReplacementInspection: unknown = null;
  _g2UnwatchCandidates?: (() => void) | null = null;
  _g2HomeHost: { dispose: () => void } | null = null;
  _g2InitializationUi: { dispose: () => void; element: HTMLElement } | null = null;
  _g2MobileInsets: { dispose: () => void } | null = null;
  _g2HomeUi: {
    element: HTMLElement;
    dispose: () => void;
    setFirstReadContent: (el: HTMLElement | null) => void;
  } | null = null;
  _g2HomeSnapshot: Record<string, unknown> | null = null;
  _g2ReturnSession: unknown = null;
  _g2ReturningBook: unknown = null;
  _g2ReturnFocus: unknown = null;
  _g2AutoFocusTimer: ReturnType<typeof setTimeout> | null = null;
  _localeUnsubscribe: (() => void) | null = null;
  _g2LocaleUnsubscribe: (() => void) | null = null;
  _g2StateCopyQuery: unknown = null;
  _g2StateCopies: unknown = null;
  _g2StateCopyQueryError: unknown = null;
  _g2StateCopyNoticeEl: HTMLElement | null = null;
  _g2FileInput: HTMLInputElement | null = null;
  _g2FileInputCleanup: (() => void) | null = null;
  _g2Service: unknown = null;
  _g2Books: unknown[] = [];
  _coverResizeObs: ResizeObserver | null = null;

  declare openG2Library?: () => Promise<void>;
  declare _disposeG2LibraryCovers?: () => void;
  declare _cancelG2CoverSizing?: () => void;
  declare _importG2LibraryFiles?: (files: File[]) => Promise<unknown>;
  declare _publishG2HomeLibrarySnapshot?: (snapshot: Record<string, unknown>) => void;
  declare _setG2LibraryStatus?: (message: string) => void;
  declare _pickG2LibraryFiles?: () => void;

  constructor(leaf: WorkspaceLeaf, plugin: V3LibraryPluginHost) {
    super(leaf);
    this.plugin = plugin;
  }

  override getViewType(): string {
    return LIBRARY_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return uiText("Library");
  }

  override getIcon(): string {
    return "library";
  }

  override async onOpen(): Promise<void> {
    if (this.plugin._dataDisposed) return;
    this._disposeG2LibraryCovers?.();
    this._g2Controller?.abort();
    this._g2Controller = new AbortController();
    this._g2Closed = false;
    await this.openG2Library?.();
  }

  _applyG2LibraryCoverSize(): void {
    applyCoverWidth(this._grid, this.plugin.settings.libCoverSize);
  }

  _setupG2LibraryDropZone(): void {
    if (this._g2DropCleanup) {
      if (this._g2LibraryUi) this._g2LibraryUi.dropLabel = this._g2DropLabel;
      return;
    }
    const host = this.modalEl ?? this.containerEl;
    const doc = host.ownerDocument;
    const overlay = makeEl(doc, "div", "obe-lib-drop", host);
    const inner = makeEl(doc, "div", "obe-lib-drop-inner", overlay);
    renderSvgIcon(inner, "plus");
    const dropLabel = createEl(doc, "span");
    dropLabel.textContent = uiText("Drop book files here to add them.");
    inner.append(dropLabel);
    this._g2DropLabel = dropLabel;
    if (this._g2LibraryUi) this._g2LibraryUi.dropLabel = dropLabel;

    const dispose = bindBookDrop(host, (files, skipped) => {
      if (skipped) new Notice(uiText(skipped === 1
        ? "Ignored {0} folder; only book files can be added."
        : "Ignored {0} folders; only book files can be added.", skipped));
      void this._importG2LibraryFiles?.(files);
    });
    this._g2DropCleanup = () => {
      dispose();
      overlay.remove();
    };
  }

  _showG2LibraryState(kind: string, message?: string): void {
    const ui = this._g2LibraryUi;
    if (!ui) return;
    const plugin = this.plugin;
    const unavailable = kind === "error" && initializationUiAvailable(plugin) && !plugin._v3RuntimeState?.enabled;
    let resolvedMessage = message;
    if (unavailable && plugin._v3RuntimeState?.reason === "workspace-uninitialized") {
      resolvedMessage = uiText("No reading workspace was found. It may be new, missing, moved, or not yet synced. Inspect before creating an empty library.");
    } else if (unavailable && plugin._v3WorkspaceFailure?.error) {
      const error = plugin._v3WorkspaceFailure.error;
      resolvedMessage = uiText("Workspace unavailable: {0}", error.message || error.code || "error");
    }

    this._g2LibraryState = { kind, message: resolvedMessage };
    const firstRead = unavailable && plugin._v3RuntimeState?.reason === "workspace-uninitialized";
    if (this._g2HomeUi) this._g2HomeUi.element.hidden = unavailable && !firstRead;
    if (firstRead && this._g2InitializationUi?.element.isConnected) return;

    this._g2InitializationUi?.dispose();
    this._g2InitializationUi = null;
    this._g2HomeUi?.setFirstReadContent(null);
    if (unavailable) ui.grid.hidden = false;

    if (this._g2HomeUi && !unavailable) {
      this._publishG2HomeLibrarySnapshot?.({
        ...(this._g2HomeSnapshot ?? {}),
        status: kind === "error" ? "error" : kind === "loading" ? "loading" : "ready",
        message: resolvedMessage || undefined,
      });
      ui.grid.replaceChildren();
      ui.grid.hidden = !unavailable;
      this._setG2LibraryStatus?.("");
      return;
    }

    const doc = ui.grid.ownerDocument;
    ui.grid.replaceChildren();
    if (kind === "empty") {
      const empty = makeEl(doc, "div", "obe-lib-empty", ui.grid);
      const art = makeEl(doc, "div", "obe-lib-empty-icon", empty);
      art.textContent = "\u{1F5C2}";
      const heading = makeEl(doc, "div", "obe-lib-empty-text", empty);
      heading.textContent = uiText("No books");
      const add = makeEl(doc, "div", "obe-lib-empty-add", empty);
      add.setAttribute("role", "button");
      add.tabIndex = 0;
      renderSvgIcon(add, "plus");
      const addLabel = makeEl(doc, "span", "obe-lib-empty-add-label", add);
      addLabel.textContent = uiText("Add a book");
      const pick = (): void => { this._pickG2LibraryFiles?.(); };
      add.addEventListener("click", pick);
      add.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          pick();
        }
      });
      if (ui.count) ui.count.textContent = uiText("Books: {0}", 0);
      this._setG2LibraryStatus?.("");
      return;
    }

    const state = makeEl(doc, "div", "obe-lib-noresult", ui.grid);
    state.setAttribute("role", "status");
    state.textContent = resolvedMessage || "";
    if (ui.count) ui.count.textContent = "";
    this._setG2LibraryStatus?.(this._g2HomeUi || unavailable ? "" : kind === "error" ? resolvedMessage || "" : "");

    if (unavailable) {
      const controller = this._g2Controller;
      const opening = {};
      this._g2WorkspaceFailureOpening = opening;
      const isCurrent = (): boolean => {
        const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
        return this.plugin === plugin && this._g2Controller === controller && !controller?.signal.aborted
          && this._g2WorkspaceFailureOpening === opening && !this._g2Closed && !plugin._dataDisposed
          && initializationUiAvailable(plugin) && (!owner || owner === plugin);
      };
      const openBackupRestore = (returnFocus?: HTMLElement | null, onReturn?: () => void): unknown => {
        if (!isCurrent()) return null;
        return plugin._openV3BackupRestoreDialog?.({
          kind: "plugin-page",
          owner: this,
          ownerKind: "library",
          returnFocus,
          initialWorkflow: "restore",
          ...(typeof onReturn === "function"
            ? { onReturn: () => { if (isCurrent() && plugin._v3RuntimeState?.enabled !== true) onReturn(); } }
            : {}),
        });
      };

      if (firstRead && this._g2HomeUi) {
        state.replaceChildren();
        state.removeAttribute("role");
        state.className = "obe-home-first-read";
        this._g2HomeUi.setFirstReadContent(state);
        ui.grid.hidden = true;
        this._g2InitializationUi = plugin._mountV3InitializationUi?.(state, isCurrent, { openBackupRestore, libraryView: this }) ?? null;
        return;
      }

      state.replaceChildren();
      state.removeAttribute("role");
      appendV3WorkspaceRecoveryActions(plugin, state, isCurrent, openBackupRestore);
    }
  }

  close(): void {
    // Tab views remain open until Obsidian explicitly closes the leaf.
  }

  override async onClose(): Promise<void> {
    this._g2Closed = true;
    this._g2FileInputCleanup?.();
    this._g2FileInputCleanup = null;
    this._g2FileInput = null;
    this._g2DropCleanup?.();
    this._g2DropCleanup = null;
    this._g2DropLabel = null;
    this._g2FileImportBatch = null;
    this._g2JsonReplacementInspection = null;
    this._g2UnwatchCandidates?.();
    this.plugin._closeV3BackupRestoreDialogForOwner?.(this);
    this.plugin._closeV3LocalReadingStats?.(this.contentEl);
    this._g2HomeHost?.dispose();
    this._g2HomeHost = null;
    this._g2InitializationUi?.dispose();
    this._g2InitializationUi = null;
    this._g2MobileInsets?.dispose();
    this._g2MobileInsets = null;
    this._g2HomeUi?.dispose();
    this._g2HomeUi = null;
    this._g2HomeSnapshot = null;
    this._g2ReturnSession = null;
    this._g2ReturningBook = null;
    this._g2ReturnFocus = null;
    this._disposeG2LibraryCovers?.();
    this._cancelG2CoverSizing?.();
    if (this._g2AutoFocusTimer) window.clearTimeout(this._g2AutoFocusTimer);
    this._g2AutoFocusTimer = null;
    this._g2Controller?.abort();
    this._g2Controller = null;
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this._g2LocaleUnsubscribe?.();
    this._g2LocaleUnsubscribe = null;
    this._g2StateCopyQuery = null;
    this._g2StateCopies = null;
    this._g2StateCopyQueryError = null;
    this._g2StateCopyNoticeEl?.remove();
    this._g2StateCopyNoticeEl = null;
    this._g2LibraryUi = null;
    this._g2Service = null;
    this._g2Books = [];
    if (this._coverResizeObs) {
      try { this._coverResizeObs.disconnect(); } catch { /* observer already released */ }
    }
    this._coverResizeObs = null;
    this._grid = null;
    this.contentEl.replaceChildren();
  }
}

Object.defineProperties(V3LibraryView.prototype, Object.getOwnPropertyDescriptors(v3LibraryMethods));
