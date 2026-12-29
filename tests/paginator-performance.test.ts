import { describe, expect, it, vi } from "vitest";
import { Paginator } from "../src/reader-layout/paginator";
import { captureV3Selection } from "../src/data/g2-content-renderer";
import { ShortPageCache } from "../src/reader-layout/geometry";
import { pageBlockInset } from "../src/reader-layout/page-effects";

describe("first EPUB layout", () => {
  it("publishes the validated sections once in the owner's flow and keeps one trailing marker", async () => {
    const pager = new Paginator(), frame = document.createElement("iframe");
    document.body.append(frame);
    const doc = frame.contentDocument!, host = doc.createElement("div");
    doc.body.append(host);
    const createFragment = vi.fn(() => doc.createDocumentFragment());
    Object.defineProperty(doc.defaultView!, "createFragment", { value: createFragment, configurable: true });
    const sections = ["one", "two"].map(text => ({ sourceHref: text + ".xhtml", text, nodes: [{ kind: "text" as const, text }] }));
    try {
      await pager.build(host, sections, { readMode: "pages" }, 0);
      const flow = pager.flow!;
      expect(flow.ownerDocument).toBe(doc);
      expect(Array.from(flow.children, node => node.className)).toEqual(["obe-section", "obe-section", "obe-end"]);
      expect(flow.textContent).toBe("onetwo");
      await pager.build(host, sections, { readMode: "scroll" }, 0);
      expect(pager.flow).toBe(flow);
      expect(flow.querySelectorAll(".obe-end")).toHaveLength(1);
      expect(createFragment).toHaveBeenCalledOnce();
    } finally {
      pager.dispose();
      frame.remove();
    }
  });

  it("drops the chapter index when a retired flow remains reachable", async () => {
    const pager = new Paginator(), host = document.createElement("div");
    const sections = [{ sourceHref: "a.xhtml", text: "Sample", nodes: [{ kind: "text", text: "Sample" }] }] as const;
    document.body.append(host);
    const observed = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnected = vi.spyOn(MutationObserver.prototype, "disconnect");
    try {
      await pager.build(host, sections, { readMode: "pages" }, 0);
      const retired = pager.flow!;
      const range = document.createRange();
      range.selectNodeContents(retired.querySelector("section")!.firstChild!);
      expect(captureV3Selection(retired, sections, range, { sourceId: "book-A", generation: 1, purpose: "highlight" })).toBeTruthy();
      const registration = observed.mock.calls.findIndex(([target, flags]) => target === retired && flags?.characterData);
      expect(registration).toBeGreaterThanOrEqual(0);
      pager.releaseChapter();
      expect(retired.isConnected).toBe(false);
      expect(disconnected.mock.contexts).toContain(observed.mock.contexts[registration]);
    } finally {
      observed.mockRestore();
      disconnected.mockRestore();
      pager.dispose();
      host.remove();
    }
  });

  it("measures the mobile strip with the book presentation in place before fixing its width", async () => {
    const pager = new Paginator(), host = document.createElement("div");
    host.className = "obe-v3-reader-modal";
    const sections = [{ sourceHref: "a.xhtml", text: "Sample", nodes: [{ kind: "text", text: "Sample" }] }] as const;
    document.body.append(host);
    const readings: boolean[] = [];
    Object.defineProperties(host, {
      clientWidth: { get() {
        const styled = !!host.querySelector(".obe-flow.obe-epub-presentation");
        readings.push(styled);
        return styled ? 390 : 420;
      } },
      clientHeight: { get: () => 720 },
    });
    try {
      await pager.build(host, sections, { readMode: "pages", columns: "2" }, 0);
      expect(readings[0]).toBe(true);
      expect([pager.builtWidth, pager.builtHeight, pager.cols]).toEqual([390, 720, 1]);
      expect(pager.flow?.textContent).toBe("Sample");
    } finally {
      pager.dispose();
      host.remove();
    }
  });

  it.each([false, true])("sizes desktop pages before forcing layout and verifies any late viewport changes (%s)", async changes => {
    const pager = new Paginator(), host = document.createElement("div");
    const readings: string[] = [];
    const sections = [{ sourceHref: "a.xhtml", text: "Sample", nodes: [{ kind: "text", text: "Sample" }] }] as const;
    document.body.append(host);
    Object.defineProperties(host, {
      clientWidth: { get() {
        const flow = host.querySelector<HTMLElement>(".obe-flow");
        readings.push(!flow ? "shell" : flow.style.columnWidth ? "styled" : "unstyled");
        return changes && flow ? 600 : 960;
      } },
      clientHeight: { get() { return changes && host.querySelector(".obe-flow") ? 480 : 680; } },
    });
    try {
      await pager.build(host, sections, { readMode: "pages", columns: "2" }, 0);
      expect(readings[0]).toBe("shell");
      expect(readings).not.toContain("unstyled");
      expect(readings).toContain("styled");
      expect([pager.builtWidth, pager.builtHeight, pager.cols]).toEqual(changes ? [600,480,1] : [960,680,2]);
      const flow = pager.flow;
      expect(flow?.textContent).toBe("Sample");
      expect(host.querySelectorAll(".obe-flow")).toHaveLength(1);
      await pager.build(host, sections, { readMode: "scroll" }, 0);
      expect(pager.flow).toBe(flow);
      expect(pager.flow?.style.height).toBe("auto");
      expect(pager.clip?.classList.contains("obe-clip-scroll")).toBe(true);
    } finally {
      pager.dispose();
      host.remove();
    }
  });
});

it("clears scroll debounce in the scheduling window after a reader moves windows", async () => {
  const pager = new Paginator(), popup = document.createElement("iframe");
  document.body.append(popup);
  const popupDocument = popup.contentDocument!;
  const popupWindow = popupDocument.defaultView!;
  const host = popupDocument.createElement("div");
  popupDocument.body.append(host);
  try {
    await pager.build(host, "<p>A page of text.</p>", { readMode: "scroll" }, 0);
    const schedule = vi.spyOn(popupWindow, "setTimeout").mockReturnValue(42);
    const cancel = vi.spyOn(popupWindow, "clearTimeout").mockImplementation(() => {});
    const clip = pager.clip!;
    clip.dispatchEvent(new popupWindow.Event("scroll"));
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 140);
    expect(pager.hasPendingScroll).toBe(true);
    document.body.append(document.adoptNode(host));
    pager.releaseChapter();
    expect(cancel).toHaveBeenCalledWith(42);
    expect(pager.hasPendingScroll).toBe(false);
  } finally {
    pager.dispose();
    host.remove();
    popup.remove();
  }
});

describe("vertical page alignment", () => {
  it("matches the full scan for fractional edges and reordered blocks with one geometry visit", () => {
    const cache = new ShortPageCache();
    const surface = document.createElement("div");
    const width = 391.2, height = 640, origin = new DOMRect(38.5, 14.25, width, height);
    const coords = [
      {x:3*width+20,bottom:50}, {x:width-2,bottom:110}, {x:0,bottom:40},
      {x:4*width-2.00001,bottom:70}, {x:width-2.00001,bottom:30},
      {x:2*width-1.99999,bottom:511}, {x:-2,bottom:90}, {x:6*width,bottom:-20},
      {x:6*width+2,bottom:100}, {x:Number.NaN,bottom:750}, {x:4*width+4,bottom:Number.NaN},
    ];
    vi.spyOn(surface, "clientHeight", "get").mockReturnValue(height);
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(origin);
    const blocks = coords.map(({x,bottom}) => {
      const node = document.createElement("p");
      node.getBoundingClientRect = vi.fn(() => new DOMRect(origin.x+x,origin.y+bottom-1,40,1));
      return node;
    });
    const read = vi.fn(() => blocks);
    function expected(page: number, align: "center"|"bottom", widthForLayout: number) {
      // Compare exactly the coordinates represented by DOMRect, including
      // roundoff between non-integral origins and the fractional spread pitch.
      return pageBlockInset({ left:page*widthForLayout, width:widthForLayout, height },
        coords.map(({x,bottom}) => ({x:(origin.x+x)-origin.x,bottom:(origin.y+bottom-1)+1-origin.y})), align);
    }
    for (const page of [3,0,1,6,5,2,4,88,1]) {
      expect(cache.readSpread(page,surface,read,width,"center")).toBe(expected(page,"center",width));
    }
    expect(cache.readSpread(0, surface, read, width, "bottom")).toBe(expected(0, "bottom", width));
    expect(read).toHaveBeenCalledOnce();
    for (const node of blocks) expect(node.getBoundingClientRect).toHaveBeenCalledOnce();
    cache.clear();
    const resized = width*2;
    for (const page of [0,1,3,99]) {
      expect(cache.readSpread(page,surface,read,resized,"bottom")).toBe(expected(page,"bottom",resized));
    }
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("leaves a failed geometry build recoverable on the next spread", () => {
    const cache = new ShortPageCache(), surface = document.createElement("div"), block = document.createElement("p");
    vi.spyOn(surface, "clientHeight", "get").mockReturnValue(600);
    block.getBoundingClientRect = () => new DOMRect(402, 0, 80, 100);
    const read = vi.fn(() => [block]).mockImplementationOnce(() => { throw Error("geometry unavailable"); });
    expect(cache.readSpread(0,surface,read,400,"bottom")).toBe(0);
    expect(cache.readSpread(1,surface,read,400,"bottom")).toBe(500);
    expect(read).toHaveBeenCalledTimes(2);
  });
});


it("falls back to current bounding boxes when client fragment measurement is unavailable", () => {
  const pager = new Paginator();
  const clip = document.createElement("div"), flow = document.createElement("div");
  clip.append(flow);
  document.body.append(clip);
  Object.assign(pager, { clip, flow, total: 20, spread: 2, sw: 400 });
  flow.getBoundingClientRect = () => new DOMRect(-800, 0, 400, 600);
  const left: number[] = Array.from({ length: 70 }, (_, index) => index < 20 ? 0 : 1200);
  left[3] = 830;
  left[11] = 810;
  for (const [index] of left.entries()) {
    const block = document.createElement("p");
    block.getBoundingClientRect = () => new DOMRect(left[index] - 800, 0, 80, 16);
    Object.defineProperty(block, "getClientRects", { value: undefined });
    flow.append(block);
  }
  try {
    expect(pager.currentBlockIndex()).toBe(3);
    left[3] = 0;
    expect(pager.currentBlockIndex()).toBe(11);
  } finally {
    pager.dispose();
    clip.remove();
  }
});

it("releases a queued EPUB build when its popout closes during a chapter yield", async () => {
  const pager = new Paginator(), popup = document.createElement("iframe");
  document.body.append(popup);
  const owner = popup.contentDocument!;
  const host = owner.createElement("div");
  owner.body.append(host);
  const section = { sourceHref: "a.xhtml", text: "Body", nodes: [{ kind: "text", text: "Body" }] } as const;
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(25);
  try {
    const pending = pager.build(host, [section, { ...section, sourceHref: "b.xhtml" }], {}, 0, () => popup.isConnected);
    expect(clock.mock.calls.length).toBeGreaterThanOrEqual(2);
    popup.remove();
    await expect(pending).resolves.toBeNull();
    expect(host.childElementCount).toBe(0);
  } finally {
    clock.mockRestore();
    pager.dispose();
    popup.remove();
  }
});
