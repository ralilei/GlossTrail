import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEpubImageViewer, type EpubImageViewer } from "../src/epub-image-viewer";
const owners: EpubImageViewer[] = [];
afterEach(() => { for (const owner of owners.splice(0)) owner.dispose(); document.body.replaceChildren(); vi.restoreAllMocks(); });
const raster = "data:image/png;base64,iVBORw0KGgo=";
function fixture(naturalWidth = 1600, naturalHeight = 1000, viewportWidth = 800, viewportHeight = 600) {
  const root = document.createElement("section"), original = document.createElement("img"), trigger = document.createElement("button");
  original.src = raster; original.alt = "Book illustration";
  Object.defineProperties(original, { naturalWidth: { value: naturalWidth }, naturalHeight: { value: naturalHeight } });
  root.tabIndex = -1; root.append(original, trigger); document.body.append(root);
  let current = true;
  const closed = vi.fn(), ui = createEpubImageViewer({ root, image: original, isCurrent: () => current,
    uiText: key => key, icon: (element, name) => { element.dataset.icon = name; }, onClosed: closed });
  owners.push(ui);
  const viewport = ui.element.querySelector<HTMLElement>(".obe-epub-image-viewport")!, panel = ui.element.querySelector<HTMLElement>(".obe-epub-image-panel")!, picture = ui.element.querySelector<HTMLImageElement>(".obe-epub-image-picture")!;
  let width = viewportWidth, height = viewportHeight;
  Object.defineProperties(viewport, { clientWidth: { get: () => width }, clientHeight: { get: () => height },
    getBoundingClientRect: { value: () => ({ left: 50, top: 100, width, height }) } });
  const button = (action: string) => ui.element.querySelector<HTMLButtonElement>(`[data-image-action="${action}"]`)!;
  trigger.focus(); expect(ui.show(trigger)).toBe(true);
  return { root, original, trigger, ui, panel, viewport, picture, button, closed,
    tools: ui.element.querySelector<HTMLElement>(".obe-epub-image-tools")!,
    scale: () => Number(panel.dataset.scale), stale: () => { current = false; }, resize: (w: number, h: number) => { width = w; height = h; } };
}
function pointer(viewport: HTMLElement, type: string, id: number, x: number, y: number, extra: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: id, pointerType: "touch", button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y, ...extra }); viewport.dispatchEvent(event); return event;
}
function key(target: HTMLElement, key: string, shiftKey = false) { target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })); }
function trailingClick(target: HTMLElement) { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); }

describe("V3 root-local EPUB image viewer", () => {
  it("fills only the Reader root with aligned upper-left mode and upper-right Close without an input-blocking toolbar", () => {
    const css = readFileSync("styles.css", "utf8");
    const shield = css.match(/\.obe-epub-image-viewer\s*\{([^}]*)\}/)?.[1] || "";
    const frame = css.match(/\.obe-epub-image-panel\s*\{([^}]*)\}/)?.[1] || "";
    const tools = css.match(/\.obe-epub-image-tools\s*\{([^}]*)\}/)?.[1] || "";
    const viewport = css.match(/\.obe-epub-image-viewport\s*\{([^}]*)\}/)?.[1] || "";
    expect(shield).toContain("position:absolute"); expect(shield).toContain("inset:0"); expect(shield).toContain("background:transparent");
    expect(frame).toContain("position:absolute"); expect(frame).toContain("inset:0");
    expect(frame).toContain("border:0"); expect(frame).toContain("border-radius:0");
    expect(frame).not.toContain("position:fixed"); expect(frame).not.toContain("100vw");
    expect(tools).toContain("position:absolute"); expect(tools).toContain("var(--obe-reader-safe-top,0px)");
    expect(tools).toContain("left:max(8px,var(--obe-reader-control-edge,4px))");
    expect(tools).toContain("right:max(8px,var(--obe-reader-control-edge,4px))");
    expect(tools).toContain("align-items:center"); expect(tools).toContain("justify-content:space-between");
    // Spanning the root must not steal taps or pan starts between the two icons.
    expect(tools).toContain("pointer-events:none");
    const action = css.match(/\.obe-epub-image-viewer button\.obe-epub-image-action\s*\{([^}]*)\}/)?.[1] || "";
    expect(action).toContain("pointer-events:auto"); expect(action).toContain("width:44px");
    expect(viewport).toContain("position:absolute"); expect(viewport).toContain("inset:0");
  });

  it("owns only its root and restores its background/focus without navigation or saving", () => {
    const f = fixture();
    expect(f.ui.element.parentElement).toBe(f.root); expect(f.ui.element.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(f.ui.element.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Image viewer");
    expect(f.ui.element.querySelector("h1,h2,.obe-epub-image-title")).toBeNull();
    expect(f.original.hasAttribute("inert")).toBe(true); expect(f.picture.alt).toBe("Book illustration");
    expect(f.ui.element.querySelectorAll("button")).toHaveLength(2);
    expect(f.button("mode").textContent).toBe("");
    expect(f.button("mode").getAttribute("aria-label")).toBe("Actual image size");
    expect(f.button("mode").title).toBe("Actual image size");
    expect(f.ui.element.querySelector(".obe-epub-image-toggle-label")).toBeNull();
    expect(f.button("close").getAttribute("aria-label")).toBe("Close image viewer");
    expect(f.ui.requestClose()).toBe(true); expect(f.original.hasAttribute("inert")).toBe(false); expect(document.activeElement).toBe(f.trigger);
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.original.getAttribute("src")).toBe(raster);
  });
  it("fits the full local viewport, toggles native size, and preserves the center while zooming", () => {
    const f = fixture();
    expect(f.scale()).toBeCloseTo(.5); expect(f.picture.style.width).toBe("800px"); expect(f.picture.style.height).toBe("500px");
    expect(f.viewport.scrollLeft).toBe(0); f.button("mode").click(); expect(f.scale()).toBe(1); expect(f.panel.dataset.mode).toBe("actual");
    expect(f.button("mode").textContent).toBe(""); expect(f.button("mode").getAttribute("aria-label")).toBe("Fit image");
    expect(f.button("mode").title).toBe("Fit image");
    expect(f.viewport.scrollLeft).toBeCloseTo(400); expect(f.viewport.scrollTop).toBeCloseTo(200);
    key(f.viewport, "+"); expect(f.scale()).toBe(1.25); expect(f.viewport.scrollLeft).toBeCloseTo(600); expect(f.viewport.scrollTop).toBeCloseTo(325);
    key(f.viewport, "-"); expect(f.scale()).toBe(1); f.button("mode").click(); expect(f.scale()).toBeCloseTo(.5); expect(f.viewport.scrollLeft).toBe(0);
  });
  it.each([{ width: 360, height: 600, fit: .225 }, { width: 1200, height: 700, fit: .7 }])(
    "measures a narrow or wide Reader-local image viewport", ({ width, height, fit }) => {
      const f = fixture(1600, 1000, width, height);
      expect(f.ui.element.parentElement).toBe(f.root); expect(f.scale()).toBeCloseTo(fit, 2);
      expect(f.picture.style.width).toBe(`${1600 * fit}px`);
    },
  );
  it("does not enlarge a small image in fit mode and enforces real zoom bounds", () => {
    const f = fixture(100, 50); expect(f.scale()).toBe(1); expect(f.picture.style.width).toBe("100px");
    for (let i = 0; i < 30; i++) key(f.viewport, "+");
    expect(f.scale()).toBe(8); expect(f.button("mode").disabled).toBe(false);
    for (let i = 0; i < 50; i++) key(f.viewport, "-");
    expect(f.scale()).toBeCloseTo(.1);
  });
  it("pans only inside the viewport and does not dispatch the drag to the Reader", () => {
    const f = fixture(); f.button("mode").click(); const outside = vi.fn(); f.root.addEventListener("pointermove", outside);
    pointer(f.viewport, "pointerdown", 1, 350, 350); const event = pointer(f.viewport, "pointermove", 1, 290, 300);
    expect(f.viewport.scrollLeft).toBeCloseTo(460); expect(f.viewport.scrollTop).toBeCloseTo(250); expect(event.defaultPrevented).toBe(true); expect(outside).not.toHaveBeenCalled();
    pointer(f.viewport, "pointerup", 1, 290, 300);
  });
  it("pinches continuously around the image point and transitions to one-finger pan without a jump", () => {
    const f = fixture(); pointer(f.viewport, "pointerdown", 1, 250, 300); pointer(f.viewport, "pointerdown", 2, 450, 300);
    pointer(f.viewport, "pointermove", 2, 650, 300); expect(f.scale()).toBeCloseTo(1);
    const left = f.viewport.scrollLeft; pointer(f.viewport, "pointerup", 2, 650, 300); pointer(f.viewport, "pointermove", 1, 240, 300);
    expect(f.viewport.scrollLeft).toBeCloseTo(left + 10); pointer(f.viewport, "pointerup", 1, 240, 300);
  });
  it.each(["pointercancel", "lostpointercapture"])("cancels %s without later turning it into another gesture", type => {
    const f = fixture(); pointer(f.viewport, "pointerdown", 1, 250, 300); pointer(f.viewport, "pointerdown", 2, 450, 300);
    pointer(f.viewport, type, 1, 250, 300); pointer(f.viewport, "pointermove", 2, 650, 300);
    expect(f.scale()).toBeCloseTo(.5); expect(f.closed).not.toHaveBeenCalled();
  });
  it("does not resume a rejected third-pointer gesture until every pointer has ended", () => {
    const f = fixture(); pointer(f.viewport, "pointerdown", 1, 250, 300); pointer(f.viewport, "pointerdown", 2, 450, 300); pointer(f.viewport, "pointerdown", 3, 550, 300);
    pointer(f.viewport, "pointerup", 3, 550, 300); pointer(f.viewport, "pointermove", 2, 650, 300); expect(f.scale()).toBeCloseTo(.5);
    pointer(f.viewport, "pointerup", 2, 650, 300); pointer(f.viewport, "pointerup", 1, 250, 300);
    pointer(f.viewport, "pointerdown", 4, 250, 300); pointer(f.viewport, "pointerdown", 5, 450, 300); pointer(f.viewport, "pointermove", 5, 650, 300); expect(f.scale()).toBeCloseTo(1);
  });
  it("toggles floating controls once per completed tap, suppressing its compatibility click and Reader bubbling", () => {
    const f = fixture(), outside = vi.fn(); f.root.addEventListener("click", outside);
    pointer(f.viewport, "pointerdown", 1, 250, 300); pointer(f.viewport, "pointerup", 1, 251, 301);
    expect(f.tools.hidden).toBe(true); expect(f.tools.inert).toBe(true);
    trailingClick(f.picture); expect(f.tools.hidden).toBe(true);
    pointer(f.viewport, "pointerdown", 2, 250, 300); pointer(f.viewport, "pointerup", 2, 250, 300);
    expect(f.tools.hidden).toBe(false); expect(f.tools.inert).toBe(false);
    trailingClick(f.picture); expect(f.tools.hidden).toBe(false); expect(outside).not.toHaveBeenCalled();
  });
  it("distinguishes a zero-detail pointer compatibility click from assistive activation", () => {
    const f = fixture(); pointer(f.viewport, "pointerdown", 1, 250, 300); pointer(f.viewport, "pointerup", 1, 250, 300);
    const tail = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(tail, "pointerId", { value: 1 }); f.picture.dispatchEvent(tail);
    expect(f.tools.hidden).toBe(true);
    const assistive = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(assistive, "pointerId", { value: -1 }); f.picture.dispatchEvent(assistive);
    expect(f.tools.hidden).toBe(false);
  });
  it("supports click-only image activation and excludes hidden actions from focus and Tab", () => {
    const f = fixture(); expect(document.activeElement).toBe(f.button("close"));
    f.picture.click(); expect(f.tools.hidden).toBe(true); expect(document.activeElement).toBe(f.viewport);
    key(f.viewport, "Tab"); expect(document.activeElement).toBe(f.viewport);
    key(f.viewport, "Tab", true); expect(document.activeElement).toBe(f.viewport);
    const scale = f.scale(); f.button("mode").click(); expect(f.scale()).toBe(scale);
    f.picture.click(); expect(f.tools.hidden).toBe(false);
    key(f.viewport, "Tab"); expect(document.activeElement).toBe(f.button("mode"));
    key(f.viewport, "Escape"); expect(f.closed).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(f.trigger);
  });
  it.each(["pan", "pinch", "pointercancel", "lostpointercapture", "third-pointer", "mouse-release"])(
    "does not toggle controls or leak a trailing click after %s", kind => {
      const f = fixture(), outside = vi.fn(); f.root.addEventListener("click", outside);
      pointer(f.viewport, "pointerdown", 1, 250, 300);
      if (kind === "pan") pointer(f.viewport, "pointermove", 1, 200, 300);
      else if (kind === "pinch" || kind === "third-pointer") {
        pointer(f.viewport, "pointerdown", 2, 450, 300);
        if (kind === "third-pointer") { pointer(f.viewport, "pointerdown", 3, 550, 300); pointer(f.viewport, "pointerup", 3, 550, 300); }
        else pointer(f.viewport, "pointermove", 2, 500, 300);
        pointer(f.viewport, "pointerup", 2, 500, 300);
      } else if (kind === "mouse-release") pointer(f.viewport, "pointermove", 1, 250, 300, { pointerType: "mouse", buttons: 0 });
      else pointer(f.viewport, kind, 1, 250, 300);
      pointer(f.viewport, "pointerup", 1, 250, 300); trailingClick(f.picture);
      expect(f.tools.hidden).toBe(false); expect(f.closed).not.toHaveBeenCalled(); expect(outside).not.toHaveBeenCalled();
    },
  );
  it("does not treat movement away and back as a tap", () => {
    const f = fixture(); pointer(f.viewport, "pointerdown", 1, 250, 300);
    pointer(f.viewport, "pointermove", 1, 200, 300); pointer(f.viewport, "pointermove", 1, 250, 300);
    pointer(f.viewport, "pointerup", 1, 250, 300); trailingClick(f.picture); expect(f.tools.hidden).toBe(false);
  });
  it("keeps keyboard focus in the layer, supports zoom/pan keys, and closes on Escape", () => {
    const f = fixture(); f.viewport.focus(); key(f.viewport, "Tab"); expect(document.activeElement).toBe(f.button("mode"));
    key(f.button("mode"), "Tab", true); expect(document.activeElement).toBe(f.viewport);
    key(f.viewport, "1"); expect(f.scale()).toBe(1); const left = f.viewport.scrollLeft; key(f.viewport, "ArrowRight"); expect(f.viewport.scrollLeft).toBe(left + 40);
    key(f.viewport, "Escape"); expect(f.closed).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(f.trigger);
  });
  it("does not trust source size attributes or update a new owner from a late load", () => {
    const f = fixture(0, 0); f.original.setAttribute("width", "1000"); f.original.setAttribute("height", "500");
    expect(f.panel.dataset.ready).toBe("false"); expect(f.button("mode").disabled).toBe(true);
    f.stale(); Object.defineProperties(f.picture, { naturalWidth: { value: 1000 }, naturalHeight: { value: 500 } }); f.picture.dispatchEvent(new Event("load"));
    expect(f.panel.dataset.ready).toBe("false"); expect(f.closed).not.toHaveBeenCalled();
  });
  it("does not toggle or refocus a newer owner from stale pointer or click events", () => {
    const old = fixture(); pointer(old.viewport, "pointerdown", 1, 250, 300);
    const newer = fixture(); old.stale();
    pointer(old.viewport, "pointerup", 1, 250, 300); old.picture.click();
    expect(old.tools.hidden).toBe(false); expect(newer.tools.hidden).toBe(false);
    expect(document.activeElement).toBe(newer.button("close")); expect(old.closed).not.toHaveBeenCalled(); expect(newer.closed).not.toHaveBeenCalled();
  });
  it("shows a decode failure without fabricating a successful image or changing its source", () => {
    const f = fixture(0, 0); f.picture.dispatchEvent(new Event("error"));
    expect(f.ui.element.querySelector('[role="alert"]')?.textContent).toBe("Image unavailable"); expect(f.button("mode").disabled).toBe(true);
    expect(f.ui.requestClose()).toBe(true); expect(f.original.src).toBe(raster);
  });
  it("reveals Close on a late decode error even when the image controls were hidden", () => {
    const f = fixture(); f.picture.click(); expect(f.tools.hidden).toBe(true);
    f.picture.dispatchEvent(new Event("error")); expect(f.tools.hidden).toBe(false); expect(f.tools.inert).toBe(false);
    expect(f.button("mode").disabled).toBe(true); f.button("close").click(); expect(f.closed).toHaveBeenCalledOnce();
  });
  it("rejects a remote currentSrc without ever assigning it to the viewer image", () => {
    const root = document.createElement("div"), original = document.createElement("img"); original.src = raster;
    Object.defineProperty(original, "currentSrc", { value: "https://example.invalid/image.png" }); root.append(original); document.body.append(root);
    const ui = createEpubImageViewer({ root, image: original, isCurrent: () => true, uiText: key => key, icon: () => {} }); owners.push(ui); ui.show();
    expect(ui.element.querySelector("img")?.hasAttribute("src")).toBe(false); expect(ui.element.querySelector('[role="alert"]')?.textContent).toBe("Image unavailable");
  });
  it("disposes owned listeners/capture and does not refocus or close a newer owner", () => {
    const f = fixture(), remove = vi.spyOn(window, "removeEventListener"); f.button("mode").click(); pointer(f.viewport, "pointerdown", 1, 200, 200);
    f.stale(); f.ui.dispose(); const width = f.picture.style.width; pointer(f.viewport, "pointermove", 1, 20, 20); f.picture.dispatchEvent(new Event("load"));
    expect(f.picture.style.width).toBe(width); expect(f.ui.element.isConnected).toBe(false); expect(f.original.hasAttribute("inert")).toBe(false); expect(f.closed).not.toHaveBeenCalled();
    expect(remove.mock.calls.some(call => call[0] === "blur")).toBe(true);
  });
});
