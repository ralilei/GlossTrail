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

it("imports fresh templates with the same prototypes as the detached document's own nodes", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const factories = {
    createEl: vi.fn((tag: string) => document.createElement(tag)),
    createSvg: vi.fn((tag: string) => document.createElementNS("http://www.w3.org/2000/svg", tag)),
  };
  const previous = Object.keys(factories).map(key => [key, Object.getOwnPropertyDescriptor(window, key)] as const);
  try {
    for (const [name, factory] of Object.entries(factories)) {
      Object.defineProperty(window, name, { value: factory, configurable: true });
    }
    const owner = frame.contentDocument!.implementation.createHTMLDocument();
    const row = createEl(owner, "tr");
    const circle = createSvg(owner, "circle");
    const fragment = createFragment(owner);
    for (const [actual, native] of [
      [row, owner.createElement("tr")],
      [circle, owner.createElementNS("http://www.w3.org/2000/svg", "circle")],
      [fragment, owner.createDocumentFragment()],
    ]) {
      expect(actual.ownerDocument).toBe(owner);
      expect(Object.getPrototypeOf(actual)).toBe(Object.getPrototypeOf(native));
      expect(actual.childNodes).toHaveLength(0);
      expect(actual.parentNode).toBeNull();
    }

    row.setAttribute("data-preview", "edited");
    circle.setAttribute("r", "12");
    fragment.append(row);
    expect(createEl(owner, "tr").hasAttribute("data-preview")).toBe(false);
    expect(createSvg(owner, "circle").hasAttribute("r")).toBe(false);
    expect(createFragment(owner).childNodes).toHaveLength(0);
    expect(factories.createEl).toHaveBeenCalledExactlyOnceWith("tr");
    expect(factories.createSvg).toHaveBeenCalledExactlyOnceWith("circle");
  } finally {
    for (const [name, property] of previous) {
      if (property) Object.defineProperty(window, name, property);
      else Reflect.deleteProperty(window, name);
    }
    frame.remove();
  }
});
