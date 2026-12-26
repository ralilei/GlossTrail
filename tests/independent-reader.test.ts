import { describe, expect, it, vi } from "vitest";
import { folderIndexGap, sameMarkerBytes, sameStagingEntries } from "../src/data/workspace-index-comparison";
import { mountFootnoteReturn } from "../src/reader-actions/footnote-control";
import { mobileSelectionCurrent, reflowDestination, committedHighlightStatus } from "../src/reader-continuation";
import { resolveReaderTheme } from "../src/reader-layout/preferences";
import { closeReaderPanel, toggleReaderPanel } from "../src/reader-host/panel-controller";

describe("Reader session boundaries", () => {
  it("requires a live More snapshot to retain a pending highlight after a collapse", () => {
    const args = {
      busy: false, target: { pending: {}, moreSelection: {} }, selection: null,
      validateMore: () => true, inspect: () => ({ ok: true }), matches: () => true,
    };
    expect(mobileSelectionCurrent(args)).toBe(true);
    expect(mobileSelectionCurrent({ ...args, validateMore: () => false })).toBe(false);
    expect(mobileSelectionCurrent({ ...args, target: { pending: {} } })).toBe(false);
    const selection = { rangeCount: 1, isCollapsed: false, getRangeAt() { throw Error("detached"); } } as unknown as Selection;
    expect(mobileSelectionCurrent({ ...args, selection })).toBe(false);
    expect(mobileSelectionCurrent({ ...args, selection, target: { editId: 1 } })).toBe(true);
  });

  it("rejects navigation from a different session, intent or layout generation", () => {
    const current = { hostToken: {}, session: {}, generation: 1, intentToken: 5, kind: "locator" };
    const start = { ...current, navigation: current };
    expect(reflowDestination(start, current, 5)).toBe("anchor");
    expect(reflowDestination(start, current, 6)).toBe("skip");
    expect(reflowDestination(start, { ...current }, 5)).toBe("locator");
    expect(reflowDestination(start, { ...current, kind: "runtime-target" }, 5)).toBe("runtime-target");
    for (const change of [{ hostToken: {} }, { session: {} }, { generation: 2 }, { intentToken: 6 }, { kind: "old" }]) {
      expect(reflowDestination(start, { ...current, ...change }, 5)).toBe("skip");
    }
  });

  it("only repaints the confirmed note at the committed selector", () => {
    const entry = { state: "consistent", entryHash: "record", locator: { line: 1 } };
    const note = { expectedEntryHash: "record", selectorKey: '{"line":1}' };
    expect(committedHighlightStatus(entry, true, note)).toBe("ready");
    expect(committedHighlightStatus(entry, false, note)).toBe("incomplete");
    expect(committedHighlightStatus({ ...entry, entryHash: "other" }, true, note)).toBe("changed");
    expect(committedHighlightStatus({ ...entry, locator: {} }, true, note)).toBe("changed");
  });

  it("ignores detached and repeated footnote returns", () => {
    const area = document.createElement("div");
    const activate = vi.fn();
    const old = mountFootnoteReturn(area, "Return", vi.fn(), activate);
    old.remove();
    const current = mountFootnoteReturn(area, "Return", vi.fn(), activate);
    old.click();
    current.click();
    current.click();
    expect(activate.mock.calls).toEqual([[current]]);
  });

  it("clears all panels and retires pending work before releasing the host", () => {
    const host = { panelOpen: null, tocPan: document.createElement("div"), findPan: document.createElement("div"),
      overlayEl: document.createElement("div") };
    const actions = { delegate: () => false, close: vi.fn(), permit: () => true, begin: vi.fn(),
      buildHighlights: vi.fn(), drawToc: vi.fn(), drawFind: vi.fn(), sync: vi.fn() };
    toggleReaderPanel(host, "toc", actions);
    toggleReaderPanel(host, "find", actions);
    expect(host.tocPan.classList.contains("obe-panel-open")).toBe(false);
    expect(host.findPan.classList.contains("obe-panel-open")).toBe(true);
    const states: (string | null)[] = [];
    const observe = () => { states.push(host.panelOpen); };
    closeReaderPanel(host, { retire: observe, release: observe });
    expect(states).toEqual(["find", null]);
    expect(host.overlayEl.classList.contains("obe-overlay-on")).toBe(false);
  });
});

it("checks indexed object identity, kind, marker bytes and duplicate counts", () => {
  const f = { path: "a", kind: "file" } as const;
  const d = { path: "b", kind: "folder" } as const;
  expect(folderIndexGap([f], [f], () => f, node => node.kind)).toBeNull();
  expect(folderIndexGap([f], [f], () => ({ ...f }), node => node.kind)).toBe("entry");
  expect(folderIndexGap([f], [f], () => f, () => "folder")).toBe("entry");
  expect(folderIndexGap([f, d], [f, f], () => f, () => "file")).toBe("missing");
  expect(sameStagingEntries([f, d, d], [d, f, d])).toBe(true);
  expect(sameStagingEntries([f, d, d], [d, f, f])).toBe(false);
  expect(sameMarkerBytes(Uint8Array.of(0, 1), Uint8Array.of(0, 2))).toBe(false);
});

it.each(["light", "dark", "sepia", "eink"] as const)("keeps %s text legible on paper and control backgrounds", theme => {
  const palette = resolveReaderTheme({ theme });
  function luminance(hex: string) {
    const [r, g, b] = [1, 3, 5].map(start => {
      const n = parseInt(hex.slice(start, start + 2), 16) / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  for (const fg of [palette.text, palette.muted, palette.accent]) {
    for (const surface of [palette.bg, palette.ui]) {
      const a = luminance(fg), b = luminance(surface);
      expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
});
