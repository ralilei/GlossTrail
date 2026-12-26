import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const longPath = `Archive/${"deep-folder-name-without-a-natural-break".repeat(8)}/${"OriginalEPUB".repeat(24)}.epub`;
const longTitle = "RestoredReadingBookTitle".repeat(12);
const backupRoot = `ob-ebook/artifacts/backups/${"deep-backup-location".repeat(9)}`;
const sha256 = "b".repeat(64);
const testOrigin = "https://127.0.0.1:43127";
let browser, javascript, styles;

before(async () => {
  const compiled = await build({
    stdin: { contents: `import { mountSourceRecovery } from "./src/source-recovery-ui";
      import { mountBookRecordImport } from "./src/book-record-import-ui";
      import { applyLibraryDialogChrome } from "./src/library-dialog-chrome";
      window.applyLibraryDialogChrome = applyLibraryDialogChrome;
      window.mountSourceRecovery = mountSourceRecovery;
      window.mountBookRecordImport = mountBookRecordImport;`,
      resolveDir: root, loader: "ts", sourcefile: "recovery-dialog-layout-fixture.ts" },
    // These dialogs run outside Obsidian. Exercise the browser-only host path.
    plugins: [{
      name: "mobile-obsidian-platform",
      setup(builder) {
        builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "mobile" }));
        builder.onLoad({ filter: /^obsidian$/, namespace: "mobile" }, () => ({
          contents: "export const Platform = { isDesktopApp: false };",
        }));
      },
    }],
    bundle: true,
    write: false,
    format: "iife",
    target: "chrome120",
  });
  javascript = compiled.outputFiles[0].text;
  styles = await (await import("node:fs/promises")).readFile(new URL("../../styles.css", import.meta.url), "utf8");
  browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});

after(async () => { await browser?.close(); });

async function mount(mode, width, theme) {
  const page = await browser.newPage({ viewport: { width, height: width === 1024 ? 800 : 860 } });
  const primary = theme === "dark" ? "rgb(231, 233, 237)" : "rgb(38, 40, 43)";
  const background = theme === "dark" ? "rgb(35, 37, 42)" : "rgb(250, 250, 251)";
  const surface = theme === "dark" ? "rgb(51, 54, 61)" : "rgb(238, 240, 243)";
  const muted = theme === "dark" ? "rgb(167, 171, 180)" : "rgb(104, 108, 115)";
  const accent = theme === "dark" ? "rgb(172, 153, 255)" : "rgb(92, 70, 191)";
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
    <body class="theme-${theme}"><style>${styles}</style><style>
      html,body{margin:0;width:100%;height:100%;overflow:hidden}
      body{font:15px/1.5 system-ui,sans-serif;--background-primary:${background};--background-secondary:${surface};--text-normal:${primary};
        --text-muted:${muted};--text-faint:${muted};--interactive-accent:${accent};--background-modifier-border:${theme === "dark" ? "rgb(82, 86, 94)" : "rgb(207, 210, 214)"}}
      .modal-container{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.28)}
      .modal{display:flex;flex-direction:column;min-width:0;max-width:100%;max-height:100%;border:1px solid var(--background-modifier-border);background:var(--background-primary)}
      .modal-title{flex:none;min-width:0;font:600 17px/1.4 system-ui,sans-serif}
      .modal-content{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;max-height:none;overflow:hidden}
      @media(max-width:390px){.modal-container{padding:0}}
    </style><div class="modal-container"><div class="modal">
      <div class="modal-title">${mode === "source" ? "Restore original EPUB" : "Import reading records"}</div>
      <div class="modal-content"><div id="dialog"></div></div></div></div></body></html>`;
  const blockedRequests = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== testOrigin) {
      blockedRequests.push(url.href);
      await route.abort("blockedbyclient");
      return;
    }
    await route.fulfill({ status:200, contentType:"text/html; charset=utf-8", body:html });
  });
  page.__blockedRequests = blockedRequests;
  await page.goto(`${testOrigin}/fixture`, { waitUntil:"load" });
  const secureContext = await page.evaluate(() => ({ secure:isSecureContext, randomUUID:typeof crypto.randomUUID }));
  assert.deepEqual(secureContext, { secure:true, randomUUID:"function" },
    "dialog operations require crypto.randomUUID in a secure, intercepted local HTTPS origin");
  await page.addScriptTag({ content: javascript });
  await page.evaluate(({ mode: selectedMode, longPath: candidatePath, longTitle: title, backupRoot: rootPath, sha }) => {
    const container = document.querySelector("#dialog"), ownerController = new AbortController();
    const modal = { containerEl:container.closest('.modal-container'), modalEl:container.closest('.modal'), close:()=>ownerController.abort() };
    window.applyLibraryDialogChrome(modal, selectedMode === 'source' ? 'source-recovery' : 'record-import', innerWidth <= 390);
    window.__layoutCalls = { reads:[], restores:[], previews:[], commits:[], refreshes:0, completed:[] };
    const target = { workspaceId:"layout-workspace", bookId:"layout-book", expectedSource:{path:"library/original.epub",byteSize:32,sha256:sha} };
    if (selectedMode === "source") {
      window.__dispose = window.mountSourceRecovery(container, target, {
        title, signal:ownerController.signal, current:()=>true,
        restore:async (bytes, context) => {
          window.__layoutCalls.restores.push({bytes:Array.from(bytes),operationId:context.operationId});
          return {ok:true,operationId:context.operationId,value:{kind:"book-source-restored",status:"restored",workspaceId:target.workspaceId,bookId:target.bookId}};
        },
        restoreFromBackup:async context => ({ok:true,operationId:context.operationId,
          value:{kind:"book-source-restored",status:"restored",workspaceId:target.workspaceId,bookId:target.bookId}}),
        findVaultCandidates:async () => [{path:candidatePath,byteSize:32,sha256:sha}],
        readVaultCandidate:async path => { window.__layoutCalls.reads.push(path); return new Uint8Array(32).fill(7); },
        refresh:()=>{ window.__layoutCalls.refreshes++; },
        completed:outcome=>window.__layoutCalls.completed.push(outcome.status)
      });
    } else {
      window.__dispose = window.mountBookRecordImport(container, target, {
        title, signal:ownerController.signal, current:()=>true, close:()=>window.__dispose(), canPublish:()=>!window.__bookOpen,
        list:async context => ({ok:true,operationId:context.operationId,value:[{root:rootPath,createdAt:"2026-11-22T00:00:00Z"},{root:rootPath+"-2",createdAt:"2026-11-23T00:00:00Z"}]}),
        preview:async (selection, context) => {
          window.__layoutCalls.previews.push(selection);
          const current = {annotations:4, bookmarks:1, note:"missing", position:{progress:0,updatedAt:"2026-11-24T12:00:00Z"}};
          const backup = {annotations:8, bookmarks:3, note:"present", position:{progress:0.75,updatedAt:"2026-11-22T12:00:00Z"}};
          return {ok:true,operationId:context.operationId,value:[{bookId:target.bookId,title,annotations:8,bookmarks:3,savedPosition:true,
            comparison:{current,backup}, ...(selectedMode === "replacement" ? {replacement:{token:"layout-replacement",current,backup}} : {token:"layout-token"})}]};
        },
        replace:async () => { throw new Error("The layout cancellation test must not replace any records"); },
        commit:async (token, context) => {
          window.__layoutCalls.commits.push(token);
          return {ok:true,operationId:context.operationId,value:{kind:"book-reading-records-imported",workspaceId:target.workspaceId,bookId:target.bookId}};
        },
        refresh:()=>{ window.__layoutCalls.refreshes++; },
        completed:outcome=>window.__layoutCalls.completed.push(outcome.kind)
      });
    }
  }, { mode, longPath, longTitle, backupRoot, sha:sha256 });
  await page.waitForSelector(".obe-g2-dialog");
  return page;
}

async function assertDialogGeometry(page, width, expectedTheme) {
  const geometry = await page.evaluate(() => {
    const modal = document.querySelector(".obe-g2-lifecycle-modal");
    const content = modal.querySelector(".modal-content"), dialog = content.querySelector(".obe-g2-dialog");
    const step = dialog.querySelector('[role="alertdialog"]:not([hidden])') || dialog;
    const body = step.querySelector(".obe-g2-dialog-body"), footer = step.querySelector(".obe-g2-dialog-footer");
    const rect = node => { const r=node.getBoundingClientRect(); return {left:r.left,right:r.right,width:r.width,height:r.height}; };
    const controls = [...dialog.querySelectorAll("button,select,input")].filter(node => !node.closest("[hidden]")
      && getComputedStyle(node).display !== "none" && node.getClientRects().length > 0).map(node => ({
      tag:node.tagName,disabled:node.disabled,rect:rect(node)
    }));
    return { viewportHeight:innerHeight, viewport:innerWidth,documentWidth:document.documentElement.scrollWidth,modal:rect(modal),content:rect(content),
      dialog:rect(dialog),body:rect(body),bodyClientWidth:body.clientWidth,bodyScrollWidth:body.scrollWidth,
      footer:rect(footer),footerClientWidth:footer.clientWidth,footerScrollWidth:footer.scrollWidth,controls,
      introBackground:getComputedStyle(dialog.querySelector(".obe-g2-dialog-intro")).backgroundColor };
  });
  if (width <= 390) {
    assert.ok(geometry.modal.height <= geometry.viewportHeight * .79, 'mobile content must stay inside the bounded sheet');
    assert.equal(await page.locator('.obe-g2-sheet-close').count(), 1);
  }
  assert.ok(geometry.documentWidth <= width + 1, `dialog must not overflow the viewport: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.modal.width > 0 && geometry.dialog.width > 0 && geometry.body.height > 0,
    `actual modal and component must have browser layout: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.bodyScrollWidth <= geometry.bodyClientWidth + 1,
    `dialog body must not scroll horizontally: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.footerScrollWidth <= geometry.footerClientWidth + 1,
    `dialog footer must not overflow horizontally: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.controls.every(control => control.rect.left >= -1 && control.rect.right <= width + 1),
    `dialog controls must remain within the viewport: ${JSON.stringify(geometry.controls)}`);
  assert.ok(geometry.controls.every(control => control.rect.width >= 44 && control.rect.height >= 44),
    `visible dialog controls must keep 44px hit targets: ${JSON.stringify(geometry.controls)}`);
  assert.equal(geometry.introBackground, expectedTheme === "dark" ? "rgb(51, 54, 61)" : "rgb(238, 240, 243)",
    "formal dialog content must use the active host theme tokens");
  return geometry;
}

const cases = [320, 390, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));

describe("Source-recovery modal real Chromium layout", { concurrency:false }, () => {
  for (const {width,theme} of cases) it(`wraps a long Vault path and restores through its real control at ${width}px (${theme})`, async () => {
    const page = await mount("source", width, theme);
    try {
      await assertDialogGeometry(page, width, theme);
      await page.locator('[data-action="find-vault-epub"]').click();
      const candidate = page.locator('[data-action="restore-vault-epub"]');
      await candidate.waitFor({ state:"visible" });
      const pathGeometry = await candidate.evaluate(button => {
        const rect=button.getBoundingClientRect();
        return {text:button.textContent,clientWidth:button.clientWidth,scrollWidth:button.scrollWidth,
          rect:{left:rect.left,right:rect.right,width:rect.width,height:rect.height},display:getComputedStyle(button).display};
      });
      assert.ok(pathGeometry.text.includes(longPath), "the exact long Vault path must remain in the production recovery choice");
      assert.ok(pathGeometry.scrollWidth <= pathGeometry.clientWidth + 1,
        `long Vault path must wrap rather than cause horizontal text overflow: ${JSON.stringify(pathGeometry)}`);
      assert.ok(pathGeometry.rect.left >= -1 && pathGeometry.rect.right <= width + 1 && pathGeometry.rect.height >= 44,
        `Vault recovery choice must stay visible and clickable: ${JSON.stringify(pathGeometry)}`);
      await candidate.click();
      await page.waitForFunction(() => window.__layoutCalls.completed.length === 1);
      const calls = await page.evaluate(() => window.__layoutCalls);
      assert.deepEqual(calls.reads, [longPath], "the selected visible Vault path must reach the reader callback unchanged");
      assert.equal(calls.restores.length, 1, "the real restore button must dispatch one restore attempt");
      assert.equal(calls.restores[0].bytes.length, 32);
      assert.deepEqual(calls.completed, ["restored"]);
      assert.deepEqual(page.__blockedRequests, [], "the local HTTPS layout fixture must not request external resources");
    } finally { await page.close(); }
  });
});

describe("Reading-record replacement confirmation real Chromium layout", { concurrency:false }, () => {
  for (const {width,theme} of [...cases, {width:1024,theme:"light"}]) it(`keeps the comparison and safe cancellation accessible at ${width}px (${theme})`, async () => {
    const page = await mount("replacement", width, theme);
    try {
      await page.locator(".obe-g2-dialog-source-grid select").selectOption(backupRoot);
      await page.locator('[data-action="cancel-record-import"]').waitFor({state:"visible"});
      assert.equal(await page.locator('[data-action="commit-record-import"]').isVisible(), false);
      // A single verified match is selected by automatic preview, never submitted.
      assert.deepEqual(await page.evaluate(() => window.__layoutCalls.commits), []);
      await assertDialogGeometry(page, width, theme);
      const start = page.getByRole("button", {name:"Use backup to replace this book's reading records",exact:true});
      const status = page.locator('.obe-g2-record-import > .obe-g2-dialog-footer [role="status"]');
      const checkReason = async text => {
        assert.ok((await status.textContent()).includes(text));
        const visible = await status.evaluate(el => {
          const r = el.getBoundingClientRect(), a = el.nextElementSibling.getBoundingClientRect();
          return r.bottom <= a.top && Math.abs(r.width - a.width) <= 1 && r.top >= 0 && a.bottom <= innerHeight
            && el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
        });
        assert.ok(visible, 'the full reason must be visible in its own row above both actions');
      };
      await checkReason('This backup can only replace');
      await page.evaluate(() => { window.__bookOpen = true; });
      await start.click();
      await checkReason('Close this book and its note');
      assert.equal(await page.getByRole('alertdialog').isVisible(), false);
      await page.evaluate(() => { window.__bookOpen = false; });
      await start.click();
      const confirmation = page.getByRole("alertdialog");
      await confirmation.waitFor({state:"visible"});
      assert.equal(await start.isVisible(), false);
      // Check without Playwright scrolling the controls into view on click.
      const reachable = await confirmation.locator('button').evaluateAll(buttons => buttons.map(button => {
        const r = button.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && button.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
      }));
      assert.deepEqual(reachable, [true, true]);
      await assertDialogGeometry(page, width, theme);
      await confirmation.getByRole("button", {name:"Cancel",exact:true}).click();
      await confirmation.waitFor({state:"hidden"});
      assert.equal(await start.evaluate(button => document.activeElement === button), true);
      const calls = await page.evaluate(() => window.__layoutCalls);
      assert.deepEqual(calls.commits, []); assert.deepEqual(calls.completed, []);
      assert.deepEqual(page.__blockedRequests, []);
    } finally { await page.close(); }
  });
});

describe("Reading-record import modal real Chromium layout", { concurrency:false }, () => {
  for (const width of [320, 1024]) it(`keeps the long ZIP name below the source controls at ${width}px`, async () => {
    const page = await mount("records", width, "light");
    try {
      const measure = () => page.evaluate(() => {
        const root = document.querySelector('.obe-g2-record-import'), file = root.querySelector('input[type=file]');
        const zip = file.parentElement.querySelector('button'), vault = root.querySelector('.obe-g2-dialog-source-grid select');
        const label = root.querySelector('.obe-g2-record-import-file-name'), z = zip.getBoundingClientRect(), v = vault.getBoundingClientRect();
        const modal = root.closest(".modal").getBoundingClientRect();
        return { centerX:(modal.left+modal.right)/2, centerY:(modal.top+modal.bottom)/2,
          modalTop:modal.top, modalBottom:modal.bottom, viewport:innerHeight, vaultTop:v.top, zipTop:z.top,
          labelTop:label.getBoundingClientRect().top, controlsBottom:Math.max(z.bottom,v.bottom),
          zipHeight:z.height, labelWidth:label.clientWidth, labelScroll:label.scrollWidth };
      });
      const before = await measure(), name = '备份-ZIP-Copy-'.repeat(12) + '.zip';
      await page.locator('input[type=file]').setInputFiles({name, mimeType:'application/zip', buffer:Buffer.from('layout fixture')});
      await page.waitForFunction(() => window.__layoutCalls.previews.length === 1);
      await page.locator('[data-action="commit-record-import"]').waitFor({state:'visible'});
      const after = await measure();
      if (width === 1024) for (const rect of [before, after]) {
        assert.ok(Math.abs(rect.centerX - 512) <= 1 && Math.abs(rect.centerY - 400) <= 1, "desktop dialog centered in viewport");
      }
      assert.equal(await page.locator('.obe-g2-record-import-file-name').textContent(), name);
      if (width === 320) for (const rect of [before, after]) {
        assert.ok(Math.abs(rect.modalBottom - rect.viewport) <= 1, "the native sheet grows upward while its bottom stays anchored");
        assert.ok(rect.vaultTop >= rect.modalTop && rect.controlsBottom <= rect.modalBottom, "both source controls stay fully inside the sheet");
      }
      const top = rect => width === 320 ? rect.modalTop : 0;
      assert.ok(Math.abs((after.vaultTop - top(after)) - (before.vaultTop - top(before))) <= 1
        && Math.abs((after.zipTop - top(after)) - (before.zipTop - top(before))) <= 1,
      `source controls keep their position relative to the growing sheet or centered desktop modal: ${JSON.stringify({before,after})}`);
      assert.ok(Math.abs(before.zipHeight-after.zipHeight)<=1);
      assert.ok(after.labelTop >= after.controlsBottom - 1 && after.labelScroll <= after.labelWidth + 1);
      assert.deepEqual(await page.evaluate(() => ({kind:window.__layoutCalls.previews[0].kind,name:window.__layoutCalls.previews[0].name})),
        {kind:'archive',name});
      assert.deepEqual(await page.evaluate(() => window.__layoutCalls.commits), []);
    } finally { await page.close(); }
  });
  for (const {width,theme} of cases) it(`fits long book/backup labels and completes preview/import at ${width}px (${theme})`, async () => {
    const page = await mount("records", width, theme);
    try {
      await page.waitForFunction(root => Array.from(document.querySelector(".obe-g2-dialog-source-grid select")?.options ?? [], option => option.value)
        .join("|") === ["", root, root + "-2"].join("|"), backupRoot);
      await assertDialogGeometry(page, width, theme);
      const vault = page.locator(".obe-g2-dialog-source-grid select");
      const commit = page.locator('[data-action="commit-record-import"]');
      assert.equal(await commit.isVisible(), false, "record import must remain hidden until a backup is selected and previewed");
      await vault.selectOption(backupRoot);
      await commit.waitFor({ state:"visible" });
      assert.equal(await commit.isVisible(), true, "automatic preview candidates must reveal the primary import action");
      assert.deepEqual(await page.evaluate(() => window.__layoutCalls.commits), [], "automatic matching cannot publish");
      assert.equal(await commit.isEnabled(), true, "the selected verified record candidate must enable the primary action");
      const geometry = await assertDialogGeometry(page, width, theme);
      assert.ok(geometry.bodyScrollWidth <= geometry.bodyClientWidth + 1, "record preview and long title must not widen the dialog");
      await commit.click();
      await page.waitForFunction(() => window.__layoutCalls.completed.length === 1);
      const calls = await page.evaluate(() => window.__layoutCalls);
      assert.deepEqual(calls.previews, [{kind:"vault",root:backupRoot}], "preview must use the selected backup path");
      assert.deepEqual(calls.commits, ["layout-token"], "the primary import action must commit the selected token");
      assert.deepEqual(calls.completed, ["book-reading-records-imported"]);
      assert.deepEqual(page.__blockedRequests, [], "the local HTTPS layout fixture must not request external resources");
    } finally { await page.close(); }
  });
});
