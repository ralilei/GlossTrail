import { createEl } from "./document-elements";
import { isComposingKey } from "./keyboard-composition";
import { appendSummary } from "./reader-actions/summary";
import { setModalTitle } from "./modal-title";
import { LIBRARY_VIEW_TYPE } from "./library-view";
import { committedHighlightStatus, mobileSelectionCurrent, reflowDestination } from "./reader-continuation";
import { beginClipboardWrite } from "./clipboard-write";
import { ConfirmModal, GoToPageModal, hlColors, pendingSelectionMatches, renderSvgIcon, resolveHighlightCss } from "./reader-actions";
import { buildTocPanelFor, captureV3Translation, clearFoundIn, copyToClipboard, followFootnote, hideFootnoteReturn, markFoundIn, positionHighlightPopup, showFootnoteReturn } from "./reader-actions/v3-bridge";
import { EPUB_TEXT_NORMALIZATION, epubImagePointFromLocator, epubImagePointHints, isStableId } from "./data/contracts";
import { clearPaintedSelection, isMobileHost, resolveReaderTheme, veil } from "./reader-layout";
import { Menu, Modal, Notice, Platform, Scope, TFile, setIcon } from "obsidian";
import { ObsidianVaultAdapter } from "./data/obsidian-vault-adapter";
import { READER_LOADING_SLOW_MESSAGE, createReaderLoadingUi } from "./reader-loading";
import { READER_STYLE_KEYS } from "./reader-settings";
import { V3NoteEditor } from "./reader-host/v3-hosts";
import { V3ReaderSession, bindRepeatedScrollPoint } from "./data/reader-session";
import { activeTocItemIndex, normalizeSpineHref } from "./epub-toc";
import { beginV3OpeningEvidence, recordV3Diagnostic, recordV3OpeningException, v3WorkspacePaths } from "./v3-plugin-orchestration.js";
import { captureEpubTextLocatorAt, indexProjectedEpubText, buildSectionTextMap, epubTextFragments, locateEpubTextLocator, rangeForEpubTextLocation, rawTextLength } from "./anchor";
import { captureV3Selection } from "./data/g2-content-renderer";
import { createBookNoteBacklinkV3, createQuoteBacklinkV3, parseBookNoteBacklinkParamsV3 } from "./data/book-note-backlink-v3";
import { createEpubImageViewer } from "./epub-image-viewer";
import { createEpubNotePreviewUi } from "./epub-presentation-note-ui";
import { createMobileReaderSystemBarsOwner } from "./mobile-reader-system-bars";
import { createReaderContentsUi, createReaderSheetUi, createReaderUi, visibleReaderTextPoint } from "./reader-ui";
import { createReaderSettingsUi } from "./reader-settings-ui";
import { createWorkspacePaths } from "./data/v3-paths";
import { epubImagePointVisible, resolvedEpubImageRect, visibleEpubImagePoint, waitForEpubImagePosition } from "./reader-image-position";
import { findEpubImageViewerTarget, findEpubNotePreviewTarget } from "./epub-presentation";
import { g2Context, offerG2LibraryNoteSummary } from "./v3-library-orchestration.js";
import { getIntlLocale, onUiLocaleChange, uiText } from "./i18n";
import { hitPagedPlate, observeVisibleEpubPlates } from "./reader-plate-paint";
import { isProjectionCoverageV1, readerDataCommandForIntent, readingStateCopyProtectionDetail, sameProjectionCoverage, validateReaderBookProjection } from "./data/reader-data-contracts";
import { DEFAULT_QUOTE_BACKLINK, layoutDefaultV3Quote } from "./v3-default-quote";
import { measureEpubTargetSpreads } from "./reader-viewport";
import { projectionBookHash } from "./data/projection-coverage-v1";
import { validateReaderSelection } from "./selection-highlight";

export const V3_VIEW_TYPE = "ob-ebook-reader";
export function applyReaderOverlayTheme(modalEl, palette) {
  if (!modalEl || !palette) return;
  const vars = {
    "--obe-bg": palette.bg,
    "--obe-text": palette.text,
    "--obe-ui": palette.ui,
    "--obe-border": palette.border,
    "--obe-accent": palette.accent,
    "--obe-muted": palette.muted,
  };
  Object.entries(vars).forEach(([name, value]) => modalEl.style.setProperty(name, value));
  modalEl.style.setProperty("--modal-background", palette.bg);
  modalEl.style.background = palette.bg;
  modalEl.style.color = palette.text;
}
export function deferReaderOverlayCommit(view, state, commit) {
  if (typeof commit !== "function") return;
  const win = winOf(view);
  const run = () => {
    if (!view || !readerMutationIsCurrent(view, state)) return;
    if (view.areaEl?.isConnected === false && view.contentEl?.isConnected === false) return;
    try { commit(); } catch (error) { console.error("GlossTrail: deferred overlay update failed", error); }
  };
  if (typeof win?.requestAnimationFrame === "function") win.requestAnimationFrame(run);
  else if (typeof win?.setTimeout === "function") win.setTimeout(run, 0);
  else if (typeof window !== "undefined" && typeof window.setTimeout === "function") window.setTimeout(run, 0);
}
export function highlightColorName(id) {
  switch (id) {
    case "green": return uiText("Green");
    case "blue": return uiText("Blue");
    case "pink": return uiText("Pink");
    case "yellow": return uiText("Yellow");
    default: return uiText("Yellow");
  }
}
export function noteDefaultHighlightColor() {
  return hlColors.find((color) => color.id === "yellow")?.id || "yellow";
}
export function subscribeUiLocale(owner, refresh) {
  let active = true;
  const report = (error) => console.error("GlossTrail: locale refresh failed", error);
  const unsubscribe = onUiLocaleChange(() => {
    if (!active) return;
    try {
      const result = refresh();
      if (result && typeof result.then === "function") {
        Promise.resolve(result).catch(report);
      }
    } catch (error) {
      report(error);
    }
  });
  const dispose = () => {
    if (!active) return;
    active = false;
    unsubscribe();
  };
  if (owner && typeof owner.register === "function") owner.register(dispose);
  return dispose;
}
export function uiControls(root) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll("input,textarea,select,[contenteditable=\"true\"]"));
}
export function uiFocusables(root) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll("button,a[href],input,textarea,select,[contenteditable=\"true\"],[tabindex]:not([tabindex=\"-1\"])"));
}
export function captureUiState(root) {
  const controls = uiControls(root);
  const focusables = uiFocusables(root);
  const active = root && root.ownerDocument ? root.ownerDocument.activeElement : null;
  return {
    scrollTop: root ? root.scrollTop || 0 : 0,
    scrollLeft: root ? root.scrollLeft || 0 : 0,
    activeIndex: controls.indexOf(active),
    activeFocusIndex: focusables.indexOf(active),
    fields: controls.map((el, index) => ({
      index,
      value: "value" in el ? el.value : undefined,
      checked: "checked" in el ? el.checked : undefined,
      selectionStart: "selectionStart" in el ? el.selectionStart : null,
      selectionEnd: "selectionEnd" in el ? el.selectionEnd : null,
      scrollTop: el.scrollTop || 0,
      scrollLeft: el.scrollLeft || 0,
    })),
  };
}
export function restoreUiState(root, snapshot) {
  if (!root || !snapshot) return;
  const controls = uiControls(root);
  for (const state of snapshot.fields || []) {
    const el = controls[state.index];
    if (!el) continue;
    if (state.value !== undefined && "value" in el) el.value = state.value;
    if (state.checked !== undefined && "checked" in el) el.checked = state.checked;
    if (state.selectionStart !== null && "selectionStart" in el) {
      try { el.setSelectionRange(state.selectionStart, state.selectionEnd); } catch { /* not selectable */ }
    }
    if (state.scrollTop != null) el.scrollTop = state.scrollTop;
    if (state.scrollLeft != null) el.scrollLeft = state.scrollLeft;
  }
  const focusables = uiFocusables(root);
  const focused = focusables[snapshot.activeFocusIndex] || controls[snapshot.activeIndex];
  if (focused && typeof focused.focus === "function") {
    try { focused.focus({ preventScroll: true }); } catch { focused.focus(); }
  }
  root.scrollTop = snapshot.scrollTop || 0;
  root.scrollLeft = snapshot.scrollLeft || 0;
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      if (!root) return;
      root.scrollTop = snapshot.scrollTop || 0;
      root.scrollLeft = snapshot.scrollLeft || 0;
    });
  }
}
export function deviceName(key) {
  switch (key) {
    case "tablet": return uiText("tablet");
    case "phone": return uiText("phone");
    case "desktop": return uiText("computer");
    default: return uiText("computer");
  }
}
export function readerHost(value) {
  return value && value.areaEl ? value.areaEl : value;
}
export function docOf(el) {
  const host = readerHost(el);
  if (host && host.nodeType === 9) return host;
  return host?.ownerDocument ?? (typeof activeDocument !== "undefined" ? activeDocument
    : typeof window !== "undefined" ? window.document : null);
}
export function winOf(el) {
  const doc = docOf(el);
  return (doc && doc.defaultView) || (typeof window !== "undefined" ? window : null);
}
export function selOf(el) {
  const win = winOf(el);
  try {
    return win && typeof win.getSelection === "function" ? win.getSelection() : null;
  } catch {
    return null;
  }
}
export function cssHighlightsOf(value) {
  const win = winOf(value);
  const css = win && win.CSS;
  return css && css.highlights ? css.highlights : null;
}
export function nativeHighlightConstructor(value) {
  const win = winOf(value);
  return win && typeof win.Highlight === "function" ? win.Highlight : null;
}
export function selectionTextRanges(range) {
  if (!range || range.collapsed) return [];
  const common = range.commonAncestorContainer;
  const root = common.nodeType === 1 ? common : common.parentElement;
  if (!root) return [];
  const doc = docOf(root);
  const showText = doc.defaultView?.NodeFilter?.SHOW_TEXT || 4;
  const walker = doc.createTreeWalker(root, showText);
  const ranges = [];
  let node = walker.nextNode();
  while (node) {
    try {
      if (rangeIntersectsTextNode(range, node)) {
        const value = node.nodeValue || "";
        const from = textBoundaryOffset(node, range.startContainer, range.startOffset, 0);
        const to = textBoundaryOffset(node, range.endContainer, range.endOffset, value.length);
        if (from !== null && to !== null && to > from) {
          const part = doc.createRange();
          part.setStart(node, from);
          part.setEnd(node, to);
          ranges.push(part);
        }
      }
    } catch {
      return [];
    }
    node = walker.nextNode();
  }
  return ranges;
}
export function setSelectionVisualOwner(view, owner) {
  if (view && view.areaEl) view._selectionVisualOwner = owner;
  return owner;
}
export function clearReaderSelectionPaint(value) {
  clearPaintedSelection(value);
  if (value && value.areaEl) value._selectionVisualOwner = "native";
}
export function nativeSelectionBelongsToHost(host, selection) {
  if (!host || host.nodeType === 9) return true;
  if (!selection || selection.rangeCount === 0) return false;
  try {
    const range = selection.getRangeAt(0);
    const contains = (node) => node === host || host.contains?.(node);
    return contains(range.startContainer) && contains(range.endContainer);
  } catch {
    return false;
  }
}
export function clearNativeReaderSelection(viewOrElement) {
  const host = readerHost(viewOrElement);
  try {
    const selection = selOf(host);
    const hasRange = !!selection && selection.rangeCount > 0;
    if (hasRange && !nativeSelectionBelongsToHost(host, selection)) return false;
    selection?.removeAllRanges();
    return true;
  }
  catch { /* native selection cleanup is best effort */ }
  return false;
}
export function clearReaderSelection(viewOrElement) {
  clearNativeReaderSelection(viewOrElement);
  clearReaderSelectionPaint(viewOrElement);
}
export async function retryV3LocalReadingStats(host, isCurrent) {
  await host.ready;
  if (!isCurrent()) return false;
  return await host.stats.retry() && isCurrent();
}
export function openV3LocalReadingStatsSettings(plugin, isCurrent) {
  if (!isCurrent()) return;
  const setting = plugin.app?.setting;
  if (!setting || typeof setting.open !== "function") return;
  setting.open();
  const tabId = plugin.manifest?.id;
  if (tabId && typeof setting.openTabById === "function") setting.openTabById(tabId);
  else if (plugin._v3SettingsTab && typeof setting.openTab === "function") setting.openTab(plugin._v3SettingsTab);
}
export function selectionContainsPoint(selection, x, y) {
  if (!selection || selection.rangeCount === 0) return false;
  try {
    return [...selection.getRangeAt(0).getClientRects()].some((rect) => (
      x >= rect.left - 12 && x <= rect.right + 12
      && y >= rect.top - 12 && y <= rect.bottom + 12
    ));
  } catch {
    return false;
  }
}
export function resetSelectionFinalReconcile(view) {
  if (!view) return;
  window.clearTimeout(view._selectionFinalTimer);
  view._selectionFinalTimer = null;
  view._selectionFinalReconcile = false;
}
export function scheduleSelectionFinalReconcile(view) {
  if (!view) return;
  window.clearTimeout(view._selectionFinalTimer);
  view._selectionFinalTimer = window.setTimeout(() => {
    view._selectionFinalTimer = null;
    view._selectionGestureEnding = false;
    view._selectionFinalReconcile = true;
    view._scheduleSelCheck?.();
  }, 120);
}
export function readerRangeInsideFlow(view, range) {
  const flow = view?.pager?.flow;
  if (!flow || !range) return false;
  const contains = (node) => node === flow || flow.contains?.(node);
  return contains(range.startContainer) && contains(range.endContainer);
}
export const HIGHLIGHT_TAP_GUARD_MS = 500;
export function clearHighlightPointerGuard(view) {
  if (!view) return;
  window.clearTimeout(view._highlightPointerTimer);
  view._highlightPointerTimer = null;
  view._highlightPointerTarget = null;
}
export function rememberHighlightPointer(view, event) {
  if (!view) return;
  const target = event?.target instanceof HTMLElement ? event.target.closest(".obe-hl") : null;
  if (!target) {
    clearHighlightPointerGuard(view);
    return;
  }
  window.clearTimeout(view._highlightPointerTimer);
  view._highlightPointerTarget = target;
  view._highlightPointerTimer = window.setTimeout(() => {
    if (view._highlightPointerTarget === target) clearHighlightPointerGuard(view);
  }, HIGHLIGHT_TAP_GUARD_MS);
}
export function highlightHasNote(value) {
  // An explicitly present empty note section still needs the note-removal
  // branch; only an absent value means that no note exists.
  return value !== undefined && value !== null;
}
export async function removeHighlightForView(view, annotationId, options = {}) {
  if (isV3ReaderMode(view)) return mutateV3OriginalHighlight(view, annotationId,
    options.combined === true ? "remove-highlight-and-note" : "remove-highlight", { ...options, presentSingleRemoval: true });
  return null;
}
export async function removeNoteForView(view, annotationId, options = {}) {
  if (isV3ReaderMode(view)) return mutateV3OriginalHighlight(view, annotationId, "remove-note", options);
  return null;
}
export function runHighlightAction(view, annotationId, action, errorKey) {
  return Promise.resolve().then(action).catch((error) => {
    console.error("GlossTrail: highlight action failed", error);
    new Notice(uiText(errorKey));
    return { status: "failed", annotationId, reason: "action-failed", error };
  });
}
export function confirmHighlightAction(view, annotationId, options) {
  let actionState;
  let entry;
  if (isV3ReaderMode(view)) {
    const targetState = options.targetState || readerMutationState(view);
    if (!readerMutationIsCurrent(view, targetState)) {
      console.warn("GlossTrail: V3 highlight confirmation rejected", { phase: "confirm-capture", code: "stale-target",
        bookId: targetState.bookId, annotationId, generation: targetState.generation });
      return Promise.resolve(false);
    }
    entry = options.entry || highlightRowsForView(view).find((row) => row.id === annotationId)?.entry;
    if (!entry) {
      console.warn("GlossTrail: V3 highlight confirmation rejected", { phase: "confirm-capture", code: "missing",
        bookId: targetState.bookId, annotationId, generation: targetState.generation });
      return Promise.resolve(false);
    }
    // Confirm takes focus outside the mobile controller. Close that controller intentionally before capturing the command fence.
    view._hideHlPopup();
    actionState = readerMutationState(view, undefined, { editId: annotationId });
  }
  return new Promise((resolve) => {
    new ConfirmModal(view.app, {
      titleKey: options.titleKey,
      bodyKey: options.bodyKey,
      okKey: options.okKey,
      cancelKey: "Cancel",
      readerTheme: resolveReaderTheme(view.plugin.settings),
      onNo: () => resolve(false),
      onYes: () => {
        if (actionState && !readerMutationIsCurrent(view, actionState)) {
          console.warn("GlossTrail: V3 highlight confirmation rejected", { phase: "confirm-execute", code: "stale-target",
            bookId: actionState.bookId, annotationId, generation: actionState.generation });
          resolve(false); return;
        }
        const actionOptions = {
          ...(actionState ? { state: actionState, entry } : {}),
          afterCommit: (commit, state) => deferReaderOverlayCommit(view, state, commit),
        };
        void runHighlightAction(view, annotationId, () => options.action(actionOptions), options.errorKey)
          .then((result) => resolve(result?.status === "saved"));
      },
    }).open();
  });
}
export function addHighlightRemovalItems(menu, view, annotationId, hasNote) {
  if (!annotationId) return false;
  const state = readerMutationState(view);
  const entry = isV3ReaderMode(view) ? highlightRowsForView(view).find((row) => row.id === annotationId)?.entry : null;
  const guarded = (action) => {
    if (isV3ReaderMode(view) && !readerMutationIsCurrent(view, state)) return { status: "failed", reason: "stale-target" };
    return action();
  };
  menu.addSeparator();
  if (hasNote) {
    menu.addItem((it) => it.setTitle(uiText("Remove note")).setIcon("eraser").setWarning(true).onClick(() => {
      void confirmHighlightAction(view, annotationId, {
        titleKey: "Remove note?",
        bodyKey: "The highlight will stay in the book.",
        okKey: "Remove note",
        targetState: state, entry,
        action: (actionOptions) => removeNoteForView(view, annotationId, { entry, state, ...actionOptions }),
        errorKey: "Could not remove the note",
      });
    }));
    menu.addItem((it) => it.setTitle(uiText("Remove highlight and note")).setIcon("trash-2").setWarning(true).onClick(() => {
      void confirmHighlightAction(view, annotationId, {
        titleKey: "Remove highlight and note?",
        bodyKey: "The highlight and its note will be removed.",
        okKey: "Remove highlight and note",
        targetState: state, entry,
        action: (actionOptions) => removeHighlightForView(view, annotationId, { combined: true, entry, state, ...actionOptions }),
        errorKey: "Could not remove the highlight",
      });
    }));
  } else {
    menu.addItem((it) => it.setTitle(uiText("Remove highlight")).setIcon("trash-2").setWarning(true).onClick(() => {
      runHighlightAction(view, annotationId, () => guarded(() => removeHighlightForView(view, annotationId, { entry, state })), "Could not remove the highlight");
    }));
  }
  return true;
}
export function showHighlightRemovalMenu(view, annotationId, hasNote, event) {
  const menu = new Menu();
  addHighlightRemovalItems(menu, view, annotationId, hasNote);
  menu.showAtMouseEvent(event);
}
export async function ensureNoteHighlightForView(view, pending) {
  if (isV3ReaderMode(view)) return saveV3OriginalSelection(view, pending, noteDefaultHighlightColor());
  return { status: "failed", reason: "unsupported-mode" };
}
export function openAttachedNoteForView(view, current = null, editId = view?._editHlId, pending = view?._pendingSel, noteOpening = null) {
  if (isV3ReaderMode(view)) {
    if (editId) return openV3OriginalNote(view, current?.entry || highlightRowsForView(view).find((row) => row.id === editId)?.entry, null, noteOpening);
    if (pending) return saveV3OriginalSelection(view, pending, noteDefaultHighlightColor(), true);
    return false;
  }
  return false;
}
export function snapshotHighlightPopupTarget(view) {
  const current = view && typeof view._currentHl === "function" ? view._currentHl() : null;
  const editId = view && view._editHlId ? view._editHlId : null;
  const pending = view && view._pendingSel ? view._pendingSel : null;
  const text = current?.text || pending?.text || "";
  return {
    current,
    editId,
    pending,
    text,
    color: current?.color ?? null,
    hasNote: Boolean(editId && highlightHasNote(current?.comment)),
    ...(isV3ReaderMode(view) ? { mutationState: readerMutationState(view), buffered: view._v3BufferedHighlightControl } : {}),
  };
}
export function ensureMobileHighlightPopupController(view) {
  if (view?._selectionMenu?._obeMobileHighlightPopup) return view._selectionMenu;
  const doc = docOf(view?.containerEl || view?.areaEl);
  const isInside = (target) => !!(target && view.hlPopup?.contains?.(target));
  const closeOutside = (event) => {
    if (isInside(event.target) || view._mobileHlPopupTransition && !view._mobileHlPopupTarget?.moreSelection) return;
    const selection = selOf(view.areaEl);
    const adjusting = view._readerUi && view.pager?.flow?.contains(event.target)
      && !event.target?.closest?.("input,textarea,select,[contenteditable]")
      && selection && !selection.isCollapsed && selection.rangeCount > 0
      && readerRangeInsideFlow(view, selection.getRangeAt(0));
    view._hideHlPopup({ clearNativeSelection: false,
      ...(adjusting ? { clearSelectionPaint: false, preservePending: true } : {}) });
  };
  const onFocusIn = (event) => {
    if (view._mobileHlPopupTransition || isInside(event.target)) return;
    view._hideHlPopup({ clearNativeSelection: false });
  };
  const win = winOf(view);
  const controller = {
    _obeMobileHighlightPopup: true,
    hide: () => view._hideHlPopup(),
    close: () => view._hideHlPopup(),
    dispose: () => {
      doc?.removeEventListener("pointerdown", closeOutside, true);
      doc?.removeEventListener("focusin", onFocusIn, true);
      win?.removeEventListener("blur", controller._onBlur);
    },
  };
  controller._onBlur = () => view._hideHlPopup({ clearNativeSelection: false });
  doc?.addEventListener("pointerdown", closeOutside, true);
  doc?.addEventListener("focusin", onFocusIn, true);
  win?.addEventListener("blur", controller._onBlur);
  view._selectionMenu = controller;
  return controller;
}
export function mobileHighlightPopupButton(panel, label, icon2, onClick, options = {}) {
  const className = ["obe-hl-mobile-action", "clickable-icon", options.className].filter(Boolean).join(" ");
  const button = panel.createDiv("obe-action-clip").createEl("button", { cls: className, attr: { type: "button" } });
  button.setAttribute("role", options.colorId ? "menuitemradio" : "menuitem");
  button.setAttribute("aria-label", label);
  if (options.hasPopup) {
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
  }
  if (options.colorId) {
    const dot = button.createSpan("obe-hl-mobile-color-dot");
    dot.style.background = resolveHighlightCss(options.colorId);
    button.setAttribute("aria-checked", options.checked ? "true" : "false");
    if (options.checked) button.addClass("is-checked");
  } else if (icon2) {
    readerPopupIcon(panel._obeReaderView, button, icon2);
  }
  if (options.showLabel !== false) button.createSpan({ cls: "obe-hl-mobile-action-label", text: label });
  if (options.disabled) {
    button.disabled = true;
    button.setAttribute("aria-disabled", "true");
  }
  const view = panel._obeReaderView;
  const androidSelection = !!panel._obeV3TargetState?.selectionToken && Platform.isAndroidApp === true;
  if (androidSelection) button.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || !view.hlPopup?.contains(panel)) return;
    // Host mousedown can restore the system bars and resize the selected flow.
    event.preventDefault();
    event.stopPropagation();
  });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (panel._obeV3TargetState && !readerMutationIsCurrent(view, panel._obeV3TargetState)) return;
    if (androidSelection && (!view.hlPopup?.contains(panel) || !mobileHighlightPopupSelectionIsCurrent(view))) return;
    if (!button.disabled) onClick(event);
  });
  return button;
}
export function mobilePopupActionOptions(iconOnly, options = {}) {
  return {
    ...options,
    showLabel: !iconOnly,
    className: [options.className, iconOnly ? "obe-hl-mobile-icon-only" : ""].filter(Boolean).join(" "),
  };
}
export function addMobileHighlightPrimaryActions(panel, view, target, options = {}) {
  const iconOnly = options.iconOnly === true;
  const restoreTarget = () => {
    if (target.editId) view._editHlId = target.editId;
    if (target.pending) view._pendingSel = target.pending;
  };
  mobileHighlightPopupButton(panel, uiText("Highlight"), "highlighter", () => {
    if (target.editId) {
      renderMobileHighlightPopup(view, "colors", target);
      return;
    }
    if (target.pending) {
      restoreTarget();
      view._mobileHlPopupAction = true;
      view._mobileHlPopupActionOwner = target.pending;
      void Promise.resolve(view._applyPopupColor("yellow")).catch((error) => {
        console.error("GlossTrail: mobile highlight action failed", error);
        new Notice(uiText("Comment could not be saved"));
      }).finally(() => {
        if (view._mobileHlPopupActionOwner !== target.pending
          || target.mutationState && !readerMutationIsCurrent(view, target.mutationState)) return;
        view._mobileHlPopupActionOwner = null;
        view._mobileHlPopupAction = false;
      });
    }
  }, mobilePopupActionOptions(iconOnly, { hasPopup: !!target.editId }));
  mobileHighlightPopupButton(panel, uiText(target.hasNote ? "Edit note" : "Note"), "note", () => {
    if (target.buffered) return openV3BufferedHighlightNote(view, target.buffered);
    const current = target.current;
    const editId = target.editId;
    const pending = target.pending;
    const noteOpening = editId ? captureV3NoteOpening(view, current?.entry) : null;
    if (noteOpening === false) return;
    view._hideHlPopup({ preservePending: !!pending });
    if (current) openAttachedNoteForView(view, current, editId, pending, noteOpening);
  }, mobilePopupActionOptions(iconOnly));
  if (target.editId) {
    mobileHighlightPopupButton(panel, uiText("Remove"), "trash", () => {
      if (target.hasNote) {
        renderMobileHighlightPopup(view, "removal", target);
        return;
      }
      if (target.buffered) { void runV3BufferedHighlightAction(view, target.buffered, { kind: "remove-highlight" }); return; }
      view._hideHlPopup();
      void runHighlightAction(view, target.editId, () => removeHighlightForView(view, target.editId), "Could not remove the highlight");
    }, mobilePopupActionOptions(iconOnly, { hasPopup: !!target.hasNote }));
  }
  if (options.includeMore) {
    mobileHighlightPopupButton(panel, uiText("More"), "more", () => {
      if (Platform.isAndroidApp === true && target.pending && target.mutationState?.v3) {
        // Only this menu owns the selected range if the native focus change
        // collapses it. Navigation or a replacement selection retires it.
        target.moreSelection = { flow: view.pager?.flow, intent: view._v3IntentToken,
          plugin: view.plugin, workspaceId: view.plugin?._v3WorkspaceId };
      }
      renderMobileHighlightPopup(view, "more", target);
    }, mobilePopupActionOptions(iconOnly, { hasPopup: true }));
  }
}
export function renderMobileHighlightPopup(view, level = "root", target = null) {
  const pop = view?.hlPopup;
  if (!pop) return;
  const next = target || view._mobileHlPopupTarget || snapshotHighlightPopupTarget(view);
  if (next.mutationState && !readerMutationIsCurrent(view, next.mutationState)) return;
  if (level !== "more") delete next.moreSelection;
  view._mobileHlPopupTarget = next;
  view._mobileHlPopupLevel = level;
  view._mobileHlPopupTransition = true;
  ensureMobileHighlightPopupController(view);
  // Do not carry the tapped action's focus ring into the first action of the new layer.
  const active = docOf(pop)?.activeElement;
  if (active && pop.contains(active) && typeof active.blur === "function") active.blur();
  pop.empty();
  pop.addClass("obe-hl-popup-mobile");
  pop.dataset.obeHlPopupLevel = level;
  const panel = pop.createDiv("obe-hl-mobile-panel");
  panel._obeReaderView = view;
  panel._obeV3TargetState = next.mutationState;
  panel.addClass(`obe-hl-mobile-panel-${level}`);
  panel.setAttribute("role", "menu");
  if (level === "root") {
    addMobileHighlightPrimaryActions(panel, view, next, { iconOnly: true, includeMore: true });
    if (view._mobileHlPopupRect) positionHighlightPopup(view, view._mobileHlPopupRect, 250, 80);
  } else if (level === "colors") {
    for (const color of hlColors) {
      mobileHighlightPopupButton(
        panel,
        uiText("Highlight: {0}", highlightColorName(color.id)),
        null,
        () => {
          if (!next.editId || view._mobileHlPopupBusy || next.color === color.id) return;
          view._editHlId = next.editId;
          view._mobileHlPopupBusy = true;
          void Promise.resolve(view._applyPopupColor(color.id)).catch((error) => {
            console.error("GlossTrail: mobile highlight color action failed", error);
            new Notice(uiText("Comment could not be saved"));
          }).finally(() => {
            if (next.mutationState && !readerMutationIsCurrent(view, next.mutationState)) return;
            view._mobileHlPopupBusy = false;
            if (view._mobileHlPopupLevel === "colors") {
              renderMobileHighlightPopup(view, "colors", snapshotHighlightPopupTarget(view));
            }
          });
        },
        { className: "obe-hl-mobile-color-option", colorId: color.id, checked: next.color === color.id, showLabel: false },
      );
    }
    if (view._mobileHlPopupRect) positionHighlightPopup(view, view._mobileHlPopupRect, 250, 70);
  } else if (level === "removal") {
    if (next.hasNote && next.editId) {
      mobileHighlightPopupButton(panel, uiText("Remove note"), "trash", () => {
        void confirmHighlightAction(view, next.editId, {
          titleKey: "Remove note?",
          bodyKey: "The highlight will stay in the book.",
          okKey: "Remove note",
          targetState: next.mutationState, entry: next.current?.entry,
          action: (actionOptions) => removeNoteForView(view, next.editId, actionOptions),
          errorKey: "Could not remove the note",
        }).then((saved) => {
          if (saved && (!next.mutationState || readerMutationIsCurrent(view, next.mutationState))) view._hideHlPopup();
        });
      }, { className: "is-warning" });
      mobileHighlightPopupButton(panel, uiText("Remove highlight and note"), "trash", () => {
        void confirmHighlightAction(view, next.editId, {
          titleKey: "Remove highlight and note?",
          bodyKey: "The highlight and its note will be removed.",
          okKey: "Remove highlight and note",
          targetState: next.mutationState, entry: next.current?.entry,
          action: (actionOptions) => removeHighlightForView(view, next.editId, { ...actionOptions, combined: true }),
          errorKey: "Could not remove the highlight",
        }).then((saved) => {
          if (saved && (!next.mutationState || readerMutationIsCurrent(view, next.mutationState))) view._hideHlPopup();
        });
      }, { className: "is-warning" });
    } else if (next.editId) {
      mobileHighlightPopupButton(panel, uiText("Remove highlight"), "trash", () => {
        view._hideHlPopup();
        void runHighlightAction(view, next.editId, () => removeHighlightForView(view, next.editId), "Could not remove the highlight");
      }, { className: "is-warning" });
    }
    if (view._mobileHlPopupRect) positionHighlightPopup(view, view._mobileHlPopupRect, 280, 150);
  } else if (level === "more") {
    const current = next.current || { text: next.text };
    const quote = isV3ReaderMode(view) ? captureV3ReaderQuote(view, current, next.pending || view._pendingSel) : undefined;
    addMobileHighlightPrimaryActions(panel, view, next, { iconOnly: false, includeMore: false });
    panel.createDiv("obe-hl-mobile-separator").setAttribute("role", "separator");
    mobileHighlightPopupButton(panel, uiText("Copy text"), "copy", async () => {
      const text = next.text;
      view._hideHlPopup();
      const owner = panel.ownerDocument, session = view._v3Session, token = view._v3Token;
      const generation = session?.currentGeneration, plugin = view.plugin;
      await copyToClipboard(text, { document: owner, isCurrent: () =>
        panel.ownerDocument === owner && view.contentEl.ownerDocument === owner && view.plugin === plugin
        && view._v3Session === session && session?.currentGeneration === generation && view._v3Token === token
        && !view._v3Closing && !view._readerUiCloseRequest && !plugin?._dataDisposed,
        onResult: ok => { new Notice(ok ? uiText("Copied ✓") : uiText("Could not copy")); },
      });
    });
    mobileHighlightPopupButton(panel, uiText("Copy as quote"), "text-quote", async () => {
      if (quote?.isCurrent()) view._hideHlPopup();
      await copyV3ReaderQuote(quote);
    });
    const translation = captureV3Translation(view, next.text);
    if (translation) {
      mobileHighlightPopupButton(panel, uiText("Translate"), "translate", () => {
        translation.open(() => view._hideHlPopup());
      });
    }
    if (view._mobileHlPopupRect) positionHighlightPopup(view, view._mobileHlPopupRect, 290, 460);
  }
  window.requestAnimationFrame(() => {
    if (view._mobileHlPopupLevel === level) view._mobileHlPopupTransition = false;
  });
}
export function closeHighlightSelectionMenu(view) {
  const menu = view?._selectionMenu;
  if (!menu || menu._obeMobileHighlightPopup) return;
  menu.hide?.();
}
export function clearMobileHighlightPopupState(view) {
  const controller = view?._selectionMenu;
  if (controller?._obeMobileHighlightPopup) {
    controller.dispose?.();
    view._selectionMenu = null;
  }
  if (!view) return;
  view._mobileHlPopupLevel = null;
  view._mobileHlPopupTarget = null;
  view._mobileHlPopupRect = null;
  view._mobileHlPopupBusy = false;
  view._mobileHlPopupAction = false;
  view._mobileHlPopupActionOwner = null;
  view._mobileHlPopupTransition = false;
  if (view.hlPopup) {
    view.hlPopup.classList.remove("obe-hl-popup-mobile");
    delete view.hlPopup.dataset.obeHlPopupLevel;
  }
}
export function bindMobileHighlightPopupKeyboard(view, pop) {
  pop.addEventListener("keydown", (event) => {
    if (!isMobileHost() || !view._mobileHlPopupLevel || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (view._readerUi && view._mobileHlPopupLevel !== "root") {
      renderMobileHighlightPopup(view, "root", view._mobileHlPopupTarget);
    } else view._hideHlPopup();
  });
  pop.addEventListener("focusout", () => {
    void Promise.resolve().then(() => {
      if (!view._mobileHlPopupLevel || view._mobileHlPopupTransition) return;
      const active = docOf(pop)?.activeElement;
      if (!active || !pop.contains(active)) view._hideHlPopup({ clearNativeSelection: false });
    });
  });
}
export function mobileHighlightPopupSelectionIsTransient(view) {
  const selection = selOf(view?.areaEl);
  return (view?._selectionGestureActive || view?._selectionGestureEnding)
    && (!selection || selection.isCollapsed || selection.rangeCount === 0);
}
export function mobileHighlightPopupSelectionIsCurrent(view) {
  const target = view?._mobileHlPopupTarget;
  const busy = Boolean(view?._mobileHlPopupAction);
  return mobileSelectionCurrent({
    target, busy,
    selection: target && !busy ? selOf(view.areaEl) : null,
    inspect: range => preparePendingSelection(view, range),
    matches: pendingSelectionMatches,
    validateMore(snapshot) {
      const owner = view.plugin;
      if (snapshot.plugin !== owner || owner?._dataDisposed === true || owner?._v3WorkspaceId !== snapshot.workspaceId) return false;
      if (view._pendingSel !== target.pending || view._mobileHlPopupLevel !== "more") return false;
      const flow = snapshot.flow;
      return flow?.isConnected && flow === view.pager?.flow && view._v3IntentToken === snapshot.intent
        && v3NoteRequestOwner(view) === view && readerMutationIsCurrent(view, target.mutationState);
    },
  });
}
export function v3FindResultContext(view, block, blocks, measuredSpread) {
  const pager = view.pager, flow = pager?.flow;
  if (!flow || view._v3LayoutInProgress || !Number.isSafeInteger(block) || block < 0 || block >= blocks.length
    || !flow.contains(blocks[block])) return { chapter: "", page: null };
  let chapter = "";
  const section = blocks[block].closest("section[data-section-index]");
  const rawIndex = section && flow.contains(section) ? section.getAttribute("data-section-index") : null;
  const sectionIndex = rawIndex?.trim() ? Number(rawIndex) : null;
  if (Number.isSafeInteger(sectionIndex) && sectionIndex >= 0) {
    const items = (Array.isArray(view.tocItems) ? view.tocItems : []).filter((item) => item.sectionIndex === sectionIndex
      && item.availability !== "missing" && typeof item.label === "string" && item.label.trim()
      && Number.isSafeInteger(item.block) && item.block >= 0 && item.block <= block);
    // Block order, not the current page: a later chapter can share this page.
    const active = activeTocItemIndex(items, block);
    const label = items[active]?.label || view._v3Sections?.[sectionIndex]?.label;
    if (typeof label === "string") chapter = label.trim();
  }
  const spread = measuredSpread === undefined ? tocSpreadForBlock(pager, block, blocks) : measuredSpread;
  const page = Number.isSafeInteger(spread) && Number.isSafeInteger(pager.total) && spread >= 0 && spread < pager.total
    ? spread + 1 : null;
  return { chapter, page };
}
export function tocSpreadForBlock(pager, block, blockSnapshot) {
  if (!pager || !Number.isInteger(block) || block < 0 || !pager.flow) return null;
  const blocks = blockSnapshot ?? (typeof pager._blocks === "function" ? pager._blocks() : []);
  if (!blocks || !blocks.length || block >= blocks.length) return null;
  if (pager.scrollMode) {
    if (!pager.clip?.clientHeight) return null;
  } else if (!(pager.sw > 0) || !(pager.total > 0)) {
    return null;
  }
  const spread = typeof pager.spreadForBlock === "function" ? pager.spreadForBlock(block, blocks) : null;
  return Number.isFinite(spread) && spread >= 0 ? spread : null;
}
export const V3ReaderNoteSheet = class extends V3NoteEditor {
  constructor(reader, initial, onDone, readerTheme, closeOptions, entry) {
    super(initial, onDone, readerTheme, closeOptions);
    this.reader = reader; this.app = reader.app; this._entry = entry;
    this.contentEl = createEl(reader.contentEl.ownerDocument, "div");
    this.contentEl.className = "obe-reader-note-sheet";
    this.modalEl = this.contentEl;
    this.contentEl.hidden = true;
    this.contentEl.setAttribute("role", "dialog");
    this.contentEl.setAttribute("aria-modal", "true");
    this.contentEl.setAttribute("aria-label", uiText("Note"));
    this._sheetHeader = this.contentEl.createDiv("obe-reader-sheet-header");
    this._body = this.contentEl.createDiv("obe-reader-sheet-body");
    this._footer = this.contentEl.createDiv("obe-reader-sheet-footer");
    reader.contentEl.append(this.contentEl);
    const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
    this._isCurrent = () => !this._closed && reader._readerUiNoteModal === this
      && reader._v3Token === token && reader._v3Session === session && (!session || session.isCurrent(generation))
      && !reader._v3Closing && !reader.plugin?._dataDisposed
      && (reader.leaf ? reader.leaf.view === reader : reader.plugin?._openReaderModal === reader)
      && (!closeOptions?.isCurrent || closeOptions.isCurrent());
    this.closeOptions = { ...closeOptions, isCurrent: this._isCurrent };
    this._closeHost = () => {
      if (this._closed) return;
      this.contentEl.remove(); this.onClose();
    };
    this._showSaveFailure = () => {
      this._noteSubmitOutcome = "failed";
      this._updateNoteStatus();
      let status = this._body.querySelector(".obe-reader-note-feedback");
      if (!status) {
        status = this._body.createDiv("obe-reader-note-feedback");
        status.setAttribute("role", "alert");
      }
      // Request-specific details still use the existing status/Notice receipt;
      // an older unrelated Reader status must not masquerade as this failure.
      status.textContent = uiText("Could not save the note");
      this.closeOptions?.onSaveFailure?.();
    };
  }
  suspendForSave() {
    if (!this._isCurrent() || this._backgroundSave) return false;
    const overlay = this.reader._readerUiOverlay;
    if (overlay && overlay.root !== this.contentEl) return false;
    // Suspend presentation only. The original editor scope/controller, field and
    // completion remain alive until the real application settles.
    this._backgroundSave = true;
    this._sheetUi?.cancelDrag();
    this._completionKeymapDispose?.(); this._completionKeymapDispose = null;
    const doc = this.contentEl.ownerDocument, active = doc.activeElement;
    // Preflight can outlive a focus move into another editor, even when its
    // caret is collapsed. Only return focus still owned by this Reader surface.
    const restoreFocus = !doc.hidden && (!active || active === doc.body || active === this.reader.contentEl
      || active === this.reader.areaEl || this.contentEl.contains(active));
    if (this.contentEl.contains(active)) active.blur();
    this.contentEl.hidden = true;
    if (overlay) this.closeOptions?.onSuspend?.(restoreFocus);
    const reader = this.reader;
    // UI-only return conditions, not a data-write scope. A late failure must not
    // replace reading/navigation/selection or focus that happened after dispatch.
    this._backgroundSaveReturn = { ui: reader._readerUi, focus: this.contentEl.ownerDocument.activeElement,
      interactionEpoch: reader._readerUi?.interactionEpoch,
      intent: reader._v3IntentToken, position: reader._v3PositionAttempt, pending: reader._pendingSel,
      spread: reader.pager?.spread, scrollTop: reader.pager?.clip?.scrollTop };
    return true;
  }
  _resumeAfterSaveFailure() {
    const returned = this._backgroundSaveReturn, reader = this.reader, doc = this.contentEl.ownerDocument;
    const selection = doc.getSelection?.();
    if (!this._backgroundSave || !this._isCurrent() || !returned || !returned.ui
      || !Number.isSafeInteger(returned.interactionEpoch) || returned.ui.interactionEpoch !== returned.interactionEpoch
      || reader._readerUi !== returned.ui || reader._readerUiOverlay || reader._readerUiCloseRequest
      || reader._v3HostClosePromise || doc.hidden || doc.hasFocus?.() === false
      || returned.focus !== returned.ui.menuButton || doc.activeElement !== returned.focus
      || reader._selectionGestureActive || reader._selectionGestureEnding || selection && !selection.isCollapsed
      || reader._v3IntentToken !== returned.intent || reader._v3PositionAttempt !== returned.position
      || reader._pendingSel !== returned.pending || reader.pager?.spread !== returned.spread
      || reader.pager?.clip?.scrollTop !== returned.scrollTop) return false;
    try { if (this.closeOptions?.onResume?.() !== true) return false; }
    catch (error) {
      console.error("GlossTrail: could not restore failed note editor", error);
      return false;
    }
    this._backgroundSave = false;
    this._backgroundSaveReturn = null;
    this.contentEl.hidden = false;
    this._bindCompletionKeymap();
    this.contentEl.querySelector(".obe-cmt-input")?.focus({ preventScroll: true });
    return true;
  }
  _bindCompletionKeymap() {
    this._completionKeymapDispose?.();
    const keymap = this.app?.keymap, doc = this.contentEl.ownerDocument;
    if (typeof Scope !== "function" || typeof keymap?.pushScope !== "function" || typeof keymap?.popScope !== "function") return;
    // SDK shortcuts run before textarea DOM listeners. Own completion only while
    // this editor has focus; inherit all other shortcuts and retire this exact scope.
    const scope = new Scope(this.reader.scope || this.app.scope);
    const binding = scope.register(["Mod"], "Enter", (event) => {
      if (!this._isCurrent() || !this.contentEl.contains(doc.activeElement)) return;
      if (isComposingKey(event, this._composing)) { event.stopPropagation(); return true; }
      event.preventDefault(); event.stopPropagation();
      const field = this.contentEl.querySelector("textarea");
      if (!event.repeat && !this._closePrompt && field === doc.activeElement && event.target === field && !field.disabled && !field.readOnly) this.complete();
      return false;
    });
    let active = false, disposed = false;
    const reconcile = () => {
      if (disposed) return;
      const focused = this._isCurrent() && this.contentEl.contains(doc.activeElement);
      if (focused && !active) { keymap.pushScope(scope); active = true; }
      else if (!focused && active) { keymap.popScope(scope); active = false; }
    };
    const leave = () => queueMicrotask(reconcile);
    this.contentEl.addEventListener("focusin", reconcile);
    this.contentEl.addEventListener("focusout", leave);
    this._completionKeymapDispose = () => {
      if (disposed) return;
      disposed = true;
      this.contentEl.removeEventListener("focusin", reconcile);
      this.contentEl.removeEventListener("focusout", leave);
      if (active) { keymap.popScope(scope); active = false; }
      scope.unregister(binding);
    };
    reconcile();
  }
  onClose() {
    this._completionKeymapDispose?.(); this._completionKeymapDispose = null;
    this._backgroundSaveReturn = null;
    super.onClose();
  }
  open() {
    if (!this._isCurrent()) { this._closeNow(); return; }
    this.contentEl.hidden = false;
    this.onOpen();
    this._bindCompletionKeymap();
    this._sheetUi = createReaderSheetUi({ root: this.reader.contentEl, element: this.contentEl,
      header: this._sheetHeader, body: this._body, isCurrent: this._isCurrent,
      canDrag: () => !this._submitting && !this._closePrompt && !this._composing && !this.reader._readerUiCloseRequest,
      canStartDrag: () => !this._submitting && !this._closePrompt && !this.reader._readerUiCloseRequest,
      onDragIntent: () => {
        const input = this.contentEl.querySelector(".obe-cmt-input");
        if (this._isCurrent() && input && this.contentEl.ownerDocument.activeElement === input) input.blur();
      },
      requestDismiss: () => invokeV3UiAction(() => { if (this._isCurrent()) this.complete(); }),
    });
    // Measure a mounted, normal sheet before focus can summon a software keyboard.
    this.reader._v3Keyboard?.prepare();
    this.reader._v3Keyboard?.overlayChanged();
    this._focusField(this.contentEl.querySelector(".obe-cmt-input"));
  }
};
export function configuredBacklinkLabel(plugin) {
  return String(plugin && plugin.settings && plugin.settings.quoteBacklinkLabel || "").trim();
}
export function escapeReaderQuoteText(value) {
  return String(value || "").replace(/\r\n?/g, "\n")
    .replace(/[\\`*_[\]<>~|$=^&]/g, "\\$&")
    .replace(/^([ \t]*)([-+#])/gm, "$1\\$2")
    .replace(/^([ \t]*\d{1,9})([.)])(?=\s)/gm, "$1\\$2");
}
export function formatV3ReaderQuote(hl, source) {
  const text = String(hl?.text || "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const field = value => escapeReaderQuoteText(String(value || "").replace(/\s+/g, " ").trim());
  const note = String(hl?.comment || "").replace(/\r\n?/g, "\n");
  const link = source.uri ? `[${field(source.backlinkLabel) || DEFAULT_QUOTE_BACKLINK}](${source.uri})` : "";
  if (source.template) {
    const values = { text: escapeReaderQuoteText(text), book: field(source.title), page: "",
      link: link ? ` ${link}` : "", comment: note.trim() ? `— ${note.replace(/\n/g, "\n> ")}` : "" };
    // Substitute only the template. Continue its existing quote prefix across
    // text paragraphs without interpreting placeholders in the inserted values.
    return source.template.replace(/\{(text|book|page|link|comment)\}/g, (_, key, offset) => {
      if (key === "link" && /[ \t]/.test(source.template.charAt(offset - 1))) return link;
      if (key !== "text") return values[key];
      const beginning = source.template.slice(source.template.lastIndexOf("\n", offset - 1) + 1, offset);
      const prefix = beginning.match(/^[ \t]*(?:>[ \t]*)+/)?.[0] || "";
      return prefix ? values.text.split("\n").map((line, index) => index === 0 ? line
        : line ? prefix + line : prefix.trimEnd()).join("\n") : values.text;
    }).trim();
  }
  const title = field(source.title);
  const attribution = [title ? source.bookLabel.replace("{0}", () => title) : "",
    (source.authors || []).map(field).filter(Boolean).join(", "), field(source.chapter)].filter(Boolean);
  return layoutDefaultV3Quote(escapeReaderQuoteText(text), note, source.noteLabel, attribution.join(" · "), link);
}
export function readerQuoteTextForRange(view, range) {
  if (!readerRangeInsideFlow(view, range) || range.collapsed) return null;
  const parts = selectionTextRanges(range);
  if (!parts.length) return null;
  const root = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  const blockFor = node => {
    const parent = node.nodeType === 1 ? node : node.parentElement;
    const block = parent?.closest("p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,div,td,th");
    return block && block !== view.pager.flow ? block : parent?.closest("section[data-section-index]") || view.pager.flow;
  };
  const breaks = Array.from(root.querySelectorAll("br")).filter(node => range.intersectsNode(node));
  let text = "", previousBlock = null, breakIndex = 0;
  for (const part of parts) {
    const block = blockFor(part.startContainer);
    let lines = 0;
    while (breakIndex < breaks.length && (breaks[breakIndex].compareDocumentPosition(part.startContainer) & 4)) {
      const lineBreak = breaks[breakIndex++];
      if (previousBlock === block && blockFor(lineBreak) === block) lines++;
    }
    if (text) text += previousBlock !== block ? "\n\n" : "\n".repeat(lines);
    text += part.toString();
    previousBlock = block;
  }
  return text;
}
export function v3ReaderQuoteText(view, hl, pending) {
  const fallback = String(hl?.text || ""), flow = view.pager?.flow;
  let range = hl?.id ? null : pending?.range;
  if (hl?.id && flow) {
    const marks = Array.from(flow.querySelectorAll("span.obe-hl[data-obe-v3-highlight]"))
      .filter(mark => mark.getAttribute("data-obe-v3-highlight") === hl.id && mark.getAttribute("data-hl-id") === hl.id);
    if (marks.length) {
      range = flow.ownerDocument.createRange();
      range.setStartBefore(marks[0]); range.setEndAfter(marks[marks.length - 1]);
    }
  }
  if (!readerRangeInsideFlow(view, range)) return fallback;
  // Preserve authored block/BR boundaries, not HTML's collapsed inline whitespace.
  // Do not clone contents: selected images must not start new resource loads.
  if (range.toString().replace(/\s/g, "") !== fallback.replace(/\s/g, "")) return fallback;
  return readerQuoteTextForRange(view, range) ?? fallback;
}
export function captureV3ReaderQuote(view, hl, pending = view._pendingSel) {
  const plugin = view.plugin, session = view._v3Session, bookId = view._v3BookId;
  const hostToken = view._v3Token, generation = session?.currentGeneration;
  const readerDocument = () => view.areaEl?.ownerDocument || view.contentEl?.ownerDocument;
  const owner = readerDocument();
  const isCurrent = () => readerDocument() === owner
    && view.plugin === plugin && !plugin?._dataDisposed && !view._v3Closing
    && !view._v3HostClosePromise && !view._readerUiCloseRequest && view._v3BookId === bookId
    && v3HostIsCurrent(view, hostToken, session, generation);
  if (!hl || !readerContentReady(view) || !isCurrent()) return null;
  const metadata = view._v3BookDocument?.metadata || {};
  const template = String(plugin.settings.quoteTemplate || "");
  const linkExpected = plugin.settings.quoteBacklinks !== false && (!template || template.includes("{link}"));
  const payload = pending?.v3Snapshot?.payload;
  const sectionIndex = payload?.href ? view._v3Sections?.findIndex(section => section.sourceHref === payload.href) : -1;
  let checked;
  if (linkExpected) {
    const book = { workspaceId: plugin._v3WorkspaceId, bookId };
    if (hl.id) checked = createBookNoteBacklinkV3({ ...book, annotationId: hl.id });
    else if (sectionIndex >= 0 && payload.sourceId === bookId && payload.generation === generation
      && payload.purpose === "highlight" && payload.range?.unit === "utf16"
      && !view._v3Sections.some((section, index) => index !== sectionIndex && section.sourceHref === payload.href)) {
      checked = createQuoteBacklinkV3({ ...book, position: { sha256: view._v3BookDocument?.source?.sha256?.toLowerCase(),
        section: sectionIndex, start: payload.range.start, end: payload.range.end } });
    }
  }
  const chapter = sectionIndex >= 0 ? view._v3NavigationEntries?.find(item => item.sectionIndex === sectionIndex
    && item.availability === "available" && !item.isSectionFallback)?.label : "";
  const source = { title: metadata.title || hl.bookTitle || view._v3BookTitle || "",
    authors: Array.isArray(metadata.authors) ? metadata.authors.filter(author => typeof author === "string") : [],
    chapter: hl.chapter || chapter || "", uri: checked?.ok ? checked.value : "", template,
    backlinkLabel: configuredBacklinkLabel(plugin),
    noteLabel: uiText("Note:"), bookLabel: uiText("“{0}”") };
  return { markdown: formatV3ReaderQuote({ text: v3ReaderQuoteText(view, hl, pending), comment: hl.comment }, source), isCurrent,
    missingBacklink: linkExpected && !source.uri, document: owner };
}
export async function copyV3ReaderQuote(quote) {
  if (!quote?.isCurrent()) {
    new Notice(uiText("This quote is no longer available. Select the passage again."));
    return false;
  }
  return copyToClipboard(quote.markdown, { document: quote.document, isCurrent: quote.isCurrent,
    onResult: ok => { new Notice(ok ? uiText(quote.missingBacklink ? "Quote copied ✓ — no return link is available"
      : "Quote copied for notes") : uiText("Could not copy")); },
  });
}
export function preparePendingSelection(view, range) {
  if (isV3ReaderMode(view)) {
    const validation = validateReaderSelection(range, view?.pager?.flow, {
      requireSection: true, rejectUnsupportedLegacy: false, rejectExistingHighlights: true,
    });
    if (!validation.ok) return validation;
    const snapshot = v3SelectionFromRange(view, validation.range, "highlight");
    if (!snapshot || view._v3Closing) return { ok: false, reason: "stale-session" };
    return { ok: true, mode: "v3", selection: validation, range: validation.range,
      text: validation.range.toString(), v3Snapshot: snapshot, v3BookId: view._v3BookId,
      v3HostToken: view._v3Token, v3Session: view._v3Session,
      sessionGeneration: view._v3Session.currentGeneration };
  }
  return { ok: false, reason: "unsupported-mode" };
}
export function textBoundaryOffset(textNode, container, offset, fallback) {
  const valueLength = textNode.nodeValue?.length || 0;
  if (container === textNode) return Math.max(0, Math.min(offset, valueLength));
  try {
    const boundary = docOf(textNode).createRange();
    boundary.selectNodeContents(textNode);
    const position = boundary.comparePoint(container, offset);
    if (position < 0) return 0;
    if (position > 0) return valueLength;
  } catch {
    // The endpoint can be transient if the active reader section is replaced. Reject
    // the whole wrap instead of assigning an unsafe full-node fallback.
    return null;
  }
  return fallback;
}
export function compareDomPoints(left, right) {
  const leftRange = docOf(left.node).createRange();
  leftRange.setStart(left.node, left.offset);
  leftRange.collapse(true);
  const rightRange = docOf(right.node).createRange();
  rightRange.setStart(right.node, right.offset);
  rightRange.collapse(true);
  return leftRange.compareBoundaryPoints(leftRange.START_TO_START, rightRange);
}
export function rangeIntersectsTextNode(range, textNode) {
  const length = textNode.nodeValue?.length || 0;
  const start = { node: textNode, offset: 0 };
  const end = { node: textNode, offset: length };
  const rangeStart = { node: range.startContainer, offset: range.startOffset };
  const rangeEnd = { node: range.endContainer, offset: range.endOffset };
  return compareDomPoints(rangeEnd, start) > 0 && compareDomPoints(rangeStart, end) < 0;
}
export function viewInFlight(view, key, task) {
  const map = view._inFlight || (view._inFlight = new Map());
  const existing = map.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(task);
  map.set(key, promise);
  promise.then(() => {
    if (map.get(key) === promise) map.delete(key);
  }, () => {
    if (map.get(key) === promise) map.delete(key);
  });
  return promise;
}
export function flushQueuedAnnotationRender(view) {
  if (isV3ReaderMode(view)) {
    const needsPaint = view._v3NeedsHighlightPaint;
    if (needsPaint && view._v3Session && !view._v3Closing) {
      void renderV3HighlightMarks(view, view._v3Token, view._v3Session, view._v3Session.currentGeneration)
        .catch((error) => console.error("GlossTrail: deferred V3 highlight paint failed", error));
    } else if (view._v3PendingMarkClear) clearV3PaintedHighlights(view);
    return;
  }
}
export function readerMutationState(view, _generation = undefined, identity = {}) {
  if (isV3ReaderMode(view)) return {
    v3: true, bookId: view._v3BookId, hostToken: view._v3Token, session: view._v3Session,
    generation: view._v3Session?.currentGeneration, controlsRequest: view._v3ControlsRequest || 0,
    editId: identity.editId !== undefined ? identity.editId : (view._editHlId || null),
    selectionToken: identity.selectionToken !== undefined ? identity.selectionToken : (view._pendingSel?.selectionToken || null),
  };
  return {
    filePath: view?.file?.path || "",
    loadToken: view?._loadToken,
    session: view?.session || null,
    editId: identity.editId !== undefined ? identity.editId : (view?._editHlId || null),
    selectionToken: identity.selectionToken !== undefined ? identity.selectionToken : (view?._pendingSel?.selectionToken || null),
  };
}
export function readerMutationIsCurrent(view, state) {
  if (state?.v3) return !view._v3Closing && view._v3BookId === state.bookId
    && v3HostIsCurrent(view, state.hostToken, state.session, state.generation)
    && (view._v3ControlsRequest || 0) === state.controlsRequest
    && (!state.editId || !view._editHlId || view._editHlId === state.editId)
    && (!state.selectionToken || !view._pendingSel || view._pendingSel.selectionToken === state.selectionToken);
  return false;
}
export function openStoredHighlightEditWhenReady(view, annotationId) {
  if (isV3ReaderMode(view)) return openV3HighlightControls(view, annotationId);
}
export function newReaderAnnotationId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
  return `annotation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
export const UI_RESULT_ERROR_KEYS = Object.freeze({
  "stale-session": "Comment could not be saved",
  "book-note-not-bound": "No Markdown note has been generated for this book yet",
  "invalid-metadata": "Comment could not be saved",
  "Annotation metadata is invalid": "Comment could not be saved",
  "Annotation does not exist": "Highlight not found",
});
export function uiResultMessage(result, fallbackKey) {
  const rawCode = result && result.code != null ? String(result.code) : "";
  const rawMessage = result && result.message != null ? String(result.message) : "";
  const key = UI_RESULT_ERROR_KEYS[rawCode] || UI_RESULT_ERROR_KEYS[rawMessage] || fallbackKey;
  if (rawCode || rawMessage) {
    console.warn("GlossTrail: domain result", { status: result && result.status, code: rawCode, message: rawMessage });
  }
  return uiText(key);
}
export function applyV3RuntimeTarget(reader, sectionIndex, targetToken) {
  if (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0 || !reader._v3Sections?.[sectionIndex]) return false;
  const flow = reader.pager?.flow;
  const section = flow?.querySelector(`section[data-section-index="${sectionIndex}"]`);
  const target = flow?.querySelector(`[data-obe-id="${CSS.escape(targetToken)}"]`);
  if (!target || !(section === target || section?.contains(target))) return false;
  const pager = reader.pager, spread = measureEpubTargetSpreads(pager)(target);
  if (spread === null) return false;
  suppressV3ProgrammaticScroll(reader, () => {
    const [page, total] = pager.jumpTo(spread);
    updateV3ReaderPageUI(reader, page, total);
  });
  return true;
}
export async function navigateV3RuntimeTarget(reader, targetToken, rememberReturn = true) {
  const session = reader._v3Session;
  const publication = reader._v3Publication;
  const token = reader._v3Token;
  const generation = session?.currentGeneration;
  if (!session || !publication?.resolveNavigationTarget || reader._v3Closing) return false;
  const record = v3NavigationRecord(reader, "toc");
  const isCurrent = () => v3HostIsCurrent(reader, token, session, generation) && v3NavigationRecordIsCurrent(reader, record)
    && reader._v3Publication === publication && !reader._v3Closing;
  pauseV3SemanticReturnBudget(reader, record);
  try {
  // A runtime link can be activated in the mounted replacement flow before
  // image measurement finishes. Its departure is the viewport at the click.
  const originCapture = rememberReturn ? captureV3SemanticOrigin(reader, true) : Promise.resolve(null);
  // Start resolution in the accepted intent, never after a delayed origin capture.
  const [origin, resolved] = await Promise.all([originCapture, publication.resolveNavigationTarget(targetToken, {
    ...g2Context("v3-ui-runtime-target"), bookId: reader._v3BookId, generation,
  })]);
  if (!isCurrent()) return false;
  if (!resolved.ok || resolved.value.token !== targetToken) {
    setV3ReaderStatus(reader, v3NavigationFeedbackKey(resolved.ok ? "missing" : resolved.error.code));
    return false;
  }
  // Apply and freeze the one accepted position only on settled geometry. Saving
  // the old spread and later repairing just the pixels leaves a different resume
  // on disk; a second compensating write would duplicate this user intent.
  let build = reader._v3BuildChain;
  while (build) {
    let layout;
    try { layout = await build; }
    catch {
      if (!isCurrent()) return false;
      if (reader._v3BuildChain !== build) { build = reader._v3BuildChain; continue; }
      setV3ReaderStatus(reader, "Navigation target is unavailable"); return false;
    }
    if (!isCurrent()) return false;
    if (reader._v3BuildChain !== build) { build = reader._v3BuildChain; continue; }
    if (!layout) { setV3ReaderStatus(reader, "Navigation target is unavailable"); return false; }
    break;
  }
  if (!applyV3RuntimeTarget(reader, resolved.value.sectionIndex, targetToken)) {
    setV3ReaderStatus(reader, "Navigation target is unavailable");
    return false;
  }
  // A pending image/layout result may move this target to another screen. Keep
  // the already-verified semantic token, not its transient screen-sized bucket.
  reader._v3LayoutNavigation = { hostToken: token, session, generation,
    intentToken: record.intent.intentToken, kind: "runtime-target", sectionIndex: resolved.value.sectionIndex, targetToken };
  commitV3SemanticReturn(reader, record, origin, v3SemanticNavigationTarget(reader, reader._v3Sections?.[resolved.value.sectionIndex]?.sourceHref));
  scheduleV3ReadingPositionSave(reader, record.reason, record.navigationToken, true);
  showV3NavigationChrome(reader, record);
  reader._v3StatsActivity?.();
  return true;
  } finally { resumeV3SemanticReturnBudget(reader, record.returnPause); }
}
export function v3ReaderTextViewport(pager, scrollTarget = null) {
  const clip = pager?.clip;
  if (!clip) return null;
  if (pager.scrollMode && scrollTarget) {
    const viewport = clip.getBoundingClientRect();
    const { targetTop, scrollTop } = scrollTarget;
    const delta = targetTop - scrollTop;
    if (!Number.isFinite(targetTop) || targetTop < 0 || !Number.isFinite(scrollTop) || scrollTop < 0
      || !Number.isFinite(delta) || !(viewport.width > 0) || !(viewport.height > 0)) return null;
    // A smooth scroll accepts the target before moving scrollTop. Project its
    // geometry without moving the Reader or waiting for animation.
    return { getBoundingClientRect: () => ({ left: viewport.left, right: viewport.right,
      top: viewport.top + delta, bottom: viewport.bottom + delta, width: viewport.width, height: viewport.height }) };
  }
  if (!pager.scrollMode && typeof pager._spreadOffset === "function") {
    const viewport = clip.getBoundingClientRect();
    const flow = pager.flow;
    if (!flow) return null;
    // Reflow may start after the clip already resized. Capture the dimensions
    // of the still-mounted spread and remove its old column gutter and scroll.
    const inset = Number.parseFloat(flow.style?.left) || 0;
    const left = flow.getBoundingClientRect().left - (flow.scrollLeft || 0) + pager._spreadOffset() - inset;
    const width = pager.sw > 0 ? pager.sw : viewport.width;
    const height = pager.builtHeight > 0 ? pager.builtHeight : viewport.height;
    if (!Number.isFinite(left) || !(viewport.width > 0) || !(viewport.height > 0)) return null;
    return { getBoundingClientRect: () => ({ left, right: left + width,
      top: viewport.top, bottom: viewport.top + height, width, height }) };
  }
  return clip;
}
export function captureV3ReflowPoint(reader) {
  const pager = reader.pager;
  const viewport = pager?.flow && v3ReaderTextViewport(pager);
  const placed = reader._v3ImagePlacement && viewport && v3OwnedImagePlacement(reader, viewport.getBoundingClientRect());
  if (placed) return placed;
  if (!viewport) return null;
  const hasImages = !!pager.flow.querySelector("section[data-section-index] img");
  const source = reader._v3BookDocument?.source || reader._v3Projection?.book?.source;
  const sections = reader._v3Sections || [];
  let point;
  const range = hasImages ? visibleReaderTextPoint(pager.flow, viewport, box => {
    if (!pager.clip?.contains(pager.flow)) return false;
    point = visibleEpubImagePoint(pager, sections, box, source?.sha256, null, { singleChapterPlate: true });
    return !!point;
  }) : visibleReaderTextPoint(pager.flow, viewport);
  if (hasImages) {
    point ||= visibleEpubImagePoint(pager, sections, viewport.getBoundingClientRect(), source?.sha256, v3LocatorRangeRect(range));
    if (point) return { status: "exact", payload: point };
  }
  const payload = range && v3SelectionFromRange(reader, range, "resume")?.payload;
  if (!payload?.range) return null;
  const start = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
  const sectionIndex = Number(start?.closest("section[data-section-index]")?.getAttribute("data-section-index"));
  if (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0 || reader._v3Sections[sectionIndex]?.sourceHref !== payload.href) return null;
  return { status: "exact", payload: { sectionIndex, href: payload.href, start: payload.range.start, end: payload.range.end } };
}
export function applyV3ReflowPoint(reader, point) {
  if (!point) return false;
  const pager = reader.pager;
  if (!pager.scrollMode || point.payload?.image || point.status === "approximate") return applyV3LocatorResolution(reader, point);
  const { sectionIndex, href, start, end } = point.payload;
  const section = pager.flow.querySelector(`section[data-section-index="${sectionIndex}"]`);
  if (!section || reader._v3Sections[sectionIndex]?.sourceHref !== href) return false;
  const map = buildSectionTextMap(section, href, undefined, EPUB_TEXT_NORMALIZATION);
  const rect = v3LocatorRangeRect(rangeForEpubTextLocation(map, start, end));
  if (!rect) return false;
  suppressV3ProgrammaticScroll(reader, () => {
    // Scroll mode keeps the exact visible text, not the preceding screen-sized
    // bucket. Do not inherit the clip's smooth scroll: the next reflow may already
    // be queued, and must see the settled position without a new navigation.
    const clip = pager.clip;
    clip.scrollTo({ top: Math.max(0, rect.top - clip.getBoundingClientRect().top + clip.scrollTop), behavior: "instant" });
    pager.spread = Math.min(pager.total - 1, Math.floor(pager.clip.scrollTop / Math.max(1, pager.clip.clientHeight)));
    updateV3ReaderPageUI(reader, pager.spread, pager.total);
  });
  return true;
}
export function getV3ReflowAnchor(reader, point = null, block = null) {
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  const intentToken = reader._v3IntentToken || 0, navigation = reader._v3LayoutNavigation, sections = reader._v3Sections;
  const anchor = reader._v3ReflowAnchor, clip = reader.pager?.clip;
  // A paged restore makes the point visible, not necessarily the page's first
  // character. All layout-only changes share one host-local anchor rather than
  // ratcheting back from that earlier edge each time the surface changes.
  const sameAnchor = !!anchor && anchor.token === token && anchor.session === session && anchor.generation === generation
    && anchor.intentToken === intentToken && anchor.navigation === navigation && anchor.sections === sections;
  // Free scrolling can move within a spread, before (or without) a navigation
  // token. Do not mistake an in-progress rebuild or end-of-book clamping for it.
  const scrollTop = reader.pager?.scrollMode ? clip?.scrollTop : null;
  const expectedTop = anchor?.scrollTop == null || scrollTop == null ? null
    : Math.min(anchor.scrollTop, Math.max(0, clip.scrollHeight - clip.clientHeight));
  if (sameAnchor && (reader._v3LayoutInProgress || expectedTop == null || Math.abs(scrollTop - expectedTop) < 1)) return anchor;
  if (reader._v3LayoutInProgress) return null;
  // Freeze the fallback on the same body as the point. It is also needed for
  // mixed image/text viewports with no trustworthy text or chapter anchor.
  const pager = reader.pager;
  const fallbackBlock = block ?? pager.currentBlockIndex();
  const pageStartBlock = !pager.scrollMode && Number.isSafeInteger(fallbackBlock) && fallbackBlock >= 0
    && pager.spreadForBlock(fallbackBlock) === pager.spread;
  reader._v3ReflowAnchor = { token, session, generation, intentToken, navigation, sections,
    point: point || captureV3ReflowPoint(reader), scrollTop,
    block: fallbackBlock, pageStartBlock, percent: pager.currentPct };
  return reader._v3ReflowAnchor;
}
export async function reflowV3OriginalReader(reader, presentationIsCurrent = null) {
  if (!readerContentReady(reader) || !reader.areaEl?.clientWidth) return;
  const token = reader._v3Token;
  const session = reader._v3Session;
  const generation = session.currentGeneration;
  const sections = reader._v3Sections, settingsOwner = reader._v3SettingsUi;
  const ownsLayout = () => v3HostIsCurrent(reader, token, session, generation) && !reader._v3Closing
    && reader._v3Sections === sections
    && (!presentationIsCurrent || !reader._v3SettingsUi || reader._v3SettingsUi === settingsOwner);
  const isCurrent = () => ownsLayout() && (!presentationIsCurrent || presentationIsCurrent());
  if (!isCurrent()) return;
  // A resize can replace the clip before the settled free-scroll timer fires.
  // Admit only that still-current scroll while its visible locator is measurable.
  reader._v3CommitPendingScroll?.();
  const intentToken = reader._v3IntentToken || 0;
  const layoutNavigation = reader._v3LayoutNavigation;
  const anchor = getV3ReflowAnchor(reader);
  if (!anchor && reader._v3BuildChain) {
    // An active navigation can invalidate the anchor mid-build. Capture its
    // destination only after the existing build has applied that navigation.
    await reader._v3BuildChain;
    if (isCurrent()) return reflowV3OriginalReader(reader, presentationIsCurrent);
    return;
  }
  const block = anchor ? anchor.block : reader.pager.currentBlockIndex();
  const percent = anchor ? anchor.percent : reader.pager.currentPct;
  reader._hideHlPopup();
  const foundQuery = reader._foundQuery;
  clearFoundIn(reader);
  const releaseVeil = beginV3ReaderReflowVeil(reader);
  try {
  const layout = await buildV3ReaderPages(reader, token, sections, ownsLayout);
  // Closing Settings must not leave the still-owned Reader on a provisional
  // page after this reflow has already replaced its old flow.
  if (!layout || !ownsLayout()) return;
  const baseline = { hostToken: token, generation, session, intentToken, navigation: layoutNavigation };
  const destination = () => reflowDestination(baseline, reader._v3LayoutNavigation, reader._v3IntentToken || 0);
  const payload = anchor?.point?.payload;
  if (payload?.image && destination() === "anchor") {
    const flow = reader.pager.flow;
    const ready = waitForEpubImagePosition(flow, sections, payload);
    if (ready) {
      await ready;
      if (reader.pager.flow !== flow || reader._v3ReflowAnchor !== anchor || !ownsLayout()) return;
    }
  }
  // Navigation may complete while waiting on layout or image geometry.
  const latest = reader._v3LayoutNavigation;
  const restore = destination();
  if (restore === "locator") {
    applyV3LocatorResolution(reader, latest.resolution, latest.scrollProgress, latest.terminalResume);
  } else if (restore === "runtime-target") {
    applyV3RuntimeTarget(reader, latest.sectionIndex, latest.targetToken);
  } else if (restore === "anchor") {
    if (applyV3ReflowPoint(reader, anchor?.point)) {
      if (anchor && reader._v3ReflowAnchor === anchor) anchor.scrollTop = reader.pager.scrollMode ? reader.pager.clip.scrollTop : null;
    } else {
      if (reader._v3ReflowAnchor === anchor) reader._v3ReflowAnchor = null;
      suppressV3ProgrammaticScroll(reader, () => {
        // A paragraph can start several spreads before its visible fragment.
        // When we have no text/image point, keep the fraction unless its old
        // start was proven on this spread. Scroll retains its block fallback.
        const useBlock = !anchor?.point?.payload?.image && Number.isSafeInteger(block) && block >= 0
          && (reader.pager.scrollMode || anchor?.pageStartBlock);
        const target = useBlock ? reader.pager.spreadForBlock(block) : Math.round(percent * Math.max(0, layout[1] - 1));
        const [page, total] = reader.pager.jumpTo(target);
        updateV3ReaderPageUI(reader, page, total);
      });
    }
    // Only the quiet period of this completed anchor restoration may admit
    // fresh Android input. A later programmatic jump gets a different timer.
    if (reader.pager.scrollMode) reader._v3ReflowScrollTimer = reader._v3ProgrammaticScrollTimer;
  }
  reader._laidOutWidth = reader.pager.builtWidth;
  buildV3ReaderTocPanel(reader);
  reader._findCorpus = null;
  if (foundQuery) markFoundIn(reader, foundQuery);
  await renderV3HighlightMarks(reader, token, session, generation);
  if (!v3HostIsCurrent(reader, token, session, generation) || reader._v3Closing) return;
  // Row page numbers belong to this layout too. Rebuild in place without a tab
  // switch so selection, opening ownership, scroll and frozen mutation proof stay live.
  // Compatibility waits own their controls; they have no layout rows to refresh.
  if (reader.panelOpen === "bookmarks" && reader._v3BookmarksPanel?.dataset.view === "list") await refreshV3BookmarksPanel(reader);
  else if (reader.panelOpen === "highlights" && reader._v3ContentsUi) buildV3ContentsHighlights(reader, reader.hlPan);
  else if (reader.panelOpen === "find") (reader.buildFindPanel || reader._buildFindPanel)?.call(reader);
  } finally { releaseVeil?.(); }
}
export function jumpV3OriginalReaderBlock(reader, block, flash, match) {
  if (!readerContentReady(reader) || !reader._v3Session || !Number.isSafeInteger(block) || block < 0) return false;
  const target = reader.pager.blockEl(block);
  if (!target || !reader.pager.flow?.contains(target)) return false;
  if (match && (reader._v3LayoutInProgress || !target.contains(match.commonAncestorContainer)
    || !reader.pager.positionForTextRange(match))) return false;
  const sectionIndex = Number(target.closest("section[data-section-index]")?.getAttribute("data-section-index"));
  const href = reader._v3Sections?.[sectionIndex]?.sourceHref;
  // Use the existing resume publication provenance and validation for search as
  // well. A search can land on the same block many times at different offsets.
  const selection = match && href ? v3SelectionFromRange(reader, match, "resume") : null;
  const resolution = selection && selection.payload.href === href
    ? { status: "exact", payload: { sectionIndex, href, start: selection.payload.range.start, end: selection.payload.range.end } }
    : null;
  const departure = v3SemanticNavigationTarget(reader);
  const originCapture = captureV3SemanticOrigin(reader);
  let placed = false;
  suppressV3ProgrammaticScroll(reader, () => {
    const layout = match ? reader.pager.jumpToTextRange(match)
      : reader.pager.scrollMode && typeof reader.pager.scrollToBlock === "function"
      ? reader.pager.scrollToBlock(block)
      : reader.pager.jumpTo(reader.pager.spreadForBlock(block));
    if (!layout) return;
    const [page, total] = layout;
    updateV3ReaderPageUI(reader, page, total);
    placed = true;
  });
  if (!placed) return false;
  const record = v3NavigationRecord(reader, "search");
  if (!record) return false;
  pauseV3SemanticReturnBudget(reader, record, departure);
  reader._v3LayoutNavigation = { hostToken: record.hostToken, session: record.session,
    generation: record.generation, intentToken: record.intent.intentToken,
    ...(resolution ? { kind: "locator", resolution } : { kind: "spread", spread: reader.pager.spread }) };
  if (resolution) getV3ReflowAnchor(reader, resolution, block);
  if (flash) reader._flashBlock?.(block);
  const destination = v3SemanticNavigationTarget(reader, href);
  void originCapture.then((origin) => commitV3SemanticReturn(reader, record, origin, destination)).catch((error) => {
    console.error("GlossTrail: navigation return control failed", error);
  }).finally(() => resumeV3SemanticReturnBudget(reader, record.returnPause));
  // A scroll search is already at a precise offset. Saving at a whole-screen
  // boundary would persist an earlier paragraph despite a successful jump.
  if (match) scheduleV3ReadingPositionSave(reader, record.reason, record.navigationToken, !reader.pager.scrollMode, selection);
  else scheduleV3ReadingPositionSave(reader, record.reason, record.navigationToken, true);
  showV3NavigationChrome(reader, record);
  return true;
}
export function jumpV3ReaderPage(reader, spread) {
  if (!readerContentReady(reader) || !Number.isSafeInteger(spread) || spread < 0 || spread >= reader.pager.total) return false;
  const record = v3NavigationRecord(reader, "page");
  pauseV3SemanticReturnBudget(reader, record);
  const originCapture = captureV3SemanticOrigin(reader);
  suppressV3ProgrammaticScroll(reader, () => {
    const [page, total] = reader.pager.jumpTo(spread);
    updateV3ReaderPageUI(reader, page, total);
  });
  reader._v3LayoutNavigation = { hostToken: record.hostToken, session: record.session, generation: record.generation,
    intentToken: record.intent.intentToken, kind: "spread", spread: reader.pager.spread };
  const destination = v3SemanticNavigationTarget(reader);
  invokeV3UiAction(() => originCapture.then((origin) => commitV3SemanticReturn(reader, record, origin, destination))
    .finally(() => resumeV3SemanticReturnBudget(reader, record.returnPause)));
  scheduleV3ReadingPositionSave(reader, record.reason, record.navigationToken, true);
  showV3NavigationChrome(reader, record);
  return true;
}
export function notifyV3HighlightUi(lifecycle, phase, value) {
  // UI observers never own the admitted ticket or its persistence settlement.
  try {
    const observed = lifecycle?.[phase]?.(value);
    if (observed && typeof observed.then === "function") {
      void Promise.resolve(observed).catch(error => console.error("GlossTrail: highlight UI observer failed", phase, error));
    }
  } catch (error) { console.error("GlossTrail: highlight UI observer failed", phase, error); }
}
export function v3HighlightOperationIsCurrent(reader, operation) {
  const source = reader._v3Projection?.book?.source || reader._v3BookDocument?.source;
  return !!operation && reader.plugin === operation.plugin && reader.plugin?._dataDisposed !== true
    && reader.plugin?._v3WorkspaceId === operation.workspaceId && !reader._v3Closing
    && v3NoteRequestOwner(reader) === reader && reader._v3BookId === operation.state.bookId
    && reader._v3Publication === operation.publication
    && (operation.phase !== "preparing" || !operation.targetKey
      || reader._v3HighlightTargetOperations?.get(operation.targetKey) === operation)
    && JSON.stringify(source) === operation.sourceKey
    && v3HostIsCurrent(reader, operation.state.hostToken, operation.state.session, operation.state.generation);
}
export function v3HighlightFeedbackIsCurrent(reader, operation) {
  return v3HighlightOperationIsCurrent(reader, operation) && reader._v3HighlightOperation === operation
    && (reader._v3ControlsRequest || 0) === operation.controlsRequest
    && (!reader._pendingSel || reader._pendingSel.selectionToken === operation.state.selectionToken);
}
export function beginV3HighlightPreview(reader, annotationId, flow, color, range = null, bufferedSequence = null) {
  if (!flow?.isConnected || flow !== reader.pager?.flow) return null;
  const removing = !range && color === "transparent";
  if (!removing && !V3_HIGHLIGHT_COLORS[color]?.css) return null;
  const previews = reader._v3HighlightPreviews || (reader._v3HighlightPreviews = new Map());
  let clearRangePaint;
  const paintedMarks = new Set();
  const marks = [`[data-obe-v3-highlight=${JSON.stringify(annotationId)}]`];
  if (bufferedSequence !== null) marks.push(`[data-obe-v3-pending-highlight="${bufferedSequence}"]`);
  const selector = marks.join(",");
  if (range) {
    const registry = cssHighlightsOf(reader);
    const HighlightConstructor = nativeHighlightConstructor(reader);
    if (!registry || !HighlightConstructor || !readerRangeInsideFlow(reader, range)) return null;
    const ranges = selectionTextRanges(range);
    if (!ranges.length) return null;
    // The rules are already loaded. Readers sharing a document share each color's
    // registry entry, but each preview owns only the ranges it added.
    const name = `obe-highlight-preflight-${color}`;
    try {
      let highlight = registry.get(name);
      if (highlight) for (const part of ranges) highlight.add(part);
      else registry.set(name, highlight = new HighlightConstructor(...ranges));
      clearRangePaint = () => {
        for (const part of ranges) highlight.delete(part);
        if (!highlight.size && registry.get(name) === highlight) registry.delete(name);
      };
    } catch (error) {
      // A host that cannot draw this optional overlay still saves through the original path.
      console.warn("GlossTrail: could not preview highlight before save", error);
      return null;
    }
  }
  const prior = previews.get(annotationId);
  const state = readerMutationState(reader);
  const plugin = reader.plugin, workspace = plugin?._v3WorkspaceId;
  const source = JSON.stringify((reader._v3Projection?.book || reader._v3BookDocument)?.source);
  let handoff;
  const beforeClose = new Promise(resolve => { handoff = resolve; });
  const preview = { flow, beforeClose, handoff, removing, isCurrent() {
    return reader.plugin === plugin && plugin?._v3WorkspaceId === workspace && !plugin?._dataDisposed
      && !reader._v3Closing && reader._v3BookId === state.bookId && v3NoteRequestOwner(reader) === reader
      && v3HostIsCurrent(reader, state.hostToken, state.session, state.generation)
      && JSON.stringify((reader._v3Projection?.book || reader._v3BookDocument)?.source) === source
      && previews.get(annotationId) === preview && reader.pager?.flow === flow;
  }, paintMarks() {
    if (range || !preview.isCurrent()) return;
    for (const mark of flow.querySelectorAll(selector)) {
      if (paintedMarks.has(mark)) continue;
      mark.setAttribute("data-obe-v3-highlight-preview", color);
      paintedMarks.add(mark);
    }
  }, retire() {
    preview.handoff();
    clearRangePaint?.();
    for (const mark of paintedMarks) mark.removeAttribute("data-obe-v3-highlight-preview");
    paintedMarks.clear();
    if (previews.get(annotationId) === preview) previews.delete(annotationId);
  }, touches(selectedRange) {
    return preview.removing && preview.isCurrent()
      && [...flow.querySelectorAll(selector)].some(mark => selectedRange.intersectsNode(mark));
  }, onPaint(paintedFlow, projection) {
    if (flow !== paintedFlow || !preview.isCurrent()) { preview.retire(); return; }
    if (preview.removed && !flow.querySelector(selector)
      || preview.reconcileAfter !== undefined && reader._v3ProjectionRequest > preview.reconcileAfter
        && reader._v3HighlightPaintProof?.projection === projection) preview.retire();
    else preview.paintMarks();
  } };
  prior?.retire();
  previews.set(annotationId, preview);
  preview.paintMarks();
  return preview;
}
export function applyV3OriginalPopupColor(reader, color) {
  const control = reader._v3BufferedHighlightControl;
  if (control && readerMutationIsCurrent(reader, control.state) && V3_HIGHLIGHT_COLORS[color]) {
    return runV3BufferedHighlightAction(reader, control, { kind: "set-color", color });
  }
  let operation = null, initialState = null;
  try {
  const state = readerMutationState(reader);
  initialState = state;
  const pending = reader._pendingSel;
  const entry = state.editId && (reader._v3NoteControlsSnapshot?.entry?.annotationId === state.editId
    ? reader._v3NoteControlsSnapshot.entry : highlightRowsForView(reader).find(row => row.id === state.editId)?.entry);
  if (!V3_HIGHLIGHT_COLORS[color] || !reader._v3ActionsEnabled || !state.session
    || !readerMutationIsCurrent(reader, state) || (!entry && !pending?.v3Snapshot)) {
    return Promise.resolve({ status: "failed", reason: "stale-target" });
  }
  const key = JSON.stringify([state.bookId, state.hostToken, state.generation,
    state.editId || state.selectionToken, entry?.entryHash, color]);
  const actions = reader._v3PopupColorActions || (reader._v3PopupColorActions = new Map());
  if (actions.has(key)) return actions.get(key);
  if (pending && !pending.annotationId) pending.annotationId = crypto.randomUUID();
  const frozenPending = pending && { ...pending, v3Snapshot: structuredClone(pending.v3Snapshot) };
  const frozenEntry = entry && structuredClone(entry);
  operation = { state, entry: frozenEntry, plugin: reader.plugin, workspaceId: reader.plugin?._v3WorkspaceId,
    publication: reader._v3Publication,
    sourceKey: JSON.stringify(reader._v3Projection?.book?.source || reader._v3BookDocument?.source),
    phase: "preparing", annotationId: entry?.annotationId || pending.annotationId };
  operation.targetKey = JSON.stringify([state.bookId, operation.annotationId]);
  const targets = reader._v3HighlightTargetOperations || (reader._v3HighlightTargetOperations = new Map());
  targets.set(operation.targetKey, operation);
  reader._v3HighlightOperation = operation;
  // Freeze first. A normal popup retirement revokes its controls, not this
  // scope-bound operation; preparing must leave the user's native Range intact.
  reader._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: true });
  operation.controlsRequest = reader._v3ControlsRequest || 0;
  setV3ReaderStatus(reader, "Preparing highlight…");
  if (!entry && frozenPending?.range && state.session.supportsBufferedWrites) {
    operation.preview = beginV3HighlightPreview(reader, operation.annotationId, reader.pager?.flow, color, frozenPending.range);
  }
  operation.onFirstPaint = owner => {
    if (owner === reader) operation.preview?.retire();
  };
  const releaseSelection = () => {
    if (!v3HighlightOperationIsCurrent(reader, operation)) return;
    if (reader._v3PendingSelectionWrite?.selectionToken === state.selectionToken) reader._v3PendingSelectionWrite.paintReady = true;
    if ((!reader._pendingSel || reader._pendingSel.selectionToken === state.selectionToken)
      && frozenPending && v3NativeSelectionMatches(reader, { kind: "epub-text", payload: frozenPending.v3Snapshot.payload })) {
      clearNativeReaderSelection(reader);
      clearReaderSelectionPaint(reader);
    }
    if (reader._pendingSel?.selectionToken === state.selectionToken) reader._pendingSel = null;
  };
  operation.onAccepted = receipt => {
    operation.sequence = receipt.sequence;
    operation.phase = "accepted";
    operation.preview?.handoff();
    releaseSelection();
    if (v3HighlightFeedbackIsCurrent(reader, operation)) setV3ReaderStatus(reader, "Changes waiting to save");
  };
  operation.onDispatched = () => {
    operation.phase = "processing";
    if (v3HighlightFeedbackIsCurrent(reader, operation)) setV3ReaderStatus(reader, "Saving changes…");
  };
  operation.onSettled = result => {
    if (result.ok && result.value.kind === "annotation-created") operation.placement = result.value.placement;
    if (result.ok && result.value.annotationId) operation.annotationId = result.value.annotationId;
    if (result.ok && operation.phase === "processing") releaseSelection();
    operation.phase = result.ok ? "saved" : result.error?.cause?.kind === "superseded" ? "superseded" : "failed";
    if (v3HighlightFeedbackIsCurrent(reader, operation) && result.ok) {
      setV3ReaderStatus(reader, "Highlight saved; display is updating…");
    }
  };
  operation.onPresented = proof => {
    operation.presentation = proof;
    const record = v3BufferedHighlightViews(reader.plugin).get(operation.sequence);
    if (record?.phase === "saved" && !proof && v3HighlightOperationIsCurrent(reader, operation)) {
      if (!record.presentationFailedReaders) record.presentationFailedReaders = new WeakSet();
      record.presentationFailedReaders.add(reader);
    }
    if (operation.phase === "saved" && v3HighlightFeedbackIsCurrent(reader, operation)) {
      setV3ReaderStatus(reader, proof?.paintedIds?.has(operation.annotationId)
        ? operation.placement?.kind === "safe-append"
          ? "Highlight saved at the end; existing Markdown order was kept" : "Highlight saved"
        : "Highlight saved; display could not be confirmed");
    }
  };
  const application = entry
    ? mutateV3OriginalHighlight(reader, state.editId, "set-color", { color, state, entry: frozenEntry, operation })
    : saveV3OriginalSelection(reader, frozenPending, color, false, operation);
  const completion = Promise.resolve(application).then(result => {
    const storedColorConflictAlreadyReported = !!operation.entry && operation.phase === "failed"
      && result?.status === "failed" && result.reason === "conflict" && result.error?.code === "conflict";
    if ((result?.status === "failed" || result?.status === "partial") && result.reason !== "cancelled"
      && !operation.failureReported && !storedColorConflictAlreadyReported && v3HighlightFeedbackIsCurrent(reader, operation)) {
      setV3ReaderStatus(reader, uiResultMessage(result, "Comment could not be saved"));
    }
    return result;
  }, error => {
    console.error("GlossTrail: original popup color action failed", error);
    if (v3HighlightFeedbackIsCurrent(reader, operation)) setV3ReaderStatus(reader, "Comment could not be saved");
    return { status: "failed", reason: "action-failed", error };
  }).finally(() => {
    operation.preview?.retire();
    if (actions.get(key) === completion) actions.delete(key);
    if (targets.get(operation.targetKey) === operation) targets.delete(operation.targetKey);
  });
  actions.set(key, completion);
  return completion;
  } catch (error) {
    console.error("GlossTrail: original popup color preparation failed", error);
    if (operation ? v3HighlightFeedbackIsCurrent(reader, operation) : initialState && readerMutationIsCurrent(reader, initialState)) {
      setV3ReaderStatus(reader, "Comment could not be saved");
    }
    return Promise.resolve({ status: "failed", reason: "action-failed", error });
  }
}
export function v3OriginalResult(result, annotationId, renderStatus) {
  if (!result?.ok) return { status: result?.error?.code === "partial" ? "partial" : "failed",
    annotationId, reason: result?.error?.code || "action-failed", error: result?.error };
  // Persistence and current presentation are separate facts; a committed write is never cancellation.
  return { status: "saved", annotationId, id: annotationId, committed: true, renderStatus, result: result.value };
}
export async function mutateV3OriginalHighlight(view, annotationId, kind, options = {}) {
  const state = options.state || readerMutationState(view);
  const session = state.session;
  const entry = options.entry || highlightRowsForView(view).find((row) => row.id === annotationId)?.entry;
  const operation = options.operation;
  const feedbackIsCurrent = () => (operation ? v3HighlightOperationIsCurrent(view, operation) : readerMutationIsCurrent(view, state))
    && (!options.isCurrent || options.isCurrent());
  if (!session || !entry || !feedbackIsCurrent()) return { status: "failed", reason: "stale-target" };
  const key = `v3-mutation:${state.bookId}:${state.hostToken}:${state.generation}:${state.controlsRequest}:${annotationId}:${kind}:${entry.entryHash}:${options.color || ""}`;
  if (view._inFlight?.has(key)) return view._inFlight.get(key);
  const singleRemoval = options.presentSingleRemoval && kind === "remove-highlight" && !v3EntryHasNote(entry);
  const combinedRemoval = kind === "remove-highlight-and-note";
  const sourceKey = JSON.stringify(view._v3Projection?.book?.source || view._v3BookDocument?.source);
  const isCurrent = singleRemoval && !options.isCurrent ? () => !view._v3Closing && !view.plugin?._dataDisposed
    && view._v3BookId === state.bookId && v3NoteRequestOwner(view) === view
    && v3HostIsCurrent(view, state.hostToken, session, state.generation)
    && JSON.stringify(view._v3Projection?.book?.source || view._v3BookDocument?.source) === sourceKey : feedbackIsCurrent;
  const color = operation && kind === "set-color" && V3_HIGHLIGHT_COLORS[options.color] && options.color;
  let preview, storedAction;
  if (singleRemoval || combinedRemoval || color) {
    const presentation = v3CurrentHighlightPresentation(view);
    storedAction = captureV3StoredActionScope(view, entry, kind, color, presentation);
    const shown = presentation?.projection.entries.find(item => item.annotationId === annotationId);
    if (presentation?.paintedIds.has(annotationId) && shown?.state === "consistent"
      && shown.entryHash === entry.entryHash && v3SameSelector(shown.locator, entry.locator)) {
      preview = beginV3HighlightPreview(view, annotationId, view.pager?.flow, color || "transparent");
      if (operation) operation.preview = preview;
    }
  }
  const run = async () => {
    // The guarded writer checks the painted Book and target Markdown unit before
    // changing either asset. Combined deletion / untrusted controls still re-query.
    const localColorReceipt = color ? storedAction : null;
    const current = storedAction ? { ok: true, value: storedAction }
      : await readCurrentV3Entry(session, entry, "v3-original-action-query");
    if (!isCurrent()) return { status: "failed", reason: "stale-target" };
    if (!current.ok) {
      console.warn("GlossTrail: V3 highlight action rejected", { phase: "fresh-entry", code: current.error.code,
        operation: kind, bookId: state.bookId, annotationId, generation: state.generation });
      return v3OriginalResult(current, annotationId);
    }
    const live = current.value.entry;
    // The menu/editor captured this Markdown unit. Never refresh its hash to overwrite an external edit.
    const removalTargetMatches = kind === "remove-highlight" || kind === "remove-highlight-and-note"
      ? v3RemovalTargetMatches(entry, live, kind === "remove-highlight-and-note")
      : !!entry.entryHash && live.entryHash === entry.entryHash && v3SameSelector(entry.locator, live.locator);
    if (!removalTargetMatches) {
      console.warn("GlossTrail: V3 highlight action rejected", { phase: "fresh-entry", code: "conflict",
        operation: kind, bookId: state.bookId, annotationId, generation: state.generation,
        hashMatch: !!entry.entryHash && live.entryHash === entry.entryHash,
        selectorMatch: v3SameSelector(entry.locator, live.locator) });
      return { status: "failed", annotationId, reason: "conflict" };
    }
    let intent;
    if (kind === "set-color") {
      if (!V3_HIGHLIGHT_COLORS[options.color]) return { status: "failed", reason: "invalid-color" };
      intent = localColorReceipt?.intent || { kind, bookId: state.bookId, annotationId, color: options.color,
        expectedRevision: current.value.projection.book.revision };
    } else {
      if (kind === "remove-highlight" && v3EntryHasNote(live)
        || kind === "remove-highlight-and-note" && !v3EntryHasNote(live)
        || kind === "remove-note" && !v3EntryHasNote(live)) return { status: "failed", reason: "conflict" };
      intent = storedAction?.intent || { kind, bookId: state.bookId, annotationId, expectedEntryHash: entry.entryHash,
        ...(kind === "remove-highlight-and-note" ? { confirmed: true } : {}) };
    }
    const removedNoteRecovery = kind === "remove-note" ? captureV3RemovedNoteRecovery(view, session, live) : null;
    // Before dispatch a newer interaction can still withdraw a slow popup deletion.
    // After dispatch only the host/source fence governs reconciliation of the real write.
    if (!isCurrent() || singleRemoval && !storedAction
      && (view._editHlId && view._editHlId !== annotationId
        || view._pendingSel && view._pendingSel.selectionToken !== state.selectionToken)) {
      return { status: "failed", reason: "stale-target" };
    }
    const removalDisplay = options.presentSingleRemoval ? captureV3SingleRemovalDisplay(view, entry, isCurrent) : null;
    const lifecycle = operation || (preview?.removing ? { onSettled(result) {
      preview.handoff();
      const receipt = result?.ok && result.value;
      if (receipt?.kind === "annotation-removed" && receipt.bookId === state.bookId && receipt.annotationId === annotationId) {
        preview.removed = true;
        removalDisplay?.onSettled(result);
        preview.onPaint(view.pager?.flow, view._v3Projection);
      }
    } } : removalDisplay);
    const result = await applyV3Mutation(view, session, intent, "v3-original-" + kind, undefined,
      singleRemoval ? feedbackIsCurrent : options.isCurrent || null,
      options.isCurrent || null, removedNoteRecovery, null, null, lifecycle, localColorReceipt);
    if (preview?.removing) preview.handoff(); // Also covers a dispatch that threw before onSettled.
    if (!result.ok && result.error?.cause?.kind !== "superseded"
      && (preview?.removing || operation?.sequence !== undefined) && isCurrent()) {
      // A failed response can follow a durable write (including a tombstone).
      // Converge on a fresh projection, not a guessed rollback from the error code.
      if (preview?.removing) preview.reconcileAfter = view._v3ProjectionRequest || 0;
      try { await refreshV3MutationProjection(view, state.hostToken, session, isCurrent); }
      catch (error) { console.error("GlossTrail: could not reconcile highlight display", error); }
    }
    if (operation) {
      const renderStatus = !isCurrent() ? "stale" : operation.presentation?.paintedIds?.has(annotationId)
        ? "rendered" : operation.presentation === null ? "failed" : "deferred";
      return v3OriginalResult(result, annotationId, renderStatus);
    }
    if (result.ok && kind === "set-color" && readerMutationIsCurrent(view, state)) {
      clearNativeReaderSelection(view);
      clearReaderSelectionPaint(view);
      if (view._v3NeedsHighlightPaint) await renderV3HighlightMarks(view, state.hostToken, session, state.generation);
    }
    if (!result.ok) return v3OriginalResult(result, annotationId);
    const currentHost = isCurrent() && (!operation || v3HighlightFeedbackIsCurrent(view, operation));
    const markerConfirmed = kind === "set-color"
      ? view._v3PaintedAnnotationIds?.has(annotationId) === true
      : kind === "remove-note"
        ? view._v3Projection?.entries?.some((item) => item.annotationId === annotationId && item.state === "consistent" && !v3EntryHasNote(item)) === true
        : !view._v3Projection?.entries?.some((item) => item.annotationId === annotationId);
    const awaitingPaint = preview?.removed && preview.isCurrent() && view._v3NeedsHighlightPaint;
    const renderStatus = !currentHost ? "stale" : awaitingPaint ? "deferred"
      : markerConfirmed && !view._v3QueryError ? "rendered" : "failed";
    if (currentHost && feedbackIsCurrent() && renderStatus === "failed") setV3ReaderStatus(view, "Highlight is incomplete: the current page marker could not be confirmed");
    if (currentHost && renderStatus === "rendered") {
      if (kind !== "set-color" && !singleRemoval) view._hideHlPopup();
      if (kind !== "set-color" && kind !== "remove-note") clearV3Draft(view, "note", state.bookId, annotationId);
    }
    return v3OriginalResult(result, annotationId, renderStatus);
  };
  return viewInFlight(view, key, () => run().finally(() => {
    if (preview && (!preview.isCurrent() || !preview.removed && preview.reconcileAfter === undefined)) preview.retire();
  }));
}
export function v3NoteRequestOwner(reader) {
  if (reader instanceof Modal) return reader.plugin?._openReaderModal || null;
  return reader?.leaf ? reader.leaf.view : reader;
}
export function beginV3NoteRequest(reader, target = {}) {
  const session = reader?._v3Session;
  const bookId = target.bookId || reader?._v3BookId;
  const owner = v3NoteRequestOwner(reader);
  if (!session || !bookId || owner !== reader || reader._v3Closing
    || reader.plugin?._dataDisposed === true
    || !v3HostIsCurrent(reader, reader._v3Token, session, session.currentGeneration)) return null;
  const selector = target.locator ?? target.selector ?? target.v3Snapshot ?? null;
  const request = Object.freeze({
    bookId, annotationId: target.annotationId ?? null,
    expectedEntryHash: target.expectedEntryHash ?? target.entryHash ?? null,
    selectorKey: selector === null ? null : JSON.stringify(selector),
    selectionToken: target.selectionToken ?? null,
    selectionIntent: reader._v3IntentToken, workspaceId: reader.plugin?._v3WorkspaceId,
    selectionUi: reader._readerUi, overlayEpoch: reader._readerUi?.overlayEpoch,
    reader, plugin: reader.plugin, session, hostToken: reader._v3Token,
    generation: session.currentGeneration, owner,
  });
  reader._v3NoteRequest = request;
  return request;
}
export function v3NoteRequestIsCurrent(reader, request) {
  return !!request && reader?._v3NoteRequest === request && request.reader === reader
    && request.plugin === reader.plugin && request.owner === reader && v3NoteRequestOwner(reader) === request.owner
    && !reader._v3Closing && reader.plugin?._dataDisposed !== true && reader._v3BookId === request.bookId
    && (!request.annotationId || !reader._editHlId || reader._editHlId === request.annotationId)
    && (!reader._pendingSel || reader._pendingSel.selectionToken === request.selectionToken)
    && (!request.selectionToken || (reader._v3IntentToken === request.selectionIntent
      && reader.plugin?._v3WorkspaceId === request.workspaceId
      // Natural popup retirement keeps the request. A later overlay claim
      // takes precedence even when the user has already dismissed it.
      && reader._readerUi === request.selectionUi && reader._readerUi?.overlayEpoch === request.overlayEpoch))
    && v3HostIsCurrent(reader, request.hostToken, request.session, request.generation);
}
export function v3NoteRequestForTarget(reader, request, annotationId = request?.annotationId, locator = null, expectedEntryHash = request?.expectedEntryHash) {
  if (!v3NoteRequestIsCurrent(reader, request) || typeof annotationId !== "string" || !annotationId) return null;
  const updated = Object.freeze({ ...request, annotationId, expectedEntryHash,
    ...(locator === null ? {} : { selectorKey: JSON.stringify(locator) }) });
  reader._v3NoteRequest = updated;
  return updated;
}
export function captureV3NoteOpening(reader, entry) {
  if (!isV3ReaderMode(reader)) return null;
  const controls = reader._v3NoteControlsSnapshot;
  if (!controls) return null;
  if (!entry || !readerMutationIsCurrent(reader, controls.state)
    || reader._editHlId !== controls.entry.annotationId || reader._pendingSel
    || reader.plugin?._v3WorkspaceId !== controls.workspaceId
    || entry.annotationId !== controls.entry.annotationId || entry.entryHash !== controls.entry.entryHash
    || JSON.stringify(entry.locator) !== JSON.stringify(controls.entry.locator)) return false;
  // Capture before our own hide retires controls. The Note request then owns the
  // handoff; a later controls/selection intent still revokes it irreversibly.
  const request = beginV3NoteRequest(reader, { bookId: controls.projection.book.bookId,
    annotationId: controls.entry.annotationId, expectedEntryHash: controls.entry.entryHash, locator: controls.entry.locator });
  return request ? { entry: controls.entry, projection: controls.projection, request } : false;
}
export async function openV3OriginalNote(view, entry, openingIsCurrent = null, noteOpening = null) {
  const session = view._v3Session;
  if (!entry || !session || view._v3Closing || !entry.entryHash || openingIsCurrent && !openingIsCurrent()) return false;
  const request = noteOpening?.request || beginV3NoteRequest(view, { bookId: view._v3BookId, annotationId: entry.annotationId,
    expectedEntryHash: entry.entryHash, locator: entry.locator });
  if (!v3NoteRequestIsCurrent(view, request)) return false;
  const retry = v3HighlightRetryMap(view).get(request.annotationId);
  if (retry && !view._v3PaintedAnnotationIds?.has(request.annotationId)) {
    return retryV3HighlightCreation(view, { ...retry, addNote: true }, request);
  }
  if (noteOpening) return openV3NoteEditor(view, noteOpening.entry, noteOpening.projection, null, request);
  let current;
  try { current = await readCurrentV3Entry(session, request, "v3-original-note-query"); }
  catch (error) {
    console.error("GlossTrail: original note query failed", error);
    if (v3NoteRequestIsCurrent(view, request)) setV3ReaderStatus(view, "Could not refresh highlights: {0}", error?.message || "failed");
    return false;
  }
  if (!v3NoteRequestIsCurrent(view, request) || openingIsCurrent && !openingIsCurrent()) return false;
  if (!current.ok || current.value.entry.entryHash !== request.expectedEntryHash
    || JSON.stringify(current.value.entry.locator) !== request.selectorKey) {
    setV3ReaderStatus(view, "Note changed externally; your draft was not saved");
    return false;
  }
  return openV3NoteEditor(view, current.value.entry, current.value.projection, null, request);
}
export async function saveV3OriginalSelection(view, pending, color, addNote = false, operation = null) {
  const state = operation?.state || readerMutationState(view);
  const session = state.session;
  const isCurrent = () => operation ? v3HighlightOperationIsCurrent(view, operation) : readerMutationIsCurrent(view, state);
  if (!pending?.v3Snapshot || !session || !view._v3ActionsEnabled || pending.v3BookId !== state.bookId
    || pending.v3HostToken !== state.hostToken || pending.v3Session !== session
    || pending.sessionGeneration !== state.generation || !isCurrent()) return { status: "failed", reason: "stale-selection" };
  view._v3PendingSelectionWrite = { selectionToken: pending.selectionToken, paintReady: false };
  return viewInFlight(view, `v3-selection:${pending.selectionToken}`, async () => {
    let noteRequest = null;
    try {
      const annotationId = pending.annotationId || (pending.annotationId = crypto.randomUUID());
      if (addNote) {
        noteRequest = beginV3NoteRequest(view, { bookId: state.bookId, annotationId,
          selectionToken: pending.selectionToken, v3Snapshot: pending.v3Snapshot });
        if (!v3NoteRequestIsCurrent(view, noteRequest)) return { status: "failed", reason: "stale-selection" };
      }
      const retry = v3HighlightRetryMap(view).get(annotationId);
      if (retry) {
        view._v3PendingSelectionWrite.paintReady = true;
        if (!operation) clearNativeReaderSelection(view);
        notifyV3HighlightUi(operation, "onDispatched", undefined);
        const completed = await retryV3HighlightCreation(view, { ...retry, addNote: retry.addNote || addNote }, noteRequest);
        const committed = retry.retryReason === "incomplete" || completed;
        if (operation) {
          operation.phase = committed ? "saved" : "failed";
          notifyV3HighlightUi(operation, "onPresented", v3CurrentHighlightPresentation(view));
        }
        return { status: committed ? "saved" : "failed", annotationId, committed,
          renderStatus: !isCurrent() ? "stale" : completed ? "rendered" : "failed" };
      }
      const captured = await session.captureLocator(pending.v3Snapshot, g2Context("v3-original-selection-capture"));
      if (!isCurrent() || noteRequest && !v3NoteRequestIsCurrent(view, noteRequest)) return { status: "failed", reason: "stale-selection" };
      if (!captured.ok || captured.value.kind !== "epub-text") return v3OriginalResult(captured, annotationId);
      if (addNote) {
        noteRequest = v3NoteRequestForTarget(view, noteRequest, annotationId, captured.value, null);
        if (!noteRequest) return { status: "failed", reason: "stale-selection" };
      }
      const committed = view._v3Projection?.book || view._v3BookDocument;
      const queried = session.supportsBufferedWrites && committed
        ? { ok: true, value: { book: { revision: committed.revision, source: { ...committed.source } } } }
        : await session.queryBook(g2Context("v3-original-create-query"));
      if (!isCurrent() || noteRequest && !v3NoteRequestIsCurrent(view, noteRequest)) {
        return { status: "failed", reason: "stale-selection" };
      }
      if (!queried.ok) return v3OriginalResult(queried, annotationId);
      const sectionIndex = view._v3Sections.findIndex((section) => section.sourceHref === captured.value.payload.href);
      const nav = view._v3NavigationEntries.find((item) => item.sectionIndex === sectionIndex && item.availability === "available");
      const chapter = nav?.isSectionFallback && sectionIndex >= 0
        ? uiText("Section {0} (no chapter title in this book)", sectionIndex + 1) : nav?.label;
      const intent = { kind: "create-highlight", bookId: state.bookId, annotationId,
        expectedRevision: queried.value.book.revision, expectedSource: queried.value.book.source,
        locator: captured.value, sectionPath: chapter ? [chapter] : [], color };
      const result = await applyV3Mutation(view, session, intent, "v3-original-create-highlight", undefined,
        addNote ? () => v3NoteRequestIsCurrent(view, noteRequest) : null, null, null, null, { pending }, operation);
      if (!result.ok) {
        if (!addNote || v3NoteRequestIsCurrent(view, noteRequest)) {
          retainV3HighlightRetry(view, { ...intent, addNote,
            ...(addNote && noteRequest?.selectionToken ? { selectionToken: noteRequest.selectionToken } : {}) }, "failed");
        }
        return v3OriginalResult(result, annotationId);
      }
      const committedId = result.value.annotationId;
      const committedIntent = { ...intent, annotationId: committedId };
      pending.annotationId = committedId;
      if (committedId !== annotationId) clearV3HighlightRetry(view, annotationId);
      if (operation) {
        const rendered = operation.presentation?.paintedIds?.has(committedId) === true;
        if (rendered) clearV3HighlightRetry(view, committedId);
        else if (operation.presentation === null && v3HighlightFeedbackIsCurrent(view, operation)) {
          retainV3HighlightRetry(view, { ...committedIntent, addNote: false }, "incomplete");
        }
        return v3OriginalResult(result, committedId, !isCurrent() ? "stale"
          : rendered ? "rendered" : operation.presentation === null ? "failed" : "deferred");
      }
      // Saving can dismiss the popup. A note has its own lifetime from this point on.
      const stale = () => v3OriginalResult(result, committedId, "stale");
      const active = () => addNote ? v3NoteRequestIsCurrent(view, noteRequest) : isCurrent();
      if (!active()) return stale();
      if (addNote) {
        const hash = result.value.entryHash;
        if (!hash) return stale();
        noteRequest = v3NoteRequestForTarget(view, noteRequest, committedId, null, hash);
        if (!noteRequest) return stale();
      }
      const writer = view._v3PendingSelectionWrite;
      const ownsSelection = writer?.selectionToken === pending.selectionToken;
      if (session.supportsBufferedWrites) {
        if (!ownsSelection) return stale();
        const live = view._pendingSel;
        if (live && live.selectionToken !== pending.selectionToken) return stale();
        const native = view.areaEl?.ownerDocument?.getSelection?.();
        if (native && !native.isCollapsed && !v3NativeSelectionMatches(view, intent.locator)) return stale();
      }
      const requiresPaint = view._v3NeedsHighlightPaint === true;
      if (ownsSelection) writer.paintReady = true;
      clearNativeReaderSelection(view);
      clearReaderSelectionPaint(view);
      const painted = requiresPaint
        ? await renderV3HighlightMarks(view, state.hostToken, session, state.generation)
        : view._v3PaintedAnnotationIds;
      if (!active()) return stale();
      const entry = view._v3Projection?.entries?.find(item => item.annotationId === committedId);
      const status = committedHighlightStatus(entry, !view._v3QueryError && painted?.has(committedId), addNote ? noteRequest : null);
      if (status === "incomplete") {
        retainV3HighlightRetry(view, { ...committedIntent, addNote,
          ...(addNote ? { committedEntryHash: noteRequest.expectedEntryHash, selectionToken: noteRequest.selectionToken } : {}) }, "incomplete");
        setV3ReaderStatus(view, "Highlight is incomplete: the current page marker could not be confirmed");
        return v3OriginalResult(result, committedId, "failed");
      }
      clearV3HighlightRetry(view, committedId);
      if (status === "changed") {
        setV3ReaderStatus(view, "Note changed externally; your draft was not saved");
        return v3OriginalResult(result, committedId, "stale");
      }
      setV3ReaderStatus(view, result.value.placement?.kind === "safe-append"
        ? "Highlight saved at the end; existing Markdown order was kept" : "Highlight saved");
      if (addNote) {
        view._hideHlPopup();
        openV3NoteEditor(view, entry, view._v3Projection, null, noteRequest);
      }
      return v3OriginalResult(result, committedId, "rendered");
    } catch (error) {
      console.error("GlossTrail: original selection action failed", error);
      if (isCurrent() && (!operation || v3HighlightFeedbackIsCurrent(view, operation))
        && (!noteRequest || v3NoteRequestIsCurrent(view, noteRequest))) {
        setV3ReaderStatus(view, "Could not save change: {0}", error?.message || "failed");
      }
      return { status: "failed", reason: "action-failed", error };
    } finally {
      if (view._v3PendingSelectionWrite?.selectionToken === pending.selectionToken) view._v3PendingSelectionWrite = null;
    }
  });
}
export function v3ReaderSources(reader) {
  const plugin = reader.plugin;
  const sources = new Set();
  const addSource = (source) => { if (source) sources.add(source); };
  const addHost = (host) => {
    addSource(host?._readerUiSource);
    addSource(host?.leaf?._readerUiSource);
    addSource(host?._v3Loading?.source);
  };
  const addTarget = (target) => { addHost(target); addHost(target?.view); };
  addHost(reader);
  for (const host of plugin._g2Readers || []) addHost(host);
  addHost(plugin._openReaderModal);
  addTarget(plugin._v3OrdinaryOpening?.target);
  addTarget(plugin._v3ReaderLoading?.target);
  addSource(plugin._v3ReaderLoading?.source);
  plugin.app?.workspace?.iterateAllLeaves?.(addTarget);
  return sources;
}
export function captureV3ReaderSourceRetirement(reader) {
  const sources = v3ReaderSources(reader), focus = new Set();
  const roots = [reader.contentEl, reader.containerEl, reader.modalEl];
  const owned = (node) => node && roots.some((root) => root?.contains?.(node));
  for (const source of sources) if (owned(source.focus)) focus.add(source.focus);
  const active = reader.contentEl?.ownerDocument?.activeElement;
  if (owned(active)) focus.add(active);
  return { sources, focus };
}
export function retireV3ReaderSources(reader, retirement) {
  // UI disposal detaches focus nodes. Preserve their identity, and include sources
  // created while accepted position saves were draining, without a reverse registry.
  const sources = new Set([...(retirement?.sources || []), ...v3ReaderSources(reader)]);
  for (const source of sources) {
    if (source.view === reader || source.leaf === reader.leaf && source.leaf?.view === reader) {
      source.view = null;
      source.leaf = null;
      source.focus = null;
    } else if (retirement?.focus.has(source.focus)) {
      source.focus = null;
    }
  }
}
export function captureV3ReaderSource(plugin) {
  const leaf = plugin.app?.workspace?.activeLeaf;
  const focus = leaf?.view?.containerEl?.ownerDocument?.activeElement
    || plugin.app?.workspace?.containerEl?.ownerDocument?.activeElement
    || plugin._openReaderModal?.contentEl?.ownerDocument?.activeElement;
  return leaf ? { leaf, view: leaf.view, focus } : null;
}
export function releaseV3ReaderOverlay(reader, kind, restoreFocus = true) {
  const overlay = reader._readerUiOverlay;
  if (!overlay || kind && overlay.kind !== kind) return;
  reader._readerUiOverlay = null;
  if (overlay.root === reader.findPan) { reader._v3FindSheet?.dispose(); reader._v3FindSheet = null; }
  reader._v3Keyboard?.overlayChanged();
  const selection = selOf(reader.areaEl);
  const foreignRange = selection && !selection.isCollapsed && selection.rangeCount
    && !reader.contentEl.contains(selection.anchorNode) && !overlay.root.contains(selection.anchorNode);
  // Closing an async editor must not collapse a selection the user has since
  // moved into a different editor merely to restore a now-obsolete entry focus.
  reader._readerUi?.releaseOverlay(overlay.id, restoreFocus && !foreignRange, overlay.kind === "note");
  // V3 rebuilds results from the preserved input on every opening. Drop hidden rows
  // and their navigation handlers, but leave the query and timed in-text highlight intact.
  if (reader.findPan && overlay.root === reader.findPan && reader._readerUiOverlay?.root !== reader.findPan) {
    reader.findPan.querySelector(".obe-toc-list")?.replaceChildren();
  }
  reader.plugin._v3LocalStats?.host.refresh();
}
export function prepareV3ReaderOverlay(reader) {
  const overlay = reader._readerUiOverlay;
  if (overlay && overlay.dismiss() === false) return false;
  reader._readerUi?.closeMenu();
  if (!reader._readerUiOverlay && reader.hlPopup?.classList.contains("obe-hl-popup-on")) {
    reader._hideHlPopup({ clearNativeSelection: false });
  }
  return !reader._readerUiOverlay;
}
export function claimV3ReaderOverlay(reader, root, dismiss, kind, forceClose = dismiss, requestedReturnFocus = null) {
  if (!reader._readerUi) return true;
  reader._v3Keyboard?.prepare();
  const returnFocus = requestedReturnFocus || (kind === "page" ? reader._readerUi.positionButton : reader._readerUi.menuButton);
  const id = reader._readerUi.claimOverlay(root, dismiss, returnFocus);
  if (id === null) return false;
  reader._readerUiOverlay = { id, root, dismiss, forceClose, kind };
  reader._v3Keyboard?.overlayChanged();
  reader.plugin._v3LocalStats?.host.refresh();
  return true;
}
export const V3_READER_HOST_SURFACES = new WeakMap();
export function syncV3ReaderHostSurface(reader, background) {
  if (!isV3ReaderMode(reader) || reader._v3Closing || reader.leaf && reader.leaf.view !== reader) return;
  const host = reader.containerEl;
  if (!host) return;
  if (reader._v3HostSurface?.host !== host) releaseV3ReaderHostSurface(reader);
  let surface = V3_READER_HOST_SURFACES.get(host);
  if (surface?.reader !== reader) {
    // A replacement view inherits the original baseline, not its predecessor's paint.
    surface = { reader, host, hadClass: surface?.hadClass ?? host.classList.contains("obe-reader-host-surface"),
      value: surface?.value ?? host.style.getPropertyValue("--obe-reader-host-bg"),
      priority: surface?.priority ?? host.style.getPropertyPriority("--obe-reader-host-bg") };
    V3_READER_HOST_SURFACES.set(host, surface);
  }
  reader._v3HostSurface = surface;
  host.classList.add("obe-reader-host-surface");
  host.style.setProperty("--obe-reader-host-bg", background);
  surface.background = background;
}
export function releaseV3ReaderHostSurface(reader) {
  const surface = reader._v3HostSurface;
  reader._v3HostSurface = null;
  if (!surface || V3_READER_HOST_SURFACES.get(surface.host) !== surface) return;
  V3_READER_HOST_SURFACES.delete(surface.host);
  surface.host.classList.toggle("obe-reader-host-surface", surface.hadClass);
  if (surface.host.style.getPropertyValue("--obe-reader-host-bg") !== surface.background
    || surface.host.style.getPropertyPriority("--obe-reader-host-bg")) return;
  if (surface.value) surface.host.style.setProperty("--obe-reader-host-bg", surface.value, surface.priority);
  else surface.host.style.removeProperty("--obe-reader-host-bg");
}
export function showV3NavigationChrome(reader, owner) {
  if (!owner || reader._v3Closing || reader._readerUiCloseRequest || reader._v3HostClosePromise
    || reader.plugin?._dataDisposed || !v3HostIsCurrent(reader, owner.hostToken, owner.session, owner.generation)
    || !v3IntentIsCurrent(reader, owner.intent)) return;
  reader._readerUi?.setVisible(true);
}
export function disposeV3ReaderReflowVeil(reader, owner = reader._v3ReflowVeil) {
  if (!owner) return;
  // A retired task must never remove a newer host's veil through mutable view state.
  owner.veil.remove();
  if (reader._veil === owner.veil) reader._veil = null;
  if (reader._v3ReflowVeil === owner) reader._v3ReflowVeil = null;
  if (owner.area && (!reader._veil || reader._v3ReflowVeil?.area !== owner.area)) {
    owner.area.classList.remove("obe-veiled");
  }
}
export function beginV3ReaderReflowVeil(reader) {
  if (!reader._v3Mobile || !isV3ReaderMode(reader)) return null;
  const area = reader.areaEl, host = area?.parentElement, root = reader.contentEl;
  if (!host) return null;
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  let owner = reader._v3ReflowVeil;
  if (!owner || owner.area !== area || owner.host !== host || owner.root !== root || owner.token !== token
    || owner.session !== session || owner.generation !== generation || owner.veil.parentElement !== host) {
    disposeV3ReaderReflowVeil(reader, owner);
    veil.show(reader);
    owner = { area, host, root, token, session, generation, veil: reader._veil, pending: 0 };
    reader._v3ReflowVeil = owner;
  }
  // Builds are serialized, but their callers still restore/paint after each build.
  // Keep the opaque host-local veil until every overlapping reflow has settled.
  owner.pending++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--owner.pending === 0) disposeV3ReaderReflowVeil(reader, owner);
  };
}
export function disposeV3ReaderUi(reader) {
  for (const preview of reader._v3HighlightPreviews?.values() || []) preview.retire();
  reader._v3StatsDetach?.(); reader._v3StatsDetach = null;
  disposeV3ReaderReflowVeil(reader);
  const systemBars = reader._v3SystemBars;
  reader._v3SystemBars = null;
  reader._v3HiddenPageFrame = null;
  systemBars?.dispose();
  reader._v3FindSheet?.dispose(); reader._v3FindSheet = null;
  reader._v3Keyboard?.dispose();
  const ui = reader._readerUi;
  const overlay = reader._readerUiOverlay;
  reader._readerUiCloseRequest = null;
  reader._readerUiOverlay = null;
  reader._v3ChapterProgress = null;
  reader._v3BookmarkRead?.controller.abort();
  reader._v3BookmarkRead = null;
  reader._v3BookmarkMenuRead?.controller.abort();
  reader._v3BookmarkMenuRead = null;
  reader._v3BookmarkObservation = null;
  reader._v3BookmarkMenuLoading = false;
  reader._v3BookmarkSnapshot = null;
  reader._v3ContentsBookmarkRows = null;
  reader._v3BookmarkSourceAvailable = false;
  reader._v3ContentsDetail = null;
  window.clearTimeout(reader._findTimer);
  reader._findOpening = null;
  reader._v3BookmarkLayout = null;
  if (overlay) ui?.releaseOverlay(overlay.id, false);
  try { overlay?.forceClose(); }
  finally {
    try { reader._v3ContentsUi?.dispose(); }
    finally {
      reader._v3ContentsUi = null;
      reader._v3ContentsOwner = null;
      reader._v3ContentsOpening = null;
      reader._v3BookmarksPanel?.remove();
      reader._v3BookmarksPanel = null;
      if (reader._v3Closing) reader._v3ContentsStates?.clear();
      try { ui?.dispose(); }
      finally { reader._readerUi = null; releaseV3ReaderHostSurface(reader); }
    }
  }
}
export function syncV3ReaderPopup(reader) {
  if (!reader._readerUi) return true;
  if (reader._readerUiCloseRequest || reader._readerUiOverlay) return false;
  // The single reused selection/context popup is not a backdrop panel. Keeping
  // it out of the primary layer lets another highlight replace its target while
  // the original selection handlers continue to consume outside-selection taps.
  reader._readerUi.setVisible(false);
  return true;
}
export function openV3ReaderSettings(reader) {
  if (!prepareV3ReaderOverlay(reader)) return;
  reader._hideHlPopup();
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  let ui;
  const current = () => reader._v3SettingsUi === ui && !reader._v3Closing
    && v3HostIsCurrent(reader, token, session, generation);
  const dispose = (restoreFocus = false) => {
    ui?.dispose();
    if (reader._v3SettingsUi !== ui) return;
    reader._v3SettingsUi = null;
    releaseV3ReaderOverlay(reader, "settings", restoreFocus);
  };
  ui = createReaderSettingsUi({
    root: reader.contentEl,
    getPreferences: () => reader.plugin.settings,
    getLayoutState: () => ({ actualColumns: reader.pager?.cols, widthMatchesAuto: reader.pager?.widthMatchesAuto,
      pageReady: !!reader.pager?.total && !reader._v3LayoutInProgress }),
    isCurrent: current,
    uiText,
    icon: v3ReaderIcon,
    applyPreferences: async (patch) => {
      if (!current()) throw new Error("reader-settings-owner-changed");
      const settings = reader.plugin.settings;
      const allowed = new Set(READER_STYLE_KEYS);
      if (Object.keys(patch).some((key) => !allowed.has(key))) throw new Error("invalid-reader-settings-patch");
      const reflow = Object.keys(patch).some((key) => READER_STYLE_KEYS.includes(key) && key !== "theme" && key !== "einkMode");
      // Capture on the old geometry, before applying the preference. If navigation
      // retired the anchor during another build, wait for its destination first.
      while (reflow && !getV3ReflowAnchor(reader) && reader._v3BuildChain) {
        await reader._v3BuildChain;
        if (!current()) throw new Error("reader-settings-owner-changed");
      }
      Object.assign(settings, patch);
      reader.applyVars?.(); reader._applyTheme?.();
      applyReaderOverlayTheme(ui.element, resolveReaderTheme(settings));
      // Persist and lay out immediately through the existing writer/build queue;
      // neither path records a navigation intent or saves a reading position.
      const saving = reader.plugin.saveAll(patch);
      // A failed save must not expose Retry while its already-started layout
      // still owns the page: a second attempt would capture an unstable origin.
      const settled = await Promise.allSettled([saving, reflow ? reflowV3OriginalReader(reader, current) : Promise.resolve()]);
      const failure = settled.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      if (current()) ui.refresh();
    },
    onClosed: () => dispose(true),
  });
  reader._v3SettingsUi = ui;
  applyReaderOverlayTheme(ui.element, resolveReaderTheme(reader.plugin.settings));
  if (!claimV3ReaderOverlay(reader, ui.element, () => ui.requestClose(), "settings", () => dispose(false))) {
    dispose(false); return;
  }
  if (!ui.show(reader._readerUi?.menuButton)) dispose(false);
}
export function openV3BookNotePreview(reader, reference) {
  const target = reader.pager?.flow && findEpubNotePreviewTarget(reader.pager.flow, reference);
  if (!target) { setV3ReaderStatus(reader, "Note target unavailable"); return; }
  if (!prepareV3ReaderOverlay(reader)) return;
  reader._hideHlPopup();
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  let ui;
  const current = () => reader._v3NotePreview === ui && !reader._v3Closing && v3HostIsCurrent(reader, token, session, generation);
  const dispose = () => {
    ui?.dispose();
    if (reader._v3NotePreview !== ui) return;
    reader._v3NotePreview = null;
    // The preview restores the actual reference, not the Reader menu button.
    releaseV3ReaderOverlay(reader, "book-note", false);
  };
  ui = createEpubNotePreviewUi({ root: reader.contentEl, target,
    getPreferences: () => reader.plugin.settings, isCurrent: current, uiText, icon: v3ReaderIcon,
    navigate: (targetToken) => navigateV3RuntimeTarget(reader, targetToken, true), onClosed: dispose });
  reader._v3NotePreview = ui;
  applyReaderOverlayTheme(ui.element, resolveReaderTheme(reader.plugin.settings));
  if (!claimV3ReaderOverlay(reader, ui.element, () => ui.requestClose(), "book-note", dispose)) { dispose(); return; }
  if (!ui.show(reference)) dispose();
}
export function openV3ReaderPageDialog(reader) {
  if (!reader.pager?.total || !prepareV3ReaderOverlay(reader)) return;
  const modal = new GoToPageModal(reader.app, reader.pager.total, reader.pager.spread,
    (page) => jumpV3ReaderPage(reader, page - 1));
  const close = modal.onClose.bind(modal);
  modal.onClose = () => { try { close(); } finally { releaseV3ReaderOverlay(reader, "page"); } };
  if (claimV3ReaderOverlay(reader, modal.modalEl, () => { modal.close(); return true; }, "page")) modal.open();
}
export function openV3ReaderImage(reader, image, trigger = reader._readerUi?.menuButton) {
  if (!prepareV3ReaderOverlay(reader)) return;
  reader._hideHlPopup();
  // A plain IMG cannot receive focus. Keep the actual Reader entry reachable
  // when closing a viewer opened from an unlinked image.
  reader._readerUi?.setVisible(true);
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  let ui;
  const current = () => reader._v3ImageViewer === ui && !reader._v3Closing && v3HostIsCurrent(reader, token, session, generation);
  const dispose = () => {
    ui?.dispose();
    if (reader._v3ImageViewer !== ui) return;
    reader._v3ImageViewer = null; releaseV3ReaderOverlay(reader, "image", false);
  };
  ui = createEpubImageViewer({ root: reader.contentEl, image, isCurrent: current, uiText, icon: v3ReaderIcon, onClosed: dispose });
  reader._v3ImageViewer = ui;
  applyReaderOverlayTheme(ui.element, resolveReaderTheme(reader.plugin.settings));
  if (!claimV3ReaderOverlay(reader, ui.element, () => ui.requestClose(), "image", dispose)) { dispose(); return; }
  if (!ui.show(trigger)) { dispose(); setV3ReaderStatus(reader, "Image unavailable"); }
}
export function v3ContentsOrderedRows(reader, rows, locatorForRow) {
  const order = new Map((reader._v3Sections || []).map((section, index) => [normalizeSpineHref(section.sourceHref), index]));
  const key = (row) => {
    const value = locatorForRow(row), locator = value?.payload || value;
    return [order.get(normalizeSpineHref(locator?.href || "")) ?? Infinity, locator?.range?.start ?? Infinity];
  };
  return [...rows].sort((a, b) => {
    const left = key(a), right = key(b);
    return left[0] - right[0] || left[1] - right[1] || String(a.bookmarkId || a.id || "").localeCompare(String(b.bookmarkId || b.id || ""));
  });
}
export function v3BookmarkLocator(bookmark) {
  const { kind, ...payload } = bookmark.locator;
  return { kind, payload };
}
export function v3BookmarkLayoutTarget(reader, bookmark) {
  return v3ContentsLocatorTarget(reader, v3BookmarkLocator(bookmark));
}
export function v3LocatorRangeRect(range) {
  if (!range) return null;
  const readRect = (measured) => {
    const usable = (rect) => rect && rect.height > 0 && (measured.collapsed || rect.width > 0);
    return Array.from(measured.getClientRects?.() || []).find(usable)
      || [measured.getBoundingClientRect?.()].find(usable) || null;
  };
  const node = range.startContainer;
  if (range.collapsed && node.nodeType === 3 && range.startOffset < node.length) {
    // A caret at a line/column break can have no box or a preceding-line box.
    // Measure text fragments instead. A zero-advance prefix may be its own inline
    // text node, so continue within this block, never into a later paragraph.
    const blockSelector = "p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th,caption,div,section";
    const block = node.parentElement?.closest(blockSelector) || node.parentElement;
    // Include elements so a nested or empty block stops the text search too.
    const walker = block && node.ownerDocument.createTreeWalker(block, 5);
    if (walker) walker.currentNode = node;
    let text = node, offset = range.startOffset;
    while (text) {
      // Whole remaining text-node fragments avoid splitting UTF16 boundaries and
      // avoid a per-character scan through a long zero-width/whitespace prefix.
      if (offset < text.length) {
        const measured = range.cloneRange();
        measured.setStart(text, offset);
        measured.setEnd(text, text.length);
        const rect = readRect(measured);
        if (rect) return rect;
      }
      text = walker?.nextNode();
      while (text?.nodeType === 1) {
        if (text.matches(blockSelector)) return null;
        text = walker.nextNode();
      }
      offset = 0;
    }
    return null;
  }
  return readRect(range);
}
function contentsSection(reader, pager, flow, href) {
  const matches = (reader._v3Sections || []).map((section, index) => ({ section, index }))
    .filter(({ section }) => normalizeSpineHref(section.sourceHref) === href);
  if (matches.length !== 1) return null;
  const { section, index } = matches[0];
  const element = flow.querySelector(`section[data-section-index="${index}"]`);
  if (!element) return null;
  let cache = reader._v3BookmarkLayout;
  if (!cache || cache.flow !== flow || cache.total !== pager.total || cache.width !== pager.sw || cache.scrollMode !== pager.scrollMode
    || cache.paint !== reader._v3HighlightPaintRequest || cache.proof !== reader._v3HighlightPaintProof || cache.projection !== reader._v3ProjectionRequest) {
    cache = reader._v3BookmarkLayout = { flow, total: pager.total, width: pager.sw, scrollMode: pager.scrollMode,
      paint: reader._v3HighlightPaintRequest, proof: reader._v3HighlightPaintProof, projection: reader._v3ProjectionRequest, maps: new Map() };
  }
  let map = cache.maps.get(index);
  // Highlight wrapping can split text nodes without replacing the flow element.
  if (map && map.nodes.some((item) => !element.contains(item.node) || rawTextLength(item) !== (item.node.nodeValue || "").length)) map = null;
  if (!map) { map = buildSectionTextMap(element, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION); cache.maps.set(index, map); }
  return { section, index, map };
}
export function v3ContentsLocatorTarget(reader, locator, sections = new Map()) {
  if (locator?.kind !== "epub-text" || !locator.payload) return null;
  const pager = reader.pager, flow = pager?.flow;
  if (!flow || !pager.clip || reader._v3LayoutInProgress) return null;
  const href = normalizeSpineHref(locator.payload.href);
  if (!sections.has(href)) sections.set(href, contentsSection(reader, pager, flow, href));
  const target = sections.get(href);
  if (!target) return null;
  const { section, index, map } = target;
  const location = locateEpubTextLocator(map, locator);
  if (location.status !== "exact") return null;
  const range = rangeForEpubTextLocation(map, location.start, location.end);
  const rect = v3LocatorRangeRect(range);
  if (!rect) return null;
  const clip = pager.clip.getBoundingClientRect();
  const current = rect.left >= clip.left - 0.5 && rect.left < clip.right - 0.5 && rect.bottom > clip.top && rect.top < clip.bottom;
  const spread = pager.scrollMode ? Math.floor(Math.max(0, rect.top - clip.top + pager.clip.scrollTop) / Math.max(1, pager.clip.clientHeight))
    : Math.floor(Math.max(0, rect.left - flow.getBoundingClientRect().left) / Math.max(1, pager.sw));
  const headings = (reader.tocItems || []).filter((item) => item.sectionIndex === index && item.availability !== "missing")
    .filter((item) => { const page = tocSpreadForBlock(pager, item.block); return typeof page === "number" && page <= spread; });
  const heading = headings[headings.length - 1]?.label;
  return { current, spread: !pager.scrollMode && Number.isSafeInteger(spread) && spread >= 0 && spread < pager.total ? spread : null,
    chapter: heading || section.label || "" };
}
export function v3BookmarkOperationMap(plugin) {
  if (!(plugin._v3BookmarkOperations instanceof Map)) plugin._v3BookmarkOperations = new Map();
  return plugin._v3BookmarkOperations;
}
export function v3BookmarkOperationKey(reader) {
  return `${reader.plugin._v3WorkspaceId}:${reader._v3BookId}`;
}
export function v3CurrentPageBookmarks(reader, book = reader._v3BookmarkSnapshot || reader._v3BookDocument) {
  return (book?.bookmarks || []).filter((bookmark) => v3BookmarkLayoutTarget(reader, bookmark)?.current);
}
export function v3BookmarkMenuState(reader) {
  const book = reader._v3BookmarkSnapshot || reader._v3BookDocument;
  const ids = reader._v3BookmarkSourceAvailable === false ? [] : v3CurrentPageBookmarks(reader, book).map((bookmark) => bookmark.bookmarkId);
  return { kind: v3BookmarkOperationMap(reader.plugin).has(v3BookmarkOperationKey(reader))
    || v3ContentsBatchMap(reader.plugin).has(v3BookmarkOperationKey(reader)) ? "pending"
    : reader._v3BookmarkMenuLoading ? "loading" : reader._v3BookmarkSourceAvailable === false ? "unavailable"
      : ids.length > 1 ? "manage" : ids.length ? "remove" : "add", ids,
    expectedDocument: ids.length && book ? structuredClone(book) : null };
}
export async function refreshV3BookmarkMenu(reader) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || reader.plugin._dataDisposed) return;
  reader._v3BookmarkMenuRead?.controller.abort();
  const request = { session, hostToken: reader._v3Token, generation: session.currentGeneration, controller: new AbortController() };
  reader._v3BookmarkMenuRead = request;
  reader._v3BookmarkObservation = request;
  reader._v3BookmarkMenuLoading = true;
  const current = () => reader._v3BookmarkMenuRead === request && reader._v3BookmarkObservation === request
    && !request.controller.signal.aborted && !reader._v3Closing && !reader.plugin._dataDisposed
    && v3HostIsCurrent(reader, request.hostToken, session, request.generation);
  try {
    const result = await session.queryBook({ ...g2Context("v3-bookmark-menu"), signal: request.controller.signal });
    if (!current()) return;
    if (!result.ok) { reader._v3BookmarkSourceAvailable = false; return; }
    const book = result.value.book, source = reader._v3BookDocument?.source;
    reader._v3BookmarkSnapshot = structuredClone(book);
    reader._v3BookmarkSourceAvailable = !!source && source.path === book.source.path && source.sha256 === book.source.sha256
      && source.byteSize === book.source.byteSize && !result.value.diagnostics.some((item) => item.kind === "source-missing" || item.kind === "source-changed");
  } catch (error) {
    console.error("GlossTrail: bookmark menu query failed", error);
    if (current()) reader._v3BookmarkSourceAvailable = false;
  } finally {
    if (reader._v3BookmarkMenuRead === request) {
      reader._v3BookmarkMenuLoading = false;
      if (!reader._v3Closing) reader._readerUi?.refresh();
    }
  }
}
export async function toggleV3CurrentBookmark(reader, displayed) {
  if (["pending", "manage"].includes(displayed.kind)) {
    if (reader.panelOpen !== "bookmarks") toggleV3ReaderContents(reader, "bookmarks");
    if (displayed.kind === "manage") startV3ContentsSelection(reader);
    return false;
  }
  if (!["add", "remove"].includes(displayed.kind)) return false;
  const session = reader._v3Session, hostToken = reader._v3Token, generation = session?.currentGeneration;
  const intentToken = reader._v3IntentToken;
  const layout = { flow: reader.pager?.flow, clip: reader.pager?.clip, spread: reader.pager?.spread,
    width: reader.pager?.sw, scrollTop: reader.pager?.clip?.scrollTop, scrollMode: reader.pager?.scrollMode };
  const current = () => !!session && !reader._v3Closing && !reader.plugin._dataDisposed
    && reader._v3IntentToken === intentToken && v3HostIsCurrent(reader, hostToken, session, generation)
    && !reader._v3LayoutInProgress && reader.pager?.flow === layout.flow && reader.pager?.spread === layout.spread
    && reader.pager?.sw === layout.width && reader.pager?.scrollMode === layout.scrollMode
    && (!layout.scrollMode || reader.pager?.clip?.scrollTop === layout.scrollTop);
  if (!current() || !layout.flow || !layout.clip) return false;
  let locator;
  if (displayed.kind === "add") {
    const range = visibleReaderTextPoint(layout.flow, layout.clip);
    const selection = range && captureV3Selection(layout.flow, reader._v3Sections, range,
      { sourceId: reader._v3BookId, generation, purpose: "resume" });
    if (!selection) { setV3ReaderStatus(reader, "Could not capture the current bookmark position"); return false; }
    const captured = await session.captureLocator(selection, g2Context("v3-bookmark-capture"));
    if (!current()) return false;
    if (!captured.ok || captured.value.kind !== "epub-text" || captured.value.payload.range.start !== captured.value.payload.range.end) {
      setV3ReaderStatus(reader, "Could not capture the current bookmark position"); return false;
    }
    // captureLocator proves this point against current publication content; the
    // DOM lookup below also rejects ambiguity. Session.resolveLocator would
    // record a navigation and invalidate unrelated in-flight position work.
    locator = { kind: "epub-text", ...structuredClone(captured.value.payload) };
    if (!v3BookmarkLayoutTarget(reader, { locator })?.current) {
      setV3ReaderStatus(reader, "Could not capture the current bookmark position"); return false;
    }
  }
  if (session.supportsBufferedWrites && session.pendingWrites.length) {
    const flushed = await session.flushPendingWrites(g2Context("v3-bookmark-buffer-flush"));
    if (!flushed.ok || !current()) {
      if (current()) setV3ReaderStatus(reader, "Could not save changes; pending changes were kept");
      return false;
    }
  }
  const result = await session.queryBook(g2Context("v3-bookmark-current"));
  if (!current()) return false;
  if (!result.ok) { setV3ReaderStatus(reader, "Could not load bookmarks: {0}", result.error.message || result.error.code); return false; }
  const book = result.value.book, source = reader._v3BookDocument?.source;
  if (!source || source.path !== book.source.path || source.sha256 !== book.source.sha256 || source.byteSize !== book.source.byteSize
    || result.value.diagnostics.some((item) => item.kind === "source-missing" || item.kind === "source-changed")) {
    setV3ReaderStatus(reader, "Bookmarks are unavailable because the source changed"); return false;
  }
  const existing = v3CurrentPageBookmarks(reader, book);
  if (displayed.kind === "add" && existing.length || displayed.kind === "remove"
    && (existing.length !== 1 || existing[0].bookmarkId !== displayed.ids[0])) {
    toggleV3ReaderContents(reader, "bookmarks");
    setV3ReaderStatus(reader, "Bookmarks changed; review the list before changing them"); return false;
  }
  if (displayed.kind === "remove") return requestV3BookmarkMutation(reader, { kind: "remove-bookmark", bookId: book.bookId,
    bookmarkId: displayed.ids[0], expectedDocument: displayed.expectedDocument });
  const bookmarkId = window.crypto?.randomUUID?.() || `bookmark-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return requestV3BookmarkMutation(reader, { kind: "add-bookmark", bookId: book.bookId,
    bookmark: { bookmarkId, locator, createdAt: new Date().toISOString() }, expectedDocument: structuredClone(book) });
}
export function renderV3PendingBookmark(reader, panel, record, current) {
  const box = panel.createDiv("obe-bookmark-pending");
  box.createDiv("obe-bookmark-status").setText(uiText(record.running ? "Saving bookmark…" : "Bookmark action is not confirmed"));
  if (!record.running) {
    box.createDiv().setText(uiText("Retry keeps the original position and snapshot. Cancel affects only this pending action, not bookmarks already saved."));
    v3ActionButton(box, "Retry", () => current() && runV3BookmarkMutation(reader, record));
    v3ActionButton(box, "Cancel pending action", () => {
      if (!current() || record.running) return;
      const key = v3BookmarkOperationKey(reader), map = v3BookmarkOperationMap(reader.plugin);
      if (map.get(key) !== record) return;
      map.delete(key);
      return refreshV3BookmarksPanel(reader);
    });
  }
}
export function runV3BookmarkMutation(reader, record) {
  if (record.running) return record.promise;
  const session = reader._v3Session, hostToken = reader._v3Token, generation = session?.currentGeneration;
  const workspaceId = reader.plugin._v3WorkspaceId, key = v3BookmarkOperationKey(reader);
  const map = v3BookmarkOperationMap(reader.plugin);
  const current = () => !!session && !reader._v3Closing && !reader.plugin._dataDisposed
    && reader.plugin._v3WorkspaceId === workspaceId && map.get(key) === record
    && v3HostIsCurrent(reader, hostToken, session, generation);
  if (!current()) return Promise.resolve(false);
  const context = () => ({ operationId: record.operationId, bookId: record.intent.bookId, generation,
    signal: new AbortController().signal });
  record.running = true;
  const intentToken = reader._v3IntentToken;
  const feedbackIsCurrent = () => current() && (!record.batch ||
    reader.panelOpen === record.batch.tab && v3ContentsBatchIsCurrent(reader, record.batch));
  const operation = (async () => {
    let confirmed = false;
    record.successor = null;
    try {
      if (record.attempted) {
        const observed = await session.confirmBookmarkMutation(structuredClone(record.intent), context());
        if (!current()) return false;
        confirmed = observed.ok;
        if (confirmed) record.successor = structuredClone(observed.value.book);
      }
      if (!confirmed) {
        record.attempted = true;
        const result = await session.apply(readerDataCommandForIntent(structuredClone(record.intent)), context());
        if (!current()) return false;
        if (!result.ok) {
          record.error = result.error.code;
          if (feedbackIsCurrent() && reader._v3IntentToken === intentToken) setV3ReaderStatus(reader, "Could not save bookmark: {0}", result.error.message || result.error.code);
          return false;
        }
        confirmed = result.value.kind === (record.intent.kind === "add-bookmark" ? "bookmark-added" : "bookmark-removed")
          && result.value.bookmarkId === (record.intent.bookmark?.bookmarkId || record.intent.bookmarkId);
        if (confirmed) record.successor = structuredClone(result.value.book);
      }
      if (!confirmed || !record.successor || !current()) return false;
      if (feedbackIsCurrent() && reader._v3IntentToken === intentToken) setV3ReaderStatus(reader, record.intent.kind === "add-bookmark" ? "Bookmark saved" : "Bookmark removed");
      map.delete(key);
      return true;
    } catch (error) {
      record.error = "failed";
      console.error("GlossTrail: bookmark action failed", error);
      if (feedbackIsCurrent() && reader._v3IntentToken === intentToken) setV3ReaderStatus(reader, "Could not save bookmark: {0}", error?.message || "failed");
      return false;
    } finally {
      record.running = false;
      if (reader._v3BookmarkWrite === record) reader._v3BookmarkWrite = null;
      // A replacement host may have rendered this same pending record while the
      // old Session was draining. Settlement only refreshes it; never auto-retry.
      for (const target of new Set([reader, ...(reader.plugin._g2Readers || [])])) {
        if (record.batch && (target !== reader || !v3ContentsBatchIsCurrent(reader, record.batch))) continue;
        if (target._v3Closing || target.plugin._dataDisposed || target.plugin._v3WorkspaceId !== workspaceId
          || target._v3BookId !== record.intent.bookId || !target._v3Session
          || !v3HostIsCurrent(target, target._v3Token, target._v3Session, target._v3Session.currentGeneration)) continue;
        if (target.panelOpen === "bookmarks") await refreshV3BookmarksPanel(target);
        target._readerUi?.refresh();
      }
    }
  })();
  record.promise = operation;
  reader._v3BookmarkWrite = record;
  if (reader.panelOpen === "bookmarks") invokeV3UiAction(() => refreshV3BookmarksPanel(reader));
  return operation;
}
export function requestV3BookmarkMutation(reader, intent) {
  const session = reader._v3Session, hostToken = reader._v3Token, generation = session?.currentGeneration;
  const workspaceId = reader.plugin._v3WorkspaceId;
  const intentToken = reader._v3IntentToken;
  const layout = { flow: reader.pager?.flow, spread: reader.pager?.spread, width: reader.pager?.sw,
    scrollMode: reader.pager?.scrollMode, scrollTop: reader.pager?.clip?.scrollTop };
  if (!session || !workspaceId || reader._v3Closing || reader.plugin._dataDisposed) return Promise.resolve(false);
  const key = v3BookmarkOperationKey(reader), map = v3BookmarkOperationMap(reader.plugin);
  if (map.has(key) || v3ContentsBatchMap(reader.plugin).has(key)) {
    if (reader.panelOpen !== "bookmarks") toggleV3ReaderContents(reader, "bookmarks");
    return Promise.resolve(false);
  }
  const record = { intent: structuredClone(intent), operationId: g2Context("v3-bookmark").operationId,
    running: false, attempted: false, promise: null, error: null };
  const start = () => {
    if (reader.plugin._v3WorkspaceId !== workspaceId || reader._v3Closing || reader.plugin._dataDisposed
      || !v3HostIsCurrent(reader, hostToken, session, generation) || map.has(key)) return Promise.resolve(false);
    if (reader._v3IntentToken !== intentToken || intent.kind === "add-bookmark" && (reader._v3LayoutInProgress
      || reader.pager?.flow !== layout.flow || reader.pager?.spread !== layout.spread || reader.pager?.sw !== layout.width
      || reader.pager?.scrollMode !== layout.scrollMode || layout.scrollMode && reader.pager?.clip?.scrollTop !== layout.scrollTop)) {
      setV3ReaderStatus(reader, "Reading position changed; reopen the menu before adding a bookmark");
      if (reader.panelOpen === "bookmarks") invokeV3UiAction(() => refreshV3BookmarksPanel(reader));
      return Promise.resolve(false);
    }
    map.set(key, record);
    return runV3BookmarkMutation(reader, record);
  };
  // Bookmark writes already run through the V3 reader-data service, which owns
  // schema validation, read-only checks, conflict detection, and write recovery.
  // Do not block the first write behind a client-version acknowledgement.
  return start();
}
export async function refreshV3BookmarksPanel(reader) {
  const session = reader._v3Session, panel = reader._v3BookmarksPanel;
  if (!session || !panel || reader.panelOpen !== "bookmarks") return false;
  reader._v3BookmarkRead?.controller.abort();
  const request = { session, hostToken: reader._v3Token, generation: session.currentGeneration,
    bookId: reader._v3BookId, opening: reader._v3ContentsOpening, controller: new AbortController() };
  reader._v3BookmarkRead = request;
  reader._v3BookmarkObservation = request;
  const current = () => reader._v3BookmarkRead === request && reader._v3BookmarkObservation === request && !request.controller.signal.aborted
    && !reader._v3Closing && !reader.plugin._dataDisposed && reader.panelOpen === "bookmarks"
    && reader._v3ContentsOpening === request.opening && reader._v3BookmarksPanel === panel
    && v3HostIsCurrent(reader, request.hostToken, session, request.generation)
    && reader._readerUiOverlay?.root === reader._v3ContentsUi?.element;
  const status = panel.querySelector(".obe-bookmark-status") || panel.createDiv("obe-bookmark-status");
  status.setAttribute("role", "status"); status.setText(uiText("Loading bookmarks…"));
  // Native inert may blur a row immediately, before its async read settles.
  const previousFocus = captureV3ContentsRecordFocus(panel);
  panel.inert = true;
  try {
    // The destructive action lives in the footer, outside the inert bookmark list.
    if (v3ContentsSelection(reader)?.active) reader._v3ContentsUi?.refresh();
    const result = await session.queryBook({ ...g2Context("v3-bookmarks-query"), signal: request.controller.signal });
    if (!current()) return false;
    if (panel.dataset.view === "list") reader._v3ContentsUi.captureScroll();
    const focus = captureV3ContentsRecordFocus(panel)
      || (panel.ownerDocument.activeElement === panel.ownerDocument.body ? previousFocus : null);
    panel.empty();
    const pending = v3BookmarkOperationMap(reader.plugin).get(v3BookmarkOperationKey(reader));
    if (pending) renderV3PendingBookmark(reader, panel, pending, current);
    if (!result.ok) {
      reader._v3BookmarkSourceAvailable = false;
      panel.dataset.view = "error";
      panel.createDiv("obe-bookmark-status").setText(uiText("Could not load bookmarks: {0}", result.error.message || result.error.code));
      v3ActionButton(panel, "Retry", () => refreshV3BookmarksPanel(reader));
      return false;
    }
    const book = result.value.book;
    reader._v3BookmarkSnapshot = structuredClone(book);
    const source = reader._v3BookDocument?.source;
    const available = source && source.path === book.source.path && source.sha256 === book.source.sha256 && source.byteSize === book.source.byteSize
      && !result.value.diagnostics.some((item) => item.kind === "source-missing" || item.kind === "source-changed");
    reader._v3BookmarkSourceAvailable = !!available;
    panel.dataset.view = "list";
    if (!available) panel.createDiv("obe-bookmark-status").setText(uiText("Bookmarks are unavailable because the source changed"));
    const bookmarks = v3ContentsOrderedRows(reader, book.bookmarks || [], (item) => item.locator);
    reader._v3ContentsBookmarkRows = { book: structuredClone(book), bookmarks: structuredClone(bookmarks), opening: request.opening };
    if (!bookmarks.length) panel.createDiv("obe-toc-empty").setText(uiText("No bookmarks yet. Add the current reading position from the menu."));
    for (const bookmark of bookmarks) {
      const target = available ? v3BookmarkLayoutTarget(reader, bookmark) : null;
      const row = panel.createDiv("obe-bookmark-item");
      row.dataset.recordId = bookmark.bookmarkId;
      addV3ContentsSelectionControl(reader, row, bookmark.bookmarkId, current);
      const go = row.createEl("button", { cls: "obe-bookmark-go" }); go.type = "button";
      const body = go.createSpan("obe-bookmark-body");
      body.createSpan({ cls: "obe-bookmark-location", text: target?.chapter || uiText("Reading position") });
      if (target?.spread !== null && target?.spread !== undefined) body.createSpan({ cls: "obe-bookmark-page", text: String(target.spread + 1),
        attr: { "aria-label": uiText("Page {0}", target.spread + 1) } });
      const date = v3ContentsRecordDate(bookmark.createdAt);
      if (date) body.createSpan({ cls: "obe-bookmark-date obe-contents-date", text: date });
      if (available && !target) body.createSpan({ cls: "obe-bookmark-page obe-contents-unavailable", text: uiText("Navigation target is unavailable") });
      go.dataset.navigationAvailable = String(!!available && !!target);
      go.disabled = !available || !target;
      row.addEventListener("click", () => {
        if (!current()) return;
        if (v3ContentsSelection(reader)?.active) { toggleV3ContentsSelectedId(reader, bookmark.bookmarkId); return; }
        if (!available || !target) return;
        invokeV3UiAction(async () => {
          const result = await navigateV3ReaderLocator(reader, v3BookmarkLocator(bookmark), { reason: "bookmark" });
          if (result.ok && current()) (reader.closePanel || reader._closePanel).call(reader);
        });
      });
    }
    reader._v3ContentsUi.restoreScroll();
    panel.inert = false;
    syncV3ContentsSelection(reader);
    restoreV3ContentsRecordFocus(panel, focus);
    reader._readerUi?.refresh();
    return true;
  } catch (error) {
    console.error("GlossTrail: bookmark query failed", error);
    if (current()) {
      reader._v3BookmarkSourceAvailable = false;
      panel.empty(); panel.dataset.view = "error";
      const pending = v3BookmarkOperationMap(reader.plugin).get(v3BookmarkOperationKey(reader));
      if (pending) renderV3PendingBookmark(reader, panel, pending, current);
      panel.createDiv("obe-bookmark-status").setText(uiText("Could not load bookmarks: {0}", error?.message || "failed"));
      v3ActionButton(panel, "Retry", () => refreshV3BookmarksPanel(reader));
    }
    return false;
  } finally {
    if (current()) { panel.inert = false; syncV3ContentsSelection(reader); }
  }
}
export function dismissV3ContentsPanel(reader) {
  // The root shell captures Escape before the contents UI receives it.
  if (v3ContentsSelection(reader)?.active) { cancelV3ContentsSelection(reader); return false; }
  return (reader.closePanel || reader._closePanel).call(reader);
}
export function v3ContentsRecordDate(value, now = new Date()) {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  // Compare local calendar days rather than elapsed 24h periods (DST changes).
  const day = (item) => Date.UTC(item.getFullYear(), item.getMonth(), item.getDate()) / 86400000;
  const ago = day(now) - day(date);
  if (ago === 0) return uiText("Today");
  if (ago === 1) return uiText("Yesterday");
  if (ago === 2) return uiText("The day before yesterday");
  return date.toLocaleDateString(getIntlLocale(), { year: "numeric", month: "long", day: "numeric", weekday: "long" });
}
export function v3ContentsHeader(reader) {
  const pager = reader.pager;
  const ready = readerContentReady(reader) && !reader._v3LayoutInProgress && !pager?.scrollMode
    && Number.isSafeInteger(pager?.spread) && Number.isSafeInteger(pager?.total)
    && pager.total > 0 && pager.spread >= 0 && pager.spread < pager.total;
  return { title: reader._v3BookTitle || reader._v3BookDocument?.metadata?.title || reader.getDisplayText?.() || uiText("GlossTrail"),
    position: ready ? uiText("Page {0} of {1}", pager.spread + 1, pager.total)
      : uiText("Reading position unavailable") };
}
export function v3ContentsBatchMap(plugin) {
  if (!(plugin._v3ContentsBatches instanceof Map)) plugin._v3ContentsBatches = new Map();
  return plugin._v3ContentsBatches;
}
export function v3ContentsSelection(reader) {
  const selection = reader._v3ContentsSelection;
  return selection?.key === v3BookmarkOperationKey(reader) && selection.tab === v3ReaderContentsState(reader).tab ? selection : null;
}
export function v3ContentsSelectionState(reader) {
  const tab = v3ReaderContentsState(reader).tab, selection = v3ContentsSelection(reader);
  const busy = v3ContentsBatchMap(reader.plugin).has(v3BookmarkOperationKey(reader));
  const pending = v3BookmarkOperationMap(reader.plugin).has(v3BookmarkOperationKey(reader));
  const panel = tab === "bookmarks" ? reader._v3BookmarksPanel : reader.hlPan;
  const canDelete = tab === "bookmarks" ? reader._v3BookmarkSourceAvailable === true && !pending
    && reader._v3ContentsBookmarkRows?.opening === reader._v3ContentsOpening && !panel?.inert && panel?.dataset.view === "list"
    : tab === "highlights" && !reader._v3QueryError && reader._v3Projection?.markdownStatus === "available"
      && !v3BookHasPendingRecovery(reader._v3Projection.book);
  return { available: tab !== "chapters", active: !!selection?.active, count: selection?.ids.size || 0,
    busy: busy || tab === "bookmarks" && pending, canDelete: !!canDelete };
}
export function syncV3ContentsSelection(reader) {
  const selection = v3ContentsSelection(reader), state = v3ContentsSelectionState(reader);
  const panel = v3ReaderContentsState(reader).tab === "bookmarks" ? reader._v3BookmarksPanel : reader.hlPan;
  for (const row of panel?.querySelectorAll(".obe-bookmark-item[data-record-id],.obe-hl-item[data-record-id]") || []) {
    const selected = !!selection?.ids.has(row.dataset.recordId);
    row.classList.toggle("obe-contents-selected", selected);
    const control = row.querySelector(".obe-contents-select-record");
    if (control) { control.hidden = !state.active; control.disabled = state.busy; control.setAttribute("aria-checked", String(selected)); }
    const go = row.querySelector(".obe-bookmark-go");
    if (go) go.disabled = state.active ? state.busy : go.dataset.navigationAvailable !== "true";
  }
  panel?.classList.toggle("obe-contents-selecting", state.active);
  reader._v3ContentsUi?.refresh();
}
export function startV3ContentsSelection(reader) {
  const state = v3ContentsSelectionState(reader);
  if (!state.available || state.busy || reader._v3Closing) return;
  reader._v3ContentsSelection = { key: v3BookmarkOperationKey(reader), tab: v3ReaderContentsState(reader).tab,
    active: true, ids: new Set() };
  syncV3ContentsSelection(reader);
}
export function cancelV3ContentsSelection(reader, reason) {
  const batch = v3ContentsBatchMap(reader.plugin).get(v3BookmarkOperationKey(reader));
  if (batch?.reader === reader && !(reason === "tab-change" && batch.confirmed)) {
    batch.stopped = true;
    // The issued single-item operation owns its own proof. Do not retain the
    // unprocessed entries or a second full book after the user cancels.
    batch.rows.length = 0;
    batch.expectedDocument = null;
    batch.cancelWait?.();
  }
  reader._v3ContentsSelection = null;
  syncV3ContentsSelection(reader);
}
export function toggleV3ContentsSelectedId(reader, id) {
  const selection = v3ContentsSelection(reader);
  if (!selection?.active || v3ContentsSelectionState(reader).busy) return;
  if (selection.ids.has(id)) selection.ids.delete(id); else selection.ids.add(id);
  syncV3ContentsSelection(reader);
}
export function captureV3ContentsRecordFocus(panel) {
  const active = panel.ownerDocument.activeElement;
  if (!panel.contains(active)) return null;
  const row = active.closest(".obe-bookmark-item[data-record-id],.obe-hl-item[data-record-id]");
  if (!row) return null;
  const selector = active.matches(".obe-contents-select-record") ? ".obe-contents-select-record"
    : active.matches(".obe-bookmark-go") ? ".obe-bookmark-go" : active.matches(".obe-hl-body") ? ".obe-hl-body" : null;
  return selector ? { id: row.dataset.recordId, selector } : null;
}
export function restoreV3ContentsRecordFocus(panel, focus) {
  if (!focus || panel.hidden || panel.inert) return;
  const row = [...panel.querySelectorAll(".obe-bookmark-item[data-record-id],.obe-hl-item[data-record-id]")]
    .find((item) => item.dataset.recordId === focus.id);
  const target = row?.querySelector(focus.selector);
  if (target && !target.hidden && !target.disabled) target.focus({ preventScroll: true });
}
export function addV3ContentsSelectionControl(reader, row, id, current) {
  const control = row.createEl("button", { cls: "obe-contents-select-record", attr: {
    type: "button", role: "checkbox", "aria-checked": "false", "aria-label": uiText("Select record"), "data-record-id": id } });
  control.hidden = true;
  control.addEventListener("click", (event) => {
    event.preventDefault(); event.stopPropagation();
    if (current()) toggleV3ContentsSelectedId(reader, id);
  });
}
function v3ContentsBatchHostIsCurrent(reader, batch) {
  const sheet = batch.contents?.element;
  return !!sheet && !sheet.hidden && reader._v3ContentsUi === batch.contents && reader._readerUiOverlay?.root === sheet
    && !reader._v3Closing && !reader._readerUiCloseRequest && !reader.plugin._dataDisposed
    && reader.plugin._v3WorkspaceId === batch.workspaceId && reader._v3BookId === batch.bookId
    && v3NoteRequestOwner(reader) === reader
    && reader.plugin._v3RuntimeState === batch.runtimeState
    && v3HostIsCurrent(reader, batch.hostToken, batch.session, batch.generation);
}
function v3ContentsBatchOwnerIsCurrent(reader, batch) {
  return !batch.stopped && reader._readerUiOverlay === batch.overlay && v3ContentsBatchHostIsCurrent(reader, batch);
}
export function v3ContentsBatchIsCurrent(reader, batch) {
  return v3ContentsBatchMap(reader.plugin).get(batch.key) === batch && v3ContentsBatchOwnerIsCurrent(reader, batch);
}
export function confirmV3ContentsDeletion(reader, batch) {
  return new Promise((resolve) => {
    const modal = new ConfirmModal(reader.app || reader.plugin.app, {
      titleKey: "Delete {0} selected records?", titleArgs: [batch.total],
      bodyKey: batch.hasNotes ? "Attached notes will also be deleted. This cannot be undone." : "This cannot be undone.",
      okKey: "Delete", cancelKey: "Cancel", readerTheme: resolveReaderTheme(reader.plugin.settings),
      onYes: () => { batch.confirmed = true; resolve(true); }, onNo: () => resolve(false),
    });
    batch.cancelWait = () => { modal.close(); resolve(false); };
    modal.open();
  });
}
export async function deleteV3ContentsSelection(reader) {
  const selection = v3ContentsSelection(reader), state = v3ContentsSelectionState(reader);
  if (!selection?.active || !state.count || state.busy || !state.canDelete) return;
  const bookmarks = reader._v3ContentsBookmarkRows;
  const rows = (selection.tab === "bookmarks" ? bookmarks.bookmarks
    : v3ContentsOrderedRows(reader, highlightRowsForView(reader), (row) => row.locator))
    .filter((row) => selection.ids.has(row.bookmarkId || row.id));
  if (rows.length !== selection.ids.size) return;
  const batch = { reader, key: selection.key, workspaceId: reader.plugin._v3WorkspaceId, bookId: reader._v3BookId,
    tab: selection.tab, contents: reader._v3ContentsUi, overlay: reader._readerUiOverlay, confirmed: false,
    hostToken: reader._v3Token, session: reader._v3Session, generation: reader._v3Session?.currentGeneration,
    runtimeState: reader.plugin._v3RuntimeState, renderStatus: "rendered",
    // Freeze proof and order before confirmation. A confirmed batch belongs to the open sheet,
    // while each tab still owns its ordinary selection and rendering.
    rows: structuredClone(rows), total: rows.length,
    expectedDocument: selection.tab === "bookmarks" ? structuredClone(bookmarks.book) : null,
    hasNotes: rows.some((row) => row.entry && v3EntryHasNote(row.entry)), completed: 0, awaiting: 0, stopped: false };
  const map = v3ContentsBatchMap(reader.plugin);
  map.set(batch.key, batch);
  syncV3ContentsSelection(reader);
  let accepted = false;
  try {
    accepted = await confirmV3ContentsDeletion(reader, batch);
    batch.cancelWait = null;
    if (!accepted || !v3ContentsBatchIsCurrent(reader, batch)) return;
    for (const row of batch.rows) {
      if (!v3ContentsBatchIsCurrent(reader, batch)) break;
      let completed = false;
      if (batch.tab === "bookmarks") {
        const pending = v3BookmarkOperationMap(reader.plugin);
        if (pending.has(batch.key)) break;
        const record = { intent: { kind: "remove-bookmark", bookId: batch.bookId,
          bookmarkId: row.bookmarkId, expectedDocument: structuredClone(batch.expectedDocument) },
          operationId: g2Context("v3-bookmark").operationId, running: false, attempted: false, batch };
        pending.set(batch.key, record);
        completed = await runV3BookmarkMutation(reader, record);
        // Only our own successful receipt / original-intent confirmation can advance the prestate.
        if (completed && record.successor) {
          if (v3ContentsBatchIsCurrent(reader, batch)) batch.expectedDocument = record.successor;
          record.successor = null;
        } else { completed = false; batch.awaiting = 1; }
      } else {
        const result = await mutateV3OriginalHighlight(reader, row.id,
          v3EntryHasNote(row.entry) ? "remove-highlight-and-note" : "remove-highlight",
          { entry: row.entry, state: readerMutationState(reader), isCurrent: () => v3ContentsBatchIsCurrent(reader, batch) });
        // annotation-removed is the existing finalized tombstone + Markdown absence receipt.
        // Presentation failure alone must not turn that committed deletion into cancellation.
        completed = result?.status === "saved" && result.committed === true && result.result?.kind === "annotation-removed";
        if (completed) batch.renderStatus = result.renderStatus || "failed";
        if (result?.status === "partial" || result?.status === "saved" && !completed
          || result?.status === "failed" && result.reason === "action-failed") batch.awaiting = 1;
      }
      if (!completed) break;
      batch.completed++;
      selection.ids.delete(row.bookmarkId || row.id);
    }
  } catch (error) {
    // A thrown I/O is not cancellation or evidence of rollback.
    batch.awaiting = 1;
    console.error("GlossTrail: selected deletion stopped", error);
  } finally {
    const current = v3ContentsBatchIsCurrent(reader, batch);
    batch.cancelWait = null;
    const pending = v3BookmarkOperationMap(reader.plugin).get(batch.key);
    if (pending?.batch === batch) pending.batch = null;
    if (map.get(batch.key) === batch) map.delete(batch.key);
    batch.rows.length = 0;
    batch.expectedDocument = null;
    if (current) {
      syncV3ContentsSelection(reader);
      // Retry controls must be usable by the time the outcome is announced.
      if (batch.tab === "bookmarks" && reader.panelOpen === "bookmarks") await refreshV3BookmarksPanel(reader);
      if (accepted && !map.has(batch.key) && v3ContentsBatchOwnerIsCurrent(reader, batch)) {
        const key = "Deleted {0}; awaiting confirmation or recovery {1}; not processed {2}";
        const notProcessed = Math.max(0, batch.total - batch.completed - batch.awaiting);
        if (reader.panelOpen === batch.tab) setV3ReaderStatus(reader, key, batch.completed, batch.awaiting, notProcessed);
        else new Notice(uiText(key, batch.completed, batch.awaiting, notProcessed), 4000);
        if (batch.renderStatus === "failed") new Notice(uiText("Deletion saved, but the current list could not be refreshed"));
      }
    } else if (batch.stopped && !map.has(batch.key) && v3ContentsBatchHostIsCurrent(reader, batch)) {
      // A reopened sheet only needs to release its busy state. Do not replay the old list or status.
      reader._v3ContentsUi.refresh();
    }
  }
}
export function buildV3ContentsHighlights(reader, panel) {
  if (panel.dataset.view === "list" && reader.panelOpen === "highlights") reader._v3ContentsUi.captureScroll();
  const focus = captureV3ContentsRecordFocus(panel);
  panel.empty(); panel.dataset.view = "list";
  renderV3RetainedDrafts(reader, panel);
  renderV3PendingRecovery(reader, panel);
  renderV3BufferedHighlightRows(reader, panel);
  const opening = reader._v3ContentsOpening, state = readerMutationState(reader), listOwner = {};
  reader._v3ContentsList = listOwner;
  const current = () => reader._v3ContentsList === listOwner && panel.dataset.view === "list"
    && reader._v3ContentsOpening === opening && reader.panelOpen === "highlights"
    && reader.hlPan === panel && readerMutationIsCurrent(reader, state)
    && reader._readerUiOverlay?.root === reader._v3ContentsUi?.element;
  const rows = v3ContentsOrderedRows(reader, highlightRowsForView(reader), (row) => row.locator);
  if (!rows.length) panel.createDiv("obe-toc-empty").setText(uiText("No highlights yet. Select a passage and choose a color."));
  else {
    // Measure text ranges without invalidating the live panel after each row.
    const sections = new Map();
    const list = createEl(panel.ownerDocument, "div");
    list.className = "obe-toc-list";
    for (const row of rows) {
      const item = list.createDiv("obe-hl-item");
      item.dataset.recordId = row.id;
      addV3ContentsSelectionControl(reader, item, row.id, current);
      const target = v3ContentsLocatorTarget(reader, row.locator, sections);
      const page = target?.spread == null ? undefined : target.spread + 1;
      appendSummary(item, {
        text: row.text, color: resolveHighlightCss(row.color), comment: row.comment,
        chapter: row.chapter || target?.chapter, date: v3ContentsRecordDate(row.createdAt),
        page, pageLabel: page === undefined ? undefined : uiText("Page {0}", page),
        unavailable: target ? undefined : uiText("Navigation target is unavailable"),
      });
      item.addEventListener("click", () => {
        if (!current()) return;
        if (v3ContentsSelection(reader)?.active) toggleV3ContentsSelectedId(reader, row.id);
        else reader.goToHighlight(row.id);
      });
    }
    panel.appendChild(list);
  }
  // Projection refresh also rebuilds this hidden list. The active tab owns
  // the live scroll position even before its next capture.
  if (reader.panelOpen === "highlights" && reader.hlPan === panel) reader._v3ContentsUi.restoreScroll();
  syncV3ContentsSelection(reader);
  restoreV3ContentsRecordFocus(panel, focus);
  syncV3ReaderPanel(reader);
}
export function v3ReaderContentsState(reader) {
  if (!(reader._v3ContentsStates instanceof Map)) reader._v3ContentsStates = new Map();
  const key = `${reader.plugin._v3WorkspaceId}:${reader._v3BookId}`;
  let state = reader._v3ContentsStates.get(key);
  if (!state) {
    state = { tab: "chapters", scrollTop: { chapters: 0, bookmarks: 0, highlights: 0 },
      lastCollectionTab: "bookmarks" };
    reader._v3ContentsStates.set(key, state);
  }
  return state;
}
export function ensureV3ReaderContents(reader) {
  const owner = reader._v3ContentsOwner;
  if (reader._v3ContentsUi && owner && owner.bookId === reader._v3BookId
    && v3HostIsCurrent(reader, owner.hostToken, owner.session, owner.generation)) return reader._v3ContentsUi;
  reader._v3ContentsUi?.dispose();
  reader._v3ContentsUi = null;
  reader._v3BookmarksPanel?.remove();
  if (!reader._readerUi || !reader.tocPan || !reader.hlPan) return null;
  const session = reader._v3Session, hostToken = reader._v3Token, bookId = reader._v3BookId;
  const generation = session?.currentGeneration;
  if (!session || !v3HostIsCurrent(reader, hostToken, session, generation)) return null;
  const bookmarks = reader.contentEl.createDiv("obe-panel obe-bookmarks-panel");
  reader._v3BookmarksPanel = bookmarks;
  reader._v3ContentsOwner = { session, hostToken, bookId, generation };
  const state = v3ReaderContentsState(reader);
  reader._v3ContentsUi = createReaderContentsUi({ root: reader.contentEl,
    panels: { chapters: reader.tocPan, bookmarks, highlights: reader.hlPan }, state, uiText,
    icon: (element, name) => renderSvgIcon(element, name),
    isCurrent: () => !reader._v3Closing && !reader._readerUiCloseRequest && !reader.plugin._dataDisposed
      && reader._v3BookId === bookId && v3HostIsCurrent(reader, hostToken, session, generation),
    getHeader: () => v3ContentsHeader(reader),
    getSelection: () => v3ContentsSelectionState(reader),
    onStartSelection: () => startV3ContentsSelection(reader),
    onCancelSelection: (reason) => cancelV3ContentsSelection(reader, reason),
    onDeleteSelection: () => invokeV3UiAction(() => deleteV3ContentsSelection(reader)),
    requestClose: () => (reader.closePanel || reader._closePanel).call(reader),
    onTabChange: (tab) => {
      reader._v3ContentsDetail = null;
      reader._v3BookmarkRead?.controller.abort();
      reader._v3BookmarkRead = null;
      reader._v3ContentsOpening = {};
      reader.panelOpen = ({ chapters: "toc", bookmarks: "bookmarks", highlights: "highlights" })[tab];
      reader._v3OriginalHighlightsOpening = tab === "highlights" ? {} : null;
      if (tab === "chapters") {
        reader._tocRender?.();
        const panel = reader.tocPan;
        const active = panel.querySelector(".obe-toc-item.active");
        // Re-evaluate on every opening: the reader may have moved while contents was hidden.
        // Use panel-relative geometry rather than offsetTop (whose offsetParent can be the sheet root).
        if (active?.isConnected && panel.contains(active) && !panel.hidden && !panel.inert && panel.clientHeight > 0) {
          const panelBounds = panel.getBoundingClientRect(), activeBounds = active.getBoundingClientRect();
          if (panelBounds.height > 0 && activeBounds.height > 0
            && Number.isFinite(panelBounds.top) && Number.isFinite(activeBounds.top)) {
            panel.scrollTop = Math.max(0, panel.scrollTop + activeBounds.top - panelBounds.top - panel.clientHeight / 3);
            state.scrollTop.chapters = panel.scrollTop;
          }
        }
      } else if (tab === "highlights") (reader.buildHlPanel || reader._buildHlPanel).call(reader);
      else invokeV3UiAction(() => refreshV3BookmarksPanel(reader));
    },
  });
  return reader._v3ContentsUi;
}
export function toggleV3ReaderContents(reader, name) {
  if (reader._v3Closing || reader._readerUiCloseRequest || reader.plugin._dataDisposed) return false;
  const state = v3ReaderContentsState(reader);
  const tab = name === "toc" ? "chapters" : name === "highlights" ? "highlights"
    : name === "bookmarks" ? "bookmarks" : state.lastCollectionTab;
  const contents = ensureV3ReaderContents(reader);
  if (!contents) return false;
  if (!contents.element.hidden && state.tab === tab && reader._readerUiOverlay?.root === contents.element) {
    (reader.closePanel || reader._closePanel).call(reader);
    return true;
  }
  if (!prepareV3ReaderOverlay(reader)) return false;
  reader._hideHlPopup();
  contents.show(tab);
  if (contents.element.hidden) return false;
  reader.overlayEl.classList.add("obe-overlay-on");
  syncV3ReaderPanel(reader);
  return true;
}
export function v3ReaderIcon(element, name) {
  const aliases = {
    menu: "list", more: "ellipsis", close: "x", note: "notebook-pen", trash: "trash-2", translate: "languages",
    refresh: "refresh-cw", sliders: "sliders-horizontal", "arrow-left": "undo-2", "arrow-right": "redo-2",
  };
  setIcon(element, aliases[name] || name);
}
export function readerPopupIcon(view, element, name) {
  if (isV3ReaderMode(view)) v3ReaderIcon(element, name);
  else renderSvgIcon(element, name);
}
export function installV3ReaderKeyboard(reader) {
  if (reader._v3Keyboard) return reader._v3Keyboard;
  const root = reader.contentEl, area = reader.areaEl;
  const doc = docOf(root), win = winOf(root), viewport = win?.visualViewport;
  if (!root || !area || !doc || !win) return null;
  const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
  let disposed = false, baseline = null, locked = false, nativeHeight = 0, sawOcclusion = false, didHide = false;
  let releaseTimer = null, releaseStarted = 0, quietUntil = 0, overlayRoot = null, hostObserver = null;
  let geometryTimer = null, keyboardGeometry = null, hidePending = false, restoredGeometry = null;
  const listeners = [], frozen = new Set();
  const current = () => !disposed && reader.contentEl === root && reader._v3Token === token
    && reader._v3Session === session && (!session || session.isCurrent(generation))
    && !reader._v3Closing && !reader.plugin?._dataDisposed
    && (reader.leaf ? reader.leaf.view === reader : reader.plugin?._openReaderModal === reader);
  const rect = (element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
  };
  const screen = () => ({ width: viewport?.width || win.innerWidth, height: viewport?.height || win.innerHeight,
    left: viewport?.offsetLeft || 0, top: viewport?.offsetTop || 0, scale: viewport?.scale || 1,
    orientation: win.screen?.orientation?.angle ?? win.orientation ?? 0 });
  const ownedEditable = (element = doc.activeElement) => !!element?.matches?.("input:not([type=button]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]")
    && !element.disabled && !element.readOnly
    && (root.contains(element) || reader._readerUiOverlay?.root?.contains(element));
  const clearTimer = () => { win.clearTimeout(releaseTimer); releaseTimer = null; restoredGeometry = null; };
  const clearGeometryTimer = () => { win.clearTimeout(geometryTimer); geometryTimer = null; };
  const geometrySample = () => {
    const host = rect(root);
    return { height: host.height, bottom: host.bottom, visible: screen(), nativeHeight, since: Date.now() };
  };
  const sameKeyboardSignal = (left, right) => left.nativeHeight === right.nativeHeight
    && Math.abs(left.visible.height - right.visible.height) < 8
    && Math.abs(left.visible.top - right.visible.top) < 8
    && Math.abs(left.visible.left - right.visible.left) < 8;
  const clearOverlay = () => {
    if (!overlayRoot) return;
    overlayRoot.classList.remove("obe-v3-keyboard-overlay");
    for (const key of ["top", "left", "right", "width", "height"]) overlayRoot.style.removeProperty(`--obe-v3-keyboard-visible-${key}`);
    for (const key of ["top", "left"]) overlayRoot.style.removeProperty(`--obe-v3-keyboard-local-${key}`);
    overlayRoot.style.removeProperty("--obe-v3-keyboard-bottom-reserve");
    overlayRoot = null;
  };
  const clearFrozen = () => {
    for (const element of frozen) {
      element.classList.remove("obe-v3-keyboard-frozen", "obe-v3-keyboard-clip");
      element.style.removeProperty("--obe-v3-keyboard-width");
      element.style.removeProperty("--obe-v3-keyboard-height");
    }
    frozen.clear();
  };
  const prepare = () => {
    if (!current() || locked) return;
    const clip = reader.pager?.clip;
    const box = rect(area), host = rect(root), visible = screen();
    if (!clip || box.width < 8 || box.height < 8 || visible.height < 8) return;
    baseline = { area: box, clip: rect(clip), clipElement: clip, host, visible,
      windowHeight: win.innerHeight, scrollTop: clip.scrollTop, intent: reader._v3IntentToken || 0 };
    sawOcclusion = false; didHide = false; keyboardGeometry = null;
    captureSheetFrame();
  };
  const geometryChanged = () => baseline && (Math.abs(rect(root).width - baseline.host.width) >= 8
    || Math.abs(screen().width - baseline.visible.width) >= 8
    || screen().orientation !== baseline.visible.orientation || Math.abs(screen().scale - baseline.visible.scale) > 0.02);
  const captureSheetFrame = () => {
    if (locked || !baseline) return;
    const target = reader._readerUiOverlay?.root;
    if (!target?.classList.contains("obe-reader-sheet") || target.hidden
      || target.classList.contains("obe-v3-keyboard-overlay")) return;
    const frame = rect(target), host = rect(root);
    if (frame.width >= 8 && frame.height >= 8) baseline.sheetInset = Math.max(0, frame.top - host.top);
  };
  const fitOverlay = () => {
    const target = reader._readerUiOverlay?.root;
    if (overlayRoot && overlayRoot !== target) clearOverlay();
    if (!locked || !target || !baseline) return;
    const host = rect(root), visible = screen();
    // Both bounds are viewport coordinates. A host already shortened by the OS
    // intersects the native occlusion boundary; it must not subtract it again.
    const nativeBottom = nativeHeight ? baseline.windowHeight - nativeHeight : Infinity;
    const left = Math.max(host.left, visible.left);
    let top = Math.max(host.top, visible.top);
    const right = Math.min(host.right, visible.left + visible.width);
    const bottom = Math.min(host.bottom, visible.top + visible.height, nativeBottom);
    if (target.classList.contains("obe-reader-sheet")) {
      // Keep the normally mounted sheet's header position while cropping its
      // bottom. A locked owner handoff cannot replace that normal inset with a
      // keyboard-shortened frame; very short space instead prioritizes access.
      const normalTop = host.top + (baseline.sheetInset ?? baseline.host.height * 0.08);
      const preferredTop = Math.max(top, normalTop);
      if (bottom - preferredTop >= 160) top = preferredTop;
    }
    overlayRoot = target;
    target.classList.add("obe-v3-keyboard-overlay");
    const viewportWidth = doc.documentElement?.clientWidth || win.innerWidth || right;
    const rightInset = Math.max(0, viewportWidth - right);
    for (const [key, value] of Object.entries({ top, left, right: rightInset, width: Math.max(0, right - left), height: Math.max(0, bottom - top) })) {
      target.style.setProperty(`--obe-v3-keyboard-visible-${key}`, `${value}px`);
    }
    // Reader root containment establishes a containing block. Internal panels
    // consume root-local offsets; external SDK modals use the viewport offsets
    // above. Both are derived from this one intersection, without another inset.
    target.style.setProperty("--obe-v3-keyboard-local-top", `${top - host.top}px`);
    target.style.setProperty("--obe-v3-keyboard-local-left", `${left - host.left}px`);
    if (target.matches(".obe-reader-note-sheet,.obe-reader-find-sheet")) {
      // Keep the sheet surface at the root bottom; only its content avoids the
      // measured occlusion. A host already resized to the keyboard has no reserve.
      target.style.setProperty("--obe-v3-keyboard-bottom-reserve", `${Math.max(0, host.bottom - Math.max(top, bottom))}px`);
    }
  };
  const cancelResize = () => {
    // Do not settle a request whose timer already fired: that build still owns
    // its existing chain/finally, including latest-intent anchor arbitration.
    if (reader._resizeTimer != null) {
      win.clearTimeout(reader._resizeTimer); reader._resizeTimer = null;
      reader._settleResizeRelayoutRequest?.(reader._resizeRelayoutRequest);
    }
    win.clearTimeout(reader._rsT); reader._rsT = null;
    if (!reader._v3LoadingResizeRequest?.loadingRunning) reader._v3LoadingResizeRequest?.settleLoading?.();
  };
  const unlock = (resize = true) => {
    clearTimer(); clearGeometryTimer();
    const wasLocked = locked;
    locked = false; nativeHeight = 0; sawOcclusion = false; didHide = false; hidePending = false; keyboardGeometry = null;
    clearFrozen(); clearOverlay();
    if (baseline) delete baseline.sheetInset;
    quietUntil = Date.now() + 350;
    if (wasLocked && resize && current()) reader._v3KeyboardResize?.();
  };
  const freeze = () => {
    if (!current() || !baseline || geometryChanged()) return false;
    locked = true; quietUntil = 0;
    if (!keyboardGeometry) keyboardGeometry = geometrySample();
    if (rect(root).height < baseline.host.height - 48 || screen().height < baseline.visible.height - 48) sawOcclusion = true;
    cancelResize();
    for (const [element, box, name] of [[area, baseline.area, "obe-v3-keyboard-frozen"],
      [reader.pager?.clip, baseline.clip, "obe-v3-keyboard-clip"]]) {
      if (!element) continue;
      element.classList.add(name);
      element.style.setProperty("--obe-v3-keyboard-width", `${box.width}px`);
      element.style.setProperty("--obe-v3-keyboard-height", `${box.height}px`);
      frozen.add(element);
    }
    fitOverlay();
    return true;
  };
  const watchKeyboardHeight = () => {
    const sample = geometrySample(), previous = keyboardGeometry;
    if (!previous) { keyboardGeometry = sample; return; }
    const sameSignal = sameKeyboardSignal(previous, sample);
    // Host dragging restarts its settle debounce, not the Native/VV quiet clock.
    sample.signalSince = sameSignal ? (previous.signalSince ?? previous.since) : sample.since;
    if (sameSignal && Math.abs(sample.height - previous.height) < 8) return;
    clearGeometryTimer();
    keyboardGeometry = sample;
    const rebounded = sample.height >= baseline.host.height - 8 && sample.visible.height >= baseline.visible.height - 48;
    const nativeBottom = Math.min(baseline.host.bottom, baseline.windowHeight - nativeHeight);
    const expectedNativeShrink = sample.height < previous.height && Math.abs(sample.bottom - nativeBottom) < 8;
    // A height-only split is distinguishable only after a quiet Native/viewport
    // phase. Initial/announced keyboard animation and its expected final native
    // occlusion boundary remain protected, even if the host applies it late.
    if (!nativeHeight || hidePending || !sameSignal || rebounded || expectedNativeShrink
      || sample.since - sample.signalSince < 480) return;
    geometryTimer = win.setTimeout(() => {
      geometryTimer = null;
      if (!current()) { api.dispose(); return; }
      if (!locked || hidePending || keyboardGeometry !== sample) return;
      const latest = geometrySample();
      if (!sameKeyboardSignal(sample, latest) || Math.abs(sample.height - latest.height) >= 8) return;
      // Require the new host-only rectangle to settle too, so an unannounced
      // intermediate hide/show frame cannot immediately trigger a short build.
      unlock(false); baseline = null;
      reader._v3KeyboardResize?.();
    }, 240);
  };
  const restoredWindowHeight = (host, visible) => {
    const delta = win.innerHeight - baseline.windowHeight;
    // Restoring system bars can change the normal window during keyboard use.
    // didHide alone is insufficient: accept only a small physical window change
    // with an unoccluded VV and the same host inset, not a short animation frame.
    return didHide && sawOcclusion && delta < -8 && delta >= -48
      && Math.abs(visible.top - baseline.visible.top) < 8
      && Math.abs(visible.height - (baseline.visible.height + delta)) < 8
      && visible.top + visible.height >= win.innerHeight - 8
      && Math.abs(host.top - baseline.host.top) < 8
      && Math.abs(host.height - (baseline.host.height + delta)) < 8;
  };
  const scheduleRelease = () => {
    if (!locked || releaseTimer != null) return;
    releaseStarted = Date.now();
    restoredGeometry = null;
    const check = () => {
      releaseTimer = null;
      if (!current()) { api.dispose(); return; }
      const host = rect(root), visible = screen();
      const rebounded = visible.height >= baseline.visible.height - 48 && host.height >= baseline.host.height - 8;
      const elapsed = Date.now() - releaseStarted;
      const normalWindow = restoredWindowHeight(host, visible);
      const values = [win.innerHeight, host.top, host.height, visible.top, visible.height];
      if (!normalWindow) restoredGeometry = null;
      else if (!restoredGeometry || values.some((value, index) => Math.abs(value - restoredGeometry.values[index]) >= 1)) {
        // New physical recovery evidence starts its own existing polling budget,
        // even if it arrives at the end of the earlier hide-animation check.
        if (!restoredGeometry) releaseStarted = Date.now();
        restoredGeometry = { values, since: Date.now() };
      }
      const settledWindow = restoredGeometry && Date.now() - restoredGeometry.since >= 240;
      // willHide may precede all geometry changes. A restored rectangle is only
      // evidence after an observed occlusion, unless Native confirmed didHide.
      if ((rebounded && (didHide || sawOcclusion) && elapsed >= (didHide ? 120 : 240)) || settledWindow) {
        unlock(); prepare(); return;
      }
      // A timeout is not evidence that an occluding keyboard disappeared. Stop
      // polling after the animation budget; later geometry/Native events resume
      // the check without exposing the short area or starting a short rebuild.
      if (Date.now() - releaseStarted < 1200) releaseTimer = win.setTimeout(check, 120);
    };
    // Wait through the hide animation, even when blur switches inputs first.
    releaseTimer = win.setTimeout(check, 120);
  };
  const reconcile = () => {
    if (!current()) { api.dispose(); return false; }
    if (geometryChanged()) {
      // Rotation/split/zoom is real geometry, not proof of a keyboard. Let the
      // original resize chain own it; no opening-time anchor is replayed here.
      unlock(false); baseline = null; return false;
    }
    if (locked) {
      if (restoredGeometry) {
        const host = rect(root), visible = screen();
        const values = [win.innerHeight, host.top, host.height, visible.top, visible.height];
        // Resize can observe an interruption entirely between polling samples.
        // It invalidates the old stable frame even if the next sample recovers.
        if (!restoredWindowHeight(host, visible)
          || values.some((value, index) => Math.abs(value - restoredGeometry.values[index]) >= 1)) restoredGeometry = null;
      }
      watchKeyboardHeight();
      // An explicit typography rebuild may replace the clip while typing.
      freeze();
      if ((sawOcclusion && screen().height >= baseline.visible.height - 48
        && rect(root).height >= baseline.host.height - 8) || restoredWindowHeight(rect(root), screen())) scheduleRelease();
      return true;
    }
    if (baseline && ownedEditable()) {
      const drop = baseline.visible.height - screen().height;
      if (drop >= Math.max(120, baseline.visible.height * 0.18)) return freeze();
    }
    return false;
  };
  const show = (event) => {
    if (!current() || !ownedEditable()) return;
    const height = event?.keyboardHeight ?? event?.detail?.keyboardHeight;
    if (!Number.isFinite(height) || height <= 0 || height >= (baseline?.windowHeight || win.innerHeight)) return;
    nativeHeight = height; didHide = false; hidePending = false; keyboardGeometry = null;
    clearTimer(); clearGeometryTimer();
    freeze();
  };
  const listen = (target, name, callback, capture = false) => {
    target?.addEventListener(name, callback, capture);
    listeners.push(() => target?.removeEventListener(name, callback, capture));
  };
  const api = {
    prepare,
    overlayChanged: () => { if (current()) { captureSheetFrame(); fitOverlay(); } },
    blocksResize: reconcile,
    ignoresScroll: () => current() && (locked || Date.now() < quietUntil),
    dispose: () => {
      if (disposed) return;
      disposed = true; clearTimer(); clearGeometryTimer(); clearFrozen(); clearOverlay();
      baseline = null;
      hostObserver?.disconnect();
      for (const remove of listeners) remove();
      if (reader._v3Keyboard === api) reader._v3Keyboard = null;
    },
  };
  reader._v3Keyboard = api;
  listen(doc, "focusin", (event) => { if (ownedEditable(event.target) && !locked) prepare(); });
  listen(doc, "pointerdown", (event) => { if (ownedEditable(event.target) && !locked) prepare(); }, true);
  listen(root, "scroll", (event) => {
    const clip = reader.pager?.clip;
    if (event.target !== clip || !api.ignoresScroll() || reader._v3ProgrammaticScroll || reader._v3LayoutInProgress) return;
    // Intercept before Paginator's settle listener changes spread. Only undo OS
    // displacement in the same accepted intent; search/navigation always wins.
    event.stopImmediatePropagation();
    if (baseline?.clipElement === clip && baseline.intent === (reader._v3IntentToken || 0)
      && clip.scrollTop !== baseline.scrollTop) clip.scrollTop = baseline.scrollTop;
  }, true);
  listen(win, "keyboardWillShow", show);
  listen(win, "keyboardDidShow", show);
  listen(win, "keyboardWillHide", () => {
    if (current() && locked) { hidePending = true; clearGeometryTimer(); scheduleRelease(); }
  });
  listen(win, "keyboardDidHide", () => {
    if (current() && locked) { nativeHeight = 0; didHide = true; hidePending = true; clearGeometryTimer(); scheduleRelease(); }
  });
  listen(viewport, "resize", () => { if (!reconcile() && !ownedEditable()) prepare(); });
  listen(viewport, "scroll", () => { if (current()) fitOverlay(); });
  listen(win, "resize", () => { if (!reconcile() && !ownedEditable()) prepare(); });
  // Once the area is frozen its observer cannot see a leaf split. Observe the
  // unfrozen host as well, for real width changes and overlay bounds, never as
  // standalone evidence that a keyboard exists.
  if (typeof win.ResizeObserver === "function") {
    hostObserver = new win.ResizeObserver(() => {
      const wasLocked = locked;
      const blocked = reconcile();
      if (!blocked && wasLocked && current()) reader._v3KeyboardResize?.();
      if (!blocked && !ownedEditable()) prepare();
    });
    hostObserver.observe(root);
  }
  // No blur/will-hide unlock: IME/input handoffs must not expose a short clip.
  prepare();
  return api;
}
export function installV3LocalReadingStats(reader) {
  reader._v3StatsDetach?.(); reader._v3StatsDetach = null;
  const host = reader.plugin._getV3LocalReadingStats?.();
  const root = reader.contentEl, area = reader.areaEl, session = reader._v3Session, token = reader._v3Token;
  if (!host || !root || !area || !session) return;
  const generation = session.currentGeneration, sessionId = crypto.randomUUID();
  const readerId = reader._v3StatsReaderId || (reader._v3StatsReaderId = crypto.randomUUID());
  const current = () => v3HostIsCurrent(reader, token, session, generation) && reader.contentEl === root && reader.areaEl === area;
  const detach = host.registerReader({ readerId, sessionId, root, activityTarget: area,
    getState: () => {
      const doc = root.ownerDocument, presented = reader._v3PresentationReady;
      const owned = current() && !reader._v3Closing && !reader.plugin._dataDisposed;
      const activeHost = reader.leaf ? reader.app.workspace.activeLeaf === reader.leaf && reader.leaf.view === reader
        : reader.plugin._openReaderModal === reader;
      return { ready: owned && presented?.session === session && presented.hostToken === token
          && presented.generation === generation && readerContentReady(reader) && !reader._v3Loading?.ui.active,
        // Every published V3 host is an ordinary reading surface; this runtime
        // does not construct an independent temporary source-only Reader.
        normal: owned && isV3ReaderMode(reader), active: owned && activeHost && doc.hasFocus(),
        visible: owned && root.getClientRects().length > 0,
        blocked: !!(reader._readerUiCloseRequest || reader._readerUiOverlay || reader.panelOpen
          // The Reader mounts its menu directly on the UI root. A reading-time
          // tick must not query thousands of descendants of the book itself.
          || Array.from(root.children).some(child => child.getAttribute("data-reader-ui") === "menu-veil")
          || reader.plugin._v3LocalStats?.panels.size || reader.plugin._v3BackupRestoreDialog) };
    },
    isActivity: (event) => {
      if (!event.isTrusted || !current() || reader._v3ProgrammaticScroll || reader._v3LayoutInProgress
        || reader._v3Keyboard?.ignoresScroll() || reader._readerUiOverlay) return false;
      if (event.type === "wheel") return !event.ctrlKey && (event.deltaX !== 0 || event.deltaY !== 0);
      if (event.type === "touchmove") return event.touches?.length === 1;
      // Raw scroll/keydown/selectionchange also arise from restoring and painting.
      // Successful navigation and completed user selections report activity below.
      return false;
    },
  });
  const observer = new MutationObserver(() => { if (current()) host.refresh(); });
  observer.observe(root, { childList: true });
  if (reader.hlPopup) observer.observe(reader.hlPopup, { attributes: true, attributeFilter: ["class", "hidden"] });
  reader._v3StatsActivity = () => { if (current()) { host.refresh(); host.stats.activity(readerId, sessionId); } };
  reader._v3StatsDetach = () => {
    observer.disconnect(); detach();
    if (reader._v3StatsActivity === activity) reader._v3StatsActivity = null;
  };
  const activity = reader._v3StatsActivity;
}
export function installV3ReaderUi(reader) {
  if (!isV3ReaderMode(reader) || reader._readerUi) return;
  installV3ReaderKeyboard(reader);
  const panel = (name) => {
    reader._v3Keyboard?.prepare();
    (reader.togglePanel || reader._togglePanel).call(reader, name);
    if (name === "find") reader._findInput?.focus({ preventScroll: true });
  };
  const ready = () => readerContentReady(reader) && !!reader.pager?.flow && reader.pager.total > 0
    && !reader._readerUiCloseRequest && !reader._v3Loading?.ui.active
    && !(reader.plugin._v3ReaderLoading?.ui.active
      && reader.plugin._v3ReaderLoading.ui.element.parentElement?.contains(reader.contentEl));
  let bookmarkAction = { kind: "loading", ids: [], expectedDocument: null };
  const plugin = reader.plugin, root = reader.contentEl, modal = reader.modalEl;
  // The UI reports its initial state before _readerUi is assigned. Bind to the
  // actual Modal surface, not to a book token: this same UI can survive a book switch.
  const isMobileReaderModal = isMobileHost(reader.app) && !reader.leaf && plugin._openReaderModal === reader;
  const systemBars = isMobileReaderModal
    ? createMobileReaderSystemBarsOwner(reader.app, root.ownerDocument, () => reader.plugin === plugin
      && !plugin._dataDisposed && !reader._v3Closing && !reader._v3HostClosePromise
      && plugin._openReaderModal === reader && reader.contentEl === root && reader.modalEl === modal
      && root.isConnected && modal?.isConnected === true)
    : null;
  reader._v3SystemBars = systemBars;
  reader._readerUi = createReaderUi({
    root: reader.contentEl, area: reader.areaEl, title: reader.titleEl, page: reader.locEl, percent: reader.pctEl,
    uiText, icon: v3ReaderIcon,
    onChromeVisibilityChange: (visible) => systemBars?.setVisible(visible),
    actions: [
      { id: "toc", group: "primary", label: "Table of contents", icon: "list", run: () => panel("toc") },
      { id: "highlights", group: "primary", label: "Bookmarks and highlights", icon: "highlighter", run: () => panel("collections") },
      { id: "find", group: "primary", label: "Search the book", icon: "search", run: () => panel("find") },
      { id: "settings", group: "primary", label: "Theme and settings", icon: "sliders", run: () => openV3ReaderSettings(reader) },
      { id: "bookmark", group: "primary", label: "Add bookmark", icon: "bookmark",
        getLabel: () => {
          // Dispatch the action that the visible menu represented, not a silently changed toggle.
          bookmarkAction = v3BookmarkMenuState(reader);
          return ({ add: "Add bookmark", remove: "Remove bookmark", manage: "Manage current-page bookmarks",
            pending: "Resolve bookmark action", loading: "Bookmarks", unavailable: "Bookmarks unavailable" })[bookmarkAction.kind];
        },
        isSelected: () => bookmarkAction.ids.length > 0,
        isBusy: () => !!reader._v3BookmarkMenuLoading,
        isEnabled: () => bookmarkAction.kind === "pending" || !reader._v3BookmarkMenuLoading
          && (bookmarkAction.kind === "manage" || ready() && reader._v3BookmarkSourceAvailable !== false),
        run: () => invokeV3UiAction(() => toggleV3CurrentBookmark(reader, bookmarkAction)) },
      { id: "refresh", group: "more", label: "Re-flow the book", icon: "refresh", isEnabled: ready,
        run: () => invokeV3UiAction(async () => {
          await (reader.repaginate || reader._repaginate).call(reader);
          await refreshV3ReadingStateCopies(reader, true);
        }) },
    ],
    // This shell has no page-turn buttons: both stored modes use its edge targets.
    // The stored preference and the legacy reader's button mode remain unchanged.
    getPosition: () => ({ current: reader.pager.spread, total: reader.pager.total,
      scrollMode: reader.pager.scrollMode, navMode: "click", ready: ready(),
      chapterRemaining: v3ChapterPagesRemaining(reader) }),
    getPaginationOffset: () => reader.pager._spreadOffset(),
    getReadingStateNotice: () => v3ReaderReadingStateNotice(reader),
    requestPage: () => { if (ready()) openV3ReaderPageDialog(reader); },
    navigate: (direction) => navigateV3ReaderHost(reader, direction),
    // Both file leaves and the fullscreen Reader use Android text selection.
    // Only the fullscreen Reader owns the system bars and local edge presses.
    androidNativeSelection: (isMobileReaderModal || (!!reader.leaf && isMobileHost(reader.app))) && Platform.isAndroidApp === true,
    leafHost: reader.leaf ? isMobileHost(reader.app) ? "mobile" : "desktop" : undefined,
    keepEdgePressLocal: isMobileReaderModal ? () => !reader.hlPopup?.classList.contains("obe-hl-popup-on")
      && systemBars.holdsHiddenNavigation() : undefined,
    navigateFromEdge: isMobileReaderModal ? (direction) => {
      navigateV3ReaderHost(reader, direction, true);
      // A restore from another host path may still have happened before click.
      systemBars?.reconcileAfterEdgeTap();
    } : undefined,
    onPlateTap: (target, start, end) => {
      const pager = reader.pager;
      if (!pager?._mobileEpubStrip || !pager.flow) return false;
      const image = hitPagedPlate(pager.flow, target, start.x, start.y);
      if (!image || hitPagedPlate(pager.flow, target, end.x, end.y) !== image) return false;
      openV3ReaderImage(reader, image);
      return !!reader._v3ImageViewer;
    },
    onObjectClick: (event) => {
      const element = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
      const imageEntry = element?.closest("[data-obe-epub-open-image]");
      if (imageEntry) {
        const image = reader.pager?.flow && findEpubImageViewerTarget(reader.pager.flow, imageEntry);
        if (image) openV3ReaderImage(reader, image, imageEntry);
        return true; // A stale entry must never fall through into a link or edge turn.
      }
      if (element?.closest("[data-obe-note-unavailable]")) { setV3ReaderStatus(reader, "Note target unavailable"); return true; }
      const ref = element?.closest("[data-obe-ref]");
      if (ref?.hasAttribute("data-obe-noteref")) { openV3BookNotePreview(reader, ref); return true; }
      if (ref) { followFootnote(reader, ref.getAttribute("data-obe-ref")); return true; }
      const image = element?.closest("img") || (event.type === "click" && reader.pager?._mobileEpubStrip && element
        && hitPagedPlate(reader.pager.flow, element, event.clientX, event.clientY));
      if (image?.src) {
        // Non-content glyphs must not open a viewer or fall through to an edge turn.
        if (image.dataset.obeEpubImage !== "marker" && image.dataset.obeEpubImage !== "decorative") openV3ReaderImage(reader, image);
        return true;
      }
      const pendingMark = element?.closest("[data-obe-v3-pending-highlight],[data-obe-v3-pending-color]");
      if (pendingMark) { openV3PendingHighlightControls(reader, pendingMark); return true; }
      const mark = element?.closest(".obe-hl,[data-obe-v3-highlight]");
      if (mark) { reader._openHlEdit(mark.getAttribute("data-hl-id") || mark.getAttribute("data-obe-v3-highlight")); return true; }
      if (reader.hlPopup?.classList.contains("obe-hl-popup-on")) { reader._hideHlPopup(); return true; }
      return !!element?.closest("a,button,input,textarea,select,[contenteditable=true]");
    },
    clearSelection: () => { reader._hideHlPopup(); selOf(reader.areaEl)?.removeAllRanges(); },
    onSelectionGesture: (active, ending) => {
      reader._selectionGestureActive = active;
      reader._selectionGestureEnding = ending;
      reader._selectionGestureCancelled = !active && !ending;
      if (active || !ending) {
        resetSelectionFinalReconcile(reader);
        if (!active) window.clearTimeout(reader._selTimer);
        if (reader.hlPopup?.classList.contains("obe-hl-popup-on") && !reader._mobileHlPopupAction) {
          reader._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: true });
        }
      }
      if (ending) {
        const selection = selOf(reader.areaEl);
        if (selection && !selection.isCollapsed && reader.areaEl.contains(selection.anchorNode)
          && reader.areaEl.contains(selection.focusNode)) reader._v3StatsActivity?.();
        // The release, not a quiet selectionchange debounce, publishes the final menu.
        reader._scheduleSelCheck?.();
        scheduleSelectionFinalReconcile(reader);
      }
    },
    requestClose: () => requestV3ReaderClose(reader),
    isCurrent: () => !reader._v3Closing && !reader._v3HostClosePromise && !reader.plugin._dataDisposed
      && (reader.leaf ? reader.leaf.view === reader : reader.plugin._openReaderModal === reader),
    isProgrammaticScroll: () => !!reader._v3ProgrammaticScroll || !!reader._v3LayoutInProgress || !!reader._v3Keyboard?.ignoresScroll(),
  });
  reader._readerUi.menuButton.addEventListener("click", () => {
    reader._hideHlPopup({ clearNativeSelection: false });
    invokeV3UiAction(() => refreshV3BookmarkMenu(reader));
  }, true);
  reader.hlPopup.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation();
    reader._hideHlPopup({ clearNativeSelection: false });
    reader._readerUi?.setVisible(true);
    reader._readerUi?.menuButton.focus({ preventScroll: true });
  });
}
export function syncV3ReaderPanel(reader) {
  if (!reader._readerUi || !reader.panelOpen) return;
  const contents = ["toc", "highlights", "bookmarks"].includes(reader.panelOpen) ? reader._v3ContentsUi?.element : null;
  const target = contents || ({ toc: reader.tocPan, highlights: reader.hlPan, find: reader.findPan, settings: reader.settPan })[reader.panelOpen];
  if (!target) return;
  if (!contents && !target.querySelector(".obe-reader-panel-close")) {
    const button = createEl(target.ownerDocument, "button");
    button.type = "button";
    button.className = "obe-reader-panel-close";
    button.setAttribute("aria-label", uiText("Close panel"));
    renderSvgIcon(button, "close");
    button.addEventListener("click", () => (reader.closePanel || reader._closePanel).call(reader));
    target.prepend(button);
  }
  if (reader._readerUiOverlay?.root === target) return;
  target.setAttribute("role", "dialog");
  target.setAttribute("aria-modal", "true");
  target.setAttribute("aria-label", uiText(contents ? "Contents" : ({ toc: "Table of contents", highlights: "Highlights", find: "Search", settings: "Theme and settings" })[reader.panelOpen]));
  const close = () => (reader.closePanel || reader._closePanel).call(reader);
  if (claimV3ReaderOverlay(reader, target, contents ? () => dismissV3ContentsPanel(reader) : close, "panel", close)) {
    reader._v3Keyboard?.prepare();
    reader._v3Keyboard?.overlayChanged();
    (target.querySelector('[role="tab"][aria-selected="true"]') || target.querySelector("button,[tabindex='0'],input"))?.focus({ preventScroll: true });
  }
}
export function requestV3ReaderClose(reader) {
  if (reader._readerUiCloseRequest) return reader._readerUiCloseRequest.promise;
  if (reader._v3Closing || reader.plugin._dataDisposed) return Promise.resolve(false);
  const session = reader._v3Session;
  const request = { session, hostToken: reader._v3Token, bookId: reader._v3BookId,
    generation: session?.currentGeneration, intentToken: reader._v3IntentToken,
    route: reader.plugin._readerUiRoute, positionCaptured: false, positionAttempt: null, promise: null };
  const current = () => reader._readerUiCloseRequest === request && !reader._v3Closing
    && !reader.plugin._dataDisposed && reader._v3Session === session && reader._v3Token === request.hostToken
    && reader._v3BookId === request.bookId && reader._v3IntentToken === request.intentToken
    && (!request.positionCaptured || reader._v3PositionAttempt === request.positionAttempt)
    && reader.plugin._readerUiRoute === request.route && (!session || session.isCurrent(request.generation))
    && (reader.leaf ? reader.leaf.view === reader : reader.plugin._openReaderModal === reader);
  if (!prepareV3ReaderOverlay(reader)) return Promise.resolve(false);
  reader._readerUiCloseRequest = request;
  if (current()) {
    reader._v3CommitPendingScroll?.();
    request.intentToken = reader._v3IntentToken;
  }
  reader._readerUi?.setClosing(true);
  let offerPositionResolution = false, bufferedWriteFailed = false;
  request.promise = (async () => {
    try {
      await reader._v3BookmarkWrite?.promise;
      if (!current()) return false;
      await reader._v3PendingPositionSaves;
      if (!current()) return false;
      const visibleIntents = [...(reader._v3HighlightPreviews?.values() || [])].filter(preview => preview.isCurrent());
      if (visibleIntents.length) {
        // An explicit close must not take its flush watermark before a visible
        // action reaches admission, or before an immediate removal settles.
        await Promise.all(visibleIntents.map(preview => preview.beforeClose));
        if (!current()) return false;
      }
      // An opening Session cannot own buffered book writes before load publishes it.
      if (session?.supportsBufferedWrites && session.currentBookId) {
        const flushed = await session.flushPendingWrites(g2Context("v3-ui-close-buffer-flush"));
        if (!flushed.ok) { bufferedWriteFailed = true; throw new Error(flushed.error.message || flushed.error.code); }
        await Promise.allSettled([...(reader._v3BufferedPositionCommits || [])]);
        if (!current()) return false;
      }
      const latestBeforeFlush = reader._v3PositionAttempt;
      request.positionCaptured = true; request.positionAttempt = latestBeforeFlush;
      const draftBeforeFlush = session?.readingStateDraft;
      const retainedBeforeFlush = v3DraftMap(reader.plugin).get(`reading-state:${request.bookId}`);
      if (retainedBeforeFlush && !draftBeforeFlush) throw new Error("retained-position-needs-resolution");
      // An opening Session has no publication yet: absence is not a failed save.
      // Accepted drafts still flush, including those retained during a source switch.
      if (session && (draftBeforeFlush || session.currentBookId === request.bookId)) {
        let copyCheck = v3BeginStateCopyCanonicalCheck(reader);
        let result = await session.flushReadingState(g2Context("v3-ui-close-flush"));
        if (!result.ok) v3ObserveStateCopyCanonicalResult(reader, result, copyCheck);
        let cleanupPending = acknowledgeV3PositionCommit(reader, session, draftBeforeFlush, result, retainedBeforeFlush, latestBeforeFlush);
        for (let count = 0; result.ok && session.readingStateDraft && count < V3_MAX_STATE_FOLLOWUP_FLUSHES; count++) {
          if (!current()) return false;
          const draft = session.readingStateDraft, retained = v3DraftMap(reader.plugin).get(`reading-state:${request.bookId}`);
          const position = reader._v3PositionAttempt;
          copyCheck = v3BeginStateCopyCanonicalCheck(reader);
          result = await session.flushReadingState(g2Context("v3-ui-close-followup"));
          if (!result.ok) v3ObserveStateCopyCanonicalResult(reader, result, copyCheck);
          cleanupPending = acknowledgeV3PositionCommit(reader, session, draft, result, retained, position) || cleanupPending;
        }
        if (!current()) return false;
        if (!result.ok || session.readingStateDraft) throw new Error(result.ok ? "navigation-pending" : result.error.code);
        if (cleanupPending) setV3ReaderStatus(reader, "Reading position saved; temporary cleanup is incomplete");
      }
      // Resolve an older retained draft first, then satisfy the newest accepted
      // position. Flushing A is not evidence that a blocked snapshot B was saved.
      const attempt = reader._v3PositionAttempt;
      if (attempt && attempt.record.session === session && attempt.record.hostToken === request.hostToken
        && attempt.record.generation === request.generation && !v3PositionAttemptSettled(attempt)) {
        if (!attempt.selection) throw new Error("position-capture-failed");
        const saved = await saveV3ReadingPosition(reader, attempt.record, Promise.resolve(), attempt);
        if (!current()) return false;
        if (!saved) throw new Error("position-save-failed");
        attempt.saved = true;
        attempt.outcome = "committed";
      }
      if (!current()) return false;
      const source = reader._readerUiSource || reader.leaf?._readerUiSource;
      if (reader.leaf) await reader.leaf.detach();
      else { reader.close(); await reader._v3HostClosePromise; }
      if (reader.plugin._dataDisposed || reader.plugin._readerUiRoute !== request.route) return true;
      if (source?.leaf && source.view && source.leaf.view === source.view && source.view.containerEl?.isConnected) {
        const workspace = reader.app.workspace;
        if (typeof workspace.revealLeaf === "function") await workspace.revealLeaf(source.leaf);
        else if (workspace.activeLeaf !== source.leaf) workspace.setActiveLeaf?.(source.leaf, { focus: true });
        if (!reader.plugin._dataDisposed && reader.plugin._readerUiRoute === request.route && source.focus?.isConnected) source.focus.focus({ preventScroll: true });
      } else if (reader.app?.workspace) await reader.plugin.openLibrary();
      return true;
    } catch (error) {
      if (current()) {
        setV3ReaderStatus(reader, bufferedWriteFailed
          ? "Could not close the book: pending changes were not saved. Retry or continue reading."
          : "Could not close the book: reading position was not saved. Retry or continue reading.");
        offerPositionResolution = !!session?.readingStateDraft || !!v3DraftMap(reader.plugin).get(`reading-state:${request.bookId}`)
          || !v3PositionAttemptSettled(reader._v3PositionAttempt);
      }
      console.error("GlossTrail: application close failed", error);
      return false;
    } finally {
      if (reader._readerUiCloseRequest === request) {
        reader._readerUiCloseRequest = null;
        if (!reader._v3Closing) reader._readerUi?.setClosing(false);
        if (offerPositionResolution && !reader._v3Closing && !reader.plugin._dataDisposed
          && v3HostIsCurrent(reader, request.hostToken, session, request.generation)
          && reader._v3IntentToken === request.intentToken && reader.plugin._readerUiRoute === request.route
          && (!request.positionCaptured || reader._v3PositionAttempt === request.positionAttempt)) {
          invokeV3UiAction(() => openV3ReadingPositionResolution(reader, { closeAfter: true }));
        }
      }
    }
  })();
  return request.promise;
}
export function isV3ReaderMode(view) {
  // Route identity survives a failed load and disposal; session presence does not.
  return !!view && (view.getViewType?.() === V3_VIEW_TYPE || typeof view._v3BookId === "string");
}
export function readerContentReady(view) {
  return isV3ReaderMode(view) ? !!view._v3Sections && !!view.pager?.flow && !view._v3Closing : !!view?.bookHtml;
}
export function highlightRowsForView(view) {
  if (isV3ReaderMode(view)) {
    if (view._v3QueryError || view._v3Projection?.markdownStatus !== "available") return [];
    const createdAt = new Map((view._v3Projection.book?.annotations || []).map((item) => [item.annotationId, item.createdAt]));
    return view._v3Projection.entries.filter((entry) => entry.state === "consistent").map((entry) => ({
      id: entry.annotationId, text: entry.excerpt || "", color: entry.color, createdAt: createdAt.get(entry.annotationId),
      comment: entry.noteMarkdown, chapter: (entry.sectionPath || []).join(" / "),
      entryHash: entry.entryHash, locator: entry.locator, entry, block: null,
      bookTitle: view._v3BookTitle || "",
      backlink: (() => {
        const link = createBookNoteBacklinkV3({ workspaceId: view.plugin._v3WorkspaceId,
          bookId: view._v3BookId, annotationId: entry.annotationId });
        return link.ok ? `[↪](${link.value})` : "";
      })(),
    }));
  }
  return [];
}
export function beginV3OrdinaryLeafRoute(plugin, leaf, bookId, loading = true, coverSource = null) {
  const opening = { bookId, target: leaf, plugin, route: plugin._readerUiRoute, cancelled: false };
  const owner = { token: Symbol("v3-reader-route"), plugin, leaf, kind: "ordinary",
    promise: Promise.resolve(null), retired: false };
  opening.routeToken = owner.token;
  leaf._v3RouteOwner = owner;
  leaf._v3RouteReady = owner.promise;
  plugin._v3OrdinaryOpening = opening;
  // Keep the exact intent after cancellation so a deferred SDK hook cannot resurrect it.
  leaf._v3OrdinaryRouteIntent = opening;
  if (loading) beginV3ReaderLoading(plugin, bookId,
    leaf.containerEl || leaf.view?.containerEl || plugin.app.workspace.containerEl,
    { target: leaf, ordinaryOpening: opening, coverSource });
  return { opening, owner };
}
export function settleV3OrdinaryLeafRoute(route, ready) {
  publishV3ReaderRoute(route.owner.leaf, route.owner, ready);
  void ready.then(async (reader) => {
    await reader?._v3HostOpening;
    if (route.opening.plugin._v3OrdinaryOpening === route.opening) route.opening.plugin._v3OrdinaryOpening = null;
  }).catch((error) => console.error("GlossTrail: ordinary opening settlement failed", error));
}
export function v3SourceFileRequestIsCurrent(request) {
  if (!request) return false;
  const { reader, plugin, leaf, file, path, route } = request;
  const owner = plugin.app.plugins?.plugins?.["glosstrail"];
  return reader._v3FileRequest === request && reader.plugin === plugin && leaf.view === reader
    && !reader._v3HostClosePromise && !reader._readerUiCloseRequest && !request.cancelled && !route.opening.cancelled
    && reader._v3SwitchRequest === request.switchRequest && leaf._v3RouteOwner === route.owner
    && !route.owner.retired && plugin._readerUiRoute === route.opening.route
    && !plugin._dataDisposed && plugin.settings.v3DataEnabled === true && (!owner || owner === plugin)
    && plugin._v3RuntimeState === request.runtimeState
    && (!request.runtime || request.runtimeState?.enabled === true
      && request.runtimeState.application === request.runtime && request.runtime.readerDataService === request.service
      && (request.runtime.vaultAdapter?.workspaceRoot || "ob-ebook") === request.workspaceRoot)
    && plugin._v3WorkspaceId === request.workspaceId && plugin._v3ExpectedWorkspaceId === request.expectedWorkspaceId
    && file instanceof TFile && file.path === path && file.extension === "epub"
    && plugin.app.vault.getAbstractFileByPath(path) === file;
}
export function openV3SourceFile(reader, path, viewStateResult = null) {
  const plugin = reader.plugin, leaf = reader.leaf;
  const previousPath = reader._v3FileRequest?.path;
  const prompt = reader._v3LibraryPrompt;
  // Claim ownership before startup/lookup can yield. Do not create a Session or clear the old content here.
  if (reader._v3FileRequest) reader._v3FileRequest.cancelled = true;
  plugin._readerUiRoute = (plugin._readerUiRoute || 0) + 1;
  plugin._v3BacklinkRequest = (plugin._v3BacklinkRequest || 0) + 1;
  disposeV3ReaderLoading(plugin._v3ReaderLoading);
  reader._v3SwitchRequest = (reader._v3SwitchRequest || 0) + 1;
  const route = beginV3OrdinaryLeafRoute(plugin, leaf, null, false);
  reader._v3OrdinaryRouteIntent = route.opening;
  reader._v3RouteOwner = route.owner;
  const runtimeState = plugin._v3RuntimeState;
  const request = { reader, plugin, leaf, path, file: plugin.app.vault.getAbstractFileByPath(path), route,
    runtimeState, runtime: runtimeState?.enabled ? runtimeState.application : null,
    service: runtimeState?.enabled ? runtimeState.application.readerDataService : null,
    workspaceRoot: runtimeState?.enabled ? runtimeState.application?.vaultAdapter?.workspaceRoot || "ob-ebook" : null,
    workspaceId: plugin._v3WorkspaceId, expectedWorkspaceId: plugin._v3ExpectedWorkspaceId,
    switchRequest: reader._v3SwitchRequest, cancelled: false };
  reader._v3FileRequest = request;
  if (prompt) prompt.button.disabled = true;
  const managedSource = () => !!request.workspaceRoot && !path.includes("\\")
    && createWorkspacePaths(request.workspaceRoot).pattern(/^library\/[^/]+\.epub$/).test(path)
    && ![...path].some(character => character.charCodeAt(0) < 32);
  // Record the SDK transition during its hook so Android can navigate back.
  // The hint carries no authority to bypass the asynchronous book lookup.
  if (Platform.isAndroidApp === true && v3SourceFileRequestIsCurrent(request) && managedSource()) {
    reader.navigation = true;
    if (viewStateResult && typeof viewStateResult === "object" && previousPath !== path) viewStateResult.history = true;
  }
  const reject = () => {
    if (!v3SourceFileRequestIsCurrent(request)) return null;
    new Notice(uiText("This EPUB could not be matched to one imported book. Import it explicitly from Library."));
    route.opening.cancelled = true;
    retireV3ReaderRoute(route.owner);
    return null;
  };
  const ready = (async () => {
    try {
      if (!v3SourceFileRequestIsCurrent(request)) return null;
      // Startup owns layout-ready. Never make the SDK await this task before it can emit that event.
      if (plugin._v3Startup) {
        const initialRuntime = request.runtimeState, startup = plugin._v3Startup;
        await startup;
        if (plugin._v3Startup !== startup) return null;
        if (!request.runtime && plugin._v3RuntimeState !== initialRuntime && !plugin._dataDisposed
          && reader._v3FileRequest === request && leaf.view === reader
          && reader._v3SwitchRequest === request.switchRequest && !request.cancelled && !route.opening.cancelled
          && plugin._readerUiRoute === route.opening.route && !reader._v3HostClosePromise
          && (!request.workspaceId || request.workspaceId === plugin._v3WorkspaceId)
          && (!request.expectedWorkspaceId || request.expectedWorkspaceId === plugin._v3ExpectedWorkspaceId)) {
          request.runtimeState = plugin._v3RuntimeState;
          request.runtime = request.runtimeState?.enabled ? request.runtimeState.application : null;
          request.service = request.runtime?.readerDataService;
          request.workspaceRoot = request.runtime?.vaultAdapter?.workspaceRoot || "ob-ebook";
          request.workspaceId = plugin._v3WorkspaceId;
          request.expectedWorkspaceId = plugin._v3ExpectedWorkspaceId;
        }
        if (!v3SourceFileRequestIsCurrent(request)) return null;
      }
      if (!managedSource()) return reject();
      if (!request.service?.resolveBookIdBySourcePath) return reject();
      const resolved = await request.service.resolveBookIdBySourcePath(path, g2Context("v3-source-file"));
      if (!v3SourceFileRequestIsCurrent(request)) return null;
      if (!resolved.ok || !isStableId(resolved.value)) return reject();
      route.opening.bookId = resolved.value;
      beginV3ReaderLoading(plugin, resolved.value, leaf.containerEl || reader.containerEl,
        { target: leaf, ordinaryOpening: route.opening });
      // Enter the book-state hook directly; awaiting this leaf's SDK setViewState here would self-wait.
      await reader.setState({ bookId: resolved.value, _v3OpeningRoute: route.opening.route }, request);
      if (!v3SourceFileRequestIsCurrent(request)) return null;
      const layout = await reader._v3LayoutReady;
      if (!v3SourceFileRequestIsCurrent(request) || !layout || layout.bookId !== resolved.value
        || layout.session !== reader._v3Session || layout.hostToken !== reader._v3Token) return null;
      return reader;
    } catch (error) {
      if (v3SourceFileRequestIsCurrent(request)) {
        console.error("GlossTrail: V3 source file route failed", error);
        return reject();
      }
      return null;
    } finally {
      if (!v3SourceFileRequestIsCurrent(request)) {
        const loading = reader._v3Loading;
        if (loading?.ordinaryOpening === route.opening) disposeV3ReaderLoading(loading);
        retireV3ReaderRoute(route.owner);
      }
      // An unrecognized or vanished file leaves the previous tab on screen.
      // Only the last lookup can replace its now-stale confirmation button.
      if (prompt && reader._v3LibraryPrompt === prompt && reader._v3FileRequest === request
        && reader._v3SwitchRequest === request.switchRequest && !reader._v3Session
        && !reader._v3HostClosePromise && !reader._v3Closing && !plugin._dataDisposed
        && leaf.view === reader && reader.leaf === leaf) {
        reader._v3FileRequest = null;
        prompt.resume();
      }
    }
  })();
  settleV3OrdinaryLeafRoute(route, ready);
  return ready;
}
export function publishV3ReaderRoute(leaf, owner, promise) {
  // SDK hooks can close or replace the host before setViewState returns its Promise.
  if (owner.retired || leaf._v3RouteOwner !== owner) return false;
  owner.promise = promise;
  leaf._v3RouteReady = promise;
  return true;
}
export function retireV3ReaderRoute(owner) {
  if (!owner || owner.retired) return;
  owner.retired = true;
  const leaf = owner.leaf;
  if (leaf._v3RouteOwner === owner) {
    if (leaf._v3RouteReady === owner.promise) leaf._v3RouteReady = Promise.resolve(null);
    leaf._v3RouteOwner = null;
  }
  owner.promise = null;
}
export function v3OrdinaryOpeningIsCancelled(reader, bookId = null, route = undefined) {
  const plugin = reader.plugin;
  const routeOwner = reader._v3RouteOwner;
  if (route === undefined && routeOwner?.kind === "backlink" && routeOwner.plugin === plugin
    && !routeOwner.retired && reader.leaf?._v3RouteOwner === routeOwner) return false;
  const leafIntent = reader.leaf?._v3OrdinaryRouteIntent;
  if (route !== undefined) {
    // getState omits this SDK handoff field. Deferred SDK state can still survive a plugin reload;
    // only a live intent from this instance may authorize or revoke its hooks.
    if (leafIntent?.plugin !== plugin) return reader._v3OrdinaryRouteIntent?.plugin === plugin;
    if (leafIntent.route !== route || leafIntent.bookId !== bookId) return true;
    reader._v3OrdinaryRouteIntent = leafIntent;
  } else if (!reader._v3OrdinaryRouteIntent && leafIntent?.plugin === plugin
    && (bookId === null || leafIntent.bookId === bookId)) {
    reader._v3OrdinaryRouteIntent = leafIntent;
  }
  const opening = reader._v3OrdinaryRouteIntent;
  return opening?.plugin === plugin && (bookId === null || opening.bookId === bookId) && opening.cancelled === true;
}
export function trackV3ReaderLoadingLayout(reader, request) {
  const owner = reader._v3Loading;
  if (!v3ReaderLoadingIsCurrent(owner) || owner.failed) return;
  owner.layouts ||= new Set();
  request.loadingDone = new Promise((resolve) => {
    request.settleLoading = () => {
      if (request.loadingError) owner.layoutError = request.loadingError;
      owner.layouts.delete(request); resolve();
    };
  });
  owner.layouts.add(request);
}
export function disposeV3ReaderLoading(owner) {
  if (!owner || owner.disposed) return;
  owner.disposed = true;
  owner.scrollResumePrompt?.close();
  // Revoking presentation releases its waiters, not the actual core/layout task.
  for (const request of owner.layouts || []) request.settleLoading();
  owner.ui?.dispose();
  if (owner.reader?._v3Loading === owner) owner.reader._v3Loading = null;
  if (owner.plugin._v3ReaderLoading === owner) owner.plugin._v3ReaderLoading = null;
  if (owner.reader && !owner.reader._v3Closing) owner.reader._readerUi?.refresh("page");
}
export function v3ReaderLoadingIsCurrent(owner) {
  const plugin = owner?.plugin;
  const instance = plugin?.app?.plugins?.plugins?.["glosstrail"];
  if (!owner || owner.disposed || owner.routed !== false && plugin._v3ReaderLoading !== owner || plugin._dataDisposed
    || plugin.settings?.v3DataEnabled !== true || instance && instance !== plugin
    || owner.runtime && plugin._v3RuntimeState !== owner.runtime
    || owner.scopeIsCurrent && !owner.scopeIsCurrent()
    || owner.requestId !== undefined && plugin._v3BacklinkRequest !== owner.requestId
    || owner.fileRequest && !v3SourceFileRequestIsCurrent(owner.fileRequest)
    || owner.ordinaryOpening?.cancelled === true) return false;
  const reader = owner.reader;
  if (!reader) return !owner.source || !!owner.source.view && owner.source.leaf?.view === owner.source.view;
  if (owner.intent && !v3IntentIsCurrent(reader, owner.intent)) {
    disposeV3ReaderLoading(owner);
    return false;
  }
  if (reader.leaf && reader.leaf.view !== reader) {
    const ordinary = plugin._v3OrdinaryOpening;
    const backlink = reader.leaf._v3BacklinkOpening;
    const deferredOwner = ordinary?.target === reader.leaf && ordinary.request?.reader === reader
      || backlink?.target === reader.leaf && backlink.request?.reader === reader;
    if (!deferredOwner || plugin._g2Readers?.has(reader.leaf.view)
      || reader.leaf.view?.plugin && reader.leaf.view.plugin !== plugin) return false;
  } else if (!reader.leaf && plugin._openReaderModal !== reader) return false;
  return reader.plugin === plugin && reader._v3Loading === owner && !reader._v3HostClosePromise
    && (owner.switchRequest === undefined || reader._v3SwitchRequest === owner.switchRequest)
    && (owner.token === undefined || reader._v3Token === owner.token)
    && (!owner.session || reader._v3Session === owner.session
      && (owner.generation === undefined || owner.session.currentGeneration === owner.generation));
}
export function beginV3ReaderLoading(plugin, bookId, root, options = {}) {
  const routed = options.routed !== false;
  if (routed) disposeV3ReaderLoading(plugin._v3ReaderLoading);
  const owner = { plugin, bookId, routed, target: options.target, source: options.source, requestId: options.requestId,
    params: options.params, ordinaryOpening: options.ordinaryOpening, surfaceRoot: root,
    coverSource: options.coverSource, showingCover: false,
    hostReady: false, targetReady: options.requestId === undefined,
    routeSettled: options.requestId === undefined, failed: false, disposed: false };
  if (routed) plugin._v3ReaderLoading = owner;
  owner.ui = createReaderLoadingUi({ root, uiText, icon: renderSvgIcon,
    isCurrent: () => v3ReaderLoadingIsCurrent(owner),
    onSlow: () => { if (v3ReaderLoadingIsCurrent(owner)) new Notice(uiText(READER_LOADING_SLOW_MESSAGE)); },
    onClose: () => {
      if (!v3ReaderLoadingIsCurrent(owner)) return;
      const reader = owner.reader;
      if (!reader) {
        // This cancels only the route/UI intent. In-flight core work is not claimed cancelled.
        if (owner.requestId !== undefined) plugin._v3BacklinkRequest++;
        const opening = owner.ordinaryOpening;
        if (opening?.plugin === plugin && opening.target === owner.target) {
          opening.cancelled = true;
          opening.request = null;
          const route = owner.target?._v3RouteOwner;
          if (route?.token === opening.routeToken) retireV3ReaderRoute(route);
          if (plugin._v3OrdinaryOpening === opening) plugin._v3OrdinaryOpening = null;
        }
        disposeV3ReaderLoading(owner);
      } else if (!reader._v3Closing && reader._v3Session?.isCurrent(reader._v3Session.currentGeneration)) {
        void requestV3ReaderClose(reader).catch((error) => console.error("GlossTrail: loading close failed", error));
      } else closeOwnedV3ReaderHost(reader);
    },
    onRetry: () => { void retryV3ReaderLoading(owner); },
  });
  return owner;
}
export function adoptV3ReaderLoading(reader, bookId, switchRequest, deferPresentation = false, coverSource = null) {
  if (v3OrdinaryOpeningIsCancelled(reader, bookId)) return null;
  const plugin = reader.plugin;
  let owner = v3ReaderLoadingIsCurrent(reader._v3Loading) ? reader._v3Loading
    : v3ReaderLoadingIsCurrent(plugin._v3ReaderLoading) ? plugin._v3ReaderLoading : null;
  const backlink = reader._v3PendingBacklink || reader.leaf?._v3PendingBacklink || reader._v3BacklinkNavigation?.request;
  const routed = reader._v3LoadingRouted === true || reader instanceof Modal || !!backlink
    || plugin._v3OrdinaryOpening?.target === reader.leaf;
  const root = reader instanceof Modal ? reader.modalEl : reader.containerEl;
  if (owner) {
    // A delayed SDK hook cannot adopt or replace a newer route's layer, even for the same book.
    if (owner.target && owner.target !== reader && owner.target !== reader.leaf
      || owner.reader && owner.reader !== reader
      || owner.requestId !== undefined && owner.requestId !== backlink?.id) {
      if (routed) return null;
      owner = null; // Independent restored leaves retain independent masks; they are not a new user route.
    }
    if (owner?.reader === reader && owner.bookId === bookId && owner.failed && !owner.retryable) return null;
  }
  if (!owner || owner.bookId !== bookId || owner.failed) {
    owner = beginV3ReaderLoading(plugin, bookId, root, {
      routed, target: reader.leaf || reader, coverSource,
      requestId: backlink && backlink.id === plugin._v3BacklinkRequest ? backlink.id : undefined,
    });
  }
  owner.source = null;
  owner.target = reader.leaf || reader;
  owner.reader = reader;
  if (owner.routed) reader._v3LoadingRouted = true;
  owner.switchRequest = switchRequest;
  owner.token = reader._v3Token;
  reader._v3Loading = owner;
  // A DeferredView can invoke the host before publishing it. Do not ask the UI to
  // validate/attach until the exact layout/backlink request has been bound below.
  if (deferPresentation || !v3ReaderLoadingIsCurrent(owner)) return owner;
  if (reader.leaf && owner.requestId !== undefined && owner.surfaceRoot !== root) {
    // An inactive desktop target may stay hidden throughout source loading and asynchronous reveal.
    // Keep the interactive route surface; the same controller masks the target before it can paint.
    owner.revealRoot = root;
    owner.ui.addRoot(root);
  } else {
    owner.ui.attach(root);
    owner.surfaceRoot = root;
  }
  return owner;
}
export function showV3ReaderLoadingCover(owner) {
  if (!v3ReaderLoadingIsCurrent(owner) || !owner.plugin._v3RuntimeState?.enabled) return;
  owner.runtime = owner.plugin._v3RuntimeState;
  const source = owner.coverSource, view = source?.view;
  // Decoration belongs to this opening, not to a reused leaf's return-focus
  // record. The Session alone owns the source read and content verification.
  const cover = view?.plugin === owner.plugin && source.leaf?.view === view ? view._getG2ReaderCover?.(owner.bookId) : null;
  owner.showingCover = Boolean(cover);
  owner.ui.setCover(cover ?? null);
}
export async function inspectV3ReaderMissingSource(owner) {
  if (!v3ReaderLoadingIsCurrent(owner)) return null;
  const paths = v3WorkspacePaths(owner.plugin);
  const plugin = owner.plugin, runtime = owner.runtime, workspaceId = plugin._v3WorkspaceId;
  const service = runtime?.enabled === true ? runtime.application?.readerDataService : null;
  const session = owner.session, generation = session?.currentGeneration;
  const current = () => v3ReaderLoadingIsCurrent(owner) && owner.session === session
    && (!session || session.currentGeneration === generation) && plugin._v3WorkspaceId === workspaceId
    && plugin._v3ExpectedWorkspaceId === workspaceId && plugin._v3RuntimeState === runtime
    && runtime?.enabled === true && runtime.application?.readerDataService === service;
  if (!current() || !isStableId(workspaceId) || typeof service?.validateExistingWorkspace !== "function"
    || typeof service?.queryBook !== "function") return null;
  const context = { ...g2Context("v3-missing-source"), bookId: owner.bookId };
  try {
    const checked = await service.validateExistingWorkspace(context, workspaceId);
    if (!current() || !checked?.ok || checked.value?.workspaceId !== workspaceId) return null;
    const queried = await service.queryBook(owner.bookId, context);
    if (!current() || !queried?.ok || validateReaderBookProjection(queried.value)
      || queried.value.book.bookId !== owner.bookId) return null;
    const projection = queried.value;
    // A generic 'missing' may refer to the marker, book record or another dependency.
    // Only a validated book's own source path can establish this presentation state.
    const exists = await new ObsidianVaultAdapter(plugin.app.vault, undefined, paths.V3_ROOT).exists(`${paths.V3_ROOT}/${projection.book.source.path}`, context);
    if (!current() || !exists.ok || exists.value !== false) return null;
    const coverage = projection.coverage;
    const notePath = projection.markdownStatus === "available" && isProjectionCoverageV1(coverage)
      && coverage.workspaceId === workspaceId && coverage.bookId === owner.bookId
      && coverage.notePath === `${paths.V3_ROOT}/${projection.book.note.path}` ? coverage.notePath : null;
    return { notePath };
  } catch { return null; }
}
export async function showV3ReaderMissingSource(owner) {
  const missing = await inspectV3ReaderMissingSource(owner);
  if (!missing || !v3ReaderLoadingIsCurrent(owner)) return false;
  const closeMissingModal = async () => {
    if (!v3ReaderLoadingIsCurrent(owner) || !(owner.reader instanceof Modal)) return;
    const reader = owner.reader;
    // Reveal the destination only after it opens, using the same close/drain path as the loading panel.
    if (!reader._v3Closing && reader._v3Session?.isCurrent(reader._v3Session.currentGeneration)) await requestV3ReaderClose(reader);
    else closeOwnedV3ReaderHost(reader);
  };
  const action = missing.notePath ? {
    label: uiText("Open Markdown note"),
    onClick: () => invokeV3UiAction(async () => {
      if (owner.openingMissingNote || !v3ReaderLoadingIsCurrent(owner)) return;
      owner.openingMissingNote = true;
      try {
        // Requery the owned binding at activation; never retain a caller/UI-supplied path.
        const latest = await inspectV3ReaderMissingSource(owner);
        if (!v3ReaderLoadingIsCurrent(owner)) return;
        if (!latest?.notePath) { new Notice(uiText("Could not open this book's Markdown note.")); return; }
        const file = owner.plugin.app.vault.getAbstractFileByPath(latest.notePath);
        if (!(file instanceof TFile) || file.path !== latest.notePath || file.extension !== "md") {
          new Notice(uiText("No readable Markdown note is available for this book.")); return;
        }
        await owner.plugin.app.workspace.getLeaf("tab").openFile(file);
        await closeMissingModal();
      } finally { owner.openingMissingNote = false; }
    }),
  } : {
    label: uiText("Back to library"),
    onClick: () => invokeV3UiAction(async () => {
      if (!v3ReaderLoadingIsCurrent(owner)) return;
      await owner.plugin.openLibrary();
      await closeMissingModal();
    }),
  };
  failV3ReaderLoading(owner, uiText("The original book file is missing. Your reading assets were kept; you can still use available Markdown notes."), action);
  return true;
}
export function failV3ReaderLoading(owner, message, action) {
  if (!v3ReaderLoadingIsCurrent(owner) || owner.failed) return;
  owner.failed = true;
  owner.nonRetryable = !!action;
  owner.ui.fail(message, false, action);
  if (owner.reader) owner.reader._v3ActionsEnabled = false;
  void settleV3ReaderLoadingTask(owner);
}
export async function settleV3ReaderLoadingTask(owner) {
  if (!v3ReaderLoadingIsCurrent(owner) || !owner.failed || !owner.routeSettled || owner.cleanupStarted
    || owner.reader && !owner.hostSettled) return;
  owner.cleanupStarted = true;
  const reader = owner.reader;
  if (!reader) { owner.retryable = true; owner.ui.setRetryable(true); return; }
  try {
    // Failure UI is not a cancellation primitive. Drain the real task before disposing its Session.
    try { await owner.task; }
    catch (error) { console.error("GlossTrail: failed opening task drained", error); }
    try { await reader._v3BuildChain; }
    catch (error) { console.error("GlossTrail: failed opening layout drained", error); }
    await reader._v3PendingPositionSaves;
    if (!v3ReaderLoadingIsCurrent(owner)) return;
    reader._v3BookUnsubscribe?.(); reader._v3BookUnsubscribe = null;
    reader._v3ResizeObs?.disconnect(); reader._v3ResizeObs = null;
    const session = reader._v3Session;
    if (session) {
      // dispose deliberately advances this exact Session's generation; switch/token/instance still fence the drain.
      owner.generation = undefined;
      const result = await disposeV3ReaderSession(reader, session, "v3-loading-failure");
      if (!v3ReaderLoadingIsCurrent(owner)) return;
      if (!result.ok) {
        console.error("GlossTrail: failed opening cleanup incomplete", result.error);
        const draft = session.readingStateDraft;
        if (draft) retainV3Draft(reader, { ...draft, kind: "reading-state", error: result.error.code });
        return;
      }
      owner.session = null;
      reader._v3Session = null;
    }
    // Missing original UI requires closing/reopening via the SDK, not an in-place data retry.
    if (!reader.areaEl || !reader.hlPopup || owner.nonRetryable) return;
    owner.retryable = true;
    owner.ui.setRetryable(true);
  } catch (error) {
    console.error("GlossTrail: failed opening cleanup failed", error);
  }
}
export async function retryV3ReaderLoading(owner) {
  if (!v3ReaderLoadingIsCurrent(owner) || !owner.retryable || owner.retrying) return;
  owner.retrying = true;
  owner.retryable = false;
  owner.ui.setRetryable(false);
  try {
    if (owner.params) {
      if (owner.reader) {
        // This failed Session has already drained/disposed. Re-enter the existing URI route, not a fake same-book reuse.
        if (owner.reader.leaf) await owner.reader.leaf.detach();
        else { owner.reader.close(); await owner.reader._v3HostClosePromise; }
      }
      await openV3BookNoteBacklink(owner.plugin, owner.params);
    } else if (owner.reader) {
      const reader = owner.reader;
      // Session cleanup above removes the same-book setState fast path before a retry is enabled.
      disposeV3ReaderLoading(owner);
      if (reader instanceof Modal) await startV3ReaderHost(reader, owner.bookId);
      else await reader.setState(owner.expectedWorkspaceId === undefined ? { bookId: owner.bookId }
        : { bookId: owner.bookId, workspaceId: owner.expectedWorkspaceId });
    } else owner.plugin.openReaderForBook(owner.bookId);
  } catch (error) {
    console.error("GlossTrail: reader loading retry failed", error);
    if (v3ReaderLoadingIsCurrent(owner)) {
      owner.ui.fail(uiText("Could not display book safely"));
      owner.retryable = true; owner.ui.setRetryable(true);
    }
  } finally { owner.retrying = false; }
}
export async function finishV3ReaderLoading(owner) {
  if (!v3ReaderLoadingIsCurrent(owner) || owner.failed || !owner.hostReady || !owner.targetReady || owner.finishing) return;
  owner.finishing = true;
  try {
    const reader = owner.reader;
    // Restore/reveal may change the measured host after the first build. Accept
    // that initialization resize now; do not wait for arbitrary future callbacks.
    const width = reader?.areaEl?.clientWidth, height = reader?.areaEl?.clientHeight;
    if (width && height && (Math.abs(width - reader.pager.builtWidth) >= 8
      || reader.pager.builtHeight > 0 && Math.abs(height - reader.pager.builtHeight) >= 8)
      && !owner.layouts?.size) reader._v3KeyboardResize?.();
    const currentProjection = () => {
      const refresh = reader?._v3ProjectionRefresh;
      return refresh?.owner === reader && refresh.plugin === owner.plugin && refresh.bookId === owner.bookId
        && refresh.hostToken === owner.token && refresh.session === owner.session
        && refresh.generation === owner.generation ? refresh : null;
    };
    let build, projection;
    do {
      build = reader?._v3BuildChain;
      projection = currentProjection();
      const layouts = [...(owner.layouts || [])];
      if (build) await build;
      if (!v3ReaderLoadingIsCurrent(owner) || owner.failed) return;
      await Promise.all([...layouts.map((request) => request.loadingDone), projection?.done]);
      if (!v3ReaderLoadingIsCurrent(owner) || owner.failed) return;
      if (owner.layoutError) throw owner.layoutError;
      if (projection === currentProjection() && projection?.error) throw projection.error;
      // A refresh may replace the initial read while restore or final reflow is
      // awaiting. Join its paint too before removing this exact opening's mask.
    } while (build !== reader?._v3BuildChain || owner.layouts?.size || projection !== currentProjection());
    disposeV3ReaderLoading(owner);
  } catch (error) {
    console.error("GlossTrail: final reader layout failed", error);
    failV3ReaderLoading(owner, uiText("Could not display book safely"));
  } finally { owner.finishing = false; }
}
export const SAVED_READER_WORKSPACE_UNAVAILABLE = "This saved reader tab belongs to an unavailable reading library. Open the book from its Library.";

// A pre-scope tab only identifies a book within some library. Even a single
// visible root may be a different library after a move, restore or rebinding.
export function confirmV3SavedReaderLibrary(reader, bookId, workspaceId) {
  const plugin = reader.plugin, leaf = reader.leaf, app = reader.app;
  const { workspace, vault } = app;
  const state = plugin._v3RuntimeState, runtime = state.application;
  const service = runtime.readerDataService, root = runtime.vaultAdapter?.workspaceRoot;
  if (!workspaceId || !root || !service || leaf?.view !== reader) {
    setV3ReaderStatus(reader, SAVED_READER_WORKSPACE_UNAVAILABLE);
    return;
  }
  const token = reader._v3Token, sequence = reader._v3SwitchRequest;
  const saved = reader._v3ReaderViewState;
  const status = reader._v3Status;
  reader._v3StatusKey = null;
  reader._v3StatusArgs = [];
  reader._v3StatusUntil = Infinity;
  status.empty();
  status.classList.add("obe-reader-library-prompt");
  status.hidden = false;
  const message = status.createDiv();
  const confirm = status.createEl("button", { cls: "obe-reader-confirm-library" });
  confirm.type = "button";
  const refresh = () => {
    message.setText(uiText("This old tab did not save its library. Only open book {0} here if {1} is the original library. Otherwise, reopen it from the original Library.", bookId, root));
    confirm.setText(uiText("Open in this library"));
  };
  const sameLibrary = () => reader.app === app && plugin.app === app && app.workspace === workspace
    && app.vault === vault && verifiedV3ReaderWorkspaceId(plugin) === workspaceId
    && plugin._v3RuntimeState === state && state.application === runtime
    && runtime.readerDataService === service && runtime.vaultAdapter?.workspaceRoot === root;
  const prompt = { button: confirm, refresh, resume() {
    if (sameLibrary() && reader.plugin === plugin && reader._v3Token === token && reader._v3ReaderViewState === saved) {
      confirmV3SavedReaderLibrary(reader, bookId, workspaceId);
    } else setV3ReaderStatus(reader, SAVED_READER_WORKSPACE_UNAVAILABLE);
  } };
  reader._v3LibraryPrompt = prompt;
  refresh();
  confirm.addEventListener("click", () => {
    if (reader._v3LibraryPrompt !== prompt || reader._v3Status !== status
      || !confirm.isConnected || status.hidden || confirm.disabled || status.parentElement !== reader.contentEl
      || reader._v3ReaderViewState !== saved || reader._v3SwitchRequest !== sequence || reader._v3Token !== token
      || reader._v3Closing || reader._v3HostClosePromise || reader._v3Session || reader._v3FileRequest
      || reader.leaf !== leaf || leaf.view !== reader || reader.plugin !== plugin) return;
    confirm.disabled = true;
    if (!sameLibrary()) {
      setV3ReaderStatus(reader, SAVED_READER_WORKSPACE_UNAVAILABLE);
      return;
    }
    // Re-enter the normal scoped path. Its own check survives every await.
    reader._v3ConfirmedTab = { bookId, workspaceId, async save() {
      if (sameLibrary() && reader.leaf === leaf && leaf.view === reader && reader.plugin === plugin
        && !reader._v3HostClosePromise && reader._v3ReaderViewState?.workspaceId === workspaceId) {
        await workspace.requestSaveLayout?.();
      }
    } };
    void reader.setState({ bookId, workspaceId }).catch(error => {
      console.error("GlossTrail: confirmed reader restore failed", error);
    });
  });
}

export function verifiedV3ReaderWorkspaceId(plugin) {
  const workspaceId = plugin?._v3WorkspaceId;
  const owner = plugin?.app?.plugins?.plugins?.["glosstrail"];
  return isStableId(workspaceId) && workspaceId === plugin._v3ExpectedWorkspaceId
    && plugin._v3RuntimeState?.enabled === true && plugin.settings?.v3DataEnabled === true
    && !plugin._dataDisposed && (!owner || owner === plugin) ? workspaceId : null;
}

export function startV3ReaderHost(reader, bookId, ...savedScope) {
  if (v3OrdinaryOpeningIsCancelled(reader, bookId)) return Promise.resolve();
  const previousSwitch = reader._v3SwitchRequest;
  const task = openV3ReaderHost(reader, bookId, ...savedScope);
  const owner = reader._v3Loading;
  if (reader._v3SwitchRequest === previousSwitch) return task;
  reader._v3HostOpening = task;
  if (owner) {
    owner.task = task;
    void task.then(() => {
      if (owner.task !== task) return;
      owner.hostSettled = true;
      void settleV3ReaderLoadingTask(owner);
    }, (error) => {
      console.error("GlossTrail: reader opening task failed", error);
      if (owner.task !== task) return;
      owner.hostSettled = true;
      failV3ReaderLoading(owner, uiText("Could not display book safely"));
    });
  }
  return task;
}
export function v3BacklinkRequestOwnsHost(opening, request) {
  const reader = request?.reader;
  return !!reader && opening.request === request && request.bookId === opening.bookId
    && reader.leaf === opening.target && reader.plugin === opening.plugin
    && reader._v3BookId === request.readerBookId && reader._v3SwitchRequest === request.switchRequest
    && reader._v3Token === request.token && reader._v3LayoutReady === request.layout
    && !reader._v3HostClosePromise;
}
export function prepareV3BacklinkNavigation(reader, request) {
  const session = reader._v3Session;
  const previous = reader._v3BacklinkNavigation;
  if (previous?.request === request && previous.session === session && previous.generation === session?.currentGeneration) return previous;
  reader._v3PendingBacklink = request;
  if (!session || reader._v3Closing || reader._v3BookId !== request.bookId) return null;
  const binding = { request, session, generation: session.currentGeneration, hostToken: reader._v3Token,
    navigationToken: session.recordNavigation("highlight-backlink"), intent: makeV3IntentToken(reader),
    originCapture: captureV3SemanticOrigin(reader) };
  // The accepted backlink owns layout/book verification too, not just final locator resolution.
  pauseV3SemanticReturnBudget(reader, binding);
  reader._v3BacklinkNavigation = binding;
  reader._v3PendingBacklink = null;
  if (reader.leaf?._v3PendingBacklink === request) reader.leaf._v3PendingBacklink = null;
  return binding;
}
export async function openV3BookNoteBacklink(plugin, params) {
  const uiSource = captureV3ReaderSource(plugin);
  let identity;
  let requestId;
  let returnReader;
  let returnBinding;
  let loading;
  const fail = (reason, category) => {
    if (loading?.disposed) return { status: "stale" };
    let message;
    if (requestId === undefined || plugin._v3BacklinkRequest === requestId) {
      if (category === "book-missing") {
        message = uiText("Book not found: {0}", identity?.bookId || "");
      } else if (category === "highlight-missing") {
        message = uiText("Highlight not found");
      } else if (reason !== "stale") {
        const typedTarget = category === "locator-unavailable"
          && ["approximate", "ambiguous", "missing", "source-changed", "source-missing"].includes(reason);
        const summaryKey = typedTarget ? v3NavigationFeedbackKey(reason)
          : category === "reader-unavailable" ? "The reader is unavailable"
          : category === "locator-unavailable" ? "The highlight location is unavailable"
            : ({
              "invalid-input": "Invalid book-note link",
              "foreign-workspace": "This link belongs to another workspace",
              "v3-unavailable": "The reader is unavailable",
              unsupported: "The reader is unavailable",
              "reader-unavailable": "The reader is unavailable",
              "annotation-unavailable": "The highlight is not available in a consistent state",
              missing: "Book data could not be verified",
              "source-changed": "Book data changed while opening the highlight",
              conflict: "Book data changed while opening the highlight",
              cancelled: "Opening the highlight was cancelled",
              partial: "Book data is incomplete",
              failed: "Could not open the highlight",
              "security-rejected": "Book data could not be verified",
              "layout-unavailable": "The highlight location is unavailable",
              exact: "The highlight location is unavailable",
              approximate: "The highlight location is unavailable",
              ambiguous: "The highlight location is unavailable",
              "source-missing": "The highlight location is unavailable",
            })[reason] || "Could not open the highlight";
        message = uiText("Could not open book: {0}", uiText(summaryKey));
      }
      if (message) {
        if (!loading?.failureNotified) new Notice(message);
        if (loading) loading.failureNotified = true;
        failV3ReaderLoading(loading, message);
        // Preflight rejection has no Reader to recover; return to the original surface.
        if (loading && !loading.reader) disposeV3ReaderLoading(loading);
      }
    }
    return { status: "failed", reason };
  };
  try {
    // Obsidian already decodes callback values; capture identities before startup or other awaits.
    const parsed = parseBookNoteBacklinkParamsV3(params);
    if (!parsed.ok) return fail("invalid-input");
    identity = parsed.value;
    requestId = (plugin._v3BacklinkRequest || 0) + 1;
    plugin._v3BacklinkRequest = requestId;
    plugin._readerUiRoute = (plugin._readerUiRoute || 0) + 1;
    disposeV3ReaderLoading(plugin._v3ReaderLoading);
    if (plugin._dataDisposed || plugin.settings.v3DataEnabled !== true) return fail("v3-unavailable");
    const existingReader = isMobileHost(plugin.app) ? plugin._openReaderModal
      : plugin.app.workspace.getLeavesOfType(V3_VIEW_TYPE).find((leaf) => leaf.view._v3BookId === identity.bookId)?.view;
    const predecessor = () => existingReader?.plugin === plugin && existingReader._v3BookId === identity.bookId
      && !existingReader._v3Closing && !existingReader._v3HostClosePromise ? existingReader : null;
    const ownsReadySession = (host, ready) => ready?.session && ready.session === host._v3Session
      && ready.hostToken === host._v3Token && ready.session.isCurrent(ready.generation);
    const existing = predecessor();
    const reuseReady = ownsReadySession(existing, existing?._v3PresentationReady);
    if (!reuseReady) {
      const coverLeaf = plugin.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE)
        .find(leaf => leaf.view?.plugin === plugin && leaf.view._getG2ReaderCover?.(identity.bookId));
      loading = beginV3ReaderLoading(plugin, identity.bookId,
        uiSource?.leaf?.containerEl || uiSource?.view?.containerEl || plugin.app.workspace.containerEl,
        { source: uiSource, coverSource: coverLeaf ? { leaf: coverLeaf, view: coverLeaf.view } : uiSource, requestId, params: Object.freeze({ ...params }) });
      if (existing?._v3HostOpening) loading.predecessor = existing;
    }
    if (plugin._v3Startup) await plugin._v3Startup;
    if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
    const application = plugin._v3RuntimeState?.enabled && plugin._v3RuntimeState.application;
    if (plugin._dataDisposed || plugin.settings.v3DataEnabled !== true || !application?.readerDataService.queryBook) return fail("v3-unavailable");
    if (identity.workspaceId !== plugin._v3WorkspaceId) return fail("foreign-workspace");
    const position = identity.position;
    let locator;
    const checkTarget = (projection) => {
      if (position) {
        const issue = projection.diagnostics.find(item => item.kind === "source-missing" || item.kind === "source-changed");
        if (issue || projection.book.source.sha256.toLowerCase() !== position.sha256) return fail(issue?.kind || "source-changed", "locator-unavailable");
        return;
      }
      const entry = projection.entries.find(item => item.annotationId === identity.annotationId);
      if (entry?.state !== "consistent" || !entry.locator) {
        return fail("annotation-unavailable", !entry || entry.state === "tombstoned" ? "highlight-missing" : undefined);
      }
      locator = entry.locator;
    };
    const request = Object.freeze({ id: requestId, ...identity });
    let reader = reuseReady ? existingReader : null;
    if (reader) {
      returnReader = reader;
      returnBinding = prepareV3BacklinkNavigation(reader, request);
    } else {
      // The Store-backed query rechecks the active marker before any cold reader/source is opened.
      const preflight = await application.readerDataService.queryBook(identity.bookId, {
        ...g2Context("v3-backlink-preflight"), bookId: identity.bookId,
      });
      if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
      if (v3ReaderLoadingIsCurrent(loading) && preflight.ok) {
        loading.ui.setTitle(preflight.value.book.metadata.title);
        showV3ReaderLoadingCover(loading);
      }
      if (!preflight.ok) {
        // Store.queryBook reports `missing` only for the BookDocument; a missing BookNotes file is projected as `markdownStatus: missing`.
        return fail(preflight.error.code, preflight.error.code === "missing" ? "book-missing" : undefined);
      }
      const failure = checkTarget(preflight.value);
      if (failure) return failure;
      // Another URI must not turn an unresolved same-book core task into a concurrent retry.
      // The host never waits for backlink completion, so joining this task cannot form that cycle.
      const prior = predecessor();
      if (prior) {
        prior._v3PendingBacklink = request;
        if (prior.leaf) prior.leaf._v3PendingBacklink = request;
        returnReader = prior;
        returnBinding = prepareV3BacklinkNavigation(prior, request);
        if (prior._v3HostOpening) await prior._v3HostOpening;
      }
      if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
      const completed = prior?._v3PresentationReady;
      if (prior?._v3Session) {
        // A settled failed host still owes its safe cleanup before any new source load.
        loading = adoptV3ReaderLoading(prior, identity.bookId, prior._v3SwitchRequest);
        if (!loading) return { status: "stale" };
        loading.hostSettled = true; loading.task = prior._v3HostOpening;
        if (!ownsReadySession(prior, completed)) return fail("reader-unavailable");
        reader = prior;
        loading.session = completed.session; loading.generation = completed.generation;
        loading.hostReady = true;
      } else {
        const target = plugin.openReaderForBook(identity.bookId, request, uiSource);
        if (!target) return fail("reader-unavailable");
        reader = await target._v3RouteReady;
        if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
      }
    }
    if (!reader) return fail("reader-unavailable");
    const ready = await reader._v3LayoutReady;
    if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
    if (!ownsReadySession(reader, ready) || ready.bookId !== identity.bookId || reader._v3Closing) return fail("reader-unavailable");
    const binding = prepareV3BacklinkNavigation(reader, request);
    returnReader = reader;
    returnBinding = binding;
    if (v3ReaderLoadingIsCurrent(loading) && binding) loading.intent = binding.intent;
    const current = () => plugin._v3BacklinkRequest === requestId && !plugin._dataDisposed
      && plugin.settings.v3DataEnabled === true && identity.workspaceId === plugin._v3WorkspaceId
      && !reader._v3Closing && reader._v3Session === ready.session && reader._v3Token === ready.hostToken
      && ready.session.isNavigationCurrent(binding.generation, binding.navigationToken) && v3IntentIsCurrent(reader, binding.intent);
    if (!binding || !current()) return { status: "stale" };
    const projected = await ready.session.queryBook(g2Context("v3-backlink-query"));
    if (!current()) return { status: "stale" };
    if (!projected.ok) {
      return fail(projected.error.code, projected.error.code === "missing" ? "reader-unavailable" : undefined);
    }
    const failure = checkTarget(projected.value);
    if (failure) return failure;
    const latestBook = await application.readerDataService.loadBook(identity.bookId, {
      ...g2Context("v3-backlink-source-check"), bookId: identity.bookId,
    });
    if (!current()) return { status: "stale" };
    if (!latestBook.ok) return fail(latestBook.error.code);
    const source = projected.value.book.source;
    if (latestBook.value.bookId !== identity.bookId || latestBook.value.revision !== projected.value.book.revision
      || latestBook.value.source.path !== source.path || latestBook.value.source.sha256 !== source.sha256
      || latestBook.value.source.byteSize !== source.byteSize || latestBook.value.note.path !== projected.value.book.note.path) return fail("conflict");
    if (position) {
      const section = reader._v3Sections?.[position.section];
      if (reader._v3BookDocument?.source?.sha256?.toLowerCase() !== position.sha256 || !section) return fail("missing", "locator-unavailable");
      locator = captureEpubTextLocatorAt(indexProjectedEpubText(section.nodes, section.sourceHref), position.start, position.end);
      if (!locator) return fail("missing", "locator-unavailable");
    } else {
      const target = latestBook.value.annotations.find((annotation) => annotation.annotationId === identity.annotationId);
      if (!target || target.projectionState !== "consistent"
        || latestBook.value.tombstones?.some((tombstone) => tombstone.annotationId === identity.annotationId)
        || !v3SameSelector({ kind: target.locator.kind, payload: target.locator }, locator)) return fail("conflict");
    }
    const located = await navigateV3ReaderLocator(reader, locator, { reason: "backlink", navigationBinding: binding,
      captureSource: position ? { sha256: position.sha256, byteSize: source.byteSize } : undefined });
    if (plugin._v3BacklinkRequest !== requestId) return { status: "stale" };
    if (!located.ok) return located.reason === "stale" ? { status: "stale" }
      : fail(located.reason, located.resolution
        || ["approximate", "ambiguous", "missing", "source-changed", "source-missing"].includes(located.reason)
        ? "locator-unavailable" : undefined);
    if (uiSource && uiSource.leaf !== reader.leaf) reader._readerUiSource = uiSource;
    if (v3ReaderLoadingIsCurrent(loading)) {
      loading.targetReady = true;
      // Do not make layoutReady wait for us: the host still has projection/restore work after that signal.
      await loading.task;
      if (plugin._v3BacklinkRequest !== requestId || plugin._dataDisposed || reader._v3Closing
        || reader._v3Token !== ready.hostToken || reader._v3Session !== ready.session
        || !v3IntentIsCurrent(reader, binding.intent)) return { status: "stale" };
      if (loading.failed || !loading.hostReady) return fail("reader-unavailable");
      await finishV3ReaderLoading(loading);
    }
    return { status: located.resolution.status, bookId: identity.bookId, annotationId: identity.annotationId,
      resolution: located.resolution };
  } catch (error) {
    console.error("GlossTrail: V3 backlink navigation failed", { message: error?.message || "failed" });
    return fail("failed");
  } finally {
    if (loading) {
      if (plugin._v3BacklinkRequest !== requestId) disposeV3ReaderLoading(loading);
      // Run after this async route has returned, not from inside its still-running finally.
      void Promise.resolve().then(() => {
        loading.routeSettled = true;
        void settleV3ReaderLoadingTask(loading);
      });
    }
    if (returnReader) resumeV3SemanticReturnBudget(returnReader, returnBinding?.returnPause);
  }
}
export function nextV3ReaderToken(reader) {
  reader._v3StopPlatePaint?.(); reader._v3StopPlatePaint = null;
  reader._v3FindSheet?.dispose(); reader._v3FindSheet = null;
  reader._v3Keyboard?.dispose();
  const current = Number.isSafeInteger(reader._v3Token) ? reader._v3Token : 0;
  reader._v3Token = current + 1;
  cancelV3ProjectionRefresh(reader);
  reader._v3StateCopyQuery?.controller.abort();
  reader._v3StateCopyQuery = null;
  reader._v3StateCopyCanonicalCheck = null;
  reader._v3StateCopyCanonicalEvidence = null;
  reader._v3StateCopyProtection = null;
  reader._v3StateCopies = null;
  reader._v3StateCopyQueryError = null;
  reader._v3StateCopyNoticeAction = null;
  clearV3SemanticReturn(reader);
  window.clearTimeout(reader._v3SelectionCaptureTimer);
  reader._v3SelectionCaptureTimer = null;
  closeV3HighlightPopup(reader, true);
  reader._v3LayoutNavigation = null;
  reader._v3ReflowAnchor = null;
  reader._v3ImagePlacement = null;
  reader._v3BacklinkNavigation = null;
  reader._v3DeferredPopupResize = false;
  return reader._v3Token;
}
export function v3ImageChapterFullyVisible(pager, sectionIndex) {
  const section = pager.flow.querySelector(`section[data-section-index="${sectionIndex}"]`);
  const clip = pager.clip?.getBoundingClientRect();
  if (!section || !clip || !(clip.width > 0 && clip.height > 0) || section.querySelector(".obe-epub-image-unavailable")) return false;
  const images = section.querySelectorAll('img:not([data-obe-epub-image="marker"]):not([data-obe-epub-image="decorative"])');
  return images.length > 0 && Array.from(images).every(image => {
    const box = image.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.left >= clip.left - 1 && box.right <= clip.right + 1
      && box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1;
  });
}
export function setV3ReaderStatus(reader, key, ...args) {
  const silentProgress = ["Changes waiting to save", "Saving changes…", "Preparing highlight…",
    "Highlight saved; display is updating…"].includes(key);
  const bufferedFailureKey = "Could not save changes; pending changes were kept";
  // A later ticket's ordinary progress must not erase an earlier recoverable failure.
  if (silentProgress && reader._v3StatusKey === bufferedFailureKey) return;
  if (reader._v3LibraryPrompt) reader._v3Status.classList.remove("obe-reader-library-prompt");
  reader._v3LibraryPrompt = null;
  reader._v3StatusKey = key;
  reader._v3StatusArgs = args;
  const progress = key === "Opening book…" || key === "Recovering pending highlights…";
  const bufferedFailure = key === bufferedFailureKey;
  const unavailableWorkspace = key === SAVED_READER_WORKSPACE_UNAVAILABLE;
  if (unavailableWorkspace && reader._v3Status?.parentElement !== reader.contentEl) {
    reader._v3Status = reader.contentEl.createDiv("obe-reader-status");
  }
  // Keep ordinary highlight progress for settlement and on-demand status, not
  // as a page overlay or Notice. A recoverable failure still needs feedback.
  const localStatus = progress || silentProgress || bufferedFailure || unavailableWorkspace;
  const loading = reader._v3Loading;
  const loadingCurrent = v3ReaderLoadingIsCurrent(loading);
  if (progress && loadingCurrent && !loading.failed) loading.ui.setMessage(uiText(key, ...args));
  // Feedback receipts belong to requests, not to the visibility of the progress element.
  reader._v3StatusUntil = localStatus ? Infinity : Date.now() + 4000;
  const status = reader._v3Status;
  if (status) {
    status.hidden = silentProgress || !localStatus || progress && loadingCurrent;
    status.setAttribute?.("role", "status");
    status.setAttribute?.("aria-live", "polite");
    status.setAttribute?.("aria-atomic", "true");
    status.setText(uiText(key, ...args));
  }
  const visibleSuccess = ["Highlight saved", "Highlight color changed", "Highlight removed", "Highlight and note removed"].includes(key);
  const openingFailure = loadingCurrent && ["Could not open book: {0}", "Could not display book safely", "Reader unavailable"].includes(key);
  if (!localStatus && !visibleSuccess && !openingFailure && !reader._v3Closing && reader.plugin?._dataDisposed !== true && v3NoteRequestOwner(reader) === reader) {
    new Notice(uiText(key, ...args), 4000);
  }
}
export function v3StateCopyOwner(reader) {
  const session = reader._v3Session, bookId = reader._v3BookId;
  const owner = { session, bookId, workspaceId: reader.plugin?._v3WorkspaceId,
    generation: session?.currentGeneration, hostToken: reader._v3Token };
  return typeof owner.workspaceId === "string" && v3StateCopyOwnerIsCurrent(reader, owner) ? owner : null;
}
export function v3StateCopyOwnerIsCurrent(reader, owner) {
  return !!owner?.session && reader.plugin?.settings?.v3DataEnabled === true && reader.plugin._dataDisposed !== true
    && v3NoteRequestOwner(reader) === reader
    && reader.plugin._v3WorkspaceId === owner.workspaceId && reader._v3BookId === owner.bookId
    && owner.session.currentBookId === owner.bookId
    && v3HostIsCurrent(reader, owner.hostToken, owner.session, owner.generation);
}
export function v3BeginStateCopyCanonicalCheck(reader) {
  const owner = v3StateCopyOwner(reader);
  const check = owner ? { owner, evidence: reader._v3StateCopyCanonicalEvidence, receipt: {} } : null;
  reader._v3StateCopyCanonicalCheck = check;
  return check;
}
export function v3ObserveStateCopyCanonicalResult(reader, result, check) {
  if (!check || !v3StateCopyOwnerIsCurrent(reader, check.owner)) return false;
  if (result?.ok === true) {
    if (reader._v3StateCopyCanonicalCheck !== check) return false;
    reader._v3StateCopyProtection = null;
  } else {
    const detail = readingStateCopyProtectionDetail(result?.error);
    if (!detail || detail.bookId !== check.owner.bookId || detail.workspaceId !== check.owner.workspaceId) return false;
    // Starting a read is not evidence that an in-flight write's protection is stale.
    // Only an accepted newer result can supersede that write's original proof.
    const evidence = reader._v3StateCopyCanonicalEvidence;
    if (evidence !== check.evidence && evidence !== check.receipt) return false;
    reader._v3StateCopyProtection = { ...check.owner, detail };
  }
  reader._v3StateCopyCanonicalEvidence = check.receipt;
  reader._readerUi?.refresh();
  return true;
}
export function v3CurrentStateCopyProtection(reader) {
  const protection = reader._v3StateCopyProtection;
  return protection && v3StateCopyOwnerIsCurrent(reader, protection) ? protection : null;
}
export function v3StateCopyNoticeDetails(snapshot, protection = null, limit = 8) {
  const groups = snapshot?.copies || [], detail = protection?.detail;
  const canonicalPath = detail?.canonicalPath || groups[0]?.canonicalPath;
  const paths = [...new Set([...(detail?.copyPaths || []), ...groups.flatMap((group) => group.copyPaths)])];
  const lines = canonicalPath ? [uiText("Canonical state: {0}", canonicalPath)] : [];
  if (detail) lines.push(uiText("Canonical state error: {0}", detail.originalError.code));
  lines.push(...paths.slice(0, limit));
  if (snapshot?.truncated || detail?.truncated || paths.length > limit
    || (snapshot?.total || detail?.total || 0) > Math.min(paths.length, limit)) {
    lines.push(uiText("More state copies are not shown here."));
  }
  return lines;
}
export function v3ReaderReadingStateNotice(reader) {
  const protection = v3CurrentStateCopyProtection(reader), observation = reader._v3StateCopies;
  const snapshot = observation && v3StateCopyOwnerIsCurrent(reader, observation) ? observation.snapshot : null;
  const queryError = reader._v3StateCopyQueryError;
  const error = queryError && v3StateCopyOwnerIsCurrent(reader, queryError) ? queryError.error : null;
  if (!protection && !snapshot?.total && !error) return null;
  const text = protection
    ? uiText("Reading position saving is paused: the canonical state is unavailable and extra copies were found.")
    : snapshot?.total ? uiText("Extra reading-state copies: {0}. Only the canonical state is used; copies were not read or changed.", snapshot.total)
      : uiText("Could not inspect extra reading-state copies: {0}", error.code);
  const details = v3StateCopyNoticeDetails(snapshot, protection);
  if (error && (protection || snapshot?.total)) details.push(uiText("Could not inspect extra reading-state copies: {0}", error.code));
  const session = reader._v3Session, attempt = reader._v3PositionAttempt;
  const retained = reader.plugin._v3RetainedDrafts?.get(`reading-state:${reader._v3BookId}`);
  const needsResolution = !!session?.readingStateDraft || !!retained || !!attempt && !v3PositionAttemptSettled(attempt);
  let action;
  if (needsResolution) {
    let owner = reader._v3StateCopyNoticeAction;
    if (!owner || !v3StateCopyOwnerIsCurrent(reader, owner) || owner.session !== session
      || owner.attempt !== attempt || owner.retained !== retained) {
      owner = { ...v3StateCopyOwner(reader), attempt, retained };
      owner.run = () => {
        if (!v3StateCopyOwnerIsCurrent(reader, owner) || reader._v3Closing || reader._readerUiCloseRequest
          || reader._v3PositionAttempt !== owner.attempt
          || reader.plugin._v3RetainedDrafts?.get(`reading-state:${owner.bookId}`) !== owner.retained) return false;
        invokeV3UiAction(() => openV3ReadingPositionResolution(reader));
        return true;
      };
      reader._v3StateCopyNoticeAction = owner;
    }
    action = { label: uiText("Resolve unsaved reading position"), run: owner.run };
  }
  return { text, details, ...(action ? { action } : {}) };
}
export async function refreshV3ReadingStateCopies(reader, checkCanonical = false) {
  const owner = v3StateCopyOwner(reader), session = owner?.session;
  if (!owner || typeof session.queryReadingStateCopies !== "function" || reader._v3Closing || reader._readerUiCloseRequest) return false;
  // Passive inspection must not cancel the user's queued canonical verification.
  if (!checkCanonical && reader._v3StateCopyQuery?.checkCanonical) return false;
  reader._v3StateCopyQuery?.controller.abort();
  const request = { ...owner, checkCanonical, controller: new AbortController() };
  reader._v3StateCopyQuery = request;
  const current = () => reader._v3StateCopyQuery === request && !request.controller.signal.aborted
    && !reader._v3Closing && !reader._readerUiCloseRequest && v3StateCopyOwnerIsCurrent(reader, request);
  try {
    const result = await session.queryReadingStateCopies(g2Context("v3-state-copies", request.controller.signal));
    if (!current()) return false;
    if (!result.ok) {
      if (!["unsupported", "stale", "cancelled"].includes(result.error.code)) reader._v3StateCopyQueryError = { ...owner, error: result.error };
      reader._readerUi?.refresh();
      return false;
    }
    if (result.value.workspaceId !== owner.workspaceId) return false;
    reader._v3StateCopies = { ...owner, snapshot: result.value };
    reader._v3StateCopyQueryError = null;
    if (checkCanonical) {
      const check = v3BeginStateCopyCanonicalCheck(reader);
      const state = await session.queryReadingState(g2Context("v3-state-copy-canonical", request.controller.signal));
      if (!current()) return false;
      v3ObserveStateCopyCanonicalResult(reader, state, check);
    }
    reader._readerUi?.refresh();
    return true;
  } catch (error) {
    if (current()) {
      reader._v3StateCopyQueryError = { ...owner, error: { code: "failed" } };
      reader._readerUi?.refresh();
      console.warn("GlossTrail: reading-state copy inspection failed", error);
    }
    return false;
  } finally {
    if (reader._v3StateCopyQuery === request) reader._v3StateCopyQuery = null;
  }
}
export const V3_EXTERNAL_FILE_ERROR_STATUS = "Could not process external file change: {0}";
export const V3_SOURCE_STATUS_KEYS = {
  "source-changed": "Book source changed; notes and saved positions were kept.",
  "source-missing": "Book source missing; notes and saved positions were kept.",
};
export function updateV3SourceDiagnostic(reader, projection) {
  const kind = projection.diagnostics.find((item) => Object.hasOwn(V3_SOURCE_STATUS_KEYS, item.kind))?.kind;
  const previous = reader._v3SourceDiagnostic;
  reader._v3SourceDiagnostic = { bookId: projection.book.bookId, kind };
  // Report a new availability edge without replacing later Note/draft feedback on every refresh.
  if (kind && (previous?.bookId !== projection.book.bookId || previous.kind !== kind)) {
    setV3ReaderStatus(reader, V3_SOURCE_STATUS_KEYS[kind]);
  } else if (!kind && Object.values(V3_SOURCE_STATUS_KEYS).includes(reader._v3StatusKey)) {
    reader._v3Status.hidden = true;
    reader._v3StatusUntil = 0;
    reader._v3StatusKey = null;
    reader._v3StatusArgs = [];
  }
}
export const V3_NOTE_STATUS_KEYS = {
  missing: "Book note missing; highlight records were kept.",
  "unsupported-path": "Book note moved to an unsupported location; restore its original path.",
  unverified: "Book note could not be verified; highlight records were kept.",
};
export function updateV3NoteDiagnostic(reader, projection, queryUnavailable = false) {
  if (!projection || projection.book.bookId !== reader._v3BookId) return;
  const issue = reader._v3NoteExternalIssue?.bookId === projection.book.bookId ? reader._v3NoteExternalIssue : null;
  const missing = projection.markdownStatus === "missing" && projection.book.annotations.length > 0;
  const kind = queryUnavailable && issue
    ? (issue.reason === "unsupported-path" ? "unsupported-path" : "unverified")
    : missing ? (issue?.reason === "unsupported-path" ? "unsupported-path" : "missing") : undefined;
  const previous = reader._v3NoteDiagnostic;
  reader._v3NoteDiagnostic = { bookId: projection.book.bookId, kind };
  const recovery = reader._v3PendingRecovery;
  const recoveryOwnsFeedback = recovery?.bookId === projection.book.bookId
    && v3PendingRecoveryIsCurrent(reader, recovery);
  // Recovery's own refresh must not revoke its progress receipt before its unresolved/completed report.
  if (kind && !recoveryOwnsFeedback && (previous?.bookId !== projection.book.bookId || previous.kind !== kind)) {
    setV3ReaderStatus(reader, V3_NOTE_STATUS_KEYS[kind]);
  } else if (!kind && !queryUnavailable && projection.markdownStatus === "available") {
    reader._v3NoteExternalIssue = null;
    if (Object.values(V3_NOTE_STATUS_KEYS).includes(reader._v3StatusKey)) {
      reader._v3Status.hidden = true;
      reader._v3StatusUntil = 0;
      reader._v3StatusKey = null;
      reader._v3StatusArgs = [];
    }
  }
}
export function refreshV3ReaderHostLocale(reader) {
  reader.titleEl?.setText(reader._v3BookTitle || reader.getDisplayText?.() || uiText("GlossTrail"));
  reader._v3LibraryPrompt?.refresh();
  if (reader._v3StatusKey) reader._v3Status?.setText(uiText(reader._v3StatusKey, ...(reader._v3StatusArgs || [])));
  if (reader.pager?.total) updateV3ReaderPageUI(reader, reader.pager.spread, reader.pager.total);
  if (reader._v3ReturnHistory?.length) renderV3SemanticReturn(reader);
}
export function applyV3ReaderTheme(reader) {
  const palette = resolveReaderTheme(reader.plugin.settings);
  const root = reader.contentEl;
  root.style.setProperty("--obe-bg", palette.bg);
  root.style.setProperty("--obe-text", palette.text);
  root.style.setProperty("--obe-ui", palette.ui);
  root.style.setProperty("--obe-border", palette.border);
  root.style.setProperty("--obe-accent", palette.accent);
  root.style.setProperty("--obe-muted", palette.muted);
  root.toggleClass("obe-eink", reader.plugin.settings.einkMode === true);
}
export function updateV3ReaderPageUI(reader, current, total) {
  (reader.updateUI || reader._updateUI)?.call(reader, current, total);
  reader._v3ContentsUi?.refresh();
}
export function closeV3ReaderPanel(reader) {
  (reader.closePanel || reader._closePanel)?.call(reader);
  reader._v3PanelOpen = null;
  reader._v3TocPanel?.removeClass("obe-panel-open");
  reader._v3SettingsPanel?.removeClass("obe-panel-open");
  reader._v3HighlightsPanel?.removeClass("obe-panel-open");
  reader._v3Overlay?.removeClass("obe-overlay-on");
}
export const V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS = 400;
export const V3_MAX_STATE_FOLLOWUP_FLUSHES = 4;
export const V3_HIGHLIGHT_COLORS = Object.freeze({
  yellow: { label: "Yellow", css: "#f5d76e" },
  green: { label: "Green", css: "#8bcf9b" },
  blue: { label: "Blue", css: "#83b6ee" },
  pink: { label: "Pink", css: "#ee9dc3" },
});
function setV3MarkColor(mark, color) {
  mark.setAttribute("data-obe-hl-color", Object.hasOwn(V3_HIGHLIGHT_COLORS, color) ? color : "yellow");
}
export function v3DraftMap(plugin) {
  if (!(plugin._v3RetainedDrafts instanceof Map)) plugin._v3RetainedDrafts = new Map();
  return plugin._v3RetainedDrafts;
}
export function v3DraftKey(draft) {
  return draft.kind === "note" ? `note:${draft.bookId}:${draft.annotationId}` : `reading-state:${draft.bookId}`;
}
export function retainV3Draft(reader, draft) {
  const retained = structuredClone(draft);
  if (draft.kind === "reading-state" && !retained.workspaceId) {
    retained.workspaceId = reader.plugin._v3WorkspaceId || reader.plugin._v3ExpectedWorkspaceId || null;
  }
  v3DraftMap(reader.plugin).set(v3DraftKey(draft), retained);
  if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
  return retained;
}
export function clearV3Draft(reader, kind, bookId, annotationId) {
  const key = kind === "note" ? `note:${bookId}:${annotationId}` : `reading-state:${bookId}`;
  v3DraftMap(reader.plugin).delete(key);
  if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
}
export function clearV3ReadingDraft(reader, expected) {
  const key = `reading-state:${reader._v3BookId}`;
  if (v3DraftMap(reader.plugin).get(key) !== expected) return false;
  clearV3Draft(reader, "reading-state", reader._v3BookId);
  return true;
}
export function acknowledgeV3PositionCommit(reader, session, draft, result, retained, attempt) {
  if (!draft || !result.ok || !result.value || reader._v3Session !== session || reader._v3BookId !== draft.bookId
    || !session.isCurrent(draft.generation)) return false;
  if (retained?.draftId === draft.draftId) clearV3ReadingDraft(reader, retained);
  const source = draft.patch.payload.expectedSource;
  if (attempt && reader._v3PositionAttempt === attempt && attempt.record.session === session
    && attempt.record.generation === draft.generation && attempt.locator
    && v3SameSelector(draft.patch.payload.resume?.locator, attempt.locator)
    && source?.path === attempt.expectedSource?.path && source?.sha256 === attempt.expectedSource?.sha256
    && source?.byteSize === attempt.expectedSource?.byteSize) {
    attempt.saved = true; attempt.outcome = "committed";
  }
  const commit = session.readingStateCommitOutcome;
  return commit?.kind === "committed-cleanup-pending" && JSON.stringify(commit.state) === JSON.stringify(result.value);
}
export function v3PositionAttemptSettled(attempt) {
  return !attempt || attempt.saved === true || attempt.outcome === "discarded" || attempt.outcome === "superseded";
}
export function confirmV3ResumeUnavailable(reader, session, unavailable, owner) {
  if (unavailable?.kind !== "resume-unavailable") return Promise.resolve(false);
  const { generation, navigationToken } = unavailable;
  let expectedNavigationToken = navigationToken;
  const currentOpening = () => reader._v3SwitchRequest === owner.switchRequest
    && reader._v3IntentToken === owner.intentToken
    && reader._v3BookId === owner.bookId
    && v3HostIsCurrent(reader, owner.hostToken, session, generation);
  const currentNavigation = () => currentOpening() && session.isNavigationCurrent(generation, expectedNavigationToken);
  if (!currentNavigation()) return Promise.resolve(false);
  const key = `reading-state:${owner.bookId}`;
  const draftAtPrompt = session.readingStateDraft;
  const retainedAtPrompt = v3DraftMap(reader.plugin).get(key);
  const hasLocalPosition = !!draftAtPrompt || !!retainedAtPrompt;
  const context = operationId => ({ ...g2Context(operationId), bookId: owner.bookId, generation });
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const discardAndContinue = async () => {
      if (!currentNavigation()) { finish(false); return; }
      let draft = session.readingStateDraft;
      const retained = v3DraftMap(reader.plugin).get(key);
      if ((draft?.draftId || null) !== (draftAtPrompt?.draftId || null) || retained !== retainedAtPrompt) {
        setV3ReaderStatus(reader, "Reading position changed again; refresh and review before saving");
        finish(false); return;
      }
      if (!draft && retainedAtPrompt) {
        const adopted = await session.adoptReadingStateDraft(retainedAtPrompt, context("v3-resume-unavailable-adopt"));
        if (!currentOpening()) { finish(false); return; }
        if (!adopted.ok) {
          if (currentNavigation()) {
            setV3ReaderStatus(reader, "Could not restore the retained position");
            invokeV3UiAction(() => openV3ReadingPositionResolution(reader));
          }
          finish(false); return;
        }
        draft = adopted.value;
        // Adoption records exactly one state-draft navigation; fence any later navigation against that owner.
        expectedNavigationToken = navigationToken + 1;
        if (!currentNavigation()) { finish(false); return; }
      }
      if (draft) {
        if (!currentNavigation()) { finish(false); return; }
        const result = await session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "discard" },
          context("v3-resume-unavailable-discard"));
        if (!currentOpening()) { finish(false); return; }
        if (!result.ok || result.value.kind !== "discarded") {
          if (currentNavigation()) {
            setV3ReaderStatus(reader, "Could not discard unsaved reading position safely");
            invokeV3UiAction(() => openV3ReadingPositionResolution(reader));
          }
          finish(false); return;
        }
        if (retainedAtPrompt) clearV3ReadingDraft(reader, retainedAtPrompt);
      }
      if (!currentNavigation()) { finish(false); return; }
      setV3ReaderStatus(reader, "Continuing without restoring reading position");
      finish(true);
    };
    const modal = new ConfirmModal(reader.app || reader.plugin.app, {
      titleKey: "Saved reading position is unavailable",
      bodyKey: hasLocalPosition
        ? "This device has an unsaved reading position. Continue without restoring it and discard only that position? Other saved reading data will be kept."
        : "The saved reading position could not be read safely. Continue without restoring it? No position will be guessed or marked as restored.",
      okKey: "Continue without restoring position", cancelKey: "Close book",
      onYes: () => invokeV3UiAction(async () => {
        try { await discardAndContinue(); }
        catch (error) {
          console.error("GlossTrail: unavailable-position continuation failed", error);
          if (currentOpening()) setV3ReaderStatus(reader, "Could not discard unsaved reading position safely");
          finish(false);
        }
      }),
      onNo: () => {
        if (currentNavigation()) invokeV3UiAction(() => requestV3ReaderClose(reader));
        finish(false);
      },
    });
    modal.open();
  });
}
export async function openV3ReadingPositionResolution(reader, { closeAfter = false } = {}) {
  if (reader._v3ReadingResolution || !reader._v3Session || !prepareV3ReaderOverlay(reader)) return false;
  const session = reader._v3Session;
  const request = { session, hostToken: reader._v3Token, generation: session.currentGeneration,
    bookId: reader._v3BookId, workspaceId: reader.plugin._v3WorkspaceId || reader.plugin._v3ExpectedWorkspaceId,
    intentToken: reader._v3IntentToken, attempt: reader._v3PositionAttempt,
    retained: v3DraftMap(reader.plugin).get(`reading-state:${reader._v3BookId}`),
    controller: new AbortController(), pending: false, modal: null, draftId: null, snapshot: null };
  reader._v3ReadingResolution = request;
  const current = () => reader._v3ReadingResolution === request && !request.controller.signal.aborted
    && !reader._v3Closing && !reader.plugin._dataDisposed && reader.plugin.settings.v3DataEnabled === true
    && v3HostIsCurrent(reader, request.hostToken, session, request.generation)
    && reader._v3IntentToken === request.intentToken && reader._v3PositionAttempt === request.attempt
    && v3DraftMap(reader.plugin).get(`reading-state:${request.bookId}`) === request.retained
    && (reader.plugin._v3WorkspaceId || reader.plugin._v3ExpectedWorkspaceId) === request.workspaceId
    && (!request.modal || !reader._readerUi || reader._readerUiOverlay?.root === request.modal.modalEl);
  const context = (operation) => ({ ...g2Context(operation), bookId: request.bookId,
    generation: request.generation, signal: request.controller.signal });
  let opened = false;
  try {
    await reader._v3PendingPositionSaves;
    if (!current() || reader._readerUiOverlay) return false;
    request.draftId = session.readingStateDraft?.draftId || null;
    if (!request.draftId && !request.retained && v3PositionAttemptSettled(request.attempt)) return false;
    const modal = request.modal = new Modal(reader.app || reader.plugin.app);
    modal.modalEl.classList.add("obe-v3-position-resolution");
    setModalTitle(modal, uiText("Resolve reading position"));
    const content = modal.contentEl;
    const local = content.createDiv("obe-v3-position-local");
    const shared = content.createDiv("obe-v3-position-shared");
    const status = content.createDiv("obe-v3-position-resolution-status");
    status.setAttribute("role", "status");
    const actions = content.createDiv("obe-v3-position-resolution-actions");
    const confirmation = content.createDiv("obe-v3-position-resolution-confirmation");
    confirmation.hidden = true;
    const close = modal.close.bind(modal);
    const forceClose = () => { request.pending = false; close(); return true; };
    modal.close = () => { if (request.pending) return false; close(); return true; };
    modal.onClose = () => {
      request.controller.abort();
      if (reader._v3ReadingResolution === request) reader._v3ReadingResolution = null;
      if (reader._readerUiOverlay?.root === modal.modalEl) releaseV3ReaderOverlay(reader, "position-resolution");
      content.empty();
    };
    const setStatus = (key) => { if (current()) status.setText(uiText(key)); };
    const localPatch = () => {
      const base = session.readingStateDraft?.patch || request.retained?.patch;
      const attempt = request.attempt;
      if (!attempt) return base ? structuredClone(base) : null;
      if (!attempt.locator || !attempt.expectedSource) return null;
      return { payload: { ...(base?.payload || { existingRevisionPrecondition: { kind: "create" } }),
        expectedSource: structuredClone(attempt.expectedSource), reason: attempt.record.reason,
        resume: { locator: structuredClone(attempt.locator) }, portableView: { readingMode: attempt.readingMode } } };
    };
    const preview = (locator) => {
      const quote = locator?.payload?.quote || locator?.quote;
      // Resume locators are collapsed ranges; their surrounding quote is the visible context.
      return String(quote?.exact || quote?.suffix || quote?.prefix || "").slice(0, 180);
    };
    const patch = localPatch();
    // An unavailable local anchor is a capture failure, not evidence of a CAS
    // conflict. Keep the protection and explicit exits, but explain why save is disabled.
    if (request.attempt && !request.attempt.locator) status.setText(uiText("Could not capture reading position"));
    local.setText(uiText("This device's captured position: {0}", preview(patch?.payload?.resume?.locator) || uiText("Unavailable")));
    const button = (parent, key, run) => {
      const element = parent.createEl("button", { cls: "obe-setup-btn", text: uiText(key) });
      element.type = "button";
      element.addEventListener("click", () => invokeV3UiAction(run));
      return element;
    };
    let selected = null;
    const choose = (choice) => {
      if (!current()) { forceClose(); return; }
      selected = choice;
      actions.hidden = true;
      confirmation.hidden = false;
      confirmText.setText(uiText(choice === "discard"
        ? request.snapshot ? "Discard this device's unsaved position? Notes will not be discarded."
          : "The shared position cannot be confirmed. Discard this device's unsaved position and leave shared files unchanged?"
        : "Save this captured position instead of the shown shared position?"));
      confirm.focus({ preventScroll: true });
    };
    button(actions, "Keep shared position", () => choose("discard"));
    const save = button(actions, "Save this device's position", () => choose("save-local"));
    save.disabled = true;
    button(actions, "Copy draft", async () => {
      if (!current()) return;
      const owner = modal.modalEl.ownerDocument, latest = beginClipboardWrite();
      const canReport = () => latest() && modal.modalEl.ownerDocument === owner && current();
      try {
        const clipboard = owner.defaultView?.navigator?.clipboard;
        await clipboard.writeText(JSON.stringify(localPatch()?.payload || request.retained?.patch?.payload || request.attempt?.selection || {}));
        if (canReport()) setStatus("Draft copied");
      } catch (error) {
        if (!canReport()) return;
        console.error("GlossTrail: could not copy retained position", error);
        setStatus("Could not copy draft");
      }
    });
    button(actions, "Continue reading", () => modal.close());
    const refresh = button(actions, "Refresh", () => loadShared());
    const confirmText = confirmation.createDiv();
    const confirm = button(confirmation, "Confirm", async () => {
      if (!current() || request.pending) { if (!current()) forceClose(); return; }
      const activeDraft = session.readingStateDraft;
      if ((activeDraft?.draftId || null) !== request.draftId) { forceClose(); return; }
      request.pending = true;
      for (const control of content.querySelectorAll("button")) control.disabled = true;
      try {
        let draft = activeDraft;
        if ((selected === "save-local" || selected === "discard") && !draft && request.retained) {
          const adopted = await session.adoptReadingStateDraft(request.retained, context("v3-position-adopt"));
          if (!current()) { forceClose(); return; }
          if (!adopted.ok) { setStatus("Could not restore the retained position"); return; }
          draft = adopted.value;
          request.draftId = draft.draftId;
        } else if (selected === "save-local" && !draft) {
          const target = localPatch();
          if (!target) { setStatus("Could not capture reading position"); return; }
          const marked = session.markReadingStateDirty(target, context("v3-position-select-local"));
          if (!marked.ok) { setStatus("Could not retain reading position"); return; }
          draft = session.readingStateDraft;
          request.draftId = draft?.draftId || null;
        }
        let result;
        const copyCheck = draft && selected === "save-local" ? v3BeginStateCopyCanonicalCheck(reader) : null;
        if (draft) {
          result = await session.resolveReadingStateDraft({ draftId: draft.draftId, choice: selected,
            ...(selected === "save-local" ? { expectedSnapshot: request.snapshot, patch: localPatch() } : {}) }, context("v3-position-resolve"));
        } else if (selected === "discard") result = { ok: true, value: { kind: "discarded" } };
        if (!current()) { forceClose(); return; }
        if (!result?.ok) {
          v3ObserveStateCopyCanonicalResult(reader, result, copyCheck);
          request.snapshot = null;
          const retained = session.readingStateDraft;
          if (retained) request.retained = retainV3Draft(reader, { ...retained, kind: "reading-state", error: result?.error?.code || "failed" });
          setStatus("Reading position changed again; refresh and review before saving");
          return;
        }
        if (session.readingStateDraft) { setStatus("Reading position changed again; refresh and review before saving"); return; }
        clearV3ReadingDraft(reader, request.retained);
        if (request.attempt) {
          request.attempt.outcome = result.value.kind === "saved" ? "committed" : "discarded";
          request.attempt.saved = result.value.kind === "saved";
        }
        const cleanupPending = result.value.kind === "saved" && result.value.commit.kind === "committed-cleanup-pending";
        request.pending = false;
        close();
        setV3ReaderStatus(reader, cleanupPending ? "Reading position saved; temporary cleanup is incomplete"
          : result.value.kind === "saved" ? "Reading position saved" : "Local reading position discarded; shared files were not changed");
        if (closeAfter && !reader._v3Closing && v3HostIsCurrent(reader, request.hostToken, session, request.generation)
          && reader._v3PositionAttempt === request.attempt && reader._v3IntentToken === request.intentToken) await requestV3ReaderClose(reader);
      } catch (error) {
        console.error("GlossTrail: position resolution failed", error);
        setStatus("Could not resolve reading position");
      } finally {
        request.pending = false;
        if (current()) {
          for (const control of content.querySelectorAll("button")) control.disabled = false;
          save.disabled = !request.snapshot || !localPatch();
          actions.hidden = false; confirmation.hidden = true;
        }
      }
    });
    button(confirmation, "Back", () => { confirmation.hidden = true; actions.hidden = false; selected = null; });
    const loadShared = async () => {
      if (!current() || request.pending) return;
      save.disabled = true; refresh.disabled = true; request.snapshot = null;
      shared.setText(uiText("Loading…"));
      try {
        const copyCheck = v3BeginStateCopyCanonicalCheck(reader);
        const state = await session.queryReadingState(context("v3-position-shared"));
        if (!current()) { forceClose(); return; }
        v3ObserveStateCopyCanonicalResult(reader, state, copyCheck);
        request.snapshot = state.ok ? structuredClone(state.value) : null;
        shared.setText(state.ok ? uiText("Shared position: {0}", preview(state.value.resume?.locator) || uiText("Unavailable"))
          : uiText("Shared position is unavailable; no files will be changed"));
      } catch (error) {
        console.error("GlossTrail: shared position query failed", error);
        if (current()) shared.setText(uiText("Shared position is unavailable; no files will be changed"));
      } finally {
        if (current()) { refresh.disabled = false; save.disabled = !request.snapshot || !localPatch(); }
      }
    };
    modal.open();
    if (!claimV3ReaderOverlay(reader, modal.modalEl, () => modal.close(), "position-resolution", forceClose)) { forceClose(); return false; }
    opened = true;
    await loadShared();
    return true;
  } finally {
    if (!opened && reader._v3ReadingResolution === request) {
      reader._v3ReadingResolution = null; request.controller.abort();
    }
  }
}
export function announceV3RetainedDraft(reader) {
  const draft = [...v3DraftMap(reader.plugin).values()].find((item) => item.bookId === reader._v3BookId);
  if (draft && (!reader._v3StatusKey || reader._v3StatusKey === "Opening book…")) {
    setV3ReaderStatus(reader, draft.kind === "note" ? "Unsent note draft" : "Unsent reading position draft");
  }
}
export function v3HostIsCurrent(reader, hostToken, session, generation) {
  return reader._v3Token === hostToken && reader._v3Session === session
    && session?.isCurrent(generation) === true && session.currentBookId === reader._v3BookId;
}
export function v3BookHasPendingRecovery(book) {
  return book?.annotations?.some((annotation) => annotation.projectionState === "pending") === true
    || book?.tombstones?.some((tombstone) => tombstone.status === "pending") === true;
}
export function beginV3PendingRecovery(reader) {
  const plugin = reader.plugin;
  const runtimeState = plugin?._v3RuntimeState;
  const runtime = runtimeState?.application;
  const session = reader._v3Session;
  const owner = v3NoteRequestOwner(reader);
  if (!session || owner !== reader || reader._v3Closing || plugin?._dataDisposed === true
    || runtimeState?.enabled !== true || plugin.settings.v3DataEnabled !== true
    || typeof runtime?.readerDataService?.reconcile !== "function"
    || !v3HostIsCurrent(reader, reader._v3Token, session, session.currentGeneration)) return null;
  const noteRequest = reader._v3NoteRequest;
  const editorKey = noteRequest?.annotationId ? `note:${noteRequest.bookId}:${noteRequest.annotationId}` : null;
  const editorScope = reader._v3NoteEditorScopes?.get(editorKey);
  const request = {
    plugin, runtimeState, runtime, service: runtime.readerDataService, session, owner,
    editorKey, editorScope, editorDraft: editorScope?.draftRecord,
    editorTerminal: editorScope?.terminal, editorSuperseded: editorScope?.superseded,
    bookId: reader._v3BookId, hostToken: reader._v3Token, generation: session.currentGeneration,
    state: readerMutationState(reader), noteRequest,
    editId: reader._editHlId, pendingSelection: reader._pendingSel,
    intentToken: reader._v3IntentToken, selectionRequest: reader._v3SelectionCaptureRequest,
    publication: reader._v3Publication, flow: reader.pager?.flow, projectionRequest: reader._v3ProjectionRequest,
    statusKey: reader._v3StatusKey, statusArgs: reader._v3StatusArgs, pending: false,
  };
  reader._v3PendingRecovery = request;
  return request;
}
export function v3PendingRecoveryIsCurrent(reader, request) {
  return !!request && reader._v3PendingRecovery === request && reader.plugin === request.plugin
    && request.plugin._dataDisposed !== true && request.plugin.settings.v3DataEnabled === true
    && request.plugin._v3RuntimeState === request.runtimeState && request.runtimeState.enabled === true
    && request.runtimeState.application === request.runtime && request.runtime.readerDataService === request.service
    && request.owner === reader && v3NoteRequestOwner(reader) === request.owner
    && readerMutationIsCurrent(reader, request.state) && reader._v3BookId === request.bookId
    && reader._v3NoteRequest === request.noteRequest && reader._editHlId === request.editId
    && reader._v3NoteEditorScopes?.get(request.editorKey) === request.editorScope
    && request.editorScope?.draftRecord === request.editorDraft
    && request.editorScope?.terminal === request.editorTerminal && request.editorScope?.superseded === request.editorSuperseded
    && reader._pendingSel === request.pendingSelection && reader._v3IntentToken === request.intentToken
    && reader._v3SelectionCaptureRequest === request.selectionRequest
    && reader._v3Publication === request.publication && reader.pager?.flow === request.flow
    && reader._v3ProjectionRequest === request.projectionRequest
    && reader._v3StatusKey === request.statusKey && reader._v3StatusArgs === request.statusArgs;
}
export function setV3PendingRecoveryStatus(reader, request, key) {
  if (!v3PendingRecoveryIsCurrent(reader, request)) return false;
  setV3ReaderStatus(reader, key);
  request.statusKey = reader._v3StatusKey;
  request.statusArgs = reader._v3StatusArgs;
  return true;
}
export async function recoverV3PendingBook(reader, button) {
  const request = beginV3PendingRecovery(reader);
  if (!request) return null;
  const ownsRequest = () => v3PendingRecoveryIsCurrent(reader, request);
  if (!await confirmV3Action(reader, "Recover pending highlights?",
    "Finish pending creation or deletion for this book only. Pending deletion may remove its matching highlight and attached note. Changed or unverified data will remain unresolved.", "Confirm")
    || !ownsRequest()) {
    if (reader._v3PendingRecovery === request) reader._v3PendingRecovery = null;
    return null;
  }
  // Observer delivery can outlive request cleanup; only this confirmed host opts into runtime-origin fencing.
  reader._v3RecoverySubscriptionToken = request.hostToken;
  request.pending = true;
  setV3PendingRecoveryStatus(reader, request, "Recovering pending highlights…");
  button.disabled = true;
  button.setAttribute("aria-disabled", "true");
  const releaseBusy = () => {
    // Storage completion releases only this button, never a newer panel's controls.
    if (ownsRequest() && button.isConnected) {
      button.disabled = false;
      button.setAttribute("aria-disabled", "false");
    }
    request.pending = false;
  };
  const mutationState = v3MutationState(reader, request.session);
  // Suppress only recovery's notifications; a newer ordinary mutation still owns its normal refresh.
  mutationState.pendingRecoveryDepth = (mutationState.pendingRecoveryDepth || 0) + 1;
  // Consent authorizes this captured book's queued operation, not a later UI target.
  const context = { ...g2Context("v3-pending-recovery"), bookId: request.bookId, generation: request.generation };
  const recoveryViews = [...v3BufferedHighlightViews(request.plugin).values()].filter(record =>
    record.intent.bookId === request.bookId && record.intent.kind === "create-highlight");
  let result;
  try {
    try { result = await request.service.reconcile(request.bookId, context); }
    catch (error) {
      console.error("GlossTrail: pending highlight recovery failed", error);
      setV3PendingRecoveryStatus(reader, request, "Could not recover pending highlights");
      return { ok: false, error };
    }
    releaseBusy();
    if (result.ok && result.value.kind === "reconciled" && result.value.bookId === request.bookId
      && request.plugin._v3RuntimeState === request.runtimeState && typeof request.service.pendingWrites === "function") {
      const pending = request.service.pendingWrites(request.bookId);
      const views = v3BufferedHighlightViews(request.plugin);
      for (const record of recoveryViews) {
        if (views.get(record.sequence) !== record || pending.some(write => write.sequence === record.sequence)) continue;
        // Core retired this exact responsibility only after independent commit proof.
        // A failed presentation query cannot resurrect it or turn it back into an unsaved change.
        views.delete(record.sequence);
        const retry = v3HighlightRetryMap(reader).get(record.intent.annotationId);
        if (retry) v3HighlightRetryMap(reader).set(record.intent.annotationId, { ...retry, retryReason: "incomplete" });
      }
      repaintV3BufferedReaders(request.plugin, request.bookId, ownsRequest() ? reader : null);
    }
    let refreshed = false;
    if (ownsRequest() && (result.ok || result.error.code === "partial")) {
      try {
        const refresh = refreshV3BookProjection(reader, request.hostToken, request.session, ownsRequest);
        // The async refresh claims its query synchronously; later queries revoke this publication too.
        request.projectionRequest = reader._v3ProjectionRequest;
        refreshed = await refresh;
      } catch (error) { console.error("GlossTrail: pending recovery refresh failed", error); }
    }
    if (ownsRequest()) {
      if (refreshed) {
        const pending = request.session.pendingWrites || [];
        for (const record of v3BufferedHighlightViews(reader.plugin).values()) {
          if (record.intent.bookId !== request.bookId || record.intent.kind !== "create-highlight"
            || pending.some(write => write.sequence === record.sequence)) continue;
          const entry = reader._v3Projection?.entries?.find(item => item.annotationId === record.intent.annotationId);
          const source = reader._v3Projection?.book?.source;
          if (entry?.state === "consistent" && entry.entryHash && v3SameSelector(entry.locator, record.intent.locator)
            && source?.path === record.source.path && source.sha256 === record.source.sha256 && source.byteSize === record.source.byteSize) {
            v3BufferedHighlightViews(reader.plugin).delete(record.sequence);
            clearV3HighlightRetry(reader, record.intent.annotationId);
          }
        }
        repaintV3BufferedReaders(reader.plugin, request.bookId);
      }
      // Reports are semantic contracts; arbitrary exception causes/messages are not UI classifications.
      const unresolved = !result.ok || result.value.kind !== "reconciled" || result.value.bookId !== request.bookId
        || result.value.diagnostics.some((diagnostic) => !["recovered-pending", "recovered-delete", "state-missing"].includes(diagnostic.kind))
        || refreshed && v3BookHasPendingRecovery(reader._v3Projection?.book);
      setV3PendingRecoveryStatus(reader, request, unresolved
        ? "Recovery is incomplete; pending highlights remain unresolved"
        : refreshed ? "Recovery completed" : "Recovery finished; reader refresh is incomplete");
    }
    return result;
  } finally {
    mutationState.pendingRecoveryDepth = Math.max(0, mutationState.pendingRecoveryDepth - 1);
    if (mutationState.depth === 0 && mutationState.pendingRecoveryDepth === 0) {
      reader._v3MutationStates?.delete(request.session);
    }
    releaseBusy();
    if (reader._v3PendingRecovery === request) reader._v3PendingRecovery = null;
  }
}
export function renderV3PendingRecovery(reader, parent) {
  const book = reader._v3Projection?.book;
  if (book?.bookId !== reader._v3BookId || !v3BookHasPendingRecovery(book)) return;
  const state = readerMutationState(reader);
  const button = v3ActionButton(parent, "Recover pending highlights", () => {
    if (readerMutationIsCurrent(reader, state) && reader._v3Projection?.book === book) {
      return recoverV3PendingBook(reader, button);
    }
    return null;
  }, {
    disabled: reader._v3PendingRecovery?.pending === true
      && v3PendingRecoveryIsCurrent(reader, reader._v3PendingRecovery),
  });
}
export function v3EntryHasNote(entry) {
  return typeof entry?.noteMarkdown === "string";
}
export function v3RemovalTargetMatches(clicked, current, combined) {
  return !!clicked && !!current && clicked.state === "consistent" && current.state === "consistent"
    && !!clicked.entryHash && clicked.entryHash === current.entryHash
    && clicked.annotationId === current.annotationId && v3SameSelector(clicked.locator, current.locator)
    && v3EntryHasNote(clicked) === combined && v3EntryHasNote(current) === combined;
}
export function v3SameSelector(left, right) {
  return left?.kind === "epub-text" && right?.kind === "epub-text"
    && left.payload.href === right.payload.href
    && left.payload.range.unit === right.payload.range.unit
    && left.payload.range.start === right.payload.range.start && left.payload.range.end === right.payload.range.end
    && left.payload.quote.normalization === right.payload.quote.normalization
    && left.payload.quote.exact === right.payload.quote.exact
    && left.payload.quote.prefix === right.payload.quote.prefix && left.payload.quote.suffix === right.payload.quote.suffix;
}
export function updateV3SelectionActions(reader) {
  const action = reader._v3SelectionAction;
  const selectable = !!action && action.pending !== true && !action.accepted && !!action.locator
    && action.hostToken === reader._v3Token && action.session === reader._v3Session
    && action.bookId === reader._v3BookId && reader._v3Session?.isCurrent(action.generation) === true;
  for (const button of [reader._v3HighlightButton, reader._v3AddNoteButton]) {
    if (!button) continue;
    button.disabled = !selectable || reader._v3ActionsEnabled !== true;
    button.setAttribute("aria-disabled", button.disabled ? "true" : "false");
  }
}
export function v3SelectionActionIsCurrent(reader, action) {
  return !!action && reader._v3SelectionAction === action && action.hostToken === reader._v3Token
    && action.session === reader._v3Session && action.bookId === reader._v3BookId
    && action.session?.isCurrent(action.generation) === true && !reader._v3Closing;
}
export function closeV3HighlightPopup(reader, clearSelectionAction = false) {
  reader._v3ControlsRequest = (reader._v3ControlsRequest || 0) + 1;
  reader._v3ControlsPendingRequest = null;
  reader._v3NoteControlsSnapshot = null;
  reader._v3BufferedHighlightControl = null;
  reader._v3PopupMode = null;
  reader._v3PopupEntry = null;
  reader._v3PopupRect = null;
  // Original popup/controller owns DOM and native-selection cleanup.

  if (clearSelectionAction) {
    reader._v3SelectionCaptureRequest = (reader._v3SelectionCaptureRequest || 0) + 1;
    reader._v3SelectionAction = null;
    updateV3SelectionActions(reader);
  }
}
export function captureV3SelectionAction(reader, range = null) {
  if (reader._v3SelectionAction?.inUse) return Promise.resolve(false);
  const flow = reader.pager?.flow;
  const selection = reader.areaEl?.ownerDocument?.getSelection?.();
  const selectedRange = range || (selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null);
  if (!flow || !selectedRange || selectedRange.collapsed || !selectedRange.toString().trim()) {
    const transient = reader._v3SelectionGestureActive || reader._v3SelectionGestureEnding;
    if (!transient && reader._v3PopupMode !== "selection") closeV3HighlightPopup(reader, true);
    else if (!transient && reader._v3PopupMode?.startsWith("selection")) closeV3HighlightPopup(reader, true);
    return Promise.resolve(false);
  }
  const session = reader._v3Session;
  const hostToken = reader._v3Token;
  const bookId = reader._v3BookId;
  const generation = session?.currentGeneration;
  const snapshot = v3SelectionFromRange(reader, selectedRange.cloneRange(), "highlight");
  if (!session || !snapshot || !Number.isSafeInteger(generation)) {
    closeV3HighlightPopup(reader, true);
    return Promise.resolve(false);
  }
  const request = (reader._v3SelectionCaptureRequest || 0) + 1;
  reader._v3SelectionCaptureRequest = request;
  closeV3HighlightPopup(reader, false);
  const action = { hostToken, session, bookId, generation, request, snapshot, pending: true, locator: null };
  reader._v3SelectionAction = action;
  updateV3SelectionActions(reader);
  const rect = selectedRange.getBoundingClientRect?.() || null;
  let capture;
  try { capture = session.captureLocator(snapshot, g2Context("v3-ui-selection-capture")); }
  catch (error) {
    console.error("GlossTrail: V3 selection capture failed", error);
    if (v3SelectionActionIsCurrent(reader, action) && reader._v3SelectionCaptureRequest === request) {
      closeV3HighlightPopup(reader, true);
      setV3ReaderStatus(reader, "Could not capture highlight: {0}", error?.message || "failed");
    }
    return Promise.resolve(false);
  }
  return Promise.resolve(capture).then((result) => {
    if (!v3SelectionActionIsCurrent(reader, action) || reader._v3SelectionCaptureRequest !== request) return false;
    if (!result.ok || result.value.kind !== "epub-text" || !result.value.payload.quote.exact.trim()) {
      closeV3HighlightPopup(reader, true);
      setV3ReaderStatus(reader, "Could not capture highlight: {0}", result.ok ? "empty selection" : result.error.message || result.error.code);
      return false;
    }
    action.pending = false;
    action.locator = result.value;
    action.rect = rect;
    updateV3SelectionActions(reader);
    renderV3SelectionPopup(reader, action, rect);
    return true;
  }, (error) => {
    console.error("GlossTrail: V3 selection capture failed", error);
    if (v3SelectionActionIsCurrent(reader, action) && reader._v3SelectionCaptureRequest === request) {
      closeV3HighlightPopup(reader, true);
      setV3ReaderStatus(reader, "Could not capture highlight: {0}", error?.message || "failed");
    }
    return false;
  });
}
export function makeV3IntentToken(reader) {
  if (reader._v3ReturnRequest || reader._v3ReturnPause) cancelV3SemanticReturnRequest(reader);
  reader._v3IntentToken = (reader._v3IntentToken || 0) + 1;
  return { hostToken: reader._v3Token, intentToken: reader._v3IntentToken };
}
export function v3IntentIsCurrent(reader, token) {
  return reader._v3Token === token.hostToken && reader._v3IntentToken === token.intentToken;
}
export function suppressV3ProgrammaticScroll(reader, action) {
  reader._v3ProgrammaticScroll = true;
  window.clearTimeout(reader._v3ProgrammaticScrollTimer);
  try { action(); }
  finally {
    reader._v3ProgrammaticScrollTimer = window.setTimeout(() => {
      reader._v3ProgrammaticScroll = false;
    }, V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS);
  }
}
export function cancelV3ProjectionRefresh(reader) {
  const refresh = reader._v3ProjectionRefresh;
  // Clear before abort listeners run; an old cleanup must not revoke a successor.
  reader._v3ProjectionRefresh = null;
  refresh?.controller.abort();
}
export async function refreshV3BookProjection(reader, hostToken = reader._v3Token, session = reader._v3Session, continuationIsCurrent = null, coveredMutationState = null) {
  // Explicit recovery can retain storage authority after losing UI intent; other callers keep their existing policy.
  const owner = v3NoteRequestOwner(reader);
  if (!session || owner !== reader || reader._v3Closing || reader.plugin?._dataDisposed === true
    || reader._v3Token !== hostToken || reader._v3Session !== session
    || continuationIsCurrent && !continuationIsCurrent()) return false;
  const generation = session.currentGeneration;
  const plugin = reader.plugin;
  const previous = reader._v3ProjectionRefresh;
  const request = (reader._v3ProjectionRequest || 0) + 1;
  const notificationVersion = reader._v3HighlightNotificationVersion || 0;
  reader._v3ProjectionRequest = request;
  let complete, retire;
  const refresh = { owner, plugin, hostToken, session, generation, bookId: reader._v3BookId, settled: false,
    controller: new AbortController(), done: new Promise((resolve) => { complete = resolve; }),
    superseded: new Promise((resolve) => { retire = resolve; }) };
  const onSuperseded = () => retire();
  refresh.controller.signal.addEventListener("abort", onSuperseded, { once: true });
  reader._v3ProjectionRefresh = refresh;
  // Only this Reader's same-scope projection read is superseded, never Save or another window.
  if (previous?.owner === owner && previous.plugin === plugin && previous.hostToken === hostToken
    && previous.session === session && previous.generation === generation && previous.bookId === refresh.bookId) {
    previous.controller.abort();
  }
  try {
    return await queryAndPaint();
  } catch (error) {
    refresh.error = error;
    throw error;
  } finally {
    // Completion covers the owned query and paint, or retirement of an obsolete
    // UI obligation. Abort is cooperative; in-flight I/O may still finish later.
    refresh.controller.signal.removeEventListener("abort", onSuperseded);
    refresh.settled = true;
    complete();
  }

  async function queryAndPaint() {
    const evidence = reader._v3OpeningEvidence;
    const ownsProjection = (includeContinuation = true) => !reader._v3Closing && reader.plugin === plugin && plugin?._dataDisposed !== true
      && reader._v3ProjectionRefresh === refresh && !refresh.controller.signal.aborted
      && v3NoteRequestOwner(reader) === owner && owner === reader
      && v3HostIsCurrent(reader, hostToken, session, generation) && reader._v3ProjectionRequest === request
      && (!includeContinuation || !continuationIsCurrent || continuationIsCurrent());
    const recordOpeningException = (error) => {
      // A newer projection request/generation can supersede this query within the same opening.
      if (ownsProjection()) {
        recordV3OpeningException(reader, error, "projection", evidence);
      }
    };
    // Recovery adopts the synchronously claimed request after this call returns.
    // Keep every host fence now, but recheck that continuation only after await.
    if (!ownsProjection(false)) return false;
    const context = g2Context("v3-book-query");
    context.signal = refresh.controller.signal;
    let result;
    try { result = await Promise.race([session.queryBook(context), refresh.superseded]); }
    catch (error) {
      recordOpeningException(error);
      console.error("GlossTrail: V3 book projection query failed", error);
      if (ownsProjection()) {
        reader._v3HighlightPaintProof = null;
        setV3ReaderStatus(reader, "Could not refresh highlights: {0}", error?.message || "failed");
      }
      return false;
    }
    if (!ownsProjection()) return false;
    if (!result.ok) {
      const diagnostic = { phase: "query-result", code: result.error.code,
        operation: result.operationId, bookId: reader._v3BookId, generation,
        sessionCurrent: session.isCurrent(generation), bookMatch: session.currentBookId === reader._v3BookId,
        closing: reader._v3Closing,
        entryCount: reader._v3Projection?.entries?.length || 0,
        markerCount: reader.pager?.flow?.querySelectorAll?.("[data-obe-v3-highlight]")?.length || 0 };
      recordV3Diagnostic(reader.plugin, diagnostic);
      console.warn("GlossTrail: V3 highlight query gate", diagnostic);
      reader._v3QueryError = result.error;
      reader._v3ActionsEnabled = false;
      clearV3PaintedHighlights(reader);
      updateV3SelectionActions(reader);
      try { (reader.buildHlPanel || reader._buildHlPanel)?.call(reader); }
      catch (error) {
        recordOpeningException(error);
        console.error("GlossTrail: could not render V3 highlight query error", error);
      }
      if (reader._v3NoteExternalIssue?.bookId === reader._v3BookId) updateV3NoteDiagnostic(reader, reader._v3Projection, true);
      else setV3ReaderStatus(reader, "Could not refresh highlights: {0}", result.error.message || result.error.code);
      return false;
    }
    reader._v3QueryError = null;
    reader._v3ActionsEnabled = true;
    reader._v3Projection = result.value;
    reader._v3BookDocument = result.value.book;
    reader._v3ProjectionNotificationVersion = sameProjectionCoverage(result.value.coverage, reader._v3HighlightNotificationCoverage)
      ? reader._v3HighlightNotificationVersion || 0 : notificationVersion;
    updateV3SelectionActions(reader);
    const projection = result.value;
    const origin = reader._v3PositionOrigin;
    if (coveredMutationState && reader._v3MutationStates?.get(session) === coveredMutationState
      && coveredMutationState.depth === 1 && coveredMutationState.refreshQueued
      && origin?.session === session && origin.hostToken === hostToken
      && sameProjectionCoverage(projection.coverage, coveredMutationState.queuedCoverage)) {
      offerG2LibraryNoteSummary(plugin, origin.workspaceId, origin.service, projection);
    }
    const flow = reader.pager?.flow;
    const statusKey = reader._v3StatusKey;
    const statusArgs = reader._v3StatusArgs;
    let paintRequest = reader._v3HighlightPaintRequest;
    const ownsPaint = () => ownsProjection() && reader._v3Projection === projection
      && reader.pager?.flow === flow && reader._v3HighlightPaintRequest === paintRequest;
    try {
      // The contents tab synchronously builds this list on entry. During ordinary opening,
      // don't compute hidden row page labels before painting the very same marks in the book.
      const hiddenOpeningList = !reader._v3PresentationReady && !reader.panelOpen
        && projection.markdownStatus === "available" && !projection.diagnostics.length
        && projection.entries.every(entry => entry.state === "consistent");
      if (reader.panelOpen === "highlights" || !coveredMutationState && !hiddenOpeningList) {
        (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
      }
      const paint = renderV3HighlightMarks(reader, hostToken, session, generation, ownsProjection, coveredMutationState?.colorReceipt);
      paintRequest = reader._v3HighlightPaintRequest;
      // A superseded capture cannot hold opening hostage. race keeps rejection
      // handlers on the old work; its continuation still has the ownership fence.
      await Promise.race([paint, refresh.superseded]);
    } catch (error) {
      console.error("GlossTrail: could not render current V3 highlights", error);
      // A rejected old capture cannot clear a newer flow, paint, or editor's feedback.
      if (!ownsPaint()) return false;
      recordOpeningException(error);
      clearV3PaintedHighlights(reader);
      reader._v3PaintedAnnotationIds = new Set();
      reader._v3NeedsHighlightPaint = true;
      if (reader._v3StatusKey === statusKey && reader._v3StatusArgs === statusArgs
        && (!(reader._v3StatusUntil > Date.now()) || !statusKey
          || ["Opening book…", "Read-only book; position is not saved.", "Highlight saved", "Note saved",
            "Could not display highlights safely"].includes(statusKey))) {
        setV3ReaderStatus(reader, "Could not display highlights safely");
      }
    }
    if (!ownsPaint()) return false;
    updateV3SourceDiagnostic(reader, projection);
    updateV3NoteDiagnostic(reader, projection);
    announceV3RetainedDraft(reader);
    const current = ownsProjection();
    // Only this owned fresh read may acknowledge its query-and-paint window.
    // Unknown/mixed events remain sticky; later events can still request replay.
    if (current && coveredMutationState && reader._v3MutationStates?.get(session) === coveredMutationState
      && coveredMutationState.depth === 1 && coveredMutationState.refreshQueued
      && sameProjectionCoverage(projection.coverage, coveredMutationState.queuedCoverage)) {
      // This owned fresh read covers this exact queued window even when the
      // older global display window is mixed. Carry that read evidence through
      // selection-deferred paint; never infer coverage from the counter alone.
      reader._v3ProjectionNotificationVersion = reader._v3HighlightNotificationVersion || 0;
      const proof = reader._v3HighlightPaintProof;
      if (ownsPaint() && proof?.projection === projection && proof.paintRequest === paintRequest) {
        reader._v3HighlightPaintProof = { ...proof, notificationVersion: reader._v3ProjectionNotificationVersion };
      }
      coveredMutationState.refreshQueued = false;
      coveredMutationState.queuedCoverage = undefined;
    }
    if (current) {
      acknowledgeV3HighlightPresentation(reader);
      void renderV3BufferedHighlightMarks(reader).catch(error => console.error("GlossTrail: pending projection handoff failed", error));
      refresh.presentation = v3CurrentHighlightPresentation(reader);
    }
    return current;
  }
}
export function invokeV3UiAction(action) {
  try {
    const result = action();
    if (result && typeof result.then === "function") void Promise.resolve(result).catch((error) => {
      console.error("GlossTrail: V3 reader action failed", error);
    });
  } catch (error) { console.error("GlossTrail: V3 reader action failed", error); }
}
export function v3ActionButton(parent, label, action, options = {}) {
  const button = parent.createEl("button", { text: uiText(label) });
  // Obsidian forwards each argument as one DOMTokenList token, not a CSS class-name string.
  button.addClass(...(options.className || "obe-setup-btn obe-setup-btn-quiet").split(/\s+/).filter(Boolean));
  button.setAttribute("type", "button");
  if (options.disabled) button.disabled = true;
  if (options.title) button.setAttribute("aria-label", uiText(options.title));
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!button.disabled) invokeV3UiAction(action);
  });
  return button;
}
export function v3PopupPanel(reader, mode) {
  const popup = reader._v3Popup;
  if (!popup) return null;
  popup.empty();
  popup.removeClass("obe-hl-popup-mobile", "obe-hl-popup-docked");
  const mobile = isMobileHost(reader.app);
  if (mobile) popup.addClass("obe-hl-popup-mobile");
  const panel = popup.createDiv(mobile ? "obe-hl-mobile-panel" : "obe-v3-popup-panel");
  if (mobile) panel.addClass(`obe-hl-mobile-panel-${mode}`);
  return { popup, panel, mobile };
}
export function v3PopupButton(parent, mobile, label, action, options = {}) {
  const button = v3ActionButton(mobile ? parent.createDiv("obe-action-clip") : parent, label, action, {
    className: mobile
      ? "obe-hl-mobile-action clickable-icon"
      : options.color ? "obe-hl-sw obe-v3-popup-color" : "obe-setup-btn obe-setup-btn-quiet obe-v3-popup-action",
    title: options.title || label,
    disabled: options.disabled,
  });
  if (options.color) {
    if (mobile) {
      button.addClass("obe-hl-mobile-color-option");
      const dot = createEl(button.ownerDocument, "span");
      dot.className = "obe-hl-mobile-color-dot";
      dot.style.background = options.color.css;
      button.replaceChildren(dot);
    } else {
      button.style.backgroundColor = options.color.css;
      button.style.borderColor = options.color.css;
    }
    button.setAttribute("aria-label", uiText(`Highlight: {0}`, options.color.label));
    button.setAttribute("aria-pressed", options.checked ? "true" : "false");
    button.setAttribute("aria-checked", options.checked ? "true" : "false");
    if (options.checked) button.addClass("is-checked");
  } else {
    const name = ({ Back: "arrow-left", Highlight: "highlighter", "Choose color": "palette", Note: "note",
      "Change color": "palette", "Edit note": "note", "Add note": "note",
      "Remove note": "eraser", "Remove highlight": "trash-2", "Remove highlight and note": "trash-2" })[label];
    if (name) {
      const icon = createEl(button.ownerDocument, "span");
      icon.className = "obe-ico"; icon.setAttribute("aria-hidden", "true");
      v3ReaderIcon(icon, name); button.prepend(icon);
    }
  }
  return button;
}
export function renderV3SelectionPopup(reader, action, rect = action?.rect, view = "root") {
  if (!v3SelectionActionIsCurrent(reader, action) || action.pending || !action.locator) return false;
  reader._v3ControlsRequest = (reader._v3ControlsRequest || 0) + 1;
  reader._v3ControlsPendingRequest = null;
  reader._v3PopupEntry = null;
  const built = v3PopupPanel(reader, view);
  if (!built) return false;
  const { popup, panel, mobile } = built;
  reader._v3PopupMode = view === "colors" ? "selection-colors" : "selection";
  reader._v3PopupAction = action;
  reader._v3PopupRect = rect;
  if (view === "colors") {
    v3PopupButton(panel, mobile, "Back", () => renderV3SelectionPopup(reader, action, rect, "root"));
    for (const [color, details] of Object.entries(V3_HIGHLIGHT_COLORS)) {
      v3PopupButton(panel, mobile, details.label,
        () => runV3SelectionAction(reader, action, false, color), { color: details });
    }
  } else {
    v3PopupButton(panel, mobile, "Highlight", () => runV3SelectionAction(reader, action, false, "yellow"));
    v3PopupButton(panel, mobile, "Choose color", () => renderV3SelectionPopup(reader, action, rect, "colors"));
    v3PopupButton(panel, mobile, "Note", () => runV3SelectionAction(reader, action, true, "yellow"));
  }
  popup.addClass("obe-hl-popup-on");
  reader._readerUi?.setHighlightPopupVisible?.(true);
  if (rect) positionHighlightPopup(reader, rect, mobile ? 260 : 240, mobile ? 112 : 48);
  return true;
}
export function renderV3HighlightControls(reader, entry, rect = null, view = "root") {
  if (reader._v3Closing || !entry || entry.state !== "consistent") return false;
  reader._v3SelectionCaptureRequest = (reader._v3SelectionCaptureRequest || 0) + 1;
  reader._v3SelectionAction = null;
  updateV3SelectionActions(reader);
  const request = reader._v3ControlsRequest;
  const hostToken = reader._v3Token;
  const session = reader._v3Session;
  const generation = session?.currentGeneration;
  // A completed mutation must not dismiss controls opened by a newer user intent.
  const closeCurrentPopup = () => {
    if (reader._v3ControlsRequest === request && reader._v3PopupEntry === entry
      && v3HostIsCurrent(reader, hostToken, session, generation)) closeV3HighlightPopup(reader);
  };
  const built = v3PopupPanel(reader, view);
  if (!built) return false;
  const { popup, panel, mobile } = built;
  reader._v3PopupMode = view === "colors" ? "highlight-colors" : "highlight-controls";
  reader._v3PopupEntry = entry;
  reader._v3PopupRect = rect || reader._v3PopupRect;
  if (view === "colors") {
    for (const [color, details] of Object.entries(V3_HIGHLIGHT_COLORS)) {
      v3PopupButton(panel, mobile, details.label, async () => {
        if (await changeV3HighlightColor(reader, entry, color)) closeCurrentPopup();
      }, { color: details, checked: entry.color === color });
    }
  } else {
    v3PopupButton(panel, mobile, "Change color", () => renderV3HighlightControls(reader, entry, reader._v3PopupRect, "colors"));
    if (entry.entryHash) {
      v3PopupButton(panel, mobile, v3EntryHasNote(entry) ? "Edit note" : "Add note", () => {
        if (openV3NoteEditor(reader, entry, reader._v3Projection)) closeCurrentPopup();
      });
      if (v3EntryHasNote(entry)) {
        v3PopupButton(panel, mobile, "Remove note", async () => {
          if (await removeV3Note(reader, entry)) closeCurrentPopup();
        });
        v3PopupButton(panel, mobile, "Remove highlight and note", async () => {
          if (await removeV3Highlight(reader, entry, true)) closeCurrentPopup();
        }, { title: "Remove highlight and note" });
      } else {
        v3PopupButton(panel, mobile, "Remove highlight", async () => {
          if (await removeV3Highlight(reader, entry, false)) closeCurrentPopup();
        });
      }
    }
  }
  popup.addClass("obe-hl-popup-on");
  reader._readerUi?.setHighlightPopupVisible?.(true);
  if (reader._v3PopupRect) positionHighlightPopup(reader, reader._v3PopupRect, mobile ? 280 : 260, mobile ? 180 : 72);
  return true;
}
export async function openV3HighlightControls(reader, annotationId) {
  const preview = reader._v3HighlightPreviews?.get(annotationId);
  if (preview?.removing && preview.isCurrent()) return false;
  const session = reader._v3Session;
  const hostToken = reader._v3Token;
  const generation = session?.currentGeneration;
  if (!session || reader._v3Closing || reader._editHlId !== annotationId) return false;
  const request = (reader._v3ControlsRequest || 0) + 1;
  reader._v3ControlsRequest = request;
  const isCurrent = () => reader._v3ControlsRequest === request && reader._editHlId === annotationId
    && !reader._pendingSel && !reader._v3Closing && v3HostIsCurrent(reader, hostToken, session, generation);
  const show = (projection, entry, marker) => {
    if (!isCurrent() || !entry || entry.state !== "consistent" || !entry.entryHash || !marker?.isConnected) return false;
    // Keep the real complete immutable DTO for the existing Note handoff. Only
    // the clicked entry is copied on this hot path; neither is write authority.
    reader._v3NoteControlsSnapshot = Object.freeze({ projection,
      entry: structuredClone(entry), state: readerMutationState(reader), workspaceId: reader.plugin?._v3WorkspaceId });
    reader._showHlPopup(marker.getBoundingClientRect());
    return true;
  };
  const presentation = v3CurrentHighlightPresentation(reader);
  const displayed = presentation?.projection.entries.find(item => item.annotationId === annotationId);
  const displayedMark = reader.pager.flow?.querySelector(`[data-obe-v3-highlight="${CSS.escape(annotationId)}"]`);
  // A save can reach Markdown before its owning editor gets the completion.
  // Require a fresh target for any new editor while that acknowledgement is outstanding.
  const awaitingRefresh = reader._v3MutationStates?.get(session)?.noteTargets?.has(annotationId);
  if (!awaitingRefresh && presentation && show(presentation.projection, displayed, displayedMark)) return true;
  // Missing/invalidated display evidence is never promoted into write authority.
  // Give a dismissible checking surface while the original fresh query waits.
  const popup = reader.hlPopup;
  if (popup && syncV3ReaderPopup(reader)) {
    popup.empty();
    popup.setAttribute("data-obe-v3-transient-controls", "checking");
    popup.createDiv("obe-v3-highlight-subtitle").setText(uiText("Checking highlight…"));
    v3ActionButton(popup, "Close", () => reader._hideHlPopup({ clearNativeSelection: false }));
    popup.addClass("obe-hl-popup-on");
    reader._readerUi?.setHighlightPopupVisible?.(true);
    const rect = displayedMark?.getBoundingClientRect();
    if (rect) positionHighlightPopup(reader, rect, 260, 80);
  }
  let result;
  try { result = await session.queryBook(g2Context("v3-highlight-controls-query")); }
  catch (error) {
    console.error("GlossTrail: could not load V3 highlight controls", error);
    if (isCurrent()) {
      reader._v3HighlightPaintProof = null;
      setV3ReaderStatus(reader, "Could not refresh highlights: {0}", error?.message || "failed");
    }
    return false;
  }
  if (!isCurrent()) return false;
  const entry = result.ok && result.value.entries.find((item) => item.annotationId === annotationId);
  const marker = reader.pager.flow?.querySelector(`[data-hl-id="${CSS.escape(annotationId)}"]`);
  if (!entry || entry.state !== "consistent" || !entry.entryHash || !marker?.isConnected) {
    reader._hideHlPopup();
    setV3ReaderStatus(reader, "Highlight is no longer available");
    return false;
  }
  reader._v3Projection = result.value;
  reader._v3BookDocument = result.value.book;
  return show(result.value, entry, marker);
}
export function v3HighlightRetryMap(reader) {
  if (!(reader._v3HighlightRetries instanceof Map)) reader._v3HighlightRetries = new Map();
  return reader._v3HighlightRetries;
}
export function retainV3HighlightRetry(reader, intent, reason) {
  v3HighlightRetryMap(reader).set(intent.annotationId, { ...intent, retryReason: reason });
  if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
}
export function clearV3HighlightRetry(reader, annotationId) {
  v3HighlightRetryMap(reader).delete(annotationId);
  if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
}
export async function retryV3HighlightCreation(reader, retry, noteRequest = null) {
  const noteLinked = retry?.addNote === true;
  if (noteLinked && !noteRequest) noteRequest = beginV3NoteRequest(reader, retry);
  const noteRequestIsCurrent = () => !noteLinked || v3NoteRequestIsCurrent(reader, noteRequest);
  const session = reader._v3Session;
  const hostToken = reader._v3Token;
  const generation = session?.currentGeneration;
  if (!session || reader._v3Closing || reader.plugin?._dataDisposed === true
    || retry?.bookId !== reader._v3BookId || !v3HostIsCurrent(reader, hostToken, session, generation)
    || !noteRequestIsCurrent()) return false;
  const retained = [...v3BufferedHighlightViews(reader.plugin).values()].find(record => record.phase === "failed"
    && record.intent.kind === "create-highlight" && record.intent.bookId === retry.bookId
    && record.intent.annotationId === retry.annotationId);
  if (retained) {
    retained.phase = "saving";
    repaintV3BufferedReaders(reader.plugin, retry.bookId);
    const resumed = await session.retryPendingHighlight(retained.sequence, g2Context("v3-highlight-resume-owned"));
    if (!resumed.ok) {
      retained.phase = "failed"; retained.error = resumed.error;
      repaintV3BufferedReaders(reader.plugin, retry.bookId);
      if (v3HostIsCurrent(reader, hostToken, session, generation) && noteRequestIsCurrent()) {
        setV3ReaderStatus(reader, "Could not save changes; pending changes were kept");
      }
      return false;
    }
    v3BufferedHighlightViews(reader.plugin).delete(retained.sequence);
    retry = { ...retry, annotationId: resumed.value.annotationId,
      ...(resumed.value.entryHash ? { committedEntryHash: resumed.value.entryHash } : {}) };
    if (noteLinked) noteRequest = v3NoteRequestForTarget(reader, noteRequest, retry.annotationId);
    repaintV3BufferedReaders(reader.plugin, retry.bookId);
    if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
    if (!noteRequestIsCurrent()) return false;
  }
  let latest;
  try { latest = await session.queryBook(g2Context("v3-highlight-retry-query")); }
  catch (error) {
    console.error("GlossTrail: V3 highlight retry query failed", error);
    if (reader._v3Session === session && reader._v3Token === hostToken && noteRequestIsCurrent()) {
      setV3ReaderStatus(reader, "Could not refresh highlights: {0}", error?.message || "failed");
    }
    return false;
  }
  if (!v3HostIsCurrent(reader, hostToken, session, generation) || !noteRequestIsCurrent()) return false;
  if (!latest.ok) {
    setV3ReaderStatus(reader, "Could not refresh highlights: {0}", latest.error.message || latest.error.code);
    return false;
  }
  const existing = latest.value.entries.find((entry) => entry.annotationId === retry.annotationId);
  if (existing) {
    if (existing.state !== "consistent" || !v3SameSelector(existing.locator, retry.locator)
      || retry.committedEntryHash && existing.entryHash !== retry.committedEntryHash) {
      if (noteRequestIsCurrent()) setV3ReaderStatus(reader, "Highlight changed; refresh and try again");
      return false;
    }
    reader._v3Projection = latest.value;
    reader._v3BookDocument = latest.value.book;
    const refreshed = await refreshV3BookProjection(reader, hostToken, session);
    if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
    if (!noteRequestIsCurrent()) return false;
    const projection = reader._v3Projection;
    const painted = refreshed ? await renderV3HighlightMarks(reader, hostToken, session, generation) : new Set();
    if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
    if (!noteRequestIsCurrent()) return false;
    if (reader._v3Projection === projection && painted.has(retry.annotationId)) {
      clearV3HighlightRetry(reader, retry.annotationId);
      setV3ReaderStatus(reader, "Highlight saved");
      if (noteLinked) {
        const entry = reader._v3Projection?.entries?.find((item) => item.annotationId === retry.annotationId);
        if (entry?.state === "consistent" && entry.entryHash && v3SameSelector(entry.locator, retry.locator)) {
          const draft = v3DraftMap(reader.plugin).get(`note:${retry.bookId}:${retry.annotationId}`);
          if (draft?.committed === true && draft.expectedEntryHash === entry.entryHash && draft.text === entry.noteMarkdown) {
            clearV3Draft(reader, "note", retry.bookId, retry.annotationId);
          }
          openV3NoteEditor(reader, entry, reader._v3Projection, draft, noteRequest);
        }
      }
      return true;
    }
    retainV3HighlightRetry(reader, retry, "incomplete");
    setV3ReaderStatus(reader, "Highlight is incomplete: retry to check its marker");
    return false;
  }
  if (retry.committedEntryHash) {
    setV3ReaderStatus(reader, "Note changed externally; your draft was not saved");
    return false;
  }
  const intent = { kind: "create-highlight", bookId: retry.bookId, annotationId: retry.annotationId,
    expectedRevision: retry.expectedRevision, expectedSource: retry.expectedSource,
    locator: retry.locator, sectionPath: retry.sectionPath, color: retry.color };
  if (!noteRequestIsCurrent()) return false;
  const applied = await applyV3Mutation(reader, session, intent, "v3-create-highlight-retry", undefined,
    noteLinked ? noteRequestIsCurrent : null);
  if (!applied.ok) {
    if (v3HostIsCurrent(reader, hostToken, session, generation) && noteRequestIsCurrent()) {
      retainV3HighlightRetry(reader, retry, "failed");
    }
    return false;
  }
  const committedId = applied.value.annotationId;
  const committedRetry = { ...retry, annotationId: committedId };
  if (noteLinked && applied.value.entryHash) committedRetry.committedEntryHash = applied.value.entryHash;
  if (committedId !== retry.annotationId && (!noteLinked || noteRequestIsCurrent())) {
    clearV3HighlightRetry(reader, retry.annotationId);
  }
  if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
  if (!noteRequestIsCurrent()) {
    v3HighlightRetryMap(reader).set(committedId, { ...committedRetry, retryReason: "incomplete" });
    return true;
  }
  if (noteLinked) noteRequest = v3NoteRequestForTarget(reader, noteRequest, committedId);
  if (noteLinked && !v3NoteRequestIsCurrent(reader, noteRequest)) {
    v3HighlightRetryMap(reader).set(committedId, { ...committedRetry, retryReason: "incomplete" });
    return true;
  }
  const projection = reader._v3Projection;
  const painted = await renderV3HighlightMarks(reader, hostToken, session, generation);
  if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
  if (!noteRequestIsCurrent()) {
    v3HighlightRetryMap(reader).set(committedId, { ...committedRetry, retryReason: "incomplete" });
    return true;
  }
  if (reader._v3Projection === projection && painted.has(committedId)) {
    clearV3HighlightRetry(reader, committedId);
    reader._v3PendingCreationIds?.delete(JSON.stringify({ href: retry.locator.payload.href,
      range: retry.locator.payload.range, quote: retry.locator.payload.quote }));
    setV3ReaderStatus(reader, applied.value.placement?.kind === "safe-append"
      ? "Highlight saved at the end; existing Markdown order was kept" : "Highlight saved");
    if (noteLinked) {
      const entry = reader._v3Projection?.entries?.find((item) => item.annotationId === committedId);
      if (entry?.state === "consistent" && entry.entryHash && v3SameSelector(entry.locator, retry.locator)) {
        openV3NoteEditor(reader, entry, reader._v3Projection, null, noteRequest);
      }
    }
    return true;
  }
  retainV3HighlightRetry(reader, committedRetry, "incomplete");
  setV3ReaderStatus(reader, "Highlight is incomplete: retry to check its marker");
  return false;
}
export function renderV3RetainedDrafts(reader, parent = reader._v3HighlightsPanel) {
  if (!parent) return;
  const sourceDiagnostic = reader._v3Projection?.diagnostics.find((item) => Object.hasOwn(V3_SOURCE_STATUS_KEYS, item.kind));
  if (sourceDiagnostic) parent.createDiv("obe-pan-hint obe-v3-source-warning").setText(uiText(V3_SOURCE_STATUS_KEYS[sourceDiagnostic.kind]));
  const projection = reader._v3Projection;
  const noteIssue = reader._v3NoteExternalIssue?.bookId === reader._v3BookId ? reader._v3NoteExternalIssue : null;
  if (projection?.book.annotations.length > 0
    && (projection.markdownStatus === "missing" || reader._v3QueryError && noteIssue)) {
    const kind = noteIssue?.reason === "unsupported-path" ? "unsupported-path" : reader._v3QueryError ? "unverified" : "missing";
    const warning = parent.createDiv("obe-pan-hint obe-v3-note-warning");
    warning.createDiv().setText(uiText(V3_NOTE_STATUS_KEYS[kind]));
    warning.createDiv().setText(uiText("{0} highlight records in the last verified book data. Restore the note to its original path, then refresh.", projection.book.annotations.length));
  }
  if (reader._v3QueryError || reader._v3Projection?.markdownStatus === "missing") {
    const hostToken = reader._v3Token;
    const session = reader._v3Session;
    const generation = session?.currentGeneration;
    const isCurrent = () => !reader._v3Closing && reader.plugin?._dataDisposed !== true
      && v3HostIsCurrent(reader, hostToken, session, generation);
    // Recovery reads fresh authority; it neither retries a write nor grants permission from last-good rows.
    v3ActionButton(parent, "Refresh", () => isCurrent() && refreshV3BookProjection(reader, hostToken, session), {
      disabled: !isCurrent(),
    });
  }
  const drafts = [...v3DraftMap(reader.plugin).values()].filter((draft) => draft.bookId === reader._v3BookId);
  const highlightRetries = [...v3HighlightRetryMap(reader).values()].filter((retry) => retry.bookId === reader._v3BookId);
  if (!drafts.length && !highlightRetries.length) return;
  for (const draft of drafts) {
    const row = parent.createDiv("obe-toc-item obe-v3-draft-row");
    row.createDiv("obe-v3-draft-label").setText(uiText(draft.kind === "note" ? (draft.committed === true ? "Saved note awaiting reader refresh" : "Unsent note draft") : "Unsent reading position draft"));
    const content = draft.kind === "note" ? draft.text : JSON.stringify(draft.patch?.payload || draft);
    row.createDiv("obe-v3-draft-preview").setText(content);
    const plugin = reader.plugin, workspace = plugin._v3WorkspaceId;
    const token = reader._v3Token, session = reader._v3Session, generation = session?.currentGeneration;
    const currentDraft = () => row.isConnected && !reader._v3Closing && reader.plugin === plugin && !plugin._dataDisposed
      && plugin._v3WorkspaceId === workspace && draft.bookId === reader._v3BookId
      && v3HostIsCurrent(reader, token, session, generation) && v3DraftMap(plugin).get(v3DraftKey(draft)) === draft;
    v3ActionButton(row, "Copy draft", async () => {
      if (!currentDraft()) return;
      const latest = beginClipboardWrite(), owner = row.ownerDocument;
      const status = reader._v3StatusKey, args = reader._v3StatusArgs;
      const canReport = () => latest() && currentDraft() && row.ownerDocument === owner
        && reader._v3StatusKey === status && reader._v3StatusArgs === args;
      try {
        const clipboard = owner.defaultView?.navigator?.clipboard;
        await clipboard.writeText(content);
        if (canReport()) setV3ReaderStatus(reader, "Draft copied");
      } catch (error) {
        if (!canReport()) return;
        console.error("GlossTrail: could not copy retained draft", error);
        setV3ReaderStatus(reader, "Could not copy draft");
      }
    });
    if (draft.kind === "note") {
      const entry = reader._v3Projection?.entries?.find((item) => item.annotationId === draft.annotationId);
      if (entry?.state === "consistent" && entry.entryHash) {
        v3ActionButton(row, "Restore draft", () => openV3NoteEditor(reader, entry, reader._v3Projection, draft));
      }
    } else {
      v3ActionButton(row, "Resolve reading position", () => openV3ReadingPositionResolution(reader));
      if (reader._v3Session?.readingStateDraft?.bookId === draft.bookId) {
        v3ActionButton(row, "Retry save", async () => {
          const session = reader._v3Session, generation = session.currentGeneration, hostToken = reader._v3Token;
          const captured = session.readingStateDraft, attempt = reader._v3PositionAttempt;
          if (reader._v3BookId !== draft.bookId || v3DraftMap(reader.plugin).get(`reading-state:${draft.bookId}`) !== draft
            || !captured || captured.draftId !== draft.draftId) return;
          const copyCheck = v3BeginStateCopyCanonicalCheck(reader);
          const result = await session.retryReadingState(g2Context("v3-state-retry"));
          if (!result.ok) v3ObserveStateCopyCanonicalResult(reader, result, copyCheck);
          const cleanupPending = acknowledgeV3PositionCommit(reader, session, captured, result, draft, attempt);
          if (!v3HostIsCurrent(reader, hostToken, session, generation) || reader._v3Closing) return;
          if (!result.ok) {
            setV3ReaderStatus(reader, "Could not save reading position: {0}", result.error.message || result.error.code);
            if (result.error.code === "conflict") await openV3ReadingPositionResolution(reader);
            return;
          }
          if (session.readingStateDraft || !v3PositionAttemptSettled(reader._v3PositionAttempt)) {
            setV3ReaderStatus(reader, "Earlier position saved; the latest captured position is still pending");
          } else setV3ReaderStatus(reader, cleanupPending ? "Reading position saved; temporary cleanup is incomplete" : "Reading position saved");
        });
      }
    }
  }
  for (const retry of highlightRetries) {
    const row = parent.createDiv("obe-toc-item obe-v3-draft-row obe-v3-highlight-retry");
    row.createDiv("obe-v3-draft-label").setText(uiText("Incomplete highlight"));
    row.createDiv("obe-v3-draft-preview").setText(retry.locator?.payload?.quote?.exact || "");
    v3ActionButton(row, "Retry highlight", () => retryV3HighlightCreation(reader, retry), {
      // Recovery refreshes its own proof; a previous projection-query failure is not a liveness failure.
      disabled: reader._v3Closing || reader.plugin?._dataDisposed === true
        || !v3HostIsCurrent(reader, reader._v3Token, reader._v3Session, reader._v3Session?.currentGeneration),
    });
  }
}
export function renderV3HighlightsPanel(reader) {
  const panel = reader._v3HighlightsPanel;
  if (!panel) return;
  panel.empty();
  const projection = reader._v3Projection;
  panel.createDiv("obe-pan-title").setText(uiText("Highlights"));
  renderV3BufferedHighlightRows(reader, panel);
  if (reader._v3QueryError) {
    panel.createDiv("obe-pan-hint").setText(uiText("Reader unavailable"));
    renderV3RetainedDrafts(reader, panel);
    return;
  }
  if (!projection) {
    panel.createDiv("obe-pan-hint").setText(uiText("Loading…"));
    renderV3RetainedDrafts(reader, panel);
    return;
  }
  if (!projection.entries.length) panel.createDiv("obe-pan-hint").setText(uiText("No highlights yet. Select a passage and choose a color."));
  for (const entry of projection.entries) {
    const color = V3_HIGHLIGHT_COLORS[entry.color] || null;
    const row = panel.createDiv("obe-toc-item obe-v3-highlight-row");
    row.setAttribute("data-obe-annotation-id", entry.annotationId);
    if (color) row.style.borderLeft = `4px solid ${color.css}`;
    const excerpt = typeof entry.excerpt === "string" ? entry.excerpt : "";
    row.createDiv("obe-v3-highlight-excerpt").setText(excerpt);
    const subtitle = row.createDiv("obe-v3-highlight-subtitle");
    if (color) subtitle.createSpan({ text: uiText(color.label) });
    const sectionLabel = entry.sectionPath?.filter((part) => part.trim()).join(" › ");
    if (sectionLabel) subtitle.createSpan({ text: sectionLabel });
    if (entry.state !== "consistent") subtitle.createSpan({ text: uiText(`Highlight ${entry.state}`) });
    if (v3EntryHasNote(entry)) row.createDiv("obe-v3-note-preview").setText(entry.noteMarkdown);
    if (entry.locator && entry.state === "consistent") {
      row.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void jumpV3ReaderHighlight(reader, entry);
      });
      row.setAttribute("role", "button");
      row.setAttribute("tabindex", "0");
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void jumpV3ReaderHighlight(reader, entry);
        }
      });
    }
    if (entry.state === "consistent") {
      const controls = row.createDiv("obe-v3-highlight-actions");
      v3ActionButton(controls, "Actions", () => openV3HighlightControls(reader, entry.annotationId), {
        title: "Open highlight actions",
        disabled: !reader._v3ActionsEnabled,
      });
    }
  }
  renderV3RetainedDrafts(reader, panel);
}
// Keep fallback controls independent of the asynchronous paint closure. A
// detached mark can outlive the view's publication in the containing host.
function bindV3PaintedMarkFallback(reader, mark, annotationId) {
  mark.addEventListener("click", (event) => {
    if (reader._readerUi || reader._v3Closing || !mark.isConnected) return;
    event.preventDefault();
    event.stopPropagation();
    reader._openHlEdit(annotationId);
  });
  mark.addEventListener("keydown", (event) => {
    if (reader._readerUi || reader._v3Closing || !mark.isConnected || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter" || event.key === " " || event.code === "Space") {
      event.preventDefault();
      event.stopPropagation();
      reader._openHlEdit(annotationId);
    }
  });
}
export function unwrapV3HighlightMarks(flow, preservedIds = null, marks = flow?.querySelectorAll?.("[data-obe-v3-highlight]") || []) {
  for (const mark of marks) {
    if (preservedIds?.has(mark.getAttribute("data-obe-v3-highlight"))) continue;
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  }
}
export function v3HighlightPaintScopeIsCurrent(reader, proof) {
  const book = reader._v3Projection?.book || reader._v3BookDocument;
  return !!proof && proof.owner === reader && v3NoteRequestOwner(reader) === reader
    && proof.plugin === reader.plugin && proof.workspaceId === reader.plugin?._v3WorkspaceId
    && !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && proof.flow === reader.pager?.flow && proof.projection.book.bookId === reader._v3BookId
    && JSON.stringify(proof.projection.book.source) === JSON.stringify(book?.source)
    && v3HostIsCurrent(reader, proof.hostToken, proof.session, proof.generation);
}
export function captureV3SingleRemovalDisplay(reader, entry, isCurrent) {
  const proof = reader._v3HighlightPaintProof;
  if (!proof?.complete || proof.projection !== reader._v3Projection || reader._v3QueryError
    || reader._v3NeedsHighlightPaint || reader._v3PendingMarkClear
    || proof.notificationVersion !== (reader._v3HighlightNotificationVersion || 0)
    || proof.paintRequest !== reader._v3HighlightPaintRequest
    || !v3HighlightPaintScopeIsCurrent(reader, proof)) return null;
  const prior = proof.projection.entries.find(item => item.annotationId === entry.annotationId);
  if (prior?.state !== "consistent" || prior.entryHash !== entry.entryHash
    || !v3SameSelector(prior.locator, entry.locator)) return null;
  const flow = proof.flow;
  const selector = `[data-obe-v3-highlight="${CSS.escape(entry.annotationId)}"]`;
  const marks = [...flow.querySelectorAll(selector)];
  if (!marks.length || marks.length !== proof.fragments?.get(entry.annotationId)
    || marks.some(mark => !mark.isConnected || mark.getAttribute("data-hl-id") !== entry.annotationId)) return null;
  return { onSettled(result) {
    const receipt = result?.ok && result.value;
    if (receipt?.kind !== "annotation-removed" || receipt.annotationId !== entry.annotationId
      || receipt.bookId !== proof.projection.book.bookId || !(receipt.revision > proof.projection.book.revision)
      || !isCurrent() || reader._v3HighlightPaintProof !== proof || reader._v3Projection !== proof.projection
      || !flow.isConnected || reader._v3QueryError || reader._v3ExternalFileErrorField
      || reader._v3NeedsHighlightPaint || reader._v3PendingMarkClear
      || reader._v3HighlightPaintRequest !== proof.paintRequest || !v3HighlightPaintScopeIsCurrent(reader, proof)) return;
    const currentMarks = [...flow.querySelectorAll(selector)];
    if (currentMarks.length !== marks.length || currentMarks.some((mark, index) => mark !== marks[index])) return;
    const selection = flow.ownerDocument.getSelection?.();
    if (selection && !selection.isCollapsed) {
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        // Unwrapping moves text nodes and can change a Range whose other end is outside the flow.
        if (readerRangeInsideFlow(reader, range) || marks.some(mark => range.intersectsNode(mark))) return;
      }
    }
    // The durable deletion is already proved. Remove only those exact fragments
    // before the regular projection refresh, without advancing its proof. The
    // old fragment counts no longer establish a complete current presentation.
    unwrapV3HighlightMarks(flow, null, marks);
    reader._v3PaintedAnnotationIds?.delete(entry.annotationId);
  } };
}
export function v3HighlightFragmentsMatch(reader, proof) {
  if (!proof?.fragments) return false;
  const counts = new Map();
  for (const mark of reader.pager.flow.querySelectorAll("[data-obe-v3-highlight]")) {
    const id = mark.getAttribute("data-obe-v3-highlight");
    if (!mark.isConnected || mark.getAttribute("data-hl-id") !== id) return false;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts.size === proof.fragments.size
    && [...counts].every(([id, count]) => proof.fragments.get(id) === count);
}
export function v3CurrentHighlightPresentation(reader) {
  const proof = reader._v3HighlightPaintProof;
  if (!v3HighlightPaintScopeIsCurrent(reader, proof) || !proof.complete
    || proof.projection !== reader._v3Projection || reader._v3QueryError
    || proof.projection.markdownStatus !== "available"
    || proof.projection.diagnostics.some(item => Object.hasOwn(V3_SOURCE_STATUS_KEYS, item.kind))
    || reader._v3ExternalFileErrorField || reader._v3NoteExternalIssue?.bookId === reader._v3BookId
    || reader._v3NeedsHighlightPaint || reader._v3PendingMarkClear
    || proof.notificationVersion !== (reader._v3HighlightNotificationVersion || 0)
    || proof.paintRequest !== reader._v3HighlightPaintRequest
    || !v3HighlightFragmentsMatch(reader, proof)) return null;
  return { owner: reader, flow: proof.flow, session: proof.session, generation: proof.generation,
    hostToken: proof.hostToken, paintRequest: proof.paintRequest, projection: proof.projection,
    paintedIds: new Set(reader._v3PaintedAnnotationIds) };
}
export function tryV3HighlightColorPaint(reader, projection, receipt) {
  const previous = reader._v3HighlightPaintProof;
  if (!receipt || receipt.kind !== "color-updated" || receipt.bookId !== reader._v3BookId
    || !v3HighlightPaintScopeIsCurrent(reader, previous) || !previous.complete
    || reader._v3QueryError || reader._v3PendingMarkClear || reader._v3NeedsHighlightPaint
    || !v3HighlightFragmentsMatch(reader, previous)
    || reader.pager.flow.querySelector("[data-obe-v3-pending-highlight]")
    || projection.markdownStatus !== "available" || previous.projection.markdownStatus !== "available"
    || projection.diagnostics.length || previous.projection.diagnostics.length) return null;
  const before = previous.projection, after = projection;
  if (!isProjectionCoverageV1(before.coverage) || !isProjectionCoverageV1(after.coverage)
    || before.coverage.workspaceId !== after.coverage.workspaceId
    || before.coverage.notePath !== after.coverage.notePath || before.coverage.noteHash !== after.coverage.noteHash
    || before.entries.length !== after.entries.length || receipt.revision > after.book.revision) return null;
  // A known notification can be acknowledged only by its exact newly-read
  // coverage. Unknown/mixed events must go through the original full paint.
  if (previous.notificationVersion !== (reader._v3HighlightNotificationVersion || 0)
    && !sameProjectionCoverage(after.coverage, reader._v3HighlightNotificationCoverage)) return null;
  const id = receipt.annotationId;
  const omit = (value, fields) => Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key)));
  let changed = false;
  for (let index = 0; index < before.entries.length; index += 1) {
    const oldEntry = before.entries[index], entry = after.entries[index];
    if (oldEntry.annotationId !== entry.annotationId) return null;
    if (entry.annotationId !== id) {
      if (JSON.stringify(oldEntry) !== JSON.stringify(entry)) return null;
    } else {
      if (entry.state !== "consistent" || !entry.entryHash || entry.color !== receipt.color
        || JSON.stringify(omit(oldEntry, ["color"])) !== JSON.stringify(omit(entry, ["color"]))) return null;
      changed = oldEntry.color !== entry.color;
    }
  }
  if (!changed || !previous.fragments.has(id)) return null;
  const normalizeBook = book => ({ ...omit(book, ["revision", "updatedAt", "annotations"]),
    annotations: book.annotations.map(annotation => annotation.annotationId === id
      ? omit(annotation, ["color", "updatedAt"]) : annotation) });
  if (JSON.stringify(normalizeBook(before.book)) !== JSON.stringify(normalizeBook(after.book))) return null;
  // A local receipt may advance only the immutable in-memory projection used by this Reader.
  // Its Book and Markdown hashes are supplied/derived from the actual service receipt above;
  // never synthesize a revision or entry hash from the requested color.
  reader._v3Projection = after;
  reader._v3BookDocument = after.book;
  for (const mark of reader.pager.flow.querySelectorAll(`[data-obe-v3-highlight="${CSS.escape(id)}"]`)) {
    setV3MarkColor(mark, receipt.color);
    if (!mark.hasAttribute("data-obe-v3-pending-color")) {
      const entry = after.entries.find(item => item.annotationId === id);
      mark.setAttribute("aria-label", uiText("Open {0}", entry.excerpt || uiText("Highlight")));
    }
  }
  reader._v3HighlightPaintRequest = (reader._v3HighlightPaintRequest || 0) + 1;
  reader._v3HighlightPaintProof = { ...previous, projection: after,
    paintRequest: reader._v3HighlightPaintRequest,
    notificationVersion: reader._v3ProjectionNotificationVersion || 0 };
  reader._v3PaintedAnnotationIds = new Set(previous.fragments.keys());
  acknowledgeV3HighlightPresentation(reader);
  return reader._v3PaintedAnnotationIds;
}
export async function applyV3HighlightColorReceipt(reader, session, scope, receipt) {
  const before = scope?.projection, entry = scope?.entry, intent = scope?.intent;
  const state = scope?.mutationState, proof = scope?.proof, flow = scope?.flow;
  const current = () => reader._v3Session === session && !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && reader._v3Token === scope.hostToken && reader._v3BookId === intent?.bookId
    && session.currentGeneration === scope.generation && reader._v3Projection === before
    && reader._v3ProjectionRequest === scope.request && (!reader._v3ProjectionRefresh || reader._v3ProjectionRefresh.settled)
    && reader.panelOpen !== "highlights" && reader.pager?.flow === flow && reader._v3HighlightPaintProof === proof
    && reader._v3MutationStates?.get(session) === state;
  if (!before || !entry || !intent || !state || !proof || !flow || !current()
    || state.depth !== 1 || scope.hadQueuedRefresh
    || entry.state !== "consistent" || !entry.entryHash || intent.expectedEntryHash !== entry.entryHash
    || intent.expectedBookHash !== before.coverage?.bookHash
    || before.markdownStatus !== "available" || before.diagnostics.length || !isProjectionCoverageV1(before.coverage)
    || receipt?.kind !== "color-updated" || receipt.bookId !== before.book.bookId
    || receipt.annotationId !== entry.annotationId || receipt.color !== intent.color
    || !(receipt.revision > before.book.revision) || receipt.book?.bookId !== before.book.bookId
    || receipt.book.revision !== receipt.revision || receipt.entryHash !== entry.entryHash
    || receipt.noteHash !== before.coverage.noteHash) return false;
  const previousAnnotation = before.book.annotations.find(item => item.annotationId === entry.annotationId);
  const settledAnnotation = receipt.book.annotations.find(item => item.annotationId === entry.annotationId);
  if (!previousAnnotation || previousAnnotation.projectionState !== "consistent" || previousAnnotation.color !== entry.color
    || !settledAnnotation || settledAnnotation.projectionState !== "consistent" || settledAnnotation.color !== receipt.color
    || receipt.book.tombstones?.some(item => item.annotationId === entry.annotationId)) return false;
  let bookHash;
  try { bookHash = await projectionBookHash(receipt.book); }
  catch { return false; }
  if (!current()) return false;
  const coverage = { ...before.coverage, bookHash, noteHash: receipt.noteHash };
  const notificationVersion = reader._v3HighlightNotificationVersion || 0;
  const notificationArrived = notificationVersion !== scope.notificationVersion;
  // Notifications during this write are suppressible only when their exact complete coverage
  // describes this receipt. Unknown, mixed, absent, or unrelated events keep the regular read.
  if (state.refreshQueued) {
    if (!notificationArrived || !sameProjectionCoverage(state.queuedCoverage, coverage)
      || !sameProjectionCoverage(reader._v3HighlightNotificationCoverage, coverage)) return false;
  } else if (notificationArrived) return false;
  const after = { ...before, book: receipt.book,
    entries: before.entries.map(item => item.annotationId === entry.annotationId ? { ...item, color: receipt.color } : item),
    coverage };
  const previousProjectionNotificationVersion = reader._v3ProjectionNotificationVersion;
  if (notificationArrived) reader._v3ProjectionNotificationVersion = notificationVersion;
  const painted = tryV3HighlightColorPaint(reader, after, receipt);
  if (!painted) {
    reader._v3ProjectionNotificationVersion = previousProjectionNotificationVersion;
    return false;
  }
  if (notificationArrived) {
    state.refreshQueued = false;
    state.queuedCoverage = undefined;
  }
  return true;
}
export function clearV3PaintedHighlights(reader) {
  const flow = reader.pager?.flow;
  reader._v3PaintedAnnotationIds = new Set();
  reader._v3HighlightPaintProof = null;
  const selection = flow?.ownerDocument?.getSelection?.();
  const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
  if (range && (readerRangeInsideFlow(reader, range)
    || [...(reader._v3HighlightPreviews?.values() || [])].some(preview => preview.touches(range)))) {
    reader._v3PendingMarkClear = true;
    flow?.addClass?.("obe-v3-highlights-untrusted");
    return;
  }
  unwrapV3HighlightMarks(flow);
  flow?.removeClass?.("obe-v3-highlights-untrusted");
  reader._v3PendingMarkClear = false;
  reader._v3NeedsHighlightPaint = false;
}
export async function renderV3HighlightMarks(reader, hostToken, session, generation, continuationIsCurrent = null, colorReceipt = null) {
  const flow = reader.pager?.flow;
  const projection = reader._v3Projection;
  const owner = v3NoteRequestOwner(reader);
  const ownsReader = () => owner === reader && v3NoteRequestOwner(reader) === owner
    && !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && v3HostIsCurrent(reader, hostToken, session, generation)
    && (!continuationIsCurrent || continuationIsCurrent());
  if (!flow || !ownsReader()) return new Set();
  if (!projection || reader._v3QueryError) {
    clearV3PaintedHighlights(reader);
    return new Set();
  }
  const colorPaint = tryV3HighlightColorPaint(reader, projection, colorReceipt);
  if (colorPaint) return colorPaint;
  const paintRequest = (reader._v3HighlightPaintRequest || 0) + 1;
  reader._v3HighlightPaintRequest = paintRequest;
  // Retained DOM is prior trusted display, never a fresh action-completion receipt.
  const painted = new Set();
  reader._v3PaintedAnnotationIds = painted;
  const statusKey = reader._v3StatusKey;
  const statusArgs = reader._v3StatusArgs;
  const selectionBlocksPaint = () => {
    const selection = flow.ownerDocument.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
    const range = selection.getRangeAt(0);
    return readerRangeInsideFlow(reader, range)
      || [...(reader._v3HighlightPreviews?.values() || [])].some(preview => preview.touches(range));
  };
  if (reader._v3PendingSelectionWrite && !reader._v3PendingSelectionWrite.paintReady || selectionBlocksPaint()) {
    // BookNotes notifications may fire before the create command returns. One explicit action-boundary paint must prove completion.
    // A selection in another editor cannot be damaged by this flow's paint and must not mask its highlights.
    // Interaction masking alone keeps the old display proof. Known authority loss
    // must revoke it even when the active native range prevents DOM cleanup.
    if (projection.markdownStatus !== "available"
      || projection.diagnostics.some((item) => Object.hasOwn(V3_SOURCE_STATUS_KEYS, item.kind))) {
      reader._v3HighlightPaintProof = null;
    }
    reader._v3NeedsHighlightPaint = true;
    reader._v3PendingMarkClear = true;
    flow.addClass?.("obe-v3-highlights-untrusted");
    return new Set();
  }
  if (projection.markdownStatus !== "available") {
    clearV3PaintedHighlights(reader);
    return painted;
  }
  const previous = reader._v3HighlightPaintProof;
  const source = projection.book.source;
  const previousSource = previous?.projection.book.source;
  const canPreserve = previous?.flow === flow && previous.session === session && previous.generation === generation
    && previous.hostToken === hostToken && previous.projection.book.bookId === reader._v3BookId
    && previousSource.path === source.path && previousSource.sha256 === source.sha256
    // Pending clear can be an interaction-only mask; explicit invalidation clears
    // the proof itself. Restore compatible display only after the owned range ends.
    && previousSource.byteSize === source.byteSize
    && !projection.diagnostics.some((item) => Object.hasOwn(V3_SOURCE_STATUS_KEYS, item.kind));
  const preservedIds = new Set();
  const sections = reader._v3Sections || [];
  const candidates = [];
  const targets = [];
  let incomplete = false;
  // Preflight every entry before yielding so removed/detached/locally invalid marks
  // cannot survive behind an unrelated held capture. This does not replace Session proof.
  {
    // No DOM mutation or await occurs in this phase. Share each chapter's map,
    // then drop all node/offset mappings before unwrapping or requesting proof.
    const maps = new Map();
    const byHref = new Map();
    let scanned = 0;
    let priorEntries;
    for (const entry of projection.entries) {
      if (entry.state !== "consistent" || entry.locator?.kind !== "epub-text") continue;
      // Preserve first-match behavior for repeated spine resources and IDs.
      const href = entry.locator.payload.href;
      while (!byHref.has(href) && scanned < sections.length) {
        const path = sections[scanned].sourceHref;
        if (!byHref.has(path)) byHref.set(path, scanned);
        scanned++;
      }
      const index = byHref.get(href);
      if (index === undefined) { incomplete = true; continue; }
      let map = maps.get(index);
      if (!map) {
        const section = flow.querySelector(`section[data-section-index="${index}"]`);
        if (!section) { incomplete = true; continue; }
        map = buildSectionTextMap(section, sections[index].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
        maps.set(index, map);
      }
      const { start, end } = entry.locator.payload.range;
      const range = rangeForEpubTextLocation(map, start, end);
      if (!range || range.collapsed) { incomplete = true; continue; }
      const selectionSnapshot = captureV3Selection(flow, sections, range, {
        sourceId: reader._v3BookId, generation, purpose: "highlight",
      }, map);
      if (!selectionSnapshot) { incomplete = true; continue; }
      if (canPreserve && !priorEntries) {
        priorEntries = new Map();
        for (const item of previous.projection.entries) {
          if (!priorEntries.has(item.annotationId)) priorEntries.set(item.annotationId, item);
        }
      }
      const priorEntry = priorEntries?.get(entry.annotationId);
      if (priorEntry?.state === "consistent" && v3SameSelector(priorEntry.locator, entry.locator)
        && v3SameSelector({ kind: "epub-text", payload: selectionSnapshot.payload }, entry.locator)) {
        preservedIds.add(entry.annotationId);
      }
      candidates.push({ entry, index, start, end, selectionSnapshot });
    }
  }
  unwrapV3HighlightMarks(flow, preservedIds);
  flow.removeClass?.("obe-v3-highlights-untrusted");
  reader._v3PendingMarkClear = false;
  reader._v3NeedsHighlightPaint = false;
  for (const { entry, index, start, end, selectionSnapshot } of candidates) {
    let checked;
    try { checked = await session.captureLocator(selectionSnapshot, g2Context("v3-highlight-paint")); }
    catch (error) {
      // Event-driven paints have only a logging caller. Keep their intent here,
      // while a departed request must not restore flags or feedback on a newer UI.
      if (ownsReader() && !reader._v3QueryError && reader._v3HighlightPaintRequest === paintRequest
        && reader._v3Projection === projection && reader.pager?.flow === flow) {
        clearV3PaintedHighlights(reader);
        reader._v3NeedsHighlightPaint = true;
        if (reader._v3StatusKey === statusKey && reader._v3StatusArgs === statusArgs
          && (!(reader._v3StatusUntil > Date.now()) || !statusKey
            || ["Opening book…", "Read-only book; position is not saved.", "Highlight saved", "Note saved",
              "Could not display highlights safely"].includes(statusKey))) {
          setV3ReaderStatus(reader, "Could not display highlights safely");
        }
      }
      throw error;
    }
    if (!ownsReader() || reader._v3QueryError
      || reader._v3HighlightPaintRequest !== paintRequest || reader._v3Projection !== projection
      || reader.pager?.flow !== flow) return new Set();
    const selectorMatch = checked.ok && v3SameSelector(checked.value, entry.locator);
    if (selectionBlocksPaint()) {
      // A failed proof stays invalid after collapse; masking must not resurrect it.
      if (!checked.ok || !selectorMatch) reader._v3HighlightPaintProof = null;
      reader._v3NeedsHighlightPaint = true;
      reader._v3PendingMarkClear = true;
      flow.addClass?.("obe-v3-highlights-untrusted");
      return new Set();
    }
    if (!checked.ok || !selectorMatch) {
      const diagnostic = { phase: "paint-capture-result",
        code: checked.ok ? "selector-mismatch" : checked.error.code, operation: "v3-highlight-paint",
        bookId: reader._v3BookId, annotationId: entry.annotationId, generation,
        sessionCurrent: session.isCurrent(generation), bookMatch: session.currentBookId === reader._v3BookId,
        selectorMatch, markdownStatus: projection.markdownStatus, entryCount: projection.entries.length,
        markerCount: flow.querySelectorAll("[data-obe-v3-highlight]").length };
      recordV3Diagnostic(reader.plugin, diagnostic);
      console.warn("GlossTrail: V3 highlight paint target rejected", diagnostic);
      preservedIds.delete(entry.annotationId);
      unwrapV3HighlightMarks(flow, preservedIds);
      incomplete = true;
      continue;
    }
    targets.push({ entry, index, start, end });
  }
  // No await may separate this unwrap from the rebuild. Old wrappers can split
  // text nodes, so remap only now; pre-await node offsets are not commit authority.
  unwrapV3HighlightMarks(flow);
  // A fresh canonical paint retires provisional DOM even after the last ticket
  // left the view map; invalidate held provisional captures before rebuilding.
  reader._v3BufferedPaint = (reader._v3BufferedPaint || 0) + 1;
  unwrapV3BufferedHighlightMarks(flow);
  const bySection = new Map();
  {
    // These maps are new after the last unwrap and are consumed synchronously
    // before wrapping splits any text nodes. Never reuse preflight DOM offsets.
    const maps = new Map();
    for (const target of targets) {
      const { entry, index, start, end } = target;
      let map = maps.get(index);
      if (!map) {
        const section = flow.querySelector(`section[data-section-index="${index}"]`);
        if (!section) { incomplete = true; continue; }
        map = buildSectionTextMap(section, sections[index].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
        maps.set(index, map);
      }
      const range = rangeForEpubTextLocation(map, start, end);
      const snapshot = range && !range.collapsed && captureV3Selection(flow, sections, range, {
        sourceId: reader._v3BookId, generation, purpose: "highlight",
      }, map);
      if (!snapshot || !v3SameSelector({ kind: "epub-text", payload: snapshot.payload }, entry.locator)) {
        incomplete = true;
        continue;
      }
      // Structural LFs have no text node to paint. Translate only text intersections
      // through the existing map so CRLF stays together and raw UTF-16 is unchanged.
      const fragments = epubTextFragments(map, start, end);
      if (!fragments.length) incomplete = true;
      const items = bySection.get(index) || [];
      items.push({ ...target, fragments });
      bySection.set(index, items);
    }
  }
  for (const items of bySection.values()) {
    items.sort((left, right) => left.start - right.start || left.end - right.end);
    const disjoint = [];
    let end = -1;
    for (const target of items) {
      if (target.start < end) continue;
      disjoint.push(target);
      end = target.end;
    }
    for (const target of disjoint.reverse()) {
      // Work backwards so disjoint highlights sharing a text node keep valid offsets.
      // Only split text: extracting a cross-block Range would clone/split publication blocks.
      for (const fragment of target.fragments.slice().reverse()) {
        const { node, startOffset, endOffset } = fragment;
        if (endOffset < node.length) node.splitText(endOffset);
        const text = startOffset > 0 ? node.splitText(startOffset) : node;
        const mark = createEl(flow.ownerDocument, "span");
        mark.className = "obe-hl";
        mark.setAttribute("data-hl-id", target.entry.annotationId);
        mark.setAttribute("data-obe-v3-highlight", target.entry.annotationId);
        mark.setAttribute("role", "button");
        mark.setAttribute("tabindex", "0");
        mark.setAttribute("aria-label", uiText("Open {0}", target.entry.excerpt || uiText("Highlight")));
        bindV3PaintedMarkFallback(reader, mark, target.entry.annotationId);
        setV3MarkColor(mark, target.entry.color);
        text.parentNode.insertBefore(mark, text);
        mark.appendChild(text);
        painted.add(target.entry.annotationId);
      }
    }
  }
  const fragments = new Map();
  for (const mark of flow.querySelectorAll("[data-obe-v3-highlight]")) {
    const id = mark.getAttribute("data-obe-v3-highlight");
    fragments.set(id, (fragments.get(id) || 0) + 1);
  }
  reader._v3HighlightPaintProof = { flow, session, generation, hostToken, projection,
    owner: reader, plugin: reader.plugin, workspaceId: reader.plugin?._v3WorkspaceId,
    paintRequest, notificationVersion: reader._v3ProjectionNotificationVersion || 0,
    fragments, complete: !incomplete };
  for (const preview of reader._v3HighlightPreviews?.values() || []) preview.onPaint(flow, projection);
  // Retain intent for the next existing selection/layout/refresh event. Do not
  // schedule a retry here: a persistent source or selector failure must stay bounded.
  reader._v3NeedsHighlightPaint = incomplete;
  if (incomplete && reader._v3StatusKey === statusKey && reader._v3StatusArgs === statusArgs
    && (!(reader._v3StatusUntil > Date.now()) || !reader._v3StatusKey
    || ["Opening book…", "Read-only book; position is not saved.", "Highlight saved", "Note saved",
      "Could not display highlights safely"].includes(reader._v3StatusKey))) {
    // Committed Note recovery and other action feedback belong to their request,
    // not to a later selection-collapse repaint of the same projection.
    setV3ReaderStatus(reader, "Could not display highlights safely");
  } else if (!incomplete && statusKey === "Could not display highlights safely"
    && reader._v3StatusKey === statusKey && reader._v3StatusArgs === statusArgs) {
    // A later operation may publish identical copy with a new args array; only
    // this paint's captured generic failure belongs to its successful recovery.
    if (reader._v3Status) reader._v3Status.hidden = true;
    reader._v3StatusUntil = 0;
  }
  acknowledgeV3HighlightPresentation(reader);
  if (v3BufferedHighlightViews(reader.plugin).size) {
    void renderV3BufferedHighlightMarks(reader).catch(error => console.error("GlossTrail: pending highlight repaint failed", error));
  }
  return painted;
}
export function v3SectionHasText(nodes) {
  // Match publication's image-only proof: formatting whitespace is not prose.
  return nodes.some((node) => node.kind === "text" ? node.text.trim().length > 0
    : node.kind === "element" && v3SectionHasText(node.children || []));
}
export function v3SectionHasImage(nodes) {
  return nodes.some((node) => node.kind === "image"
    || node.kind === "element" && v3SectionHasImage(node.children || []));
}
export function v3SelectionFromRange(reader, range, purpose = "highlight") {
  const flow = reader.pager?.flow;
  const sections = reader._v3Sections || [];
  const generation = reader._v3Session?.currentGeneration;
  if (!flow || !Number.isSafeInteger(generation)) return null;
  return captureV3Selection(flow, sections, range, {
    sourceId: reader._v3BookId, generation, purpose,
  });
}
export function v3OwnedImagePlacement(reader, viewport) {
  const placed = reader._v3ImagePlacement, pager = reader.pager, session = reader._v3Session;
  if (!placed || reader._v3Closing || placed.hostToken !== reader._v3Token || placed.intentToken !== reader._v3IntentToken
    || placed.session !== session || placed.generation !== session?.currentGeneration
    || placed.flow !== pager?.flow || placed.clip !== pager?.clip || placed.spread !== pager?.spread
    || (pager.scrollMode && Math.abs(pager.clip.scrollTop - placed.scrollTop) > 0.5)) return null;
  const { resolution } = placed;
  const rect = resolvedEpubImageRect(pager.flow, reader._v3Sections, resolution.payload, true);
  return epubImagePointVisible(rect, viewport, resolution.payload.image.offset) ? resolution : null;
}
export function v3CurrentResumeSelection(reader, scrollTarget = null, captureMountedDeparture = false, preferTerminalChapter = false) {
  const pager = reader.pager;
  const flow = pager?.flow;
  const sections = reader._v3Sections || [];
  if (!flow || !pager.clip?.contains(flow) || !sections.length || !reader._v3Session) return null;
  if (reader._v3LayoutInProgress
    && (!captureMountedDeparture || !flow.isConnected || !reader.areaEl?.contains(flow))) return null;
  // Legacy block search skips a paragraph that began on an earlier column and
  // excludes table cells entirely. Its next block can be several pages ahead,
  // so a semantic origin/resume must first capture the text actually on screen.
  const resumeClip = v3ReaderTextViewport(pager, scrollTarget);
  const viewport = resumeClip?.getBoundingClientRect();
  if (!(viewport?.width > 0) || !(viewport.height > 0)) return null;
  // A confirmed image placement already fences the book, current intent and
  // physical viewport. Don't search the entire text layer to prove it again.
  const placed = !scrollTarget && reader._v3ImagePlacement && pager.clip?.contains(flow) && v3OwnedImagePlacement(reader, viewport);
  const hasRenderedImages = !!placed || !!flow.querySelector("section[data-section-index] img");
  const source = reader._v3BookDocument?.source || reader._v3Projection?.book?.source;
  let imagePoint = placed?.payload;
  const visible = placed ? null : hasRenderedImages ? visibleReaderTextPoint(flow, resumeClip, box => {
    imagePoint = visibleEpubImagePoint(pager, sections, box, source?.sha256, null, { singleChapterPlate: true });
    return !!imagePoint;
  }) : visibleReaderTextPoint(flow, resumeClip);
  if (hasRenderedImages && pager.clip?.contains(flow)) {
    const textRect = visible && v3LocatorRangeRect(visible);
    if (!imagePoint && (!visible || textRect)) imagePoint = visibleEpubImagePoint(pager, sections, viewport, source?.sha256, textRect);
    if (imagePoint) return { format: "epub", payload: {
      href: imagePoint.href, ...epubImagePointHints(imagePoint.image), range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: "", prefix: "", suffix: "" },
      sourceId: reader._v3BookId, generation: reader._v3Session.currentGeneration, purpose: "resume",
    } };
  }
  if (visible) {
    const first = v3SelectionFromRange(reader, visible, "resume");
    const finalIndex = sections.length - 1;
    if (preferTerminalChapter && first && first.payload.href !== sections[finalIndex].sourceHref) {
      const href = sections[finalIndex].sourceHref;
      const uniqueChapter = !sections.some((section, index) => index !== finalIndex && section.sourceHref === href);
      const section = uniqueChapter && flow.querySelector(`section[data-section-index="${finalIndex}"]`);
      // The last viewport may span an earlier repetitive caption and the
      // final chapter. Use visible final-chapter text when it supplies its
      // own unique quote, so a later change of viewport can still restore it.
      const range = section && visibleReaderTextPoint(section, resumeClip);
      if (range) {
        const map = buildSectionTextMap(section, href, undefined, EPUB_TEXT_NORMALIZATION);
        const terminal = captureV3Selection(flow, sections, range, {
          sourceId: reader._v3BookId, generation: reader._v3Session.currentGeneration, purpose: "resume",
        }, map);
        if (terminal && locateEpubTextLocator(map, { kind: "epub-text", payload: {
          href, range: terminal.payload.range, quote: terminal.payload.quote,
        } }).status === "exact") return terminal;
      }
    }
    return first;
  }
  // currentBlockIndex may skip an image and return the next chapter's offscreen text.
  if (!hasRenderedImages) {
    // The element fallback belongs only to hosts lacking Range geometry.
    // If that API was available and could not prove a glyph, decline capture.
    const range = flow.ownerDocument.createRange();
    if (typeof range.getClientRects === "function") return null;
    const block = pager.blockEl(pager.currentBlockIndex());
    const text = block?.childNodes.length === 1 && block.firstChild;
    const bounds = block?.getBoundingClientRect();
    if (text?.nodeType === 3 && text.nodeValue.trim() && bounds?.width > 0 && bounds.height > 0
      && bounds.left >= viewport.left && bounds.right <= viewport.right
      && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) {
      range.setStart(text, 0); range.collapse(true);
      return v3SelectionFromRange(reader, range, "resume");
    }
  }
  return null;
}
export function v3NavigationFeedbackKey(status) {
  return ({
    approximate: "Only an approximate location was found; navigation was not changed",
    ambiguous: "Several possible locations were found; navigation was not changed",
    missing: "Navigation target is missing",
    "source-changed": "Book source changed; navigation was not changed",
    "source-missing": "Book source is missing; navigation was not changed",
  })[status] || "Navigation target is unavailable";
}
export async function captureV3SemanticOrigin(reader, captureMountedDeparture = false) {
  const session = reader._v3Session;
  try {
    const selected = v3CurrentResumeSelection(reader, null, captureMountedDeparture);
    if (!session || !selected) return null;
    // Freeze both provenance and the displayed page before any await or jump.
    const spread = Number.isSafeInteger(reader.pager?.spread) && reader.pager.spread >= 0 ? reader.pager.spread : null;
    const layoutVersion = reader._v3ReturnLayoutVersion || 0;
    const snapshot = JSON.parse(JSON.stringify(selected));
    Object.freeze(snapshot.payload.range);
    Object.freeze(snapshot.payload.quote);
    Object.freeze(snapshot.payload);
    Object.freeze(snapshot);
    const captured = await session.captureLocator(snapshot, g2Context("v3-navigation-origin"));
    if (!captured.ok || captured.value.kind !== "epub-text") return null;
    const locator = JSON.parse(JSON.stringify(captured.value));
    Object.freeze(locator.payload.range);
    Object.freeze(locator.payload.quote);
    Object.freeze(locator.payload);
    Object.freeze(locator);
    const captureSource = captured.captureSource ? Object.freeze(structuredClone(captured.captureSource)) : undefined;
    return Object.freeze({ locator, ...(captureSource ? { captureSource } : {}),
      spread, originalPage: spread === null ? null : spread + 1, layoutVersion });
  } catch (error) {
    // Optional origin failure must neither reject the target nor replace existing history.
    console.warn("GlossTrail: navigation origin capture failed", error);
    return null;
  }
}
export function v3SemanticNavigationTarget(reader, href) {
  if (typeof href !== "string") {
    const block = reader.pager?.blockEl(reader.pager.currentBlockIndex());
    const section = block?.closest("section[data-section-index]");
    const index = Number(section?.getAttribute("data-section-index"));
    href = section && Number.isSafeInteger(index) ? reader._v3Sections?.[index]?.sourceHref : undefined;
  }
  const spread = reader.pager?.spread;
  return { spread: Number.isSafeInteger(spread) && spread >= 0 ? spread : null, href };
}
export function stopV3SemanticReturnTimer(reader) {
  const timer = reader._v3ReturnTimer;
  reader._v3ReturnTimer = null;
  if (timer) window.clearTimeout(timer.handle);
}
export function clearV3SemanticReturn(reader) {
  stopV3SemanticReturnTimer(reader);
  reader._v3ReturnHistory = [];
  reader._v3ReturnForward = null;
  reader._v3ReturnPhase = "back";
  reader._v3ReturnDeadline = 0;
  reader._v3ReturnPause = null;
  reader._v3ReturnRequest = null;
  hideFootnoteReturn(reader);
}
export function currentV3SemanticReturn(reader) {
  const history = reader._v3ReturnHistory;
  const entry = history?.[0];
  if (!entry) return null;
  // Past intents remain valid history; only an in-flight operation is latest-intent owned.
  if (reader._v3Closing || entry.bookId !== reader._v3BookId
    || !v3HostIsCurrent(reader, entry.hostToken, entry.session, entry.generation)
    || !reader._v3ReturnRequest && reader._v3ReturnDeadline > 0 && Date.now() >= reader._v3ReturnDeadline) {
    clearV3SemanticReturn(reader);
    return null;
  }
  return reader._v3ReturnPhase === "forward" ? reader._v3ReturnForward : entry;
}
export function pauseV3SemanticReturnBudget(reader, record, source = v3SemanticNavigationTarget(reader)) {
  record.semanticSource = source;
  if (!currentV3SemanticReturn(reader)) return;
  const pause = { history: reader._v3ReturnHistory,
    remaining: reader._v3ReturnDeadline > 0 ? Math.max(0, reader._v3ReturnDeadline - Date.now()) : null };
  record.returnPause = pause;
  reader._v3ReturnPause = pause;
  reader._v3ReturnDeadline = 0;
  stopV3SemanticReturnTimer(reader);
  renderV3SemanticReturn(reader, true);
}
export function resumeV3SemanticReturnBudget(reader, pause, success = false) {
  if (!pause || reader._v3ReturnPause !== pause || reader._v3ReturnHistory !== pause.history) return;
  reader._v3ReturnPause = null;
  if (!success && pause.remaining === 0) { clearV3SemanticReturn(reader); return; }
  reader._v3ReturnDeadline = !success && pause.remaining !== null ? Date.now() + pause.remaining : 0;
  scheduleV3SemanticReturnExpiry(reader);
  renderV3SemanticReturn(reader, true);
}
export function scheduleV3SemanticReturnExpiry(reader, renew = false) {
  stopV3SemanticReturnTimer(reader);
  if (renew && !currentV3SemanticReturn(reader)) return;
  if (renew) {
    // Only an accepted user page movement supplies a new budget. It supersedes a paused old one.
    reader._v3ReturnPause = null;
    reader._v3ReturnDeadline = Date.now() + 10_000;
  }
  if (!currentV3SemanticReturn(reader) || reader._v3ReturnRequest || reader._v3ReturnPause
    || !(reader._v3ReturnDeadline > 0)) return;
  const history = reader._v3ReturnHistory;
  const timer = { history, deadline: reader._v3ReturnDeadline, handle: null };
  reader._v3ReturnTimer = timer;
  timer.handle = window.setTimeout(() => {
    // clearTimeout does not revoke a callback already queued by its old owner.
    if (reader._v3ReturnTimer !== timer || reader._v3ReturnHistory !== history
      || reader._v3ReturnDeadline !== timer.deadline || reader._v3ReturnRequest) return;
    reader._v3ReturnTimer = null;
    if (!currentV3SemanticReturn(reader)) return;
    scheduleV3SemanticReturnExpiry(reader);
  }, Math.max(0, timer.deadline - Date.now()));
}
export function cancelV3SemanticReturnRequest(reader) {
  reader._v3ReturnRequest = null;
  // Supersession resumes the frozen balance; it never grants another ten seconds.
  resumeV3SemanticReturnBudget(reader, reader._v3ReturnPause);
  renderV3SemanticReturn(reader);
}
export function finishV3SemanticReturnRequest(reader, request) {
  if (reader._v3ReturnRequest !== request) return;
  reader._v3ReturnRequest = null;
  resumeV3SemanticReturnBudget(reader, request.returnPause);
  renderV3SemanticReturn(reader);
}
export function v3SemanticReturnLabel(reader, entry) {
  let page = null;
  if (!reader._v3LayoutInProgress && entry.layoutVersion === (reader._v3ReturnLayoutVersion || 0)
    && Number.isSafeInteger(entry.originalPage) && entry.originalPage > 0) page = entry.originalPage;
  else if (!reader._v3LayoutInProgress) {
    try {
      const pager = reader.pager;
      const href = entry.locator.payload.href;
      const indices = (reader._v3Sections || []).flatMap((section, index) => section.sourceHref === href ? [index] : []);
      const flow = pager?.flow;
      if (indices.length === 1 && reader.areaEl?.clientWidth > 0 && reader.areaEl.clientHeight > 0
        && flow && reader.areaEl.contains(flow) && pager.clip?.contains(flow)) {
        const section = flow.querySelector(`section[data-section-index="${indices[0]}"]`);
        if (section) {
          const map = buildSectionTextMap(section, href, undefined, EPUB_TEXT_NORMALIZATION);
          const location = entry.locator.payload.range;
          const range = rangeForEpubTextLocation(map, location.start, location.end);
          const rect = range && (range.getClientRects?.()[0] || range.getBoundingClientRect?.());
          if (rect && (rect.width > 0 || rect.height > 0) && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
            const origin = pager.scrollMode ? pager.clip.getBoundingClientRect().top : flow.getBoundingClientRect().left;
            const stride = pager.scrollMode ? pager.clip.clientHeight : pager.sw;
            const offset = pager.scrollMode ? rect.top - origin + pager.clip.scrollTop : rect.left - origin;
            const spread = Math.floor(Math.max(0, offset) / stride);
            if (Number.isFinite(origin) && stride > 0 && Number.isSafeInteger(spread) && spread < pager.total) page = spread + 1;
          }
        }
      }
    } catch {
      // A page label is optional DOM evidence, never a reason to fail semantic navigation.
    }
  }
  const forward = reader._v3ReturnPhase === "forward";
  if (page !== null) return { text: String(page), description: uiText(forward ? "Forward to page {0}" : "Back to page {0}", page) };
  if (Number.isSafeInteger(entry.originalPage) && entry.originalPage > 0) {
    return { text: uiText("Original {0}", entry.originalPage),
      description: uiText(forward ? "Forward to original page {0}" : "Back to original page {0}", entry.originalPage) };
  }
  return { text: uiText(forward ? "Forward" : "Back"),
    description: uiText(forward ? "Forward to previous location" : "Back to previous location") };
}
export function renderV3SemanticReturn(reader, preserveControl = false) {
  if (currentV3SemanticReturn(reader)) {
    const button = reader._noteBackEl;
    if (preserveControl && button?.isConnected) {
      button.disabled = !!reader._v3ReturnRequest || !!reader._v3ReturnPause;
      button.setAttribute("aria-busy", button.disabled ? "true" : "false");
      reader._readerUi?.refresh();
    } else showFootnoteReturn(reader);
  } else hideFootnoteReturn(reader);
}
export function commitV3SemanticReturn(reader, record, origin, target) {
  // State saving can advance the Session token, but a late capture cannot create a new UI intent.
  if (!record || !target || reader._v3Closing
    || !v3HostIsCurrent(reader, record.hostToken, record.session, record.generation)
    || !v3IntentIsCurrent(reader, record.intent)) return false;
  const source = origin ? { spread: origin.spread, href: origin.locator.payload.href } : record.semanticSource;
  const crossedPage = Number.isSafeInteger(source?.spread) && Number.isSafeInteger(target.spread) && source.spread !== target.spread;
  const crossedChapter = typeof source?.href === "string" && typeof target.href === "string" && source.href !== target.href;
  if (!crossedPage && !crossedChapter) return false;
  const previous = currentV3SemanticReturn(reader);
  if (!previous && !origin?.locator) return false;
  // The existing container now holds only the first origin, never intermediate jump departures.
  if (!previous) reader._v3ReturnHistory = [Object.freeze({ ...origin, session: record.session, generation: record.generation,
    hostToken: record.hostToken, bookId: reader._v3BookId, requestToken: record.intent.intentToken })];
  reader._v3ReturnPhase = "back";
  reader._v3ReturnForward = null;
  reader._v3ReturnPause = null;
  reader._v3ReturnDeadline = 0;
  stopV3SemanticReturnTimer(reader);
  renderV3SemanticReturn(reader);
  return true;
}
export function popV3SemanticReturn(reader, entry, request) {
  if (!request || reader._v3ReturnRequest !== request || currentV3SemanticReturn(reader) !== entry
    || !v3IntentIsCurrent(reader, request.intent)) return false;
  if (reader._v3ReturnPhase === "forward") reader._v3ReturnPhase = "back";
  else {
    if (!request.departure) return false;
    reader._v3ReturnForward = request.departure;
    reader._v3ReturnPhase = "forward";
  }
  reader._v3ReturnRequest = null;
  resumeV3SemanticReturnBudget(reader, request.returnPause, true);
  renderV3SemanticReturn(reader);
  return true;
}
export function canActivateV3SemanticReturn(reader) {
  if (reader._v3Closing || reader._readerUiCloseRequest
    || reader._readerUi && !reader._readerUi.canNavigate()
    || reader.hlPopup?.classList.contains("obe-hl-popup-on")) return false;
  // SDK Modals do not claim the Reader overlay. Only the top SDK Modal may own a return.
  const modals = reader.contentEl?.ownerDocument.querySelectorAll(".modal-container");
  const topModal = modals?.[modals.length - 1];
  return !topModal || topModal.contains(reader.contentEl);
}
export function returnV3ReaderNavigation(reader) {
  const entry = currentV3SemanticReturn(reader);
  if (!entry) return Promise.resolve({ ok: false, reason: "missing" });
  if (reader._v3ReturnRequest) return reader._v3ReturnRequest.promise;
  if (reader._v3ReturnPause || !canActivateV3SemanticReturn(reader)) {
    return Promise.resolve({ ok: false, reason: "blocked" });
  }
  const request = { entry, session: entry.session, generation: entry.generation, hostToken: entry.hostToken,
    intent: makeV3IntentToken(reader), promise: null, departure: null };
  const forward = reader._v3ReturnPhase === "forward";
  pauseV3SemanticReturnBudget(reader, request);
  reader._v3ReturnRequest = request;
  renderV3SemanticReturn(reader);
  request.promise = (async () => {
    // R must describe the actual departure, including normal pages since the last jump.
    if (!forward) {
      const departure = await captureV3SemanticOrigin(reader);
      if (reader._v3ReturnRequest !== request || !v3IntentIsCurrent(reader, request.intent)
        || !v3HostIsCurrent(reader, request.hostToken, request.session, request.generation)) return { ok: false, reason: "stale" };
      if (!departure) return { ok: false, reason: "capture-failed" };
      request.departure = Object.freeze({ ...departure, session: entry.session, generation: entry.generation,
        hostToken: entry.hostToken, bookId: reader._v3BookId });
      if (v3SameSelector(departure.locator, entry.locator)) return { ok: false, reason: "no-op" };
    }
    return navigateV3ReaderLocator(reader, entry.locator, {
      reason: "return", returnSlot: entry, returnRequest: request, navigationBinding: request,
      ...(entry.captureSource ? { captureSource: entry.captureSource } : {}),
    });
  })().then((result) => {
    finishV3SemanticReturnRequest(reader, request);
    return result;
  }, (error) => {
    finishV3SemanticReturnRequest(reader, request);
    throw error;
  });
  return request.promise;
}
export function v3NavigationRecord(reader, reason) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing) return null;
  const generation = session.currentGeneration;
  const navigationToken = session.recordNavigation("explicit");
  const intent = makeV3IntentToken(reader);
  return { session, generation, navigationToken, intent, hostToken: reader._v3Token, reason };
}
export function v3NavigationRecordIsCurrent(reader, record) {
  return !!record && v3HostIsCurrent(reader, record.hostToken, record.session, record.generation)
    && v3IntentIsCurrent(reader, record.intent)
    && record.session.isNavigationCurrent(record.generation, record.navigationToken);
}
export async function saveV3ReadingPosition(reader, record, previous, retry = null) {
  const session = record.session;
  const retryIntent = reader._v3IntentToken;
  // Retry only the newest accepted position's frozen input. An annotation may
  // advance the UI intent without replacing that position; a newer navigation
  // replaces the attempt itself and still fences every asynchronous stage.
  const isCurrent = () => retry
    ? reader._v3PositionAttempt === retry && !reader._v3Closing && reader._v3IntentToken === retryIntent
      && v3HostIsCurrent(reader, record.hostToken, session, record.generation)
    : v3NavigationRecordIsCurrent(reader, record);
  const ownsFeedback = () => reader._v3PositionAttempt?.record === record && !reader._v3Closing
    && v3HostIsCurrent(reader, record.hostToken, session, record.generation)
    && (retry ? reader._v3IntentToken === retryIntent : v3IntentIsCurrent(reader, record.intent));
  let selection, expectedSource, readingMode, progress, fallback;
  try {
    if (!isCurrent()) return false;
    if (retry?.selection) {
      ({ selection, expectedSource, readingMode, progress, fallback } = retry);
    } else {
      // The renderer replays an accepted page turn on the new layout. Capture
      // that viewport once the matching layout is ready, before any SDK read.
      let build = record.reason === "page" && reader._v3LayoutInProgress ? reader._v3BuildChain : null;
      while (build) {
        const layout = await build;
        if (!isCurrent()) return false;
        if (reader._v3BuildChain !== build) { build = reader._v3BuildChain; continue; }
        if (!layout) return false;
        break;
      }
      const pager = reader.pager;
      const spread = pager?.spread, total = pager?.total, scrollMode = !!pager?.scrollMode;
      const validPagerRange = Number.isSafeInteger(spread) && spread >= 0
        && Number.isSafeInteger(total) && total > 1 && spread < total;
      const clip = scrollMode ? pager?.clip : null;
      const scrollTop = clip?.scrollTop, pageHeight = clip?.clientHeight, scrollHeight = clip?.scrollHeight;
      const maxTop = scrollHeight - pageHeight;
      const freeScroll = record.reason === "scroll-stable";
      const validScrollExtent = Number.isSafeInteger(pageHeight) && pageHeight > 0
        && Number.isSafeInteger(scrollHeight) && scrollHeight >= pageHeight
        && Number.isFinite(scrollTop) && scrollTop >= 0 && scrollTop <= maxTop + (freeScroll ? 0.5 : 0);
      const validScrollGeometry = validScrollExtent && (freeScroll || Number.isSafeInteger(spread)
        && spread >= 0 && spread < total && total === Math.ceil(scrollHeight / pageHeight));
      // Only a caller that just accepted jumpTo owns a logical target. A settled free
      // scroll owns its real viewport, not the pager's rounded screen-sized bucket.
      // Clamp jumps exactly as the scroller does, including a partially filled last screen.
      const targetTop = validScrollGeometry
        ? Math.min(record.scrollToSpread ? spread * pageHeight : scrollTop, maxTop) : NaN;
      const scrollTarget = scrollMode && record.scrollToSpread ? Object.freeze({ scrollTop, targetTop }) : null;
      const preferTerminalChapter = freeScroll && scrollMode && validScrollGeometry
        && maxTop > 0 && maxTop - targetTop <= 0.5;
      let selected = record.searchSelection || v3CurrentResumeSelection(reader, scrollTarget, false, preferTerminalChapter);
      fallback = false;
      const sections = reader._v3Sections || [];
      if (!selected && scrollTarget && sections.some(section => v3SectionHasText(section.nodes))
        && !sections.some(section => v3SectionHasImage(section.nodes))) {
        // Preserve the text-only bootstrap when a scroll target has no measurable
        // range. These are old-frame coordinates, never a new progress value.
        selected = v3CurrentResumeSelection(reader);
        fallback = !!selected;
      }
      const source = reader._v3BookDocument?.source || reader._v3Projection?.book?.source;
      if (!selected) {
        if (ownsFeedback()) setV3ReaderStatus(reader, "Could not capture reading position");
        return false;
      }
      if (!source) return false;
      // Freeze the accepted navigation before any wait: SDK close may hide the DOM.
      selection = JSON.parse(JSON.stringify(selected));
      Object.freeze(selection.payload.range);
      Object.freeze(selection.payload.quote);
      Object.freeze(selection.payload);
      Object.freeze(selection);
      expectedSource = Object.freeze({ path: source.path, sha256: source.sha256, byteSize: source.byteSize });
      readingMode = scrollMode ? "scroll" : "paged";
      // Free scroll uses the measured physical extent, including while a resize
      // leaves the logical spread count one frame behind. An empty extent has
      // no progress denominator.
      progress = !fallback && (validPagerRange || freeScroll && scrollMode)
        ? scrollMode ? validScrollGeometry && maxTop > 0 ? (preferTerminalChapter ? 1 : targetTop / maxTop) : undefined
          : spread / (total - 1) : undefined;
      if (reader._v3PositionAttempt?.record === record) {
        Object.assign(reader._v3PositionAttempt, { selection, expectedSource, readingMode, progress, fallback });
      }
    }
  } finally {
    // Empty, stale or throwing snapshots still own a place in the drain chain;
    // skipping one must not let the next navigation overwrite an earlier failed draft.
    await previous;
  }
  if (!isCurrent()) return false;
  // Capture the newer accepted position even when an older unsent draft blocks writing.
  // Explicit conflict resolution must not offer A while the reader is already showing B.
  const captured = retry?.locator
    ? { ok: true, value: retry.locator, captureSource: retry.captureSource }
    : await session.captureLocator(selection, g2Context("v3-state-capture"));
  if (!isCurrent()) return false;
  if (!captured.ok || captured.value.kind !== "epub-text") {
    if (!captured.ok) setV3ReaderStatus(reader, "Could not capture reading position: {0}", captured.error.message || captured.error.code);
    return false;
  }
  // Keep the original capture tuple paired before any state-query await. It is
  // transient navigation evidence, never a State1 field or data-write authority.
  const position = structuredClone({ locator: captured.value,
    ...(captured.captureSource ? { captureSource: captured.captureSource } : {}) });
  Object.freeze(position.locator.payload.range);
  Object.freeze(position.locator.payload.quote);
  Object.freeze(position.locator.payload);
  Object.freeze(position.locator);
  if (position.captureSource) Object.freeze(position.captureSource);
  Object.freeze(position);
  if (reader._v3PositionAttempt?.record === record) Object.assign(reader._v3PositionAttempt, position);
  let previousSettlement = null;
  if (session.supportsBufferedWrites && session.readingStateDraft && !session.hasBufferedReadingState
    && !session.pendingWrites.some(write => write.phase === "failed")) {
    // The service may retire A before its receipt reaches this Session. Settle
    // that receipt before treating A as an unsent draft; B is already frozen.
    // A known failed write stays on the existing refusal path, without waiting
    // for delivery of its error receipt or starting an automatic retry.
    previousSettlement = await session.flushPendingWrites(g2Context("v3-state-settle-previous"));
    if (!isCurrent()) return false;
  }
  const retainedStateDraft = v3DraftMap(reader.plugin).get(`reading-state:${session.currentBookId}`);
  const unresolvedDraft = session.readingStateDraft;
  if (fallback && (retainedStateDraft || unresolvedDraft)) return false;
  if (previousSettlement && !previousSettlement.ok || retainedStateDraft || unresolvedDraft && !session.hasBufferedReadingState) {
    if (!retainedStateDraft && unresolvedDraft) retainV3Draft(reader, { ...unresolvedDraft, kind: "reading-state", error: "navigation-pending" });
    setV3ReaderStatus(reader, "Reading position draft retained; copy or retry before another save");
    return false;
  }
  const copyCheck = v3BeginStateCopyCanonicalCheck(reader);
  const state = await session.queryReadingState(g2Context("v3-state-query"));
  if (!isCurrent()) return false;
  v3ObserveStateCopyCanonicalResult(reader, state, copyCheck);
  if (!state.ok && state.error.code !== "missing") {
    setV3ReaderStatus(reader, "Could not read saved position: {0}", state.error.message || state.error.code);
    return false;
  }
  // A degraded old-frame text bootstrap may fill an empty State1 only.
  if (fallback && state.ok && state.value.resume) return false;
  const payload = {
    ...(state.ok ? { expectedRevision: state.value.revision,
      ...(session.supportsBufferedWrites ? { expectedSnapshot: state.value } : {}) } : { existingRevisionPrecondition: { kind: "create" } }),
    expectedSource,
    reason: record.reason,
    resume: { locator: readingMode === "scroll" && record.reason === "scroll-stable"
      ? bindRepeatedScrollPoint(position.locator, progress, position.captureSource, expectedSource)
      : position.locator, ...(progress === undefined ? {} : { progress }) },
    portableView: { readingMode },
  };
  if (session.supportsBufferedWrites) {
    const mutationCheck = v3BeginStateCopyCanonicalCheck(reader);
    const accepted = session.bufferReadingState({ payload }, g2Context("v3-state-buffer"));
    if (!accepted.ok) {
      if (ownsFeedback()) setV3ReaderStatus(reader, "Could not retain reading position: {0}", accepted.error.message || accepted.error.code);
      return false;
    }
    const draft = session.readingStateDraft;
    const attempt = reader._v3PositionAttempt?.record === record ? reader._v3PositionAttempt : null;
    const retained = v3DraftMap(reader.plugin).get(`reading-state:${reader._v3BookId}`);
    const commits = reader._v3BufferedPositionCommits || (reader._v3BufferedPositionCommits = new Set());
    const completion = accepted.value.completion.then(result => {
      if (result.ok && result.value.kind === "superseded") {
        if (attempt && !attempt.saved) attempt.outcome = "superseded";
        return false;
      }
      if (result.ok && ["committed", "committed-cleanup-pending"].includes(result.value.kind)) {
        const saved = { ...result, value: result.value.state };
        const cleanupPending = acknowledgeV3PositionCommit(reader, session, draft, saved, retained, attempt);
        if (attempt) { attempt.saved = true; attempt.outcome = "committed"; }
        if (ownsFeedback() && cleanupPending) setV3ReaderStatus(reader, "Reading position saved; temporary cleanup is incomplete");
        return true;
      }
      if (!result.ok) v3ObserveStateCopyCanonicalResult(reader, result, mutationCheck);
      const latest = session.readingStateDraft;
      if (latest && reader._v3Session === session && session.isCurrent(latest.generation)) {
        retainV3Draft(reader, { ...latest, kind: "reading-state", error: result.ok ? "invalid-commit" : result.error.code });
      }
      if (ownsFeedback()) setV3ReaderStatus(reader, "Could not save reading position: {0}", result.ok ? "invalid-commit" : result.error.message || result.error.code);
      return false;
    }).catch(error => {
      console.error("GlossTrail: buffered reading-position settlement failed", error);
      return false;
    }).finally(() => commits.delete(completion));
    commits.add(completion);
    if (retry) {
      const flushed = await session.flushPendingWrites(g2Context("v3-state-retry-flush"));
      return flushed.ok && await completion;
    }
    // The capture chain drains admission, not the delayed disk operation. New
    // navigation can now replace an unsent position without waiting for its timer.
    return "buffered";
  }
  const marked = session.markReadingStateDirty({ payload }, g2Context("v3-state-dirty"));
  if (!marked.ok) {
    setV3ReaderStatus(reader, "Could not retain reading position: {0}", marked.error.message || marked.error.code);
    return false;
  }
  let draftBeforeFlush = session.readingStateDraft;
  let retainedBeforeFlush = v3DraftMap(reader.plugin).get(`reading-state:${reader._v3BookId}`);
  let positionBeforeFlush = reader._v3PositionAttempt;
  let mutationCheck = v3BeginStateCopyCanonicalCheck(reader);
  let flushed = await session.flushReadingState(g2Context("v3-state-flush"));
  if (!flushed.ok) v3ObserveStateCopyCanonicalResult(reader, flushed, mutationCheck);
  let cleanupPending = acknowledgeV3PositionCommit(reader, session, draftBeforeFlush, flushed, retainedBeforeFlush, positionBeforeFlush);
  let followupFlushes = 0;
  while (flushed.ok && session.readingStateDraft && followupFlushes < V3_MAX_STATE_FOLLOWUP_FLUSHES) {
    followupFlushes += 1;
    draftBeforeFlush = session.readingStateDraft;
    retainedBeforeFlush = v3DraftMap(reader.plugin).get(`reading-state:${reader._v3BookId}`);
    positionBeforeFlush = reader._v3PositionAttempt;
    mutationCheck = v3BeginStateCopyCanonicalCheck(reader);
    flushed = await session.flushReadingState(g2Context("v3-state-followup-flush"));
    if (!flushed.ok) v3ObserveStateCopyCanonicalResult(reader, flushed, mutationCheck);
    cleanupPending = acknowledgeV3PositionCommit(reader, session, draftBeforeFlush, flushed, retainedBeforeFlush, positionBeforeFlush) || cleanupPending;
  }
  if (!flushed.ok || session.readingStateDraft) {
    const draft = session.readingStateDraft;
    // A newer navigation owns feedback, not the right to erase A's unsaved obligation.
    if (draft && draft.bookId === reader._v3BookId && draft.generation === record.generation
      && v3HostIsCurrent(reader, record.hostToken, session, record.generation)
      && !v3DraftMap(reader.plugin).has(`reading-state:${draft.bookId}`)) {
      retainV3Draft(reader, { ...draft, kind: "reading-state", error: flushed.ok ? "navigation-pending" : flushed.error.code });
    }
    if (ownsFeedback()) {
      setV3ReaderStatus(reader, flushed.ok ? "Reading position draft retained; copy or retry before another save"
        : "Could not save reading position: {0}", ...(flushed.ok ? [] : [flushed.error.message || flushed.error.code]));
    }
    return false;
  }
  if (ownsFeedback() && cleanupPending) setV3ReaderStatus(reader, "Reading position saved; temporary cleanup is incomplete");
  return true;
}
export function scheduleV3ReadingPositionSave(reader, reason, navigationToken, scrollToSpread = false, searchSelection = null) {
  // A known canonical-state protection does not accept a new save obligation.
  // Keep any earlier attempt, drain and real draft available for explicit resolution.
  if (v3CurrentStateCopyProtection(reader)) return Promise.resolve(false);
  if (!reader._v3Session || !Number.isSafeInteger(navigationToken)) return Promise.resolve(false);
  const record = {
    session: reader._v3Session, generation: reader._v3Session.currentGeneration,
    navigationToken, intent: { hostToken: reader._v3Token, intentToken: reader._v3IntentToken },
    hostToken: reader._v3Token, reason, scrollToSpread, searchSelection,
  };
  const previous = reader._v3PendingPositionSaves || Promise.resolve();
  // The drain promise intentionally has no result; keep the latest accepted save's
  // frozen input and receipt so an empty close-time flush cannot conceal capture failure.
  const attempt = { record, saved: false, outcome: "pending" };
  reader._v3PositionAttempt = attempt;
  const operation = saveV3ReadingPosition(reader, record, previous);
  const settled = operation.then((saved) => {
    if (attempt.outcome !== "discarded" && attempt.outcome !== "superseded") {
      if (saved === true) { attempt.saved = true; attempt.outcome = "committed"; }
    }
    // Inspection is independent of the save receipt and cannot turn a commit into failure.
    if (v3NavigationRecordIsCurrent(reader, record)) void refreshV3ReadingStateCopies(reader);
    return saved;
  }).catch((error) => {
    console.error("GlossTrail: reading-position save failed", error);
    if (reader._v3PositionAttempt === attempt && v3HostIsCurrent(reader, record.hostToken, record.session, record.generation)) {
      setV3ReaderStatus(reader, "Could not save reading position: {0}", error?.message || "failed");
    }
    return false;
  });
  reader._v3PendingPositionSaves = settled.then(() => undefined);
  return settled;
}
export function navigateV3OriginalHighlight(reader, locator) {
  const opening = reader._v3OriginalHighlightsOpening;
  const panel = reader.hlPan;
  const contents = reader._v3ContentsUi?.element;
  const overlay = reader.overlayEl;
  const session = reader._v3Session;
  const hostToken = reader._v3Token;
  const generation = session?.currentGeneration;
  const bookId = reader._v3BookId;
  const owner = v3NoteRequestOwner(reader);
  const closePanel = typeof reader.closePanel === "function" ? reader.closePanel : reader._closePanel;
  if (!opening || reader.panelOpen !== "highlights" || !panel || !overlay || !session
    || owner !== reader || typeof closePanel !== "function") {
    return navigateV3ReaderLocator(reader, locator, { reason: "highlight" });
  }
  return navigateV3ReaderLocator(reader, locator, { reason: "highlight", onNavigationSuccess: () => {
    if (reader._v3Closing || reader.plugin?._dataDisposed === true || reader._v3BookId !== bookId
      || !v3HostIsCurrent(reader, hostToken, session, generation) || v3NoteRequestOwner(reader) !== reader
      || owner !== reader || reader.panelOpen !== "highlights"
      || reader._v3OriginalHighlightsOpening !== opening || reader.hlPan !== panel || reader.overlayEl !== overlay
      || !overlay.classList.contains("obe-overlay-on")) return;
    if (contents ? reader._v3ContentsUi?.element !== contents || reader._readerUiOverlay?.root !== contents
      || contents.hidden || panel.hidden || !contents.contains(panel) || reader._v3ContentsDetail
      : !panel.classList.contains("obe-panel-open")) return;
    closePanel.call(reader);
  } });
}
export async function navigateV3ReaderLocator(reader, locator, options = {}) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || !locator) return { ok: false, reason: "session-unavailable" };
  // Backlink layout adds an async paint handoff; keep original list navigation completion semantics unchanged.
  // The URI owner classifies failure Notices; standalone navigation keeps its local feedback.
  const requiresBacklinkOwner = options.reason === "backlink";
  const owner = requiresBacklinkOwner ? v3NoteRequestOwner(reader) : reader;
  if (requiresBacklinkOwner && (owner !== reader || reader.plugin?._dataDisposed === true)) return { ok: false, reason: "stale" };
  const binding = options.navigationBinding;
  if (binding && (binding.session !== session || binding.hostToken !== reader._v3Token
    || binding.generation !== session.currentGeneration || !v3IntentIsCurrent(reader, binding.intent))) return { ok: false, reason: "stale" };
  const returnSlot = options.returnSlot;
  if (returnSlot && (currentV3SemanticReturn(reader) !== returnSlot || !canActivateV3SemanticReturn(reader))) {
    return { ok: false, reason: "stale" };
  }
  const intent = binding?.intent || makeV3IntentToken(reader);
  const hostToken = reader._v3Token;
  const generation = session.currentGeneration;
  const rememberReturn = options.reason === "highlight" || options.reason === "backlink" || options.reason === "bookmark";
  const semanticRecord = { hostToken, session, generation, intent };
  if (rememberReturn) {
    if (binding?.returnPause && reader._v3ReturnPause === binding.returnPause) {
      semanticRecord.returnPause = binding.returnPause;
      semanticRecord.semanticSource = binding.semanticSource;
    } else pauseV3SemanticReturnBudget(reader, semanticRecord);
  }
  try {
  const originCapture = rememberReturn ? binding?.originCapture || captureV3SemanticOrigin(reader) : Promise.resolve(null);
  const backlinkRequest = options.reason === "backlink" ? reader.plugin._v3BacklinkRequest : undefined;
  const origin = options.reason === "backlink" ? "highlight-backlink" : "explicit";
  const isCurrent = () => !reader._v3Closing
    && (!requiresBacklinkOwner || reader.plugin?._dataDisposed !== true
      && owner === reader && v3NoteRequestOwner(reader) === owner)
    && v3HostIsCurrent(reader, hostToken, session, generation) && v3IntentIsCurrent(reader, intent)
    && (backlinkRequest === undefined || reader.plugin._v3BacklinkRequest === backlinkRequest)
    && (!returnSlot || canActivateV3SemanticReturn(reader) && currentV3SemanticReturn(reader) === returnSlot
      && reader._v3ReturnRequest === options.returnRequest);
  // resolveLocator records a Session navigation synchronously. Start it before waiting for capture,
  // otherwise a late origin could steal priority from an unrelated newer navigation.
  const [semanticOrigin, resolved] = await Promise.all([originCapture,
    session.resolveLocator(locator, g2Context("v3-locator-navigation"), { origin,
      ...(options.captureSource ? { captureSource: options.captureSource } : {}) })]);
  if (!isCurrent()) return { ok: false, reason: "stale" };
  if (!resolved.ok) {
    if (!requiresBacklinkOwner) {
      const feedback = v3NavigationFeedbackKey(resolved.error.code);
      if (options.reason === "return" || feedback !== "Navigation target is unavailable") setV3ReaderStatus(reader, feedback);
      else setV3ReaderStatus(reader, "Could not locate highlight: {0}", resolved.error.message || resolved.error.code);
    }
    return { ok: false, reason: resolved.error.code, error: resolved.error };
  }
  if (options.reason === "backlink" && reader.leaf && resolved.value.status === "exact") {
    const wasHidden = !reader.areaEl.clientWidth || !reader.areaEl.clientHeight || !reader.pager?.clip?.clientWidth;
    // A cold inactive leaf can have a fallback-width, one-page layout. Resolve semantically first,
    // then reveal the current target before applying its Range on measurable geometry.
    const loadingForReveal = reader._v3Loading;
    await reader.plugin.app.workspace.revealLeaf?.(reader.leaf);
    if (!isCurrent()) return { ok: false, reason: "stale" };
    if (reader.plugin.app.workspace.activeLeaf !== reader.leaf
      && typeof reader.plugin.app.workspace.setActiveLeaf === "function") {
      reader.plugin.app.workspace.setActiveLeaf(reader.leaf, { focus: true });
    }
    if (loadingForReveal && loadingForReveal.revealRoot === reader.containerEl
      && loadingForReveal.requestId === backlinkRequest && v3ReaderLoadingIsCurrent(loadingForReveal)) {
      // Until reveal settled, both roots had one shared loading state/deadline and live Close controls.
      // Consolidate only this captured owner; a departed reveal must never move the replacement's UI.
      loadingForReveal.ui.attach(loadingForReveal.revealRoot);
      loadingForReveal.surfaceRoot = loadingForReveal.revealRoot;
      loadingForReveal.revealRoot = null;
    }
    if (wasHidden || reader.pager.builtWidth !== reader.areaEl.clientWidth) {
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      if (!isCurrent()) return { ok: false, reason: "stale" };
      if (!reader.areaEl.clientWidth || !reader.areaEl.clientHeight) {
        console.warn("GlossTrail: V3 backlink layout unavailable", { phase: "backlink-layout", code: "layout-unavailable",
          operation: "backlink", bookId: reader._v3BookId, generation });
        return { ok: false, reason: "layout-unavailable" };
      }
      const layout = await buildV3ReaderPages(reader, hostToken, reader._v3Sections);
      if (!isCurrent()) return { ok: false, reason: "stale" };
      if (!layout) return { ok: false, reason: "layout-unavailable" };
      reader._laidOutWidth = reader.pager.builtWidth;
      // Rebuilding replaces the painted flow. Navigation Range application does
      // not paint annotations, so complete the owned projection on the new DOM.
      try { await renderV3HighlightMarks(reader, hostToken, session, generation); }
      catch (error) {
        // A departed navigation must not reach the outer URI failure Notice,
        // even when its old paint dependency rejects instead of returning stale.
        if (!isCurrent()) return { ok: false, reason: "stale" };
        throw error;
      }
      if (!isCurrent()) return { ok: false, reason: "stale" };
    }
  }
  if (returnSlot) {
    // Paginator.build detaches the old clip before two measurement frames replace pager.flow.
    // A return must wait for the latest queued build, not consume its slot against that old DOM.
    let build = reader._v3BuildChain;
    while (build) {
      let layout;
      try { layout = await build; }
      catch {
        if (!isCurrent()) return { ok: false, reason: "stale" };
        if (reader._v3BuildChain !== build) { build = reader._v3BuildChain; continue; }
        setV3ReaderStatus(reader, "Navigation target is unavailable");
        return { ok: false, reason: "layout-unavailable" };
      }
      if (!isCurrent()) return { ok: false, reason: "stale" };
      if (reader._v3BuildChain !== build) { build = reader._v3BuildChain; continue; }
      if (!layout) {
        setV3ReaderStatus(reader, "Navigation target is unavailable");
        return { ok: false, reason: "layout-unavailable" };
      }
      break;
    }
    if (!isCurrent()) return { ok: false, reason: "stale" };
    const pager = reader.pager;
    if (reader._v3LayoutInProgress || !pager?.flow || !reader.areaEl?.contains(pager.flow)
      || !pager.clip?.contains(pager.flow)) {
      setV3ReaderStatus(reader, "Navigation target is unavailable");
      return { ok: false, reason: "layout-unavailable" };
    }
  }
  if (resolved.value.payload?.image) {
    const waiting = waitForEpubImagePosition(reader.pager?.flow, reader._v3Sections, resolved.value.payload);
    if (waiting) {
      await waiting;
      if (!isCurrent()) return { ok: false, reason: "stale" };
    }
  }
  const returnSource = returnSlot ? v3SemanticNavigationTarget(reader) : null;
  const returnScrollTop = returnSlot && reader.pager.scrollMode ? reader.pager.clip.scrollTop : null;
  if (!applyV3LocatorResolution(reader, resolved.value)) {
    if (!requiresBacklinkOwner) {
      if (resolved.value.status === "exact" && options.reason !== "return") setV3ReaderStatus(reader, "Highlight location is unavailable: {0}", resolved.value.status);
      else setV3ReaderStatus(reader, v3NavigationFeedbackKey(resolved.value.status));
    }
    return { ok: false, reason: resolved.value.status, resolution: resolved.value };
  }
  if (!isCurrent()) return { ok: false, reason: "stale" };
  reader._v3LayoutNavigation = { hostToken, session, generation, intentToken: intent.intentToken,
    kind: "locator", resolution: resolved.value };
  // Exact locators land synchronously. A legacy chapter marker is only a
  // display fallback, even when the Return navigation itself was accepted.
  if (returnSource && returnSource.href === resolved.value.payload?.href
    && (reader.pager.scrollMode && resolved.value.status === "exact" ? returnScrollTop === reader.pager.clip.scrollTop
      : returnSource.spread === reader.pager.spread)) return { ok: false, reason: "no-op" };
  if (rememberReturn) commitV3SemanticReturn(reader, semanticRecord, semanticOrigin,
    v3SemanticNavigationTarget(reader, resolved.value.payload?.href));
  if (options.reason === "return" && returnSlot && !popV3SemanticReturn(reader, returnSlot, options.returnRequest)) {
    return { ok: false, reason: "stale" };
  }
  if (options.reason && resolved.value.status === "exact") {
    const navigationToken = session.recordNavigation(origin);
    // Exact scroll locators have already landed at a pixel offset. A legacy
    // chapter fallback may display, but cannot schedule a new saved position.
    scheduleV3ReadingPositionSave(reader, options.reason, navigationToken, !reader.pager.scrollMode);
  }
  if (typeof options.onNavigationSuccess === "function") {
    try { options.onNavigationSuccess(); }
    catch (error) { console.error("GlossTrail: original highlight panel cleanup failed", error); }
  }
  // Return may have consumed its slot; only the base host/intent ownership is
  // relevant now. A success callback can also have started a newer navigation.
  showV3NavigationChrome(reader, { hostToken, session, generation, intent });
  return { ok: true, resolution: resolved.value, session, generation, hostToken };
  } finally { resumeV3SemanticReturnBudget(reader, semanticRecord.returnPause); }
}
export async function jumpV3ReaderHighlight(reader, entry) {
  if (entry.state !== "consistent" || !entry.locator) return false;
  const result = await navigateV3ReaderLocator(reader, entry.locator, { reason: "highlight" });
  return result.ok;
}
export function applyV3LocatorResolution(reader, resolution, scrollProgress, terminalResume) {
  if (resolution?.status === "ambiguous" && resolution.reason === "multiple-quote-context-matches"
    && scrollProgress === 1 && terminalResume?.kind === "epub-text") {
    const { kind, ...stored } = terminalResume;
    const pager = reader.pager, clip = pager?.clip;
    const height = clip?.clientHeight, maxTop = clip?.scrollHeight - height;
    const oldTop = clip?.scrollTop, sections = reader._v3Sections || [];
    if (!pager?.scrollMode || !pager.flow || !clip?.contains(pager.flow) || reader._v3Closing
      || !Number.isSafeInteger(pager.total) || pager.total < 2 || !Number.isFinite(maxTop) || !(height > 0) || maxTop <= 0
      || !Number.isFinite(oldTop) || oldTop < 0 || oldTop > maxTop
      || stored.range?.unit !== "utf16" || !Number.isSafeInteger(stored.range.start)
      || stored.range.start !== stored.range.end || !stored.quote || stored.cfi
      || !reader._v3BookId || reader._v3Session?.currentBookId !== reader._v3BookId) return false;
    const chapterIndices = sections.flatMap((section, index) => section.sourceHref === stored.href ? [index] : []);
    if (chapterIndices.length !== 1 || !resolution.candidates.some(candidate => candidate.href === stored.href
      && candidate.sectionIndex === chapterIndices[0] && candidate.start === stored.range.start && candidate.end === stored.range.end)) return false;
    // A repeated caption can leave a valid tail position without a unique quote.
    // The saved terminal fraction may corroborate the original capture only if
    // this layout's own last viewport captures exactly the same text position.
    const visible = v3CurrentResumeSelection(reader, { scrollTop: oldTop, targetTop: maxTop });
    if (!visible || visible.payload.cfi || visible.payload.sourceId !== reader._v3BookId
      || visible.payload.generation !== reader._v3Session.currentGeneration
      || !v3SameSelector({ kind, payload: stored }, { kind, payload: visible.payload })) return false;
    let placed = false;
    suppressV3ProgrammaticScroll(reader, () => {
      clip.scrollTo({ top: maxTop, behavior: "instant" });
      if (!(Math.abs(clip.scrollTop - maxTop) <= 1)) { clip.scrollTo({ top: oldTop, behavior: "instant" }); return; }
      pager.spread = pager.total - 1;
      updateV3ReaderPageUI(reader, pager.spread, pager.total);
      placed = true;
    });
    return placed;
  }
  const confirmed = resolution?.status === "approximate" && resolution.reason === "confirmed-scroll-resume";
  if (!confirmed && (!resolution || resolution.status !== "exact" && !(resolution.status === "approximate"
    && resolution.reason === "image-only-chapter-resume" && resolution.payload?.scope === "chapter"))) return false;
  const sectionIndex = resolution.payload?.sectionIndex;
  if (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0 || sectionIndex >= (reader._v3Sections || []).length) return false;
  if (resolution.status === "approximate" && !confirmed) {
    if (resolution.payload.href !== reader._v3Sections[sectionIndex].sourceHref) return false;
    let accepted = false;
    suppressV3ProgrammaticScroll(reader, () => {
      accepted = jumpV3ReaderSection(reader, sectionIndex, null, { reason: null, scrollToBoundary: true });
    });
    return accepted;
  }
  if (confirmed && (resolution.payload.image || !reader.pager?.scrollMode || reader._v3Closing
    || resolution.payload.bookId !== reader._v3BookId || resolution.payload.generation !== reader._v3Session?.currentGeneration
    || reader._v3Sections.filter(item => item.sourceHref === resolution.payload.href).length !== 1)) return false;
  const image = resolution.payload.image;
  if (image) {
    const pager = reader.pager, clip = pager?.clip;
    if (!pager?.flow || !clip?.contains(pager.flow) || !Number.isSafeInteger(pager.total) || pager.total < 1) return false;
    const getImageRect = () => resolvedEpubImageRect(pager.flow, reader._v3Sections, resolution.payload);
    const rect = getImageRect(), viewport = clip.getBoundingClientRect();
    if (!rect || !(viewport.width > 0) || !(viewport.height > 0)) return false;
    const owner = { hostToken: reader._v3Token, intentToken: reader._v3IntentToken, session: reader._v3Session,
      generation: reader._v3Session?.currentGeneration, flow: pager.flow, clip };
    let placed = false;
    suppressV3ProgrammaticScroll(reader, () => {
      if (pager.scrollMode) {
        const oldTop = clip.scrollTop, height = clip.clientHeight, maxTop = clip.scrollHeight - height;
        if (!(height > 0) || !Number.isFinite(maxTop) || maxTop < 0) return;
        const pointY = rect.top + rect.height * image.offset;
        let top = Math.max(0, Math.min(pointY - viewport.top + oldTop, maxTop));
        if (Number.isFinite(scrollProgress) && scrollProgress >= 0 && scrollProgress <= 1 && maxTop > 0) {
          const candidate = scrollProgress * maxTop;
          const selection = v3CurrentResumeSelection(reader, { scrollTop: oldTop, targetTop: candidate });
          const candidateImage = selection && epubImagePointFromLocator(selection.payload);
          // Keep original viewport spacing only if the fraction still witnesses the same semantic line.
          if (candidateImage?.cfiPath === image.cfiPath && candidateImage.sourceSha256 === image.sourceSha256
            && Math.abs(candidateImage.offset - image.offset) * rect.height <= 1) top = candidate;
        }
        clip.scrollTo({ top, behavior: "instant" });
        placed = epubImagePointVisible(getImageRect(), clip.getBoundingClientRect(), image.offset);
        if (!placed) { clip.scrollTo({ top: oldTop, behavior: "instant" }); return; }
        pager.spread = Math.min(pager.total - 1, Math.floor(clip.scrollTop / height));
        updateV3ReaderPageUI(reader, pager.spread, pager.total);
      } else {
        const width = pager._pitch > 0 ? pager._pitch * (pager.cols || 1) : pager.sw;
        const left = rect.left - pager.flow.getBoundingClientRect().left;
        if (!(width > 0) || !Number.isFinite(left)) return;
        const spread = Math.floor(Math.max(0, left) / width);
        if (spread >= pager.total) return;
        const previous = pager.spread;
        const [current, total] = pager.jumpTo(spread);
        placed = epubImagePointVisible(getImageRect(), v3ReaderTextViewport(pager).getBoundingClientRect(), image.offset);
        if (!placed) { if (current !== previous) pager.jumpTo(previous); return; }
        updateV3ReaderPageUI(reader, current, total);
      }
    });
    if (placed && !reader._v3Closing && owner.hostToken === reader._v3Token && owner.intentToken === reader._v3IntentToken
      && owner.session === reader._v3Session && owner.generation === reader._v3Session?.currentGeneration && owner.flow === pager.flow) {
      // In a spread with A and B visible, opening/Return to B must not be
      // normalized back to the visual first image before the user moves.
      reader._v3ImagePlacement = { ...owner, spread: pager.spread, scrollTop: clip.scrollTop, resolution };
    }
    return placed;
  }
  const href = resolution.payload.href;
  const section = reader.pager?.flow?.querySelector(`section[data-section-index="${sectionIndex}"]`);
  if (!section || href !== reader._v3Sections[sectionIndex].sourceHref
    || !Number.isSafeInteger(resolution.payload.start) || !Number.isSafeInteger(resolution.payload.end)) return false;
  const map = buildSectionTextMap(section, href, undefined, EPUB_TEXT_NORMALIZATION);
  if (confirmed) {
    // A relayout can replace the section DOM while the dialog is open.
    const saved = resolution.payload.locator;
    if (saved?.payload?.href !== href || saved.payload.range.start !== resolution.payload.start
      || saved.payload.range.end !== resolution.payload.end
      || locateEpubTextLocator(map, saved).candidates?.some(candidate =>
        candidate.start === resolution.payload.start && candidate.end === resolution.payload.end) !== true) return false;
  }
  const range = rangeForEpubTextLocation(map, resolution.payload.start, resolution.payload.end);
  const rect = v3LocatorRangeRect(range);
  if (!rect) return false;
  const pager = reader.pager;
  suppressV3ProgrammaticScroll(reader, () => {
    let spread;
    if (pager.scrollMode) {
      const clip = pager.clip, height = Math.max(1, clip.clientHeight);
      const maxTop = Math.max(0, clip.scrollHeight - clip.clientHeight);
      let top = Math.max(0, Math.min(rect.top - clip.getBoundingClientRect().top + clip.scrollTop, maxTop));
      if (Number.isFinite(scrollProgress) && scrollProgress >= 0 && scrollProgress <= 1 && maxTop > 0) {
        const candidate = scrollProgress * maxTop;
        const selection = v3CurrentResumeSelection(reader, { scrollTop: clip.scrollTop, targetTop: candidate });
        // The old optional fraction can retain image/caption viewport spacing only
        // while it still describes this exact semantic point. Reflow/other devices
        // may change the fraction's geometry; then the verified locator wins.
        if (selection?.payload.href === href && selection.payload.range.start === resolution.payload.start
          && selection.payload.range.end === resolution.payload.end
          && !(selection.payload.cfi && epubImagePointFromLocator(selection.payload))) top = candidate;
      }
      // A scroll locator is a text boundary, not a whole-screen bucket. "auto"
      // inherits the clip's CSS smooth behavior and can race opening/re-layout.
      clip.scrollTo({ top, behavior: "instant" });
      const atSavedEnd = scrollProgress === 1 && maxTop > 0 && Math.abs(clip.scrollTop - maxTop) <= 1;
      pager.spread = atSavedEnd ? pager.total - 1 : Math.min(pager.total - 1, Math.floor(top / height));
      updateV3ReaderPageUI(reader, pager.spread, pager.total);
      return;
    } else {
      const flowLeft = pager.flow.getBoundingClientRect().left;
      const columnWidth = Math.max(1, pager.sw / (pager.cols || 1));
      const column = Math.floor(Math.max(0, rect.left - flowLeft) / columnWidth);
      spread = Math.floor(column / (pager.cols || 1));
    }
    const [current, total] = pager.jumpTo(spread);
    updateV3ReaderPageUI(reader, current, total);
  });
  return true;
}
export function confirmLegacyScrollPoint(reader, loading) {
  if (loading.disposed || reader._v3Loading !== loading) return Promise.resolve(false);
  return new Promise(resolve => {
    const settle = accepted => {
      if (loading.scrollResumePrompt === modal) loading.scrollResumePrompt = null;
      resolve(accepted);
    };
    const modal = new ConfirmModal(reader.app || reader.plugin.app, {
      titleKey: "Resume near the saved position?",
      bodyKey: "This passage repeats in “{0}”. The saved position may be approximate. Opening it will not change your saved progress.",
      bodyArgs: [reader._v3BookTitle], okKey: "Resume here", cancelKey: "Cancel",
      readerTheme: resolveReaderTheme(reader.plugin.settings),
      onYes: () => settle(true), onNo: () => settle(false),
    });
    loading.scrollResumePrompt = modal;
    modal.open();
  });
}

export function confirmV3Action(reader, titleKey, bodyKey, okKey) {
  return new Promise((resolve) => {
    new ConfirmModal(reader.app || reader.plugin.app, {
      titleKey, bodyKey, okKey, cancelKey: "Cancel", readerTheme: resolveReaderTheme(reader.plugin.settings),
      onYes: () => resolve(true), onNo: () => resolve(false),
    }).open();
  });
}
export async function readCurrentV3Entry(session, entry, operationId) {
  const result = await session.queryBook(g2Context(operationId));
  if (!result.ok) return result;
  const current = result.value.entries.find((item) => item.annotationId === entry.annotationId);
  if (!current || current.state !== "consistent") return { ok: false, error: { code: "conflict", message: "highlight changed" }, operationId };
  return { ok: true, value: { projection: result.value, entry: current }, operationId };
}
export function v3MutationState(reader, session) {
  if (!(reader._v3MutationStates instanceof Map)) reader._v3MutationStates = new Map();
  let state = reader._v3MutationStates.get(session);
  if (!state) {
    state = { depth: 0, refreshQueued: false };
    reader._v3MutationStates.set(session, state);
  }
  return state;
}
export function queueV3ProjectionRefresh(state, notification = null) {
  state.refreshQueued = true;
  const proof = notification?.payload?.kind === "refreshed" && isProjectionCoverageV1(notification.payload.coverage)
    ? notification.payload.coverage : null;
  if (state.queuedCoverage === undefined) state.queuedCoverage = proof ? structuredClone(proof) : null;
  else if (!proof || !sameProjectionCoverage(state.queuedCoverage, proof)) state.queuedCoverage = null;
}
export async function refreshV3MutationProjection(reader, hostToken, session, continuationIsCurrent = null, coveredMutationState = null) {
  const current = () => v3HostIsCurrent(reader, hostToken, session, session.currentGeneration)
    && (!continuationIsCurrent || continuationIsCurrent());
  if (!current()) return false;
  const refreshed = await refreshV3BookProjection(reader, hostToken, session, continuationIsCurrent, coveredMutationState);
  if (refreshed || !current() || reader._v3QueryError?.code !== "missing") return refreshed;
  // BookNotes notifications can arrive while their paired BookDocument write is activating; retry only that transient read window.
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  if (!current()) return false;
  return refreshV3BookProjection(reader, hostToken, session, continuationIsCurrent, coveredMutationState);
}
export function captureV3RemovedNoteRecovery(reader, session, entry) {
  const plugin = reader.plugin, bookId = reader._v3BookId, annotationId = entry.annotationId;
  const key = `note:${bookId}:${annotationId}`, drafts = plugin?._v3RetainedDrafts, retries = reader._v3HighlightRetries;
  const scopes = reader._v3NoteEditorScopes, scope = scopes?.get(key);
  const hash = entry.entryHash, locator = structuredClone(entry.locator), text = entry.noteMarkdown;
  const draftMatches = (draft) => draft?.kind === "note" && draft.bookId === bookId && draft.annotationId === annotationId
    && draft.committed === true && draft.expectedEntryHash === hash && draft.text === text;
  const retryMatches = (retry) => retry?.bookId === bookId && retry.annotationId === annotationId && retry.addNote === true
    && retry.committedEntryHash === hash && v3SameSelector(retry.locator, locator);
  const draft = drafts?.get(key), retry = retries?.get(annotationId);
  const hostToken = reader._v3Token, generation = session.currentGeneration, workspaceId = plugin?._v3WorkspaceId;
  const hostIsCurrent = () => reader.plugin === plugin && plugin?._dataDisposed !== true
    && plugin?._v3WorkspaceId === workspaceId && !reader._v3Closing && v3NoteRequestOwner(reader) === reader
    && v3HostIsCurrent(reader, hostToken, session, generation);
  const ownerIsCurrent = () => hostIsCurrent() && reader._v3NoteEditorScopes === scopes
    && (scopes?.get(key) === scope || !scopes?.has(key) && scope?.terminal === true);
  // Session.apply synchronously enqueues into G3's per-book FIFO before its first
  // await. These already-dispatched saves therefore precede this removal. Note
  // receipts share BookDocument revision; it is not a Markdown mutation clock.
  const pending = [...(reader._v3PendingNoteSaves || [])].filter((save) => save.application && save.session === session
    && save.plugin === plugin && save.hostToken === hostToken && save.generation === generation && save.workspaceId === workspaceId
    && save.bookId === bookId && save.annotationId === annotationId && v3SameSelector(save.locator, locator));
  const retire = (oldDraft, oldRetry) => {
    if (!ownerIsCurrent()) return;
    if (draftMatches(oldDraft) && plugin._v3RetainedDrafts === drafts && drafts.get(key) === oldDraft) drafts.delete(key);
    if (retryMatches(oldRetry) && reader._v3HighlightRetries === retries && retries.get(annotationId) === oldRetry) retries.delete(annotationId);
  };
  return (result) => {
    if (!result?.ok || result.value?.kind !== "note-removed" || result.value.bookId !== bookId
      || result.value.annotationId !== annotationId || !hostIsCurrent()) return;
    // Consume before awaiting presentation; never hide/rebuild a newer editor.
    retire(draft, retry);
    for (const save of pending) {
      save.removalCheck = save.application.then((receipt) => {
        if (!receipt?.ok || receipt.value?.kind !== "note-updated" || receipt.value.bookId !== bookId
          || receipt.value.annotationId !== annotationId || receipt.value.entryHash !== hash) return;
        // Removal was accepted above for this dispatch. Later host closure cannot
        // revoke that consumption fact; deleting map records still needs ownership.
        save.consumed = true;
        // A callback can settle between dispatch and receipt of the removal.
        // Retire only the exact records it published, not the current key owner.
        retire(save.draftRecord, save.retryRecord);
      }, () => undefined);
    }
  };
}
export function v3BufferedHighlightViews(plugin) {
  return plugin._v3BufferedHighlightViews || (plugin._v3BufferedHighlightViews = new Map());
}
export function acknowledgeV3HighlightPresentation(reader) {
  const proof = reader._v3HighlightPaintProof;
  // A deferred paint can finish without another query. Its exact previously-read
  // coverage may acknowledge known notifications, never unknown/mixed events.
  if (proof?.complete && proof.projection === reader._v3Projection
    && !reader._v3NeedsHighlightPaint && !reader._v3PendingMarkClear && !reader._v3QueryError
    && v3HighlightPaintScopeIsCurrent(reader, proof)
    && sameProjectionCoverage(proof.projection.coverage, reader._v3HighlightNotificationCoverage)) {
    reader._v3ProjectionNotificationVersion = reader._v3HighlightNotificationVersion || 0;
    reader._v3HighlightPaintProof = { ...proof, notificationVersion: reader._v3ProjectionNotificationVersion };
  }
  const presentation = v3CurrentHighlightPresentation(reader);
  if (!presentation) return;
  const views = v3BufferedHighlightViews(reader.plugin);
  let handedOff = false;
  for (const record of views.values()) {
    if (record.phase !== "saved" || record.intent.bookId !== reader._v3BookId
      || presentation.projection.book.revision < record.result.revision) continue;
    if (!record.presented?.has(reader)) {
      handedOff = true;
      // Each window owns a separate DOM/flow obligation. A sibling's refresh must
      // not remove this window's provisional display before its own read covers it.
      if (!record.presented) record.presented = new WeakSet();
      record.presented.add(reader);
      // A deferred paint has no list rebuild behind it. Retire only this Reader's
      // exact status row; do not rebuild unrelated entries, ranges or page maps.
      for (const panel of new Set([reader.hlPan, reader._v3HighlightsPanel])) {
        for (const row of panel?.querySelectorAll?.(`.obe-v3-highlight-pending-row[data-obe-pending-sequence="${record.sequence}"]`) || []) {
          const group = row.closest(".obe-v3-pending-writes");
          row.remove();
          if (group && !group.querySelector(".obe-v3-highlight-pending-row")) group.remove();
        }
      }
    }
    // Already-presented windows still retire the shared display record when an
    // unpresented sibling has closed; only their UI handoff is single-use.
    const hosts = new Set([reader, ...(reader.plugin._g2Readers || []), reader.plugin._openReaderModal]);
    const outstanding = [...hosts].some(host => host && host._v3BookId === record.intent.bookId
      && host._v3Session && !host._v3Closing && v3NoteRequestOwner(host) === host && !record.presented.has(host));
    if (!outstanding) views.delete(record.sequence);
  }
  // This also runs after the last display record leaves the map: a successful
  // local color paint must retire its provisional attribute/aria, not reapply it.
  if (handedOff) void renderV3BufferedHighlightMarks(reader)
    .catch(error => console.error("GlossTrail: canonical highlight handoff failed", error));
}
export function openV3PendingHighlightControls(reader, mark) {
  const session = reader._v3Session, source = reader._v3Projection?.book?.source || reader._v3BookDocument?.source;
  const sequence = Number(mark?.getAttribute("data-obe-v3-pending-highlight") || mark?.getAttribute("data-obe-v3-pending-color"));
  const record = v3BufferedHighlightViews(reader.plugin).get(sequence);
  // An unowned provisional mark is still a pending object: reject safely and
  // never reinterpret its annotation ID as permission to query stored controls.
  if (!session || !record || record.removing || record.displaySuppressed || !reader.pager?.flow?.contains(mark) || reader._v3Closing
    || reader.plugin?._dataDisposed || record.intent.bookId !== reader._v3BookId
    || record.workspaceId !== reader.plugin?._v3WorkspaceId || record.plugin !== reader.plugin
    || ![record.intent.annotationId, record.requestedId].includes(mark.getAttribute("data-hl-id"))
    || JSON.stringify(record.source) !== JSON.stringify(source)
    || !v3HostIsCurrent(reader, reader._v3Token, session, session.currentGeneration)) return false;
  const rect = mark.getBoundingClientRect();
  reader._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: true });
  reader._v3NoteRequest = null;
  reader._pendingSel = null;
  reader._pendingAnnotationId = null;
  reader._editHlId = record.intent.annotationId;
  reader._v3BufferedHighlightControl = { record, state: readerMutationState(reader) };
  reader._showHlPopup(rect);
  return reader.hlPopup?.classList.contains("obe-hl-popup-on") === true;
}
export function v3BufferedHighlightRow(reader) {
  const control = reader._v3BufferedHighlightControl;
  if (!control || !readerMutationIsCurrent(reader, control.state)) return null;
  const { record } = control, entry = record.entry;
  return { id: record.result?.annotationId || entry?.annotationId,
    text: record.intent.locator?.payload?.quote?.exact || entry?.excerpt || "",
    comment: entry?.noteMarkdown, color: record.actionColor || record.intent.color, entry,
    bookTitle: reader._v3BookTitle || "" };
}
export function v3BufferedActionScope(reader, { record, state }) {
  return !reader._v3Closing && !reader.plugin?._dataDisposed && reader.plugin === record.plugin
    && record.workspaceId === reader.plugin?._v3WorkspaceId && v3NoteRequestOwner(reader) === reader
    && v3HostIsCurrent(reader, state.hostToken, state.session, state.generation)
    && JSON.stringify(reader._v3Projection?.book?.source || reader._v3BookDocument?.source) === JSON.stringify(record.source);
}
export function runV3BufferedHighlightAction(reader, control, action) {
  const { record, state } = control;
  if (!v3BufferedActionScope(reader, control) || reader._readerUiCloseRequest || reader._v3HostClosePromise
    || record.removing) return Promise.resolve({ status: "failed", reason: "stale-target" });
  if (record.displaySuppressed) {
    reader._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false });
    setV3ReaderStatus(reader, "Highlight changed; refresh and try again");
    return Promise.resolve({ status: "failed", reason: "stale-target" });
  }
  const removing = action.kind === "remove-highlight";
  // Admission happens on click; painting does not depend on the queued I/O.
  const work = record.highlightAction?.(action, record.entry?.entryHash, g2Context("v3-provisional-" + action.kind));
  if (!work) return Promise.resolve({ status: "failed", reason: "unsupported" });
  reader._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false });
  const feedback = readerMutationState(reader);
  record.removing = removing;
  record.actionColor = action.color;
  const preview = beginV3HighlightPreview(reader, record.intent.annotationId, reader.pager?.flow,
    removing ? "transparent" : action.color, null, record.sequence);
  preview?.handoff(); // Already reserved in the service close watermark.
  record.action = work;
  return work.then(async result => {
    if (record.action === work) {
      if (removing && !result.ok) record.removing = false;
      if (removing && result.ok && preview) preview.removed = true;
      if (v3BufferedActionScope(reader, control)) {
        if (!result.ok && readerMutationIsCurrent(reader, feedback)) setV3ReaderStatus(reader,
          removing ? "Could not remove the highlight" : "Could not save change: {0}", result.error.message || result.error.code);
        if (preview) preview.reconcileAfter = reader._v3ProjectionRequest || 0;
        await refreshV3MutationProjection(reader, state.hostToken, state.session, () => v3BufferedActionScope(reader, control));
      }
    }
    return v3OriginalResult(result, record.intent.annotationId);
  }).catch(error => {
    console.error("GlossTrail: background highlight action failed", error);
    if (v3BufferedActionScope(reader, control) && readerMutationIsCurrent(reader, feedback)) setV3ReaderStatus(reader, "Could not save changes");
    return { status: "failed", reason: "action-failed" };
  }).finally(() => {
    if (record.action === work) { record.action = null; record.actionColor = undefined; }
    if (!removing || !preview?.removed || !preview.isCurrent() || !reader._v3NeedsHighlightPaint) preview?.retire();
  });
}
export async function resolveV3BufferedHighlight(reader, control, isCurrent) {
  const { record, state } = control;
  const saved = await record.completion;
  if (!v3BufferedActionScope(reader, control) || !isCurrent() || !saved?.ok) return null;
  const outcome = saved.value;
  if (outcome.kind !== "annotation-created" && outcome.kind !== "color-updated") return null;
  const action = record.action && await record.action;
  if (action && (!action.ok || action.value.kind === "annotation-removed")) return null;
  const current = await readCurrentV3Entry(state.session, { annotationId: outcome.annotationId }, "v3-provisional-highlight-query");
  if (!current.ok || !v3BufferedActionScope(reader, control) || !isCurrent()) return null;
  const { entry, projection } = current.value;
  const hash = outcome.kind === "annotation-created" ? outcome.entryHash : record.entry?.entryHash;
  return entry.entryHash === hash && v3SameSelector(entry.locator, record.intent.locator || record.entry?.locator)
    && JSON.stringify(projection.book.source) === JSON.stringify(record.source) ? current.value : null;
}
export function openV3BufferedHighlightNote(reader, control) {
  if (!v3BufferedActionScope(reader, control)) return;
  const request = beginV3NoteRequest(reader);
  reader._hideHlPopup();
  const current = () => v3NoteRequestIsCurrent(reader, request);
  void resolveV3BufferedHighlight(reader, control, current).then(target => {
    if (!current()) return;
    const next = target && v3NoteRequestForTarget(reader, request, target.entry.annotationId,
      target.entry.locator, target.entry.entryHash);
    if (next) openV3NoteEditor(reader, target.entry, target.projection, null, next);
    else setV3ReaderStatus(reader, "Note target unavailable");
  }).catch(error => {
    console.error("GlossTrail: could not open highlight note", error);
    if (current()) setV3ReaderStatus(reader, "Note target unavailable");
  });
}
export function renderV3BufferedHighlightRows(reader, panel) {
  const session = reader._v3Session;
  const records = [...v3BufferedHighlightViews(reader.plugin).values()].filter(record => record.intent.bookId === reader._v3BookId
    && !record.presented?.has(reader));
  if (!records.length || !session) return;
  const group = panel.createDiv("obe-v3-pending-writes");
  group.createDiv("obe-pan-title").setText(uiText("Pending changes"));
  for (const record of records) {
    const row = group.createDiv("obe-v3-highlight-pending-row");
    row.setAttribute("data-obe-pending-sequence", String(record.sequence));
    row.createDiv("obe-v3-highlight-subtitle").setText(uiText(record.phase === "saved"
      ? record.presentationFailedReaders?.has(reader) ? "Highlight saved; display could not be confirmed" : "Highlight saved; display is updating…"
      : record.phase === "saving" ? "Saving changes…"
        : record.phase === "failed" ? "Could not save changes; pending changes were kept" : "Highlight waiting to save"));
    const excerpt = record.intent.locator?.payload?.quote?.exact
      || reader._v3Projection?.entries?.find(entry => entry.annotationId === record.intent.annotationId)?.excerpt || "";
    row.createDiv("obe-v3-highlight-excerpt").setText(excerpt);
    row.createSpan({ text: uiText((V3_HIGHLIGHT_COLORS[record.intent.color] || V3_HIGHLIGHT_COLORS.yellow).label) });
    if (!["failed", "saved"].includes(record.phase)) v3ActionButton(row, "Save pending changes", async () => {
      const flushed = await session.flushPendingWrites(g2Context("v3-pending-save-now"));
      if (!flushed.ok) setV3ReaderStatus(reader, "Could not save changes; pending changes were kept");
    }, { disabled: record.phase === "saving" });
    if (record.phase === "failed" && record.intent.kind === "create-highlight") v3ActionButton(row, "Retry highlight", () => {
      const retry = v3HighlightRetryMap(reader).get(record.intent.annotationId) || record.intent;
      return retryV3HighlightCreation(reader, retry);
    });
    if (record.phase === "failed" && record.error?.code !== "partial") v3ActionButton(row, "Discard unsaved change", () => {
      const discarded = session.discardPendingWrite(record.sequence, g2Context("v3-pending-discard"));
      if (discarded.ok) {
        v3BufferedHighlightViews(reader.plugin).delete(record.sequence);
        if (record.intent.kind === "create-highlight") {
          for (const host of new Set([reader, ...(reader.plugin._g2Readers || []), reader.plugin._openReaderModal])) {
            if (host?._v3BookId !== record.intent.bookId) continue;
            clearV3HighlightRetry(host, record.intent.annotationId);
            const locator = record.intent.locator.payload;
            host._v3PendingCreationIds?.delete(JSON.stringify({ href: locator.href, range: locator.range, quote: locator.quote }));
          }
        }
        repaintV3BufferedReaders(reader.plugin, record.intent.bookId);
      }
    });
  }
}
export function unwrapV3BufferedHighlightMarks(flow, preservedSequences = null) {
  const parents = new Set();
  for (const mark of flow?.querySelectorAll?.("[data-obe-v3-pending-highlight]") || []) {
    if (preservedSequences?.has(Number(mark.getAttribute("data-obe-v3-pending-highlight")))) continue;
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove(); parents.add(parent);
  }
  for (const parent of parents) parent.normalize();
}
export async function renderV3BufferedHighlightMarks(reader) {
  const session = reader._v3Session, flow = reader.pager?.flow, book = reader._v3Projection?.book || reader._v3BookDocument;
  const hostToken = reader._v3Token, generation = session?.currentGeneration;
  if (!session || !flow || !book || reader._v3Closing || reader.plugin._dataDisposed) return;
  const request = reader._v3BufferedPaint = (reader._v3BufferedPaint || 0) + 1;
  const current = () => reader._v3BufferedPaint === request && reader.pager?.flow === flow
    && v3HostIsCurrent(reader, hostToken, session, generation) && !reader._v3Closing && !reader.plugin._dataDisposed;
  const records = [...v3BufferedHighlightViews(reader.plugin).values()].filter(record => record.intent.bookId === book.bookId
    && record.plugin === reader.plugin && record.workspaceId === reader.plugin?._v3WorkspaceId
    && !record.displaySuppressed && !record.presented?.has(reader)
    && record.source.path === book.source.path && record.source.sha256 === book.source.sha256 && record.source.byteSize === book.source.byteSize);
  const structural = records.some(record => record.intent.kind === "create-highlight")
    || !!flow.querySelector("[data-obe-v3-pending-highlight]");
  const selected = flow.ownerDocument.getSelection?.();
  if (structural && selected && !selected.isCollapsed && selected.rangeCount && readerRangeInsideFlow(reader, selected.getRangeAt(0))) {
    reader._v3NeedsHighlightPaint = true;
    return;
  }
  // A settled ticket does not retire its visible provisional mark. Keep its
  // exact wrappers until a fresh canonical paint covers this Reader's flow.
  unwrapV3BufferedHighlightMarks(flow, new Set(records.filter(record => record.intent.kind === "create-highlight").map(record => record.sequence)));
  for (const mark of flow.querySelectorAll("[data-obe-v3-pending-color]")) {
    const entry = reader._v3Projection?.entries?.find(item => item.annotationId === mark.getAttribute("data-obe-v3-highlight"));
    if (entry) {
      setV3MarkColor(mark, entry.color);
      mark.setAttribute("aria-label", uiText("Open {0}", entry.excerpt || uiText("Highlight")));
    }
    mark.removeAttribute("data-obe-v3-pending-color");
  }
  const writes = session.pendingWrites || [];
  for (const record of records) {
    const pending = writes.find(write => write.sequence === record.sequence);
    record.phase = pending?.phase || record.phase;
    if (record.intent.kind === "set-color") {
      let painted = false;
      for (const mark of flow.querySelectorAll("[data-obe-v3-highlight]")) {
        if (mark.getAttribute("data-obe-v3-highlight") !== record.intent.annotationId) continue;
        setV3MarkColor(mark, record.intent.color);
        mark.setAttribute("data-obe-v3-pending-color", String(record.sequence));
        mark.setAttribute("aria-label", uiText("Open {0}", record.entry?.excerpt || uiText("Highlight")));
        painted = true;
      }
      if (painted) record.onFirstPaint?.(reader);
      continue;
    }
    if (flow.querySelector(`[data-obe-v3-pending-highlight="${record.sequence}"]`)) {
      record.onFirstPaint?.(reader);
      continue;
    }
    const locator = record.intent.locator;
    const index = reader._v3Sections?.findIndex(section => section.sourceHref === locator.payload.href) ?? -1;
    const section = index >= 0 && flow.querySelector(`section[data-section-index="${index}"]`);
    if (!section) continue;
    let map = buildSectionTextMap(section, reader._v3Sections[index].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    let range = rangeForEpubTextLocation(map, locator.payload.range.start, locator.payload.range.end);
    const snapshot = range && !range.collapsed && captureV3Selection(flow, reader._v3Sections, range,
      { sourceId: book.bookId, generation, purpose: "highlight" }, map);
    if (!snapshot) continue;
    const checked = await session.captureLocator(snapshot, g2Context("v3-pending-highlight-paint"));
    if (!current()) return;
    const latestSelection = flow.ownerDocument.getSelection?.();
    if (latestSelection && !latestSelection.isCollapsed && latestSelection.rangeCount
      && readerRangeInsideFlow(reader, latestSelection.getRangeAt(0))) { reader._v3NeedsHighlightPaint = true; return; }
    if (!checked.ok || !v3SameSelector(checked.value, locator) || !v3BufferedHighlightViews(reader.plugin).has(record.sequence)) continue;
    // Rebuild after the await: these marks are provisional display, not a
    // canonical projection or an entryHash/commit proof.
    map = buildSectionTextMap(section, reader._v3Sections[index].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const { start, end } = locator.payload.range;
    const fragments = epubTextFragments(map, start, end);
    for (const { node, startOffset, endOffset } of fragments.reverse()) {
      if (node.parentElement?.closest("[data-obe-v3-highlight]")) continue;
      if (endOffset < node.length) node.splitText(endOffset);
      const text = startOffset ? node.splitText(startOffset) : node;
      const mark = createEl(flow.ownerDocument, "span");
      mark.className = "obe-hl obe-v3-highlight-pending";
      mark.setAttribute("data-obe-v3-pending-highlight", String(record.sequence));
      mark.setAttribute("data-hl-id", record.intent.annotationId);
      mark.setAttribute("role", "button"); mark.tabIndex = 0;
      mark.setAttribute("aria-label", uiText("Open {0}", locator.payload.quote.exact || uiText("Highlight")));
      setV3MarkColor(mark, record.intent.color);
      const open = event => {
        if (reader._readerUi || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.type === "keydown" && event.key !== "Enter" && event.key !== " " && event.code !== "Space") return;
        event.preventDefault(); event.stopPropagation();
        openV3PendingHighlightControls(reader, mark);
      };
      mark.addEventListener("click", open);
      mark.addEventListener("keydown", open);
      text.parentNode.insertBefore(mark, text); mark.appendChild(text);
    }
    if (flow.querySelector(`[data-obe-v3-pending-highlight="${record.sequence}"]`)) {
      reader._v3HighlightPreviews?.get(record.intent.annotationId)?.paintMarks();
      record.onFirstPaint?.(reader);
    }
  }
}
export function installV3BufferedWriteLifecycle(reader, session) {
  reader._v3BackgroundWriteCleanup?.();
  reader._v3BackgroundWriteCleanup = null;
  if (!session.supportsBufferedWrites) return;
  const doc = reader.areaEl?.ownerDocument || reader.containerEl?.ownerDocument;
  const view = doc?.defaultView;
  let active = true, flushing = null;
  const current = () => active && reader._v3Session === session && !reader._v3Closing && !reader.plugin._dataDisposed;
  const flush = () => {
    if (!current() || flushing) return;
    flushing = Promise.resolve(reader._v3PendingPositionSaves).then(() => current()
      ? session.flushPendingWrites(g2Context("v3-background-buffer-flush")) : null).then(result => {
      if (result && !result.ok && current()) setV3ReaderStatus(reader, "Could not save changes; pending changes were kept");
    }).catch(error => console.error("GlossTrail: background write flush failed", error)).finally(() => { flushing = null; });
  };
  const visibility = () => { if (doc.visibilityState === "hidden") flush(); };
  doc?.addEventListener("visibilitychange", visibility);
  view?.addEventListener("pagehide", flush);
  const unsubscribe = session.subscribePendingWrites(() => {
    if (current()) repaintV3BufferedReaders(reader.plugin, reader._v3BookId);
  });
  reader._v3BackgroundWriteCleanup = () => {
    active = false;
    doc?.removeEventListener("visibilitychange", visibility);
    view?.removeEventListener("pagehide", flush);
    unsubscribe();
  };
}
export function repaintV3BufferedReaders(plugin, bookId, owner = null) {
  const readers = new Set([owner, ...(plugin._g2Readers || []), plugin._openReaderModal]);
  for (const reader of readers) {
    if (!reader || reader._v3BookId !== bookId || !reader._v3Session || reader._v3Closing || plugin._dataDisposed
      || v3NoteRequestOwner(reader) !== reader
      || !v3HostIsCurrent(reader, reader._v3Token, reader._v3Session, reader._v3Session.currentGeneration)) continue;
    if (["Changes waiting to save", "Saving changes…"].includes(reader._v3StatusKey)
      && !reader._v3Session.pendingWrites?.length
      && ![...v3BufferedHighlightViews(plugin).values()].some(record => record.intent.bookId === bookId)) {
      if (reader._v3Status) reader._v3Status.hidden = true;
      reader._v3StatusUntil = 0; reader._v3StatusKey = null; reader._v3StatusArgs = [];
    }
    void renderV3BufferedHighlightMarks(reader).catch(error => console.error("GlossTrail: pending highlight paint failed", error));
    if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
  }
}
export function v3NativeSelectionMatches(reader, locator) {
  const selection = reader.areaEl?.ownerDocument?.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  try {
    const snapshot = v3SelectionFromRange(reader, selection.getRangeAt(0).cloneRange(), "highlight");
    return !!snapshot && v3SameSelector({ kind: "epub-text", payload: snapshot.payload }, locator);
  } catch {
    // A detached DOM range is not evidence that this action still owns the selection.
    return false;
  }
}
export async function applyV3BufferedMutation(reader, session, intent, operationId, dependent = false, selectionOwner = null, lifecycle = null) {
  if (lifecycle?.state && !v3HighlightOperationIsCurrent(reader, lifecycle)) {
    return { ok: false, operationId, error: { code: "cancelled", message: "highlight scope changed" } };
  }
  const accepted = session.bufferMutation(readerDataCommandForIntent(intent), g2Context(operationId));
  if (!accepted.ok) return accepted;
  const source = intent.expectedSource || reader._v3Projection?.book?.source || reader._v3BookDocument?.source;
  const record = { intent: structuredClone(intent), source: { ...source }, sequence: accepted.value.sequence, phase: "pending",
    requestedId: intent.annotationId, completion: accepted.value.completion, highlightAction: accepted.value.highlightAction,
    entry: lifecycle?.entry || (intent.kind === "set-color" ? structuredClone(reader._v3Projection?.entries
      ?.find(entry => entry.annotationId === intent.annotationId)) : undefined),
    plugin: reader.plugin, workspaceId: reader.plugin?._v3WorkspaceId };
  if (lifecycle?.preview) record.onFirstPaint = owner => {
    if (owner !== reader) return;
    delete record.onFirstPaint;
    notifyV3HighlightUi(lifecycle, "onFirstPaint", owner);
  };
  const feedbackIsCurrent = () => lifecycle?.state ? v3HighlightFeedbackIsCurrent(reader, lifecycle)
    : reader._v3Session === session && !reader._v3Closing;
  const views = v3BufferedHighlightViews(reader.plugin);
  for (const prior of views.values()) {
    if (prior.intent.bookId === intent.bookId && prior.intent.annotationId === intent.annotationId
      && prior.sequence < record.sequence) prior.displaySuppressed = true;
  }
  views.set(record.sequence, record);
  if (selectionOwner?.pending && reader._v3PendingSelectionWrite?.selectionToken === selectionOwner.pending.selectionToken) {
    reader._v3PendingSelectionWrite.paintReady = true;
    if (!dependent && reader._mobileHlPopupActionOwner === selectionOwner.pending) {
      reader._mobileHlPopupActionOwner = null;
      reader._mobileHlPopupAction = false;
    }
  }
  if (intent.kind === "create-highlight" && selectionOwner) {
    const action = selectionOwner.action;
    if (action && v3SelectionActionIsCurrent(reader, action)) {
      action.accepted = true;
      // The service now owns the frozen intent. Do not hold the next selection hostage to I/O.
      if (!dependent) action.inUse = false;
      updateV3SelectionActions(reader);
    }
    if (!lifecycle && v3NativeSelectionMatches(reader, intent.locator)) {
      clearNativeReaderSelection(reader);
      clearReaderSelectionPaint(reader);
    } else if (!lifecycle && action && !dependent) {
      void captureV3SelectionAction(reader);
    }
  }
  notifyV3HighlightUi(lifecycle, "onAccepted", { sequence: record.sequence });
  if (feedbackIsCurrent()) setV3ReaderStatus(reader, "Changes waiting to save");
  void renderV3BufferedHighlightMarks(reader).catch(error => console.error("GlossTrail: pending highlight paint failed", error));
  const unsubscribe = session.subscribePendingWrites(writes => {
    const pending = writes.find(write => write.sequence === record.sequence);
    if (!pending) return;
    record.phase = pending.phase;
    if (feedbackIsCurrent()) {
      setV3ReaderStatus(reader, pending.phase === "saving" ? "Saving changes…"
        : pending.phase === "failed" ? "Could not save changes; pending changes were kept" : "Changes waiting to save");
    }
  });
  try {
    const settled = await accepted.value.completion;
    if (!settled.ok) {
      record.phase = "failed"; record.error = settled.error;
      // Keep the failed ticket and recovery affordance, not its optimistic color.
      if (intent.kind === "set-color" && lifecycle?.state) record.displaySuppressed = true;
      return settled;
    }
    if (settled.value.kind === "superseded") {
      views.delete(record.sequence);
      return { ok: false, operationId: settled.operationId,
        error: { code: "cancelled", message: "superseded", cause: { kind: "superseded" } } };
    }
    record.phase = "saved";
    record.result = settled.value;
    if (settled.value.annotationId) record.intent.annotationId = settled.value.annotationId;
    // Keep only provisional display through the query/paint handoff. No ticket,
    // service result, Book revision or entryHash is fabricated by this record.
    return settled;
  } finally {
    delete record.onFirstPaint;
    unsubscribe();
    repaintV3BufferedReaders(reader.plugin, intent.bookId, reader);
  }
}
export async function applyV3Mutation(reader, session, intent, operationId, onFailure, noteIsCurrent = null, refreshScopeIsCurrent = null, removedNoteRecovery = null, pendingNoteSave = null, selectionOwner = null, lifecycle = null, localColorReceipt = null) {
  const hostToken = reader._v3Token;
  // Non-Note callers retain their existing feedback/refresh behavior. Note feedback
  // belongs to its editor/request, but shared queued refresh belongs to the Reader.
  const feedbackIsCurrent = () => reader._v3Session === session && reader._v3Token === hostToken
    && (!noteIsCurrent || noteIsCurrent()) && (!lifecycle?.state || v3HighlightFeedbackIsCurrent(reader, lifecycle));
  const reportFailure = message => {
    if (!feedbackIsCurrent()) return;
    if (lifecycle?.state) lifecycle.failureReported = true;
    setV3ReaderStatus(reader, "Could not save change: {0}", message);
  };
  const refreshIsCurrent = () => v3HostIsCurrent(reader, hostToken, session, session.currentGeneration)
    && (!noteIsCurrent || !reader._v3Closing && reader.plugin?._dataDisposed !== true && v3NoteRequestOwner(reader) === reader);
  const mutationState = v3MutationState(reader, session);
  if (localColorReceipt) {
    localColorReceipt.mutationState = mutationState;
    localColorReceipt.hadQueuedRefresh = mutationState.refreshQueued;
  }
  mutationState.depth += 1;
  if (["set-note", "edit-note", "remove-note"].includes(intent.kind)) {
    mutationState.noteTargets ??= new Set();
    mutationState.noteTargets.add(intent.annotationId);
  }
  if (lifecycle?.onPresented) {
    if (!mutationState.presentations) mutationState.presentations = new Set();
    mutationState.presentations.add(lifecycle);
  }
  let result;
  try {
    try {
      const buffered = session.supportsBufferedWrites && ["create-highlight", "set-color"].includes(intent.kind);
      if (lifecycle?.state && !v3HighlightOperationIsCurrent(reader, lifecycle)) {
        return { ok: false, operationId, error: { code: "cancelled", message: "highlight scope changed" } };
      }
      const application = buffered ? applyV3BufferedMutation(reader, session, intent, operationId, !!noteIsCurrent, selectionOwner, lifecycle)
        : session.apply(readerDataCommandForIntent(intent), g2Context(operationId));
      if (!buffered) notifyV3HighlightUi(lifecycle, "onDispatched", undefined);
      if (buffered && noteIsCurrent) {
        // Opening an editor depends on a real consistent annotation, not its provisional mark.
        const flushed = await session.flushPendingWrites(g2Context(`${operationId}-dependency-flush`));
        if (!flushed.ok) { result = flushed; onFailure?.(flushed.error); return result; }
      }
      if (pendingNoteSave) {
        pendingNoteSave.application = application;
        // The schema1 path has no NoteLifecycle preflight. Keep this handoff at
        // its original application dispatch, never as evidence of durable success.
        try { pendingNoteSave.onDispatched?.(); }
        catch (error) { console.error("GlossTrail: note save UI handoff failed", error); }
      }
      result = await application;
      notifyV3HighlightUi(lifecycle, "onSettled", result);
    } catch (error) {
      console.error("GlossTrail: G3 reader action failed", error);
      reportFailure(error?.message || "failed");
      onFailure?.(error);
      return { ok: false, error };
    }
    if (!result.ok) {
      if (result.error.cause?.kind === "superseded") return result;
      reportFailure(result.error.message || result.error.code);
      onFailure?.(result.error);
      return result;
    }
    // Receipt precedes the projection refresh. A replacement editor can open in between.
    if (pendingNoteSave && result.value?.kind === "note-updated" && result.value.bookId === pendingNoteSave.bookId
      && result.value.annotationId === pendingNoteSave.annotationId) pendingNoteSave.committedHash = result.value.entryHash;
    removedNoteRecovery?.(result);
    let localColorConfirmed = false;
    if (result.value?.kind === "color-updated") {
      if (localColorReceipt) {
        try { localColorConfirmed = await applyV3HighlightColorReceipt(reader, session, localColorReceipt, result.value); }
        catch (error) { console.error("GlossTrail: local color receipt presentation failed", error); }
      }
      if (localColorConfirmed) mutationState.colorReceipt = null;
      else mutationState.colorReceipt = result.value;
    }
    if (refreshIsCurrent() && !localColorConfirmed) {
      if (mutationState.depth === 1) {
        // This fresh read covers earlier notifications; replay only changes arriving during it.
        mutationState.refreshQueued = false;
        mutationState.queuedCoverage = undefined;
        await refreshV3MutationProjection(reader, hostToken, session, refreshScopeIsCurrent, mutationState);
      } else queueV3ProjectionRefresh(mutationState);
    }
    return result;
  } finally {
    mutationState.depth = Math.max(0, mutationState.depth - 1);
    if (mutationState.depth === 0) {
      const refreshQueued = mutationState.refreshQueued;
      mutationState.refreshQueued = false;
      mutationState.queuedCoverage = undefined;
      if (refreshQueued && refreshIsCurrent()) {
        await refreshV3MutationProjection(reader, hostToken, session, refreshScopeIsCurrent, mutationState);
      }
      const presentation = v3CurrentHighlightPresentation(reader);
      for (const observer of mutationState.presentations || []) notifyV3HighlightUi(observer, "onPresented", presentation);
      mutationState.presentations?.clear();
      if (!(mutationState.pendingRecoveryDepth > 0) && reader._v3MutationStates?.get(session) === mutationState) reader._v3MutationStates.delete(session);
    }
  }
}
export function captureV3StoredActionScope(reader, entry, kind, color, presentation) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || !(kind === "set-color" && V3_HIGHLIGHT_COLORS[color]
    || kind === "remove-highlight" && !v3EntryHasNote(entry)
    || kind === "remove-highlight-and-note" && v3EntryHasNote(entry))
    || reader._v3ProjectionRefresh && !reader._v3ProjectionRefresh.settled) return null;
  const projection = reader._v3Projection;
  const displayed = presentation?.projection.entries.find(item => item.annotationId === entry?.annotationId);
  const currentMutationState = reader._v3MutationStates instanceof Map ? reader._v3MutationStates.get(session) : null;
  const trusted = !!presentation && presentation.projection === projection && presentation.flow === reader.pager?.flow
    && entry?.state === "consistent" && !!entry.entryHash && displayed?.state === "consistent"
    && displayed.entryHash === entry.entryHash && displayed.color === entry.color
    && v3SameSelector(displayed.locator, entry.locator)
    && JSON.stringify(displayed) === JSON.stringify(entry)
    && isProjectionCoverageV1(projection?.coverage) && projection.diagnostics.length === 0
    && projection.book.annotations.some(item => item.annotationId === displayed.annotationId
      && item.projectionState === "consistent" && item.color === displayed.color)
    && !projection.book.tombstones?.some(item => item.annotationId === displayed.annotationId)
    && (!currentMutationState || currentMutationState.depth === 0 && !currentMutationState.refreshQueued)
    && !presentation.flow.querySelector("[data-obe-v3-pending-highlight], [data-obe-v3-pending-color]")
    && ![...(reader.plugin?._v3BufferedHighlightViews?.values?.() || [])].some(record => record.intent?.bookId === projection.book.bookId
      && record.intent.annotationId === entry.annotationId);
  if (!trusted || !presentation.paintedIds.has(displayed.annotationId)) return null;
  const intent = { kind, bookId: projection.book.bookId, annotationId: displayed.annotationId,
    ...(kind === "set-color" ? { color, expectedRevision: projection.book.revision } : {}),
    ...(kind === "remove-highlight-and-note" ? { confirmed: true } : {}),
    expectedBookHash: projection.coverage.bookHash, expectedEntryHash: displayed.entryHash };
  return { projection, entry: displayed, intent, hostToken: reader._v3Token, generation: session.currentGeneration,
    request: reader._v3ProjectionRequest, flow: presentation.flow, proof: reader._v3HighlightPaintProof,
    notificationVersion: reader._v3HighlightNotificationVersion || 0 };
}
export async function changeV3HighlightColor(reader, entry, color) {
  const session = reader._v3Session, hostToken = reader._v3Token;
  if (!session || reader._v3Closing || !V3_HIGHLIGHT_COLORS[color]) return false;
  const localColorReceipt = captureV3StoredActionScope(reader, entry, "set-color", color, v3CurrentHighlightPresentation(reader));
  if (localColorReceipt) {
    if (localColorReceipt.entry.color === color) return false;
    const result = await applyV3Mutation(reader, session, localColorReceipt.intent, "v3-color", undefined,
      null, null, null, null, null, null, localColorReceipt);
    if (result.ok && reader._v3Session === session) setV3ReaderStatus(reader, "Highlight color changed");
    else if (!result.ok && result.error?.code === "conflict" && reader._v3Session === session
      && reader._v3Token === hostToken && !reader._v3Closing) {
      // The command's preconditions rejected stale click-time evidence; resync once, never retry the write.
      await refreshV3MutationProjection(reader, hostToken, session);
    }
    return result.ok;
  }
  // Without a current complete stored presentation, use the legacy fresh-read path.
  // The query is still only evidence for this action; the service revalidates both preconditions.
  const current = await readCurrentV3Entry(session, entry, "v3-color-query");
  if (!current.ok) {
    if (reader._v3Session === session) setV3ReaderStatus(reader, "Could not refresh highlights: {0}", current.error.message || current.error.code);
    return false;
  }
  if (reader._v3Token !== hostToken || current.value.entry.color === color) return false;
  if (!current.value.entry.entryHash) {
    setV3ReaderStatus(reader, "Could not refresh highlights: {0}", "hash unavailable");
    return false;
  }
  const intent = { kind: "set-color", bookId: current.value.projection.book.bookId,
    annotationId: current.value.entry.annotationId, color, expectedRevision: current.value.projection.book.revision,
    ...(isProjectionCoverageV1(current.value.projection.coverage) ? {
      expectedBookHash: current.value.projection.coverage.bookHash, expectedEntryHash: current.value.entry.entryHash } : {}) };
  const result = await applyV3Mutation(reader, session, intent, "v3-color");
  if (result.ok && reader._v3Session === session) setV3ReaderStatus(reader, "Highlight color changed");
  return result.ok;
}
export async function removeV3Highlight(reader, entry, combined) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || !entry?.entryHash) return false;
  const hostToken = reader._v3Token, generation = session.currentGeneration, bookId = reader._v3BookId;
  const isCurrent = () => !reader._v3Closing && reader._v3BookId === bookId
    && v3HostIsCurrent(reader, hostToken, session, generation);
  const kind = combined ? "remove-highlight-and-note" : "remove-highlight";
  // Freeze trusted click-time evidence before any query or confirmation can yield.
  const captured = combined
    ? captureV3StoredActionScope(reader, entry, kind, undefined, v3CurrentHighlightPresentation(reader)) : null;
  const current = captured ? { ok: true, value: captured }
    : await readCurrentV3Entry(session, entry, "v3-remove-query");
  if (!isCurrent()) return false;
  if (!current.ok || !current.value.entry.entryHash) {
    setV3ReaderStatus(reader, "Could not refresh highlights: {0}", current.ok ? "hash unavailable" : current.error.message || current.error.code);
    return false;
  }
  const live = current.value.entry;
  if (current.value.projection.book.bookId !== bookId || !v3RemovalTargetMatches(entry, live, combined)) {
    setV3ReaderStatus(reader, "Highlight changed; refresh and try again");
    return false;
  }
  if (combined && !await confirmV3Action(reader, "Remove highlight and note?", "This removes both the highlight and its attached note.", "Remove highlight and note")) return false;
  if (!isCurrent()) return false;
  const intent = captured?.intent || { kind, bookId, annotationId: entry.annotationId,
    expectedEntryHash: entry.entryHash, ...(combined ? { confirmed: true } : {}) };
  const result = await applyV3Mutation(reader, session, intent, combined ? "v3-remove-combined" : "v3-remove-highlight");
  if (result.ok) {
    if (combined) clearV3Draft(reader, "note", bookId, entry.annotationId);
    if (isCurrent()) setV3ReaderStatus(reader, combined ? "Highlight and note removed" : "Highlight removed");
  }
  return result.ok;
}
export async function removeV3Note(reader, entry, expectedEntryHash = entry.entryHash, editorScope = null) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || !expectedEntryHash) return false;
  const hostToken = reader._v3Token;
  const generation = session.currentGeneration;
  const isCurrent = () => !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && v3HostIsCurrent(reader, hostToken, session, generation) && (!editorScope || editorScope.isCurrent());
  if (!isCurrent()) return false;
  const current = await readCurrentV3Entry(session, entry, "v3-note-remove-query");
  if (!isCurrent()) return false;
  if (!current.ok || current.value.entry.entryHash !== expectedEntryHash || !v3EntryHasNote(current.value.entry)) {
    setV3ReaderStatus(reader, "Note changed externally; your draft was not saved");
    return false;
  }
  // A declined removal is not a failed write; keep it distinct for the editor.
  if (!await confirmV3Action(reader, "Remove note?", "The highlight and quotation will remain.", "Remove note")) return null;
  if (!isCurrent()) return false;
  const verified = await readCurrentV3Entry(session, entry, "v3-note-remove-verify");
  if (!isCurrent()) return false;
  if (!verified.ok || verified.value.entry.entryHash !== expectedEntryHash || !v3EntryHasNote(verified.value.entry)) {
    setV3ReaderStatus(reader, "Note changed externally; your draft was not saved");
    return false;
  }
  const intent = { kind: "remove-note", bookId: verified.value.projection.book.bookId,
    annotationId: entry.annotationId, expectedEntryHash };
  if (!isCurrent()) return false;
  const removedNoteRecovery = captureV3RemovedNoteRecovery(reader, session, verified.value.entry);
  const result = await applyV3Mutation(reader, session, intent, "v3-remove-note", undefined, editorScope ? isCurrent : null, null, removedNoteRecovery);
  if (result.ok) {
    if (editorScope) editorScope.clearDraftIfOwned();
    if (isCurrent() || !editorScope && reader._v3Session === session) setV3ReaderStatus(reader, "Note removed");
  }
  return result.ok;
}
export function openV3NoteEditor(reader, entry, projection, retainedDraft = null, noteRequest = null) {
  const session = reader._v3Session;
  if (!session || reader._v3Closing || entry.state !== "consistent" || !entry.entryHash) return false;
  const contentsReturn = reader._v3ContentsUi && reader.panelOpen === "highlights"
    ? { owner: reader._v3ContentsOwner, intentToken: reader._v3IntentToken } : null;
  if (reader._readerUi && !prepareV3ReaderOverlay(reader)) return false;
  const bookId = projection.book.bookId;
  const annotationId = entry.annotationId;
  if (!noteRequest) noteRequest = beginV3NoteRequest(reader, { bookId, annotationId,
    expectedEntryHash: entry.entryHash, locator: entry.locator });
  if (!v3NoteRequestIsCurrent(reader, noteRequest) || noteRequest.bookId !== bookId
    || noteRequest.annotationId !== annotationId
    || noteRequest.expectedEntryHash && noteRequest.expectedEntryHash !== entry.entryHash
    || noteRequest.selectorKey && noteRequest.selectorKey !== JSON.stringify(entry.locator)) return false;
  const editorHostToken = reader._v3Token;
  const editorGeneration = session.currentGeneration;
  const editorPlugin = reader.plugin, editorWorkspaceId = editorPlugin?._v3WorkspaceId;
  const ownerIsCurrent = () => reader instanceof Modal
    ? reader.plugin?._openReaderModal === reader : !reader.leaf || reader.leaf.view === reader;
  const readerIsCurrent = () => !reader._v3Closing && reader.plugin === editorPlugin && editorPlugin?._dataDisposed !== true
    && editorPlugin?._v3WorkspaceId === editorWorkspaceId
    && reader._v3BookId === bookId && v3HostIsCurrent(reader, editorHostToken, session, editorGeneration) && ownerIsCurrent();
  const draftKey = `note:${bookId}:${annotationId}`;
  const draftMap = v3DraftMap(reader.plugin);
  const scopes = reader._v3NoteEditorScopes instanceof Map ? reader._v3NoteEditorScopes : (reader._v3NoteEditorScopes = new Map());
  const previousScope = scopes.get(draftKey);
  const prior = previousScope?.pendingSave;
  const pendingDraft = draftMap.get(draftKey);
  // Retire only this editor's exact dispatch, already confirmed before handoff.
  // Neither an ordinary read nor a late receipt may rebase another draft.
  if (prior?.committedHash === entry.entryHash && !retainedDraft && previousScope.isCurrent()
    && prior.session === session && prior.plugin === editorPlugin && prior.hostToken === editorHostToken
    && prior.generation === editorGeneration && prior.workspaceId === editorWorkspaceId && !prior.consumed
    && prior.bookId === bookId && prior.annotationId === annotationId && v3SameSelector(prior.locator, entry.locator)
    && pendingDraft?.error === "pending" && pendingDraft === prior.dispatchedDraft && pendingDraft.text === entry.noteMarkdown) {
    draftMap.delete(draftKey);
  }
  if (previousScope) previousScope.superseded = true;
  const mappedDraft = draftMap.get(draftKey);
  const storedDraft = retainedDraft && mappedDraft && retainedDraft !== mappedDraft ? mappedDraft : retainedDraft || mappedDraft;
  const scope = { terminal: false, superseded: false, draftRecord: mappedDraft };
  scopes.set(draftKey, scope);
  const ownsEditor = () => !scope.superseded && scopes.get(draftKey) === scope;
  const ownsDraft = () => ownsEditor() && draftMap.get(draftKey) === scope.draftRecord;
  const isCurrent = () => !scope.terminal && ownsEditor() && readerIsCurrent();
  const clearDraftIfOwned = () => {
    if (!ownsDraft() || !readerIsCurrent() || !draftMap.has(draftKey)) return false;
    draftMap.delete(draftKey);
    scope.draftRecord = undefined;
    if (reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
    return true;
  };
  scope.isCurrent = isCurrent;
  scope.clearDraftIfOwned = clearDraftIfOwned;
  let expectedEntryHash = storedDraft?.expectedEntryHash || entry.entryHash;
  const expectedSelectorKey = JSON.stringify(entry.locator);
  let originalHasNote = v3EntryHasNote(entry);
  let sharedConflict = storedDraft && storedDraft.expectedEntryHash !== entry.entryHash ? structuredClone(entry) : null;
  const initial = storedDraft ? storedDraft.text : (entry.noteMarkdown || "");
  let modal;
  let onInput;
  const renderSharedConflict = () => {
    const body = modal?._body;
    body?.querySelector(".obe-v3-note-conflict")?.remove();
    if (!body || !sharedConflict || !isCurrent()) return;
    const reviewed = sharedConflict;
    const box = body.createDiv("obe-v3-note-conflict");
    box.setAttribute("role", "status");
    box.createEl("p", { text: uiText("Shared note changed. Your text is still in the editor.") });
    box.createEl("h4", { text: uiText("Current shared note") });
    box.createEl("pre", { text: reviewed.noteMarkdown || "" });
    box.createEl("p", { text: uiText("This replaces the shared note text shown here. A newer change will stop the save again.") });
    const save = box.createEl("button", { cls: "obe-setup-btn obe-v3-note-conflict-save", text: uiText("Save my edited text instead") });
    save.type = "button";
    save.addEventListener("click", () => {
      if (!isCurrent() || modal._submitting || modal._composing || sharedConflict !== reviewed) return;
      const text = modal.contentEl.querySelector(".obe-cmt-input")?.value;
      if (typeof text !== "string") return;
      // Only this explicit decision may replace the displayed shared version.
      // onDone and the conditional Markdown writer still reject any later change.
      expectedEntryHash = reviewed.entryHash;
      originalHasNote = v3EntryHasNote(reviewed);
      sharedConflict = null;
      modal._exitDraft = null;
      box.remove();
      modal._submit(text, false);
    });
  };
  const detachDraftListener = () => {
    if (!modal?.contentEl) return;
    if (onInput) modal.contentEl.removeEventListener("input", onInput);
  };
  const makeDraft = (text, error, committed = null) => ({ kind: "note", bookId, annotationId, text,
    // Commit receipts or an explicit review may advance this precondition;
    // an ordinary query, Save or Retry never silently adopts a foreign hash.
    expectedEntryHash: committed?.entryHash || expectedEntryHash,
    ...(committed ? { committed: true } : {}), error: error?.code || error?.message || "conflict" });
  const retain = (text, error, committed = null) => {
    // A forced UI close cannot erase a dispatched save's failed raw draft.
    // Exact record ownership still fences a replacement editor or newer draft.
    if (!ownsDraft() || scope.terminal && !scope.saveDispatched) return null;
    const record = structuredClone(makeDraft(text, error, committed));
    draftMap.set(draftKey, record);
    scope.draftRecord = record;
    if (readerIsCurrent() && reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
    return record;
  };
  const retainCommitted = (text, error, committed) => {
    if (!ownsEditor() || !ownsDraft()) return null;
    const record = structuredClone(makeDraft(text, error, committed));
    draftMap.set(draftKey, record);
    scope.draftRecord = record;
    if (isCurrent() && reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
    return record;
  };
  const retainRecoveryRetry = (retry, reason, previousRetry) => {
    if (!readerIsCurrent()) return null;
    const retries = v3HighlightRetryMap(reader);
    // A validated commit needs recovery even after supersession, without replacing
    // a newer recovery receipt or gaining ownership of the newer raw draft/UI.
    if (retries.get(annotationId) !== previousRetry) return;
    const record = { ...retry, retryReason: reason };
    retries.set(annotationId, record);
    if (isCurrent() && reader.panelOpen === "highlights") (reader.buildHlPanel || reader._buildHlPanel)?.call(reader);
    return record;
  };
  const onDone = async (text) => {
    if (!ownsEditor() || scope.terminal) { detachDraftListener(); return true; }
    if (text === null) {
      detachDraftListener();
      return true;
    }
    const draftText = String(modal?._exitDraft ?? modal?.contentEl?.querySelector?.(".obe-cmt-input")?.value ?? text);
    const value = draftText.trim() ? draftText : "";
    if (!value && !originalHasNote) {
      if (isCurrent()) clearDraftIfOwned();
      detachDraftListener();
      return true;
    }
    if (!isCurrent()) {
      retain(draftText, { code: "closing" });
      return false;
    }
    const latest = await readCurrentV3Entry(session, entry, "v3-note-save-query");
    if (!isCurrent()) {
      retain(draftText, { code: "closing" });
      return false;
    }
    if (!latest.ok || latest.value.entry.entryHash !== expectedEntryHash
      || JSON.stringify(latest.value.entry.locator) !== expectedSelectorKey) {
      sharedConflict = latest.ok && JSON.stringify(latest.value.entry.locator) === expectedSelectorKey
        ? structuredClone(latest.value.entry) : null;
      retain(draftText, latest.ok ? { code: "conflict" } : latest.error);
      if (isCurrent()) setV3ReaderStatus(reader, "Note changed externally; your draft was not saved");
      return false;
    }
    if (!value) {
      const removed = await removeV3Note(reader, latest.value.entry, expectedEntryHash, scope);
      if (removed === null) {
        retain(draftText, { code: "cancelled" });
        return null;
      }
      if (removed) {
        if (isCurrent()) clearDraftIfOwned();
        detachDraftListener();
      } else retain(draftText, { code: "conflict" });
      return removed;
    }
    const language = reader.plugin?.settings?.language;
    const intent = { kind: originalHasNote ? "edit-note" : "set-note", bookId, annotationId,
      expectedEntryHash, userMarkdown: value,
      noteHeading: language === "zh-CN" ? "笔记" : language === "ru" ? "Заметка" : "Note" };
    const previousRetry = v3HighlightRetryMap(reader).get(annotationId);
    const pendingSaves = reader._v3PendingNoteSaves || (reader._v3PendingNoteSaves = new Set());
    const pendingSave = { session, plugin: reader.plugin, hostToken: editorHostToken, generation: editorGeneration,
      workspaceId: editorWorkspaceId, bookId, annotationId, locator: structuredClone(latest.value.entry.locator), consumed: false,
      onDispatched: () => {
        // Keep raw input before handing the Reader back; dispatch is neither
        // admission nor a durable receipt, and may still fail or become unknown.
        scope.saveDispatched = true;
        pendingSave.dispatchedDraft = retain(draftText, { code: "pending" });
        scope.pendingSave = pendingSave;
        modal.suspendForSave();
      } };
    // Register only an actual save dispatch, not an open editor or unsaved input.
    pendingSaves.add(pendingSave);
    try {
      const result = await applyV3Mutation(reader, session, intent, "v3-note-save", (error) => retain(draftText, error), isCurrent, null, null, pendingSave);
      if (pendingSave.removalCheck) await pendingSave.removalCheck;
      if (pendingSave.consumed) { detachDraftListener(); return true; }
      if (!result.ok) return ownsEditor() && !scope.terminal ? false : true;
      const current = reader._v3Projection?.entries?.find((item) => item.annotationId === annotationId);
      const rendered = isCurrent() && !reader._v3QueryError && !reader._v3NeedsHighlightPaint && !reader._v3PendingMarkClear
        && current?.state === "consistent" && current.entryHash === result.value.entryHash
        && current.noteMarkdown === value && reader._v3PaintedAnnotationIds?.has(annotationId) === true;
      if (!rendered) {
        const diagnostic = { phase: "note-present-result",
          code: reader._v3QueryError?.code || "render-incomplete", operation: intent.kind, bookId, annotationId,
          generation: editorGeneration, sessionCurrent: session.isCurrent(editorGeneration),
          bookMatch: session.currentBookId === bookId, hashMatch: current?.entryHash === result.value.entryHash,
          noteMatch: current?.noteMarkdown === value, markdownStatus: reader._v3Projection?.markdownStatus,
          entryCount: reader._v3Projection?.entries?.length || 0,
          markerCount: reader.pager?.flow?.querySelectorAll?.("[data-obe-v3-highlight]")?.length || 0 };
        recordV3Diagnostic(reader.plugin, diagnostic);
        console.warn("GlossTrail: V3 saved note presentation incomplete", diagnostic);
        pendingSave.draftRecord = retainCommitted(draftText, { code: "render-incomplete" }, result.value);
        pendingSave.retryRecord = retainRecoveryRetry({ bookId, annotationId, locator: latest.value.entry.locator,
          sectionPath: latest.value.entry.sectionPath || [], color: latest.value.entry.color, addNote: true,
          committedEntryHash: result.value.entryHash }, "incomplete", previousRetry);
        if (isCurrent()) setV3ReaderStatus(reader, "Note saved; reader refresh is incomplete");
      } else {
        clearDraftIfOwned();
        if (isCurrent()) setV3ReaderStatus(reader, "Note saved");
      }
      detachDraftListener();
      // This is a committed save, not cancellation/failure. Recovery only verifies its current presentation.
      return true;
    } finally {
      pendingSaves.delete(pendingSave);
      if (pendingSaves.size === 0 && reader._v3PendingNoteSaves === pendingSaves) delete reader._v3PendingNoteSaves;
    }
  };
  const settleNote = async (text) => {
    try { return await onDone(text); }
    finally {
      // Explicit terminal close can race a pending callback returning false.
      // Settlement releases only its own mapping, never a superseding editor's.
      if (scope.terminal && scopes.get(draftKey) === scope) scopes.delete(draftKey);
    }
  };
  const claimNoteOverlay = () => claimV3ReaderOverlay(reader, modal.modalEl, () => {
    modal.dismiss();
    return reader._readerUiNoteModal !== modal;
  }, "note", () => modal._closeNow());
  modal = new V3ReaderNoteSheet(reader, initial, settleNote, resolveReaderTheme(reader.plugin.settings), {
    confirmDirtyExit: true,
    isCurrent,
    onSuspend: (restoreFocus) => {
      // Keep the overlay's foreign-Range guard and the sheet's preflight focus owner.
      if (reader._readerUiOverlay?.root === modal.contentEl) releaseV3ReaderOverlay(reader, "note", restoreFocus);
    },
    onResume: () => isCurrent() && ownsDraft() && !reader._readerUiOverlay && claimNoteOverlay(),
    onSaveFailure: renderSharedConflict,
    isDirty: (value) => (!!storedDraft && storedDraft.committed !== true) || value !== initial,
    onDiscard: () => { if (isCurrent()) clearDraftIfOwned(); },
    onClosed: () => {
      scope.terminal = true;
      detachDraftListener();
      if (!modal._submitting && scopes.get(draftKey) === scope) scopes.delete(draftKey);
      if (reader._readerUiNoteModal === modal) {
        reader._readerUiNoteModal = null;
        releaseV3ReaderOverlay(reader, "note");
        // Let an intentional overlay handoff claim its owner before restoring the list.
        if (contentsReturn && !modal._backgroundSave) queueMicrotask(() => {
          if (readerIsCurrent() && !scope.superseded && v3NoteRequestIsCurrent(reader, noteRequest)
            && reader._v3ContentsOwner === contentsReturn.owner && reader._v3IntentToken === contentsReturn.intentToken
            && !reader._readerUiOverlay && !reader._readerUiCloseRequest) toggleV3ReaderContents(reader, "highlights");
        });
      }
    },
  }, { ...entry, createdAt: projection.book.annotations?.find((annotation) => annotation.annotationId === annotationId)?.createdAt });
  reader._v3Keyboard?.prepare();
  reader._readerUiNoteModal = modal;
  if (reader._readerUi) {
    if (!claimNoteOverlay()) {
      reader._readerUiNoteModal = null;
      scope.terminal = true;
      if (scopes.get(draftKey) === scope) scopes.delete(draftKey);
      modal._closeNow();
      return false;
    }
  }
  modal.open();
  renderSharedConflict();
  onInput = (event) => {
    if (event.target?.matches?.(".obe-cmt-input")) retain(event.target.value, { code: "draft" });
  };
  modal.contentEl.addEventListener("input", onInput);
  return true;
}
export function runV3SelectionAction(reader, selectionAction, addNote = false, color = "yellow") {
  if (!v3SelectionActionIsCurrent(reader, selectionAction) || selectionAction.pending
    || selectionAction.inUse || selectionAction.accepted) return Promise.resolve(false);
  selectionAction.inUse = true;
  return Promise.resolve(createV3HighlightFromSelection(reader, addNote, selectionAction, color)).finally(() => {
    selectionAction.inUse = false;
  });
}
export async function createV3HighlightFromSelection(reader, addNote = false, selectionAction = reader._v3SelectionAction, color = "yellow") {
  const session = reader._v3Session;
  if (!session || !reader._v3ActionsEnabled || !V3_HIGHLIGHT_COLORS[color]) return false;
  const hostToken = reader._v3Token;
  const generation = session.currentGeneration;
  const intentToken = makeV3IntentToken(reader);
  let captured;
  let liveSelection = null;
  if (selectionAction) {
    if (!v3SelectionActionIsCurrent(reader, selectionAction) || selectionAction.pending || !selectionAction.locator) {
      setV3ReaderStatus(reader, "Select a passage first");
      return false;
    }
    captured = { ok: true, value: selectionAction.locator };
  } else {
    liveSelection = reader.areaEl.ownerDocument.getSelection?.();
    if (!liveSelection || liveSelection.isCollapsed || !liveSelection.toString().trim() || !liveSelection.rangeCount) {
      setV3ReaderStatus(reader, "Select a passage first");
      return false;
    }
    const snapshot = v3SelectionFromRange(reader, liveSelection.getRangeAt(0).cloneRange(), "highlight");
    if (!snapshot) {
      setV3ReaderStatus(reader, "Select text within one rendered chapter");
      return false;
    }
    captured = await session.captureLocator(snapshot, g2Context("v3-selection-capture"));
  }
  if (!v3HostIsCurrent(reader, hostToken, session, generation) || !v3IntentIsCurrent(reader, intentToken)
    || selectionAction && !v3SelectionActionIsCurrent(reader, selectionAction)) return false;
  if (!captured.ok || captured.value.kind !== "epub-text" || !captured.value.payload.quote.exact.trim()) {
    setV3ReaderStatus(reader, "Could not capture highlight: {0}", captured.ok ? "empty selection" : captured.error.message || captured.error.code);
    return false;
  }
  const committed = reader._v3Projection?.book || reader._v3BookDocument;
  const queried = session.supportsBufferedWrites && committed
    ? { ok: true, value: { book: structuredClone(committed) } }
    : await session.queryBook(g2Context("v3-create-query"));
  if (!v3HostIsCurrent(reader, hostToken, session, generation) || !v3IntentIsCurrent(reader, intentToken)
    || selectionAction && !v3SelectionActionIsCurrent(reader, selectionAction)) return false;
  if (!queried.ok) {
    setV3ReaderStatus(reader, "Could not refresh highlights: {0}", queried.error.message || queried.error.code);
    return false;
  }
  const href = captured.value.payload.href;
  const selectorKey = JSON.stringify({ href, range: captured.value.payload.range, quote: captured.value.payload.quote });
  if (!reader._v3PendingCreationIds) reader._v3PendingCreationIds = new Map();
  let annotationId = reader._v3PendingCreationIds.get(selectorKey);
  if (!annotationId) {
    annotationId = crypto.randomUUID();
    reader._v3PendingCreationIds.set(selectorKey, annotationId);
  }
  const sectionIndex = reader._v3Sections.findIndex((section) => section.sourceHref === href);
  const navEntry = reader._v3NavigationEntries.find((entry) => entry.sectionIndex === sectionIndex && entry.availability === "available");
  const chapter = navEntry?.isSectionFallback && sectionIndex >= 0
    ? uiText("Section {0} (no chapter title in this book)", sectionIndex + 1) : navEntry?.label;
  const intent = { kind: "create-highlight", bookId: queried.value.book.bookId, annotationId,
    expectedRevision: queried.value.book.revision, expectedSource: queried.value.book.source,
    locator: captured.value, sectionPath: chapter ? [chapter] : [], color };
  const retry = { ...intent, addNote };
  const noteIsCurrent = () => !reader._v3Closing && reader.plugin?._dataDisposed !== true
    && v3NoteRequestOwner(reader) === reader && v3HostIsCurrent(reader, hostToken, session, generation)
    && v3IntentIsCurrent(reader, intentToken) && (!selectionAction || v3SelectionActionIsCurrent(reader, selectionAction));
  // Create may reuse another annotation ID; ownership must follow the receipt key.
  const previousRetries = addNote ? new Map(v3HighlightRetryMap(reader)) : null;
  const result = await applyV3Mutation(reader, session, intent, "v3-create-highlight", undefined,
    addNote ? noteIsCurrent : null, null, null, null, { action: selectionAction });
  if (addNote && !noteIsCurrent()) {
    if (result.ok && v3HighlightRetryMap(reader).get(result.value.annotationId) === previousRetries.get(result.value.annotationId)) {
      v3HighlightRetryMap(reader).set(result.value.annotationId, { ...retry, annotationId: result.value.annotationId,
        committedEntryHash: result.value.entryHash, retryReason: "incomplete" });
    }
    return result.ok;
  }
  if (!result.ok) {
    reader._v3PendingCreationIds.set(selectorKey, annotationId);
    retainV3HighlightRetry(reader, retry, "failed");
    return false;
  }
  reader._v3PendingCreationIds.delete(selectorKey);
  if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
  if (session.supportsBufferedWrites) {
    const selection = reader.areaEl?.ownerDocument?.getSelection?.();
    if (selection && !selection.isCollapsed && !v3NativeSelectionMatches(reader, intent.locator)) return true;
    if (selectionAction && reader._v3SelectionAction && !v3SelectionActionIsCurrent(reader, selectionAction)) return true;
  }
  if (selectionAction && v3SelectionActionIsCurrent(reader, selectionAction)) {
    liveSelection = reader.areaEl.ownerDocument.getSelection?.();
    if (liveSelection && !liveSelection.isCollapsed) liveSelection.removeAllRanges();
    closeV3HighlightPopup(reader, true);
  } else liveSelection?.removeAllRanges?.();
  const presentation = v3CurrentHighlightPresentation(reader);
  let painted = presentation?.paintedIds || new Set();
  try {
    if (!presentation && reader._v3NeedsHighlightPaint) painted = await renderV3HighlightMarks(reader, hostToken, session, generation);
  }
  catch (error) {
    console.error("GlossTrail: could not confirm new highlight rendering", error);
    clearV3PaintedHighlights(reader);
  }
  if (!v3HostIsCurrent(reader, hostToken, session, generation)) return true;
  const resultingEntry = reader._v3Projection?.entries?.find((item) => item.annotationId === result.value.annotationId);
  if (reader._v3QueryError || !resultingEntry || resultingEntry.state !== "consistent" || !painted.has(resultingEntry.annotationId)) {
    retainV3HighlightRetry(reader, retry, "incomplete");
    setV3ReaderStatus(reader, "Highlight is incomplete: the current page marker could not be confirmed");
    return false;
  }
  clearV3HighlightRetry(reader, resultingEntry.annotationId);
  if (addNote && resultingEntry.entryHash) openV3NoteEditor(reader, resultingEntry, reader._v3Projection);
  setV3ReaderStatus(reader, result.value.placement?.kind === "safe-append"
    ? "Highlight saved at the end; existing Markdown order was kept" : "Highlight saved");
  return true;
}
export function navigateV3ReaderHost(reader, direction, preserveChrome = false) {
  if (reader._v3Closing || reader._readerUiCloseRequest || reader._readerUi
    && (!reader._readerUi.canNavigate() || reader.hlPopup?.classList.contains("obe-hl-popup-on"))) return;
  const pager = reader.pager;
  if (!pager?.flow || !pager.total) return;
  const previous = pager.spread;
  // An edge hit at the book boundary is not a new navigation intent or save.
  if (direction === "prev" && previous <= 0 || direction === "next" && previous >= pager.total - 1) return;
  const record = v3NavigationRecord(reader, "page");
  let current;
  let total;
  if (pager.scrollMode) {
    suppressV3ProgrammaticScroll(reader, () => {
      [current, total] = pager.jumpTo(previous + (direction === "next" ? 1 : -1));
    });
  } else [current, total] = direction === "next" ? pager.next() : pager.prev();
  updateV3ReaderPageUI(reader, current, total);
  if (!preserveChrome) reader._readerUi?.afterPageChange(previous, current);
  if (current !== previous && record && v3NavigationRecordIsCurrent(reader, record)) {
    reader._v3LayoutNavigation = { hostToken: record.hostToken, session: record.session,
      generation: record.generation, intentToken: record.intent.intentToken, kind: "spread", spread: current };
    reader._v3StatsActivity?.();
    scheduleV3ReadingPositionSave(reader, "page", record.navigationToken, true);
    scheduleV3SemanticReturnExpiry(reader, true);
    renderV3SemanticReturn(reader);
  }
}
export function jumpV3ReaderSection(reader, sectionIndex, block, options = {}) {
  if (reader._v3Closing) return false;
  const pager = reader.pager;
  if (!pager?.flow || !Number.isSafeInteger(sectionIndex) || sectionIndex < 0) return false;
  const section = pager.flow.querySelector(`section[data-section-index="${sectionIndex}"]`);
  if (!section) return false;
  const target = section.querySelector(":is(img,h1,h2,h3,h4,h5,h6,p,ul,ol,li,pre,blockquote,div,span):not([hidden])") || section;
  const bounds = target.getBoundingClientRect();
  let spread = 0, scrollTop = null;
  if (pager.scrollMode) {
    const clip = pager.clip;
    if (!clip) return false;
    const clipBounds = clip.getBoundingClientRect();
    const top = bounds.top - clipBounds.top + clip.scrollTop;
    if (options.scrollToBoundary) {
      scrollTop = Math.max(0, Math.min(top, Math.max(0, clip.scrollHeight - clip.clientHeight)));
      spread = Math.min(pager.total - 1, Math.floor(scrollTop / Math.max(1, clip.clientHeight)));
    } else spread = Math.floor(Math.max(0, top) / Math.max(1, clip.clientHeight));
  } else {
    const flowBounds = pager.flow.getBoundingClientRect();
    const columnWidth = Math.max(1, pager.sw / (pager.cols || 1));
    spread = Math.floor(Math.max(0, bounds.left - flowBounds.left) / columnWidth / (pager.cols || 1));
  }
  const record = options.reason === null ? null : v3NavigationRecord(reader, options.reason || "toc");
  if (record) pauseV3SemanticReturnBudget(reader, record);
  const originCapture = record ? captureV3SemanticOrigin(reader) : null;
  let current;
  let total;
  suppressV3ProgrammaticScroll(reader, () => {
    if (scrollTop !== null) {
      // Chapter starts need not coincide with whole-screen buckets. Rounding
      // down can leave almost an entire previous text chapter above a thin image
      // strip. Like exact scroll locators, land immediately on the real boundary.
      pager.clip.scrollTo({ top: scrollTop, behavior: "instant" });
      pager.spread = spread;
      [current, total] = [spread, pager.total];
    } else [current, total] = pager.jumpTo(spread);
  });
  updateV3ReaderPageUI(reader, current, total);
  if (record) {
    reader._v3LayoutNavigation = { hostToken: record.hostToken, session: record.session,
      generation: record.generation, intentToken: record.intent.intentToken, kind: "section", sectionIndex };
    const destination = v3SemanticNavigationTarget(reader, reader._v3Sections?.[sectionIndex]?.sourceHref);
    invokeV3UiAction(() => originCapture.then((origin) => commitV3SemanticReturn(reader, record, origin, destination))
      .finally(() => resumeV3SemanticReturnBudget(reader, record.returnPause)));
    scheduleV3ReadingPositionSave(reader, record.reason, record.navigationToken, true);
    showV3NavigationChrome(reader, record);
  }
  return true;
}
export function v3ChapterTargetLookup(flow) {
  const sections = new Map(), targets = new Map();
  for (let el = flow.firstElementChild; el; el = el.nextElementSibling) {
    if (el.tagName !== "SECTION") continue;
    const ordinal = el.getAttribute("data-section-index");
    if (ordinal !== null && !sections.has(ordinal)) sections.set(ordinal, el);
  }
  return (index, token) => {
    const section = sections.get(String(index));
    if (!section || section.getAttribute("data-obe-id") === token) return section;
    let members = targets.get(section);
    if (!members) {
      members = new Map();
      for (const el of section.querySelectorAll("[data-obe-id]")) {
        const key = el.getAttribute("data-obe-id");
        if (!members.has(key)) members.set(key, el);
      }
      targets.set(section, members);
    }
    return members.get(token);
  };
}
export function rebuildV3ChapterProgress(reader) {
  reader._v3ChapterProgress = null;
  const pager = reader.pager;
  const session = reader._v3Session;
  const flow = pager?.flow;
  const entries = Array.isArray(reader._v3NavigationEntries)
    ? reader._v3NavigationEntries.filter((entry) => entry?.kind === "toc") : [];
  // Printed page-list entries and generated spine navigation are not chapters.
  if (!flow || pager.scrollMode || !Number.isSafeInteger(pager.total) || pager.total <= 0
    || !Number.isFinite(pager.sw) || !(pager.sw > 0) || !entries.length || entries.some((entry) => entry.isSectionFallback)
    || !v3HostIsCurrent(reader, reader._v3Token, session, session?.currentGeneration)) return;
  const targetFor = v3ChapterTargetLookup(flow), measure = measureEpubTargetSpreads(pager);
  const groups = [];
  let previous = -1;
  let unknown = false;
  for (const entry of entries) {
    let spread = null;
    if (entry?.availability === "available" && Number.isSafeInteger(entry.sectionIndex)
      && entry.sectionIndex >= 0 && entry.sectionIndex < (reader._v3Sections || []).length
      && typeof entry.targetToken === "string" && entry.targetToken) {
      spread = measure(targetFor(entry.sectionIndex, entry.targetToken));
    }
    if (spread === null) {
      // A missing boundary is not permission to silently merge two chapters.
      if (groups.length) groups[groups.length - 1].end = null;
      unknown = true;
      continue;
    }
    if (spread < previous) return; // An out-of-order TOC cannot define reliable intervals.
    const group = { start: spread, end: null };
    if (spread === previous) groups[groups.length - 1] = group;
    else {
      if (groups.length && !unknown) groups[groups.length - 1].end = spread;
      groups.push(group);
    }
    previous = spread;
    unknown = false;
  }
  if (groups.length && !unknown) groups[groups.length - 1].end = pager.total;
  reader._v3ChapterProgress = { flow, session, generation: session.currentGeneration,
    hostToken: reader._v3Token, version: reader._v3ReturnLayoutVersion, total: pager.total, groups };
}
export function v3ChapterPagesRemaining(reader) {
  const index = reader._v3ChapterProgress;
  const pager = reader.pager;
  if (!index || reader._v3Closing || reader._v3LayoutInProgress || pager?.scrollMode
    || index.flow !== pager?.flow || index.total !== pager.total
    || index.version !== reader._v3ReturnLayoutVersion
    || !v3HostIsCurrent(reader, index.hostToken, index.session, index.generation)
    || !Number.isSafeInteger(pager.spread) || pager.spread < 0 || pager.spread >= pager.total) return null;
  let low = 0, high = index.groups.length - 1, active = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.groups[mid].start <= pager.spread) { active = mid; low = mid + 1; }
    else high = mid - 1;
  }
  const end = index.groups[active]?.end;
  return Number.isSafeInteger(end) && end > pager.spread ? end - pager.spread - 1 : null;
}
export function v3ReaderTocItems(reader) {
  const targetFor = v3ChapterTargetLookup(reader.pager.flow);
  const blockIndices = new Map();
  reader.pager._blocks().forEach((block, i) => blockIndices.set(block, i));
  const entries = Array.isArray(reader._v3NavigationEntries) ? reader._v3NavigationEntries : [];
  return entries.flatMap((entry) => {
    if (typeof entry?.label !== "string" || !entry.label.trim()) return [];
    const level = Number.isSafeInteger(entry.level) && entry.level >= 0 && entry.level <= 6 ? entry.level : 0;
    const unavailable = { label: entry.label, block: null, level, availability: "missing" };
    if (entry.availability === "missing") return [unavailable];
    if (entry.availability !== "available" || typeof entry.targetToken !== "string"
      || !reader._v3Publication?.resolveNavigationTarget || !Number.isSafeInteger(entry.sectionIndex)
      || entry.sectionIndex < 0 || entry.sectionIndex >= (reader._v3Sections || []).length) return [];
    const target = targetFor(entry.sectionIndex, entry.targetToken);
    if (!target) return [unavailable];
    const blockTarget = target.closest("p,h1,h2,h3,h4") || target.querySelector("p,h1,h2,h3,h4");
    const block = blockIndices.get(blockTarget) ?? -1;
    return [{ label: entry.label, block: block >= 0 ? block : null, sectionIndex: entry.sectionIndex, level,
      ...(entry.targetToken ? { targetToken: entry.targetToken } : {}) }];
  });
}
export function buildV3ReaderTocPanel(reader, deferRows = false) {
  if (!reader.tocPan || !reader.pager?.flow) return;
  // Only scalar item data escapes the lookup, never a DOM index in a row's click handler.
  reader.tocItems = v3ReaderTocItems(reader);
  reader._tocRender = buildTocPanelFor(reader, reader.tocPan, {
    deferRows,
    measureTargets(items) {
      if (reader._v3LayoutInProgress || !reader.pager?.flow) return items.map(() => null);
      const targetFor = v3ChapterTargetLookup(reader.pager.flow), measure = measureEpubTargetSpreads(reader.pager);
      return items.map(item => item.targetToken ? measure(targetFor(item.sectionIndex, item.targetToken)) : null);
    },
    // Capture the semantic origin before hiding the panel, and keep failures inspectable.
    close: () => {},
    jump: (_block, _sectionIndex, targetToken) => invokeV3UiAction(async () => {
      const hostToken = reader._v3Token;
      const panel = reader.tocPan;
      const opening = reader._v3ContentsOpening;
      const navigation = navigateV3RuntimeTarget(reader, targetToken);
      const intentToken = reader._v3IntentToken;
      if (await navigation && reader._v3Token === hostToken && reader._v3IntentToken === intentToken
        && reader.tocPan === panel && reader.panelOpen === "toc" && reader._v3ContentsOpening === opening) closeV3ReaderPanel(reader);
    }),
  });
}
export async function repaginateV3ReaderHost(reader) {
  const token = reader._v3Token;
  const intentToken = reader._v3IntentToken || 0;
  const session = reader._v3Session;
  const generation = session?.currentGeneration;
  const pager = reader.pager;
  if (!reader._v3Sections || !reader.areaEl?.clientWidth || !pager?.flow) return;
  const layoutNavigation = reader._v3LayoutNavigation;
  const block = pager.currentBlockIndex();
  const position = pager.currentPct;
  const releaseVeil = beginV3ReaderReflowVeil(reader);
  try {
    const layout = await buildV3ReaderPages(reader, token, reader._v3Sections);
    if (!layout || token !== reader._v3Token) return;
    if (reader._v3IntentToken === intentToken && reader._v3LayoutNavigation === layoutNavigation) {
      const [, total] = layout;
      const target = Number.isSafeInteger(block) && block >= 0
        ? pager.spreadForBlock(block) : Math.round(position * Math.max(0, total - 1));
      suppressV3ProgrammaticScroll(reader, () => {
        const [current, count] = pager.jumpTo(target);
        updateV3ReaderPageUI(reader, current, count);
      });
    }
    buildV3ReaderTocPanel(reader);
    if (session && session.currentGeneration === generation) {
      await renderV3HighlightMarks(reader, token, session, generation);
    }
  } catch (error) {
    if (token !== reader._v3Token) return;
    console.error("GlossTrail: V3 reflow failed", error);
    setV3ReaderStatus(reader, "Could not reflow book");
  } finally { releaseVeil?.(); }
}
export function bindV3ReaderHostLocale(reader) {
  if (!reader._v3LocaleUnsubscribe) {
    reader._v3LocaleUnsubscribe = subscribeUiLocale(reader, () => refreshV3ReaderHostLocale(reader));
  }
  refreshV3ReaderHostLocale(reader);
}
export function buildV3ReaderPages(reader, token, sections, isCurrent = null) {
  const previous = reader._v3BuildChain || Promise.resolve();
  // Capture on enqueue, not start: navigation during an earlier queued build is newer intent too.
  const intentToken = reader._v3IntentToken || 0;
  const evidence = reader._v3OpeningEvidence;
  const build = previous.catch((error) => {
    console.error("GlossTrail: previous V3 pagination failed", error);
  }).then(async () => {
    if (token !== reader._v3Token || isCurrent && !isCurrent()) return null;
    const pager = reader.pager;
    const session = reader._v3Session;
    const generation = session?.currentGeneration;
    const previousSpread = pager.spread;
    // Footer history survives body replacement; its page label belongs to this layout version.
    reader._v3ReturnLayoutVersion = (reader._v3ReturnLayoutVersion || 0) + 1;
    reader._v3ChapterProgress = null;
    // Detach viewport-owned work before the old clip is replaced.
    reader._v3StopPlatePaint?.(); reader._v3StopPlatePaint = null;
    reader._v3ImagePlacement = null;
    reader.areaEl.empty();
    let layout;
    suppressV3ProgrammaticScroll(reader, () => {});
    reader._v3LayoutInProgress = true;
    try {
      // Rotation rebuilds the flow. Only the same hidden Android viewport may reuse
      // its fitted column height; position always comes from the live reflow anchor.
      const frame = reader._v3HiddenPageFrame;
      const keepFrame = frame && frame.session === session && frame.request === reader._v3SystemBars?.navigationTransition()
        && reader.plugin.settings.readMode !== "scroll";
      if (!keepFrame) reader._v3HiddenPageFrame = null;
      layout = await pager.build(reader.areaEl, sections, reader.plugin.settings, 0, isCurrent, keepFrame ? frame : undefined);
      if (isCurrent && !isCurrent()) return null;
      if (token === reader._v3Token) reader._readerUi?.bindClip(pager.clip);
    }
    catch (error) {
      // finally may itself throw; capture the paginator's original exception before that cleanup.
      recordV3OpeningException(reader, error, "pages", evidence);
      throw error;
    }
    finally { reader._v3LayoutInProgress = false; suppressV3ProgrammaticScroll(reader, () => {}); }
    if (token !== reader._v3Token) {
      reader.areaEl.empty();
      return null;
    }
    if (layout && pager._mobileEpubStrip && !reader._v3Closing) {
      const { clip, flow } = pager;
      reader._v3StopPlatePaint = observeVisibleEpubPlates(clip, flow, () => reader._v3Token === token
        && !reader._v3Closing && pager.clip === clip && pager.flow === flow);
    }
    reader._v3SettingsUi?.refresh();
    if (reader._readerUi && v3HostIsCurrent(reader, token, session, generation)) rebuildV3ChapterProgress(reader);
    renderV3SemanticReturn(reader);
    if (!reader._v3Closing && (reader._v3IntentToken || 0) !== intentToken && reader._v3Session === session
      && session?.currentGeneration === generation) {
      // build() initializes spread from savedSpread after its async measurement.
      // Reapply the last accepted user target on the NEW geometry, without recording/saving navigation again.
      const latest = reader._v3LayoutNavigation;
      const target = latest?.hostToken === token && latest.session === session && latest.generation === generation
        && latest.intentToken > intentToken ? latest : { kind: "spread", spread: previousSpread };
      let applied = false;
      if (target.kind === "locator") applied = applyV3LocatorResolution(reader, target.resolution, target.scrollProgress, target.terminalResume);
      else if (target.kind === "runtime-target") applied = applyV3RuntimeTarget(reader, target.sectionIndex, target.targetToken);
      else if (target.kind === "section") applied = jumpV3ReaderSection(reader, target.sectionIndex, null, { reason: null });
      if (!applied) {
        suppressV3ProgrammaticScroll(reader, () => {
          const [current, total] = pager.jumpTo(target.kind === "spread" ? target.spread : previousSpread);
          updateV3ReaderPageUI(reader, current, total);
        });
      }
      return [pager.spread, pager.total];
    }
    return layout;
  });
  reader._v3BuildChain = build;
  return build;
}
export function resolveV3ReaderLayout(reader, value, resolve, resolveRoute) {
  if (arguments.length < 3) resolve = reader._v3ResolveLayoutReady;
  if (arguments.length < 4) resolveRoute = reader._v3ResolveRouteReady;
  // An older opening may finish after a new one has installed its callbacks.
  if (reader._v3ResolveLayoutReady === resolve) reader._v3ResolveLayoutReady = null;
  if (resolve) resolve(value);
  if (reader._v3ResolveRouteReady === resolveRoute) reader._v3ResolveRouteReady = null;
  if (resolveRoute) resolveRoute(value ? reader : null);
}
export function closeOwnedV3ReaderHost(reader) {
  const plugin = reader.plugin;
  if (!plugin?._g2Readers?.has(reader)) return;
  try {
    let closing;
    if (reader instanceof Modal) {
      reader.close(); // SDK close is void and hides only this Modal, independently of its drain.
      closing = reader._v3HostClosePromise;
    } else if (reader.leaf?.view === reader && reader.leaf.view.plugin === plugin) {
      closing = reader.leaf.detach();
    } else {
      closing = reader.onClose(); // Dispose the old host without detaching its replacement.
    }
    void Promise.resolve(closing).catch((error) => {
      console.error("GlossTrail: V3 reader host cleanup failed", error);
      new Notice(uiText("Reader unavailable"));
    });
  } catch (error) {
    console.error("GlossTrail: V3 reader host cleanup failed", error);
    new Notice(uiText("Reader unavailable"));
  }
}
export function failV3ReaderOpening(reader, error, settle, backlinkScope = null) {
  settle();
  console.error("GlossTrail: V3 reader opening failed", error);
  const plugin = reader.plugin;
  const opening = plugin?._v3OrdinaryOpening;
  const ownsBacklinkTarget = backlinkScope && backlinkScope.request.reader === reader
    && reader.leaf?._v3BacklinkOpening === backlinkScope.opening
    && backlinkScope.opening.backlinkRequest.id === plugin?._v3BacklinkRequest
    && v3BacklinkRequestOwnsHost(backlinkScope.opening, backlinkScope.request);
  // A captured loader error must not close a newer operation even when it owns the same leaf.
  if (backlinkScope && !ownsBacklinkTarget) return;
  const ownsTarget = ownsBacklinkTarget || (reader instanceof Modal ? plugin?._openReaderModal === reader : reader.leaf?.view === reader
    || (opening?.request?.reader === reader && opening.target === reader.leaf));
  if (!ownsTarget || plugin?._dataDisposed) {
    closeOwnedV3ReaderHost(reader);
    return;
  }
  const evidence = reader._v3OpeningEvidence;
  const bookId = evidence?.switchRequest === reader._v3SwitchRequest ? evidence.bookId : reader._v3BookId || opening?.bookId;
  const diagnostic = plugin._v3Diagnostics?.phases?.["reader-load-result"];
  // Cleanup of an unpublished old host must not diagnose its registered same-plugin replacement.
  const replacedDiagnosticTarget = !(reader instanceof Modal) && reader.leaf?.view !== reader
    && plugin._g2Readers?.has(reader.leaf?.view);
  // Preserve the specific startup/load error already reported by this opening.
  if (!replacedDiagnosticTarget && plugin.settings?.v3DataEnabled === true && (diagnostic?.bookId !== bookId
    || (diagnostic?.code !== "failed" && diagnostic?.code !== "unavailable"))) {
    recordV3Diagnostic(plugin, { phase: "reader-load-result", code: "failed",
      operation: reader instanceof Modal ? "v3-mobile-ui" : "v3-open-host", bookId });
  }
  let loading = reader._v3Loading;
  if (!loading && (reader instanceof Modal || reader.leaf?.view === reader)) {
    // setViewState/reveal may reject after the host already finished and removed its
    // loading UI. A current concrete host still needs an actionable failure shell.
    loading = adoptV3ReaderLoading(reader, bookId, reader._v3SwitchRequest);
    if (loading) {
      const owner = loading;
      owner.task = reader._v3HostOpening;
      const settled = () => { owner.hostSettled = true; void settleV3ReaderLoadingTask(owner); };
      void Promise.resolve(owner.task).then(settled, (cause) => {
        console.error("GlossTrail: failed route host task drained", cause);
        settled();
      });
    }
  }
  if (!loading?.failureNotified) {
    new Notice(uiText("Could not display book safely"));
    if (loading) loading.failureNotified = true;
  }
  if (!(reader instanceof Modal) && reader.leaf?.view !== reader) {
    // An unpublished/evicted host has no recoverable visible shell. Drain that host
    // through its SDK cleanup without detaching the placeholder or replacement view.
    closeOwnedV3ReaderHost(reader);
    return;
  }
  failV3ReaderLoading(loading, uiText("Could not display book safely"));
  if (loading && !loading.task && !reader._v3HostOpening) {
    loading.hostSettled = true;
    void settleV3ReaderLoadingTask(loading);
  }
}
export function disposeV3ReaderSession(reader, session, operationId) {
  if (reader._v3StateCopyQuery?.session === session) {
    reader._v3StateCopyQuery.controller.abort();
    reader._v3StateCopyQuery = null;
  }
  if (reader._v3DisposingSession === session && reader._v3SessionDisposal) return reader._v3SessionDisposal;
  reader._v3DisposingSession = session;
  const ownsDiagnosticTarget = () => {
    const plugin = reader.plugin;
    if (!plugin || plugin._dataDisposed === true || plugin.settings?.v3DataEnabled !== true) return false;
    if (reader instanceof Modal) return plugin._openReaderModal === reader;
    return !reader.leaf || reader.leaf.view === reader;
  };
  const generation = session.currentGeneration;
  const startDiagnostic = { phase: "session-dispose-start", code: "closing", operation: operationId,
    bookId: session.currentBookId || reader._v3BookId, generation, sessionCurrent: session.isCurrent(generation),
    closing: reader._v3Closing };
  if (ownsDiagnosticTarget()) recordV3Diagnostic(reader.plugin, startDiagnostic);
  const disposal = Promise.resolve().then(() => session.dispose(g2Context(operationId))).then((result) => {
    const resultDiagnostic = { phase: "session-dispose-result", code: result.ok ? "ok" : result.error.code,
      operation: operationId, bookId: reader._v3BookId, generation: session.currentGeneration,
      sessionCurrent: session.isCurrent(generation), bookMatch: session.currentBookId === reader._v3BookId,
      closing: reader._v3Closing, ...(result.ok ? { disposed: true } : {}) };
    if (ownsDiagnosticTarget()) recordV3Diagnostic(reader.plugin, resultDiagnostic);
    return result;
  });
  reader._v3SessionDisposal = disposal.finally(() => {
    if (reader._v3DisposingSession === session) {
      reader._v3DisposingSession = null;
      reader._v3SessionDisposal = null;
    }
  });
  return reader._v3SessionDisposal;
}
export function canResumeV3Backlink(reader, opening) {
  const resume = opening?.resume;
  return resume?.reader === reader && v3BacklinkRequestOwnsHost(opening, resume)
    && reader.leaf.view === reader && !reader._v3Closing && !reader._v3Session;
}

export async function openV3ReaderHost(reader, bookId, expectedWorkspaceId, legacyRestore = false) {
  const fileRequest = reader._v3FileRequest;
  const scopedHost = expectedWorkspaceId === undefined ? null : {
    plugin: reader.plugin, leaf: reader.leaf, app: reader.app,
    workspace: reader.app?.workspace, vault: reader.app?.vault,
  };
  const fileIsCurrent = () => !fileRequest || v3SourceFileRequestIsCurrent(fileRequest);
  const switchIsCurrent = () => switchRequest === reader._v3SwitchRequest && fileIsCurrent();
  const backlinkOpening = reader.leaf?._v3BacklinkOpening;
  const resumingBacklink = canResumeV3Backlink(reader, backlinkOpening);
  if (reader._v3DeferredOpening?.opening === backlinkOpening && backlinkOpening?.request && !resumingBacklink) {
    // Only the captured recovery hook can continue a deferred URI's owner. An independent
    // SDK switch supersedes it; late URI failure must not clean up the new switch's Session.
    const request = backlinkOpening.backlinkRequest;
    if (reader._v3Loading?.requestId === request.id) disposeV3ReaderLoading(reader._v3Loading);
    if (reader._v3PendingBacklink === request) reader._v3PendingBacklink = null;
    if (reader.leaf?._v3PendingBacklink === request) reader.leaf._v3PendingBacklink = null;
    if (reader._v3BacklinkNavigation?.request === request) reader._v3BacklinkNavigation = null;
  }
  const previousPresentation = reader._v3PresentationReady;
  const loading = adoptV3ReaderLoading(reader, bookId, reader._v3SwitchRequest, true);
  if (!loading) return; // Obsolete hooks must not settle or rebind the active operation's promises.
  loading.scrollResumePrompt?.close();
  const switchRequest = (reader._v3SwitchRequest || 0) + 1;
  reader._v3SwitchRequest = switchRequest;
  loading.switchRequest = switchRequest;
  loading.fileRequest = fileRequest;
  loading.expectedWorkspaceId = expectedWorkspaceId;
  loading.hostSettled = false;
  loading.task = null;
  loading.hostReady = false;
  reader._v3PresentationReady = null;
  reader.plugin._v3LocalStats?.host.refresh();
  // Snapshot predecessor ownership and Promises before this opening's first await.
  // Newer openings cannot join this finite drain or introduce a mutual wait.
  const predecessorRuntime = reader.plugin._v3RuntimeState?.application;
  const predecessorService = predecessorRuntime?.readerDataService;
  const positionPredecessors = [];
  for (const predecessor of reader.plugin._g2Readers || []) {
    const origin = predecessor._v3PositionOrigin;
    if (predecessor === reader || predecessor.plugin !== reader.plugin || !origin
      || origin.plugin !== reader.plugin || origin.runtime !== predecessorRuntime || origin.service !== predecessorService
      || origin.bookId !== bookId || (predecessor._v3Session && predecessor._v3Session !== origin.session)) continue;
    if (predecessor._v3Closing && predecessor._v3HostClosePromise) positionPredecessors.push(predecessor._v3HostClosePromise);
    if (predecessor._v3PendingPositionSaves) positionPredecessors.push(predecessor._v3PendingPositionSaves);
  }
  const ordinaryOpening = reader.plugin._v3OrdinaryOpening;
  if (ordinaryOpening && ordinaryOpening.target === reader.leaf && ordinaryOpening.bookId === bookId
    && (!ordinaryOpening.request || (ordinaryOpening.request.reader === reader && ordinaryOpening.request.switchRequest === null))) {
    ordinaryOpening.request = { reader, switchRequest, routeToken: ordinaryOpening.routeToken };
  }
  const routeOwner = reader.leaf?._v3RouteOwner;
  if (routeOwner?.plugin === reader.plugin && !routeOwner.retired
    && (routeOwner.kind === "backlink" && backlinkOpening?.routeToken === routeOwner.token
      || ordinaryOpening?.request?.reader === reader && ordinaryOpening.routeToken === routeOwner.token)) {
    reader._v3RouteOwner = routeOwner;
  }
  const bindBacklink = backlinkOpening?.bookId === bookId && backlinkOpening.target === reader.leaf
    && backlinkOpening.plugin === reader.plugin && backlinkOpening.backlinkRequest.id === reader.plugin._v3BacklinkRequest
    && (!backlinkOpening.request || resumingBacklink);
  if (resumingBacklink) backlinkOpening.resume = null;
  reader._v3DeferredOpening = null;
  reader._v3ResolveLayoutReady?.(null);
  if (reader._readerUi) {
    reader._readerUiCloseRequest = null;
    const overlay = reader._readerUiOverlay;
    reader._readerUiOverlay = null;
    if (overlay) { reader._readerUi.releaseOverlay(overlay.id, false); overlay.forceClose(); }
    reader._readerUi.closeMenu();
    reader._readerUi.setClosing(false);
    reader._readerUi.setVisible(true);
  }
  let resolveLayout;
  reader._v3LayoutReady = new Promise((resolve) => { resolveLayout = resolve; reader._v3ResolveLayoutReady = resolve; });
  const resolveRoute = reader._v3ResolveRouteReady;
  const settleLayout = (value) => resolveV3ReaderLayout(reader, value, resolveLayout, resolveRoute);
  let backlinkBinding;
  if (bindBacklink) {
    backlinkBinding = Object.freeze({ reader, bookId, readerBookId: reader._v3BookId,
      switchRequest, token: reader._v3Token, layout: reader._v3LayoutReady, resolveLayout, resolveRoute });
    backlinkOpening.request = backlinkBinding;
  }
  if (adoptV3ReaderLoading(reader, bookId, switchRequest) !== loading) { settleLayout(null); return; }
  const isCurrentTarget = () => {
    const plugin = reader.plugin;
    const owner = plugin?.app?.plugins?.plugins?.["glosstrail"];
    if (!plugin || plugin._dataDisposed === true || plugin.settings?.v3DataEnabled !== true
      || (owner && owner !== plugin) || reader._v3BookId !== bookId) return false;
    if (reader instanceof Modal) return plugin._openReaderModal === reader;
    return !reader.leaf || reader.leaf.view === reader;
  };
  const evidence = beginV3OpeningEvidence(reader, bookId);
  if (evidence) evidence.preparing = true;
  let failureSite = "host-prepare";
  let verifiedRuntime;
  const workspaceIsCurrent = () => !scopedHost || reader.plugin === scopedHost.plugin
    && reader.app === scopedHost.app && reader.plugin.app === scopedHost.app && reader.leaf === scopedHost.leaf
    && reader.app?.workspace === scopedHost.workspace && reader.app?.vault === scopedHost.vault
    && (verifiedRuntime === undefined || reader.plugin._v3RuntimeState === verifiedRuntime.state
      && verifiedRuntime.state?.application === verifiedRuntime.runtime
      && verifiedRuntime.runtime?.readerDataService === verifiedRuntime.service
      && verifiedV3ReaderWorkspaceId(reader.plugin) === expectedWorkspaceId);
  if (isCurrentTarget()) recordV3Diagnostic(reader.plugin, { phase: "reader-load-result", code: "started",
    operation: "v3-open-host", bookId });
  try {
  const predecessorSession = reader._v3Session, predecessorBookId = predecessorSession?.currentBookId;
  const hasUnsettledPredecessor = () => predecessorSession?.hasUnsettledBookResponsibility(predecessorBookId) === true;
  const refuseSwitch = () => {
    reader._v3BookId = predecessorBookId;
    reader._v3PresentationReady = previousPresentation;
    disposeV3ReaderLoading(loading);
    setV3ReaderStatus(reader, "Could not close the book: pending changes were not saved. Retry or continue reading.");
    settleLayout(null);
  };
  if (hasUnsettledPredecessor()) { refuseSwitch(); return; }
  const highlightDrain = predecessorSession?.hasPendingHighlightActions
    ? predecessorSession.flushPendingWrites(g2Context("v3-host-switch-highlight-flush")) : null;
  if (predecessorSession?.supportsBufferedWrites && (highlightDrain || predecessorSession.pendingWrites.length
    || fileRequest && (predecessorSession.readingStateDraft || reader._v3BufferedPositionCommits?.size)
    || !v3PositionAttemptSettled(reader._v3PositionAttempt))) {
    await reader._v3PendingPositionSaves;
    if (!switchIsCurrent()) { settleLayout(null); return; }
    const highlightResult = highlightDrain && await highlightDrain;
    const flushed = highlightResult?.ok === false ? highlightResult
      : await predecessorSession.flushReadingState(g2Context("v3-host-switch-flush"));
    if (!switchIsCurrent()) { settleLayout(null); return; }
    if (!flushed.ok || predecessorSession.hasPendingHighlightActions || predecessorSession.pendingWrites.length
      || predecessorSession.readingStateDraft || hasUnsettledPredecessor()) {
      // Do not dispose the prior handle or replace its visible content on an
      // ordinary switch whose accepted changes could not be committed.
      refuseSwitch(); return;
    }
  }
  // Preserve the existing finite joins, but finish them before dismantling the old UI.
  try { if (reader._v3PendingPositionSaves) await reader._v3PendingPositionSaves; }
  catch (error) { console.error("GlossTrail: pending reading-position capture failed", error); }
  if (!switchIsCurrent()) { settleLayout(null); return; }
  if (hasUnsettledPredecessor()) { refuseSwitch(); return; }
  try { if (reader._v3SessionDisposal) await reader._v3SessionDisposal; }
  catch (error) { console.error("GlossTrail: previous V3 session disposal failed", error); }
  if (!switchIsCurrent()) { settleLayout(null); return; }
  if (hasUnsettledPredecessor()) { refuseSwitch(); return; }
  reader._hideHlPopup?.();
  clearFoundIn(reader);
  clearV3SemanticReturn(reader);
  if (!reader.areaEl || !reader.hlPopup) throw new Error("Original Reader UI must be opened before V3 data loading");
  reader._v3Mobile = reader instanceof Modal;
  if (reader._v3Status?.parentElement !== reader.contentEl) reader._v3Status = reader.contentEl.createDiv("obe-reader-status");
  reader._v3Status.setAttribute("role", "status");
  reader._v3Status.setAttribute("aria-live", "polite");
  window.clearTimeout(reader._resizeTimer);
  reader._resizeTimer = null;
  reader._settleResizeRelayoutRequest?.(reader._resizeRelayoutRequest);
  reader._v3Closing = true;
  reader._v3BackgroundWriteCleanup?.();
  reader._v3BackgroundWriteCleanup = null;
  cancelV3ProjectionRefresh(reader);
  reader._v3ActionsEnabled = false;
  reader.areaEl?.addClass("obe-v3-closing");
  updateV3SelectionActions(reader);
  reader._v3BookUnsubscribe?.();
  reader._v3BookUnsubscribe = null;
  reader._v3ResizeObs?.disconnect();
  reader._v3ResizeObs = null;
  window.clearTimeout(reader._v3ResizeTimer);
  // nextV3ReaderToken advances synchronously before popup cleanup can throw. Bind only that
  // exact planned token beforehand, so a prepare exception cannot adopt an unrelated late token.
  if (evidence) evidence.token = (Number.isSafeInteger(reader._v3Token) ? reader._v3Token : 0) + 1;
  loading.token = (Number.isSafeInteger(reader._v3Token) ? reader._v3Token : 0) + 1;
  const token = nextV3ReaderToken(reader);
  if (evidence) evidence.token = token;
  if (reader._v3Session) {
    const previous = reader._v3Session;
    const closed = await disposeV3ReaderSession(reader, previous, "v3-switch");
    if (!switchIsCurrent()) { settleLayout(null); return; }
    if (!closed.ok) {
      console.error("GlossTrail: V3 close failed", closed.error);
      const draft = previous.readingStateDraft;
      if (draft) retainV3Draft(reader, { ...draft, kind: "reading-state", error: closed.error.code });
    }
    if (reader._v3Session === previous) reader._v3Session = null;
    if (hasUnsettledPredecessor()) {
      // A failure recorded during disposal cannot restore an already-closed handle,
      // but must not publish the replacement as a successful switch either.
      reader._v3BookId = predecessorBookId;
      reader._v3PresentationReady = null;
      disposeV3ReaderLoading(loading);
      setV3ReaderStatus(reader, "Could not close the book: pending changes were not saved. Retry or continue reading.");
      settleLayout(null); return;
    }
  }
  if (switchRequest !== reader._v3SwitchRequest) return;
  if (token !== reader._v3Token) { settleLayout(null); return; }
  reader._v3BookId = bookId;
  if (reader.leaf) {
    // A new URI is an in-flight operation until the source is verified. It
    // must not become a saved tab merely by entering an asynchronous drain.
    reader._v3ReaderViewState = expectedWorkspaceId !== undefined && !backlinkBinding
      ? Object.freeze({ bookId, workspaceId: expectedWorkspaceId })
      : legacyRestore && isStableId(bookId) ? Object.freeze({ bookId }) : null;
  }
  reader._v3Closing = false;
  if (evidence) evidence.preparing = false;
  if (backlinkBinding && backlinkOpening.request === backlinkBinding) {
    // Only this captured hook may finalize its token, or the explicitly authorized recovery hook.
    backlinkBinding = Object.freeze({ ...backlinkBinding, readerBookId: bookId, token });
    backlinkOpening.request = backlinkBinding;
  }
  const isCurrentOpening = (expectedSession) => token === reader._v3Token
    && switchIsCurrent() && reader._v3Closing !== true && isCurrentTarget()
    && workspaceIsCurrent()
    && (expectedSession === undefined || reader._v3Session === expectedSession);
  reader.areaEl?.removeClass("obe-v3-closing");
  reader._v3BookTitle = "";
  reader._v3Projection = null;
  reader._v3BookDocument = null;
  reader._v3Publication = null;
  reader._v3QueryError = null;
  reader._v3ActionsEnabled = false;
  reader._v3IntentToken = (reader._v3IntentToken || 0) + 1;
  reader._v3ProjectionRequest = 0;
  refreshV3ReaderHostLocale(reader);
  updateV3SelectionActions(reader);
  setV3ReaderStatus(reader, "Opening book…");
  const openingStatusKey = reader._v3StatusKey;
  const openingStatusArgs = reader._v3StatusArgs;
  reader.areaEl.empty();
  reader._v3Sections = null;
  reader._v3TocPanel?.empty();
  reader._v3NavigationEntries = [];
  reader.tocItems = [];
  closeV3ReaderPanel(reader);
  failureSite = "startup";
  const startup = reader.plugin._v3Startup;
  try {
    if (startup) {
      if (isCurrentOpening()) recordV3Diagnostic(reader.plugin, { phase: "reader-load-result", code: "started",
        operation: "v3-startup", bookId });
      await startup;
    }
  } catch (error) {
    recordV3OpeningException(reader, error, failureSite, evidence);
    if (isCurrentOpening()) {
      const diagnostic = { phase: "reader-load-result", code: "failed", operation: "v3-startup", bookId };
      recordV3Diagnostic(reader.plugin, diagnostic);
      console.error("GlossTrail: V3 startup failed", error);
      setV3ReaderStatus(reader, "Reader unavailable");
      settleLayout(null);
      if (reader.plugin._v3StartupFailureReported === startup) {
        // The startup boundary already notified this exact failure; retain its loading error shell.
        failV3ReaderLoading(loading, uiText("Reader unavailable"));
        return;
      }
      throw error;
    }
    settleLayout(null);
    return;
  }
  if (!isCurrentOpening()) {
    const opening = reader.plugin._v3OrdinaryOpening;
    const ordinaryDeferred = opening && reader.leaf && !reader._v3PendingBacklink && !reader.leaf._v3PendingBacklink
      && opening === ordinaryOpening && opening.target === reader.leaf && opening.bookId === bookId
      && opening.request?.reader === reader && opening.request.switchRequest === switchRequest;
    const backlinkDeferred = backlinkOpening && reader.leaf?._v3BacklinkOpening === backlinkOpening
      && backlinkOpening.target === reader.leaf && backlinkOpening.bookId === bookId
      && backlinkOpening.backlinkRequest.id === reader.plugin._v3BacklinkRequest
      && (reader._v3PendingBacklink || reader.leaf._v3PendingBacklink) === backlinkOpening.backlinkRequest
      && backlinkOpening.request?.reader === reader && backlinkOpening.request.switchRequest === switchRequest;
    if (!(reader instanceof Modal) && reader.leaf && reader.leaf.view !== reader
      && reader.plugin._dataDisposed !== true && reader.plugin.settings?.v3DataEnabled === true
      && reader.plugin._v3RuntimeState?.enabled === true && reader._v3BookId === bookId
      && token === reader._v3Token && switchRequest === reader._v3SwitchRequest
      && !reader._v3Closing && !reader._v3Session && (ordinaryDeferred || backlinkDeferred)
      && (!reader.leaf.view?.plugin || reader.leaf.view.plugin === reader.plugin)) {
      reader._v3DeferredOpening = { opening: backlinkDeferred ? backlinkOpening : opening,
        bookId, switchRequest, token, layout: reader._v3LayoutReady };
    } else settleLayout(null);
    return;
  }
  const runtimePlugin = reader.plugin;
  const runtimeState = runtimePlugin._v3RuntimeState;
  const runtime = runtimeState?.application;
  const runtimeService = runtime?.readerDataService;
  const workspaceId = verifiedV3ReaderWorkspaceId(runtimePlugin);
  if (expectedWorkspaceId !== undefined && workspaceId !== expectedWorkspaceId) {
    // A failed layout restore has no authority to retry as a plain book ID.
    disposeV3ReaderLoading(loading);
    setV3ReaderStatus(reader, SAVED_READER_WORKSPACE_UNAVAILABLE);
    settleLayout(null);
    return;
  }
  if (expectedWorkspaceId !== undefined) verifiedRuntime = { state: runtimeState, runtime, service: runtimeService };
  if (!runtime || reader.plugin.settings.v3DataEnabled !== true) {
    if (isCurrentOpening()) {
      if (reader.plugin.settings.v3DataEnabled === true) {
        recordV3Diagnostic(reader.plugin, { phase: "reader-load-result", code: "unavailable",
          operation: "v3-runtime", bookId });
      }
      setV3ReaderStatus(reader, "Reader unavailable");
      failV3ReaderLoading(loading, uiText("Reader unavailable"));
      settleLayout(null);
    }
    return;
  }
  if (legacyRestore && expectedWorkspaceId === undefined) {
    disposeV3ReaderLoading(loading);
    confirmV3SavedReaderLibrary(reader, bookId, workspaceId);
    settleLayout(null);
    return;
  }
  // Retrying an intentional route must keep the library that accepted it.
  if (workspaceId) loading.expectedWorkspaceId = workspaceId;
  loading.runtime = runtimeState;
  loading.scopeIsCurrent = scopedHost ? workspaceIsCurrent : null;
  showV3ReaderLoadingCover(loading);
  // Capture only existing same-book predecessors, never this opening or future
  // work. Service queues cannot order a locator capture that has not enqueued yet.
  if (positionPredecessors.length && predecessorRuntime === runtime && predecessorService === runtimeService) {
    failureSite = "position-predecessor";
    await Promise.all(positionPredecessors);
    if (!isCurrentOpening() || runtimePlugin._v3RuntimeState !== runtimeState
      || runtimeState.application !== runtime || runtime.readerDataService !== runtimeService) {
      settleLayout(null);
      return;
    }
  }
  // A link can lose ownership while awaiting startup or the preceding
  // Reader's position save. Recheck at the last boundary before Session I/O.
  if (backlinkBinding && (backlinkOpening.backlinkRequest.id !== runtimePlugin._v3BacklinkRequest
    || reader.leaf?._v3BacklinkOpening !== backlinkOpening || reader.leaf._v3RouteOwner !== routeOwner
    || routeOwner?.retired || backlinkOpening.request !== backlinkBinding
    || backlinkOpening.runtime !== runtimeState || backlinkOpening.application !== runtime
    || backlinkOpening.service !== runtimeService)) {
    disposeV3ReaderLoading(loading);
    settleLayout(null);
    return;
  }
  let session;
  failureSite = "session-create";
  try { session = new V3ReaderSession(runtime); }
  catch (error) {
    recordV3OpeningException(reader, error, failureSite, evidence);
    if (isCurrentOpening()) {
      const diagnostic = { phase: "reader-load-result", code: "failed", operation: "v3-session", bookId };
      recordV3Diagnostic(reader.plugin, diagnostic);
      console.error("GlossTrail: V3 reader session setup failed", diagnostic);
      setV3ReaderStatus(reader, "Could not open book: {0}", "failed");
      settleLayout(null);
    }
    throw error;
  }
  reader._v3Session = session;
  loading.session = session;
  reader._v3PositionOrigin = Object.freeze({ plugin: runtimePlugin, runtime, service: runtimeService, session,
    hostToken: token, bookId, workspaceId });
  if (evidence) evidence.session = session;
  const loadStart = { phase: "reader-load-result", code: "started", operation: "v3-open", bookId,
    generation: session.currentGeneration, sessionCurrent: session.isCurrent(session.currentGeneration),
    bookMatch: session.currentBookId === bookId, closing: reader._v3Closing };
  if (isCurrentOpening(session)) recordV3Diagnostic(reader.plugin, loadStart);
  let opened;
  failureSite = "session-load";
  try {
    const context = g2Context("v3-open");
    const opening = loading.requestId !== undefined && !loading.showingCover
      ? session.load(bookId, context, { onLoadingCover: src => {
        if (v3ReaderLoadingIsCurrent(loading)) loading.ui.setCover(src);
      } })
      : session.load(bookId, context);
    const backlinkRequest = reader._v3PendingBacklink || reader.leaf?._v3PendingBacklink;
    if (backlinkRequest?.bookId === bookId && backlinkRequest.id === reader.plugin._v3BacklinkRequest) {
      prepareV3BacklinkNavigation(reader, backlinkRequest);
    }
    opened = await opening;
  } catch (error) {
    recordV3OpeningException(reader, error, failureSite, evidence);
    if (isCurrentOpening(session)) {
      const diagnostic = { phase: "reader-load-result", code: "failed", operation: "v3-open", bookId,
        generation: session.currentGeneration, sessionCurrent: session.isCurrent(session.currentGeneration),
        bookMatch: session.currentBookId === bookId, closing: reader._v3Closing };
      if (isCurrentOpening(session)) recordV3Diagnostic(reader.plugin, diagnostic);
      console.error("GlossTrail: V3 EPUB open failed", diagnostic);
      setV3ReaderStatus(reader, "Could not open book: {0}", "failed");
      settleLayout(null);
    }
    throw error;
  }
  if (!isCurrentOpening(session)) return;
  if (!opened.ok) {
    const diagnostic = { phase: "reader-load-result", code: opened.error.code, operation: "v3-open",
      bookId, generation: session.currentGeneration, sessionCurrent: session.isCurrent(session.currentGeneration),
      bookMatch: session.currentBookId === bookId, closing: reader._v3Closing };
    if (isCurrentOpening(session)) recordV3Diagnostic(reader.plugin, diagnostic);
    console.error("GlossTrail: V3 EPUB open failed", diagnostic);
    loading.generation = session.currentGeneration;
    const sourceMissing = opened.error.code === "missing" && await showV3ReaderMissingSource(loading);
    if (!isCurrentOpening(session)) return;
    if (sourceMissing) setV3ReaderStatus(reader, "The original book file is missing. Your reading assets were kept; you can still use available Markdown notes.");
    else {
      setV3ReaderStatus(reader, "Could not open book: {0}", opened.error.code);
      failV3ReaderLoading(loading, uiText("Could not open book: {0}", opened.error.code));
    }
    settleLayout(null);
    return;
  }
  if (fileRequest && `${fileRequest.workspaceRoot}/${opened.value.data.source?.path}` !== fileRequest.path) {
    setV3ReaderStatus(reader, "This EPUB could not be matched to one imported book. Import it explicitly from Library.");
    failV3ReaderLoading(loading, uiText("This EPUB could not be matched to one imported book. Import it explicitly from Library."));
    settleLayout(null);
    return;
  }
  if (reader.leaf && workspaceId && isStableId(bookId) && runtimePlugin._v3RuntimeState === runtimeState
    && verifiedV3ReaderWorkspaceId(runtimePlugin) === workspaceId) {
    reader._v3ReaderViewState = Object.freeze({ bookId, workspaceId });
  }
  loading.generation = session.currentGeneration;
  const loadDiagnostic = { phase: "reader-load-result", code: "ok", operation: "v3-open",
    bookId, generation: session.currentGeneration, sessionCurrent: session.isCurrent(session.currentGeneration),
    bookMatch: session.currentBookId === bookId, entryCount: opened.value.data.annotations.length, sourceOpen: true };
  if (isCurrentOpening(session)) recordV3Diagnostic(reader.plugin, loadDiagnostic);
  failureSite = "publication-content";
  try {
    const sections = opened.value.publication.content?.();
    if (!sections) throw new Error("EPUB content capability unavailable");
    reader._v3Publication = opened.value.publication;
    reader._v3BookDocument = opened.value.data;
    reader._v3BookTitle = opened.value.data.metadata.title;
    if (v3ReaderLoadingIsCurrent(loading)) loading.ui.setTitle(reader._v3BookTitle);
    reader.ext = opened.value.publication.metadata().format;
    refreshV3ReaderHostLocale(reader);
    const entries = opened.value.publication.navigation().entries;
    reader._v3NavigationEntries = entries;
    reader._v3Sections = sections;
    failureSite = "pages";
    // A saved tab can lose its workspace during rendering or the first query.
    // Both operations must recheck ownership before publishing their own results.
    const initialIsCurrent = fileRequest || scopedHost ? () => isCurrentOpening(session) : null;
    const initialLayout = await buildV3ReaderPages(reader, token, sections, initialIsCurrent);
    if (!initialLayout || !isCurrentOpening(session)) {
      if (switchRequest === reader._v3SwitchRequest) settleLayout(null);
      return;
    }
    // buildDOM may have installed against a null/previous session, and token
    // advancement disposed that owner. Rebind only after load advanced the
    // generation and the first build created the actual clip, before exposing UI.
    if (reader._readerUi) installV3ReaderKeyboard(reader)?.prepare();
    // The completed build already applies its initial position or newer in-flight navigation.
    failureSite = "page-ui-toc";
    reader._laidOutWidth = reader.pager.builtWidth || reader.areaEl.clientWidth;
    updateV3ReaderPageUI(reader, initialLayout[0], initialLayout[1]);
    buildV3ReaderTocPanel(reader, !!reader._readerUi && reader.panelOpen !== "toc");
    const layoutReady = { bookId, hostToken: token, session, generation: opened.value.generation,
      publication: opened.value.publication, sections };
    settleLayout(layoutReady);
    failureSite = "book-subscribe";
    const recoveryRuntimeIsCurrent = () => workspaceIsCurrent() && reader.plugin === runtimePlugin && runtimePlugin._dataDisposed !== true
      && runtimePlugin.settings.v3DataEnabled === true && runtimePlugin._v3RuntimeState === runtimeState
      && runtimeState.enabled === true && runtimeState.application === runtime && runtime.readerDataService === runtimeService;
    const subscription = session.subscribeBook((notification) => {
      if (reader._v3Token !== token || reader._v3Session !== session) return;
      // Same-runtime mutations keep their normal refresh; a revoked U7 origin cannot regain UI ownership after cleanup.
      const continuationIsCurrent = reader._v3RecoverySubscriptionToken === token ? recoveryRuntimeIsCurrent
        : scopedHost ? workspaceIsCurrent : null;
      if (continuationIsCurrent && !continuationIsCurrent()) return;
      if (notification.payload.kind === "missing" && notification.payload.reason === "unsupported-path") {
        reader._v3NoteExternalIssue = { bookId, reason: "unsupported-path" };
      } else if (notification.payload.kind === "external-file-rejected") {
        reader._v3ExternalFileErrorField = notification.payload.field;
        if (notification.payload.field === "note") {
          const reason = notification.payload.reason === "unsupported-path" ? "unsupported-path" : "unverified";
          reader._v3NoteExternalIssue = { bookId, reason };
          setV3ReaderStatus(reader, V3_NOTE_STATUS_KEYS[reason]);
        } else setV3ReaderStatus(reader, V3_EXTERNAL_FILE_ERROR_STATUS,
          typeof notification.payload.code === "string" ? notification.payload.code : "failed");
      } else if (notification.payload.kind === "source-verified" && reader._v3ExternalFileErrorField === "source") {
        reader._v3ExternalFileErrorField = null;
        if (reader._v3StatusKey === V3_EXTERNAL_FILE_ERROR_STATUS) {
          reader._v3Status.hidden = true;
          reader._v3StatusUntil = 0;
          reader._v3StatusKey = null;
          reader._v3StatusArgs = [];
        }
      }
      const coverage = notification.payload.kind === "refreshed" && isProjectionCoverageV1(notification.payload.coverage)
        ? notification.payload.coverage : null;
      const displayed = v3CurrentHighlightPresentation(reader);
      if (coverage && displayed && sameProjectionCoverage(displayed.projection.coverage, coverage)) return;
      const version = reader._v3HighlightNotificationVersion || 0;
      reader._v3HighlightNotificationCoverage = reader._v3HighlightPaintProof?.notificationVersion === version
        ? coverage : sameProjectionCoverage(reader._v3HighlightNotificationCoverage, coverage) ? coverage : null;
      reader._v3HighlightNotificationVersion = version + 1;
      const mutationState = reader._v3MutationStates?.get(session);
      if (mutationState?.depth > 0) {
        queueV3ProjectionRefresh(mutationState, notification);
        return;
      }
      if (mutationState?.pendingRecoveryDepth > 0) return;
      void refreshV3BookProjection(reader, token, session, continuationIsCurrent);
    }, g2Context("v3-book-subscribe"));
    if (subscription.ok) reader._v3BookUnsubscribe = subscription.value;
    installV3BufferedWriteLifecycle(reader, session);
    if (!subscription.ok && subscription.error.code !== "unsupported") {
      console.error("GlossTrail: V3 BookNotes subscription failed", subscription.error);
      setV3ReaderStatus(reader, "Could not watch book notes: {0}", subscription.error.message || subscription.error.code);
    }
    failureSite = "projection";
    await refreshV3BookProjection(reader, token, session, initialIsCurrent);
    if (!isCurrentOpening(session)) return;
    failureSite = "restore";
    const copyCheck = v3BeginStateCopyCanonicalCheck(reader);
    const restoreIntent = reader._v3IntentToken;
    const restored = await session.restoreReadingState(g2Context("v3-state-restore"), { layoutReady: true });
    if (!isCurrentOpening(session)) return;
    if (!restored.ok) v3ObserveStateCopyCanonicalResult(reader, restored, copyCheck);
    else if (restored.value.copyProtection) {
      const protection = restored.value.copyProtection;
      v3ObserveStateCopyCanonicalResult(reader, { ok: false, error: {
        code: protection.reason === "canonical-missing" ? "conflict" : protection.originalError.code,
        retryable: protection.originalError.retryable,
        ...(protection.originalError.userAction === undefined ? {} : { userAction: protection.originalError.userAction }),
        ...(protection.originalError.message === undefined ? {} : { message: protection.originalError.message }),
        cause: protection,
      } }, copyCheck);
    } else if (restored.value.state) v3ObserveStateCopyCanonicalResult(reader, { ok: true, value: restored.value.state }, copyCheck);
    void refreshV3ReadingStateCopies(reader);
    if (restored.ok && restored.value.kind === "resolved-resume" && restored.value.resolution.payload?.image
      && session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken) && reader._v3IntentToken === restoreIntent) {
      const waiting = waitForEpubImagePosition(reader.pager?.flow, reader._v3Sections, restored.value.resolution.payload);
      if (waiting) {
        await waiting;
        if (!isCurrentOpening(session)) return;
      }
    }
    if (!restored.ok) {
      if (restored.error.code !== "stale" && reader._v3IntentToken === restoreIntent && recoveryRuntimeIsCurrent()
        && reader._v3StatusKey === openingStatusKey && reader._v3StatusArgs === openingStatusArgs) {
        setV3ReaderStatus(reader, "Saved reading position is unavailable");
      }
    } else if (session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken)
      && reader._v3IntentToken === restoreIntent
      && ![reader._v3PendingBacklink, reader.leaf?._v3PendingBacklink, reader._v3BacklinkNavigation?.request]
        .some((request) => request?.bookId === bookId && request.id === reader.plugin._v3BacklinkRequest)) {
      // A backlink may resolve before OR after restore starts. Its explicit target always outranks resume.
      if (restored.value.kind === "resume-unavailable") {
        const continued = await confirmV3ResumeUnavailable(reader, session, restored.value,
          { hostToken: token, switchRequest, bookId, intentToken: restoreIntent });
        if (!continued || !isCurrentOpening(session)) return;
      } else if (restored.value.kind === "resolved-resume") {
        const scrollProgress = restored.value.state.portableView?.readingMode === "scroll"
          ? restored.value.state.resume?.progress : undefined;
        const { terminalResume, legacyScrollPoint } = restored.value;
        let resolution = restored.value.resolution;
        if (legacyScrollPoint && reader.pager?.scrollMode) {
          const accepted = await confirmLegacyScrollPoint(reader, loading);
          if (loading.disposed || reader._v3Loading !== loading || !isCurrentOpening(session)) return;
          if (accepted && session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken)
            && reader._v3IntentToken === restoreIntent
            && ![reader._v3PendingBacklink, reader.leaf?._v3PendingBacklink, reader._v3BacklinkNavigation?.request]
              .some(request => request?.bookId === bookId && request.id === reader.plugin._v3BacklinkRequest)) {
            const { locator, sectionIndex } = legacyScrollPoint;
            const { href, range } = locator.payload;
            resolution = { status: "approximate", reason: "confirmed-scroll-resume", payload: {
              bookId, generation: restored.value.generation, sectionIndex, href, start: range.start, end: range.end, locator,
            } };
          }
        }
        if (!applyV3LocatorResolution(reader, resolution, scrollProgress, terminalResume)) {
          // Failure, like success, may report only against this opening's feedback receipt.
          if (isCurrentOpening(session) && recoveryRuntimeIsCurrent()
            && v3HostIsCurrent(reader, token, session, restored.value.generation)
            && session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken)
            && reader._v3IntentToken === restoreIntent && v3NoteRequestOwner(reader) === reader
            && ![reader._v3PendingBacklink, reader.leaf?._v3PendingBacklink, reader._v3BacklinkNavigation?.request]
              .some(request => request?.bookId === bookId && request.id === reader.plugin._v3BacklinkRequest)
            && reader._v3StatusKey === openingStatusKey && reader._v3StatusArgs === openingStatusArgs) {
            setV3ReaderStatus(reader, "Saved reading position is unavailable");
          }
        } else {
          // Resume is not a new user navigation, but it supersedes a resize's
          // pre-restore page snapshot in this same intent.
          reader._v3LayoutNavigation = { hostToken: token, session, generation: session.currentGeneration,
            intentToken: restoreIntent, kind: "locator", resolution, scrollProgress, terminalResume,
            ...(resolution.reason === "confirmed-scroll-resume" && Platform.isAndroidApp
              ? { confirmedScrollResume: { awaitingInput: true, restoreTimer: reader._v3ProgrammaticScrollTimer } } : {}) };
          // This legacy marker identifies only a chapter, not a particular image
          // or image-internal point. Warn on the successful opening receipt only:
          // generic locator application also runs during reflow and Return. An
          // async restore (or synchronous jump callback) must not steal newer feedback.
          if (resolution.status === "approximate" && resolution.reason === "image-only-chapter-resume"
            && resolution.payload?.scope === "chapter" && isCurrentOpening(session) && recoveryRuntimeIsCurrent()
            && v3HostIsCurrent(reader, token, session, restored.value.generation)
            && session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken)
            && reader._v3IntentToken === restoreIntent && v3NoteRequestOwner(reader) === reader
            && ![reader._v3PendingBacklink, reader.leaf?._v3PendingBacklink, reader._v3BacklinkNavigation?.request]
              .some(request => request?.bookId === bookId && request.id === reader.plugin._v3BacklinkRequest)
            && reader._v3StatusKey === openingStatusKey && reader._v3StatusArgs === openingStatusArgs) {
            if (!v3ImageChapterFullyVisible(reader.pager, resolution.payload.sectionIndex)) {
              setV3ReaderStatus(reader, "Returned to the start of the image chapter.");
            }
          }
        }
      }
    }
    if (reader._v3StatusKey === "Opening book…" || reader._v3StatusKey === "Read-only book; position is not saved.") {
      reader._v3Status.hidden = true;
      reader._v3StatusUntil = 0;
    }
    if (reader._v3Mobile) {
      failureSite = "mobile-resize-setup";
      const resizeArea = reader.areaEl;
      const resizeGeneration = session.currentGeneration;
      const ownsResize = () => isCurrentOpening(session) && session.isCurrent(resizeGeneration)
        && reader.areaEl === resizeArea && resizeArea.isConnected;
      let checkedSystemBarsHide = null;
      let preservedPage = null;
      reader._v3KeyboardResize = () => {
        if (!ownsResize() || reader._v3Keyboard?.blocksResize()) return;
        window.clearTimeout(reader._rsT);
        if (!reader._v3LoadingResizeRequest?.loadingRunning) reader._v3LoadingResizeRequest?.settleLoading?.();
        const request = {};
        trackV3ReaderLoadingLayout(reader, request);
        reader._v3LoadingResizeRequest = request;
        let resizeTimer;
        resizeTimer = window.setTimeout(() => {
          if (reader._rsT === resizeTimer) reader._rsT = null;
          request.loadingRunning = true;
          invokeV3UiAction(async () => {
            try {
              if (!ownsResize() || !readerContentReady(reader) || reader._v3Keyboard?.blocksResize()) return;
              const width = resizeArea.clientWidth, height = resizeArea.clientHeight;
              if (!width || !height) return;
              const pager = reader.pager;
              const widthChanged = Math.abs(width - pager.builtWidth) >= 8;
              const heightDelta = height - pager.builtHeight;
              const heightChanged = pager.builtHeight > 0 && Math.abs(heightDelta) >= 8;
              const transition = Platform.isAndroidApp === true && !pager.scrollMode
                ? reader._v3SystemBars?.navigationTransition() : null;
              const hideRequest = transition?.phase === "hide" ? transition : null;
              const frame = reader._v3HiddenPageFrame;
              if (frame && frame.request !== hideRequest) reader._v3HiddenPageFrame = null;
              // Android system bars can enlarge the clip while the mounted columns still fit.
              // Keep the existing pagination during the small expansion and its reversal.
              // Outside that transition, a new size takes the normal reflow path.
              if (!pager.scrollMode && !widthChanged && heightChanged && heightDelta > 0 && heightDelta <= 96) {
                // A successful return from landscape has a new flow but the same column grid.
                if (hideRequest && frame?.request === hideRequest && frame.width === width && frame.height === height
                  && frame.columnHeight === pager.builtHeight) {
                  preservedPage = { flow: pager.flow, height };
                }
                const oldPage = preservedPage?.flow === pager.flow ? preservedPage : null;
                const animatingBars = transition && Date.now() - transition.startedAt <= 1500
                  && reader._v3PresentationReady?.session === session;
                const hiding = hideRequest && (hideRequest !== checkedSystemBarsHide || oldPage && height > oldPage.height);
                const restoring = transition?.phase === "restore" && oldPage && height < oldPage.height;
                if (animatingBars && (hiding || restoring)) {
                  if (hideRequest) {
                    checkedSystemBarsHide = hideRequest;
                    reader._v3HiddenPageFrame = { session, request: hideRequest, width, height, columnHeight: pager.builtHeight };
                  }
                  preservedPage = { flow: pager.flow, height };
                }
                if (preservedPage && preservedPage.flow === pager.flow && Math.abs(preservedPage.height - height) < 8) {
                  reader._v3DeferredPopupResize = false;
                  return;
                }
              }
              preservedPage = null;
              if (widthChanged || heightChanged) {
                if (hideRequest) checkedSystemBarsHide = hideRequest;
                if (!widthChanged && reader.hlPopup?.classList.contains("obe-hl-popup-on")) {
                  reader._v3DeferredPopupResize = true;
                  return;
                }
                reader._v3DeferredPopupResize = false;
                await reader._repaginate();
              }
            } catch (error) {
              request.loadingError = error;
              throw error;
            } finally {
              request.loadingRunning = false;
              request.settleLoading?.();
              if (reader._v3LoadingResizeRequest === request) reader._v3LoadingResizeRequest = null;
            }
          });
        }, 180);
        reader._rsT = resizeTimer;
      };
      reader._resizeObs = new ResizeObserver(reader._v3KeyboardResize);
      reader._resizeObs.observe(resizeArea);
    }
    if (isCurrentOpening(session)) {
      reader._v3PresentationReady = { bookId, hostToken: token, session, generation: session.currentGeneration };
      if (v3ReaderLoadingIsCurrent(loading)) {
        loading.hostReady = true;
        await finishV3ReaderLoading(loading);
      }
      if (isCurrentOpening(session)) {
        // A transient load failure can retry the same approved pair. Ask the
        // SDK to persist it exactly once, after this Reader is usable.
        const approval = reader._v3ConfirmedTab;
        if (approval && approval.bookId === bookId && approval.workspaceId === workspaceId
          && reader._v3ActionsEnabled && session.currentBookId === bookId) {
          reader._v3ConfirmedTab = null;
          void approval.save().catch(error => console.error("GlossTrail: confirmed tab layout save failed", error));
        }
        installV3LocalReadingStats(reader);
      }
    }

  } catch (error) {
    recordV3OpeningException(reader, error, failureSite, evidence);
    settleLayout(null);
    if (!isCurrentOpening(session)) return;
    setV3ReaderStatus(reader, "Could not display book safely");
    throw error;
  }
  } catch (error) {
    recordV3OpeningException(reader, error, failureSite, evidence);
    settleLayout(null);
    if (!switchIsCurrent() || !workspaceIsCurrent()) return;
    failV3ReaderOpening(reader, error, settleLayout);
  } finally {
    // Typed failures and unavailable/deferred returns end this opening too, not just success.
    const lostFile = fileRequest && !fileIsCurrent();
    if (!workspaceIsCurrent() || lostFile) {
      settleLayout(null);
      // Only retire our own unfinished restore. A later open or close owns
      // its UI and any pending writes. The normal close/switch drains the Session.
      if ((verifiedRuntime || lostFile) && loading.session && reader._v3Session === loading.session
        && (reader._v3Loading === loading || !reader._v3Loading && !loading.hostReady)
        && reader.plugin === loading.plugin && reader.leaf === (scopedHost?.leaf || fileRequest?.leaf)
        && switchRequest === reader._v3SwitchRequest && loading.token === reader._v3Token
        && !reader._v3Closing && isCurrentTarget()) {
        reader._v3BookUnsubscribe?.(); reader._v3BookUnsubscribe = null;
        reader._v3BackgroundWriteCleanup?.(); reader._v3BackgroundWriteCleanup = null;
        nextV3ReaderToken(reader);
        reader._v3ActionsEnabled = false;
        reader._v3Sections = null;
        reader._v3Projection = null;
        reader._v3PresentationReady = null;
        reader.pager?.releaseChapter?.();
        reader.areaEl.empty();
        disposeV3ReaderLoading(loading);
        setV3ReaderStatus(reader, lostFile ? "Could not display book safely" : SAVED_READER_WORKSPACE_UNAVAILABLE);
      }
    }
    if (reader._v3OpeningEvidence === evidence) reader._v3OpeningEvidence = null;
  }
}
export async function closeV3ReaderHost(reader) {
  const plugin = reader.plugin;
  const routeOwner = reader._v3RouteOwner;
  const opening = reader._v3OrdinaryRouteIntent;
  const request = opening?.request;
  const mobileOpening = plugin._v3OrdinaryOpening?.target === reader ? plugin._v3OrdinaryOpening : null;
  const closeRequest = (reader._v3SwitchRequest || 0) + 1;
  reader._v3SwitchRequest = closeRequest;
  let sourceRetirement;
  try {
    sourceRetirement = captureV3ReaderSourceRetirement(reader);
    const loading = reader._v3Loading;
    if (loading?.requestId !== undefined && plugin._v3BacklinkRequest === loading.requestId) plugin._v3BacklinkRequest++;
    disposeV3ReaderLoading(loading);
    reader._v3PresentationReady = null;
    reader._v3StatsDetach?.(); reader._v3StatsDetach = null;
    reader._v3Closing = true;
    reader._v3BackgroundWriteCleanup?.();
    reader._v3BackgroundWriteCleanup = null;
    cancelV3ProjectionRefresh(reader);
    if (reader._readerUi || reader._v3HostSurface || reader._v3Keyboard) {
      try { disposeV3ReaderUi(reader); }
      catch (error) { console.error("GlossTrail: reader UI cleanup failed", error); }
    }
    clearV3SemanticReturn(reader);
    reader._v3ActionsEnabled = false;
    reader.areaEl?.addClass("obe-v3-closing");
    updateV3SelectionActions(reader);
    reader._v3DeferredOpening = null;
    const resolveLayout = reader._v3ResolveLayoutReady;
    const resolveRoute = reader._v3ResolveRouteReady;
    resolveV3ReaderLayout(reader, null, resolveLayout, resolveRoute);
    if (opening && plugin._v3OrdinaryOpening === opening && request?.reader === reader
      || mobileOpening && plugin._v3OrdinaryOpening === mobileOpening) plugin._v3OrdinaryOpening = null;
    reader._v3LocaleUnsubscribe?.();
    reader._v3LocaleUnsubscribe = null;
    reader._v3BookUnsubscribe?.();
    reader._v3BookUnsubscribe = null;
    reader._v3ResizeObs?.disconnect();
    reader._v3ResizeObs = null;
    window.clearTimeout(reader._v3ResizeTimer);
    // Finish only already-recorded user navigation captures before Session.dispose flushes dirty state.
    try { if (reader._v3PendingPositionSaves) await reader._v3PendingPositionSaves; }
    catch (error) { console.error("GlossTrail: pending reading-position capture failed", error); }
    // Admission outlives the capture chain. Consume accepted position receipts
    // before retiring host/Session ownership, including SDK-forced close.
    await Promise.allSettled([...(reader._v3BufferedPositionCommits || [])]);
    if (closeRequest !== reader._v3SwitchRequest) return;
    nextV3ReaderToken(reader);
    resolveV3ReaderLayout(reader, null, resolveLayout, resolveRoute);
    window.clearTimeout(reader._v3ProgrammaticScrollTimer);
    window.clearTimeout(reader._v3ScrollSaveTimer);
    reader._v3ScrollSaveTimer = null;
    reader._v3CommitPendingScroll = null;
    if (reader._v3SelectionListener) reader.areaEl?.ownerDocument.removeEventListener("selectionchange", reader._v3SelectionListener);
    reader._v3SelectionListener = null;
    if (reader._v3PopupOutsidePointerHandler) reader.areaEl?.ownerDocument.removeEventListener("pointerdown", reader._v3PopupOutsidePointerHandler, true);
    if (reader._v3PopupOutsideFocusHandler) reader.areaEl?.ownerDocument.removeEventListener("focusin", reader._v3PopupOutsideFocusHandler, true);
    reader._v3PopupOutsidePointerHandler = null;
    reader._v3PopupOutsideFocusHandler = null;
    reader._v3Sections = null;
    reader._v3Publication = null;
    reader._v3NavigationEntries = [];
    reader.tocItems = [];
    const session = reader._v3Session;
    reader._v3Session = null;
    if (!session) return;
    try {
      const result = await disposeV3ReaderSession(reader, session, "v3-close");
      if (!result.ok) {
        console.error("GlossTrail: V3 close failed", result.error);
        const draft = session.readingStateDraft;
        if (draft) retainV3Draft(reader, { ...draft, kind: "reading-state", error: result.error.code });
      }
    } catch (error) {
      console.error("GlossTrail: V3 close failed", error);
      const draft = session.readingStateDraft;
      if (draft) retainV3Draft(reader, { ...draft, kind: "reading-state", error: "failed" });
    }
  } finally {
    if (closeRequest === reader._v3SwitchRequest) {
      try {
        // Pending captures and disposal ran above. Release the retired book
        // even if the SDK still owns the closed view during a layout change.
        reader._v3LayoutReady = null;
        if (reader._v3Mobile) reader._v3KeyboardResize = undefined;
        reader._v3PositionOrigin = null;
        reader._v3Projection = null;
        reader._v3BookDocument = null;
        reader._v3HighlightPaintProof = null;
        try {
          reader.pager?.releaseChapter?.();
        } finally {
          retireV3ReaderSources(reader, sourceRetirement);
        }
      } finally {
        // A reused host may have a newer backlink route; retire its ordinary
        // request by exact identity, not by the latest route's token or just its leaf.
        if (opening?.plugin === plugin && opening.request === request && request?.reader === reader
          && request.routeToken === opening.routeToken) {
          opening.cancelled = true;
          opening.request = null;
          if (plugin._v3OrdinaryOpening === opening) plugin._v3OrdinaryOpening = null;
        }
        retireV3ReaderRoute(routeOwner);
        if (reader._v3RouteOwner === routeOwner) reader._v3RouteOwner = null;
      }
    }
  }
}
