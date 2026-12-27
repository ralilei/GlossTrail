import { createEl } from "./document-elements";
import { uiText } from "./i18n";

/** Lifecycle dialogs keep Obsidian's native Modal ownership; on phones they use a bounded sheet. */
export type LibraryDialogKind = "retained-record" | "source-recovery" | "record-import" | "initialization"
  | "v3-quote-settings" | "v3-backup" | "v3-stats-clear";

export function applyLibraryDialogChrome(
  modal: { containerEl: HTMLElement; modalEl: HTMLElement; close(): void },
  kind: LibraryDialogKind,
  mobile: boolean,
): void {
  modal.modalEl.classList.add('obe-g2-lifecycle-modal', `obe-g2-${kind}-modal`);
  modal.containerEl.classList.toggle('obe-g2-library-sheet-host', mobile);
  modal.containerEl.classList.toggle(`obe-g2-${kind}-host`, mobile);

  let closeButton = modal.modalEl.querySelector<HTMLElement>(
    '.modal-close-button, .modal-header-button, .obe-g2-sheet-close',
  );

  // Only synthesize a close control when the native modal did not supply one.
  if (!closeButton && mobile) {
    const button = createEl(modal.modalEl.ownerDocument, 'button');
    button.type = 'button';
    button.textContent = '×';
    button.onclick = () => modal.close();
    modal.modalEl.append(button);
    closeButton = button;
  }

  if (closeButton) {
    closeButton.setAttribute('aria-label', uiText('Close'));
    if (mobile) closeButton.classList.add('obe-g2-sheet-close');
  }
}
