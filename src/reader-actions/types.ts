import type {
  ClipboardPort,
  ConfirmDialogOptions,
  FindPanelPort,
  FootnoteReturnPort,
  GoToPageDialogOptions,
  ImageLightboxOptions,
  SelectionPopupBarPort,
  TocPanelPort,
  TranslateDialogPort,
  TranslationClient,
} from "../cleanroom-contracts/reader-actions";
import type { ReaderHighlightPaletteEntry } from "../cleanroom-contracts/reader-layout";
import type { ReaderActionsRequestUrl } from "./primitives";

export type ReaderActionsText = (key: string, ...args: unknown[]) => string;
export type ReaderActionsLocaleSubscription = (listener: () => void) => (() => void) | void;

export interface ReaderActionsDependencies {
  readonly requestUrl?: ReaderActionsRequestUrl;
  readonly clipboardWriteText?: (text: string) => Promise<void>;
  readonly setIcon?: (element: HTMLElement, icon: string) => void;
  readonly isMobileHost?: (app?: unknown) => boolean;
  readonly getLanguage?: () => string;
  readonly localize?: ReaderActionsText;
  readonly onLocaleChange?: ReaderActionsLocaleSubscription;
}

export interface ReaderActionsImageLightbox {
  readonly element: HTMLElement;
  close(): void;
}

export interface ReaderActionsDialogHandle {
  readonly contentEl: HTMLElement;
  readonly modalEl: HTMLElement;
  open(): void;
  close(): void;
  refreshLocale(): void;
}

export interface ReaderActionsTranslateDialog extends TranslateDialogPort {
  readonly element: HTMLElement;
}

export interface ReaderActionsPort {
  readonly hlColors: readonly ReaderHighlightPaletteEntry[];
  resolveHighlightCss(id: string): string;
  renderSvgIcon(element: HTMLElement, icon: string): HTMLElement;
  readonly clipboard: ClipboardPort;
  readonly translator: TranslationClient;
  openTranslateDialog(app: unknown, plugin: unknown, text: string): ReaderActionsTranslateDialog;
  openImageLightbox(
    options: ImageLightboxOptions,
    app: unknown,
    ownerEl: HTMLElement,
    onClosed?: () => void,
  ): ReaderActionsImageLightbox;
  openConfirmDialog(app: unknown, options: ConfirmDialogOptions): ReaderActionsDialogHandle;
  openGoToPageDialog(app: unknown, options: GoToPageDialogOptions): ReaderActionsDialogHandle;
  readonly find: FindPanelPort;
  readonly toc: TocPanelPort;
  readonly footnotes: FootnoteReturnPort;
  readonly selectionPopup: SelectionPopupBarPort;
  blurOnTapOutside(root: HTMLElement, field: HTMLElement): () => void;
  pendingSelectionMatches(current: unknown, prepared: unknown): boolean;
}
