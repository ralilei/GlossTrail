export type LibraryStateKind = "loading" | "ready" | "empty" | "error";

export interface LibraryDropResult {
  readonly acceptedCount: number;
  readonly rejectedCount: number;
}

export interface LibraryCoverSizingOptions {
  readonly coverWidthPx: number;
}

/** Book library view host contract decoupled from legacy modal prototypes. */
export interface LibraryViewHost {
  readonly contentEl: HTMLElement;
  readonly containerEl: HTMLElement;
  getViewType(): string;
  getDisplayText(): string;
  getIcon(): string;
  onOpen(): Promise<void>;
  onClose(): Promise<void> | void;
  close(): void;
  applyCoverSize?(options: LibraryCoverSizingOptions): void;
  renderState?(kind: LibraryStateKind, message?: string): void;
  refreshLibrary?(): Promise<void>;
}
