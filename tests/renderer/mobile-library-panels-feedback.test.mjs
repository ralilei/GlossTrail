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
    const ready = value => ({ status: "ready", value });
    const books = [{ bookId:"long-title", title:"A very long fixture book title that must wrap onto two readable lines instead of being cut off after the first line", authors:["Fixture Author"],
      libraryMembership:ready("active"), reading:ready({hasHistory:false,hasResume:false}), intent:ready({wanted:false,completed:false}),
      source:ready("available"), notes:ready({highlights:0,withNotes:0}) }];
    window.vv = Object.assign(new EventTarget(), { offsetLeft:0, offsetTop:0, width:390, height:844 });
    Object.defineProperty(window, "visualViewport", { configurable:true, value:window.vv });
    window.changeVv = (offsetTop, height) => {
      Object.assign(window.vv, { offsetTop, height });
      window.vv.dispatchEvent(new Event("resize")); window.vv.dispatchEvent(new Event("scroll"));
    };
    window.mount = () => {
      const root=document.querySelector("#leaf"), surfaces=createLibrarySurfaceHostFixture(root,true);
      const ui=createHomeLibraryUi({ root, surfaceHost:surfaces.surfaceHost, mobile:true, uiText:key=>key, isCurrent:()=>true,
        snapshot:{workspaceKey:"fixture",status:"ready",books}, scanNotImported:async()=>({status:"complete",rows:[],issues:[]}),
        onImportNotImported:async()=>true, onOpenBook:()=>{}, onImport:()=>{} });
      ui.showLibrary(); window.ui=ui; window.surfaceFixture=surfaces;
      window.disposeFixture=()=>{ui.dispose();surfaces.dispose();};
    };`, resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", sourcefile: "mobile-library-panel-fixture.ts" },
    bundle:true, write:false, format:"iife", target:"chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  try {
    browser = await chromium.launch({ headless:true, chromiumSandbox:process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  } catch (error) { launchError = error; }
});
after(async () => { await browser?.close(); });

async function mount() {
  const page = await browser.newPage({ viewport:{ width:390, height:844 }, isMobile:true, hasTouch:true });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style><style>
    :root{--safe-area-inset-top:44px;--safe-area-inset-right:0px;--safe-area-inset-bottom:0px;--safe-area-inset-left:0px}
    body{margin:0;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #leaf{position:absolute;inset:0}
    .modal-container{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:#0002}
    .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
    .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
    .modal-container.obe-g2-library-sheet-host{display:grid;align-items:end;padding:0}
  </style><main id="leaf"></main>`);
  await page.addScriptTag({ content:javascript });
  await page.evaluate(() => window.mount());
  return page;
}
const control = (page, focus) => page.locator(`[data-focus="${focus}"]`);
async function readyOrSkip(t) {
  if (!launchError) return true;
  t.skip(String(launchError).split("\n").find(line => line.includes("error while loading")) || "Chromium runtime unavailable");
  return false;
}

it("uses only the safe-area inset not already supplied by the host or visual viewport", async t => {
  if (!(await readyOrSkip(t))) return;
  const page = await mount();
  try {
    await control(page,"library-search").tap();
    const host = page.locator('.modal-container.obe-library-native-host[data-library-panel="search"]');
    await host.waitFor();
    await page.evaluate(() => {
      const panel=document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"]');
      panel.style.top="44px"; window.changeVv(0,844);
    });
    await page.waitForFunction(() => {
      const host=document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"]');
      return host?.style.getPropertyValue("--obe-home-library-overlay-root-top")==="44px"
        && getComputedStyle(host).paddingTop==="0px";
    });
    let geometry = await host.evaluate(el => ({ top:el.getBoundingClientRect().top, padding:getComputedStyle(el).paddingTop,
      clip:el.style.getPropertyValue("--obe-home-library-overlay-top") }));
    assert.deepEqual(geometry,{ top:44, padding:"0px", clip:"0px" },"the host origin already clears the 44px safe area");

    await page.evaluate(() => window.changeVv(44,800));
    await page.waitForFunction(() => {
      const host=document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"]');
      return host?.style.getPropertyValue("--obe-home-library-overlay-root-top")==="44px"
        && getComputedStyle(host).paddingTop==="0px";
    });
    geometry = await host.evaluate(el => ({ top:el.getBoundingClientRect().top, padding:getComputedStyle(el).paddingTop,
      clip:el.style.getPropertyValue("--obe-home-library-overlay-top") }));
    assert.deepEqual(geometry,{ top:44, padding:"0px", clip:"0px" },"a visual viewport starting at the host edge adds no second safe-area inset");
  } finally { await page.evaluate(() => window.disposeFixture()); await page.close(); }
});

it("keeps the mobile search row fixed while the visual viewport loses keyboard space and clamps long titles to two lines", async t => {
  if (!(await readyOrSkip(t))) return;
  const page = await mount();
  try {
    await control(page,"library-search").tap();
    const host = page.locator('.modal-container.obe-library-native-host[data-library-panel="search"]');
    const field = page.locator(".obe-home-library-search-field");
    await field.waitFor();
    const before = await page.evaluate(() => ({
      panelTop:document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"] .modal.obe-library-native-modal').getBoundingClientRect().top,
      fieldTop:document.querySelector(".obe-home-library-search-field").getBoundingClientRect().top,
    }));
    assert.equal(before.panelTop,44,"the remaining safe-area inset clears the status area");

    await page.evaluate(() => window.changeVv(0,520));
    await page.waitForFunction(() => document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"]')?.hasAttribute("data-viewport-visual-clipped"));
    const afterKeyboard = await page.evaluate(() => ({
      panelTop:document.querySelector('.modal-container.obe-library-native-host[data-library-panel="search"] .modal.obe-library-native-modal').getBoundingClientRect().top,
      fieldTop:document.querySelector(".obe-home-library-search-field").getBoundingClientRect().top,
    }));
    assert.deepEqual(afterKeyboard,before,"keyboard height changes resize the result area without moving the search row");
    assert.equal((await host.locator(".modal.obe-library-native-modal").boundingBox()).height,476,
      "the mobile sheet uses the remaining visual viewport height");

    await page.locator(".obe-home-library-search-input").fill("Fixture Author");
    const title = page.locator(".obe-home-library-search-result-copy .obe-home-library-book-title");
    await title.waitFor();
    const titleStyle = await title.evaluate(el => {
      const style=getComputedStyle(el), rect=el.getBoundingClientRect();
      return { clamp:style.getPropertyValue("-webkit-line-clamp"), height:rect.height, lineHeight:parseFloat(style.lineHeight),
        fullHeight:el.scrollHeight };
    });
    assert.equal(titleStyle.clamp,"2");
    assert.ok(titleStyle.fullHeight > titleStyle.height, "the deliberately long title continues beyond the two displayed lines");
    assert.ok(titleStyle.height > titleStyle.lineHeight+1 && titleStyle.height <= titleStyle.lineHeight*2+1,
      `long title should occupy two lines, got ${titleStyle.height}px for ${titleStyle.lineHeight}px lines`);
  } finally { await page.evaluate(() => window.disposeFixture()); await page.close(); }
});

it("uses the mobile SDK Menu for filter choices and dismisses it after each selection", async t => {
  if (!(await readyOrSkip(t))) return;
  const page = await mount();
  try {
    const trigger = control(page,"filters");
    assert.equal(await trigger.getAttribute("aria-haspopup"),"menu");
    const openFilterMenu = async () => {
      await trigger.tap();
      const menu = page.locator('.menu[role="menu"][data-surface="filter"]');
      await menu.waitFor({state:"visible"});
      return menu;
    };
    const selectionClosesMenu = async () => {
      await page.waitForFunction(() => !document.querySelector('.menu[role="menu"][data-surface="filter"]'));
      assert.equal(await page.locator('.modal-container[data-library-panel="filter"]').count(),0,
        "filter choices do not mount an obsolete Modal drawer");
      assert.equal(await page.locator('[data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]').count(),0,
        "the SDK Menu has no obsolete drawer close button");
    };

    const menu = await openFilterMenu();
    const text = await menu.innerText();
    assert.ok(text.includes("Reading status") && text.includes("Record status"),`filter menu groups are missing: ${text}`);
    assert.equal(text.includes("Removed books and saved records"),false,
      "removed-record management remains in the separate + menu");
    assert.equal(await page.locator('.modal-container[data-library-panel="filter"]').count(),0);
    assert.equal(await page.locator('[data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]').count(),0);

    await control(page,"status:reading").click();
    await selectionClosesMenu();
    assert.equal((await page.evaluate(() => window.ui.captureSession())).status,"reading");
    await openFilterMenu();
    assert.equal(await control(page,"status:reading").getAttribute("aria-checked"),"true");
    await control(page,"status:wanted").click();
    await selectionClosesMenu();
    assert.equal((await page.evaluate(() => window.ui.captureSession())).status,"wanted","status selection is single-choice");

    await openFilterMenu();
    await control(page,"additional:withNotes").click();
    await selectionClosesMenu();
    assert.deepEqual(await page.evaluate(() => {
      const {status,withNotes}=window.ui.captureSession(); return {status,withNotes};
    }),{status:"wanted",withNotes:true},"additional filters can be selected alongside a status");
    await openFilterMenu();
    assert.equal(await control(page,"additional:withNotes").getAttribute("aria-checked"),"true");
    await control(page,"additional:missingSource").click();
    await selectionClosesMenu();

    await openFilterMenu();
    const reset = control(page,"clear-all-filters");
    assert.equal(await reset.isEnabled(),true);
    await reset.click();
    await selectionClosesMenu();
    assert.deepEqual(await page.evaluate(() => {
      const {status,withNotes,missingSource}=window.ui.captureSession();
      return {status,withNotes,missingSource};
    }),{status:"all",withNotes:false,missingSource:false},"reset clears the single and multiple selections");
  } finally { await page.evaluate(() => window.disposeFixture()); await page.close(); }
});
