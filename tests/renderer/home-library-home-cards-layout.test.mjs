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
    const ready = value => ({ status:"ready", value });
    const base = (bookId, title, authors = ["Book author"]) => ({ bookId, title, authors,
      libraryMembership:ready("active"), reading:ready({hasResume:false,hasHistory:false}),
      intent:ready({wanted:false,completed:false}), source:ready("available"), notes:ready({highlights:0,withNotes:0}) });
    const longTitle = "这是一个需要自然换行并在第二行末尾显示省略号的长书名".repeat(3);
    window.mountHome = recentOnly => {
      const root = document.querySelector("#host");
      const books = recentOnly ? [base("new", "Newly Added Book", ["New Author"]) ] : [
        {...base("reading", longTitle), reading:ready({hasResume:true,hasHistory:true,progress:0.427})},
        {...base("completed", "UnbrokenEnglishBookTitle".repeat(6)), reading:ready({hasResume:false,hasHistory:true}), intent:ready({wanted:false,completed:true})},
        {...base("wanted", "Wanted Book", ["Hidden Author"]), intent:ready({wanted:true,completed:false})},
        {...base("unknown", "Unknown Progress"), reading:{status:"loading"}, intent:ready({wanted:true,completed:false})},
        {...base("unknown-membership", "Hidden Membership"), libraryMembership:{status:"loading"}, intent:ready({wanted:true,completed:false})}
      ];
      window.surfaceFixture = createLibrarySurfaceHostFixture(root);
      return createHomeLibraryUi({root, surfaceHost:window.surfaceFixture.surfaceHost,
        snapshot:{workspaceKey:"home-card-layout",status:"ready",books}, isCurrent:()=>true,
        uiText:(key,...args)=>key.replace(/\\{(\\d+)\\}/g,(_,index)=>String(args[Number(index)])),
        onOpenBook:()=>{}, onImport:()=>{} });
    };`,
    resolveDir: root, loader: "ts", sourcefile: "home-library-home-cards-fixture.ts" }, bundle: true, write: false, format: "iife", target: "chrome120" });
  javascript = compiled.outputFiles[0].text;
  styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  browser = await chromium.launch({ headless:true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});
after(async () => { await browser?.close(); });
async function mount(recentOnly = false) {
  const page = await browser.newPage({ viewport:{width:1400,height:900} });
  await page.setContent(`<!doctype html><style>${styles}</style><style>
    body{margin:0;font:15px/1.5 system-ui,sans-serif;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--interactive-accent:#6046bf;--background-modifier-border:#ccc}
    #host{width:393px;height:700px} button{white-space:nowrap} button span{white-space:inherit}
  </style><div id="host"></div>`);
  await page.addScriptTag({content:javascript});
  await page.evaluate(value => { window.fixture = window.mountHome(value); }, recentOnly);
  return page;
}

describe("Home horizontal shelves and wanted-card geometry", {concurrency:false}, () => {
  it("uses matching theme blocks and clamps Continue/Completed titles to two lines", async () => {
    const page = await mount();
    try {
      const geometry = await page.evaluate(() => {
        const measure = id => {
          const card = document.querySelector(`[data-book-id="${id}"]`), title = card.querySelector(".obe-home-library-book-title");
          const style = getComputedStyle(title), rect = title.getBoundingClientRect(), cardRect = card.getBoundingClientRect();
          const cover = card.querySelector('.obe-home-library-cover').getBoundingClientRect();
          const menu = card.querySelector('[data-action="book-menu"]').getBoundingClientRect();
          const values = {background:getComputedStyle(card).backgroundColor, clamp:style.webkitLineClamp,
            lineHeight:parseFloat(style.lineHeight), titleHeight:rect.height, titleWidth:rect.width,
            cardWidth:cardRect.width, coverWidth:cover.width, coverHeight:cover.height,
            inset:cover.left-cardRect.left, menuWidth:menu.width, menuHeight:menu.height};
          title.style.webkitLineClamp = 'unset';
          const unclampedHeight = title.getBoundingClientRect().height;
          title.style.removeProperty('-webkit-line-clamp');
          const original = title.textContent; title.textContent = '书';
          const shortHeight = title.getBoundingClientRect().height; title.textContent = original;
          return {...values, unclampedHeight, shortHeight};
        };
        const wanted = document.querySelector('.obe-home-library-wanted-card[data-book-id="wanted"]');
        const cover = wanted.querySelector(".obe-home-library-cover").getBoundingClientRect();
        const menu = wanted.querySelector('[data-action="book-menu"]').getBoundingClientRect();
        const unknown = document.querySelector('.obe-home-library-wanted-card[data-book-id="unknown"]');
        return {reading:measure("reading"), completed:measure("completed"),
          wanted:{width:wanted.getBoundingClientRect().width,coverWidth:cover.width,coverHeight:cover.height,
            status:wanted.querySelector(".obe-home-library-book-progress").textContent,menuWidth:menu.width},
          unknownStatus:unknown.querySelector(".obe-home-library-book-progress").textContent,
          hiddenMembership:document.querySelector('[data-book-id="unknown-membership"]') === null};
      });
      assert.equal(geometry.reading.background, "rgb(238, 238, 238)");
      assert.equal(geometry.completed.background, geometry.reading.background);
      for (const card of [geometry.reading, geometry.completed]) {
        assert.equal(card.clamp, "2");
        assert.ok(Math.abs(card.titleHeight - card.lineHeight * 2) <= 1, `long title must use exactly two lines: ${JSON.stringify(card)}`);
        assert.ok(card.unclampedHeight > card.titleHeight + 1, 'title actually has overflowing text to truncate');
        assert.ok(Math.abs(card.shortHeight - card.lineHeight) <= 1, 'short title uses one natural line');
        assert.equal(card.coverWidth,48); assert.equal(card.coverHeight,72); assert.equal(card.inset,4);
        assert.ok(card.menuWidth >= 44 && card.menuHeight >= 44);
        assert.ok(card.cardWidth > card.titleWidth);
      }
      assert.equal(geometry.wanted.width, 128);
      assert.equal(geometry.wanted.coverWidth, 128);
      assert.ok(Math.abs(geometry.wanted.coverHeight - 192) <= 1, `wanted cover keeps 2:3 proportion: ${JSON.stringify(geometry.wanted)}`);
      assert.equal(geometry.wanted.status, "Want to read");
      assert.ok(geometry.wanted.menuWidth >= 44);
      assert.equal(geometry.unknownStatus, "Reading state loading…");
      assert.equal(geometry.hiddenMembership, true);
    } finally { await page.close(); }
  });

  for (const width of [343, 680]) for (const resumed of [false, true]) it(`keeps the Home entry still and presents only the final shelf (${width}px, resumed=${resumed})`, async () => {
    const page = await mount(true);
    try {
      const frames = await page.evaluate(async ({width,resumed}) => {
        document.querySelector('#host').style.width = `${width}px`;
        const ready = value => ({status:'ready', value});
        const book = (bookId, reading, membership='active') => ({bookId, title:'浮生六记 · 闲情记趣',authors:['沈复'],libraryMembership:ready(membership),
          reading, intent:ready({wanted:false,completed:false}),source:ready('available'),notes:ready({highlights:0,withNotes:0})});
        const unread = ready({hasResume:false,hasHistory:false});
        const update = reading => window.fixture.update({workspaceKey:'home-card-layout',status:'ready',books:[book('reading',reading),book('new',unread),book('removed',unread,'removed')]});
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const bounds = sel => { const rect=document.querySelector(sel).getBoundingClientRect(); return [rect.top, rect.bottom]; };
        update({status:'loading'}); await frame();
        const before = bounds('.obe-home-library-entry');
        const provisional = document.querySelectorAll('.obe-home-library-section, .obe-home-library-skeleton').length;
        update(resumed ? ready({hasResume:true,hasHistory:true,progress:0.03}) : unread); await frame();
        return {before, provisional, after:bounds('.obe-home-library-entry'), shelves:Array.from(document.querySelectorAll('[data-shelf]'),e=>e.dataset.shelf)};
      }, {width,resumed});
      assert.equal(frames.provisional,0); assert.deepEqual(frames.shelves,[resumed?'reading':'recent']);
      for (let edge=0;edge<2;edge++) assert.ok(Math.abs(frames.before[edge]-frames.after[edge])<=1,JSON.stringify(frames));
    } finally { await page.close(); }
  });

  it("does not change Recently added card content or cover sizing", async () => {
    const page = await mount(true);
    try {
      const card = page.locator('.obe-home-library-wish-card[data-book-id="new"]');
      const values = await card.evaluate(node => {
        const cover = node.querySelector(".obe-home-library-cover").getBoundingClientRect();
        return {wanted:node.classList.contains("obe-home-library-wanted-card"), width:node.getBoundingClientRect().width,
          coverWidth:cover.width, coverHeight:cover.height, title:node.querySelector(".obe-home-library-book-title")?.textContent,
          author:node.querySelector(".obe-home-library-book-author")?.textContent,
          progress:node.querySelector(".obe-home-library-book-progress")?.textContent};
      });
      assert.deepEqual(values, {wanted:false,width:112,coverWidth:112,coverHeight:168,title:"Newly Added Book",author:"New Author",progress:undefined});
    } finally { await page.close(); }
  });
});
