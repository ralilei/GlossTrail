import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const styles = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
const { outputFiles: [bundle] } = await build({
  bundle: true,
  write: false,
  alias: { obsidian: fileURLToPath(new URL("../helpers/obsidian-vitest-stub.ts", import.meta.url)) },
  stdin: {
    resolveDir: root,
    contents: `
      import { EpubPublicationAdapter } from "./src/publication/epub-publication-adapter";
      import { Paginator } from "./src/reader-layout/paginator";
      import { buildFindPanelFor } from "./src/reader-actions/v3-bridge";
      import { V3DesktopReaderBase, V3MobileReaderModal } from "./src/reader-host/v3-hosts";
      import { applyV3LocatorResolution, getV3ReflowAnchor } from "./src/v3-reader-orchestration";
      window.readerTest = { EpubPublicationAdapter, Paginator, buildFindPanelFor, V3DesktopReaderBase, V3MobileReaderModal, applyV3LocatorResolution, getV3ReflowAnchor };
    `,
  },
});

const cases = [
  ["mobile at 1.8 line height", 390, true, "1", 1.8, "pages"],
  ["mobile at 2.1 line height", 390, true, "1", 2.1, "pages"],
  ["desktop two columns", 1200, false, "2", 2.1, "pages"],
  ["desktop scroll", 1000, false, "1", 1.8, "scroll"],
];

test("Find jumps to the matching fragments and preserves the return origin", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1",
  });
  try {
    for (const [label, width, mobile, columns, lineHeight, readMode] of cases) {
      await t.test(label, async () => {
        const page = await browser.newPage({
          viewport: { width, height: 844 }, offline: true,
          isMobile: mobile, hasTouch: mobile,
        });
        const errors = [];
        try {
          page.setDefaultTimeout(5000);
          page.on("pageerror", error => errors.push(error.message));
          page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
          await page.route("**/*", request => request.request().url() === "https://reader.test/"
            ? request.fulfill({ contentType: "text/html", body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>body{margin:0} #area{display:flex;width:100%;height:640px}</style>
            <main class="obe-view obe-reader-v2 ${mobile ? 'obe-v3-reader-modal' : ''}">
              <div id="area"></div><div class="obe-bot"></div>
            </main>` })
            : request.abort());
          await page.goto("https://reader.test/");
          await page.addStyleTag({ content: styles });
          await page.addScriptTag({ content: bundle.text });
          assert.deepEqual(errors, []);
          await page.evaluate(async ({ mobile, columns, lineHeight, readMode }) => {
            const { Paginator, V3DesktopReaderBase, V3MobileReaderModal, applyV3LocatorResolution, getV3ReflowAnchor } = window.readerTest;
            const host = mobile ? V3MobileReaderModal.prototype : V3DesktopReaderBase.prototype;
            const body = document.querySelector("main"), area = document.querySelector("#area");
            const text = value => ({ kind: "text", text: value });
            const node = (tag, ...children) => ({ kind: "element", tag, children });
            const prose = "Fonts and the width of a column determine how many words fit on each line. ";
            const sections = Array.from({ length: 64 }, (_, index) => ({
              sourceHref: `chapter-${index}.xhtml`,
              label: `Chapter ${index + 1}`,
              epubPresentation: { primary: true },
              nodes: index === 63
                ? [node("p", text("İ — " + prose.repeat(70)), node("em", text("Rare-")), node("strong", text("Match")),
                    text(" " + prose.repeat(135)), node("em", text("Rare-")), node("strong", text("Match")),
                    text(" " + prose.repeat(18)))]
                : [node("p", text(index === 0 ? "Origin text that should be revisited." : `Ordinary text in chapter ${index + 1}.`))],
            }));
            const pager = new Paginator();
            const positionLookups = [];
            const currentBlockIndex = pager.currentBlockIndex.bind(pager);
            pager.currentBlockIndex = (...args) => {
              positionLookups.push(pager.spread);
              return currentBlockIndex(...args);
            };
            const settings = { readMode, columns, lineHeight, fontSize: 18, fontFamily: "georgia",
              textAlign: "left", pageTurnAnimation: false };
            const bookId = "search-fixture";
            const reader = Object.assign(Object.create(host), {
              pager, contentEl: body, areaEl: area, plugin: { settings }, _v3Sections: sections,
              _v3BookId: bookId, _v3Token: {}, _v3Session: {
                currentGeneration: 1,
                currentBookId: bookId,
                isCurrent: generation => generation === 1,
                // Exercise the production navigation and capture boundary in a mock SDK.
                // The test never receives a write token.
                recordNavigation() {},
                async captureLocator(selection) {
                  const { sourceId, generation, purpose, ...payload } = selection.payload;
                  return { ok: true, value: { kind: "epub-text", payload } };
                },
                async resolveLocator(locator) {
                  const { href, range } = locator.payload;
                  const sectionIndex = sections.findIndex(section => section.sourceHref === href);
                  return { ok: true, value: { status: "exact", payload: { sectionIndex, href, start: range.start, end: range.end } } };
                },
              },
            });
            function marker(index) {
              const em = reader.pager.flow.querySelectorAll("section:last-of-type em")[index];
              const range = document.createRange();
              range.setStart(em.firstChild, 0);
              range.setEnd(em.nextElementSibling.firstChild, "Match".length);
              return range;
            }
            function visible(range) {
              const viewport = reader.pager.clip.getBoundingClientRect();
              const rect = range.getClientRects()[0];
              return rect?.width > 0 && rect.left >= viewport.left - 1 && rect.left < viewport.right
                && rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1;
            }
            function openFind() {
              reader.panelOpen = "find";
              reader.findPan = document.createElement("div");
              reader.findPan.style.cssText = "position:fixed;inset:0;background:white;z-index:99";
              body.append(reader.findPan);
              reader._readerUiOverlay = { root: reader.findPan };
              reader.closePanel = reader._closePanel = () => {
                reader.panelOpen = null;
                reader._findOpening = null;
                reader._v3FindSheet.dispose();
                reader.findPan.remove();
              };
              (mobile ? reader._buildFindPanel : reader.buildFindPanel).call(reader);
            }
            await pager.build(area, sections, settings, 0);
            window.fixture = {
              openFind,
              takePositionLookups: () => positionLookups.splice(0),
              inspect(index) {
                const pager = reader.pager;
                const clip = pager.clip.getBoundingClientRect();
                const range = marker(index);
                const text = range.getClientRects()[0];
                const left = text.left - pager.flow.getBoundingClientRect().left;
                const maxTop = pager.clip.scrollHeight - pager.clip.clientHeight;
                const targetTop = Math.min(maxTop, Math.max(0, text.top - clip.top + pager.clip.scrollTop));
                const expected = pager.scrollMode
                  ? Math.min(pager.total - 1, maxTop > 0 && targetTop >= maxTop - 0.5
                    ? pager.total - 1 : Math.round(targetTop / pager.clip.clientHeight))
                  : Math.floor(left / pager.sw);
                return { visible: visible(range), expected, spread: pager.spread, scrollTop: pager.clip.scrollTop,
                  actualColumns: pager.cols, matchSelected: Array.from(CSS.highlights.get("obe-found") ?? [])
                    .some(match => match.toString() === "Rare-Match" && match.startContainer === range.startContainer) };
              },
              async rebuild(columns) {
                const anchor = getV3ReflowAnchor(reader);
                const expectedStart = anchor.point.payload.start;
                await reader.pager.build(area, sections, { ...settings, columns, lineHeight: lineHeight === 1.8 ? 2.1 : 1.8 }, 0);
                return { accepted: applyV3LocatorResolution(reader, anchor.point),
                  expectedStart, sourceHref: anchor.point.payload.href };
              },
              serializeSearchResolution() {
                return JSON.stringify(getV3ReflowAnchor(reader).point);
              },
              async coldOpen(serializedResolution, nextLineHeight) {
                reader.pager.dispose();
                reader.pager = new Paginator();
                reader._v3LayoutNavigation = null;
                await reader.pager.build(area, sections, { ...settings, lineHeight: nextLineHeight }, 0);
                const initial = reader.pager.spread;
                const accepted = applyV3LocatorResolution(reader, JSON.parse(serializedResolution));
                return { initial, accepted, ...this.inspect(1) };
              },
              forceHiddenTarget(index) {
                marker(index).startContainer.parentElement.parentElement.hidden = true;
              },
              snapshot: () => ({ spread: reader.pager.spread, panelOpen: reader.panelOpen,
                section: reader._v3LayoutNavigation?.resolution?.payload?.sectionIndex,
                start: reader._v3LayoutNavigation?.resolution?.payload?.start }),
            };
          }, { mobile, columns, lineHeight, readMode });

          const search = async () => {
            await page.evaluate(() => window.fixture.openFind());
            const input = page.locator(".obe-toc-find-input");
            await input.fill("rare-match");
            assert.equal(await input.getAttribute("role"), "searchbox");
            const cdp = await page.context().newCDPSession(page);
            try {
              for (const type of ["rawKeyDown", "keyUp"]) {
                await cdp.send("Input.dispatchKeyEvent", {
                  type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229,
                });
              }
              assert.equal(await input.inputValue(), "rare-match", "IME Escape must not clear the query");
            } finally { await cdp.detach(); }
            await input.press("Enter");
            return page.locator(".obe-find-item");
          };
          const hits = await search();
          assert.equal(await hits.count(), 2);
          assert.deepEqual(await hits.locator(".obe-find-hit").allTextContents(), ["Rare-Match", "Rare-Match"]);
          assert.deepEqual(await hits.locator(".obe-find-chapter").allTextContents(), ["Chapter 64", "Chapter 64"]);
          const positions = await page.evaluate(() => [0, 1].map(index => window.fixture.inspect(index)));
          assert.ok(positions[1].expected > positions[0].expected + 1);
          assert.equal(positions[0].actualColumns, Number(columns));
          assert.equal(positions[1].visible, false);
          assert.deepEqual(await hits.locator(".obe-find-page").allTextContents(),
            positions.map(position => `Page ${position.expected + 1}`));
          await page.evaluate(() => window.fixture.takePositionLookups());
          if (mobile) await hits.nth(1).tap();
          else await hits.nth(1).click();
          await page.locator(".obe-toc-find-input").waitFor({ state: "detached" });
          assert.deepEqual(await page.evaluate(() => window.fixture.takePositionLookups()), [0],
            "the result click measures the departure without rescanning the known destination");
          const landed = await page.evaluate(() => window.fixture.inspect(1));
          assert.equal(landed.spread, positions[1].expected);
          assert.ok(landed.visible && landed.matchSelected, "the chosen inline-spanning occurrence should be in view and marked");
          await page.waitForTimeout(210); // Pager settles its scroll observation after 140 ms.
          assert.equal(await page.evaluate(() => window.fixture.snapshot().spread), landed.spread);
          const saved = await page.evaluate(() => window.fixture.snapshot());
          assert.equal(saved.section, 63);
          assert.ok(saved.start > 10_000);
          const serializedResolution = mobile ? await page.evaluate(() => window.fixture.serializeSearchResolution()) : null;
          await page.locator('[data-obe-v3-return-direction="back"]').click();
          await page.locator('[data-obe-v3-return-direction="forward"]').waitFor();
          assert.equal(await page.evaluate(() => window.fixture.snapshot().spread), 0);

          const afterReturn = await search();
          await afterReturn.first().click();
          await page.locator(".obe-toc-find-input").waitFor({ state: "detached" });
          const first = await page.evaluate(() => window.fixture.inspect(0));
          assert.ok(first.visible && first.matchSelected);
          const firstState = await page.evaluate(() => window.fixture.snapshot());
          assert.ok(firstState.start < saved.start);

          await page.setViewportSize({ width: mobile ? 844 : 980, height: 590 });
          const restored = await page.evaluate(() => window.fixture.rebuild("1"));
          assert.equal(restored.sourceHref, "chapter-63.xhtml");
          assert.equal(restored.expectedStart, firstState.start);
          assert.ok(restored.accepted && await page.evaluate(() => window.fixture.inspect(0).visible));

          const stale = await search();
          const location = await page.evaluate(() => window.fixture.snapshot().spread);
          await page.evaluate(() => window.fixture.forceHiddenTarget(0));
          await stale.first().click();
          assert.equal(await page.locator(".obe-find-info").textContent(), "Navigation target is unavailable");
          assert.deepEqual(await page.evaluate(() => window.fixture.snapshot().panelOpen), "find");
          assert.equal(await page.evaluate(() => window.fixture.snapshot().spread), location);

          if (mobile) {
            await page.setViewportSize({ width, height: 844 });
            for (const nextLineHeight of [lineHeight, lineHeight === 1.8 ? 2.1 : 1.8]) {
              const cold = await page.evaluate(({ serializedResolution, nextLineHeight }) =>
                window.fixture.coldOpen(serializedResolution, nextLineHeight), { serializedResolution, nextLineHeight });
              assert.equal(cold.initial, 0);
              assert.ok(cold.accepted && cold.visible, `search location must be visible after cold layout: ${JSON.stringify(cold)}`);
              assert.equal(cold.spread, cold.expected);
            }
          }
          assert.deepEqual(errors, []);
        } catch (error) {
          const feedback = await page.locator(".obe-find-info").textContent({ timeout: 300 }).catch(() => "");
          const state = await page.evaluate(() => window.fixture?.snapshot());
          throw new Error(`Search browser check failed with ${JSON.stringify({ errors, feedback, state })}`, { cause: error });
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});

test("Find accepts the visible F1 heading at a page edge and rejects clipped targets", async () => {
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1",
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 }, offline: true });
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>${styles} body{margin:0} main.obe-view{width:680px;height:722px;left:344px;top:78px}</style>
        <main class="obe-view obe-reader-v2"><div class="obe-area"></div><div class="obe-bot"></div></main>`,
    }));
    await page.goto("https://reader.test/");
    await page.addScriptTag({ content: bundle.text });
    const epub = [...await readFile(new URL("../fixtures/F1-MixedText.epub", import.meta.url))];
    await page.evaluate(async bytes => {
      const { Paginator, EpubPublicationAdapter, V3DesktopReaderBase } = window.readerTest;
      const contentEl = document.querySelector("main");
      const areaEl = contentEl.querySelector(".obe-area");
      const context = { operationId: "f1-heading", generation: 1, bookId: "f1-book", signal: new AbortController().signal };
      const source = { sourceId: context.bookId, format: "epub", relativePath: "library/f1.epub" };
      const vault = {
        exists: async (_, { operationId }) => ({ ok: true, value: true, operationId }),
        read: async (_, { operationId }) => ({ ok: true, value: Uint8Array.from(bytes), operationId }),
      };
      const result = await new EpubPublicationAdapter(vault).open(source, context);
      if (!result.ok) throw new Error(JSON.stringify(result));
      const publication = result.value;
      const pager = new Paginator();
      const settings = { readMode: "pages", columns: "1", lineHeight: 1.8, fontFamily: "georgia", fontSize: 18, theme: "sepia" };
      const reader = Object.assign(Object.create(V3DesktopReaderBase.prototype), {
        contentEl, areaEl, pager, plugin: { settings }, _v3Sections: publication.content(),
        _v3BookId: context.bookId, _v3Token: {},
        _v3Session: { currentBookId: context.bookId, currentGeneration: 1,
          isCurrent: generation => generation === 1, recordNavigation() {},
          async captureLocator(selection) { return publication.captureLocator(selection, context); } },
      });
      await pager.build(areaEl, reader._v3Sections, settings, 1);
      const heading = pager.flow.querySelector("h1");
      const headingRange = document.createRange();
      headingRange.setStart(heading.firstChild, 0);
      headingRange.setEnd(heading.firstChild, "MIXED-START".length);
      const headingRect = headingRange.getBoundingClientRect();
      const margin = headingRect.top - pager.clip.getBoundingClientRect().top;
      const showHeadingWithOverhang = pixels => {
        heading.style.transform = `translateY(${-margin - pixels}px)`;
      };
      window.f1 = {
        openFind() {
          reader.panelOpen = "find";
          reader.findPan = document.createElement("div");
          reader.findPan.style.cssText = "position:fixed;inset:0;background:white;z-index:99";
          contentEl.append(reader.findPan);
          reader._readerUiOverlay = { root: reader.findPan };
          reader.closePanel = () => {
            reader.panelOpen = null;
            reader._findOpening = null;
            reader._v3FindSheet.dispose();
            reader.findPan.remove();
          };
          reader.buildFindPanel();
        },
        snapshot() {
          const glyph = headingRange.getBoundingClientRect(), clip = pager.clip.getBoundingClientRect();
          return {
            spread: pager.spread, text: headingRange.toString(),
            visible: glyph.left >= clip.left && glyph.right <= clip.right
              && Math.min(glyph.bottom, clip.bottom) - Math.max(glyph.top, clip.top) >= glyph.height * 0.8,
            marked: [...(CSS.highlights.get("obe-found") ?? [])].some(range => range.toString() === "MIXED-START"
              && range.startContainer === headingRange.startContainer),
          };
        },
        // Make the ink rectangle overhang reproducibly across installed fonts.
        mildOverhang: () => showHeadingWithOverhang(3),
        severeOverhang: () => showHeadingWithOverhang(headingRect.height * 0.6),
        nextPage: () => pager.jumpTo(1),
      };
    }, epub);
    const findHeading = async () => {
      const input = page.locator(".obe-toc-find-input");
      await page.evaluate(() => window.f1.openFind());
      await input.fill("MIXED-START");
      await input.press("Enter");
      const result = page.locator(".obe-find-item");
      assert.equal(await result.locator(".obe-find-page").textContent(), "Page 1");
      return result;
    };
    await page.evaluate(() => window.f1.mildOverhang());
    await (await findHeading()).click();
    assert.equal(await page.locator(".obe-find-info").count(), 0, "the visible title must accept its exact result");
    assert.deepEqual(await page.evaluate(() => window.f1.snapshot()), { spread: 0, text: "MIXED-START", visible: true, marked: true });

    await page.evaluate(() => { window.f1.nextPage(); window.f1.severeOverhang(); });
    await (await findHeading()).click();
    assert.equal(await page.locator(".obe-find-info").textContent(), "Navigation target is unavailable");
    assert.equal(await page.evaluate(() => window.f1.snapshot().spread), 1, "the invalid result must keep the prior page");
  } finally {
    await browser.close();
  }
});
