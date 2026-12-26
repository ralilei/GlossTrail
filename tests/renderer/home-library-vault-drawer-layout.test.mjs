import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
let browser, javascript, styles, browserLaunchError;
before(async () => {
  const compiled = await build({ stdin: { contents: `import { createHomeLibraryVaultDrawer } from "./src/home-library-vault-drawer";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    const rows = Array.from({length:18}, (_, index) => ({ kind:"file", key:"row-"+index, title:"Book "+index,
      paths:["Outside/Book-"+index+".epub"], sha256:String(index).padStart(64,"a"), byteSize:32 }));
    window.openVaultDrawer = (root, mobile, count) => {
      let available = rows.slice(0, count);
      window.removeLastVaultSource = () => { available = available.slice(0,-1); window.drawer.refresh(); };
      const surfaces = createLibrarySurfaceHostFixture(root, mobile);
      const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost:surfaces.surfaceHost, uiText:(key, ...args) => key.replace(/\\{(\\d+)\\}/g, (_, index) => String(args[Number(index)])),
        isCurrent:() => true, scan:async () => ({status:"complete", rows:available, issues:[]}), importFile:async (row) => { (window.imported ||= []).push(row.key); return true; }, onClose:() => {} });
      drawer.open(null); return {drawer, surfaces};
    };`,
  resolveDir: root, loader: "ts", sourcefile: "home-library-vault-layout-fixture.ts" }, bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  } catch (error) { browserLaunchError = error; }
});
after(async () => { await browser?.close(); });

async function mount({ mobile = false, count = 18 } = {}) {
  const width = mobile ? 393 : 340, height = 700;
  const page = await browser.newPage({ viewport: mobile ? { width, height: 780 } : { width: 1400, height: 900 }, isMobile: mobile, hasTouch: mobile });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${styles}</style><style>
    body{margin:0;font:15px/1.5 system-ui,sans-serif;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #host{position:absolute;left:${mobile ? 0 : 80}px;top:${mobile ? 0 : 80}px;width:${width}px;height:${height}px;--obe-ui:#fff;--obe-bg:#f5f5f5;--obe-text:#222;--obe-muted:#666;--obe-border:#ccc;--obe-accent:#6046bf}
    .modal-container{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.16)}
    .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
    .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
    .modal-container.obe-g2-library-sheet-host{display:grid;align-items:end;padding:0}
    </style><main id="host" class="obe-home-library${mobile ? " obe-home-library-mobile" : ""}"></main>`);
  if (mobile) await page.locator("body").evaluate(node => node.classList.add("is-mobile"));
  await page.addScriptTag({ content: javascript });
  await page.evaluate(({mobile, count}) => { const result=window.openVaultDrawer(document.querySelector("#host"),mobile,count); window.drawer=result.drawer; window.surfaceFixture=result.surfaces; }, {mobile, count});
  await page.locator(".obe-home-library-vault-candidate").last().waitFor({ state: "visible" });
  return page;
}

describe("Vault drawer platform layout in Chromium", { concurrency: false }, () => {
  it("uses the Obsidian Modal host for a desktop Vault window and scrolls its candidate list", async t => {
    if (browserLaunchError) { t.skip(`Chromium runtime unavailable: ${browserLaunchError.message}`); return; }
    const page = await mount();
    try {
      const geometry = await page.locator('.modal-container.obe-library-native-host[data-library-panel="vault"] .modal.obe-library-native-modal').evaluate(dialog => {
        const box = dialog.getBoundingClientRect(), viewport = {width:innerWidth,height:innerHeight};
        const content = dialog.querySelector(".obe-home-library-vault-scroll");
        return { left:box.left, right:box.right, top:box.top, bottom:box.bottom, width:box.width, height:box.height,
          viewportWidth:viewport.width, viewportHeight:viewport.height,
          componentWidth:document.querySelector("#host").getBoundingClientRect().width,
          scrolls:content.scrollHeight > content.clientHeight };
      });
      assert.equal(geometry.componentWidth, 340, "the Library is hosted in the synthetic narrow desktop leaf");
      assert.ok(geometry.width > 0 && geometry.width <= 640, `the SDK Modal uses the Vault desktop width cap: ${JSON.stringify(geometry)}`);
      assert.ok(Math.abs((geometry.left + geometry.right) / 2 - geometry.viewportWidth / 2) <= 1,
        `the native Modal is centered in the app viewport, not positioned as a leaf-local overlay: ${JSON.stringify(geometry)}`);
      for (const [edge, margin] of [["left",geometry.left],["right",geometry.viewportWidth-geometry.right],
        ["top",geometry.top],["bottom",geometry.viewportHeight-geometry.bottom]])
        assert.ok(margin >= 15, `desktop Vault Modal keeps a 16px ${edge} margin: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.scrolls, true, "the long candidate list scrolls inside the native panel");
    } finally { await page.close(); }
  });

  it("RF-02 keeps the old submit coordinates on the action when a selected source disappears", async t => {
    if (browserLaunchError) { t.skip(`Chromium runtime unavailable: ${browserLaunchError.message}`); return; }
    const page = await mount({ count:2 });
    try {
      const boxes = page.locator('input[data-action="vault-select"]');
      await boxes.nth(0).check(); await boxes.nth(1).check();
      const submit = page.locator('[data-action="vault-import-selected"]');
      const before = await submit.boundingBox(); assert.ok(before);
      await page.evaluate(async () => { window.removeLastVaultSource(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
      const point = { x:before.x + before.width / 2, y:before.y + before.height / 2 };
      assert.equal(await page.evaluate(({x,y}) => document.elementFromPoint(x,y)?.closest('button')?.dataset.action, point), 'vault-import-selected');
      assert.equal(await page.evaluate(() => window.drawer.isOpen), true);
      assert.deepEqual(await page.evaluate(() => window.imported ?? []), []);
    } finally { await page.close(); }
  });

  it("keeps Android Vault import above system navigation and counts viewport clipping once", async t => {
    if (browserLaunchError) { t.skip(`Chromium runtime unavailable: ${browserLaunchError.message}`); return; }
    const page = await mount({ mobile:true, count:1 });
    try {
      await page.evaluate(() => {
        document.querySelector("#host").style.cssText = "width:100%;height:100%";
        document.body.classList.add("is-android");
        // Three-button navigation can cover the WebView without changing its viewport.
        const bar = document.createElement("div");
        bar.id = "system-navigation";
        bar.style.cssText = "position:fixed;inset:auto 0 0;height:48px;z-index:9999";
        document.body.append(bar);
      });
      await page.setViewportSize({ width:360, height:640 });
      const submit = page.locator('[data-action="vault-import-selected"]');
      const checkbox = page.locator('input[data-action="vault-select"]');
      await checkbox.check();
      async function checkGap(expected) {
        const bounds = await submit.boundingBox();
        const bar = await page.locator("#system-navigation").boundingBox();
        assert.ok(bounds.height >= 44 && bounds.y + bounds.height <= bar.y,
          `Import ends at ${bounds.y + bounds.height}, system navigation starts at ${bar.y}`);
        assert.ok(Math.abs(page.viewportSize().height - bounds.y - bounds.height - expected) < 1,
          `Expected a ${expected}px bottom gap, got ${page.viewportSize().height - bounds.y - bounds.height}px`);
      }
      await checkGap(60);
      await page.evaluate(() => document.body.style.setProperty("--safe-area-inset-bottom", "64px"));
      await checkGap(76);
      // A resized visual viewport already excludes the keyboard.
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, "height", { configurable:true, value:400 });
        visualViewport.dispatchEvent(new Event("resize"));
      });
      await page.waitForFunction(() => document.querySelector('[data-viewport-inset-bottom]'), null, { timeout:3000 });
      await checkGap(252);
      await page.evaluate(() => {
        document.body.style.removeProperty("--safe-area-inset-bottom");
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      await page.waitForFunction(() => !document.querySelector('[data-viewport-inset-bottom]'), null, { timeout:3000 });
      for (const height of [360, 320]) {
        await page.setViewportSize({ width:640, height });
        await checkGap(60);
        assert.ok((await page.locator(".obe-home-library-vault-scroll").boundingBox()).height >= 44);
      }
      await page.setViewportSize({ width:360, height:640 });
      await checkGap(60);
      assert.equal(await checkbox.isChecked(), true);
      const box = await submit.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForFunction(() => window.imported?.length, null, { timeout:3000 });
      assert.deepEqual(await page.evaluate(() => window.imported), ["row-0"]);
    } finally { await page.close(); }
  });

  it("uses the native mobile bottom sheet rather than a Library leaf overlay", async t => {
    if (browserLaunchError) { t.skip(`Chromium runtime unavailable: ${browserLaunchError.message}`); return; }
    const page = await mount({ mobile:true });
    try {
      const geometry = await page.locator('.modal-container.obe-library-native-host[data-library-panel="vault"] .modal.obe-library-native-modal').evaluate(dialog => {
        const box = dialog.getBoundingClientRect(), style = getComputedStyle(dialog);
        const content = dialog.querySelector(".obe-home-library-vault-scroll");
        return { left:box.left, right:box.right, top:box.top, bottom:box.bottom, width:box.width,height:box.height,
          viewportWidth:innerWidth,viewportHeight:innerHeight,topLeft:style.borderTopLeftRadius,topRight:style.borderTopRightRadius,
          bottomLeft:style.borderBottomLeftRadius,bottomRight:style.borderBottomRightRadius,
          hostClass:dialog.closest(".modal-container")?.classList.contains("obe-g2-library-sheet-host"),
          mobile:document.querySelector("#host").classList.contains("obe-home-library-mobile"),
          scrolls:content.scrollHeight > content.clientHeight };
      });
      assert.equal(geometry.mobile, true, "platform comes from the explicit host option, not the viewport width");
      assert.equal(geometry.hostClass, true, "the host uses Obsidian's native mobile sheet container");
      assert.ok(Math.abs(geometry.bottom-geometry.viewportHeight)<=1, `sheet is docked to the host viewport: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.left, 0); assert.equal(geometry.right, geometry.viewportWidth);
      assert.equal(geometry.topLeft, "22px"); assert.equal(geometry.topRight, "22px");
      assert.equal(geometry.bottomLeft, "0px"); assert.equal(geometry.bottomRight, "0px");
      assert.equal(geometry.scrolls, true);
      assert.equal(await page.locator('[data-action="vault-hide-keyboard"]').count(),0,
        "the native panel does not add a separate keyboard button");
    } finally { await page.close(); }
  });
});
