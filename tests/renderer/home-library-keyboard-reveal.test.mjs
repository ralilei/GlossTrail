import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
let browser, javascript, styles, launchError;
before(async () => {
  const compiled = await build({ stdin: { contents: `
    import { createHomeLibraryUi } from "./src/home-library-ui";
    import { createHomeLibraryVaultDrawer } from "./src/home-library-vault-drawer";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    const ready = value => ({ status:"ready", value });
    const books = Array.from({length:25}, (_, index) => ({ bookId:"book-"+index, title:"Needle book "+index, authors:[],
      libraryMembership:ready("active"), reading:ready({hasResume:false,hasHistory:false}), intent:ready({wanted:false,completed:false}),
      source:ready("available"), notes:ready({highlights:0,withNotes:0}) }));
    const rows = Array.from({length:25}, (_, index) => ({ kind:"file", key:"candidate-"+index, title:"Candidate "+index,
      paths:index === 24 ? ["Archive/Last-a.epub","Archive/Last-b.epub"] : ["Outside/Book-"+index+".epub"],
      sha256:String(index).padStart(64,"a"), byteSize:32 }));
    window.mountLibraryFixture = () => {
      const root=document.querySelector("#leaf"), surfaces=createLibrarySurfaceHostFixture(root,false);
      const ui=createHomeLibraryUi({ root, surfaceHost:surfaces.surfaceHost, uiText:key=>key, isCurrent:()=>true,
        snapshot:{workspaceKey:"keyboard-fixture",status:"ready",books}, onImport:()=>{},
        onOpenBook:bookId=>window.openedBooks.push(bookId) });
      const spacer=document.createElement("div"); spacer.id="background-spacer"; spacer.style.height="1200px"; root.append(spacer);
      ui.showLibrary(); window.ui=ui; window.surfaceFixture=surfaces;
      window.openVaultFixture = () => {
        const drawer=createHomeLibraryVaultDrawer({ root, surfaceHost:surfaces.surfaceHost, uiText:key=>key, isCurrent:()=>true,
          scan:async()=>({status:"complete",rows,issues:[]}), importFile:async()=>{window.imports++;return true}, onClose:()=>{} });
        window.drawer=drawer; drawer.open("vault-trigger");
      };
    }; window.openedBooks=[]; window.imports=0;`,
    resolveDir: root, loader: "ts", sourcefile: "home-library-keyboard-reveal-fixture.ts" }, bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  } catch (error) { launchError = error; }
});
after(async () => { await browser?.close(); });

async function mount() {
  const page = await browser.newPage({ viewport:{ width:1280, height:900 } });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style><style>
    html,body{margin:0;min-height:1800px;font:15px/1.5 system-ui,sans-serif;--background-primary:#fff;--background-secondary:#eee;
      --text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #leaf{position:relative;width:340px;height:620px;overflow:auto;--obe-ui:#fff;--obe-bg:#f5f5f5;--obe-text:#222;--obe-muted:#666;--obe-border:#ccc;--obe-accent:#6046bf}
    .modal-container{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.16)}
    .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
    .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
  </style><main id="leaf"></main>`);
  await page.addScriptTag({ content:javascript });
  await page.evaluate(() => window.mountLibraryFixture());
  await page.locator('[data-focus="library-search"]').waitFor({ state:"visible" });
  return page;
}

function skipIfNoChromium(t) {
  if (!launchError) return false;
  t.skip(`Chromium real-geometry check unavailable: ${String(launchError).split("\n").find(line => line.includes("error while loading")) || launchError.message}`);
  return true;
}

async function backgroundScroll(page) {
  return page.evaluate(() => ({ page:window.scrollY, body:document.body.scrollTop, document:document.documentElement.scrollTop,
    leaf:document.querySelector("#leaf").scrollTop,
    library:window.ui.scrollElement.scrollTop,
    modal:document.querySelector(".modal-container")?.scrollTop || 0 }));
}

describe("Library keyboard reveal with real browser geometry", { concurrency:false }, () => {
  it("reveals first/last search rows and opens the active book without scrolling background ancestors", async t => {
    if (skipIfNoChromium(t)) return;
    const page = await mount();
    try {
      await page.locator('[data-focus="library-search"]').click();
      await page.evaluate(() => {
        window.scrollTo(0,80);
        document.querySelector("#leaf").scrollTop=70;
        window.ui.scrollElement.scrollTop=120;
      });
      const search = page.locator('[data-focus="search"]'), results = page.locator(".obe-home-library-search-results");
      const before = await backgroundScroll(page);
      await search.fill("needle");
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(() => document.querySelectorAll('[data-action="search-result"]').length === 25);
      const first = page.locator('[data-action="search-result"]').first();
      assert.equal(await first.evaluate(node => document.activeElement === node),true);
      let geometry = await page.evaluate(() => {
        const clip=document.querySelector(".obe-home-library-search-results").getBoundingClientRect();
        const row=document.activeElement.getBoundingClientRect();
        return { scrollTop:document.querySelector(".obe-home-library-search-results").scrollTop,
          clipTop:clip.top,clipBottom:clip.bottom,rowTop:row.top,rowBottom:row.bottom,
          focusShadow:getComputedStyle(document.activeElement).boxShadow };
      });
      assert.equal(geometry.scrollTop,0,"ArrowDown from search focuses the first result at the result-list start");
      assert.ok(geometry.rowTop >= geometry.clipTop && geometry.rowBottom <= geometry.clipBottom,
        `the first result is visible in the real result viewport: ${JSON.stringify(geometry)}`);
      assert.notEqual(geometry.focusShadow,"none","the active search row has its own visible focus treatment");
      assert.deepEqual(await backgroundScroll(page),before,"revealing the first result does not move any ancestor scroller");

      await search.focus(); await page.keyboard.press("ArrowUp");
      const last = page.locator('[data-action="search-result"]').last();
      assert.equal(await last.evaluate(node => document.activeElement === node),true);
      geometry = await page.evaluate(() => {
        const clip=document.querySelector(".obe-home-library-search-results").getBoundingClientRect();
        const row=document.activeElement.getBoundingClientRect();
        return { scrollTop:document.querySelector(".obe-home-library-search-results").scrollTop,
          clipTop:clip.top,clipBottom:clip.bottom,rowTop:row.top,rowBottom:row.bottom };
      });
      assert.ok(geometry.scrollTop > 0,"ArrowUp from the search field reveals the final result by scrolling only its list");
      assert.ok(geometry.rowTop >= geometry.clipTop && geometry.rowBottom <= geometry.clipBottom,
        `the final result is fully visible in the real result viewport: ${JSON.stringify(geometry)}`);
      assert.deepEqual(await backgroundScroll(page),before,"revealing the last result leaves the Library and page scroll positions unchanged");

      const atEnd = geometry.scrollTop;
      await page.keyboard.press("ArrowDown");
      assert.equal(await last.evaluate(node => document.activeElement === node),true,"ArrowDown at the final row stays on the final row");
      assert.equal(await results.evaluate(node => node.scrollTop),atEnd);
      const lastBookId = await last.getAttribute("data-book");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.openedBooks.length === 1);
      assert.equal(await page.evaluate(() => window.openedBooks[0]),lastBookId);
      assert.deepEqual(await backgroundScroll(page),before,"opening the selected book does not scroll the background");
    } finally { await page.close(); }
  });

  it("keeps the final multi-path Vault source and error reachable only in its list", async t => {
    if (skipIfNoChromium(t)) return;
    const page = await mount();
    try {
      await page.evaluate(() => window.openVaultFixture());
      const drawer = page.locator(".obe-home-library-vault-drawer");
      await drawer.locator('[data-action="vault-select"]').last().waitFor({ state:"visible" });
      const content = drawer.locator(".obe-home-library-vault-scroll");
      await page.evaluate(() => {
        window.scrollTo(0,80);
        document.querySelector("#leaf").scrollTop=70;
        window.ui.scrollElement.scrollTop=120;
        const checkbox=document.querySelector('[data-action="vault-select"][data-candidate-key="candidate-24"]');
        checkbox.checked=true; checkbox.dispatchEvent(new Event("change",{bubbles:true}));
        document.querySelector(".obe-home-library-vault-scroll").scrollTop=0;
      });
      const before = await backgroundScroll(page);
      const beforeValidation = await page.evaluate(() => {
        const source=document.querySelector('[data-source-choice="true"][data-candidate-key="candidate-24"]');
        return { invalid:source.hasAttribute("aria-invalid"), describedby:source.hasAttribute("aria-describedby") };
      });
      assert.deepEqual(beforeValidation,{invalid:false,describedby:false},"selecting a candidate does not mark it invalid before submit");
      const submit = drawer.locator('[data-action="vault-import-selected"]');
      assert.equal(await submit.isEnabled(),true);
      await submit.click();
      await page.waitForFunction(() => {
        const source=document.querySelector('[data-source-choice="true"][data-candidate-key="candidate-24"]');
        return source && document.activeElement === source && source.closest(".obe-home-library-vault-candidate")?.querySelector("[data-source-required='true']");
      });
      const normal = await page.evaluate(() => {
        const content=document.querySelector(".obe-home-library-vault-scroll"), clip=content.getBoundingClientRect();
        const row=document.querySelector('[data-candidate-key="candidate-24"]');
        const source=row.querySelector("[data-source-choice='true']"), error=row.querySelector("[data-source-required='true']");
        const sourceRect=source.getBoundingClientRect(), errorRect=error.getBoundingClientRect();
        const describedby=source.getAttribute("aria-describedby"), description=describedby && document.getElementById(describedby);
        return { scrollTop:content.scrollTop,clientHeight:content.clientHeight,clipTop:clip.top,clipBottom:clip.top+content.clientHeight,
          sourceTop:sourceRect.top,sourceBottom:sourceRect.bottom,errorTop:errorRect.top,errorBottom:errorRect.bottom,
          focus:document.activeElement===source,invalid:source.getAttribute("aria-invalid"),describedbyMatches:description===error,
          descriptionInRow:row.contains(description),errorCount:row.querySelectorAll("[data-source-required='true'],.obe-home-library-vault-error").length,
          footerStatus:document.querySelector(".obe-home-library-vault-action-status").textContent,
          selected:row.querySelector('[data-action="vault-select"]').checked,imports:window.imports };
      });
      assert.ok(normal.scrollTop > 0,"the Vault candidate list moves to its final candidate");
      assert.ok(normal.sourceTop >= normal.clipTop && normal.sourceBottom <= normal.clipBottom
        && normal.errorTop >= normal.clipTop && normal.errorBottom <= normal.clipBottom,
        `normal geometry fully reveals both source and inline prompt: ${JSON.stringify(normal)}`);
      assert.equal(normal.focus,true); assert.equal(normal.invalid,"true");
      assert.equal(normal.describedbyMatches,true); assert.equal(normal.descriptionInRow,true);
      assert.equal(normal.errorCount,1); assert.equal(normal.footerStatus,"");
      assert.equal(normal.selected,true); assert.equal(normal.imports,0);
      assert.deepEqual(await backgroundScroll(page),before,"the preflight focus never scrolls the modal, Library leaf, or page");

      await page.addStyleTag({ content:`
        .obe-home-library-vault-scroll{max-height:64px!important}
        .obe-home-library-vault-source{height:56px!important;min-height:56px!important}
        [data-source-required="true"]{height:60px!important;min-height:60px!important;font-size:22px!important;line-height:1.4!important}
      ` });
      await content.evaluate(element => { element.scrollTop=0; });
      await submit.click();
      await page.waitForFunction(() => {
        const source=document.querySelector('[data-source-choice="true"][data-candidate-key="candidate-24"]');
        return source && document.activeElement === source && source.closest(".obe-home-library-vault-candidate")?.querySelector("[data-source-required='true']");
      });
      const state = await page.evaluate(() => {
        const content=document.querySelector(".obe-home-library-vault-scroll"), clip=content.getBoundingClientRect();
        const row=document.querySelector('[data-candidate-key="candidate-24"]');
        const source=row.querySelector("[data-source-choice='true']"), error=row.querySelector("[data-source-required='true']");
        const sourceRect=source.getBoundingClientRect(), errorRect=error.getBoundingClientRect();
        return { scrollTop:content.scrollTop,clientHeight:content.clientHeight,clipTop:clip.top,clipBottom:clip.top+content.clientHeight,
          sourceTop:sourceRect.top,sourceBottom:sourceRect.bottom,errorTop:errorRect.top,errorBottom:errorRect.bottom,
          focus:document.activeElement===source,errorCount:row.querySelectorAll("[data-source-required='true'],.obe-home-library-vault-error").length,
          footerStatus:document.querySelector(".obe-home-library-vault-action-status").textContent,
          selected:row.querySelector('[data-action="vault-select"]').checked,imports:window.imports };
      });
      assert.ok(state.clientHeight < state.errorBottom-state.sourceTop,
        `the large-text pair deliberately exceeds the short scroller: ${JSON.stringify(state)}`);
      assert.ok(state.sourceTop >= state.clipTop && state.sourceBottom <= state.clipBottom,
        `the focused source control stays visible even when the pair does not fit: ${JSON.stringify(state)}`);
      assert.ok(state.errorBottom > state.clipBottom,"the inline prompt remains below the focused source in the same scrollable content");
      assert.equal(state.focus,true); assert.equal(state.errorCount,1); assert.equal(state.footerStatus,"");
      assert.equal(state.selected,true); assert.equal(state.imports,0);
      assert.deepEqual(await backgroundScroll(page),before,"the tight preflight still leaves every ancestor scroll position unchanged");

      await content.evaluate(element => {
        const error=element.querySelector('[data-candidate-key="candidate-24"] [data-source-required="true"]');
        const clip=element.getBoundingClientRect(), bottom=clip.top+element.clientHeight, rect=error.getBoundingClientRect();
        element.scrollTop += Math.ceil(Math.max(0,rect.bottom-bottom));
      });
      const errorBounds = await page.locator('[data-candidate-key="candidate-24"] [data-source-required="true"]').evaluate(error => {
        const parent=error.closest(".obe-home-library-vault-scroll"), clip=parent.getBoundingClientRect();
        const rect=error.getBoundingClientRect(); return {top:rect.top,bottom:rect.bottom,clipTop:clip.top,clipBottom:clip.top+parent.clientHeight};
      });
      assert.ok(errorBounds.top >= errorBounds.clipTop && errorBounds.bottom <= errorBounds.clipBottom,
        `the inline error remains fully readable by continuing to scroll the same list: ${JSON.stringify(errorBounds)}`);
      assert.deepEqual(await backgroundScroll(page),before);
    } finally { await page.close(); }
  });
});
