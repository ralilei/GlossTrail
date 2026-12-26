import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const root = fileURLToPath(new URL("../../", import.meta.url));
const compiled = await build({
  stdin: {
    contents: `import { mountLibraryMobileInsets } from "./src/library-mobile-insets";
      window.mountInsets = mountLibraryMobileInsets;`,
    resolveDir: root,
    loader: "ts",
    sourcefile: "library-mobile-insets-fixture.ts",
  },
  bundle: true,
  write: false,
  format: "iife",
  target: "chrome120",
});
const javascript = compiled.outputFiles[0].text;
const [styles, v3LibrarySource, libraryViewSource] = await Promise.all([
  readFile(new URL("../../styles.css", import.meta.url), "utf8"),
  readFile(new URL("../../src/v3-library-orchestration.js", import.meta.url), "utf8"),
  readFile(new URL("../../src/library-view/v3-library-view.ts", import.meta.url), "utf8"),
]);
const mainSource = `${v3LibrarySource}\n${libraryViewSource}`;

function box({ left = 0, top = 0, width, height }) {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON() { return this; },
  };
}

function setRect(element, initial) {
  let current = initial;
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => box(current),
  });
  return { set(value) { current = value; } };
}

function fixture({ visualViewport, innerHeight = 844, initialInset } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <section id="host" class="obe-home-library" data-layout="compact">
      <div class="obe-home-library-scroll"></div>
      <div class="obe-home-library-undo-host"></div>
      <div class="obe-home-library-vault-footer"></div>
    </section>
  </body></html>`, { pretendToBeVisual: true, runScripts: "outside-only" });
  const { window } = dom;
  const rootElement = window.document.querySelector("#host");
  Object.defineProperty(window, "innerHeight", { configurable: true, value: innerHeight });
  if (initialInset) rootElement.style.setProperty("--obe-home-library-host-bottom-inset", initialInset.value, initialInset.priority || "");
  if (visualViewport) Object.defineProperty(window, "visualViewport", { configurable: true, value: visualViewport });

  let nextFrame = 0;
  const frames = new Map();
  window.requestAnimationFrame = callback => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = id => frames.delete(id);
  window.eval(javascript);

  return {
    dom,
    window,
    document: window.document,
    root: rootElement,
    mount: () => window.mountInsets(rootElement),
    flushFrames() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(window.performance.now());
    },
    get pendingFrames() { return frames.size; },
  };
}

async function settleMutations(fixture) {
  // Let JSDOM deliver MutationObserver callbacks, then run only the queued RAFs.
  await new Promise(resolve => setTimeout(resolve, 0));
  fixture.flushFrames();
  await new Promise(resolve => setTimeout(resolve, 0));
  fixture.flushFrames();
}

function addToolbar(fixture, className, rect) {
  const toolbar = fixture.document.createElement("div");
  toolbar.className = className;
  fixture.document.body.append(toolbar);
  const geometry = setRect(toolbar, rect);
  return { element: toolbar, geometry };
}

function getInset(rootElement) {
  return parseFloat(rootElement.style.getPropertyValue("--obe-home-library-host-bottom-inset"));
}

describe("Library mobile inset behavior (JSDOM with mocked DOMRect; not browser/device geometry)", () => {
  it("measures both host toolbar candidates across horizontally split columns without adding their overlaps", () => {
    const env = fixture();
    try {
      setRect(env.root, { left: 0, top: 0, width: 390, height: 844 });
      addToolbar(env, "mobile-navbar", { left: 0, top: 760, width: 195, height: 84 });
      addToolbar(env, "mobile-toolbar", { left: 195, top: 720, width: 195, height: 124 });

      const insets = env.mount();
      assert.equal(getInset(env.root), 124, "the deepest intersecting toolbar edge determines the reserved bottom area");
      insets.dispose();
    } finally {
      env.dom.window.close();
    }
  });

  it("uses the visible viewport bottom and ignores a toolbar outside that viewport", () => {
    const viewport = new EventTarget();
    Object.assign(viewport, { offsetTop: 100, height: 500, scale: 1 });
    const env = fixture({ visualViewport: viewport, innerHeight: 844 });
    try {
      setRect(env.root, { left: 0, top: 0, width: 390, height: 844 });
      const toolbar = addToolbar(env, "mobile-navbar", { left: 0, top: 540, width: 390, height: 60 });
      const insets = env.mount();
      assert.equal(getInset(env.root), 304, "visible toolbar overlap extends from its top to the host root bottom");

      toolbar.geometry.set({ left: 0, top: 605, width: 390, height: 60 });
      insets.refresh();
      assert.equal(getInset(env.root), 0, "a candidate below the visible viewport must not reserve space");
      insets.dispose();
    } finally {
      env.dom.window.close();
    }
  });

  it("updates when a toolbar appears, is hidden, becomes visible, and is removed", async () => {
    const env = fixture();
    try {
      setRect(env.root, { left: 0, top: 0, width: 390, height: 844 });
      const insets = env.mount();
      assert.equal(getInset(env.root), 0, "no host toolbar means no measured inset");

      const toolbar = addToolbar(env, "mobile-navbar", { left: 0, top: 772, width: 390, height: 72 });
      await settleMutations(env);
      assert.equal(getInset(env.root), 72, "adding a host toolbar must be detected");

      toolbar.element.style.display = "none";
      await settleMutations(env);
      assert.equal(getInset(env.root), 0, "a CSS-hidden host toolbar contributes no inset");

      toolbar.element.style.display = "";
      await settleMutations(env);
      assert.equal(getInset(env.root), 72, "making the same host toolbar visible restores its measured inset");

      toolbar.element.remove();
      await settleMutations(env);
      assert.equal(getInset(env.root), 0, "removing the last host toolbar clears the inset");
      insets.dispose();
    } finally {
      env.dom.window.close();
    }
  });

  it("restores the root's prior inline value and cancels pending work on dispose", async () => {
    const env = fixture({ initialInset: { value: "19px", priority: "important" } });
    try {
      setRect(env.root, { left: 0, top: 0, width: 390, height: 844 });
      const toolbar = addToolbar(env, "mobile-toolbar", { left: 0, top: 772, width: 390, height: 72 });
      const insets = env.mount();
      assert.equal(getInset(env.root), 72);

      toolbar.element.style.height = "92px";
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.ok(env.pendingFrames > 0, "the toolbar style mutation should have queued a refresh");
      insets.dispose();
      insets.dispose();
      env.flushFrames();
      assert.equal(env.root.style.getPropertyValue("--obe-home-library-host-bottom-inset"), "19px");
      assert.equal(env.root.style.getPropertyPriority("--obe-home-library-host-bottom-inset"), "important");

      toolbar.element.style.display = "none";
      await settleMutations(env);
      assert.equal(env.root.style.getPropertyValue("--obe-home-library-host-bottom-inset"), "19px", "disposed observers must not write again");
    } finally {
      env.dom.window.close();
    }
  });

  it("applies the leaf toolbar inset to scroll and undo but does not subtract it again in the native drawer", () => {
    const ruleBody = selector => {
      const selectorStart = styles.indexOf(selector);
      assert.notEqual(selectorStart, -1, `missing CSS selector ${selector}`);
      const open = styles.indexOf("{", selectorStart);
      const close = styles.indexOf("}", open);
      return styles.slice(open + 1, close);
    };
    assert.match(ruleBody(".obe-home-library .obe-home-library-scroll"), /padding-block-end:[^;]*var\(--obe-home-library-host-bottom-inset/);
    assert.match(ruleBody(".obe-home-library .obe-home-library-scroll"), /scroll-padding-block-end:[^;]*var\(--obe-home-library-host-bottom-inset/);
    assert.match(ruleBody(":is(.obe-home-library .obe-home-library-undo-host)"), /bottom:[^;]*var\(--obe-home-library-host-bottom-inset/);
    const footer = ruleBody('.obe-home-library-surface[data-mobile="true"] .obe-home-library-vault-footer');
    assert.match(footer, /padding-block-end:/);
    assert.doesNotMatch(footer, /--obe-home-library-host-bottom-inset/);
  });

  it("mounts the handle only for mobile Home and disposes it on remount and view close", () => {
    const remountStart = mainSource.indexOf("  _mountG2HomeLibraryUi(workspaceKey) {");
    const remountEnd = mainSource.indexOf("  _publishG2HomeLibrarySnapshot(snapshot) {", remountStart);
    assert.ok(remountStart >= 0 && remountEnd > remountStart, "Home UI remount method should be present");
    const remount = mainSource.slice(remountStart, remountEnd);
    assert.ok(remount.indexOf("this._g2MobileInsets?.dispose();") < remount.indexOf("previous?.dispose();"), "the old inset observer must be retired before replacing its root");
    assert.match(remount, /if \(isMobileHost\(this\.app\)\) this\._g2MobileInsets = mountLibraryMobileInsets\(this\._g2HomeUi\.element\);/);

    const closeStart = mainSource.indexOf("  override async onClose(): Promise<void> {", remountStart);
    const closeEnd = mainSource.indexOf("\n  }", closeStart);
    assert.ok(closeStart >= remountEnd && closeEnd > closeStart, "the Home view close method should follow the mount method");
    const close = mainSource.slice(closeStart, closeEnd);
    assert.ok(close.indexOf("this._g2MobileInsets?.dispose();") < close.indexOf("this._g2HomeUi?.dispose();"), "the inset observer must be retired before the Home UI root");
    assert.match(close, /this\._g2MobileInsets = null;/);
  });
});
