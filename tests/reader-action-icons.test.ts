import { expect, it, vi } from "vitest";
import { renderSvgIcon } from "../src/reader-actions";

it.each([
  ["list-checks", ["m3 17 2 2 4-4", "m3 7 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8"]],
  ["share", ["M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8", "m16 6-4-4-4 4", "M12 2v13"]],
] as const)("draws the reviewed %s fallback in the reader's document when the SDK has no icon", (icon, paths) => {
  const doc = document.implementation.createHTMLDocument();
  const root = doc.createElement("span");
  const sdk = vi.fn();
  renderSvgIcon(root, icon, sdk);
  expect(sdk).toHaveBeenCalledWith(root, icon);
  const svg = root.querySelector("svg")!;
  expect(svg.ownerDocument).toBe(doc);
  expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
  expect(svg.dataset.lucide).toBe(icon);
  expect(Array.from(svg.querySelectorAll("path"), p => p.getAttribute("d"))).toEqual(paths);
});

it("uses the SDK result when present and clears stale content for unavailable names", () => {
  const root = document.createElement("span");
  const supplied = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  renderSvgIcon(root, "share", el => el.append(supplied));
  expect(root.firstChild).toBe(supplied);
  renderSvgIcon(root, "not-available", () => {});
  expect(root.childNodes).toHaveLength(0);
});
