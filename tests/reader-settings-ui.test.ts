import { afterEach, describe, expect, it, vi } from "vitest";
import { createReaderSettingsUi, type ReaderSettingsUi } from "../src/reader-settings-ui";
import type { ReaderPreferencePatch } from "../src/reader-settings";

const owners: ReaderSettingsUi[] = [];
afterEach(() => { for (const ui of owners.splice(0)) ui.dispose(); document.body.replaceChildren(); vi.restoreAllMocks(); });
function fixture(width = 1000) {
  const root = document.createElement("div"), background = document.createElement("main"), trigger = document.createElement("button");
  root.className = "obe-reader-v2"; root.append(background, trigger); document.body.append(root);
  Object.defineProperty(root, "getBoundingClientRect", { value: () => ({ width }) });
  const prefs: Record<string, unknown> = { fontSize: 18, lineHeight: 1.8, columns: "2", navMode: "buttons", timerEnabled: true, dailyGoalMin: 35 };
  let current = true;
  const apply = vi.fn(async (patch: Readonly<ReaderPreferencePatch>) => { Object.assign(prefs, patch); });
  const closed = vi.fn(), layoutState = { actualColumns: 1 as const, pageReady: true, widthMatchesAuto: false };
  const ui = createReaderSettingsUi({ root, getPreferences: () => prefs, applyPreferences: apply,
    getLayoutState: () => layoutState, isCurrent: () => current,
    uiText: key => key, icon: (element, name) => { element.dataset.icon = name; }, onClosed: closed });
  owners.push(ui); trigger.focus(); expect(ui.show(trigger)).toBe(true);
  const button = (selector: string) => ui.element.querySelector<HTMLButtonElement>(selector)!;
  const pick = (key: string, value: string) => button(`[data-setting="${key}"][data-value="${value}"]`);
  return { layoutState, ui, root, background, trigger, prefs, apply, closed, button, pick, stale: () => { current = false; } };
}
function key(target: HTMLElement, value: string, shiftKey = false) { target.dispatchEvent(new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true })); }

describe("Reader settings panel", () => {
  it("mounts in the Reader root, uses native buttons, and isolates its background until actual close", () => {
    const f = fixture();
    expect(f.ui.element.parentElement).toBe(f.root); expect(f.ui.panel.getAttribute("aria-modal")).toBe("true");
    expect(f.background.hasAttribute("inert")).toBe(true);
    expect(f.ui.panel.dataset.surface).toBe("panel"); expect(f.ui.panel.querySelector("[data-icon=check]")).not.toBeNull();
    expect(f.ui.element.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(f.ui.element.querySelector('[data-setting="navMode"]')).toBeNull();
    expect(f.ui.element.querySelector('[data-setting="timerEnabled"], [data-tab="reading"], .obe-reader-settings-study-tools')).toBeNull();
    expect(f.ui.requestClose()).toBe(true); expect(f.background.hasAttribute("inert")).toBe(false); expect(document.activeElement).toBe(f.trigger);
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.apply).not.toHaveBeenCalled();
  });
  it("uses root width for the sheet and keeps header and tabs outside the only main scroll body", () => {
    const f = fixture(390), body = f.ui.panel.querySelector(".obe-reader-settings-body")!;
    expect(f.ui.panel.dataset.surface).toBe("sheet"); expect(f.ui.panel.classList.contains("obe-reader-sheet")).toBe(true);
    expect(body.contains(f.ui.panel.querySelector("header"))).toBe(false); expect(body.contains(f.ui.panel.querySelector('[role="tablist"]'))).toBe(false);
    expect(f.ui.element.querySelector(".obe-reader-settings-preview")?.hasAttribute("hidden")).toBe(false);
    const toggle = f.button(".obe-reader-settings-preview-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(f.ui.panel.querySelector("h2")?.textContent).toBe("Theme and settings");
    expect(toggle.firstElementChild?.textContent).toBe("Book text preview");
    expect(toggle.firstElementChild?.nextElementSibling?.matches('[data-icon="chevron-right"][aria-hidden="true"]')).toBe(true);
    expect(toggle.lastElementChild?.textContent).toBe("18 px · 1.8");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(f.ui.element.querySelector(".obe-reader-settings-preview")?.hasAttribute("hidden")).toBe(true);
    expect(f.ui.element.querySelector(".obe-reader-settings-preview-copy strong")).not.toBeNull();
    expect(f.ui.element.querySelector(".obe-reader-settings-preview-copy em")).not.toBeNull();
    expect(f.ui.element.querySelector(".obe-reader-settings-preview-copy sup")).not.toBeNull();
    expect(f.ui.element.querySelector(".obe-reader-settings-header")?.getAttribute("style")).toBeNull();
  });
  it.each([130, 145, 180])("dismisses a settled 517px settings sheet through a %spx mouse header intent without saving", distance => {
    const f = fixture(517), title = f.ui.panel.querySelector<HTMLElement>("header h2")!;
    const before = JSON.stringify(f.prefs);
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
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.ui.element.hidden).toBe(true);
    expect(f.ui.panel.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
    expect(f.apply).not.toHaveBeenCalled(); expect(JSON.stringify(f.prefs)).toBe(before);
  });
  it("implements roving tabs, hides inactive panels, and preserves per-tab scroll without writes", () => {
    const f = fixture(), body = f.ui.panel.querySelector<HTMLElement>(".obe-reader-settings-body")!;
    body.scrollTop = 74; const appearance = f.button('[data-tab="appearance"]'); key(appearance, "ArrowRight");
    const layout = f.button('[data-tab="layout"]'); expect(layout.getAttribute("aria-selected")).toBe("true"); expect(appearance.tabIndex).toBe(-1);
    expect(f.ui.panel.querySelector('[role="tabpanel"][aria-labelledby$="appearance"]')?.hasAttribute("hidden")).toBe(true);
    body.scrollTop = 25; key(layout, "Home"); expect(body.scrollTop).toBe(74); key(appearance, "End");
    expect(layout.getAttribute("aria-selected")).toBe("true"); key(layout, "ArrowRight");
    expect(appearance.getAttribute("aria-selected")).toBe("true"); key(appearance, "ArrowLeft");
    expect(layout.getAttribute("aria-selected")).toBe("true"); expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([390, 1000].flatMap(width => ["appearance", "layout"].map(tab => ({ width, tab }))))(
    "reveals the wrapped focus target only inside the settings body (width=$width tab=$tab)", ({ width, tab }) => {
      const f = fixture(width), body = f.ui.panel.querySelector<HTMLElement>(".obe-reader-settings-body")!;
      const close = f.button(".obe-reader-settings-close"), reset = f.button(".obe-reader-settings-reset");
      f.button(`[data-tab="${tab}"]`).click();
      const box = (top: number, height: number): DOMRect => ({ x: 0, y: top, left: 0, right: 390,
        top, bottom: top + height, width: 390, height, toJSON() {} });
      Object.defineProperties(body, { clientHeight: { value: 200 }, scrollHeight: { value: 1400 },
        getBoundingClientRect: { value: () => box(100, 200) } });
      Object.defineProperty(reset, "getBoundingClientRect", { value: () => box(1100 - body.scrollTop, 44) });
      const otherRoot = document.createElement("main"); document.body.append(otherRoot);
      f.root.scrollTop = 17; otherRoot.scrollTop = 26; close.focus();
      key(close, "Tab", true);
      expect(document.activeElement).toBe(reset);
      expect(body.scrollTop).toBe(844);
      expect(reset.getBoundingClientRect().top).toBeGreaterThanOrEqual(body.getBoundingClientRect().top);
      expect(reset.getBoundingClientRect().bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom);
      key(reset, "Tab");
      expect(document.activeElement).toBe(close); expect(body.scrollTop).toBe(844);
      const otherTab = tab === "appearance" ? "layout" : "appearance";
      f.button(`[data-tab="${otherTab}"]`).click(); body.scrollTop = 31;
      f.button(`[data-tab="${tab}"]`).click(); expect(body.scrollTop).toBe(844);
      f.button(`[data-tab="${otherTab}"]`).click(); expect(body.scrollTop).toBe(31);
      expect(f.root.scrollTop).toBe(17); expect(otherRoot.scrollTop).toBe(26);
      expect(f.apply).not.toHaveBeenCalled(); expect(f.closed).not.toHaveBeenCalled();
    },
  );
  it("does not scroll an already visible wrapped target or handle a stale owner's Tab", () => {
    const f = fixture(390), body = f.ui.panel.querySelector<HTMLElement>(".obe-reader-settings-body")!;
    const close = f.button(".obe-reader-settings-close"), reset = f.button(".obe-reader-settings-reset");
    const box = (top: number, height: number): DOMRect => ({ x: 0, y: top, left: 0, right: 390,
      top, bottom: top + height, width: 390, height, toJSON() {} });
    Object.defineProperties(body, { clientHeight: { value: 200 }, scrollHeight: { value: 1400 },
      getBoundingClientRect: { value: () => box(100, 200) } });
    Object.defineProperty(reset, "getBoundingClientRect", { value: () => box(150, 44) });
    body.scrollTop = 45; close.focus(); key(close, "Tab", true);
    expect(document.activeElement).toBe(reset); expect(body.scrollTop).toBe(45);
    close.focus(); f.stale(); key(close, "Tab", true);
    expect(document.activeElement).toBe(close); expect(body.scrollTop).toBe(45); expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([{ scrollTop: 0, expected: 848 }, { scrollTop: 1080, expected: 996 }])(
    "reveals the wrapped control's focus outline from scrollTop=$scrollTop", ({ scrollTop, expected }) => {
      const f = fixture(390), body = f.ui.panel.querySelector<HTMLElement>(".obe-reader-settings-body")!;
      const close = f.button(".obe-reader-settings-close"), reset = f.button(".obe-reader-settings-reset");
      const box = (top: number, height: number): DOMRect => ({ x: 0, y: top, left: 0, right: 390,
        top, bottom: top + height, width: 390, height, toJSON() {} });
      Object.defineProperties(body, { clientHeight: { value: 200 }, scrollHeight: { value: 1400 },
        getBoundingClientRect: { value: () => box(100, 200) } });
      Object.defineProperty(reset, "getBoundingClientRect", { value: () => box(1100 - body.scrollTop, 44) });
      reset.style.outlineStyle = "solid"; reset.style.outlineWidth = "2px";
      reset.style.outlineColor = "purple"; reset.style.outlineOffset = "2px";
      body.scrollTop = scrollTop; close.focus(); key(close, "Tab", true);
      expect(document.activeElement).toBe(reset); expect(body.scrollTop).toBe(expected);
      expect(reset.getBoundingClientRect().top - 4).toBeGreaterThanOrEqual(100);
      expect(reset.getBoundingClientRect().bottom + 4).toBeLessThanOrEqual(300);
      expect(f.apply).not.toHaveBeenCalled();
    },
  );
  it("supports 36px, disables only the matching bound, and preserves the final continuous change", async () => {
    const f = fixture(); f.prefs.fontSize = 35; f.ui.refresh();
    const plus = f.button('[aria-label="Increase font size"]'); plus.click(); await f.ui.whenSettled();
    expect(f.prefs.fontSize).toBe(36); expect(plus.disabled).toBe(true); expect(f.button('[aria-label="Decrease font size"]').disabled).toBe(false);
    expect(f.prefs.navMode).toBe("buttons"); expect(f.prefs.dailyGoalMin).toBe(35);
  });
  it("disables pagination controls in scroll without deleting preferences or guessing a double-page threshold", async () => {
    const f = fixture(); f.pick("readMode", "scroll").click(); await f.ui.whenSettled();
    expect(f.pick("columns", "2").disabled).toBe(true); expect(f.pick("vAlign", "bottom").disabled).toBe(true); expect(f.prefs.columns).toBe("2");
    f.pick("readMode", "pages").click(); await f.ui.whenSettled(); expect(f.pick("columns", "2").disabled).toBe(false);
    expect(f.ui.element.textContent).toContain("The current width uses one page");
  });
  it("serializes persistence, merges queued final values, and refuses close while writes are pending", async () => {
    const f = fixture(); let finish!: () => void;
    f.apply.mockImplementationOnce(patch => new Promise<void>(resolve => { finish = () => { Object.assign(f.prefs, patch); resolve(); }; }));
    f.button('[aria-label="Increase font size"]').click(); f.button('[aria-label="Increase font size"]').click(); f.pick("lineHeight", "2.1").click();
    expect(f.apply).toHaveBeenCalledTimes(1); expect(f.ui.requestClose()).toBe(false); finish(); await f.ui.whenSettled();
    expect(f.apply).toHaveBeenCalledTimes(2); expect(f.prefs.fontSize).toBe(20); expect(f.prefs.lineHeight).toBe(2.1); expect(f.ui.canClose()).toBe(true);
  });
  it("retains failed changes, exposes real retry, and does not claim close or success", async () => {
    const f = fixture(); f.apply.mockRejectedValueOnce(new Error("disk unavailable")); f.pick("fontFamily", "lora").click(); await f.ui.whenSettled();
    expect(f.ui.element.querySelector('[role="alert"]')?.textContent).toContain("disk unavailable");
    expect(f.ui.requestClose()).toBe(false); expect(f.closed).not.toHaveBeenCalled(); expect(f.pick("fontFamily", "inter").disabled).toBe(true);
    f.button(".obe-reader-settings-retry").click(); await f.ui.whenSettled(); expect(f.prefs.fontFamily).toBe("lora");
    expect(f.ui.requestClose()).toBe(true);
  });
  it("confirms restore inline, supports undo, and never changes goals or old navigation fields", async () => {
    const f = fixture(); f.prefs.theme = "sepia"; f.prefs.firstLineIndent = "none"; f.ui.refresh();
    f.button(".obe-reader-settings-reset").click(); expect(f.apply).not.toHaveBeenCalled();
    f.button(".obe-reader-settings-reset-confirm button").click(); expect(f.apply).not.toHaveBeenCalled();
    f.button(".obe-reader-settings-reset").click(); f.button(".obe-reader-settings-confirm-reset").click(); await f.ui.whenSettled();
    expect(f.prefs).toMatchObject({ theme: "auto", lineHeight: 1.6, columns: "1", firstLineIndent: "auto", navMode: "buttons", timerEnabled: true, dailyGoalMin: 35 });
    expect(f.button(".obe-reader-settings-undo").hidden).toBe(false); f.button(".obe-reader-settings-undo").click(); await f.ui.whenSettled();
    expect(f.prefs).toMatchObject({ theme: "sepia", lineHeight: 1.8, columns: "2", firstLineIndent: "none", dailyGoalMin: 35 });
  });
  it("invalidates an old undo after a later style edit", async () => {
    const f = fixture(); f.button(".obe-reader-settings-reset").click(); f.button(".obe-reader-settings-confirm-reset").click(); await f.ui.whenSettled();
    f.pick("fontFamily", "inter").click(); await f.ui.whenSettled(); expect(f.button(".obe-reader-settings-undo").hidden).toBe(true);
    expect(f.prefs.fontFamily).toBe("inter");
  });
  it("does not dispatch a queued write or restore focus after dispose or an old owner", async () => {
    const f = fixture(); let finish!: () => void;
    f.apply.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    f.pick("fontFamily", "lora").click(); f.pick("lineHeight", "2.1").click(); f.stale(); f.ui.dispose(); finish(); await f.ui.whenSettled();
    expect(f.apply).toHaveBeenCalledTimes(1); expect(f.background.hasAttribute("inert")).toBe(false); expect(f.closed).not.toHaveBeenCalled();
  });
  it("explains an equivalent width only for a measured numeric setting without stretching the preview", async () => {
    const f = fixture(546); f.button('[data-tab="layout"]').click();
    const width = f.pick("maxLineCh", "60"), hint = f.ui.panel.querySelector<HTMLElement>('[id$="-width-hint"]')!;
    f.layoutState.widthMatchesAuto = true; f.ui.refresh(); expect(hint.hidden).toBe(true);
    width.click(); await f.ui.whenSettled();
    expect(width.getAttribute("aria-describedby")).toBe(hint.id); expect(hint.hidden).toBe(false);
    expect(f.ui.panel.querySelector<HTMLElement>(".obe-reader-settings-preview-copy")!.style.maxWidth).toBe("");
    f.layoutState.pageReady = false; f.ui.refresh(); expect(hint.hidden).toBe(true);
    f.layoutState.pageReady = true; f.layoutState.widthMatchesAuto = false; f.ui.refresh();
    expect(hint.hidden).toBe(true); expect(width.hasAttribute("aria-describedby")).toBe(false);
    expect(f.pick("textAlign", "justify").closest("details")).toBeNull();
    expect(f.pick("vAlign", "bottom").closest("details")).toBeNull();
  });
  it("traps Tab and Escape only in the live layer", () => {
    const f = fixture(); const close = f.button(".obe-reader-settings-close"); close.focus(); key(close, "Tab", true);
    expect(f.ui.panel.contains(document.activeElement)).toBe(true); key(document.activeElement as HTMLElement, "Escape");
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.ui.element.hidden).toBe(true);
  });
});
