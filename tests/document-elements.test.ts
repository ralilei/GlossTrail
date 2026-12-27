import { expect, it, vi } from "vitest";
import { createEl } from "../src/document-elements";

it("uses the element owner's Obsidian helper even if another window has focus", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const owner = frame.contentDocument!;
    const create = vi.fn((tag: string) => owner.createElement(tag));
    Object.defineProperty(owner.defaultView!, "createEl", { value: create, configurable: true });
    const button = createEl(owner, "button");
    expect(create).toHaveBeenCalledWith("button");
    expect(button.ownerDocument).toBe(owner);
    expect(button.parentNode).toBeNull();
  } finally {
    frame.remove();
  }
});

it("retains the document of detached EPUB elements with no host window", () => {
  const owner = document.implementation.createHTMLDocument();
  expect(owner.defaultView).toBeNull();
  const paragraph = createEl(owner, "p");
  expect(paragraph.ownerDocument).toBe(owner);
  expect(paragraph.parentNode).toBeNull();
});
