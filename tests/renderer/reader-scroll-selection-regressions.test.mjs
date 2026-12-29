import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const rootPath = fileURLToPath(root);
const styles = await readFile(new URL("styles.css", root), "utf8");

async function buildBundle(mobile) {
  const { outputFiles: [{ text }] } = await build({
    bundle: true,
    write: false,
    stdin: {
      resolveDir: rootPath,
      contents: `import { Paginator } from "./src/reader-layout/paginator";
        import { veil } from "./src/reader-layout/viewport";
        import { beginV3ReaderReflowVeil, disposeV3ReaderReflowVeil, renderMobileHighlightPopup } from "./src/v3-reader-orchestration.js";
        import { V3MobileReaderModal } from "./src/reader-host/v3-hosts";
        import { positionHighlightPopup } from "./src/reader-actions/v3-bridge";
        import { createReaderUi } from "./src/reader-ui";
        window.__cr = { Paginator, veil, beginV3ReaderReflowVeil, disposeV3ReaderReflowVeil, renderMobileHighlightPopup, V3MobileReaderModal, positionHighlightPopup, createReaderUi };`,
    },
    plugins: [{
      name: "stub-obsidian",
      setup(b) {
        b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export const Platform = { isMobile: ${mobile}, isPhone: ${mobile}, isTablet: false, isDesktopApp: ${!mobile} };
            export function setIcon() {}
            export function addIcon() {}
            export function requestUrl() { throw new Error("offline test stub"); }
            export function getLanguage() { return "en"; }
            export function requireApiVersion() { return true; }
            export class View {}
            export class ItemView extends View {}
            export class Modal { constructor(app) { this.app = app; this.contentEl = document.createElement("div"); this.modalEl = document.createElement("div"); this.containerEl = document.createElement("div"); this.scope = {}; } }
            export class Notice {}
            export class Scope {}
            export class PluginSettingTab {}
            export class Setting {}
            export class TFile {}
            export class TFolder {}
            export class FuzzySuggestModal {}
            export class FileSystemAdapter {}
            export class CapacitorAdapter {}
            export class Menu {
              addItem(cb) { cb({ setTitle() { return this; }, setIcon() { return this; }, onClick() { return this; } }); return this; }
              addSeparator() { return this; }
              showAtMouseEvent() { window.__menuShown = (window.__menuShown || 0) + 1; }
            }`,
          loader: "js",
        }));
      },
    }],
  });
  return text;
}

const desktopBundle = await buildBundle(false);
const mobileBundle = await buildBundle(true);

test("CR-02: scroll-mode search lands SECOND-END visibly inside the viewport across tall tables", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
    await page.setContent(`<!doctype html><html><head><style>${styles}
      html, body { margin: 0; padding: 0; height: 100%; }
      .obe-view { display: flex; flex-direction: column; width: 100vw; height: 100vh; }
      .obe-area { flex: 1 1 auto; min-height: 0; position: relative; }
      .obe-clip { width: 100%; height: 100%; }
    </style></head><body><div class="obe-view"><div class="obe-area" id="area"></div></div></body></html>`);
    await page.addScriptTag({ content: desktopBundle });

    const metrics = await page.evaluate(async () => {
      const area = document.getElementById("area");
      const pager = new window.__cr.Paginator();
      const rows = Array.from({ length: 40 }, (_, index) => ({
        kind: "element",
        tag: "tr",
        children: [
          { kind: "element", tag: "td", children: [{ kind: "text", text: `ROW-${String(index + 1).padStart(2, "0")}` }] },
          { kind: "element", tag: "td", children: [{ kind: "text", text: "测试内容".repeat(14) }] },
        ],
      }));
      const sections = [
        {
          sourceHref: "OEBPS/ch1.xhtml",
          epubPresentation: { primary: true },
          nodes: [
            { kind: "element", tag: "h1", children: [{ kind: "text", text: "Chapter 1" }] },
            { kind: "element", tag: "p", epubPresentation: { prose: true }, children: [{ kind: "text", text: "LONG-003 intro paragraph." }] },
            { kind: "element", tag: "table", children: [{ kind: "element", tag: "tbody", children: rows }] },
          ],
        },
        {
          sourceHref: "OEBPS/ch2.xhtml",
          epubPresentation: { primary: true },
          nodes: [
            { kind: "element", tag: "h1", children: [{ kind: "text", text: "Chapter 2" }] },
            ...Array.from({ length: 12 }, (_, idx) => ({
              kind: "element",
              tag: "p",
              epubPresentation: { prose: true },
              children: [{ kind: "text", text: `CH2-${idx + 1} `.repeat(10) }],
            })),
            { kind: "element", tag: "p", epubPresentation: { prose: true }, children: [{ kind: "text", text: "SECOND-END unique hit anchor." }] },
          ],
        },
      ];

      await pager.build(area, sections, { readMode: "scroll", columns: "1", fontFamily: "serif", fontSize: 18, lineHeight: 1.7 });
      const blocks = pager._blocks();
      const targetIndex = blocks.findIndex((el) => el.textContent?.includes("SECOND-END"));
      const oldSpread = pager.spreadForBlock(targetIndex);
      pager.jumpTo(oldSpread);
      const clipRect = pager.clip.getBoundingClientRect();
      const targetBeforeFix = blocks[targetIndex].getBoundingClientRect();

      pager.jumpTo(0);
      pager.scrollToBlock(targetIndex);
      const targetAfterFix = blocks[targetIndex].getBoundingClientRect();
      return {
        targetIndex,
        clipTop: clipRect.top,
        clipBottom: clipRect.bottom,
        beforeTop: targetBeforeFix.top,
        afterTop: targetAfterFix.top,
        afterBottom: targetAfterFix.bottom,
        scrollTop: pager.clip.scrollTop,
      };
    });

    assert.ok(metrics.targetIndex >= 0, "expected SECOND-END block");
    assert.ok(
      metrics.afterTop >= metrics.clipTop - 2 && metrics.afterBottom <= metrics.clipBottom + 2,
      `expected SECOND-END in viewport [${metrics.clipTop}, ${metrics.clipBottom}], got [${metrics.afterTop}, ${metrics.afterBottom}] (old spread jump had top=${metrics.beforeTop})`,
    );
  } finally {
    await browser.close();
  }
});

test("CR-04 mobile: reflow veil clears obe-veiled filter and contextmenu stays suppressed on mobile hosts", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
    await page.setContent(`<!doctype html><html><head><style>${styles}</style></head>
      <body class="is-mobile"><div id="root" class="obe-reader-v2"></div></body></html>`);
    await page.addScriptTag({ content: mobileBundle });

    const res = await page.evaluate(() => {
      HTMLElement.prototype.empty = function () { this.replaceChildren(); };
      HTMLElement.prototype.addClass = function (...names) { this.classList.add(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.removeClass = function (...names) { this.classList.remove(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.createDiv = function (cls = "") {
        const div = document.createElement("div");
        div.className = cls;
        this.append(div);
        return div;
      };
      HTMLElement.prototype.createEl = function (tag, opts = {}) {
        const el = document.createElement(tag);
        if (opts.cls) el.className = opts.cls;
        if (opts.text !== undefined) el.textContent = opts.text;
        for (const [k, v] of Object.entries(opts.attr || {})) if (v != null) el.setAttribute(k, String(v));
        this.append(el);
        return el;
      };
      HTMLElement.prototype.createSpan = function (opts = {}) {
        return this.createEl("span", opts);
      };
      const root = document.getElementById("root");
      const app = { isMobile: true, workspace: { getActiveViewOfType: () => null } };
      const plugin = { app, settings: { navMode: "click", translateEnabled: false }, _dataDisposed: false };
      const host = new window.__cr.V3MobileReaderModal(app, plugin, null, "book-1");
      host.contentEl = root;
      host.containerEl = root;
      host._v3Token = 1;
      host._v3Session = { currentGeneration: 1, isCurrent: () => true };
      host._v3Mobile = true;
      host._buildDOM();
      host._hideHlPopup = () => {};
      host._scheduleSelCheck = () => {};
      host._onSelectionCheck = () => {};
      host._applyPopupColor = async () => {};
      host._currentHl = () => null;
      host._openHlEdit = () => {};
      const flow = document.createElement("div");
      flow.className = "obe-flow";
      flow.textContent = "LONG-003 spring prose sample";
      host.areaEl.append(flow);
      host.pager.flow = flow;

      const release = window.__cr.beginV3ReaderReflowVeil(host);
      const veiledFilter = getComputedStyle(flow).filter;
      const veiledClass = host.areaEl.classList.contains("obe-veiled");
      release();
      const afterFilter = getComputedStyle(flow).filter;
      const afterClass = host.areaEl.classList.contains("obe-veiled");
      const afterSelect = getComputedStyle(flow).webkitUserSelect || getComputedStyle(flow).userSelect;

      const range = document.createRange();
      range.selectNodeContents(flow.firstChild);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      host.areaEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 80 }));
      window.__cr.renderMobileHighlightPopup(host, "root", { text: "LONG-003", pending: { text: "LONG-003" } });
      return {
        veiledClass,
        veiledFilter,
        afterClass,
        afterFilter,
        afterSelect,
        menuShown: window.__menuShown || 0,
        hasMobileRootPanel: Boolean(host.hlPopup.querySelector(".obe-hl-mobile-panel-root")),
      };
    });

    assert.equal(res.veiledClass, true);
    assert.ok(res.veiledFilter.includes("blur"));
    assert.equal(res.afterClass, false);
    assert.equal(res.afterFilter, "none");
    assert.equal(res.afterSelect, "text");
    assert.equal(res.menuShown, 0);
    assert.equal(res.hasMobileRootPanel, true);
  } finally {
    await browser.close();
  }
});

for (const cfg of [
  { name: "portrait", width: 360, height: 640, visibleHeight: 320 },
  { name: "landscape", width: 640, height: 360, visibleHeight: 185 },
]) {
  test(`CR-07 (${cfg.name}): Go-To-Page modal stays centered and unclipped with Go button visible without scrolling`, async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
    try {
      const page = await browser.newPage({ viewport: { width: cfg.width, height: cfg.height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
        .is-mobile .modal { position: fixed; width: auto; max-width: 90vw; max-height: 80vh; transform: translateY(12px) !important; }
        .modal-header { min-height: 44px; padding: 8px 16px; display: flex; align-items: center; }
        ${styles}
      </style></head><body class="is-mobile">
        <div class="modal-container"><div class="modal-bg"></div>
          <div class="modal obe-go-to-page-modal obe-v3-keyboard-overlay" style="--obe-v3-keyboard-visible-top:0px;--obe-v3-keyboard-visible-left:0px;--obe-v3-keyboard-visible-right:0px;--obe-v3-keyboard-visible-width:${cfg.width}px;--obe-v3-keyboard-visible-height:${cfg.visibleHeight}px;">
            <div class="modal-header"><div class="modal-title">Go to page</div></div>
            <div class="modal-content obe-go-to-page-modal__content">
              <h2 class="obe-go-to-page-modal__title">Go to page</h2>
              <label class="obe-go-to-page-modal__label" for="p">Page number</label>
              <input id="p" class="obe-go-to-page-modal__input" type="number" value="2" />
              <button class="obe-go-to-page-modal__submit" type="button">Go</button>
            </div>
          </div>
        </div>
      </body></html>`);

      const metrics = await page.evaluate(() => {
        const modal = document.querySelector(".obe-go-to-page-modal");
        const headerTitle = document.querySelector(".modal-title");
        const innerTitle = document.querySelector(".obe-go-to-page-modal__title");
        const label = document.querySelector(".obe-go-to-page-modal__label");
        const input = document.querySelector(".obe-go-to-page-modal__input");
        const submit = document.querySelector(".obe-go-to-page-modal__submit");
        return {
          box: modal.getBoundingClientRect().toJSON(),
          scrollHeight: modal.scrollHeight,
          clientHeight: modal.clientHeight,
          innerTitleDisplay: getComputedStyle(innerTitle).display,
          headerBottom: headerTitle.getBoundingClientRect().bottom,
          labelBottom: label.getBoundingClientRect().bottom,
          inputBottom: input.getBoundingClientRect().bottom,
          submitBottom: submit.getBoundingClientRect().bottom,
        };
      });
      assert.ok(metrics.box.left >= 0, `modal left must not clip: ${metrics.box.left}`);
      assert.ok(metrics.box.right <= cfg.width, `modal right must fit viewport ${cfg.width}px: ${metrics.box.right}`);
      assert.ok(metrics.box.bottom <= cfg.visibleHeight, `modal bottom must fit above keyboard ${cfg.visibleHeight}px: ${metrics.box.bottom}`);
      const rightMargin = cfg.width - metrics.box.right;
      assert.ok(Math.abs(metrics.box.left - rightMargin) <= 2, `modal should be centered: left=${metrics.box.left}, rightMargin=${rightMargin}`);
      assert.equal(metrics.innerTitleDisplay, "none");
      assert.ok(metrics.scrollHeight <= metrics.clientHeight + 1, `expected no vertical overflow: scroll=${metrics.scrollHeight} client=${metrics.clientHeight}`);
      assert.ok(metrics.submitBottom <= cfg.visibleHeight, `expected Go button visible <= ${cfg.visibleHeight}, got ${metrics.submitBottom}`);
    } finally {
      await browser.close();
    }
  });
}

for (const viewport of [
  { name: "iPhone", width: 390, height: 844 },
  { name: "iPad", width: 820, height: 1180 },
]) {
  test(`iOS/Mobile (${viewport.name}): selection popup stays a compact floating pill instead of full-width docked sheet`, async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
    try {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: true, isMobile: true });
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
        html, body { margin: 0; width: 100%; height: 100%; }
        ${styles}
      </style></head><body class="is-mobile">
        <div class="modal-container obe-fullscreen-container">
          <div class="modal obe-fullscreen-modal obe-v3-reader-modal">
            <div id="root" class="modal-content obe-fullscreen-content obe-reader-v2"></div>
          </div>
        </div>
      </body></html>`);
      await page.addScriptTag({ content: mobileBundle });

      const metrics = await page.evaluate(() => {
        HTMLElement.prototype.empty = function () { this.replaceChildren(); };
        HTMLElement.prototype.addClass = function (...names) { this.classList.add(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
        HTMLElement.prototype.removeClass = function (...names) { this.classList.remove(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
        HTMLElement.prototype.createDiv = function (cls = "") {
          const div = document.createElement("div"); div.className = cls; this.append(div); return div;
        };
        HTMLElement.prototype.createEl = function (tag, opts = {}) {
          const el = document.createElement(tag);
          if (opts.cls) el.className = opts.cls;
          if (opts.text !== undefined) el.textContent = opts.text;
          for (const [k, v] of Object.entries(opts.attr || {})) if (v != null) el.setAttribute(k, String(v));
          this.append(el);
          return el;
        };
        HTMLElement.prototype.createSpan = function (opts = {}) { return this.createEl("span", opts); };

        const root = document.getElementById("root");
        const app = { isMobile: true, workspace: { getActiveViewOfType: () => null } };
        const plugin = { app, settings: { navMode: "click", translateEnabled: false }, _dataDisposed: false };
        const host = new window.__cr.V3MobileReaderModal(app, plugin, null, "book-1");
        host.contentEl = root;
        host.containerEl = root;
        host._v3Token = 1;
        host._v3Session = { currentGeneration: 1, isCurrent: () => true };
        host._v3Mobile = true;
        host._buildDOM();
        host._hideHlPopup = () => {};
        host._scheduleSelCheck = () => {};
        host._onSelectionCheck = () => {};
        host._applyPopupColor = async () => {};
        host._currentHl = () => null;
        host._openHlEdit = () => {};

        const anchorRect = new DOMRect(90, 220, 140, 24);
        host._mobileHlPopupRect = anchorRect;
        window.__cr.renderMobileHighlightPopup(host, "root", { text: "Selected passage", pending: { text: "Selected passage" } });
        host.hlPopup.classList.add("obe-hl-popup-on");
        window.__cr.positionHighlightPopup(host, anchorRect, 230, 46);
        const box = host.hlPopup.getBoundingClientRect();
        const cs = getComputedStyle(host.hlPopup);

        // Verify clicking More on a brand-new selection opens .obe-hl-mobile-panel-more without losing state.
        const moreBtn = host.hlPopup.querySelector('button[aria-label="More"]');
        if (!moreBtn.matches("button.clickable-icon.obe-hl-mobile-action")) throw new Error("Missing native menu button styling");
        moreBtn.click();
        const morePanel = host.hlPopup.querySelector(".obe-hl-mobile-panel-more");
        if (morePanel.querySelector(".obe-hl-mobile-action:not(.clickable-icon)")) throw new Error("Missing native submenu button styling");
        const moreLevel = host.hlPopup.dataset.obeHlPopupLevel;
        const moreBox = host.hlPopup.getBoundingClientRect();
        const moreLabels = Array.from(host.hlPopup.querySelectorAll(".obe-hl-mobile-action-label"), (el) => el.textContent);

        // Existing highlight editing stays close to the highlighted span (no teardrop handles).
        host._editHlId = "hl-1";
        window.__cr.renderMobileHighlightPopup(host, "root", { editId: "hl-1", text: "Selected passage" });
        window.__cr.positionHighlightPopup(host, anchorRect, 230, 46);
        const editBox = host.hlPopup.getBoundingClientRect();

        return {
          width: box.width,
          height: box.height,
          top: box.top,
          bottom: box.bottom,
          editTop: editBox.top,
          radius: cs.borderBottomLeftRadius,
          dockedClass: host.hlPopup.classList.contains("obe-hl-popup-docked"),
          mobileClass: host.hlPopup.classList.contains("obe-hl-popup-mobile"),
          hasMorePanel: Boolean(morePanel),
          moreLevel,
          moreBottom: moreBox.bottom,
          moreLabels,
        };
      });

      assert.equal(metrics.dockedClass, true);
      assert.equal(metrics.mobileClass, true);
      assert.ok(metrics.width >= 180 && metrics.width <= 270, `expected compact pill width 180..270px, got ${metrics.width}`);
      assert.ok(metrics.height < 80, `expected single-row bar height < 80px, got ${metrics.height}`);
      assert.ok(metrics.top >= 244 + 44, `expected live selection popup to clear OS teardrop handles below y=244, got top=${metrics.top}`);
      assert.ok(metrics.editTop >= 244 + 12 && metrics.editTop <= 244 + 24, `expected stored highlight popup tight below y=244, got editTop=${metrics.editTop}`);
      assert.ok(metrics.bottom < viewport.height - 40, `expected floating near selection, got bottom=${metrics.bottom} in ${viewport.height}`);
      assert.equal(metrics.radius, "14px");
      assert.equal(metrics.hasMorePanel, true);
      assert.equal(metrics.moreLevel, "more");
      assert.ok(metrics.moreLabels.includes("Copy text") && metrics.moreLabels.includes("Copy as quote"), `unexpected more labels: ${JSON.stringify(metrics.moreLabels)}`);
      assert.ok(metrics.moreBottom < viewport.height, `expected More sheet inside viewport, got ${metrics.moreBottom}`);
    } finally {
      await browser.close();
    }
  });
}

test("Android CR-04: long-press touchcancel handoff + handle drag activates mobile popup and keeps selected text visible", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${styles}</style></head>
      <body class="is-mobile"><div id="root" class="obe-reader-v2" style="height:100vh"></div></body></html>`);
    await page.addScriptTag({ content: mobileBundle });

    const res = await page.evaluate(async () => {
      HTMLElement.prototype.empty = function () { this.replaceChildren(); };
      HTMLElement.prototype.addClass = function (...names) { this.classList.add(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.removeClass = function (...names) { this.classList.remove(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.createDiv = function (cls = "") {
        const div = document.createElement("div"); div.className = cls; this.append(div); return div;
      };
      HTMLElement.prototype.createEl = function (tag, opts = {}) {
        const el = document.createElement(tag);
        if (opts.cls) el.className = opts.cls;
        if (opts.text !== undefined) el.textContent = opts.text;
        for (const [k, v] of Object.entries(opts.attr || {})) if (v != null) el.setAttribute(k, String(v));
        this.append(el);
        return el;
      };
      HTMLElement.prototype.createSpan = function (opts = {}) { return this.createEl("span", opts); };

      const root = document.getElementById("root");
      const app = { isMobile: true, workspace: { getActiveViewOfType: () => null } };
      const host = {
        app,
        contentEl: root,
        areaEl: null,
        pager: { flow: null, spread: 0, total: 10, scrollMode: false },
        _selectionGestureActive: false,
        _selectionGestureEnding: false,
        _selectionGestureCancelled: false,
        hlPopup: null,
      };
      const area = root.createDiv("obe-area obe-marea obe-selection-painted");
      const flow = area.createDiv("obe-flow");
      const p = document.createElement("p");
      p.textContent = "LONG-003 spring prose handle drag line.";
      flow.append(p);
      host.areaEl = area;
      host.pager.flow = flow;
      const popup = root.createDiv("obe-hl-popup");
      host.hlPopup = popup;

      let shownCount = 0;
      const directions = [];
      const ui = window.__cr.createReaderUi({
        root,
        area,
        androidNativeSelection: true,
        title: root.createDiv("obe-top-title"),
        page: root.createDiv("obe-loc"),
        percent: root.createDiv("obe-pct"),
        uiText: (k) => k,
        icon: () => {},
        actions: [],
        getPosition: () => ({ current: 0, total: 10, scrollMode: false, navMode: "click", ready: true }),
        navigate: direction => directions.push(direction),
        onObjectClick: () => false,
        clearSelection: () => {
          window.getSelection().removeAllRanges();
          popup.classList.remove("obe-hl-popup-on");
        },
        onSelectionGesture: (active, ending) => {
          host._selectionGestureActive = active;
          host._selectionGestureEnding = ending;
          host._selectionGestureCancelled = !active && !ending;
          if (ending) {
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) {
              shownCount++;
              host._mobileHlPopupRect = new DOMRect(40, 120, 180, 22);
              window.__cr.renderMobileHighlightPopup(host, "root", { text: sel.toString(), pending: { text: sel.toString() } });
              popup.classList.add("obe-hl-popup-on");
            }
          }
        },
        requestClose: () => {},
        isCurrent: () => true,
        isProgrammaticScroll: () => false,
      });

      const y = area.getBoundingClientRect().top + 30;
      const mkTouch = (type, target, clientX = 80) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        const pt = { clientX, clientY: y, identifier: 1, target };
        Object.defineProperty(ev, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [pt] });
        Object.defineProperty(ev, "changedTouches", { value: [pt] });
        return ev;
      };

      // Simulate Android OS long-press taking over via touchcancel after 400ms.
      p.dispatchEvent(mkTouch("touchstart", p));
      await new Promise((r) => setTimeout(r, 400));
      const range = document.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 15);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      p.dispatchEvent(mkTouch("touchcancel", p));

      const hasSelectionTransparencyRule = Array.from(document.styleSheets[0].cssRules)
        .some((r) => r.selectorText?.includes(".obe-selection-painted ::selection") && r.cssText.includes("color: transparent"));
      const selectionResult = {
        cancelled: host._selectionGestureCancelled,
        ending: host._selectionGestureEnding,
        shownCount,
        popupOn: popup.classList.contains("obe-hl-popup-on"),
        popupMobile: popup.classList.contains("obe-hl-popup-mobile"),
        hasRootActions: Boolean(popup.querySelector(".obe-hl-mobile-panel-root")),
        hasSelectionTransparencyRule,
      };
      const box = area.getBoundingClientRect();
      const tapFromText = x => {
        p.dispatchEvent(mkTouch("touchstart", p, x));
        p.dispatchEvent(mkTouch("touchend", p, x));
        root.dispatchEvent(new PointerEvent("click", {
          bubbles: true, cancelable: true, pointerType: "touch", clientX: x, clientY: y, detail: 1,
        }));
      };
      tapFromText(box.left + box.width / 2);
      const selectionCancelled = sel.isCollapsed && !popup.classList.contains("obe-hl-popup-on") && !directions.length;
      tapFromText(box.right - 12);
      tapFromText(box.left + 12);
      const barsUnchanged = root.classList.contains("obe-reader-ui-visible");
      ui.dispose();
      return { ...selectionResult, selectionCancelled, directions, barsUnchanged };
    });

    assert.equal(res.cancelled, false);
    assert.equal(res.ending, true);
    assert.equal(res.shownCount, 1);
    assert.equal(res.popupOn, true);
    assert.equal(res.popupMobile, true);
    assert.equal(res.hasRootActions, true);
    assert.equal(res.hasSelectionTransparencyRule, false);
    assert.ok(res.selectionCancelled);
    assert.deepEqual(res.directions, ["next", "prev"]);
    assert.ok(res.barsUnchanged);
  } finally {
    await browser.close();
  }
});

test("Linux CR-04: desktop .obe-reader-v2 > .obe-area removes redundant 20px padding so scroll backlink bottom is unclipped", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
    await page.setContent(`<!doctype html><html><head><style>${styles}
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
      #root { width: 1024px; height: 800px; position: relative; }
    </style></head><body><div id="root" class="obe-reader-v2"><div class="obe-area" id="area"></div></div></body></html>`);
    await page.addScriptTag({ content: desktopBundle });

    const metrics = await page.evaluate(async () => {
      const area = document.getElementById("area");
      const pager = new window.__cr.Paginator();
      const sections = [{
        sourceHref: "OEBPS/ch2.xhtml",
        epubPresentation: { primary: true },
        nodes: [
          ...Array.from({ length: 30 }, (_, i) => ({
            kind: "element", tag: "p", epubPresentation: { prose: true },
            children: [{ kind: "text", text: `Line ${i + 1}: ` + "测试正文填充 ".repeat(10) }],
          })),
          { kind: "element", tag: "p", epubPresentation: { prose: true }, children: [{ kind: "text", text: "SECOND-END target line" }] },
        ],
      }];
      await pager.build(area, sections, { readMode: "scroll", columns: "1", fontFamily: "serif", fontSize: 18, lineHeight: 1.8 });
      const blocks = pager._blocks();
      const last = blocks[blocks.length - 1];
      pager.scrollToBlock(blocks.length - 1);
      const areaStyle = getComputedStyle(area);
      const areaRect = area.getBoundingClientRect();
      const clipRect = pager.clip.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      return {
        paddingTop: areaStyle.paddingTop,
        paddingBottom: areaStyle.paddingBottom,
        clipBottom: clipRect.bottom,
        areaBottom: areaRect.bottom,
        lastBottom: lastRect.bottom,
        lastTop: lastRect.top,
      };
    });

    assert.equal(metrics.paddingTop, "0px");
    assert.equal(metrics.paddingBottom, "0px");
    assert.ok(metrics.lastBottom <= metrics.clipBottom + 1, `expected last line unclipped: lastBottom=${metrics.lastBottom}, clipBottom=${metrics.clipBottom}`);
    assert.ok(metrics.lastBottom <= metrics.areaBottom + 1, `expected last line inside area: lastBottom=${metrics.lastBottom}, areaBottom=${metrics.areaBottom}`);
  } finally {
    await browser.close();
  }
});

test("Android CR-04: popup mousedown stays isolated from host window and height-only resize defers until popup closes", async () => {
  const orchestrationSrc = await readFile(new URL("src/v3-reader-orchestration.js", root), "utf8");
  const resizeBlockMatch = orchestrationSrc.match(
    /failureSite = "mobile-resize-setup";[\s\S]*?reader\._resizeObs\.observe\(resizeArea\);/,
  );
  assert.ok(resizeBlockMatch, "expected mobile-resize-setup block in v3-reader-orchestration.js");
  const resizeSetupCode = resizeBlockMatch[0];

  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
      html, body { margin: 0; width: 100%; height: 100%; }
      #root { width: 360px; height: 640px; position: relative; }
      #root > .obe-area { height: 520px; }
      ${styles}
    </style></head><body class="is-mobile is-hidden-nav"><div id="root" class="obe-reader-v2"></div></body></html>`);
    await page.addScriptTag({ content: mobileBundle });

    const res = await page.evaluate(async (setupSnippet) => {
      HTMLElement.prototype.empty = function () { this.replaceChildren(); };
      HTMLElement.prototype.addClass = function (...names) { this.classList.add(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.removeClass = function (...names) { this.classList.remove(...names.flatMap((n) => n.split(/\s+/).filter(Boolean))); };
      HTMLElement.prototype.createDiv = function (cls = "") {
        const div = document.createElement("div"); div.className = cls; this.append(div); return div;
      };
      HTMLElement.prototype.createEl = function (tag, opts = {}) {
        const el = document.createElement(tag);
        if (opts.cls) el.className = opts.cls;
        if (opts.text !== undefined) el.textContent = opts.text;
        for (const [k, v] of Object.entries(opts.attr || {})) if (v != null) el.setAttribute(k, String(v));
        this.append(el);
        return el;
      };
      HTMLElement.prototype.createSpan = function (opts = {}) { return this.createEl("span", opts); };

      let windowMouseDownCalls = 0;
      window.addEventListener("mousedown", () => { windowMouseDownCalls++; });

      const root = document.getElementById("root");
      const app = { isMobile: true, workspace: { getActiveViewOfType: () => null } };
      const plugin = { app, settings: { navMode: "click", translateEnabled: false }, _dataDisposed: false };
      const host = new window.__cr.V3MobileReaderModal(app, plugin, null, "book-1");
      host.contentEl = root;
      host.containerEl = root;
      host._v3Token = 1;
      host._v3Session = { currentGeneration: 1, isCurrent: () => true };
      host._v3BookId = "book-1";
      host._v3Mobile = true;
      host._v3Sections = [];
      host._buildDOM();
      host.pager.builtWidth = host.areaEl.clientWidth;
      host.pager.builtHeight = host.areaEl.clientHeight;
      let repaginateCalls = 0;
      host._repaginate = async () => {
        repaginateCalls++;
        host.pager.builtWidth = host.areaEl.clientWidth;
        host.pager.builtHeight = host.areaEl.clientHeight;
      };

      const flow = document.createElement("div");
      flow.className = "obe-flow";
      flow.textContent = "LONG-003 spring prose sample";
      host.areaEl.append(flow);
      host.pager.flow = flow;

      const installMobileResize = new Function(
        "reader", "session", "isCurrentOpening", "ownsToken", "trackV3ReaderLoadingLayout", "invokeV3UiAction", "readerContentReady", "Platform",
        `let failureSite = "";\n${setupSnippet}`,
      );
      installMobileResize(
        host,
        host._v3Session,
        () => true,
        () => true,
        () => {},
        (fn) => fn(),
        () => true,
        { isAndroidApp: true },
      );

      // Show popup on a new live selection and tap More with mousedown + click.
      const anchorRect = new DOMRect(90, 200, 140, 24);
      host._mobileHlPopupRect = anchorRect;
      window.__cr.renderMobileHighlightPopup(host, "root", { text: "LONG-003", pending: { text: "LONG-003" } });
      host.hlPopup.classList.add("obe-hl-popup-on");
      window.__cr.positionHighlightPopup(host, anchorRect, 230, 46);
      const moreBtn = host.hlPopup.querySelector('button[aria-label="More"]');
      moreBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      moreBtn.click();

      // Simulate OS/host height shrink while the expanded More menu is visible.
      host.areaEl.style.height = "480px";
      await new Promise((r) => setTimeout(r, 260));
      const repaginateDuringPopup = repaginateCalls;
      const deferredFlagDuringPopup = Boolean(host._v3DeferredPopupResize);
      const stillMoreDuringPopup = host.hlPopup.dataset.obeHlPopupLevel === "more"
        && Boolean(host.hlPopup.querySelector(".obe-hl-mobile-panel-more"))
        && host.hlPopup.classList.contains("obe-hl-popup-on");
      const moreLabels = Array.from(host.hlPopup.querySelectorAll(".obe-hl-mobile-action-label"), (el) => el.textContent);

      // Closing the popup triggers the deferred resize cleanly.
      host._hideHlPopup();
      await new Promise((r) => setTimeout(r, 260));
      return {
        windowMouseDownCalls,
        repaginateDuringPopup,
        deferredFlagDuringPopup,
        stillMoreDuringPopup,
        moreLabels,
        repaginateAfterClose: repaginateCalls,
        deferredFlagAfterClose: Boolean(host._v3DeferredPopupResize),
      };
    }, resizeSetupCode);

    assert.equal(res.windowMouseDownCalls, 0);
    assert.equal(res.repaginateDuringPopup, 0);
    assert.equal(res.deferredFlagDuringPopup, true);
    assert.equal(res.stillMoreDuringPopup, true);
    assert.ok(res.moreLabels.includes("Copy text") && res.moreLabels.includes("Copy as quote"));
    assert.equal(res.repaginateAfterClose, 1);
    assert.equal(res.deferredFlagAfterClose, false);
  } finally {
    await browser.close();
  }
});
