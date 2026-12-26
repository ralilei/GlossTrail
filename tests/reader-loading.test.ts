import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReaderLoadingUi, READER_LOADING_SLOW_MESSAGE, READER_LOADING_SLOW_MS } from "../src/reader-loading";

const cleanups: Array<() => void> = [];
let winDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  winDescriptor = Object.getOwnPropertyDescriptor(document, "win");
  Object.defineProperty(document, "win", { configurable: true, value: { createEl: (tag: string) => document.createElement(tag), createDiv: () => document.createElement("div"), createSpan: () => document.createElement("span") } });
});
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren();
  if (winDescriptor) Object.defineProperty(document, "win", winDescriptor);
  else Reflect.deleteProperty(document, "win");
});
function fixture(options: { retry?: boolean; position?: string } = {}) {
  vi.useFakeTimers();
  const root = document.createElement("div"), area = document.createElement("div"), input = document.createElement("textarea");
  area.className = "obe-area"; area.style.height = "600px"; root.style.position = options.position || "";
  root.append(area, input); document.body.append(root); input.focus();
  let current = true;
  const close = vi.fn(), retry = vi.fn(), slow = vi.fn(), icon = vi.fn((element: HTMLElement, name: string) => { element.dataset.icon = name; });
  const isCurrent = vi.fn(() => current);
  const ui = createReaderLoadingUi({ root, uiText: key => key, icon, isCurrent,
    onClose: close, onRetry: options.retry === false ? undefined : retry, onSlow: slow });
  cleanups.push(() => ui.dispose());
  const button = (name: string) => ui.element.querySelector<HTMLButtonElement>(`.obe-reader-loading-${name}`)!;
  const status = () => ui.element.querySelector<HTMLElement>(".obe-reader-loading-status")!;
  const image = () => ui.element.querySelector<HTMLImageElement>("img")!;
  const placeholder = () => ui.element.querySelector<HTMLElement>(".obe-reader-loading-placeholder")!;
  return { root, area, input, ui, close, retry, slow, icon, isCurrent, button, status, image, placeholder, stale: () => { current = false; } };
}
function key(target: EventTarget, value: string, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event;
}
function loadingStyleDeclarations() {
  const source = readFileSync("styles.css", "utf8");
  return (selector: string, property: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const block = source.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
    if (!block) throw new Error(`Missing loading style: ${selector}`);
    // Declaration policy only: JSDOM drops valid container-unit min() widths.
    const declarations = Array.from(block[1]!.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(?:^|;)\s*([-\w]+)\s*:\s*([^;]+)/g));
    return declarations.reverse().find(([, name]) => name === property)?.[2]?.trim() || "";
  };
}

describe("missing-source loading action", () => {
  it("shows the owned action instead of generic retry, shares it across roots and fences stale clicks", () => {
    const f = fixture(), openNote = vi.fn();
    f.ui.fail("Original missing; notes retained", false, { label: "Open Markdown note", onClick: openNote });
    const target = document.createElement("div"); document.body.append(target); f.ui.addRoot(target);
    f.ui.setRetryable(true);
    for (const root of [f.root, target]) {
      const action = root.querySelector<HTMLButtonElement>(".obe-reader-loading-alternative")!;
      expect(action.hidden).toBe(false); expect(action.textContent).toBe("Open Markdown note");
      expect(root.querySelector<HTMLButtonElement>(".obe-reader-loading-retry")!.hidden).toBe(true);
      action.click();
    }
    expect(openNote).toHaveBeenCalledTimes(2);
    f.button("retry").click(); expect(f.retry).not.toHaveBeenCalled();
    f.button("alternative").focus(); key(f.button("alternative"), "Tab");
    expect(document.activeElement).toBe(f.button("close"));
    f.stale(); f.button("alternative").click(); expect(openNote).toHaveBeenCalledTimes(2);
    f.ui.dispose(); f.button("alternative")?.click(); expect(openNote).toHaveBeenCalledTimes(2);
  });
});

describe("mobile loading paper paint suppression", () => {
  function styledFixture(kind: "mobile" | "desktop" | "legacy" = "mobile") {
    const f = fixture();
    f.root.classList.add(...(kind === "mobile" ? ["modal", "obe-v3-reader-modal"]
      : kind === "legacy" ? ["modal", "obe-fullscreen-modal"] : ["workspace-leaf-content"]));
    const flow = document.createElement("div"); flow.className = "obe-flow";
    const paragraph = document.createElement("p"); paragraph.textContent = "The measurable opening text";
    flow.append(paragraph); f.area.append(flow);
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.head.append(style);
    cleanups.push(() => style.remove());
    return { ...f, flow, paragraph };
  }

  it.each(["mobile", "desktop", "legacy"] as const)("isolates only the mobile loading surface without moving paper or controls (%s)", kind => {
    const f = styledFixture(kind), surface = f.ui.element;
    const css = getComputedStyle(surface);
    if (kind === "mobile") expect(css.transform).toBe("translateZ(0)");
    else expect(["", "none"]).toContain(css.transform);
    expect(css.position).toBe("absolute"); expect(css.inset).toBe("0px"); expect(css.zIndex).toBe("80");
    expect(getComputedStyle(f.button("close")).position).toBe("absolute");
    expect(getComputedStyle(f.button("close")).visibility).toBe("visible");
    expect(f.root.style.transform).toBe(""); expect(f.area.style.transform).toBe(""); expect(f.flow.style.transform).toBe("");
    f.ui.setTitle("Loading surface"); f.ui.setCover("data:image/png;base64,AA==");
    const image = f.image(); image.dispatchEvent(new Event("load"));
    expect(image.hidden).toBe(false); expect(f.status().textContent).toBe("Opening book…");
    expect(f.ui.element).toBe(surface); expect(getComputedStyle(image).visibility).toBe("visible");
    f.button("close").click(); expect(f.close).toHaveBeenCalledOnce();
    f.ui.dispose(); expect(surface.isConnected).toBe(false); expect(getComputedStyle(f.area).visibility).toBe("visible");
  });

  it("adds only a static zero-offset transform to the mobile surface policy", () => {
    const declaration = loadingStyleDeclarations(), selector = ".modal.obe-v3-reader-modal > .obe-reader-loading";
    expect(declaration(selector, "transform")).toBe("translateZ(0)");
    for (const property of ["width", "height", "inset", "position", "z-index", "transition", "animation", "will-change", "opacity"]) {
      expect(declaration(selector, property)).toBe("");
    }
    expect(declaration(".modal.obe-v3-reader-modal.obe-reader-loading-active .obe-area", "visibility")).toBe("hidden");
  });

  it.each(["mobile", "desktop", "legacy"] as const)("suppresses only the mobile V3 paper without removing layout or text (%s)", kind => {
    const f = styledFixture(kind), range = document.createRange(); range.selectNodeContents(f.paragraph);
    const hidden = kind === "mobile" ? "hidden" : "visible";
    expect(getComputedStyle(f.area).visibility).toBe(hidden); expect(getComputedStyle(f.flow).visibility).toBe(hidden);
    expect(getComputedStyle(f.paragraph).visibility).toBe(hidden);
    expect(getComputedStyle(f.area).display).toBe("flex"); expect(getComputedStyle(f.area).height).toBe("600px");
    expect(f.area.hidden).toBe(false); expect(f.area.hasAttribute("inert")).toBe(false);
    expect(f.area.isConnected).toBe(true); expect(range.toString()).toBe("The measurable opening text");
    expect(getComputedStyle(f.ui.element).visibility).toBe("visible"); expect(getComputedStyle(f.button("close")).visibility).toBe("visible");
    const flow = f.flow;
    f.ui.dispose();
    expect(getComputedStyle(f.area).visibility).toBe("visible"); expect(getComputedStyle(flow).visibility).toBe("visible");
    expect(f.area.firstChild).toBe(flow); expect(range.toString()).toBe("The measurable opening text");
  });

  it("keeps unready paper hidden through slow/failure states while recovery controls remain usable", () => {
    const f = styledFixture();
    vi.advanceTimersByTime(READER_LOADING_SLOW_MS);
    expect(f.slow).toHaveBeenCalledOnce(); expect(getComputedStyle(f.area).visibility).toBe("hidden");
    f.button("wait").click();
    f.ui.fail("Controlled failure", true);
    expect(getComputedStyle(f.area).visibility).toBe("hidden"); expect(f.button("retry").disabled).toBe(false);
    expect(getComputedStyle(f.button("retry")).visibility).toBe("visible");
    f.button("retry").click(); expect(f.retry).toHaveBeenCalledOnce();
    f.button("close").click(); expect(f.close).toHaveBeenCalledOnce();
    f.ui.dispose(); expect(getComputedStyle(f.area).visibility).toBe("visible");
  });

  it("does not let old controller cleanup reveal a replacement owner's unready paper", () => {
    const f = styledFixture();
    const next = createReaderLoadingUi({ root: f.root, uiText: key => key, icon: f.icon, isCurrent: () => true, onClose: f.close });
    cleanups.push(() => next.dispose());
    f.ui.dispose();
    expect(next.active).toBe(true); expect(getComputedStyle(f.area).visibility).toBe("hidden");
    expect(getComputedStyle(next.element).visibility).toBe("visible");
    next.dispose(); expect(getComputedStyle(f.area).visibility).toBe("visible");
  });
});

describe("operation-owned Reader loading surface", () => {
  it("mounts locally without stealing focus or hiding/moving the measurable paper", () => {
    const f = fixture();
    expect(f.ui.element.parentElement).toBe(f.root); expect(f.area.parentElement).toBe(f.root);
    expect(f.area.hidden).toBe(false); expect(f.area.hasAttribute("inert")).toBe(false); expect(f.area.style.height).toBe("600px");
    expect(document.activeElement).toBe(f.input); expect(f.root.classList.contains("obe-reader-loading-active")).toBe(true);
    expect(f.status().textContent).toBe("Opening book…"); expect(f.ui.element.getAttribute("role")).toBe("status");
    expect(f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-title")!.hidden).toBe(true);
    expect(f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-actions")!.hidden).toBe(true);
    expect(f.icon.mock.calls.map(([, name]) => name)).toEqual(["book-open", "x"]);
    expect(f.slow).not.toHaveBeenCalled();
  });
  it("renders only the supplied real title as text and updates the accessible cover label", () => {
    const f = fixture(); const title = '<img src=x onerror="bad()"> 真实书名'; f.ui.setTitle(title);
    const label = f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-title")!;
    expect(label.textContent).toBe(title); expect(label.hidden).toBe(false); expect(label.querySelector("img")).toBeNull();
    expect(f.image().alt).toBe(title);
    f.ui.setTitle("  "); expect(label.hidden).toBe(true); expect(f.image().alt).toBe("Opening book…");
  });
  it("shows a validated cover only after load and falls back after image failure without failing the book", () => {
    const f = fixture(); f.ui.setTitle("Book"); f.ui.setCover("data:image/png;base64,AA==");
    const image = f.image(); expect(image.hidden).toBe(true); expect(f.placeholder().hidden).toBe(false);
    image.dispatchEvent(new Event("load")); expect(image.hidden).toBe(false); expect(f.placeholder().hidden).toBe(true);
    image.dispatchEvent(new Event("error")); expect(image.hidden).toBe(true); expect(f.placeholder().hidden).toBe(false);
    expect(image.getAttribute("src")).toBeNull(); expect(f.ui.element.dataset.state).toBe("loading"); expect(f.status().textContent).toBe("Opening book…");
  });
  it.each([null, "https://example.invalid/cover.png", "javascript:bad()", "data:image/svg+xml;base64,AA==", "data:text/html;base64,AA=="])("rejects unsafe or missing cover %s", source => {
    const f = fixture(); f.ui.setCover(source);
    expect(f.image().getAttribute("src")).toBeNull(); expect(f.placeholder().hidden).toBe(false); expect(f.ui.active).toBe(true);
  });
  it("does not let a late old image event reveal the replacement request", () => {
    const f = fixture(); f.ui.setCover("data:image/png;base64,AA=="); const old = f.image();
    f.ui.setCover("data:image/jpeg;base64,AAAA"); const next = f.image(); expect(next).not.toBe(old);
    old.dispatchEvent(new Event("load")); expect(next.hidden).toBe(true); expect(f.placeholder().hidden).toBe(false);
    next.dispatchEvent(new Event("load")); expect(next.hidden).toBe(false); expect(f.placeholder().hidden).toBe(true);
  });
  it("covers 30 seconds across route-to-Reader handoff and notifies only once", () => {
    const f = fixture(); const next = document.createElement("div"); document.body.append(next);
    vi.advanceTimersByTime(20_000); f.ui.attach(next);
    expect(f.ui.element.parentElement).toBe(next); expect(f.root.classList.contains("obe-reader-loading-active")).toBe(false);
    vi.advanceTimersByTime(READER_LOADING_SLOW_MS - 20_000 - 1); expect(f.slow).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(f.slow).toHaveBeenCalledOnce(); expect(f.status().textContent).toBe(READER_LOADING_SLOW_MESSAGE);
    expect(f.ui.element.dataset.state).toBe("slow"); expect(f.button("retry").hidden).toBe(true); expect(f.button("wait").hidden).toBe(false);
    f.button("wait").click(); expect(f.status().textContent).toBe("Opening book…"); expect(f.button("wait").hidden).toBe(true);
    vi.advanceTimersByTime(90_000); expect(f.slow).toHaveBeenCalledOnce(); expect(f.ui.active).toBe(true);
  });
  it("moves input ownership, image creation and the remaining deadline to another document", () => {
    const f = fixture(); const frame = document.createElement("iframe"); document.body.append(frame);
    const nextDoc = frame.contentDocument!, nextWindow = frame.contentWindow!, nextRoot = nextDoc.createElement("div");
    nextDoc.body.append(nextRoot);
    Object.defineProperty(nextDoc, "win", { configurable: true, value: {
      createEl: (tag: string) => nextDoc.createElement(tag), createDiv: () => nextDoc.createElement("div"), createSpan: () => nextDoc.createElement("span"),
    } });
    vi.spyOn(nextWindow, "setTimeout").mockImplementation((handler, timeout) => window.setTimeout(handler, timeout));
    vi.spyOn(nextWindow, "clearTimeout").mockImplementation(id => window.clearTimeout(id));
    vi.advanceTimersByTime(20_000); f.ui.attach(nextRoot);
    expect(f.ui.element.ownerDocument).toBe(nextDoc); expect(f.ui.element.parentElement).toBe(nextRoot);
    const oldInput = new MouseEvent("click", { bubbles: true, cancelable: true }); f.area.dispatchEvent(oldInput);
    expect(oldInput.defaultPrevented).toBe(false);
    const nextInput = new Event("click", { bubbles: true, cancelable: true }); nextRoot.dispatchEvent(nextInput);
    expect(nextInput.defaultPrevented).toBe(true);
    f.ui.setCover("data:image/png;base64,AA=="); expect(f.image().ownerDocument).toBe(nextDoc);
    vi.advanceTimersByTime(10_000); expect(f.slow).toHaveBeenCalledOnce();
    f.button("close").click(); expect(f.close).toHaveBeenCalledOnce();
    f.ui.dispose(); frame.remove();
  });
  it("accepts a later success teardown after soft timeout instead of turning delay into a failure", () => {
    const f = fixture(); vi.advanceTimersByTime(READER_LOADING_SLOW_MS); expect(f.slow).toHaveBeenCalledOnce();
    f.ui.dispose(); expect(f.ui.active).toBe(false); expect(f.ui.element.isConnected).toBe(false);
    expect(f.root.classList.contains("obe-reader-loading-active")).toBe(false); vi.advanceTimersByTime(90_000); expect(f.slow).toHaveBeenCalledOnce();
  });
  it("keeps retry unavailable until the caller proves its old task settled, and consumes it once", () => {
    const f = fixture(); f.ui.setRetryable(true); expect(f.button("retry").hidden).toBe(true);
    f.ui.fail("Safe failure summary"); expect(f.ui.element.dataset.state).toBe("error"); expect(f.ui.element.getAttribute("role")).toBe("alert");
    expect(f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-spinner")!.hidden).toBe(true);
    expect(f.button("retry").disabled).toBe(true); f.button("retry").click(); expect(f.retry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(90_000); expect(f.slow).not.toHaveBeenCalled(); expect(f.status().textContent).toBe("Safe failure summary");
    f.ui.setRetryable(true); expect(f.button("retry").disabled).toBe(false);
    f.button("retry").click(); f.button("retry").click(); expect(f.retry).toHaveBeenCalledOnce(); expect(f.button("retry").disabled).toBe(true);
  });
  it("does not manufacture a retry for an operation without that capability", () => {
    const f = fixture({ retry: false }); f.ui.fail("Unavailable", true);
    expect(f.button("retry").hidden).toBe(true); expect(f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-actions")!.hidden).toBe(true);
    expect(f.button("close").hidden).toBe(false);
  });
  it("leaves a vetoed close visible and maps Escape to the same owned callback", () => {
    const f = fixture(); f.button("close").click(); expect(f.close).toHaveBeenCalledOnce(); expect(f.ui.active).toBe(true);
    expect(key(f.button("close"), "Escape").defaultPrevented).toBe(true); expect(f.close).toHaveBeenCalledTimes(2); expect(f.ui.active).toBe(true);
  });
  it("blocks only owned background input, not another leaf or direct programmatic work", () => {
    const f = fixture(); const background = vi.fn(), foreign = document.createElement("button"), foreignClick = vi.fn();
    f.root.addEventListener("click", background); document.body.append(foreign); foreign.addEventListener("click", foreignClick);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true }); f.area.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true); expect(background).not.toHaveBeenCalled();
    expect(key(f.input, "ArrowRight").defaultPrevented).toBe(true); foreign.click(); expect(foreignClick).toHaveBeenCalledOnce();
    const programmatic = vi.fn(); programmatic(); expect(programmatic).toHaveBeenCalledOnce(); expect(f.area.hidden).toBe(false);
    f.ui.dispose(); f.area.click(); expect(background).toHaveBeenCalledOnce();
  });
  it("traps user Tab inside its current controls without mount-time focus changes", () => {
    const f = fixture(); expect(document.activeElement).toBe(f.input);
    key(f.input, "Tab"); expect(document.activeElement).toBe(f.button("close"));
    f.ui.fail("Failed", true); key(f.button("close"), "Tab"); expect(document.activeElement).toBe(f.button("retry"));
    key(f.button("retry"), "Tab", true); expect(document.activeElement).toBe(f.button("close"));
  });
  it("releases its own root decoration without overwriting an absolute host or a later style owner", () => {
    const f = fixture({ position: "absolute" }); expect(f.root.style.position).toBe("absolute"); f.ui.dispose(); expect(f.root.style.position).toBe("absolute");
    const next = fixture(); expect(next.root.classList.contains("obe-reader-loading-positioned")).toBe(true);
    expect(next.root.style.position).toBe(""); next.root.style.position = "fixed";
    next.ui.dispose(); expect(next.root.style.position).toBe("fixed"); expect(next.root.classList.contains("obe-reader-loading-positioned")).toBe(false);
  });
  it("cannot clear a replacement surface or apply old title/cover/timeout callbacks", () => {
    const f = fixture(); const next = createReaderLoadingUi({ root: f.root, title: "New book", uiText: key => key, icon: f.icon,
      isCurrent: () => true, onClose: vi.fn() }); cleanups.push(() => next.dispose());
    expect(f.ui.active).toBe(false); f.ui.dispose(); f.ui.setTitle("Old book"); f.ui.setCover("data:image/png;base64,AA==");
    expect(next.element.querySelector(".obe-reader-loading-title")!.textContent).toBe("New book");
    expect(f.root.classList.contains("obe-reader-loading-active")).toBe(true); vi.advanceTimersByTime(30_000); expect(f.slow).not.toHaveBeenCalled();
  });
  it("cannot let a stale route handoff evict a different live root owner", () => {
    const old = fixture(), next = fixture(); old.stale(); old.ui.attach(next.root);
    expect(next.ui.active).toBe(true); expect(next.ui.element.parentElement).toBe(next.root);
    expect(next.root.classList.contains("obe-reader-loading-active")).toBe(true);
    expect(old.ui.active).toBe(false); expect(old.root.classList.contains("obe-reader-loading-active")).toBe(false);
  });
  it.each(["pointerdown", "touchstart"])("consumes background %s before paper input handlers", type => {
    const f = fixture(); const handler = vi.fn(); f.area.addEventListener(type, handler);
    const event = new Event(type, { bubbles: true, cancelable: true }); f.area.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true); expect(handler).not.toHaveBeenCalled();
  });
  it("keeps the timeout feedback until acknowledged and leaves a settled error message unchanged", () => {
    const f = fixture(); vi.advanceTimersByTime(READER_LOADING_SLOW_MS);
    f.ui.setMessage("Recovering pending highlights…"); expect(f.status().textContent).toBe(READER_LOADING_SLOW_MESSAGE);
    f.button("wait").click(); expect(f.status().textContent).toBe("Recovering pending highlights…");
    f.ui.fail("Safe error"); f.ui.setMessage("Late progress"); expect(f.status().textContent).toBe("Safe error");
  });
  it("fails closed when its operation is stale and releases listeners and timers on disposal", () => {
    const f = fixture(); f.stale(); f.ui.setTitle("Late"); f.ui.fail("Late failure", true);
    expect(f.status().textContent).toBe("Opening book…"); f.button("close").click(); expect(f.close).not.toHaveBeenCalled();
    expect(f.ui.active).toBe(false); vi.advanceTimersByTime(30_000); expect(f.slow).not.toHaveBeenCalled();
    f.area.dispatchEvent(new MouseEvent("click", { bubbles: true })); expect(f.root.classList.contains("obe-reader-loading-active")).toBe(false);
  });
  it("keeps its original surface visible while adding an idempotent fully interactive target", () => {
    const f = fixture(), target = document.createElement("div"); document.body.append(target);
    const original = f.ui.element; f.ui.addRoot(target); f.ui.addRoot(target); f.ui.addRoot(f.root);
    expect(f.ui.element).toBe(original); expect(original.parentElement).toBe(f.root);
    expect(target.querySelectorAll(".obe-reader-loading")).toHaveLength(1); expect(document.querySelectorAll(".obe-reader-loading")).toHaveLength(2);
    expect(document.activeElement).toBe(f.input);
    vi.advanceTimersByTime(0); // Flush the textarea's queued native selectionchange, not the loading deadline.
    expect(vi.getTimerCount()).toBe(1);
    target.querySelector<HTMLButtonElement>(".obe-reader-loading-close")!.click(); expect(f.close).toHaveBeenCalledOnce();
    expect(original.isConnected).toBe(true); expect(target.querySelector(".obe-reader-loading")).not.toBeNull();
  });
  it("shares title, progress and cover data while each root safely decodes its own image", () => {
    const f = fixture(), target = document.createElement("div"); document.body.append(target); f.ui.addRoot(target);
    f.ui.setTitle("Shared book"); f.ui.setMessage("Recovering pending highlights…"); f.ui.setCover("data:image/png;base64,AA==");
    const second = target.querySelector<HTMLImageElement>("img")!;
    for (const root of [f.root, target]) {
      expect(root.querySelector(".obe-reader-loading-title")!.textContent).toBe("Shared book");
      expect(root.querySelector(".obe-reader-loading-status")!.textContent).toBe("Recovering pending highlights…");
      expect(root.querySelector<HTMLImageElement>("img")!.src).toBe("data:image/png;base64,AA==");
    }
    f.image().dispatchEvent(new Event("load")); second.dispatchEvent(new Event("error"));
    expect(f.image().hidden).toBe(false); expect(second.hidden).toBe(true);
    expect(target.querySelector<HTMLElement>(".obe-reader-loading-placeholder")!.hidden).toBe(false);
    f.ui.setCover("data:image/jpeg;base64,AAAA"); const replacement = target.querySelector<HTMLImageElement>("img")!;
    second.dispatchEvent(new Event("load")); expect(replacement.hidden).toBe(true);
    f.ui.setCover(null); expect(f.image().getAttribute("src")).toBeNull(); expect(replacement.isConnected).toBe(false);
  });
  it("shares one original deadline and Continue acknowledgment across existing and later targets", () => {
    const f = fixture(), target = document.createElement("div"); document.body.append(target);
    vi.advanceTimersByTime(20_000); f.ui.addRoot(target); expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(9_999); expect(f.slow).not.toHaveBeenCalled(); vi.advanceTimersByTime(1);
    expect(f.slow).toHaveBeenCalledOnce();
    for (const root of [f.root, target]) expect(root.querySelector(".obe-reader-loading-status")!.textContent).toBe(READER_LOADING_SLOW_MESSAGE);
    target.querySelector<HTMLButtonElement>(".obe-reader-loading-wait")!.click();
    expect(document.activeElement).toBe(target.querySelector(".obe-reader-loading-close"));
    const later = document.createElement("div"); document.body.append(later); f.ui.addRoot(later);
    for (const root of [f.root, target, later]) {
      expect(root.querySelector<HTMLButtonElement>(".obe-reader-loading-wait")!.hidden).toBe(true);
      expect(root.querySelector(".obe-reader-loading-status")!.textContent).toBe("Opening book…");
    }
    vi.advanceTimersByTime(90_000); expect(f.slow).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
  it("shares safe failure and consumes Retry across both controls before invoking its owner", () => {
    const f = fixture(), target = document.createElement("div"); document.body.append(target); f.ui.addRoot(target);
    f.ui.fail("Shared safe error");
    const retry = target.querySelector<HTMLButtonElement>(".obe-reader-loading-retry")!;
    expect(retry.disabled).toBe(true); expect(f.button("retry").disabled).toBe(true);
    expect(target.querySelector(".obe-reader-loading")!.getAttribute("role")).toBe("alert");
    expect(target.querySelector(".obe-reader-loading-status")!.textContent).toBe("Shared safe error");
    f.ui.setRetryable(true); expect(retry.disabled).toBe(false); expect(f.button("retry").disabled).toBe(false);
    retry.click(); f.button("retry").click(); expect(f.retry).toHaveBeenCalledOnce();
    expect(retry.disabled).toBe(true); expect(f.button("retry").disabled).toBe(true);
    vi.advanceTimersByTime(30_000); expect(f.slow).not.toHaveBeenCalled();
  });
  it("merges to the target using the original element and removes every source or auxiliary resource", () => {
    const f = fixture(), target = document.createElement("div"); document.body.append(target); f.ui.addRoot(target);
    const original = f.ui.element, auxiliary = target.querySelector<HTMLElement>(".obe-reader-loading")!;
    const oldClose = auxiliary.querySelector<HTMLButtonElement>(".obe-reader-loading-close")!;
    vi.advanceTimersByTime(20_000); f.ui.attach(target);
    expect(f.ui.element).toBe(original); expect(original.parentElement).toBe(target); expect(auxiliary.isConnected).toBe(false);
    expect(target.querySelectorAll(".obe-reader-loading")).toHaveLength(1); expect(f.root.classList.contains("obe-reader-loading-active")).toBe(false);
    oldClose.click(); expect(f.close).not.toHaveBeenCalled();
    const unblocked = new MouseEvent("click", { bubbles: true, cancelable: true }); f.area.dispatchEvent(unblocked);
    expect(unblocked.defaultPrevented).toBe(false); vi.advanceTimersByTime(10_000); expect(f.slow).toHaveBeenCalledOnce();
    f.ui.dispose(); expect(target.classList.contains("obe-reader-loading-active")).toBe(false); expect(vi.getTimerCount()).toBe(0);
  });
  it("gates nested target backgrounds but permits both surfaces and unrelated leaves", () => {
    const f = fixture(), target = document.createElement("div"), foreign = document.createElement("button");
    f.root.append(target); document.body.append(foreign); f.ui.addRoot(target);
    for (const root of [f.root, target]) {
      const event = new Event("pointerdown", { bubbles: true, cancelable: true }); root.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
    }
    const other = new MouseEvent("click", { bubbles: true, cancelable: true }); foreign.dispatchEvent(other); expect(other.defaultPrevented).toBe(false);
    const close = target.querySelector<HTMLButtonElement>(".obe-reader-loading-close")!;
    key(target, "Tab"); expect(document.activeElement).toBe(close);
    close.click(); expect(f.close).toHaveBeenCalledOnce(); key(close, "Escape"); expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.ui.active).toBe(true); expect(f.ui.element.isConnected).toBe(true);
  });
  it("does not let stale addRoot or replacement cleanup evict a current target owner", () => {
    const f = fixture(), other = fixture(), oldTarget = document.createElement("div"); document.body.append(oldTarget); f.ui.addRoot(oldTarget);
    f.stale(); f.ui.addRoot(other.root);
    expect(f.ui.active).toBe(false); expect(oldTarget.classList.contains("obe-reader-loading-active")).toBe(false);
    expect(other.ui.active).toBe(true); expect(other.ui.element.parentElement).toBe(other.root);
    const replacement = createReaderLoadingUi({ root: other.root, title: "Replacement", uiText: key => key, icon: f.icon,
      isCurrent: () => true, onClose: vi.fn() }); cleanups.push(() => replacement.dispose());
    other.ui.dispose(); expect(replacement.active).toBe(true); expect(replacement.element.parentElement).toBe(other.root);
  });
  it("retains two-document input ownership until merging and cleans the former document afterward", () => {
    const f = fixture(), frame = document.createElement("iframe"); document.body.append(frame);
    const doc = frame.contentDocument!, win = frame.contentWindow!, target = doc.createElement("div"); doc.body.append(target);
    Object.defineProperty(doc, "win", { configurable: true, value: { createDiv: () => doc.createElement("div"), createSpan: () => doc.createElement("span"), createEl: (tag: string) => doc.createElement(tag) } });
    vi.spyOn(win, "setTimeout").mockImplementation((handler, timeout) => window.setTimeout(handler, timeout));
    vi.spyOn(win, "clearTimeout").mockImplementation(id => window.clearTimeout(id));
    f.ui.addRoot(target); expect(f.ui.element.ownerDocument).toBe(document);
    for (const root of [f.root, target]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true }); root.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
    }
    f.ui.setTitle("Across documents"); expect(target.querySelector(".obe-reader-loading-title")!.textContent).toBe("Across documents");
    const original = f.ui.element; f.ui.attach(target); expect(original.ownerDocument).toBe(doc); expect(original.parentElement).toBe(target);
    const released = new MouseEvent("click", { bubbles: true, cancelable: true }); f.area.dispatchEvent(released); expect(released.defaultPrevented).toBe(false);
    f.ui.dispose(); const unblocked = new MouseEvent("click", { bubbles: true, cancelable: true }); target.dispatchEvent(unblocked);
    expect(unblocked.defaultPrevented).toBe(false); frame.remove();
  });

  it("enlarges the cover within both local axes without a shelf-card pixel cap", () => {
    const declaration = loadingStyleDeclarations();
    expect(declaration(".obe-reader-loading-card", "width")).toBe("100%");
    expect(declaration(".obe-reader-loading-cover", "width").replace(/\s/g, "")).toBe("min(84cqw,44cqh,100%)");
    expect(declaration(".obe-reader-loading-cover", "aspect-ratio")).toBe("2/3");
    expect(declaration(".obe-reader-loading-cover > img", "object-fit")).toBe("contain");
    expect(declaration(".obe-reader-loading", "container-type")).toBe("size");
    expect(declaration(".obe-reader-loading-card", "container-type")).toBe("");
    expect(declaration(".obe-reader-loading-card", "overflow-y")).toBe("auto");
  });
  it.each([
    { name: "phone portrait", width: 390, height: 844, top: 44, bottom: 34, side: 0 },
    { name: "phone landscape", width: 844, height: 390, top: 0, bottom: 21, side: 44 },
    { name: "narrow leaf", width: 280, height: 700, top: 0, bottom: 0, side: 0 },
    { name: "tablet", width: 820, height: 1180, top: 24, bottom: 20, side: 0 },
    { name: "desktop", width: 1440, height: 1000, top: 0, bottom: 0, side: 0 },
    { name: "short split", width: 500, height: 260, top: 0, bottom: 0, side: 0 },
  ])("keeps enlarged-cover policy inside the local $name region", ({ width, height, top, bottom, side }) => {
    const declaration = loadingStyleDeclarations(), expression = declaration(".obe-reader-loading-cover", "width").replace(/\s/g, "");
    expect(expression).toMatch(/^min\((?:\d+(?:cqw|cqh|%|px),)*\d+(?:cqw|cqh|%|px)\)$/);
    const contentWidth = width - 2 * Math.max(20, side), contentHeight = height - Math.max(24, top) - Math.max(24, bottom);
    const cardWidth = contentWidth - 16;
    // CSS policy arithmetic only: JSDOM does not paint or resolve container units.
    const values = Array.from(expression.matchAll(/(\d+)(cqw|cqh|%|px)/g), ([, value, unit]) =>
      Number(value) * (unit === "cqw" ? contentWidth / 100 : unit === "cqh" ? contentHeight / 100 : unit === "%" ? cardWidth / 100 : 1));
    const coverWidth = Math.min(...values), coverHeight = coverWidth * 1.5;
    expect(coverWidth).toBeGreaterThan(Math.min(220, contentWidth * .55, contentHeight * .28));
    expect(coverWidth).toBeLessThanOrEqual(cardWidth);
    expect(coverHeight).toBeLessThanOrEqual(contentHeight * .66 + .001);
    if (contentHeight >= 300) expect(coverHeight + 55 + 16 + 16).toBeLessThanOrEqual(contentHeight);
    else expect(declaration(".obe-reader-loading-card", "overflow-y")).toBe("auto");
  });
  it("resolves safe insets locally while preserving the independent close and scrollable recovery card", () => {
    const declaration = loadingStyleDeclarations();
    const overlay = (property: string) => declaration(".obe-reader-loading", property);
    const close = (property: string) => declaration(".obe-reader-loading button.obe-reader-loading-close", property);
    for (const edge of ["top", "right", "bottom", "left"]) {
      const value = overlay(`--obe-loading-safe-${edge}`);
      expect(value).toContain(`var(--obe-reader-safe-${edge},`);
      expect(value).toContain(`var(--safe-area-inset-${edge},0px)`);
      expect(value).toContain(`env(safe-area-inset-${edge},0px)`);
    }
    expect(overlay("--obe-loading-safe-top")).toContain("var(--obe-extra-top,0px)");
    expect(overlay("padding")).toContain("--obe-loading-safe-top");
    expect(overlay("padding")).toContain("--obe-loading-safe-bottom");
    expect(close("top")).toContain("--obe-loading-safe-top"); expect(close("right")).toContain("--obe-loading-safe-right");
    expect(close("width")).toBe("44px"); expect(close("height")).toBe("44px"); expect(close("position")).toBe("absolute");
    expect(declaration(".obe-reader-loading-card", "max-height")).toBe("100%");
    expect(declaration(".obe-reader-loading-actions", "flex-wrap")).toBe("wrap");
  });
  it("uses a root-local opaque centered frame, proportional cover, visible controls and reduced-motion policy", () => {
    const f = fixture(); const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.body.append(style);
    const frame = getComputedStyle(f.ui.element), card = getComputedStyle(f.ui.element.querySelector<HTMLElement>(".obe-reader-loading-card")!);
    expect([frame.position, frame.inset, frame.display, frame.placeItems]).toEqual(["absolute", "0px", "grid", "center"]);
    expect(card.alignItems).toBe("center"); expect(card.overflowY).toBe("auto");
    expect(getComputedStyle(f.button("close")).minHeight).toBe("44px"); expect(f.area.style.height).toBe("600px");
    expect(style.textContent).toContain(".obe-reader-loading-cover > img"); expect(style.textContent).toContain("object-fit:contain");
    expect(style.textContent).toContain("@media (prefers-reduced-motion:reduce) { .obe-reader-loading-spinner { animation:none; } }");
  });
});
