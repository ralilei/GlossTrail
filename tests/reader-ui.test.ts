import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../src/i18n";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import { isProjectionCoverageV1, sameProjectionCoverage } from "../src/data/reader-data-contracts";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { combinedRuntimeSource, findRuntimeClassMethod } from "./helpers/runtime-sources";
import { createReaderUi, createReaderContentsUi, createReaderSheetUi, readReaderContentsLayout, visibleReaderTextPoint, type ReaderUiOptions, type ReaderContentsState, type ReaderReadingStateNotice } from "../src/reader-ui";

describe("G4 reader contents", () => {
  function contentsFixture() {
    const root = document.createElement("section");
    const panels = { chapters: document.createElement("div"), bookmarks: document.createElement("div"), highlights: document.createElement("div") };
    for (const [tab, panel] of Object.entries(panels)) { panel.textContent = `${tab} body`; root.append(panel); }
    document.body.append(root);
    const state: ReaderContentsState = { tab: "chapters", scrollTop: { chapters: 0, bookmarks: 0, highlights: 0 },
      lastCollectionTab: "bookmarks" };
    const onTabChange = vi.fn(), requestClose = vi.fn(), onDeleteSelection = vi.fn();
    const header = { title: "Actual book title", position: "Page 3 of 10" };
    const selection = { active: false, count: 0, busy: false, canDelete: false };
    const onStartSelection = vi.fn(() => { selection.active = true; });
    const onCancelSelection = vi.fn(() => { selection.active = false; selection.count = 0; });
    let current = true;
    const ui = createReaderContentsUi({ root, panels, state,
      uiText: (key: string, ...args: unknown[]) => args.reduce<string>((text, value, index) => text.replace(`{${index}}`, String(value)), key),
      icon: (element: HTMLElement, name: string) => { element.dataset.icon = name; }, onTabChange, requestClose, isCurrent: () => current,
      getHeader: () => header, getSelection: () => ({ ...selection, available: state.tab !== "chapters" }),
      onStartSelection, onCancelSelection, onDeleteSelection });
    return { root, panels, state, ui, header, selection, onTabChange, requestClose, onStartSelection, onCancelSelection,
      onDeleteSelection, stale() { current = false; } };
  }

  it("uses the shared sheet header to close once after a deliberate downward drag", () => {
    const f = contentsFixture(); f.ui.show("bookmarks");
    const header = f.ui.element.querySelector<HTMLElement>(".obe-reader-contents-header")!;
    const pointer = (type: string, target: EventTarget, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y });
      target.dispatchEvent(event);
    };
    pointer("pointerdown", header, 100, 30); pointer("pointermove", document, 102, 70);
    expect(f.requestClose).not.toHaveBeenCalled();
    pointer("pointermove", document, 103, 110); pointer("pointerup", document, 103, 110);
    expect(f.requestClose).toHaveBeenCalledOnce(); expect(f.onDeleteSelection).not.toHaveBeenCalled();
    expect(f.ui.element.classList.contains("obe-reader-sheet")).toBe(true); f.ui.dispose();
  });

  it.each(["chapters", "bookmarks", "highlights"] as const)("does not deliver a moved %s row's release click to its caller", tab => {
    const f = contentsFixture(); f.ui.show(tab);
    const row = document.createElement("div"), control = document.createElement("button"), text = document.createElement("span");
    text.textContent = "Target row"; control.append(text); row.append(control); f.panels[tab].append(row);
    const navigate = vi.fn(); row.addEventListener("click", navigate);
    const pointer = (type: string, target: EventTarget, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0,
        buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y }); target.dispatchEvent(event); return event;
    };
    pointer("pointerdown", text, 100, 100);
    expect(pointer("pointermove", document, 510, 100).defaultPrevented).toBe(false);
    pointer("pointerup", document, 510, 100);
    const release = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); text.dispatchEvent(release);
    expect(release.defaultPrevented).toBe(true); expect(navigate).not.toHaveBeenCalled();
    expect(f.requestClose).not.toHaveBeenCalled(); expect(f.ui.element.hidden).toBe(false); expect(f.state.tab).toBe(tab);
    pointer("pointerdown", text, 100, 100); pointer("pointerup", document, 100, 100);
    text.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); control.click();
    expect(navigate).toHaveBeenCalledTimes(2); f.ui.dispose();
  });
  it("shares edge-to-edge sheet structure without moving caller-owned tab bodies", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    expect(f.ui.element.classList.contains("obe-reader-sheet")).toBe(true);
    expect(f.ui.element.querySelector(".obe-reader-sheet-header")).toBe(f.ui.element.querySelector(".obe-reader-contents-header"));
    expect(f.ui.element.querySelector(".obe-reader-sheet-body")).toBe(f.ui.element.querySelector(".obe-reader-contents-panels"));
    expect(f.panels.chapters.parentElement).toBe(f.ui.element.querySelector(".obe-reader-contents-panels"));
    f.ui.dispose(); expect(f.panels.chapters.parentElement).toBe(f.root);
  });

  it("owns one header and fixed tabs outside the reusable panel bodies", () => {
    const f = contentsFixture();
    expect(f.ui.element.hidden).toBe(true);
    f.ui.show("chapters");
    expect(f.ui.element.getAttribute("role")).toBe("dialog");
    expect(f.ui.element.querySelectorAll('[role="tab"]')).toHaveLength(3);
    expect(f.ui.element.querySelectorAll('[role="tabpanel"]')).toHaveLength(3);
    expect(f.panels.chapters.parentElement).toBe(f.ui.element.querySelector(".obe-reader-contents-panels"));
    expect(f.ui.element.querySelector(".obe-reader-contents-header")).not.toBe(f.panels.chapters);
    f.panels.chapters.replaceChildren(document.createTextNode("rebuilt chapters"));
    expect(f.ui.element.querySelector(".obe-reader-contents-close")).not.toBeNull();
    expect(f.ui.element.querySelectorAll('[role="tab"]')).toHaveLength(3);
  });

  it("preserves independent tab scroll across switches and closing", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    f.panels.chapters.scrollTop = 140; f.ui.show("bookmarks");
    f.panels.bookmarks.scrollTop = 70; f.ui.show("highlights");
    f.panels.highlights.scrollTop = 240; f.ui.hide();
    expect(f.state.scrollTop).toEqual({ chapters: 140, bookmarks: 70, highlights: 240 });
    f.ui.show("chapters"); expect(f.panels.chapters.scrollTop).toBe(140);
    f.ui.show("bookmarks"); expect(f.panels.bookmarks.scrollTop).toBe(70);
    f.ui.show("highlights"); expect(f.panels.highlights.scrollTop).toBe(240);
    expect(f.state.lastCollectionTab).toBe("highlights");
  });

  it("exposes only the selected tab body and supports roving keyboard focus", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    const tabs = Array.from(f.ui.element.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    tabs[0].focus(); tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(tabs[1]); expect(f.state.tab).toBe("bookmarks");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true"); expect(tabs[1].tabIndex).toBe(0);
    expect(tabs[0].tabIndex).toBe(-1); expect(f.panels.chapters.hidden).toBe(true);
    expect(f.panels.chapters.inert).toBe(true); expect(f.panels.bookmarks.hidden).toBe(false);
    tabs[1].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    expect(f.state.tab).toBe("highlights"); expect(document.activeElement).toBe(tabs[2]);
  });

  it("restores scroll after a data-only panel rebuild without changing tab", () => {
    const f = contentsFixture(); f.ui.show("bookmarks");
    f.panels.bookmarks.scrollTop = 81; f.ui.captureScroll();
    f.panels.bookmarks.replaceChildren(document.createElement("button")); f.panels.bookmarks.scrollTop = 0;
    f.ui.restoreScroll(); expect(f.panels.bookmarks.scrollTop).toBe(81); expect(f.state.tab).toBe("bookmarks");
  });

  it("uses a check close control without expansion and delegates close exactly once", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    expect(f.ui.element.querySelector(".obe-reader-contents-expand")).toBeNull();
    const close = f.ui.element.querySelector(".obe-reader-contents-close") as HTMLButtonElement;
    expect(close.dataset.icon).toBe("check"); close.click();
    expect(f.requestClose).toHaveBeenCalledOnce();
    // The host owns dirty-exit refusal and the actual hiding/overlay release.
    expect(f.ui.element.hidden).toBe(false); expect(f.onDeleteSelection).not.toHaveBeenCalled();
  });

  it("does not mutate a stale reader from old tab, selection or close controls", () => {
    const f = contentsFixture(); f.ui.show("bookmarks"); f.onTabChange.mockClear(); f.onCancelSelection.mockClear(); f.stale();
    (f.ui.element.querySelectorAll('[role="tab"]')[2] as HTMLButtonElement).click();
    (f.ui.element.querySelector(".obe-reader-contents-select") as HTMLButtonElement).click();
    (f.ui.element.querySelector(".obe-reader-contents-close") as HTMLButtonElement).click();
    expect(f.state.tab).toBe("bookmarks");
    expect(f.onTabChange).not.toHaveBeenCalled(); expect(f.requestClose).not.toHaveBeenCalled();
    expect(f.onStartSelection).not.toHaveBeenCalled(); expect(f.onCancelSelection).not.toHaveBeenCalled();
  });

  it("refreshes real book header metadata without changing tabs or panel contents", () => {
    const f = contentsFixture(); f.ui.show("bookmarks"); f.onTabChange.mockClear();
    const title = f.ui.element.querySelector(".obe-reader-contents-title")!;
    expect(title.textContent).toBe(f.header.title); expect(title.getAttribute("title")).toBe(f.header.title);
    expect(f.ui.element.querySelector(".obe-reader-contents-position")?.textContent).toBe(f.header.position);
    f.header.title = "A much longer title"; f.header.position = ""; f.ui.refresh();
    expect(title.textContent).toBe(f.header.title);
    expect(f.ui.element.querySelector(".obe-reader-contents-position")?.textContent).toBe("");
    expect(f.state.tab).toBe("bookmarks"); expect(f.panels.bookmarks.textContent).toBe("bookmarks body");
    expect(f.onTabChange).not.toHaveBeenCalled(); expect(f.onDeleteSelection).not.toHaveBeenCalled();
  });

  it("delegates selection and deletion while keeping share permanently disabled", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    const select = f.ui.element.querySelector(".obe-reader-contents-select") as HTMLButtonElement;
    const footer = f.ui.element.querySelector(".obe-reader-contents-footer") as HTMLElement;
    expect(select.hidden).toBe(true); expect(footer.hidden).toBe(true);
    f.ui.show("bookmarks"); select.click(); expect(f.onStartSelection).toHaveBeenCalledOnce();
    expect(footer.hidden).toBe(false); expect(select.dataset.icon).toBe("close");
    const share = f.ui.element.querySelector(".obe-reader-contents-share") as HTMLButtonElement;
    const remove = f.ui.element.querySelector(".obe-reader-contents-delete") as HTMLButtonElement;
    expect(share.disabled).toBe(true); expect(share.getAttribute("aria-label")).toBe("Share (planned)");
    expect(remove.disabled).toBe(true); remove.click(); expect(f.onDeleteSelection).not.toHaveBeenCalled();
    f.selection.count = 2; f.selection.canDelete = true; f.ui.refresh();
    expect(f.ui.element.querySelector(".obe-reader-contents-selection-count")?.textContent).toBe("Selected: 2");
    share.click(); expect(f.onDeleteSelection).not.toHaveBeenCalled(); remove.click();
    expect(f.onDeleteSelection).toHaveBeenCalledOnce(); expect(f.requestClose).not.toHaveBeenCalled();
    f.selection.busy = true; f.ui.refresh(); expect(remove.disabled).toBe(true);
    select.click(); expect(f.selection.active).toBe(false); expect(footer.hidden).toBe(true);
  });

  it("rejects direct deletion dispatch through every disabled or stale selection guard", () => {
    const f = contentsFixture(); f.ui.show("bookmarks");
    const remove = f.ui.element.querySelector(".obe-reader-contents-delete") as HTMLButtonElement;
    for (const invalid of [{ active: false }, { count: 0 }, { canDelete: false }, { busy: true }]) {
      Object.assign(f.selection, { active: true, count: 2, canDelete: true, busy: false }, invalid); f.ui.refresh();
      remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(f.onDeleteSelection).not.toHaveBeenCalled();
    }
    f.ui.show("chapters"); Object.assign(f.selection, { active: true, count: 2, canDelete: true, busy: false });
    remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(f.onDeleteSelection).not.toHaveBeenCalled();
    f.ui.show("bookmarks"); Object.assign(f.selection, { active: true, count: 2, canDelete: true, busy: false }); f.ui.refresh();
    remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(f.onDeleteSelection).toHaveBeenCalledOnce();
    f.onDeleteSelection.mockClear(); f.stale();
    remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(f.onDeleteSelection).not.toHaveBeenCalled();
  });

  it("clears selection on tab switches and hide without dispatching deletions", () => {
    const f = contentsFixture(); f.ui.show("bookmarks");
    f.selection.active = true; f.selection.count = 2; f.ui.refresh();
    f.panels.bookmarks.scrollTop = 73; f.ui.show("highlights");
    expect(f.selection.active).toBe(false); expect(f.selection.count).toBe(0); expect(f.state.scrollTop.bookmarks).toBe(73);
    f.selection.active = true; f.selection.count = 1; f.ui.refresh(); f.ui.hide();
    expect(f.selection.active).toBe(false); expect(f.selection.count).toBe(0);
    expect(f.onDeleteSelection).not.toHaveBeenCalled();
  });

  it("prevents ancestor scrolling during programmatic contents tab focus", () => {
    const f = contentsFixture(); f.ui.show("chapters");
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!options?.preventScroll) f.root.scrollTop += 37;
      focus.call(this, options);
    });
    const tab = f.ui.element.querySelector('[role="tab"]')!;
    tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(f.state.tab).toBe("bookmarks"); expect(f.root.scrollTop).toBe(0);
    expect(document.activeElement).toBe(f.ui.element.querySelector('[aria-selected="true"]'));
  });

  it("prevents ancestor scrolling during menu focus and overlay focus restoration", () => {
    const f = createFixture(); const ui = createReaderUi(f.options);
    const focus = HTMLElement.prototype.focus;
    ui.menuButton.focus();
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!options?.preventScroll) f.root.scrollTop += 37;
      focus.call(this, options);
    });
    ui.openMenu(); expect(f.root.scrollTop).toBe(0);
    ui.closeMenu(); expect(f.root.scrollTop).toBe(0); expect(document.activeElement).toBe(ui.menuButton);
    ui.dispose();
  });

  it("keeps host button chrome out of selection controls and flat contents rows", () => {
    const f = contentsFixture(); f.root.classList.add("obe-reader-v2", "g4-host-buttons");
    const style = document.createElement("style");
    style.textContent = readFileSync("styles.css", "utf8") + `.g4-host-buttons button:not(.clickable-icon) {
      background:#fff; border-radius:999px; box-shadow:0 0 0 5px red; height:32px;
      justify-content:center; padding:18px; font-size:20px; appearance:auto;
    }`;
    f.root.append(style); f.ui.show("bookmarks");
    (f.ui.element.querySelector(".obe-reader-contents-select") as HTMLButtonElement).click();
    for (const selector of [".obe-reader-contents-select", ".obe-reader-contents-close", ".obe-reader-contents-share", ".obe-reader-contents-delete"]) {
      const computed = getComputedStyle(f.ui.element.querySelector(selector)!);
      expect(computed.height, selector).toBe("44px"); expect(computed.minHeight, selector).toBe("44px");
      expect(computed.padding, selector).toBe("12px"); expect(computed.boxShadow, selector).toBe("none");
      expect(computed.appearance, selector).toBe("none");
    }
    const recordSelect = document.createElement("button"); recordSelect.className = "obe-contents-select-record";
    recordSelect.hidden = true; f.panels.bookmarks.append(recordSelect);
    expect(getComputedStyle(recordSelect).display).toBe("none");
    recordSelect.hidden = false; expect(getComputedStyle(recordSelect).display).toBe("flex");
    const chapter = document.createElement("div"); chapter.className = "obe-toc-item active"; f.panels.chapters.append(chapter);
    const chapterRow = document.createElement("div"); chapterRow.className = "obe-toc-row"; chapter.append(chapterRow);
    const computed = getComputedStyle(chapter);
    expect(getComputedStyle(chapterRow).borderBottomWidth).toBe("0px");
    expect(computed.borderRadius).toBe("0px"); expect(computed.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    const computedPanel = getComputedStyle(f.ui.element);
    expect(computedPanel.height).toBe("92%"); expect(computedPanel.maxHeight).toContain("--obe-reader-safe-top");
    expect(computedPanel.maxHeight).not.toContain("--obe-reader-safe-bottom");
    expect(f.ui.element.querySelector(".obe-reader-contents-expand")).toBeNull();
  });

  it.each([375, 430, 768, 1024, 1366])("anchors contents to reader edges at width %s without a fixed popover cap (CSSOM only)", (width) => {
    const f = contentsFixture(); f.root.classList.add("obe-reader-v2"); f.root.style.width = `${width}px`;
    const otherLeaf = document.createElement("section"); document.body.append(otherLeaf);
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    f.ui.show("bookmarks"); const panel = getComputedStyle(f.ui.element);
    expect(f.ui.element.parentElement).toBe(f.root); expect(otherLeaf.contains(f.ui.element)).toBe(false);
    expect([panel.left, panel.right, panel.bottom]).toEqual(["0px", "0px", "0px"]);
    expect(panel.width).toBe("auto"); expect(panel.height).toBe("92%");
    expect(panel.maxHeight).toContain("--obe-reader-safe-top"); expect(panel.maxHeight).not.toContain("560px");
    const body = getComputedStyle(f.panels.bookmarks);
    expect(body.paddingBottom).toContain("--obe-reader-safe-bottom");
    expect(panel.paddingLeft).toContain("--obe-reader-safe-left");
    (f.ui.element.querySelector(".obe-reader-contents-select") as HTMLButtonElement).click();
    expect(getComputedStyle(f.panels.bookmarks).paddingBottom).toBe("12px");
    const footer = getComputedStyle(f.ui.element.querySelector(".obe-reader-contents-footer")!);
    expect(footer.paddingBottom).toContain("--obe-reader-safe-bottom");
    expect(panel.paddingRight).toContain("--obe-reader-safe-right");
  });

  it("reports only bounded loaded-layout evidence without content or stylesheet data", () => {
    const f = contentsFixture(); f.root.classList.add("obe-reader-v2");
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    expect(readReaderContentsLayout(f.ui.element)).toEqual({ expected:"contents-7", actual:"contents-7", scoped:true, matches:true });
    f.ui.element.style.setProperty("--obe-contents-layout-revision", "private arbitrary CSS value");
    expect(readReaderContentsLayout(f.ui.element)).toEqual({ expected:"contents-7", actual:"unknown", scoped:true, matches:false });
    f.ui.element.style.removeProperty("--obe-contents-layout-revision"); style.remove();
    expect(readReaderContentsLayout(f.ui.element), JSON.stringify({ layout:readReaderContentsLayout(f.ui.element), sheets:document.styleSheets.length }))
      .toEqual({ expected:"contents-7", actual:"missing", scoped:true, matches:false });
    f.root.classList.remove("obe-reader-v2");
    expect(readReaderContentsLayout(f.ui.element)).toEqual({ expected:"contents-7", actual:"unknown", scoped:false, matches:false });
    expect(readReaderContentsLayout()).toEqual({ expected:"contents-7", actual:"unknown", scoped:false, matches:false });
  });

  it.each([375, 393, 430, 900])("keeps explicit contents layout contracts under later host typography at width %s (CSSOM only)", (width) => {
    const f = contentsFixture(); f.root.classList.add("obe-reader-v2", "g4-host-typography"); f.root.style.width = `${width}px`;
    const style = document.createElement("style");
    style.textContent = readFileSync("styles.css", "utf8") + `
      .g4-host-typography h2 { margin:32px; white-space:normal; max-width:90px; }
      .g4-host-typography p { margin:24px; white-space:normal; }
      .g4-host-typography button { width:100%; max-width:100%; height:32px; padding:18px; border-radius:999px; }
    `;
    f.root.append(style); f.header.title = "很长的书名与副标题 ".repeat(20); f.ui.show("highlights");
    const item = document.createElement("div"); item.className = "obe-hl-item";
    item.innerHTML = '<button class="obe-contents-select-record" hidden></button><div class="obe-hl-dot"></div><button class="obe-hl-body"><div class="obe-hl-lead"><div class="obe-hl-text">Long quotation with natural wrapping</div><span class="obe-hl-page">926</span></div><div class="obe-hl-comment">Note</div><div class="obe-hl-chapter">Chapter</div><div class="obe-hl-date">Today</div></button>';
    f.panels.highlights.append(item);
    const bookmark = document.createElement("div"); bookmark.className = "obe-bookmark-item";
    bookmark.innerHTML = '<button class="obe-contents-select-record" hidden></button><button class="obe-bookmark-go"><span class="obe-bookmark-body"><span class="obe-bookmark-location">Long chapter title</span><span class="obe-bookmark-page">542</span><span class="obe-bookmark-date">Today</span></span></button>';
    f.panels.bookmarks.append(bookmark);
    const css = (selector: string) => getComputedStyle(f.ui.element.querySelector(selector)!);
    expect(css(".obe-reader-contents-title").whiteSpace).toBe("nowrap");
    expect(css(".obe-reader-contents-title").textOverflow).toBe("ellipsis");
    expect(css(".obe-reader-contents-title").maxWidth).toBe("100%");
    expect(css(".obe-reader-contents-position").gridColumn).toBe("1 / -1");
    expect(css(".obe-reader-contents-position").whiteSpace).toBe("nowrap");
    expect(css(".obe-reader-contents-close").maxWidth).toBe("44px");
    expect(css(".obe-hl-dot").gridColumn).toBe("1"); expect(css(".obe-hl-body").gridColumn).toBe("2");
    expect(css(".obe-hl-body").display).toBe("flex"); expect(css(".obe-hl-body").flexDirection).toBe("column");
    expect(css(".obe-hl-body").flexGrow).toBe("0"); expect(css(".obe-hl-item").flexGrow).toBe("0");
    expect(css(".obe-hl-lead").display).toBe("flex"); expect(css(".obe-hl-text").minWidth).toBe("0px");
    for (const selector of [".obe-hl-page", ".obe-bookmark-page"]) {
      expect(css(selector).textAlign).toBe("end"); expect(css(selector).whiteSpace).toBe("nowrap");
    }
    for (const selector of [".obe-hl-date", ".obe-bookmark-date"]) expect(css(selector).textAlign).toBe("start");
    f.selection.active = true; f.ui.refresh();
    expect(css(".obe-hl-dot").gridColumn).toBe("2"); expect(css(".obe-hl-body").gridColumn).toBe("3");
    expect(css(".obe-contents-select-record").gridColumn).toBe("1");
    expect(css(".obe-reader-contents-footer").justifyContent).toBe("space-between");
    expect(css(".obe-reader-contents-panels").minHeight).toBe("0px");
    f.ui.show("chapters"); const select = f.ui.element.querySelector<HTMLButtonElement>(".obe-reader-contents-select")!;
    expect(css(".obe-reader-contents-select").display).toBe("none"); expect(select.disabled).toBe(true);
    select.dispatchEvent(new MouseEvent("click", { bubbles:true })); expect(f.onStartSelection).not.toHaveBeenCalled();
    expect(css(".obe-reader-contents-footer").display).toBe("none");
    expect(f.ui.element.querySelector(".obe-reader-contents-title")?.textContent).toBe(f.header.title);
  });

  it("isolates tab state and accessible ids between reader instances", () => {
    const a = contentsFixture(), b = contentsFixture(); a.ui.show("bookmarks"); b.ui.show("chapters");
    expect(a.state.tab).toBe("bookmarks"); expect(b.state.tab).toBe("chapters");
    const ids = [a.ui.element, b.ui.element].flatMap((element) => Array.from(element.querySelectorAll<HTMLElement>('[role="tab"]'), (tab) => tab.id));
    expect(new Set(ids).size).toBe(6);
  });

  it("restores original panel placement and attributes when disposed", () => {
    const f = contentsFixture(); f.ui.show("highlights"); f.panels.highlights.scrollTop = 55;
    f.ui.dispose(); f.ui.dispose();
    expect(f.root.querySelector(".obe-reader-contents")).toBeNull();
    expect(Array.from(f.root.children)).toEqual(Object.values(f.panels));
    for (const panel of Object.values(f.panels)) {
      expect(panel.hidden).toBe(false); expect(panel.hasAttribute("role")).toBe(false);
      expect(panel.classList.contains("obe-reader-contents-body")).toBe(false);
    }
    expect(f.state.scrollTop.highlights).toBe(55);
  });
});

describe("G4 visible bookmark point", () => {
  const originalClientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  const originalBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
  afterEach(() => {
    if (originalClientRects) Object.defineProperty(Range.prototype, "getClientRects", originalClientRects);
    else Reflect.deleteProperty(Range.prototype, "getClientRects");
    if (originalBounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalBounds);
    else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  function pointFixture(text = "abcdefghi", left = 0) {
    const clip = document.createElement("div"), flow = document.createElement("div");
    flow.append(document.createTextNode(text)); clip.append(flow); document.body.append(clip);
    vi.spyOn(clip, "getBoundingClientRect").mockReturnValue(new DOMRect(left, 0, 60, 20));
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function (this: Range) {
      const rects = [];
      for (let index = this.startOffset; index < this.endOffset; index++) rects.push(new DOMRect(left + (index - 3) * 20, 0, 20, 20));
      return rects;
    } });
    return { clip, flow, node: flow.firstChild! };
  }

  it("skips the chapter probe only for a single plain long flow and leaves the live selection intact", () => {
    const f = pointFixture("xx😀abc"), section = document.createElement("section");
    section.className = "obe-section";
    section.append(f.node);
    f.flow.classList.add("obe-flow-long");
    f.flow.append(section, document.createElement("div"));
    const fragments = vi.spyOn(section, "getClientRects").mockReturnValue(
      [new DOMRect(-500, 0, 20, 20)] as unknown as DOMRectList);
    const selection = document.getSelection()!;
    selection.collapse(f.node, 1);
    try {
      const point = visibleReaderTextPoint(f.flow, f.clip)!;
      expect([point.startContainer, point.startOffset]).toEqual([f.node, 2]);
      expect(fragments).not.toHaveBeenCalled();
      expect([selection.anchorNode, selection.anchorOffset]).toEqual([f.node, 1]);
      expect(visibleReaderTextPoint(f.flow, f.clip, () => true)).toBeNull();
      expect(fragments).toHaveBeenCalledTimes(1);
      const other = document.createElement("p");
      other.textContent = "other text";
      f.flow.lastElementChild!.append(other);
      expect(visibleReaderTextPoint(f.flow, f.clip)?.startContainer).toBe(other.firstChild);
      other.remove();
      const hidden = document.createElement("span");
      hidden.hidden = true;
      hidden.textContent = "not visible";
      const style = document.createElement("style");
      style.textContent = "/* not a glyph */";
      section.prepend(style, hidden);
      expect(visibleReaderTextPoint(f.flow, f.clip)?.startContainer).toBe(f.node);
      hidden.hidden = false;
      expect(visibleReaderTextPoint(f.flow, f.clip)?.startContainer).toBe(hidden.firstChild);
    } finally { selection.removeAllRanges(); f.clip.remove(); }
  });

  it("checks a visible leading glyph without a full prefix search", () => {
    const f = pointFixture("a".repeat(512));
    let probes = 0;
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function (this: Range) {
      probes++;
      return [new DOMRect(this.startOffset * 10, 0, (this.endOffset - this.startOffset) * 10, 20)];
    } });
    try {
      const point = visibleReaderTextPoint(f.flow, f.clip)!;
      expect(point.startContainer).toBe(f.node);
      expect(point.startOffset).toBe(0);
      expect(point.collapsed).toBe(true);
      expect(probes).toBe(2);
    } finally { f.clip.remove(); }
  });

  it("captures inside a cross-page text node without selecting or mutating the document", () => {
    const f = pointFixture(), html = f.flow.innerHTML, selection = document.getSelection()!;
    selection.removeAllRanges();
    const point = visibleReaderTextPoint(f.flow, f.clip)!;
    expect(point.startContainer).toBe(f.node); expect(point.startOffset).toBe(3); expect(point.collapsed).toBe(true);
    expect(f.flow.innerHTML).toBe(html); expect(selection.rangeCount).toBe(0);
  });

  it.each(["available", "zero", "throws", "absent", "partial"])("keeps the first visible glyph in DOM order with %s range bounds", mode => {
    const f = pointFixture();
    const nodes = Array.from({ length: 340 }, () => document.createTextNode("x😀y"));
    f.flow.replaceChildren(...nodes);
    const indices = new Map<Node, number>(nodes.map((n, i) => [n, i]));
    let individual = 0;
    const x = (i: number) => i === 272 || i === 273 ? 5 : i < 240 || i % 2 ? 500 : -600;
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function(this: Range) {
      individual++;
      const left = x(indices.get(this.startContainer)!);
      const rects = [new DOMRect(this.endOffset < 2 ? -500 : left, 2, 10, 10)];
      return mode === "partial" ? rects : Object.assign(rects, { item: (i: number) => rects[i] ?? null });
    } });
    if (mode === "absent") Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    else Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: function(this: Range) {
      if (mode === "throws") throw new Error("single node only");
      if (mode === "zero") return new DOMRect();
      if (mode === "partial") return new DOMRect(-500, 2, 10, 10);
      const xs = nodes.slice(indices.get(this.startContainer)!, indices.get(this.endContainer)! + 1)
        .map(n => x(indices.get(n)!));
      return new DOMRect(Math.min(...xs), 2, Math.max(...xs) - Math.min(...xs) + 10, 10);
    } });
    const point = visibleReaderTextPoint(f.flow, f.clip)!;
    expect(point.startContainer).toBe(nodes[272]);
    expect(point.startOffset).toBe(1);
    if (mode === "available") expect(individual).toBeLessThan(100);
    f.clip.remove();
  });

  it("keeps a visible surrogate-pair glyph on a canonical boundary", () => {
    const f = pointFixture("xx😀abc"), point = visibleReaderTextPoint(f.flow, f.clip)!;
    expect(point.startOffset).toBe(2); expect(point.collapsed).toBe(true);
  });

  it("returns unavailable rather than guessing a paragraph for a zero-size viewport", () => {
    const f = pointFixture(); vi.mocked(f.clip.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 0, 0));
    expect(visibleReaderTextPoint(f.flow, f.clip)).toBeNull();
  });

  it("uses the logical clip for a page outside the browser viewport during reflow", () => {
    const f = pointFixture("abcdefghi", window.innerWidth + 100);
    const point = visibleReaderTextPoint(f.flow, f.clip);
    expect(point?.startContainer).toBe(f.node);
    expect(point?.startOffset).toBe(3);
  });

  it("keeps a visible CRLF on a canonical text boundary", () => {
    const f = pointFixture("xx\r\nabc"), point = visibleReaderTextPoint(f.flow, f.clip)!;
    expect(point.startContainer).toBe(f.node);
    expect(point.startOffset).toBe(2); expect(point.collapsed).toBe(true);
  });

  it('reads deep text even when the chapter element fragments miss it', () => {
    const f = pointFixture('abcdefgh');
    const chapter = document.createElement('section'); chapter.className = 'obe-section';
    f.flow.append(chapter); chapter.append(f.node);
    chapter.getClientRects = () => [new DOMRect(-1_170_000, 0, 60, 20)] as unknown as DOMRectList;
    const point = visibleReaderTextPoint(f.flow, f.clip);
    expect(point?.startContainer).toBe(f.node);
    expect(point?.startOffset).toBe(3);
  });

  it('does not accept a boundary whose own fragment is outside the requested page', () => {
    const f = pointFixture('abcdefgh');
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: function (this: Range) {
      const prefixLooksVisible = this.startOffset === 0 && this.endOffset > 1;
      return [new DOMRect(prefixLooksVisible ? 5 : 390, 0, 15, 20)];
    } });
    expect(visibleReaderTextPoint(f.flow, f.clip)).toBeNull();
  });

  it("returns unavailable when no real text rectangle intersects the viewport", () => {
    const f = pointFixture("ab");
    expect(visibleReaderTextPoint(f.flow, f.clip)).toBeNull();
  });
});

interface Fixture {
  root: HTMLElement;
  area: HTMLElement;
  title: HTMLElement;
  page: HTMLElement;
  percent: HTMLElement;
  clip: HTMLElement;
  options: ReaderUiOptions;
  navigate: ReturnType<typeof vi.fn>;
  objectClick: ReturnType<typeof vi.fn>;
  clearSelection: ReturnType<typeof vi.fn>;
  selectionGesture: ReturnType<typeof vi.fn>;
  requestClose: ReturnType<typeof vi.fn>;
  requestPage: ReturnType<typeof vi.fn>;
  icon: ReturnType<typeof vi.fn>;
  position: ReaderUiOptions["getPosition"] extends () => infer T ? T : never;
}

function createFixture(): Fixture {
  const root = document.createElement("section");
  root.className = "existing-reader";

  const oldTop = document.createElement("div");
  oldTop.className = "old-reader-top obe-top";
  const title = document.createElement("h2");
  title.textContent = "Book title";
  const oldClose = document.createElement("button");
  oldClose.type = "button";
  oldClose.textContent = "old close";
  oldTop.append(title, oldClose);

  const area = document.createElement("div");
  area.className = "reader-area";
  const selected = document.createElement("span");
  selected.textContent = "selected passage";
  const other = document.createElement("span");
  other.className = "other-text";
  other.textContent = "other passage";
  area.append(selected, other);

  const oldBottom = document.createElement("div");
  oldBottom.className = "old-reader-bottom obe-bot";
  const page = document.createElement("span");
  page.textContent = "3 / 10";
  const percent = document.createElement("span");
  percent.textContent = "30%";
  percent.hidden = true;
  const oldNext = document.createElement("button");
  oldNext.type = "button";
  oldNext.textContent = "old next";
  oldBottom.append(page, percent, oldNext);

  const clip = document.createElement("div");
  clip.className = "reader-clip";
  root.append(oldTop, area, oldBottom, clip);
  document.body.append(root);

  const position: {
    current: number;
    total: number;
    scrollMode: boolean;
    navMode?: string;
    chapterRemaining?: number | null;
    ready?: boolean;
  } = {
    current: 3,
    total: 10,
    scrollMode: false,
    navMode: "buttons",
    chapterRemaining: 2,
    ready: true,
  };
  const navigate = vi.fn();
  const objectClick = vi.fn(() => false);
  const clearSelection = vi.fn();
  const selectionGesture = vi.fn();
  const requestClose = vi.fn();
  const requestPage = vi.fn();
  const icon = vi.fn((element: HTMLElement, name: string) => {
    const iconNode = document.createElement("span");
    iconNode.dataset.icon = name;
    element.append(iconNode);
  });
  let locale = "en";

  const options: ReaderUiOptions = {
    root,
    area,
    title,
    page,
    percent,
    uiText: (key, ...args) => `${locale}:${args.reduce<string>((text, value, index) => text.replace(`{${index}}`, String(value)), key)}`,
    icon,
    actions: [
      { id: "toc", label: "Contents", icon: "list", run: vi.fn() },
      { id: "notes", label: "Notes", run: vi.fn() },
    ],
    getPosition: () => position,
    navigate,
    onObjectClick: objectClick,
    clearSelection,
    onSelectionGesture: selectionGesture,
    requestClose,
    requestPage,
    isCurrent: () => true,
    isProgrammaticScroll: () => false,
  };

  return {
    root,
    area,
    title,
    page,
    percent,
    clip,
    options,
    navigate,
    objectClick,
    clearSelection,
    selectionGesture,
    requestClose,
    requestPage,
    icon,
    position,
  };
}

function click(target: HTMLElement, x = 150, y = 80): MouseEvent {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  target.dispatchEvent(event);
  return event;
}

function touchEvent(
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  target: HTMLElement | Text,
  points: Array<{ clientX: number; clientY: number }> = [],
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    touches: { value: type === "touchend" || type === "touchcancel" ? [] : points },
    changedTouches: { value: points },
  });
  target.dispatchEvent(event);
  return event;
}

function setRangeClientRects(
  range: Range,
  rects: Array<{ left: number; right: number; top: number; bottom: number }>,
): void {
  Object.defineProperty(range, "getClientRects", {
    configurable: true,
    value: () => rects,
  });
}

afterEach(() => {
  // JSDOM retains nested style sheets when only their ancestor is removed.
  document.body.querySelectorAll("style").forEach((style) => style.remove());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Task166 pending highlight activation routing", () => {
  it.each(["click", "Enter", "Space"] as const)("routes pending %s through the shared object handler exactly once", activation => {
    const f = createFixture();
    const flow = document.createElement("div"); flow.className = "obe-flow";
    const mark = document.createElement("span");
    mark.className = "obe-hl obe-v3-highlight-pending";
    mark.setAttribute("data-obe-v3-pending-highlight", "17");
    mark.setAttribute("data-hl-id", "pending-annotation");
    mark.setAttribute("role", "button"); mark.tabIndex = 0;
    const text = document.createElement("span"); text.textContent = "Pending passage";
    mark.append(text); flow.append(mark); f.area.append(flow);
    f.objectClick.mockReturnValue(true);
    // The shared capture owner must consume activation before the old target
    // handler can dispatch its implicit whole-book flush.
    const targetHandler = vi.fn();
    mark.addEventListener("click", targetHandler);
    mark.addEventListener("keydown", targetHandler);
    const ui = createReaderUi(f.options);
    try {
      const event = activation === "click"
        ? new MouseEvent("click", { bubbles: true, cancelable: true })
        : new KeyboardEvent("keydown", { bubbles: true, cancelable: true,
          key: activation === "Space" ? " " : "Enter", code: activation });
      text.dispatchEvent(event);
      expect(f.objectClick).toHaveBeenCalledExactlyOnceWith(event);
      expect(targetHandler).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
      expect(f.navigate).not.toHaveBeenCalled();
      expect(f.clearSelection).not.toHaveBeenCalled();
    } finally { ui.dispose(); }
  });

  it.each(["composing", "modifier", "closing", "stale", "overlay", "outside-flow"] as const)("keeps the pending keyboard %s guard without object dispatch", guard => {
    const f = createFixture();
    let current = true; f.options.isCurrent = () => current;
    const flow = document.createElement("div"); flow.className = "obe-flow";
    const mark = document.createElement("span"); mark.textContent = "Pending passage";
    mark.className = "obe-hl obe-v3-highlight-pending";
    mark.setAttribute("data-obe-v3-pending-highlight", "17");
    mark.setAttribute("role", "button"); mark.tabIndex = 0;
    flow.append(mark); f.area.append(flow);
    f.objectClick.mockReturnValue(true);
    const ui = createReaderUi(f.options);
    try {
      if (guard === "closing") ui.setClosing(true);
      if (guard === "stale") current = false;
      if (guard === "outside-flow") f.root.append(mark);
      if (guard === "overlay") {
        const overlay = document.createElement("div"); f.root.append(overlay);
        expect(ui.claimOverlay(overlay, () => undefined)).not.toBeNull();
      }
      mark.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true,
        key: "Enter", code: "Enter", isComposing: guard === "composing", altKey: guard === "modifier" }));
      expect(f.objectClick).not.toHaveBeenCalled();
      expect(f.navigate).not.toHaveBeenCalled();
      expect(f.clearSelection).not.toHaveBeenCalled();
    } finally { ui.dispose(); }
  });
});

describe("Task166 highlight lifecycle boundaries", () => {
  const source = combinedRuntimeSource;
  const file = ts.createSourceFile("runtime.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function productionFunctions(names: string[], bindings: Record<string, unknown>) {
    const declarations = names.map(name => {
      const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      if (!declaration) throw new Error(`Missing production function ${name}`);
      return declaration.getText(file);
    });
    if (names.includes("setV3ReaderStatus")) {
      const message = file.statements.find(node => ts.isVariableStatement(node)
        && node.declarationList.declarations.some(item => item.name.getText(file) === "SAVED_READER_WORKSPACE_UNAVAILABLE"));
      if (!message) throw new Error("Missing saved-reader status key");
      declarations.unshift(message.getText(file).replace(/^export /, ""));
    }
    return new Function(...Object.keys(bindings), `${declarations.join("\n")}\nreturn {${names.join(",")}};`)(...Object.values(bindings));
  }
  function popupFixture(kind: "preflight" | "capture", application: ReturnType<typeof vi.fn>, clone = structuredClone) {
    const status = vi.fn(), clearNative = vi.fn(), clearPaint = vi.fn();
    const plugin = { _v3WorkspaceId: "workspace", views: new Map() };
    const session = { currentBookId: "book", currentGeneration: 1, isCurrent: (generation: number) => generation === 1 };
    const reader: any = { plugin, _v3BookId: "book", _v3Token: 1, _v3Session: session, _v3ActionsEnabled: true,
      _v3Publication: {}, _v3Projection: { book: { source: { path: "book.epub", sha256: "source", byteSize: 10 } } },
      _editHlId: kind === "preflight" ? "annotation" : null,
      _pendingSel: kind === "capture" ? { selectionToken: "selection", annotationId: "new-annotation", v3Snapshot: { payload: {} } } : null,
      rows: [{ id: "annotation", entry: { annotationId: "annotation", entryHash: "original-hash" } }],
      _hideHlPopup: vi.fn(function(this: any) { this._v3ControlsRequest = (this._v3ControlsRequest || 0) + 1; this._editHlId = null; }) };
    const ui = productionFunctions(["notifyV3HighlightUi", "v3HighlightOperationIsCurrent", "v3HighlightFeedbackIsCurrent",
      "applyV3OriginalPopupColor", "readerMutationState", "readerMutationIsCurrent", "v3HostIsCurrent", "v3NoteRequestOwner"], {
      Modal: class {}, isV3ReaderMode: () => true, V3_HIGHLIGHT_COLORS: { yellow: {} },
      highlightRowsForView: (view: any) => view.rows, structuredClone: clone,
      mutateV3OriginalHighlight: application, saveV3OriginalSelection: application,
      setV3ReaderStatus: status, uiResultMessage: (result: any) => result.reason,
      v3BufferedHighlightViews: (owner: any) => owner.views,
      clearNativeReaderSelection: clearNative, clearReaderSelectionPaint: clearPaint,
      v3NativeSelectionMatches: () => false,
    });
    return { ui, reader, status, clearNative, clearPaint };
  }

  it.each(["preflight", "capture"] as const)("returns the original failed result for an unexpected %s rejection", async kind => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error(`controlled ${kind} rejection`), application = vi.fn().mockRejectedValue(failure);
    const f = popupFixture(kind, application);
    expect(await f.ui.applyV3OriginalPopupColor(f.reader, "yellow")).toMatchObject({ status: "failed", reason: "action-failed", error: failure });
    expect(application).toHaveBeenCalledOnce();
    expect(f.reader._hideHlPopup).toHaveBeenCalledWith({ clearNativeSelection: false, clearSelectionPaint: false, preservePending: true });
    expect(f.clearNative).not.toHaveBeenCalled(); expect(f.clearPaint).not.toHaveBeenCalled();
    expect(f.status).toHaveBeenLastCalledWith(f.reader, "Comment could not be saved");
  });

  it("returns failed rather than rejecting when synchronous popup preparation throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("controlled clone failure"), application = vi.fn();
    const f = popupFixture("preflight", application, () => { throw failure; });
    expect(await f.ui.applyV3OriginalPopupColor(f.reader, "yellow")).toMatchObject({ status: "failed", error: failure });
    expect(application).not.toHaveBeenCalled();
  });

  it("does not publish an old rejection into newer controls or selection", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let reject!: (reason: unknown) => void;
    const application = vi.fn(() => new Promise((_resolve, fail) => { reject = fail; }));
    const f = popupFixture("preflight", application);
    const completion = f.ui.applyV3OriginalPopupColor(f.reader, "yellow");
    f.reader._v3ControlsRequest += 1; f.reader._pendingSel = { selectionToken: "new-selection" };
    f.status.mockClear(); reject(new Error("old rejected preflight"));
    expect(await completion).toMatchObject({ status: "failed" });
    expect(f.status).not.toHaveBeenCalled(); expect(f.clearNative).not.toHaveBeenCalled();
    expect(f.reader._pendingSel.selectionToken).toBe("new-selection");
  });

  it.each(["onAccepted", "onSettled", "onPresented"])("isolates synchronous and asynchronous %s observer failures", async phase => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ui = productionFunctions(["notifyV3HighlightUi"], {});
    const failure = new Error("controlled UI observer failure");
    expect(() => ui.notifyV3HighlightUi({ [phase]: () => { throw failure; } }, phase, {})).not.toThrow();
    expect(() => ui.notifyV3HighlightUi({ [phase]: () => Promise.reject(failure) }, phase, {})).not.toThrow();
    await Promise.resolve(); await Promise.resolve();
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("keeps the admitted ticket pending and returns its real completion despite an admission observer throw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let settle!: (result: unknown) => void;
    const ticket = new Promise(resolve => { settle = resolve; });
    const views = new Map(), reader: any = { plugin: { _v3WorkspaceId: "workspace" },
      _v3Projection: { book: { source: { path: "book.epub", sha256: "source", byteSize: 10 } } } };
    const session = { bufferMutation: vi.fn(() => ({ ok: true, value: { sequence: 7, completion: ticket } })),
      subscribePendingWrites: vi.fn(() => () => undefined) };
    const ui = productionFunctions(["notifyV3HighlightUi", "applyV3BufferedMutation"], {
      readerDataCommandForIntent: (intent: unknown) => intent, g2Context: (operationId: string) => ({ operationId }),
      v3BufferedHighlightViews: () => views, setV3ReaderStatus: vi.fn(), renderV3BufferedHighlightMarks: async () => undefined,
      repaintV3BufferedReaders: vi.fn(),
    });
    let completed = false;
    const action = ui.applyV3BufferedMutation(reader, session, { kind: "set-color", bookId: "book", annotationId: "annotation", color: "yellow" },
      "controlled-admission", false, null, { onAccepted: () => { throw new Error("observer failed after admission"); } })
      .then((result: unknown) => { completed = true; return result; });
    await Promise.resolve(); expect(completed).toBe(false); expect(views.get(7).phase).toBe("pending");
    const receipt = { ok: true, value: { kind: "color-updated", bookId: "book", annotationId: "annotation", revision: 2, color: "yellow" } };
    settle(receipt); expect(await action).toBe(receipt);
    expect(views.get(7).phase).toBe("saved"); expect(session.bufferMutation).toHaveBeenCalledOnce();
  });

  it("keeps localized normal highlight progress silent without hiding a retained write failure", () => {
    const notice = vi.fn(), i18n = createI18n({ initialLocale: "zh-CN", uiCatalogs: { "zh-CN": ZH_CN_UI_CATALOG } });
    const ui = productionFunctions(["setV3ReaderStatus"], { v3ReaderLoadingIsCurrent: () => false,
      uiText: i18n.uiText, v3NoteRequestOwner: (reader: unknown) => reader,
      Notice: class { constructor(...args: unknown[]) { notice(...args); } } });
    const status = document.createElement("div");
    Object.assign(status, { setText(value: string) { status.textContent = value; } });
    const reader = { _v3Status: status, plugin: {} };
    const phases = [["Preparing highlight…", "正在准备高亮…"], ["Changes waiting to save", "有修改待保存"],
      ["Saving changes…", "正在保存修改…"], ["Highlight saved; display is updating…", "高亮已保存，正在更新显示…"]];
    for (const [key, text] of phases) {
      ui.setV3ReaderStatus(reader, key);
      expect(status.hidden).toBe(true); expect(status.textContent).toBe(text);
    }
    ui.setV3ReaderStatus(reader, "Could not save changes; pending changes were kept");
    const failureText = status.textContent;
    for (const [key] of phases) {
      ui.setV3ReaderStatus(reader, key);
      expect(status.hidden).toBe(false); expect(status.textContent).toBe(failureText);
    }
    expect(notice).not.toHaveBeenCalled();
  });

  it("uses the shipped highlight shape without decorating pending text", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync("styles.css", "utf8");
    const marks = document.createElement("div");
    // Match the real temporary and canonical DOM, not a shared V3 class the painter never emits.
    marks.innerHTML = '<span class="obe-hl obe-v3-highlight-pending">Pending</span><span class="obe-hl" data-obe-v3-highlight="annotation" data-hl-id="annotation">Saved</span>';
    document.head.append(style);
    document.body.append(marks);
    try {
      const pending = getComputedStyle(marks.children[0]), saved = getComputedStyle(marks.children[1]);
      expect(saved.borderRadius).toBe("3px");
      expect(pending.borderRadius).toBe(saved.borderRadius);
      expect(pending.textDecoration).toBe(saved.textDecoration);
      expect(pending.textDecorationLine).toBe(saved.textDecorationLine);
      expect(pending.textDecorationStyle).toBe(saved.textDecorationStyle);
    } finally {
      marks.remove(); style.remove();
    }
  });

  it.each([
    ["ReaderView", "pending"], ["ReaderView", "checking"], ["ReaderModal", "pending"], ["ReaderModal", "checking"],
  ])("C2 restores %s desktop child controls after %s without rebinding popup listeners", (host, surface) => {
    const method = findRuntimeClassMethod(file, host, "_showHlPopup");
    const showPopupDecl = file.statements.find(
      (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "showPopupImpl",
    );
    if (!method || !showPopupDecl) throw new Error(`Missing ${host} popup method`);
    const popup = document.createElement("div"); popup.textContent = `${surface}: read only`;
    popup.setAttribute("data-obe-v3-transient-controls", surface);
    const action = vi.fn(), rootListen = vi.spyOn(popup, "addEventListener");
    Object.assign(popup, { empty() { popup.replaceChildren(); } });
    const bar = vi.fn((_reader: unknown, element: HTMLElement) => {
      const button = document.createElement("button"); button.className = "obe-hl-sw";
      button.addEventListener("click", action); element.append(button);
    });
    const more = vi.fn((_reader: unknown, element: HTMLElement) => {
      const button = document.createElement("button"); button.className = "obe-hl-menu"; element.append(button);
    });
    const show = new Function("isMobileHost", "addSelectionBarButtons", "addSelectionMoreButton", "positionHighlightPopup",
      `${showPopupDecl.getText(file)}\nreturn ({${method.getText(file)}})._showHlPopup;`)(() => false, bar, more, vi.fn());
    const reader = { hlPopup: popup };
    show.call(reader, {});
    const button = popup.querySelector<HTMLButtonElement>(".obe-hl-sw")!;
    expect(button).not.toBeNull(); expect(popup.querySelector(".obe-hl-menu")).not.toBeNull();
    expect(popup.hasAttribute("data-obe-v3-transient-controls")).toBe(false);
    show.call(reader, {}); expect(popup.querySelector(".obe-hl-sw")).toBe(button);
    button.click(); expect(action).toHaveBeenCalledOnce();
    expect(bar).toHaveBeenCalledOnce(); expect(more).toHaveBeenCalledOnce(); expect(rootListen).not.toHaveBeenCalled();
  });

  function canonicalPaintFixture() {
    document.getSelection()?.removeAllRanges();
    const bookId = "11111111-1111-4111-8111-111111111111", annotationId = "22222222-2222-4222-8222-222222222222";
    const hash = (letter: string) => `sha256:${letter.repeat(64)}`;
    const plugin: any = { _v3WorkspaceId: "33333333-3333-4333-8333-333333333333", _v3BufferedHighlightViews: new Map() };
    const session = { currentBookId: bookId, currentGeneration: 1, isCurrent: (generation: number) => generation === 1,
      pendingWrites: [], queryBook: vi.fn(), captureLocator: vi.fn() };
    const flow = document.createElement("div"); flow.textContent = "passage"; document.body.append(flow);
    const before: any = { book: { bookId, source: { path: "book.epub", sha256: hash("a"), byteSize: 10 }, revision: 1,
      updatedAt: "2026-11-17T00:00:00.000Z", annotations: [{ annotationId, color: "yellow", updatedAt: "2026-11-17T00:00:00.000Z" }] },
      markdownStatus: "available", diagnostics: [], entries: [{ annotationId, state: "consistent", color: "yellow", excerpt: "passage", entryHash: hash("c") }],
      coverage: { kind: "book-notes-v1", bookId, workspaceId: plugin._v3WorkspaceId, notePath: "ob-ebook/notes/book.md", bookHash: hash("a"), noteHash: hash("c") } };
    const after = structuredClone(before); after.book.revision = 2; after.book.updatedAt = "2026-11-17T00:00:01.000Z";
    after.book.annotations[0].color = "green"; after.book.annotations[0].updatedAt = after.book.updatedAt;
    after.entries[0].color = "green"; after.coverage.bookHash = hash("b");
    const hlPan = document.createElement("div");
    hlPan.innerHTML = '<div class="obe-v3-pending-writes"><div class="obe-v3-highlight-pending-row" data-obe-pending-sequence="7">Saved; display is updating</div></div>';
    document.body.append(hlPan);
    const reader: any = { plugin, hlPan, _v3Session: session, _v3Token: 1, _v3BookId: bookId, _v3Projection: after,
      _v3ProjectionNotificationVersion: 0, _v3HighlightPaintRequest: 1, _v3Sections: [], pager: { flow } };
    const receipt = { kind: "color-updated", bookId, annotationId, color: "green", revision: 2 };
    const record: any = { sequence: 7, phase: "saved", plugin, workspaceId: plugin._v3WorkspaceId, source: before.book.source,
      intent: { kind: "set-color", bookId, annotationId, color: "green" }, result: receipt };
    plugin._v3BufferedHighlightViews.set(7, record);
    const ui = productionFunctions(["v3HostIsCurrent", "v3NoteRequestOwner", "readerRangeInsideFlow", "v3BufferedHighlightViews",
      "v3SameSelector", "captureV3SingleRemovalDisplay", "v3HighlightPaintScopeIsCurrent", "v3HighlightFragmentsMatch", "v3CurrentHighlightPresentation", "tryV3HighlightColorPaint",
      "acknowledgeV3HighlightPresentation", "setV3MarkColor", "unwrapV3BufferedHighlightMarks", "renderV3BufferedHighlightMarks",
      "unwrapV3HighlightMarks", "bindV3PaintedMarkFallback", "renderV3HighlightMarks", "queueV3ProjectionRefresh", "refreshV3BookProjection"], {
      Modal: class {}, isProjectionCoverageV1, sameProjectionCoverage,
      g2Context: (operationId: string) => ({ operationId }), updateV3SelectionActions: vi.fn(),
      updateV3SourceDiagnostic: vi.fn(), updateV3NoteDiagnostic: vi.fn(), announceV3RetainedDraft: vi.fn(),
      recordV3OpeningException: vi.fn(), recordV3Diagnostic: vi.fn(),
      CSS: { escape: (value: string) => value }, // Fixture annotation IDs are UUIDs, with no selector metacharacters.
      V3_SOURCE_STATUS_KEYS: {}, V3_HIGHLIGHT_COLORS: { yellow: { css: "yellow" }, green: { css: "green" } },
      uiText: (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)])),
      setV3ReaderStatus: vi.fn() });
    return { ui, reader, plugin, session, flow, before, after, receipt, record, annotationId };
  }

  it("retires only the originally displayed fragments after a matching deletion receipt, not during an active range", () => {
    const { ui, reader, flow, before, plugin, session, annotationId } = canonicalPaintFixture();
    const entry = before.entries[0];
    entry.locator = { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 7 },
      quote: { exact: "passage", prefix: "", suffix: " next", normalization: "epub-text-v1" } } };
    const addMark = (id: string, text: string) => {
      const mark = document.createElement("span"); mark.textContent = text;
      mark.setAttribute("data-obe-v3-highlight", id); mark.setAttribute("data-hl-id", id);
      flow.append(mark); return mark;
    };
    flow.replaceChildren();
    const target = addMark(annotationId, "passage"), other = addMark("other", " next");
    reader._v3Projection = before;
    reader._v3PaintedAnnotationIds = new Set([annotationId, "other"]);
    const proof = reader._v3HighlightPaintProof = { flow, session, generation: 1, hostToken: 1, projection: before,
      plugin, workspaceId: plugin._v3WorkspaceId, owner: reader, complete: true, notificationVersion: 0,
      paintRequest: 1, fragments: new Map([[annotationId, 1], ["other", 1]]) };
    let current = true;
    const observer = ui.captureV3SingleRemovalDisplay(reader, entry, () => current);
    expect(observer).not.toBeNull();
    const removed = { kind: "annotation-removed", annotationId, bookId: before.book.bookId, revision: 2 };
    observer.onSettled({ ok: false, error: { code: "partial" } });
    observer.onSettled({ ok: true, value: { ...removed, annotationId: "other" } });
    current = false; observer.onSettled({ ok: true, value: removed }); current = true;
    expect(target.isConnected).toBe(true); expect(other.isConnected).toBe(true);
    flow.remove(); observer.onSettled({ ok: true, value: removed });
    expect(flow.contains(target)).toBe(true);
    document.body.append(flow);
    const range = document.createRange(); range.selectNodeContents(other);
    const selection = document.getSelection()!; selection.addRange(range);
    observer.onSettled({ ok: true, value: removed });
    expect(target.isConnected).toBe(true); expect(selection.toString()).toBe(" next");
    selection.removeAllRanges();
    observer.onSettled({ ok: true, value: removed });
    expect(target.isConnected).toBe(false); expect(other.isConnected).toBe(true);
    expect(flow.textContent).toBe("passage next");
    expect(reader._v3PaintedAnnotationIds).toEqual(new Set(["other"]));
    expect(reader._v3HighlightPaintProof).toBe(proof);
    expect(ui.v3CurrentHighlightPresentation(reader)).toBeNull();
  });

  it.each([false, true])("C2 acknowledges local color paint and clears pending-color only for its Reader (sibling=%s)", async sibling => {
    const f = canonicalPaintFixture();
    f.flow.replaceChildren(); const mark = document.createElement("span"); mark.textContent = "passage";
    mark.setAttribute("data-obe-v3-highlight", f.annotationId); mark.setAttribute("data-hl-id", f.annotationId);
    mark.setAttribute("data-obe-v3-pending-color", "7"); mark.setAttribute("aria-label", "Highlight waiting to save"); f.flow.append(mark);
    f.reader._v3PaintedAnnotationIds = new Set([f.annotationId]);
    f.reader._v3HighlightPaintProof = { owner: f.reader, plugin: f.plugin, workspaceId: f.plugin._v3WorkspaceId,
      flow: f.flow, session: f.session, hostToken: 1, generation: 1, projection: f.before,
      fragments: new Map([[f.annotationId, 1]]), complete: true, paintRequest: 1, notificationVersion: 0 };
    const other = { _v3BookId: f.reader._v3BookId, _v3Session: f.session, hlPan: f.reader.hlPan.cloneNode(true) as HTMLElement };
    if (sibling) { f.plugin._g2Readers = [other]; document.body.append(other.hlPan); }
    const range = document.createRange(); range.selectNodeContents(mark);
    const selection = document.getSelection()!; selection.addRange(range);
    expect(f.ui.tryV3HighlightColorPaint(f.reader, f.after, f.receipt)).toEqual(new Set([f.annotationId]));
    await Promise.resolve();
    expect(f.record.presented.has(f.reader)).toBe(true);
    expect(f.plugin._v3BufferedHighlightViews.size).toBe(sibling ? 1 : 0);
    if (sibling) {
      expect(f.record.presented.has(other)).toBe(false);
      expect(other.hlPan.querySelector(".obe-v3-highlight-pending-row")).not.toBeNull();
    }
    expect(f.reader.hlPan.querySelector(".obe-v3-pending-writes")).toBeNull();
    expect(mark.hasAttribute("data-obe-v3-pending-color")).toBe(false);
    expect(mark.getAttribute("aria-label")).toBe("Open passage");
    expect(selection.toString()).toBe("passage"); expect(selection.getRangeAt(0)).toBe(range);
    expect(f.session.queryBook).not.toHaveBeenCalled(); expect(f.session.captureLocator).not.toHaveBeenCalled();
  });

  async function strictRefreshFixture(window: "same-coverage" | "unknown" | "mixed", deferred: boolean) {
    const f = canonicalPaintFixture();
    const projection = { ...f.after, book: { ...f.after.book, revision: 3, annotations: [] }, entries: [] };
    const state: any = { depth: 1, refreshQueued: false };
    f.reader._v3MutationStates = new Map([[f.session, state]]);
    f.reader._v3HighlightNotificationVersion = 0;
    if (deferred) {
      const range = document.createRange(); range.selectNodeContents(f.flow); document.getSelection()!.addRange(range);
    }
    f.session.queryBook.mockImplementation(async () => {
      const emit = (payload: unknown) => {
        f.reader._v3HighlightNotificationVersion += 1;
        // This is the observed failing display fence. Only the owned fresh
        // window below, not this global null or counter, can cover the event.
        f.reader._v3HighlightNotificationCoverage = null;
        f.ui.queueV3ProjectionRefresh(state, { payload });
      };
      if (window === "unknown") emit({ kind: "source-verified" });
      else {
        if (window === "mixed") emit({ kind: "refreshed", coverage: { ...projection.coverage, noteHash: `sha256:${"d".repeat(64)}` } });
        emit({ kind: "refreshed", coverage: projection.coverage });
      }
      return { ok: true, value: projection };
    });
    expect(await f.ui.refreshV3BookProjection(f.reader, 1, f.session, null, state)).toBe(true);
    return { ...f, state, projection };
  }

  it.each([
    ["same-coverage", false], ["same-coverage", true], ["unknown", false], ["unknown", true], ["mixed", false], ["mixed", true],
  ] as const)("C4 transfers only the owned %s notification window to projection evidence (deferred=%s)", async (window, deferred) => {
    const f = await strictRefreshFixture(window, deferred);
    if (window === "same-coverage") {
      // This proves the pre-existing strict coverage branch really consumed the
      // window before asserting its missing notification-version handoff.
      expect(f.state.refreshQueued).toBe(false); expect(f.state.queuedCoverage).toBeUndefined();
      expect(f.reader._v3ProjectionNotificationVersion).toBe(1);
      if (deferred) {
        expect(f.plugin._v3BufferedHighlightViews.has(7)).toBe(true);
        expect(f.record.presented).toBeUndefined();
        document.getSelection()!.removeAllRanges();
        await f.ui.renderV3HighlightMarks(f.reader, 1, f.session, 1);
      }
      expect(f.reader._v3HighlightPaintProof.notificationVersion).toBe(1);
      expect(f.ui.v3CurrentHighlightPresentation(f.reader)).not.toBeNull();
      expect(f.record.presented.has(f.reader)).toBe(true);
      expect(f.plugin._v3BufferedHighlightViews.has(7)).toBe(false);
    } else {
      expect(f.state.refreshQueued).toBe(true); expect(f.state.queuedCoverage).toBeNull();
      expect(f.reader._v3ProjectionNotificationVersion).toBe(0);
      if (deferred) {
        document.getSelection()!.removeAllRanges();
        await f.ui.renderV3HighlightMarks(f.reader, 1, f.session, 1);
      }
      expect(f.reader._v3HighlightPaintProof.notificationVersion).toBe(0);
      expect(f.ui.v3CurrentHighlightPresentation(f.reader)).toBeNull();
      expect(f.plugin._v3BufferedHighlightViews.has(7)).toBe(true);
      expect(f.record.presented).toBeUndefined();
    }
    expect(f.session.queryBook).toHaveBeenCalledOnce();
    expect(f.session.captureLocator).not.toHaveBeenCalled();
  });

  it("C4 does not reuse a covered window to acknowledge a newer unknown event", async () => {
    const f = await strictRefreshFixture("same-coverage", false);
    expect(f.reader._v3ProjectionNotificationVersion).toBe(1);
    f.reader._v3HighlightNotificationVersion += 1; f.reader._v3HighlightNotificationCoverage = null;
    f.ui.queueV3ProjectionRefresh(f.state, { payload: { kind: "source-verified" } });
    f.ui.acknowledgeV3HighlightPresentation(f.reader);
    expect(f.reader._v3ProjectionNotificationVersion).toBe(1);
    expect(f.reader._v3HighlightPaintProof.notificationVersion).toBe(1);
    expect(f.ui.v3CurrentHighlightPresentation(f.reader)).toBeNull();
    expect(f.state.refreshQueued).toBe(true); expect(f.state.queuedCoverage).toBeNull();
    expect(f.session.queryBook).toHaveBeenCalledOnce();
  });

  it("C3 retires a saved display record after its unpresented sibling closes without repeating local UI handoff", async () => {
    const f = canonicalPaintFixture();
    const mark = document.createElement("span"); mark.textContent = "passage";
    mark.setAttribute("data-obe-v3-highlight", f.annotationId); mark.setAttribute("data-hl-id", f.annotationId);
    mark.setAttribute("data-obe-v3-pending-color", "7"); f.flow.replaceChildren(mark);
    f.reader._v3PaintedAnnotationIds = new Set([f.annotationId]);
    f.reader._v3HighlightPaintProof = { owner: f.reader, plugin: f.plugin, workspaceId: f.plugin._v3WorkspaceId,
      flow: f.flow, session: f.session, hostToken: 1, generation: 1, projection: f.before,
      fragments: new Map([[f.annotationId, 1]]), complete: true, paintRequest: 1, notificationVersion: 0 };
    const other = { _v3BookId: f.reader._v3BookId, _v3Session: f.session, _v3Closing: false };
    f.plugin._g2Readers = [other];
    f.ui.tryV3HighlightColorPaint(f.reader, f.after, f.receipt); await Promise.resolve();
    expect(f.record.presented.has(f.reader)).toBe(true); expect(f.record.presented.has(other)).toBe(false);
    expect(f.plugin._v3BufferedHighlightViews.size).toBe(1);
    const bufferedPaint = f.reader._v3BufferedPaint;
    f.ui.acknowledgeV3HighlightPresentation(f.reader);
    expect(f.plugin._v3BufferedHighlightViews.size).toBe(1); // Live unpresented sibling still owns its display.
    expect(f.reader._v3BufferedPaint).toBe(bufferedPaint);
    other._v3Closing = true;
    f.ui.acknowledgeV3HighlightPresentation(f.reader);
    expect(f.plugin._v3BufferedHighlightViews.size).toBe(0);
    expect(f.record.presented.has(other)).toBe(false); // Closure is not a fabricated presentation proof.
    expect(f.reader._v3BufferedPaint).toBe(bufferedPaint);
    expect(mark.hasAttribute("data-obe-v3-pending-color")).toBe(false);
    expect(f.session.queryBook).not.toHaveBeenCalled(); expect(f.session.captureLocator).not.toHaveBeenCalled();
  });

  it("C2 acknowledges a deferred canonical paint after Range collapse without an unrelated query", async () => {
    const f = canonicalPaintFixture();
    // A later fresh projection can legitimately contain no marker (for example,
    // after a subsequent deletion). Even that full canonical paint must settle
    // this Reader's prior saved-display obligation, not await another query.
    f.reader._v3Projection = { ...f.after, book: { ...f.after.book, revision: 3, annotations: [] }, entries: [] };
    const range = document.createRange(); range.selectNodeContents(f.flow);
    const selection = document.getSelection()!; selection.addRange(range);
    expect(await f.ui.renderV3HighlightMarks(f.reader, 1, f.session, 1)).toEqual(new Set());
    expect(f.plugin._v3BufferedHighlightViews.size).toBe(1); expect(f.record.presented).toBeUndefined();
    expect(f.reader.hlPan.querySelector(".obe-v3-highlight-pending-row")).not.toBeNull();
    selection.removeAllRanges();
    expect(await f.ui.renderV3HighlightMarks(f.reader, 1, f.session, 1)).toEqual(new Set());
    expect(f.reader._v3HighlightPaintProof.complete).toBe(true);
    expect(f.record.presented.has(f.reader)).toBe(true); expect(f.plugin._v3BufferedHighlightViews.size).toBe(0);
    expect(f.reader.hlPan.querySelector(".obe-v3-pending-writes")).toBeNull();
    expect(f.session.queryBook).not.toHaveBeenCalled();
  });

  it.each(["ReaderView", "ReaderModal"])("lets a different native Range pass %s's frozen-selection guard", host => {
    const method = findRuntimeClassMethod(file, host, "_onSelectionCheck");
    const handler = file.statements.find(
      (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "handleSelectionCheck",
    );
    if (!method || !handler?.body) throw new Error(`Missing ${host} selection method`);
    expect(method.getText(file)).toContain("handleSelectionCheck(this)");
    // Exercise the actual production guard only; plugin-level acceptance owns
    // the rest of selection reconciliation and its asynchronous capture gate.
    const guard = handler.body.statements[0].getText(file), continued = vi.fn();
    const passage = document.createElement("p"); passage.textContent = "first second"; document.body.append(passage);
    const reader: any = { _pendingSel: { selectionToken: "old", v3Snapshot: { payload: { quote: { exact: "first" } } } },
      _v3PendingSelectionWrite: { selectionToken: "old" },
      _v3HighlightOperation: { phase: "preparing", state: { selectionToken: "old" } } };
    const reconcile = new Function("isV3ReaderMode", "selOf", "v3HighlightOperationIsCurrent", "v3NativeSelectionMatches", "continued",
      `return function(host){${guard}\ncontinued();}`)(() => true, () => document.getSelection(), () => true,
      (_reader: unknown, locator: any) => document.getSelection()?.toString() === locator.payload.quote.exact, continued);
    const range = document.createRange(); range.setStart(passage.firstChild!, 0); range.setEnd(passage.firstChild!, 5);
    const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    reconcile(reader); expect(continued).not.toHaveBeenCalled(); expect(selection.toString()).toBe("first");
    range.setStart(passage.firstChild!, 6); range.setEnd(passage.firstChild!, 12);
    selection.removeAllRanges(); selection.addRange(range);
    reconcile(reader); expect(continued).toHaveBeenCalledOnce(); expect(selection.toString()).toBe("second");
  });
});

describe("createReaderUi", () => {
  it("keeps UI interaction history monotonic across round trips and retires every listener on dispose", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const foreign = document.createElement("textarea"); document.body.append(foreign);
    const advances = (action: () => void) => {
      const before = ui.interactionEpoch; action(); expect(ui.interactionEpoch).toBeGreaterThan(before);
    };
    advances(() => { ui.openMenu(); ui.closeMenu(); });
    advances(() => { foreign.focus(); ui.menuButton.focus(); });
    advances(() => { ui.setClosing(true); ui.setClosing(false); });
    advances(() => window.dispatchEvent(new Event("blur")));
    advances(() => document.dispatchEvent(new Event("visibilitychange")));
    const control = document.createElement("button"); control.setAttribute("data-reader-ui-interactive", ""); f.root.append(control);
    for (const type of ["pointerdown", "touchstart", "click", "keydown", "wheel"]) {
      advances(() => {
        if (type === "touchstart") touchEvent(type, control, [{ clientX: 20, clientY: 20 }]);
        else if (type === "keydown") control.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: "Shift" }));
        else control.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
      });
    }
    advances(() => ui.dispose());
    const retired = ui.interactionEpoch;
    foreign.focus(); f.root.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    window.dispatchEvent(new Event("blur")); document.dispatchEvent(new Event("visibilitychange"));
    expect(ui.interactionEpoch).toBe(retired); foreign.remove();
  });

  it("restores borderless chrome and compact return artwork without shrinking its hit target", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const back = document.createElement("button"); back.className = "obe-note-back"; back.dataset.obeV3Return = "";
    back.innerHTML = '<span class="obe-ico"><svg></svg></span><span>1234</span>'; ui.returnSlot.append(back);
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    for (const button of [ui.closeButton, ui.menuButton, back]) expect(getComputedStyle(button).borderWidth).toBe("0px");
    expect(getComputedStyle(back).minHeight).toBe("44px"); expect(getComputedStyle(back).minWidth).toBe("44px");
    expect(getComputedStyle(back).fontSize).toBe("12px");
    expect(getComputedStyle(back.querySelector("svg")!).width).toBe("16px");
    expect(getComputedStyle(back).backgroundColor).toBe("rgba(0, 0, 0, 0)"); ui.dispose();
  });

  it("consumes the trailing drag click even after the dismissed sheet disposes itself", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const element = document.createElement("div"), header = document.createElement("header"), body = document.createElement("div");
    element.append(header, body); f.root.append(element);
    const id = ui.claimOverlay(element, () => undefined)!;
    const sheet = createReaderSheetUi({ root: f.root, element, header, body, isCurrent: () => true, requestDismiss: () => {
      ui.releaseOverlay(id, false); sheet.dispose(); element.remove();
    } });
    for (const [type, target, y] of [["pointerdown", header, 10], ["pointermove", document, 90], ["pointerup", document, 90]] as const) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: 100, clientY: y }); target.dispatchEvent(event);
    }
    expect(element.isConnected).toBe(false);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }); ui.menuButton.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true); expect(f.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    ui.menuButton.click(); expect(f.root.querySelector(".obe-reader-menu-veil")).not.toBeNull(); ui.dispose();
  });

  it("keeps keyboard size locks and contained-panel coordinates separate from external modal coordinates", () => {
    const css = readFileSync("styles.css", "utf8"), style = document.createElement("style"); style.textContent = css; document.body.append(style);
    const rules = Array.from(style.sheet!.cssRules) as CSSStyleRule[];
    const rule = (selector: string): CSSStyleDeclaration => {
      const match = rules.find((item) => item.selectorText?.split(",").map((part) => part.trim()).includes(selector));
      expect(match, selector).toBeDefined(); return match!.style;
    };
    const frozen = rule(".obe-reader-v2 > .obe-area.obe-v3-keyboard-frozen");
    expect(frozen).toBe(rule(".obe-reader-v2 .obe-v3-keyboard-clip"));
    for (const dimension of ["width", "height"]) for (const prefix of ["", "min-", "max-"]) {
      expect(frozen.getPropertyValue(`${prefix}${dimension}`)).toBe(`var(--obe-v3-keyboard-${dimension})`);
    }
    expect(frozen.getPropertyValue("box-sizing")).toBe("border-box");
    expect(frozen.getPropertyValue("flex-grow")).toBe("0"); expect(frozen.getPropertyValue("flex-shrink")).toBe("0");
    expect(frozen.getPropertyValue("flex-basis")).toBe("auto");
    const panel = rule(".obe-reader-v2 .obe-panel.obe-v3-keyboard-overlay"), modal = rule(".modal.obe-v3-keyboard-overlay");
    expect(panel.getPropertyValue("position")).toBe("absolute"); expect(modal.getPropertyValue("position")).toBe("fixed");
    for (const axis of ["top", "left"]) {
      expect(panel.getPropertyValue(axis)).toContain(`--obe-v3-keyboard-local-${axis}`);
      expect(modal.getPropertyValue(axis)).toContain(`--obe-v3-keyboard-visible-${axis}`);
    }
    for (const overlay of [panel, modal]) {
      expect(overlay.getPropertyValue("max-height")).toContain("--obe-v3-keyboard-visible-height");
      expect(overlay.cssText).not.toMatch(/keyboardHeight|100dvh/);
      expect(overlay.getPropertyValue("box-sizing")).toBe("border-box");
    }
    // Non-sheet SDK inputs retain intrinsic shape; only the root sheet consumes the full clipped frame.
    expect(modal.getPropertyValue("height")).toBe(""); expect(modal.getPropertyValue("width")).toBe("");
    const sheet = rule(".obe-reader-v2 .obe-reader-sheet.obe-v3-keyboard-overlay");
    expect(sheet.getPropertyValue("top")).toBe("var(--obe-v3-keyboard-local-top)");
    expect(sheet.getPropertyValue("left")).toBe("var(--obe-v3-keyboard-local-left)");
    expect(sheet.getPropertyValue("height")).toBe("var(--obe-v3-keyboard-visible-height)");
    expect(sheet.getPropertyValue("width")).toBe("var(--obe-v3-keyboard-visible-width)");
    expect(rule(".obe-reader-v2 .obe-reader-sheet-body").getPropertyValue("min-height")).toBe("0px");
    expect(rule(".obe-reader-v2 .obe-reader-sheet button.obe-reader-sheet-action").getPropertyValue("min-height")).toBe("44px");
  });

  it("omits the visible root heading but keeps accessible menu names and the More heading", () => {
    const f = createFixture(), ui = createReaderUi(f.options); ui.openMenu();
    const menu = f.root.querySelector<HTMLElement>(".obe-reader-menu")!;
    const rootView = menu.querySelector<HTMLElement>('[data-reader-menu-view="root"]')!;
    expect(rootView.querySelector(".obe-reader-menu-heading")).toBeNull();
    expect(rootView.getAttribute("aria-label")).toBe("en:Reading menu");
    expect(ui.menuButton.getAttribute("aria-label")).toBe("en:Reading menu");
    expect(menu.querySelector('[data-reader-menu-view="more"] .obe-reader-menu-heading')?.textContent).toBe("en:More reading actions");
    ui.refresh(); expect(rootView.querySelector(".obe-reader-menu-heading")).toBeNull(); ui.dispose();
  });

  it("updates busy bookmark state without replacing equal label text or any action nodes", () => {
    const f = createFixture(); let busy = true, enabled = false, selected = false, label = "Bookmarks";
    const getters = { getLabel:vi.fn(() => label), isBusy:vi.fn(() => busy),
      isEnabled:vi.fn(() => enabled), isSelected:vi.fn(() => selected) };
    f.options.actions = [{ id:"bookmark", label:"Bookmarks", icon:"bookmark", ...getters, run:vi.fn() }];
    const ui = createReaderUi(f.options); ui.openMenu();
    for (const getter of Object.values(getters)) expect(getter).toHaveBeenCalledTimes(1);
    const button = f.root.querySelector<HTMLButtonElement>('[data-reader-action="bookmark"]')!;
    const text = button.querySelector<HTMLElement>(".obe-reader-menu-label")!, textNode = text.firstChild;
    const glyph = button.firstElementChild, observer = new MutationObserver(() => {});
    observer.observe(text, { childList:true, subtree:true, characterData:true });
    expect(button.getAttribute("aria-busy")).toBe("true"); expect(button.disabled).toBe(true);
    ui.refresh(); ui.refresh();
    expect(text.firstChild).toBe(textNode); expect(observer.takeRecords()).toEqual([]);
    busy = false; enabled = true; ui.refresh();
    expect(button.getAttribute("aria-busy")).toBe("false"); expect(button.disabled).toBe(false);
    expect(text.firstChild).toBe(textNode); expect(button.firstElementChild).toBe(glyph);
    selected = true; label = "Remove bookmark"; ui.refresh();
    expect(f.root.querySelector('[data-reader-action="bookmark"]')).toBe(button);
    expect(button.querySelector(".obe-reader-menu-label")).toBe(text);
    expect(button.getAttribute("aria-checked")).toBe("true"); expect(text.textContent).toBe("en:Remove bookmark");
    observer.disconnect(); ui.dispose();
  });

  it.each([390, 517, 900])("keeps the Chinese Theme and settings label on the menu's row axis (root width=%s)", width => {
    const f = createFixture(), openSettings = vi.fn(); f.root.style.width = `${width}px`;
    f.options.uiText = createI18n({ initialLocale:"zh-CN", uiCatalogs:{ "zh-CN":ZH_CN_UI_CATALOG } }).uiText;
    // Match the production V3 sliders alias and render a nonshrinking SVG rather
    // than the generic fixture's unconstrained icon-name span.
    f.options.icon = (element, name) => setSdkIcon(element, name === "sliders" ? "sliders-horizontal" : name);
    f.options.actions = [
      { id:"find", group:"primary", label:"Search the book", icon:"search", run:vi.fn() },
      { id:"settings", group:"primary", label:"Theme and settings", icon:"sliders", run:openSettings },
      { id:"bookmark", group:"primary", label:"Add bookmark", icon:"bookmark", run:vi.fn() },
    ];
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    const panel = document.createElement("section"); panel.className = "obe-reader-settings"; f.root.append(panel);
    const ui = createReaderUi(f.options); ui.openMenu();
    const settings = f.root.querySelector<HTMLButtonElement>('[data-reader-action="settings"]')!;
    const label = settings.querySelector<HTMLElement>(".obe-reader-menu-label")!, glyph = settings.querySelector("svg")!;
    expect(label.textContent).toBe("主题与设置"); expect(glyph.getAttribute("data-lucide")).toBe("sliders-horizontal");
    expect(settings.classList.contains("obe-reader-settings")).toBe(true);
    // The action class also matches the settings panel's column/overflow rule.
    // Text and equal outer heights alone missed that collision: in a 44px row,
    // 20px vertical padding + 20px fixed SVG + 12px gap leave no label height.
    // These are computed-CSS checks, not JSDOM pixel-layout or Native evidence.
    expect(getComputedStyle(panel).flexDirection).toBe("column");
    const frame = getComputedStyle(settings);
    expect(frame.display).toBe("flex"); expect(frame.flexDirection).toBe("row");
    expect(frame.alignItems).toBe("center"); expect(frame.justifyContent).toBe("flex-start");
    expect(frame.height).toBe("44px"); expect(frame.minHeight).toBe("44px");
    expect(getComputedStyle(glyph).height).toBe("20px"); expect(getComputedStyle(glyph).flexShrink).toBe("0");
    expect(getComputedStyle(label).flexGrow).toBe("1"); expect(getComputedStyle(label).whiteSpace).toBe("nowrap");
    for (const id of ["find", "bookmark"]) {
      const sibling = getComputedStyle(f.root.querySelector<HTMLButtonElement>(`[data-reader-action="${id}"]`)!);
      for (const property of ["flexDirection", "height", "minHeight", "padding", "gap", "alignItems", "justifyContent"] as const) {
        expect(frame[property], `${id}: ${property}`).toBe(sibling[property]);
      }
    }
    settings.click(); expect(openSettings).toHaveBeenCalledOnce();
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.requestClose).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("keeps pointer menu focus undecorated until actual keyboard navigation takes over", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    touchEvent("touchstart", ui.menuButton, [{ clientX:280, clientY:380 }]);
    click(ui.menuButton, 280, 380);
    const menu = f.root.querySelector<HTMLElement>(".obe-reader-menu")!;
    const first = menu.querySelector<HTMLElement>('[data-reader-action="toc"]')!;
    expect(document.activeElement).toBe(first);
    expect(menu.dataset.readerMenuInput).toBe("pointer");
    first.dispatchEvent(new KeyboardEvent("keydown", { key:"ArrowDown", bubbles:true }));
    expect(menu.dataset.readerMenuInput).toBe("keyboard");
    expect(document.activeElement).not.toBe(first);
    ui.closeMenu(); ui.openMenu();
    expect(f.root.querySelector<HTMLElement>(".obe-reader-menu")?.dataset.readerMenuInput).toBe("keyboard"); ui.dispose();
  });

  it("isolates host focus shadows while preserving keyboard outlines and menu row geometry", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const style = document.createElement("style");
    style.textContent = `button:focus { box-shadow:0 0 9px red !important; transform:translateY(2px); }\n${readFileSync("styles.css", "utf8")}`;
    f.root.append(style); touchEvent("touchstart",ui.menuButton,[{ clientX:280,clientY:380 }]); click(ui.menuButton,280,380);
    const first = f.root.querySelector<HTMLButtonElement>('[data-reader-action="toc"]')!;
    // A theme may still own box-shadow. Chromium checks pixels on both
    // sides of the static frame and verifies the inner keyboard ring.
    expect(getComputedStyle(first.parentElement!).overflow).toBe("clip");
    expect(getComputedStyle(first).transform).toBe("none");
    expect(getComputedStyle(first).outlineStyle).toBe("none"); expect(getComputedStyle(first).height).toBe("44px");
    first.dispatchEvent(new KeyboardEvent("keydown",{ key:"ArrowDown",bubbles:true }));
    const focused = document.activeElement as HTMLElement;
    expect(getComputedStyle(focused.parentElement!).overflow).toBe("clip");
    expect(getComputedStyle(focused).outlineStyle).toBe("solid");
    const outside = document.createElement("button"); document.body.append(outside); outside.focus();
    expect(getComputedStyle(outside).boxShadow).not.toBe("none"); ui.dispose(); outside.remove();
  });

  it("updates pages without forcing title geometry for unchanged controls", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const measure = vi.spyOn(ui.closeButton, "getBoundingClientRect").mockImplementationOnce(() => {
      expect(f.root.dataset.obeChrome).toBe("visible");
      return new DOMRect(0, 0, 60, 44);
    });
    ui.setVisible(false);
    expect(f.title.parentElement!.style.getPropertyValue("--obe-reader-title-clearance")).toBe("68px");
    expect(measure).toHaveBeenCalledTimes(1);
    measure.mockClear();
    ui.refresh("page"); ui.afterPageChange(0, 1);
    expect(measure).not.toHaveBeenCalled();
    ui.refresh(); expect(measure).toHaveBeenCalled(); // A structural/layout refresh still measures.
    ui.dispose();
  });

  it("keeps the close-region title bound when chrome hides and no return controls exist", () => {
    const f = createFixture(), ui = createReaderUi(f.options), slot = f.title.parentElement!;
    const areaStyle = f.area.getAttribute("style");
    f.title.textContent = "Very long book title ".repeat(20);
    ui.setVisible(false);
    expect(slot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("52px");
    ui.closeButton.getBoundingClientRect = () => new DOMRect(0, 0, 70, 44);
    ui.refresh();
    expect(slot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("78px");
    ui.setVisible(true);
    expect(slot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("78px");
    expect(f.area.getAttribute("style")).toBe(areaStyle); expect(f.navigate).not.toHaveBeenCalled(); ui.dispose();
  });

  it.each(["pointer", "keyboard"])("restores the menu trigger with explicit %s focus presentation after a note-like overlay", input => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const style = document.createElement("style");
    style.textContent = `button:focus { box-shadow:0 0 9px red !important; transform:translateY(2px); }\n${readFileSync("styles.css", "utf8")}`;
    f.root.append(style);
    touchEvent("touchstart", ui.menuButton, [{ clientX:280, clientY:380 }]);
    const panel = document.createElement("div"), editor = document.createElement("textarea"), done = document.createElement("button");
    panel.append(editor, done); f.root.append(panel);
    let id = 0;
    id = ui.claimOverlay(panel, () => { ui.releaseOverlay(id); return true; }, ui.menuButton)!;
    editor.focus();
    for (const key of ["a", "Enter"]) editor.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles:true }));
    expect(ui.menuButton.dataset.readerMenuInput).toBe("pointer");
    if (input === "pointer") {
      touchEvent("touchstart", done, [{ clientX:280, clientY:80 }]); ui.releaseOverlay(id);
    } else editor.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", bubbles:true, cancelable:true }));
    expect(document.activeElement).toBe(ui.menuButton);
    expect(ui.menuButton.dataset.readerMenuInput).toBe(input);
    expect(ui.menuButton.getAttribute("aria-expanded")).not.toBe("true");
    expect(getComputedStyle(ui.menuButton.parentElement!).overflow).toBe("clip");
    expect(getComputedStyle(ui.menuButton).outlineStyle).toBe(input === "keyboard" ? "solid" : "none");
    ui.menuButton.dispatchEvent(new KeyboardEvent("keydown", { key:"Tab", bubbles:true }));
    expect(ui.menuButton.dataset.readerMenuInput).toBe("keyboard");
    expect(getComputedStyle(ui.menuButton).outlineStyle).toBe("solid"); ui.dispose();
  });

  it("suppresses only the owned reading selection system context menu without changing its Range", () => {
    const f = createFixture(), ui = createReaderUi(f.options), flow = document.createElement("div");
    flow.className = "obe-flow"; flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const selected = flow.querySelector<HTMLElement>("span")!, text = selected.firstChild!;
    const selection = document.getSelection()!, range = document.createRange();
    range.setStart(text, 1); range.setEnd(text, 8); selection.removeAllRanges(); selection.addRange(range);
    const html = f.area.innerHTML, before = selection.toString();
    const context = () => {
      const event = new MouseEvent("contextmenu", { bubbles:true, cancelable:true });
      selected.dispatchEvent(event); return event;
    };
    expect(context().defaultPrevented).toBe(true);
    expect(selection.toString()).toBe(before); expect(selection.getRangeAt(0)).toBe(range);
    expect(f.area.innerHTML).toBe(html); expect(f.clearSelection).not.toHaveBeenCalled();
    expect(f.selectionGesture).not.toHaveBeenCalled(); expect(f.navigate).not.toHaveBeenCalled();
    ui.dispose(); expect(context().defaultPrevented).toBe(false);
  });

  it.each(["missing", "collapsed"])("G4 mobile repair suppresses the owned text gesture context menu before its Range is %s", state => {
    const f = createFixture(), ui = createReaderUi(f.options), flow = document.createElement("div");
    flow.className = "obe-flow"; flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const text = flow.firstElementChild as HTMLElement, selection = document.getSelection()!;
    selection.removeAllRanges();
    if (state === "collapsed") { const range = document.createRange(); range.setStart(text.firstChild!, 1); range.collapse(true); selection.addRange(range); }
    const context = () => { const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true }); text.dispatchEvent(event); return event; };
    expect(context().defaultPrevented).toBe(false);
    touchEvent("touchstart", text, [{ clientX: 160, clientY: 80 }]);
    expect(context().defaultPrevented).toBe(true);
    expect(selection.rangeCount).toBe(state === "collapsed" ? 1 : 0);
    expect(f.clearSelection).not.toHaveBeenCalled();
    touchEvent("touchcancel", text, [{ clientX: 160, clientY: 80 }]);
    expect(context().defaultPrevented).toBe(false); ui.dispose();
  });

  it.each(["collapsed", "outside", "outside-flow", "outside-flow-target", "editor-target", "editor-active", "editable-range", "cross-boundary", "stale", "closing"])("does not suppress a selection context menu for %s", condition => {
    const f = createFixture(); let current = true; f.options.isCurrent = () => current;
    const ui = createReaderUi(f.options), selection = document.getSelection()!, range = document.createRange(), flow = document.createElement("div");
    flow.className = "obe-flow"; flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const selected = flow.querySelector<HTMLElement>("span")!, outside = document.createElement("p"), editor = document.createElement("textarea");
    outside.textContent = "outside reader text"; document.body.append(outside); f.root.append(editor);
    range.setStart(selected.firstChild!, 0); range.setEnd(selected.firstChild!, 8);
    let target: HTMLElement = selected;
    if (condition === "collapsed") range.collapse(true);
    if (condition === "outside") { range.selectNodeContents(outside); target = outside; }
    if (condition === "outside-flow") { f.area.append(outside); range.selectNodeContents(outside); target = outside; }
    if (condition === "outside-flow-target") { target = document.createElement("button"); target.textContent = "outside flow control"; f.area.append(target); }
    if (condition === "editor-target") { f.area.append(editor); target = editor; }
    if (condition === "editor-active") editor.focus();
    if (condition === "editable-range") { selected.setAttribute("contenteditable", "true"); }
    if (condition === "cross-boundary") range.setEnd(outside.firstChild!, 8);
    selection.removeAllRanges(); selection.addRange(range);
    if (condition === "stale") current = false;
    if (condition === "closing") ui.setClosing(true);
    const event = new MouseEvent("contextmenu", { bubbles:true, cancelable:true }); target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false); expect(f.clearSelection).not.toHaveBeenCalled(); ui.dispose();
  });

  it("centres the title against the entire top while symmetrically clearing return and close controls", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const titleSlot = f.title.parentElement!, left = document.createElement("button"), right = document.createElement("button");
    left.getBoundingClientRect = () => new DOMRect(0,0,70,44); right.getBoundingClientRect = () => new DOMRect(0,0,80,44);
    ui.closeButton.getBoundingClientRect = () => new DOMRect(0,0,44,44);
    ui.returnSlot.append(left); ui.forwardReturnSlot.append(right); ui.refresh();
    expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("140px");
    ui.setVisible(false);
    expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("88px");
    left.remove(); right.remove(); ui.refresh();
    expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("52px");
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    expect(getComputedStyle(titleSlot).position).toBe("absolute"); expect(getComputedStyle(titleSlot).left).toBe("50%");
    expect(getComputedStyle(titleSlot).gridColumn).toBe("auto");
    expect(getComputedStyle(ui.closeButton).borderWidth).toBe("0px"); ui.dispose();
  });

  it("recalculates title clearance on local resize and disconnects the observer on dispose", () => {
    const descriptor = Object.getOwnPropertyDescriptor(window,"ResizeObserver");
    const callbacks: ResizeObserverCallback[] = [], disconnect = vi.fn();
    class Observer { constructor(callback: ResizeObserverCallback) { callbacks.push(callback); } observe() {} unobserve() {} disconnect = disconnect; }
    Object.defineProperty(window,"ResizeObserver",{ configurable:true, value:Observer });
    try {
      const f = createFixture(), ui = createReaderUi(f.options), titleSlot = f.title.parentElement!;
      const button = document.createElement("button"); let width = 65;
      button.getBoundingClientRect = () => new DOMRect(0,0,width,44); ui.returnSlot.append(button); ui.setVisible(false);
      expect(callbacks).toHaveLength(1); expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("73px");
      width = 95; callbacks[0]([],{} as ResizeObserver);
      expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("103px");
      ui.dispose(); expect(disconnect).toHaveBeenCalledOnce(); width = 115; callbacks[0]([],{} as ResizeObserver);
      expect(titleSlot.style.getPropertyValue("--obe-reader-title-clearance")).toBe("103px");
    } finally { if (descriptor) Object.defineProperty(window,"ResizeObserver",descriptor); else Reflect.deleteProperty(window,"ResizeObserver"); }
  });

  it("keeps the reading-state notice in both menu views without changing reader controls or actions", () => {
    const f = createFixture(); let language = "en";
    f.options.actions = [...f.options.actions, { id:"refresh", label:"Refresh", group:"more", run:vi.fn() }];
    f.options.getReadingStateNotice = () => ({ text:`${language}:Extra reading-state copies`, details:["workspace/states/book-a 3.json"] });
    const ui = createReaderUi(f.options), areaStyle = f.area.getAttribute("style");
    expect(ui.menuButton.hasAttribute("data-reader-reading-state-notice")).toBe(true);
    expect(ui.menuButton.getAttribute("aria-description")).toBe("en:Extra reading-state copies");
    ui.openMenu(); const notice = f.root.querySelector<HTMLElement>(".obe-reader-reading-state-notice")!;
    expect(notice).not.toBeNull(); expect(notice.parentElement?.classList.contains("obe-reader-menu")).toBe(true);
    expect(notice.textContent).toContain("workspace/states/book-a 3.json");
    (f.root.querySelector('[data-reader-menu-target="more"]') as HTMLButtonElement).click();
    expect(notice.closest("[hidden],[inert]")).toBeNull();
    language = "zh"; ui.refresh(); expect(notice.textContent).toContain("zh:Extra reading-state copies");
    expect(f.area.getAttribute("style")).toBe(areaStyle); expect(f.navigate).not.toHaveBeenCalled();
    expect(f.requestPage).not.toHaveBeenCalled(); expect(f.requestClose).not.toHaveBeenCalled();
    ui.closeMenu(); ui.openMenu();
    expect(f.root.querySelector(".obe-reader-reading-state-notice")?.textContent).toContain("zh:Extra reading-state copies");
    ui.dispose();
  });

  it("rejects an old notice action and makes the current action keyboard reachable", () => {
    const f = createFixture(), first = vi.fn(), second = vi.fn();
    let notice: ReaderReadingStateNotice = { text:"Progress paused", action:{ label:"Resolve", run:first } };
    f.options.getReadingStateNotice = () => notice; const ui = createReaderUi(f.options); ui.openMenu();
    const button = f.root.querySelector<HTMLButtonElement>("[data-reader-notice-action]")!; expect(button).not.toBeNull();
    notice = { text:"New pending position", action:{ label:"Resolve latest", run:second } };
    button.click(); expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
    ui.refresh(); const menu = f.root.querySelector<HTMLElement>(".obe-reader-menu")!;
    menu.dispatchEvent(new KeyboardEvent("keydown", { key:"Home", bubbles:true, cancelable:true }));
    expect(document.activeElement).toBe(button); expect(button.textContent).toBe("Resolve latest");
    button.click(); expect(second).toHaveBeenCalledOnce(); expect(f.root.querySelector(".obe-reader-menu")).toBeNull();
    ui.openMenu(); button.click(); expect(second).toHaveBeenCalledOnce();
    expect(f.navigate).not.toHaveBeenCalled(); ui.dispose();
  });

  it("clears the notice badge only on explicit absence and does not render notice text as HTML", () => {
    const f = createFixture(); let notice: ReaderReadingStateNotice | null = { text:"<img src=x>", details:["<b>not markup</b>"] };
    f.options.getReadingStateNotice = () => notice; const ui = createReaderUi(f.options); ui.openMenu();
    const node = f.root.querySelector<HTMLElement>(".obe-reader-reading-state-notice")!;
    expect(node.textContent).toContain("<img src=x>"); expect(node.querySelector("img,b")).toBeNull();
    const action = f.root.querySelector<HTMLButtonElement>("[data-reader-action]")!; action.focus();
    ui.refresh(); expect(document.activeElement).toBe(action);
    notice = null; ui.refresh();
    expect(ui.menuButton.hasAttribute("data-reader-reading-state-notice")).toBe(false);
    expect(ui.menuButton.hasAttribute("aria-description")).toBe(false);
    expect(f.root.querySelector(".obe-reader-reading-state-notice")).toBeNull(); expect(document.activeElement).toBe(action);
    ui.dispose();
  });

  it("never invokes a notice action from a closing stale or disposed menu", () => {
    const f = createFixture(), run = vi.fn(); let current = true;
    f.options.isCurrent = () => current;
    f.options.getReadingStateNotice = () => ({ text:"Progress paused", action:{ label:"Resolve", run } });
    const ui = createReaderUi(f.options); ui.openMenu();
    const button = f.root.querySelector<HTMLButtonElement>("[data-reader-notice-action]")!; expect(button).not.toBeNull();
    current = false; button.dispatchEvent(new MouseEvent("click", { bubbles:true }));
    current = true; ui.setClosing(true); button.dispatchEvent(new MouseEvent("click", { bubbles:true }));
    ui.dispose(); button.dispatchEvent(new MouseEvent("click", { bubbles:true })); expect(run).not.toHaveBeenCalled();
  });

  it("keeps both return slots accessible in immersion without keeping ordinary chrome awake", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const forward = f.root.querySelector<HTMLElement>('[data-reader-ui="forward-return-slot"]');
    expect(forward).not.toBeNull();
    for (const slot of [ui.returnSlot, forward!]) {
      const button = document.createElement("button"); button.textContent = "3"; slot.append(button);
      button.focus(); ui.setVisible(false);
      expect(f.root.dataset.obeChrome).toBe("hidden");
      expect(slot.getAttribute("aria-hidden")).toBe("false"); expect(slot.hasAttribute("inert")).toBe(false);
      expect(button.tabIndex).toBe(0); expect(document.activeElement).toBe(button);
    }
    expect(ui.closeButton.hasAttribute("inert")).toBe(true); expect(ui.closeButton.tabIndex).toBe(-1);
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); f.root.append(style);
    for (const slot of [ui.returnSlot, forward!]) {
      const css = getComputedStyle(slot); expect(css.visibility).not.toBe("hidden"); expect(css.pointerEvents).toBe("auto");
    }
    expect(getComputedStyle(forward!).transform).toContain("--obe-reader-control-size");
    ui.setVisible(true); expect(getComputedStyle(forward!).transform).toBe("none"); ui.dispose();
  });

  it("blocks return tab stops for overlay ownership and closing and restores without moving focus", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const forward = f.root.querySelector<HTMLElement>('[data-reader-ui="forward-return-slot"]'); expect(forward).not.toBeNull();
    const buttons = [ui.returnSlot, forward!].map((slot) => { const button = document.createElement("button"); slot.append(button); return button; });
    buttons[1].setAttribute("tabindex", "2"); ui.setVisible(false);
    const modal = document.createElement("div"), input = document.createElement("input"); modal.append(input); document.body.append(modal);
    const owner = ui.claimOverlay(modal, () => false); input.focus();
    for (const button of buttons) { expect(button.parentElement?.hasAttribute("inert")).toBe(true); expect(button.tabIndex).toBe(-1); }
    ui.releaseOverlay(owner!, false); expect(document.activeElement).toBe(input);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, 2]);
    const geometry = vi.spyOn(ui.closeButton, "getBoundingClientRect");
    ui.setClosing(true); for (const button of buttons) expect(button.tabIndex).toBe(-1);
    ui.setClosing(false); expect(buttons.map((button) => button.tabIndex)).toEqual([0, 2]);
    expect(geometry).not.toHaveBeenCalled();
    f.options.isCurrent = () => false; ui.refresh(); for (const button of buttons) expect(button.tabIndex).toBe(-1);
    ui.dispose(); expect(document.activeElement).toBe(input);
  });

  it("toggles safe root and chrome blank clicks without extending edge navigation", () => {
    const f = createFixture(); f.position.navMode = "click"; const ui = createReaderUi(f.options);
    for (const target of [f.root, f.root.querySelector<HTMLElement>(".obe-reader-ui-top")!, f.root.querySelector<HTMLElement>(".obe-reader-ui-bottom")!]) {
      ui.setVisible(true); click(target, 1, 1); expect(f.root.dataset.obeChrome).toBe("hidden");
      click(target, 299, 1); expect(f.root.dataset.obeChrome).toBe("visible");
    }
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.selectionGesture).not.toHaveBeenCalled();
    const unknown = document.createElement("div"), popup = document.createElement("div"); popup.className = "obe-hl-popup";
    f.root.append(unknown, popup);
    for (const target of [unknown, popup, f.clip]) { click(target); expect(f.root.dataset.obeChrome).toBe("visible"); }
    f.objectClick.mockReturnValueOnce(true); click(f.root); expect(f.root.dataset.obeChrome).toBe("visible");
    click(f.root); expect(f.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
  });

  it.each(["mouse", "touch"])("keeps a hidden-to-visible blank tap when native %s focus precedes click", (kind) => {
    const f = createFixture(), ui = createReaderUi(f.options); ui.setVisible(false);
    const pointer = (type: string) => {
      const event = new Event(type, { bubbles:true, cancelable:true });
      Object.defineProperties(event, { pointerType:{ value:"mouse" }, pointerId:{ value:4 }, button:{ value:0 }, clientX:{ value:150 }, clientY:{ value:10 } });
      f.root.dispatchEvent(event);
    };
    if (kind === "mouse") { pointer("pointerdown"); f.root.focus(); pointer("pointerup"); }
    else { touchEvent("touchstart", f.root, [{ clientX:150, clientY:10 }]); touchEvent("touchend", f.root, [{ clientX:150, clientY:10 }]); f.root.focus(); }
    click(f.root, 150, 10); expect(f.root.dataset.obeChrome).toBe("visible");
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.selectionGesture).not.toHaveBeenCalled(); ui.dispose();
  });

  it("lets the first external Tab reveal chrome after a reader touch with no compatibility click", () => {
    vi.useFakeTimers();
    const f = createFixture(), ui = createReaderUi(f.options);
    const outside = document.createElement("button");
    f.root.before(outside); outside.focus(); ui.setVisible(false);
    const point = [{ clientX: 150, clientY: 80 }];
    touchEvent("touchstart", f.area, point);
    touchEvent("touchend", f.area, point);
    expect(f.root.dataset.obeChrome).toBe("hidden");
    vi.advanceTimersByTime(100);
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    outside.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    f.root.focus(); // jsdom does not perform the native sequential Tab move.
    expect(document.activeElement).toBe(f.root);
    expect(f.root.dataset.obeChrome).toBe("visible");
    expect(ui.closeButton.hasAttribute("inert")).toBe(false);
    ui.dispose();
  });

  it.each(["move", "long", "cancel", "multi"])("suppresses blank touch %s without hiding chrome or starting reader selection", (kind) => {
    vi.useFakeTimers(); const f = createFixture(), ui = createReaderUi(f.options);
    touchEvent("touchstart", f.root, [{ clientX:150, clientY:10 }]);
    if (kind === "move") touchEvent("touchmove", f.root, [{ clientX:210, clientY:10 }]);
    if (kind === "long") vi.advanceTimersByTime(350);
    if (kind === "multi") touchEvent("touchmove", f.root, [{ clientX:150, clientY:10 }, { clientX:160, clientY:10 }]);
    touchEvent(kind === "cancel" ? "touchcancel" : "touchend", f.root, [{ clientX:kind === "move" ? 210 : 150, clientY:10 }]);
    const event = click(f.root, kind === "move" ? 210 : 150, 10);
    expect(event.defaultPrevented).toBe(true); expect(f.root.dataset.obeChrome).toBe("visible");
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.selectionGesture).not.toHaveBeenCalled(); ui.dispose();
  });

  it.each(["move", "long", "cancel"])("suppresses blank mouse %s without reader side effects", (kind) => {
    vi.useFakeTimers(); const f = createFixture(), ui = createReaderUi(f.options);
    const pointer = (type: string, x = 150) => {
      const event = new Event(type, { bubbles:true, cancelable:true });
      Object.defineProperties(event, { pointerType:{ value:"mouse" }, pointerId:{ value:7 }, button:{ value:0 }, clientX:{ value:x }, clientY:{ value:10 } });
      f.root.dispatchEvent(event);
    };
    pointer("pointerdown"); if (kind === "move") pointer("pointermove", 210); if (kind === "long") vi.advanceTimersByTime(350);
    pointer(kind === "cancel" ? "pointercancel" : "pointerup", kind === "move" ? 210 : 150);
    expect(click(f.root, kind === "move" ? 210 : 150, 10).defaultPrevented).toBe(true);
    expect(f.root.dataset.obeChrome).toBe("visible"); expect(f.selectionGesture).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled(); ui.dispose();
  });

  it("does not let a cancelled blank mouse tap swallow a fresh control press", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const pointer = (target: HTMLElement, type: string) => {
      const event = new Event(type, { bubbles:true, cancelable:true });
      Object.defineProperties(event, { pointerType:{ value:"mouse" }, pointerId:{ value:7 }, button:{ value:0 }, clientX:{ value:150 }, clientY:{ value:10 } });
      target.dispatchEvent(event);
    };
    pointer(f.root, "pointerdown"); pointer(f.root, "pointercancel");
    pointer(ui.closeButton, "pointerdown"); pointer(ui.closeButton, "pointerup"); click(ui.closeButton, 150, 10);
    expect(f.requestClose).toHaveBeenCalledOnce(); expect(f.selectionGesture).not.toHaveBeenCalled(); ui.dispose();
  });

  it("keeps blank lifecycle and disposal from creating selection callbacks", () => {
    const f = createFixture(); let current = true; f.options.isCurrent = () => current; const ui = createReaderUi(f.options);
    current = false; click(f.root); expect(f.root.dataset.obeChrome).toBe("visible");
    current = true; ui.setClosing(true); click(f.root); expect(f.root.dataset.obeChrome).toBe("visible");
    ui.setClosing(false); touchEvent("touchstart", f.root, [{ clientX:150, clientY:10 }]); ui.dispose();
    expect(f.selectionGesture).not.toHaveBeenCalled(); expect(f.navigate).not.toHaveBeenCalled();
  });

  it("consumes a blank tap using its pre-collapse selection snapshot", () => {
    const f = createFixture(), ui = createReaderUi(f.options), selection = document.getSelection()!;
    const range = document.createRange(); range.selectNodeContents(f.area.firstElementChild!);
    setRangeClientRects(range, [{ left:80, right:200, top:60, bottom:80 }]); selection.removeAllRanges(); selection.addRange(range);
    touchEvent("touchstart", f.root, [{ clientX:150, clientY:10 }]); selection.removeAllRanges();
    touchEvent("touchend", f.root, [{ clientX:150, clientY:10 }]); const event = click(f.root, 150, 10);
    expect(event.defaultPrevented).toBe(true); expect(f.clearSelection).toHaveBeenCalledOnce();
    expect(f.root.dataset.obeChrome).toBe("visible"); expect(f.selectionGesture).not.toHaveBeenCalled();
    click(f.root, 150, 10); expect(f.root.dataset.obeChrome).toBe("hidden"); ui.dispose();
  });

  it("G4 bookmark menu refreshes a real selected action without reordering or navigation", () => {
    const f = createFixture(); let selected = false;
    const run = vi.fn();
    f.options.actions = [...f.options.actions, { id: "bookmark", label: "Add bookmark", icon: "bookmark",
      getLabel: () => selected ? "Remove bookmark" : "Add bookmark", isSelected: () => selected, run }];
    const ui = createReaderUi(f.options); ui.openMenu();
    const action = f.root.querySelector('[data-reader-action="bookmark"]') as HTMLButtonElement;
    expect(action.getAttribute("role")).toBe("menuitemcheckbox"); expect(action.getAttribute("aria-checked")).toBe("false");
    expect(action.textContent).toContain("Add bookmark");
    selected = true; ui.refresh();
    expect(action.getAttribute("aria-checked")).toBe("true"); expect(action.textContent).toContain("Remove bookmark");
    action.click(); expect(run).toHaveBeenCalledOnce(); expect(f.navigate).not.toHaveBeenCalled();
    ui.dispose();
  });
  it("reparents caller-owned nodes, adds a native position button, and keeps nodes alive on dispose", () => {
    const fixture = createFixture();
    const oldButtons = fixture.root.querySelectorAll(".old-reader-top button,.old-reader-bottom button");
    const ui = createReaderUi(fixture.options);
    const positionButton = fixture.root.querySelector<HTMLButtonElement>('[data-reader-ui="position-button"]');

    expect(fixture.title.parentElement?.classList.contains("obe-reader-title-slot")).toBe(true);
    expect(positionButton).toBe(ui.positionButton);
    expect(positionButton?.tagName).toBe("BUTTON");
    expect(positionButton?.type).toBe("button");
    expect(positionButton?.classList.contains("obe-reader-position-button")).toBe(true);
    expect(positionButton?.parentElement?.classList.contains("obe-reader-pagination")).toBe(true);
    expect(fixture.page.parentElement).toBe(positionButton);
    expect(fixture.percent.parentElement).toBe(positionButton);
    expect(positionButton?.style.minWidth).toBe("44px");
    expect(positionButton?.style.minHeight).toBe("44px");
    expect(fixture.root.classList.contains("obe-reader-v2")).toBe(true);
    expect(fixture.root.querySelector(".obe-reader-ui-top.obe-top")).not.toBeNull();
    expect(fixture.root.querySelector(".obe-reader-ui-bottom.obe-bot")).not.toBeNull();
    expect(fixture.root.querySelector(".old-reader-top,.old-reader-bottom")).toBeNull();
    expect(ui.returnSlot.classList.contains("obe-reader-return-slot")).toBe(true);
    expect(ui.closeButton.tagName).toBe("BUTTON");
    expect(ui.closeButton.classList.contains("obe-reader-close")).toBe(true);
    expect(ui.closeButton.classList.contains("modal-close-button")).toBe(false);
    expect(ui.closeButton.classList.contains("modal-header-button")).toBe(false);
    expect(ui.menuButton.classList.contains("obe-reader-more")).toBe(true);
    expect(ui.closeButton.style.minWidth).toBe("44px");
    expect(ui.menuButton.style.minHeight).toBe("44px");
    expect(fixture.icon).toHaveBeenCalledWith(ui.closeButton, "close");
    expect(fixture.icon).toHaveBeenCalledWith(ui.menuButton, "menu");
    expect(oldButtons).toHaveLength(2);
    expect(Array.from(oldButtons).every((button) => !fixture.root.contains(button))).toBe(true);

    ui.dispose();
    ui.dispose();

    expect(fixture.root.contains(fixture.title)).toBe(true);
    expect(fixture.root.contains(fixture.page)).toBe(true);
    expect(fixture.root.classList.contains("obe-reader-v2")).toBe(false);
    expect(fixture.root.querySelector(".obe-reader-ui-top")).toBeNull();
    expect(fixture.root.getAttribute("tabindex")).toBeNull();
  });

  it("formats the shared position button and keeps title and chapter display mutually exclusive", () => {
    const fixture = createFixture();
    fixture.position.chapterRemaining = 0;
    const ui = createReaderUi(fixture.options);
    const chapter = fixture.root.querySelector<HTMLElement>(".obe-reader-chapter-display");

    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("4 / 10");
    expect(fixture.title.hidden).toBe(true);
    expect(chapter?.hidden).toBe(false);
    expect(chapter?.textContent).toBe("en:Pages left in chapter: 0");

    click(fixture.area);
    expect(fixture.page.hidden).toBe(false);
    expect(fixture.page.textContent).toBe("4");
    expect(fixture.page.textContent).not.toContain("10");
    expect(fixture.percent.hidden).toBe(true);
    expect(fixture.title.hidden).toBe(false);
    expect(chapter?.hidden).toBe(true);

    fixture.options.uiText = (key, ...args) => `zh:${args.reduce<string>((text, value, index) => text.replace(`{${index}}`, String(value)), key)}`;
    fixture.position.current = 9;
    ui.setVisible(true);
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.textContent).toBe("10 / 10");
    expect(chapter?.textContent).toBe("zh:Pages left in chapter: 0");
    ui.dispose();
  });

  it("clears unknown progress and uses layout fractions without inventing Scroll pages", () => {
    const fixture = createFixture();
    fixture.position.current = undefined as unknown as number;
    fixture.position.total = 0;
    fixture.position.chapterRemaining = 0;
    fixture.page.textContent = "stale page";
    fixture.percent.textContent = "73%";
    const ui = createReaderUi(fixture.options);
    const chapter = fixture.root.querySelector<HTMLElement>(".obe-reader-chapter-display");

    expect(fixture.page.hidden).toBe(true);
    expect(fixture.page.textContent).toBe("");
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("");
    expect(chapter?.hidden).toBe(true);

    ui.setVisible(false);
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("");
    expect(ui.positionButton.disabled).toBe(true);
    expect(ui.positionButton.hasAttribute("inert")).toBe(true);
    ui.setVisible(true);

    fixture.position.current = 0;
    fixture.position.total = 4;
    fixture.position.scrollMode = true;
    fixture.options.uiText = (key) => `updated:${key}`;
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.page.textContent).toBe("");
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("1 / 4");
    expect(chapter?.hidden).toBe(true);

    fixture.position.current = 2;
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.textContent).toBe("3 / 4");

    ui.setVisible(false);
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("3 / 4");
    expect(ui.positionButton.disabled).toBe(true);
    expect(ui.positionButton.hasAttribute("inert")).toBe(true);
    expect(fixture.page.textContent).toBe("");
    ui.dispose();
  });

  it("opens only from the guarded native position button and never synthesizes navigation", () => {
    const fixture = createFixture();
    let current = true;
    fixture.options.isCurrent = () => current;
    const ui = createReaderUi(fixture.options);
    const dispatchPositionClick = (): void => {
      ui.positionButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    };

    dispatchPositionClick();
    expect(fixture.requestPage).toHaveBeenCalledOnce();
    expect(fixture.navigate).not.toHaveBeenCalled();

    fixture.position.ready = false;
    ui.refresh();
    dispatchPositionClick();
    current = false;
    fixture.position.ready = true;
    dispatchPositionClick();
    current = true;
    ui.setClosing(true);
    expect(ui.positionButton.disabled).toBe(true);
    dispatchPositionClick();
    ui.setClosing(false);
    fixture.position.scrollMode = true;
    ui.refresh();
    dispatchPositionClick();
    fixture.position.scrollMode = false;
    fixture.position.current = Number.NaN;
    ui.refresh();
    dispatchPositionClick();
    fixture.percent.textContent = "";
    ui.refresh();
    expect(ui.positionButton.hidden).toBe(true);
    dispatchPositionClick();
    expect(fixture.requestPage).toHaveBeenCalledOnce();

    fixture.position.current = 3;
    ui.refresh();
    const overlay = document.createElement("div");
    fixture.root.append(overlay);
    const overlayId = ui.claimOverlay(overlay, () => false);
    dispatchPositionClick();
    expect(fixture.requestPage).toHaveBeenCalledOnce();
    ui.releaseOverlay(overlayId as number, false);

    ui.setVisible(false);
    dispatchPositionClick();
    expect(fixture.requestPage).toHaveBeenCalledOnce();
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    expect(fixture.navigate).not.toHaveBeenCalled();
    ui.dispose();

    const withoutCallback = createFixture();
    withoutCallback.options.requestPage = undefined;
    const noActionUi = createReaderUi(withoutCallback.options);
    noActionUi.positionButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(noActionUi.positionButton.disabled).toBe(true);
    expect(withoutCallback.requestPage).not.toHaveBeenCalled();
    noActionUi.dispose();
  });

  it("removes the position button from hidden chrome focus and restores its data-node state on dispose", () => {
    const fixture = createFixture();
    fixture.title.hidden = true;
    fixture.title.setAttribute("aria-hidden", "false");
    fixture.page.textContent = "Original page text";
    fixture.page.setAttribute("aria-hidden", "true");
    fixture.page.setAttribute("role", "status");
    fixture.page.setAttribute("tabindex", "3");
    fixture.page.setAttribute("inert", "");
    fixture.percent.textContent = "Original percent text";
    fixture.percent.hidden = true;
    fixture.percent.setAttribute("aria-hidden", "false");
    fixture.percent.setAttribute("role", "note");
    const ui = createReaderUi(fixture.options);

    ui.positionButton.focus();
    ui.setVisible(false);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    expect(ui.positionButton.getAttribute("aria-hidden")).toBe("false");
    expect(ui.positionButton.hasAttribute("inert")).toBe(false);

    ui.positionButton.blur();
    ui.setVisible(false);
    expect(ui.positionButton.getAttribute("tabindex")).toBe("-1");
    expect(ui.positionButton.getAttribute("aria-hidden")).toBe("true");
    expect(ui.positionButton.hasAttribute("inert")).toBe(true);
    expect(ui.positionButton.disabled).toBe(true);
    expect(fixture.title.hidden).toBe(false);

    ui.dispose();
    expect(fixture.title.hidden).toBe(true);
    expect(fixture.title.getAttribute("aria-hidden")).toBe("false");
    expect(fixture.page.textContent).toBe("Original page text");
    expect(fixture.page.getAttribute("aria-hidden")).toBe("true");
    expect(fixture.page.getAttribute("role")).toBe("status");
    expect(fixture.page.getAttribute("tabindex")).toBe("3");
    expect(fixture.page.hasAttribute("inert")).toBe(true);
    expect(fixture.percent.textContent).toBe("Original percent text");
    expect(fixture.percent.hidden).toBe(true);
    expect(fixture.percent.getAttribute("aria-hidden")).toBe("false");
    expect(fixture.percent.getAttribute("role")).toBe("note");
  });

  it("gives object clicks priority and prevents same-node handlers from running", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const object = fixture.area.querySelector(".other-text") as HTMLElement;
    const laterClick = vi.fn();
    object.addEventListener("click", laterClick);
    fixture.objectClick.mockReturnValue(true);

    const event = click(object);

    expect(fixture.objectClick).toHaveBeenCalledOnce();
    expect(laterClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    expect(fixture.navigate).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("consumes a click outside native selection and clears that selection", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const selected = fixture.area.firstElementChild as HTMLElement;
    const outside = fixture.area.lastElementChild as HTMLElement;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(selected);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const laterClick = vi.fn();
    outside.addEventListener("click", laterClick);

    const event = click(outside);

    expect(fixture.clearSelection).toHaveBeenCalledOnce();
    expect(laterClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    expect(fixture.navigate).not.toHaveBeenCalled();
    selection?.removeAllRanges();
    ui.dispose();
  });

  it("clears a selection captured at pointer or touch down and consumes the generated click", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const selected = fixture.area.firstElementChild as HTMLElement;
    const outside = fixture.area.lastElementChild as HTMLElement;
    const selection = window.getSelection();
    const selectPassage = (): void => {
      const range = document.createRange();
      range.selectNodeContents(selected);
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    const pointer = (type: string): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 3 },
        button: { value: 0 },
        clientX: { value: 150 },
        clientY: { value: 80 },
      });
      outside.dispatchEvent(event);
    };

    selectPassage();
    pointer("pointerdown");
    selection?.removeAllRanges(); // Native down behavior clears the old range before click.
    pointer("pointerup");
    expect(fixture.clearSelection).toHaveBeenCalledOnce();
    const pointerClick = click(outside);
    expect(pointerClick.defaultPrevented).toBe(true);
    expect(fixture.objectClick).not.toHaveBeenCalled();

    fixture.clearSelection.mockClear();
    selectPassage();
    touchEvent("touchstart", outside, [{ clientX: 150, clientY: 80 }]);
    selection?.removeAllRanges();
    touchEvent("touchend", outside, [{ clientX: 150, clientY: 80 }]);
    expect(fixture.clearSelection).toHaveBeenCalledOnce();
    const outsideControl = document.createElement("button");
    fixture.root.before(outsideControl); outsideControl.focus();
    outsideControl.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    const touchClick = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 150, clientY: 80 });
    outside.dispatchEvent(touchClick);
    expect(touchClick.defaultPrevented).toBe(true);
    expect(fixture.objectClick).not.toHaveBeenCalled();
    selection?.removeAllRanges();
    ui.dispose();
  });

  it("clears a same-paragraph selection when pointerdown is outside its range geometry", () => {
    const fixture = createFixture();
    fixture.position.navMode = "click";
    vi.spyOn(fixture.area, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    const paragraph = document.createElement("p");
    paragraph.textContent = "selected prefix and unselected remainder";
    fixture.area.replaceChildren(paragraph);
    const text = paragraph.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 15);
    setRangeClientRects(range, [{ left: 10, right: 100, top: 60, bottom: 80 }]);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const ui = createReaderUi(fixture.options);
    const pointer = (type: string): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 11 },
        button: { value: 0 },
        clientX: { value: 390 },
        clientY: { value: 70 },
      });
      paragraph.dispatchEvent(event);
    };

    pointer("pointerdown");
    selection?.removeAllRanges(); // Simulate the browser collapsing the range before click.
    pointer("pointerup");
    const event = click(paragraph, 390, 70);

    expect(fixture.clearSelection).toHaveBeenCalledOnce();
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(fixture.objectClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    ui.dispose();
  });

  it("preserves selected text when the down point is inside its range geometry", () => {
    const fixture = createFixture();
    const paragraph = document.createElement("p");
    paragraph.textContent = "selected prefix and unselected remainder";
    fixture.area.replaceChildren(paragraph);
    const text = paragraph.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 15);
    setRangeClientRects(range, [{ left: 10, right: 100, top: 60, bottom: 80 }]);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const ui = createReaderUi(fixture.options);
    const pointer = (type: string): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 12 },
        button: { value: 0 },
        clientX: { value: 50 },
        clientY: { value: 70 },
      });
      paragraph.dispatchEvent(event);
    };

    pointer("pointerdown");
    pointer("pointerup");
    const event = click(paragraph, 50, 70);

    expect(fixture.clearSelection).not.toHaveBeenCalled();
    expect(selection?.isCollapsed).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    ui.dispose();
    selection?.removeAllRanges();
  });

  it("consumes an ambiguous same-target selection click when geometry is unavailable", () => {
    const fixture = createFixture();
    fixture.position.navMode = "click";
    vi.spyOn(fixture.area, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    const paragraph = document.createElement("p");
    paragraph.textContent = "selected prefix and unselected remainder";
    fixture.area.replaceChildren(paragraph);
    const range = document.createRange();
    const text = paragraph.firstChild as Text;
    range.setStart(text, 0);
    range.setEnd(text, 15);
    setRangeClientRects(range, []);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const originalCaretPosition = Object.getOwnPropertyDescriptor(document, "caretPositionFromPoint");
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => null });
    const ui = createReaderUi(fixture.options);
    const pointer = (type: string): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 13 },
        button: { value: 0 },
        clientX: { value: 390 },
        clientY: { value: 70 },
      });
      paragraph.dispatchEvent(event);
    };

    try {
      pointer("pointerdown");
      selection?.removeAllRanges();
      pointer("pointerup");
      const event = click(paragraph, 390, 70);
      expect(fixture.clearSelection).not.toHaveBeenCalled();
      expect(fixture.navigate).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
    } finally {
      ui.dispose();
      selection?.removeAllRanges();
      if (originalCaretPosition) Object.defineProperty(document, "caretPositionFromPoint", originalCaretPosition);
      else Reflect.deleteProperty(document, "caretPositionFromPoint");
    }
  });

  it("toggles from the content center without scheduling a timer and hides only after page changes", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);

    click(fixture.area);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    expect(ui.closeButton.getAttribute("tabindex")).toBe("-1");
    expect(fixture.title.hidden).toBe(false);
    expect(fixture.page.hidden).toBe(false);
    expect(fixture.page.textContent).toBe("4");
    expect(fixture.percent.hidden).toBe(true);
    expect(fixture.root.querySelector(".obe-reader-ui-top")?.hasAttribute("aria-hidden")).toBe(false);
    expect(fixture.root.querySelector(".obe-reader-ui-bottom")?.hasAttribute("inert")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    click(fixture.area);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    ui.afterPageChange(3, 3);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    ui.afterPageChange(3, 4);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    expect(vi.getTimerCount()).toBe(0);
    ui.dispose();
  });

  it("reports initial and changed effective chrome visibility only after updating the UI", () => {
    const fixture = createFixture();
    const changes: boolean[] = [];
    fixture.options.onChromeVisibilityChange = (visible) => {
      expect(fixture.root.dataset.obeChrome === "visible").toBe(visible);
      expect(fixture.root.dataset.obeChrome === "hidden").toBe(!visible);
      changes.push(visible);
    };
    const ui = createReaderUi(fixture.options);
    expect(changes).toEqual([true]);
    ui.setVisible(false); ui.setVisible(false);
    expect(changes).toEqual([true, false]);
    ui.openMenu();
    expect(changes).toEqual([true, false, true]);
    ui.closeMenu(); ui.dispose(); ui.setVisible(false);
    expect(changes).toEqual([true, false, true]);
  });

  it.each(["search", "contents"])("G4 mobile repair keeps the first swipe hidden after %s restores control focus", panelName => {
    const f = createFixture(), changes: boolean[] = [];
    f.options.onChromeVisibilityChange = visible => { changes.push(visible); };
    const ui = createReaderUi(f.options), panel = document.createElement("div"), input = document.createElement("input");
    panel.dataset.panel = panelName; panel.append(input); f.root.append(panel);
    const owner = ui.claimOverlay(panel, () => true, ui.menuButton)!;
    input.focus(); ui.releaseOverlay(owner);
    expect(document.activeElement).toBe(ui.menuButton);
    f.navigate.mockImplementation(() => { const before = f.position.current; f.position.current++; ui.afterPageChange(before, f.position.current); });
    const text = f.area.lastElementChild as HTMLElement;
    touchEvent("touchstart", text, [{ clientX: 200, clientY: 80 }]);
    touchEvent("touchmove", text, [{ clientX: 130, clientY: 80 }]);
    expect(f.root.dataset.obeChrome).toBe("hidden");
    touchEvent("touchend", text, [{ clientX: 130, clientY: 80 }]);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith("next");
    expect(f.position.current).toBe(4); expect(changes).toEqual([true, false]);
    expect(f.root.dataset.obeChrome).toBe("hidden"); ui.dispose();
  });

  it("reports focus-protected visibility rather than the rejected hide request", () => {
    const fixture = createFixture(), changes = vi.fn();
    fixture.options.onChromeVisibilityChange = changes;
    const ui = createReaderUi(fixture.options);
    ui.closeButton.focus(); ui.afterPageChange(3, 4);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    expect(changes.mock.calls).toEqual([[true]]);
    ui.closeButton.blur(); ui.setVisible(false); fixture.root.focus();
    expect(changes.mock.calls).toEqual([[true], [false], [true]]);
    ui.dispose();
  });

  it("isolates a failed visibility observer without changing controls or retrying duplicate state", () => {
    const fixture = createFixture();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const changed = vi.fn(() => { throw new Error("observer failed"); });
    fixture.options.onChromeVisibilityChange = changed;
    const ui = createReaderUi(fixture.options);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    expect(() => ui.setVisible(false)).not.toThrow();
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.setVisible(false); ui.dispose();
    expect(changed.mock.calls).toEqual([[true], [false]]);
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("keeps focused controls available during auto-hide and lets root focus wake the chrome", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    ui.closeButton.focus();
    ui.afterPageChange(3, 4);
    expect(document.activeElement).toBe(ui.closeButton);
    expect(fixture.root.dataset.obeChrome).toBe("visible");

    ui.closeButton.blur();
    ui.setVisible(false);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    fixture.root.focus();
    expect(document.activeElement).toBe(fixture.root);
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    ui.dispose();
  });

  it("uses click-edge navigation only in click nav mode and waits for an actual page change to hide", () => {
    const fixture = createFixture();
    fixture.position.navMode = "click";
    vi.spyOn(fixture.area, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 0,
      left: 100,
      top: 0,
      right: 400,
      bottom: 200,
      width: 300,
      height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    const ui = createReaderUi(fixture.options);

    click(fixture.area, 120);
    expect(fixture.navigate).toHaveBeenLastCalledWith("prev");
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    ui.afterPageChange(3, 3); // failed/no-op navigation
    expect(fixture.root.dataset.obeChrome).toBe("visible");

    click(fixture.area, 380);
    expect(fixture.navigate).toHaveBeenLastCalledWith("next");
    ui.afterPageChange(3, 4);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
  });

  it("leaves non-page presses to the host when mobile navigation is hidden", () => {
    const f = createFixture(); f.position.navMode = "click";
    vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue({ left: 0, width: 400 } as DOMRect);
    f.options.navigateFromEdge = f.options.navigate;
    let holding = true; f.options.keepEdgePressLocal = () => holding;
    const ui = createReaderUi(f.options); ui.setVisible(false);
    const host = vi.fn(); window.addEventListener("mousedown", host);
    const down = (target: HTMLElement = f.area, init: MouseEventInit = {}) => {
      host.mockClear();
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1, clientX: 2, ...init });
      target.dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
      return host.mock.calls.length;
    };
    try {
      expect(down()).toBe(0); expect(down(f.area, { clientX: 200 })).toBe(1);
      expect(down(f.root, { clientX: 2, clientY: 1 })).toBe(1);
      expect(down(f.root, { clientX: 398, clientY: 650 })).toBe(1);
      expect(down(f.area, { shiftKey: true })).toBe(1); expect(down(f.area, { button: 2 })).toBe(1);
      for (const tag of ["img", "button", "input", "a", "mark"]) {
        const el = document.createElement(tag); f.area.append(el);
        if (tag === "a") el.dataset.obeRef = "target";
        if (tag === "mark") el.dataset.obeV3Highlight = "highlight";
        expect(down(el), tag).toBe(1);
      }
      const range = document.createRange(); range.selectNodeContents(f.area.querySelector(".other-text")!);
      const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      expect(selection.toString()).toBe("other passage"); expect(down()).toBe(1); selection.removeAllRanges();
      f.position.scrollMode = true; expect(down()).toBe(1); f.position.scrollMode = false;
      f.position.ready = false; expect(down()).toBe(1); f.position.ready = true;
      holding = false; expect(down()).toBe(1); holding = true;
      expect(f.navigate).not.toHaveBeenCalled(); expect(f.objectClick).not.toHaveBeenCalled();
      ui.dispose(); expect(down()).toBe(1);
    } finally { ui.dispose(); window.removeEventListener("mousedown", host); document.getSelection()?.removeAllRanges(); }
  });

  it("does not consume click edges for page navigation in scroll mode", () => {
    const fixture = createFixture();
    fixture.position.navMode = "click";
    fixture.position.scrollMode = true;
    vi.spyOn(fixture.area, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    const ui = createReaderUi(fixture.options);

    const edgeClick = click(fixture.area, 2);

    expect(edgeClick.defaultPrevented).toBe(false);
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
  });

  it.each([true, false])("keeps Android selection bars stable and accepts the first fresh edge tap (visible=%s)", visible => {
    vi.useFakeTimers();
    const f = createFixture();
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const [text, nextText] = Array.from(flow.children) as HTMLElement[];
    const selection = document.getSelection()!;
    const hostPress = vi.fn();
    window.addEventListener("mousedown", hostPress);
    const chrome = vi.fn();
    f.position.navMode = "click";
    f.clearSelection.mockImplementation(() => selection.removeAllRanges());
    vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 640));
    const ui = createReaderUi({ ...f.options, androidNativeSelection: true, onChromeVisibilityChange: chrome });
    const sendTouch = (target: HTMLElement, x: number, finish = "touchend" as const) => {
      const point = { clientX: x, clientY: 120 };
      touchEvent("touchstart", target, [point]); touchEvent(finish, target, [point]);
    };
    const compat = (type: string, target: HTMLElement, clientX: number) => target.dispatchEvent(Object.assign(
      new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX, clientY: 120 }),
      { pointerType: "touch" }));
    try {
      ui.bindClip(f.clip); ui.setVisible(visible); chrome.mockClear();
      const point = { clientX: 16, clientY: 120 };
      touchEvent("touchstart", text, [point]); vi.advanceTimersByTime(745);
      const range = document.createRange();
      range.selectNodeContents(text); selection.removeAllRanges(); selection.addRange(range);
      touchEvent("touchcancel", text, [point]);
      expect(compat("click", nextText, 380)).toBe(false); // Retargeted long-press echo.
      expect(selection.toString()).toBe("selected passage");
      expect(f.navigate).not.toHaveBeenCalled();
      sendTouch(nextText, 195); // Cancel from outside, without flipping or toggling.
      expect(compat("mousedown", f.root, 195)).toBe(true);
      expect(compat("click", f.root, 195)).toBe(false);
      expect(selection.isCollapsed).toBe(true);
      expect(hostPress).not.toHaveBeenCalled();
      for (const [x, direction] of [[383, "next"], [17, "prev"]] as const) {
        sendTouch(nextText, x);
        expect(compat("mousedown", f.root, x)).toBe(true);
        expect(compat("click", f.root, x)).toBe(false);
        expect(f.navigate).toHaveBeenLastCalledWith(direction);
      }
      expect(f.navigate).toHaveBeenCalledTimes(2);
      expect(hostPress).not.toHaveBeenCalled();
      f.clip.dispatchEvent(new Event("scroll")); // Native scroll reset during paged paint.
      expect(chrome).not.toHaveBeenCalled();
      expect(f.root.dataset.obeChrome === "visible").toBe(visible);
      sendTouch(f.root, 17);
      compat("click", f.root, 17);
      expect(f.navigate).toHaveBeenCalledTimes(2); // Blank strip has no text-edge receipt.
      expect(chrome.mock.calls).toEqual([[!visible]]);
    } finally {
      ui.dispose(); selection.removeAllRanges();
      window.removeEventListener("mousedown", hostPress); vi.useRealTimers();
    }
  });

  it.each([true, false])("HF-02 holds Android chrome during selection and releases it on a new tap (visible=%s)", visible => {
    vi.useFakeTimers();
    const f = createFixture(), bars = vi.fn();
    const ui = createReaderUi({ ...f.options, androidNativeSelection: true, onChromeVisibilityChange: bars });
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const text = f.area.querySelector(".other-text") as HTMLElement;
    const point = { clientX: 150, clientY: 80 }, selection = document.getSelection()!;
    try {
      ui.bindClip(f.clip); ui.setVisible(visible); bars.mockClear();
      touchEvent("touchstart", text, [point]); vi.advanceTimersByTime(740);
      const range = document.createRange(); range.selectNodeContents(text);
      selection.removeAllRanges(); selection.addRange(range);
      touchEvent("touchmove", text, [{ ...point, clientX: 220 }]);
      touchEvent("touchend", text, [{ ...point, clientX: 220 }]);
      f.clip.dispatchEvent(new Event("scroll"));
      f.root.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(bars).not.toHaveBeenCalled(); expect(selection.getRangeAt(0)).toBe(range);
      expect(f.root.dataset.obeChrome === "visible").toBe(visible);
      expect(f.navigate).not.toHaveBeenCalled();
      selection.removeAllRanges();
      touchEvent("touchstart", text, [point]); touchEvent("touchend", text, [point]); click(text);
      expect(bars.mock.calls).toEqual([[!visible]]);
    } finally { selection.removeAllRanges(); ui.dispose(); vi.useRealTimers(); }
  });

  it("HF-02 only recovers a fresh Android text edge tap redirected to the root", () => {
    vi.useFakeTimers();
    const f = createFixture(); f.position.navMode = "click";
    vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 360, 640));
    const ui = createReaderUi({ ...f.options, androidNativeSelection: true });
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const text = f.area.querySelector(".other-text") as HTMLElement;
    const tap = (target: HTMLElement, x = 20, delay = 0, clickX = x) => {
      const point = { clientX: x, clientY: 120 };
      touchEvent("touchstart", target, [point]); touchEvent("touchend", target, [point]);
      vi.advanceTimersByTime(delay);
      f.root.dispatchEvent(Object.assign(new MouseEvent("click", {
        bubbles: true, cancelable: true, detail: 1, ...point, clientX: clickX,
      }), { pointerType: "touch" }));
    };
    try {
      tap(f.root); tap(text, 20, 800); tap(text, 95, 0, 80); tap(text, 20, 0, 60);
      text.setAttribute("data-obe-ref", "note"); tap(text); text.removeAttribute("data-obe-ref");
      expect(f.navigate).not.toHaveBeenCalled();
      ui.setVisible(true); tap(text);
      expect(f.navigate.mock.calls).toEqual([["prev"]]);
      ui.bindClip(f.clip); f.clip.dispatchEvent(new Event("scroll"));
      expect(f.root.dataset.obeChrome).toBe("visible");
      f.position.scrollMode = true; f.clip.dispatchEvent(new Event("scroll"));
      expect(f.root.dataset.obeChrome).toBe("hidden");
    } finally { ui.dispose(); vi.useRealTimers(); }
  });

  it.each([
    { chrome: true, release: "touchcancel", hasRange: false },
    { chrome: true, release: "touchend", hasRange: false },
    { chrome: false, release: "touchend", hasRange: false },
    { chrome: true, release: "touchcancel", hasRange: true },
  ] as const)("does not edge-turn on a retargeted Android long-press click ($chrome, $release, Range $hasRange)", ({ chrome, release, hasRange }) => {
    vi.useFakeTimers();
    const f = createFixture();
    f.position.navMode = "click";
    const box = new DOMRect(0, 0, 300, 200);
    vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue(box);
    const ui = createReaderUi({ ...f.options, androidNativeSelection: true });
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const startAt = flow.firstElementChild as HTMLElement, clickAt = flow.lastElementChild as HTMLElement;
    const point = { clientX: 288, clientY: 40 };
    const selection = document.getSelection()!;
    const touchClick = (target: HTMLElement) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...point });
      if (chrome) Object.defineProperty(event, "sourceCapabilities", { value: { firesTouchEvents: true } });
      else Object.defineProperty(event, "pointerType", { value: "touch" });
      target.dispatchEvent(event);
      return event;
    };
    try {
      selection.removeAllRanges();
      ui.setVisible(chrome);
      expect(touchEvent("touchstart", startAt, [point]).defaultPrevented).toBe(false);
      // Model a busy WebView delivering release before its long-press timer.
      if (chrome && release === "touchend") vi.setSystemTime(Date.now() + 500);
      else vi.advanceTimersByTime(500);
      if (hasRange) {
        const range = document.createRange(); range.selectNodeContents(startAt);
        selection.addRange(range);
      }
      expect(touchEvent(release, startAt, [point]).defaultPrevented).toBe(false);
      if (hasRange) {
        // Model a handle extending the native range before the old compatibility click arrives.
        const range = selection.getRangeAt(0);
        range.setEnd(clickAt.firstChild!, 4);
        Object.defineProperty(range, "getClientRects", { value: () => [new DOMRect(260, 20, 40, 40)] });
      }
      const selectedText = selection.toString();
      expect(touchClick(clickAt).defaultPrevented).toBe(true);
      expect(f.navigate).not.toHaveBeenCalled();
      expect(f.clearSelection).not.toHaveBeenCalled();
      expect(selection.toString()).toBe(selectedText);
      // A distinct, ordinary edge tap at the same point must still turn one page.
      selection.removeAllRanges();
      touchEvent("touchstart", clickAt, [point]); touchEvent("touchend", clickAt, [point]);
      expect(touchClick(clickAt).defaultPrevented).toBe(true);
      expect(f.navigate.mock.calls).toEqual([["next"]]);
    } finally { ui.dispose(); vi.useRealTimers(); }
  });

  it.each(["late", "shifted", "before-release", "selection", "context-menu", "delayed-drag"] as const)(
    "MN1 N06 keeps page 13 during Android text selection (%s), then accepts a new edge tap", kind => {
      vi.useFakeTimers();
      const f = createFixture(); f.position.navMode = "click"; f.position.current = 12; f.position.total = 20;
      vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 360, 640));
      const flow = document.createElement("div"); flow.className = "obe-flow";
      flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
      const ui = createReaderUi({ ...f.options, androidNativeSelection: true });
      const text = flow.firstElementChild as HTMLElement;
      const point = { clientX: 18, clientY: 130 };
      const edge = () => {
        // A WebView may not attach pointerType or sourceCapabilities to its click.
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...point,
          clientY: kind === "shifted" ? 190 : point.clientY });
        text.dispatchEvent(event); return event;
      };
      const selection = document.getSelection()!;
      try {
        ui.setVisible(true); selection.removeAllRanges();
        expect(touchEvent("touchstart", text, [point]).defaultPrevented).toBe(false);
        if (kind === "context-menu") text.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        if (kind === "delayed-drag") vi.setSystemTime(Date.now() + 500);
        else if (kind !== "selection" && kind !== "context-menu") vi.advanceTimersByTime(500);
        if (kind === "selection") {
          const range = document.createRange(); range.selectNodeContents(text);
          Object.defineProperty(range, "getClientRects", { value: () => [new DOMRect(5, 120, 60, 20)] });
          selection.addRange(range);
        }
        if (kind === "before-release") edge();
        const end = kind === "delayed-drag" ? { ...point, clientX: 110 } : point;
        if (kind === "delayed-drag") touchEvent("touchmove", text, [end]);
        touchEvent(kind === "late" ? "touchcancel" : "touchend", text, [end]);
        if (kind === "late") vi.advanceTimersByTime(1200);
        if (kind !== "before-release" && kind !== "delayed-drag") edge();
        expect(f.navigate).not.toHaveBeenCalled(); expect(f.clearSelection).not.toHaveBeenCalled();
        if (kind === "selection") expect(selection.toString()).toBe(text.textContent);
        selection.removeAllRanges();
        touchEvent("touchstart", text, [point]); touchEvent("touchend", text, [point]); edge();
        expect(f.navigate.mock.calls).toEqual([["prev"]]);
        touchEvent("touchstart", text, [{ ...point, clientX: 195 }]);
        touchEvent("touchmove", text, [{ ...point, clientX: 120 }]);
        touchEvent("touchend", text, [{ ...point, clientX: 115 }]);
        expect(f.navigate.mock.calls).toEqual([["prev"], ["next"]]);
      } finally { selection.removeAllRanges(); ui.dispose(); vi.useRealTimers(); }
    },
  );

  it("does not apply the Android retarget fence to an ordinary mouse edge click", () => {
    vi.useFakeTimers();
    const f = createFixture();
    f.position.navMode = "click";
    vi.spyOn(f.area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
    const ui = createReaderUi({ ...f.options, androidNativeSelection: true });
    const start = f.area.firstElementChild as HTMLElement, end = f.area.lastElementChild as HTMLElement;
    const point = { clientX: 288, clientY: 40 };
    try {
      touchEvent("touchstart", start, [point]);
      vi.advanceTimersByTime(500);
      touchEvent("touchend", start, [point]);
      click(end, point.clientX, point.clientY);
      expect(f.navigate.mock.calls).toEqual([["next"]]);
    } finally { ui.dispose(); vi.useRealTimers(); }
  });

  it.each(["android", "other", "multi", "moved", "short"])("only hands a stationary Android long-press touchcancel back as a selection release (%s)", (kind) => {
    vi.useFakeTimers();
    const f = createFixture();
    const options = { ...f.options, androidNativeSelection: kind !== "other" };
    const ui = createReaderUi(options);
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
    const text = flow.firstElementChild as HTMLElement, point = { clientX: 160, clientY: 80 };
    try {
      touchEvent("touchstart", text, [point]);
      if (kind === "moved") touchEvent("touchmove", text, [{ ...point, clientX: 220 }]);
      vi.advanceTimersByTime(kind === "short" ? 100 : 500);
      const selection = document.getSelection()!, range = document.createRange();
      range.selectNodeContents(text); selection.removeAllRanges(); selection.addRange(range);
      if (kind === "multi") touchEvent("touchstart", text, [point, { ...point, clientX: 180 }]);
      else touchEvent("touchcancel", text, [point]);
      expect(f.selectionGesture).toHaveBeenLastCalledWith(false, (kind === "android" || kind === "other"));
      expect(selection.getRangeAt(0)).toBe(range);
      expect(f.clearSelection).not.toHaveBeenCalled(); expect(f.navigate).not.toHaveBeenCalled();
    } finally { document.getSelection()?.removeAllRanges(); ui.dispose(); vi.useRealTimers(); }
  });

  it("excludes programmatic clip scroll, hides on real scroll, and unbinds old clips", () => {
    const fixture = createFixture();
    let programmatic = true;
    fixture.options.isProgrammaticScroll = () => programmatic;
    const ui = createReaderUi(fixture.options);
    ui.bindClip(fixture.clip);

    fixture.clip.dispatchEvent(new Event("scroll"));
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    programmatic = false;
    fixture.clip.dispatchEvent(new Event("scroll"));
    expect(fixture.root.dataset.obeChrome).toBe("hidden");

    const replacement = document.createElement("div");
    fixture.root.append(replacement);
    ui.bindClip(replacement);
    ui.setVisible(true);
    fixture.clip.dispatchEvent(new Event("scroll"));
    expect(fixture.root.dataset.obeChrome).toBe("visible");
    replacement.dispatchEvent(new Event("scroll"));
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
    replacement.dispatchEvent(new Event("scroll"));
  });

  it("refreshes page-versus-percent visibility and localized accessible labels", () => {
    const fixture = createFixture();
    let locale = "en";
    fixture.options.uiText = (key) => `${locale}:${key}`;
    const ui = createReaderUi(fixture.options);
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    expect(fixture.percent.textContent).toBe("4 / 10");
    expect(ui.closeButton.getAttribute("aria-label")).toBe("en:Close the book");
    fixture.position.total = 0;
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    fixture.position.total = Number.NaN;
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    fixture.position.total = 10;
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    ui.openMenu();

    fixture.position.scrollMode = true;
    locale = "zh";
    ui.refresh();
    expect(fixture.page.hidden).toBe(true);
    expect(fixture.percent.hidden).toBe(false);
    expect(ui.closeButton.getAttribute("aria-label")).toBe("zh:Close the book");
    expect(ui.menuButton.getAttribute("aria-label")).toBe("zh:Reading menu");
    expect(fixture.root.querySelector(".obe-reader-menu")?.getAttribute("aria-label")).toBe("zh:Reading menu");
    expect(fixture.root.querySelector(".obe-reader-menu-label")?.textContent).toBe("zh:Contents");
    ui.closeMenu();
    ui.dispose();
  });

  it("opens one menu layer, traps its focus, and dismisses only that layer", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    ui.menuButton.focus();
    ui.openMenu();
    const veil = fixture.root.querySelector<HTMLElement>(".obe-reader-menu-veil");
    const menu = fixture.root.querySelector<HTMLElement>(".obe-reader-menu");
    const toc = fixture.root.querySelector<HTMLButtonElement>(".obe-reader-toc");
    const notes = fixture.root.querySelector<HTMLButtonElement>(".obe-reader-notes");
    expect(veil).not.toBeNull();
    expect(menu?.getAttribute("role")).toBe("menu");
    expect(menu?.getAttribute("aria-label")).toBe("en:Reading menu");
    expect(toc?.getAttribute("role")).toBe("menuitem");
    expect(toc?.querySelector(".obe-reader-menu-label")?.textContent).toBe("en:Contents");
    expect(document.activeElement).toBe(toc);
    expect(ui.canNavigate()).toBe(false);

    notes?.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    notes?.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(toc);

    click(veil as HTMLElement);
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    expect(document.activeElement).toBe(ui.menuButton);
    expect(ui.canNavigate()).toBe(true);
    ui.dispose();
  });

  it("groups the root menu, switches to More in the same overlay, and returns one layer", () => {
    const fixture = createFixture();
    const run = {
      toc: vi.fn(),
      highlights: vi.fn(),
      search: vi.fn(),
      settings: vi.fn(),
      previous: vi.fn(),
      next: vi.fn(),
      reflow: vi.fn(),
      close: vi.fn(),
    };
    fixture.options.actions = [
      { id: "toc", label: "Contents", group: "primary", run: run.toc },
      { id: "highlights", label: "Highlights", group: "primary", run: run.highlights },
      { id: "find", label: "Search this book", group: "primary", run: run.search },
      { id: "settings", label: "Theme and settings", group: "primary", run: run.settings },
      { id: "previous", label: "Previous page", group: "navigation", run: run.previous },
      { id: "next", label: "Next page", group: "navigation", run: run.next },
      { id: "reflow", label: "Reflow book", group: "more", run: run.reflow },
      { id: "close-book", label: "Close the book", group: "more", run: run.close },
    ];
    const ui = createReaderUi(fixture.options);
    ui.openMenu();

    const veil = fixture.root.querySelector<HTMLElement>(".obe-reader-menu-veil");
    const menu = fixture.root.querySelector<HTMLElement>(".obe-reader-menu");
    const rootView = menu?.querySelector<HTMLElement>('[data-reader-menu-view="root"]');
    const moreView = menu?.querySelector<HTMLElement>('[data-reader-menu-view="more"]');
    const moreButton = menu?.querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]');
    const staleReflow = moreView?.querySelector<HTMLButtonElement>(".obe-reader-reflow");
    expect(rootView?.querySelectorAll('[data-reader-action][data-reader-group="primary"]')).toHaveLength(4);
    expect(rootView?.querySelector(".obe-reader-menu-navigation")).not.toBeNull();
    expect(rootView?.querySelector(".obe-reader-reflow")).toBeNull();
    expect(moreView?.hidden).toBe(true);
    expect(moreButton?.textContent).toContain("More reading actions");
    expect((moreButton?.firstElementChild as HTMLElement)?.dataset.icon).toBe("more");
    expect(moreButton?.querySelector(".obe-reader-menu-label")?.textContent).toContain("More reading actions");
    ui.refresh();
    expect(moreButton?.querySelectorAll('[data-icon="more"]')).toHaveLength(1);
    expect(ui.canNavigate()).toBe(false);

    click(moreButton as HTMLButtonElement);
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBe(veil);
    expect(rootView?.hidden).toBe(true);
    expect(moreView?.hidden).toBe(false);
    expect(document.activeElement).toBe(moreView?.querySelector("[data-reader-menu-back]"));
    expect(ui.canNavigate()).toBe(false);

    const back = moreView?.querySelector<HTMLButtonElement>("[data-reader-menu-back]");
    const moreEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    back?.dispatchEvent(moreEscape);
    expect(moreEscape.defaultPrevented).toBe(true);
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBe(veil);
    expect(rootView?.hidden).toBe(false);
    expect(moreView?.hidden).toBe(true);
    expect(document.activeElement).toBe(moreButton);
    expect(ui.canNavigate()).toBe(false);
    staleReflow?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(run.reflow).not.toHaveBeenCalled();
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBe(veil);

    const rootEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    moreButton?.dispatchEvent(rootEscape);
    expect(rootEscape.defaultPrevented).toBe(true);
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    expect(document.activeElement).toBe(ui.menuButton);
    expect(ui.canNavigate()).toBe(true);

    ui.openMenu();
    const reopenedMore = fixture.root.querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]');
    click(reopenedMore as HTMLButtonElement);
    staleReflow?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(run.reflow).not.toHaveBeenCalled();
    expect(ui.canNavigate()).toBe(false);
    ui.closeMenu();
    ui.dispose();
  });

  it("enforces grouped action enabled state and revalidates clicks after refresh", () => {
    const fixture = createFixture();
    let locale = "en";
    fixture.options.uiText = (key) => `${locale}:${key}`;
    let navigationEnabled = false;
    let reflowEnabled = false;
    const previous = vi.fn();
    const reflow = vi.fn(() => {
      expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    });
    fixture.options.actions = [
      {
        id: "previous",
        label: "Previous page",
        group: "navigation",
        isEnabled: () => navigationEnabled,
        run: previous,
      },
      {
        id: "next",
        label: "Next page",
        group: "navigation",
        run: vi.fn(),
      },
      {
        id: "reflow",
        label: "Reflow book",
        group: "more",
        isEnabled: () => reflowEnabled,
        run: reflow,
      },
    ];
    const ui = createReaderUi(fixture.options);
    ui.openMenu();
    const previousButton = fixture.root.querySelector<HTMLButtonElement>(".obe-reader-previous");
    const moreButton = fixture.root.querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]');
    expect(previousButton?.disabled).toBe(true);
    previousButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(previous).not.toHaveBeenCalled();

    navigationEnabled = true;
    ui.refresh();
    expect(previousButton?.disabled).toBe(false);
    navigationEnabled = false;
    previousButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(previous).not.toHaveBeenCalled();

    click(moreButton as HTMLButtonElement);
    const reflowButton = fixture.root.querySelector<HTMLButtonElement>(".obe-reader-reflow");
    const backButton = fixture.root.querySelector<HTMLButtonElement>("[data-reader-menu-back]");
    locale = "zh";
    ui.refresh();
    expect(fixture.root.querySelector<HTMLElement>('[data-reader-menu-view="more"]')?.hidden).toBe(false);
    expect(document.activeElement).toBe(backButton);
    expect(fixture.root.querySelector(".obe-reader-menu")?.getAttribute("aria-label")).toBe("zh:More reading actions");
    expect(reflowButton?.querySelector(".obe-reader-menu-label")?.textContent).toBe("zh:Reflow book");
    expect(reflowButton?.disabled).toBe(true);
    reflowButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(reflow).not.toHaveBeenCalled();

    reflowEnabled = true;
    ui.refresh();
    expect(reflowButton?.disabled).toBe(false);
    reflowEnabled = false;
    reflowButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(reflow).not.toHaveBeenCalled();

    reflowEnabled = true;
    ui.refresh();
    click(reflowButton as HTMLButtonElement);
    expect(reflow).toHaveBeenCalledOnce();
    expect(ui.canNavigate()).toBe(true);
    ui.dispose();
  });

  it("moves focus with menu keys without paging and keeps Enter/Space activation native", () => {
    const fixture = createFixture();
    const runPrimary = vi.fn(() => {
      expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    });
    fixture.options.actions = [
      { id: "toc", label: "Contents", group: "primary", run: runPrimary },
      { id: "highlights", label: "Highlights", group: "primary", run: vi.fn() },
      { id: "previous", label: "Previous page", group: "navigation", run: vi.fn() },
      { id: "next", label: "Next page", group: "navigation", run: vi.fn() },
      { id: "reflow", label: "Reflow book", group: "more", run: vi.fn() },
      { id: "close-book", label: "Close the book", group: "more", run: vi.fn() },
    ];
    const ui = createReaderUi(fixture.options);
    ui.openMenu();
    const menu = fixture.root.querySelector<HTMLElement>(".obe-reader-menu");
    const toc = menu?.querySelector<HTMLButtonElement>(".obe-reader-toc");
    const highlights = menu?.querySelector<HTMLButtonElement>(".obe-reader-highlights");
    const more = menu?.querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]');
    const moreView = menu?.querySelector<HTMLElement>('[data-reader-menu-view="more"]');
    const back = moreView?.querySelector<HTMLButtonElement>("[data-reader-menu-back]");
    const reflow = moreView?.querySelector<HTMLButtonElement>(".obe-reader-reflow");
    const closeAction = moreView?.querySelector<HTMLButtonElement>(".obe-reader-close-book");
    const bubbledKey = vi.fn();
    document.addEventListener("keydown", bubbledKey);

    try {
      const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      toc?.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(highlights);
      expect(bubbledKey).not.toHaveBeenCalled();
      expect(fixture.navigate).not.toHaveBeenCalled();

      const home = new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
      highlights?.dispatchEvent(home);
      expect(document.activeElement).toBe(toc);
      const end = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
      toc?.dispatchEvent(end);
      expect(document.activeElement).toBe(more);

      click(more as HTMLButtonElement);
      expect(document.activeElement).toBe(back);
      const moreDown = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      back?.dispatchEvent(moreDown);
      expect(document.activeElement).toBe(reflow);
      const moreEnd = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
      reflow?.dispatchEvent(moreEnd);
      expect(document.activeElement).toBe(closeAction);

      const moreEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      closeAction?.dispatchEvent(moreEscape);
      expect(document.activeElement).toBe(more);
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      toc?.dispatchEvent(enter);
      const space = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
      toc?.dispatchEvent(space);
      expect(enter.defaultPrevented).toBe(false);
      expect(space.defaultPrevented).toBe(false);
      expect(runPrimary).not.toHaveBeenCalled();
      expect(bubbledKey).not.toHaveBeenCalled();

      click(toc as HTMLButtonElement);
      expect(runPrimary).toHaveBeenCalledOnce();
      expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
      expect(fixture.navigate).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", bubbledKey);
      ui.dispose();
    }
  });

  it("keeps each document's note and popup anchors until its last editor leaves", () => {
    const a = createFixture(), b = createFixture();
    const first = createReaderUi(a.options), second = createReaderUi(b.options);
    const other = document.implementation.createHTMLDocument();
    const note = document.createElement("div");
    note.className = "obe-reader-note-sheet";
    a.root.append(note);
    const active = (doc: Document) => doc.body.classList.contains("obe-reader-notice-active");
    const styles = (doc: Document) => doc.head.querySelectorAll("style[data-obe-reader-indent]").length;
    try {
      expect(styles(document)).toBe(1);
      const id = first.claimOverlay(note, () => false)!;
      second.setHighlightPopupVisible(true);
      expect(a.root.dataset.obeNoticeAction).toBe("note");
      expect(b.root.classList.contains("obe-reader-second-action")).toBe(true);
      first.releaseOverlay(id + 1);
      expect(a.root.dataset.obeNoticeAction).toBe("note");
      first.releaseOverlay(id);
      expect(a.root.dataset.obeNoticeAction).toBeUndefined();
      expect(active(document)).toBe(true);
      expect(b.root.classList.contains("obe-reader-second-action")).toBe(false);
      other.body.append(b.root);
      b.root.dispatchEvent(new Event("focusin"));
      expect(active(document)).toBe(false);
      expect(active(other)).toBe(true);
      expect(styles(other)).toBe(1);
      second.setHighlightPopupVisible(false);
      expect(active(other)).toBe(false);
      second.setHighlightPopupVisible(true);
    } finally {
      first.dispose();
      second.dispose();
      a.root.remove(); b.root.remove();
    }
    for (const doc of [document, other]) {
      expect(active(doc)).toBe(false);
      expect(styles(doc)).toBe(0);
    }
  });

  it("protects the outside panes when the middle popup opens first and skips mobile notices", () => {
    const panes = [createFixture(), createFixture(), createFixture()];
    const controllers = panes.map(f => createReaderUi(f.options));
    const secondary = () => panes.map(f => f.root.classList.contains("obe-reader-second-action"));
    try {
      for (const i of [1, 0, 2]) controllers[i].setHighlightPopupVisible(true);
      expect(secondary()).toEqual([false, true, true]);
      controllers[0].setHighlightPopupVisible(false);
      expect(secondary()).toEqual([false, false, true]);
      for (const controller of controllers) controller.setHighlightPopupVisible(false);
      document.body.classList.add("is-mobile");
      controllers[0].setHighlightPopupVisible(true);
      expect(document.body.classList.contains("obe-reader-notice-active")).toBe(false);
    } finally {
      for (const controller of controllers) controller.dispose();
      document.body.classList.remove("is-mobile");
    }
  });

  it("requires successful release before overlay takeover and ignores stale release ids", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const firstRoot = document.createElement("div");
    const secondRoot = document.createElement("div");
    fixture.root.append(firstRoot, secondRoot);
    let firstId = 0;
    firstId = ui.claimOverlay(firstRoot, () => {
      ui.releaseOverlay(firstId, false);
      return true;
    }) as number;
    expect(firstId).toBeGreaterThan(0);
    expect(ui.canNavigate()).toBe(false);

    const secondId = ui.claimOverlay(secondRoot, () => undefined);
    expect(secondId).not.toBeNull();
    expect(secondId).toBeGreaterThan(firstId);
    ui.releaseOverlay(firstId);
    expect(ui.canNavigate()).toBe(false);

    ui.releaseOverlay(secondId as number, false);
    expect(ui.canNavigate()).toBe(true);
    ui.dispose();
  });

  it.each(["foreign-editor", "settings", "new-reader", "stale-owner", "disposed", "no-restore"] as const)("Task125 late note release does not reveal or reclaim %s", change => {
    const fixture = createFixture(), ui = createReaderUi(fixture.options);
    const panel = document.createElement("div"), field = document.createElement("textarea");
    panel.append(field); fixture.root.append(panel);
    let id = 0;
    id = ui.claimOverlay(panel, () => { ui.releaseOverlay(id, false); return true; }, ui.menuButton)!;
    field.focus(); ui.setVisible(false);
    const foreign = document.createElement("textarea"); document.body.append(foreign);
    if (change === "foreign-editor") foreign.focus();
    if (change === "settings") {
      const settings = document.createElement("div"), input = document.createElement("input");
      settings.append(input); fixture.root.append(settings); ui.claimOverlay(settings, () => false); input.focus();
    }
    let other: ReturnType<typeof createReaderUi> | undefined;
    if (change === "new-reader") { const next = createFixture(); other = createReaderUi(next.options); other.menuButton.focus(); }
    if (change === "stale-owner") fixture.options.isCurrent = () => false;
    if (change === "disposed") ui.dispose();
    const active = document.activeElement;
    const focus = vi.spyOn(ui.menuButton, "focus");
    ui.releaseOverlay(id, change !== "no-restore", true);
    expect(focus).not.toHaveBeenCalled(); expect(document.activeElement).toBe(active);
    if (change !== "disposed") expect(fixture.root.dataset.obeChrome).toBe("hidden");
    other?.dispose(); ui.dispose(); foreign.remove();
  });

  it("re-enables the position button before restoring overlay return focus", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const modal = document.createElement("div");
    document.body.append(modal);

    const id = ui.claimOverlay(modal, () => false, ui.positionButton);
    expect(id).not.toBeNull();
    expect(ui.positionButton.disabled).toBe(true);

    ui.releaseOverlay(id as number);

    expect(ui.positionButton.disabled).toBe(false);
    expect(document.activeElement).toBe(ui.positionButton);
    ui.dispose();
  });

  it("refuses takeover when a dirty modal rejects dismissal and leaves its owner intact", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const modal = document.createElement("div");
    document.body.append(modal);
    const firstId = ui.claimOverlay(modal, () => false);
    const nextId = ui.claimOverlay(document.createElement("div"), () => undefined);

    expect(firstId).not.toBeNull();
    expect(nextId).toBeNull();
    expect(ui.canNavigate()).toBe(false);
    ui.openMenu();
    expect(fixture.root.querySelector(".obe-reader-menu-veil")).toBeNull();
    expect(modal.isConnected).toBe(true);
    ui.releaseOverlay(firstId as number, false);
    expect(ui.canNavigate()).toBe(true);
    ui.dispose();
  });

  it("M10 consumes a vetoed or pending Back but leaves SDK modals and bare reading alone", () => {
    const f = createFixture(), ui = createReaderUi(f.options);
    const panel = document.createElement("div"), modal = document.createElement("div");
    f.root.append(panel);
    document.body.append(modal);
    const dismiss = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValue(true);
    expect(ui.backFromOverlay()).toBe(false);
    const id = ui.claimOverlay(panel, dismiss)!;
    expect(ui.backFromOverlay()).toBe(true);
    expect(ui.backFromOverlay()).toBe(true);
    expect(ui.backFromOverlay()).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(2);
    ui.releaseOverlay(id);
    const external = ui.claimOverlay(modal, dismiss)!;
    expect(ui.backFromOverlay()).toBe(false);
    expect(dismiss).toHaveBeenCalledTimes(2);
    ui.releaseOverlay(external);
    modal.remove();
    ui.dispose();
    expect(ui.backFromOverlay()).toBe(false);
  });

  it("allows successive Escape to go Back one in-panel level before closing the live owner", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const panel = document.createElement("div"), button = document.createElement("button");
    panel.append(button); fixture.root.append(panel);
    let depth = 2, id = 0;
    const dismiss = vi.fn(() => {
      if (depth > 0) { depth--; return false; }
      ui.releaseOverlay(id, false); return true;
    });
    id = ui.claimOverlay(panel, dismiss) as number;
    for (let i = 0; i < 2; i++) {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(ui.canNavigate()).toBe(false);
    }
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(dismiss).toHaveBeenCalledTimes(3);
    expect(ui.canNavigate()).toBe(true);
    expect(fixture.navigate).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("leaves external SDK modal keys alone and preserves desktop navigation key directions", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const externalModal = document.createElement("div");
    const modalButton = document.createElement("button");
    externalModal.append(modalButton);
    document.body.append(externalModal);
    const modalEsc = vi.fn();
    modalButton.addEventListener("keydown", (event) => {
      if (event.key === "Escape") modalEsc();
    });
    let modalId = 0;
    const dismissModal = vi.fn(() => {
      ui.releaseOverlay(modalId, false);
      return true;
    });
    modalId = ui.claimOverlay(externalModal, dismissModal) as number;

    externalModal.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(dismissModal).not.toHaveBeenCalled();
    modalButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(modalEsc).toHaveBeenCalledOnce();
    expect(fixture.navigate).not.toHaveBeenCalled();

    ui.releaseOverlay(modalId, false);
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    expect(fixture.navigate.mock.calls).toEqual([
      ["next"],
      ["next"],
      ["next"],
      ["prev"],
      ["prev"],
    ]);
    ui.dispose();
  });

  it("skips keyboard navigation for widgets, modifiers, IME, prevented keys, and stale readers", () => {
    const fixture = createFixture();
    let current = true;
    fixture.options.isCurrent = () => current;
    const ui = createReaderUi(fixture.options);
    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const link = document.createElement("a");
    link.href = "#section";
    const button = document.createElement("button");
    fixture.area.append(input, editable, link, button);

    for (const widget of [input, editable, link, button]) {
      widget.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    }
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, shiftKey: true }));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, isComposing: true }));
    const legacyIme = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    Object.defineProperty(legacyIme, "keyCode", { value: 229 });
    fixture.area.dispatchEvent(legacyIme);
    const prevented = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    prevented.preventDefault();
    fixture.area.dispatchEvent(prevented);
    current = false;
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(fixture.navigate).not.toHaveBeenCalled();

    current = true;
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(fixture.navigate).toHaveBeenCalledWith("next");
    ui.dispose();
  });

  it("clears pointercancel gestures and suppresses their ghost click", () => {
    const fixture = createFixture();
    const object = fixture.area.querySelector(".other-text") as HTMLElement;
    const ui = createReaderUi(fixture.options);
    const pointer = (type: string, x: number, y: number): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 7 },
        button: { value: 0 },
        clientX: { value: x },
        clientY: { value: y },
      });
      object.dispatchEvent(event);
    };

    pointer("pointerdown", 120, 60);
    pointer("pointercancel", 120, 60);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(1, true, false);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(2, false, false);
    const ghost = click(object, 120, 60);
    expect(ghost.defaultPrevented).toBe(true);
    expect(fixture.objectClick).not.toHaveBeenCalled();
    ui.dispose();
  });

  it.each(["touch", "pointer"])("G4 mobile repair settles an in-progress %s gesture as cancellation on disposal", input => {
    const f = createFixture(), ui = createReaderUi(f.options), text = f.area.lastElementChild as HTMLElement;
    if (input === "touch") touchEvent("touchstart", text, [{ clientX: 180, clientY: 80 }]);
    else {
      const event = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.assign(event, { pointerType: "mouse", pointerId: 9, button: 0, clientX: 180, clientY: 80 }); text.dispatchEvent(event);
    }
    ui.dispose();
    expect(f.selectionGesture.mock.calls).toEqual([[true, false], [false, false]]);
    expect(f.navigate).not.toHaveBeenCalled();
  });

  it("hides ordinary chrome on long press without cancelling native touch behavior", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const object = fixture.area.querySelector(".other-text") as HTMLElement;
    const ui = createReaderUi(fixture.options);
    const start = touchEvent("touchstart", object, [{ clientX: 150, clientY: 80 }]);
    expect(start.defaultPrevented).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(350);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    const end = touchEvent("touchend", object, [{ clientX: 150, clientY: 80 }]);
    expect(end.defaultPrevented).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    ui.dispose();
  });

  it("preserves a replacement selection created by a drag or long press", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    const focusMenu = vi.spyOn(ui.menuButton, "focus");
    ui.menuButton.focus();
    focusMenu.mockClear();
    const selected = fixture.area.firstElementChild as HTMLElement;
    const target = fixture.area.lastElementChild as HTMLElement;
    const selection = window.getSelection();
    const selectText = (element: HTMLElement): void => {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    const pointer = (type: string, x: number, y: number): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        pointerId: { value: 5 },
        button: { value: 0 },
        clientX: { value: x },
        clientY: { value: y },
      });
      target.dispatchEvent(event);
    };

    selectText(selected);
    pointer("pointerdown", 120, 60);
    pointer("pointermove", 140, 60);
    selectText(target);
    pointer("pointerup", 140, 60);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    expect(focusMenu).not.toHaveBeenCalled();
    expect(fixture.clearSelection).not.toHaveBeenCalled();
    expect(selection?.toString()).toBe("other passage");

    selectText(selected);
    touchEvent("touchstart", target, [{ clientX: 150, clientY: 80 }]);
    vi.advanceTimersByTime(350);
    selectText(target);
    touchEvent("touchend", target, [{ clientX: 150, clientY: 80 }]);
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    expect(focusMenu).not.toHaveBeenCalled();
    expect(fixture.clearSelection).not.toHaveBeenCalled();
    expect(selection?.toString()).toBe("other passage");
    selection?.removeAllRanges();
    ui.dispose();
  });

  describe("G4 stored highlight touch", () => {
    let currentUi: ReturnType<typeof createReaderUi> | null = null;
    afterEach(() => { currentUi?.dispose(); currentUi = null; });
    function highlightFixture() {
      const f = createFixture();
      const flow = document.createElement("div"); flow.className = "obe-flow";
      flow.append(...Array.from(f.area.childNodes)); f.area.append(flow);
      const mark = document.createElement("span"); mark.className = "obe-hl";
      mark.setAttribute("data-hl-id", "saved-highlight");
      mark.setAttribute("data-obe-v3-highlight", "saved-highlight");
      mark.setAttribute("role", "button"); mark.tabIndex = 0;
      const child = document.createElement("em"); child.textContent = "saved passage"; mark.append(child); flow.append(mark);
      f.objectClick.mockReturnValue(true);
      const ui = createReaderUi(f.options); currentUi = ui;
      return { ...f, flow, mark, child, ui };
    }
    function swipe(target: HTMLElement | Text, direction = "next") {
      const x = direction === "next" ? 200 : 110, end = direction === "next" ? 110 : 200;
      const start = touchEvent("touchstart", target, [{ clientX: x, clientY: 80 }]);
      const move = touchEvent("touchmove", target, [{ clientX: end, clientY: 82 }]);
      const finish = touchEvent("touchend", target, [{ clientX: end, clientY: 82 }]);
      expect([start.defaultPrevented, move.defaultPrevented, finish.defaultPrevented]).toEqual([false, false, false]);
    }
    it.each(["mark", "child", "text"])("pages next exactly once from the saved %s and suppresses its compatibility click", (origin) => {
      const f = highlightFixture();
      const target = origin === "mark" ? f.mark : origin === "child" ? f.child : f.child.firstChild as Text;
      swipe(target);
      expect(f.navigate.mock.calls).toEqual([["next"]]);
      const ghost = click(f.child, 110, 82);
      expect(ghost.defaultPrevented).toBe(true); expect(f.objectClick).not.toHaveBeenCalled();
      expect(f.mark.getAttribute("role")).toBe("button"); expect(f.mark.tabIndex).toBe(0);
      f.ui.dispose();
    });
    it.each(["mark", "child", "text"])("pages previous exactly once from the saved %s", (origin) => {
      const f = highlightFixture();
      swipe(origin === "mark" ? f.mark : origin === "child" ? f.child : f.child.firstChild as Text, "prev");
      expect(f.navigate.mock.calls).toEqual([["prev"]]); f.ui.dispose();
    });
    it("keeps a short tap object-first and does not activate the mark twice", () => {
      const f = highlightFixture(), markClick = vi.fn(); f.mark.addEventListener("click", markClick);
      touchEvent("touchstart", f.child, [{ clientX: 150, clientY: 80 }]);
      touchEvent("touchend", f.child, [{ clientX: 150, clientY: 80 }]);
      click(f.child, 150, 80);
      expect(f.objectClick).toHaveBeenCalledOnce(); expect(markClick).not.toHaveBeenCalled();
      expect(f.navigate).not.toHaveBeenCalled(); f.ui.dispose();
    });
    it.each(["outside", "unknown"])("keeps an existing %s selection object-first on a short highlight tap", (intent) => {
      const f = highlightFixture(), selection = window.getSelection()!;
      const range = document.createRange();
      const selected = intent === "outside" ? f.flow.querySelector(".other-text")! : f.child;
      range.selectNodeContents(selected); selection.removeAllRanges(); selection.addRange(range);
      const selectedText = selection.toString();
      touchEvent("touchstart", f.child, [{ clientX: 180, clientY: 80 }]);
      touchEvent("touchend", f.child, [{ clientX: 180, clientY: 80 }]);
      click(f.child, 180, 80);
      expect(f.objectClick).toHaveBeenCalledOnce(); expect(f.clearSelection).not.toHaveBeenCalled();
      expect(selection.toString()).toBe(selectedText); expect(f.navigate).not.toHaveBeenCalled(); f.ui.dispose();
    });
    it.each(["long-press", "selection", "vertical", "cancel", "multi-touch", "scroll", "stale", "closing", "overlay"])("does not page through the %s guard", (guard) => {
      vi.useFakeTimers(); const f = highlightFixture();
      if (guard === "scroll") f.position.scrollMode = true;
      if (guard === "stale") f.options.isCurrent = () => false;
      if (guard === "closing") f.ui.setClosing(true);
      if (guard === "overlay") f.ui.openMenu();
      const selection = window.getSelection();
      if (guard === "selection") {
        const range = document.createRange(); range.selectNodeContents(f.child);
        selection?.removeAllRanges(); selection?.addRange(range);
      }
      touchEvent("touchstart", f.child, [{ clientX: 200, clientY: 80 }]);
      if (guard === "long-press") vi.advanceTimersByTime(350);
      if (guard === "multi-touch") touchEvent("touchmove", f.child, [{ clientX: 160, clientY: 82 }, { clientX: 180, clientY: 90 }]);
      const end = guard === "vertical" ? { clientX: 180, clientY: 180 } : { clientX: 110, clientY: 82 };
      touchEvent("touchmove", f.child, [end]); touchEvent(guard === "cancel" ? "touchcancel" : "touchend", f.child, [end]);
      expect(f.navigate).not.toHaveBeenCalled();
      if (guard === "selection") expect(selection?.toString()).toBe("saved passage");
      selection?.removeAllRanges(); f.ui.dispose();
    });
    it("retires only its pending long-press timer on cancellation and disposal", () => {
      vi.useFakeTimers(); const f = highlightFixture();
      touchEvent("touchstart", f.child, [{ clientX: 150, clientY: 80 }]);
      expect(vi.getTimerCount()).toBe(1);
      touchEvent("touchcancel", f.child, [{ clientX: 150, clientY: 80 }]);
      expect(vi.getTimerCount()).toBe(0);
      touchEvent("touchstart", f.child, [{ clientX: 150, clientY: 80 }]);
      expect(vi.getTimerCount()).toBe(1); f.ui.dispose(); expect(vi.getTimerCount()).toBe(0);
    });
    it.each(["inner-button", "outer-button", "inner-link", "outer-link", "outer-role", "editable", "explicit-control", "outside-flow", "wrong-id"])("does not exempt the %s from the interactive filter", (kind) => {
      const f = highlightFixture(); let target: HTMLElement = f.child;
      if (kind.startsWith("inner-")) {
        const control = document.createElement(kind === "inner-button" ? "button" : "a");
        if (control instanceof HTMLAnchorElement) control.href = "#existing-target";
        control.textContent = "real control"; f.mark.append(control); target = control;
      } else if (kind.startsWith("outer-")) {
        const control = document.createElement(kind === "outer-button" ? "button" : kind === "outer-link" ? "a" : "span");
        if (control instanceof HTMLAnchorElement) control.href = "#existing-target";
        if (kind === "outer-role") control.setAttribute("role", "button");
        f.flow.append(control); control.append(f.mark);
      } else if (kind === "editable") f.mark.setAttribute("contenteditable", "true");
      else if (kind === "explicit-control") f.mark.setAttribute("data-reader-ui-interactive", "");
      else if (kind === "outside-flow") f.area.append(f.mark);
      else f.mark.setAttribute("data-obe-v3-highlight", "different-highlight");
      swipe(target); expect(f.navigate).not.toHaveBeenCalled(); expect(f.selectionGesture).not.toHaveBeenCalled(); f.ui.dispose();
    });
    it("still pages on ordinary unmarked reader text", () => {
      const f = highlightFixture(); swipe(f.flow.querySelector(".other-text") as HTMLElement);
      expect(f.navigate.mock.calls).toEqual([["next"]]); f.ui.dispose();
    });
  });

  it("cleans up touchcancel, suppresses its ghost click, and pages on a non-scroll horizontal swipe", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const object = fixture.area.querySelector(".other-text") as HTMLElement;
    const ui = createReaderUi(fixture.options);
    touchEvent("touchstart", object, [{ clientX: 150, clientY: 80 }]);
    const compatibilityPointer = new Event("pointerdown", { bubbles: true, cancelable: true });
    Object.defineProperties(compatibilityPointer, {
      pointerType: { value: "touch" },
      button: { value: 0 },
      clientX: { value: 150 },
      clientY: { value: 80 },
    });
    object.dispatchEvent(compatibilityPointer);
    expect(vi.getTimerCount()).toBe(1);
    touchEvent("touchcancel", object, [{ clientX: 150, clientY: 80 }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(1, true, false);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(2, false, false);

    const ghost = click(object, 150, 80);
    expect(ghost.defaultPrevented).toBe(true);
    expect(fixture.objectClick).not.toHaveBeenCalled();
    expect(fixture.root.dataset.obeChrome).toBe("visible");

    touchEvent("touchstart", object, [{ clientX: 180, clientY: 80 }]);
    touchEvent("touchmove", object, [{ clientX: 125, clientY: 82 }]);
    touchEvent("touchend", object, [{ clientX: 125, clientY: 82 }]);
    expect(fixture.navigate).toHaveBeenCalledWith("next");
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats touchcancel after long-press as an OS selection handoff instead of cancelling", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const object = fixture.area.querySelector(".other-text") as HTMLElement;
    const ui = createReaderUi(fixture.options);
    touchEvent("touchstart", object, [{ clientX: 150, clientY: 80 }]);
    vi.advanceTimersByTime(350);
    touchEvent("touchcancel", object, [{ clientX: 150, clientY: 80 }]);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(1, true, false);
    expect(fixture.selectionGesture).toHaveBeenNthCalledWith(2, false, true);
    ui.dispose();
  });

  it("does not turn horizontal swipes into page turns in scroll mode", () => {
    const fixture = createFixture();
    fixture.position.scrollMode = true;
    const ui = createReaderUi(fixture.options);
    const object = fixture.area.querySelector(".other-text") as HTMLElement;

    touchEvent("touchstart", object, [{ clientX: 180, clientY: 80 }]);
    touchEvent("touchmove", object, [{ clientX: 120, clientY: 82 }]);
    const move = touchEvent("touchmove", object, [{ clientX: 120, clientY: 82 }]);
    touchEvent("touchend", object, [{ clientX: 120, clientY: 82 }]);

    expect(move.defaultPrevented).toBe(false);
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
  });

  it("does not page on a long-press horizontal drag that owns a text selection", () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const target = fixture.area.lastElementChild as HTMLElement;
    const ui = createReaderUi(fixture.options);
    const selection = window.getSelection();

    touchEvent("touchstart", target, [{ clientX: 200, clientY: 80 }]);
    vi.advanceTimersByTime(350);
    const range = document.createRange();
    range.selectNodeContents(target);
    selection?.removeAllRanges();
    selection?.addRange(range);
    touchEvent("touchmove", target, [{ clientX: 130, clientY: 80 }]);
    touchEvent("touchend", target, [{ clientX: 130, clientY: 80 }]);

    expect(selection?.isCollapsed).toBe(false);
    expect(fixture.navigate).not.toHaveBeenCalled();
    ui.dispose();
    selection?.removeAllRanges();
  });

  it("handles DOM events from a separate iframe realm using the supplied ownerDocument", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const frameDocument = frame.contentDocument;
    const frameWindow = frame.contentWindow as (Window & typeof globalThis) | null;
    if (!frameDocument || !frameWindow) throw new Error("Expected a same-origin test iframe.");

    const root = frameDocument.createElement("section");
    const oldTop = frameDocument.createElement("div");
    const title = frameDocument.createElement("h2");
    oldTop.append(title);
    const area = frameDocument.createElement("div");
    const content = frameDocument.createElement("span");
    area.append(content);
    const oldBottom = frameDocument.createElement("div");
    const page = frameDocument.createElement("span");
    const percent = frameDocument.createElement("span");
    oldBottom.append(page, percent);
    root.append(oldTop, area, oldBottom);
    frameDocument.body.append(root);

    const navigate = vi.fn();
    const objectClick = vi.fn(() => false);
    const ui = createReaderUi({
      root,
      area,
      title,
      page,
      percent,
      uiText: (key) => key,
      icon: (element, name) => {
        const icon = element.ownerDocument.createElement("span");
        icon.dataset.icon = name;
        element.append(icon);
      },
      actions: [],
      getPosition: () => ({ current: 1, total: 2, scrollMode: false }),
      navigate,
      onObjectClick: objectClick,
      clearSelection: vi.fn(),
      onSelectionGesture: vi.fn(),
      requestClose: vi.fn(),
      isCurrent: () => true,
      isProgrammaticScroll: () => false,
    });

    content.dispatchEvent(new frameWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    area.dispatchEvent(new frameWindow.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));

    expect(objectClick).toHaveBeenCalledOnce();
    expect(root.dataset.obeChrome).toBe("hidden");
    expect(navigate).toHaveBeenCalledWith("next");
    ui.dispose();
  });

  it("keeps UI closing separate from Session state and removes all listeners on dispose", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    ui.setClosing(true);
    expect(ui.canNavigate()).toBe(false);
    expect(ui.closeButton.disabled).toBe(true);
    expect(fixture.root.classList.contains("obe-reader-ui-closing")).toBe(true);
    const blockedBackgroundClick = click(fixture.area.querySelector(".other-text") as HTMLElement);
    expect(blockedBackgroundClick.defaultPrevented).toBe(true);
    expect(fixture.objectClick).not.toHaveBeenCalled();

    ui.setClosing(false);
    expect(ui.canNavigate()).toBe(true);
    expect(ui.closeButton.disabled).toBe(false);
    click(ui.closeButton);
    expect(fixture.requestClose).toHaveBeenCalledOnce();

    ui.bindClip(fixture.clip);
    ui.dispose();
    ui.dispose();
    fixture.navigate.mockClear();
    fixture.clip.dispatchEvent(new Event("scroll"));
    fixture.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    click(fixture.area);
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(fixture.root.querySelector(".obe-reader-ui-top")).toBeNull();
  });
});

describe("reader overlay corrections", () => {
  it("shows X over total and clears a formerly reliable progress value", () => {
    const fixture = createFixture();
    const ui = createReaderUi(fixture.options);
    expect(fixture.percent.textContent).toBe("4 / 10");
    fixture.position.total = 0; ui.refresh();
    expect(fixture.percent.textContent).toBe("");
    expect(ui.positionButton.hidden).toBe(true);
    ui.dispose();
  });

  it.each([375, 393, 430, 180, 1200])("widens edges while preserving the middle for width %s", (width) => {
    const fixture = createFixture(); fixture.position.navMode = "click";
    Object.defineProperty(fixture.area, "getBoundingClientRect", { value: () => ({ left: 20, width }) });
    const ui = createReaderUi(fixture.options);
    const edge = Math.min(88, width / 4);
    click(fixture.area, 20 + edge - 1); expect(fixture.navigate).toHaveBeenLastCalledWith("prev");
    click(fixture.area, 20 + width - edge + 1); expect(fixture.navigate).toHaveBeenLastCalledWith("next");
    fixture.navigate.mockClear();
    click(fixture.area, 20 + width / 2);
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(fixture.root.dataset.obeChrome).toBe("hidden");
    ui.dispose();
  });
});
