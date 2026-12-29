import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

let browser, javascript, styles, launchError;
before(async () => {
  const compiled = await build({ stdin: { contents: `
    import { createHomeLibraryUi } from "./src/home-library-ui";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    import { mountLibraryMobileInsets } from "./src/library-mobile-insets";
    const ready = value => ({ status: "ready", value });
    const books = Array.from({length:20}, (_, i) => ({ bookId: "book-"+i, title: "Fixture book "+i, authors: [],
      libraryMembership: ready("active"), reading: ready({hasHistory: i === 0, hasResume: i === 0, progress: i === 0 ? 0.2 : undefined}),
      intent: ready({wanted:false,completed:false}), source: ready("available"), notes: ready({highlights:1,withNotes:1}) }));
    const rows = books.map((book, index) => ({ kind: "file", title: book.title, key: book.bookId,
      paths: ["Books/Fixture-"+index+".epub"], sha256: String(index).padStart(64,"a"), byteSize: 32 }));
    window.vv = Object.assign(new EventTarget(), { offsetLeft:0, offsetTop:0, width:760, height:420 });
    Object.defineProperty(window, "visualViewport", { configurable:true, value:window.vv });
    window.changeVv = (offsetTop, height) => { Object.assign(window.vv, { offsetTop, height }); window.vv.dispatchEvent(new Event("resize")); };
    window.mount = () => {
      window.opens = 0; window.imports = 0; window.toolbarTaps = 0;
      document.querySelector("#toolbar").addEventListener("click", () => window.toolbarTaps++);
      const root=document.querySelector("#leaf"), surfaces=createLibrarySurfaceHostFixture(root,true);
      window.surfaceFixture=surfaces;
      const ui = createHomeLibraryUi({ root, surfaceHost:surfaces.surfaceHost, mobile:true, uiText:key=>key, isCurrent:()=>true,
        snapshot:{workspaceKey:"fixture",status:"ready",books}, scanNotImported:async()=>({status:"complete",rows,issues:[]}),
        onImportNotImported:async()=>{window.imports++;return true}, onOpenBook:()=>window.opens++, onImport:()=>{} });
      const bar = mountLibraryMobileInsets(ui.element);
      ui.showLibrary();
      window.disposeFixture = () => { ui.dispose(); bar.dispose(); surfaces.dispose(); };
    };`, resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", sourcefile: "library-overlay-fixture.ts" },
  bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  } catch (error) { launchError = error; }
});
after(async () => { await browser?.close(); });

async function mount() {
  const page = await browser.newPage({ viewport:{ width:760, height:420 }, isMobile:true, hasTouch:true });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style><style>
    body{margin:0;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #leaf{position:absolute;inset:12px 0 0} #toolbar{position:fixed;z-index:100;left:0;right:0;bottom:10px;height:60px;background:#ccc}
    .modal-container{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:#0002}
    .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
    .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
    .modal-container.obe-g2-library-sheet-host{display:grid;align-items:end;padding:0}
    .menu{z-index:300;min-width:180px;max-width:calc(100vw - 32px);padding:8px;background:var(--background-secondary);box-shadow:0 8px 28px #0003}
    .menu-item{display:block;min-height:44px;padding:8px 12px;border:0;background:transparent;color:inherit;text-align:left}
    </style><main id="leaf"></main><button class="mobile-navbar" id="toolbar">Host toolbar</button>`);
  await page.addScriptTag({ content: javascript });
  await page.evaluate(() => window.mount());
  return page;
}

const control = (page, focus) => page.locator(`[data-focus="${focus}"]`);
async function assertTouchable(node) {
  const hit = await node.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { width, height, match: el.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
  });
  assert.equal(hit.match, true, "the rendered center must hit the control, not an occluder");
  assert.ok(hit.width >= 44 && hit.height >= 44, `${hit.width}x${hit.height} is smaller than 44px`);
}
it("distinguishes a focused vault search from its clear button on a tight, unclipped screen", async t => {
  if (launchError) { t.skip("Chromium runtime unavailable"); return; }
  const page = await mount();
  try {
    await control(page, "library-actions").tap();
    await control(page, "import-from-vault").tap();
    await page.setViewportSize({ width: 760, height: 205 });
    await page.evaluate(() => window.changeVv(0, 205));
    const panel = page.locator('.obe-library-native-host[data-library-panel="vault"][data-viewport-tight]:not([data-viewport-visual-clipped])');
    await panel.waitFor({ timeout: 3000 });
    const footer = panel.locator(".obe-home-library-vault-footer");
    const search = control(page, "vault-search");
    assert.equal(await footer.isVisible(), true);
    await search.fill("Fixture");
    assert.equal(await footer.isVisible(), false);
    await control(page, "vault-clear-search").focus();
    assert.equal(await footer.isVisible(), true);
    await control(page, "vault-clear-search").press("Enter");
    assert.equal(await footer.isVisible(), false);
    await search.press("Enter");
    assert.equal(await footer.isVisible(), true);
  } finally { await page.close(); }
});

it("keeps landscape keyboard controls and list touchable whether or not the host already resized", async t => {
  if (launchError) { t.skip(String(launchError).split("\n").find(line => line.includes("error while loading")) || "Chromium runtime unavailable"); return; }
  const page = await mount();
  try {
    await control(page,"library-actions").tap(); await control(page,"import-from-vault").tap();
    const vaultModal = page.locator('.modal-container.obe-library-native-host[data-library-panel="vault"]');
    const drawer = vaultModal.locator(".obe-home-library-vault-drawer");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.focus), "vault-close");
    await page.waitForFunction(() => document.querySelector('.modal-container.obe-library-native-host[data-library-panel="vault"] .modal.obe-library-native-modal')?.getBoundingClientRect().bottom === innerHeight);
    const toolbarBounds = await page.locator("#toolbar").boundingBox();
    const toolbarOccluded = await page.evaluate(bounds => {
      const target = document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
      return !!target?.closest('.modal-container.obe-library-native-host[data-library-panel="vault"]');
    }, toolbarBounds);
    assert.equal(toolbarOccluded,true,"the native Modal backdrop/panel owns taps above the host toolbar");
    await control(page,"vault-search").tap();
    await page.evaluate(() => window.changeVv(30,155));
    await page.waitForFunction(() => {
      const modal = document.querySelector('.modal-container.obe-library-native-host[data-library-panel="vault"] .modal.obe-library-native-modal').getBoundingClientRect();
      return modal.top >= 29 && modal.bottom <= 186;
    });
    assert.equal(await drawer.locator(".obe-home-library-vault-footer").isVisible(), false);
    await assertTouchable(control(page,"vault-close"));
    const checkbox = drawer.locator('[data-action="vault-select"]').first();
    const label = drawer.locator(".obe-home-library-vault-checkbox").first();
    await assertTouchable(label); await label.tap();
    assert.equal(await checkbox.isChecked(),true);
    const list = drawer.locator(".obe-home-library-vault-scroll");
    await list.evaluate(el => { el.scrollTop = 125; });
    const vaultInput = control(page, "vault-search");
    await vaultInput.tap();
    assert.equal(await vaultInput.evaluate(node => document.activeElement === node), true);
    await page.keyboard.press("Escape");
    assert.notEqual(await page.evaluate(() => document.activeElement?.dataset.focus), "vault-search");
    assert.equal(await vaultModal.isVisible(), true, "system keyboard dismissal leaves the native panel open");
    assert.equal(await page.locator('[data-focus="vault-hide-keyboard"]').count(),0);
    await page.evaluate(() => window.changeVv(0,420));
    await page.waitForFunction(() => Math.abs(document.querySelector('.modal-container.obe-library-native-host[data-library-panel="vault"] .modal.obe-library-native-modal').getBoundingClientRect().bottom-innerHeight) < 1);
    await assertTouchable(control(page,"vault-import-selected"));
    assert.equal(await checkbox.isChecked(),true);
    assert.equal(await list.evaluate(el => el.scrollTop),125);
    await control(page,"vault-close").tap();
    await control(page,"library-search").tap();
    const searchModal = page.locator('.modal-container.obe-library-native-host[data-library-panel="search"]');
    await page.evaluate(() => {
      document.querySelector("#toolbar").hidden = true;
      document.querySelector("#leaf").style.bottom = "235px"; // The host can already end at the visible keyboard edge.
      window.changeVv(12,173);
    });
    await page.waitForFunction(() => {
      const rect = document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"] .modal.obe-library-native-modal').getBoundingClientRect();
      return Math.abs(rect.top - 12) < 1 && Math.abs(rect.bottom - 185) < 1;
    });
    await assertTouchable(control(page,"search-close"));
    const searchInput = control(page,"search");
    assert.equal(await searchInput.evaluate(el => document.activeElement === el),true);
    await searchInput.fill('Fixture'); // An empty R3 search intentionally has no results.
    const result = page.locator(".obe-home-library-search-result").first();
    await assertTouchable(result);
    await page.keyboard.press("Escape");
    assert.notEqual(await page.evaluate(() => document.activeElement?.dataset.focus), "search");
    assert.equal(await searchModal.isVisible(),true,"system keyboard dismissal keeps the independent search panel open");
    assert.equal(await page.locator('[data-focus="hide-search-keyboard"]').count(),0);
    assert.equal(await result.isVisible(),true);
    await control(page,"search-close").tap();
    assert.equal(await page.evaluate(() => window.opens + window.imports + window.toolbarTaps),0);
  } finally { await page.close(); }
});

it('keeps all search controls below the same safe line when only the keyboard edge changes', async t => {
  if (launchError) { t.skip('Chromium runtime unavailable'); return; }
  const page = await mount();
  try {
    await page.setViewportSize({ width:390, height:844 });
    await page.evaluate(() => {
      document.body.style.setProperty('--safe-area-inset-top','44px');
      window.vv.width=390; window.changeVv(0,844);
    });
    await control(page,'library-search').tap();
    const input=control(page,'search'), cancel=control(page,'search-close'); await input.fill('Fixture');
    const clear=page.locator('[data-action="clear-search"]');
    await clear.waitFor({ state:"visible" });
    const tops=async () => Promise.all([input,clear,cancel].map(async node => (await node.boundingBox()).y));
    const start=await tops(); assert.ok(start.every(y=>y>=44),'no search control overlaps the modelled status bar');
    await page.evaluate(() => window.changeVv(0,500));
    await page.waitForFunction(() => document.querySelector('[data-library-panel="search"] .modal').getBoundingClientRect().bottom<=501);
    assert.ok((await tops()).every((y,i)=>Math.abs(y-start[i])<=1),'keyboard changes result space, not the search row top');
    await page.evaluate(() => {
      const host=document.querySelector('[data-library-panel="search"]');host.style.top='44px';window.changeVv(44,456);
    });
    await page.waitForFunction(() => document.querySelector('[data-library-panel="search"]').getBoundingClientRect().top===44);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.ok((await tops()).every((y,i)=>Math.abs(y-start[i])<=1),'host already inside the safe line: no second inset');
    await assertTouchable(clear); await clear.tap(); assert.equal(await input.inputValue(),'');
    await assertTouchable(cancel); await cancel.tap(); assert.equal(await page.locator('[data-library-panel="search"]').count(),0);
  } finally { await page.close(); }
});
