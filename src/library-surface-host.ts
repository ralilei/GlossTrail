import { setModalTitle } from "./modal-title";
import type { Menu, Modal, Scope } from "obsidian";
import { mountLibraryOverlayViewport } from "./library-overlay-viewport";
import { isComposingKey } from "./keyboard-composition";
import { createReaderSheetUi, type ReaderSheetUi } from "./reader-ui";

export interface LibrarySurfaceHandle {
  /** Owner-driven teardown; deliberately bypasses user-dismiss interception. */
  close(restoreFocus?: boolean): void;
  /** User-driven close request for panels. False means content intercepted dismissal. */
  dismiss?(restoreFocus?: boolean): boolean;
  setTitle?(title: string): void;
}
export interface LibraryPanelRequest {
  kind: "search" | "vault" | "stats" | "initialization";
  label: string;
  content: HTMLElement;
  isCurrent(): boolean;
  onOpen?(): void;
  onClose(restoreFocus: boolean): void;
  /** Return true to consume a user close request without closing the SDK surface. */
  interceptDismiss?(): boolean;
  /** Return true when the panel owns Escape (e.g. let the IME use its native default). */
  onEscape?(event: KeyboardEvent): boolean;
}
export interface LibraryMenuEntry {
  id: string;
  label: string;
  icon?: string;
  group?: string;
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  labelOnly?: boolean;
}
export interface LibraryMenuRequest {
  anchor: HTMLElement;
  /** Original click/context event, only for synchronous presentation during its dispatch. */
  triggerEvent?: MouseEvent;
  items: readonly LibraryMenuEntry[];
  isCurrent(): boolean;
  /** The presenter hid; this does not revoke its outstanding item callback. */
  onHide(): void;
  /** The owner or a known cancellation revoked the selection. */
  onClose(restoreFocus: boolean): void;
  /** The presenter is already closed when its one selection is transferred. */
  onSelect(id: string): void;
}
export interface LibrarySurfaceHost {
  openPanel(request: LibraryPanelRequest): LibrarySurfaceHandle | null;
  openMenu(request: LibraryMenuRequest): LibrarySurfaceHandle | null;
}
interface HostOptions {
  root: HTMLElement;
  mobile: boolean;
  iosApp?: boolean;
  isCurrent(): boolean;
  createModal(): Modal;
  createMenu(): Menu;
  createScope(parent: Scope): Scope;
  styleModal?(element: HTMLElement): void;
  beforePanel?(): void;
  /** Subscribe while a surface owns UI or can still receive a native selection. */
  watchRetirement?(retire: () => void): () => void;
}

/** Bridge an owning Library view to Obsidian. There is no leaf-local surface fallback. */
export function createLibrarySurfaceHost(options: HostOptions): LibrarySurfaceHost {
  let active: LibrarySurfaceHandle | null = null;
  const doc = options.root.ownerDocument;
  const current = () => options.root.isConnected && options.isCurrent();

  return {
    openPanel(request) {
      if (!current() || !request.isCurrent()) return null;
      active?.close(false);
      options.beforePanel?.();

      const modal = options.createModal();
      const nativeClose = modal.close.bind(modal);
      let closed = false;
      let ownsFocus = true;
      let lastRestoreRequested = true;
      let hostBypass = false;
      let didOpen = false;
      let unwatch: (() => void) | undefined, unbindViewport: (() => void) | undefined;

      const handle: LibrarySurfaceHandle = {
        close(restore = true) {
          forceClose(restore);
        },
        dismiss(restore = true) {
          if (closed) return false;
          if (!canUse()) {
            forceClose(false);
            return false;
          }
          if (typeof request.interceptDismiss === "function" && request.interceptDismiss()) return false;
          forceClose(restore);
          return true;
        },
        setTitle(title) {
          if (closed || active !== handle) return;
          setModalTitle(modal, title);
          modal.modalEl.setAttribute("aria-label", title);
        },
      };

      const canUse = () => !closed && active === handle && current() && request.isCurrent();
      const forceClose = (restore = true) => {
        if (closed) return;
        lastRestoreRequested = restore;
        hostBypass = true;
        try {
          nativeClose();
        } finally {
          hostBypass = false;
        }
      };
      const focusChanged = (event: Event) => {
        if (event.type === "blur") ownsFocus = false;
        else if (event.target && modal.modalEl.contains(event.target as Node)) ownsFocus = true;
        else if (event.target !== doc.body) ownsFocus = false;
      };
      const handleEscape = (event: KeyboardEvent) => {
        if (event.defaultPrevented || !canUse()) return;
        if (request.onEscape?.(event) || isComposingKey(event, false)) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        handle.dismiss?.(true);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") handleEscape(event);
      };
      const useStatsTitle = options.mobile && request.kind === "stats";
      const header = useStatsTitle ? request.content.querySelector<HTMLElement>(".obe-reading-stats-header") : null;
      const body = useStatsTitle ? request.content.querySelector<HTMLElement>(".obe-reading-stats-body") : null;
      const titleSheet: ReaderSheetUi | null = header && body ? createReaderSheetUi({
        root: modal.containerEl,
        element: modal.modalEl,
        header,
        body,
        isCurrent: canUse,
        canDrag: () => options.mobile,
        requestDismiss: () => handle.dismiss?.(true),
      }) : null;
      const hasStatsTitleSheet = useStatsTitle && titleSheet !== null;
      const hasIntercept = typeof request.interceptDismiss === "function";
      const onBackdropClick = (event: MouseEvent) => {
        if (!canUse() || event.defaultPrevented) return;
        const backdrop = modal.containerEl.querySelector(".modal-bg");
        if (event.target !== modal.containerEl && event.target !== backdrop) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        handle.dismiss?.(true);
      };
      if (hasStatsTitleSheet && hasIntercept) modal.containerEl.addEventListener("click", onBackdropClick, true);

      modal.shouldRestoreSelection = false;
      setModalTitle(modal, request.label);
      modal.containerEl.classList.add("obe-library-native-host");
      modal.containerEl.classList.toggle("obe-g2-library-sheet-host", options.mobile);
      modal.containerEl.dataset.libraryPanel = request.kind;
      modal.modalEl.classList.add("obe-library-native-modal");
      modal.modalEl.setAttribute("aria-label", request.label);
      request.content.classList.add("obe-home-library-surface");
      request.content.dataset.libraryContent = request.kind;
      request.content.dataset.mobile = String(options.mobile);
      options.styleModal?.(modal.modalEl);
      modal.contentEl.append(request.content);

      if (hasIntercept) modal.close = () => {
        if (hostBypass) { nativeClose(); return; }
        if (closed) return;
        if (!canUse()) { forceClose(false); return; }
        // A compact stats sheet only permits the gesture on its visible title.
        if (!hasStatsTitleSheet) handle.dismiss?.(true);
      };
      const scope = modal.scope ? options.createScope(modal.scope) : null;
      if (scope) modal.scope = scope;
      const escapeBinding = scope?.register(null, "Escape", event => {
        handleEscape(event);
        return event.defaultPrevented ? false : true;
      });

      const onOpen = () => {
        if (didOpen || !canUse() || !modal.containerEl.isConnected) return;
        if (modal.containerEl.ownerDocument !== doc) { handle.close(false); return; }
        didOpen = true;
        if (options.mobile) unbindViewport = mountLibraryOverlayViewport(modal.containerEl, modal.containerEl);
        request.onOpen?.();
      };
      modal.onOpen = onOpen;
      modal.onClose = () => {
        if (closed) return;
        const stillOwner = canUse();
        const focusAtClose = doc.activeElement;
        closed = true;
        if (active === handle) active = null;
        if (escapeBinding) scope?.unregister(escapeBinding);
        doc.removeEventListener("focusin", focusChanged);
        doc.defaultView?.removeEventListener("blur", focusChanged);
        modal.modalEl.removeEventListener("keydown", onKeyDown);
        if (hasStatsTitleSheet && typeof request.interceptDismiss === "function") {
          modal.containerEl.removeEventListener("click", onBackdropClick, true);
        }
        titleSheet?.dispose();
        unwatch?.();
        unbindViewport?.();
        request.content.remove();
        request.onClose(Boolean(stillOwner && lastRestoreRequested && ownsFocus && (!focusAtClose || focusAtClose === doc.body
          || modal.modalEl.contains(focusAtClose) || request.content.contains(focusAtClose))));
      };

      active = handle;
      doc.addEventListener("focusin", focusChanged);
      doc.defaultView?.addEventListener("blur", focusChanged);
      modal.modalEl.addEventListener("keydown", onKeyDown);
      unwatch = options.watchRetirement?.(() => handle.close(false));

      modal.open();
      onOpen();
      return closed ? null : handle;
    },
    openMenu(request) {
      const root = options.root;
      if (!current() || !request.isCurrent() || !request.anchor.isConnected) return null;

      active?.close(false);

      const menu = options.createMenu();
      const doc = options.root.ownerDocument;
      const win = doc.defaultView;
      let hidden = false;
      let released = false;
      let unsubscribe: (() => void) | undefined;
      let handle: LibrarySurfaceHandle;

      const canSelect = () =>
        !released &&
        active === handle &&
        current() &&
        root.ownerDocument === doc &&
        !(options.iosApp && doc.hidden) &&
        request.isCurrent();

      const release = () => {
        if (released) return;
        released = true;
        if (active === handle) active = null;
        doc.removeEventListener("keydown", onKeyDown, true);
        doc.removeEventListener("pointerdown", onPointerDown, true);
        if (options.iosApp) {
          doc.removeEventListener("visibilitychange", onVisibilityChange);
          win?.removeEventListener("pagehide", onPageHide);
        } else {
          win?.removeEventListener("blur", onBlur);
        }
        unsubscribe?.();
        unsubscribe = undefined;
      };

      const retire = () => handle.close(false);
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || isComposingKey(event, false)) return;
        if (!hidden && canSelect()) {
          event.preventDefault();
          event.stopPropagation();
        }
        handle.close(true);
      };
      const onPointerDown = () => {
        if (hidden) handle.close(false);
      };
      const onVisibilityChange = () => {
        if (doc.hidden) retire();
      };
      const onPageHide = () => retire();
      const onBlur = () => retire();

      handle = {
        close(restore = true) {
          if (released) return;
          const shouldRestore = restore && canSelect();
          release();
          if (!hidden) menu.close();
          request.onClose(shouldRestore);
        },
      };

      menu.onHide(() => {
        if (released || hidden) return;
        hidden = true;
        if (!canSelect()) {
          handle.close(false);
          return;
        }
        // Native hide does not identify a cancellation or settle the pending item receipt.
        request.onHide();
      });

      let previousGroup: string | undefined;
      for (const item of request.items) {
        const group = item.group;
        const groupChanged = group !== previousGroup && previousGroup !== undefined;
        if (item.separatorBefore || groupChanged) menu.addSeparator();
        if (group !== undefined && group !== previousGroup && group.length > 0) {
          menu.addItem((menuItem) => {
            menuItem.setTitle(group);
            menuItem.setIsLabel(true);
          });
        }
        previousGroup = group;

        if (item.labelOnly) {
          menu.addItem((menuItem) => {
            menuItem.setTitle(item.label);
            menuItem.setIsLabel(true);
          });
          continue;
        }

        menu.addItem((menuItem) => {
          menuItem.setTitle(item.label);
          if (item.icon) menuItem.setIcon(item.icon);
          if (item.checked !== undefined) menuItem.setChecked(item.checked);
          if (item.disabled) menuItem.setDisabled(true);
          if (item.danger) menuItem.setWarning(true);
          if (!item.disabled) {
            menuItem.onClick(() => {
              if (!canSelect()) {
                handle.close(false);
                return;
              }
              release();
              if (!hidden) menu.close();
              request.onSelect(item.id);
            });
          }
        });
      }

      active = handle;
      doc.addEventListener("keydown", onKeyDown, true);
      doc.addEventListener("pointerdown", onPointerDown, true);
      if (options.iosApp) {
        doc.addEventListener("visibilitychange", onVisibilityChange);
        win?.addEventListener("pagehide", onPageHide);
      } else {
        win?.addEventListener("blur", onBlur);
      }

      const unwatch = options.watchRetirement?.(retire);
      unsubscribe = unwatch;
      if (released) {
        unsubscribe?.();
        unsubscribe = undefined;
        return null;
      }

      if (options.mobile && request.triggerEvent) {
        request.triggerEvent.stopPropagation();
        menu.showAtMouseEvent(request.triggerEvent);
      } else {
        const rect = request.anchor.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom, left: true }, doc);
      }

      return released ? null : handle;
    },
  };
}
