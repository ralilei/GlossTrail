import { createEl } from "./document-elements";
import { createReaderSheetUi } from "./reader-ui";
import { isolateReaderSettingsBackground } from "./reader-settings-overlay";
import {
  applyReaderBookStyle, captureReaderStyle, readReaderPreferences, readerFontSizeStep,
  readerSettingsDependencies, readerThemePatch, READER_RECOMMENDED_STYLE,
  type ReaderPreferencePatch, type ReaderSettingsLayoutState,
  type ReaderSettingsTab, type ReaderStylePreferences,
} from "./reader-settings";

export interface ReaderSettingsUiOptions {
  root: HTMLElement;
  getPreferences(): Readonly<Record<string, unknown>>;
  /** Host owns the existing preference writer and navigation-fenced reflow. Reject on a real failure. */
  applyPreferences(patch: Readonly<ReaderPreferencePatch>): Promise<void>;
  getLayoutState?: () => ReaderSettingsLayoutState;
  isCurrent(): boolean;
  uiText: (key: string, ...args: unknown[]) => string;
  icon: (element: HTMLElement, name: string) => void;
  /** Called after this UI has actually closed, so the host can release its overlay owner. */
  onClosed?: () => void;
}
export interface ReaderSettingsUi {
  /** Claim the existing Reader overlay owner with this veil before calling show(). */
  readonly element: HTMLElement;
  readonly panel: HTMLElement;
  show(trigger?: HTMLElement | null): boolean;
  refresh(): void;
  canClose(): boolean;
  requestClose(): boolean;
  whenSettled(): Promise<void>;
  dispose(): void;
}

let nextSettingsId = 0;
const TAB_NAMES = { appearance: "Appearance", layout: "Layout" } as const;
const TABS: readonly ReaderSettingsTab[] = ["appearance", "layout"];

/** Presentation only: storage and reflow remain with the mounted Reader. */
export function createReaderSettingsUi(options: ReaderSettingsUiOptions): ReaderSettingsUi {
  const root = options.root, doc = root.ownerDocument, win = doc.defaultView;
  const text = options.uiText, id = `obe-settings-${++nextSettingsId}`;
  function make<K extends keyof HTMLElementTagNameMap>(tag: K, style: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
    const node = createEl(doc, tag);
    node.className = style;
    if (parent) parent.append(node);
    return node;
  }
  function button(style: string, parent: HTMLElement, label?: string) {
    const node = make("button", style, parent);
    node.type = "button";
    if (label !== undefined) node.textContent = text(label);
    return node;
  }
  function hint(parent: HTMLElement, key: string) {
    const note = make("p", "obe-reader-settings-hint", parent);
    note.textContent = text(key);
    return note;
  }
  const veil = make("div", "obe-reader-settings-overlay"), panel = make("section", "obe-reader-settings", veil);
  veil.hidden = true; veil.inert = true;
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-modal", "true"); panel.setAttribute("aria-labelledby", `${id}-title`);
  const header = make("header", "obe-reader-settings-header", panel), title = make("h2", "obe-reader-sheet-title", header);
  title.id = `${id}-title`; title.textContent = text("Theme and settings");
  const close = button("obe-reader-sheet-action obe-reader-sheet-primary obe-reader-settings-close", header);
  close.setAttribute("aria-label", text("Close theme and settings")); options.icon(close, "check");
  const tabs = make("div", "obe-reader-settings-tabs", panel), body = make("div", "obe-reader-settings-body", panel);
  tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", text("Theme and settings"));
  const previewToggle = button("obe-reader-settings-preview-toggle", body);
  previewToggle.setAttribute("aria-controls", `${id}-preview`);
  make("strong", "", previewToggle).textContent = text("Book text preview");
  const chevron = make("span", "obe-reader-settings-preview-chevron", previewToggle);
  chevron.setAttribute("aria-hidden", "true"); options.icon(chevron, "chevron-right");
  const previewSummary = make("span", "obe-reader-settings-preview-summary", previewToggle);
  const preview = make("div", "obe-reader-settings-preview", body); preview.id = `${id}-preview`;
  const previewCopy = make("article", "obe-reader-settings-preview-copy", preview); previewCopy.lang = "zh-CN";
  make("h3", "", previewCopy).textContent = text("Between the pages");
  const previewParagraph = make("p", "obe-epub-prose", previewCopy); previewParagraph.lang = "zh-CN";
  previewParagraph.append(doc.createTextNode("中文阅读与 Latin typography，2026。"));
  make("strong", "", previewParagraph).textContent = text("Worth keeping");
  previewParagraph.append(doc.createTextNode(" "));
  make("em", "", previewParagraph).textContent = "Read slowly.";
  make("sup", "", previewParagraph).textContent = "1";
  const previewEnglish = make("p", "obe-epub-prose", previewCopy); previewEnglish.lang = "en";
  previewEnglish.textContent = "Let each thought unfold.";
  hint(preview, "Style preview only. Text width and pagination are shown in the book.");

  const tabButtons = {} as Record<ReaderSettingsTab, HTMLButtonElement>, panels = {} as Record<ReaderSettingsTab, HTMLElement>;
  const scrollTop: Record<ReaderSettingsTab, number> = { appearance: 0, layout: 0 };
  let activeTab: ReaderSettingsTab = "appearance", expanded = true, shown = false, disposed = false;
  let preferences = readReaderPreferences(options.getPreferences()), trigger: HTMLElement | null = null;
  let running = false, operation: Promise<void> = Promise.resolve();
  let pending: ReaderPreferencePatch = {}, failed: ReaderPreferencePatch | null = null;
  let error = "", revision = 0, epoch = 0, undoSnapshot: ReaderStylePreferences | null = null;
  let resetCandidate: { revision: number; snapshot: ReaderStylePreferences } | null = null;
  let releaseBackground: (() => void) | null = null;
  const controls: Array<{ button: HTMLButtonElement; key: keyof ReaderStylePreferences; value: unknown }> = [];
  const current = () => !disposed && shown && root.contains(veil) && options.isCurrent();
  const narrow = () => root.getBoundingClientRect().width < 700;
  for (const tab of TABS) {
    const control = button("obe-reader-settings-tab", tabs, TAB_NAMES[tab]);
    control.id = `${id}-tab-${tab}`; control.dataset.tab = tab;
    control.setAttribute("role", "tab"); control.setAttribute("aria-controls", `${id}-${tab}`);
    const region = make("section", "obe-reader-settings-tabpanel", body);
    region.id = `${id}-${tab}`; region.setAttribute("role", "tabpanel"); region.setAttribute("aria-labelledby", control.id);
    tabButtons[tab] = control; panels[tab] = region;
    control.addEventListener("click", () => { if (current()) selectTab(tab); });
    control.addEventListener("keydown", event => {
      if (!current() || event.altKey || event.ctrlKey || event.metaKey) return;
      const at = TABS.indexOf(tab); let target: ReaderSettingsTab;
      switch (event.key) {
        case "Home": target = TABS[0]; break;
        case "End": target = TABS[TABS.length - 1]; break;
        case "ArrowRight": target = TABS[(at + 1) % TABS.length]; break;
        case "ArrowLeft": target = TABS[(at + TABS.length - 1) % TABS.length]; break;
        default: return;
      }
      event.preventDefault(); event.stopPropagation(); selectTab(target);
      tabButtons[target].focus({ preventScroll: true });
    });
  }
  function group(parent: HTMLElement, label: string) {
    const section = make("section", "obe-reader-settings-group", parent);
    make("h3", "obe-reader-settings-label", section).textContent = text(label);
    const choices = make("div", "obe-reader-settings-options", section);
    choices.setAttribute("role", "group"); choices.setAttribute("aria-label", text(label));
    return { section, choices };
  }
  function choose(parent: HTMLElement, key: keyof ReaderStylePreferences, entries: readonly (readonly [unknown, string])[], label: string) {
    const row = group(parent, label);
    for (const [value, caption] of entries) {
      const option = button("obe-reader-settings-option", row.choices, caption);
      option.dataset.setting = key; option.dataset.value = String(value); controls.push({ button: option, key, value });
      option.addEventListener("click", () => {
        if (!current() || option.disabled) return;
        enqueue(key === "theme" ? readerThemePatch(value as ReaderStylePreferences["theme"]) : { [key]: value });
      });
    }
    return row;
  }
  const appearance = panels.appearance, layout = panels.layout;
  choose(appearance, "theme", [["auto", "Match Obsidian"], ["light", "Light"], ["dark", "Dark"], ["sepia", "Paper"], ["eink", "E-ink"]], "Theme").choices.classList.add("obe-reader-settings-themes");
  choose(appearance, "fontFamily", [["georgia", "Georgia"], ["lora", "Lora"], ["inter", "Inter"]], "Font");
  hint(appearance, "Fonts use local system fallbacks. No fonts are downloaded.");
  const sizes = group(appearance, "Font size"); sizes.choices.classList.add("obe-reader-settings-stepper");
  const minus = button("", sizes.choices), sizeValue = make("output", "", sizes.choices), plus = button("", sizes.choices);
  minus.textContent = "A−"; plus.textContent = "A+";
  minus.setAttribute("aria-label", text("Decrease font size")); plus.setAttribute("aria-label", text("Increase font size")); sizeValue.setAttribute("aria-live", "polite");
  for (const [control, step] of [[minus, -1], [plus, 1]] as const) control.addEventListener("click", () => {
    if (current() && !control.disabled) enqueue({ fontSize: readerFontSizeStep(preferences.fontSize, step) });
  });
  choose(appearance, "lineHeight", [[1.4, "1.4"], [1.6, "1.6"], [1.8, "1.8"], [2.1, "2.1"]], "Line spacing");
  choose(layout, "readMode", [["pages", "Pagination"], ["scroll", "Scrolling"]], "Reading mode");
  const columns = choose(layout, "columns", [["1", "One page"], ["2", "Two pages"]], "Page layout");
  const columnsHint = hint(columns.section, "Two pages require sufficient content width. Your preference is retained."); columnsHint.id = `${id}-columns-hint`;
  const width = choose(layout, "maxLineCh", [[0, "Auto"], [60, "60"], [70, "70"], [80, "80"], [90, "90"]], "Maximum text width");
  hint(width.section, "Numbers set an approximate width limit, not a fixed number of characters per line.");
  const widthHint = hint(width.section, "This reading area is narrow enough that this setting matches Auto.");
  widthHint.id = `${id}-width-hint`; widthHint.setAttribute("role", "status");
  const indent = choose(layout, "firstLineIndent", [["auto", "Auto"], ["none", "None"], ["two", "2 characters"]], "First-line indentation");
  hint(indent.section, "Auto indents ordinary paragraphs only when their language is explicitly Chinese.");
  choose(layout, "textAlign", [["left", "Left"], ["justify", "Justify"], ["center", "Center"], ["right", "Right"]], "Text alignment");
  hint(layout, "Alignment and indentation do not override headings, verse, code, lists or captions.");
  const position = choose(layout, "vAlign", [["top", "Top"], ["center", "Center"], ["bottom", "Bottom"]], "Vertical alignment");
  const positionHint = hint(position.section, "Only available in pagination mode."); positionHint.id = `${id}-position-hint`;
  const end = make("div", "obe-reader-settings-end", body);
  hint(end, "Changes take effect immediately.");
  const reset = button("obe-reader-settings-reset", end, "Restore appearance and layout");
  const resetBox = make("div", "obe-reader-settings-reset-confirm", body); resetBox.hidden = true;
  hint(resetBox, "Restore recommended appearance and layout? Reading goals and other reading preferences stay unchanged.");
  const cancelReset = button("", resetBox, "Cancel"), confirmReset = button("obe-reader-settings-confirm-reset", resetBox, "Restore defaults");
  const status = make("div", "obe-reader-settings-status", body); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const retry = button("obe-reader-settings-retry", body, "Retry"), undo = button("obe-reader-settings-undo", body, "Undo");
  retry.hidden = true; undo.hidden = true;
  root.append(veil);

  function selectTab(tab: ReaderSettingsTab) {
    scrollTop[activeTab] = body.scrollTop;
    activeTab = tab;
    for (const key of TABS) {
      const selected = key === tab;
      tabButtons[key].setAttribute("aria-selected", String(selected));
      tabButtons[key].tabIndex = selected ? 0 : -1;
      panels[key].hidden = !selected; panels[key].inert = !selected;
    }
    body.scrollTop = scrollTop[tab];
  }
  function paint() {
    const layoutState = options.getLayoutState?.();
    const { paginated, singlePageFallback, canIncrease, canDecrease } = readerSettingsDependencies(preferences, layoutState);
    const showWidth = !running && !failed && layoutState?.pageReady && preferences.maxLineCh > 0 && layoutState.widthMatchesAuto;
    widthHint.hidden = !showWidth;
    panel.dataset.surface = narrow() ? "sheet" : "panel";
    panel.setAttribute("aria-busy", String(running));
    for (const { button, key, value } of controls) {
      const selected = preferences[key] === value;
      button.setAttribute("aria-pressed", String(selected));
      const layoutHint = key === "columns" ? columnsHint : key === "vAlign" ? positionHint : null;
      button.disabled = !!failed || (!paginated && layoutHint !== null);
      if (layoutHint) button.setAttribute("aria-describedby", layoutHint.id);
      if (key === "maxLineCh") {
        if (selected && showWidth) button.setAttribute("aria-describedby", widthHint.id);
        else button.removeAttribute("aria-describedby");
      }
    }
    columnsHint.textContent = text(!paginated ? "Only available in pagination mode. Your preference is retained."
      : singlePageFallback ? "Your two-page preference is retained. The current width uses one page."
        : "Two pages require sufficient content width. Your preference is retained.");
    minus.disabled = !!failed || !canDecrease; plus.disabled = !!failed || !canIncrease;
    sizeValue.textContent = `${preferences.fontSize} px`;
    previewSummary.textContent = `${preferences.fontSize} px · ${preferences.lineHeight}`;
    previewToggle.setAttribute("aria-expanded", String(expanded)); preview.hidden = !expanded; preview.inert = !expanded;
    applyReaderBookStyle(previewCopy, preferences);
    for (const sample of [previewParagraph, previewEnglish]) {
      sample.style.textAlign = preferences.textAlign;
      const indent = preferences.firstLineIndent;
      sample.style.textIndent = indent === "two" || indent === "auto" && sample.lang === "zh-CN" ? "2em" : "0";
    }
    close.disabled = running || !!failed; reset.disabled = running || !!failed;
    confirmReset.disabled = running || !!failed; undo.disabled = running || !!failed;
    undo.hidden = !undoSnapshot; retry.hidden = !failed; retry.disabled = running;
    status.setAttribute("role", failed ? "alert" : "status");
    if (failed) status.textContent = text("Could not save settings. Your changes remain here; retry before closing.") + (error ? ` ${error}` : "");
    else status.textContent = running ? text("Saving settings…") : undoSnapshot ? text("Defaults restored. Undo is available.") : "";
  }
  async function pump(token: number) {
    running = true;
    paint();
    const currentBatch = () => current() && token === epoch;
    while (Object.keys(pending).length && currentBatch()) {
      const batch = pending;
      pending = {};
      try { await options.applyPreferences(Object.freeze({ ...batch })); }
      catch (cause) {
        if (!currentBatch()) return;
        // Later clicks overwrite the attempted keys but not other changes in the failed batch.
        failed = { ...batch, ...pending }; pending = {};
        error = cause instanceof Error ? cause.message : "";
        running = false; paint(); return;
      }
    }
    if (!currentBatch()) return;
    running = false;
    if (resetCandidate?.revision === revision) undoSnapshot = resetCandidate.snapshot;
    resetCandidate = null;
    preferences = readReaderPreferences(options.getPreferences()); paint();
  }
  function start() { if (!running) operation = pump(epoch); }
  function enqueue(patch: ReaderPreferencePatch, preserveUndo = false) {
    if (!current() || failed) return;
    revision++;
    if (!preserveUndo) { undoSnapshot = null; resetCandidate = null; resetBox.hidden = true; }
    preferences = readReaderPreferences({ ...preferences, ...patch });
    pending = { ...pending, ...patch };
    start(); paint();
  }
  function restoreBackground() { releaseBackground?.(); releaseBackground = null; }
  function requestClose() {
    if (!shown) return true;
    if (!current() || running || failed) return false;
    shown = false; epoch++;
    sheet.cancelDrag(); veil.hidden = true; veil.inert = true;
    restoreBackground(); resetBox.hidden = true; undoSnapshot = null; resetCandidate = null;
    if (options.isCurrent() && trigger?.isConnected && !trigger.closest("[inert],[hidden]")) trigger.focus({ preventScroll: true });
    options.onClosed?.();
    return true;
  }
  close.addEventListener("click", requestClose);
  previewToggle.addEventListener("click", () => { if (current()) { expanded = !expanded; paint(); } });
  reset.addEventListener("click", () => {
    if (!current() || reset.disabled) return;
    resetBox.hidden = false; undoSnapshot = null; paint(); cancelReset.focus({ preventScroll: true });
  });
  cancelReset.addEventListener("click", () => { resetBox.hidden = true; reset.focus({ preventScroll: true }); });
  confirmReset.addEventListener("click", () => {
    if (!current() || confirmReset.disabled) return;
    const snapshot = captureReaderStyle(preferences, options.getPreferences());
    enqueue({ ...READER_RECOMMENDED_STYLE }, true);
    resetCandidate = { revision, snapshot }; resetBox.hidden = true;
  });
  undo.addEventListener("click", () => {
    if (!current() || undo.disabled || !undoSnapshot) return;
    const snapshot = undoSnapshot;
    undoSnapshot = null; enqueue(snapshot);
  });
  retry.addEventListener("click", () => {
    if (!current() || !failed || running) return;
    pending = failed; failed = null; error = ""; start();
  });
  veil.addEventListener("click", event => { if (event.target === veil) requestClose(); });
  function focusVisibleControl(target: HTMLElement) {
    target.focus({ preventScroll: true });
    if (doc.activeElement !== target || !body.contains(target) || body.clientHeight <= 0) return;
    // Reveal within the settings scrollport only. Browser automatic focus scrolling can move the Reader.
    const top = body.getBoundingClientRect().top + body.clientTop, bottom = top + body.clientHeight;
    const bounds = target.getBoundingClientRect(), style = win?.getComputedStyle(target);
    const edge = style?.outlineStyle === "none" ? 0 : Math.max(0, (parseFloat(style?.outlineWidth || "") || 0) + (parseFloat(style?.outlineOffset || "") || 0));
    const start = bounds.top - edge, end = bounds.bottom + edge;
    if (start >= top && end <= bottom) return;
    const delta = start < top ? start - top : end - bottom;
    body.scrollTop = Math.max(0, Math.min(body.scrollHeight - body.clientHeight, body.scrollTop + delta));
  }
  veil.addEventListener("keydown", event => {
    if (!current() || event.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); requestClose(); return; }
    if (event.key !== "Tab") return;
    const visible = Array.from(panel.querySelectorAll<HTMLElement>("*")).filter(node =>
      node.matches('button:not(:disabled),summary,[tabindex="0"]') && !node.closest("[hidden],[inert]") && node.tabIndex >= 0);
    if (!visible.length) return;
    const index = visible.indexOf(doc.activeElement as HTMLElement);
    const wrap = event.shiftKey ? index <= 0 : index < 0 || index === visible.length - 1;
    if (wrap) { event.preventDefault(); focusVisibleControl(visible[event.shiftKey ? visible.length - 1 : 0]); }
  });
  const sheet = createReaderSheetUi({ root, element: panel, header, body, isCurrent: current,
    canDrag: () => narrow() && !running && !failed, requestDismiss: requestClose });
  const observer = typeof win?.ResizeObserver === "function" ? new win.ResizeObserver(() => {
    sheet.cancelDrag(); if (current()) paint();
  }) : null;
  observer?.observe(root);
  selectTab("appearance"); paint();
  return {
    element: veil, panel,
    show(returnFocus = doc.activeElement as HTMLElement | null) {
      if (disposed || !options.isCurrent() || !root.contains(veil)) return false;
      if (shown) return true;
      trigger = returnFocus; shown = true; epoch++;
      preferences = readReaderPreferences(options.getPreferences());
      running = false; pending = {}; failed = null; error = "";
      veil.hidden = false; veil.inert = false;
      releaseBackground = isolateReaderSettingsBackground(root, veil);
      paint(); close.focus({ preventScroll: true }); return true;
    },
    refresh() {
      if (!current()) return;
      if (!running && !failed) preferences = readReaderPreferences(options.getPreferences());
      paint();
    },
    canClose: () => !running && !failed,
    requestClose,
    whenSettled: () => operation,
    dispose() {
      if (disposed) return;
      disposed = true; epoch++; shown = false; pending = {};
      sheet.dispose(); observer?.disconnect(); restoreBackground(); veil.remove();
    },
  };
}
