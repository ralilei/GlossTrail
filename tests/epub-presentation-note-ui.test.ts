import { afterEach, describe, expect, it, vi } from "vitest";
import { createEpubNotePreviewUi, type EpubNotePreviewUi } from "../src/epub-presentation-note-ui";
const owners: EpubNotePreviewUi[] = [];
afterEach(() => { for (const owner of owners.splice(0)) owner.dispose(); document.body.replaceChildren(); });
function fixture(width = 1200, show = true) {
  const root = document.createElement("div"), original = document.createElement("aside"), trigger = document.createElement("button");
  original.innerHTML = '<p id="original-note">Original <strong>safe note</strong></p>';
  root.append(original, trigger); document.body.append(root);
  Object.defineProperty(root, "getBoundingClientRect", { value: () => ({ width, height: 800 }) });
  const token = `er-${"b".repeat(32)}-1`, navigate = vi.fn(async (_token: string) => true), close = vi.fn(); let current = true;
  const preferences = vi.fn(() => ({ fontFamily: "lora" }));
  const ui = createEpubNotePreviewUi({ root, target: { element: original, token, label: "1" }, getPreferences: preferences,
    isCurrent: () => current, uiText: key => key, icon: (element, name) => { element.dataset.icon = name; }, navigate, onClosed: close });
  owners.push(ui); if (show) ui.show(trigger);
  return { root, original, trigger, preferences, token, navigate, close, ui, stale: () => { current = false; } };
}
const settled = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
describe("read-only EPUB note preview", () => {
  it("does not measure or paint preferences before the first show", () => {
    const f = fixture(1200, false);
    const go = f.ui.panel.querySelector<HTMLButtonElement>(".obe-epub-note-go")!;
    expect(f.ui.element.hidden).toBe(true);
    expect(f.preferences).not.toHaveBeenCalled();
    expect(go.hasAttribute("aria-disabled")).toBe(false);
    expect(f.ui.show(f.trigger)).toBe(true);
    expect(f.preferences).toHaveBeenCalledOnce();
    expect(go.disabled).toBe(false);
  });

  it.each([false, true])("wraps Tab from a non-action within the panel (shift=%s)", shiftKey => {
    const f = fixture(), status = f.ui.panel.querySelector<HTMLElement>(".obe-epub-note-status")!;
    status.tabIndex = -1; status.focus();
    expect(document.activeElement).toBe(status);
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    status.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(f.ui.panel.querySelector(shiftKey ? ".obe-epub-note-go" : ".obe-epub-note-close"));
  });

  it("uses the existing shell, keeps original content and identity in place, and closes without navigation or saving", () => {
    const f = fixture(); expect(f.ui.element.parentElement).toBe(f.root); expect(f.ui.panel.dataset.surface).toBe("panel");
    expect(f.original.querySelector("#original-note")?.textContent).toBe("Original safe note");
    expect(f.ui.element.querySelector("[id=original-note]")).toBeNull(); expect(f.ui.element.querySelector("textarea")).toBeNull();
    expect(f.ui.element.querySelector(".obe-epub-note-copy")?.textContent).toBe("Original safe note");
    expect(f.original.hasAttribute("inert")).toBe(true);
    expect(f.ui.requestClose()).toBe(true); expect(f.navigate).not.toHaveBeenCalled(); expect(f.close).toHaveBeenCalledOnce();
    expect(f.original.hasAttribute("inert")).toBe(false); expect(document.activeElement).toBe(f.trigger);
  });
  it("uses a root-width sheet, fixes the header/footer outside the scrolling body, and keeps book fonts out of UI", () => {
    const f = fixture(390), body = f.ui.panel.querySelector(".obe-epub-note-body")!;
    expect(f.ui.panel.classList.contains("obe-reader-sheet")).toBe(true); expect(f.ui.panel.dataset.surface).toBe("sheet");
    expect(body.contains(f.ui.panel.querySelector("header"))).toBe(false); expect(body.contains(f.ui.panel.querySelector("footer"))).toBe(false);
    expect(f.ui.element.querySelector<HTMLElement>(".obe-epub-note-copy")?.style.fontFamily).toContain("Lora");
    expect(f.ui.element.querySelector<HTMLElement>("header")?.style.fontFamily).toBe("");
  });
  it.each([130, 180])("dismisses a settled 517px read-only note through a %spx mouse header intent without navigation", distance => {
    const f = fixture(517), title = f.ui.panel.querySelector<HTMLElement>("header h2")!;
    const original = f.original.outerHTML;
    const pointer = (type: string, target: EventTarget, y: number, buttons = 1) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: type === "pointermove" ? -1 : 0,
        buttons, clientX: 400, clientY: y }); target.dispatchEvent(event); return event;
    };
    pointer("pointerdown", title, 170); pointer("pointermove", document, 180);
    expect(f.ui.panel.classList.contains("obe-reader-sheet-dragging")).toBe(true);
    pointer("pointermove", document, 170 + distance);
    expect(f.ui.panel.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe(`${distance}px`);
    pointer("pointerup", document, 170 + distance, 0);
    expect(f.close).toHaveBeenCalledOnce(); expect(f.ui.element.hidden).toBe(true);
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.original.textContent).toBe("Original safe note");
    expect(f.original.outerHTML).toBe(original.replace(' inert=""', ""));
  });
  it("follows the existing navigation callback only on explicit go, closing only after real success", async () => {
    const f = fixture(); let finish!: (success: boolean) => void;
    f.navigate.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    f.ui.element.querySelector<HTMLButtonElement>(".obe-epub-note-go")!.click();
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(f.token); expect(f.ui.requestClose()).toBe(false); finish(true); await settled();
    expect(f.close).toHaveBeenCalledOnce(); expect(f.ui.element.hidden).toBe(true);
  });
  it("retains the layer and exposes a real failure rather than navigating to a guessed location", async () => {
    const f = fixture(); f.navigate.mockResolvedValueOnce(false);
    f.ui.element.querySelector<HTMLButtonElement>(".obe-epub-note-go")!.click(); await settled();
    expect(f.ui.element.hidden).toBe(false); expect(f.ui.element.querySelector('[role="alert"]')?.textContent).toContain("Could not open");
    expect(f.close).not.toHaveBeenCalled(); expect(f.ui.requestClose()).toBe(true);
  });
  it("does not close, refocus or mutate a newer owner when an old navigation settles", async () => {
    const f = fixture(); let finish!: (success: boolean) => void;
    f.navigate.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    f.ui.element.querySelector<HTMLButtonElement>(".obe-epub-note-go")!.click(); f.stale(); f.ui.dispose(); finish(true); await settled();
    expect(f.close).not.toHaveBeenCalled(); expect(f.original.hasAttribute("inert")).toBe(false);
  });
  it("disables go when the original target disappears instead of pretending a location is valid", () => {
    const f = fixture(); f.original.remove(); f.ui.refresh();
    expect(f.ui.element.querySelector<HTMLButtonElement>(".obe-epub-note-go")?.disabled).toBe(true);
    expect(f.ui.element.querySelector('[role="alert"]')?.textContent).toContain("no longer available"); expect(f.navigate).not.toHaveBeenCalled();
  });
});
