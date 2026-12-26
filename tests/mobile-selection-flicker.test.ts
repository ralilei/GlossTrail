/// <reference types="vite/client" />

import ts from "typescript";
import { Platform } from "obsidian";
import { describe, expect, it } from "vitest";
import { paintSelectionOnView, clearPaintedSelection } from "../src/reader-layout/viewport";
import { clearReaderSelection, selectionTextRanges } from "../src/v3-reader-orchestration.js";
import { combinedRuntimeSource as mainSource, findRuntimeClassMethod } from "./helpers/runtime-sources";
import { readFileSync } from "node:fs";
const stylesSource = readFileSync("styles.css", "utf8");
const mainFile = ts.createSourceFile(
  "src/main.js",
  mainSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);

function findFunction(name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(mainFile);
  if (!found) throw new Error(`Function not found: ${name}`);
  return found;
}

function methodSource(className: string, methodName: string): string {
  const method = findRuntimeClassMethod(mainFile, className, methodName);
  if (!method) throw new Error(`Method not found: ${className}.${methodName}`);
  return method.getText(mainFile);
}

describe("mobile selection and final highlight investigation", () => {
  it("splits the Reader range into its own document and clears only the Reader paint when another element owns selection", () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    const owner = iframe.contentWindow!, doc = iframe.contentDocument!;
    const registry = new Map<string, { ranges: Range[] }>();
    const prevMobile = Platform.isMobile;
    try {
      Platform.isMobile = true;
      Object.defineProperties(owner, {
        CSS: { configurable: true, value: { highlights: registry } },
        Highlight: { configurable: true, value: class {
          readonly ranges: Range[];
          constructor(...ranges: Range[]) { this.ranges = ranges; }
        } },
      });
      doc.body.innerHTML = '<article><p>First <em>inline</em> tail</p><p>last part</p></article><aside>Other selection</aside>';
      const areaEl = doc.querySelector("article")!;
      const view = { areaEl, pager: { scrollMode: false } };
      const range = doc.createRange();
      range.setStart(areaEl.querySelector("p")!.firstChild!, 2);
      range.setEnd(areaEl.querySelector("p:last-child")!.firstChild!, 4);
      const expected = ["rst ", "inline", " tail", "last"];
      const capture = selectionTextRanges(range);
      expect(capture.map(part => part.toString())).toEqual(expected);
      expect(capture.every(part => part.startContainer.ownerDocument === doc && part.endContainer.ownerDocument === doc)).toBe(true);
      paintSelectionOnView(view, range);
      expect(registry.get("obe-selection")?.ranges.map(part => part.toString())).toEqual(expected);
      expect(areaEl.classList.contains("obe-selection-painted")).toBe(true);
      const other = doc.createRange();
      other.selectNodeContents(doc.querySelector("aside")!);
      const selection = owner.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(other);
      clearReaderSelection(view);
      expect(registry.has("obe-selection")).toBe(false);
      expect(areaEl.classList.contains("obe-selection-painted")).toBe(false);
      expect(selection.toString()).toBe("Other selection");
      selection.removeAllRanges();
      selection.addRange(range);
      clearReaderSelection(view);
      expect(selection.rangeCount).toBe(0);
    } finally {
      Platform.isMobile = prevMobile;
      iframe.remove();
    }
  });

  it("confirms mobile application selection is a CSS Highlight overlay", () => {
    const highlights = new Map<string, unknown>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) { this.ranges = ranges; }
    }
    const prevDescriptor = Object.getOwnPropertyDescriptor(window, "CSS");
    const prevHighlight = (window as unknown as Record<string, unknown>).Highlight;
    const prevMobile = Platform.isMobile;
    document.body.innerHTML = '<div id="sel-area"><p>Hello world</p></div>';
    const area = document.querySelector("#sel-area");
    const text = document.querySelector("#sel-area p")?.firstChild;
    if (!(area instanceof HTMLElement) || !(text instanceof Text)) throw new Error("selection fixture missing");
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);

    Object.defineProperty(window, "CSS", { configurable: true, value: { highlights } });
    (window as unknown as Record<string, unknown>).Highlight = FakeHighlight;
    Platform.isMobile = true;
    try {
      const view: Record<string, unknown> = { app: { isMobile: true }, areaEl: area, pager: { scrollMode: false } };
      paintSelectionOnView(view as never, range);
      expect(view._selectionVisualOwner).toBe("app-css");
      expect(highlights.has("obe-selection")).toBe(true);
      clearPaintedSelection(view as never);
      expect(view._selectionVisualOwner).toBe("native");
      expect(highlights.has("obe-selection")).toBe(false);

      paintSelectionOnView(view as never, range);
      expect(highlights.has("obe-selection")).toBe(true);
      (view.pager as { scrollMode: boolean }).scrollMode = true;
      paintSelectionOnView(view as never, range);
      expect(view._selectionVisualOwner).toBe("native");
      expect(highlights.has("obe-selection")).toBe(false);
    } finally {
      Platform.isMobile = prevMobile;
      if (prevDescriptor) Object.defineProperty(window, "CSS", prevDescriptor);
      else delete (window as unknown as Record<string, unknown>).CSS;
      if (prevHighlight !== undefined) (window as unknown as Record<string, unknown>).Highlight = prevHighlight;
      else delete (window as unknown as Record<string, unknown>).Highlight;
    }
  });

  it("keeps the native Range as the interaction source and clears stale app paint", () => {
    const paintSource = findFunction("paintSelectionOnView").getText(mainFile);
    const clearPaintSource = findFunction("clearPaintedSelection").getText(mainFile);
    expect(paintSource).toContain("clearPaintedSelection(view)");
    expect(paintSource).toContain("view.pager?.scrollMode");
    expect(clearPaintSource).toContain('"native"');
    expect(paintSource).toContain('"app-css"');

    expect(mainSource).toContain("function clearNativeReaderSelection");
    expect(mainSource).toContain("function clearReaderSelectionPaint");
    const clearSource = findFunction("clearReaderSelection").getText(mainFile);
    expect(clearSource).toContain("clearNativeReaderSelection");
    expect(clearSource).toContain("clearReaderSelectionPaint");
    expect(clearSource).not.toContain("nativeSelectionBelongsToHost(host, selection)) return");
  });

  it("shows the delayed selectionchange cleanup that can remove app paint", () => {
    const popup = findFunction("addSelectionMoreButton").getText(mainFile);
    expect(popup).toContain("clearSelectionPaint: false");
    expect(popup).toContain("preservePending: Boolean(pending)");
    expect(popup).toContain("view._selectionMenu = menu");
    expect(popup).toContain("menuWithHide.onHide");
    expect(popup).toContain("view._inFlight?.size");
    const handler = findFunction("handleSelectionCheck").getText(mainFile);
    for (const className of ["ReaderView", "ReaderModal"] as const) {
      expect(methodSource(className, "_onSelectionCheck")).toContain("handleSelectionCheck(this)");
    }
    expect(handler).toContain("host._selectionMenu");
    expect(handler).toContain("selectionMenuJustClosed");
    expect(handler).toContain("host._hideHlPopup({ clearNativeSelection: false })");
    const frameSource = findFunction("createReaderFrame").getText(mainFile);
    expect(frameSource).toContain("rememberHighlightPointer(host, event)");
    expect(frameSource).toContain('bindDocListener(selDoc, "selectionchange"');
    expect(methodSource("ReaderView", "buildDOM")).toContain("observeReaderDocument(this.contentEl, (doc)");
    expect(methodSource("ReaderView", "onClose")).toContain("this.releaseFrameDocument?.()");
    expect(methodSource("ReaderModal", "_buildDOM")).toContain("doc.addEventListener(type, handler)");
  });

  it("separates in-flow visual paint from semantic selection validation", () => {
    const rangeGuardSource = findFunction("readerRangeInsideFlow").getText(mainFile);
    const rangeGuard = new Function(`${rangeGuardSource}; return readerRangeInsideFlow;`)() as (
      view: { pager: { flow: Element } },
      range: Range,
    ) => boolean;
    document.body.innerHTML = '<div id="flow"><p>inside</p></div><p id="outside">outside</p>';
    const flow = document.querySelector("#flow");
    const inside = document.querySelector("#flow p")?.firstChild;
    const outside = document.querySelector("#outside")?.firstChild;
    if (!(flow instanceof Element) || !(inside instanceof Text) || !(outside instanceof Text)) {
      throw new Error("fixture missing");
    }
    const insideRange = document.createRange();
    insideRange.setStart(inside, 0);
    insideRange.setEnd(inside, inside.length);
    const outsideRange = document.createRange();
    outsideRange.setStart(outside, 0);
    outsideRange.setEnd(outside, outside.length);
    expect(rangeGuard({ pager: { flow } }, insideRange)).toBe(true);
    expect(rangeGuard({ pager: { flow } }, outsideRange)).toBe(false);

    const handler = findFunction("handleSelectionCheck").getText(mainFile);
    for (const className of ["ReaderView", "ReaderModal"] as const) {
      expect(methodSource(className, "_onSelectionCheck")).toContain("handleSelectionCheck(this)");
    }
    const paintAt = handler.indexOf("paintSelectionOnView(host, range)");
    const validationAt = handler.indexOf("preparePendingSelection(host, range)");
    expect(paintAt).toBeGreaterThanOrEqual(0);
    expect(validationAt).toBeGreaterThan(paintAt);
    expect(handler).toContain("clearSelectionPaint: false");
  });

  it("renders the mobile popup root and child layers without using native submenus", () => {
    const popup = findFunction("renderMobileHighlightPopup").getText(mainFile);
    expect(popup).toContain('level === "root"');
    expect(popup).toContain('level === "colors"');
    expect(popup).toContain('level === "removal"');
    expect(popup).toContain('level === "more"');
    const primary = findFunction("addMobileHighlightPrimaryActions").getText(mainFile);
    expect(primary).toContain('uiText("Highlight")');
    expect(primary).toContain('uiText("Remove")');
    expect(primary).toContain('uiText("More")');
    expect(popup).toContain('uiText("Copy text")');
    expect(popup).toContain('uiText("Copy as quote")');
    expect(popup).not.toContain('uiText("Back")');
    expect(popup).toContain('uiText("Highlight: {0}", highlightColorName(color.id))');
    const button = findFunction("mobileHighlightPopupButton").getText(mainFile);
    expect(button).toContain('createEl("button"');
    expect(button).toContain('options.colorId ? "menuitemradio" : "menuitem"');
    expect(findFunction("ensureMobileHighlightPopupController").getText(mainFile)).toContain("_obeMobileHighlightPopup");
    expect(mainSource).not.toContain("setSubmenu");
    expect(mainSource).not.toContain("addSubmenu");
  });

  it("preserves the native selection on the four external mobile popup dismissals", () => {
    const controller = findFunction("ensureMobileHighlightPopupController").getText(mainFile);
    const keyboard = findFunction("bindMobileHighlightPopupKeyboard").getText(mainFile);
    const preservingHide = "view._hideHlPopup({ clearNativeSelection: false })";

    const externalHides: ts.CallExpression[] = [];
    const collectHides = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(mainFile) === "view._hideHlPopup" && node.arguments.length) externalHides.push(node);
      ts.forEachChild(node, collectHides);
    };
    collectHides(findFunction("ensureMobileHighlightPopupController"));
    expect(externalHides).toHaveLength(3);
    for (const call of externalHides) expect(call.arguments[0].getText(mainFile)).toMatch(/clearNativeSelection:\s*false/);
    expect(controller).toContain("clearSelectionPaint: false, preservePending: true");
    expect(controller).toContain('doc?.addEventListener("pointerdown", closeOutside, true)');
    expect(controller).toContain('doc?.addEventListener("focusin", onFocusIn, true)');
    expect(controller).toContain('win?.addEventListener("blur", controller._onBlur)');
    expect(controller).toContain("hide: () => view._hideHlPopup()");
    expect(controller).toContain("close: () => view._hideHlPopup()");

    expect(keyboard.split(preservingHide).length - 1).toBe(1);
    expect(keyboard).toContain("event.key !== \"Escape\"");
    expect(keyboard.indexOf("event.stopPropagation();")).toBeLessThan(keyboard.indexOf("view._hideHlPopup();"));
    expect(keyboard).toContain("if (!active || !pop.contains(active)) view._hideHlPopup({ clearNativeSelection: false });");

    const hideSource = findFunction("hidePopupImpl").getText(mainFile);
    expect(hideSource).toContain("{ clearNativeSelection = true, clearSelectionPaint = true, preservePending = false } = {}");
    for (const className of ["ReaderView", "ReaderModal"] as const) {
      expect(methodSource(className, "_hideHlPopup")).toContain("hidePopupImpl(this");
    }
  });

  it("keeps mobile popup geometry and states scoped to the mobile layers", () => {
    const start = stylesSource.indexOf(".obe-hl-popup.obe-hl-popup-mobile");
    const end = stylesSource.indexOf(".obe-title-modal", start);
    if (start < 0 || end < 0) throw new Error("mobile popup styles missing");
    const mobileStyles = stylesSource.slice(start, end);

    expect(mobileStyles).toContain("--obe-hl-mobile-surface:var(--obe-ui, var(--background-primary));");
    expect(mobileStyles).toContain("--obe-hl-mobile-text:var(--obe-text, var(--text-normal));");
    expect(mobileStyles).toContain("--obe-hl-mobile-border:var(--obe-border, var(--background-modifier-border));");
    expect(mobileStyles).toContain("--obe-hl-mobile-accent:var(--obe-accent, var(--interactive-accent));");
    expect(mobileStyles).toContain("background:var(--obe-hl-mobile-surface);");
    expect(mobileStyles).toContain("border-color:var(--obe-hl-mobile-border);");
    expect(mobileStyles).toContain("padding:6px;");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-root");
    expect(mobileStyles).toContain("flex-direction:row");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-root .obe-hl-mobile-action-label { display:none; }");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-more,");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-removal");
    expect(mobileStyles).toContain("width:44px;");
    expect(mobileStyles).toContain("height:44px;");
    expect(mobileStyles).toContain("flex:0 0 44px;");
    expect(mobileStyles).toContain("width:20px;");
    expect(mobileStyles).toContain("height:20px;");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action {");
    expect(mobileStyles).toContain("appearance:none!important;");
    expect(mobileStyles).toContain("-webkit-appearance:none!important;");
    expect(mobileStyles).toContain("border:0!important;");
    expect(mobileStyles).toContain("background:transparent!important;");
    expect(mobileStyles).toContain("box-shadow:none!important;");
    expect(mobileStyles).toContain("color:var(--obe-hl-mobile-text)!important;");
    expect(mobileStyles).not.toContain("button");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action:hover");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action:active");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action:focus-visible:not(:active)");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action.is-warning");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-colors .obe-hl-mobile-color-option:not(.is-checked):hover:not(:active)");
    expect(mobileStyles).toContain("color:var(--text-error, #e5484d)!important;");
    expect(mobileStyles).toContain(".obe-hl-mobile-color-option.is-checked {");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-colors .obe-hl-mobile-color-option.is-checked");
    expect(mobileStyles).toContain("background:color-mix(in srgb, var(--obe-hl-mobile-accent) 12%, transparent)!important;");
    expect(mobileStyles).toContain(".obe-hl-mobile-color-option.is-checked .obe-hl-mobile-color-dot");
    expect(mobileStyles).toContain("box-shadow:inset 0 0 0 3px var(--obe-hl-mobile-surface), 0 0 0 2px var(--obe-hl-mobile-accent)!important;");
    expect(mobileStyles).toContain(".obe-hl-mobile-separator");

    const colorHover = mobileStyles.indexOf(".obe-hl-mobile-action:hover");
    const colorNeutral = mobileStyles.indexOf(".obe-hl-mobile-panel-colors .obe-hl-mobile-color-option");
    const colorChecked = mobileStyles.indexOf(".obe-hl-mobile-color-option.is-checked");
    expect(colorNeutral).toBeGreaterThan(colorHover);
    expect(colorNeutral).toBeLessThan(colorChecked);
    expect(mobileStyles.slice(colorNeutral, colorChecked)).toContain("background:transparent!important;");
    expect(mobileStyles).toContain("appearance:none!important;");
    expect(mobileStyles).toContain("-webkit-appearance:none!important;");
    expect(mobileStyles).toContain("border:0!important;");
    expect(mobileStyles).toContain("box-shadow:none!important;");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-colors .obe-hl-mobile-color-option:focus");
    expect(mobileStyles).toContain("outline:none!important;");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-colors .obe-hl-mobile-color-option:active");
    expect(mobileStyles).toContain("background:color-mix(in srgb, var(--obe-hl-mobile-text) 12%, transparent)!important;");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-more > .obe-hl-mobile-action:focus:not(:active)");
    expect(mobileStyles).toContain(".obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-panel-removal > .obe-hl-mobile-action:focus:not(:active)");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-more > .obe-hl-mobile-action:hover:not(:active)");
    expect(mobileStyles).toContain(".obe-hl-mobile-panel-removal > .obe-hl-mobile-action:hover:not(:active)");
    expect(mobileStyles).not.toContain("backdrop-filter");

    const renderer = findFunction("renderMobileHighlightPopup").getText(mainFile);
    expect(renderer).toContain("const active = docOf(pop)?.activeElement;");
    expect(renderer).toContain("if (active && pop.contains(active) && typeof active.blur === \"function\") active.blur();");

  });

  it("keeps reader overlay theme CSS scoped and compatible with host fallbacks", () => {
    for (const token of ["--obe-bg", "--obe-text", "--obe-ui", "--obe-border", "--obe-accent", "--obe-muted"]) {
      expect(stylesSource).toContain(`var(${token}`);
    }
    expect(stylesSource).toContain(".obe-title-modal");
    expect(stylesSource).toContain(".obe-title-modal .obe-cmt-input");
    expect(stylesSource).toContain(".obe-confirm-modal");
    expect(stylesSource).toContain("--modal-background: var(--obe-bg, var(--background-primary));");
    expect(stylesSource).toContain("background: var(--obe-ui, var(--background-primary));");
    expect(stylesSource).toContain("color: var(--obe-text, var(--text-normal));");
    expect(stylesSource).not.toContain(":root { --obe-bg");
  });

  it("cleans mobile popup state before reflow and guards mutations by target identity", () => {
    const transient = findFunction("mobileHighlightPopupSelectionIsTransient").getText(mainFile);
    expect(transient).toContain("selection.isCollapsed");
    const target = findFunction("mobileHighlightPopupSelectionIsCurrent").getText(mainFile);
    expect(target).toContain("mobileSelectionCurrent(");
    expect(target).toContain("preparePendingSelection(view, range)");
    expect(target).toContain("matches: pendingSelectionMatches");

    const mutation = findFunction("readerMutationState").getText(mainFile);
    const current = findFunction("readerMutationIsCurrent").getText(mainFile);
    expect(mutation).toContain("editId");
    expect(mutation).toContain("selectionToken");
    expect(current).toContain("!state.editId || !view._editHlId || view._editHlId === state.editId");
    expect(current).toContain("!state.selectionToken || !view._pendingSel || view._pendingSel.selectionToken === state.selectionToken");
    expect(findFunction("removeHighlightForView").getText(mainFile)).toContain("mutateV3OriginalHighlight(view, annotationId");
    expect(findFunction("removeNoteForView").getText(mainFile)).toContain('mutateV3OriginalHighlight(view, annotationId, "remove-note"');

    expect(methodSource("ReaderView", "repaginate")).toContain("reflowV3OriginalReader(this)");
    expect(methodSource("ReaderModal", "_repaginate")).toContain("reflowV3OriginalReader(this)");
    const reflow = findFunction("reflowV3OriginalReader").getText(mainFile);
    expect(reflow.indexOf("reader._hideHlPopup()")).toBeGreaterThanOrEqual(0);
    expect(reflow.indexOf("reader._hideHlPopup()"))
      .toBeLessThan(reflow.indexOf("buildV3ReaderPages("));
    const handler = findFunction("handleSelectionCheck").getText(mainFile);
    for (const className of ["ReaderView", "ReaderModal"] as const) {
      expect(methodSource(className, "_onSelectionCheck")).toContain("handleSelectionCheck(this)");
    }
    expect(handler).toContain("mobileHighlightPopupSelectionIsCurrent(host)");
    expect(handler).toContain("mobileHighlightPopupSelectionIsTransient(host)");
    expect(handler).toContain("host._mobileHlPopupAction");
    expect(handler).toContain("host._selectionMenu");
  });

  it("releases stale selections before a non-selection horizontal swipe", () => {
    expect(mainSource).toContain("function selectionContainsPoint");
    expect(methodSource("ReaderView", "buildDOM")).toContain("createReaderFrame(");
    expect(methodSource("ReaderModal", "_buildDOM")).toContain("createReaderFrame(");
    expect(findFunction("createReaderFrame").getText(mainFile)).toContain("bindTouchNavigation(host, area, onNav)");
    const touchNav = findFunction("bindTouchNavigation").getText(mainFile);
    expect(touchNav).toContain("selectionContainsPoint(selection, x, y)");
    expect(touchNav).toContain("dismiss: () => host._hideHlPopup()");
    expect(touchNav).toContain("host._selectionGestureActive");
    expect(touchNav).toMatch(/clearTimeout\(host\._selTimer\);\s*clearReaderSelection\(host\);/);
  });
});
