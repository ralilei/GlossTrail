import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = new URL("../../", import.meta.url);
const styles = await readFile(new URL("styles.css", root), "utf8");
const { outputFiles: [{ text: harness }] } = await build({
  bundle: true,
  write: false,
  stdin: {
    resolveDir: fileURLToPath(root),
    contents: `import { G2DuplicateModal } from "./src/v3-library-orchestration.js";
      window.showChoices = (choices, interrupted = false) => {
        window.selection = null;
        new G2DuplicateModal({}, choices, (value) => { window.selection = value; }, interrupted).open();
      };`,
  },
  plugins: [{
    name: "offline-obsidian-modal",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "host" }));
      esbuild.onLoad({ namespace: "host", filter: /.*/ }, () => ({
        contents: `
          export class Modal {
            constructor() {
              this.modalEl = document.createElement("div");
              this.modalEl.className = "modal";
              this.modalEl.innerHTML = '<header><button aria-label="Close">×</button></header><div class="modal-content"></div>';
              this.modalEl.querySelector("header button").onclick = () => this.close();
              this.contentEl = this.modalEl.querySelector(".modal-content");
              this.contentEl.addClass = (...classes) => this.contentEl.classList.add(...classes);
              this.contentEl.empty = () => this.contentEl.replaceChildren();
              this.contentEl.createEl = (tag, { text }) => {
                const node = this.contentEl.appendChild(document.createElement(tag));
                node.textContent = text;
                return node;
              };
            }
            open() { document.body.append(this.modalEl); this.onOpen(); }
            close() { this.modalEl.remove(); this.onClose(); }
          }
          export const Platform = { isMobile: true, isPhone: true };
          export class FileSystemAdapter {}
          export class CapacitorAdapter {}
          export class FuzzySuggestModal {}
          export class View {}
          export class ItemView extends View {}
          export class Menu {}
          export class Notice {}
          export class PluginSettingTab {}
          export class Scope {}
          export class Setting {}
          export class TFile {}
          export class TFolder {}
          export function addIcon() {}
          export function setIcon() {}
          export function getLanguage() { return "en"; }
          export function requireApiVersion() { return true; }
          export function requestUrl() {}
        `,
        loader: "js",
      }));
    },
  }],
});

test("the Android-width duplicate import dialog displays the whole choice and keeps its native actions", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, offline: true,
    });
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        * { box-sizing: border-box }
        body { margin:0; display:grid; place-items:center; min-height:100vh; font:14px system-ui,sans-serif }
        .modal { width:calc(100% - 24px); max-height:80vh; display:flex; flex-direction:column; overflow:hidden }
        header { height:56px; flex:none; display:flex; justify-content:flex-end }
        .modal-content { padding:0 16px 16px; overflow:auto }
        .modal-content button {
          width:100%; height:44px; padding:0 12px; display:inline-flex;
          align-items:center; justify-content:center; white-space:nowrap; font:inherit
        }
        ${styles}
      </style>`);
    await page.addScriptTag({ content: harness });

    const orbit = { bookId: "b6061ad4-test", label: "QA Orbit A · 轨道观测 (QA Orbit A · 轨道观测.epub, b6061ad4)" };
    const modal = page.locator(".modal");
    const choice = modal.getByRole("button", { name: `Open ${orbit.label}`, exact: true });
    const layout = (button) => button.evaluate(node => {
      const box = node.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = Array.from(range.getClientRects());
      const content = node.closest(".modal-content");
      return {
        wraps: lines.length > 1,
        textFits: lines.every(line => line.left >= box.left && line.right <= box.right && line.top >= box.top && line.bottom <= box.bottom),
        panelFits: content.scrollWidth === content.clientWidth,
      };
    });
    const expectedLayout = { wraps: true, textFits: true, panelFits: true };
    await page.evaluate(choices => window.showChoices(choices), [orbit]);
    assert.deepEqual(await layout(choice), expectedLayout);
    await choice.tap();
    assert.deepEqual(await page.evaluate(() => window.selection), { kind: "open", bookId: orbit.bookId });
    assert.equal(await modal.count(), 0);

    const blocked = { attemptId: "blocked", blocked: true, label: "Blocked prior attempt" };
    const pending = { attemptId: "pending", token: "pending-token", label: `QA Atlas (/${"unbroken".repeat(16)}.epub)` };
    await page.evaluate(choices => window.showChoices(choices, true), [blocked, pending]);
    const resume = modal.getByRole("button", { name: `Continue ${pending.label}`, exact: true });
    assert.deepEqual(await layout(resume), expectedLayout);
    assert.equal(await modal.getByRole("button", { name: `Continue ${blocked.label}`, exact: true }).isDisabled(), true);
    await resume.tap();
    assert.deepEqual(await page.evaluate(() => window.selection), { kind: "resume", attemptId: pending.attemptId, token: pending.token });

    await page.evaluate(choices => window.showChoices(choices), [orbit]);
    await modal.getByRole("button", { name: "Import as separate copy", exact: true }).tap();
    assert.deepEqual(await page.evaluate(() => window.selection), { kind: "copy" });

    await page.evaluate(choices => window.showChoices(choices), [orbit]);
    await modal.getByRole("button", { name: "Close", exact: true }).tap();
    assert.deepEqual(await page.evaluate(() => window.selection), { kind: "cancel" });
  } finally {
    await browser.close();
  }
});
