import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { measureEpubTargetSpreads } from "../src/reader-viewport";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = ["v3HostIsCurrent", "v3ChapterTargetLookup", "rebuildV3ChapterProgress", "v3ChapterPagesRemaining"];
const functions = names.map((name) => {
  const statement = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!statement) throw new Error(`missing ${name}`);
  return statement.getText(file);
}).join("\n");
const { rebuildV3ChapterProgress, v3ChapterPagesRemaining } = Function("measureEpubTargetSpreads", `${functions};
  return { rebuildV3ChapterProgress, v3ChapterPagesRemaining };`)(measureEpubTargetSpreads);

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

function fixture(boundaries: readonly (number | null)[], columns = 1) {
  const flow = document.createElement("div"); document.body.append(flow);
  const section = document.createElement("section"); section.dataset.sectionIndex = "0"; flow.append(section);
  const session = { currentGeneration: 2, currentBookId: "book", isCurrent(generation: number) { return generation === this.currentGeneration; } };
  const reader: any = { _v3Token: "host", _v3Session: session, _v3BookId: "book", _v3ReturnLayoutVersion: 3,
    _v3Sections: [{}, {}], pager: { flow, sw: 900, cols: columns, total: 10, spread: 0, scrollMode: false,
      currentBlockIndex: vi.fn(() => { throw new Error("A long paragraph is not a chapter boundary"); }) } };
  reader._v3NavigationEntries = boundaries.map((spread, index) => {
    if (spread === null) return { label: "Missing", kind: "toc", availability: "missing", level: 1 };
    const target = document.createElement(index % 2 ? "img" : "h2");
    target.dataset.obeId = `target-${index}`; target.dataset.testColumn = String(spread * columns);
    section.append(target);
    return { label: `Chapter ${index}`, kind: "toc", availability: "available", targetToken: target.dataset.obeId, sectionIndex: 0, level: index % 2 };
  });
  const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const left = -reader.pager.spread * 900 + Number(this.dataset.testColumn || 0) * 900 / columns;
    return { left, right: left + 100, x: left, y: 0, top: 0, bottom: 100, width: 100, height: 100, toJSON() {} };
  });
  return { reader, flow, section, session, measure,
    remaining: (spread: number) => { reader.pager.spread = spread; return v3ChapterPagesRemaining(reader); } };
}

describe("G4 chapter progress", () => {
  it("measures scroll targets from the clip origin, not from the currently displayed screen", () => {
    const clip = document.createElement("div"), flow = document.createElement("div"), target = document.createElement("span");
    clip.append(flow); flow.append(target); Object.defineProperty(clip, "clientHeight", {value:400});
    clip.getBoundingClientRect = () => new DOMRect(0, 60, 320, 400);
    // An empty inline destination may still have a real line box.
    target.getClientRects = () => [new DOMRect(25, 60+3*400+200-clip.scrollTop, 0, 18)] as any;
    const pager = {clip,flow,scrollMode:true,sw:400,total:10};
    for (const top of [0, 1300, 2800]) { clip.scrollTop = top; expect(measureEpubTargetSpreads(pager)(target)).toBe(3); }
    target.hidden = true; expect(measureEpubTargetSpreads(pager)(target)).toBeNull();
    target.hidden = false; target.getClientRects = () => [new DOMRect(0,0,0,0), new DOMRect(30,1200,0,0)] as any;
    expect(measureEpubTargetSpreads(pager)(target)).toBeNull();
    flow.replaceChildren(); expect(measureEpubTargetSpreads(pager)(target)).toBeNull();
  });
  it("uses navigation targets within one spine rather than paragraph positions", () => {
    const f = fixture([0, 4, 7]); rebuildV3ChapterProgress(f.reader);
    expect([0, 1, 3, 4, 6, 7, 9].map(f.remaining)).toEqual([3, 2, 0, 2, 0, 2, 0]);
    expect(f.reader.pager.currentBlockIndex).not.toHaveBeenCalled();
  });

  it("resolves a fragment within its own chapter and refreshes it after remount", () => {
    const f = fixture([0, 4]);
    const other = document.createElement("section"); other.dataset.sectionIndex = "1";
    const target = document.createElement("h2"); target.dataset.obeId = "target-1"; target.dataset.testColumn = "6";
    other.append(target); f.flow.append(other); f.reader._v3NavigationEntries[1].sectionIndex = 1;
    rebuildV3ChapterProgress(f.reader); expect(f.remaining(0)).toBe(5);
    const moved = target.cloneNode() as HTMLElement; moved.dataset.testColumn = "8";
    other.replaceChildren(moved); rebuildV3ChapterProgress(f.reader); expect(f.remaining(0)).toBe(7);
  });
  it("ignores printed page-list entries as chapter boundaries", () => {
    const f = fixture([0, 2, 4]);
    f.reader._v3NavigationEntries[1].kind = "page-list";
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(1)).toBe(2); expect(f.remaining(2)).toBe(1);
  });

  it("does not count a generated spine fallback as a chapter", () => {
    const f = fixture([0, 4]);
    f.reader._v3NavigationEntries.forEach((entry: any) => entry.isSectionFallback = true);
    rebuildV3ChapterProgress(f.reader);
    expect(f.reader._v3ChapterProgress).toBeNull(); expect(f.remaining(0)).toBeNull();
  });

  it("does not infer chapters from a page-list-only publication", () => {
    const f = fixture([0, 4]);
    f.reader._v3NavigationEntries.forEach((entry: any) => entry.kind = "page-list");
    rebuildV3ChapterProgress(f.reader);
    expect(f.reader._v3ChapterProgress).toBeNull();
  });

  it("keeps a chapter spanning several spine sections until the next real target", () => {
    const f = fixture([0]);
    const continuation = document.createElement("section"); continuation.dataset.sectionIndex = "1"; f.flow.append(continuation);
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(6)).toBe(3);
  });

  it("uses the latest same-spread entry and the next distinct boundary", () => {
    const f = fixture([0, 0, 4, 4, 7]); rebuildV3ChapterProgress(f.reader);
    expect(f.reader._v3ChapterProgress.groups).toEqual([{ start: 0, end: 4 }, { start: 4, end: 7 }, { start: 7, end: 10 }]);
    expect(f.remaining(4)).toBe(2);
  });

  it("includes nested navigation targets without treating level zero as a chapter rule", () => {
    const f = fixture([0, 2, 5]);
    f.reader._v3NavigationEntries.forEach((entry: any, index: number) => entry.level = index);
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(2)).toBe(2);
  });

  it("does not report a chapter before the first known target", () => {
    const f = fixture([2, 5]); rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(0)).toBeNull(); expect(f.remaining(2)).toBe(2);
  });

  it("does not merge a missing chapter into its predecessor", () => {
    const f = fixture([0, null, 5]); rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(1)).toBeNull(); expect(f.remaining(5)).toBe(4);
  });

  it("does not invent the end of a chapter before a missing final target", () => {
    const f = fixture([0, 4, null]); rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(0)).toBe(3); expect(f.remaining(4)).toBeNull();
  });

  it("rejects out-of-order targets instead of sorting them into a fabricated TOC", () => {
    const f = fixture([0, 5, 3]); rebuildV3ChapterProgress(f.reader);
    expect(f.reader._v3ChapterProgress).toBeNull(); expect(f.remaining(0)).toBeNull();
  });

  it("resolves image targets with no p or heading block", () => {
    const f = fixture([0, 4]); rebuildV3ChapterProgress(f.reader);
    expect(f.section.querySelector("img")).not.toBeNull(); expect(f.remaining(4)).toBe(5);
  });

  it("uses spread units even when the next target starts in the second column", () => {
    const f = fixture([0, 4], 2);
    f.section.querySelector<HTMLElement>("img")!.dataset.testColumn = "9";
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(3)).toBe(0); expect(f.remaining(4)).toBe(5);
  });

  it("does not round an inline target late in a line into the next page", () => {
    const f = fixture([0, 4]);
    f.section.querySelector<HTMLElement>("h2")!.dataset.testColumn = "0.8";
    f.section.querySelector<HTMLElement>("img")!.dataset.testColumn = "4.8";
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(0)).toBe(3); expect(f.remaining(4)).toBe(5);
  });

  it.each(["target", "section", "zero-size"])("treats an unresolved %s boundary as unknown", (failure) => {
    const f = fixture([0, 4, 7]);
    const target = f.section.querySelector<HTMLElement>("img")!;
    if (failure === "target") target.remove();
    else if (failure === "section") f.reader._v3NavigationEntries[1].sectionIndex = 1;
    else Object.defineProperty(target, "getBoundingClientRect", { configurable: true,
      value: () => ({ left: 3600, width: 0, height: 0 }) });
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(1)).toBeNull(); expect(f.remaining(7)).toBe(2);
  });

  it("does not remeasure DOM on ordinary page turns or repeated feedback refresh", () => {
    const f = fixture([0, 4, 7]); rebuildV3ChapterProgress(f.reader);
    const measured = f.measure.mock.calls.length;
    for (let index = 0; index < 100; index++) expect(f.remaining(index % 10)).not.toBeNull();
    expect(f.measure).toHaveBeenCalledTimes(measured);
  });

  it.each(["host", "session", "generation", "book", "flow", "version", "total", "closing", "building", "scroll", "negative", "past-end"])("rejects a stale or unavailable %s owner", (kind) => {
    const f = fixture([0, 4]); rebuildV3ChapterProgress(f.reader);
    if (kind === "host") f.reader._v3Token = "other";
    if (kind === "session") f.reader._v3Session = { ...f.session };
    if (kind === "generation") f.session.currentGeneration++;
    if (kind === "book") f.reader._v3BookId = "other";
    if (kind === "flow") f.reader.pager.flow = document.createElement("div");
    if (kind === "version") f.reader._v3ReturnLayoutVersion++;
    if (kind === "total") f.reader.pager.total++;
    if (kind === "closing") f.reader._v3Closing = true;
    if (kind === "building") f.reader._v3LayoutInProgress = true;
    if (kind === "scroll") f.reader.pager.scrollMode = true;
    if (kind === "negative") f.reader.pager.spread = -1;
    if (kind === "past-end") f.reader.pager.spread = 10;
    expect(v3ChapterPagesRemaining(f.reader)).toBeNull();
  });

  it("rebuilds from the new flow geometry, never old tocItems", () => {
    const f = fixture([0, 4]); rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(2)).toBe(1);
    f.reader.tocItems = [{ block: 0, spread: 4 }];
    f.reader._v3ReturnLayoutVersion++;
    f.section.querySelector<HTMLElement>("img")!.dataset.testColumn = "6";
    rebuildV3ChapterProgress(f.reader);
    expect(f.remaining(2)).toBe(3);
  });

  it.each(["scroll", "no-targets", "no-pages", "no-width"])("does not fabricate progress for %s", (kind) => {
    const f = fixture([0, 4]); rebuildV3ChapterProgress(f.reader);
    if (kind === "scroll") f.reader.pager.scrollMode = true;
    if (kind === "no-targets") f.reader._v3NavigationEntries = [];
    if (kind === "no-pages") f.reader.pager.total = 0;
    if (kind === "no-width") f.reader.pager.sw = 0;
    rebuildV3ChapterProgress(f.reader);
    expect(f.reader._v3ChapterProgress).toBeNull();
  });
});
