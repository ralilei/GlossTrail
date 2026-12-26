import type { ReaderLayoutEngine, ReaderThemePalette } from "./reader-layout";

export type NoteEditorCloseChoice = "save-and-close" | "discard-and-close" | "continue-editing";

export interface NoteEditorResult {
  readonly saved: boolean;
  readonly comment: string;
}

export interface NoteEditorHost {
  open(): void;
  close(): void;
  refreshLocale?(): void;
}

export interface ReaderHostState {
  bookId?: string | null;
  sectionIndex?: number;
  blockIndex?: number;
}

/** Desktop reading tab view contract. */
export interface DesktopReaderHost {
  readonly contentEl: HTMLElement;
  readonly containerEl: HTMLElement;
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  getViewType(): string;
  getDisplayText(): string;
  getIcon(): string;
  getState(): Record<string, unknown>;
  onOpen(): Promise<void>;
  onClose(): Promise<void>;
  setState(state: ReaderHostState, result?: unknown): Promise<void>;
  buildDOM(): void;
  applyVars(): void;
  repaginate(): Promise<void>;
  nav(direction: -1 | 1): void;
  updateUI(): void;
  togglePanel(name: "toc" | "highlights" | "find" | "bookmarks" | "settings"): void;
  closePanel(restoreFocus?: boolean): void;
  goToHighlight(highlightId: string): void;
  refreshLocale?(): void;
}

/** Mobile fullscreen modal reading host contract. */
export interface MobileReaderHost {
  readonly modalEl: HTMLElement;
  readonly containerEl: HTMLElement;
  readonly contentEl: HTMLElement;
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  open(): void;
  close(): void;
  onOpen(): Promise<void>;
  onClose(): void | Promise<void>;
  _applyTheme?(): void;
  _buildDOM?(): void;
  _repaginate?(): Promise<void>;
  refreshLocale?(): void;
}

export interface NoteEditorOpenOptions {
  initialText: string;
  theme: ReaderThemePalette;
  onCommit: (text: string, closeImmediately: boolean) => Promise<boolean> | boolean;
}
