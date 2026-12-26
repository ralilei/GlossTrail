import { describe, expect, it, vi } from "vitest";
import { Paginator } from "../src/reader-layout/paginator";
import { captureEpubTextLocatorAt, locateEpubTextLocator } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION } from "../src/data/contracts";

function readingFixture(count: number) {
  const flow = document.createElement("div"), clip = document.createElement("div");
  clip.append(flow);
  const pager: Paginator = Object.assign(new Paginator(), { flow, clip, total: Math.ceil(count / 4), sw: 400, cols: 1 });
  flow.getBoundingClientRect = () => new DOMRect(-pager.spread * 400, 0, 400, 600);
  for (let i = 0; i < count; i++) {
    const el = document.createElement(i % 100 === 0 ? "h2" : "p");
    el.textContent = `第 ${i} 段：阅读文本。`;
    el.getBoundingClientRect = () => new DOMRect((Math.floor(i / 4) - pager.spread) * 400, i % 4 * 100, 380, 100);
    flow.append(el);
  }
  return { pager, flow };
}

const bench = (globalThis as any).process?.env?.OB_EBOOK_POSITION_BENCH === "1";
function measure(run: () => void) {
  run();
  const samples = Array.from({ length: 5 }, () => { const start = performance.now(); run(); return performance.now() - start; });
  return { medianMs: [...samples].sort((a, b) => a - b)[2], samples };
}

describe("reader position", () => {
  it("reuses block membership across turns but measures new geometry after reflow", () => {
    const { pager, flow } = readingFixture(20), query = vi.spyOn(flow, "querySelectorAll");
    pager.next();
    expect(pager.blockEl(pager.currentBlockIndex())).toBe(flow.children[4]);
    flow.classList.add("reflowed");
    for (const [i, el] of Array.from(flow.children).entries()) {
      el.getBoundingClientRect = () => new DOMRect((Math.floor(i / 2) - pager.spread) * 400, 0, 380, 200);
    }
    expect(pager.blockEl(pager.currentBlockIndex())).toBe(flow.children[2]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("sees inserted, removed and reordered blocks both before and after mutation delivery", async () => {
    const { pager, flow } = readingFixture(3);
    const old = pager.blockEl(0), section = document.createElement("section"), heading = document.createElement("h3");
    section.append(heading); flow.prepend(section);
    expect(pager.blockEl(0)).toBe(heading);
    flow.append(section); old?.remove();
    await Promise.resolve();
    expect(pager.blockEl(2)).toBe(heading);
    const replacement = document.createElement("div"), next = document.createElement("p");
    replacement.append(next); pager.flow = replacement;
    expect(pager.blockEl(0)).toBe(next);
    flow.replaceChildren(); await Promise.resolve();
    expect(pager.blockEl(0)).toBe(next);
  });

  it("does not cache membership in a document without a mutation observer", () => {
    const { pager } = readingFixture(1);
    const root = document.implementation.createHTMLDocument().body;
    pager.flow = root; expect(pager.blockEl(0)).toBeNull();
    const p = root.ownerDocument.createElement("p"); root.append(p);
    expect(pager.blockEl(0)).toBe(p);
  });

  it.skipIf(!bench)("benchmarks consecutive page turns and block lookups", () => {
    const { pager, flow } = readingFixture(3000);
    const run = () => {
      pager.spread = 0;
      for (let s = 1; s <= 80; s++) {
        pager.next();
        const index = pager.currentBlockIndex();
        if (index !== s * 4 || pager.blockEl(index) !== flow.children[index]) throw new Error(`wrong block on spread ${s}`);
      }
    };
    console.info("80 turns with position lookups", JSON.stringify(measure(run)));
  }, 120_000);

  it.skipIf(!bench)("benchmarks resolving EPUB highlights and reading positions", () => {
    const text = Array.from({ length: 1500 }, (_, i) => `第${i}段：这里的文字说明了阅读位置，也包含不同段落的上下文。\n`).join("");
    const index = { text, profile: EPUB_TEXT_NORMALIZATION, spineHref: "chapter.xhtml" } as const;
    const ranges = Array.from({ length: 40 }, (_, i) => {
      const start = text.indexOf(`第${i * 31}段：`) + `第${i * 31}段：`.length;
      return captureEpubTextLocatorAt(index, start, start + (i % 2 === 0 ? 0 : 5), "resume")!;
    });
    for (const verifiedSource of [false, true]) {
      const run = () => {
        for (const locator of ranges) {
          const match = locateEpubTextLocator(index, locator, { verifiedSource });
          if (match.status !== "exact" || match.start !== locator.payload.range.start || match.end !== locator.payload.range.end) throw new Error("wrong locator");
        }
      };
      console.info(`40 locator resolutions; verifiedSource=${verifiedSource}`, JSON.stringify(measure(run)));
    }
  }, 120_000);
});

it("does not expose stale or partial membership when the observer fails to install", () => {
  const { pager, flow } = readingFixture(1);
  expect(pager.blockEl(0)).toBe(flow.firstElementChild);
  const failure = new Error("observer unavailable");
  const spy = vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(() => { throw failure; });
  try {
    flow.prepend(document.createElement("h1"));
    expect(() => pager.blockEl(0)).toThrow(failure);
    expect(() => pager.blockEl(0)).toThrow(failure);
  } finally { spy.mockRestore(); }
  flow.prepend(document.createElement("h3"));
  expect(pager.blockEl(0)).toBe(flow.firstElementChild);
  pager.dispose();
});

it("uses the first visible fragment in document order through reflow, ties and empty tails", () => {
  const { pager, flow } = readingFixture(4);
  pager.scrollMode = true;
  flow.getBoundingClientRect = () => new DOMRect(0, -40, 400, 600);
  const fragments = (i: number, ...boxes: DOMRect[]) => {
    const block = flow.children[i];
    block.getClientRects = () => boxes as unknown as DOMRectList;
    block.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  };
  // The first fragment ends exactly at the tolerance. A thin one beyond it is ignored.
  fragments(0, new DOMRect(0, -40, 400, 40.5), new DOMRect(0, 10, 0.5, 200));
  fragments(1, new DOMRect(0, -30, 400, 10), new DOMRect(0, -20, 400, 22));
  fragments(2, new DOMRect(0, -30, 400, 32));
  fragments(3);
  pager.clip!.scrollTop = 40;
  expect(pager.currentBlockIndex()).toBe(1);
  fragments(0, new DOMRect(0, 610, 400, 20));
  expect(pager.currentBlockIndex()).toBe(0);
  expect(pager.currentBlockIndex([flow.children[3], flow.children[2], flow.children[0]])).toBe(1);
  pager.clip!.scrollTop = 800;
  expect(pager.currentBlockIndex()).toBe(2);
  fragments(0); fragments(1); fragments(2);
  expect(pager.currentBlockIndex()).toBe(0);
  pager.dispose();
});
