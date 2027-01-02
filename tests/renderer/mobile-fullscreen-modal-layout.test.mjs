import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import JSZip from "jszip";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const rootPath = fileURLToPath(root);
const styles = await readFile(new URL("styles.css", root), "utf8");
const f1Epub = await readFile(new URL("../fixtures/F1-MixedText.epub", import.meta.url));
const zip = await JSZip.loadAsync(f1Epub);
const f1Xhtml = await zip.file("OEBPS/text.xhtml").async("string");
const headingMatch = f1Xhtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
const paragraphMatches = [...f1Xhtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)];
const f1Sections = [{
  sourceHref: "OEBPS/text.xhtml",
  epubPresentation: { primary: true },
  nodes: [
    ...(headingMatch ? [{ kind: "element", tag: "h1", children: [{ kind: "text", text: headingMatch[1].replace(/<[^>]+>/g, "") }] }] : []),
    ...paragraphMatches.map((m) => ({
      kind: "element",
      tag: "p",
      epubPresentation: { prose: true },
      children: [{ kind: "text", text: m[1].replace(/<[^>]+>/g, "") }],
    })),
  ],
}];

const { outputFiles: [{ text: harness }] } = await build({
  bundle: true,
  write: false,
  stdin: {
    resolveDir: rootPath,
    contents: `import { createReaderUi } from "./src/reader-ui";
      import { Paginator } from "./src/reader-layout/paginator";
      window.createFieldUi = createReaderUi;
      window.createPager = () => new Paginator();`,
  },
  plugins: [{
    name: "stub-obsidian",
    setup(b) {
      b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: "export const Platform = { isMobile: true, isPhone: true, isTablet: false }; export function setIcon() {}",
        loader: "js",
      }));
    },
  }],
});

test("mobile fullscreen reader modal fills viewport and paints F1 EPUB prose under Obsidian Mobile modal defaults", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    // Match the Android emulator 720x1280 (320dpi => 360x640 CSS px) host geometry
    const page = await browser.newPage({
      viewport: { width: 360, height: 640 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
      <style>
        html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
        body { background: #f2f3f5; --background-primary: #fff; --background-secondary: #eee; --text-normal: #222; --text-muted: #666; --interactive-accent: #6046bf; --background-modifier-border: #ddd; }
        /* Simulate Obsidian 1.15.1 Mobile centered card defaults for .modal-container / .modal */
        .is-mobile .modal-container {
          position: fixed; inset: 0; z-index: 100;
          display: flex; align-items: center; justify-content: center;
          padding: 24px; background: rgba(0, 0, 0, 0.35);
        }
        .is-mobile .modal {
          width: auto; height: auto; max-width: 90vw; max-height: 80vh;
          border-radius: 20px; transform: translateY(12px);
          box-shadow: 0 8px 32px rgba(0, 0, 0, 0.2); background: var(--background-primary);
        }
        .is-mobile .modal-header { min-height: 44px; padding: 8px 16px; }
        .is-mobile .modal-close-button { position: absolute; top: 12px; right: 12px; width: 36px; height: 36px; }
      </style>
    </head>
    <body class="is-mobile is-phone">
      <div class="modal-container obe-fullscreen-container">
        <div class="modal-bg"></div>
        <div class="modal obe-fullscreen-modal obe-v3-reader-modal">
          <div class="modal-header"><div class="modal-title"></div><button class="modal-close-button" aria-label="Close">×</button></div>
          <div class="modal-content obe-fullscreen-content obe-reader-v2">
            <div class="obe-area obe-marea"></div>
          </div>
        </div>
      </div>
    </body></html>`);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: harness });

    const state = await page.evaluate(async (sections) => {
      const modal = document.querySelector(".modal.obe-fullscreen-modal");
      const content = document.querySelector(".modal-content.obe-fullscreen-content");
      const area = document.querySelector(".obe-area");
      const pager = window.createPager();
      await pager.build(area, sections, {
        fontFamily: "serif",
        fontSize: 18,
        lineHeight: 1.6,
        pageTurnAnimation: true,
        textAlign: "left",
        firstLineIndent: "none",
        readMode: "pages",
        columns: "1",
      }, 0);

      const modalRect = modal.getBoundingClientRect();
      const modalStyle = getComputedStyle(modal);
      const contentRect = content.getBoundingClientRect();
      const areaRect = area.getBoundingClientRect();
      const closeDisplay = getComputedStyle(document.querySelector(".modal-close-button")).display;
      const heading = pager.flow.querySelector("h1");
      const headingRect = heading.getBoundingClientRect();
      const clipRect = pager.clip.getBoundingClientRect();

      const nativeControl = (parent, cls, label) => {
        const button = document.createElement("button");
        button.className = cls;
        button.setAttribute("aria-label", label);
        parent.append(button);
        return getComputedStyle(button).display;
      };
      const chrome = {
        close: nativeControl(modal, "modal-header-button", "Close"),
        custom: nativeControl(modal, "modal-header-button", "Other tool"),
        inner: nativeControl(content, "modal-close-button", "Close"),
        unrelated: nativeControl(document.body, "modal-close-button", "Close"),
      };
      return {
        chrome,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        modal: {
          left: modalRect.left,
          top: modalRect.top,
          width: modalRect.width,
          height: modalRect.height,
          borderRadius: modalStyle.borderTopLeftRadius,
        },
        content: { width: contentRect.width, height: contentRect.height },
        area: { width: areaRect.width, height: areaRect.height },
        closeDisplay,
        totalSpreads: pager.total,
        headingText: heading.textContent,
        headingVisible: headingRect.width > 0 && headingRect.height > 0
          && headingRect.left >= clipRect.left && headingRect.right <= clipRect.right
          && headingRect.top >= clipRect.top && headingRect.bottom <= clipRect.bottom,
      };
    }, f1Sections);

    assert.equal(state.modal.left, 0, JSON.stringify(state));
    assert.equal(state.modal.top, 0, JSON.stringify(state));
    assert.equal(state.modal.width, state.viewport.width, JSON.stringify(state));
    assert.equal(state.modal.height, state.viewport.height, JSON.stringify(state));
    assert.equal(state.modal.borderRadius, "0px", JSON.stringify(state));
    assert.equal(state.content.height, state.viewport.height, JSON.stringify(state));
    assert.ok(state.area.height >= 450, `reader area collapsed: ${JSON.stringify(state)}`);
    assert.equal(state.closeDisplay, "none", "native modal-close-button must be hidden");
    assert.equal(state.chrome.close, "none");
    for (const owner of ["custom", "inner", "unrelated"]) {
      assert.notEqual(state.chrome[owner], "none", owner);
    }
    assert.ok(state.totalSpreads > 1 && state.totalSpreads < 80, `unexpected collapsed page count: ${state.totalSpreads}`);
    assert.match(state.headingText, /MIXED-START/);
    assert.equal(state.headingVisible, true, `F1 heading must be visible inside clip: ${JSON.stringify(state)}`);

    // In headless Chromium vh and dvh normally coincide. Make only the fallback
    // taller to model expanded browser chrome without changing the cascade.
    const fallback = styles.replace(/block-size:\s*100vh;/g, "block-size: 120vh;");
    assert.notEqual(fallback, styles);
    await page.addStyleTag({ content: fallback });
    assert.equal(await page.locator(".modal.obe-fullscreen-modal").evaluate(el => el.offsetHeight),
      state.viewport.height, "the dynamic viewport must win inside the real fullscreen container");
  } finally {
    await browser.close();
  }
});

test("UI-M01 keeps host close controls off the mobile page without disabling other dialogs", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    });
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        body { margin:0; --safe-area-inset-top:24px }
        .host-x { position:absolute; top:12px; right:12px; width:44px; height:44px; z-index:999 }
      </style>
      <body class="is-mobile is-phone">
        <div class="modal-container obe-fullscreen-container">
          <div class="modal obe-fullscreen-modal obe-v3-reader-modal">
            <div class="modal-header-button host-x">×</div>
            <div class="modal-content obe-fullscreen-content">
              <div class="obe-area"></div><span id="title"></span><span id="page"></span><span id="pct"></span>
            </div>
            <button class="modal-header-button keep" aria-label="Other tool">?</button>
          </div>
        </div>
        <div class="modal-container"><button class="modal-header-button keep">×</button></div>
      </body>`);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: harness });
    await page.evaluate(() => {
      const root = document.querySelector(".obe-fullscreen-content");
      window.closes = 0;
      window.reader = window.createFieldUi({
        root, area: root.querySelector(".obe-area"), title: root.querySelector("#title"),
        page: root.querySelector("#page"), percent: root.querySelector("#pct"),
        actions: [], uiText: key => key, icon: () => {}, isCurrent: () => true,
        getPosition: () => ({ current: 1, total: 33, scrollMode: false }),
        onObjectClick: () => false, isProgrammaticScroll: () => false, onSelectionGesture: () => {},
        clearSelection: () => {}, navigate: () => {}, requestClose: () => { window.closes++; },
      });
      root.insertAdjacentHTML("beforeend", '<div class="modal-container"><button class="modal-close-button keep">×</button></div>');
    });
    const visible = selector => page.locator(selector).evaluateAll(nodes =>
      nodes.filter(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible").length);
    for (const size of [{ width: 360, height: 640 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      for (const shown of [true, false]) {
        await page.evaluate(value => window.reader.setVisible(value), shown);
        assert.equal(await visible(".host-x"), 0, "host X must not float over the page");
        assert.equal(await visible(".obe-reader-close"), Number(shown));
        assert.equal(await visible(".keep"), 3, "custom and other modal buttons remain available");
      }
      // A host can remount an icon inside an action wrapper after the modal opens.
      await page.evaluate(() => {
        document.querySelector(".host-x").remove();
        document.querySelector(".obe-fullscreen-modal").insertAdjacentHTML("afterbegin",
          '<div class="modal-header-buttons"><button class="modal-header-button host-x" aria-label="Fermer"><svg class="svg-icon lucide-x"></svg></button></div>');
      });
      assert.equal(await visible(".host-x"), 0);
      const icon = page.locator(".host-x svg");
      await icon.evaluate(el => el.classList.replace("lucide-x", "lucide-info"));
      assert.equal(await visible(".host-x"), 1, "reusing the button for another action restores it");
      await icon.evaluate(el => el.classList.replace("lucide-info", "lucide-x"));
      assert.equal(await visible(".host-x"), 0);
    }
    await page.evaluate(() => window.reader.setVisible(true));
    await page.locator(".obe-reader-close").tap({ timeout: 3000 });
    assert.equal(await page.evaluate(() => window.closes), 1);
    await page.evaluate(() => window.reader.dispose());
    assert.equal(await page.locator("[data-obe-close-icon]").count(), 0, "release native chrome on disposal");
  } finally {
    await browser.close();
  }
});

test("desktop EPUB prose allows drag selection across paged and scroll modes under body user-select: none", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
      <body style="margin:0;width:100vw;height:100vh;overflow:hidden;user-select:none;-webkit-user-select:none;--obe-bg:#fff;--obe-text:#222;--obe-border:#ddd;--obe-accent:#6046bf;">
        <div class="workspace-leaf-content obe-reader-host-surface" style="width:100%;height:100%;display:flex;flex-direction:column;">
          <div class="view-content obe-view obe-reader-v2" data-obe-chrome="hidden" style="position:relative;flex:1 1 auto;display:flex;flex-direction:column;width:100%;height:100%;">
            <div class="obe-area" style="flex:1 1 auto;min-height:0;display:flex;"></div>
          </div>
        </div>
      </body></html>`);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: harness });

    for (const readMode of ["pages", "scroll"]) {
      await page.evaluate(async ({ sections, mode }) => {
        const area = document.querySelector(".obe-area");
        area.classList.remove("obe-veiled");
        window.getSelection()?.removeAllRanges();
        const pager = window.__dragPager = window.createPager();
        await pager.build(area, sections, {
          fontFamily: "serif",
          fontSize: 18,
          lineHeight: 1.6,
          pageTurnAnimation: false,
          textAlign: "left",
          firstLineIndent: "none",
          readMode: mode,
          columns: mode === "pages" ? "2" : "1",
        }, 0);
      }, { sections: f1Sections, mode: readMode });

      const metrics = await page.evaluate(() => {
        const p = document.querySelector(".obe-flow p");
        const cs = getComputedStyle(p);
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        let targetNode = null;
        while (walker.nextNode()) {
          if (walker.currentNode.textContent.includes("LONG-003")) {
            targetNode = walker.currentNode;
            break;
          }
        }
        const offset = targetNode.textContent.indexOf("LONG-003");
        const range = document.createRange();
        range.setStart(targetNode, offset);
        range.setEnd(targetNode, offset + "LONG-003".length);
        const rect = range.getClientRects()[0] || range.getBoundingClientRect();
        return {
          userSelect: cs.userSelect,
          from: { x: rect.left + 1, y: rect.top + rect.height / 2 },
          to: { x: rect.right + 2, y: rect.top + rect.height / 2 },
        };
      });
      assert.equal(metrics.userSelect, "text", `${readMode} prose must override body user-select: none`);

      await page.mouse.move(metrics.from.x, metrics.from.y);
      await page.mouse.down();
      await page.mouse.move(metrics.to.x, metrics.to.y, { steps: 16 });
      await page.mouse.up();

      const selected = await page.evaluate(() => window.getSelection()?.toString() || "");
      assert.ok(selected.includes("LONG-003"), `${readMode} mouse drag must select EPUB text, got: ${JSON.stringify(selected)}`);
    }

    const veiledSelect = await page.evaluate(() => {
      const area = document.querySelector(".obe-area");
      area.classList.add("obe-veiled");
      return getComputedStyle(area.querySelector(".obe-flow")).userSelect;
    });
    assert.equal(veiledSelect, "none", "veiled .obe-flow must remain non-selectable");
  } finally {
    await browser.close();
  }
});
