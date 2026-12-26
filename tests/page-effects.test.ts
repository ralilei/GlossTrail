import { afterEach, describe, expect, it, vi } from "vitest";
import { pageBlockInset, ReadingPulse } from "../src/reader-layout/page-effects";

const interval = { left: 300, width: 500, height: 1000 };
const token = "obe-resume-flash";

describe("page insets", () => {
  it.each([
    [340, 330, 660], [680, 160, 320], [719, 141, 281], [720, 0, 0], [721, 0, 0],
    [901, 0, 0], [1300, 0, 0], [0, 0, 0], [-34, 0, 0],
  ])("fits content ending at %i", (bottom, center, end) => {
    const items = [{ x: 298, bottom }];
    expect(pageBlockInset(interval, items, "center")).toBe(center);
    expect(pageBlockInset(interval, items, "bottom")).toBe(end);
  });

  it("uses both columns, tolerance at both edges and the furthest positive bottom", () => {
    const items = [{ x: 297.99, bottom: 901 }, { x: 298, bottom: 340 }, { x: 797.99, bottom: 675.5 },
      { x: 798, bottom: 1000 }, { x: 410, bottom: Infinity }, { x: 305, bottom: 612 }];
    expect(pageBlockInset(interval, items, "center")).toBe(162);
    expect(pageBlockInset(interval, items, "bottom")).toBe(325);
    expect(pageBlockInset({ ...interval, width: 250 }, items, "bottom")).toBe(388);
    expect(pageBlockInset({ ...interval, left: 800 }, items, "bottom")).toBe(0);
  });

  it("handles empty and invalid measurements without stale offsets", () => {
    for (const value of [0, -1, Infinity, NaN]) {
      for (const dim of ["width", "height"]) {
        expect(pageBlockInset({ ...interval, [dim]: value }, [{ x: 301, bottom: 314 }], "bottom")).toBe(0);
      }
    }
    expect(pageBlockInset(interval, [], "center")).toBe(0);
    expect(pageBlockInset(interval, [{ x: NaN, bottom: 114 }, { x: 301, bottom: NaN }], "bottom")).toBe(0);
  });
});

describe("resume markers", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("ignores expired callbacks after switching, restarting or clearing a marker", () => {
    const pending: Array<() => void> = [];
    const host = document.createElement("iframe");
    document.body.appendChild(host);
    const view = host.contentWindow!;
    const a = view.document.createElement("p");
    const b = view.document.createElement("p");
    vi.spyOn(view, "setTimeout").mockImplementation((fn, ms) => {
      expect(ms).toBe(2400);
      pending.push(fn as () => void);
      return pending.length;
    });
    const cancel = vi.spyOn(view, "clearTimeout");
    const pulse = new ReadingPulse();
    pulse.show(a);
    pulse.show(b);
    expect(a.classList.contains(token)).toBe(false);
    pending[0]();
    pulse.show(b);
    pending[1]();
    expect(b.classList.contains(token)).toBe(true);
    pending[2]();
    expect(b.classList.contains(token)).toBe(false);
    pulse.show(a);
    pulse.show(null);
    pulse.clear();
    pending[3]();
    expect(a.classList.contains(token)).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(4);
    host.remove();
  });

  it("expires a restarted marker in a document without a window after the full interval", () => {
    vi.useFakeTimers();
    const pulse = new ReadingPulse();
    const p = document.implementation.createHTMLDocument().createElement("p");
    pulse.show(undefined);
    pulse.show(p);
    vi.advanceTimersByTime(2000);
    pulse.show(p);
    vi.advanceTimersByTime(2399);
    expect(p.classList.contains(token)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(p.classList.contains(token)).toBe(false);
  });
});
