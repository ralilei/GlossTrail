import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const repo = new URL("../../", import.meta.url);
const styles = await readFile(new URL("styles.css", repo), "utf8");
const { outputFiles: [{ text: bundle }] } = await build({
  write: false, bundle: true,
  alias: { obsidian: fileURLToPath(new URL("tests/helpers/obsidian-vitest-stub.ts", repo)) },
  stdin: { resolveDir: fileURLToPath(repo), contents: `
    import { resolveReaderTheme } from "./src/reader-layout/preferences";
    import { createReaderUi } from "./src/reader-ui";
    import { createReaderSettingsUi } from "./src/reader-settings-ui";
    import { createEpubNotePreviewUi } from "./src/epub-presentation-note-ui";
    window.readerComponents = { resolveReaderTheme, createReaderUi, createReaderSettingsUi, createEpubNotePreviewUi };
  ` },
});

function contrast(first, second) {
  const luminance = color => {
    const channels = color.match(/[\d.]+/g).map(Number);
    assert.equal(channels.length, 3, color);
    return channels.map(c => c / 255).reduce((sum, c, i) =>
      sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), 0);
  };
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

for (const platform of ["desktop", "ios", "android"]) {
  test(`reader paper, controls and inset under opposing host palettes on ${platform}`, async () => {
    const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
    try {
      const mobile = platform !== "desktop";
      const page = await browser.newPage({ reducedMotion: "reduce", isMobile: mobile, hasTouch: mobile });
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${styles}
          body { margin:0; --background-primary:white; --background-secondary:#eee; --text-normal:#181818; --text-muted:#555; }
          body.dark { --background-primary:#202020; --background-secondary:#333; --text-normal:#eee; --text-muted:#bbb; }
          .workspace-leaf-content { height:100vh; }
          .workspace-leaf-content .view-content, .is-mobile .modal-content { background:var(--background-primary) !important; }
          body.is-mobile .obe-reader-chrome button:not(.clickable-icon) { background:var(--background-secondary) !important; }
          .clickable-icon { color:var(--text-muted); background:transparent; }
          body input[type=text]:focus { background:white !important; color:#eee !important; -webkit-text-fill-color:#eee; }
          body button[aria-selected=true], body button[aria-pressed=true], body button.obe-reader-sheet-primary,
          body button.obe-epub-note-go { background:var(--background-primary) !important; }
        </style><body class="${mobile ? 'is-mobile is-' + platform : ''}">
        <div class="${mobile ? 'modal obe-fullscreen-modal obe-v3-reader-modal' : 'workspace-leaf-content'}">
          <div id="root" class="${mobile ? 'modal-content obe-fullscreen-content' : 'view-content obe-view'}">
            <div class="obe-area"><aside>Book note</aside></div><span id="title" class="obe-top-title">Title</span><span id="page">2</span><span id="pct">25%</span>
          </div>
        </div><div class="workspace-leaf-content"><div id="other" class="view-content"></div></div>`);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => {
        const root = document.querySelector("#root");
        const common = { root, uiText: key => key, icon() {}, isCurrent: () => true, getPreferences: () => window.prefs };
        const { createReaderUi, createReaderSettingsUi, createEpubNotePreviewUi } = window.readerComponents;
        window.reader = createReaderUi({ ...common, area: root.querySelector(".obe-area"),
          title: root.querySelector("#title"), page: root.querySelector("#page"), percent: root.querySelector("#pct"),
          actions: [], getPosition: () => ({ current: 2, total: 8, scrollMode: false, ready: true }),
          navigate() {}, onObjectClick: () => false, clearSelection() {}, onSelectionGesture() {},
          requestClose() {}, requestPage() {}, isProgrammaticScroll: () => false });
        window.prefs = { theme: "auto", fontFamily: "georgia" };
        window.settings = createReaderSettingsUi({ ...common, applyPreferences: async () => {} });
        window.note = createEpubNotePreviewUi({ ...common, target: { element: root.querySelector("aside") }, navigate: async () => true });
      });
      for (const [width, height, safeTop] of mobile ? [[390,844,59],[844,390,0]] : [[680,722]]) {
        await page.setViewportSize({ width, height });
        for (const dark of [false, true]) for (const theme of ["dark", "light", "sepia", "eink", "auto"]) {
          const actual = await page.evaluate(async ({ mobile, dark, theme, safeTop }) => {
            const root = document.querySelector("#root"), find = selector => root.querySelector(selector);
            document.body.classList.toggle("dark", dark);
            root.style.setProperty("--safe-area-inset-top", (safeTop || 0) + "px");
            root.style.setProperty("--obe-extra-top", mobile ? "32px" : "0px");
            window.prefs.theme = theme;
            const palette = window.readerComponents.resolveReaderTheme(window.prefs);
            for (const [name,value] of Object.entries(palette))
              (mobile ? root.parentElement : root).style.setProperty("--obe-" + name, value);
            // Wait for the reduced-motion transition on desktop descendants.
            const settle = () => Promise.all(root.getAnimations({ subtree: true })
              .filter(animation => animation instanceof CSSTransition).map(animation => animation.finished));
            await settle();
            const read = selector => {
              if (!find(selector)) throw new Error("Missing " + selector);
              const style = getComputedStyle(find(selector));
              return [style.color, style.backgroundColor, style.opacity];
            };
            const surface = getComputedStyle(root);
            const strip = getComputedStyle(root, "::after");
            const row = document.createElement("div");
            row.className = "obe-reader-find-input-row";
            const input = document.createElement("input");
            input.setAttribute("role", "searchbox"); input.className = "obe-toc-find-input"; input.placeholder = "Search";
            row.append(input); root.append(row);
            input.focus(); input.value = "MIXED-START 测试";
            const field = getComputedStyle(input), hint = getComputedStyle(input, "::placeholder");
            const query = [field.color, field.webkitTextFillColor, field.caretColor, field.backgroundColor,
              hint.webkitTextFillColor, hint.opacity];
            row.remove();
            // The return pill's artwork and its hit box are separate surfaces.
            const back = document.createElement("button");
            back.className = "obe-note-back clickable-icon"; back.dataset.obeV3Return = "";
            find(".obe-reader-return-slot").append(back);
            const returnHitBox = getComputedStyle(back).backgroundColor;
            const returnArtwork = getComputedStyle(back, "::before").backgroundColor;
            back.remove();
            const result = {
              returnHitBox, returnArtwork,
              chrome: [read(".obe-reader-close-button"), read(".obe-reader-menu-button")],
              host: getComputedStyle(document.querySelector("#other")).backgroundColor,
              paper: read(".obe-area")[1], root: read(".obe-reader-paper")[1], ink: surface.color,
              bounds: [root, find(".obe-reader-paper")].map(node => node.getBoundingClientRect().toJSON()),
              strip: strip.content === "none" ? null : [strip.backgroundColor, strip.height],
              bars: [], controls: [], query,
            };
            for (const shown of [true, false]) {
              window.reader.setVisible(shown);
              await settle();
              const position = find(".obe-reader-position-button");
              const disabled = position.disabled;
              const events = getComputedStyle(position).pointerEvents;
              position.disabled = true;
              const blocked = getComputedStyle(position).pointerEvents === "none";
              position.disabled = disabled;
              result.bars.push({
                events, disabled, blocked,
                motion: getComputedStyle(find(".obe-reader-menu-button")).transitionProperty,
                top: read(".obe-reader-ui-top"), bottom: read(".obe-reader-ui-bottom"),
                title: read(".obe-top-title"), chapter: read(".obe-reader-chapter-display"),
                page: read(".obe-reader-percent-display"), opacity: read(".obe-reader-pagination")[2],
                offset: find(".obe-area").getBoundingClientRect().top - root.getBoundingClientRect().top,
              });
            }
            window.settings.show();
            for (const selector of ['[aria-selected="true"]', '[data-setting="theme"][aria-pressed="true"]',
              '[data-setting="fontFamily"][aria-pressed="true"]', '.obe-reader-settings-close', '.obe-reader-settings-confirm-reset']) result.controls.push(read(selector));
            window.settings.requestClose();
            window.note.show();
            result.controls.push(read(".obe-epub-note-go"));
            window.note.requestClose();
            return result;
          }, { mobile, dark, theme, safeTop });
          const why = JSON.stringify({ platform, width, dark, theme, actual });
          const { paper, root, ink, host, strip, bars, controls } = actual;
          assert.equal(root, paper, why);
          assert.deepEqual(actual.bounds[0], actual.bounds[1], why);
          assert.equal(actual.returnHitBox, "rgba(0, 0, 0, 0)", why);
          assert.notEqual(actual.returnArtwork, actual.returnHitBox, why);
          for (const [color, background] of actual.chrome) {
            assert.deepEqual([color, background], [ink, actual.returnArtwork], why);
          }
          assert.equal(host, dark ? "rgb(32, 32, 32)" : "rgb(255, 255, 255)", why);
          if (theme === "auto") assert.equal(root, host, why);
          assert.deepEqual(actual.query.slice(0, 4), [ink, ink, ink, paper], why);
          assert.ok(contrast(actual.query[4], paper) >= 4.5 && actual.query[5] === "1", why);
          if (platform === "android") {
            assert.equal(strip[1], safeTop + "px", why);
            for (const icons of ["rgb(0, 0, 0)", "rgb(255, 255, 255)"]) assert.ok(contrast(icons, strip[0]) >= 4.5, why);
          } else assert.equal(strip, null, why);
          for (const [index, bar] of bars.entries()) {
            assert.equal(bar.events, index === 0 ? "auto" : "none", why);
            assert.ok(bar.blocked, why);
            assert.equal(bar.motion, "none", why);
            assert.equal(bar.offset, 52 + (mobile ? Math.max(32, safeTop) : 0), why);
            assert.equal(bar.top[1], paper, why);
            assert.equal(bar.bottom[1], paper, why);
            assert.equal(bar.opacity, "1", why);
            for (const [color,,opacity] of [bar.title, bar.chapter, bar.page])
              assert.ok(opacity === "1" && contrast(color, paper) >= 4.5, why);
          }
          for (const [i, [color, background]] of controls.entries()) {
            assert.deepEqual([color, background], i === 3 || i === 4 ? [paper, ink] : [ink, paper], why);
            assert.ok(contrast(color, background) >= 4.5, why);
          }
        }
      }
    } finally { await browser.close(); }
  });
}

// Inspect painted pixels as well as DOM state. A theme may still own the
// computed box shadow or background on the host element.
test("host focus shadows and forced backgrounds stay outside the reader's painted controls", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 480, height: 360 }, reducedMotion: "reduce" });
    await page.setContent(`<!doctype html><style>${styles}
      body { margin:0; --obe-bg:#eeeadd; --obe-text:#242429; --obe-ui:#eeeadd; --obe-accent:#127563; }
      .is-mobile .modal-content { background:#f00 !important; }
      body button:focus { box-shadow:0 0 0 5px #f00 !important; }
      body [hidden] { display:block !important; background:#f00; }
      #panel { width:480px; height:360px; }
      #menu { left:30px; top:40px; bottom:auto; }
      #entry { position:absolute; left:350px; top:125px; }
    </style><body class="is-mobile"><div class="modal obe-v3-reader-modal obe-fullscreen-modal">
      <div id="panel" class="modal-content obe-reader-v2 obe-fullscreen-content">
        <div class="obe-reader-paper" aria-hidden="true"></div>
        <div id="menu" class="obe-reader-menu" data-reader-menu-input="pointer">
          <div class="obe-action-clip obe-reader-primary-clip">
            <button id="action" class="obe-reader-menu-item">Search</button>
          </div>
        </div>
        <div id="entry" class="obe-action-clip obe-reader-trigger-clip">
          <button id="trigger" class="obe-reader-menu-button" data-reader-menu-input="pointer">M</button>
        </div>
      </div></div>
      <section class="obe-initialization"><div id="hidden" hidden><button>Hidden</button></div></section>`);
    const inspect = async () => page.evaluate(async bytes => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0); bitmap.close();
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let glow = 0, ring = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 200 && data[i + 1] < 100 && data[i + 2] < 100) glow++;
        if (data[i] === 18 && data[i + 1] === 117 && data[i + 2] === 99) ring++;
      }
      return { glow, ring, paper: [...data.slice(0, 3)] };
    }, [...await page.screenshot({ animations: "disabled" })]);
    await page.locator("#hidden button").evaluate(el => el.focus());
    assert.equal(await page.locator("#hidden button").evaluate(el => el === document.activeElement), false);
    assert.equal(await page.locator("#hidden").isVisible(), false);
    for (const selector of ["#action", "#trigger"]) {
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => "#" + document.activeElement.id), selector);
      const input = mode => page.locator(selector).evaluate((el, mode) => {
        (el.closest(".obe-reader-menu") || el).dataset.readerMenuInput = mode;
      }, mode);
      await input("pointer");
      assert.deepEqual(await inspect(), { glow: 0, ring: 0, paper: [238, 234, 221] }, selector);
      await input("keyboard");
      const shot = await inspect();
      assert.equal(shot.glow, 0, selector);
      assert.ok(shot.ring > 80, selector + " must show a keyboard focus indicator");
    }
    // Force style resolution after every change, without timing the machine.
    // Moving focus between two stationary buttons must not relayout the page.
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    const layouts = async () => (await session.send("Performance.getMetrics")).metrics
      .find(metric => metric.name === "LayoutCount").value;
    const before = await layouts();
    await page.evaluate(() => {
      for (let n = 0; n < 6; n++) {
        const target = document.getElementById(n % 2 ? "trigger" : "action");
        target.focus({ preventScroll: true });
        if (document.activeElement !== target || !target.offsetHeight) throw new Error("Focus lost");
      }
    });
    assert.equal(await layouts(), before);
    await session.detach();
    // The same focused element must leak the theme shadow if the clip is removed.
    await page.addStyleTag({ content: ".obe-action-clip { overflow:visible; }" });
    for (const selector of ["#action", "#trigger"]) {
      await page.locator(selector).focus();
      assert.ok((await inspect()).glow > 100, selector);
    }
  } finally { await browser.close(); }
});
