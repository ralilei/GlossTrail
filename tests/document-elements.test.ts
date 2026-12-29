import { expect, it, vi } from "vitest";
import { createEl, createFragment, createSvg } from "../src/document-elements";

it("uses the element owner's Obsidian helper even if another window has focus", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const owner = frame.contentDocument!;
    const create = vi.fn((tag: string) => owner.createElement(tag));
    Object.defineProperty(owner.defaultView!, "createEl", { value: create, configurable: true });
    const svg = vi.fn((tag: string) => owner.createElementNS("http://www.w3.org/2000/svg", tag));
    const fragment = vi.fn(() => owner.createDocumentFragment());
    Object.defineProperties(owner.defaultView!, {
      createSvg: { value: svg, configurable: true }, createFragment: { value: fragment, configurable: true },
    });
    expect(createSvg(owner, "circle").ownerDocument).toBe(owner);
    expect(createFragment(owner).ownerDocument).toBe(owner);
    expect(svg).toHaveBeenCalledWith("circle");
    expect(fragment).toHaveBeenCalledOnce();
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
  const svg = createSvg(owner, "svg");
  expect(svg.ownerDocument).toBe(owner);
  expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
  expect(createFragment(owner).ownerDocument).toBe(owner);
  const paragraph = createEl(owner, "p");
  expect(paragraph.ownerDocument).toBe(owner);
  expect(paragraph.parentNode).toBeNull();
});
