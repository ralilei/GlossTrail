import type { Modal } from "obsidian";

/** Obsidian 1.4 exposes titleEl but not the later fluent setter. */
export function setModalTitle(modal: Pick<Modal, "titleEl"> & Partial<Pick<Modal, "setTitle">>, title: string): void {
  if (typeof modal.setTitle === "function") {
    modal.setTitle(title);
    return;
  }
  modal.titleEl.textContent = title;
}
