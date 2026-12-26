import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReaderSheetUi } from "../src/reader-ui";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.useRealTimers(); });
function fixture(doc = document) {
  const root = doc.createElement("section"), element = doc.createElement("div");
  const header = doc.createElement("header"), body = doc.createElement("div"), button = doc.createElement("button");
  const input = doc.createElement("input"), textarea = doc.createElement("textarea");
  doc.body.append(root); root.append(element); element.append(header, body); header.append(button, input); body.append(textarea);
  let current = true, allowed = true;
  const requestDismiss = vi.fn();
  const options = { root, element, header, body, isCurrent: () => current, canDrag: () => allowed, requestDismiss };
  const ui = createReaderSheetUi(options); cleanups.push(() => ui.dispose());
  return { root, element, header, body, button, input, textarea, requestDismiss, options, ui,
    stale: () => { current = false; }, block: () => { allowed = false; } };
}
function pointer(type: string, target: EventTarget, x: number, y: number, extra: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, ...extra });
  target.dispatchEvent(event); return event;
}
function start(f: ReturnType<typeof fixture>, target: EventTarget = f.header) { pointer("pointerdown", target, 100, 10); }
function move(y: number, x = 100) { return pointer("pointermove", document, x, y); }
function end(y: number) { return pointer("pointerup", document, 100, y); }

describe("reader shared sheet", () => {
  it("tracks a secondary window's pointer only in the owning document", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    cleanups.push(() => frame.remove());
    const doc = frame.contentDocument!;
    const f = fixture(doc);
    const offset = () => f.element.style.getPropertyValue("--obe-reader-sheet-drag-y");
    start(f);
    pointer("pointermove", doc, 100, 80);
    expect(offset()).toBe("70px");
    pointer("pointerup", document, 100, 90);
    window.dispatchEvent(new Event("blur"));
    expect(offset()).toBe("70px");
    expect(f.requestDismiss).not.toHaveBeenCalled();
    pointer("pointerup", doc, 100, 80);
    expect(f.requestDismiss).toHaveBeenCalledOnce();
    expect(offset()).toBe("");
  });

  it("restores the normal edge-to-edge frame after removing temporary keyboard constraints", () => {
    const f = fixture(); f.root.classList.add("obe-reader-v2");
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.body.append(style); cleanups.push(() => style.remove());
    const geometry = () => { const css = getComputedStyle(f.element); return [css.left, css.right, css.bottom, css.height]; };
    const normal = geometry(); expect(normal).toEqual(["0px", "0px", "0px", "92%"]);
    f.textarea.value = "  keep\nthis  "; f.textarea.setSelectionRange(2, 6);
    f.element.classList.add("obe-v3-keyboard-overlay");
    f.element.style.setProperty("--obe-v3-keyboard-local-top", "64px");
    f.element.style.setProperty("--obe-v3-keyboard-local-left", "0px");
    f.element.style.setProperty("--obe-v3-keyboard-visible-height", "330px");
    f.element.style.setProperty("--obe-v3-keyboard-visible-width", "393px");
    expect(getComputedStyle(f.element).top).toContain("--obe-v3-keyboard-local-top");
    f.element.classList.remove("obe-v3-keyboard-overlay");
    for (const key of ["local-top", "local-left", "visible-height", "visible-width"]) f.element.style.removeProperty(`--obe-v3-keyboard-${key}`);
    expect(geometry()).toEqual(normal); expect(f.textarea.value).toBe("  keep\nthis  ");
    expect([f.textarea.selectionStart, f.textarea.selectionEnd]).toEqual([2, 6]);
  });
  it.each(["contents", "find", "note"])("uses the contents header and action reset and restores the same %s sheet frame", kind => {
    const f = fixture(); f.root.classList.add("obe-reader-v2");
    f.element.classList.add(`obe-reader-${kind === "contents" ? "contents" : `${kind}-sheet`}`);
    if (kind !== "note") f.element.classList.add("obe-panel", "obe-panel-open");
    if (kind === "contents") f.header.classList.add("obe-reader-contents-header");
    f.button.className = `obe-reader-sheet-action obe-reader-sheet-primary ${kind === "note" ? "obe-reader-note-done obe-setup-btn" : "obe-reader-panel-close"}`;
    if (kind === "contents") f.button.classList.add("obe-reader-contents-close");
    const style = document.createElement("style");
    style.textContent = `button { min-width:70px; height:60px; padding:18px; appearance:auto; border:3px solid red; }\n${readFileSync("styles.css", "utf8")}`;
    document.body.append(style); cleanups.push(() => style.remove());
    const header = getComputedStyle(f.header), button = getComputedStyle(f.button);
    expect(header.display).toBe("grid"); expect(header.gridTemplateColumns).toContain("minmax(0,1fr)");
    expect([header.paddingTop, header.paddingRight, header.paddingBottom, header.paddingLeft]).toEqual(["8px", "12px", "8px", "12px"]);
    expect([button.position, button.width, button.height, button.minWidth, button.minHeight, button.maxWidth, button.maxHeight]).toEqual(["static", "44px", "44px", "44px", "44px", "44px", "44px"]);
    expect([button.padding, button.borderWidth, button.boxShadow, button.appearance]).toEqual(["12px", "0px", "none", "none"]);
    const geometry = () => { const css = getComputedStyle(f.element); return [css.left, css.right, css.bottom, css.height, css.borderRadius]; };
    const normal = geometry(); expect(normal).toEqual(["0px", "0px", "0px", "92%", "28px 28px 0 0"]);
    f.element.classList.add("obe-v3-keyboard-overlay"); f.element.style.setProperty("--obe-v3-keyboard-visible-height", "330px");
    f.element.classList.remove("obe-v3-keyboard-overlay"); f.element.style.removeProperty("--obe-v3-keyboard-visible-height");
    expect(geometry()).toEqual(normal);
  });

  it.each(["note", "find"])("keeps the %s keyboard surface flush while only its body scrolls above the reserved bottom", kind => {
    const f = fixture(); f.root.classList.add("obe-reader-v2");
    f.element.classList.add(`obe-reader-${kind}-sheet`, "obe-v3-keyboard-overlay");
    if (kind === "find") f.element.classList.add("obe-panel", "obe-panel-open");
    f.element.style.setProperty("--obe-v3-keyboard-bottom-reserve", "300px");
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8");
    document.body.append(style); cleanups.push(() => style.remove());
    const frame = getComputedStyle(f.element), body = getComputedStyle(f.body);
    expect([frame.bottom, frame.height, frame.maxHeight, frame.overflowY]).toEqual(["0px", "auto", "none", "hidden"]);
    expect(frame.paddingBottom).toContain("--obe-v3-keyboard-bottom-reserve");
    expect(body.paddingBottom).toBe("12px"); expect(body.overflowY).toBe("auto");
  });
  it("caps non-sheet SDK inputs without forcing their width height flex or textarea shape", () => {
    const style = document.createElement("style");
    style.textContent = '.modal.original-input { width:240px; height:180px; display:block; }\n' + readFileSync("styles.css", "utf8");
    const modal = document.createElement("div"), content = document.createElement("div"), input = document.createElement("textarea");
    modal.className = "modal original-input"; content.className = "modal-content obe-title-modal"; input.className = "obe-cmt-input";
    document.body.append(style, modal); modal.append(content); content.append(input); cleanups.push(() => style.remove());
    const shape = () => [getComputedStyle(modal).width, getComputedStyle(modal).height, getComputedStyle(content).display, getComputedStyle(input).minHeight];
    const normal = shape(); expect(normal).toEqual(["240px", "180px", "block", "96px"]);
    modal.classList.add("obe-v3-keyboard-overlay"); modal.style.setProperty("--obe-v3-keyboard-visible-height", "400px");
    expect(shape()).toEqual(normal); expect(getComputedStyle(modal).maxHeight).toContain("--obe-v3-keyboard-visible-height");
    modal.classList.remove("obe-v3-keyboard-overlay"); expect(shape()).toEqual(normal);
  });

  it("decorates existing parts without moving or replacing content and restores only its own classes", () => {
    const f = fixture(); f.header.classList.add("caller-header");
    expect(f.element.classList.contains("obe-reader-sheet")).toBe(true);
    expect(f.header.classList.contains("obe-reader-sheet-header")).toBe(true);
    expect(f.body.classList.contains("obe-reader-sheet-body")).toBe(true);
    f.ui.dispose();
    expect(f.element.parentElement).toBe(f.root); expect(f.textarea.parentElement).toBe(f.body);
    expect(f.header.className).toBe("caller-header"); expect(f.element.className).toBe("");
  });
  it("moves only the sheet and resets the offset before dispatching exactly one dismissal", () => {
    const f = fixture(); f.body.scrollTop = 71; f.textarea.value = "  original\ntext  ";
    f.requestDismiss.mockImplementation(() => expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe(""));
    start(f); move(80);
    expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("70px");
    expect(f.body.scrollTop).toBe(71); expect(f.textarea.value).toBe("  original\ntext  ");
    expect(f.requestDismiss).not.toHaveBeenCalled(); end(80); end(80);
    expect(f.requestDismiss).toHaveBeenCalledOnce(); expect(f.element.classList.contains("obe-reader-sheet-dragging")).toBe(false);
  });
  it.each([18, 73])("rebounds a drag below the 64px commit threshold (endY=%s)", y => {
    const f = fixture(); start(f); move(y); end(y);
    expect(f.requestDismiss).not.toHaveBeenCalled(); expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
  });
  it("commits at exactly 64px, not during movement", () => {
    const f = fixture(); start(f); move(74); expect(f.requestDismiss).not.toHaveBeenCalled(); end(74);
    expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  it.each(["button", "input", "textarea", "body"] as const)("does not take over an interactive or scrollable %s", key => {
    const f = fixture(); start(f, f[key]); const event = move(110); end(110);
    expect(event.defaultPrevented).toBe(false); expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it.each([{ x: 150, y: 30 }, { x: 100, y: -10 }])("rejects horizontal/upward starts without later converting them into close", point => {
    const f = fixture(); start(f); move(point.y, point.x); move(130); end(130); expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it.each(["pointercancel", "lostpointercapture"])("cancels %s without saving or closing", type => {
    const f = fixture(); start(f); move(90); pointer(type, document, 100, 90); end(100);
    expect(f.requestDismiss).not.toHaveBeenCalled(); expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
  });
  it("rejects non-primary pointers and cancels a drag when a second pointer arrives outside the header", () => {
    const f = fixture(); pointer("pointerdown", f.header, 100, 10, { isPrimary: false }); move(90); end(90);
    start(f); move(90); pointer("pointerdown", f.body, 140, 20, { pointerId: 2, isPrimary: false }); end(90);
    expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it("rejects a second device's primary pointer until the whole multi-pointer sequence ends", () => {
    const f = fixture(); start(f); move(90);
    pointer("pointerdown", f.header, 100, 10, { pointerId: 2, pointerType: "pen", isPrimary: true });
    pointer("pointermove", document, 100, 90, { pointerId: 2, pointerType: "pen" });
    pointer("pointerup", document, 100, 90, { pointerId: 2, pointerType: "pen" });
    expect(f.requestDismiss).not.toHaveBeenCalled();
    pointer("pointerdown", f.header, 100, 10, { pointerId: 3, pointerType: "pen" });
    pointer("pointermove", document, 100, 90, { pointerId: 3, pointerType: "pen" });
    pointer("pointerup", document, 100, 90, { pointerId: 3, pointerType: "pen" });
    expect(f.requestDismiss).not.toHaveBeenCalled();
    end(90); start(f); move(90); end(90); expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  // Port precondition: the consumer receives a detail=1 release click. These
  // synthetic cases do not claim that a Native host emits it for multi-touch.
  it.each(["body", "header"].flatMap(part => [false, true].map(secondFirst => ({ part, secondFirst }))))(
    "keeps click rejection through a mouse+pen sequence ($part, secondFirst=$secondFirst)", ({ part, secondFirst }) => {
      vi.useFakeTimers();
      const f = fixture(), activate = vi.fn();
      const control = part === "body" ? f.body.appendChild(document.createElement("button")) : f.button;
      control.addEventListener("click", activate);
      expect(f.body.contains(control)).toBe(part === "body");
      const target = part === "body" ? control : f.header;
      pointer("pointerdown", target, 100, 10, { pointerType: "mouse", buttons: 1 });
      pointer("pointermove", document, part === "body" ? 510 : 108, part === "body" ? 10 : 20,
        { pointerType: "mouse", buttons: 1 });
      pointer("pointerdown", f.body, 140, 10, { pointerId: 2, pointerType: "pen", buttons: 1 });
      const before = activate.mock.calls.length;
      control.click(); expect(activate).toHaveBeenCalledTimes(before + 1);
      for (const id of secondFirst ? [2, 1] : [1, 2]) {
        vi.advanceTimersByTime(700);
        pointer("pointerup", document, id === 1 ? 510 : 140, 10, { pointerId: id,
          pointerType: id === 1 ? "mouse" : "pen", buttons: 0 });
        const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); control.dispatchEvent(release);
        expect(release.defaultPrevented).toBe(true); expect(activate).toHaveBeenCalledTimes(before + 1);
        expect(f.requestDismiss).not.toHaveBeenCalled();
      }
      pointer("pointerdown", control, 100, 10, { pointerType: "mouse", buttons: 1 });
      pointer("pointerup", document, 100, 10, { pointerType: "mouse", buttons: 0 });
      control.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      expect(activate).toHaveBeenCalledTimes(before + 2);
      expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
    },
  );
  it.each(["pointer", "legacy"].flatMap(kind => ["body", "header"].flatMap(part =>
    [false, true].map(secondFirst => ({ kind, part, secondFirst })))))(
    "keeps click rejection through two touches ($kind, $part, secondFirst=$secondFirst)", ({ kind, part, secondFirst }) => {
      vi.useFakeTimers();
      const descriptor = Object.getOwnPropertyDescriptor(window, "PointerEvent");
      Object.defineProperty(window, "PointerEvent", { configurable: true, value: kind === "legacy" ? undefined : Event });
      try {
        const f = fixture(), activate = vi.fn();
        const control = part === "body" ? f.body.appendChild(document.createElement("button")) : f.button;
        control.addEventListener("click", activate);
        expect(f.body.contains(control)).toBe(part === "body");
        const target = part === "body" ? control : f.header;
        const points = new Map<number, { identifier: number; clientX: number; clientY: number }>();
        const send = (phase: "down" | "move" | "up", id: number, node: EventTarget, x: number, y: number) => {
          if (kind === "pointer") return pointer(`pointer${phase}`, node, x, y,
            { pointerId: id, pointerType: "touch", isPrimary: id === 1, buttons: phase === "up" ? 0 : 1 });
          const point = { identifier: id, clientX: x, clientY: y };
          if (phase === "up") points.delete(id); else points.set(id, point);
          const event = new Event(phase === "down" ? "touchstart" : phase === "move" ? "touchmove" : "touchend", { bubbles: true, cancelable: true });
          Object.assign(event, { touches: [...points.values()], changedTouches: [point] }); node.dispatchEvent(event); return event;
        };
        send("down", 1, target, 100, 10); send("move", 1, document, part === "body" ? 510 : 108, part === "body" ? 10 : 20);
        send("down", 2, f.body, 140, 10);
        control.click(); expect(activate).toHaveBeenCalledOnce();
        for (const id of secondFirst ? [2, 1] : [1, 2]) {
          vi.advanceTimersByTime(700); send("up", id, document, id === 1 ? 510 : 140, 10);
          const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); control.dispatchEvent(release);
          expect(release.defaultPrevented).toBe(true); expect(activate).toHaveBeenCalledOnce();
          expect(f.requestDismiss).not.toHaveBeenCalled();
        }
        send("down", 1, control, 100, 10); send("up", 1, document, 100, 10);
        control.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); expect(activate).toHaveBeenCalledTimes(2);
      } finally {
        if (descriptor) Object.defineProperty(window, "PointerEvent", descriptor); else Reflect.deleteProperty(window, "PointerEvent");
      }
    },
  );
  it("does not finish an abandoned mouse drag after re-entering with no button held", () => {
    const f = fixture(); pointer("pointerdown", f.header, 100, 10, { pointerType: "mouse", buttons: 1 });
    pointer("pointermove", document, 100, 90, { pointerType: "mouse", buttons: 1 });
    pointer("pointermove", document, 100, 100, { pointerType: "mouse", buttons: 0 });
    end(100); expect(f.requestDismiss).not.toHaveBeenCalled();
    expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
  });
  it.each(["block", "stale"] as const)("rechecks the %s guard before commit and removes temporary geometry", change => {
    const f = fixture(); start(f); move(90); f[change](); end(90);
    expect(f.requestDismiss).not.toHaveBeenCalled(); expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
  });
  it("blocks dragging during composition and cancels an active drag when composition begins", () => {
    const f = fixture(); f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    start(f); move(90); end(90); expect(f.requestDismiss).not.toHaveBeenCalled();
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); start(f); move(90);
    f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true })); end(90); expect(f.requestDismiss).not.toHaveBeenCalled();
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); start(f); move(90); end(90);
    expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  it("hands off only its focused editor after a downward header intent, including with a keyboard overlay", () => {
    const f = fixture(); f.element.classList.add("obe-v3-keyboard-overlay"); f.textarea.focus();
    const endEditing = vi.fn(() => f.textarea.blur());
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag, onDragIntent: endEditing });
    cleanups.push(() => ui.dispose());
    start(f); expect(document.activeElement).toBe(f.textarea); move(17);
    expect(endEditing).not.toHaveBeenCalled(); move(90); end(90);
    expect(endEditing).toHaveBeenCalledOnce(); expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  it("still cancels a header handoff when the actual window loses focus", () => {
    const f = fixture(); f.textarea.focus();
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag, onDragIntent: () => f.textarea.blur() });
    cleanups.push(() => ui.dispose()); start(f); move(90); window.dispatchEvent(new Event("blur")); end(90);
    expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it("waits for real composition completion and the final input before consuming a header dismissal once", async () => {
    const f = fixture(); f.textarea.focus(); f.textarea.value = "partial";
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag, onDragIntent: () => f.textarea.blur() });
    cleanups.push(() => ui.dispose());
    f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    start(f); move(90); end(90); expect(f.requestDismiss).not.toHaveBeenCalled();
    f.requestDismiss.mockImplementation(() => expect(f.textarea.value).toBe("  最终输入\n  "));
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true }));
    f.textarea.value = "  最终输入\n  "; f.textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(f.requestDismiss).toHaveBeenCalledOnce());
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); await Promise.resolve();
    expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  it("does not consume native-style end dispatch before the editor guard and a separately dispatched final input", async () => {
    const f = fixture(); f.textarea.focus(); let ownerComposing = false;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    f.textarea.addEventListener("compositionstart", () => { ownerComposing = true; });
    f.textarea.addEventListener("compositionend", () => { ownerComposing = false; });
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag,
      canDrag: () => f.options.canDrag() && !ownerComposing, onDragIntent: () => f.textarea.blur() });
    cleanups.push(() => ui.dispose());
    f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true })); start(f); move(90); end(90);
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); await Promise.resolve();
    expect(ownerComposing).toBe(false); expect(f.requestDismiss).not.toHaveBeenCalled();
    f.textarea.value = "最终提交"; f.textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromComposition" }));
    f.requestDismiss.mockImplementation(() => expect(f.textarea.value).toBe("最终提交"));
    expect(frames).toHaveLength(1); frames[0](0); expect(f.requestDismiss).toHaveBeenCalledOnce();
  });
  it.each(["pointer", "focus", "dispose"])("fences an already scheduled composition frame after %s", reason => {
    const f = fixture(); f.textarea.focus();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag, onDragIntent: () => f.textarea.blur() });
    cleanups.push(() => ui.dispose());
    f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true })); start(f); move(90); end(90);
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); expect(frames).toHaveLength(1);
    if (reason === "pointer") pointer("pointerdown", f.body, 100, 90);
    if (reason === "focus") f.textarea.focus();
    if (reason === "dispose") ui.dispose();
    expect(cancel).toHaveBeenCalledWith(1); frames[0](0); expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it.each(["pointer", "focus", "keydown", "cancel", "stale", "dispose"])("revokes an IME handoff dismissal after %s", async reason => {
    const f = fixture(); f.textarea.focus();
    const ui = createReaderSheetUi({ ...f.options, canStartDrag: f.options.canDrag, onDragIntent: () => f.textarea.blur() });
    cleanups.push(() => ui.dispose());
    f.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    start(f); move(90); end(90);
    if (reason === "pointer") pointer("pointerdown", f.body, 100, 90);
    if (reason === "focus") f.textarea.focus();
    if (reason === "keydown") f.textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    if (reason === "cancel") ui.cancelDrag();
    if (reason === "stale") f.stale();
    if (reason === "dispose") ui.dispose();
    f.textarea.dispatchEvent(new Event("compositionend", { bubbles: true })); await Promise.resolve();
    expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it("consumes only a dragged gesture's trailing click and preserves keyboard and fresh-pointer activation", () => {
    const f = fixture(), action = vi.fn(); f.button.addEventListener("click", action);
    start(f); move(90); end(90);
    f.button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); expect(action).toHaveBeenCalledOnce();
    const ghost = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); f.button.dispatchEvent(ghost);
    expect(ghost.defaultPrevented).toBe(true); expect(action).toHaveBeenCalledOnce();
    start(f); move(90); end(90); pointer("pointerdown", f.button, 100, 100);
    f.button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); expect(action).toHaveBeenCalledTimes(2);
  });
  it.each([{ dx: 8, dy: 10 }, { dx: 80, dy: 0 }, { dx: 0, dy: -30 }])(
    "blocks the release click after a rejected header intent ($dx,$dy), including a slow release", ({ dx, dy }) => {
      vi.useFakeTimers();
      const f = fixture(), dirtyExit = vi.fn(); f.element.addEventListener("click", dirtyExit);
      start(f); move(10 + dy, 100 + dx);
      expect(f.element.classList.contains("obe-reader-sheet-dragging")).toBe(false);
      vi.advanceTimersByTime(700);
      pointer("pointerup", document, 100 + dx, 10 + dy);
      const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); f.element.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true); expect(dirtyExit).not.toHaveBeenCalled();
      expect(f.requestDismiss).not.toHaveBeenCalled();
      // A real new press and detail=0 activation are independent of that release.
      pointer("pointerdown", f.button, 100, 10); end(10);
      f.button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      f.button.click(); expect(dirtyExit).toHaveBeenCalledTimes(2);
    },
  );
  it.each([{ dx: 410, dy: 0 }, { dx: 0, dy: 130 }])(
    "observes body movement without taking over scroll or activating its row ($dx,$dy)", ({ dx, dy }) => {
      const f = fixture(), row = document.createElement("button"), activate = vi.fn(); f.body.append(row);
      row.addEventListener("click", activate); f.body.scrollTop = 61;
      start(f, row); const movement = move(10 + dy, 100 + dx);
      pointer("pointerup", document, 100 + dx, 10 + dy);
      const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); row.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true); expect(activate).not.toHaveBeenCalled();
      expect(movement.defaultPrevented).toBe(false); expect(f.body.scrollTop).toBe(61);
      expect(f.element.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
      expect(f.requestDismiss).not.toHaveBeenCalled();
      pointer("pointerdown", row, 100, 10); end(10);
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); row.click();
      expect(activate).toHaveBeenCalledTimes(2);
    },
  );
  it("does not turn endpoint displacement without a delivered intent move into dismissal", () => {
    const f = fixture(), activate = vi.fn(); f.button.addEventListener("click", activate);
    start(f); end(150);
    f.button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(f.requestDismiss).not.toHaveBeenCalled(); expect(activate).not.toHaveBeenCalled();
  });
  it("keeps release suppression root-local and expires it after the existing 450ms window", () => {
    vi.useFakeTimers(); const f = fixture(), other = fixture(), action = vi.fn(), otherAction = vi.fn();
    f.button.addEventListener("click", action); other.button.addEventListener("click", otherAction);
    start(f, f.button); move(10, 510); pointer("pointerup", document, 510, 10);
    other.button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); expect(otherAction).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(451);
    f.button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); expect(action).toHaveBeenCalledOnce();
  });
  it("cleans listeners and motion on dispose and cannot erase a replacement controller", () => {
    const f = fixture(); start(f); move(90);
    const nextDismiss = vi.fn(), next = createReaderSheetUi({ ...f.options, requestDismiss: nextDismiss }); cleanups.push(() => next.dispose());
    f.ui.dispose(); expect(f.element.classList.contains("obe-reader-sheet")).toBe(true);
    end(90); expect(f.requestDismiss).not.toHaveBeenCalled(); expect(nextDismiss).not.toHaveBeenCalled();
    start(f); move(90); end(90); expect(nextDismiss).toHaveBeenCalledOnce();
    next.dispose(); start(f); move(90); end(90); expect(nextDismiss).toHaveBeenCalledOnce();
  });
  it.each(["pointercancel", "lostpointercapture", "blur"])("retires moved click intent after %s without dismissing", type => {
    const f = fixture(), activate = vi.fn(); f.button.addEventListener("click", activate);
    start(f, f.button); move(10, 510);
    if (type === "blur") window.dispatchEvent(new Event("blur")); else pointer(type, document, 510, 10);
    end(100);
    const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); f.button.dispatchEvent(release);
    expect(release.defaultPrevented).toBe(true); expect(activate).not.toHaveBeenCalled(); expect(f.requestDismiss).not.toHaveBeenCalled();
  });
  it.each(["header", "body"] as const)("guards legacy touch %s motion without converting it into a close", part => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "PointerEvent");
    Object.defineProperty(window, "PointerEvent", { configurable: true, value: undefined });
    try {
      const f = fixture(), activate = vi.fn(); f.element.addEventListener("click", activate);
      const touch = (type: string, target: EventTarget, x: number, y: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        const points = [{ identifier: 4, clientX: x, clientY: y }];
        Object.assign(event, { touches: type === "touchend" ? [] : points, changedTouches: points }); target.dispatchEvent(event); return event;
      };
      touch("touchstart", f[part], 100, 10);
      const movement = touch("touchmove", document, part === "header" ? 108 : 510, part === "header" ? 20 : 10);
      touch("touchend", document, part === "header" ? 108 : 510, part === "header" ? 20 : 10);
      const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); f.element.dispatchEvent(release);
      expect(release.defaultPrevented).toBe(true); expect(activate).not.toHaveBeenCalled();
      expect(movement.defaultPrevented).toBe(false); expect(f.requestDismiss).not.toHaveBeenCalled();
      f.button.click(); expect(activate).toHaveBeenCalledOnce();
    } finally {
      if (descriptor) Object.defineProperty(window, "PointerEvent", descriptor); else Reflect.deleteProperty(window, "PointerEvent");
    }
  });
  it("allows the legacy touch fallback without double-dispatching pointer plus compatibility touch events", () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "PointerEvent");
    Object.defineProperty(window, "PointerEvent", { configurable: true, value: undefined });
    try {
      const f = fixture();
      const touch = (type: string, target: EventTarget, y: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        const points = [{ identifier: 4, clientX: 100, clientY: y }];
        Object.assign(event, { touches: type === "touchend" ? [] : points, changedTouches: points }); target.dispatchEvent(event);
      };
      touch("touchstart", f.header, 10); touch("touchmove", document, 90); touch("touchend", document, 90);
      expect(f.requestDismiss).toHaveBeenCalledOnce();
      start(f); touch("touchstart", f.header, 10); move(90); end(90); touch("touchend", document, 90);
      expect(f.requestDismiss).toHaveBeenCalledTimes(2);
    } finally {
      if (descriptor) Object.defineProperty(window, "PointerEvent", descriptor); else Reflect.deleteProperty(window, "PointerEvent");
    }
  });
});
