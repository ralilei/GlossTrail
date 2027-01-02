import { createEl } from "../document-elements";
import { isComposingKey } from "../keyboard-composition";
import { buildReadingSurface } from "./reading-surface";
import { appendSummary } from "../reader-actions/summary";
import { bindFallbackSwipe, fallbackKey } from "../reader-interaction";
import { closeReaderPanel, toggleReaderPanel } from "./panel-controller";
import { readMenuSelection, releaseReaderModal, showLayoutActivity } from "./interaction-state";
import { observeReaderDocument } from "./document-events";
import { ReadingPulse } from "../reader-layout/page-effects";
import { ItemView, Menu, Modal, Notice, Platform, Scope, type App, type HistoryHandler, type WorkspaceLeaf } from "obsidian";
import { uiText, getIntlLocale } from "../i18n";
import { createUiBindings } from "../i18n/ui-bindings";
import { getPluginDisplayName } from "../plugin-display-name";
import { blurOnTapOutside, hlColors, openImageLightbox } from "../reader-actions";
import {
  addSelectionBarButtons,
  addSelectionMoreButton,
  buildFindPanelFor,
  clearFoundIn,
  followFootnote,
  type V3ActionHostView,
  positionHighlightPopup,
} from "../reader-actions/v3-bridge";
import {
  autoFocus,
  isMobileHost,
  Paginator,
  paintSelectionOnView,
  resolveReaderTheme,
  selectionRect,
  veil,
} from "../reader-layout";
import { beginV3OpeningEvidence, recordV3Diagnostic, recordV3OpeningException } from "../v3-plugin-orchestration.js";
import {
  addHighlightRemovalItems,
  applyReaderOverlayTheme,
  applyV3OriginalPopupColor,
  bindMobileHighlightPopupKeyboard,
  buildV3ContentsHighlights,
  buildV3ReaderTocPanel,
  captureUiState,
  captureV3ReaderQuote,
  clearHighlightPointerGuard,
  clearMobileHighlightPopupState,
  clearNativeReaderSelection,
  clearReaderSelection,
  clearReaderSelectionPaint,
  closeHighlightSelectionMenu,
  closeV3HighlightPopup,
  closeV3ReaderHost,
  copyV3ReaderQuote,
  docOf,
  failV3ReaderOpening,
  flushQueuedAnnotationRender,
  highlightColorName,
  highlightHasNote,
  highlightRowsForView,
  installV3ReaderUi,
  isV3ReaderMode,
  jumpV3OriginalReaderBlock,
  jumpV3ReaderPage,
  mobileHighlightPopupSelectionIsCurrent,
  mobileHighlightPopupSelectionIsTransient,
  navigateV3OriginalHighlight,
  navigateV3ReaderHost,
  newReaderAnnotationId,
  openAttachedNoteForView,
  openStoredHighlightEditWhenReady,
  openV3PendingHighlightControls,
  preparePendingSelection,
  prepareV3ReaderOverlay,
  readerContentReady,
  readerMutationIsCurrent,
  readerMutationState,
  readerRangeInsideFlow,
  reflowV3OriginalReader,
  releaseV3ReaderOverlay,
  rememberHighlightPointer,
  removeHighlightForView,
  renderMobileHighlightPopup,
  renderV3HighlightMarks,
  renderV3PendingRecovery,
  renderV3RetainedDrafts,
  renderV3SemanticReturn,
  resetSelectionFinalReconcile,
  resolveV3ReaderLayout,
  restoreUiState,
  runHighlightAction,
  saveV3OriginalSelection,
  scheduleSelectionFinalReconcile,
  scheduleV3ReadingPositionSave,
  scheduleV3SemanticReturnExpiry,
  selOf,
  selectionContainsPoint,
  setV3ReaderStatus,
  showHighlightRemovalMenu,
  snapshotHighlightPopupTarget,
  startV3ReaderHost,
  subscribeUiLocale,
  syncV3ReaderHostSurface,
  syncV3ReaderPanel,
  toggleV3ReaderContents,
  trackV3ReaderLoadingLayout,
  v3BufferedHighlightRow,
  v3HighlightOperationIsCurrent,
  v3HostIsCurrent,
  v3NativeSelectionMatches,
  v3NavigationRecord,
  v3NavigationRecordIsCurrent,
  v3ReaderIcon,
  v3SelectionFromRange,
} from "../v3-reader-orchestration.js";
import type { ReaderThemePalette } from "../cleanroom-contracts/reader-layout";

export interface V3NoteCloseOptions {
  confirmDirtyExit?: boolean;
  isDirty?: (value: string, initial: string) => boolean;
  isCurrent?: () => boolean;
  onDiscard?: (draft: string | null) => void;
  onClosed?: () => void;
  onResume?: () => boolean;
}

export interface V3NoteEntryMeta {
  createdAt?: string;
  excerpt?: string;
  color?: string;
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const element = createEl(doc, tag);
  if (className) element.className = className;
  if (parent) parent.append(element);
  return element;
}

function isHtmlElement(value: unknown): value is HTMLElement {
  return typeof value === "object" && value !== null && (value as Node).nodeType === 1
    && "classList" in value && "style" in value;
}

export class V3NoteEditor {
  initial: string;
  onDone: (value: string | null) => unknown;
  readerTheme: ReaderThemePalette | null;
  closeOptions: V3NoteCloseOptions | null;
  contentEl!: HTMLElement;
  modalEl!: HTMLElement;
  app!: App;
  _answered = false;
  _submitting = false;
  _closePrompt = false;
  _closeAuthorized = false;
  _exitDraft: string | null = null;
  _localeUnsubscribe: (() => void) | null = null;
  _composing = false;
  _closed = false;
  _sheetHeader?: HTMLElement;
  _body?: HTMLElement;
  _footer?: HTMLElement;
  _entry?: V3NoteEntryMeta;
  _sheetUi?: { cancelDrag: () => void; dispose: () => void };
  _ok: HTMLButtonElement | null = null;
  _cancel: HTMLButtonElement | null = null;
  _noteFieldId = "";
  _noteSubmitOutcome: "cancelled" | "failed" | null = null;
  _backgroundSave = false;
  _closeHost: () => void = () => undefined;
  _showSaveFailure?: () => void;
  declare _resumeAfterSaveFailure?: () => boolean;
  private blurCleanup: (() => void) | null = null;

  constructor(
    initial: string,
    onDone: (value: string | null) => unknown,
    readerTheme: ReaderThemePalette | null = null,
    closeOptions: V3NoteCloseOptions | null = null,
  ) {
    this.initial = initial || "";
    this.onDone = onDone;
    this.readerTheme = readerTheme;
    this.closeOptions = closeOptions;
  }

  onOpen(): void {
    this._localeUnsubscribe = this._localeUnsubscribe || subscribeUiLocale(this, () => this.refreshLocale());
    applyReaderOverlayTheme(this.modalEl, this.readerTheme);
    if (this.closeOptions?.confirmDirtyExit && !this._sheetHeader) this.modalEl.classList.add("obe-v3-note-modal");
    this._render(true);
  }

  _isDirty(value: string): boolean {
    return typeof this.closeOptions?.isDirty === "function"
      ? this.closeOptions.isDirty(value, this.initial)
      : value !== this.initial;
  }

  complete(): void {
    if (this._submitting || this._answered || this._closed || this._composing || this._closePrompt
      || (this.closeOptions?.isCurrent && !this.closeOptions.isCurrent())) return;
    const value = this.currentInput()?.value ?? this.initial;
    if (!this._isDirty(value)) {
      this._answered = true;
      this._closeNow();
      return;
    }
    this._submit(value, false);
  }

  dismiss(): boolean {
    if (this._submitting || this._composing) return false;
    if (this._closePrompt) this._continueEditing();
    else this.close();
    return this._closed;
  }

  _focusField(field: HTMLElement | null | undefined, delay = 0): void {
    if (this._sheetHeader) {
      if (!this._closed && field?.isConnected) field.focus({ preventScroll: true });
    } else {
      autoFocus(field, delay);
    }
  }

  _updateNoteStatus(): void {
    const status = this._sheetHeader ? this._body?.querySelector<HTMLElement>(".obe-reader-note-status") : null;
    if (!status) return;
    const value = this.currentInput()?.value ?? this.initial;
    const message = this._submitting ? uiText("Saving changes…")
      : this._noteSubmitOutcome === "failed" || this._noteSubmitOutcome === "cancelled"
        ? uiText("Your edits are kept in this panel.")
        : this._isDirty(value) ? uiText("Not saved yet") : "";
    let text = message;
    if (!isMobileHost(this.app)) {
      const shortcut = uiText("Ctrl / ⌘ + Enter to save; Esc to return.");
      text = message ? `${message} · ${shortcut}` : shortcut;
    }
    if (status.textContent !== text) status.textContent = text;
  }

  close(): void {
    if (this._closed || this._composing) return;
    if (this.closeOptions?.isCurrent && !this.closeOptions.isCurrent()) {
      this._closeNow();
      return;
    }
    if (this._closeAuthorized || this._answered || !this.closeOptions?.confirmDirtyExit) {
      this._closeHost();
      return;
    }
    if (this._submitting || this._closePrompt) return;
    const value = this.currentInput()?.value ?? this.initial;
    if (!this._isDirty(value)) {
      this._answered = true;
      this._closeNow();
      return;
    }
    this._exitDraft = value;
    this._renderExitChoices();
  }

  _closeNow(): void {
    this._closeAuthorized = true;
    this._closeHost();
    this._closeAuthorized = false;
  }

  _render(focus = false): void {
    this.blurCleanup?.();
    this.blurCleanup = null;
    const host = this._body ?? this.contentEl;
    const doc = host.ownerDocument;
    host.replaceChildren();
    host.classList.remove("obe-v3-note-exit-prompt");

    if (!this._sheetHeader) {
      host.classList.add("obe-title-modal");
      const title = makeEl(doc, "div", "obe-info-title", host);
      title.textContent = this.initial ? uiText("Edit note") : uiText("Annotate this quote");
    } else {
      this._sheetHeader.replaceChildren();
      const title = makeEl(doc, "div", "obe-reader-note-header-title obe-reader-sheet-title", this._sheetHeader);
      const labelSpan = createEl(doc, "span");
      labelSpan.textContent = this.initial ? uiText("Edit note") : uiText("Annotate this quote");
      title.append(labelSpan);
      if (this._entry?.createdAt) {
        const parsedDate = new Date(this._entry.createdAt);
        if (Number.isFinite(parsedDate.getTime())) {
          const timeEl = makeEl(doc, "time", "obe-reader-note-time", title);
          timeEl.textContent = parsedDate.toLocaleString(getIntlLocale());
          timeEl.setAttribute("datetime", this._entry.createdAt);
        }
      }
      if (this._entry?.excerpt) {
        const quote = makeEl(doc, "blockquote", "obe-reader-note-quote", host);
        quote.textContent = this._entry.excerpt;
        const color = hlColors.find((entry) => entry.id === this._entry?.color) ?? hlColors[0];
        quote.style.setProperty("--obe-note-quote-color", color.css);
      }
    }

    const fieldWrap = makeEl(doc, "div", this._sheetHeader ? "obe-setup-field obe-reader-note-editor" : "obe-setup-field", host);
    const label = this._sheetHeader ? makeEl(doc, "label", "obe-reader-note-field-label", fieldWrap) : null;
    if (label) label.textContent = uiText("My note");
    const textarea = makeEl(doc, "textarea", this._sheetHeader ? "obe-cmt-input obe-reader-note-input" : "obe-cmt-input", fieldWrap);
    textarea.value = this._exitDraft ?? this.initial;
    textarea.placeholder = uiText("Write a note about this passage…");
    textarea.setAttribute("aria-label", uiText("Note"));

    if (label) {
      this._noteFieldId ||= `obe-reader-note-${crypto.randomUUID()}`;
      textarea.id = this._noteFieldId;
      label.htmlFor = textarea.id;
      const status = makeEl(doc, "p", "obe-reader-note-status", fieldWrap);
      status.id = `${textarea.id}-status`;
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      textarea.setAttribute("aria-describedby", status.id);
      textarea.addEventListener("input", () => {
        this._noteSubmitOutcome = null;
        this._body?.querySelector(".obe-reader-note-feedback")?.remove();
        this._updateNoteStatus();
      });
    } else {
      const hint = makeEl(doc, "div", "obe-setup-hint", host);
      hint.textContent = uiText("Comments stay with highlights; clearing one removes only the comment.");
    }

    const foot = this._footer ?? makeEl(doc, "div", "obe-setup-foot", host);
    if (this._footer) {
      foot.replaceChildren();
      foot.classList.remove("obe-setup-foot", "obe-v3-note-exit-actions");
      foot.hidden = true;
    }
    const actions = this._sheetHeader ? makeEl(doc, "div", "obe-reader-note-actions", this._sheetHeader) : foot;
    const okButton = makeEl(doc, "button", "obe-setup-btn obe-setup-btn-primary", actions);
    okButton.type = "button";
    okButton.textContent = uiText("Save");
    if (this._sheetHeader) {
      okButton.classList.add("obe-reader-note-done", "obe-reader-sheet-action", "obe-reader-sheet-primary");
      okButton.setAttribute("aria-label", uiText("Save"));
      okButton.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
      okButton.replaceChildren();
      v3ReaderIcon(okButton, "check");
    }

    let cancelButton: HTMLButtonElement | null = null;
    if (!this._sheetHeader) {
      cancelButton = makeEl(doc, "button", "obe-setup-btn obe-setup-btn-quiet", foot);
      cancelButton.type = "button";
      cancelButton.textContent = uiText("Cancel");
      cancelButton.disabled = this._submitting;
      cancelButton.addEventListener("click", () => {
        if (this._submitting || this._answered) return;
        if (!this.closeOptions?.confirmDirtyExit) this._answered = true;
        this.close();
      });
    }

    okButton.disabled = this._submitting;
    okButton.addEventListener("click", () => (this._sheetHeader ? this.complete() : this._submit(textarea.value, false)));
    this._ok = okButton;
    this._cancel = cancelButton;

    textarea.addEventListener("compositionstart", () => {
      this._composing = true;
      this._sheetUi?.cancelDrag();
    });
    textarea.addEventListener("compositionend", () => { this._composing = false; });
    textarea.addEventListener("keydown", (event) => {
      if (isComposingKey(event, this._composing)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.dismiss();
        return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (this._sheetHeader) this.complete();
        else this._submit(textarea.value, false);
      }
    });

    this._updateNoteStatus();
    if (focus && !this._sheetHeader) this._focusField(textarea, 30);
    if (!this._sheetHeader) this.blurCleanup = blurOnTapOutside(host, textarea);
  }

  _submit(rawValue: string | null, fromExitPrompt: boolean): void {
    if (this._submitting || this._answered || this._closed || this._composing
      || (this.closeOptions?.isCurrent && !this.closeOptions.isCurrent())) return;
    const raw = String(rawValue ?? "");
    const field = this.currentInput();
    const wasReadOnly = field?.readOnly ?? false;
    if (field) field.readOnly = true;
    const unlock = (): void => { if (field) field.readOnly = wasReadOnly; };

    this._noteSubmitOutcome = null;
    this._body?.querySelector(".obe-reader-note-feedback")?.remove();

    let result: unknown;
    try {
      result = this.onDone(raw.trim());
    } catch (error) {
      unlock();
      console.error("GlossTrail: note action failed", error);
      new Notice(uiText("Comment could not be saved"));
      if (fromExitPrompt) this._restoreEditorAfterExitSave(raw);
      this._showSaveFailure?.();
      return;
    }

    const settle = (shouldClose: unknown): void => {
      unlock();
      this._submitting = false;
      if (this._closed) return;
      if (shouldClose === false || shouldClose === null) {
        this._noteSubmitOutcome = shouldClose === null ? "cancelled" : "failed";
        if (this._backgroundSave && !this._resumeAfterSaveFailure?.()) {
          this._closeNow();
          return;
        }
        if (fromExitPrompt) this._restoreEditorAfterExitSave(raw);
        else {
          this.contentEl.querySelectorAll<HTMLButtonElement>(".obe-setup-btn").forEach((btn) => { btn.disabled = false; });
        }
        if (shouldClose === false) this._showSaveFailure?.();
        this._updateNoteStatus();
        return;
      }
      this._answered = true;
      this._exitDraft = null;
      this._closePrompt = false;
      this._closeNow();
    };

    const fail = (error: unknown): void => {
      unlock();
      console.error("GlossTrail: note action failed", error);
      new Notice(uiText("Comment could not be saved"));
      this._submitting = false;
      if (this._closed) return;
      if (this._backgroundSave && !this._resumeAfterSaveFailure?.()) {
        this._closeNow();
        return;
      }
      if (fromExitPrompt) this._restoreEditorAfterExitSave(raw);
      else {
        this.contentEl.querySelectorAll<HTMLButtonElement>(".obe-setup-btn").forEach((btn) => { btn.disabled = false; });
      }
      this._showSaveFailure?.();
    };

    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      this._submitting = true;
      this._updateNoteStatus();
      this._sheetUi?.cancelDrag();
      if (fromExitPrompt) this._renderExitChoices();
      else this.contentEl.querySelectorAll<HTMLButtonElement>(".obe-setup-btn").forEach((btn) => { btn.disabled = true; });
      void Promise.resolve(result).then(settle, fail);
    } else {
      settle(result);
    }
  }

  _renderExitChoices(): void {
    const host = this._body ?? this.contentEl;
    const doc = host.ownerDocument;
    this._sheetUi?.cancelDrag();
    if (this._ok) this._ok.disabled = true;
    if (this._footer) {
      this._footer.replaceChildren();
      this._footer.hidden = false;
      this._footer.classList.add("obe-setup-foot", "obe-v3-note-exit-actions");
    }
    this._closePrompt = true;
    host.replaceChildren();
    host.classList.add("obe-v3-note-exit-prompt");
    if (!this._sheetHeader) host.classList.add("obe-title-modal");

    const title = makeEl(doc, "div", "obe-info-title", host);
    title.textContent = uiText("Save changes before closing?");
    const status = makeEl(doc, "div", "obe-setup-hint", host);
    status.setAttribute("role", "status");
    status.textContent = this._submitting ? uiText("Saving changes…") : uiText("Your note has unsaved changes.");

    const foot = this._footer ?? makeEl(doc, "div", "obe-setup-foot obe-v3-note-exit-actions", host);
    const makeBtn = (cls: string, textKey: string): HTMLButtonElement => {
      const btn = makeEl(doc, "button", `obe-setup-btn ${cls}`, foot);
      btn.type = "button";
      btn.textContent = uiText(textKey);
      btn.disabled = this._submitting;
      return btn;
    };

    const saveBtn = makeBtn("obe-setup-btn-primary obe-v3-note-save", "Save and close");
    const discardBtn = makeBtn("obe-setup-btn-quiet obe-v3-note-discard", "Discard changes");
    const continueBtn = makeBtn("obe-setup-btn-quiet obe-v3-note-continue", "Continue editing");

    saveBtn.addEventListener("click", () => this._submit(this._exitDraft, true));
    discardBtn.addEventListener("click", () => {
      if (this._submitting || this._answered) return;
      try {
        this.closeOptions?.onDiscard?.(this._exitDraft);
      } catch (error) {
        console.error("GlossTrail: could not discard note draft", error);
        new Notice(uiText("Could not discard the note draft"));
        return;
      }
      this._answered = true;
      this._exitDraft = null;
      this._closePrompt = false;
      this._closeNow();
    });
    continueBtn.addEventListener("click", () => this._continueEditing());

    host.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this._continueEditing();
      }
    }, { once: true });

    if (!this._submitting) this._focusField(continueBtn, 0);
  }

  _continueEditing(): void {
    if (this._submitting || this._answered) return;
    const draft = this._exitDraft;
    this._exitDraft = null;
    this._closePrompt = false;
    this._render(false);
    const field = this.currentInput();
    if (field) {
      field.value = draft ?? this.initial;
      this._focusField(field, 0);
    }
    this._updateNoteStatus();
  }

  _restoreEditorAfterExitSave(raw: string): void {
    this._submitting = false;
    this._exitDraft = null;
    this._closePrompt = false;
    this._render(false);
    const field = this.currentInput();
    if (field) field.value = raw;
    this._updateNoteStatus();
  }

  refreshLocale(): void {
    if (this._closed || !this.contentEl.isConnected) return;
    if (this._sheetHeader && !this._closePrompt) {
      const field = this.currentInput();
      if (field) {
        field.placeholder = uiText("Write a note about this passage…");
        field.setAttribute("aria-label", uiText("Note"));
      }
      const headerLabel = this._sheetHeader.querySelector(".obe-reader-note-header-title span");
      if (headerLabel) headerLabel.textContent = this.initial ? uiText("Edit note") : uiText("Annotate this quote");
      const time = this._sheetHeader.querySelector("time");
      if (time && this._entry?.createdAt) time.textContent = new Date(this._entry.createdAt).toLocaleString(getIntlLocale());
      const hint = this._body?.querySelector(".obe-setup-hint");
      if (hint) hint.textContent = uiText("Comments stay with highlights; clearing one removes only the comment.");
      const feedback = this._body?.querySelector(".obe-reader-note-feedback");
      if (feedback) feedback.textContent = uiText("Comment could not be saved");
      const fieldLabel = this._body?.querySelector(".obe-reader-note-field-label");
      if (fieldLabel) fieldLabel.textContent = uiText("My note");
      this._updateNoteStatus();
      this._ok?.setAttribute("aria-label", uiText("Save"));
      if (this._cancel) this._cancel.textContent = uiText("Cancel");
      return;
    }
    const snapshot = captureUiState(this.contentEl);
    if (this._closePrompt) this._renderExitChoices();
    else this._render(false);
    restoreUiState(this.contentEl, snapshot);
  }

  onClose(): void {
    if (this._closed) return;
    this._closed = true;
    this.blurCleanup?.();
    this.blurCleanup = null;
    this._sheetUi?.dispose();
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this.closeOptions?.onClosed?.();
    if (!this._answered && !this._submitting && !this._backgroundSave) {
      this._answered = true;
      this.onDone(null);
    }
  }

  private currentInput(): HTMLTextAreaElement | null {
    return this.contentEl.querySelector<HTMLTextAreaElement>(".obe-cmt-input");
  }
}

export class V3HighlightCommentModal extends Modal {
  readonly editor: V3NoteEditor;

  constructor(
    app: App,
    initial: string,
    onDone: (value: string | null) => unknown,
    readerTheme: ReaderThemePalette | null = null,
    closeOptions: V3NoteCloseOptions | null = null,
  ) {
    super(app);
    this.editor = new V3NoteEditor(initial, onDone, readerTheme, closeOptions);
    this.editor.contentEl = this.contentEl;
    this.editor.modalEl = this.modalEl;
    this.editor.app = app;
    this.editor._closeHost = () => super.close();
  }

  override onOpen(): void { this.editor.onOpen(); }
  override close(): void { this.editor.close(); }
  refreshLocale(): void { this.editor.refreshLocale(); }
  override onClose(): void { this.editor.onClose(); }
}

export interface V3PendingSelection {
  parts?: Array<Record<string, unknown>>;
  text?: string;
  anchor?: unknown;
  range?: Range;
  section?: unknown;
  sessionGeneration?: number;
  mode?: string;
  v3Snapshot?: { payload?: unknown };
  v3BookId?: string;
  v3HostToken?: unknown;
  v3Session?: unknown;
  selectionToken: string;
  annotationId?: string;
  highlightIds?: unknown;
  legacyHighlightId?: unknown;
  [key: string]: unknown;
}

export interface V3ReaderHostMutable {
  app: App;
  plugin: {
    manifest?: { name?: unknown };
    settings: Record<string, unknown>;
    _dataDisposed?: boolean;
    _openReaderModal?: unknown;
    _g2Readers?: Set<unknown>;
    _revealReaderTarget?: (reader: unknown) => void;
    openLibrary?: () => unknown;
  };
  leaf?: WorkspaceLeaf & { view?: unknown };
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  modalEl?: HTMLElement;
  pager: Paginator;
  areaEl?: HTMLElement;
  titleEl?: HTMLElement;
  locEl?: HTMLElement;
  pctEl?: HTMLElement;
  pbarFill?: HTMLElement;
  overlayEl?: HTMLElement;
  settPan?: HTMLElement;
  tocPan?: HTMLElement;
  hlPan?: HTMLElement;
  findPan?: HTMLElement;
  hlPopup?: HTMLElement;
  tocItems: unknown[];
  panelOpen: string | null;
  _pendingSel: V3PendingSelection | null;
  _pendingAnnotationId: string | null;
  _editHlId: string | null;
  _selectionMenu: { hide?: () => void; _obeMobileHighlightPopup?: boolean } | null;
  _selectionMenuJustClosed: boolean;
  _selectionGestureActive: boolean;
  _selectionGestureCancelled?: boolean;
  _selectionGestureEnding: boolean;
  _selectionFinalReconcile?: boolean;
  _selectionVisualOwner?: string;
  _highlightPointerTarget: unknown;
  _highlightPointerTimer: ReturnType<typeof setTimeout> | null;
  _inFlight: Map<unknown, unknown>;
  _localeUnsubscribe: (() => void) | null;
  _v3BookId?: string | null;
  _v3BookTitle?: string;
  _v3Token?: unknown;
  _v3Closing?: boolean;
  _v3IntentToken?: number;
  _v3ProgrammaticScroll?: boolean;
  _v3ProgrammaticScrollTimer?: number;
  _v3ReflowScrollTimer?: number;
  _v3LayoutNavigation?: { confirmedScrollResume?: { awaitingInput: boolean; restoreTimer?: number } } | null;
  _v3LayoutInProgress?: boolean;
  _v3Keyboard?: { ignoresScroll?: () => boolean; blocksResize?: () => boolean };
  _v3KeyboardResize?: () => void;
  _v3DeferredPopupResize?: boolean;
  _v3Session?: { currentGeneration?: number; currentBookId?: string; isCurrent: (generation: unknown) => boolean } | null;
  _v3Sections?: unknown[];
  _v3ScrollSaveTimer?: ReturnType<typeof setTimeout> | null;
  _v3CommitPendingScroll?: (() => void) | null;
  _v3PendingSelectionWrite?: { selectionToken: string } | null;
  _v3HighlightOperation?: { phase: string; state: { selectionToken: string } } | null;
  _v3HighlightPreviews?: Map<string, { removing?: boolean; isCurrent: () => boolean }>;
  _v3BufferedHighlightControl?: unknown;
  _v3ReturnHistory?: unknown[];
  _v3NoteRequest?: unknown;
  _v3OriginalHighlightsOpening?: object | null;
  _v3ContentsUi?: { hide: () => void } | null;
  _v3ContentsOpening?: unknown;
  _v3BookmarkRead?: { controller: AbortController } | null;
  _v3HostClosePromise?: Promise<void> | null;
  _readerUi?: {
    refresh: (mode?: string) => void;
    bindClip?: (clip: Element | null) => void;
    backFromOverlay: () => boolean;
    setHighlightPopupVisible?: (visible: boolean) => void;
  } | null;
  _readerUiCloseRequest?: boolean;
  _tocRender?: (() => void) | null;
  _findTimer?: ReturnType<typeof setTimeout> | null;
  _findOpening?: unknown;
  _selTimer?: ReturnType<typeof setTimeout> | null;
  _selectionFinalTimer?: ReturnType<typeof setTimeout> | null;
  _mobileHlPopupRect?: DOMRect | null;
  _mobileHlPopupTarget?: Record<string, unknown> | null;
  _mobileHlPopupLevel?: string | null;
  _mobileHlPopupAction?: unknown;
  close?: () => void;
  repaginate?: () => Promise<void>;
  _repaginate?: () => Promise<void>;
  updateUI?: (cur: number, total: number) => void;
  _updateUI?: (cur: number, total: number) => void;
  buildTocPanel?: () => void;
  _buildTocPanel?: () => void;
  buildFindPanel?: () => void;
  _buildFindPanel?: () => void;
  buildHlPanel?: () => void;
  _buildHlPanel?: () => void;
  closePanel?: () => void;
  _closePanel?: () => void;
  _showHlPopup: (rect: DOMRect | null) => void;
  _hideHlPopup: (options?: Record<string, unknown>) => void;
  _openHlEdit: (id: string | null) => void;
  _applyPopupColor: (colorId: string) => void;
  _currentHl: () => { text: string; color: string | null; bookTitle?: string; comment?: string; entry?: unknown } | null;
  _scheduleSelCheck: () => void;
  _onSelectionCheck: () => void;
  goToHighlight: (id: string) => unknown;
}

function presentReaderPage(host: V3ReaderHostMutable, index: number, count: number): void {
  host.contentEl?.classList.toggle("obe-scrolling", !!host.pager.scrollMode);
  const bar = host.pbarFill;
  if (bar) {
    // Reader chrome reports the page being read, including the first page.
    const fraction = count > 0 ? (index + 1) / count : 0;
    bar.style.width = Math.round(100 * fraction) + "%";
  }
  if (host.panelOpen === "toc") host._tocRender?.();
  host._readerUi?.refresh("page");
}

function mountReaderSearch(host: V3DesktopReaderBase | V3MobileReaderModal): void {
  const target = host.findPan;
  if (!target) return;
  buildFindPanelFor(host as unknown as V3ActionHostView, target, {
    close: () => "closePanel" in host ? host.closePanel() : host._closePanel(),
    jump: index => host._jumpToBlock(index),
    jumpToMatch: (index, match) => jumpV3OriginalReaderBlock(host, index, false, match),
  });
}

function requestReaderPanel(host: V3ReaderHostMutable, name: string): void {
  toggleReaderPanel(host, name, {
    delegate(panel) {
      if (!host._readerUi || !isV3ReaderMode(host)) return false;
      if (!["toc", "bookmarks", "collections", "highlights"].includes(panel)) return false;
      toggleV3ReaderContents(host, panel);
      return true;
    },
    close: () => (host.closePanel ?? host._closePanel)?.call(host),
    permit: () => !host._readerUi || (!host._readerUiCloseRequest && prepareV3ReaderOverlay(host)),
    begin(panel) {
      if (typeof host._v3BookId === "string") host._v3OriginalHighlightsOpening = panel === "highlights" ? {} : null;
      host._hideHlPopup();
    },
    buildHighlights: () => (host.buildHlPanel ?? host._buildHlPanel)?.call(host),
    drawToc: () => host._tocRender?.(),
    drawFind() {
      if (host._readerUi) (host.buildFindPanel ?? host._buildFindPanel)?.call(host);
    },
    sync() { if (host._readerUi) syncV3ReaderPanel(host); },
  });
}

function dismissReaderPanel(host: V3ReaderHostMutable): void {
  closeReaderPanel(host, {
    retire() {
      const timer = host._findTimer;
      host._findOpening = host._findTimer = null;
      if (timer != null) window.clearTimeout(timer);
      host._v3ContentsUi?.hide();
      host._v3ContentsOpening = null;
      const bookmarks = host._v3BookmarkRead;
      host._v3BookmarkRead = null;
      if (typeof host._v3BookId === "string") host._v3OriginalHighlightsOpening = null;
      bookmarks?.controller.abort();
    },
    release() { if (host._readerUi) releaseV3ReaderOverlay(host, "panel"); },
  });
}

function attachSpreadChangeSave(host: V3ReaderHostMutable): Paginator {
  const pager = new Paginator();
  const canObserve = (reflowTimer?: number) => isV3ReaderMode(host) && pager.scrollMode
    && (reflowTimer === undefined ? !host._v3ProgrammaticScroll : reflowTimer === host._v3ProgrammaticScrollTimer)
    && !host._v3LayoutInProgress && !host._v3Keyboard?.ignoresScroll?.() && !host._v3Closing
    && host._v3Sections && !host.plugin._dataDisposed;
  const queueScrollSave = (clip: HTMLElement, waitForSettle: boolean, reflowTimer?: number) => {
    // Close consumes its pending position once. A later Paginator timeout
    // must not issue a competing navigation while the write is draining.
    if (host._v3LayoutNavigation?.confirmedScrollResume?.awaitingInput || host._readerUiCloseRequest || !canObserve(reflowTimer) || !host._v3Session) return;
    if (host._v3ScrollSaveTimer) window.clearTimeout(host._v3ScrollSaveTimer);
    const session = host._v3Session;
    const token = host._v3Token;
    const generation = session.currentGeneration;
    const intentToken = host._v3IntentToken || 0;
    const bookId = host._v3BookId;
    const offset = clip.scrollTop;
    const commit = () => {
      if (host._v3CommitPendingScroll !== commit) return;
      if (host._v3ScrollSaveTimer) window.clearTimeout(host._v3ScrollSaveTimer);
      host._v3CommitPendingScroll = null;
      host._v3ScrollSaveTimer = null;
      if (host._v3LayoutNavigation?.confirmedScrollResume?.awaitingInput || !canObserve(reflowTimer) || host.pager !== pager || pager.clip !== clip || !clip.isConnected
        || !waitForSettle && !pager.hasPendingScroll
        || host._v3Session !== session || host._v3Token !== token
        || (host._v3IntentToken || 0) !== intentToken || !session.isCurrent(generation)
        || session.currentBookId !== bookId || host._v3BookId !== bookId) return;
      // A taller viewport can clamp the same observed offset. Any other move
      // must produce its own stabilized Paginator event before it can save.
      const expected = Math.min(offset, Math.max(0, clip.scrollHeight - clip.clientHeight));
      if (Math.abs(clip.scrollTop - expected) > 0.5) return;
      const record = v3NavigationRecord(host, "scroll-stable");
      if (record && v3NavigationRecordIsCurrent(host, record)) {
        scheduleV3ReadingPositionSave(host, record.reason, record.navigationToken);
        scheduleV3SemanticReturnExpiry(host, true);
        renderV3SemanticReturn(host);
      }
    };
    host._v3CommitPendingScroll = commit;
    host._v3ScrollSaveTimer = waitForSettle ? window.setTimeout(commit, 300) : null;
  };
  pager.onSpreadChange = (cur, tot, pageChanged = true) => {
    if (pageChanged) (host.updateUI || host._updateUI)?.call(host, cur, tot);
    const clip = pager.clip;
    if (clip) queueScrollSave(clip, true);
  };
  let input: { clip: HTMLElement; session: V3ReaderHostMutable["_v3Session"]; generation?: number;
    token: unknown; intent?: number; programmaticTimer?: number; resume?: object; offset: number; until: number } | null = null;
  pager.onScrollActivity = (clip, event) => {
    if (!event) {
      input = null;
      return;
    }
    if (!Platform.isAndroidApp || !event.isTrusted) return;
    // The timer identity survives expiry, so a gesture can span the end of
    // the quiet period but cannot cross a subsequent programmatic jump.
    const programmaticTimer = host._v3ProgrammaticScrollTimer;
    const resume = host._v3LayoutNavigation?.confirmedScrollResume;
    const reflowTimer = !host._v3ProgrammaticScroll ? undefined
      : resume && resume.restoreTimer === programmaticTimer ? resume.restoreTimer : host._v3ReflowScrollTimer;
    if (!canObserve(reflowTimer) || clip.ownerDocument.getSelection()?.isCollapsed === false) {
      input = null;
      return;
    }
    const session = host._v3Session;
    const now = Date.now();
    if (input && (input.clip !== clip || input.session !== session || input.generation !== session?.currentGeneration
      || input.programmaticTimer !== programmaticTimer || input.token !== host._v3Token
      || input.intent !== host._v3IntentToken || input.resume !== resume || input.until < now)) input = null;
    if (event.type !== "scroll") {
      const verticalWheel = event.type === "wheel" && !(event as WheelEvent).ctrlKey && (event as WheelEvent).deltaY !== 0;
      const singleTouch = event.type === "touchmove" && (event as TouchEvent).touches.length === 1;
      if (event.defaultPrevented || !(verticalWheel || singleTouch)) {
        input = null;
        return;
      }
      // A second touchmove may already expose the next scroll event's offset.
      // Compare against the last observed scroll, not the most recent finger sample.
      input = { clip, session, generation: session?.currentGeneration, token: host._v3Token,
        intent: host._v3IntentToken, programmaticTimer, resume, offset: input?.offset ?? clip.scrollTop, until: now + 500 };
      return;
    }
    if (!input) return;
    const clamped = Math.min(input.offset, Math.max(0, clip.scrollHeight - clip.clientHeight));
    if (Math.abs(clamped - clip.scrollTop) <= 0.5) return;
    // Android can report a stable offset long after a toolbar resize. Only
    // actual motion paired with input may turn a confirmed legacy point into
    // a newly captured position. Keep the restore timer for later frames
    // of the same gesture while programmatic scroll is still suppressed.
    if (resume) resume.awaitingInput = false;
    input.offset = clip.scrollTop;
    input.until = now + 500;
    // The normal Paginator callback is suppressed for 400 ms after reflow.
    // Debounce this verified movement independently in that window. Otherwise
    // keep only the early receipt consumed by an intervening resize or close.
    queueScrollSave(clip, reflowTimer !== undefined, reflowTimer);
  };
  return pager;
}

function createReaderFrame(
  host: V3ReaderHostMutable,
  mobile: boolean,
  onNav: (dir: string) => void,
  onCloseAction: () => void,
  onOverlayClick: () => void,
  onBuildToc: () => void,
  onBuildHl: () => void,
  onBuildFind: () => void,
  bindDocListener: (doc: Document, type: string, handler: EventListener) => void,
): void {
  const root = host.contentEl;
  const doc = root.ownerDocument;
  root.replaceChildren();
  if (!mobile) root.classList.add("obe-view");

  const pbar = makeEl(doc, "div", "obe-pbar", root);
  host.pbarFill = makeEl(doc, "div", "obe-pbar-fill", pbar);

  const top = makeEl(doc, "div", "obe-top", root);
  const closeBtn = makeEl(doc, "div", "obe-ibtn obe-reader-close", top);
  closeBtn.setAttribute("role", "button");
  closeBtn.tabIndex = 0;
  v3ReaderIcon(closeBtn, "arrow-left");
  closeBtn.setAttribute("aria-label", uiText(mobile ? "Close reader" : "Open library"));
  closeBtn.addEventListener("click", onCloseAction);

  host.titleEl = makeEl(doc, "div", "obe-top-title", top);
  host.titleEl.textContent = host._v3BookTitle || getPluginDisplayName(host.plugin, uiText("Book reader"));

  const surface = buildReadingSurface(root, {
    mobile, tapZones: host.plugin.settings.navMode === "click",
    jumpLabel: uiText("Go to page"), decorate: v3ReaderIcon,
    turn: onNav, dismiss: onOverlayClick,
    jump() {
      if (host._readerUi || !isV3ReaderMode(host) || !host.pager.total) return;
      const pager = host.pager;
      const active = () => host.pager === pager && host.locEl === surface.locEl && isV3ReaderMode(host);
      void import("../reader-actions/dialogs").then(({ GoToPageModal }) => {
        if (!active() || host._readerUi) return;
        const choose = (page: number) => {
          if (active()) jumpV3ReaderPage(host, page - 1);
        };
        new GoToPageModal(host.app, pager.total, pager.spread, choose).open();
      }).catch(() => undefined);
    },
  });
  Object.assign(host, surface);
  onBuildToc();
  onBuildHl();
  onBuildFind();

  const popupCreator = root as HTMLElement & { createDiv?: (cls: string) => HTMLElement };
  host.hlPopup = typeof popupCreator.createDiv === "function"
    ? popupCreator.createDiv("obe-hl-popup")
    : makeEl(doc, "div", "obe-hl-popup", root);
  host.hlPopup.addEventListener("mousedown", (event) => {
    event.preventDefault();
    // Obsidian Mobile restores the hidden status bar on bubbling window mousedown,
    // which resizes the reader viewport and destroys an open selection popup via reflow.
    if (mobile) event.stopPropagation();
  });
  bindMobileHighlightPopupKeyboard(host, host.hlPopup);
  addSelectionBarButtons(host as never, host.hlPopup);
  addSelectionMoreButton(host as never, host.hlPopup);

  const area = surface.areaEl;
  const selDoc = docOf(area);
  bindDocListener(selDoc, "selectionchange", () => host._scheduleSelCheck());
  const dismissOutside = (event: Event): void => {
    if (!host._editHlId) return;
    const target = event.target as Node | null;
    if (target && host.hlPopup?.contains(target)) return;
    if (isHtmlElement(target) && target.closest(".obe-hl")) return;
    host._hideHlPopup(mobile ? { clearNativeSelection: false } : undefined);
  };
  bindDocListener(selDoc, "pointerdown", dismissOutside);
  if (!mobile) bindDocListener(selDoc, "mousedown", dismissOutside);

  area.addEventListener("pointerdown", (event) => rememberHighlightPointer(host, event));
  if (!mobile) area.addEventListener("mouseup", () => host._scheduleSelCheck());
  area.addEventListener("click", (event) => {
    if (host._readerUi) return;
    const target = event.target;
    const refEl = isHtmlElement(target) ? target.closest("[data-obe-ref]") : null;
    if (refEl) {
      event.preventDefault();
      event.stopPropagation();
      const ref = refEl.getAttribute("data-obe-ref");
      if (followFootnote(host as never, ref)) return;
    }
    const imgEl = isHtmlElement(target) ? target.closest<HTMLImageElement>("img") : null;
    if (imgEl?.src) {
      event.preventDefault();
      openImageLightbox({ src: imgEl.currentSrc || imgEl.src, alt: imgEl.alt || undefined }, host.app, imgEl);
      return;
    }
    const span = isHtmlElement(target) ? target.closest(".obe-hl") : null;
    if (span) {
      event.preventDefault();
      host._openHlEdit(span.getAttribute("data-hl-id"));
    } else if (host._editHlId) {
      host._hideHlPopup();
    }
  });

  if (!mobile) bindContextMenu(host, area);
  if (!mobile) bindDesktopKeyboard(host, selDoc, bindDocListener, onNav);
  bindTouchNavigation(host, area, onNav);
  installV3ReaderUi(host);
}

function bindContextMenu(host: V3ReaderHostMutable, area: HTMLElement): void {
  area.addEventListener("contextmenu", (event) => {
    // Obsidian Mobile uses the touch selection popup instead of a desktop context menu.
    if (isMobileHost(host.app)) return;
    const selection = readMenuSelection(selOf(area));
    const flow = host.pager.flow;
    if (!selection || !flow) return;
    const { text, ranges } = selection;
    if (isV3ReaderMode(host)) {
      if (!readerContentReady(host) || host._v3Closing || host.plugin._dataDisposed) return;
      const target = event.target as Node | null;
      const active = docOf(area)?.activeElement;
      const targetEl = isHtmlElement(target) ? target : target?.parentElement;
      const editable = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
      if (!target?.nodeType || !flow.contains(target)
        || targetEl?.closest(editable)
        || (isHtmlElement(active) && host.contentEl.contains(active) && active.closest(editable))) return;
      for (const range of ranges) {
        const start = range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement;
        const end = range.endContainer.nodeType === 1 ? range.endContainer as Element : range.endContainer.parentElement;
        if (!readerRangeInsideFlow(host, range) || start?.closest(editable) || end?.closest(editable)) return;
      }
    } else if (!flow.contains(ranges[0].startContainer)) {
      return;
    }

    event.preventDefault();
    // Capture pending selection before opening the native Menu so focus shifts do not lose it.
    host._onSelectionCheck();
    const capturedPending = host._pendingSel;
    const capturedToken = host._v3Token;
    const capturedSession = host._v3Session;
    const restoreCapturedSelection = (): void => {
      const liveSel = selOf(area);
      if (liveSel && !liveSel.isCollapsed && liveSel.rangeCount) {
        host._onSelectionCheck();
        return;
      }
      if (!host._pendingSel && capturedPending && host._v3Token === capturedToken && host._v3Session === capturedSession) {
        host._pendingSel = capturedPending;
      }
    };

    const menu = new Menu();
    const range = isV3ReaderMode(host) ? ranges[0].cloneRange() : null;
    const quote = isV3ReaderMode(host) && range
      ? captureV3ReaderQuote(host, { text }, { range, v3Snapshot: v3SelectionFromRange(host, range, "highlight") })
      : undefined;

    menu.addItem((item) => item.setTitle(uiText("Copy as quote")).setIcon("text-quote").onClick(() => {
      const state = quote as { isCurrent?: () => boolean } | undefined;
      if (state?.isCurrent?.()) host._hideHlPopup();
      return copyV3ReaderQuote(quote);
    }));
    menu.addItem((item) => item.setTitle(uiText("Note")).setIcon("message-square").onClick(() => {
      restoreCapturedSelection();
      const pending = host._pendingSel;
      const current = host._currentHl();
      const editId = host._editHlId;
      host._hideHlPopup({ preservePending: Boolean(pending) });
      if (current) openAttachedNoteForView(host, current, editId, pending);
    }));
    menu.addSeparator();
    for (const color of hlColors) {
      menu.addItem((item) => item.setTitle(uiText("Marked: {0}", highlightColorName(color.id))).onClick(() => {
        restoreCapturedSelection();
        host._applyPopupColor(color.id);
      }));
    }
    menu.showAtMouseEvent(event);
  });
}

function bindDesktopKeyboard(
  host: V3ReaderHostMutable,
  selDoc: Document,
  bindDocListener: (doc: Document, type: string, handler: EventListener) => void,
  onNav: (dir: string) => void,
): void {
  bindDocListener(selDoc, "keydown", (raw) => {
    if (host._readerUi || !host.areaEl || !readerContentReady(host)) return;
    fallbackKey(raw as KeyboardEvent, host.areaEl, host.containerEl,
      () => host.app.workspace.getActiveViewOfType(host.constructor as never) as unknown === host, onNav);
  });
}

function bindTouchNavigation(host: V3ReaderHostMutable, area: HTMLElement, onNav: (dir: string) => void): void {
  bindFallbackSwipe(area, {
    enabled: () => !host._readerUi,
    begin() {
      host._selectionGestureActive = true;
      host._selectionGestureEnding = false;
      resetSelectionFinalReconcile(host);
    },
    abort() {
      host._selectionGestureActive = false;
    },
    finish() {
      host._selectionGestureActive = false;
      host._selectionGestureEnding = true;
      scheduleSelectionFinalReconcile(host);
    },
    selected() {
      const selection = selOf(area);
      return Boolean(selection && !selection.isCollapsed);
    },
    inside(x, y) {
      const selection = selOf(area);
      return selection ? selectionContainsPoint(selection, x, y) : false;
    },
    dismiss: () => host._hideHlPopup(),
    claim() {
      if (host._selTimer) window.clearTimeout(host._selTimer);
      clearReaderSelection(host);
    },
    move: onNav,
  });
}

function handleSelectionCheck(host: V3ReaderHostMutable): void {
  if (isV3ReaderMode(host) && host._v3PendingSelectionWrite
    && host._pendingSel?.selectionToken === host._v3PendingSelectionWrite.selectionToken) {
    const live = selOf(host.areaEl);
    if (!live || live.isCollapsed || live.rangeCount === 0) return;
    const operation = host._v3HighlightOperation;
    if (operation && ["preparing", "processing"].includes(operation.phase)
      && operation.state.selectionToken === host._pendingSel.selectionToken
      && v3HighlightOperationIsCurrent(host, operation)
      && v3NativeSelectionMatches(host, { kind: "epub-text", payload: host._pendingSel.v3Snapshot?.payload })) return;
  }

  if (host._v3BufferedHighlightControl && selOf(host.areaEl)?.isCollapsed) {
    flushQueuedAnnotationRender(host);
    return;
  }
  if (host._selectionMenu?._obeMobileHighlightPopup) {
    if (host._mobileHlPopupAction || mobileHighlightPopupSelectionIsTransient(host)) return;
    if (mobileHighlightPopupSelectionIsCurrent(host)) return;
    host._hideHlPopup({ clearNativeSelection: false });
  }
  if (host._editHlId || host._selectionMenu || host._highlightPointerTarget) return;

  const menuClosed = host._selectionMenuJustClosed;
  const gestureEnding = host._selectionGestureEnding;
  const finalReconcile = host._selectionFinalReconcile === true;
  host._selectionMenuJustClosed = false;
  host._selectionGestureEnding = false;
  host._selectionFinalReconcile = false;

  const sel = selOf(host.areaEl);
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    if (isV3ReaderMode(host) && !host._pendingSel && !host.hlPopup?.classList.contains("obe-hl-popup-on")) {
      flushQueuedAnnotationRender(host);
      return;
    }
    const keepVisual = !finalReconcile && (menuClosed || host._selectionGestureActive || gestureEnding);
    if (keepVisual && (host._pendingSel || host._selectionVisualOwner === "app-css")) {
      host._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: Boolean(host._pendingSel) });
      return;
    }
    host._hideHlPopup({ clearNativeSelection: false });
    return;
  }

  const range = sel.getRangeAt(0);
  if (readerRangeInsideFlow(host, range)) paintSelectionOnView(host, range);
  else clearReaderSelectionPaint(host);

  const pending = preparePendingSelection(host, range);
  if (!pending.ok || !pending.range) {
    console.warn("GlossTrail: selection rejected", pending.reason);
    host._hideHlPopup({ clearNativeSelection: false });
    return;
  }

  const previous = host._pendingSel;
  const same = JSON.stringify(previous?.v3Snapshot) === JSON.stringify(pending.v3Snapshot)
    && previous?.mode === pending.mode && previous?.v3BookId === pending.v3BookId
    && previous?.v3HostToken === pending.v3HostToken && previous?.v3Session === pending.v3Session;

  const nextPending: V3PendingSelection = {
    ...(pending.parts?.[0] ?? {}),
    parts: pending.parts ?? [],
    text: pending.text,
    anchor: pending.anchor,
    range: pending.range,
    section: pending.selection?.section,
    sessionGeneration: pending.sessionGeneration,
    mode: pending.mode,
    v3Snapshot: pending.v3Snapshot,
    v3BookId: pending.v3BookId,
    v3HostToken: pending.v3HostToken,
    v3Session: pending.v3Session,
    selectionToken: same && previous ? previous.selectionToken : newReaderAnnotationId(),
  };

  if (same && previous) {
    if (previous.annotationId) nextPending.annotationId = previous.annotationId;
    if (previous.highlightIds) nextPending.highlightIds = previous.highlightIds;
    if (previous.legacyHighlightId) nextPending.legacyHighlightId = previous.legacyHighlightId;
  } else {
    if (isV3ReaderMode(host)) {
      host._v3NoteRequest = null;
      closeV3HighlightPopup(host, true);
    }
    host._pendingAnnotationId = null;
  }

  host._pendingSel = nextPending;
  if (isMobileHost(host.app) && !host._selectionGestureActive && host._selectionGestureCancelled && !same) {
    // OS long-press timeouts or teardrop handle drags can emit a new selection without DOM touchend.
    host._selectionGestureCancelled = false;
  }
  if (host._readerUi && (host._selectionGestureActive || host._selectionGestureCancelled)) {
    host._hideHlPopup({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: true });
    return;
  }
  host._showHlPopup(selectionRect(pending.range, host.areaEl));
}

function buildHighlightsList(host: V3ReaderHostMutable, panel: HTMLElement): void {
  if ((host as { _v3ContentsUi?: unknown })._v3ContentsUi && isV3ReaderMode(host)) {
    buildV3ContentsHighlights(host, panel);
    return;
  }
  const doc = panel.ownerDocument;
  panel.replaceChildren();
  const title = makeEl(doc, "div", "obe-pan-title", panel);
  title.textContent = uiText("Highlights");
  const rows = highlightRowsForView(host);
  renderV3RetainedDrafts(host, panel);
  renderV3PendingRecovery(host, panel);
  if (host._readerUi && host.panelOpen === "highlights") syncV3ReaderPanel(host);
  if (rows.length === 0) {
    const empty = makeEl(doc, "div", "obe-toc-empty", panel);
    empty.textContent = uiText("No highlights yet. Select a passage and choose a color.");
    return;
  }

  const list = makeEl(doc, "div", "obe-toc-list", panel);
  for (const row of rows) {
    const rowState = readerMutationState(host);
    const item = makeEl(doc, "div", "obe-hl-item", list);
    const swatch = hlColors.find(option => option.id === row.color) ?? hlColors[0];
    appendSummary(item, { text: row.text, color: swatch.css, chapter: row.chapter, comment: row.comment });

    const showMenu = (event: MouseEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (rowState && !readerMutationIsCurrent(host, rowState)) return;
      const menu = new Menu();
      menu.addItem((it) => it.setTitle(uiText(highlightHasNote(row.comment) ? "Edit note" : "Note")).setIcon("message-square").onClick(() => {
        openAttachedNoteForView(host, row, row.id, null);
      }));
      addHighlightRemovalItems(menu, host, row.id, highlightHasNote(row.comment));
      menu.showAtMouseEvent(event);
    };

    const addAction = (cls: string, icon: string, label: string) => {
      const button = makeEl(doc, "button", cls, item);
      button.type = "button";
      button.setAttribute("aria-label", label);
      v3ReaderIcon(button, icon);
      return button;
    };
    addAction("obe-hl-more", "more", uiText("More")).addEventListener("click", showMenu);
    const delBtn = addAction("obe-hl-del", "trash", uiText("Remove highlight"));
    delBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (rowState && !readerMutationIsCurrent(host, rowState)) return;
      if (highlightHasNote(row.comment)) showHighlightRemovalMenu(host, row.id, true, event);
      else void runHighlightAction(host, row.id, () => removeHighlightForView(host, row.id, { entry: row.entry, state: rowState ?? undefined }), "Could not remove the highlight");
    });

    item.addEventListener("click", () => {
      if (!rowState || readerMutationIsCurrent(host, rowState)) host.goToHighlight(row.id);
    });
    item.addEventListener("contextmenu", showMenu);
  }
}

function showPopupImpl(host: V3ReaderHostMutable, rect: DOMRect | null, rebuildDesktop: () => void): void {
  const popup = host.hlPopup;
  if (!popup) return;
  if (isMobileHost(host.app)) {
    host._mobileHlPopupRect = rect;
    host._mobileHlPopupTarget = snapshotHighlightPopupTarget(host);
    renderMobileHighlightPopup(host, "root", host._mobileHlPopupTarget);
  } else if (popup.hasAttribute("data-obe-v3-transient-controls")) {
    popup.replaceChildren();
    rebuildDesktop();
  }
  popup.removeAttribute("data-obe-v3-transient-controls");
  popup.classList.add("obe-hl-popup-on");
  host._readerUi?.setHighlightPopupVisible?.(true);
  if (rect) positionHighlightPopup(host as never, rect, 230, 46);
}

function hidePopupImpl(
  host: V3ReaderHostMutable,
  { clearNativeSelection = true, clearSelectionPaint = true, preservePending = false } = {},
): void {
  if (isV3ReaderMode(host)) closeV3HighlightPopup(host, !preservePending);
  if (clearNativeSelection) clearNativeReaderSelection(host);
  if (clearSelectionPaint) clearReaderSelectionPaint(host);
  if (isV3ReaderMode(host) && !preservePending) flushQueuedAnnotationRender(host);
  closeHighlightSelectionMenu(host);
  clearMobileHighlightPopupState(host);
  if (!preservePending) {
    host._pendingSel = null;
    host._pendingAnnotationId = null;
  }
  host._editHlId = null;
  host.hlPopup?.classList.remove("obe-hl-popup-on");
  host._readerUi?.setHighlightPopupVisible?.(false);
  if (host._readerUi) releaseV3ReaderOverlay(host, "popup", false);
  if (host._v3DeferredPopupResize && !host._v3Closing) {
    host._v3DeferredPopupResize = false;
    host._v3KeyboardResize?.();
  }
}

function openHighlightEdit(host: V3ReaderHostMutable, id: string | null): void {
  if (!id) return;
  const preview = host._v3HighlightPreviews?.get(id);
  if (preview?.removing && preview.isCurrent()) {
    clearHighlightPointerGuard(host);
    return;
  }
  const span = host.pager.flow?.querySelector(`[data-hl-id="${CSS.escape(id)}"]`);
  if (!span) return;
  if (isV3ReaderMode(host) && span.matches("[data-obe-v3-pending-highlight],[data-obe-v3-pending-color]")) {
    openV3PendingHighlightControls(host, span);
    return;
  }
  const entry = highlightRowsForView(host).find((row) => row.id === id);
  if (!entry) return;
  host._hideHlPopup({ clearNativeSelection: false });
  if (isV3ReaderMode(host)) host._v3NoteRequest = null;
  host._editHlId = id;
  if (isV3ReaderMode(host)) openStoredHighlightEditWhenReady(host, id);
  else host._showHlPopup(span.getBoundingClientRect());
}

function applyThemePalette(target: HTMLElement, settings: Record<string, unknown>, onExtra?: (palette: ReaderThemePalette) => void): void {
  const palette = resolveReaderTheme(settings);
  target.style.setProperty("--obe-bg", palette.bg);
  target.style.setProperty("--obe-text", palette.text);
  target.style.setProperty("--obe-ui", palette.ui);
  target.style.setProperty("--obe-border", palette.border);
  target.style.setProperty("--obe-accent", palette.accent);
  target.style.setProperty("--obe-muted", palette.muted);
  onExtra?.(palette);
}

export class V3DesktopReaderBase extends ItemView {
  file: unknown = null;
  ext: unknown = null;
  pager: Paginator;
  bookHtml = "";
  epubToc: unknown[] = [];
  epubPageList: unknown[] = [];
  tocItems: unknown[] = [];
  panelOpen: string | null = null;
  plugin: V3ReaderHostMutable["plugin"];
  session: unknown = null;
  _markdownAnnotationsReady = false;
  _navigationRenderToken: unknown = null;
  _layoutGeneration: unknown = null;
  _loadToken = 0;
  _readerLoading = false;
  _resizeTimer: ReturnType<typeof setTimeout> | null = null;
  _resizeRelayoutRequest: Record<string, unknown> | null = null;
  _resizeObs: ResizeObserver | null = null;
  _lastWidth = 0;
  _laidOutWidth = 0;
  _pendingSel: V3PendingSelection | null = null;
  _pendingAnnotationId: string | null = null;
  _editHlId: string | null = null;
  _selectionMenu: V3ReaderHostMutable["_selectionMenu"] = null;
  _selectionMenuJustClosed = false;
  _selectionGestureActive = false;
  _selectionGestureEnding = false;
  _selectionFinalReconcile = false;
  _highlightPointerTarget: unknown = null;
  _highlightPointerTimer: ReturnType<typeof setTimeout> | null = null;
  _inFlight = new Map<unknown, unknown>();
  _localeUnsubscribe: (() => void) | null = null;
  _uiBindings: ReturnType<typeof createUiBindings>;
  areaEl?: HTMLElement;
  declare titleEl: HTMLElement;
  locEl?: HTMLElement;
  pctEl?: HTMLElement;
  pbarFill?: HTMLElement;
  overlayEl?: HTMLElement;
  settPan?: HTMLElement;
  tocPan?: HTMLElement;
  hlPan?: HTMLElement;
  findPan?: HTMLElement;
  hlPopup?: HTMLElement;
  _v3BookId?: string | null;
  _v3BookTitle?: string;
  _v3Token?: unknown;
  _v3Closing?: boolean;
  _v3SwitchRequest?: unknown;
  _v3ResolveLayoutReady?: unknown;
  _v3ResolveRouteReady?: unknown;
  _v3StatusKey?: unknown;
  _v3StatusArgs?: unknown;
  _v3Session?: V3ReaderHostMutable["_v3Session"];
  _v3Keyboard?: { blocksResize?: () => boolean; ignoresScroll?: () => boolean };
  _v3KeyboardResize?: () => void;
  _readerUi?: V3ReaderHostMutable["_readerUi"] = null;
  _readerUiCloseRequest?: boolean;
  _tocRender?: (() => void) | null = null;
  _findTimer: ReturnType<typeof setTimeout> | null = null;
  _findOpening: unknown = null;
  _selTimer: ReturnType<typeof setTimeout> | null = null;
  _selectionFinalTimer: ReturnType<typeof setTimeout> | null = null;
  _v3OriginalHighlightsOpening: object | null = null;
  _v3ContentsUi: { hide: () => void } | null = null;
  _v3ContentsOpening: unknown = null;
  _v3BookmarkRead: { controller: AbortController } | null = null;
  _v3ReturnHistory?: unknown[];
  _mobileHlPopupLevel?: string | null;
  _mobileHlPopupTarget?: Record<string, unknown> | null;
  private releaseFrameDocument?: () => void;

  constructor(leaf: WorkspaceLeaf, plugin: V3ReaderHostMutable["plugin"]) {
    super(leaf);
    this.plugin = plugin;
    this._uiBindings = createUiBindings();
    this.pager = attachSpreadChangeSave(this);
  }

  override getViewType(): string { return "ob-ebook-reader"; }
  override onPaneMenu(menu: Menu, source: Parameters<ItemView["onPaneMenu"]>[1]): void { super.onPaneMenu(menu, source); }
  override getDisplayText(): string { return this._v3BookTitle || getPluginDisplayName(this.plugin, uiText("Book reader")); }
  override getIcon(): string { return "book-open"; }
  override getState(): Record<string, unknown> { return { bookId: this._v3BookId }; }

  override async onOpen(): Promise<void> {
    if (!isV3ReaderMode(this)) return;
    this.buildDOM();
    this._localeUnsubscribe = this._localeUnsubscribe || subscribeUiLocale(this, () => this.refreshLocale());
    this._v3KeyboardResize = () => {
      if (!readerContentReady(this) || this._v3Keyboard?.blocksResize?.() || this.containerEl.offsetParent === null) return;
      const area = this.areaEl;
      if (!area) return;
      const w = area.clientWidth;
      const h = area.clientHeight;
      if (!w || !h) return;
      // The first notification can arrive before the initial build settles.
      // Keep the last successful width for retries after a failed reflow.
      const width = this._laidOutWidth || this.pager.builtWidth;
      const heightChanged = this.pager.builtHeight > 0 && Math.abs(h - this.pager.builtHeight) >= 8;
      if (Math.abs(w - width) < 8 && !heightChanged) return;
      const session = this._v3Session;
      if (!session) return;

      const owner = {
        root: this.contentEl,
        leaf: this.leaf,
        hostToken: this._v3Token,
        session,
        generation: session.currentGeneration,
      };
      const contextCurrent = (): boolean => this.contentEl === owner.root
        && this.leaf === owner.leaf
        && owner.leaf?.view === this
        && v3HostIsCurrent(this, owner.hostToken, owner.session, owner.generation);
      if (!contextCurrent()) return;

      const delay = (this.app as App & { isMobile?: boolean })?.isMobile ? 500 : 260;
      if (this._resizeTimer) window.clearTimeout(this._resizeTimer);
      this._resizeTimer = null;
      this._settleResizeRelayoutRequest(this._resizeRelayoutRequest);
      const request: Record<string, unknown> = { ...owner, statusKey: this._v3StatusKey, statusArgs: this._v3StatusArgs };
      trackV3ReaderLoadingLayout(this, request);
      this._resizeRelayoutRequest = request;
      this._setRelayout(true);

      const ownsBusy = (): boolean => this._resizeRelayoutRequest === request;
      const canPublishError = (): boolean => ownsBusy() && contextCurrent() && !this._v3Closing
        && this._v3StatusKey === request.statusKey && this._v3StatusArgs === request.statusArgs;

      const timer = window.setTimeout(() => {
        if (this._resizeTimer === timer) this._resizeTimer = null;
        request.loadingRunning = true;
        void Promise.resolve().then(() => {
          if (!ownsBusy() || !contextCurrent() || this._v3Closing || this._v3Keyboard?.blocksResize?.()) return;
          const fw = this.areaEl?.clientWidth ?? 0;
          const fh = this.areaEl?.clientHeight ?? 0;
          if (!fw || !fh || this.containerEl.offsetParent === null) return;
          const fhChanged = this.pager.builtHeight > 0 && Math.abs(fh - this.pager.builtHeight) >= 8;
          if (Math.abs(fw - this._laidOutWidth) < 8 && !fhChanged) return;
          return this.repaginate();
        }).catch((error) => {
          console.error("GlossTrail: original V3 resize reflow failed", error);
          request.loadingError = error;
          if (!canPublishError()) return;
          try { setV3ReaderStatus(this, "Could not reflow book"); } catch { /* status banner optional */ }
        }).finally(() => {
          request.loadingRunning = false;
          this._settleResizeRelayoutRequest(request);
        });
      }, delay);
      this._resizeTimer = timer;
    };

    if (this.areaEl && typeof ResizeObserver !== "undefined") {
      this._resizeObs = new ResizeObserver(this._v3KeyboardResize);
      this._resizeObs.observe(this.areaEl);
    }
  }

  refreshLocale(): void {
    if (!this.contentEl.isConnected || !this.pbarFill) return;
    const refreshPanel = (panel: HTMLElement | undefined, draw: () => void): void => {
      if (!panel) return;
      const snapshot = captureUiState(panel);
      draw();
      restoreUiState(panel, snapshot);
    };
    void this._uiBindings.refresh();
    const closeBtn = this.contentEl.querySelector(".obe-reader-close");
    if (closeBtn) closeBtn.setAttribute("aria-label", uiText("Open library"));
    const moreBtn = this.contentEl.querySelector(".obe-reader-more");
    if (moreBtn) moreBtn.setAttribute("aria-label", uiText("More"));
    this.locEl?.setAttribute("aria-label", uiText("Go to page"));
    if (this._v3ReturnHistory?.length) renderV3SemanticReturn(this);
    this._refreshHighlightPopupLocale();
    refreshPanel(this.tocPan, () => this.buildTocPanel());
    refreshPanel(this.findPan, () => this.buildFindPanel());
    refreshPanel(this.hlPan, () => this.buildHlPanel());
    if (this.pager.total) this.updateUI(this.pager.spread, this.pager.total);
  }

  _refreshHighlightPopupLocale(): void {
    const popup = this.hlPopup;
    if (!popup) return;
    if (isMobileHost(this.app) && this._mobileHlPopupLevel) {
      renderMobileHighlightPopup(this, this._mobileHlPopupLevel, this._mobileHlPopupTarget);
      return;
    }
    const labelBtn = (selector: string, key: string): void => {
      const el = popup.querySelector(selector);
      if (el) el.setAttribute("aria-label", uiText(key));
    };
    labelBtn(".obe-hl-copy", "Copy text");
    labelBtn(".obe-hl-note", "Note");
    labelBtn(".obe-hl-menu", "More");
    popup.querySelectorAll(".obe-hl-sw:not(.obe-hl-copy):not(.obe-hl-note):not(.obe-hl-menu)").forEach((el, idx) => {
      const color = hlColors[idx];
      if (color) el.setAttribute("aria-label", highlightColorName(color.id));
    });
  }

  private readingPulse?: ReadingPulse;

  _flashBlock(idx: number): void {
    (this.readingPulse ??= new ReadingPulse()).show(this.pager.blockEl(idx) as HTMLElement | null);
  }

  _jumpToBlock(block: number, flash = true): void { if (isV3ReaderMode(this)) jumpV3OriginalReaderBlock(this, block, flash); }

  _setRelayout(on: boolean): void {
    if (!on) veil.hide(this);
    showLayoutActivity(this.contentEl, on);
  }

  _settleResizeRelayoutRequest(request: Record<string, unknown> | null): boolean {
    if (request && !request.loadingRunning) (request.settleLoading as (() => void) | undefined)?.();
    if (!request || this._resizeRelayoutRequest !== request) return false;
    this._resizeRelayoutRequest = null;
    if (this.contentEl === request.root) {
      try { this._setRelayout(false); } catch (error) { console.error("GlossTrail: V3 resize busy cleanup failed", error); }
    }
    return true;
  }

  async repaginate(): Promise<void> {
    if (isV3ReaderMode(this)) return reflowV3OriginalReader(this);
  }

  buildDOM(): void {
    this.releaseFrameDocument?.();
    const listeners: [string, EventListener][] = [];
    const mutable = this as unknown as V3ReaderHostMutable;
    createReaderFrame(
      mutable,
      false,
      (dir) => this.nav(dir),
      () => { void this.plugin.openLibrary?.(); },
      () => this.closePanel(),
      () => this.buildTocPanel(),
      () => this.buildHlPanel(),
      () => this.buildFindPanel(),
      (_doc, type, handler) => listeners.push([type, handler]),
    );
    this.releaseFrameDocument = observeReaderDocument(this.contentEl, (doc) => {
      for (const [type, handler] of listeners) doc.addEventListener(type, handler);
      return () => {
        for (const [type, handler] of listeners) doc.removeEventListener(type, handler);
      };
    });
    this.applyVars();
  }

  applyVars(): void {
    applyThemePalette(this.contentEl, this.plugin.settings, (palette) => {
      this.contentEl.classList.toggle("obe-eink", this.plugin.settings.einkMode === true);
      if (isV3ReaderMode(this)) syncV3ReaderHostSurface(this, palette.bg);
    });
  }

  nav(dir: string): void { if (isV3ReaderMode(this)) navigateV3ReaderHost(this, dir); }

  updateUI(cur: number, total: number): void { presentReaderPage(this, cur, total); }

  buildTocPanel(): void { if (isV3ReaderMode(this)) buildV3ReaderTocPanel(this); }

  buildFindPanel(): void { mountReaderSearch(this); }

  togglePanel(name: string): void { requestReaderPanel(this, name); }

  closePanel(): void { dismissReaderPanel(this); }

  reloadView(): Promise<void> | undefined { return isV3ReaderMode(this) ? reflowV3OriginalReader(this) : undefined; }
  _renderFlowHighlights(): Promise<unknown> | undefined {
    return isV3ReaderMode(this)
      ? renderV3HighlightMarks(this, this._v3Token, this._v3Session, this._v3Session?.currentGeneration) as unknown as Promise<unknown>
      : undefined;
  }

  _scheduleSelCheck(): void {
    if (this._v3Closing || !this.contentEl?.isConnected) return;
    if (this._selTimer) window.clearTimeout(this._selTimer);
    this._selTimer = window.setTimeout(() => this._onSelectionCheck(), 60);
  }

  _onSelectionCheck(): void { handleSelectionCheck(this); }

  buildHlPopup(): void {
    const popup = this.hlPopup;
    if (!popup) return;
    popup.replaceChildren();
    popup.removeAttribute("data-obe-v3-transient-controls");
    addSelectionBarButtons(this as never, popup);
    addSelectionMoreButton(this as never, popup);
  }

  async _applyPopupColor(colorId: string): Promise<void> {
    if (isV3ReaderMode(this)) return applyV3OriginalPopupColor(this, colorId);
  }

  async _createHighlight(sel: unknown, colorId: string): Promise<{ status: string; reason?: string }> {
    return isV3ReaderMode(this) ? saveV3OriginalSelection(this, sel, colorId) : { status: "failed", reason: "unsupported-mode" };
  }

  _currentHl(): ReturnType<V3ReaderHostMutable["_currentHl"]> {
    if (!isV3ReaderMode(this)) return null;
    if (this._editHlId) return (v3BufferedHighlightRow(this) || highlightRowsForView(this).find((r) => r.id === this._editHlId) || null) as never;
    return this._pendingSel ? { text: this._pendingSel.text || "", color: null, bookTitle: this._v3BookTitle || "" } : null;
  }

  _openHlEdit(id: string | null): void { openHighlightEdit(this, id); }

  _showHlPopup(rect: DOMRect | null): void {
    const popup = this.hlPopup;
    if (!popup) return;
    showPopupImpl(this, rect, () => {
      addSelectionBarButtons(this as never, popup);
      addSelectionMoreButton(this as never, popup);
    });
  }

  _hideHlPopup(options?: Record<string, unknown>): void { hidePopupImpl(this, options); }

  goToHighlight(id: string): Promise<boolean> | undefined {
    if (!isV3ReaderMode(this)) return undefined;
    const entry = highlightRowsForView(this).find((r) => r.id === id)?.entry;
    return entry ? navigateV3OriginalHighlight(this, entry.locator) : undefined;
  }

  buildHlPanel(): void {
    if (this.hlPan) buildHighlightsList(this, this.hlPan);
  }

  override async onClose(): Promise<void> {
    this.releaseFrameDocument?.();
    this.releaseFrameDocument = undefined;
    this.readingPulse?.clear();
    if (this._selTimer) { window.clearTimeout(this._selTimer); this._selTimer = null; }
    if (this._selectionFinalTimer) { window.clearTimeout(this._selectionFinalTimer); this._selectionFinalTimer = null; }
    if (isV3ReaderMode(this)) await closeV3ReaderHost(this);
    this._localeUnsubscribe?.();
    this._localeUnsubscribe = null;
    this._uiBindings.clear();
    this._hideHlPopup();
    clearFoundIn(this as never);
    this._inFlight.clear();
    this._resizeObs?.disconnect();
    if (this._resizeTimer) window.clearTimeout(this._resizeTimer);
    this._resizeTimer = null;
    this._settleResizeRelayoutRequest(this._resizeRelayoutRequest);
    if (this._selTimer) { window.clearTimeout(this._selTimer); this._selTimer = null; }
    if (this._selectionFinalTimer) { window.clearTimeout(this._selectionFinalTimer); this._selectionFinalTimer = null; }
    clearHighlightPointerGuard(this);
    this._loadToken++;
  }
}

export class V3MobileReaderModal extends Modal {
  plugin: V3ReaderHostMutable["plugin"];
  _v3BookId: string | null;
  _legacyBlocked: boolean;
  file: unknown = null;
  session: unknown = null;
  _markdownAnnotationsReady = false;
  _navigationRenderToken: unknown = null;
  _layoutGeneration: unknown = null;
  _loadToken = 0;
  _readerLoading = false;
  _navigationRequest: unknown = null;
  ext: unknown = null;
  pager: Paginator;
  bookHtml = "";
  epubToc: unknown[] = [];
  epubPageList: unknown[] = [];
  tocItems: unknown[] = [];
  panelOpen: string | null = null;
  areaEl?: HTMLElement;
  declare titleEl: HTMLElement;
  locEl?: HTMLElement;
  pctEl?: HTMLElement;
  pbarFill?: HTMLElement;
  overlayEl?: HTMLElement;
  settPan?: HTMLElement;
  tocPan?: HTMLElement;
  hlPan?: HTMLElement;
  findPan?: HTMLElement;
  hlPopup?: HTMLElement;
  _pendingSel: V3PendingSelection | null = null;
  _pendingAnnotationId: string | null = null;
  _editHlId: string | null = null;
  _selectionMenu: V3ReaderHostMutable["_selectionMenu"] = null;
  _selectionMenuJustClosed = false;
  _selectionGestureActive = false;
  _selectionGestureEnding = false;
  _selectionFinalReconcile = false;
  _highlightPointerTarget: unknown = null;
  _highlightPointerTimer: ReturnType<typeof setTimeout> | null = null;
  _inFlight = new Map<unknown, unknown>();
  _localeUnsubscribe: (() => void) | null = null;
  _v3BookTitle?: string;
  _v3Token?: unknown;
  _v3Closing?: boolean;
  _v3SwitchRequest?: unknown;
  _v3ResolveLayoutReady?: unknown;
  _v3ResolveRouteReady?: unknown;
  _v3HostClosePromise: Promise<void> | null = null;
  _v3Session?: V3ReaderHostMutable["_v3Session"];
  _readerUi?: V3ReaderHostMutable["_readerUi"] = null;
  _readerUiCloseRequest?: boolean;
  _tocRender?: (() => void) | null = null;
  _findTimer: ReturnType<typeof setTimeout> | null = null;
  _findOpening: unknown = null;
  _selTimer: ReturnType<typeof setTimeout> | null = null;
  _selectionFinalTimer: ReturnType<typeof setTimeout> | null = null;
  _v3OriginalHighlightsOpening: object | null = null;
  _v3ContentsUi: { hide: () => void } | null = null;
  _v3ContentsOpening: unknown = null;
  _v3BookmarkRead: { controller: AbortController } | null = null;
  _v3CommitPendingScroll?: () => void;
  _v3ReturnHistory?: unknown[];
  _mobileHlPopupLevel?: string | null;
  _mobileHlPopupTarget?: Record<string, unknown> | null;
  _resizeObs: ResizeObserver | null = null;
  _rsT: ReturnType<typeof setTimeout> | null = null;
  _resizeTimer: ReturnType<typeof setTimeout> | null = null;
  _resizeRelayoutRequest: Record<string, unknown> | null = null;
  _v3Keyboard?: { blocksResize?: () => boolean; ignoresScroll?: () => boolean };
  _v3KeyboardResize?: () => void;
  private docListeners: Array<[Document, string, EventListener]> = [];

  _settleResizeRelayoutRequest(request: Record<string, unknown> | null): boolean {
    if (request && !request.loadingRunning) (request.settleLoading as (() => void) | undefined)?.();
    if (!request || this._resizeRelayoutRequest !== request) return false;
    this._resizeRelayoutRequest = null;
    return true;
  }

  constructor(app: App, plugin: V3ReaderHostMutable["plugin"], _file: unknown = null, bookId: string | null = null) {
    super(app);
    this.plugin = plugin;
    this._v3BookId = bookId;
    this._legacyBlocked = !bookId;
    this.pager = attachSpreadChangeSave(this);
  }

  // History navigation is separate from explicit close(), book switches and plugin teardown.
  onHistoryBack(): void {
    if (Platform.isAndroidApp) {
      if (this._readerUi?.backFromOverlay()) return;
      // The inherited Back path detaches the clip before the normal debounce.
      // Consume only an already observed movement while it is measurable.
      if (this.plugin._openReaderModal === this) this._v3CommitPendingScroll?.();
    }
    // Modal implements HistoryHandler, but the pinned SDK omits the method from its class declaration.
    const inherited = (Modal.prototype as Partial<HistoryHandler>).onHistoryBack;
    if (typeof inherited === "function") inherited.call(this);
    else this.close();
  }

  override async onOpen(): Promise<void> {
    if (!this._v3BookId) {
      void this._openReaderUi();
      return;
    }
    const resolveLayout = this._v3ResolveLayoutReady;
    const resolveRoute = this._v3ResolveRouteReady;
    const switchRequest = this._v3SwitchRequest;
    const token = this._v3Token;
    if (this.plugin._openReaderModal !== this || this._v3Closing || this._v3HostClosePromise) {
      resolveV3ReaderLayout(this, null, resolveLayout, resolveRoute);
      this.close();
      return;
    }
    const evidence = beginV3OpeningEvidence(this, this._v3BookId);
    try {
      await this._openReaderUi();
    } catch (error) {
      recordV3OpeningException(this, error, "mobile-original-ui", evidence);
      const settle = (): void => resolveV3ReaderLayout(this, null, resolveLayout, resolveRoute);
      if (this._v3SwitchRequest !== switchRequest || this._v3Token !== token) {
        settle();
        return;
      }
      failV3ReaderOpening(this, error, settle);
    }
  }

  async _openReaderUi(): Promise<void> {
    if (this.plugin._dataDisposed || this._legacyBlocked || !this._v3BookId || this.plugin.settings.v3DataEnabled !== true) {
      this.close();
      return;
    }
    const { modalEl, contentEl } = this;
    const v3Mode = isV3ReaderMode(this);
    if (v3Mode && this.plugin.settings.v3DataEnabled === true) {
      recordV3Diagnostic(this.plugin, { phase: "reader-load-result", code: "started", operation: "v3-mobile-ui", bookId: this._v3BookId });
    }
    const scopeInternal = this.scope as Scope & { keys?: Array<{ key?: string }> };
    if (scopeInternal && Array.isArray(scopeInternal.keys)) {
      scopeInternal.keys = scopeInternal.keys.filter((k) => String(k?.key).toLowerCase() !== "escape");
    }
    const modalHelper = modalEl as HTMLElement & { addClass?: (cls: string) => void };
    if (typeof modalHelper.addClass === "function") modalHelper.addClass("obe-fullscreen-modal");
    else modalEl.classList.add("obe-fullscreen-modal");
    if (v3Mode) modalEl.classList.add("obe-v3-reader-modal");
    this.containerEl.classList.add("obe-fullscreen-container");
    contentEl.classList.add("obe-fullscreen-content");
    const extraTop = Number(this.plugin.settings.mobileTopInset);
    if (Number.isFinite(extraTop) && extraTop > 0) contentEl.style.setProperty("--obe-extra-top", `${extraTop}px`);

    this._applyTheme();
    this._buildDOM();
    this.plugin._revealReaderTarget?.(this);
    this._localeUnsubscribe = this._localeUnsubscribe || subscribeUiLocale(this, () => this.refreshLocale());
    await startV3ReaderHost(this, this._v3BookId);
  }

  refreshLocale(): void {
    if (!this.contentEl.isConnected || !this.pbarFill) return;
    const refreshPanel = (panel: HTMLElement | undefined, draw: () => void): void => {
      if (!panel) return;
      const snapshot = captureUiState(panel);
      draw();
      restoreUiState(panel, snapshot);
    };
    this.contentEl.querySelector(".obe-reader-close")?.setAttribute("aria-label", uiText("Close reader"));
    this.contentEl.querySelector(".obe-reader-more")?.setAttribute("aria-label", uiText("More"));
    this.locEl?.setAttribute("aria-label", uiText("Go to page"));
    if (this._v3ReturnHistory?.length) renderV3SemanticReturn(this);
    this._refreshHighlightPopupLocale();
    refreshPanel(this.tocPan, () => this._buildTocPanel());
    refreshPanel(this.findPan, () => this._buildFindPanel());
    refreshPanel(this.hlPan, () => this._buildHlPanel());
    if (this.pager.total) this._updateUI(this.pager.spread, this.pager.total);
  }

  _refreshHighlightPopupLocale(): void {
    const popup = this.hlPopup;
    if (!popup) return;
    if (isMobileHost(this.app) && this._mobileHlPopupLevel) {
      renderMobileHighlightPopup(this, this._mobileHlPopupLevel, this._mobileHlPopupTarget);
      return;
    }
    const labelBtn = (selector: string, key: string): void => {
      const el = popup.querySelector(selector);
      if (el) el.setAttribute("aria-label", uiText(key));
    };
    labelBtn(".obe-hl-copy", "Copy text");
    labelBtn(".obe-hl-note", "Note");
    labelBtn(".obe-hl-menu", "More");
    popup.querySelectorAll(".obe-hl-sw:not(.obe-hl-copy):not(.obe-hl-note):not(.obe-hl-menu)").forEach((el, idx) => {
      const color = hlColors[idx];
      if (color) el.setAttribute("aria-label", highlightColorName(color.id));
    });
  }

  _applyTheme(): void {
    applyThemePalette(this.modalEl, this.plugin.settings, (palette) => {
      this.modalEl.style.background = palette.bg;
    });
  }

  _buildDOM(): void {
    const mutable = this as unknown as V3ReaderHostMutable;
    createReaderFrame(
      mutable,
      true,
      (dir) => this._nav(dir),
      () => this.close(),
      () => this._closePanel(),
      () => this._buildTocPanel(),
      () => this._buildHlPanel(),
      () => this._buildFindPanel(),
      (doc, type, handler) => {
        doc.addEventListener(type, handler);
        this.docListeners.push([doc, type, handler]);
      },
    );
  }

  async _applyContentStyle(): Promise<void> { await this._repaginate(); }
  async _repaginate(): Promise<void> { if (isV3ReaderMode(this)) return reflowV3OriginalReader(this); }
  _jumpToBlock(block: number, flash = true): void { if (isV3ReaderMode(this)) jumpV3OriginalReaderBlock(this, block, flash); }

  private readingPulse?: ReadingPulse;

  _flashBlock(idx: number): void {
    (this.readingPulse ??= new ReadingPulse()).show(this.pager.blockEl(idx) as HTMLElement | null);
  }

  _nav(dir: string): void { if (isV3ReaderMode(this)) navigateV3ReaderHost(this, dir); }

  _updateUI(cur: number, total: number): void { presentReaderPage(this, cur, total); }

  _buildTocPanel(): void { if (isV3ReaderMode(this)) buildV3ReaderTocPanel(this); }

  _buildFindPanel(): void { mountReaderSearch(this); }

  _togglePanel(name: string): void { requestReaderPanel(this, name); }

  _closePanel(): void { dismissReaderPanel(this); }

  _renderFlowHighlights(): Promise<unknown> | undefined {
    return isV3ReaderMode(this)
      ? renderV3HighlightMarks(this, this._v3Token, this._v3Session, this._v3Session?.currentGeneration) as unknown as Promise<unknown>
      : undefined;
  }

  _scheduleSelCheck(): void {
    if (this._v3Closing || !this.contentEl?.isConnected) return;
    if (this._selTimer) window.clearTimeout(this._selTimer);
    this._selTimer = window.setTimeout(() => this._onSelectionCheck(), 60);
  }

  _onSelectionCheck(): void { handleSelectionCheck(this); }

  _buildHlPopup(): void {
    const popup = this.hlPopup;
    if (!popup) return;
    popup.replaceChildren();
    popup.removeAttribute("data-obe-v3-transient-controls");
    addSelectionBarButtons(this as never, popup);
    addSelectionMoreButton(this as never, popup);
  }

  async _applyPopupColor(colorId: string): Promise<void> { if (isV3ReaderMode(this)) return applyV3OriginalPopupColor(this, colorId); }

  async _createHighlight(sel: unknown, colorId: string): Promise<{ status: string; reason?: string }> {
    return isV3ReaderMode(this) ? saveV3OriginalSelection(this, sel, colorId) : { status: "failed", reason: "unsupported-mode" };
  }

  _currentHl(): ReturnType<V3ReaderHostMutable["_currentHl"]> {
    if (!isV3ReaderMode(this)) return null;
    if (this._editHlId) return (v3BufferedHighlightRow(this) || highlightRowsForView(this).find((r) => r.id === this._editHlId) || null) as never;
    return this._pendingSel ? { text: this._pendingSel.text || "", color: null, bookTitle: this._v3BookTitle || "" } : null;
  }

  _openHlEdit(id: string | null): void { openHighlightEdit(this, id); }

  _showHlPopup(rect: DOMRect | null): void {
    const popup = this.hlPopup;
    if (!popup) return;
    showPopupImpl(this, rect, () => {
      addSelectionBarButtons(this as never, popup);
      addSelectionMoreButton(this as never, popup);
    });
  }

  _hideHlPopup(options?: Record<string, unknown>): void { hidePopupImpl(this, options); }

  goToHighlight(id: string): Promise<boolean> | undefined {
    if (!isV3ReaderMode(this)) return undefined;
    const entry = highlightRowsForView(this).find((r) => r.id === id)?.entry;
    return entry ? navigateV3OriginalHighlight(this, entry.locator) : undefined;
  }

  _buildHlPanel(): void {
    if (this.hlPan) buildHighlightsList(this, this.hlPan);
  }

  override onClose(): void {
    if (this._v3BookId && this._v3HostClosePromise) return this._v3HostClosePromise as unknown as void;
    const closing = (async () => {
      if (this._legacyBlocked) {
        this.contentEl.replaceChildren();
        return;
      }
      const v3Mode = isV3ReaderMode(this);
      const errors: unknown[] = [];
      const guard = (fn: () => void): void => {
        try { fn(); } catch (error) {
          if (!v3Mode) throw error;
          errors.push(error);
        }
      };
      if (this._selTimer) { window.clearTimeout(this._selTimer); this._selTimer = null; }
      if (this._selectionFinalTimer) { window.clearTimeout(this._selectionFinalTimer); this._selectionFinalTimer = null; }
      guard(() => this.readingPulse?.clear());
      if (v3Mode) {
        try { await closeV3ReaderHost(this); } catch (error) { errors.push(error); }
        guard(() => this.modalEl.classList.remove("obe-v3-reader-modal"));
      }
      guard(() => this._localeUnsubscribe?.());
      this._localeUnsubscribe = null;
      releaseReaderModal(this.plugin, this);
      guard(() => this._hideHlPopup());
      guard(() => clearFoundIn(this as never));
      guard(() => this._inFlight.clear());
      guard(() => {
        for (const [doc, type, handler] of this.docListeners.splice(0)) doc.removeEventListener(type, handler);
      });
      if (this._selTimer) { window.clearTimeout(this._selTimer); this._selTimer = null; }
      if (this._selectionFinalTimer) { window.clearTimeout(this._selectionFinalTimer); this._selectionFinalTimer = null; }
      guard(() => clearHighlightPointerGuard(this));
      guard(() => this._resizeObs?.disconnect());
      this._resizeObs = null;
      if (this._rsT) window.clearTimeout(this._rsT);
      this._rsT = null;
      if (this._resizeTimer) window.clearTimeout(this._resizeTimer);
      this._resizeTimer = null;
      guard(() => this._settleResizeRelayoutRequest?.(this._resizeRelayoutRequest));
      guard(() => this.contentEl.replaceChildren());
      for (const extra of errors.slice(1)) console.error("GlossTrail: V3 reader host cleanup failed", extra);
      if (errors.length > 0) throw errors[0];
    })();

    if (!this._v3BookId) return closing as unknown as void;
    this._v3HostClosePromise = closing.finally(() => { this.plugin._g2Readers?.delete(this); });
    void this._v3HostClosePromise.catch((error) => {
      console.error("GlossTrail: V3 reader host cleanup failed", error);
      new Notice(uiText("Reader unavailable"));
    });
    return this._v3HostClosePromise as unknown as void;
  }
}
