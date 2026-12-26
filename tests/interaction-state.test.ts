// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { applyCoverWidth } from "../src/library-view/cover-layout";
import {
  readMenuSelection,
  releaseReaderModal,
  showLayoutActivity,
} from "../src/reader-host/interaction-state";

type SelectionMethods = Pick<
  Selection,
  "getRangeAt" | "isCollapsed" | "rangeCount" | "toString"
>;

function selectionWith(overrides: Partial<SelectionMethods>): Selection {
  const range = document.createRange();
  range.selectNodeContents(document.createTextNode("Selected"));

  const selection: SelectionMethods = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => "Selected",
    getRangeAt: () => range,
    ...overrides,
  };
  return selection as Selection;
}

describe("readMenuSelection", () => {
  it("preserves the original text and each range reference in order", () => {
    const first = document.createRange();
    const second = document.createRange();
    first.selectNodeContents(document.createTextNode("First"));
    second.selectNodeContents(document.createTextNode("second"));
    const text = "  First\nsecond\t";
    const selection = selectionWith({
      rangeCount: 2,
      toString: () => text,
      getRangeAt: (index) => [first, second][index]!,
    });

    const result = readMenuSelection(selection);
    expect(result?.text).toBe(text);
    expect(result?.ranges).toHaveLength(2);
    expect(result?.ranges[0]).toBe(first);
    expect(result?.ranges[1]).toBe(second);
  });

  it("rejects missing, collapsed, empty, and whitespace-only selections", () => {
    expect(readMenuSelection(null)).toBeNull();
    expect(readMenuSelection(selectionWith({ isCollapsed: true }))).toBeNull();
    expect(readMenuSelection(selectionWith({ rangeCount: 0 }))).toBeNull();
    expect(readMenuSelection(selectionWith({ toString: () => "" }))).toBeNull();
    expect(readMenuSelection(selectionWith({ toString: () => " \n\t" }))).toBeNull();
  });

  it("discards a partial read when a later range becomes unavailable", () => {
    const first = document.createRange();
    const getRangeAt = vi.fn((index: number) => {
      if (index === 0) return first;
      throw new DOMException("Range unavailable", "IndexSizeError");
    });

    expect(readMenuSelection(selectionWith({ rangeCount: 2, getRangeAt }))).toBeNull();
    expect(getRangeAt.mock.calls).toEqual([[0], [1]]);
  });

  it("returns null when reading the selection text throws", () => {
    const selection = selectionWith({
      toString: () => {
        throw new DOMException("Selection unavailable");
      },
    });
    expect(readMenuSelection(selection)).toBeNull();
  });
});

describe("showLayoutActivity", () => {
  it("creates a decorative direct child in the root's document and reuses it", () => {
    const doc = document.implementation.createHTMLDocument();
    const root = doc.createElement("div");
    doc.body.appendChild(root);
    showLayoutActivity(root, false);
    expect(root.childElementCount).toBe(0);

    showLayoutActivity(root, true);
    const spinner = root.querySelector<HTMLElement>(":scope > .obe-relayout-spin");
    expect(root.classList.contains("obe-relayouting")).toBe(true);
    expect(spinner?.hidden).toBe(false);
    expect(spinner?.getAttribute("aria-hidden")).toBe("true");
    expect(spinner?.ownerDocument).toBe(doc);
    expect(spinner?.querySelector(":scope > .obe-relayout-ring")?.ownerDocument).toBe(doc);

    showLayoutActivity(root, true);
    showLayoutActivity(root, false);
    expect(root.classList.contains("obe-relayouting")).toBe(false);
    expect(spinner?.hidden).toBe(true);

    showLayoutActivity(root, true);
    expect(root.querySelectorAll(":scope > .obe-relayout-spin")).toHaveLength(1);
    expect(root.firstElementChild).toBe(spinner);
    expect(spinner?.hidden).toBe(false);
  });

  it("isolates simultaneous readers and recreates a cleared indicator", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    first.appendChild(second);
    showLayoutActivity(second, true);
    showLayoutActivity(first, true);
    showLayoutActivity(null, false);
    showLayoutActivity(undefined, true);
    expect(first.classList.contains("obe-relayouting")).toBe(true);
    expect(first.querySelectorAll(":scope > .obe-relayout-spin")).toHaveLength(1);
    expect(second.classList.contains("obe-relayouting")).toBe(true);

    showLayoutActivity(first, false);
    expect(first.classList.contains("obe-relayouting")).toBe(false);
    expect(second.classList.contains("obe-relayouting")).toBe(true);
    expect(second.querySelector<HTMLElement>(".obe-relayout-spin")?.hidden).toBe(false);

    first.replaceChildren();
    showLayoutActivity(first, true);
    expect(first.querySelectorAll(":scope > .obe-relayout-spin")).toHaveLength(1);
  });
});

describe("releaseReaderModal", () => {
  it("clears only the current instance and reports whether it released it", () => {
    const first = {};
    const next = {};
    const owner: { _openReaderModal?: unknown } = {};
    expect(releaseReaderModal(owner, first)).toBe(false);

    owner._openReaderModal = first;
    owner._openReaderModal = next;
    expect(releaseReaderModal(owner, first)).toBe(false);
    expect(owner._openReaderModal).toBe(next);
    expect(releaseReaderModal(owner, next)).toBe(true);
    expect(owner._openReaderModal).toBeNull();
    expect(releaseReaderModal(owner, next)).toBe(false);
  });
});

describe("applyCoverWidth", () => {
  it.each([
    [109.9, "110px"],
    [110, "110px"],
    ["176.25", "176.25px"],
    [300, "300px"],
    [300.1, "300px"],
    [0, "176px"],
    [-1, "176px"],
    [Infinity, "176px"],
    [NaN, "176px"],
    [null, "176px"],
    [undefined, "176px"],
    ["invalid", "176px"],
    [Symbol("invalid"), "176px"],
  ])("sets the CSS variable for %s", (value, expected) => {
    const grid = document.createElement("div");
    applyCoverWidth(grid, value);
    expect(grid.style.getPropertyValue("--obe-cover-width")).toBe(expected);
    expect(grid.classList.contains("obe-sized-cover-grid")).toBe(true);
  });

  it("skips conversion without a grid and falls back if conversion throws", () => {
    const valueOf = vi.fn(() => {
      throw new TypeError("Cannot convert width");
    });
    const value = { valueOf };
    applyCoverWidth(null, value);
    applyCoverWidth(undefined, value);
    expect(valueOf).not.toHaveBeenCalled();

    const grid = document.createElement("div");
    applyCoverWidth(grid, value);
    expect(valueOf).toHaveBeenCalledOnce();
    expect(grid.style.getPropertyValue("--obe-cover-width")).toBe("176px");
  });
});
