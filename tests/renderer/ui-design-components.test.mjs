import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const harnessPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(harnessPath), "../..");
const sourcePath = (name) => path.join(repoRoot, name);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = (key, ...args) => key.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)]));

function fixtureBootstrap() {
  const ui = window.__componentFactories;
  const text = (key, ...args) => key.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)]));
  const prefs = () => ({ theme: "sepia", einkMode: false, fontFamily: "lora", fontSize: 22,
    lineHeight: 2.1, readMode: "pages", columns: "2", maxLineCh: 80,
    firstLineIndent: "two", textAlign: "justify", vAlign: "center", timerEnabled: false, dailyGoalMin: 25 });
  const longText = Array.from({ length: 32 }, (_value, index) =>
    `<p>Long note paragraph ${index + 1}. ${"Reading should stay bounded to this local preview surface. ".repeat(5)}</p>`).join("");
  const dates = { "2026-11-30": 2040, "2026-12-01": 1560 };
  const tokenA = `er-${"0123456789abcdef".repeat(2)}-0`;
  const tokenB = `er-${"abcdef0123456789".repeat(2)}-1`;

  function icon(element, name) {
    element.dataset.harnessIcon = name;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", name === "chevron-right" ? "m9 18 6-6-6-6" : "M5 12l5 5L20 7"); path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor"); path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round");
    svg.append(path); element.append(svg);
  }
  function sourceNote(token, label, content, extra = "") {
    return `<aside id="source-${label}" data-obe-id="${token}" data-obe-v3-highlight="real-source-only" onclick="window.__sourceHandlerRan=true">`
      + `<p>${content} <strong>preserved emphasis</strong> <a data-obe-ref="${tokenB}" href="https://not-copied.invalid/">internal reference</a></p>`
      + `<style>.bad{display:none}</style>`
      + `<img loading="lazy" src="https://not-copied.invalid/unsafe.png" alt="unsafe image">`
      + `<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" alt="safe local image">${extra}</aside>`;
  }

  function mountRoot(id, theme) {
    const root = document.querySelector(`#${id} .obe-reader-v2`);
    const toolbar = document.createElement("header"); toolbar.className = "reader-harness-toolbar";
    const title = document.createElement("strong"); title.textContent = id === "reader-wide" ? "Wide reader leaf" : "Adjacent reader leaf";
    const openSettings = document.createElement("button"); openSettings.type = "button";
    openSettings.className = "open-settings"; openSettings.textContent = "Open settings";
    const openStats = document.createElement("button"); openStats.type = "button";
    openStats.className = "open-stats"; openStats.textContent = "Open statistics";
    const openNote = document.createElement("button"); openNote.type = "button";
    openNote.className = "open-note"; openNote.textContent = "Open note";
    const background = document.createElement("button"); background.type = "button";
    background.className = "background-action"; background.textContent = "Background action";
    toolbar.append(title, openSettings, openStats, openNote, background);

    const area = document.createElement("div"); area.className = "obe-area";
    const flow = document.createElement("div"); flow.className = "obe-flow";
    flow.innerHTML = `<p>Visible reader fixture content remains beneath the local presentation surfaces.</p>`
      + `<a class="short-noteref" data-obe-noteref data-obe-ref="${tokenA}" href="#note-short"><sup>1</sup></a>`
      + `<a class="long-noteref" data-obe-noteref data-obe-ref="${tokenB}" href="#note-long"><sup>2</sup></a>`
      + sourceNote(tokenA, "short", "A short read-only note with source text.")
      + sourceNote(tokenB, "long", longText);
    for (const note of flow.querySelectorAll("aside")) {
      const inertScript = document.createElement("script"); inertScript.type = "application/json";
      inertScript.textContent = '{"fixture":"inert source script"}'; note.append(inertScript);
    }
    area.append(flow);
    root.append(toolbar, area);

    const state = { root, toolbar, area, flow, openSettings, openStats, openNote, background,
      theme, preferences: prefs(), saveCalls: [], nextGate: false, releaseSave: null, failNext: "",
      goalCalls: [], nextGoalGate: false, releaseGoalSave: null, failGoalSave: "", conflictNextGoal: false, goalToken: 1, lastTrustedSnapshot: null,
      closeCounts: { settings: 0, stats: 0, shortNote: 0, longNote: 0 },
      navigation: [], snapshot: { status: "ready", enabled: true, recording: false, unsaved: false,
        today: "2026-12-01", goalEdit: { id: 1 },
        data: { schemaVersion: 2, workspaceKey: "fixture-workspace", deviceScope: "fixture-device",
          epoch: 0, revision: 3, days: { ...dates },
          goal: { currentGoalMinutes: 30, revision: 1, changes: [{ date: "2026-11-30", minutes: 30 }] } } }, listeners: new Set(),
      clicks: 0 };
    background.addEventListener("click", () => { state.clicks += 1; });
    const common = { root, getPreferences: () => state.preferences, isCurrent: () => true,
      uiText: text, icon, onClosed: () => { state.closeCounts.settings += 1; } };
    state.settings = ui.createReaderSettingsUi({ ...common,
      applyPreferences: async (patch) => {
        state.saveCalls.push({ ...patch });
        if (state.failNext) { const message = state.failNext; state.failNext = ""; throw new Error(message); }
        if (state.nextGate) {
          state.nextGate = false;
          await new Promise((resolve, reject) => { state.releaseSave = (failure = "") => {
            state.releaseSave = null;
            if (failure) reject(new Error(failure));
            else { Object.assign(state.preferences, patch); resolve(); }
          }; });
        } else Object.assign(state.preferences, patch);
      },
      getLayoutState: () => ({ actualColumns: 1, pageReady: true }),
    });
    state.settings.panel.__ui = state.settings;
    const subscribe = (listener) => { state.listeners.add(listener); return () => state.listeners.delete(listener); };
    state.stats = ui.createLocalReadingStatsUi({ root, getSnapshot: () => state.snapshot, subscribe,
      isCurrent: () => true, uiText: text, icon, locale: "en",
      saveGoal: async (minutes, token) => {
        state.goalCalls.push({ minutes, token });
        if (state.nextGoalGate) {
          state.nextGoalGate = false;
          await new Promise((resolve, reject) => { state.releaseGoalSave = (failure = "") => {
            state.releaseGoalSave = null;
            if (failure) reject(new Error(failure)); else resolve();
          }; });
        }
        if (state.failGoalSave) {
          const error = state.failGoalSave; state.failGoalSave = "";
          state.lastTrustedSnapshot = state.snapshot;
          state.setSnapshot({ ...state.snapshot, status: "unavailable", data: null, goalEdit: null, error });
          return { status: "failed", view: state.snapshot };
        }
        const current = state.snapshot.data?.goal ? state.snapshot : state.lastTrustedSnapshot;
        if (!current?.data?.goal) return { status: "failed", view: state.snapshot };
        if (state.conflictNextGoal) {
          state.conflictNextGoal = false;
          const changes = current.data.goal.changes.filter((change) => change.date !== current.today);
          changes.push({ date: current.today, minutes: 50 });
          const conflict = { ...current, goalEdit: { id: ++state.goalToken },
            data: { ...current.data, days: { ...current.data.days, [current.today]: 1800 },
              goal: { currentGoalMinutes: 50, revision: current.data.goal.revision + 1, changes } } };
          state.setSnapshot(conflict); return { status: "conflict", view: state.snapshot };
        }
        const changes = current.data.goal.changes.filter((change) => change.date !== current.today);
        changes.push({ date: current.today, minutes }); changes.sort((a, b) => a.date.localeCompare(b.date));
        const saved = { ...current, status: "ready", error: undefined, goalEdit: { id: ++state.goalToken },
          data: { ...current.data, revision: current.data.revision + 1,
            goal: { currentGoalMinutes: minutes, revision: current.data.goal.revision + 1, changes } } };
        state.lastTrustedSnapshot = saved;
        state.setSnapshot(saved); return { status: "saved", view: state.snapshot };
      },
      retry: async () => { if (state.lastTrustedSnapshot) state.setSnapshot(state.lastTrustedSnapshot); },
      onClosed: () => { state.closeCounts.stats += 1; } });
    const targets = {};
    for (const [name, selector] of [["short", ".short-noteref"], ["long", ".long-noteref"]]) {
      const reference = flow.querySelector(selector);
      const target = ui.findEpubNotePreviewTarget(flow, reference);
      if (!target) throw new Error(`Reader fixture did not resolve the ${name} note target`);
      targets[name] = target;
      state[name] = ui.createEpubNotePreviewUi({ root, target, getPreferences: () => state.preferences,
        isCurrent: () => true, uiText: text, icon,
        navigate: async (token) => { state.navigation.push(token); return true; },
        onClosed: () => { state.closeCounts[`${name}Note`] += 1; } });
    }
    openSettings.addEventListener("click", () => state.settings.show(openSettings));
    openStats.addEventListener("click", () => state.stats.show(openStats));
    openNote.addEventListener("click", () => state.short.show(openNote));
    state.targets = targets;
    state.setSnapshot = (patch) => {
      state.snapshot = { ...state.snapshot, ...patch };
      if (state.snapshot.status === "ready" && state.snapshot.data?.goal) state.lastTrustedSnapshot = state.snapshot;
      for (const listener of [...state.listeners]) listener(state.snapshot);
    };
    state.dispose = () => { state.settings.dispose(); state.stats.dispose(); state.short.dispose(); state.long.dispose(); };
    return state;
  }

  const roots = [mountRoot("reader-wide", "light"), mountRoot("reader-narrow", "dark")];
  window.__uiHarness = { roots, byId: (id) => roots.find((item) => item.root.closest(".reader-leaf").id === id), dispose: () => roots.forEach((item) => item.dispose()) };
}

function hostStyles() {
  return `
    html, body { margin:0; width:100%; height:100%; overflow:hidden; }
    body { color:#222; background:#d7d7d7; font:14px/1.5 system-ui,sans-serif; }
    #host { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,1fr); width:100vw; height:100vh; overflow:hidden; }
    #host[data-layout="phone"] { grid-template-columns:minmax(0,1fr); }
    #host[data-layout="phone"] #reader-narrow { display:none; }
    #host[data-layout="phone"] .reader-leaf { border:0; }
    .reader-leaf { position:relative; min-width:0; min-height:0; height:100%; overflow:hidden; border:1px solid #777; box-sizing:border-box; }
    .obe-reader-v2 { width:100%; height:100%; min-width:0; min-height:0; box-sizing:border-box;
      --obe-reader-safe-top:0px; --obe-reader-safe-bottom:0px; --obe-bg:#faf8f3; --obe-ui:#f0ede5;
      --obe-text:#24231f; --obe-muted:#726e66; --obe-border:#d8d2c7; --obe-accent:#5c48d9; }
    .obe-reader-v2.theme-dark { --obe-bg:#191b20; --obe-ui:#25282e; --obe-text:#eeeae3;
      --obe-muted:#b4b0a9; --obe-border:#484c53; --obe-accent:#c4afff; }
    .reader-harness-toolbar { position:absolute; z-index:10; inset:2px 4px auto; display:flex; align-items:center; flex-wrap:wrap; gap:4px; min-height:44px; }
    .reader-harness-toolbar strong { margin-right:auto; }
    .reader-harness-toolbar button { min-height:44px; padding:4px 8px; }
    .obe-reader-v2 > .obe-area { inset:52px 0 0; padding:16px; }
    .obe-reader-v2 > .obe-area > .obe-flow { width:100%; height:100%; overflow:auto; padding:12px; box-sizing:border-box; }
    .obe-flow aside { display:none; }
    .obe-reader-v2 .obe-reader-settings-overlay,.obe-reader-v2 .obe-epub-note-overlay,.obe-reader-v2 .obe-reading-stats-overlay { isolation:isolate; }
  `;
}

async function compileComponents() {
  const imports = [
    ["createReaderSettingsUi", "src/reader-settings-ui.ts"],
    ["createEpubNotePreviewUi", "src/epub-presentation-note-ui.ts"],
    ["findEpubNotePreviewTarget", "src/epub-presentation.ts"],
    ["createLocalReadingStatsUi", "src/local-reading-stats-ui.ts"],
  ].map(([name, file]) => `import { ${name} } from ${JSON.stringify(sourcePath(file))};`).join("\n");
  const result = await build({
    stdin: { contents: `${imports}\nwindow.__componentFactories = { createReaderSettingsUi, createEpubNotePreviewUi, findEpubNotePreviewTarget, createLocalReadingStatsUi };`,
      resolveDir: repoRoot, sourcefile: "ui-design-components-entry.ts", loader: "ts" },
    bundle: true, write: false, format: "iife", target: "chrome120", metafile: true,
  });
  const localInputs = Object.keys(result.metafile.inputs).map((name) => path.resolve(repoRoot, name))
    .filter((name) => name.startsWith(`${repoRoot}${path.sep}`) && name.includes(`${path.sep}src${path.sep}`));
  const tracked = [...new Set([...localInputs, sourcePath("styles.css"), sourcePath("package.json"), harnessPath])].sort();
  const bindings = await Promise.all(tracked.map(async (file) => {
    const bytes = await readFile(file); return { path: file, bytes: bytes.byteLength, sha256: sha256(bytes) };
  }));
  const styles = await readFile(sourcePath("styles.css"));
  return { javascript: result.outputFiles[0].text, styles, bindings,
    compiledSha256: sha256(Buffer.from(result.outputFiles[0].text)), stylesSha256: sha256(styles) };
}

async function assertBoundInputsStable(bindings) {
  for (const expected of bindings) {
    const bytes = await readFile(expected.path);
    assert.deepEqual({ path: expected.path, bytes: bytes.byteLength, sha256: sha256(bytes) }, expected,
      `source input changed during browser validation: ${expected.path}`);
  }
}

async function startServer(compiled) {
  const requests = [];
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <link rel="stylesheet" href="/styles.css"><style>${hostStyles()}</style></head><body><div id="host" data-layout="leaves">
    <section id="reader-wide" class="reader-leaf"><main class="obe-reader-v2"></main></section>
    <section id="reader-narrow" class="reader-leaf"><main class="obe-reader-v2 theme-dark"></main></section></div>
    <script src="/components.js"></script><script>(${fixtureBootstrap.toString()})();</script></body></html>`;
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    requests.push({ method: request.method, path: url.pathname, host: request.headers.host || "" });
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405); response.end(); return;
    }
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(html); return;
    }
    if (url.pathname === "/styles.css") {
      response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" }); response.end(compiled.styles); return;
    }
    if (url.pathname === "/components.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }); response.end(compiled.javascript); return;
    }
    response.writeHead(404, { "content-type": "text/plain" }); response.end("Not found");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Component harness did not bind an ephemeral loopback port");
  return { server, origin: `http://127.0.0.1:${address.port}`, requests };
}

async function openPage(browser, server, { width, height, mobile = false, layout = "leaves" }) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1 });
  const network = { allowed: [], denied: [] };
  await context.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin === server.origin && requestUrl.hostname === "127.0.0.1") {
      network.allowed.push(requestUrl.href); await route.continue();
    } else { network.denied.push(requestUrl.href); await route.abort("blockedbyclient"); }
  });
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(String(error.stack || error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(`${server.origin}/`, { waitUntil: "load", timeout: 20000 });
  await page.locator("#host").evaluate((host, value) => { host.dataset.layout = value; }, layout);
  await page.waitForFunction(() => !!window.__uiHarness?.roots?.length, null, { timeout: 10000 });
  return { context, page, network, errors };
}

async function saveScreenshot(page, evidence, name) {
  const file = path.join(evidence, name);
  await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
  return file;
}

async function assertWithin(inner, outer, label) {
  assert.ok(inner.left >= outer.left - 1 && inner.right <= outer.right + 1
    && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1,
  `${label} must stay inside its Reader root: ${JSON.stringify({ inner, outer })}`);
}

async function assertButtonGeometry(locator, label) {
  const buttons = await locator.evaluateAll((elements) => elements.filter((element) =>
    !element.closest("[hidden],[inert]") && getComputedStyle(element).display !== "none" && element.getClientRects().length)
    .map((element) => ({ name: element.getAttribute("aria-label") || element.textContent.trim(),
      rect: element.getBoundingClientRect().toJSON() })));
  assert.ok(buttons.length > 0, `${label} must expose real controls`);
  for (const button of buttons) {
    assert.ok(button.rect.width >= 44 && button.rect.height >= 44,
      `${label} control needs a 44px hit target: ${JSON.stringify(button)}`);
  }
  for (let left = 0; left < buttons.length; left += 1) {
    for (let right = left + 1; right < buttons.length; right += 1) {
      const a = buttons[left].rect, b = buttons[right].rect;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(overlapX <= 1 || overlapY <= 1,
        `${label} controls overlap: ${JSON.stringify([buttons[left], buttons[right]])}`);
    }
  }
}

async function assertNoBrowserFailures(result) {
  assert.deepEqual(result.errors, [], `browser runtime errors: ${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.network.denied, [], `external requests were blocked: ${JSON.stringify(result.network.denied)}`);
}

test("real Chromium geometry and interactions for Reader settings, EPUB notes, and local statistics", async (t) => {
  const jobDir = process.env.CLAUDE_JOB_DIR;
  if (jobDir) assert.ok(path.isAbsolute(jobDir), "CLAUDE_JOB_DIR must be absolute when provided");
  const tempParent = jobDir ? path.join(jobDir, "tmp") : await realpath(tmpdir());
  assert.equal(await realpath(tempParent), tempParent, "temporary evidence parent must be canonical");
  const evidence = await mkdtemp(path.join(tempParent, "ob-ebook-ui-design-"));
  const compiled = await compileComponents();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1" });
  const server = await startServer(compiled);
  const screenshots = [];
  try {
    await t.test("wide and adjacent narrow desktop leaves constrain settings to their own root", async () => {
      const result = await openPage(browser, server, { width: 1280, height: 800 });
      try {
        const { page } = result;
        const geometry = await page.evaluate(() => Object.fromEntries(["reader-wide", "reader-narrow"].map((id) => {
          const root = document.querySelector(`#${id} .obe-reader-v2`), rect = root.getBoundingClientRect();
          return [id, { width: rect.width, height: rect.height, left: rect.left, right: rect.right,
            background: getComputedStyle(root).backgroundColor, color: getComputedStyle(root).color }];
        })));
        assert.ok(geometry["reader-wide"].width > 700 && geometry["reader-narrow"].width < 700,
          `the two real leaf roots must straddle the 700px settings breakpoint: ${JSON.stringify(geometry)}`);
        assert.notEqual(geometry["reader-wide"].background, geometry["reader-narrow"].background,
          "light and dark roots must resolve distinct real computed surfaces");

        const wide = page.locator("#reader-wide");
        const trigger = wide.locator(".open-settings");
        await trigger.click();
        const settings = wide.locator(".obe-reader-settings");
        const panel = await settings.evaluate((element) => ({ surface: element.dataset.surface,
          rect: element.getBoundingClientRect().toJSON(), root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          directChildren: [...element.children].map((child) => child.className),
          header: element.querySelector(".obe-reader-settings-header").getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          tabs: element.querySelector(".obe-reader-settings-tabs").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-reader-settings-body").getBoundingClientRect().toJSON(),
          footer: element.querySelector(".obe-reader-settings-footer"),
          close: element.querySelector(".obe-reader-settings-close").getBoundingClientRect().toJSON() }));
        assert.equal(panel.surface, "panel");
        assert.ok(panel.rect.width <= 560 && panel.rect.height < 0.92 * panel.root.height,
          `wide desktop settings must be a compact local panel, not the default full-height sheet: ${JSON.stringify(panel)}`);
        assert.deepEqual(panel.directChildren, ["obe-reader-settings-header obe-reader-sheet-header", "obe-reader-settings-tabs", "obe-reader-settings-body obe-reader-sheet-body"]);
        assert.equal(panel.footer, null, "settings must not add a duplicate fixed completion footer");
        assert.ok(panel.close.width >= 44 && panel.close.height >= 44, "settings close control must expose a 44px hit target");
        await assertButtonGeometry(settings.locator("button"), "wide Reader settings");
        assert.ok(panel.close.left >= panel.header.left && panel.close.right <= panel.header.right + 1);
        assert.ok(panel.title.right <= panel.close.left + 1 || panel.close.right <= panel.title.left + 1,
          "settings title and close hit target do not overlap");
        await assertWithin(panel.rect, panel.root, "wide settings panel");
        const wideShot = await saveScreenshot(page, evidence, "settings-wide-light.png"); screenshots.push(wideShot);
        const background = wide.locator(".background-action");
        assert.equal(await background.evaluate((button) => !!button.closest("[inert]")), true,
          "showing a settings surface makes the underlying leaf inert");
        await assert.rejects(() => background.click({ timeout: 600 }), undefined,
          "a real pointer click cannot activate the inert background under the settings veil");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").clicks), 0);

        const preview = settings.locator(".obe-reader-settings-preview");
        assert.equal(await preview.isVisible(), true, "preview starts expanded on the appearance tab");
        const chevron = settings.locator(".obe-reader-settings-preview-chevron");
        assert.equal(await chevron.evaluate(el => getComputedStyle(el).transform), "matrix(0, 1, -1, 0, 0, 0)");
        assert.equal(await settings.locator(".obe-reader-settings-preview-toggle").getAttribute("aria-expanded"), "true");
        const previewBounds = await preview.boundingBox(); assert.ok(previewBounds?.width > 0 && previewBounds.height > 0);
        await saveScreenshot(page, evidence, "settings-preview-light.png").then((file) => screenshots.push(file));
        const fixedBefore = { header: panel.header, tabs: panel.tabs };
        await settings.locator(".obe-reader-settings-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        const fixedAfter = await settings.evaluate((element) => ({
          header: element.querySelector(".obe-reader-settings-header").getBoundingClientRect().toJSON(),
          tabs: element.querySelector(".obe-reader-settings-tabs").getBoundingClientRect().toJSON(),
          body: { scrollTop: element.querySelector(".obe-reader-settings-body").scrollTop,
            scrollHeight: element.querySelector(".obe-reader-settings-body").scrollHeight,
            clientHeight: element.querySelector(".obe-reader-settings-body").clientHeight },
        }));
        assert.ok(fixedAfter.body.scrollTop > 0 && fixedAfter.body.scrollHeight > fixedAfter.body.clientHeight,
          `settings body must be independently scrollable: ${JSON.stringify(fixedAfter.body)}`);
        assert.deepEqual(fixedAfter.header, fixedBefore.header, "header remains fixed while settings body scrolls");
        assert.deepEqual(fixedAfter.tabs, fixedBefore.tabs, "tabs remain fixed while settings body scrolls");
        await settings.locator(".obe-reader-settings-body").evaluate((body) => { body.scrollTop = 0; });
        await settings.locator(".obe-reader-settings-preview-toggle").click();
        assert.equal(await preview.isVisible(), false, "collapsed preview is actually invisible");
        assert.equal(await chevron.evaluate(el => getComputedStyle(el).transform), "none");
        assert.equal(await preview.evaluate((element) => element.inert), true, "collapsed preview is inert");

        const hiddenLayout = settings.locator('[data-tab="layout"]');
        await settings.locator('[data-tab="appearance"]').focus();
        await page.keyboard.press("ArrowRight");
        assert.equal(await hiddenLayout.getAttribute("aria-selected"), "true", "ArrowRight must move to the next tab");
        const hiddenAppearance = await settings.locator("#" + await settings.locator('[data-tab="appearance"]').getAttribute("aria-controls")).evaluate((element) => ({
          hidden: element.hidden, inert: element.inert, display: getComputedStyle(element).display,
          rect: element.getBoundingClientRect().toJSON(),
        }));
        assert.deepEqual({ hidden: hiddenAppearance.hidden, inert: hiddenAppearance.inert, display: hiddenAppearance.display },
          { hidden: true, inert: true, display: "none" }, "inactive settings tab must be actually hidden and inert in Chromium");
        assert.equal(hiddenAppearance.rect.width, 0);
        const hiddenControl = settings.locator(`#${await settings.locator('[data-tab="appearance"]').getAttribute("aria-controls")}`).locator("button").first();
        await hiddenControl.evaluate((button) => button.focus());
        assert.notEqual(await hiddenControl.evaluate((button) => document.activeElement === button), true,
          "hidden controls must not receive real keyboard focus");
        await page.keyboard.press("Home");
        assert.equal(await settings.locator('[data-tab="appearance"]').getAttribute("aria-selected"), "true");
        await settings.locator('[data-tab="layout"]').click();
        await settings.locator('[data-setting="columns"][data-value="1"]').click();
        await settings.evaluate((element) => element.__ui.whenSettled());
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").preferences.columns), "1",
          "a real layout control submits its selected preference through the host callback");
        await settings.locator('[data-tab="appearance"]').click();
        assert.equal(await preview.isVisible(), false, "the preview remains collapsed after changing tabs");

        await settings.locator('[data-tab="layout"]').focus(); await page.keyboard.press("ArrowRight");
        assert.equal(await settings.locator('[data-tab="appearance"]').getAttribute("aria-selected"), "true");
        assert.equal(await settings.getByRole("tab").count(), 2);
        await settings.locator('[data-tab="appearance"]').focus(); await page.keyboard.press("Home");
        await settings.locator(".obe-reader-settings-reset").click();
        const resetConfirm = settings.locator(".obe-reader-settings-reset-confirm");
        assert.equal(await resetConfirm.isVisible(), true, "reset asks for confirmation in the body");
        assert.equal(await settings.locator(".obe-reader-settings-confirm-reset").evaluate((button) => button.closest(".obe-reader-settings-body") !== null), true);
        assert.equal(await settings.locator(".obe-reader-settings-confirm-reset").evaluate((button) => button.getBoundingClientRect().width >= 44), true);
        await settings.locator(".obe-reader-settings-reset-confirm button").first().click();
        assert.equal(await resetConfirm.isVisible(), false, "cancel closes inline reset confirmation");
        await settings.locator(".obe-reader-settings-reset").click();
        const beforeReset = await page.evaluate(() => structuredClone(window.__uiHarness.byId("reader-wide").preferences));
        await settings.locator(".obe-reader-settings-confirm-reset").click();
        await settings.evaluate((element) => element.__ui.whenSettled?.());
        await page.waitForFunction(() => window.__uiHarness.byId("reader-wide").preferences.fontSize === 18);
        const afterReset = await page.evaluate(() => structuredClone(window.__uiHarness.byId("reader-wide").preferences));
        assert.equal(afterReset.fontSize, 18); assert.equal(afterReset.lineHeight, 1.6);
        assert.equal(afterReset.timerEnabled, false, "style reset does not alter the reading-goal toggle");
        assert.equal(afterReset.dailyGoalMin, 25, "style reset does not alter the existing goal duration");
        assert.equal(await settings.locator(".obe-reader-settings-undo").isVisible(), true, "successful reset offers Undo");
        await settings.locator(".obe-reader-settings-undo").click();
        await page.waitForFunction((expected) => window.__uiHarness.byId("reader-wide").preferences.fontSize === expected.fontSize
          && window.__uiHarness.byId("reader-wide").preferences.lineHeight === expected.lineHeight, beforeReset);
        assert.deepEqual(await page.evaluate(() => window.__uiHarness.byId("reader-wide").preferences), beforeReset,
          "Undo restores exactly the pre-reset style while preserving unrelated preferences");

        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").nextGate = true; });

        await settings.locator(".obe-reader-settings-stepper button").nth(1).click();
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reader-settings").getAttribute("aria-busy") === "true");
        assert.equal(await settings.locator(".obe-reader-settings-close").isDisabled(), true, "close is disabled while a preference write is pending");
        assert.equal(await settings.locator(".obe-reader-settings-reset").isDisabled(), true);
        assert.equal(await settings.evaluate((element) => element.__ui?.canClose?.() ?? false), false,
          "component close policy refuses while the host write is busy");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").preferences.fontSize), beforeReset.fontSize,
          "busy state does not report an uncommitted host preference");
        await page.evaluate(() => window.__uiHarness.byId("reader-wide").releaseSave());
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reader-settings").getAttribute("aria-busy") === "false");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").preferences.fontSize), beforeReset.fontSize + 1);

        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").failNext = "synthetic host write failure"; });
        await settings.locator('[data-setting="lineHeight"][data-value="1.6"]').click();
        await page.waitForFunction(() => !!document.querySelector("#reader-wide .obe-reader-settings-retry:not([hidden])"));
        assert.equal(await settings.locator(".obe-reader-settings-status").getAttribute("role"), "alert");
        assert.match(await settings.locator(".obe-reader-settings-status").innerText(), /synthetic host write failure/);
        assert.equal(await settings.locator(".obe-reader-settings-retry").isVisible(), true);
        assert.equal(await settings.locator(".obe-reader-settings-close").isDisabled(), true,
          "a failed pending patch cannot be discarded by closing");
        await settings.locator(".obe-reader-settings-retry").click();
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reader-settings").getAttribute("aria-busy") === "false"
          && document.querySelector("#reader-wide .obe-reader-settings-retry").hidden);
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").preferences.lineHeight), 1.6,
          "Retry resubmits the failed value through the host callback");

        const focusables = await settings.evaluate((element) => [...element.querySelectorAll('button:not(:disabled),summary,[tabindex="0"]')]
          .filter((item) => !item.closest("[hidden],[inert]") && item.tabIndex >= 0));
        assert.ok(focusables.length > 3, "the active settings surface has real keyboard stops");
        const first = settings.locator(".obe-reader-settings-close");
        await first.focus(); await page.keyboard.press("Shift+Tab");
        assert.equal(await page.evaluate(() => document.activeElement === [...document.querySelector("#reader-wide .obe-reader-settings")
          .querySelectorAll('button:not(:disabled),summary,[tabindex="0"]')]
          .filter((item) => !item.closest("[hidden],[inert]") && item.tabIndex >= 0).at(-1)), true,
        "Shift+Tab wraps to the final active control inside settings");
        await page.keyboard.press("Tab");
        assert.equal(await first.evaluate((button) => document.activeElement === button), true,
          "Tab wraps back to the first settings control");
        const narrow = page.locator("#reader-narrow");
        await narrow.locator(".open-settings").click();
        const narrowState = await narrow.locator(".obe-reader-settings").evaluate((element) => ({
          surface: element.dataset.surface, rect: element.getBoundingClientRect().toJSON(),
          root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-reader-settings-close").getBoundingClientRect().toJSON(),
        }));
        assert.equal(narrowState.surface, "sheet", "sub-700px desktop leaf uses the shared sheet");
        assert.ok(narrowState.rect.height >= narrowState.root.height * 0.9,
          `narrow root settings use a near-full-height local sheet: ${JSON.stringify(narrowState)}`);
        assert.ok(narrowState.close.width >= 44 && narrowState.close.height >= 44);
        await assertWithin(narrowState.rect, narrowState.root, "narrow desktop settings sheet");
        await saveScreenshot(page, evidence, "settings-narrow-dark.png").then((file) => screenshots.push(file));
        await narrow.locator(".obe-reader-settings-close").click();
        assert.equal(await narrow.locator(".open-settings").evaluate((button) => document.activeElement === button), true,
          "settings close restores focus to the active leaf trigger");
        await page.locator("#reader-narrow .background-action").click();
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-narrow").clicks), 1,
          "a neighbor leaf remains usable after the local settings veil closes");
        await settings.locator(".obe-reader-settings-close").click();
        assert.equal(await trigger.evaluate((button) => document.activeElement === button), true);
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").closeCounts.settings), 1);
        await assertNoBrowserFailures(result);
      } finally {
        await result.context.close();
      }
    });

    await t.test("393px mobile viewport renders the actual settings sheet without an extra footer", async () => {
      const result = await openPage(browser, server, { width: 393, height: 852, mobile: true, layout: "phone" });
      try {
        const { page } = result, root = page.locator("#reader-wide"), trigger = root.locator(".open-settings");
        const rootWidth = await root.locator(".obe-reader-v2").evaluate((element) => element.getBoundingClientRect().width);
        assert.equal(rootWidth, 393, "mobile case must render at a real 393 CSS-pixel root width");
        await trigger.click();
        const panel = root.locator(".obe-reader-settings");
        const geometry = await panel.evaluate((element) => ({ surface: element.dataset.surface,
          rect: element.getBoundingClientRect().toJSON(), root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-reader-settings-close").getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          header: element.querySelector(".obe-reader-settings-header").getBoundingClientRect().toJSON(),
          tabs: element.querySelector(".obe-reader-settings-tabs").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-reader-settings-body").getBoundingClientRect().toJSON(),
          children: [...element.children].map((child) => child.className),
          veil: element.parentElement.getBoundingClientRect().toJSON() }));
        assert.equal(geometry.surface, "sheet");
        assert.ok(geometry.rect.height >= geometry.root.height * 0.9);
        assert.ok(geometry.close.width >= 44 && geometry.close.height >= 44);
        assert.ok(geometry.title.right <= geometry.close.left + 1 || geometry.close.right <= geometry.title.left + 1,
          "393px sheet title and close target do not overlap");
        assert.deepEqual(geometry.children, ["obe-reader-settings-header obe-reader-sheet-header", "obe-reader-settings-tabs", "obe-reader-settings-body obe-reader-sheet-body"]);
        await assertWithin(geometry.rect, geometry.root, "393px settings sheet");
        assert.equal(await panel.locator(".obe-reader-settings-preview").isVisible(), true,
          "the actual preview expands on the 393px sheet");
        await assertButtonGeometry(panel.locator("button"), "393px Reader settings");
        await saveScreenshot(page, evidence, "settings-393-mobile.png").then((file) => screenshots.push(file));
        const body = panel.locator(".obe-reader-settings-body");
        await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        const afterScroll = await panel.evaluate((element) => ({ header: element.querySelector(".obe-reader-settings-header").getBoundingClientRect().toJSON(),
          tabs: element.querySelector(".obe-reader-settings-tabs").getBoundingClientRect().toJSON(),
          bodyTop: element.querySelector(".obe-reader-settings-body").scrollTop }));
        assert.ok(afterScroll.bodyTop > 0);
        assert.deepEqual(afterScroll.header, geometry.header); assert.deepEqual(afterScroll.tabs, geometry.tabs);
        await saveScreenshot(page, evidence, "settings-393-mobile-scrolled.png").then((file) => screenshots.push(file));
        await panel.getByRole("tab", { name: "Layout" }).click();
        const lastOption = panel.locator('[data-setting="vAlign"][data-value="bottom"]');
        await lastOption.scrollIntoViewIfNeeded();
        const bounds = el => el.getBoundingClientRect().toJSON();
        await assertWithin(await lastOption.evaluate(bounds), await body.evaluate(bounds), "last layout option in narrow scrollport");
        assert.ok(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "expanded preview does not widen the sheet");
        await panel.locator(".obe-reader-settings-close").click();
        assert.equal(await trigger.evaluate((button) => document.activeElement === button), true);
        await assertNoBrowserFailures(result);
      } finally { await result.context.close(); }
    });

    await t.test("short EPUB note is a safe read-only copy and close is not navigation", async () => {
      const result = await openPage(browser, server, { width: 1280, height: 800 });
      try {
        const { page } = result, root = page.locator("#reader-wide");
        const sourceBefore = await root.locator(".obe-flow").evaluate((element) => element.innerHTML);
        await root.locator(".open-note").click();
        const note = root.locator(".obe-epub-note-overlay:not([hidden]) .obe-epub-note-preview");
        const panel = await note.evaluate((element) => ({ surface: element.dataset.surface,
          rect: element.getBoundingClientRect().toJSON(), root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-epub-note-close").getBoundingClientRect().toJSON(),
          footer: element.querySelector(".obe-epub-note-footer").getBoundingClientRect().toJSON(),
          bodyScrollHeight:element.querySelector(".obe-epub-note-body").scrollHeight,
          copyScrollHeight:element.querySelector(".obe-epub-note-copy").scrollHeight }));
        assert.equal(panel.surface, "panel", `short note in a wide desktop leaf uses a compact panel: ${JSON.stringify(panel)}`);
        assert.ok(panel.copyScrollHeight < panel.root.height * .65 && panel.rect.height < panel.root.height * .65,
          "the compact panel fits the short note without filling the Reader");
        assert.ok(panel.close.width >= 44 && panel.close.height >= 44);
        assert.ok(panel.title.right <= panel.close.left + 1 || panel.close.right <= panel.title.left + 1,
          "short note title and close target do not overlap");
        await assertButtonGeometry(note.locator("button"), "short EPUB note panel");
        await assertWithin(panel.rect, panel.root, "short EPUB note panel");
        const copy = note.locator(".obe-epub-note-copy");
        const copied = await copy.evaluate((element) => ({ text: element.textContent,
          tags: [...element.querySelectorAll("*")].map((item) => item.localName),
          attrs: [...element.querySelectorAll("*")].flatMap((item) => [...item.attributes].map((attr) => attr.name)),
          links: [...element.querySelectorAll("a[data-obe-ref]")].map((item) => ({ href: item.getAttribute("href"), token: item.dataset.obeRef })),
          images: [...element.querySelectorAll("img")].map((item) => ({ src: item.getAttribute("src"), alt: item.alt })) }));
        assert.match(copied.text, /A short read-only note with source text/);
        assert.match(copied.text, /preserved emphasis/);
        assert.equal(copied.tags.includes("strong"), true, "safe semantic emphasis survives the copy");
        assert.equal(copied.tags.includes("script"), false); assert.equal(copied.tags.includes("style"), false);
        assert.equal(copied.attrs.some((name) => name === "onclick" || name === "id" || name === "data-obe-id" || name === "data-obe-v3-highlight"), false,
          "the displayed copy contains no source locator, highlight identity, or event handler");
        assert.equal(copied.links.length, 1); assert.equal(copied.links[0].href, "#");
        assert.match(copied.links[0].token, /^er-[a-f0-9]{32}-(?:0|[1-9]\d*)$/);
        assert.equal(copied.images.length, 1, "only the approved data image remains in the preview copy");
        assert.match(copied.images[0].src, /^data:image\/png;base64,/);
        assert.deepEqual(await root.locator(".obe-flow").evaluate((element) => element.innerHTML), sourceBefore,
          "preview construction leaves source note DOM and locator content unchanged");
        const close = note.locator(".obe-epub-note-close");
        await page.setViewportSize({ width: 900, height: 800 });
        await root.locator('.obe-epub-note-overlay:not([hidden]) [data-surface="sheet"]').waitFor();
        await page.setViewportSize({ width: 1280, height: 800 });
        await root.locator('.obe-epub-note-overlay:not([hidden]) [data-surface="panel"]').waitFor();
        assert.equal(await close.evaluate((button) => document.activeElement === button), true,
          "resizing an open short note keeps focus in the same preview");
        assert.equal(await root.locator(".reader-harness-toolbar").evaluate((toolbar) => toolbar.inert), true);
        await saveScreenshot(page, evidence, "epub-note-short-wide.png").then((file) => screenshots.push(file));
        await close.click();
        const afterClose = await page.evaluate(() => ({ hidden: document.querySelector("#reader-wide .obe-epub-note-overlay").hidden,
          navigation: window.__uiHarness.byId("reader-wide").navigation,
          focused: document.activeElement === document.querySelector("#reader-wide .open-note"),
          backgroundInert: document.querySelector("#reader-wide .reader-harness-toolbar").inert,
          sourceHandlerRan: window.__sourceHandlerRan === true }));
        assert.deepEqual(afterClose, { hidden: true, navigation: [], focused: true, backgroundInert: false, sourceHandlerRan: false },
          "closing the read-only note returns focus and neither invokes navigation nor source handlers");
        await root.locator(".open-note").click();
        await note.locator(".obe-epub-note-go").click();
        await page.waitForFunction(() => window.__uiHarness.byId("reader-wide").navigation.length === 1);
        const navigated = await page.evaluate(() => ({ token: window.__uiHarness.byId("reader-wide").navigation[0],
          hidden: document.querySelector("#reader-wide .obe-epub-note-overlay").hidden }));
        assert.equal(navigated.token, `er-${"0123456789abcdef".repeat(2)}-0`);
        assert.equal(navigated.hidden, true, "the explicit original-note action, unlike Close, performs navigation");
        assert.deepEqual(await root.locator(".obe-flow").evaluate((element) => element.innerHTML), sourceBefore);
        await assertNoBrowserFailures(result);
      } finally { await result.context.close(); }
    });

    await t.test("long note switches to a bounded sheet and enlarged text scrolls inside the body", async () => {
      const result = await openPage(browser, server, { width: 1280, height: 800 });
      try {
        const { page } = result, root = page.locator("#reader-wide");
        await root.evaluate((element) => { element.querySelector(".reader-harness-toolbar").inert = false; });
        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").preferences.fontSize = 32; });
        await root.locator(".obe-reader-v2").evaluate((element) => window.__uiHarness.byId("reader-wide").long.show(
          element.querySelector(".long-noteref")));
        const note = root.locator(".obe-epub-note-overlay:not([hidden])"), panel = note.locator(".obe-epub-note-preview");
        const geometry = await panel.evaluate((element) => ({ surface: element.dataset.surface,
          rect: element.getBoundingClientRect().toJSON(), root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          header: element.querySelector(".obe-epub-note-header").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-epub-note-body").getBoundingClientRect().toJSON(),
          footer: element.querySelector(".obe-epub-note-footer").getBoundingClientRect().toJSON(),
          scroll: { top: element.querySelector(".obe-epub-note-body").scrollTop,
            height: element.querySelector(".obe-epub-note-body").scrollHeight,
            client: element.querySelector(".obe-epub-note-body").clientHeight },
          copyFont: getComputedStyle(element.querySelector(".obe-epub-note-copy")).fontSize }));
        assert.equal(geometry.surface, "sheet", "long content in a wide root promotes from compact panel to shared sheet");
        assert.ok(geometry.scroll.height > geometry.scroll.client);
        assert.equal(geometry.copyFont, "32px", "reader preference enlargement applies only to book copy");
        await assertWithin(geometry.rect, geometry.root, "long EPUB note sheet");
        const fixed = { header: geometry.header, footer: geometry.footer };
        await note.locator(".obe-epub-note-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        const after = await panel.evaluate((element) => ({ header: element.querySelector(".obe-epub-note-header").getBoundingClientRect().toJSON(),
          footer: element.querySelector(".obe-epub-note-footer").getBoundingClientRect().toJSON(),
          body: { scrollTop: element.querySelector(".obe-epub-note-body").scrollTop,
            width: element.querySelector(".obe-epub-note-body").clientWidth,
            scrollWidth: element.querySelector(".obe-epub-note-body").scrollWidth } }));
        assert.ok(after.body.scrollTop > 0 && after.body.scrollWidth <= after.body.width,
          `large note text must wrap and scroll inside its own body: ${JSON.stringify(after)}`);
        assert.deepEqual(after.header, fixed.header); assert.deepEqual(after.footer, fixed.footer);
        await saveScreenshot(page, evidence, "epub-note-long-sheet.png").then((file) => screenshots.push(file));
        await note.locator(".obe-epub-note-close").click();
        assert.deepEqual(await page.evaluate(() => window.__uiHarness.byId("reader-wide").navigation), [],
          "closing the long read-only note does not navigate");
        await assertNoBrowserFailures(result);
      } finally { await result.context.close(); }
    });

    await t.test("local reading goals use real Chromium layout and interactions (browser harness, not Native)", async () => {
      const result = await openPage(browser, server, { width: 1280, height: 800 });
      try {
        const { page } = result, wideRoot = page.locator("#reader-wide"), narrowRoot = page.locator("#reader-narrow");
        await wideRoot.locator(".open-stats").click();
        const wide = wideRoot.locator(".obe-reading-stats");
        await page.waitForFunction(() => {
          const element = document.querySelector('#reader-wide .obe-reading-stats-overlay:not([hidden]) .obe-reading-stats');
          if (!element) return false;
          const panel = element.getBoundingClientRect(), bounds = element.parentElement.getBoundingClientRect();
          return Math.abs((panel.left + panel.right - bounds.left - bounds.right) / 2) <= 1
            && Math.abs((panel.top + panel.bottom - bounds.top - bounds.bottom) / 2) <= 1;
        });
        const wideGeometry = await wide.evaluate((element) => ({
          surface: element.dataset.surface, rect: element.getBoundingClientRect().toJSON(),
          root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reading-stats-header .obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          device: element.querySelector(".obe-reading-stats-device").getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-reading-stats-close").getBoundingClientRect().toJSON(),
          header: element.querySelector(".obe-reading-stats-header").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-reading-stats-body").getBoundingClientRect().toJSON(),
          dial: element.querySelector(".obe-reading-stats-dial").getBoundingClientRect().toJSON(),
        }));
        assert.equal(wideGeometry.surface, "dialog");
        assert.ok(wideGeometry.rect.width <= 480 && wideGeometry.rect.width > 0,
          `wide Reader root uses a compact local dialog: ${JSON.stringify(wideGeometry)}`);
        assert.ok(wideGeometry.close.width >= 44 && wideGeometry.close.height >= 44);
        assert.ok(wideGeometry.title.bottom <= wideGeometry.device.top + 1,
          "title and local-device scope remain separate lines in the heading");
        assert.ok(wideGeometry.device.right <= wideGeometry.close.left + 1,
          "device scope does not overlap the close hit target");
        assert.ok(wideGeometry.dial.width >= 176 && wideGeometry.dial.width <= 200);
        await assertButtonGeometry(wide.locator("button"), "wide local reading goals dialog");
        await assertWithin(wideGeometry.rect, wideGeometry.root, "wide local reading goals dialog");

        const readout = await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").evaluate((strong) => ({
          text: strong.textContent, amount: strong.querySelector(".obe-goal-amount").textContent,
          unit: strong.querySelector(".obe-goal-unit").textContent,
          amountBounds: strong.querySelector(".obe-goal-amount").getBoundingClientRect().toJSON(),
          unitBounds: strong.querySelector(".obe-goal-unit").getBoundingClientRect().toJSON(),
        }));
        assert.equal(readout.text, "26 min", "the full spoken/readout value keeps number and unit together");
        assert.deepEqual([readout.amount, readout.unit], ["26", " min"]);
        assert.ok(readout.unitBounds.top >= readout.amountBounds.bottom - 1,
          "the amount and unit are laid out as separate readable lines");
        assert.equal(await wide.locator(".obe-reading-stats-today .obe-goal-ring").getAttribute("aria-hidden"), "true",
          "decorative ring geometry is hidden from assistive technology");
        const ringFraction = await wide.locator(".obe-reading-stats-today .obe-goal-arc").getAttribute("stroke-dasharray");
        assert.ok(Math.abs(Number.parseFloat(ringFraction) - 1560 / 1800) < 1e-9,
          `the visual progress arc represents 1560/1800 seconds: ${ringFraction}`);
        assert.match(await wide.locator(".obe-reading-stats-remaining").innerText(), /4 min to go/);
        const goal = wide.locator(".obe-reading-stats-goal");
        assert.match(await goal.innerText(), /Daily goal: 30 min/);
        assert.equal(await goal.locator("button").count(), 0, "one target-row hit area avoids a nested edit button");
        assert.match(await wide.locator(".obe-reading-stats-days").innerText(), /Goal days this week[\s\S]*1 day\b/);
        assert.match(await wide.locator(".obe-reading-stats-week").innerText(), /Reading this week[\s\S]*1 h/);
        assert.equal(await wide.locator(".obe-reading-stats-figures > div").count(), 2,
          "the week shows only goal-day and actual-time summaries");
        assert.equal(await wide.locator(".obe-reading-stats-table").count(), 0);
        assert.equal(await wide.locator(".obe-reading-stats-bar").count(), 0);
        const states = await wide.locator(".obe-reading-stats-day").evaluateAll((buttons) => buttons.map((button) => ({
          date: button.dataset.date, state: button.dataset.state, disabled: button.disabled, name: button.getAttribute("aria-label"),
        })));
        assert.deepEqual(states.map(({ date, state }) => [date, state]), [
          ["2026-11-30", "reached"], ["2026-12-01", "partial"], ["2026-12-02", "future"],
          ["2026-12-03", "future"], ["2026-12-04", "future"], ["2026-12-05", "future"], ["2026-12-06", "future"],
        ]);
        assert.equal(states[0].disabled, false); assert.equal(states[1].disabled, false);
        assert.ok(states.slice(2).every((item) => item.disabled && /Future date/.test(item.name)),
          "future days are named as future and unavailable as controls");
        assert.match(states[0].name, /Mon, Nov 30, 2026.*34 min.*30 min.*Goal reached/);
        assert.match(states[1].name, /Tue, Dec 1, 2026.*26 min.*30 min.*Goal not yet reached/);

        const monday = wide.locator('.obe-reading-stats-day[data-date="2026-11-30"]');
        const tuesday = wide.locator('.obe-reading-stats-day[data-date="2026-12-01"]');
        const todayText = await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent();
        await monday.click();
        assert.equal(await monday.getAttribute("aria-expanded"), "true");
        assert.equal(await wide.locator(".obe-reading-stats-detail").isVisible(), true);
        assert.match(await wide.locator(".obe-reading-stats-detail").innerText(), /Mon, Nov 30, 2026.*34 min.*30 min.*Goal reached/);
        assert.equal(await wide.locator(".obe-reading-stats-detail").evaluate((detail) =>
          detail.parentElement.classList.contains("obe-reading-stats-figure")), true,
        "the selected date detail stays in the week group rather than opening another surface");
        await tuesday.click();
        assert.equal(await monday.getAttribute("aria-expanded"), "false");
        assert.equal(await tuesday.getAttribute("aria-expanded"), "true");
        assert.match(await wide.locator(".obe-reading-stats-detail").innerText(), /Tue, Dec 1, 2026.*26 min/);
        assert.equal(await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent(), todayText,
          "choosing a past date never replaces the today's main ring or readout");
        await tuesday.click();
        assert.equal(await tuesday.getAttribute("aria-expanded"), "false");
        assert.equal(await wide.locator(".obe-reading-stats-detail").isVisible(), false);

        await tuesday.focus();
        assert.equal(await tuesday.evaluate((button) => document.activeElement === button), true);
        await page.evaluate(() => window.__uiHarness.byId("reader-wide").setSnapshot({ unsaved: true }));
        assert.equal(await tuesday.evaluate((button) => document.activeElement === button), true,
          "a live service refresh retains the focused date button");
        assert.match(await wide.locator(".obe-reading-stats-status").innerText(), /Statistics not yet saved/);
        await page.evaluate(() => window.__uiHarness.byId("reader-wide").setSnapshot({ unsaved: false }));
        await page.evaluate(() => {
          const state = window.__uiHarness.byId("reader-wide"), next = structuredClone(state.snapshot);
          next.data.goal.changes = [{ date: "2026-12-01", minutes: 30 }]; state.setSnapshot(next);
        });
        assert.equal(await monday.getAttribute("data-state"), "unknown",
          "a recorded day before the first goal is not fabricated as a goal failure");
        assert.match(await wide.locator(".obe-reading-stats-week").innerText(), /1 h/,
          "unknown goal history still contributes to actual weekly reading time");
        await page.evaluate(() => window.__uiHarness.byId("reader-wide").setSnapshot({
          status: "unavailable", data: null, goalEdit: null, error: "private persistence details",
        }));
        assert.equal(await wide.locator(".obe-reading-stats-main").isHidden(), true);
        assert.match(await wide.locator(".obe-reading-stats-status").innerText(), /Reading statistics are unavailable/);
        assert.doesNotMatch(await wide.locator(".obe-reading-stats-status").innerText(), /private persistence details/);
        assert.equal(await wide.locator(".obe-reading-stats-retry").isVisible(), true,
          "unavailable data exposes an actionable retry control without displaying internal details");
        await wide.locator(".obe-reading-stats-retry").click();
        await page.waitForFunction(() => window.__uiHarness.byId("reader-wide").snapshot.status === "ready");
        assert.equal(await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent(), "26 min");
        await saveScreenshot(page, evidence, "stats-dialog-goals-week.png").then((file) => screenshots.push(file));

        await goal.click();
        const input = wide.locator('input[inputmode="numeric"]'), save = wide.locator(".obe-reading-stats-save");
        const cancel = wide.locator(".obe-reading-stats-cancel");
        assert.equal(await input.getAttribute("inputmode"), "numeric"); assert.equal(await input.inputValue(), "30");
        assert.equal(await wide.locator(".obe-reading-stats-close").count(), 0,
          "editing replaces the close action with cancel/save in the same panel");
        await assertButtonGeometry(wide.locator("button"), "wide goal editor controls");
        for (const invalid of ["0", "1441", "30.5", ""]) {
          await input.fill(invalid);
          assert.equal(await save.isDisabled(), true, `invalid draft ${JSON.stringify(invalid)} cannot be saved`);
          assert.match(await wide.locator(".obe-reading-stats-validation").innerText(), /1 to 1440/);
        }
        await input.fill("1"); assert.equal(await wide.locator(".obe-reading-stats-minus").isDisabled(), true);
        await wide.locator(".obe-reading-stats-plus").click(); assert.equal(await input.inputValue(), "6");
        await input.fill("1440"); assert.equal(await wide.locator(".obe-reading-stats-plus").isDisabled(), true);
        await wide.locator(".obe-reading-stats-minus").click(); assert.equal(await input.inputValue(), "1435");
        await input.fill("45"); await cancel.click();
        assert.equal(await goal.evaluate((button) => document.activeElement === button), true,
          "cancel returns focus to the same target row");
        assert.equal((await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.length)), 0,
          "cancel discards the draft without dispatching a service write");

        await goal.click(); await save.click();
        assert.equal(await wide.locator('input[inputmode="numeric"]').count(), 0,
          "saving an unchanged target returns to the main surface");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.length), 0,
          "unchanged Save does not dispatch a no-op write");

        await goal.click(); await input.fill("45");
        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").failGoalSave = "private persistence details"; });
        await save.click();
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reading-stats-validation").textContent.includes("not saved"));
        assert.equal(await input.inputValue(), "45");
        assert.match(await wide.locator(".obe-reading-stats-preview").innerText(), /26 min.*19 min to go/);
        assert.match(await wide.locator(".obe-reading-stats-status").innerText(), /Reading statistics are unavailable/);
        assert.doesNotMatch(await wide.locator(".obe-reading-stats-status").innerText(), /private persistence details/);
        assert.equal(await save.isDisabled(), false, "the edit token allows manual retry while the public snapshot is unavailable");
        const failedSnapshot = await page.evaluate(() => {
          const view = window.__uiHarness.byId("reader-wide").snapshot;
          return { status: view.status, data: view.data, goalEdit: view.goalEdit };
        });
        assert.deepEqual(failedSnapshot, { status: "unavailable", data: null, goalEdit: null });
        await save.click();
        await page.waitForFunction(() => {
          const state = window.__uiHarness.byId("reader-wide");
          return state.snapshot.status === "ready" && state.snapshot.data.goal.currentGoalMinutes === 45
            && document.querySelector("#reader-wide .obe-reading-stats").dataset.editing === "false";
        });
        const retryCalls = await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.map((call) => ({ minutes: call.minutes, tokenId: call.token.id })));
        assert.deepEqual(retryCalls, [{ minutes: 45, tokenId: 1 }, { minutes: 45, tokenId: 1 }],
          "retry uses the held opaque token and only succeeds after the service republishes a trusted view");
        assert.equal(await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent(), "26 min",
          "changing a goal does not overwrite the actual reading seconds");

        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").conflictNextGoal = true; });
        await goal.click(); await input.fill("60"); await save.click();
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reading-stats-validation").textContent.includes("Statistics changed"));
        assert.equal(await input.inputValue(), "60", "goal conflict preserves the user's draft");
        assert.match(await wide.locator(".obe-reading-stats-preview").innerText(), /Read today: 30 min\. 30 min to go\./,
          "the refreshed service view updates the preview without replacing the draft");
        const conflictTokenId = await page.evaluate(() => window.__uiHarness.byId("reader-wide").snapshot.goalEdit.id);
        await save.click();
        await page.waitForFunction(() => {
          const state = window.__uiHarness.byId("reader-wide");
          return state.snapshot.status === "ready" && state.snapshot.data.goal.currentGoalMinutes === 60
            && document.querySelector("#reader-wide .obe-reading-stats").dataset.editing === "false";
        });
        const conflictCalls = await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.slice(2, 4).map((call) => ({
          minutes: call.minutes, tokenId: call.token.id,
        })));
        assert.deepEqual(conflictCalls, [{ minutes: 60, tokenId: 2 }, { minutes: 60, tokenId: conflictTokenId }]);
        assert.equal(await wide.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent(), "30 min");

        const beforeBusy = await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.length);
        await page.evaluate(() => { window.__uiHarness.byId("reader-wide").nextGoalGate = true; });
        await goal.click(); await input.fill("65"); await save.click();
        await page.waitForFunction(() => document.querySelector("#reader-wide .obe-reading-stats-save").textContent.includes("Saving"));
        assert.equal(await save.isDisabled(), true); assert.equal(await cancel.isDisabled(), true);
        assert.equal(await wide.locator(".obe-reading-stats-close").count(), 0);
        await page.keyboard.press("Escape");
        await page.evaluate(() => document.querySelector("#reader-wide .obe-reading-stats-save").click());
        assert.equal(await input.count(), 1, "Escape and duplicate submit do not close or submit while the commit is pending");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.length), beforeBusy + 1);
        await saveScreenshot(page, evidence, "stats-dialog-goal-editor-saving.png").then((file) => screenshots.push(file));
        await page.evaluate(() => window.__uiHarness.byId("reader-wide").releaseGoalSave());
        await page.waitForFunction(() => {
          const state = window.__uiHarness.byId("reader-wide");
          return state.snapshot.data.goal.currentGoalMinutes === 65
            && document.querySelector("#reader-wide .obe-reading-stats").dataset.editing === "false";
        });
        await wide.locator(".obe-reading-stats-close").click();
        assert.equal(await wideRoot.locator(".open-stats").evaluate((button) => document.activeElement === button), true,
          "wide dialog close returns focus to the invoking Reader control");

        await narrowRoot.locator(".open-stats").click();
        const narrow = narrowRoot.locator(".obe-reading-stats"), narrowGeometry = await narrow.evaluate((element) => ({
          surface: element.dataset.surface, rect: element.getBoundingClientRect().toJSON(),
          root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          veil: element.parentElement.getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reading-stats-header .obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          device: element.querySelector(".obe-reading-stats-device").getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-reading-stats-close").getBoundingClientRect().toJSON(),
          header: element.querySelector(".obe-reading-stats-header").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-reading-stats-body").getBoundingClientRect().toJSON(),
          chart: element.querySelector(".obe-reading-stats-chart").getBoundingClientRect().toJSON(),
        }));
        assert.equal(narrowGeometry.surface, "sheet", "a sub-600px Reader root uses the existing local sheet");
        assert.ok(narrowGeometry.rect.height >= narrowGeometry.root.height * 0.9);
        assert.ok(narrowGeometry.close.width >= 44 && narrowGeometry.close.height >= 44);
        assert.ok(narrowGeometry.title.bottom <= narrowGeometry.device.top + 1);
        assert.ok(narrowGeometry.device.right <= narrowGeometry.close.left + 1);
        await assertButtonGeometry(narrow.locator("button"), "narrow local reading goals sheet");
        await assertWithin(narrowGeometry.rect, narrowGeometry.root, "narrow local reading goals sheet");
        assert.equal(await narrow.locator(".obe-reading-stats-day").count(), 7);
        const narrowOverflow = await narrow.evaluate((element) => ({ panel: [element.clientWidth, element.scrollWidth],
          body: [element.querySelector(".obe-reading-stats-body").clientWidth, element.querySelector(".obe-reading-stats-body").scrollWidth],
          chart: [element.querySelector(".obe-reading-stats-chart").clientWidth, element.querySelector(".obe-reading-stats-chart").scrollWidth] }));
        assert.ok(narrowOverflow.panel[1] <= narrowOverflow.panel[0]
          && narrowOverflow.body[1] <= narrowOverflow.body[0]
          && narrowOverflow.chart[1] <= narrowOverflow.chart[0], `narrow week must stay within its scrollport: ${JSON.stringify(narrowOverflow)}`);
        await saveScreenshot(page, evidence, "stats-narrow-dark-sheet.png").then((file) => screenshots.push(file));
        await page.locator("#reader-wide .background-action").click();
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").clicks), 1,
          "the narrow sheet does not inert or mask the neighboring Reader root");
        await assertWithin(narrowGeometry.veil, narrowGeometry.root, "narrow statistics veil");
        await narrow.locator(".obe-reading-stats-info").click();
        await narrow.locator(".obe-reading-stats-explanation").evaluate((element) => { element.style.fontSize = "26px"; });
        const fixedHeader = await narrow.locator(".obe-reading-stats-header").boundingBox();
        await narrow.locator(".obe-reading-stats-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
        const scroll = await narrow.locator(".obe-reading-stats-body").evaluate((body) => ({ top: body.scrollTop,
          height: body.clientHeight, scrollHeight: body.scrollHeight, width: body.clientWidth, scrollWidth: body.scrollWidth }));
        const fixedAfterScroll = await narrow.locator(".obe-reading-stats-header").boundingBox();
        assert.ok(scroll.top > 0 && scroll.scrollHeight > scroll.height && scroll.scrollWidth <= scroll.width,
          `long in-place explanation scrolls vertically without widening the sheet: ${JSON.stringify(scroll)}`);
        assert.equal(fixedAfterScroll.y, fixedHeader.y, "the statistics header stays fixed as body content scrolls");
        await saveScreenshot(page, evidence, "stats-narrow-scrolled-explanation.png").then((file) => screenshots.push(file));
        await narrow.locator(".obe-reading-stats-close").click();
        assert.equal(await narrowRoot.locator(".open-stats").evaluate((button) => document.activeElement === button), true);
        await assertNoBrowserFailures(result);
      } finally { await result.context.close(); }
    });

    await t.test("393px mobile browser viewport keeps the goals sheet and editor controls reachable (not Native)", async () => {
      const result = await openPage(browser, server, { width: 393, height: 852, mobile: true, layout: "phone" });
      try {
        const { page } = result, root = page.locator("#reader-wide");
        await root.locator(".open-stats").click();
        const stats = root.locator(".obe-reading-stats"), geometry = await stats.evaluate((element) => ({
          surface: element.dataset.surface, rect: element.getBoundingClientRect().toJSON(),
          root: element.parentElement.parentElement.getBoundingClientRect().toJSON(),
          title: element.querySelector(".obe-reading-stats-header .obe-reader-sheet-title").getBoundingClientRect().toJSON(),
          device: element.querySelector(".obe-reading-stats-device").getBoundingClientRect().toJSON(),
          close: element.querySelector(".obe-reading-stats-close").getBoundingClientRect().toJSON(),
          chart: element.querySelector(".obe-reading-stats-chart").getBoundingClientRect().toJSON(),
          body: element.querySelector(".obe-reading-stats-body").getBoundingClientRect().toJSON(),
        }));
        assert.equal(geometry.root.width, 393); assert.equal(geometry.surface, "sheet");
        assert.ok(geometry.rect.height >= geometry.root.height * 0.9);
        assert.ok(geometry.close.width >= 44 && geometry.close.height >= 44);
        assert.ok(geometry.title.bottom <= geometry.device.top + 1,
          "393px title and device scope remain separate and readable");
        assert.ok(geometry.device.right <= geometry.close.left + 1,
          "393px device scope does not overlap the close hit target");
        await assertButtonGeometry(stats.locator("button"), "393px local reading goals sheet");
        await assertWithin(geometry.rect, geometry.root, "393px reading goals sheet");
        assert.equal(await stats.locator(".obe-reading-stats-day").count(), 7);
        assert.equal(await stats.locator(".obe-reading-stats-today .obe-goal-arc").getAttribute("pathLength"), "1");
        assert.equal(await stats.locator(".obe-reading-stats-today .obe-reading-stats-value").textContent(), "26 min");
        const overflow = await stats.evaluate((element) => ({ panel: [element.clientWidth, element.scrollWidth],
          body: [element.querySelector(".obe-reading-stats-body").clientWidth, element.querySelector(".obe-reading-stats-body").scrollWidth],
          chart: [element.querySelector(".obe-reading-stats-chart").clientWidth, element.querySelector(".obe-reading-stats-chart").scrollWidth] }));
        assert.ok(overflow.panel[1] <= overflow.panel[0] && overflow.body[1] <= overflow.body[0]
          && overflow.chart[1] <= overflow.chart[0],
        `the 393px viewport keeps the panel, body and seven-day row within their scrollports: ${JSON.stringify(overflow)}`);
        await saveScreenshot(page, evidence, "stats-393-mobile-goals-sheet.png").then((file) => screenshots.push(file));

        // Below 7 × 44px the hit areas can narrow, but no day should move off screen.
        for (const width of [393, 280]) {
          await page.setViewportSize({ width, height: 852 });
          const strip = await stats.locator(".obe-reading-stats-chart").evaluate(el => ({
            width: el.clientWidth, scroll: el.scrollWidth, left: el.getBoundingClientRect().left,
            marks: [...el.querySelectorAll(".obe-reading-stats-mark")].map(mark => {
              const r = mark.getBoundingClientRect(), label = mark.querySelector("time").getBoundingClientRect();
              const ring = mark.querySelector("svg").getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, size: r.width, height: r.height,
                hasRing: mark.parentElement.matches('[data-state="future"], [data-state="partial"][aria-current="date"]'),
                ringWidth: ring.width, ringHeight: ring.height,
                textX: label.x + label.width / 2, textY: label.y + label.height / 2 };
            }),
          }));
          assert.equal(strip.scroll, strip.width); assert.equal(strip.marks.length, 7);
          strip.marks.forEach((mark, i) => {
            assert.ok(Math.abs(mark.x - (strip.left + strip.width * (i + .5) / 7)) < 1, "evenly spaced circle centers");
            assert.ok(Math.abs(mark.y - strip.marks[0].y) < 1 && Math.abs(mark.size - strip.marks[0].size) < 1);
            assert.ok(mark.size <= 40 && mark.size >= Math.min(36, strip.width / 7 - 3));
            assert.ok(Math.abs(mark.height - mark.size) < 1, "circle is not stretched");
            if (mark.hasRing) assert.ok(Math.abs(mark.ringWidth - mark.size) < 1 && Math.abs(mark.ringHeight - mark.size) < 1,
              "the visible SVG must fill the badge, not shrink to an inline icon around the weekday");
            else assert.deepEqual([mark.ringWidth, mark.ringHeight], [0, 0], "a solid day has no overlaid track or arc");
            assert.ok(Math.abs(mark.textX - mark.x) < 1 && Math.abs(mark.textY - mark.y) < 1, "weekday centered inside circle");
          });
        }
        await page.setViewportSize({ width: 393, height: 852 });

        const goal = stats.locator(".obe-reading-stats-goal"); await goal.click();
        const input = stats.locator('input[inputmode="numeric"]'), cancel = stats.locator(".obe-reading-stats-cancel");
        const save = stats.locator(".obe-reading-stats-save");
        assert.equal(await input.isVisible(), true);
        await assertButtonGeometry(stats.locator(".obe-reading-stats-header button"), "393px editor header actions");
        await assertButtonGeometry(stats.locator(".obe-reading-stats-stepper button"), "393px numeric stepper");
        const inputRect = await input.evaluate((element) => element.getBoundingClientRect().toJSON());
        const bodyRect = await stats.locator(".obe-reading-stats-body").evaluate((element) => element.getBoundingClientRect().toJSON());
        await assertWithin(inputRect, bodyRect, "mobile numeric input within the body scrollport");
        for (const action of [cancel, save]) {
          const rect = await action.evaluate((element) => element.getBoundingClientRect().toJSON());
          await assertWithin(rect, geometry.root, `mobile ${await action.innerText()} action`);
        }
        await saveScreenshot(page, evidence, "stats-393-mobile-goal-editor.png").then((file) => screenshots.push(file));
        await input.fill("45"); await cancel.click();
        assert.equal(await input.count(), 0, "cancel returns from the editor without creating another surface");
        assert.equal(await page.evaluate(() => window.__uiHarness.byId("reader-wide").goalCalls.length), 0);
        await stats.locator(".obe-reading-stats-close").click();
        assert.equal(await root.locator(".open-stats").evaluate((button) => document.activeElement === button), true);
        await assertNoBrowserFailures(result);
      } finally { await result.context.close(); }
    });

    await assertBoundInputsStable(compiled.bindings);
    assert.deepEqual(server.requests.map(({ host }) => host).filter((host) => !/^127\.0\.0\.1:\d+$/.test(host)), [],
      "the component host must serve only on its ephemeral loopback address");
    console.log(JSON.stringify({ status: "Chromium component checks completed", browser: browser.version(),
      engine: "Playwright Chromium headless shell", sandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1", host: server.origin, evidence, compiledSha256: compiled.compiledSha256,
      stylesSha256: compiled.stylesSha256, sourceBindings: compiled.bindings, screenshots }, null, 2));
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.server.close(resolve));
  }
});
