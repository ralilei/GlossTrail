import type { ReaderThemePalette } from "./reader-layout";

export interface TranslationError extends Error {
  reason?: string;
  status?: number;
}

export interface TranslationClient {
  translate(text: string, targetLanguage?: string): Promise<string>;
}

export interface TranslateDialogPort {
  open(text: string, targetLanguage: string): void;
  refreshLocale(): void;
  close(): void;
}

export interface ConfirmAssociationIdentity {
  readonly key: string;
  readonly workspaceId: string;
}

export interface ConfirmDialogOptions {
  title?: string;
  titleKey?: string;
  titleArgs?: readonly unknown[];
  body?: string;
  bodyKey?: string;
  bodyArgs?: readonly unknown[];
  okText?: string;
  okKey?: string;
  okArgs?: readonly unknown[];
  cancelText?: string;
  cancelKey?: string;
  cancelArgs?: readonly unknown[];
  readerTheme?: ReaderThemePalette;
  workspaceAction?: boolean;
  associationIdentity?: string;
  associationIdentities?: readonly ConfirmAssociationIdentity[];
  onYes?: () => void;
  onNo?: () => void;
}

export interface GoToPageDialogOptions {
  totalPages: number;
  currentPage: number;
  onSubmit: (pageOneBased: number) => void;
}

export interface ImageLightboxOptions {
  src: string;
  alt?: string;
}

export interface ClipboardOptions {
  readonly document?: Document;
  /** Delivered only while this request still owns the operation. */
  readonly onResult?: (copied: boolean) => void;
  readonly isCurrent?: () => boolean;
}

export interface ClipboardPort {
  copyText(text: string, options?: ClipboardOptions): Promise<boolean>;
}

export interface SearchHit {
  readonly blockIndex: number;
  readonly matchIndex: number;
  readonly snippet: string;
}

export interface FindPanelPort {
  searchBlocks(blocks: readonly string[], query: string): SearchHit[];
  markMatch(container: HTMLElement, hit: SearchHit): void;
  clearMarks(container: HTMLElement): void;
  render(panel: HTMLElement, options: Record<string, unknown>): void;
}

export interface TocPanelPort {
  render(panel: HTMLElement, options: Record<string, unknown>): void;
}

export interface FootnoteReturnPort {
  follow(host: unknown, href: string): void;
  showReturn(host: unknown, originBlock: number, originSpread: number): void;
  hideReturn(host: unknown): void;
}

export interface SelectionPopupBarPort {
  positionPopup(popup: HTMLElement, rect: DOMRect, bounds: DOMRect): void;
  renderPrimaryActions(host: unknown, popup: HTMLElement): void;
  renderOverflowMenu(host: unknown, popup: HTMLElement): void;
}
