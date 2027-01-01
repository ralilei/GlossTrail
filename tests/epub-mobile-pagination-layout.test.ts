import { expect, test, vi } from "vitest";
import { Paginator } from "../src/reader-layout/paginator";

vi.mock("obsidian", () => ({
  Platform: { isMobile: false, isPhone: false, isTablet: false },
  setIcon: () => undefined,
}));

test.each([false, true])("a narrow EPUB leaf keeps its pitch and the host's paint boundary (mobile=%s)", async mobile => {
  const host = document.createElement("main");
  host.className = mobile ? "obe-reader-v2 obe-v3-reader-modal" : "obe-reader-v2";
  const width = 390;
  // Prove that the mobile strip also grows beyond its initial measuring width.
  const total = mobile ? 4301 : 2847;
  const measuredInFrames: number[] = [];
  let frame = 0;
  const translation = (x: number) => mobile ? `translate3d(${x}px, 0, 0)` : `translateX(${x}px)`;
  const makeRect = (x: number, w: number) => new DOMRect(x, 0, w, 20);
  document.body.append(host);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(640);
  const flowReads: [string, boolean][] = [];
  const queries = vi.spyOn(HTMLElement.prototype, "querySelectorAll");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this.matches(".obe-flow")) flowReads.push([this.style.transform, this.classList.contains("obe-flow-anim")]);
    // Coordinates are relative to the flow. Only the quote's content box is
    // indented; the final marker has a separate 2px measurement discrepancy.
    if (this.matches("blockquote p")) return makeRect(2 * width + 40, 300);
    if (this.matches(".obe-end")) {
      const strip = this.parentElement!;
      measuredInFrames.push(frame);
      // The fitted strip reveals one more column than the provisional layout.
      const provisional = mobile && strip.style.width === `${4000 * width - 52}px`;
      if (provisional) strip.scrollLeft = width;
      const pages = provisional ? total - 1 : total;
      return makeRect((pages - 1) * width + 2 - strip.scrollLeft, mobile ? 338 : width);
    }
    return makeRect(0, width);
  });
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(fn => { queueMicrotask(() => fn(++frame)); return 1; });
  const sections = [{ sourceHref: "sample.xhtml", text: "", nodes: [
    { kind: "element", tag: "div", children: [{ kind: "text", text: "Title" }] },
    { kind: "element", tag: "blockquote", children: [{ kind: "element", tag: "p", children: [{ kind: "text", text: "Quote" }] }] },
  ] }];
  try {
    const pager: any = new Paginator();
    const settings: any = { fontFamily: "serif", fontSize: 18, lineHeight: 1.6, columns: "1", readMode: "pages" };
    await pager.build(host, sections, settings, 0);
    expect({ reads: flowReads.length, pdfScans: queries.mock.calls.filter(([selector]) => selector === "img.obe-pdf-lazy").length })
      // One extent read before strip sizing and one verification after it fits.
      .toEqual({ reads: mobile ? 2 : 1, pdfScans: 0 });
    if (mobile) {
      expect(measuredInFrames).toEqual([frame, frame]);
      expect(pager.total).toBe(total);
      expect(pager.flow.style.width).toBe(`${total * width - 52}px`);
    }
    expect(pager.flow.style.overflow).toBe(mobile ? "clip" : "visible");
    expect(mobile ? pager.flow.style.columnWidth : pager.flow.style.columnCount).toBe(mobile ? "338px" : "1");
    const clip = pager.clip;
    if (mobile) { pager.flow.scrollLeft = 15; pager.flow.scrollTop = 5; }
    Object.defineProperty(clip, "scrollLeft", { value: 11, writable: true });
    Object.defineProperty(clip, "scrollTop", { value: 12, writable: true });
    flowReads.length = 0;
    pager.jumpTo(2);
    expect([clip.scrollLeft, clip.scrollTop]).toEqual([0, 0]);
    expect(pager.flow.classList.contains("obe-flow-anim")).toBe(true);
    expect(pager.sw).toBe(width);
    expect(flowReads).toEqual([[translation(-780), false]]);
    expect([pager.flow.scrollLeft, pager.flow.scrollTop]).toEqual([0, 0]);
    flowReads.length = 0;
    pager.next();
    expect(flowReads).toEqual([]);
    expect(pager.flow.style.transform).toBe(translation(-1170));
    expect(pager.total).toBe(total);
    if (mobile) {
      // Old hidden-overflow engines can move the inner strip before a focused
      // target's column is read. Its native displacement is not another page.
      const blocks = Array.from({ length: 6 }, (_, i) => ({ getBoundingClientRect: () => makeRect(i * width - pager.flow.scrollLeft, width) }));
      pager.flow.scrollLeft = 3; expect(pager.currentBlockIndex(blocks)).toBe(3);
      pager.flow.scrollLeft = 205; expect(pager.spreadForBlock(3, blocks)).toBe(3);
    }
    pager.jumpTo(total - 1);
    expect(pager.flow.style.transform).toBe(translation(-((total - 1) * width)));
    expect(pager.flow.style.willChange).toBe(mobile ? "transform" : "auto");
    await pager.build(host, sections, { ...settings, pageTurnAnimation: false }, 0);
    flowReads.length = 0;
    pager.jumpTo(2);
    expect(flowReads).toEqual([]);
    expect(pager.flow.style.transform).toBe(translation(-780));
    expect(pager.flow.classList.contains("obe-flow-anim")).toBe(false);
    expect([pager.flow.style.width, pager.flow.style.columnGap, pager.flow.style.left])
      .toEqual(mobile ? [`${total * width - 52}px`, "52px", "26px"] : ["390px", "0px", "0px"]);
    expect(pager.flow.style.getPropertyValue("--obe-flow-section-pad")).toBe(mobile ? "0px" : "26px");
    expect(pager.flow.querySelector("blockquote p").textContent).toBe("Quote");
  } finally {
    host.remove();
    vi.restoreAllMocks();
  }
});

test("an empty structured publication keeps a usable first page and resets paging styles on reuse", async () => {
  const pager = new Paginator(), host = document.createElement("main"), sections: [] = [];
  document.body.append(host);
  const settings = { columns: "2", readMode: "pages" } as const;
  let width = 900;
  Object.defineProperties(host, {
    clientWidth: { get: () => width },
    clientHeight: { value: 640 },
  });
  try {
    expect(await pager.build(host, sections, settings, 4)).toEqual([0, 1]);
    const flow = pager.flow!, style = flow.style;
    expect(host.querySelectorAll(".obe-flow")).toHaveLength(1);
    expect(flow.querySelectorAll(".obe-end")).toHaveLength(1);
    expect(pager.currentBlockIndex()).toBe(0);
    expect(pager.blockEl(0)).toBeNull();
    expect(pager.next()).toEqual([0, 1]);
    expect(pager.prev()).toEqual([0, 1]);
    style.setProperty("outline", "1px solid red");
    expect([style.columnCount, style.left, style.willChange]).toEqual(["2", "0px", "auto"]);
    expect([style.columnGap, style.getPropertyValue("--obe-flow-section-pad")]).toEqual(["0px", "24px"]);
    host.classList.add("obe-v3-reader-modal");
    width = 390;
    expect(await pager.build(host, sections, settings, 1)).toEqual([0, 1]);
    expect(pager.flow).toBe(flow);
    expect(style.getPropertyValue("--obe-flow-section-pad")).toBe("0px");
    expect([style.columnCount, style.columnWidth, style.overflow]).toEqual(["auto", "338px", "clip"]);
    expect(await pager.build(host, sections, { ...settings, readMode: "scroll" }, 1)).toEqual([0, 1]);
    expect(pager.flow).toBe(flow);
    expect([style.columnCount, style.columnWidth, style.columnGap, style.columnFill])
      .toEqual(["auto", "auto", "normal", "balance"]);
    expect([style.width, style.height, style.minHeight, style.left, style.overflow, style.transform])
      .toEqual(["390px", "auto", "100%", "0px", "visible", "none"]);
    expect(style.getPropertyValue("outline")).toBe("1px solid red");
    expect([pager._epubPages, pager._mobileEpubStrip, pager.scrollMode]).toEqual([false, false, true]);
  } finally { pager.dispose(); host.remove(); }
});

test("measures mounted mobile prose with fewer line breaks and uses the rechecked viewport", async () => {
  const pager = new Paginator();
  const host = document.createElement("main");
  host.className = "obe-reader-v2 obe-v3-reader-modal";
  document.body.append(host);
  const widths: string[] = [];
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function(this: HTMLElement) {
    if (!this.classList.contains("obe-clip")) return 0;
    const flow = this.querySelector<HTMLElement>(".obe-flow");
    widths.push(flow?.style.width ?? "");
    // The host changes width once after attaching the fitted column styles.
    return widths.length === 1 ? 390 : 360;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(640);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(fn => { queueMicrotask(() => fn(0)); return 1; });
  const sections = [{ sourceHref: "sample.xhtml", text: "Sample paragraph", nodes: [
    { kind: "element", tag: "p", children: [{ kind: "text", text: "Sample paragraph" }] },
  ] }] as const;
  try {
    expect(await pager.build(host, sections, { readMode: "pages" }, 0)).toEqual([0, 1]);
    expect(widths[0]).toBe("calc(100% + 8192px)");
    expect(widths.slice(1).every(width => width !== widths[0])).toBe(true);
    expect([pager.sw, pager.builtWidth, pager.flow?.style.width, pager.flow?.style.columnWidth])
      .toEqual([360, 360, "308px", "308px"]);
    expect(pager.flow?.querySelector("p")?.textContent).toBe("Sample paragraph");
  } finally {
    pager.dispose();
    host.remove();
    vi.restoreAllMocks();
  }
});

test("a fitted page height only applies to its measured paged viewport", async () => {
  const pager = new Paginator(), host = document.createElement("main"), sections: [] = [];
  host.className = "obe-v3-reader-modal";
  document.body.append(host);
  let width = 360, height = 640;
  Object.defineProperties(host, {
    clientWidth: { get: () => width },
    clientHeight: { get: () => height },
  });
  const frame = { width, height, columnHeight: 568 };
  const settings = { readMode: "pages" } as const;
  try {
    for (const [w, h, expected] of [[640, 360, 360], [360, 640, 568], [360, 606, 606], [400, 640, 640]]) {
      width = w; height = h;
      await pager.build(host, sections, settings, 0, null, frame);
      expect(pager.builtHeight).toBe(expected);
      expect(pager.flow!.style.height).toBe(`${expected}px`);
    }
    width = 360;
    await pager.build(host, sections, { readMode: "scroll" }, 0, null, frame);
    expect(pager.builtHeight).toBe(640);
    expect(pager.flow!.style.height).toBe("auto");
    await pager.build(host, sections, settings, 0);
    expect(pager.builtHeight).toBe(640);
  } finally { pager.dispose(); host.remove(); }
});
