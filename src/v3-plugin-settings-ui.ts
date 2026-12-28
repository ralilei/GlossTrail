import { createEl } from "./document-elements";
import { setModalTitle } from "./modal-title";
import { Modal, type App } from "obsidian";
import { UI_LOCALES, onUiLocaleChange, uiText } from "./i18n";
import { mountMobileSettingSwitch } from "./mobile-setting-switch";
import { applyLibraryDialogChrome } from "./library-dialog-chrome";
import { mountLibraryOverlayViewport } from "./library-overlay-viewport";
import { DEFAULT_QUOTE_BACKLINK, layoutDefaultV3Quote } from "./v3-default-quote";
import { V3_TRANSLATION_TARGETS, isV3TranslationTarget, type V3PluginPreferences, type V3PluginPreferencePatch, type V3QuotePreferences } from "./v3-plugin-preferences";

export interface MountV3PluginSettingsUiOptions {
  root: HTMLElement;
  app: App;
  mobile: boolean;
  version: string;
  getDisplayName?(): string;
  isCurrent(): boolean;
  blocked: boolean;
  blockedMessage?: string;
  getPreferences(): Readonly<V3PluginPreferences>;
  savePreferences(patch: V3PluginPreferencePatch): Promise<void>;
  previewQuote(preferences: Readonly<V3QuotePreferences>, stored: boolean): string;
  openGuide?(): void;
  mountLibrary(root: HTMLElement): (() => void) | void;
}

const QUOTE_VARIABLES = ["{text}", "{book}", "{link}", "{comment}"] as const;

type ModalCloseReason = "cancel" | "saved" | "owner" | "success";

/** Keep user-initiated dismissal from hiding an action that has already been submitted. */
class GuardedSettingsModal extends Modal {
  private closeLocked = false;

  override close(): void {
    if (this.closeLocked) return;
    super.close();
  }

  lockClose(locked: boolean): void { this.closeLocked = locked; }

  closeForOwner(): void {
    this.closeLocked = false;
    super.close();
  }
}

function setText(element: HTMLElement, key: string, ...args: unknown[]): void {
  element.textContent = uiText(key, ...args);
}

function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = "", parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const element = createEl(doc, tag);
  if (className) element.className = className;
  parent?.append(element);
  return element;
}

function settingRow(doc: Document, parent: HTMLElement, titleKey: string, descriptionKey?: string, titleTag: "div" | "span" = "div"): {
  row: HTMLElement; title: HTMLElement; description?: HTMLElement; control: HTMLElement;
} {
  const row = make(doc, "div", "setting-item obe-v3-plugin-settings-row", parent);
  const info = make(doc, "div", "setting-item-info", row);
  const title = make(doc, titleTag, "setting-item-name", info);
  setText(title, titleKey);
  let description: HTMLElement | undefined;
  if (descriptionKey) {
    description = make(doc, "div", "setting-item-description", info);
    setText(description, descriptionKey);
  }
  const control = make(doc, "div", "setting-item-control", row);
  return { row, title, description, control };
}

function heading(doc: Document, parent: HTMLElement, key: string): HTMLElement {
  const result = make(doc, "h2", "obe-v3-plugin-settings-heading", parent);
  setText(result, key);
  return result;
}

function validFocusTarget(target: HTMLElement | null): target is HTMLElement {
  return !!target?.isConnected && !target.matches(":disabled, [aria-disabled='true']")
    && !target.closest("[hidden], [inert], [aria-hidden='true']");
}

function focus(target: HTMLElement | null): void {
  if (!validFocusTarget(target)) return;
  try { target.focus({ preventScroll: true }); } catch { /* A retired host node cannot own focus. */ }
}

/** Native plugin-settings content; persistence and effective-value publication stay with the host. */
export function mountV3PluginSettingsUi(options: MountV3PluginSettingsUiOptions): () => void {
  const { root } = options, doc = root.ownerDocument;
  let disposed = false;
  let preferences: V3PluginPreferences = { ...options.getPreferences() };
  let draft: V3PluginPreferences = { ...preferences };
  let mainBusy = false;
  const mainFailures = new Map<"language" | "translateEnabled" | "translateTo", V3PluginPreferencePatch>();
  let libraryDispose: (() => void) | void;
  let quoteModal: GuardedSettingsModal | null = null;
  const shell = make(doc, "div", "obe-v3-plugin-settings", root);
  shell.dataset.mobile = String(options.mobile);

  const live = () => !disposed && shell.isConnected && options.isCurrent();
  const text = (key: string, ...args: unknown[]) => uiText(key, ...args);
  const controlGroups: HTMLFieldSetElement[] = [];

  const generalGroup = make(doc, "fieldset", "obe-v3-plugin-settings-controls", shell);
  controlGroups.push(generalGroup);
  const general = make(doc, "section", "obe-v3-plugin-settings-section", generalGroup);
  heading(doc, general, "General");
  const languageRow = settingRow(doc, general, "Interface language");
  const language = make(doc, "select", "dropdown", languageRow.control);
  language.setAttribute("aria-label", text("Interface language"));
  const autoOption = make(doc, "option", "", language);
  autoOption.value = "auto";
  setText(autoOption, "Follow Obsidian");
  const supportedLocales = ["zh-CN", "en", "ru"] as const;
  for (const value of supportedLocales) {
    const catalogEntry = UI_LOCALES.find(entry => entry.id === value);
    if (!catalogEntry) continue;
    const option = make(doc, "option", "", language);
    option.value = value;
    option.textContent = catalogEntry.label;
  }

  const readingGroup = make(doc, "section", "obe-v3-plugin-settings-section obe-v3-plugin-settings-reading", generalGroup);
  heading(doc, readingGroup, "Reading and excerpts");
  const layoutRow = settingRow(doc, readingGroup, "Reading layout", "Open Theme and settings in the reader to adjust EPUB layout.");
  layoutRow.control.hidden = true;
  const quoteRow = settingRow(doc, readingGroup, "Copied quote", "Edit the template used when copying an excerpt.");
  const quoteButton = make(doc, "button", "obe-v3-plugin-settings-button", quoteRow.control);
  quoteButton.type = "button";
  setText(quoteButton, "Custom quote format");

  // This slot remains outside disabled fieldsets so workspace recovery and backup controls stay usable.
  const libraryGroup = make(doc, "section", "obe-v3-plugin-settings-section obe-v3-plugin-settings-library", shell);
  heading(doc, libraryGroup, "Reading library");
  const librarySlot = make(doc, "div", "obe-v3-plugin-settings-library-slot", libraryGroup);
  libraryDispose = options.mountLibrary(librarySlot);

  const translationGroup = make(doc, "fieldset", "obe-v3-plugin-settings-controls", shell);
  controlGroups.push(translationGroup);
  const translationSection = make(doc, "section", "obe-v3-plugin-settings-section obe-v3-plugin-settings-translation", translationGroup);
  heading(doc, translationSection, "Selection tools");
  const translationRow = settingRow(doc, translationSection, "Translation", "Google Translate is used by default. Content is sent to Google only when you actively choose Translate.", "span");
  const translateToggleLabel = make(doc, "label", "obe-v3-plugin-translation-toggle");
  const translateToggle = make(doc, "input", "", translateToggleLabel);
  translateToggle.type = "checkbox";
  translationRow.row.classList.add("obe-v3-translation-card", "obe-v3-mobile-translation-card");
  translateToggle.setAttribute("role", "switch");
  translateToggle.setAttribute("aria-label", text("Enable translation"));
  mountMobileSettingSwitch(translateToggleLabel, translationRow.title, translateToggle);
  translationRow.row.replaceChildren(translateToggleLabel, translationRow.description!);
  const targetRowElement = make(doc, "label", "obe-v3-translation-target obe-v3-mobile-translation-target", translationRow.row);
  const targetRow = { row: targetRowElement, title: make(doc, "span", "", targetRowElement), control: targetRowElement };
  setText(targetRow.title, "Translation target");
  const target = make(doc, "select", "dropdown", targetRow.control);
  target.setAttribute("aria-label", text("Translation target"));
  for (const [value, label] of Object.entries(V3_TRANSLATION_TARGETS)) {
    const option = make(doc, "option", "", target);
    option.value = value;
    option.textContent = label;
  }

  const status = make(doc, "p", "obe-v3-plugin-settings-status", shell);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const retry = make(doc, "button", "obe-v3-plugin-settings-button obe-v3-plugin-settings-retry");
  retry.type = "button";
  setText(retry, "Retry");

  const footer = make(doc, "footer", "obe-v3-plugin-settings-footer", shell);
  const version = make(doc, "span", "obe-v3-plugin-settings-version", footer);
  const refreshVersion = () => {
    version.textContent = [options.getDisplayName?.(), text("Version {0}", options.version)].filter(Boolean).join(" · ");
  };
  refreshVersion();
  const format = make(doc, "span", "obe-v3-plugin-settings-format", footer);
  format.textContent = "EPUB";
  const guide = options.openGuide ? make(doc, "button", "obe-reader-guide-entry", footer) : null;
  if (guide) {
    guide.type = "button";
    setText(guide, "Open the guide");
    guide.addEventListener("click", () => { if (live()) options.openGuide?.(); });
  }

  function paint(): void {
    if (disposed) return;
    for (const group of controlGroups) group.disabled = options.blocked || mainBusy;
    language.value = draft.languagePicked ? draft.language : "auto";
    translateToggle.checked = draft.translateEnabled;
    target.value = draft.translateTo;
    targetRow.row.hidden = !preferences.translateEnabled;
    target.disabled = options.blocked || mainBusy || !draft.translateEnabled;
    quoteButton.disabled = options.blocked || mainBusy || mainFailures.size > 0;
    // Host button styles can override [hidden]. Only mount the action beside a retryable error.
    if (!options.blocked && !mainBusy && mainFailures.size > 0) {
      if (!retry.isConnected) status.after(retry);
    } else retry.remove();
    shell.setAttribute("aria-busy", String(mainBusy));
    status.textContent = options.blocked
      ? text(options.blockedMessage ?? "Plugin preferences are unavailable because settings could not be read.")
      : mainBusy ? text("Saving settings")
        : mainFailures.size ? text("Could not save settings. Your changes remain as a draft; retry to save them.") : "";
  }

  async function saveMain(group: "language" | "translateEnabled" | "translateTo", patch: V3PluginPreferencePatch): Promise<boolean> {
    if (!live() || options.blocked || mainBusy) return false;
    // Each control has an independent retry patch: an automatic-language save must never
    // accidentally replay a failed language value or an unrelated translation preference.
    mainFailures.delete(group);
    mainBusy = true;
    paint();
    try {
      await options.savePreferences({ ...patch });
      if (!live()) return true;
      preferences = { ...options.getPreferences() };
      draft = { ...preferences };
      for (const failedPatch of mainFailures.values()) Object.assign(draft, failedPatch);
      return true;
    } catch {
      if (live()) mainFailures.set(group, { ...patch });
      return false;
    } finally {
      mainBusy = false;
      paint();
    }
  }

  async function retryMainFailures(): Promise<void> {
    if (!live() || options.blocked || mainBusy) return;
    for (const [group, patch] of Array.from(mainFailures)) {
      if (!live()) return;
      await saveMain(group, patch);
    }
  }

  language.addEventListener("change", () => {
    if (!live() || options.blocked || mainBusy) { paint(); return; }
    const value = language.value;
    if (value === "auto") {
      if (!draft.languagePicked) return;
      draft = { ...draft, languagePicked: false };
      paint();
      void saveMain("language", { languagePicked: false });
      return;
    }
    if (!(value === "en" || value === "ru" || value === "zh-CN")) { paint(); return; }
    if (draft.languagePicked && draft.language === value) return;
    draft = { ...draft, language: value, languagePicked: true };
    paint();
    void saveMain("language", { language: value, languagePicked: true });
  });
  translateToggle.addEventListener("change", () => {
    if (!live() || options.blocked || mainBusy) { paint(); return; }
    const value = translateToggle.checked;
    if (draft.translateEnabled === value) return;
    draft = { ...draft, translateEnabled: value };
    paint();
    void saveMain("translateEnabled", { translateEnabled: value });
  });
  target.addEventListener("change", () => {
    if (!live() || options.blocked || mainBusy) { paint(); return; }
    const value = target.value;
    if (!isV3TranslationTarget(value)) { paint(); return; }
    if (draft.translateTo === value) return;
    draft = { ...draft, translateTo: value };
    paint();
    void saveMain("translateTo", { translateTo: value });
  });
  retry.addEventListener("click", () => { void retryMainFailures(); });

  function openQuoteEditor(): void {
    if (!live() || options.blocked || mainBusy || mainFailures.size > 0 || quoteModal) return;
    const trigger = quoteButton;
    const modal = new GuardedSettingsModal(options.app);
    quoteModal = modal;
    let closeReason: ModalCloseReason = "cancel";
    let busy = false;
    let failed = false;
    let previewStored = true;
    let disposeViewport: (() => void) | null = null;
    const initial = {
      quoteTemplate: draft.quoteTemplate,
      quoteBacklinks: draft.quoteBacklinks,
      quoteBacklinkLabel: draft.quoteBacklinkLabel,
    };
    modal.shouldRestoreSelection = false;
    const doc = modal.contentEl.ownerDocument;
    const editor = make(doc, "section", "obe-g2-dialog obe-v3-quote-editor");
    const body = make(doc, "div", "obe-g2-dialog-body obe-v3-quote-editor-body", editor);
    const fields = make(doc, "fieldset", "obe-v3-quote-editor-fields", body);
    const previewGroup = make(doc, "section", "obe-v3-quote-editor-preview-group", fields);

    const templateLabel = make(doc, "label", "obe-g2-dialog-label", fields);
    const templateTitle = make(doc, "span", "", templateLabel);
    setText(templateTitle, "Quote template");
    const templateHint = make(doc, "span", "obe-v3-quote-editor-hint", templateLabel);
    setText(templateHint, "Leave blank to use the default format shown in gray.");
    const template = make(doc, "textarea", "", templateLabel);
    template.value = initial.quoteTemplate;
    const tools = make(doc, "div", "obe-v3-quote-editor-tools", fields);
    const variables = make(doc, "div", "obe-g2-dialog-actions obe-v3-quote-editor-variables", tools);
    const variableButtons = new Map<string, HTMLButtonElement>();
    for (const variable of QUOTE_VARIABLES) {
      const button = make(doc, "button", "", variables);
      button.type = "button";
      button.textContent = variable;
      button.setAttribute("aria-label", text("Insert {0}", variable));
      button.addEventListener("click", () => {
        if (busy || !live()) return;
        const start = template.selectionStart ?? template.value.length;
        const end = template.selectionEnd ?? start;
        template.setRangeText(variable, start, end, "end");
        paintEditor();
        focus(template);
      });
      variableButtons.set(variable, button);
    }
    const defaultTemplate = make(doc, "button", "", tools);
    defaultTemplate.type = "button";
    setText(defaultTemplate, "Use default template");

    const links = make(doc, "div", "obe-v3-quote-editor-link-options", fields);
    const backlinksLabel = make(doc, "label", "obe-v3-quote-editor-checkbox", links);
    const backlinks = make(doc, "input", "", backlinksLabel);
    backlinks.type = "checkbox";
    backlinks.checked = initial.quoteBacklinks;
    const backlinksText = make(doc, "span", "", backlinksLabel);
    setText(backlinksText, "Attach a link to the original text");
    const linkLabel = make(doc, "label", "obe-g2-dialog-label", links);
    const linkLabelText = make(doc, "span", "", linkLabel);
    setText(linkLabelText, "Link text");
    const linkHint = make(doc, "span", "obe-v3-quote-editor-hint", linkLabel);
    setText(linkHint, "Leave blank to use the default link text.");
    const linkText = make(doc, "input", "", linkLabel);
    linkText.type = "text";
    linkText.placeholder = DEFAULT_QUOTE_BACKLINK;
    linkText.value = initial.quoteBacklinkLabel;

    const previewLabel = make(doc, "label", "obe-g2-dialog-label", previewGroup);
    const previewLabelText = make(doc, "span", "", previewLabel);
    setText(previewLabelText, "Preview");
    const picker = make(doc, "span", "obe-v3-quote-source-picker", previewLabel);
    const previewSource = make(doc, "select", "", picker);
    const savedOption = make(doc, "option", "", previewSource);
    savedOption.value = "saved";
    setText(savedOption, "Saved highlight");
    const temporaryOption = make(doc, "option", "", previewSource);
    temporaryOption.value = "temporary";
    setText(temporaryOption, "Temporary selection");
    const preview = make(doc, "pre", "obe-v3-quote-editor-preview", previewGroup);
    preview.setAttribute("aria-live", "polite");

    // Keep the actions outside the scroller on both hosts so editing never scrolls them away.
    const actionPanel = make(doc, "div", "obe-v3-quote-editor-toolbar");
    editor.prepend(actionPanel);
    const actions = make(doc, "div", "obe-g2-dialog-actions", actionPanel);
    const cancel = make(doc, "button", "", actions);
    cancel.type = "button";
    setText(cancel, "Cancel");
    const save = make(doc, "button", "obe-g2-dialog-primary", actions);
    save.type = "button";
    const status = make(doc, "p", "obe-g2-dialog-status obe-v3-quote-editor-status", actionPanel);
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");

    const quoteValues = (): V3QuotePreferences => ({
      quoteTemplate: template.value,
      quoteBacklinks: backlinks.checked,
      quoteBacklinkLabel: linkText.value,
    });
    // Compare to the values the controls actually expose (e.g. textarea normalizes CRLF).
    const openedValues = quoteValues();
    const isDirty = (value: Readonly<V3QuotePreferences>) =>
      value.quoteTemplate !== openedValues.quoteTemplate || value.quoteBacklinks !== openedValues.quoteBacklinks
      || value.quoteBacklinkLabel !== openedValues.quoteBacklinkLabel;
    const refreshPreview = () => {
      if (!editor.isConnected) return;
      const hint = layoutDefaultV3Quote("{text}", previewStored ? "{comment}" : "", text("Note:"),
        text("“{0}”", "{book}"), backlinks.checked ? "{link}" : "");
      if (template.placeholder !== hint) {
        template.placeholder = hint;
        template.rows = Math.max(options.mobile ? 3 : 5, hint.split("\n").length);
      }
      let next: string;
      try { next = options.previewQuote(quoteValues(), previewStored); }
      catch { next = text("Could not preview quote"); }
      if (preview.textContent !== next) preview.textContent = next;
    };
    const paintEditor = () => {
      if (!editor.isConnected) return;
      fields.disabled = busy;
      linkText.disabled = busy || !backlinks.checked;
      linkLabel.hidden = !backlinks.checked; // The field keeps its draft when the option is off.
      cancel.disabled = busy;
      save.disabled = busy; // A host keyboard can commit a new value without notifying the editor.
      setText(save, failed ? "Retry" : "Save");
      const closeControl = modal.modalEl.querySelector<HTMLButtonElement>(".obe-g2-sheet-close, .modal-close-button, .modal-header-button");
      if (closeControl) closeControl.disabled = busy;
      modal.lockClose(busy);
      editor.setAttribute("aria-busy", String(busy));
      status.textContent = busy ? text("Saving settings")
        : failed ? text("Could not save settings. Your changes remain as a draft; retry to save them.") : "";
      refreshPreview();
    };
    const quoteRefreshText = () => {
      setModalTitle(modal, text("Edit quote"));
      setText(templateTitle, "Quote template");
      setText(templateHint, "Leave blank to use the default format shown in gray.");
      setText(defaultTemplate, "Use default template");
      setText(backlinksText, "Attach a link to the original text");
      setText(linkLabelText, "Link text");
      setText(linkHint, "Leave blank to use the default link text.");
      setText(previewLabelText, "Preview");
      setText(savedOption, "Saved highlight");
      setText(temporaryOption, "Temporary selection");
      setText(cancel, "Cancel");
      for (const [variable, button] of variableButtons) button.setAttribute("aria-label", text("Insert {0}", variable));
      paintEditor();
    };
    const unsubscribeLocale = onUiLocaleChange(quoteRefreshText);
    const revealFocusedQuoteField = (visible: { top: number; bottom: number }) => {
      const active = editor.ownerDocument.activeElement;
      if ((active !== template && active !== linkText) || !live()) return;
      const bodyRect = body.getBoundingClientRect(), fieldRect = active.getBoundingClientRect();
      const visibleTop = Math.max(bodyRect.top, visible.top), visibleBottom = Math.min(bodyRect.bottom, visible.bottom);
      if (visibleBottom <= visibleTop) return;
      // If the textarea is taller than the available space, reveal the start rather than its end.
      if (fieldRect.top < visibleTop + 8 || fieldRect.height + 16 > visibleBottom - visibleTop) {
        body.scrollTop += fieldRect.top - visibleTop - 8;
      } else if (fieldRect.bottom > visibleBottom - 8) body.scrollTop += fieldRect.bottom - visibleBottom + 8;
    };
    for (const field of [template, linkText]) {
      field.addEventListener("input", paintEditor);
      // Some input methods commit their final value after the last input event.
      field.addEventListener("compositionend", paintEditor);
      field.addEventListener("change", paintEditor);
    }
    backlinks.addEventListener("change", paintEditor);
    previewSource.addEventListener("change", () => {
      previewStored = previewSource.value === "saved";
      refreshPreview();
    });
    const touchView = doc.defaultView;
    let activeQuoteTouch: {
      identifier: number; x: number; y: number; startedAt: number;
      focusedField: HTMLTextAreaElement | HTMLInputElement | null;
      hadSelection: boolean; startOnControl: boolean; moved: boolean;
    } | null = null;
    let invalidQuoteTouch = false;
    let recentQuoteTouch: { until: number; valid: boolean; label: HTMLLabelElement | null } | null = null;
    const quoteInputIsActive = (active: Element | null): active is HTMLTextAreaElement | HTMLInputElement =>
      active === template || active === linkText;
    const hasQuoteTextSelection = () => doc.getSelection()?.isCollapsed === false;
    const targetElement = (target: EventTarget | null): Element | null => {
      const node = target as Node | null;
      return node?.nodeType === 1 ? node as Element : node?.parentElement ?? null;
    };
    const quoteTextLabel = (target: EventTarget | null): HTMLLabelElement | null => {
      const label = targetElement(target)?.closest("label");
      return label && (label.contains(template) || label.contains(linkText)) ? label : null;
    };
    const isQuoteControlTarget = (target: EventTarget | null): boolean => {
      const element = targetElement(target);
      if (!element) return true;
      if (element.closest('button, input, textarea, select, option, a[href], summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="switch"], [role="combobox"]')) return true;
      // Keep native switches and the preview selector's label activation untouched.
      const label = element.closest("label");
      return !!label?.querySelector('input[type="checkbox"], input[type="radio"], select, button, [role="switch"], [role="combobox"]');
    };
    const rememberQuoteTouch = (valid: boolean, label: HTMLLabelElement | null = null) => {
      if (touchView) recentQuoteTouch = { until: touchView.performance.now() + 800, valid, label };
    };
    const dismissFocusedQuoteField = (event: MouseEvent) => {
      const target = targetElement(event.target);
      if (!target || !modal.modalEl.contains(target) || !live() || busy || hasQuoteTextSelection()
        || isQuoteControlTarget(target)) return;
      const active = doc.activeElement;
      if (!quoteInputIsActive(active)) return;
      // A passive label would focus its text field again after click dispatch.
      if (quoteTextLabel(target)) event.preventDefault();
      active.blur();
    };
    const touchStart = (event: TouchEvent) => {
      recentQuoteTouch = null;
      if (invalidQuoteTouch || event.touches.length !== 1) {
        activeQuoteTouch = null;
        invalidQuoteTouch = true;
        return;
      }
      const touch = event.changedTouches[0] ?? event.touches[0];
      if (!touch || !touchView) return;
      const active = doc.activeElement;
      activeQuoteTouch = {
        identifier: touch.identifier, x: touch.clientX, y: touch.clientY,
        startedAt: touchView.performance.now(), focusedField: quoteInputIsActive(active) ? active : null,
        hadSelection: hasQuoteTextSelection(), startOnControl: isQuoteControlTarget(event.target), moved: false,
      };
    };
    const touchMove = (event: TouchEvent) => {
      const activeTouch = activeQuoteTouch;
      if (!activeTouch) return;
      if (event.touches.length !== 1 || event.touches[0]?.identifier !== activeTouch.identifier) {
        activeQuoteTouch = null;
        invalidQuoteTouch = true;
        return;
      }
      const touch = event.touches[0];
      if (Math.hypot(touch.clientX - activeTouch.x, touch.clientY - activeTouch.y) > 10) activeTouch.moved = true;
    };
    const touchEnd = (event: TouchEvent) => {
      const activeTouch = activeQuoteTouch;
      if (!activeTouch) {
        if (event.touches.length === 0) {
          invalidQuoteTouch = false;
          rememberQuoteTouch(false);
        }
        return;
      }
      const touch = Array.from(event.changedTouches).find(item => item.identifier === activeTouch.identifier);
      if (!touch || event.touches.length !== 0) {
        activeQuoteTouch = null;
        invalidQuoteTouch = true;
        if (event.touches.length === 0) { invalidQuoteTouch = false; rememberQuoteTouch(false); }
        return;
      }
      activeQuoteTouch = null;
      invalidQuoteTouch = false;
      const releaseTarget = doc.elementFromPoint?.(touch.clientX, touch.clientY) ?? targetElement(event.target);
      const valid = !!touchView && activeTouch.focusedField !== null && !activeTouch.hadSelection
        && !activeTouch.startOnControl && !activeTouch.moved
        && touchView.performance.now() - activeTouch.startedAt <= 600
        && Math.hypot(touch.clientX - activeTouch.x, touch.clientY - activeTouch.y) <= 10
        && !hasQuoteTextSelection() && !!releaseTarget && modal.modalEl.contains(releaseTarget)
        && !isQuoteControlTarget(releaseTarget) && live() && !busy;
      if (!valid) { rememberQuoteTouch(false); return; }
      const label = quoteTextLabel(releaseTarget);
      // Blur only the field that owned focus at touchstart; do not steal a later focus change.
      activeTouch.focusedField?.blur();
      rememberQuoteTouch(true, label);
    };
    const touchCancel = (event: TouchEvent) => {
      activeQuoteTouch = null;
      invalidQuoteTouch = event.touches.length > 0;
      rememberQuoteTouch(false);
    };
    const touchClick = (event: MouseEvent) => {
      if (touchView && recentQuoteTouch && touchView.performance.now() <= recentQuoteTouch.until) {
        const recent = recentQuoteTouch;
        recentQuoteTouch = null;
        if (recent.valid && recent.label && quoteTextLabel(event.target) === recent.label) event.preventDefault();
        return;
      }
      recentQuoteTouch = null;
      dismissFocusedQuoteField(event);
    };
    const disposeQuoteTouchFocus = () => {
      modal.modalEl.removeEventListener("touchstart", touchStart, true);
      modal.modalEl.removeEventListener("touchmove", touchMove, true);
      modal.modalEl.removeEventListener("touchend", touchEnd, true);
      modal.modalEl.removeEventListener("touchcancel", touchCancel, true);
      modal.modalEl.removeEventListener("click", touchClick, true);
      activeQuoteTouch = null;
      invalidQuoteTouch = false;
      recentQuoteTouch = null;
    };
    if (options.mobile && touchView) {
      modal.modalEl.addEventListener("touchstart", touchStart, { capture: true, passive: true });
      modal.modalEl.addEventListener("touchmove", touchMove, { capture: true, passive: true });
      modal.modalEl.addEventListener("touchend", touchEnd, { capture: true, passive: true });
      modal.modalEl.addEventListener("touchcancel", touchCancel, { capture: true, passive: true });
      modal.modalEl.addEventListener("click", touchClick, true);
    }
    defaultTemplate.addEventListener("click", () => {
      if (busy || !live()) return;
      template.value = "";
      paintEditor();
      focus(template);
    });
    const saveQuote = async () => {
      if (!live() || busy || options.blocked) return;
      const patch = quoteValues();
      if (!isDirty(patch)) {
        closeReason = "cancel";
        modal.close();
        return;
      }
      busy = true;
      failed = false;
      paintEditor();
      try {
        await options.savePreferences(patch);
        if (!live()) return;
        preferences = { ...options.getPreferences() };
        draft = { ...preferences };
        closeReason = "saved";
        busy = false;
        modal.lockClose(false);
        paint();
        modal.close();
      } catch {
        if (live()) failed = true;
      } finally {
        busy = false;
        paintEditor();
      }
    };
    save.addEventListener("click", () => { void saveQuote(); });
    cancel.addEventListener("click", () => {
      if (busy || !live()) return;
      closeReason = "cancel";
      modal.close();
    });
    modal.onOpen = () => {
      // Mount into the SDK's open content rather than relying on its pre-open chrome.
      applyLibraryDialogChrome(modal, "v3-quote-settings", options.mobile);
      modal.modalEl.classList.toggle("obe-v3-quote-desktop", !options.mobile);
      modal.contentEl.append(editor);
      // Reuse the SDK's title (and its accessible name). Escape/backdrop still belong to the Modal.
      const title = modal.titleEl ?? modal.modalEl.querySelector<HTMLElement>(".modal-title");
      if (title) {
        actions.insertBefore(title, save);
        modal.modalEl.classList.add("obe-v3-quote-unified-header");
      }
      if (options.mobile) {
        disposeViewport = mountLibraryOverlayViewport(modal.containerEl, modal.modalEl,
          { inputArea: body, afterLayout: revealFocusedQuoteField });
      }
      quoteRefreshText();
      focus(cancel);
    };
    modal.onClose = () => {
      unsubscribeLocale();
      disposeQuoteTouchFocus();
      disposeViewport?.(); disposeViewport = null;
      if (quoteModal === modal) quoteModal = null;
      editor.remove();
      if (closeReason === "saved" || closeReason === "cancel") {
        if (live()) focus(trigger);
      }
    };
    modal.open();
  }

  quoteButton.addEventListener("click", openQuoteEditor);

  const refreshRootText = () => {
    setText(headingNodes.general, "General");
    setText(headingNodes.reading, "Reading and excerpts");
    setText(headingNodes.library, "Reading library");
    setText(headingNodes.selection, "Selection tools");
    setText(languageTitle, "Interface language");
    language.setAttribute("aria-label", text("Interface language"));
    setText(autoOption, "Follow Obsidian");
    setText(layoutTitle, "Reading layout");
    setText(layoutDescription, "Open Theme and settings in the reader to adjust EPUB layout.");
    setText(quoteTitle, "Copied quote");
    setText(quoteDescription, "Edit the template used when copying an excerpt.");
    setText(quoteButton, "Custom quote format");
    setText(translationTitle, "Translation");
    setText(translationDescription, "Google Translate is used by default. Content is sent to Google only when you actively choose Translate.");
    translateToggle.setAttribute("aria-label", text("Enable translation"));
    setText(targetTitle, "Translation target");
    target.setAttribute("aria-label", text("Translation target"));
    setText(retry, "Retry");
    refreshVersion();
    if (guide) setText(guide, "Open the guide");
    paint();
  };
  const headingNodes = { general: general.querySelector<HTMLElement>(".obe-v3-plugin-settings-heading")!,
    reading: readingGroup.querySelector<HTMLElement>(".obe-v3-plugin-settings-heading")!,
    library: libraryGroup.querySelector<HTMLElement>(".obe-v3-plugin-settings-heading")!,
    selection: translationSection.querySelector<HTMLElement>(".obe-v3-plugin-settings-heading")! };
  const languageTitle = languageRow.title;
  const layoutTitle = layoutRow.title;
  const layoutDescription = layoutRow.description!;
  const quoteTitle = quoteRow.title;
  const quoteDescription = quoteRow.description!;
  const translationTitle = translationRow.title;
  const translationDescription = translationRow.description!;
  const targetTitle = targetRow.title;
  const unsubscribeLocale = onUiLocaleChange(refreshRootText);

  paint();
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeLocale();
    quoteModal?.closeForOwner();
    quoteModal = null;
    if (typeof libraryDispose === "function") libraryDispose();
    shell.remove();
  };
}

export interface OpenV3StatsClearDialogOptions {
  app: App;
  mobile: boolean;
  trigger: HTMLElement;
  clear: () => Promise<boolean>;
  returnFocus: () => HTMLElement | null;
  message: () => string;
}

/** Confirmation surface for clearing local history and propagating this endpoint's contribution removal. */
export function openV3StatsClearDialog(options: OpenV3StatsClearDialogOptions): () => void {
  const modal = new GuardedSettingsModal(options.app);
  let closeReason: ModalCloseReason = "cancel";
  let busy = false;
  let closed = false;
  setModalTitle(modal, uiText("Clear local reading statistics"));
  (modal as Modal & { shouldRestoreSelection?: boolean }).shouldRestoreSelection = false;
  const dialog = make(modal.contentEl.ownerDocument, "section", "obe-g2-dialog obe-v3-stats-clear-dialog", modal.contentEl);
  const body = make(modal.contentEl.ownerDocument, "div", "obe-g2-dialog-body", dialog);
  const warning = make(modal.contentEl.ownerDocument, "p", "obe-g2-dialog-intro", body);
  setText(warning, options.message());
  const status = make(modal.contentEl.ownerDocument, "p", "obe-g2-dialog-status", dialog);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const footer = make(modal.contentEl.ownerDocument, "div", "obe-g2-dialog-footer", dialog);
  const actions = make(modal.contentEl.ownerDocument, "div", "obe-g2-dialog-actions", footer);
  const cancel = make(modal.contentEl.ownerDocument, "button", "", actions);
  cancel.type = "button";
  setText(cancel, "Cancel");
  const confirm = make(modal.contentEl.ownerDocument, "button", "obe-g2-dialog-danger", actions);
  confirm.type = "button";
  setText(confirm, "Clear local reading statistics");

  const paint = () => {
    if (closed) return;
    cancel.disabled = confirm.disabled = busy;
    const closeControl = modal.modalEl.querySelector<HTMLButtonElement>(".obe-g2-sheet-close, .modal-close-button, .modal-header-button");
    if (closeControl) closeControl.disabled = busy;
    modal.lockClose(busy);
    dialog.setAttribute("aria-busy", String(busy));
    status.textContent = busy ? uiText("Clearing local reading statistics")
      : status.dataset.failed === "true" ? uiText("Could not clear local reading statistics. The history was not confirmed cleared. Retry.") : "";
  };
  const refreshText = () => {
    setModalTitle(modal, uiText("Clear local reading statistics"));
    setText(warning, options.message());
    setText(cancel, "Cancel");
    setText(confirm, "Clear local reading statistics");
    paint();
  };
  const unsubscribeLocale = onUiLocaleChange(refreshText);
  const run = async () => {
    if (closed || busy) return;
    busy = true;
    status.dataset.failed = "false";
    paint();
    try {
      const cleared = await options.clear();
      if (closed) return;
      if (!cleared) {
        status.dataset.failed = "true";
        return;
      }
      closeReason = "success";
      busy = false;
      paint();
      modal.close();
    } catch {
      if (!closed) status.dataset.failed = "true";
    } finally {
      if (!closed) {
        busy = false;
        paint();
      }
    }
  };
  confirm.addEventListener("click", () => { void run(); });
  cancel.addEventListener("click", () => {
    if (busy || closed) return;
    closeReason = "cancel";
    modal.close();
  });
  modal.onOpen = () => {
    applyLibraryDialogChrome(modal, "v3-stats-clear", options.mobile);
    refreshText();
    cancel.focus({ preventScroll: true });
  };
  modal.onClose = () => {
    closed = true;
    unsubscribeLocale();
    if (closeReason === "success") {
      let target: HTMLElement | null = null;
      try { target = options.returnFocus(); } catch { target = null; }
      focus(target || options.trigger);
    } else if (closeReason === "cancel") focus(options.trigger);
  };
  modal.open();
  return () => {
    if (closed) return;
    closeReason = "owner";
    modal.closeForOwner();
  };
}
