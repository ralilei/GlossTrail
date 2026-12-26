import { Modal, type App } from "obsidian";
import { onUiLocaleChange, uiText } from "../i18n";
import type {
  ClipboardPort,
  ConfirmDialogOptions,
  GoToPageDialogOptions,
  TranslateDialogPort,
  TranslationClient,
} from "../cleanroom-contracts/reader-actions";
import type { ReaderThemePalette } from "../cleanroom-contracts/reader-layout";
import { normalizedTranslationText } from "./primitives";
import type { ReaderActionsDependencies, ReaderActionsText } from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHtmlElement(value: unknown): value is HTMLElement {
  return isRecord(value)
    && value.nodeType === 1
    && typeof value.tagName === "string"
    && typeof value.focus === "function"
    && "style" in value
    && "classList" in value;
}

function isTextControl(value: unknown): value is HTMLInputElement | HTMLTextAreaElement {
  return isHtmlElement(value) && (value.tagName === "INPUT" || value.tagName === "TEXTAREA");
}

function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

type LocaleControllerLike = {
  uiText?: (key: string, ...args: unknown[]) => string;
  onUiLocaleChange?: (listener: () => void) => (() => void) | void;
};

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

function subscribeLocale(
  plugin: unknown,
  dependencies: ReaderActionsDependencies,
  listener: () => void,
): () => void {
  try {
    if (dependencies.onLocaleChange) {
      const unsubscribe = dependencies.onLocaleChange(listener);
      return typeof unsubscribe === "function" ? unsubscribe : () => {};
    }
    const controller = localeController(plugin);
    if (typeof controller?.onUiLocaleChange === "function") {
      const unsubscribe = controller.onUiLocaleChange.call(controller, listener);
      return typeof unsubscribe === "function" ? unsubscribe : () => {};
    }
    return onUiLocaleChange(() => listener());
  } catch {
    return () => {};
  }
}

function setModalTitle(modal: Modal, text: string): void {
  const title = (modal as unknown as { titleEl?: HTMLElement }).titleEl;
  if (title) title.textContent = text;
}

function setDialogTheme(element: HTMLElement, theme: ReaderThemePalette | undefined): void {
  const props: Record<string, string> = {
    "--obe-dialog-background": "var(--background-secondary)",
    "--obe-dialog-border": "var(--background-modifier-border)",
    "--obe-dialog-text": "var(--text-normal)",
  };
  if (theme) {
    props["--obe-reader-background"] = theme.bg;
    props["--obe-reader-text"] = theme.text;
    props["--obe-reader-border"] = theme.border;
    props["--obe-bg"] = theme.bg;
    props["--obe-text"] = theme.text;
    props["--obe-ui"] = theme.ui;
    props["--obe-border"] = theme.border;
    props["--obe-accent"] = theme.accent;
    props["--obe-muted"] = theme.muted;
    props["--modal-background"] = theme.bg;
    props["background-color"] = theme.bg;
  }
  if (typeof element.setCssProps === "function") element.setCssProps(props);
  else {
    for (const [key, value] of Object.entries(props)) element.style.setProperty(key, value);
  }
}

export class TranslateDialog implements TranslateDialogPort {
  readonly element: HTMLElement;
  private readonly modal: Modal;
  private readonly plugin: unknown;
  private readonly dependencies: ReaderActionsDependencies;
  private readonly translator: TranslationClient;
  private readonly clipboard: ClipboardPort;
  private readonly title: HTMLElement;
  private readonly originalHeading: HTMLElement;
  private readonly originalText: HTMLElement;
  private readonly translatedHeading: HTMLElement;
  private readonly output: HTMLElement;
  private readonly status: HTMLElement;
  private readonly copyButton: HTMLButtonElement;
  private original = "";
  private targetLanguage = "";
  private state: "pending" | "success" | "error" = "pending";
  private outputText = "";
  private error: unknown;
  private revision = 0;
  private unsubscribe?: () => void;
  private opened = false;

  constructor(
    app: unknown,
    plugin: unknown,
    translator: TranslationClient,
    clipboard: ClipboardPort,
    dependencies: ReaderActionsDependencies,
  ) {
    this.modal = new Modal(app as App);
    const modalOnClose = this.modal.onClose.bind(this.modal);
    this.modal.onClose = () => {
      this.opened = false;
      this.revision++;
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      modalOnClose();
    };
    this.plugin = plugin;
    this.translator = translator;
    this.clipboard = clipboard;
    this.dependencies = dependencies;
    this.element = this.modal.modalEl;
    this.element.classList.add("obe-translate-dialog");
    setDialogTheme(this.element, undefined);
    this.title = this.modal.contentEl.ownerDocument.createElement("h2");
    this.title.className = "obe-translate-dialog__title";
    this.originalHeading = this.modal.contentEl.ownerDocument.createElement("h3");
    this.originalHeading.className = "obe-translate-dialog__heading";
    this.originalText = this.modal.contentEl.ownerDocument.createElement("div");
    this.originalText.className = "obe-translate-dialog__original";
    this.originalText.setAttribute("data-obe-region", "original");
    this.translatedHeading = this.modal.contentEl.ownerDocument.createElement("h3");
    this.translatedHeading.className = "obe-translate-dialog__heading";
    this.output = this.modal.contentEl.ownerDocument.createElement("div");
    this.output.className = "obe-translate-dialog__output";
    this.output.setAttribute("data-obe-region", "translation");
    this.status = this.modal.contentEl.ownerDocument.createElement("p");
    this.status.className = "obe-translate-dialog__status";
    this.copyButton = this.modal.contentEl.ownerDocument.createElement("button");
    this.copyButton.className = "obe-translate-dialog__copy";
    this.copyButton.type = "button";
    this.copyButton.addEventListener("click", () => {
      if (this.outputText) void this.clipboard.copyText(this.outputText, { document: this.copyButton.ownerDocument });
    });
    this.modal.contentEl.classList.add("obe-translate-dialog__content");
    this.modal.contentEl.append(
      this.title,
      this.originalHeading,
      this.originalText,
      this.translatedHeading,
      this.output,
      this.status,
      this.copyButton,
    );
    this.refreshLocale();
  }

  open(text: string, targetLanguage: string): void {
    this.original = normalizedTranslationText(text);
    this.targetLanguage = targetLanguage;
    this.outputText = "";
    this.error = undefined;
    this.state = "pending";
    const requestRevision = ++this.revision;
    this.originalText.textContent = this.original;
    this.output.textContent = "";
    this.refreshLocale();
    this.opened = true;
    this.modal.open();
    this.unsubscribe?.();
    this.unsubscribe = subscribeLocale(this.plugin, this.dependencies, () => this.refreshLocale());

    void this.translator.translate(this.original, this.targetLanguage).then((value) => {
      if (!this.opened || requestRevision !== this.revision) return;
      this.outputText = value;
      this.state = "success";
      this.error = undefined;
      this.refreshLocale();
    }, (error: unknown) => {
      if (!this.opened || requestRevision !== this.revision) return;
      this.state = "error";
      this.error = error;
      this.refreshLocale();
    });
  }

  refreshLocale(): void {
    const doc = this.modal.contentEl.ownerDocument;
    const focused = isHtmlElement(doc.activeElement) && this.modal.contentEl.contains(doc.activeElement)
      ? doc.activeElement
      : null;
    const inputState = isTextControl(focused)
      ? { start: focused.selectionStart, end: focused.selectionEnd, direction: focused.selectionDirection }
      : null;
    setModalTitle(this.modal, localized(this.plugin, this.dependencies, "Translate"));
    this.title.textContent = localized(this.plugin, this.dependencies, "Translate");
    this.originalHeading.textContent = localized(this.plugin, this.dependencies, "Original");
    this.translatedHeading.textContent = localized(this.plugin, this.dependencies, "Translation");
    this.copyButton.textContent = localized(this.plugin, this.dependencies, "Copy translation");
    this.copyButton.disabled = !this.outputText;
    this.output.textContent = this.state === "success" && !this.outputText
      ? localized(this.plugin, this.dependencies, "No translation was returned.")
      : this.outputText;
    this.status.dataset.state = this.state;
    if (this.state === "pending") this.status.textContent = localized(this.plugin, this.dependencies, "Translating…");
    else if (this.state === "error") this.status.textContent = this.translationErrorMessage(this.error);
    else this.status.textContent = "";
    if (focused?.isConnected) {
      focused.focus({ preventScroll: true });
      if (inputState && isTextControl(focused)
        && inputState.start !== null && inputState.end !== null) {
        focused.setSelectionRange(inputState.start, inputState.end, inputState.direction ?? undefined);
      }
    }
  }

  close(): void {
    if (!this.opened && !this.unsubscribe) return;
    this.opened = false;
    this.revision++;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.modal.close();
  }

  private translationErrorMessage(error: unknown): string {
    const reason = property(error, "reason");
    const status = property(error, "status");
    if (reason === "limit") return localized(this.plugin, this.dependencies, "The translation service is busy. Please wait and try again.");
    if (reason === "http" && typeof status === "number") {
      return localized(this.plugin, this.dependencies, "Translation request failed (HTTP {0}).", status);
    }
    if (reason === "unexpected-response") return localized(this.plugin, this.dependencies, "The translation service returned an unexpected response.");
    return localized(this.plugin, this.dependencies, "Translation failed. Check your connection and try again.");
  }
}

interface FocusSnapshot {
  readonly element: HTMLElement | null;
  readonly value?: string;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
  readonly selectionDirection?: "forward" | "backward" | "none" | null;
}

function captureFocus(root: HTMLElement): FocusSnapshot {
  const doc = root.ownerDocument;
  const element = isHtmlElement(doc.activeElement) && root.contains(doc.activeElement)
    ? doc.activeElement
    : null;
  if (isTextControl(element)) {
    return {
      element,
      value: element.value,
      selectionStart: element.selectionStart,
      selectionEnd: element.selectionEnd,
      selectionDirection: element.selectionDirection,
    };
  }
  return { element };
}

function restoreFocus(snapshot: FocusSnapshot): void {
  const element = snapshot.element;
  if (!element?.isConnected) return;
  element.focus({ preventScroll: true });
  if (isTextControl(element)
    && snapshot.selectionStart !== undefined && snapshot.selectionStart !== null
    && snapshot.selectionEnd !== undefined && snapshot.selectionEnd !== null) {
    if (snapshot.value !== undefined) element.value = snapshot.value;
    element.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd, snapshot.selectionDirection ?? undefined);
  }
}

function optionText(
  options: ConfirmDialogOptions,
  field: "title" | "body" | "ok" | "cancel",
  plugin: unknown,
  dependencies: ReaderActionsDependencies,
): string {
  const raw = field === "title" ? options.title
    : field === "body" ? options.body
      : field === "ok" ? options.okText
        : options.cancelText;
  const key = field === "title" ? options.titleKey
    : field === "body" ? options.bodyKey
      : field === "ok" ? options.okKey
        : options.cancelKey;
  const args = field === "title" ? options.titleArgs
    : field === "body" ? options.bodyArgs
      : field === "ok" ? options.okArgs
        : options.cancelArgs;
  if (key) return localized(plugin, dependencies, key, ...(args ?? []));
  if (raw !== undefined) return raw;
  const defaults: Record<typeof field, string> = {
    title: "Confirm",
    body: "Are you sure?",
    ok: "Confirm",
    cancel: "Cancel",
  };
  return localized(plugin, dependencies, defaults[field]);
}

export class ConfirmModal extends Modal {
  private readonly options: ConfirmDialogOptions;
  private readonly plugin: unknown;
  private readonly dependencies: ReaderActionsDependencies;
  private readonly heading: HTMLElement;
  private readonly body: HTMLElement;
  private readonly yesButton: HTMLButtonElement;
  private readonly noButton: HTMLButtonElement;
  private readonly details?: HTMLDetailsElement;
  private settled = false;
  private unsubscribe?: () => void;

  constructor(app: unknown, options: ConfirmDialogOptions, dependencies: ReaderActionsDependencies = {}, plugin?: unknown) {
    super(app as App);
    this.options = options;
    this.dependencies = dependencies;
    this.plugin = plugin;
    this.modalEl.classList.add("obe-confirm-modal");
    if (options.workspaceAction) this.modalEl.classList.add("obe-v3-workspace-settings-dialog");
    setDialogTheme(this.modalEl, options.readerTheme);
    this.heading = this.contentEl.ownerDocument.createElement("h2");
    this.heading.className = "obe-confirm-modal__title";
    this.body = this.contentEl.ownerDocument.createElement("p");
    this.body.className = "obe-confirm-modal__body";
    this.noButton = this.contentEl.ownerDocument.createElement("button");
    this.noButton.className = "obe-confirm-modal__cancel";
    this.noButton.type = "button";
    this.yesButton = this.contentEl.ownerDocument.createElement("button");
    this.yesButton.className = "obe-confirm-modal__confirm";
    this.yesButton.type = "button";
    const actions = this.contentEl.ownerDocument.createElement("div");
    actions.className = "obe-confirm-modal__actions";
    actions.append(this.noButton, this.yesButton);
    this.contentEl.classList.add("obe-confirm-modal__content");
    this.contentEl.append(this.heading, this.body);

    const associations = options.associationIdentities ?? (options.associationIdentity
      ? [{ key: options.associationIdentity, workspaceId: "" }]
      : []);
    if (associations.length > 0) {
      this.details = this.contentEl.ownerDocument.createElement("details");
      this.details.className = "obe-confirm-modal__associations";
      const summary = this.contentEl.ownerDocument.createElement("summary");
      summary.dataset.obeRole = "association-summary";
      const list = this.contentEl.ownerDocument.createElement("ul");
      list.className = "obe-confirm-modal__association-list";
      for (const association of associations) {
        const item = this.contentEl.ownerDocument.createElement("li");
        item.textContent = association.workspaceId
          ? localized(this.plugin, this.dependencies, association.key, association.workspaceId)
          : localized(this.plugin, this.dependencies, association.key);
        list.append(item);
      }
      this.details.append(summary, list);
      this.contentEl.append(this.details);
    }
    this.contentEl.append(actions);
    this.noButton.addEventListener("click", () => {
      this.resolveNo();
      this.close();
    });
    this.yesButton.addEventListener("click", () => this.resolveYes());
    this.refreshLocale();
  }

  onOpen(): void {
    this.refreshLocale();
    this.unsubscribe?.();
    this.unsubscribe = subscribeLocale(this.plugin, this.dependencies, () => this.refreshLocale());
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.resolveNo();
  }

  refreshLocale(): void {
    const snapshot = captureFocus(this.contentEl);
    this.heading.textContent = optionText(this.options, "title", this.plugin, this.dependencies);
    this.body.textContent = optionText(this.options, "body", this.plugin, this.dependencies);
    this.noButton.textContent = optionText(this.options, "cancel", this.plugin, this.dependencies);
    this.yesButton.textContent = optionText(this.options, "ok", this.plugin, this.dependencies);
    if (this.details) {
      const summary = this.details.querySelector<HTMLElement>("[data-obe-role='association-summary']");
      if (summary) summary.textContent = localized(this.plugin, this.dependencies, "Workspace associations");
    }
    setModalTitle(this, optionText(this.options, "title", this.plugin, this.dependencies));
    restoreFocus(snapshot);
  }

  private resolveNo(): void {
    if (this.settled) return;
    this.settled = true;
    this.options.onNo?.();
  }

  private resolveYes(): void {
    if (this.settled) return;
    this.settled = true;
    try {
      this.options.onYes?.();
    } finally {
      this.close();
    }
  }
}

export class GoToPageModal extends Modal {
  private readonly options: GoToPageDialogOptions;
  private readonly plugin: unknown;
  private readonly dependencies: ReaderActionsDependencies;
  private readonly heading: HTMLElement;
  private readonly label: HTMLLabelElement;
  private readonly input: HTMLInputElement;
  private readonly submitButton: HTMLButtonElement;

  constructor(
    app: unknown,
    optionsOrTotal: GoToPageDialogOptions | number,
    currentOrDeps: number | ReaderActionsDependencies = {},
    onSubmitOrPlugin?: ((page: number) => void) | Record<string, unknown>,
  ) {
    super(app as App);
    const options: GoToPageDialogOptions = typeof optionsOrTotal === "number"
      ? {
          totalPages: optionsOrTotal,
          currentPage: typeof currentOrDeps === "number" ? currentOrDeps : 0,
          onSubmit: typeof onSubmitOrPlugin === "function"
            ? onSubmitOrPlugin
            : () => undefined,
        }
      : optionsOrTotal;
    const dependencies: ReaderActionsDependencies = typeof currentOrDeps === "number" ? {} : currentOrDeps;
    const plugin: unknown = typeof optionsOrTotal === "number" ? undefined : onSubmitOrPlugin;
    this.options = {
      ...options,
      totalPages: Math.max(1, Math.floor(Number.isFinite(options.totalPages) ? options.totalPages : 1)),
    };
    this.plugin = plugin;
    this.dependencies = dependencies;
    this.modalEl.classList.add("obe-go-to-page-modal");
    setDialogTheme(this.modalEl, undefined);
    this.heading = this.contentEl.ownerDocument.createElement("h2");
    this.heading.className = "obe-go-to-page-modal__title";
    this.label = this.contentEl.ownerDocument.createElement("label");
    this.label.className = "obe-go-to-page-modal__label";
    this.input = this.contentEl.ownerDocument.createElement("input");
    this.input.className = "obe-go-to-page-modal__input";
    this.input.type = "number";
    this.input.min = "1";
    this.input.max = String(this.options.totalPages);
    this.input.step = "1";
    this.input.value = String(this.clampPage(options.currentPage + 1));
    this.input.id = `obe-go-to-page-${Math.random().toString(36).slice(2)}`;
    this.label.htmlFor = this.input.id;
    this.submitButton = this.contentEl.ownerDocument.createElement("button");
    this.submitButton.className = "obe-go-to-page-modal__submit";
    this.submitButton.type = "button";
    this.contentEl.classList.add("obe-go-to-page-modal__content");
    this.contentEl.append(this.heading, this.label, this.input, this.submitButton);
    this.submitButton.addEventListener("click", () => this.submit());
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.submit();
      }
    });
    this.refreshLocale();
  }

  refreshLocale(): void {
    const snapshot = captureFocus(this.contentEl);
    this.heading.textContent = localized(this.plugin, this.dependencies, "Go to page");
    this.label.textContent = localized(this.plugin, this.dependencies, "Page number");
    this.submitButton.textContent = localized(this.plugin, this.dependencies, "Go");
    setModalTitle(this, localized(this.plugin, this.dependencies, "Go to page"));
    restoreFocus(snapshot);
  }

  private clampPage(value: number): number {
    const safe = Number.isFinite(value) ? Math.round(value) : 1;
    return Math.min(this.options.totalPages, Math.max(1, safe));
  }

  private submit(): void {
    const parsed = Number(this.input.value);
    const page = this.clampPage(parsed);
    this.options.onSubmit(page);
    this.close();
  }
}
