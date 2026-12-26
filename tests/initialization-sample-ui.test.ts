import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setUiLocale } from "../src/i18n";
import { appendSampleDescription, mountSampleUi, type SampleUiHost } from "../src/initialization-sample-ui";
import { okResult, type Result } from "../src/data/contracts";
import type { SampleAddition } from "../src/initialization-sample";
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function fixture(automatic = false) {
  const parent = document.createElement("div"); document.body.append(parent); let live = true, cancelled = () => {};
  const stop = vi.fn(), host: SampleUiHost = { isCurrent: () => live,
    add: vi.fn(async () => okResult("sample-ui", { kind: "ready" as const, bookId: "actual-import-result", existing: false })),
    chooseExisting: vi.fn(async bookId => okResult("sample-ui", { kind: "ready" as const, bookId, existing: true })),
    open: vi.fn(async () => true), enterLibrary: vi.fn(async () => undefined), refreshLibrary: vi.fn(async () => undefined), cancelOpening: vi.fn(), openBackup: vi.fn(),
    onNavigationCancelled: cancel => { cancelled = cancel; return stop; } };
  const mounted = mountSampleUi(parent, host, { automatic });
  const button = (label: string) => Array.from(parent.querySelectorAll("button")).find(node => node.textContent === label)!;
  return { parent, host, mounted, button, stop, retire: () => { live = false; }, cancel: () => cancelled() };
}
beforeEach(() => setUiLocale("zh-CN"));
afterEach(() => { setUiLocale("en"); document.body.replaceChildren(); });
describe("sample local progress and navigation intent", () => {
  it.each([
    ["en", "The cover, thumbnail, and illustration are drawn offline"],
    ["zh-CN", "封面、缩略图和示意图均使用几何图形离线绘制"],
    ["ru", "геометрических фигур"],
  ] as const)("identifies the new geometric art and original source in %s", (locale, description) => {
    setUiLocale(locale);
    const parent = document.createElement("div");
    appendSampleDescription(parent);
    expect(parent.textContent).toContain(description);
    expect(parent.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(parent.querySelector("details a")).toBeNull();
  });
  it("does nothing at mount and manual add never auto-opens a Reader", async () => {
    const f = fixture(); expect(f.host.add).not.toHaveBeenCalled(); expect(f.host.open).not.toHaveBeenCalled();
    f.button("添加样书").click(); await vi.waitFor(() => expect(f.button("打开样书")).toBeTruthy());
    expect(f.host.add).toHaveBeenCalledOnce(); expect(f.host.open).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.host.refreshLibrary).toHaveBeenCalledOnce());
    f.button("打开样书").click(); await vi.waitFor(() => expect(f.host.open).toHaveBeenCalledExactlyOnceWith("actual-import-result", false));
    expect(f.parent.querySelectorAll('[role="status"]')).toHaveLength(1);
  });
  it("uses the parent initialization reporter instead of a competing live region", async () => {
    const parent = document.createElement("div"); document.body.append(parent); const f = fixture(), report = vi.fn();
    const ui = mountSampleUi(parent, f.host, { report }); await ui.start();
    expect(parent.querySelector('[role="status"]')).toBeNull(); expect(report).toHaveBeenCalled(); ui.dispose();
  });
  it.each(["enter", "cancel", "dispose", "owner"] as const)("a late completed import never restores cancelled automatic navigation (%s)", async kind => {
    const f = fixture(true), gate = deferred<Result<SampleAddition>>(); f.host.add = vi.fn(() => gate.promise);
    const running = f.mounted.start(); expect(f.button("先进入书库").disabled).toBe(false);
    if (kind === "enter") f.button("先进入书库").click();
    if (kind === "cancel") f.cancel();
    if (kind === "dispose") f.mounted.dispose();
    if (kind === "owner") f.retire();
    gate.resolve(okResult("sample-ui", { kind: "ready", bookId: "committed-in-original-runtime", existing: false })); await running;
    expect(f.host.add).toHaveBeenCalledOnce(); expect(f.host.open).not.toHaveBeenCalled();
    if (kind === "enter") expect(f.host.enterLibrary).toHaveBeenCalledOnce();
    if (kind === "dispose") expect(f.stop).toHaveBeenCalledOnce();
  });
  it("retries only opening after a real committed book has been obtained", async () => {
    const f = fixture(true); f.host.open = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await f.mounted.start(); expect(f.parent.textContent).toContain("样书已添加，但暂时无法打开");
    expect(f.button("重试打开样书")).toBeTruthy(); f.button("重试打开样书").click();
    await vi.waitFor(() => expect(f.host.open).toHaveBeenCalledTimes(2)); expect(f.host.add).toHaveBeenCalledOnce();
    expect(f.host.open).toHaveBeenNthCalledWith(1, "actual-import-result", true); expect(f.host.open).toHaveBeenNthCalledWith(2, "actual-import-result", false);
  });
  it("waits for the return handoff and permits another attempt if the library was not revealed", async () => {
    const f = fixture(true), gate = deferred<boolean>();
    f.host.open = vi.fn().mockResolvedValue(false); f.host.enterLibrary = vi.fn(() => gate.promise);
    await f.mounted.start(); setUiLocale("en");
    const enter = f.button("Return to the library");
    expect(enter).toBeTruthy(); enter.click(); enter.click(); f.button("Retry opening the sample book").click();
    expect(enter.disabled).toBe(true);
    expect(f.host.enterLibrary).toHaveBeenCalledOnce(); expect(f.host.open).toHaveBeenCalledOnce();
    gate.resolve(false);
    await vi.waitFor(() => expect(enter.disabled).toBe(false));
    expect(f.parent.textContent).toContain("its view did not open");
    enter.click(); expect(f.host.enterLibrary).toHaveBeenCalledTimes(2); expect(f.host.add).toHaveBeenCalledOnce();
    f.mounted.dispose();
  });
  it("requires one explicit current original attempt and rejects detached old controls", async () => {
    const f = fixture(), entries = [1, 2].map(n => ({ attemptId: `original-${n}`, token: `proof-${n}`, bookId: `book-${n}`, title: "Original", sha256: "a".repeat(64), byteSize: 12, status: "pending" as const, needsSource: true }));
    f.host.add = vi.fn().mockResolvedValueOnce(okResult("sample-ui", { kind: "pending", imports: entries }))
      .mockResolvedValue(okResult("sample-ui", { kind: "ready", bookId: "book-2", existing: false }));
    const originalAdd = f.button("添加样书"); await f.mounted.start(); expect(f.host.add).toHaveBeenCalledOnce();
    const continueTwo = Array.from(f.parent.querySelectorAll("button")).find(node => node.textContent === `继续原导入 2（${entries[1]!.attemptId.slice(-8)}）`)!;
    continueTwo.click(); await vi.waitFor(() => expect(f.button("打开样书")).toBeTruthy());
    expect(f.host.add).toHaveBeenLastCalledWith({ attemptId: "original-2", token: "proof-2" });
    originalAdd.click(); continueTwo.click(); await Promise.resolve(); expect(f.host.add).toHaveBeenCalledTimes(2); expect(f.host.open).not.toHaveBeenCalled();
  });
  it("keeps a missing source separate from new import or open failure", async () => {
    const f = fixture(); f.host.add = vi.fn(async () => okResult("sample-ui", { kind: "source-unavailable" as const, bookId: "retained-assets" }));
    await f.mounted.start(); expect(f.parent.textContent).toContain("原书缺失或已更改"); f.button("检查原书与备份").click();
    expect(f.host.openBackup).toHaveBeenCalledOnce(); expect(f.host.add).toHaveBeenCalledOnce(); expect(f.host.open).not.toHaveBeenCalled();
  });
  it("refreshes sample controls and status in the active plugin language", async () => {
    const f = fixture(); await f.mounted.start();
    setUiLocale("ru");
    expect(f.button("Открыть демонстрационную книгу")).toBeTruthy();
    expect(f.parent.textContent).toContain("Демонстрационная книга добавлена");
    setUiLocale("en"); expect(f.button("Open sample book")).toBeTruthy();
  });
});
