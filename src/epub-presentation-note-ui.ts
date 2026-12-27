import { createEl } from "./document-elements";
import { createReaderSheetUi } from "./reader-ui";
import { isolateReaderSettingsBackground } from "./reader-settings-overlay";
import { applyReaderBookStyle, readReaderPreferences } from "./reader-settings";
import { copyEpubNoteContent, type EpubNotePreviewTarget } from "./epub-presentation";

export interface EpubNotePreviewUiOptions {
  root: HTMLElement;
  target: EpubNotePreviewTarget;
  getPreferences(): Readonly<Record<string, unknown>>;
  isCurrent(): boolean;
  uiText: (key: string, ...args: unknown[]) => string;
  icon: (element: HTMLElement, name: string) => void;
  /** The host follows its existing validated runtime-token navigation and A/R path. */
  navigate(token: string): Promise<boolean>;
  onClosed?: () => void;
}
export interface EpubNotePreviewUi {
  readonly element: HTMLElement;
  readonly panel: HTMLElement;
  show(trigger?: HTMLElement | null): boolean;
  refresh(): void;
  requestClose(): boolean;
  dispose(): void;
}
let nextNoteId = 0;

/** A read-only book note is not an annotation editor; closing never calls a save hook. */
export function createEpubNotePreviewUi(options: EpubNotePreviewUiOptions): EpubNotePreviewUi {
  const { root, target } = options, doc = root.ownerDocument, win = doc.defaultView, text = options.uiText;
  const veil = createEl(doc, "div"), panel = createEl(doc, "section"), header = createEl(doc, "header");
  veil.className = "obe-epub-note-overlay"; panel.className = "obe-epub-note-preview"; header.className = "obe-epub-note-header";
  veil.hidden = true; veil.inert = true; veil.append(panel); panel.append(header);
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-modal", "true");
  const title = createEl(doc, "h2"); title.className = "obe-reader-sheet-title"; title.id = `obe-book-note-${++nextNoteId}`;
  title.textContent = text("Book note") + (target.label ? ` ${target.label}` : ""); panel.setAttribute("aria-labelledby", title.id); header.append(title);
  const close = createEl(doc, "button"); close.type = "button"; close.className = "obe-reader-sheet-action obe-reader-sheet-primary obe-epub-note-close";
  close.setAttribute("aria-label", text("Close book note")); options.icon(close, "check"); header.append(close);
  const body = createEl(doc, "div"); body.className = "obe-epub-note-body"; panel.append(body);
  const copy = createEl(doc, "article"); copy.className = "obe-epub-note-copy"; body.append(copy); copyEpubNoteContent(target.element, copy);
  const footer = createEl(doc, "footer"); footer.className = "obe-reader-sheet-footer obe-epub-note-footer"; panel.append(footer);
  const go = createEl(doc, "button"); go.type = "button"; go.className = "obe-epub-note-go"; go.textContent = text("Go to original note"); footer.append(go);
  const status = createEl(doc, "div"); status.className = "obe-epub-note-status"; status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); body.append(status);
  root.append(veil);
  let disposed = false, shown = false, busy = false, longContent = false, epoch = 0, trigger: HTMLElement | null = null;
  let releaseBackground: (() => void) | null = null;
  const current = () => !disposed && shown && options.isCurrent() && root.contains(veil);
  const targetCurrent = () => current() && target.element.isConnected && root.contains(target.element);
  function refresh() {
    if (disposed) return;
    applyReaderBookStyle(copy, readReaderPreferences(options.getPreferences()));
    const rect = root.getBoundingClientRect();
    panel.dataset.surface = rect.width < 700 || longContent ? "sheet" : "panel";
    // Measure the copied content at the chosen width before the sheet can fill the scroll body.
    if (shown && !longContent && rect.height > 0 && copy.scrollHeight > rect.height * .65) {
      longContent = true;
      panel.dataset.surface = "sheet";
    }
    close.disabled = busy; go.disabled = busy || !targetCurrent(); panel.setAttribute("aria-busy", String(busy));
    for (const link of Array.from(copy.querySelectorAll<HTMLElement>("[data-obe-ref]"))) {
      link.setAttribute("aria-disabled", String(busy || !targetCurrent())); link.tabIndex = busy || !targetCurrent() ? -1 : 0;
    }
    if (shown && !targetCurrent() && !busy) { status.setAttribute("role", "alert"); status.textContent = text("The original note is no longer available in this Reader."); }
  }
  function restoreBackground() { releaseBackground?.(); releaseBackground = null; }
  function requestClose(): boolean {
    if (!shown) return true;
    if (!current() || busy) return false;
    shown = false; epoch++; sheet.cancelDrag(); veil.hidden = true; veil.inert = true; restoreBackground();
    if (options.isCurrent() && trigger?.isConnected && !trigger.closest("[inert],[hidden]")) trigger.focus({ preventScroll: true });
    options.onClosed?.(); return true;
  }
  async function navigate(token: string) {
    if (!targetCurrent() || busy) return;
    busy = true; const navigationEpoch = epoch; status.setAttribute("role", "status"); status.textContent = text("Opening original note…"); refresh();
    try {
      const success = await options.navigate(token);
      if (!current() || navigationEpoch !== epoch) return;
      busy = false;
      if (success) { requestClose(); return; }
      status.setAttribute("role", "alert"); status.textContent = text("Could not open the original note. Try again.");
    } catch (cause) {
      if (!current() || navigationEpoch !== epoch) return;
      busy = false; status.setAttribute("role", "alert");
      status.textContent = text("Could not open the original note. Try again.") + (cause instanceof Error ? ` ${cause.message}` : "");
    }
    refresh();
  }
  close.addEventListener("click", requestClose); go.addEventListener("click", () => { void navigate(target.token); });
  copy.addEventListener("click", event => {
    const element = event.target && "nodeType" in event.target && (event.target as Node).nodeType === 1 ? event.target as HTMLElement : null;
    const link = element?.closest<HTMLElement>("[data-obe-ref]");
    if (!link || !copy.contains(link)) return;
    event.preventDefault(); event.stopPropagation();
    if (link.dataset.obeRef) void navigate(link.dataset.obeRef);
  });
  veil.addEventListener("click", event => { if (event.target === veil) requestClose(); });
  veil.addEventListener("keydown", event => {
    if (!current() || event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); requestClose(); return; }
    if (event.key !== "Tab") return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled),a[href]:not([aria-disabled="true"])'));
    if (!items.length) { event.preventDefault(); return; }
    const index = items.indexOf(doc.activeElement as HTMLElement);
    if (event.shiftKey && index <= 0 || !event.shiftKey && (index < 0 || index === items.length - 1)) {
      event.preventDefault(); items[event.shiftKey ? items.length - 1 : 0].focus({ preventScroll: true });
    }
  });
  const sheet = createReaderSheetUi({ root, element: panel, header, body, isCurrent: current,
    canDrag: () => panel.dataset.surface === "sheet" && !busy, requestDismiss: requestClose });
  const observer = typeof win?.ResizeObserver === "function" ? new win.ResizeObserver(() => { sheet.cancelDrag(); if (current()) refresh(); }) : null;
  observer?.observe(root);
  return {
    element: veil, panel,
    show: (returnFocus = doc.activeElement as HTMLElement | null) => {
      if (disposed || !options.isCurrent() || !root.contains(veil)) return false;
      if (shown) return true;
      trigger = returnFocus; shown = true; epoch++; busy = false; veil.hidden = false; veil.inert = false;
      releaseBackground = isolateReaderSettingsBackground(root, veil);
      refresh(); close.focus({ preventScroll: true }); return true;
    },
    refresh, requestClose,
    dispose: () => { if (disposed) return; disposed = true; shown = false; epoch++; sheet.dispose(); observer?.disconnect(); restoreBackground(); veil.remove(); },
  };
}
