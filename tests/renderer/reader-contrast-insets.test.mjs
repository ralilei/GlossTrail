import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
        <div class="modal-content obe-fullscreen-content obe-reader-v2 obe-reader-ui-hidden"><div class="obe-area"></div></div>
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
