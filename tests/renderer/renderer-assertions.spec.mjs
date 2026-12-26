import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { assertRendererClean, isElementPaintVisible } from "./renderer-assertions.mjs";

// CSS/diagnostic predicate contracts only: JSDOM supplies no renderer geometry.
test("paint visibility rejects transparent body ancestry without relying on missing text", () => {
  const dom = new JSDOM('<div class="obe-area"><div class="obe-flow"><p><strong>visible text</strong></p></div><button>Next</button></div>');
  try {
    const doc = dom.window.document;
    const text = doc.querySelector("strong");
    const flow = doc.querySelector(".obe-flow");
    assert.equal(isElementPaintVisible(text), true);
    flow.style.opacity = "0";
    assert.equal(text.textContent, "visible text");
    assert.equal(isElementPaintVisible(doc.querySelector("button")), true);
    assert.equal(isElementPaintVisible(text), false);
    flow.style.opacity = "1";
    assert.equal(isElementPaintVisible(text), true);
    doc.querySelector(".obe-area").style.opacity = "0";
    assert.equal(isElementPaintVisible(text), false);
  } finally { dom.window.close(); }
});

for (const [property, value] of [["visibility", "hidden"], ["visibility", "collapse"],
  ["display", "none"], ["contentVisibility", "hidden"]]) {
  test(`paint visibility rejects ancestor ${property}: ${value}`, () => {
    const dom = new JSDOM("<div><p>text</p></div>");
    try {
      const text = dom.window.document.querySelector("p");
      text.parentElement.style[property] = value;
      assert.equal(isElementPaintVisible(text), false);
    } finally { dom.window.close(); }
  });
}

test("paint visibility accepts a child visibility override but rejects disconnected text", () => {
  const dom = new JSDOM('<div style="visibility:hidden"><p style="visibility:visible">text</p></div>');
  try {
    const text = dom.window.document.querySelector("p");
    assert.equal(isElementPaintVisible(text), true);
    text.remove();
    assert.equal(isElementPaintVisible(text), false);
  } finally { dom.window.close(); }
});

test("final diagnostic verdict rejects errors appended during teardown", () => {
  const log = [];
  const network = { denied: [] };
  const unhandled = [];
  assertRendererClean(log, network, unhandled);
  log.push({ type: "error", text: "reader host cleanup failed after DOM removal" });
  assert.throws(() => assertRendererClean(log, network, unhandled), /browser console\/unhandled errors/);
  log.length = 0;
  unhandled.push({ type: "unhandledrejection", message: "late unload failure" });
  assert.throws(() => assertRendererClean(log, network, unhandled), /unhandled browser exceptions/);
  unhandled.length = 0;
  network.denied.push("https://invalid.example/late-request");
  assert.throws(() => assertRendererClean(log, network, unhandled), /non-local network access/);
});
