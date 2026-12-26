import { expect, it, vi } from "vitest";
import { setModalTitle } from "../src/modal-title";

it("updates the pre-1.5.1 title as text on open and locale changes", () => {
  const titleEl = document.createElement("div");
  setModalTitle({ titleEl }, "Recover workspace");
  expect(titleEl.textContent).toBe("Recover workspace");
  setModalTitle({ titleEl }, "<b>恢复工作区</b>");
  expect(titleEl.textContent).toBe("<b>恢复工作区</b>");
  expect(titleEl.childElementCount).toBe(0);
});

it("uses the modern modal setter with the original receiver", () => {
  const modal = { titleEl: document.createElement("div"), setTitle: vi.fn() };
  setModalTitle(modal, "Backup and restore");
  expect(modal.setTitle).toHaveBeenCalledExactlyOnceWith("Backup and restore");
  expect(modal.setTitle.mock.contexts[0]).toBe(modal);
});
