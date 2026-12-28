import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const styles = await readFile(new URL("styles.css", root), "utf8");
const { outputFiles: [{ text: bundle }] } = await build({
  write: false,
  bundle: true,
  stdin: {
    resolveDir: fileURLToPath(root),
    contents: `import { createReaderUi } from "./src/reader-ui";
      window.mountReader = (id, leafHost) => {
        const root = document.getElementById(id);
        return createReaderUi({
          root, leafHost, area: root.querySelector(".obe-area"),
          title: root.querySelector("span:nth-of-type(1)"),
          page: root.querySelector("span:nth-of-type(2)"),
          percent: root.querySelector("span:nth-of-type(3)"),
          uiText: key => key, icon() {},
          actions: [{ id: "notes", label: "Notes", run() {} }],
          getPosition: () => ({ current: 2, total: 8, scrollMode: false, ready: true }),
          navigate() {}, onObjectClick: () => false, clearSelection() {}, onSelectionGesture() {},
          requestClose() { window.closedReader = id; }, isCurrent: () => true, isProgrammaticScroll: () => false,
        });
      };`,
  },
});

test("host bars leave the paper and controls visible in only the overlapping Reader leaf", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    const leaf = (id) => `<div class="workspace-leaf-content"><div class="obe-reader-v2" id="${id}">
      <div class="obe-area">Reading text</div><span>Book</span><span>3 / 8</span><span>37%</span>
    </div></div>`;
    await page.setContent(`<!doctype html><style>${styles}
      body { margin:0; }
      .app-container { display:flex; height:100vh; }
      .workspace-leaf-content { width:50%; height:100%; }
      .obe-reader-v2 { height:100%; --safe-area-inset-bottom:12px; }
      .status-bar,.mobile-navbar { position:fixed; width:340px; bottom:0; right:0;
        height:34px; background:#888; z-index:50; display:block; transform:none; }
      .mobile-navbar { height:46px; }
      [hidden] { display:none !important; }
    </style><div class="app-container">${leaf("left")}${leaf("right")}
      <div class="status-bar">Obsidian status</div></div>`);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => {
      window.leftReader = window.mountReader("left", "desktop");
      window.rightReader = window.mountReader("right", "desktop");
      window.leftReader.setVisible(true);
      window.rightReader.setVisible(true);
    });
    const measurements = () => page.evaluate(() => {
      const right = document.getElementById("right");
      const left = document.getElementById("left");
      const inset = element => element.style.getPropertyValue("--obe-reader-leaf-bottom-inset");
      const bar = document.querySelector(".status-bar,.mobile-navbar");
      return {
        left: inset(left), right: inset(right), barTop: bar?.getBoundingClientRect().top ?? 0,
        bodyBottom: right.querySelector(".obe-area").getBoundingClientRect().bottom,
        barControlBottom: window.rightReader.positionButton.getBoundingClientRect().bottom,
        menuBottom: window.rightReader.menuButton.getBoundingClientRect().bottom,
        safeBottom: right.getBoundingClientRect().bottom - right.querySelector(".obe-area").getBoundingClientRect().bottom,
      };
    });
    const withStatus = await measurements();
    assert.equal(withStatus.right, "34px");
    assert.equal(withStatus.left, "");
    assert.ok(withStatus.bodyBottom < withStatus.barTop);
    assert.ok(withStatus.barControlBottom < withStatus.barTop);
    assert.ok(withStatus.menuBottom < withStatus.barTop);
    // A hidden tab has no geometry. Its first frame on return must already
    // reserve the status bar, without resizing the paginated text twice.
    const restored = await page.evaluate(async () => {
      const root = document.getElementById("right");
      const area = root.querySelector(".obe-area");
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const height = area.clientHeight;
      root.parentElement.hidden = true;
      await frame(); await frame(); await frame();
      root.parentElement.hidden = false;
      const first = area.clientHeight;
      await frame(); await frame();
      return { height, first, settled: area.clientHeight };
    });
    assert.equal(restored.first, restored.height);
    assert.equal(restored.settled, restored.height);
    // A real host resize while the leaf is hidden is applied once it has geometry.
    await page.evaluate(async () => {
      const root = document.getElementById("right");
      root.parentElement.hidden = true;
      document.querySelector(".status-bar").style.height = "42px";
      for (let i = 0; i < 3; i++) await new Promise(resolve => requestAnimationFrame(resolve));
      root.parentElement.hidden = false;
    });
    await page.waitForFunction(() => document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-bottom-inset") === "42px");
    assert.ok((await measurements()).bodyBottom < (await measurements()).barTop);
    const menu = page.locator("#right .obe-reader-ui-bottom .obe-reader-menu-button");
    await menu.click();
    assert.equal(await page.locator("#right .obe-reader-menu-veil").isVisible(), true);
    await page.evaluate(() => {
      window.rightReader.closeMenu();
      document.querySelector(".status-bar").hidden = true;
    });
    await page.waitForFunction(() => !document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-bottom-inset"));
    assert.equal((await measurements()).safeBottom, 64); // 12px safe area + Reader paper gap.

    await page.evaluate(() => {
      const oldBar = document.querySelector(".status-bar");
      const bar = oldBar.ownerDocument.createElement("div");
      bar.className = "status-bar";
      bar.style.height = "58px";
      oldBar.replaceWith(bar);
    });
    await page.waitForFunction(() => document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-bottom-inset") === "58px");
    assert.ok((await measurements()).menuBottom < (await measurements()).barTop);

    await page.evaluate(() => {
      window.rightReader.dispose();
      document.querySelector(".status-bar").className = "mobile-navbar";
      window.rightReader = window.mountReader("right", "mobile");
      window.rightReader.setVisible(true);
    });
    assert.equal((await measurements()).right, "58px");
    // The file leaf is under its own floating header. A header from another
    // leaf may occupy the same viewport without owning this Reader.
    const topInset = () => page.evaluate(() => document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-top-inset"));
    await page.evaluate(() => {
      for (const [id, bottom] of [["left", 146], ["right", 76]]) {
        const header = document.createElement("div");
        header.className = "view-header";
        Object.assign(header.style, {position:"fixed",top:"24px",right:0,width:"440px",height:bottom-24+"px",zIndex:2000,
          pointerEvents:id === "left" ? "none" : "auto"});
        document.getElementById(id).before(header);
      }
    });
    await page.waitForFunction(() => document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-top-inset") === "76px", null, {timeout: 3000});
    const close = page.locator("#right .obe-reader-close-button");
    assert.ok(await close.evaluate(el => el.getBoundingClientRect().top >= 76));
    await close.click({ timeout:2000 });
    assert.equal(await page.evaluate(() => window.closedReader), "right");
    assert.ok(await page.locator("#right .obe-area").evaluate(el => el.getBoundingClientRect().top >= 128));
    await page.evaluate(() => { document.getElementById("right").parentElement.querySelector(".view-header").hidden = true; });
    await page.waitForFunction(() => !document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-top-inset"), null, {timeout: 3000});
    assert.equal(await topInset(), "");
    await page.evaluate(() => { document.getElementById("right").parentElement.querySelector(".view-header").hidden = false; });
    await page.waitForFunction(() => document.getElementById("right").style.getPropertyValue("--obe-reader-leaf-top-inset") === "76px", null, {timeout: 3000});
    await page.evaluate(() => {
      window.rightReader.dispose();
      window.rightReader = window.mountReader("right"); // Fullscreen host owns its own safe-area geometry.
      window.rightReader.setVisible(true);
    });
    assert.equal((await measurements()).right, "");
    assert.equal(await topInset(), "");
    assert.equal((await measurements()).safeBottom, 64);
  } finally {
    await browser.close();
  }
});
