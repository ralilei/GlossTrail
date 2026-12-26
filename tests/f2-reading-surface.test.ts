import "../src/v3-reader-orchestration";
import { describe, expect, it, vi } from "vitest";
import { buildReadingSurface } from "../src/reader-host/reading-surface";
import { V3ReaderView } from "../src/v3-reader-view.js";

describe("Reader surface and initial title", () => {
  it.each([true, false])("binds the owning document, controls and independent panels (mobile %s)", mobile => {
    const doc = document.implementation.createHTMLDocument();
    const root = doc.createElement("main");
    const heading = root.appendChild(doc.createElement("h1"));
    const turn = vi.fn(), jump = vi.fn(), dismiss = vi.fn();
    const el = buildReadingSurface(root, {
      mobile, tapZones: mobile, jumpLabel: "Page picker", turn, jump, dismiss,
      decorate(target, name) { target.dataset.icon = name; },
    });
    expect(root.firstElementChild).toBe(heading);
    expect(root.classList.contains("obe-navclick")).toBe(mobile);
    expect(el.areaEl.classList.contains("obe-marea")).toBe(mobile);
    expect(Array.from(root.querySelectorAll(":scope > .obe-panel"))).toEqual([el.settPan, el.tocPan, el.hlPan, el.findPan]);
    expect(el.locEl.getAttribute("aria-label")).toBe("Page picker");
    expect(el.pctEl.textContent).toBe("0%");
    const controls = Array.from(root.querySelectorAll<HTMLElement>(".obe-navbtn"));
    expect(controls.map(button => button.dataset.icon)).toEqual(["chevron-left", "chevron-right"]);
    expect(turn).not.toHaveBeenCalled();
    controls.forEach(button => button.click());
    el.locEl.click();
    el.overlayEl.click();
    expect(turn.mock.calls).toEqual([["prev"], ["next"]]);
    expect(jump).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
    expect(Object.values(el).every(node => node.ownerDocument === doc)).toBe(true);
  });

  it("uses the installed product title until book metadata is ready", () => {
    const view = { plugin: { manifest: { name: "Reading test" } }, _v3BookTitle: "" };
    expect(V3ReaderView.prototype.getDisplayText.call(view)).toBe("Reading test");
    view._v3BookTitle = "Book title";
    expect(V3ReaderView.prototype.getDisplayText.call(view)).toBe("Book title");
  });
});
