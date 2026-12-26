import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const stylesPath = new URL("../../styles.css", import.meta.url);
let browser, styles;

before(async () => {
  styles = await readFile(stylesPath, "utf8");
  browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
});

after(async () => { await browser?.close(); });

function recordRows(count) {
  return Array.from({ length: count }, (_, index) => `<li class="obe-g2-retained-highlight">
    <blockquote>Saved highlight ${index + 1}: ${"A retained reading passage with enough text to wrap naturally. ".repeat(3)}</blockquote>
    <p>Retained note ${index + 1}: ${"A read-only note that remains attached to its highlight. ".repeat(2)}</p>
  </li>`).join("");
}

async function mount({ width, height, recordCount }) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
    <body><style>${styles}</style><style>
      html,body{box-sizing:border-box;margin:0;width:100%;height:100%;overflow:hidden}
      body{font:15px/1.5 system-ui,sans-serif;background:rgb(35,37,42);color:rgb(231,233,237)}
      .modal-container{position:fixed;inset:0;z-index:10;box-sizing:border-box}
      .modal{box-sizing:border-box;display:flex;flex-direction:column;min-width:0;border:1px solid rgb(82,86,94);
        background:var(--obe-bg);color:var(--obe-text)}
      .modal-header{position:relative;display:flex;flex:none;align-items:center;min-width:0;padding:12px 68px 8px 16px}
      .modal-header-button{position:absolute;top:8px;right:12px;width:44px;height:44px}
      .modal-content{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0;overflow:hidden}
    </style>
    <div class="modal-container obe-g2-library-sheet-host">
      <section class="modal obe-g2-lifecycle-modal obe-g2-retained-record-modal"
        style="--obe-bg:rgb(35,37,42);--obe-text:rgb(231,233,237);--obe-ui:rgb(51,54,61);--obe-border:rgb(82,86,94);--obe-accent:rgb(172,153,255);--obe-muted:rgb(167,171,180)">
        <header class="modal-header"><h2 class="modal-title">Retained reading title</h2>
          <button class="modal-header-button obe-g2-sheet-close" type="button" aria-label="Close">×</button>
        </header>
        <div class="modal-content"><div class="obe-g2-dialog obe-g2-retained-records">
          <div class="obe-g2-dialog-body">
            <section class="obe-g2-retained-progress" role="group" aria-label="Progress"><p>Progress: 42%</p></section>
            <section class="obe-g2-retained-record-section" aria-label="Bookmarks">
              <h3>Bookmarks (1)</h3><ul class="obe-g2-retained-record-list"><li>Saved bookmark quote</li></ul>
            </section>
            <section class="obe-g2-retained-record-section" aria-label="Notes and exports">
              <h3>Notes and exports (${recordCount})</h3><ul class="obe-g2-retained-record-list">${recordRows(recordCount)}</ul>
            </section>
          </div>
        </div></div>
      </section>
    </div>
    <script>window.__closeCount=0;document.querySelector('.obe-g2-sheet-close').addEventListener('click',()=>{
      window.__closeCount++;document.querySelector('.modal-container').remove();
    });</script></body></html>`;
  await page.setContent(html, { waitUntil: "load" });
  await page.locator(".obe-g2-library-sheet-host .obe-g2-retained-record-modal").waitFor({ state: "visible" });
  return page;
}

async function geometry(page) {
  return page.evaluate(() => {
    const modal = document.querySelector(".obe-g2-library-sheet-host .obe-g2-retained-record-modal");
    const body = modal.querySelector(".obe-g2-dialog-body");
    const close = modal.querySelector('.obe-g2-sheet-close');
    const rect = node => {
      const value = node.getBoundingClientRect();
      return { top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      modal: rect(modal),
      body: { ...rect(body), clientHeight: body.clientHeight, scrollHeight: body.scrollHeight,
        scrollTop: body.scrollTop, overflowY: getComputedStyle(body).overflowY },
      header: rect(modal.querySelector(".modal-header")),
      close: { ...rect(close), display: getComputedStyle(close).display, pointerEvents: getComputedStyle(close).pointerEvents },
    };
  });
}

async function assertCloseWorks(page, measured) {
  assert.ok(measured.close.width >= 44 && measured.close.height >= 44,
    `the visible sheet close action needs a 44px hit target: ${JSON.stringify(measured.close)}`);
  assert.ok(measured.close.right <= measured.viewport.width + 1 && measured.close.bottom <= measured.viewport.height + 1,
    `the sheet close action must remain inside the viewport: ${JSON.stringify(measured.close)}`);
  assert.notEqual(measured.close.display, "none");
  assert.notEqual(measured.close.pointerEvents, "none");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await page.evaluate(() => window.__closeCount), 1, "the actual sheet close action must dispatch exactly once");
  assert.equal(await page.locator(".obe-g2-retained-record-modal").count(), 0, "closing must dismiss the sheet");
}

describe("Not imported retained-record mobile sheet real Chromium layout", { concurrency: false }, () => {
  it("fits 320px portrait, scrolls long records in the body, and keeps Close clickable", async () => {
    const page = await mount({ width: 320, height: 568, recordCount: 18 });
    try {
      const measured = await geometry(page);
      assert.ok(measured.documentWidth <= measured.viewport.width + 1,
        `320px sheet must not widen the document: ${JSON.stringify(measured)}`);
      assert.ok(measured.modal.height < measured.viewport.height,
        `the sheet must remain shorter than the viewport: ${JSON.stringify(measured)}`);
      assert.ok(measured.body.scrollHeight > measured.body.clientHeight,
        `long records must overflow the body scroller rather than the sheet: ${JSON.stringify(measured.body)}`);
      assert.equal(measured.body.overflowY, "auto");
      await page.locator(".obe-g2-dialog-body").evaluate(body => { body.scrollTop = body.scrollHeight; });
      const scrolled = await geometry(page);
      assert.ok(scrolled.body.scrollTop > 0, "long retained records must be reachable by scrolling the body");
      await assertCloseWorks(page, scrolled);
    } finally { await page.close(); }
  });

  it("keeps the long-content sheet shorter than a landscape viewport and the header reachable", async () => {
    const page = await mount({ width: 844, height: 390, recordCount: 18 });
    try {
      const measured = await geometry(page);
      assert.ok(measured.modal.height < measured.viewport.height,
        `the landscape sheet must not consume the full viewport: ${JSON.stringify(measured)}`);
      assert.ok(measured.body.scrollHeight > measured.body.clientHeight,
        `the landscape body must scroll independently: ${JSON.stringify(measured.body)}`);
      assert.ok(measured.close.top <= measured.body.top && measured.close.bottom <= measured.modal.bottom + 1,
        `the single top close must remain within the sheet: ${JSON.stringify(measured)}`);
      await page.locator(".obe-g2-dialog-body").evaluate(body => { body.scrollTop = body.scrollHeight; });
      await assertCloseWorks(page, await geometry(page));
    } finally { await page.close(); }
  });

  it("sizes a short record sheet to its content instead of stretching it to full screen", async () => {
    const page = await mount({ width: 320, height: 568, recordCount: 0 });
    try {
      const measured = await geometry(page);
      assert.ok(measured.modal.height < measured.viewport.height * 0.78,
        `a short retained-record sheet should remain content-sized below the max-height cap: ${JSON.stringify(measured)}`);
      assert.ok(measured.body.scrollHeight <= measured.body.clientHeight + 1,
        `short records should not create needless scrolling: ${JSON.stringify(measured.body)}`);
      await assertCloseWorks(page, measured);
    } finally { await page.close(); }
  });
});
