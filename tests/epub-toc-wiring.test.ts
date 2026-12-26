import { toggleReaderPanel } from "../src/reader-host/panel-controller";
import { describe, expect, it } from "vitest";
import { combinedRuntimeSource, extractRuntimeClassMethod, extractRuntimeFunction, parseRuntimeSourceFile } from "./helpers/runtime-sources";

const ast = parseRuntimeSourceFile(combinedRuntimeSource);

describe("epub TOC wiring", () => {
  it("refreshes the mobile TOC before opening its panel", () => {
    const method = extractRuntimeClassMethod(ast, "ReaderModal", "_togglePanel");

    const View = new Function("toggleReaderPanel",
      `${extractRuntimeFunction(ast, "requestReaderPanel")}; return class { ${method} };`)(toggleReaderPanel);
    const order: string[] = [];
    const overlayEl = document.createElement("div");
    const view = Object.assign(new View(), {
      panelOpen: null, overlayEl, tocPan: document.createElement("div"),
      _hideHlPopup: () => order.push("dismiss"),
      _tocRender: () => {
        expect(overlayEl.classList.contains("obe-overlay-on")).toBe(false);
        order.push("render");
      },
    });
    view._togglePanel("toc");
    expect(order).toEqual(["dismiss", "render"]);
    expect(view.panelOpen).toBe("toc");
    expect(overlayEl.classList.contains("obe-overlay-on")).toBe(true);
  });

  it("uses a bare reader spread number for TOC position text", () => {
    const method = extractRuntimeFunction(ast, "buildTocPanelFor");

    expect(method).toContain("whereEl.textContent = String(spread + 1)");
    expect(method).not.toContain('uiText("spr. {0}", spread + 1)');
  });

  it("bases active TOC state on the current chapter and same-spread boundary", () => {
    const method = extractRuntimeFunction(ast, "buildTocPanelFor");

    expect(method).toContain("view.pager?.currentBlockIndex");
    expect(method).toContain("activeTocItemIndex(");
    expect(method).toContain('entryEl.classList.add("active")');
    expect(method).not.toContain("spread === cur");
  });
});
