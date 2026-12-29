import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright-core";

const css = await readFile(new URL("../../styles.css", import.meta.url), "utf8");

test("mobile selection feedback survives host buttons, inline swatches and focus changes", async () => {
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><style>${css}
      body.is-mobile button:not(.clickable-icon) {
        background:red!important; color:red!important; box-shadow:0 0 8px red!important; border:3px solid red!important;
      }
      .obe-hl-popup { top:20px; left:20px; --obe-text:#123456; --obe-accent:#0066ee; --obe-ui:#fff; }
      .is-mobile .clickable-icon { min-height:0; transition:opacity .1s ease-in-out; }
      .clickable-icon.mobile-tap svg { opacity:.65; }
    </style><body class="is-mobile">
      <div class="obe-hl-popup obe-hl-popup-mobile obe-hl-popup-on">
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-root"><button id="main" class="clickable-icon obe-hl-mobile-action">Note</button></div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-colors">
          <button id="option" class="clickable-icon obe-hl-mobile-action obe-hl-mobile-color-option"><span class="obe-hl-mobile-color-dot" style="background:orange"></span></button>
          <button id="checked" class="clickable-icon obe-hl-mobile-action obe-hl-mobile-color-option is-checked"><span class="obe-hl-mobile-color-dot"></span></button>
        </div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-more"><button id="more" class="clickable-icon obe-hl-mobile-action">More</button></div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-removal"><button id="remove" class="clickable-icon obe-hl-mobile-action is-warning"><svg class="svg-icon"></svg>Remove</button></div>
      </div>
      <button id="host">Other</button>
      <span class="obe-hl" id="preview" data-obe-hl-color="blue"></span>`);
    const style = (selector, property) => page.locator(selector).evaluate((el, key) => getComputedStyle(el)[key], property);
    assert.equal(await style("#remove", "transitionProperty"), "background, color, transform");
    assert.ok((await page.locator("#remove").boundingBox()).height >= 44);
    await page.locator("#remove").evaluate(el => el.classList.add("mobile-tap"));
    assert.equal(await style("#remove svg", "opacity"), "1");
    await page.locator("#remove").evaluate(el => el.classList.remove("mobile-tap"));
    // Sample the remaining palette states without timing the transitions.
    await page.addStyleTag({ content: "body .obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action { transition:none; }" });
    const fill = selector => style(selector, "backgroundColor");
    assert.equal(await fill("#preview"), "rgb(131, 182, 238)");
    const clear = "rgba(0, 0, 0, 0)";
    assert.equal(await fill("#host"), "rgb(255, 0, 0)");
    assert.equal(await style("#main", "color"), "rgb(18, 52, 86)");
    assert.equal(await style("#remove", "color"), "rgb(229, 72, 77)");
    assert.equal(await fill("#option span"), "rgb(255, 165, 0)");
    assert.equal(await style("#option", "width"), "44px");
    assert.equal(await style("#option", "height"), "44px");
    assert.equal(await style("#option", "borderWidth"), "0px");
    assert.notEqual(await style("#checked span", "boxShadow"), "none");
    await page.keyboard.press("Tab");
    assert.equal(await style("#main", "outlineStyle"), "solid");
    assert.match(await fill("#main"), /0\.09\)$/);
    await page.keyboard.press("Tab");
    assert.equal(await style("#option", "outlineStyle"), "none");
    assert.match(await fill("#option"), /0\.09\)$/);
    const selected = await fill("#checked");
    assert.match(selected, /0\.12\)$/);
    for (const id of ["#option", "#more", "#remove", "#checked"]) {
      await page.locator(id).hover();
      const resting = id === "#checked" ? selected : clear;
      assert.equal(await fill(id), resting, id);
      await page.mouse.down();
      const pressed = await fill(id);
      assert.match(pressed, /0\.12\)$/);
      assert.notEqual(pressed, selected);
      assert.equal(await style(id, "boxShadow"), "none");
      await page.mouse.up();
      assert.equal(await fill(id), resting, id);
      assert.equal(await style(id, "outlineStyle"), "none");
    }
    await page.locator("#main").hover();
    assert.match(await fill("#main"), /0\.07\)$/);
    for (const [color, expected] of Object.entries({ yellow: "rgb(245, 215, 110)", green: "rgb(139, 207, 155)",
      blue: "rgb(131, 182, 238)", pink: "rgb(238, 157, 195)", transparent: clear })) {
      await page.locator("#preview").evaluate((el, value) => { el.dataset.obeV3HighlightPreview = value; }, color);
      assert.equal(await fill("#preview"), expected);
    }
    await page.evaluate(() => {
      document.querySelector("#preview").dataset.obeV3HighlightPreview = "yellow";
      document.body.classList.add("obe-v3-highlights-untrusted");
    });
    assert.equal(await fill("#preview"), clear);
    await page.evaluate(() => {
      document.body.classList.remove("obe-v3-highlights-untrusted");
      document.querySelector("#preview").removeAttribute("data-obe-v3-highlight-preview");
    });
    assert.equal(await fill("#preview"), "rgb(131, 182, 238)", "retiring a preview restores the committed color");
  } finally {
    await browser.close();
  }
});
