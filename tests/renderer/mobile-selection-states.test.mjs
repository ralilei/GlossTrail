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
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-root"><div class="obe-action-clip"><button id="main" class="clickable-icon obe-hl-mobile-action">Note</button></div></div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-colors">
          <div class="obe-action-clip"><button id="option" class="clickable-icon obe-hl-mobile-action obe-hl-mobile-color-option"><span class="obe-hl-mobile-color-dot" style="background:orange"></span></button></div>
          <div class="obe-action-clip"><button id="checked" class="clickable-icon obe-hl-mobile-action obe-hl-mobile-color-option is-checked"><span class="obe-hl-mobile-color-dot"></span></button></div>
        </div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-more"><div class="obe-action-clip"><button id="more" class="clickable-icon obe-hl-mobile-action">More</button></div></div>
        <div class="obe-hl-mobile-panel obe-hl-mobile-panel-removal"><div class="obe-action-clip"><button id="remove" class="clickable-icon obe-hl-mobile-action is-warning"><svg class="svg-icon"></svg>Remove</button></div></div>
      </div>
      <button id="host">Other</button>
      <span class="obe-hl" id="preview" data-obe-hl-color="blue"></span>`);
    const style = (selector, property) => page.locator(selector).evaluate((el, key) => getComputedStyle(el)[key], property);
    const transitions = (await style("#remove", "transitionProperty")).split(", ");
    assert.ok(transitions.includes("background") && transitions.includes("color"));
    assert.equal(await style(".obe-hl-mobile-panel-removal > .obe-action-clip", "transitionProperty"), "transform");
    for (const id of ["main", "option", "checked", "more", "remove"]) {
      const button = page.locator(`.obe-hl-mobile-panel > .obe-action-clip > #${id}`);
      const frame = button.locator("..");
      const box = await button.boundingBox();
      assert.deepEqual(box, await frame.boundingBox(), id);
      assert.ok(box.width >= 44 && box.height >= 44, id);
    }
    // A theme's rem-based tap size must not widen a control beyond its frame.
    const largeText = await page.addStyleTag({ content: ".obe-hl-popup { --obe-tap: 55px; } .obe-hl-mobile-panel-root { width:52px; }" });
    assert.equal((await page.locator("#main").boundingBox()).width, 52);
    await largeText.evaluate(el => el.remove());
    await page.locator("#remove").evaluate(el => el.classList.add("mobile-tap"));
    assert.equal(await style("#remove svg", "opacity"), "1");
    await page.locator("#remove").evaluate(el => el.classList.remove("mobile-tap"));
    // Sample the remaining palette states without timing the transitions.
    await page.addStyleTag({ content: `
      body .obe-hl-popup.obe-hl-popup-mobile .obe-hl-mobile-action,
      body .obe-hl-popup.obe-hl-popup-mobile .obe-action-clip { transition:none !important; }
    ` });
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

    await page.addStyleTag({ content: ".obe-hl-popup button:focus { box-shadow:0 0 0 5px #f00 !important; }" });
    const popup = page.locator(".obe-hl-popup");
    const painted = async () => page.evaluate(async bytes => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      image.close();
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let shadow = 0, ring = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) shadow++;
        if (data[i] === 0 && data[i + 1] === 102 && data[i + 2] === 238) ring++;
      }
      return { shadow, ring };
    }, [...await popup.screenshot({ animations: "disabled" })]);
    await page.mouse.move(600, 20);
    await page.evaluate(() => document.activeElement.blur());
    const unfocused = await painted();
    for (const id of ["#main", "#option", "#checked", "#more", "#remove"]) {
      const button = page.locator(id);
      await page.keyboard.press("Shift");
      await button.focus();
      assert.equal(await button.evaluate(el => el.matches(":focus-visible")), true, id);
      assert.equal(await style(id, "boxShadow"), "rgb(255, 0, 0) 0px 0px 0px 5px", id);
      const clipped = await painted();
      assert.equal(clipped.shadow, 0, id);
      if (id === "#main") assert.ok(clipped.ring > unfocused.ring + 100, "main action retains a visible keyboard ring");
      // Remove only the frame's clip to show that the fixture would expose a theme shadow.
      await button.evaluate(el => el.parentElement.style.overflow = "visible");
      assert.ok((await painted()).shadow > 10, id);
      await button.evaluate(el => el.parentElement.style.removeProperty("overflow"));
      await button.evaluate(el => el.addEventListener("click", () => { el.dataset.clicked = "true"; }, { once: true }));
      await button.hover();
      await page.mouse.down();
      const frame = button.locator("..");
      assert.equal(await frame.evaluate(el => getComputedStyle(el).transform), "matrix(0.98, 0, 0, 0.98, 0, 0)", id);
      assert.equal((await painted()).shadow, 0, `pressed ${id}`);
      await page.mouse.up();
      assert.equal(await button.getAttribute("data-clicked"), "true", id);
    }
    const main = page.locator("#main");
    await main.evaluate(el => {
      el.dataset.activations = "0";
      el.addEventListener("click", () => { el.dataset.activations = String(Number(el.dataset.activations) + 1); });
    });
    await main.focus();
    await page.keyboard.down("Space");
    assert.match(await fill("#main"), /0\.12\)$/);
    assert.equal(await style("#main", "transform"), "matrix(0.98, 0, 0, 0.98, 0, 0)");
    assert.equal((await painted()).shadow, 0, "Space press keeps theme shadow clipped");
    await page.keyboard.up("Space");
    assert.equal(await style("#main", "transform"), "none");
    assert.equal(await main.getAttribute("data-activations"), "1");
    await page.keyboard.down("Enter");
    assert.equal(await style("#main", "transform"), "none");
    await page.keyboard.up("Enter");
    assert.equal(await main.getAttribute("data-activations"), "2");

    const disabled = page.locator("#remove");
    await disabled.evaluate(el => {
      el.disabled = true;
      el.removeAttribute("data-clicked");
      el.addEventListener("click", () => { el.dataset.clicked = "true"; }, { once: true });
    });
    await disabled.hover();
    await page.mouse.down();
    assert.equal(await disabled.locator("..").evaluate(el => getComputedStyle(el).transform), "matrix(0.98, 0, 0, 0.98, 0, 0)");
    await page.mouse.up();
    assert.equal(await disabled.getAttribute("data-clicked"), null);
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
