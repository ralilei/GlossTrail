import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const css = await readFile(new URL("../../styles.css", import.meta.url), "utf8");

test("note exit choices avoid system bars and keep the reader palette under opposing host themes", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><style>${css}
      body { margin:0; --safe-area-inset-top:24px; }
      body.is-mobile button:not(.clickable-icon) { color:#ededed; background:white; white-space:nowrap; }
      .obe-fullscreen-modal { position:fixed; inset:0; width:100%; height:100%; }
    </style><body class="is-mobile is-android">
    <div class="modal obe-v3-reader-modal obe-fullscreen-modal">
      <div class="modal-content obe-reader-v2 obe-fullscreen-content">
        <div class="obe-flow">${["yellow","green","blue","pink"].map((color, i) =>
          `<span class="obe-hl" data-obe-v3-${i ? "pending-highlight" : "highlight"}="x" data-obe-hl-color="${color}">Mark</span>`).join("")}</div>
        <div class="obe-reader-sheet obe-reader-note-sheet">
          <div class="obe-reader-sheet-header"><div class="obe-reader-sheet-title">Note</div></div>
          <div class="obe-reader-sheet-body obe-v3-note-exit-prompt">Save changes before closing?</div>
          <div class="obe-reader-sheet-footer obe-setup-foot obe-v3-note-exit-actions">
            <button class="obe-setup-btn obe-v3-note-save">Save and close</button>
            <button class="obe-setup-btn obe-v3-note-discard">Discard changes</button>
            <button class="obe-setup-btn obe-v3-note-continue">Continue editing</button>
          </div>
        </div>
      </div>
    </div></body>`);
    for (const [width, height, bottom, keyboard] of [
      [360,640,48,0], [288,590,0,0], [640,360,16,0], [390,844,56,300], [360,640,48,0],
    ]) {
      await page.setViewportSize({ width, height });
      for (const dark of [true, false]) {
        const result = await page.evaluate(({ bottom, keyboard, dark }) => {
          const root = document.querySelector(".obe-reader-v2");
          const panel = root.querySelector(".obe-reader-sheet");
          document.body.style.setProperty("--background-primary", dark ? "white" : "black");
          root.style.setProperty("--safe-area-inset-bottom", bottom + "px");
          root.style.setProperty("--obe-bg", dark ? "#142025" : "#fbfcf9");
          root.style.setProperty("--obe-ui", dark ? "#1e2c31" : "#eef4f1");
          root.style.setProperty("--obe-text", dark ? "#e1eae9" : "#203537");
          panel.classList.toggle("obe-v3-keyboard-overlay", keyboard > 0);
          panel.style.setProperty("--obe-v3-keyboard-bottom-reserve", keyboard + "px");
          panel.style.setProperty("--obe-v3-keyboard-visible-width", innerWidth + "px");
          panel.style.setProperty("--obe-v3-keyboard-local-top", "24px");
          panel.style.setProperty("--obe-v3-keyboard-local-left", "0px");
          function luminance(color) {
            const rgb = color.match(/[\d.]+/g).map(Number);
            if (rgb[3] === 0) throw Error("transparent paint");
            return rgb.slice(0,3).map(c => c/255).reduce((sum,c,i) =>
              sum + [0.2126,0.7152,0.0722][i] * (c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4), 0);
          }
          const contrast = [...root.querySelectorAll("button,.obe-hl")].map(el => {
            const style = getComputedStyle(el);
            const a = luminance(style.color), b = luminance(style.backgroundColor);
            return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
          });
          const strip = getComputedStyle(root, "::after");
          const clear = [...root.querySelectorAll("button")].every(el => {
            const r = el.getBoundingClientRect();
            return r.height >= 44 && r.bottom <= innerHeight - Math.max(48, bottom, keyboard)
              && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth
              && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === el;
          });
          const flow = root.querySelector(".obe-flow");
          const mark = flow.firstElementChild;
          const previews = ["yellow", "green", "blue", "pink"].map(color =>
            getComputedStyle(mark, "::highlight(obe-highlight-preflight-" + color + ")").color);
          mark.setAttribute("data-obe-v3-highlight-preview", "transparent");
          const erased = getComputedStyle(mark).backgroundColor === "rgba(0, 0, 0, 0)" && getComputedStyle(mark).color === getComputedStyle(flow).color;
          mark.removeAttribute("data-obe-v3-highlight-preview");
          flow.classList.add("obe-v3-highlights-untrusted");
          const inherited = getComputedStyle(mark).backgroundColor === "rgba(0, 0, 0, 0)" && getComputedStyle(flow.firstElementChild).color === getComputedStyle(flow).color;
          flow.classList.remove("obe-v3-highlights-untrusted");
          return { clear, inherited, contrast, previews, erased, status:strip.backgroundColor, height:strip.height };
        }, { bottom, keyboard, dark });
        const details = JSON.stringify({ width, height, keyboard, dark, result });
        assert.ok(result.clear && result.inherited && result.erased, details);
        assert.deepEqual(result.previews, Array(4).fill("rgb(23, 36, 41)"));
        assert.ok(Math.min(...result.contrast) >= 4.5, details);
        assert.equal(result.height, "24px");
        assert.equal(result.status, "rgb(117, 117, 117)");
      }
    }
  } finally { await browser.close(); }
});

test("Android covers only the OS insets during loading and hidden reading, leaving iOS on paper", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 640 } });
    await page.setContent(`<style>${css}</style><body class="is-mobile is-android is-hidden-nav"
      style="margin:0;--safe-area-inset-top:24px;--obe-extra-top:60px">
      <div class="modal obe-fullscreen-modal obe-v3-reader-modal">
        <div class="modal-content obe-fullscreen-content obe-reader-v2" data-obe-chrome="hidden"><div class="obe-area"></div></div>
        <div class="obe-reader-loading"></div>
      </div>`);
    for (const inset of [48, 24, 0]) {
      const strips = await page.evaluate(bottom => {
        document.body.style.setProperty("--safe-area-inset-bottom", bottom + "px");
        return [...document.querySelectorAll(".obe-fullscreen-modal > div")].map(surface =>
          ["::after", "::before"].map(side => {
            const style = getComputedStyle(surface, side);
            return [style.height, style.backgroundColor, style.pointerEvents];
          }));
      }, inset);
      for (const pair of strips) assert.deepEqual(pair, ["24px", inset + "px"].map(h => [h, "rgb(117, 117, 117)", "none"]));
    }
    assert.equal(await page.evaluate(() => {
      document.body.classList.replace("is-android", "is-ios");
      return [...document.querySelectorAll(".obe-fullscreen-modal > div")].every(surface =>
        ["::after", "::before"].every(side => getComputedStyle(surface, side).content === "none"));
    }), true);
  } finally { await browser.close(); }
});

test("stacked desktop notices leave the reader Save button clickable without dismissing notices", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><style>
      body { margin:0 }
      .obe-reader-v2 { position:relative; height:630px; top:80px; overflow:hidden; }
      .notice-container { position:fixed; top:22px; right:0; width:320px; padding:10px; box-sizing:border-box;
        z-index:60; overflow:hidden; pointer-events:none; transition:all 150ms }
      .notice { height:50px; pointer-events:auto; margin-bottom:14px; background:black; color:white }
      ${css}</style>
      <div class="obe-reader-v2">
        <button class="wide-control" style="position:absolute;left:220px">More</button>
        <div class="obe-reader-sheet obe-reader-note-sheet" hidden>
          <div class="obe-reader-sheet-header"><div class="obe-reader-note-actions">
            <button class="obe-reader-sheet-action obe-reader-note-done">Save</button>
          </div></div>
        </div>
      </div>
      <div class="notice-container"><div class="notice">Highlight saved</div><div class="notice">Highlight saved</div><div class="notice">Note saved</div></div>`);
    const bundle = await build({ entryPoints: [new URL("../../src/reader-host/document-events.ts", import.meta.url).pathname],
      bundle: true, write: false, format: "iife", globalName: "readerDocument" });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    for (const [width, pane] of [[480, 136], [1024, 1024], [1024, 735], [1024, 320], [620, 340], [360, 360]]) {
      await page.setViewportSize({ width, height: 800 });
      const result = await page.evaluate(pane => {
        const root = document.querySelector(".obe-reader-v2");
        const sheet = root.querySelector(".obe-reader-note-sheet");
        const button = root.querySelector(".obe-reader-note-done");
        const stack = document.querySelector(".notice-container");
        root.style.width = pane + "px";
        root.style.marginLeft = pane === 136 ? "344px" : "0";
        sheet.hidden = true;
        readerDocument.setReaderNoticeAction(document, root, null);
        root.scrollLeft = 101;
        const before = root.scrollLeft;
        sheet.hidden = false;
        readerDocument.setReaderNoticeAction(document, root, "note");
        const b = button.getBoundingClientRect();
        const box = stack.getBoundingClientRect();
        return {
          aligned: (pane !== 136 || before === 101) && sheet.getBoundingClientRect().left === root.getBoundingClientRect().left,
          hits: [6, 22, 38].every(y => button.contains(document.elementFromPoint(b.left + 22, b.top + y))),
          onScreen: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
          notices: [...stack.children].every(el => {
            const n = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(n.left + 8, n.top + 8));
          }),
        };
      }, pane);
      assert.deepEqual(result, { aligned: true, hits: true, onScreen: true, notices: true }, JSON.stringify({ width, pane, result }));
      await page.locator(".obe-reader-note-done").click({ timeout: 1500 });
    }
    // Two simultaneously open books have independent drafts and Save actions.
    await page.setViewportSize({ width: 940, height: 850 });
    await page.evaluate(() => {
      const left = document.querySelector(".obe-reader-v2");
      readerDocument.setReaderNoticeAction(document, left, null);
      const right = left.cloneNode(true);
      left.after(right);
      for (const [i, root] of [left, right].entries()) {
        const tabs = document.createElement("div");
        tabs.className = "workspace-tabs";
        root.before(tabs);
        tabs.append(root);
        readerDocument.setReaderNoticeAction(document, root, "note");
        Object.assign(root.style, { position: "absolute", left: (344 + i * 298) + "px", width: "298px" });
        const field = document.createElement("textarea");
        field.value = "draft " + i;
        root.querySelector(".obe-reader-note-sheet").append(field);
      }
    });
    const save = page.locator(".obe-reader-note-done");
    for (const i of [1, 0, null, 1]) {
      if (i === null) await page.evaluate(() => document.activeElement.blur());
      else await page.locator("textarea").nth(i).focus();
      for (const button of await save.all()) {
        await button.click({ trial: true, timeout: 1500 });
      }
      assert.deepEqual(await page.locator("textarea").evaluateAll(fields => fields.map(field => field.value)),
        ["draft 0", "draft 1"]);
    }
    await page.locator(".notice").last().click({ timeout: 1500 });
    await page.evaluate(() => {
      for (const sheet of document.querySelectorAll(".obe-reader-note-sheet")) {
        sheet.hidden = true;
        readerDocument.setReaderNoticeAction(document, sheet.parentElement, null);
      }
    });
    await page.waitForFunction(() => document.querySelector(".notice-container").getBoundingClientRect().right === innerWidth);

    // An existing highlight can open directly under the notice stack.
    await page.evaluate(() => {
      const root = document.querySelectorAll(".obe-reader-v2")[1];
      const popup = document.createElement("button");
      popup.className = "obe-hl-popup-on";
      popup.textContent = "Highlight";
      popup.style.cssText = "position:absolute;right:8px;top:12px;width:140px;height:44px";
      root.append(popup);
      readerDocument.setReaderNoticeAction(document, root, "popup");
    });
    await page.locator(".obe-hl-popup-on").click({ trial: true, timeout: 1500 });
    await page.locator(".notice").last().click({ trial: true, timeout: 1500 });
    // Exercise the unenhanced inset independently of Chromium's anchor support.
    assert.equal(await page.evaluate(() => {
      const sheet = document.querySelector("style").sheet;
      const index = [...sheet.cssRules].findIndex(rule =>
        rule instanceof CSSSupportsRule && rule.conditionText.includes("--obe-reader-action"));
      if (index < 0) throw new Error("Missing anchor enhancement");
      sheet.deleteRule(index);
      return getComputedStyle(document.querySelector(".notice-container")).right;
    }), "64px");
  } finally { await browser.close(); }
});

test("the paper holds its measured size during keyboard resize and releases it on close", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await page.setContent(`<!doctype html><style>${css}
      .is-mobile .modal-content { width:300px; height:210px }
      .is-mobile .obe-area, .is-mobile .obe-clip { width:100%; height:100% }
      </style><body class="is-mobile">
      <div class="modal-content obe-reader-v2 obe-view">
        <div class="obe-area obe-v3-keyboard-frozen" style="--obe-v3-keyboard-width:360px;--obe-v3-keyboard-height:520px">
          <div class="obe-clip obe-v3-keyboard-clip" style="--obe-v3-keyboard-width:340px;--obe-v3-keyboard-height:500px">
            <div class="obe-flow-anim"></div>
          </div>
        </div>
      </div>`);
    const sizes = () => page.locator(".obe-area,.obe-clip").evaluateAll(nodes =>
      nodes.map(node => [node.offsetWidth, node.offsetHeight]));
    assert.deepEqual(await sizes(), [[360,520],[340,500]]);
    await page.locator(".modal-content").evaluate(node => Object.assign(node.style, { width:"640px",height:"700px" }));
    assert.deepEqual(await sizes(), [[360,520],[340,500]]);
    const duration = () => page.locator(".obe-flow-anim").evaluate(node => parseFloat(getComputedStyle(node).transitionDuration));
    assert.ok(await duration() <= 0.00001, "desktop paging should honor reduced motion");
    await page.evaluate(() => {
      document.querySelector(".obe-area").classList.remove("obe-v3-keyboard-frozen");
      document.querySelector(".obe-clip").classList.remove("obe-v3-keyboard-clip");
    });
    assert.deepEqual(await sizes(), [[640,700],[640,700]]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.equal(await duration(), 0.18);
  } finally { await browser.close(); }
});
