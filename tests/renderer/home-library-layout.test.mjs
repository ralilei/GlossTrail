import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
let browser, javascript, styles;
before(async () => {
  const compiled = await build({ stdin: { contents: `import { createHomeLibraryUi } from "./src/home-library-ui";
    import { createLibrarySurfaceHostFixture } from "./tests/helpers/library-surface-host-fixture";
    const ready = value => ({ status: "ready", value });
    const text = (key, ...args) => key.replace(/\\{(\\d+)\\}/g, (_, index) => String(args[Number(index)]));
    window.makeLibraryFixture = ({ mobile = false, count = 24, batchSize = 60 } = {}) => {
      const root = document.querySelector("#host");
      const books = Array.from({length:count}, (_, index) => ({ bookId:String(index), title:index===0?"Book B":"Book "+index,
        authors:["Native QA Fixture"], libraryMembership:ready("active"), reading:ready({ hasResume:true, hasHistory:true, updatedAt:"2026-11-11" }),
        intent:ready({ wanted:index===1, completed:index>1 }), source:ready("available"), notes:ready({highlights:1,withNotes:1}) }));
      window.__libraryCalls = { imports:0, samples:0, maintenance:0 };
      window.surfaceFixture = createLibrarySurfaceHostFixture(root, mobile);
      return createHomeLibraryUi({root, surfaceHost:window.surfaceFixture.surfaceHost, snapshot:{workspaceKey:"layout-test",status:"ready",books},
        isCurrent:()=>true, uiText:text, mobile, batchSize, onOpenBook:()=>{}, onImport:()=>{window.__libraryCalls.imports++},
        onImportSample:()=>{window.__libraryCalls.samples++}, onOpenMaintenance:()=>{window.__libraryCalls.maintenance++},
        scanNotImported:async()=>({status:"complete",rows:[],issues:[]}), onImportNotImported:async()=>true, onOpenReview:()=>{} });
    };`,
    resolveDir: root, loader: "ts", sourcefile: "home-library-layout-fixture.ts" }, bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});
after(async () => { await browser?.close(); });
async function mount(width, { mobile = false, count = 24, batchSize = 60 } = {}) {
  const page = await browser.newPage({ viewport: { width: mobile ? width : 1400, height: mobile ? 780 : 900 }, isMobile: mobile, hasTouch: mobile });
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${styles}</style><style>
    body{margin:0;font:15px/1.5 system-ui,sans-serif;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #host{width:${width}px;height:700px} button{white-space:nowrap} button span{white-space:inherit}
    .modal-container{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;background:rgba(0,0,0,.12)}
    .modal{display:flex;flex-direction:column;min-width:0;min-height:0;max-width:100%;max-height:100%;overflow:hidden;background:var(--background-primary)}
    .modal-header{flex:none;min-width:0}.modal-content{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
    .menu{z-index:1000;min-width:180px;max-width:calc(100vw - 32px);padding:8px;background:var(--background-secondary);box-shadow:0 8px 28px #0003}
    .menu-item{display:block;min-height:44px;padding:8px 12px;border:0;background:transparent;color:inherit;text-align:left}
    </style><div id="host"></div>`);
  if (mobile) await page.locator("body").evaluate(node => node.classList.add("is-mobile"));
  await page.addScriptTag({ content: javascript });
  await page.evaluate(options => { window.fixture = window.makeLibraryFixture(options); }, { mobile, count, batchSize });
  return page;
}

describe("Home/Library real Chromium space allocation", { concurrency: false }, () => {
  it("retains the empty library import button's contrasting palette under mobile button rules", async () => {
    const page = await mount(390, { count: 0 });
    try {
      const action = page.locator(".obe-home-library-state button.obe-home-library-primary");
      const check = async () => assert.deepEqual(await action.evaluate(el => {
        const s = getComputedStyle(el);
        return [s.backgroundColor, s.color];
      }), ["rgb(34, 34, 34)", "rgb(255, 255, 255)"]);
      await check();
      await action.hover();
      await check();
      await page.locator("body").evaluate(el => el.classList.add("is-mobile"));
      await page.addStyleTag({ content: "body.is-mobile button:not(.clickable-icon) { background:var(--background-secondary) !important; }" });
      await check();
      await action.click();
      assert.equal(await page.evaluate(() => window.__libraryCalls.imports), 1);
    } finally { await page.close(); }
  });
  for (const width of [320, 393, 800, 1200]) it(`keeps shelf headings and all 44px controls separately readable at ${width}px`, async () => {
    const page = await mount(width);
    try {
      const headings = await page.locator(".obe-home-library-section-heading").evaluateAll(nodes => nodes.map(node => {
        const link = node.querySelector('button[data-collection]'), b = link.getBoundingClientRect(), parent = node.getBoundingClientRect();
        const title = link.querySelector('.obe-home-library-button-label').getBoundingClientRect(), icon = link.querySelector('.obe-home-library-icon').getBoundingClientRect();
        return { count: node.querySelectorAll('button').length, width: b.width, height: b.height, clear: title.right <= icon.left + 1,
          inside: b.left >= parent.left - 1 && b.right <= parent.right + 1, overflow: link.scrollWidth > link.clientWidth + 1 };
      }));
      assert.ok(headings.length >= 2);
      assert.equal(await page.locator('[data-action="shelf-scroll"]').count(), 0);
      for (const h of headings) {
        assert.equal(h.count,1); assert.ok(h.width>=44 && h.height>=44);
        assert.ok(h.clear && h.inside && !h.overflow, `${width}: title and chevron must fit inside the section`);
      }
    } finally { await page.close(); }
  });

  it('pans an overflowing desktop shelf by dragging and with horizontal trackpad input', async () => {
    const page = await mount(393);
    try {
      const shelf = page.locator('[data-shelf="completed"]'); await shelf.scrollIntoViewIfNeeded();
      assert.ok(await shelf.evaluate(el => el.scrollWidth > el.clientWidth));
      const box = await shelf.boundingBox(), x = box.x + Math.min(160, box.width / 2), y = box.y + box.height / 2;
      await page.mouse.move(x,y); await page.mouse.down(); await page.mouse.move(x-110,y,{ steps:12 }); await page.mouse.up();
      assert.ok(await shelf.evaluate(el => el.scrollLeft >= 80), 'drag moved the shelf, not the page');
      assert.equal(await page.locator('.menu[role="menu"]').count(),0);
      const before = await shelf.evaluate(el => el.scrollLeft);
      await page.mouse.wheel(150,0); await page.waitForFunction(n => document.querySelector('[data-shelf="completed"]').scrollLeft > n, before);
    } finally { await page.close(); }
  });

  for (const width of [520, 599, 600, 800, 1200]) it(`keeps Book B identity readable before optional note counts at ${width}px`, async () => {
    const page = await mount(width);
    try {
      await page.locator('[data-focus="library-entry"]').click();
      const row = page.locator('article[data-book-id="0"]');
      const values = await row.evaluate(node => {
        const copy = node.querySelector(".obe-home-library-book-copy"), author = node.querySelector(".obe-home-library-book-author");
        const count = node.querySelector(".obe-home-library-note-summary"), label = node.querySelector('[data-action="review"] .obe-home-library-button-label');
        const range = document.createRange(); range.selectNodeContents(author);
        return { copyWidth: copy.getBoundingClientRect().width, title: copy.querySelector(".obe-home-library-book-title").textContent,
          authorWidth: author.getBoundingClientRect().width, authorTextWidth: range.getBoundingClientRect().width, count: getComputedStyle(count).display,
          label: getComputedStyle(label).display, reviewWidth: node.querySelector('[data-action="review"]').getBoundingClientRect().width };
      });
      assert.equal(values.title, "Book B");
      assert.ok(values.copyWidth >= 150, `${width}: identity is squeezed before optional counts (${values.copyWidth}px)`);
      assert.ok(values.authorWidth >= values.authorTextWidth - 1, `${width}: fixture author should remain readable`);
      assert.ok(values.reviewWidth >= 44);
      if (width >= 600) assert.notEqual(values.label, "none");
      if (width === 1200) assert.notEqual(values.count, "none");
      if (width < 600) { assert.equal(values.count, "none"); assert.equal(values.label, "none"); }
    } finally { await page.close(); }
  });
});

async function openDisplayMenu(page) {
  await page.locator('.obe-home-library-page [data-action="display-menu"]').click();
  return page.locator('[role="menu"]:visible').last();
}

describe("Home/Library menus and migrated controls in real Chromium", { concurrency: false }, () => {
  for (const width of [393, 768, 1024]) it(`uses consistent square mobile buttons without an extra press layer at ${width}px`, async () => {
    const page = await mount(width, { mobile: true });
    try {
      for (const route of ['home', 'library']) {
        if (route === 'library') await page.evaluate(() => {
          window.fixture.showLibrary();
          document.querySelector('.obe-home-library-scroll').scrollTop = 240;
        });
        const actions = route === 'home' ? ['open-search', 'page-menu'] : ['open-search', 'display-menu', 'filter-menu', 'page-menu'];
        const controls = actions.map(action => page.locator(`.obe-home-library-header [data-action="${action}"]`));
        controls.push(page.locator('.obe-home-library-book [data-action="book-menu"]').first());
        for (const button of controls) {
          await button.scrollIntoViewIfNeeded();
          const read = () => button.evaluate(node => {
            const s = getComputedStyle(node);
            return { backgroundImage: s.backgroundImage, backgroundColor: s.backgroundColor, boxShadow: s.boxShadow,
              borderRadius: s.borderRadius, tapHighlightColor: s.getPropertyValue('-webkit-tap-highlight-color') };
          });
          const rest = await read();
          assert.equal(rest.boxShadow, 'none');
          assert.equal(rest.backgroundImage, 'none');
          assert.equal(rest.backgroundColor, 'rgba(0, 0, 0, 0)');
          assert.equal(rest.borderRadius, '12px');
          const { x, y, width: w, height: h } = await button.boundingBox();
          assert.ok(Math.abs(w - 44) < 1 && Math.abs(h - 44) < 1, 'the hit box remains square');
          await page.mouse.move(x + w / 2, y + h / 2);
          await page.mouse.down();
          try {
            // No plugin-drawn press layer; how Obsidian/WebKit presents its own
            // touch highlight is checked on iPad, not in this renderer fixture.
            assert.deepEqual(await read(), rest);
          } finally {
            // Release outside the control to inspect feedback without opening a menu.
            await page.mouse.move(0, 0);
            await page.mouse.up();
          }
          assert.deepEqual(await read(), rest);
        }
      }
    } finally { await page.close(); }
  });

  for (const width of [340, 680]) it(`keeps the shared + menu and controls available at ${width}px`, async () => {
    const actionsByRoute = {};
    for (const route of ["home", "library"]) {
      const page = await mount(width);
      try {
        if (route === "library") await page.evaluate(() => window.fixture.showLibrary());
        const header = page.locator(".obe-home-library-header");
        const plus = header.locator('[data-action="page-menu"]');
        assert.equal(await plus.count(), 1, `${route} exposes one shared + menu trigger`);
        const headerGeometry = await page.evaluate(() => {
          const root = document.querySelector(".obe-home-library");
          const header = root.querySelector(".obe-home-library-header");
          const actions = header.querySelector(".obe-home-library-header-actions");
          const plus = actions.querySelector('[data-action="page-menu"]');
          const rect = node => { const value = node.getBoundingClientRect(); return {left:value.left,right:value.right,top:value.top,bottom:value.bottom}; };
          const back = header.querySelector('[data-action="home"]');
          return {header:rect(header),actions:rect(actions),plus:rect(plus),back:back?rect(back):null,hasBack:!!back};
        });
        assert.ok(Math.abs(headerGeometry.plus.right - headerGeometry.actions.right) <= 1,
          `${route}: + is the rightmost header action: ${JSON.stringify(headerGeometry)}`);
        // Being last in a shrink-wrapped, left-aligned group was the Native regression.
        const trailingSpace = headerGeometry.header.right - headerGeometry.plus.right;
        assert.ok(trailingSpace >= -1 && trailingSpace <= 21, `${route}: + belongs at the right edge of the header, not merely the group`);
        if (route === "library") {
          assert.ok(headerGeometry.back.right < headerGeometry.actions.left);
          const buttons = await header.locator('button[data-action]').evaluateAll(nodes => nodes.map(node => {
            const box = node.getBoundingClientRect(); return { id:node.dataset.action, y:box.top+box.height/2, width:box.width, height:box.height };
          }));
          assert.deepEqual(buttons.map(button => button.id), ['home','open-search','display-menu','filter-menu','page-menu']);
          assert.ok(buttons.every(button => Math.abs(button.y-buttons[0].y)<=1 && button.width>=44 && button.height>=44));
          assert.equal(await header.locator('[data-library-count]').count(), 1);
        }

        await plus.click();
        const menu = page.locator('[role="menu"]:visible').last();
        await menu.waitFor({ state: "visible" });
        const labels = await menu.locator('button[role^="menuitem"]').allTextContents();
        assert.ok(labels.length > 0, "the + popup exposes actionable menu items");
        assert.equal(labels.some(label => /sample/i.test(label)), false,
          "an existing book library must not offer a sample-book placeholder");
        assert.ok(labels.some(label => label.includes("Removed books and saved records")),
          `${route} + must expose the library archive entry: ${labels}`);
        actionsByRoute[route] = labels.map(label => label.trim());
        await menu.locator('button[role="menuitem"]').first().click();
        await page.waitForFunction(() => window.__libraryCalls.imports === 1);

        const searchTrigger = header.locator('[data-action="open-search"]');
        await searchTrigger.click();
        const searchModal = page.locator('.modal-container.obe-library-native-host[data-library-panel="search"]');
        await searchModal.waitFor({ state: "visible" });
        const searchDialog = searchModal.locator('.obe-home-library-search-panel');
        const searchGeometry = await searchModal.locator(".modal.obe-library-native-modal").evaluate(panel => {
          const rect = panel.getBoundingClientRect();
          return {left:rect.left,right:innerWidth-rect.right,top:rect.top,bottom:innerHeight-rect.bottom,width:rect.width,height:rect.height};
        });
        assert.ok(searchGeometry.width > 0 && searchGeometry.width <= 560,
          `desktop search uses the native bounded floating window: ${JSON.stringify(searchGeometry)}`);
        for (const edge of ["left", "right", "top", "bottom"]) assert.ok(searchGeometry[edge] >= 15,
          `${width}px split-pane search floats inside the Obsidian window with a 16px ${edge} margin: ${JSON.stringify(searchGeometry)}`);
        assert.equal(await searchDialog.locator('[data-focus="search"]').evaluate(node => document.activeElement === node), true,
          "opening search focuses the independent search input");
        await searchDialog.locator('[data-action="close-search"]').click();
        assert.equal(await searchTrigger.evaluate(node => document.activeElement === node), true,
          "closing search restores focus to the initiating page trigger");
      } finally { await page.close(); }
    }
    assert.deepEqual(actionsByRoute.home, actionsByRoute.library,
      "Home and Library + triggers expose the same actual action menu");
  });

  for (const width of [340, 680]) it(`removes obsolete controls and retains the unified display-management choices at ${width}px`, async () => {
    const page = await mount(width);
    try {
      await page.evaluate(() => window.fixture.showLibrary());
      const obsolete = await page.evaluate(() => [
        ".obe-home-library-page .obe-home-library-search-input",
        ".obe-home-library-mode-group",
        '[data-action="sort-menu"]',
        '[data-action="toggle-filters"]',
        '[data-action="mode"]',
        'button[data-focus="manage-removed"]',
      ].map(selector => [selector, document.querySelectorAll(selector).length]));
      assert.deepEqual(obsolete, obsolete.map(([selector]) => [selector, 0]),
        `the migrated Library must not leave the old standalone control selectors: ${JSON.stringify(obsolete)}`);
      const filterTrigger = page.locator('button[data-action="filter-menu"]');
      assert.equal(await filterTrigger.count(), 1, "filter remains a separate lightweight menu from display and management");
      const openFilterMenu = async () => {
        await filterTrigger.click();
        const filterMenu = page.locator('.menu[role="menu"][data-surface="filter"]');
        await filterMenu.waitFor({ state: "visible" });
        return filterMenu;
      };
      const selectionClosesFilterMenu = async () => {
        await page.waitForFunction(() => !document.querySelector('.menu[role="menu"][data-surface="filter"]'));
        assert.equal(await page.locator('.modal-container[data-library-panel="filter"]').count(), 0,
          "filter choices do not mount an old modal drawer");
        assert.equal(await page.locator('[data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]').count(), 0,
          "filter choices do not leave an old close button behind");
      };
      let filterMenu = await openFilterMenu();
      const filterText = await filterMenu.innerText();
      assert.ok(filterText.includes("Reading status") && filterText.includes("Record status"),
        `filter SDK Menu exposes the two named groups: ${filterText}`);
      assert.equal(filterText.includes("Removed books and saved records"), false,
        "removed-record management stays in the separate + menu");
      assert.equal(await page.locator('.modal-container[data-library-panel="filter"]').count(), 0,
        "filter opens without mounting an old modal drawer");
      assert.equal(await page.locator('[data-focus="filter-close"], [data-focus="filter-done"], [data-action="close-filter"]').count(), 0,
        "filter opens without an old close button");
      assert.equal(await filterMenu.locator('[data-menu-id="status:reading"]').count(), 1);

      await filterMenu.locator('[data-menu-id="status:reading"]').click();
      await selectionClosesFilterMenu();
      assert.equal((await page.evaluate(() => window.fixture.captureSession())).status, "reading");
      filterMenu = await openFilterMenu();
      assert.equal(await filterMenu.locator('[data-menu-id="status:reading"]').getAttribute("aria-checked"), "true");
      await filterMenu.locator('[data-menu-id="status:wanted"]').click();
      await selectionClosesFilterMenu();
      assert.equal((await page.evaluate(() => window.fixture.captureSession())).status, "wanted",
        "status choices remain single-select");

      filterMenu = await openFilterMenu();
      await filterMenu.locator('[data-menu-id="additional:withNotes"]').click();
      await selectionClosesFilterMenu();
      assert.deepEqual(await page.evaluate(() => {
        const {status, withNotes} = window.fixture.captureSession(); return {status, withNotes};
      }), {status:"wanted", withNotes:true}, "additional filters remain independently multi-select");
      filterMenu = await openFilterMenu();
      assert.equal(await filterMenu.locator('[data-menu-id="additional:withNotes"]').getAttribute("aria-checked"), "true");
      await filterMenu.locator('[data-menu-id="additional:missingSource"]').click();
      await selectionClosesFilterMenu();
      filterMenu = await openFilterMenu();
      assert.equal(await filterMenu.locator('[data-menu-id="additional:missingSource"]').getAttribute("aria-checked"), "true");
      const reset = filterMenu.locator('[data-menu-id="clear-all-filters"]');
      assert.equal(await reset.isEnabled(), true);
      await reset.click();
      await selectionClosesFilterMenu();
      assert.deepEqual(await page.evaluate(() => {
        const {status, withNotes, missingSource} = window.fixture.captureSession();
        return {status, withNotes, missingSource};
      }), {status:"all", withNotes:false, missingSource:false}, "reset clears the selected filters");

      const menu = await openDisplayMenu(page);
      assert.ok(menu, "the display menu must contain the existing sort and display choices");
      const menuText = await menu.innerText();
      for (const label of ["Sort", "Display", "Recently read", "Recently added", "Title", "List view", "Grid view"])
        assert.ok(menuText.includes(label), `the Library display menu is missing ${label}: ${menuText}`);
      assert.equal(menuText.includes("Removed books and saved records"), false,
        "archive management must not be mixed into sorting or display settings");
      await page.keyboard.press("Escape");
      await page.locator('.obe-home-library-page [data-action="page-menu"]').click();
      const pageMenu = page.locator('.menu[role="menu"][data-surface="page"]');
      await pageMenu.waitFor({ state: "visible" });
      const archive = pageMenu.locator('[data-menu-id="manage-removed"]');
      assert.equal(await archive.count(), 1, "the archive is reachable from the + menu");
      await archive.click();
      await page.waitForSelector(".obe-home-library-management-view");
      await page.locator('[data-action="close-removed-management"]').click();
      assert.equal(await page.locator('button[data-focus="library-actions"]').evaluate(node => document.activeElement === node), true,
        "closing the archive restores focus to the Library + trigger");
      const reopenedDisplay = await openDisplayMenu(page);
      const checkedChoices = await reopenedDisplay.locator('[role="menuitemcheckbox"][aria-checked="true"]').allTextContents();
      assert.equal(checkedChoices.filter(label => ["Recently read", "Recently added", "Title"].some(value => label.includes(value))).length, 1,
        "the unified menu marks one current sort choice");
      assert.equal(checkedChoices.filter(label => ["List view", "Grid view"].some(value => label.includes(value))).length, 1,
        "the unified menu marks one current display choice");
    } finally { await page.close(); }
  });

  it("preserves a long-list semantic anchor through mobile Library rerender", async () => {
    const page = await mount(393, { mobile: true, count: 96, batchSize: 60 });
    try {
      await page.evaluate(() => window.fixture.showLibrary());
      assert.equal(await page.locator(".obe-home-library").getAttribute("data-mobile"), "true",
        "mobile platform comes from the explicit component option, not a narrow desktop width");
      const scroll = page.locator(".obe-home-library-scroll");
      const anchor = page.locator('article[data-book-id="42"]');
      await anchor.waitFor({ state: "visible" });
      await anchor.evaluate(node => node.scrollIntoView({ block: "start" }));
      const before = await page.evaluate(() => {
        const scroll = document.querySelector(".obe-home-library-scroll"), anchor = scroll.querySelector('article[data-book-id="42"]');
        return {bookId:anchor.dataset.bookId,offset:anchor.getBoundingClientRect().top-scroll.getBoundingClientRect().top,scrollTop:scroll.scrollTop};
      });
      assert.ok(before.scrollTop > 0, `fixture must reach the middle of the long Library list: ${JSON.stringify(before)}`);
      await page.evaluate(() => window.fixture.refresh());
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const after = await page.evaluate(() => {
        const scroll = document.querySelector(".obe-home-library-scroll"), anchor = scroll.querySelector('article[data-book-id="42"]');
        return {bookId:anchor?.dataset.bookId,offset:anchor?.getBoundingClientRect().top-scroll.getBoundingClientRect().top,scrollTop:scroll.scrollTop};
      });
      assert.equal(after.bookId, before.bookId, "the same semantic book remains mounted after a rerender");
      assert.ok(Math.abs(after.offset - before.offset) <= 1,
        `mobile long-list rerender keeps the visible book at its prior scroll anchor: ${JSON.stringify({before,after})}`);
    } finally { await page.close(); }
  });
});

it("separates the compact count from the five library controls on narrow screens", async () => {
  const page = await mount(288, { mobile: true, count: 7 });
  try {
    await page.evaluate(() => window.fixture.showLibrary());
    for (const width of [288, 320, 360, 393]) {
      await page.setViewportSize({ width, height: 720 });
      await page.locator("#host").evaluate((node, width) => { node.style.width = width + "px"; }, width);
      for (const label of ["7 books", "1,234+ книги", "共 7 本"]) {
        const result = await page.locator(".obe-home-library-list-toolbar").evaluate((header, label) => {
          const count = header.querySelector("[data-library-count]");
          const visible = [...count.children].find(node => node.getClientRects().length);
          visible.textContent = label;
          const range = document.createRange();
          range.selectNodeContents(visible);
          const text = range.getBoundingClientRect();
          const bounds = header.getBoundingClientRect();
          const buttons = [...header.querySelectorAll("button")].map(node => node.getBoundingClientRect());
          return { text, bounds, buttons };
        }, label);
        const { text, bounds, buttons } = result, reason = JSON.stringify({ width, label, result });
        assert.ok(text.width > 0 && text.left >= bounds.left - 1 && text.right <= bounds.right + 1
          && text.bottom <= bounds.bottom + 1, reason);
        assert.equal(buttons.length, 5);
        for (const b of buttons) {
          assert.ok(b.width >= 44 && b.height >= 44 && b.right <= bounds.right + 1
            && b.top === buttons[0].top, reason);
          assert.ok(text.top >= b.bottom || text.bottom <= b.top || text.right <= b.left || text.left >= b.right, reason);
        }
      }
    }
  } finally { await page.close(); }
});
