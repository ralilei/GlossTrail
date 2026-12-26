import {
  Menu,
  Modal,
  Platform,
  Scope,
  getLanguage as getObsidianLanguage,
  setIcon as obsidianSetIcon,
} from "obsidian";
import { uiText } from "../i18n";
import type {
  ClipboardPort,
  FootnoteReturnPort,
  ImageLightboxOptions,
  SelectionPopupBarPort,
} from "../cleanroom-contracts/reader-actions";
import type { ReaderHighlightPaletteEntry } from "../cleanroom-contracts/reader-layout";
import { ConfirmModal, GoToPageModal, TranslateDialog } from "./dialogs";
import { FindPanelController, TocPanelController } from "./panels";
import { ClipboardController, GoogleTranslationClient } from "./primitives";
import type {
  ReaderActionsDependencies,
  ReaderActionsDialogHandle,
  ReaderActionsImageLightbox,
  ReaderActionsPort,
  ReaderActionsText,
} from "./types";

export { ConfirmModal, GoToPageModal, TranslateDialog } from "./dialogs";
export { FindPanelController, TocPanelController, buildFindPanel, searchBlocks } from "./panels";
export type { ReaderSearchHit } from "./panels";

export type {
  ReaderActionsDependencies,
  ReaderActionsDialogHandle,
  ReaderActionsImageLightbox,
  ReaderActionsLocaleSubscription,
  ReaderActionsPort,
  ReaderActionsText,
  ReaderActionsTranslateDialog,
} from "./types";

export {
  ClipboardController,
  GoogleTranslationClient,
  normalizedTranslationText,
  splitTranslationChunks,
  TranslationError,
} from "./primitives";
export type { ReaderActionsRequest, ReaderActionsResponse, ReaderActionsRequestUrl } from "./primitives";

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  close: "x",
  more: "more-vertical",
  trash: "trash-2",
  note: "message-square",
  sliders: "sliders-horizontal",
  refresh: "refresh-cw",
  translate: "languages",
  coverFit: "maximize",
  "cover-fit": "maximize",
});

export const hlColors: readonly ReaderHighlightPaletteEntry[] = Object.freeze([
  Object.freeze({ id: "yellow", css: "rgba(255,206,64,.45)" }),
  Object.freeze({ id: "green", css: "rgba(118,214,108,.42)" }),
  Object.freeze({ id: "blue", css: "rgba(96,165,250,.42)" }),
  Object.freeze({ id: "pink", css: "rgba(248,123,168,.42)" }),
]);

const DEFAULT_HIGHLIGHT_CSS = hlColors[0].css;

export function resolveHighlightCss(id: string): string {
  return hlColors.find((color) => color.id === id)?.css ?? DEFAULT_HIGHLIGHT_CSS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isElement(value: unknown): value is Element {
  return isRecord(value)
    && value.nodeType === 1
    && typeof value.tagName === "string"
    && typeof value.closest === "function";
}

function isHtmlElement(value: unknown): value is HTMLElement {
  return isElement(value)
    && typeof property(value, "focus") === "function"
    && "style" in value
    && "classList" in value;
}

function htmlElementOrNull(value: unknown): HTMLElement | null {
  return isHtmlElement(value) ? value : null;
}

function isEventTarget(value: unknown): value is EventTarget {
  return isRecord(value) && typeof value.dispatchEvent === "function";
}

function isSafeSvg(element: SVGSVGElement): boolean {
  if (element.namespaceURI !== SVG_NS) return false;
  // The XML parser is used only for validation. Keep the Obsidian-created node in place so
  // built-in icon aliases and host-specific SVG attributes are not rewritten during import.
  element.setAttribute("xmlns", SVG_NS);
  const Parser = element.ownerDocument.defaultView?.DOMParser
    ?? (typeof DOMParser === "undefined" ? undefined : DOMParser);
  if (!Parser) return true;
  try {
    const parsed = new Parser().parseFromString(element.outerHTML, "image/svg+xml");
    const root = parsed.documentElement;
    return !parsed.querySelector("parsererror")
      && root.localName.toLowerCase() === "svg"
      && root.namespaceURI === SVG_NS;
  } catch {
    return false;
  }
}

const FALLBACK_ICONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "list-checks": ["m3 17 2 2 4-4", "m3 7 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8"],
  "share": ["M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8", "m16 6-4-4-4 4", "M12 2v13"]
});

export function renderSvgIcon(
  element: HTMLElement,
  icon: string,
  setIcon: (element: HTMLElement, icon: string) => void = obsidianSetIcon,
): HTMLElement {
  element.replaceChildren();
  const raw = icon.trim();
  const iconId = ICON_ALIASES[raw] ?? raw;
  if (!iconId) return element;
  try {
    setIcon(element, iconId);
    let svg = element.querySelector("svg");
    const fallbackPaths = FALLBACK_ICONS[iconId];
    if (!svg && fallbackPaths) {
      const doc = element.ownerDocument;
      const fallbackSvg = doc.createElementNS(SVG_NS, "svg");
      fallbackSvg.setAttribute("viewBox", "0 0 24 24");
      fallbackSvg.setAttribute("class", `svg-icon lucide-${iconId}`);
      fallbackSvg.setAttribute("data-lucide", iconId);
      fallbackSvg.setAttribute("fill", "none");
      fallbackSvg.setAttribute("stroke", "currentColor");
      fallbackSvg.setAttribute("stroke-width", "2");
      fallbackSvg.setAttribute("stroke-linecap", "round");
      fallbackSvg.setAttribute("stroke-linejoin", "round");
      for (const d of fallbackPaths) {
        const shape = doc.createElementNS(SVG_NS, "path");
        shape.setAttribute("d", d);
        fallbackSvg.append(shape);
      }
      element.replaceChildren(fallbackSvg);
      svg = fallbackSvg;
    }
    if (!svg || svg.querySelector("parsererror") || !isSafeSvg(svg)) {
      element.replaceChildren();
    }
  } catch {
    // Icons are decorative. A failed host lookup or render must not interrupt reading.
    element.replaceChildren();
  }
  return element;
}

function appKeymap(app: unknown): { pushScope?: (scope: Scope) => void; popScope?: (scope: Scope) => void } | null {
  if (!isRecord(app) || !isRecord(app.keymap)) return null;
  return app.keymap;
}

export class ImageLightbox implements ReaderActionsImageLightbox {
  readonly element: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly onClosed?: () => void;
  private readonly scope: Scope;
  private readonly keymap: ReturnType<typeof appKeymap>;
  private closed = false;
  private readonly handleKeydown: (event: KeyboardEvent) => void;

  constructor(
    options: ImageLightboxOptions,
    app: unknown,
    ownerEl: HTMLElement,
    onClosed?: () => void,
    setIcon = obsidianSetIcon,
  ) {
    this.onClosed = onClosed;
    this.keymap = appKeymap(app);
    this.scope = new Scope();
    this.element = ownerEl.ownerDocument.createElement("div");
    this.element.className = "obe-image-lightbox";
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "true");
    this.element.setAttribute("aria-label", options.alt || "Image viewer");

    const backdrop = ownerEl.ownerDocument.createElement("div");
    backdrop.className = "obe-image-lightbox__backdrop";
    const figure = ownerEl.ownerDocument.createElement("div");
    figure.className = "obe-image-lightbox__figure";
    const image = ownerEl.ownerDocument.createElement("img");
    image.className = "obe-image-lightbox__image";
    image.src = options.src;
    image.alt = options.alt ?? "";
    image.tabIndex = 0;
    this.closeButton = ownerEl.ownerDocument.createElement("button");
    this.closeButton.className = "obe-image-lightbox__close";
    this.closeButton.type = "button";
    this.closeButton.setAttribute("aria-label", "Close image");
    renderSvgIcon(this.closeButton, "x", setIcon);

    this.closeButton.addEventListener("click", () => this.close());
    image.addEventListener("click", () => {
      const zoomed = this.element.classList.toggle("obe-image-lightbox--zoomed");
      image.setAttribute("aria-pressed", String(zoomed));
    });
    image.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        image.click();
      }
    });
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) this.close();
    });
    figure.append(image, this.closeButton);
    backdrop.append(figure);
    this.element.append(backdrop);

    this.handleKeydown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        this.close();
      } else if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        this.closeButton.focus({ preventScroll: true });
      }
    };
    this.element.addEventListener("keydown", this.handleKeydown, true);
    ownerEl.ownerDocument.addEventListener("keydown", this.handleKeydown, true);
    this.scope.register(null, "Escape", () => {
      this.close();
      return false;
    });
    try {
      this.keymap?.pushScope?.(this.scope);
    } catch {
      // The capture-phase listener remains the reliable Escape / Tab fallback.
    }
    (ownerEl.isConnected ? ownerEl : ownerEl.ownerDocument.body).append(this.element);
    this.closeButton.focus({ preventScroll: true });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.element.ownerDocument.removeEventListener("keydown", this.handleKeydown, true);
    this.element.removeEventListener("keydown", this.handleKeydown, true);
    try {
      this.keymap?.popScope?.(this.scope);
    } catch {
      // Closing the overlay must remain safe if the host keymap is already disposed.
    }
    this.element.remove();
    this.onClosed?.();
  }
}

type LocaleControllerLike = {
  uiText?: (key: string, ...args: unknown[]) => string;
  onUiLocaleChange?: (listener: () => void) => (() => void) | void;
};

function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function localeController(plugin: unknown): LocaleControllerLike | null {
  const candidate = property(plugin, "i18n");
  return isRecord(candidate) ? candidate : null;
}

function localized(
  plugin: unknown,
  dependencies: ReaderActionsDependencies,
  key: string,
  ...args: unknown[]
): string {
  try {
    const pluginI18n = localeController(plugin);
    const localizer = dependencies.localize
      ?? pluginI18n?.uiText
      ?? (typeof property(plugin, "uiText") === "function" ? property(plugin, "uiText") as ReaderActionsText : undefined)
      ?? uiText;
    const value = localizer === pluginI18n?.uiText || localizer === property(plugin, "uiText")
      ? localizer.call(pluginI18n ?? plugin, key, ...args)
      : localizer(key, ...args);
    return typeof value === "string" ? value : key;
  } catch {
    return key;
  }
}

function callable(target: unknown, names: readonly string[]): ((...args: unknown[]) => unknown) | null {
  for (const name of names) {
    const candidate = property(target, name);
    if (typeof candidate === "function") return candidate as (...args: unknown[]) => unknown;
  }
  return null;
}

function invoke(target: unknown, names: readonly string[], ...args: unknown[]): boolean {
  const handler = callable(target, names);
  if (!handler) return false;
  try {
    handler.apply(target, args);
    return true;
  } catch {
    return true;
  }
}


interface FootnoteReturnRecord {
  readonly button: HTMLButtonElement;
  readonly originBlock: number;
  readonly originSpread: number;
  readonly targetSpread: number | null;
  readonly flow: HTMLElement | null;
  active: boolean;
}

const footnoteReturns = new WeakMap<object, FootnoteReturnRecord>();

function currentSpread(host: unknown): number | null {
  const pager = property(host, "pager");
  const current = property(pager, "currentSpread");
  if (typeof current === "number" && Number.isFinite(current)) return current;
  const spread = property(pager, "spread");
  return typeof spread === "number" && Number.isFinite(spread) ? spread : null;
}

function hostIsClosed(host: unknown): boolean {
  return property(host, "closed") === true
    || property(host, "isClosed") === true
    || property(host, "destroyed") === true
    || property(host, "_closed") === true;
}

function footnoteTarget(flow: HTMLElement, href: string): Element | null {
  const raw = href.trim();
  const hashIndex = raw.indexOf("#");
  const fragment = hashIndex >= 0 ? raw.slice(hashIndex + 1) : raw.startsWith("#") ? raw.slice(1) : raw;
  if (!fragment) return null;
  let id = fragment;
  try { id = decodeURIComponent(fragment); } catch { /* Use the original fragment. */ }
  if (flow.id === id) return flow;
  return Array.from(flow.querySelectorAll("[id]")).find((element) => element.id === id) ?? null;
}

function isV3Host(host: unknown): boolean {
  return property(host, "mode") === "v3" || property(host, "v3Mode") === true;
}

export class FootnoteReturnController implements FootnoteReturnPort {
  follow(host: unknown, href: string): boolean {
    if (!isRecord(host) || hostIsClosed(host)) return false;
    const pager = property(host, "pager");
    const flow = property(pager, "flow");
    if (!isHtmlElement(flow) || !flow.isConnected) return false;
    const target = footnoteTarget(flow, href);
    if (!target) return false;
    if (isV3Host(host)) {
      if (isHtmlElement(property(host, "flow")) && property(host, "flow") !== flow) return false;
      const semantic = callable(host, ["followFootnote", "navigateToHref", "navigateToFootnote"])
        ?? callable(property(host, "v3Session"), ["followFootnote", "navigateToHref", "navigateTo"]);
      if (!semantic) return false;
      try {
        semantic.call(semantic === callable(host, ["followFootnote", "navigateToHref", "navigateToFootnote"]) ? host : property(host, "v3Session"), href, target);
        return true;
      } catch {
        return false;
      }
    }
    try {
      target.scrollIntoView?.({ behavior: "smooth", block: "start" });
      return true;
    } catch {
      return false;
    }
  }

  showReturn(host: unknown, originBlock: number, originSpread: number): void {
    if (!isRecord(host) || hostIsClosed(host)) return;
    const old = footnoteReturns.get(host);
    old?.button.remove();
    if (old) old.active = false;
    const pager = property(host, "pager");
    const flow = htmlElementOrNull(property(pager, "flow"));
    const root = htmlElementOrNull(property(host, "footerEl"))
      ?? htmlElementOrNull(property(host, "areaEl"))
      ?? flow
      ?? htmlElementOrNull(property(host, "contentEl"))
      ?? htmlElementOrNull(property(host, "modalEl"));
    if (!root) return;
    const button = root.ownerDocument.createElement("button");
    button.className = "obe-footnote-return";
    button.type = "button";
    button.setAttribute("aria-label", "Return to previous reading position");
    button.textContent = "Return";
    const record: FootnoteReturnRecord = {
      button,
      originBlock,
      originSpread,
      targetSpread: currentSpread(host),
      flow,
      active: true,
    };
    footnoteReturns.set(host, record);
    button.addEventListener("click", () => {
      if (!record.active || hostIsClosed(host) || footnoteReturns.get(host) !== record) return;
      if (record.flow && property(property(host, "pager"), "flow") !== record.flow) {
        this.hideReturn(host);
        return;
      }
      if (record.targetSpread !== null && currentSpread(host) !== record.targetSpread) {
        this.hideReturn(host);
        return;
      }
      const returned = invoke(host, ["returnFromFootnote", "goToBlock", "jumpToBlock", "navigateToBlock"], record.originBlock, record.originSpread);
      if (!returned) {
        const pagerValue = property(host, "pager");
        const goTo = callable(pagerValue, ["goTo", "jumpTo"]);
        if (goTo) {
          const blockToSpread = callable(pagerValue, ["spreadForBlock"]);
          const target = blockToSpread?.call(pagerValue, record.originBlock);
          goTo.call(pagerValue, typeof target === "number" ? target : record.originSpread);
        }
      }
      this.hideReturn(host);
    });
    root.append(button);
  }

  hideReturn(host: unknown): void {
    if (!isRecord(host)) return;
    const record = footnoteReturns.get(host);
    if (!record) return;
    record.active = false;
    record.button.remove();
    footnoteReturns.delete(host);
  }
}

function valueFromHost(host: unknown, names: readonly string[]): unknown {
  const result = callable(host, names);
  if (result) {
    try { return result.call(host); } catch { return undefined; }
  }
  for (const name of names) {
    const value = property(host, name);
    if (value !== undefined) return value;
  }
  return undefined;
}

function selectionText(host: unknown, doc: Document): string {
  const explicit = valueFromHost(host, ["getSelectionText", "selectionText", "selectedText"]);
  if (typeof explicit === "string") return explicit;
  try { return doc.getSelection()?.toString() ?? ""; } catch { return ""; }
}

const ACTION_HANDLER_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  highlight: ["applyHighlight", "highlightSelection", "createHighlight"],
  copy: ["copySelection", "copySelectedText"],
  note: ["createNoteForSelection", "createNote", "addNote"],
  quote: ["copyQuote", "createQuote"],
  separateNote: ["createSeparateNote", "createNoteInSeparateFile", "createNote"],
  translate: ["openTranslation", "translateSelection", "showTranslation"],
  editComment: ["editHighlightComment", "editComment"],
  removeComment: ["removeHighlightComment", "removeComment"],
  deleteHighlight: ["deleteHighlight", "removeHighlight"],
});

function dispatchAction(host: unknown, action: string, detail: Record<string, unknown>): void {
  const target = property(host, "actionTarget") ?? property(host, "contentEl") ?? property(host, "areaEl");
  if (isEventTarget(target)) {
    try {
      const view = isHtmlElement(target) ? target.ownerDocument.defaultView : null;
      const EventConstructor = view?.CustomEvent ?? CustomEvent;
      target.dispatchEvent(new EventConstructor("obe:reader-action", { bubbles: true, detail: { action, ...detail } }));
    } catch {
      // Action notifications are optional for hosts without CustomEvent support.
    }
  }
}

function runAction(host: unknown, action: string, ...args: unknown[]): void {
  const names = ACTION_HANDLER_NAMES[action] ?? [];
  if (invoke(host, names, ...args)) return;
  dispatchAction(host, action, { args });
}

function actionButton(doc: Document, label: string, icon: string, setIcon: (element: HTMLElement, icon: string) => void): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "obe-selection-action";
  button.setAttribute("aria-label", label);
  button.title = label;
  const iconEl = doc.createElement("span");
  iconEl.className = "obe-selection-action__icon";
  renderSvgIcon(iconEl, icon, setIcon);
  const text = doc.createElement("span");
  text.className = "obe-selection-action__label";
  text.textContent = label;
  button.append(iconEl, text);
  return button;
}

function overflowItems(host: unknown, popup: HTMLElement, clipboard: ClipboardPort, localizer: (key: string) => string): Array<{ action: string; label: string; icon: string; invoke: () => void }> {
  const items: Array<{ action: string; label: string; icon: string; invoke: () => void }> = [
    {
      action: "quote",
      label: localizer("Copy quote"),
      icon: "quote",
      invoke: () => {
        if (invoke(host, ACTION_HANDLER_NAMES.quote, selectionText(host, popup.ownerDocument))) return;
        void clipboard.copyText(selectionText(host, popup.ownerDocument), { document: popup.ownerDocument });
      },
    },
    {
      action: "separateNote",
      label: localizer("Create separate note"),
      icon: "file-plus-2",
      invoke: () => runAction(host, "separateNote", selectionText(host, popup.ownerDocument)),
    },
  ];
  const translationAvailable = property(host, "translateEnabled") === true
    || typeof property(host, "openTranslation") === "function"
    || typeof property(host, "translateSelection") === "function";
  if (translationAvailable) {
    items.push({ action: "translate", label: localizer("Translate"), icon: "languages", invoke: () => runAction(host, "translate", selectionText(host, popup.ownerDocument)) });
  }
  const editing = property(host, "editingHighlight") === true
    || property(host, "highlightId") !== undefined
    || property(host, "editingHighlightId") !== undefined;
  if (editing) {
    items.push({ action: "editComment", label: localizer("Edit comment"), icon: "pencil", invoke: () => runAction(host, "editComment", property(host, "highlightId") ?? property(host, "editingHighlightId")) });
    items.push({ action: "removeComment", label: localizer("Remove comment"), icon: "message-square", invoke: () => runAction(host, "removeComment", property(host, "highlightId") ?? property(host, "editingHighlightId")) });
    items.push({ action: "deleteHighlight", label: localizer("Delete highlight"), icon: "trash-2", invoke: () => runAction(host, "deleteHighlight", property(host, "highlightId") ?? property(host, "editingHighlightId")) });
  }
  return items;
}

export class SelectionPopupController implements SelectionPopupBarPort {
  private readonly dependencies: ReaderActionsDependencies;
  private readonly clipboard: ClipboardPort;
  private readonly setIcon: (element: HTMLElement, icon: string) => void;
  private readonly localize: (key: string) => string;
  private readonly overflowByPopup = new WeakMap<HTMLElement, HTMLElement>();

  constructor(dependencies: ReaderActionsDependencies, clipboard: ClipboardPort, plugin?: unknown) {
    this.dependencies = dependencies;
    this.clipboard = clipboard;
    this.setIcon = dependencies.setIcon ?? obsidianSetIcon;
    this.localize = (key) => localized(plugin, dependencies, key);
  }

  positionPopup(popup: HTMLElement, rect: DOMRect, bounds: DOMRect): void {
    const box = popup.getBoundingClientRect();
    const popupWidth = popup.offsetWidth || box.width || 240;
    const popupHeight = popup.offsetHeight || box.height || 48;
    const inset = 8;
    const leftMin = bounds.left + inset;
    const leftMax = Math.max(leftMin, bounds.right - popupWidth - inset);
    const left = Math.max(leftMin, Math.min(leftMax, rect.left + (rect.width / 2) - (popupWidth / 2)));
    const mobile = this.dependencies.isMobileHost?.(undefined) ?? Platform.isMobile;
    const footerClearance = mobile ? 44 : inset;
    let top: number;
    if (mobile) {
      const below = rect.bottom + inset;
      const bottomLimit = bounds.bottom - footerClearance;
      top = below + popupHeight <= bottomLimit ? below : rect.top - popupHeight - inset;
    } else {
      const above = rect.top - popupHeight - inset;
      top = above >= bounds.top + inset ? above : rect.bottom + inset;
    }
    const topMin = bounds.top + inset;
    const topMax = Math.max(topMin, bounds.bottom - popupHeight - inset);
    top = Math.max(topMin, Math.min(topMax, top));
    Object.assign(popup.style, {
      position: "fixed",
      left: `${left}px`,
      top: `${top}px`,
      zIndex: "var(--obe-popup-z-index, 1000)",
    });
  }

  renderPrimaryActions(host: unknown, popup: HTMLElement): void {
    const doc = popup.ownerDocument;
    const container = doc.createElement("div");
    container.className = "obe-selection-primary-actions";
    for (const color of hlColors) {
      const swatch = doc.createElement("button");
      swatch.type = "button";
      swatch.className = "obe-selection-color";
      swatch.dataset.color = color.id;
      swatch.style.backgroundColor = color.css;
      swatch.setAttribute("aria-label", this.localize(`Highlight ${color.id}`));
      swatch.title = this.localize(`Highlight ${color.id}`);
      swatch.addEventListener("click", () => runAction(host, "highlight", color.id, color.css, selectionText(host, popup.ownerDocument)));
      container.append(swatch);
    }
    const copy = actionButton(doc, this.localize("Copy"), "copy", this.setIcon);
    copy.addEventListener("click", () => {
      if (invoke(host, ACTION_HANDLER_NAMES.copy, selectionText(host, popup.ownerDocument))) return;
      void this.clipboard.copyText(selectionText(host, popup.ownerDocument), { document: popup.ownerDocument });
    });
    const note = actionButton(doc, this.localize("Note"), "pencil", this.setIcon);
    note.addEventListener("click", () => runAction(host, "note", selectionText(host, popup.ownerDocument)));
    const more = actionButton(doc, this.localize("More actions"), "ellipsis", this.setIcon);
    more.classList.add("obe-selection-more");
    more.addEventListener("click", (event) => {
      const overflow = this.overflowByPopup.get(popup) ?? popup.querySelector<HTMLElement>(".obe-selection-overflow");
      const nativeMenu = this.showNativeOverflow(host, event, popup);
      if (overflow && !nativeMenu) {
        overflow.hidden = !overflow.hidden;
        more.setAttribute("aria-expanded", String(!overflow.hidden));
      }
    });
    container.append(copy, note, more);
    popup.append(container);
  }

  renderOverflowMenu(host: unknown, popup: HTMLElement): void {
    const old = this.overflowByPopup.get(popup);
    old?.remove();
    const menu = popup.ownerDocument.createElement("div");
    menu.className = "obe-selection-overflow";
    menu.setAttribute("role", "menu");
    menu.hidden = true;
    for (const item of overflowItems(host, popup, this.clipboard, this.localize)) {
      const button = actionButton(popup.ownerDocument, item.label, item.icon, this.setIcon);
      button.classList.add("obe-selection-overflow__item");
      button.setAttribute("role", "menuitem");
      button.dataset.action = item.action;
      button.addEventListener("click", () => {
        menu.hidden = true;
        item.invoke();
      });
      menu.append(button);
    }
    popup.append(menu);
    this.overflowByPopup.set(popup, menu);
  }

  private showNativeOverflow(host: unknown, event: Event, popup: HTMLElement): boolean {
    const app = property(host, "app");
    if (!app || typeof Menu !== "function") return false;
    const menu = new Menu();
    const entries = overflowItems(host, popup, this.clipboard, this.localize);
    for (const entry of entries) {
      menu.addItem((item) => {
        item.setTitle(entry.label);
        item.setIcon(entry.icon);
        item.onClick(entry.invoke);
      });
    }
    try {
      menu.setParentElement(popup).showAtMouseEvent(event as MouseEvent);
      return true;
    } catch {
      return false;
    }
  }
}

export function blurOnTapOutside(root: HTMLElement, field: HTMLElement): () => void {
  const eventName = "pointerdown";
  const ignored = "input, textarea, button, select, option, [contenteditable='true'], .obe-selection-popup, .obe-find-panel, .obe-toc-panel, [role='dialog']";
  const handler = (event: Event): void => {
    const target = event.target;
    if (!isElement(target) || !root.contains(target)) return;
    if (field.contains(target) || target.closest(ignored)) return;
    const active = root.ownerDocument.activeElement;
    if (isHtmlElement(active) && (active === field || field.contains(active) || active.matches("input, textarea, [contenteditable='true']"))) {
      active.blur();
    }
  };
  root.addEventListener(eventName, handler, { passive: true });
  return () => root.removeEventListener(eventName, handler);
}

function stableSerialize(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (ancestors.has(value)) throw new TypeError("Cyclic locator snapshot");
  ancestors.add(value);
  let serialized: string;
  if (Array.isArray(value)) {
    serialized = `[${value.map((item) => stableSerialize(item, ancestors)).join(",")}]`;
  } else {
    const record = value as Record<string, unknown>;
    serialized = `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], ancestors)}`).join(",")}}`;
  }
  ancestors.delete(value);
  return serialized;
}

function locatorPayload(snapshot: Record<string, unknown>): unknown {
  for (const key of ["serializedLocator", "locatorPayload", "v3Snapshot", "locatorSnapshot", "locator"]) {
    if (Object.prototype.hasOwnProperty.call(snapshot, key)) return snapshot[key];
  }
  return undefined;
}

export function pendingSelectionMatches(current: unknown, prepared: unknown): boolean {
  if (!isRecord(current) || !isRecord(prepared) || current.mode !== "v3" || prepared.mode !== "v3") return false;
  if (current.v3BookId !== prepared.v3BookId
    || current.v3HostToken !== prepared.v3HostToken
    || current.v3Session !== prepared.v3Session
    || current.sessionGeneration !== prepared.sessionGeneration) return false;
  const currentLocator = locatorPayload(current);
  const preparedLocator = locatorPayload(prepared);
  if (currentLocator === undefined || preparedLocator === undefined) return false;
  try {
    return stableSerialize(currentLocator) === stableSerialize(preparedLocator);
  } catch {
    return false;
  }
}

function createDialogHandle(modal: Modal): ReaderActionsDialogHandle {
  return {
    contentEl: modal.contentEl,
    modalEl: modal.modalEl,
    open: () => modal.open(),
    close: () => modal.close(),
    refreshLocale: () => (modal as unknown as { refreshLocale?: () => void }).refreshLocale?.(),
  };
}

export function openImageLightbox(
  options: ImageLightboxOptions,
  app: unknown,
  ownerEl: HTMLElement,
  onClosed?: () => void,
  dependencies: ReaderActionsDependencies = {},
): ReaderActionsImageLightbox {
  if (!options.src) {
    const element = ownerEl.ownerDocument.createElement("div");
    return { element, close: () => {} };
  }
  return new ImageLightbox(options, app, ownerEl, onClosed, dependencies.setIcon ?? obsidianSetIcon);
}

export function createReaderActionsPort(dependencies: ReaderActionsDependencies = {}): ReaderActionsPort {
  const icons = dependencies.setIcon ?? obsidianSetIcon;
  const clipboard = new ClipboardController(dependencies.clipboardWriteText);
  const translator = new GoogleTranslationClient(dependencies);
  const find = new FindPanelController();
  const toc = new TocPanelController();
  const footnotes = new FootnoteReturnController();
  const selectionPopup = new SelectionPopupController(dependencies, clipboard);

  return {
    hlColors,
    resolveHighlightCss,
    renderSvgIcon: (element, icon) => renderSvgIcon(element, icon, icons),
    clipboard,
    translator,
    openTranslateDialog: (app, plugin, text) => {
      const settings = property(plugin, "settings");
      const configuredTarget = property(settings, "translateTo");
      const target = typeof configuredTarget === "string" && configuredTarget.trim()
        ? configuredTarget
        : (dependencies.getLanguage ?? getObsidianLanguage)();
      const dialog = new TranslateDialog(app, plugin, translator, clipboard, dependencies);
      dialog.open(text, target || "en");
      return dialog;
    },
    openImageLightbox: (options, app, ownerEl, onClosed) => openImageLightbox(options, app, ownerEl, onClosed, dependencies),
    openConfirmDialog: (app, options) => createDialogHandle(new ConfirmModal(app, options, dependencies)),
    openGoToPageDialog: (app, options) => createDialogHandle(new GoToPageModal(app, options, dependencies)),
    find,
    toc,
    footnotes,
    selectionPopup,
    blurOnTapOutside,
    pendingSelectionMatches,
  };
}
