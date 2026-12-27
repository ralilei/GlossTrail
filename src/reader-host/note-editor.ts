import { createEl } from "../document-elements";
import { Modal, type App } from "obsidian";
import type {
  NoteEditorCloseChoice,
  NoteEditorOpenOptions,
  NoteEditorHost as NoteEditorHostContract,
} from "../cleanroom-contracts/reader-host";
import type { ReaderLayoutSettings, ReaderThemePalette } from "../cleanroom-contracts/reader-layout";

export interface NoteEditorGuardOptions {
  confirmDirtyExit?: boolean;
  isDirty?: (value: string, initial: string) => boolean;
  isCurrent?: () => boolean;
  onDiscard?: (draft: string) => void;
  onCloseChoice?: (choice: NoteEditorCloseChoice) => void;
  localize?: (key: string, fallback: string) => string;
}

export type NoteEditorFactoryOptions = NoteEditorOpenOptions & NoteEditorGuardOptions;

/** A modal-backed editor that keeps the user's draft until persistence is confirmed. */
export class NoteEditorHost extends Modal implements NoteEditorHostContract {
  readonly readerTheme: ReaderLayoutSettings | ReaderThemePalette | null;

  private initialText: string;
  private readonly onCommit: NoteEditorOpenOptions["onCommit"];
  private readonly guard: NoteEditorGuardOptions;
  private textarea: HTMLTextAreaElement | null = null;
  private statusEl: HTMLElement | null = null;
  private statusMessage: { key: string; fallback: string } | null = null;
  private editorBody: HTMLElement | null = null;
  private exitDraft = "";
  private submitting = false;
  private answered = false;
  private closingPrompt = false;
  private composing = false;
  private closed = true;
  private revision = 0;

  constructor(app: App, options: NoteEditorFactoryOptions, readerTheme: ReaderLayoutSettings | ReaderThemePalette | null = null) {
    super(app);
    this.initialText = options.initialText || "";
    this.onCommit = options.onCommit;
    this.readerTheme = readerTheme ?? options.theme;
    this.guard = {
      confirmDirtyExit: options.confirmDirtyExit,
      isDirty: options.isDirty,
      isCurrent: options.isCurrent,
      onDiscard: options.onDiscard,
      onCloseChoice: options.onCloseChoice,
      localize: options.localize,
    };
  }

  override onOpen(): void {
    this.closed = false;
    this.statusMessage = null;
    this.revision++;
    this.applyTheme();
    this.renderEditor(this.initialText);
  }

  override close(): void {
    if (this.closed || this.submitting || this.composing) return;
    if (this.guard.confirmDirtyExit && this.isDirty(this.currentValue())) {
      this.exitDraft = this.currentValue();
      this.showExitPrompt();
      return;
    }
    this.finishClose();
  }

  override onClose(): void {
    this.closed = true;
    this.closingPrompt = false;
    this.submitting = false;
    this.composing = false;
    this.revision++;
    this.textarea = null;
    this.statusEl = null;
    this.statusMessage = null;
    this.editorBody = null;
  }

  /** Returns false when the dirty-exit prompt remains open. */
  dismiss(): boolean {
    if (this.closed || this.submitting) return this.closed;
    this.close();
    return this.closed;
  }

  async complete(): Promise<void> {
    if (this.submitting || this.answered || this.closed || this.composing || this.closingPrompt || !this.isCurrent()) return;
    const draft = this.currentValue();
    if (!this.isDirty(draft)) {
      this.answered = true;
      this.finishClose();
      return;
    }
    const version = ++this.revision;
    this.submitting = true;
    this.setStatus("note.saving", "Saving…");
    try {
      const saved = await this.onCommit(draft.trim(), false);
      if (this.closed || version !== this.revision || !this.isCurrent()) return;
      if (saved) {
        this.initialText = draft.trim();
        this.setStatus("note.saved", "Saved");
      } else {
        this.setStatus("note.notSaved", "Could not save. Your draft is still here.");
      }
    } catch {
      if (!this.closed && version === this.revision) {
        this.setStatus("note.notSaved", "Could not save. Your draft is still here.");
      }
    } finally {
      if (version === this.revision) this.submitting = false;
    }
  }

  refreshLocale(): void {
    if (this.closed) return;
    const active = this.textarea;
    const wasFocused = !!active && active.ownerDocument.activeElement === active;
    const value = active?.value ?? this.exitDraft;
    const selectionStart = active?.selectionStart ?? null;
    const selectionEnd = active?.selectionEnd ?? null;
    const selectionDirection = active?.selectionDirection ?? "none";
    const wasPrompt = this.closingPrompt;
    if (wasPrompt) this.showExitPrompt();
    else this.renderEditor(value, false);
    if (active && this.textarea && !wasPrompt) {
      this.textarea.value = value;
      if (wasFocused) this.textarea.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) {
        try { this.textarea.setSelectionRange(selectionStart, selectionEnd, selectionDirection); } catch { /* unsupported input mode */ }
      }
    }
  }

  private applyTheme(): void {
    const colors = this.readerTheme as unknown as { bg?: string; text?: string; ui?: string; border?: string; accent?: string; muted?: string } | null;
    if (!colors) return;
    const target = this.contentEl;
    target.classList.add("obe-note-editor");
    if (colors.bg) target.style.setProperty("--obe-bg", colors.bg);
    if (colors.text) target.style.setProperty("--obe-text", colors.text);
    if (colors.ui) target.style.setProperty("--obe-ui", colors.ui);
    if (colors.border) target.style.setProperty("--obe-border", colors.border);
    if (colors.accent) target.style.setProperty("--obe-accent", colors.accent);
    if (colors.muted) target.style.setProperty("--obe-muted", colors.muted);
  }

  private renderEditor(value: string, focus = true): void {
    this.closingPrompt = false;
    this.contentEl.replaceChildren();
    this.contentEl.classList.add("obe-note-editor");
    const title = createEl(this.contentEl.ownerDocument, "h2");
    title.className = "obe-note-editor-title";
    title.textContent = this.text("note.title", "Highlight note");
    const helper = createEl(this.contentEl.ownerDocument, "p");
    helper.className = "obe-note-editor-hint";
    helper.textContent = this.text("note.shortcutHint", "Use Ctrl/Cmd + Enter to save.");
    const body = createEl(this.contentEl.ownerDocument, "div");
    body.className = "obe-note-editor-body";
    const textarea = createEl(this.contentEl.ownerDocument, "textarea");
    textarea.className = "obe-note-editor-textarea";
    textarea.value = value;
    textarea.setAttribute("aria-label", this.text("note.label", "Comment"));
    textarea.rows = 6;
    const status = createEl(this.contentEl.ownerDocument, "div");
    status.className = "obe-note-editor-status";
    status.setAttribute("aria-live", "polite");
    const actions = createEl(this.contentEl.ownerDocument, "div");
    actions.className = "obe-note-editor-actions";
    const save = this.button("note.save", "Save", "check", () => { void this.complete(); });
    const cancel = this.button("note.cancel", "Cancel", "x", () => this.close());
    actions.append(save, cancel);
    body.append(textarea, status, actions);
    this.contentEl.append(title, helper, body);
    this.editorBody = body;
    this.textarea = textarea;
    this.statusEl = status;
    this.updateStatus();
    textarea.addEventListener("compositionstart", () => { this.composing = true; });
    textarea.addEventListener("compositionend", () => { this.composing = false; });
    textarea.addEventListener("input", () => {
      this.answered = false;
      this.setStatus(null);
    });
    textarea.addEventListener("keydown", (event) => {
      const key = event;
      if ((key.ctrlKey || key.metaKey) && key.key === "Enter" && !key.isComposing && !this.composing) {
        key.preventDefault();
        void this.complete();
      } else if (key.key === "Escape" && !key.isComposing && !this.composing) {
        key.preventDefault();
        this.close();
      }
    });
    if (focus) textarea.focus();
  }

  private showExitPrompt(): void {
    this.closingPrompt = true;
    this.contentEl.replaceChildren();
    const title = createEl(this.contentEl.ownerDocument, "h2");
    title.className = "obe-note-editor-title";
    title.textContent = this.text("note.exitTitle", "Unsaved changes");
    const message = createEl(this.contentEl.ownerDocument, "p");
    message.className = "obe-note-editor-hint";
    message.textContent = this.text("note.exitPrompt", "Save your changes before closing?");
    const actions = createEl(this.contentEl.ownerDocument, "div");
    actions.className = "obe-note-editor-actions obe-note-editor-exit-actions";
    actions.append(
      this.choiceButton("note.saveAndClose", "Save and close", "save-and-close"),
      this.choiceButton("note.discard", "Discard changes", "discard-and-close"),
      this.choiceButton("note.continue", "Continue editing", "continue-editing"),
    );
    this.contentEl.append(title, message, actions);
    this.textarea = null;
    this.statusEl = null;
    this.editorBody = null;
  }

  private choiceButton(key: string, fallback: string, choice: NoteEditorCloseChoice): HTMLButtonElement {
    const button = createEl(this.contentEl.ownerDocument, "button");
    button.type = "button";
    button.className = "obe-note-editor-choice";
    button.textContent = this.text(key, fallback);
    button.addEventListener("click", () => { void this.chooseClose(choice); });
    return button;
  }

  private async chooseClose(choice: NoteEditorCloseChoice): Promise<void> {
    if (!this.closingPrompt || this.submitting || this.closed || !this.isCurrent()) return;
    this.guard.onCloseChoice?.(choice);
    if (choice === "continue-editing") {
      const draft = this.exitDraft;
      this.renderEditor(draft);
      return;
    }
    if (choice === "discard-and-close") {
      const draft = this.exitDraft;
      try { this.guard.onDiscard?.(draft); } finally { this.finishClose(); }
      return;
    }
    const draft = this.exitDraft;
    const version = ++this.revision;
    this.submitting = true;
    const button = this.contentEl.querySelector<HTMLButtonElement>(".obe-note-editor-choice");
    if (button) button.disabled = true;
    try {
      const saved = await this.onCommit(draft.trim(), true);
      if (this.closed || version !== this.revision || !this.isCurrent()) return;
      if (saved) {
        this.initialText = draft.trim();
        this.answered = true;
        this.finishClose();
      } else {
        this.renderEditor(draft);
        this.setStatus("note.notSaved", "Could not save. Your draft is still here.");
      }
    } catch {
      if (!this.closed && version === this.revision) {
        this.renderEditor(draft);
        this.setStatus("note.notSaved", "Could not save. Your draft is still here.");
      }
    } finally {
      if (version === this.revision) this.submitting = false;
    }
  }

  private finishClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.closingPrompt = false;
    this.revision++;
    this.submitting = false;
    this.composing = false;
    this.textarea = null;
    this.statusEl = null;
    this.editorBody = null;
    super.close();
  }

  private currentValue(): string {
    return this.textarea?.value ?? this.exitDraft;
  }

  private isDirty(value: string): boolean {
    if (this.guard.isDirty) return this.guard.isDirty(value, this.initialText);
    return value.trim() !== this.initialText.trim();
  }

  private isCurrent(): boolean {
    try { return this.guard.isCurrent?.() !== false; } catch { return false; }
  }

  private setStatus(key: string | null, fallback = ""): void {
    this.statusMessage = key ? { key, fallback } : null;
    this.updateStatus();
  }

  private updateStatus(): void {
    if (!this.statusEl) return;
    this.statusEl.textContent = this.statusMessage
      ? this.text(this.statusMessage.key, this.statusMessage.fallback)
      : "";
  }

  private text(key: string, fallback: string): string {
    try { return this.guard.localize?.(key, fallback) ?? fallback; } catch { return fallback; }
  }

  private button(key: string, fallback: string, icon: string, action: () => void): HTMLButtonElement {
    const button = createEl(this.contentEl.ownerDocument, "button");
    button.type = "button";
    button.className = "obe-note-editor-button";
    button.setAttribute("aria-label", this.text(key, fallback));
    button.textContent = this.text(key, fallback);
    button.addEventListener("click", action);
    // The host may render this icon through its own toolbar; no SVG paths are authored here.
    button.dataset.icon = icon;
    return button;
  }
}

/** Named wrapper for standalone highlight-comment modal callers. */
export class HighlightCommentModal extends NoteEditorHost {
  get editor(): NoteEditorHost { return this; }

  constructor(app: App, options: NoteEditorFactoryOptions, readerTheme: ReaderLayoutSettings | ReaderThemePalette | null = null) {
    super(app, options, readerTheme);
    this.modalEl.classList.add("obe-highlight-comment-modal");
  }
}
