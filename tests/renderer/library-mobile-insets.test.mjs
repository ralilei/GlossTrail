import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
let browser, javascript, styles;
before(async () => {
  const compiled = await build({ stdin: { contents: `import { mountLibraryMobileInsets } from "./src/library-mobile-insets";
    import { createHomeLibraryVaultDrawer } from "./src/home-library-vault-drawer";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    window.mountInsets = mountLibraryMobileInsets; window.mountVaultDrawer = createHomeLibraryVaultDrawer;
    window.makeSurfaceHost = createLibrarySurfaceHostFixture;`, resolveDir: root, loader: "ts", sourcefile: "library-mobile-insets-fixture.ts" },
    bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});
after(async () => { await browser?.close(); });

async function mount(width, height, toolbar = true) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, isMobile: toolbar, hasTouch: toolbar });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${styles}</style><style>
    html,body{width:100%;height:100%;margin:0;overflow:hidden}
    #frame{position:fixed;inset:0}
    .obe-home-library{position:absolute;inset:0;width:auto;height:auto}
    .obe-home-library-mobile{--safe-area-inset-bottom:34px}
    .modal-container.obe-g2-library-sheet-host{display:grid;align-items:end;z-index:100}
    .modal-header{flex:none;min-width:0}
    .obe-home-library-scroll{flex:1;min-height:0;overflow:auto}
    .obe-home-library-page{min-height:1400px;padding-bottom:40px}
    .obe-home-library-undo-host{inset-inline:16px}
    .fixture-undo{height:44px;width:220px;background:#ddd}
    #host-toolbar{position:fixed;z-index:50;left:0;right:0;bottom:0;height:72px;background:#555}
    </style><div id="frame"><section class="obe-home-library${toolbar ? " obe-home-library-mobile" : ""}" id="host" data-layout="${width < 600 ? "compact" : "wide"}"><div class="obe-home-library-scroll"><div class="obe-home-library-page">long library fixture</div></div><div class="obe-home-library-undo-host" id="undo"><div class="fixture-undo"></div></div></section>${toolbar ? '<div id="host-toolbar" class="mobile-navbar"></div>' : ""}</div>`);
  await page.addScriptTag({ content: javascript });
  return page;
}
async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

describe("Home/Library actual bottom-toolbar geometry", { concurrency: false }, () => {
  it("reserves measured overlap for scroll end and places removal undo above the real mobile toolbar", async () => {
    const page = await mount(390, 844);
    try {
      await page.evaluate(() => {
        document.querySelector("#undo").hidden = false;
        const root = document.querySelector("#host");
        window.insets = window.mountInsets(root);
        window.surfaces = window.makeSurfaceHost(root, true);
        window.drawer = window.mountVaultDrawer({ root, surfaceHost:window.surfaces.surfaceHost, uiText: key => key, isCurrent: () => true,
          scan: async () => ({ status: "complete", rows: [], issues: [] }), importFile: async () => ({ status: "imported" }), onClose: () => {} });
        window.drawer.open(null);
      });
      await settle(page);
      const measured = await page.evaluate(() => {
        const host = document.querySelector("#host"), bar = document.querySelector("#host-toolbar"), undo = document.querySelector("#undo");
        const rootRect = host.getBoundingClientRect(), barRect = bar.getBoundingClientRect(), undoRect = undo.getBoundingClientRect();
        const drawer = document.querySelector('.modal-container[data-library-panel="vault"]');
        const footer = drawer.querySelector(".obe-home-library-vault-footer"), footerRect = footer.getBoundingClientRect();
        const action = footer.querySelector('[data-action="vault-import-selected"]').getBoundingClientRect();
        const hit = document.elementFromPoint(action.left + action.width / 2, action.top + action.height / 2);
        return { inset: parseFloat(getComputedStyle(host).getPropertyValue("--obe-home-library-host-bottom-inset")),
          scrollPadding: parseFloat(getComputedStyle(host.querySelector(".obe-home-library-scroll")).paddingBottom),
          drawerFooterPadding: parseFloat(getComputedStyle(footer).paddingBottom), actionInOverlay: drawer.contains(hit),
          footerBottom: footerRect.bottom, viewportBottom: innerHeight,
          undoBottom: undoRect.bottom, hostBottom: rootRect.bottom, toolbarTop: barRect.top };
      });
      assert.equal(measured.inset, 72);
      assert.equal(measured.scrollPadding, 72);
      assert.equal(measured.drawerFooterPadding, 12, "the native sheet keeps its design gutter independently of the covered toolbar");
      assert.ok(measured.footerBottom <= measured.viewportBottom + 1 && measured.actionInOverlay,
        `the native drawer footer stays reachable above the toolbar's layer: ${JSON.stringify(measured)}`);
      assert.ok(Math.abs(measured.undoBottom - measured.toolbarTop) <= 1, "Undo should sit above, not under, the measured toolbar");

      await page.locator("#host-toolbar").evaluate(node => { node.style.height = "92px"; });
      await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector("#host")).getPropertyValue("--obe-home-library-host-bottom-inset")) === 92);
      const updated = await page.evaluate(() => ({ toolbarTop: document.querySelector("#host-toolbar").getBoundingClientRect().top,
        undoBottom: document.querySelector("#undo").getBoundingClientRect().bottom }));
      assert.ok(Math.abs(updated.undoBottom - updated.toolbarTop) <= 1, "Undo should track a resized host toolbar");

      // A keyboard-like viewport shrink and browser page-scale change both trigger
      // fresh geometry reads; no cached mobile height is carried across either.
      await page.setViewportSize({ width: 390, height: 500 });
      await page.waitForFunction(() => Math.abs(document.querySelector("#host").getBoundingClientRect().bottom
        - document.querySelector("#host-toolbar").getBoundingClientRect().bottom) <= 1);
      const viewportInset = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#host")).getPropertyValue("--obe-home-library-host-bottom-inset")));
      assert.equal(viewportInset, 92);
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.35 });
      await settle(page);
      const scaled = await page.evaluate(() => {
        const host = document.querySelector("#host"), bar = document.querySelector("#host-toolbar");
        const rootRect = host.getBoundingClientRect(), barRect = bar.getBoundingClientRect(), viewport = window.visualViewport;
        const bottom = viewport.offsetTop + viewport.height;
        const nearVisibleBottom = barRect.top < bottom && barRect.bottom >= bottom - 36;
        return { inset: parseFloat(getComputedStyle(host).getPropertyValue("--obe-home-library-host-bottom-inset")),
          expected: nearVisibleBottom ? Math.max(0, rootRect.bottom - Math.max(rootRect.top, barRect.top)) : 0 };
      });
      assert.equal(scaled.inset, scaled.expected, "the CSS inset should match the current visible post-zoom geometry");
      await session.detach();
      await page.evaluate(() => { window.drawer.dispose(); window.surfaces.dispose(); window.insets.dispose(); });
    } finally { await page.close(); }
  });

  it("keeps desktop layout unchanged when the host has no mobile toolbar", async () => {
    const page = await mount(1200, 900, false);
    try {
      await page.evaluate(() => {
        document.querySelector("#undo").hidden = false;
        window.insets = window.mountInsets(document.querySelector("#host"));
      });
      await settle(page);
      const state = await page.evaluate(() => ({
        inset: getComputedStyle(document.querySelector("#host")).getPropertyValue("--obe-home-library-host-bottom-inset"),
        scrollPadding: parseFloat(getComputedStyle(document.querySelector(".obe-home-library-scroll")).paddingBottom),
        undoOffset: document.querySelector("#host").getBoundingClientRect().bottom - document.querySelector("#undo").getBoundingClientRect().bottom,
      }));
      assert.equal(state.inset, "0px");
      assert.equal(state.scrollPadding, 0);
      assert.equal(state.undoOffset, 16);
      await page.evaluate(() => window.insets.dispose());
    } finally { await page.close(); }
  });

  it("uses the visual viewport when the mobile toolbar sits above an onscreen keyboard", async () => {
    const page = await mount(390, 844);
    try {
      await page.evaluate(() => {
        document.querySelector("#undo").hidden = false;
        const bar = document.querySelector("#host-toolbar");
        bar.className = "mobile-toolbar";
        bar.style.bottom = "244px";
        const second = document.createElement("div");
        second.className = "mobile-navbar";
        second.style.cssText = "position:fixed;left:0;right:0;bottom:244px;height:50px;background:#777";
        document.body.append(second);
        const viewport = new EventTarget();
        Object.assign(viewport, { offsetTop: 0, height: 600, scale: 1 });
        Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
        window.fixtureVisualViewport = viewport;
        window.insets = window.mountInsets(document.querySelector("#host"));
      });
      await settle(page);
      const first = await page.evaluate(() => ({
        inset: parseFloat(getComputedStyle(document.querySelector("#host")).getPropertyValue("--obe-home-library-host-bottom-inset")),
        top: document.querySelector("#host-toolbar").getBoundingClientRect().top,
        bottom: document.querySelector("#host-toolbar").getBoundingClientRect().bottom,
        rootBottom: document.querySelector("#host").getBoundingClientRect().bottom,
        undoBottom: document.querySelector("#undo").getBoundingClientRect().bottom,
      }));
      assert.equal(first.bottom, 600);
      assert.equal(first.inset, first.rootBottom - first.top);
      assert.equal(first.undoBottom, first.top);

      await page.evaluate(() => {
        const bar = document.querySelector("#host-toolbar");
        bar.style.bottom = "344px";
        window.fixtureVisualViewport.height = 500;
        window.fixtureVisualViewport.dispatchEvent(new Event("resize"));
      });
      await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector("#host")).getPropertyValue("--obe-home-library-host-bottom-inset")) === 416);
      await page.evaluate(() => window.insets.dispose());
    } finally { await page.close(); }
  });
});
