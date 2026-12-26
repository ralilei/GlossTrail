import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const styles = await readFile(new URL("styles.css", root), "utf8");
const { outputFiles: [{ text: bundle }] } = await build({
  bundle: true,
  write: false,
  stdin: {
    resolveDir: fileURLToPath(root),
    contents: `import { ReaderGuideModal } from "./src/reader-guide";
      import { setUiLocale } from "./src/i18n";
      window.showGuide = (locale) => {
        setUiLocale(locale);
        let live = true;
        const modal = new ReaderGuideModal({}, { isCurrent: () => live, onClose: () => { live = false; } });
        modal.open();
        return modal;
      };`,
  },
  plugins: [{
    name: "offline-obsidian-modal",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
      esbuild.onLoad({ namespace: "stub", filter: /.*/ }, () => ({
        contents: `export class Modal {
          constructor() {
            this.modalEl = document.createElement("div");
            this.modalEl.className = "modal";
            this.titleEl = document.createElement("h1");
            this.titleEl.className = "modal-title";
            this.contentEl = document.createElement("div");
            this.contentEl.className = "modal-content";
            this.modalEl.append(this.titleEl, this.contentEl);
          }
          setTitle(text) { this.titleEl.textContent = text; }
          open() { document.body.append(this.modalEl); this.onOpen(); }
          close() { this.onClose(); this.modalEl.remove(); }
        }`,
        loader: "js",
      }));
    },
  }],
});

test("the localized reading guide remains navigable and dismissible in a narrow Chromium viewport", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, offline: true });
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
      body{margin:0;display:grid;place-items:center;min-height:100vh;font:16px sans-serif}
      .modal{display:flex;flex-direction:column;box-sizing:border-box;padding:12px}
      .modal-title{font-size:20px;margin:0 0 8px}
      .modal-content{min-height:0} button{font:inherit}
      ${styles}</style>`);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => window.showGuide("ru"));
    const modal = page.locator(".obe-reader-guide-modal");
    assert.ok(await modal.isVisible());
    const setupText = () => modal.locator("section").first().innerText();
    assert.match(await setupText(), /библиотека GlossTrail/);
    assert.doesNotMatch(await setupText(), /\bV3\b/);
    assert.equal(await modal.locator(".modal-title").evaluate(title => document.activeElement === title), true);
    const bounds = await modal.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320);
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 568);
    await modal.locator("nav button").last().click();
    const metrics = await modal.evaluate(root => {
      const content = root.querySelector(".modal-content");
      return { focus: document.activeElement.textContent, top: content.scrollTop,
        width: content.clientWidth, scrollWidth: content.scrollWidth };
    });
    assert.equal(metrics.focus, "Буфер обмена и перевод");
    assert.ok(metrics.top > 0);
    assert.equal(metrics.scrollWidth, metrics.width);
    const close = modal.locator(".obe-reader-guide-close");
    assert.equal(await close.textContent(), "Закрыть");
    await close.click();
    assert.equal(await modal.count(), 0);

    for (const [locale, name] of [["en", "GlossTrail reading library"], ["zh-CN", "循页阅读库"]]) {
      await page.evaluate(value => window.showGuide(value), locale);
      assert.ok((await setupText()).includes(name));
      assert.doesNotMatch(await setupText(), /\bV3\b/);
      await close.click();
    }
  } finally {
    await browser.close();
  }
});
