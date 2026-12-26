import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import JSZip from "jszip";
import { chromium } from "playwright-core";

const sample = new URL("../../assets/initialization-sample/", import.meta.url);
const catalog = JSON.parse(await readFile(new URL("catalog-v4.json", sample)));

test("the sample cover, thumbnail and EPUB illustration decode as visible indexed PNGs in Chromium", async () => {
  const file = await readFile(new URL(catalog.fileName, sample));
  const book = await JSZip.loadAsync(file, { checkCRC32: true });
  const cover = await book.file("OEBPS/cover.png").async("nodebuffer");
  const thumbnail = await readFile(new URL("thumbnail-v4.png", sample));
  const illustration = await book.file("OEBPS/illustration.png").async("nodebuffer");
  const urls = [cover, thumbnail, illustration].map(bytes => `data:image/png;base64,${bytes.toString("base64")}`);
  const browser = await chromium.launch({ chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent("<!doctype html><img id=cover alt='Sample cover'><img id=thumbnail alt='Sample thumbnail'><img id=illustration alt='River bend'>");
    const metrics = await page.evaluate(async sources => {
      return await Promise.all(["cover", "thumbnail", "illustration"].map(async (id, index) => {
        const image = document.getElementById(id);
        image.src = sources[index];
        await image.decode();
        const w = image.naturalWidth, h = image.naturalHeight;
        const cvs = document.createElement("canvas");
        cvs.width = w;
        cvs.height = h;
        const context = cvs.getContext("2d");
        context.drawImage(image, 0, 0);
        const colour = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data);
        const illustration = id === "illustration";
        return { w, h, sun: colour(Math.floor(w * 0.6875), Math.floor(h * (illustration ? 0.1 : 0.297))),
          paper: colour(Math.floor(w * 0.45), Math.floor(h * (illustration ? 0.04 : 0.12))) };
      }));
    }, urls);
    assert.deepEqual(metrics.map(({ w, h }) => [w, h]), [[384, 576], [96, 144], [384, 432]]);
    for (const method of metrics) {
      assert.equal(method.sun[3], 255);
      assert.equal(method.paper[3], 255);
      assert.ok(method.sun[0] > method.sun[1] + 40);
      assert.ok(method.paper[0] > 220);
    }
  } finally {
    await browser.close();
  }
});
