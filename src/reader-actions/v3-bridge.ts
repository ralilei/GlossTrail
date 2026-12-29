import { createEl } from "../document-elements";
import { isComposingKey } from "../keyboard-composition";
import { placeTools } from "../reader-layout/geometry";
import { footnotePage } from "../reader-interaction";
import { mountFootnoteReturn } from "./footnote-control";
import { Menu, Modal, Notice, requestUrl, Setting, View, type App, type WorkspaceLeaf } from "obsidian";
import { activeTocItemIndex } from "../epub-toc";
import { uiText } from "../i18n";
import { isMobileHost } from "../reader-layout/preferences";
import { createReaderSheetUi } from "../reader-ui";
import {
  addHighlightRemovalItems,
  captureV3NoteOpening,
  captureV3ReaderQuote,
  copyV3ReaderQuote,
  cssHighlightsOf,
  currentV3SemanticReturn,
  docOf,
  flushQueuedAnnotationRender,
  highlightColorName,
  highlightHasNote,
  invokeV3UiAction,
  isV3ReaderMode,
  nativeHighlightConstructor,
  navigateV3RuntimeTarget,
  openAttachedNoteForView,
  openV3BufferedHighlightNote,
  readerMutationIsCurrent,
  readerMutationState,
  readerPopupIcon,
  returnV3ReaderNavigation,
  runV3BufferedHighlightAction,
  selOf,
  subscribeUiLocale,
  tocSpreadForBlock,
  v3ActionButton,
  v3FindResultContext,
  v3HostIsCurrent,
  v3ReaderIcon,
  v3SemanticReturnLabel,
  winOf,
} from "../v3-reader-orchestration.js";
import { hlColors, TranslationError } from "./index";
import { rangeForTextOffset, searchBlocks, textMatchOffsets, type ReaderSearchHit } from "./panels";
import type { ClipboardOptions } from "../cleanroom-contracts/reader-actions";
import { ClipboardController, GoogleTranslationClient } from "./primitives";

export interface V3ActionHostView {
  app?: App;
  plugin?: {
    settings?: Record<string, unknown>;
    _dataDisposed?: boolean;
    _v3RuntimeState?: { enabled?: boolean } | null;
    _openReaderModal?: unknown;
  };
  leaf?: WorkspaceLeaf;
  contentEl: HTMLElement;
  areaEl?: HTMLElement;
  hlPopup?: HTMLElement;
  tocItems?: V3TocItem[];
  panelOpen?: string | null;
  pager?: {
    flow?: HTMLElement | null;
    clip?: HTMLElement | null;
    sw?: number;
    cols?: number;
    spread?: number;
    total?: number;
    scrollMode?: boolean;
    _blocks?: () => Element[];
    currentBlockIndex?: (blocks?: readonly Element[]) => number;
    spreadForBlock?: (block: number, blocks?: readonly Element[]) => number;
    positionForTextRange?: (range: Range) => { spread: number; scrollTop: number | null } | null;
    jumpTo?: (spread: number) => readonly [number, number];
  };
  _readerUi?: {
    returnSlot?: HTMLElement | null;
    forwardReturnSlot?: HTMLElement | null;
    refresh?: (reason?: string) => void;
  };
  _readerUiOverlay?: { root?: HTMLElement | null } | null;
  _readerUiCloseRequest?: boolean;
  _noteBackEl?: HTMLElement | null;
  _v3ReturnPhase?: "back" | "forward";
  _v3ReturnRequest?: unknown;
  _v3ReturnPause?: unknown;
  _v3Session?: { currentGeneration?: number };
  _v3Token?: unknown;
  _v3IntentToken?: unknown;
  _v3Closing?: boolean;
  _v3LayoutInProgress?: unknown;
  _v3BufferedHighlightControl?: unknown;
  _editHlId?: string | null;
  _pendingSel?: unknown;
  _selectionMenu?: Menu | { hide?: () => void } | null;
  _selectionMenuJustClosed?: boolean;
  _inFlight?: Map<unknown, unknown>;
  _findQuery?: string;
  _foundQuery?: string;
  _foundDocument?: Document | null;
  _foundTimer?: ReturnType<typeof setTimeout> | null;
  _findTimer?: ReturnType<typeof setTimeout> | null;
  _findInput?: HTMLInputElement | null;
  _findOpening?: object | null;
  _findCorpus?: string[] | null;
  _findCorpusFlow?: HTMLElement | null;
  _v3FindSheet?: { dispose?: () => void } | null;
  updateUI?: (cur: number, total: number) => void;
  _updateUI?: (cur: number, total: number) => void;
  _applyPopupColor?: (colorId: string) => void;
  _currentHl?: () => { text: string; comment?: string; entry?: unknown } | null;
  _hideHlPopup?: (opts?: Record<string, unknown>) => void;
}

export interface V3TocItem {
  label: string;
  block: number | null;
  level?: number;
  sectionIndex?: number;
  targetToken?: string;
  availability?: "missing" | "available";
}

export interface V3TocBuildOptions {
  deferRows?: boolean;
  measureTargets?: (items: readonly V3TocItem[]) => Array<number | null>;
  close: () => void;
  jump: (block: number | null, sectionIndex?: number, targetToken?: string) => unknown;
}

const FOUND_HIGHLIGHT_TOKEN = "obe-found";
const FOUND_PAINT_TIMEOUT_MS = 4_000;
const FOUND_RANGE_LIMIT = 2_000;

const sharedClipboard = new ClipboardController();

export async function copyToClipboard(
  text: string,
  options: ClipboardOptions = {},
): Promise<boolean> {
  return sharedClipboard.copyText(text, options);
}

export function captureV3Translation(view: V3ActionHostView, text: string) {
  const { app, plugin, pager, leaf, contentEl } = view;
  const session = view._v3Session, generation = session?.currentGeneration, token = view._v3Token;
  const intent = view._v3IntentToken, runtime = plugin?._v3RuntimeState;
  const flow = pager?.flow, spread = pager?.spread;
  const scrollTop = pager?.scrollMode ? pager.clip?.scrollTop : null;
  if (!app || !plugin || !pager || !flow || !session || typeof text !== "string" || !text.trim()) return null;
  const workspace = app.workspace;
  if (!workspace) return null;
  const isCurrent = () => {
    if (view.app !== app || view.plugin !== plugin || view.leaf !== leaf || app.workspace !== workspace) return false;
    const registered = (app as App & { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins?.["glosstrail"];
    // Ask for the base View so a focused non-reader also invalidates a pending translation.
    const focusedView = leaf && workspace.getActiveViewOfType(View);
    const currentHost = leaf ? leaf.view === (view as unknown) && (!focusedView || focusedView === leaf.view)
      : plugin._openReaderModal === view;
    return (!registered || registered === plugin) && currentHost
      && plugin.settings?.v3DataEnabled === true && plugin.settings.translateEnabled === true
      && !plugin._dataDisposed && runtime?.enabled === true && plugin._v3RuntimeState === runtime
      && !view._readerUiCloseRequest && !view._v3Closing && !view._v3LayoutInProgress
      && view._v3IntentToken === intent && v3HostIsCurrent(view, token, session, generation)
      && contentEl.isConnected && view.contentEl === contentEl && contentEl.contains(flow)
      && view.pager === pager && pager.flow === flow && pager.spread === spread
      && (!pager.scrollMode || pager.clip?.scrollTop === scrollTop);
  };
  if (!isCurrent()) return null;
  return {
    open(beforeOpen?: () => void) {
      if (!isCurrent()) return;
      beforeOpen?.();
      if (isCurrent()) new TranslateModal(app, plugin, text, isCurrent).open();
    },
  };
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

class TranslateModal extends Modal {
  private readonly plugin: { settings?: Record<string, unknown> };
  private readonly sourceText: string;
  private localeUnsubscribe: (() => void) | null = null;
  private translatedText = "";
  private translationState: "pending" | "success" | "error" = "pending";
  private failureReason: "limit" | "http" | "network" = "network";
  private failureStatus: number | undefined;
  private outputEl: HTMLElement | null = null;
  private closed = false;

  constructor(app: App, plugin: { settings?: Record<string, unknown> }, text: string,
    private readonly authorized: () => boolean) {
    super(app);
    this.plugin = plugin;
    this.sourceText = text;
  }

  override async onOpen(): Promise<void> {
    this.closed = false;
    const isCurrent = () => !this.closed && this.authorized();
    if (!isCurrent()) { this.close(); return; }
    const content = this.contentEl;
    const doc = content.ownerDocument;
    content.replaceChildren();
    this.localeUnsubscribe = this.localeUnsubscribe || subscribeUiLocale(this, () => this.refreshLocale());

    const heading = makeEl(doc, "h3", "obe-translate-modal-title", content);
    heading.textContent = uiText("Translation");

    const buildBox = (labelText: string): HTMLElement => {
      const box = makeEl(doc, "div", "obe-tr-box", content);
      const label = makeEl(doc, "div", "obe-tr-label", box);
      label.textContent = labelText;
      return makeEl(doc, "div", "obe-tr-body", box);
    };

    const original = buildBox(uiText("Original"));
    original.textContent = this.sourceText;

    const output = buildBox(uiText("Translation"));
    this.outputEl = output;
    output.textContent = uiText("Translating…");

    const target = typeof this.plugin.settings?.translateTo === "string" && this.plugin.settings.translateTo.trim()
      ? this.plugin.settings.translateTo
      : "ru";

    try {
      const client = new GoogleTranslationClient({
        requestUrl: (request) => {
          // Closing the dialog or retiring its reader must stop subsequent
          // chunks even when an already-sent request is still in flight.
          if (!isCurrent()) return Promise.reject(new Error("translation-owner-retired"));
          return requestUrl(request);
        },
      });
      const result = await client.translate(this.sourceText, target);
      if (!isCurrent()) { if (!this.closed) this.close(); return; }
      this.translatedText = result;
      this.translationState = "success";
      output.textContent = result || uiText("No translation was returned.");
    } catch (error) {
      if (!isCurrent()) { if (!this.closed) this.close(); return; }
      this.translationState = "error";
      if (error instanceof TranslationError) {
        this.failureReason = error.reason === "limit" ? "limit" : error.reason === "http" ? "http" : "network";
        this.failureStatus = error.status;
      } else {
        this.failureReason = "network";
        this.failureStatus = undefined;
      }
      // SDK network errors can retain a request URL containing the excerpt.
      console.error("GlossTrail: translate failed", this.failureReason, this.failureStatus);
      output.textContent = this.formatError();
      return;
    }

    new Setting(content).addButton((button) =>
      button.setButtonText(uiText("Copy translation")).onClick(async () => {
        if (!isCurrent()) return;
        await copyToClipboard(this.translatedText, { document: doc,
          isCurrent: () => isCurrent() && this.contentEl.ownerDocument === doc,
          onResult: ok => { new Notice(ok ? uiText("Copied") : uiText("Copy failed")); },
        });
      }),
    );
  }

  refreshLocale(): void {
    const content = this.contentEl;
    if (!content.isConnected) return;
    const title = content.querySelector("h3");
    if (title) title.textContent = uiText("Translation");
    const labels = content.querySelectorAll(".obe-tr-label");
    if (labels[0]) labels[0].textContent = uiText("Original");
    if (labels[1]) labels[1].textContent = uiText("Translation");
    const button = content.querySelector("button");
    if (button) button.textContent = uiText("Copy translation");
    if (!this.outputEl) return;
    if (this.translationState === "pending") this.outputEl.textContent = uiText("Translating…");
    else if (this.translationState === "error") this.outputEl.textContent = this.formatError();
    else this.outputEl.textContent = this.translatedText || uiText("No translation was returned.");
  }

  override onClose(): void {
    this.closed = true;
    this.localeUnsubscribe?.();
    this.localeUnsubscribe = null;
    this.outputEl = null;
    this.contentEl.replaceChildren();
  }

  private formatError(): string {
    if (this.failureReason === "limit") {
      return uiText("The public translation service may briefly limit requests. Wait a moment before retrying; repeated attempts can take longer to succeed.");
    }
    if (this.failureReason === "http" && typeof this.failureStatus === "number") {
      return uiText("Translation request failed (HTTP {0}).", this.failureStatus);
    }
    return uiText("Translation needs a connection. Check your network, then try again.");
  }
}

export function positionHighlightPopup(
  view: V3ActionHostView,
  rect: DOMRect | null | undefined,
  fallbackW = 240,
  fallbackH = 48,
): void {
  const popup = view.hlPopup;
  const root = view.contentEl;
  if (!popup || !root) return;
  const mode = isMobileHost(view.app) ? (view._editHlId ? "mobile-edit" : "mobile-new") : "desktop";
  placeTools(root, popup, rect, mode, fallbackW, fallbackH);
}

export function followFootnote(view: V3ActionHostView, ref: string | null): boolean {
  if (!ref) return false;
  const flow = view.pager?.flow;
  if (!flow) return false;
  const escaped = CSS.escape(ref);
  const target = flow.querySelector(`[data-obe-id="${escaped}"]`);
  if (!target) return false;

  if (isV3ReaderMode(view)) {
    void invokeV3UiAction(() => navigateV3RuntimeTarget(view, ref, true));
    return true;
  }

  const from = view.pager?.spread ?? 0;
  const pager = view.pager;
  const spread = footnotePage(flow, target, pager?.sw || 1, pager?.cols || 1, pager?.total || 1);
  const jumped = view.pager?.jumpTo?.(spread);
  if (jumped) (view.updateUI || view._updateUI)?.call(view, jumped[0], jumped[1]);
  showFootnoteReturn(view, from);
  return true;
}

export function showFootnoteReturn(view: V3ActionHostView, spread = 0): void {
  hideFootnoteReturn(view);
  if (isV3ReaderMode(view)) {
    const entry = currentV3SemanticReturn(view);
    const direction = view._v3ReturnPhase === "forward" ? "forward" : "back";
    const host = (direction === "forward" ? view._readerUi?.forwardReturnSlot : view._readerUi?.returnSlot)
      ?? view.contentEl.querySelector<HTMLElement>(".obe-bot");
    if (!entry || !host) return;
    const label = v3SemanticReturnLabel(view, entry);
    const doc = host.ownerDocument;
    const button = makeEl(doc, "button", "obe-note-back clickable-icon");
    button.type = "button";
    button.setAttribute("data-obe-v3-return", "");
    button.setAttribute("data-obe-v3-return-direction", direction);
    button.setAttribute("title", label.description);
    button.setAttribute("aria-label", label.description);
    button.disabled = Boolean(view._v3ReturnRequest || view._v3ReturnPause);
    button.setAttribute("aria-busy", button.disabled ? "true" : "false");

    const icon = makeEl(doc, "span", "obe-ico");
    icon.setAttribute("aria-hidden", "true");
    v3ReaderIcon(icon, direction === "forward" ? "redo-2" : "undo-2");
    const text = createEl(doc, "span");
    text.textContent = label.text;
    button.append(...(direction === "forward" ? [text, icon] : [icon, text]));

    const center = host.querySelector(".obe-bot-center");
    if (center) host.insertBefore(button, center);
    else host.append(button);

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!button.disabled && button.isConnected && view._noteBackEl === button
        && (view._v3ReturnPhase || "back") === direction && currentV3SemanticReturn(view) === entry) {
        void invokeV3UiAction(() => returnV3ReaderNavigation(view));
      }
    });
    button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    });
    view._noteBackEl = button;
    view._readerUi?.refresh?.();
    return;
  }

  const area = view.areaEl;
  if (!area) return;
  view._noteBackEl = mountFootnoteReturn(area, uiText("Go back"), icon => v3ReaderIcon(icon, "arrow-left"), button => {
    if (view._noteBackEl !== button || view.areaEl !== area) return;
    hideFootnoteReturn(view);
    const position = view.pager?.jumpTo?.(spread);
    if (!position) return;
    const render = view.updateUI ?? view._updateUI;
    render?.call(view, position[0], position[1]);
  });
}

export function hideFootnoteReturn(view: V3ActionHostView): void {
  const control = view._noteBackEl;
  if (!control) return;
  view._noteBackEl = null;
  control.remove();
}

export function addSelectionBarButtons(view: V3ActionHostView, popup: HTMLElement): void {
  if (isMobileHost(view.app)) return;
  const doc = popup.ownerDocument;
  for (const color of hlColors) {
    const swatch = makeEl(doc, "div", "obe-hl-sw", popup);
    swatch.style.background = color.css;
    swatch.setAttribute("role", "button");
    swatch.tabIndex = 0;
    swatch.setAttribute("aria-label", highlightColorName(color.id));
    swatch.addEventListener("click", () => view._applyPopupColor?.(color.id));
  }

  const addAction = (cls: string, iconName: string, label: string, onClick: () => void): void => {
    const control = makeEl(doc, "div", `obe-hl-sw ${cls}`, popup);
    control.setAttribute("role", "button");
    control.tabIndex = 0;
    readerPopupIcon(view, control, iconName);
    control.setAttribute("aria-label", label);
    control.addEventListener("click", onClick);
  };

  addAction("obe-hl-copy", "copy", uiText("Copy text"), () => {
    const current = view._currentHl?.();
    view._hideHlPopup?.();
    if (view.areaEl) selOf(view.areaEl)?.removeAllRanges();
    if (!current) return;
    const owner = popup.ownerDocument, session = view._v3Session, token = view._v3Token;
    const generation = session?.currentGeneration, plugin = view.plugin;
    void copyToClipboard(current.text, { document: owner, isCurrent: () =>
      popup.ownerDocument === owner && view.contentEl.ownerDocument === owner && view.plugin === plugin
      && view._v3Session === session && session?.currentGeneration === generation && view._v3Token === token
      && !view._v3Closing && !view._readerUiCloseRequest && !plugin?._dataDisposed,
      onResult: ok => { new Notice(ok ? uiText("Copied") : uiText("Copy failed")); },
    });
  });

  addAction("obe-hl-note", "note", uiText("Note"), () => {
    if (view._v3BufferedHighlightControl) {
      openV3BufferedHighlightNote(view, view._v3BufferedHighlightControl);
      return;
    }
    const current = view._currentHl?.();
    const editId = view._editHlId ?? null;
    const pending = view._pendingSel ?? null;
    const opening = editId ? captureV3NoteOpening(view, current?.entry) : null;
    if (opening === false) return;
    view._hideHlPopup?.({ preservePending: Boolean(pending) });
    if (view.areaEl) selOf(view.areaEl)?.removeAllRanges();
    if (!current) return;
    openAttachedNoteForView(view, current, editId, pending, opening);
  });
}

export function addSelectionMoreButton(view: V3ActionHostView, popup: HTMLElement): void {
  if (isMobileHost(view.app)) return;
  const doc = popup.ownerDocument;
  const button = makeEl(doc, "div", "obe-hl-sw obe-hl-menu", popup);
  button.setAttribute("role", "button");
  button.tabIndex = 0;
  readerPopupIcon(view, button, "more");
  button.setAttribute("aria-label", uiText("More"));
  button.addEventListener("click", (event) => {
    const current = view._currentHl?.();
    const editId = view._editHlId ?? null;
    const pending = view._pendingSel ?? null;
    const buffered = view._v3BufferedHighlightControl;
    const quote = isV3ReaderMode(view) ? captureV3ReaderQuote(view, current, pending) : undefined;
    view._hideHlPopup?.({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: Boolean(pending) });
    if (!current) return;

    const menu = new Menu();
    view._selectionMenu?.hide?.();
    const menuWithHide = menu as Menu & { onHide?: (cb: () => void) => void };
    if (typeof menuWithHide.onHide === "function") {
      view._selectionMenu = menu;
      view._selectionMenuJustClosed = false;
      menuWithHide.onHide(() => {
        if (view._selectionMenu !== menu) return;
        view._selectionMenu = null;
        view._selectionMenuJustClosed = true;
        void Promise.resolve().then(() => {
          if (view._selectionMenu === menu || view._inFlight?.size) return;
          if (view._pendingSel) view._hideHlPopup?.();
          else flushQueuedAnnotationRender(view);
        });
      });
    }

    menu.addItem((item) => item.setTitle(uiText("Copy as quote")).setIcon("text-quote").onClick(() => copyV3ReaderQuote(quote)));
    const translation = captureV3Translation(view, current.text);
    if (translation) {
      menu.addItem((item) => item.setTitle(uiText("Translate")).setIcon("languages").onClick(() => translation.open()));
    }

    if (buffered && !highlightHasNote(current.comment)) {
      const state = readerMutationState(view);
      menu.addSeparator();
      menu.addItem((item) => item.setTitle(uiText("Delete highlight")).setIcon("trash-2").setWarning(true).onClick(() => {
        if (state && readerMutationIsCurrent(view, state)) {
          void runV3BufferedHighlightAction(view, buffered, { kind: "remove-highlight" });
        }
      }));
    } else if (editId) {
      addHighlightRemovalItems(menu, view, editId, highlightHasNote(current.comment));
    }

    menu.showAtMouseEvent(event);
  });
}

export function blockTexts(flow: HTMLElement | null | undefined): string[] {
  if (!flow) return [];
  const semantic = flow.querySelectorAll("p,h1,h2,h3,h4");
  const list = semantic.length > 0 ? Array.from(semantic) : Array.from(flow.children);
  return list.map((node) => node.textContent ?? "");
}

export function clearFoundIn(view: V3ActionHostView): void {
  const win = winOf(view);
  if (win && view._foundTimer) window.clearTimeout(view._foundTimer);
  if (win && view._findTimer) window.clearTimeout(view._findTimer);
  view._foundTimer = null;
  view._findTimer = null;
  if (!view._findInput || view._findInput.value === "") view._foundQuery = "";
  else view._foundQuery = "";
  try {
    cssHighlightsOf(view._foundDocument ?? view)?.delete(FOUND_HIGHLIGHT_TOKEN);
  } catch {
    // Highlight registry cleanup is best-effort during host teardown.
  }
  view._foundDocument = null;
}

export function markFoundIn(view: V3ActionHostView, query: string, selectedRange?: Range): void {
  clearFoundIn(view);
  const flow = view.pager?.flow;
  const normalized = query.trim().toLocaleLowerCase();
  if (!flow || normalized.length < 2) return;
  const registry = cssHighlightsOf(flow);
  const HighlightCtor = nativeHighlightConstructor(flow);
  if (!registry || !HighlightCtor) return;

  view._foundQuery = normalized;
  view._foundDocument = docOf(flow);
  const ranges: Range[] = selectedRange && flow.contains(selectedRange.commonAncestorContainer) ? [selectedRange] : [];
  try {
    const doc = docOf(flow);
    const showText = doc.defaultView?.NodeFilter?.SHOW_TEXT ?? 4;
    const walker = doc.createTreeWalker(flow, showText);
    let node = walker.nextNode();
    while (node && ranges.length < FOUND_RANGE_LIMIT) {
      for (const [start, end] of textMatchOffsets(node.nodeValue ?? "", normalized)) {
        const range = doc.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        ranges.push(range);
        if (ranges.length === FOUND_RANGE_LIMIT) break;
      }
      node = walker.nextNode();
    }
    if (ranges.length > 0) registry.set(FOUND_HIGHLIGHT_TOKEN, new HighlightCtor(...ranges));
    if (view._foundTimer) window.clearTimeout(view._foundTimer);
    view._foundTimer = window.setTimeout(() => clearFoundIn(view), FOUND_PAINT_TIMEOUT_MS);
  } catch (error) {
    console.warn("GlossTrail: search highlight failed", error);
  }
}

export function buildFindPanelFor(
  view: V3ActionHostView,
  panel: HTMLElement,
  handlers: { close: () => void; jump: (block: number) => unknown; jumpToMatch?: (block: number, range: Range) => boolean },
): void {
  const previousQuery = String(view._findInput?.value || view._foundQuery || "");
  if (view._findTimer) window.clearTimeout(view._findTimer);
  view._findTimer = null;

  const session = view._v3Session;
  const hostToken = view._v3Token;
  const generation = session?.currentGeneration;
  const v3 = isV3ReaderMode(view);
  const flow = view.pager?.flow;
  const opening = {};
  view._findOpening = opening;
  let composing = false;
  let revision = 0;

  view._v3FindSheet?.dispose?.();
  view._v3FindSheet = null;

  const doc = panel.ownerDocument;
  panel.replaceChildren();
  const header = v3 ? makeEl(doc, "div", "obe-reader-sheet-header", panel) : panel;
  const titleEl = makeEl(doc, "div", v3 ? "obe-pan-title obe-reader-sheet-title" : "obe-pan-title", header);
  titleEl.textContent = uiText(v3 ? "Search" : "Search the book");
  const body = v3 ? makeEl(doc, "div", "obe-reader-sheet-body", panel) : panel;
  if (v3) panel.classList.add("obe-reader-find-sheet");

  const searchBox = makeEl(doc, "div", "obe-toc-find obe-reader-find-input-row", body);
  const input = makeEl(doc, "input", "obe-toc-find-input", searchBox);
  // A native search input clears its value on Escape, even when an IME
  // consumed the key. Use text editing semantics and our own clear action.
  input.setAttribute("role", "searchbox");
  input.placeholder = uiText("Search this book");
  input.setAttribute("aria-label", input.placeholder);
  input.value = previousQuery;

  const clearButton = makeEl(doc, "button", v3 ? "obe-find-clear" : "obe-find-off", v3 ? searchBox : body);
  clearButton.type = "button";
  if (v3) {
    clearButton.setAttribute("aria-label", uiText("Clear query"));
    v3ReaderIcon(clearButton, "x");
  } else {
    clearButton.textContent = uiText("Clear highlight");
  }

  const statusEl = makeEl(doc, "div", "obe-find-info", body);
  statusEl.setAttribute("role", "status");
  const listEl = makeEl(doc, "div", "obe-toc-list", body);
  view._findInput = input;

  const isCurrent = (): boolean => view._findOpening === opening
    && view._findInput === input
    && panel.contains(input)
    && view.pager?.flow === flow
    && (!v3 || (view.panelOpen === "find" && !view._v3Closing
      && !view.plugin?._dataDisposed && v3HostIsCurrent(view, hostToken, session, generation)));

  const invalidate = (): void => {
    revision++;
    if (view._findTimer) window.clearTimeout(view._findTimer);
    view._findTimer = null;
  };

  clearButton.addEventListener("click", () => {
    const clearQuery = (): void => {
      if (!isCurrent() || composing) return;
      invalidate();
      input.value = "";
      view._findQuery = "";
      view._foundQuery = "";
      clearFoundIn(view);
      listEl.replaceChildren();
      statusEl.textContent = "";
      input.focus({ preventScroll: true });
    };
    if (v3) invokeV3UiAction(clearQuery);
    else clearQuery();
  });

  const runSearch = (): void => {
    if (!isCurrent() || composing) return;
    invalidate();
    const resultRevision = revision;
    const rawQuery = input.value;
    const resultCurrent = (): boolean => isCurrent() && !composing && revision === resultRevision && input.value === rawQuery;
    view._findQuery = rawQuery;
    view._foundQuery = rawQuery;
    listEl.replaceChildren();

    if (rawQuery.trim().length < 2) {
      statusEl.textContent = uiText("Type 2+ characters");
      clearFoundIn(view);
      return;
    }

    const reportFailure = (error: unknown): void => {
      if (!resultCurrent()) return;
      console.error("GlossTrail: book search failed", error);
      listEl.replaceChildren();
      statusEl.textContent = uiText("Could not search the book. Retry the same search.");
      v3ActionButton(listEl, "Retry", runSearch);
    };

    try {
      const exactMatch = v3 && handlers.jumpToMatch;
      const blocks: ArrayLike<Element> = exactMatch ? view.pager?._blocks?.() ?? []
        : flow?.querySelectorAll("p,h1,h2,h3,h4") ?? [];
      if (!view._findCorpus || view._findCorpusFlow !== flow) {
        view._findCorpus = exactMatch ? Array.from(blocks, block => block.textContent ?? "") : blockTexts(flow);
        view._findCorpusFlow = flow ?? null;
      }
      const hits = searchBlocks(view._findCorpus, rawQuery, 300);
      if (hits.length === 0) {
        statusEl.textContent = uiText("No matches");
        clearFoundIn(view);
        return;
      }
      statusEl.textContent = uiText("Found {0}; matches are highlighted in the text.", hits.length);
      markFoundIn(view, rawQuery);

      const contexts = new Map<number, { chapter: string; page: number | null }>();
      const resultPages = new Map<ReaderSearchHit, number | null>();
      const matchRange = (hit: ReaderSearchHit): Range | null => {
        const block = blocks[hit.blockIndex];
        if (!block || !flow?.contains(block) || block.textContent !== hit.block) return null;
        const range = rangeForTextOffset(block, hit.matchIndex, hit.hit.length);
        return range?.toString() === hit.hit ? range : null;
      };
      if (v3 && flow) {
        for (const hit of hits) {
          if (!contexts.has(hit.blockIndex)) {
            contexts.set(hit.blockIndex, exactMatch
              ? v3FindResultContext(view, hit.blockIndex, blocks, null) : v3FindResultContext(view, hit.blockIndex, blocks));
          }
          if (exactMatch) {
            const range = !view._v3LayoutInProgress && matchRange(hit);
            const position = range ? view.pager?.positionForTextRange?.(range) : null;
            resultPages.set(hit, position ? position.spread + 1 : null);
          }
        }
      }

      for (const hit of hits) {
        const button = makeEl(doc, "button", "obe-toc-item obe-find-item", listEl);
        button.type = "button";
        const line = makeEl(doc, "div", "obe-find-text", button);
        const pre = createEl(doc, "span");
        pre.textContent = hit.pre;
        const match = makeEl(doc, "span", "obe-find-hit");
        match.textContent = hit.hit;
        const post = createEl(doc, "span");
        post.textContent = hit.post;
        line.append(pre, match, post);

        if (v3) {
          const context = contexts.get(hit.blockIndex) ?? { chapter: "", page: null };
          const meta = makeEl(doc, "div", "obe-toc-where obe-find-meta", button);
          const chapter = makeEl(doc, "span", "obe-find-chapter", meta);
          chapter.textContent = context.chapter || uiText("Chapter unavailable");
          if (context.chapter) chapter.title = context.chapter;
          const page = makeEl(doc, "span", "obe-find-page", meta);
          const pageNumber = exactMatch ? resultPages.get(hit) : context.page;
          page.textContent = pageNumber == null ? uiText("Page unavailable") : uiText("Page {0}", pageNumber);
        } else {
          const spread = view.pager?.spreadForBlock?.(hit.blockIndex);
          if (typeof spread === "number") {
            const where = makeEl(doc, "div", "obe-toc-where", button);
            where.textContent = uiText("spr. {0}", spread + 1);
          }
        }

        button.addEventListener("click", () => {
          if (!resultCurrent()) return;
          if (!v3) {
            handlers.close();
            handlers.jump(hit.blockIndex);
            markFoundIn(view, rawQuery);
            return;
          }
          void invokeV3UiAction(async () => {
            try {
              let range: Range | undefined;
              if (exactMatch) {
                if (view._v3LayoutInProgress) return;
                const target = matchRange(hit);
                if (!target || !exactMatch(hit.blockIndex, target)) {
                  statusEl.textContent = uiText("Navigation target is unavailable");
                  return;
                }
                range = target;
              } else if (await handlers.jump(hit.blockIndex) === false) return;
              if (!resultCurrent()) return;
              markFoundIn(view, rawQuery, range);
              handlers.close();
            } catch (error) {
              reportFailure(error);
            }
          });
        });
      }
    } catch (error) {
      reportFailure(error);
    }
  };

  const schedule = (): void => {
    invalidate();
    if (!composing) view._findTimer = window.setTimeout(runSearch, 180);
  };

  input.addEventListener("compositionstart", () => { composing = true; invalidate(); });
  input.addEventListener("compositionend", () => { composing = false; schedule(); });
  input.addEventListener("input", (event) => {
    if ("isComposing" in event && event.isComposing) { invalidate(); return; }
    schedule();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || isComposingKey(event, composing)) return;
    event.preventDefault();
    runSearch();
  });

  if (v3) {
    const closeButton = makeEl(doc, "button", "obe-reader-panel-close obe-reader-sheet-action obe-reader-sheet-primary", header);
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", uiText("Close panel"));
    v3ReaderIcon(closeButton, "check");
    closeButton.addEventListener("click", () => invokeV3UiAction(() => { if (isCurrent()) handlers.close(); }));
    view._v3FindSheet = createReaderSheetUi({
      root: view.contentEl,
      element: panel,
      header,
      body,
      isCurrent: () => isCurrent() && view._readerUiOverlay?.root === panel,
      canDrag: () => !composing && !view._readerUiCloseRequest,
      canStartDrag: () => !view._readerUiCloseRequest,
      onDragIntent: () => { if (isCurrent() && doc.activeElement === input) input.blur(); },
      requestDismiss: () => invokeV3UiAction(() => { if (isCurrent() && !composing) handlers.close(); }),
    });
  }
  if (previousQuery) runSearch();
}

export function buildTocPanelFor(
  view: V3ActionHostView,
  panel: HTMLElement,
  options: V3TocBuildOptions,
): (() => void) | null {
  const doc = panel.ownerDocument;
  panel.replaceChildren();
  const title = makeEl(doc, "div", "obe-pan-title", panel);
  title.textContent = uiText("Contents");

  const items = view.tocItems ?? [];
  if (items.length === 0) {
    const empty = makeEl(doc, "div", "obe-toc-empty", panel);
    empty.textContent = uiText("No chapters are available in this book's contents.");
    return null;
  }

  const list = makeEl(doc, "div", "obe-toc-list", panel);
  const render = (): void => {
    list.replaceChildren();
    const currentSpread = Number.isSafeInteger(view.pager?.spread) ? (view.pager?.spread as number) : null;
    let itemSpreads: Array<number | null>;
    let activeIndex = -1;

    if (options.measureTargets) {
      itemSpreads = options.measureTargets(items);
      let latest = -1;
      itemSpreads.forEach((spread, index) => {
        if (spread !== null && currentSpread !== null && spread <= currentSpread && spread >= latest) {
          activeIndex = index;
          latest = spread;
        }
      });
      if (activeIndex >= 0 && currentSpread !== null && currentSpread > latest && itemSpreads[activeIndex + 1] === null) {
        activeIndex = -1;
      }
    } else {
      let currentBlock = -1;
      let blocks: Element[] | undefined;
      try {
        blocks = typeof view.pager?._blocks === "function" ? view.pager._blocks() : undefined;
        currentBlock = typeof view.pager?.currentBlockIndex === "function" ? view.pager.currentBlockIndex(blocks) : -1;
      } catch {
        currentBlock = -1;
      }
      itemSpreads = items.map((item) => (typeof item.block === "number" ? tocSpreadForBlock(view.pager, item.block, blocks) : null));
      activeIndex = activeTocItemIndex(items as unknown as Parameters<typeof activeTocItemIndex>[0], currentBlock, currentSpread, itemSpreads);
    }

    items.forEach((item, index) => {
      const entryEl = makeEl(doc, "div", "obe-toc-item", list);
      const row = makeEl(doc, "div", "obe-toc-row", entryEl);
      const labelEl = makeEl(doc, "span", "obe-toc-label", row);
      labelEl.textContent = item.label;

      const spread = itemSpreads[index];
      if (typeof spread === "number") {
        const whereEl = makeEl(doc, "span", "obe-toc-where", row);
        whereEl.textContent = String(spread + 1);
      }
      if (item.level) entryEl.style.paddingLeft = `${8 + item.level * (view._readerUi ? 16 : 12)}px`;
      if (item.availability === "missing") {
        entryEl.setAttribute("aria-disabled", "true");
        entryEl.setAttribute("title", uiText("Unavailable: target is missing"));
        const missingEl = makeEl(doc, "span", "obe-toc-where", row);
        missingEl.textContent = uiText("Unavailable: target is missing");
        return;
      }
      if (index === activeIndex) entryEl.classList.add("active");
      const activate = (): void => {
        options.close();
        if (Number.isSafeInteger(item.sectionIndex)) options.jump(item.block, item.sectionIndex, item.targetToken);
        else options.jump(item.block);
      };
      entryEl.setAttribute("role", "button");
      entryEl.tabIndex = 0;
      entryEl.addEventListener("click", activate);
      entryEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      });
    });
  };

  if (!options.deferRows) render();
  return render;
}
