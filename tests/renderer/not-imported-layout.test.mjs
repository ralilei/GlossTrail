import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const longPath = `Books/${"Long-Unbroken-EPUB".repeat(12)}.epub`;
const candidatePaths = Array.from({ length: 8 }, (_, index) => index === 7
  ? "ob-ebook/library/Unregistered-workspace-file.epub" : `Inbox/Archive-${index}/${longPath}`);
const bookTitle = "RetainedBookTitle".repeat(14);
let browser, javascript, styles;

before(async () => {
  const source = `import { createHomeLibraryUi } from "./src/home-library-ui";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    const ready = value => ({ status: "ready", value });
    const text = (key, ...args) => key.replace(/\\{(\\d+)\\}/g, (_, index) => String(args[Number(index)]));
    const longPath = ${JSON.stringify(longPath)};
    const candidatePaths = ${JSON.stringify(candidatePaths)};
    const bookTitle = ${JSON.stringify(bookTitle)};
    const book = { bookId:"retained-book", title:bookTitle, authors:["Layout Fixture"], libraryMembership:ready("removed"),
      reading:ready({hasResume:true,hasHistory:true}), intent:ready({wanted:false,completed:false}),
      source:ready("missing"), notes:ready({highlights:3,withNotes:1}) };
    const scan = { status:"complete", issues:[], rows:[
      ...candidatePaths.map((path,index) => ({kind:"file",key:"file:32:"+String(index).padStart(3,"0"),title:"Loose EPUB candidate "+index,
        paths:index===0?[path,"Inbox/Second-Copy/"+path]:[path],sha256:String(index+1).padStart(64,"0"),byteSize:32,
        ...(path.startsWith("ob-ebook/library/") ? {deletablePaths:[path]} : {})})),
      {kind:"missing",key:"missing:32:"+"a".repeat(64)+":retained-book",title:bookTitle,paths:[],sha256:"a".repeat(64),byteSize:32,bookId:"retained-book"},
      {kind:"conflict",key:"conflict:32:"+"b".repeat(64),title:"Conflicting original copies",paths:[longPath,"Archive/"+longPath],sha256:"b".repeat(64),byteSize:32}
    ]};
    window.__layoutCalls = { imports:[], views:[], deletedFiles:[], deletedRecords:[], scans:0 };
    window.makeLibraryFixture = mobile => {
      const root=document.querySelector("#host"); window.surfaceFixture=createLibrarySurfaceHostFixture(root,mobile);
      return createHomeLibraryUi({root, surfaceHost:window.surfaceFixture.surfaceHost, snapshot:{workspaceKey:"vault-drawer-layout",status:"ready",books:[book]},
      isCurrent:()=>true, uiText:text, icon:()=>{}, mobile, onOpenBook:()=>{}, onImport:()=>{},
      scanNotImported:async()=>{ window.__layoutCalls.scans++; return structuredClone(scan); },
      onImportNotImported:async(row,signal,selectedPath)=>{ window.__layoutCalls.imports.push({kind:row.kind,paths:[...row.paths],selectedPath,aborted:signal.aborted}); return true; },
      onViewNotImportedRecords:async(bookId)=>window.__layoutCalls.views.push(bookId),
      onDeleteNotImportedFile:async(row,path,signal)=>window.__layoutCalls.deletedFiles.push({key:row.key,path,aborted:signal.aborted}),
      onDeleteNotImportedRecords:async(row,signal)=>window.__layoutCalls.deletedRecords.push({bookId:row.bookId,aborted:signal.aborted})
      });
    };
  `;
  const compiled = await build({
    stdin: { contents: source, resolveDir: root, loader: "ts", sourcefile: "vault-drawer-layout-fixture.ts" },
    bundle: true,
    write: false,
    format: "iife",
    target: "chrome120",
  });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});

after(async () => { await browser?.close(); });

async function mount(width, theme, mobile = false) {
  const page = await browser.newPage({ viewport: { width, height: 860 }, isMobile: mobile, hasTouch: mobile });
  const blockedRequests = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.protocol === "http:" || url.protocol === "https:") {
      blockedRequests.push(url.href);
      await route.abort("blockedbyclient");
    } else await route.continue();
  });
  page.__blockedRequests = blockedRequests;
  const surface = theme === "dark" ? "rgb(43, 45, 50)" : "rgb(245, 245, 247)";
  const uiSurface = theme === "dark" ? "rgb(57, 60, 66)" : "rgb(235, 237, 240)";
  const text = theme === "dark" ? "rgb(230, 232, 236)" : "rgb(35, 37, 40)";
  const muted = theme === "dark" ? "rgb(165, 169, 177)" : "rgb(104, 108, 115)";
  const danger = theme === "dark" ? "rgb(255, 111, 118)" : "rgb(190, 35, 45)";
  await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
    <body class="theme-${theme}${mobile ? " is-mobile" : ""}"><style>${styles}</style><style>
      html,body{margin:0;width:100%;height:100%;overflow:hidden}
      body{font:15px/1.5 system-ui,sans-serif;--background-primary:${surface};--background-secondary:${uiSurface};
        --text-normal:${text};--text-muted:${muted};--text-error:${danger};--interactive-accent:${theme === "dark" ? "rgb(172, 153, 255)" : "rgb(92, 70, 191)"};
        --background-modifier-border:${theme === "dark" ? "rgb(83, 87, 95)" : "rgb(207, 210, 214)"}}
      #host{width:100vw;height:100vh}
      .modal-container{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.16)}
      .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
      .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
      .modal-container.obe-g2-library-sheet-host{display:grid;align-items:end;padding:0}
      .menu{z-index:1000;min-width:180px;max-width:calc(100vw - 32px);padding:8px;background:var(--background-secondary);box-shadow:0 8px 28px #0003}
      .menu-item{display:block;min-height:44px;padding:8px 12px;border:0;background:transparent;color:inherit;text-align:left}
    </style><div id="host"></div></body></html>`);
  await page.addScriptTag({ content: javascript });
  await page.evaluate(isMobile => { window.fixture = window.makeLibraryFixture(isMobile); window.fixture.showLibrary(); }, mobile);
  await page.waitForSelector(".obe-home-library-library-page", { timeout: 5000 });
  await page.locator('button[data-focus="library-actions"]').click();
  await page.locator('[role="menu"] [data-focus="import-from-vault"]').click();
  await page.waitForSelector(".obe-home-library-vault-candidate", { timeout: 5000 });
  return page;
}

const cases = [...[320, 340, 390, 680, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme, mobile:false }))),
  { width:393, theme:"light", mobile:true }];

describe("Vault import drawer and removed-record manager real Chromium layout", { concurrency: false }, () => {
  for (const { width, theme, mobile } of cases) it(`fits ${mobile ? "mobile" : "desktop"} ${width}px in ${theme} theme and keeps the independent surfaces operable`, async () => {
    const page = await mount(width, theme, mobile);
    try {
      const geometry = await page.evaluate(() => {
        const root = document.querySelector(".obe-home-library");
        const host = document.querySelector('.modal-container.obe-library-native-host[data-library-panel="vault"]');
        const shell = host.querySelector(".modal.obe-library-native-modal");
        const dialog = host.querySelector('.obe-home-library-vault-drawer');
        const header = dialog.querySelector(".obe-home-library-vault-header");
        const search = dialog.querySelector(".obe-home-library-vault-search");
        const scroll = dialog.querySelector(".obe-home-library-vault-scroll");
        const footer = dialog.querySelector(".obe-home-library-vault-footer");
        const candidates = [...dialog.querySelectorAll(".obe-home-library-vault-candidate")];
        const rect = node => { const value = node.getBoundingClientRect(); return {left:value.left,right:value.right,top:value.top,bottom:value.bottom,width:value.width,height:value.height}; };
        return {
          viewport:innerWidth, viewportHeight:innerHeight, mobile:root.dataset.mobile === "true", documentWidth:document.documentElement.scrollWidth,
          nativeHost:rect(host), modal:rect(shell), drawer:rect(dialog), header:rect(header), search:rect(search),
          scroll:rect(scroll),scrollClientWidth:scroll.clientWidth,scrollWidth:scroll.scrollWidth,scrollClientHeight:scroll.clientHeight,scrollHeight:scroll.scrollHeight,
          footer:rect(footer),surface:getComputedStyle(root).backgroundColor,drawerSurface:getComputedStyle(shell).backgroundColor,
          paths:candidates.flatMap(item=>[...item.querySelectorAll(".obe-home-library-vault-path")].map(path=>({rect:rect(path),clientWidth:path.clientWidth,scrollWidth:path.scrollWidth,text:path.textContent}))),
          clearHidden:dialog.querySelector('[data-action="vault-clear-search"]').hidden,
          controls:[...dialog.querySelectorAll("button[data-action]:not([hidden])")].map(button=>({action:button.dataset.action,disabled:button.disabled,rect:rect(button)})),
          rowCount:candidates.length,legacyPendingTab:!!root.querySelector('[role="tab"][aria-label="Pending import"]')
        };
      });
      assert.equal(geometry.rowCount, 8, "the Vault drawer must show supported loose files, not missing records or conflicts");
      assert.equal(geometry.mobile, mobile, "the formal renderer fixture passes the explicit platform flag independently of viewport width");
      assert.equal(geometry.legacyPendingTab, false, "the legacy Pending import tab must not remain as another import entrance");
      assert.equal(geometry.documentWidth <= width + 1, true, `document must not overflow horizontally: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.modal.left >= -1 && geometry.modal.right <= width + 1
        && geometry.modal.top >= -1 && geometry.modal.bottom <= geometry.viewportHeight + 1,
      `the Obsidian Modal remains inside the app viewport: ${JSON.stringify(geometry.modal)}`);
      assert.ok(geometry.drawer.left >= geometry.modal.left - 1 && geometry.drawer.right <= geometry.modal.right + 1,
        `Vault content stays inside its native Modal: ${JSON.stringify({modal:geometry.modal,drawer:geometry.drawer})}`);
      if (mobile) {
        assert.ok(geometry.modal.bottom >= geometry.viewportHeight - 1,
          `mobile Vault import uses the native bottom sheet: ${JSON.stringify(geometry.modal)}`);
      } else {
        for (const [edge, margin] of [["left", geometry.modal.left], ["right", width - geometry.modal.right],
          ["top", geometry.modal.top], ["bottom", geometry.viewportHeight - geometry.modal.bottom]])
          assert.ok(margin >= 15, `desktop Vault Modal keeps a 16px ${edge} margin: ${JSON.stringify(geometry.modal)}`);
      }
      assert.equal(geometry.scrollWidth <= geometry.scrollClientWidth + 1, true, `candidate list must not create horizontal scrolling: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.scrollHeight > geometry.scrollClientHeight, true, "long Vault results must scroll inside the drawer rather than moving its fixed chrome");
      assert.equal(geometry.header.top >= -1 && geometry.header.bottom <= geometry.footer.top + 1, true, "header and search must stay above the candidate scroller");
      assert.equal(geometry.footer.bottom <= 860 + 1, true, "the fixed action footer must remain inside the host viewport");
      assert.equal(geometry.surface, theme === "dark" ? "rgb(43, 45, 50)" : "rgb(245, 245, 247)", "the Library must use the active host primary surface");
      assert.equal(geometry.drawerSurface, theme === "dark" ? "rgb(57, 60, 66)" : "rgb(235, 237, 240)", "the drawer must use the active host secondary surface");
      assert.equal(geometry.paths.some(path => path.text === candidatePaths[0]), true, "the exact long Vault path must remain visible");
      for (const path of geometry.paths) {
        assert.equal(path.rect.left >= -1 && path.rect.right <= width + 1, true, `path line must remain in view: ${JSON.stringify(path)}`);
        assert.equal(path.scrollWidth <= path.clientWidth + 1, true, `long path must wrap instead of overflowing: ${JSON.stringify(path)}`);
      }
      assert.equal(geometry.clearHidden, true, 'empty Vault search must not show the clear action');
      for (const control of geometry.controls) {
        assert.equal(control.disabled, control.action === "vault-import-selected", `${control.action} must have the correct selection-state enablement`);
        assert.equal(control.rect.width >= 44 && control.rect.height >= 44, true, `${control.action} must retain a 44px hit target`);
        assert.equal(control.rect.left >= -1 && control.rect.right <= width + 1, true, `${control.action} must remain in view`);
      }

      const drawer = page.locator(".obe-home-library-vault-drawer");
      const firstCandidate = drawer.locator(".obe-home-library-vault-candidate").first();
      const checkbox = firstCandidate.locator('[data-action="vault-select"]');
      const submit = drawer.locator('[data-action="vault-import-selected"]');
      await checkbox.check();
      assert.equal(await drawer.locator(".obe-home-library-vault-selection").textContent(), "Selected 1 files");
      assert.equal(await submit.isDisabled(), false, "only an explicit selection should enable Import");
      await checkbox.uncheck();
      assert.equal(await submit.isDisabled(), true, "clearing the only selection must disable Import");
      assert.deepEqual(await page.evaluate(() => window.__layoutCalls.imports), [], "scan and selection must not dispatch imports");

      const fixedChrome = await page.evaluate(async () => {
        const dialog = document.querySelector(".obe-home-library-vault-drawer"), header = dialog.querySelector(".obe-home-library-vault-header");
        const scroll = dialog.querySelector(".obe-home-library-vault-scroll"), footer = dialog.querySelector(".obe-home-library-vault-footer");
        const bounds = node => { const value = node.getBoundingClientRect(); return {top:value.top,bottom:value.bottom}; };
        const before = {header:bounds(header),footer:bounds(footer)};
        scroll.scrollTop = scroll.scrollHeight; scroll.dispatchEvent(new Event("scroll"));
        const after = {header:bounds(header),footer:bounds(footer)};
        return {before,after,scrollTop:scroll.scrollTop};
      });
      assert.equal(fixedChrome.scrollTop > 0, true, "the candidate region must scroll independently");
      assert.deepEqual(fixedChrome.after, fixedChrome.before, "scrolling candidates must leave drawer header and footer fixed");

      await drawer.locator('[data-action="close-vault-import"]').click();
      await page.locator('.modal-container[data-library-panel="vault"]').waitFor({ state: 'detached' });
      await page.locator('button[data-focus="library-actions"]').click();
      const managerToggle = page.locator('[role="menu"] [data-focus="manage-removed"]');
      await managerToggle.click();
      await page.waitForSelector(".obe-home-library-removed-content");
      const manager = page.locator(".obe-home-library-removed-content");
      const removedRow = manager.locator('.obe-home-library-removed-record[data-book-id="retained-book"]');
      assert.equal(await removedRow.count(), 1, "the separate manager must keep the saved record whose EPUB is missing");
      assert.equal((await removedRow.textContent()).includes("Original missing"), true);
      assert.equal(await manager.locator(".obe-home-library-vault-candidate").count(), 0,
        "the independent Vault import drawer is retired before the removed-record manager opens");
      const deletionRows = manager.locator('.obe-home-library-workspace-files article[data-kind="file"]');
      assert.equal(await deletionRows.count(), 1, "only the file explicitly eligible for workspace deletion appears in the manager");
      assert.ok((await deletionRows.textContent()).includes(candidatePaths.at(-1)));
      assert.equal(await deletionRows.locator('[data-action="import-not-imported"]').count(), 0);
      await deletionRows.locator('[data-action="candidate-menu"]').click();
      const deletionMenu = page.locator('[role="menu"]').getByText(`Delete file: ${candidatePaths.at(-1)}`, { exact:true });
      await deletionMenu.waitFor({ state:"visible" });
      assert.equal(await deletionMenu.isVisible(), true, "the deletion action remains reachable from the manager");
      await page.keyboard.press("Escape");
      const rowActions = await removedRow.locator("button[data-action]").evaluateAll(buttons => buttons.map(button => {
        const value = button.getBoundingClientRect(); return {action:button.dataset.action,disabled:button.disabled,width:value.width,height:value.height,left:value.left,right:value.right};
      }));
      assert.equal(rowActions.some(action => action.action === "view-not-imported"), true, "removed records must retain their record-view action");
      for (const action of rowActions) {
        assert.equal(action.disabled, false, `${action.action} must remain enabled for the missing-source record`);
        assert.equal(action.width >= 44 && action.height >= 44, true, `${action.action} must retain a 44px hit target`);
        assert.equal(action.left >= -1 && action.right <= width + 1, true, `${action.action} must remain in view`);
      }
      assert.equal((await page.evaluate(() => window.__layoutCalls.views)).length, 0);
      assert.equal((await page.evaluate(() => window.__layoutCalls.deletedFiles)).length, 0);
      assert.equal((await page.evaluate(() => window.__layoutCalls.deletedRecords)).length, 0);
      assert.equal(await page.locator('.obe-home-library-results').count(), 0,
        'management replaces the shelf instead of appearing below the last book');
      await page.locator('button[data-action="close-removed-management"]').click();
      await page.waitForFunction(() => !document.querySelector(".obe-home-library-removed-content"));
    } finally {
      await page.close();
    }
  });

  it("tabs to a multi-copy Vault select, validates the missing source, and focuses the unresolved choice", async () => {
    const page = await mount(680, "light");
    try {
      const drawer = page.locator(".obe-home-library-vault-drawer");
      const candidate = drawer.locator(".obe-home-library-vault-candidate").first();
      const checkbox = candidate.locator('[data-action="vault-select"]');
      const source = candidate.locator('select[data-source-choice="true"]');
      const submit = drawer.locator('[data-action="vault-import-selected"]');
      assert.equal(await source.count(), 1, "synthetic first row has multiple verified source paths");
      await checkbox.check();
      assert.equal(await submit.isDisabled(), false,
        "a selected candidate keeps Import available so the click can explain a missing source");

      await checkbox.focus();
      await page.keyboard.press("Tab");
      assert.equal(await source.evaluate(node => document.activeElement === node), true,
        "Tab from the selected candidate reaches its source select");
      assert.ok(await source.evaluate(node => node.tabIndex >= 0 && !node.disabled),
        "the source select is a real enabled keyboard focus stop");
      await page.keyboard.press("Shift+Tab");
      assert.equal(await checkbox.evaluate(node => document.activeElement === node), true,
        "Shift+Tab returns from the source select to that candidate's checkbox");
      await page.keyboard.press("Tab");
      assert.equal(await source.evaluate(node => document.activeElement === node), true);

      await submit.click();
      await page.waitForFunction(() => {
        const select = document.querySelector('.obe-home-library-vault-candidate select[data-source-choice="true"]');
        const row = select?.closest(".obe-home-library-vault-candidate");
        return !!select && document.activeElement === select && row?.textContent.includes("Choose a source file before importing");
      });
      assert.equal(await checkbox.isChecked(), true, "source preflight retains the selected candidate");
      assert.deepEqual(await page.evaluate(() => window.__layoutCalls.imports), [],
        "a missing source is reported before any import callback starts");
      assert.deepEqual(page.__blockedRequests, []);
    } finally { await page.close(); }
  });
});
