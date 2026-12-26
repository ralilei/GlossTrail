import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventRef } from "obsidian";
import { createLocalReadingStats, type LocalReadingStatsData, type LocalReadingStatsOwnership } from "../src/data/local-reading-stats";
import { createLocalReadingStatsHost, type LocalReadingStatsHost, type LocalReadingStatsHostOptions,
  type LocalReadingStatsHostState } from "../src/local-reading-stats-host";

const hosts: LocalReadingStatsHost[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  document.getSelection()?.removeAllRanges(); document.body.replaceChildren();
  vi.useRealTimers(); vi.restoreAllMocks();
});
function fixture(ownership: LocalReadingStatsOwnership = { acquire: async () => () => {} }, startAfter?: Promise<unknown>, initial: LocalReadingStatsData | null = null) {
  let monotonic = 0, wall = new Date(2026, 10, 9, 10).getTime(), stored = structuredClone(initial);
  const documentListeners = vi.spyOn(document, "addEventListener");
  const callbacks = new Map<string, Set<(...args: unknown[]) => void>>();
  const workspace = {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => {
      const listeners = callbacks.get(name) ?? new Set(); listeners.add(callback); callbacks.set(name, listeners);
      return { name, callback } as unknown as EventRef;
    }),
    offref: vi.fn((ref: EventRef) => {
      const value = ref as unknown as { name: string; callback: (...args: unknown[]) => void };
      callbacks.get(value.name)?.delete(value.callback);
    }),
  };
  const store = { load: vi.fn(async () => structuredClone(stored)), save: vi.fn(async (value: LocalReadingStatsData) => { stored = structuredClone(value); }),
    loadEnabled: async () => null, saveEnabled: async () => {} };
  const stats = createLocalReadingStats({ workspaceKey: "host-workspace", ownership, store,
    clock: { monotonicNow: () => monotonic, wallNow: () => new Date(wall) }, newDeviceScope: () => "host-device" });
  const app = { workspace, appId: "fixture-vault", loadLocalStorage: vi.fn(() => null), saveLocalStorage: vi.fn() } as unknown as LocalReadingStatsHostOptions["app"];
  const host = createLocalReadingStatsHost({ app, workspaceKey: "host-workspace", view: window, stats, ...(startAfter ? { startAfter } : {}) }); hosts.push(host);
  function advance(seconds: number, sample = true) {
    if (!sample) { monotonic += seconds * 1000; wall += seconds * 1000; vi.advanceTimersByTime(seconds * 1000); return; }
    for (let left = seconds; left > 0; left -= 5) {
      const step = Math.min(left, 5); monotonic += step * 1000; wall += step * 1000; vi.advanceTimersByTime(step * 1000);
    }
  }
  function emit(name: string, ...args: unknown[]) { for (const callback of [...(callbacks.get(name) ?? [])]) callback(...args); }
  function reader(readerId = "leaf-1", sessionId = "session-1") {
    const root = document.createElement("section"), area = document.createElement("div"), toolbar = document.createElement("button");
    area.textContent = "Readable text for a scoped selection"; toolbar.textContent = "Menu"; root.append(area, toolbar); document.body.append(root);
    const state: LocalReadingStatsHostState = { ready: true, normal: true, active: true, visible: true, blocked: false };
    const getState = vi.fn(() => ({ ...state }));
    return { root, area, toolbar, state, getState, input: { readerId, sessionId, root, activityTarget: area, getState } };
  }
  // Eligibility tests assert sampled seconds; the host presents verified storage separately.
  const seconds = () => Object.values(stats.snapshot().data?.days ?? {}).reduce((sum, value) => sum + value, 0);
  function pointer(target: Element) {
    // Inject the native trusted fact into the captured handler; dispatchEvent cannot
    // manufacture trusted pointer input. This unit fixture is not a Native browser claim.
    const call = documentListeners.mock.calls.filter(([name, , capture]) => name === "pointerdown" && capture === true).slice(-1)[0];
    const listener = call?.[1];
    if (typeof listener !== "function") throw new Error("Missing document engagement hook");
    listener.call(document, { type: "pointerdown", target, isTrusted: true } as unknown as Event);
  }
  return { host, stats, store, app, workspace, callbacks, advance, emit, reader, seconds, pointer };
}

describe("local reading statistics host lifecycle bridge", () => {
  it("waits for the preceding same-key retirement before acquiring a lease or starting a reading window", async () => {
    let release!: () => void;
    const preceding = new Promise<void>(resolve => { release = resolve; }), acquire = vi.fn(async () => () => {});
    const f = fixture({ acquire }, preceding), r = f.reader(); f.host.registerReader(r.input);
    try {
      f.advance(10); await Promise.resolve(); expect(acquire).not.toHaveBeenCalled(); expect(f.store.load).not.toHaveBeenCalled();
      expect(f.host.snapshot()).toMatchObject({ status: "loading", recording: false });
    } finally { release(); }
    await f.host.ready; expect(acquire).toHaveBeenCalledTimes(1); f.advance(5); expect(f.seconds()).toBe(5);
  });
  it("never acquires after disposal during blocked startup and keeps the preceding drain in its retirement chain", async () => {
    let release!: () => void;
    const preceding = new Promise<void>(resolve => { release = resolve; }), acquire = vi.fn(async () => () => {});
    const f = fixture({ acquire }, preceding), r = f.reader(); f.host.registerReader(r.input);
    const closed = f.host.dispose(); let finished = false; void closed.then(() => { finished = true; });
    try {
      f.advance(60); await Promise.resolve(); expect(finished).toBe(false); expect(acquire).not.toHaveBeenCalled();
      expect(f.host.dispose()).toBe(closed);
    } finally { release(); }
    await closed; await f.host.ready;
    expect(acquire).not.toHaveBeenCalled(); expect(f.store.load).not.toHaveBeenCalled(); expect(f.seconds()).toBe(0);
  });
  it("fails closed without acquiring when the preceding retirement rejects", async () => {
    let reject!: (error: Error) => void;
    const preceding = new Promise<void>((_resolve, fail) => { reject = fail; }), acquire = vi.fn(async () => () => {});
    const f = fixture({ acquire }, preceding); reject(new Error("Previous writer retirement failed"));
    expect(await f.host.ready).toMatchObject({ status: "unavailable", recording: false, error: "Previous writer retirement failed" });
    expect(acquire).not.toHaveBeenCalled(); f.host.refresh(); expect(f.host.snapshot().error).toBe("Previous writer retirement failed");
    expect(await f.host.dispose()).toBe(false);
  });
  it("uses the existing core and samples at five seconds without creating a second timer algorithm", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input);
    f.advance(90); expect(f.seconds()).toBe(90); await f.stats.flush();
    expect(f.store.save).toHaveBeenCalled(); expect(f.host.snapshot().unsaved).toBe(false);
    expect(f.workspace.on.mock.calls.map(([name]) => name)).toEqual(["active-leaf-change", "layout-change", "window-open", "window-close"]);
  });
  it("checkpoints the new visible minute before publication, without waiting for close or the periodic flush", async () => {
    const before: LocalReadingStatsData = { schemaVersion: 2, workspaceKey: "host-workspace", deviceScope: "host-device",
      epoch: 0, revision: 0, days: { "2026-11-09": 598 },
      goal: { revision: 0, currentGoalMinutes: 30, changes: [{ date: "2026-11-09", minutes: 30 }] } };
    const f = fixture(undefined, undefined, before), r = f.reader();
    await f.host.ready; f.host.registerReader(r.input);
    f.advance(5);
    const pending = f.host.snapshot();
    expect(pending).toMatchObject({ unsaved: true, data: { days: { "2026-11-09": 598 } } });
    // No close, hide or extra sample occurs before the new total is read back.
    await vi.waitFor(() => expect(f.host.snapshot()).toMatchObject({ unsaved: false, data: { days: { "2026-11-09": 603 } } }));
    const stored = await f.store.load();
    expect(stored?.days).toEqual({ "2026-11-09": 603 });
    const cold = fixture(undefined, undefined, JSON.parse(JSON.stringify(stored)));
    expect(await cold.host.ready).toMatchObject({ data: { days: { "2026-11-09": 603 } } });
  });
  it("keeps the previous visible minute if a checkpoint is silently dropped, then retries without doubling time", async () => {
    const before: LocalReadingStatsData = { schemaVersion: 2, workspaceKey: "host-workspace", deviceScope: "host-device",
      epoch: 0, revision: 0, days: { "2026-11-09": 598 },
      goal: { revision: 0, currentGoalMinutes: 30, changes: [{ date: "2026-11-09", minutes: 30 }] } };
    const f = fixture(undefined, undefined, before), r = f.reader();
    await f.host.ready; f.host.registerReader(r.input);
    f.store.save.mockImplementationOnce(async () => {});
    f.advance(5);
    await vi.waitFor(() => expect(f.host.snapshot()).toMatchObject({ unsaved: true, error: "Local statistics readback did not match the saved snapshot",
      data: { days: { "2026-11-09": 598 } } }));
    expect(await f.store.load()).toEqual(before);
    expect(await f.stats.retry()).toBe(true);
    expect(f.host.snapshot()).toMatchObject({ unsaved: false, data: { days: { "2026-11-09": 603 } } });
    expect(f.store.save.mock.calls.map(([value]) => value.days)).toEqual([{ "2026-11-09": 603 }, { "2026-11-09": 603 }]);
  });
  it("keeps the library aggregate after the last book closes and resumes for a later book", async () => {
    const f = fixture(), firstBook = f.reader("book-one", "session-one"); await f.host.ready;
    const closeFirstBook = f.host.registerReader(firstBook.input);
    f.advance(10);
    expect(f.seconds()).toBe(10);

    closeFirstBook();
    await vi.waitFor(() => expect(f.store.save).toHaveBeenCalled());
    f.advance(15);
    expect(f.seconds()).toBe(10);
    expect(f.host.snapshot().recording).toBe(false);

    const nextBook = f.reader("book-two", "session-two");
    const closeNextBook = f.host.registerReader(nextBook.input);
    f.advance(5);
    expect(f.seconds()).toBe(15);
    expect(await f.stats.flush()).toBe(true);
    expect(f.store.save.mock.calls.at(-1)?.[0].days).toEqual({ "2026-11-09": 15 });
    closeNextBook();
  });
  it("refreshes the actual activity predicate on leaf changes, blocking overlays and temporary sources", async () => {
    const f = fixture(), first = f.reader(), second = f.reader("leaf-2", "session-2"); second.state.active = false;
    await f.host.ready; f.host.registerReader(first.input); f.host.registerReader(second.input); f.advance(5);
    first.state.active = false; second.state.active = true; f.emit("active-leaf-change", null); f.advance(5);
    expect(f.seconds()).toBe(10);
    second.state.blocked = true; f.host.refresh(); f.advance(10); expect(f.seconds()).toBe(10);
    second.state.blocked = false; second.state.normal = false; f.host.refresh(); f.advance(10); expect(f.seconds()).toBe(10);
    second.state.normal = true; f.host.refresh(); f.advance(5); expect(f.seconds()).toBe(15);
  });
  it("pauses for a trusted sidebar pointer even while the visible reader's active fact remains true", async () => {
    const f = fixture(), r = f.reader(), sidebar = document.createElement("button"); document.body.append(sidebar);
    await f.host.ready; f.host.registerReader(r.input); f.advance(5);
    const activity = vi.spyOn(f.stats, "activity"); f.pointer(sidebar);
    expect(r.state.active).toBe(true); expect(f.host.snapshot().recording).toBe(false);
    f.advance(10); expect(f.seconds()).toBe(5);
    f.pointer(r.area); f.advance(5); expect(f.seconds()).toBe(10);
    expect(activity).not.toHaveBeenCalled();
  });
  it("uses actual focusin facts to pause outside a reading root and resume inside it without activity", async () => {
    const f = fixture(), r = f.reader(), sidebar = document.createElement("button"); document.body.append(sidebar); r.area.tabIndex = 0;
    await f.host.ready; f.host.registerReader(r.input); r.area.focus(); f.advance(5);
    const activity = vi.spyOn(f.stats, "activity"); sidebar.focus();
    expect(document.activeElement).toBe(sidebar); expect(r.state.active).toBe(true);
    f.advance(10); expect(f.seconds()).toBe(5);
    r.area.focus(); f.advance(5); expect(f.seconds()).toBe(10); expect(activity).not.toHaveBeenCalled();
  });
  it("engages only the pointer's target among parallel reading roots even if caller active facts lag", async () => {
    const f = fixture(), first = f.reader(), second = f.reader("leaf-2", "session-2"); await f.host.ready;
    f.host.registerReader(first.input); f.host.registerReader(second.input); f.advance(5);
    const states = vi.spyOn(f.stats, "setReader"); f.pointer(first.area);
    expect(states).toHaveBeenCalledWith(expect.objectContaining({ readerId: "leaf-1", active: true }));
    expect(states).toHaveBeenCalledWith(expect.objectContaining({ readerId: "leaf-2", active: false }));
    f.advance(5); expect(f.seconds()).toBe(10); states.mockClear(); f.pointer(second.area);
    expect(states).toHaveBeenCalledWith(expect.objectContaining({ readerId: "leaf-1", active: false }));
    expect(states).toHaveBeenCalledWith(expect.objectContaining({ readerId: "leaf-2", active: true }));
    f.advance(5); expect(f.seconds()).toBe(15);
  });
  it("does not restore sidebar-disengaged readers from synthetic events or an unchanged SDK active leaf", async () => {
    const f = fixture(), r = f.reader(), sidebar = document.createElement("div"); document.body.append(sidebar);
    await f.host.ready; f.host.registerReader(r.input); f.advance(5); f.pointer(sidebar);
    r.area.dispatchEvent(new Event("pointerdown", { bubbles: true })); r.area.dispatchEvent(new Event("focusin", { bubbles: true }));
    f.emit("layout-change"); f.emit("active-leaf-change", null); window.dispatchEvent(new Event("focus"));
    f.advance(10); expect(f.seconds()).toBe(5);
    r.state.active = false; f.emit("active-leaf-change", null);
    r.state.active = true; f.emit("active-leaf-change", null); f.advance(5); expect(f.seconds()).toBe(10);
  });
  it("does not count clicks as activity or extend an already engaged reader's expired idle window", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input); f.advance(310);
    expect(f.seconds()).toBe(300); const activity = vi.spyOn(f.stats, "activity");
    f.pointer(r.area); f.advance(10); expect(f.seconds()).toBe(300); expect(activity).not.toHaveBeenCalled();
  });
  it("preserves disengagement through same-session registration replacement and removes capture hooks", async () => {
    const f = fixture(), old = f.reader(), replacement = f.reader(), sidebar = document.createElement("div"); document.body.append(sidebar);
    const removeListener = vi.spyOn(document, "removeEventListener"); await f.host.ready;
    const removeOld = f.host.registerReader(old.input); f.advance(5); f.pointer(sidebar);
    const removeNew = f.host.registerReader(replacement.input); removeOld(); f.advance(10); expect(f.seconds()).toBe(5);
    f.pointer(replacement.area); f.advance(5); expect(f.seconds()).toBe(10); removeNew();
    expect(removeListener).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    expect(removeListener).toHaveBeenCalledWith("focusin", expect.any(Function), true);
    f.pointer(replacement.area); f.advance(5); expect(f.seconds()).toBe(10);
  });
  it("detects an SDK rollback on pagehide even without an unflushed interval", async () => {
    const f = fixture(); await f.host.ready; f.host.registerReader(f.reader().input); f.advance(60);
    expect(await f.stats.flush()).toBe(true);
    const current = f.host.snapshot().data!; expect(current.days["2026-11-09"]).toBe(60);
    f.store.save.mockClear(); f.store.load.mockResolvedValue({ ...current, revision: 0, days: {} });
    window.dispatchEvent(new Event("pagehide")); await vi.advanceTimersByTimeAsync(0);
    expect(f.host.snapshot().error).toContain("changed outside");
    expect(f.host.snapshot().recording).toBe(false);
    expect(f.store.save).not.toHaveBeenCalled();
  });

  it("pauses on owner-document visibility and pagehide, and never restores a closed window from stale pageshow", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input); f.advance(5);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange")); f.advance(10); expect(f.seconds()).toBe(5);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange")); f.advance(5); expect(f.seconds()).toBe(10);
    window.dispatchEvent(new Event("pagehide")); f.advance(10); expect(f.seconds()).toBe(10);
    window.dispatchEvent(new Event("pageshow")); f.advance(5); expect(f.seconds()).toBe(15);
    f.emit("window-close", {}, window); window.dispatchEvent(new Event("pageshow")); f.advance(10); expect(f.seconds()).toBe(15);
  });
  it("rebinds lifecycle signals when a reading root is adopted by another owner document", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input); f.advance(5);
    const frame = document.createElement("iframe"); document.body.append(frame);
    const child = frame.contentDocument!, childWindow = frame.contentWindow!;
    vi.spyOn(child, "visibilityState", "get").mockReturnValue("visible");
    child.body.append(r.root); f.host.refresh(); f.advance(5); expect(f.seconds()).toBe(10);
    window.dispatchEvent(new Event("pagehide")); f.advance(5); expect(f.seconds()).toBe(15);
    childWindow.dispatchEvent(new Event("pagehide")); f.advance(10); expect(f.seconds()).toBe(15);
  });
  it("does not treat blur, layout changes, synthetic scroll or clicks as valid reading activity", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input);
    const activity = vi.spyOn(f.stats, "activity");
    window.dispatchEvent(new Event("blur")); f.emit("layout-change");
    r.area.dispatchEvent(new Event("scroll")); r.area.dispatchEvent(new Event("pointerup"));
    expect(activity).not.toHaveBeenCalled();
    f.advance(5); expect(f.seconds()).toBe(5);
  });
  it("accepts only explicitly qualified area activity and ignores toolbar, editor and inactive sources", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready;
    const qualify = vi.fn((event: Event) => event.type === "scroll");
    f.host.registerReader({ ...r.input, isActivity: qualify });
    const activity = vi.spyOn(f.stats, "activity");
    r.toolbar.dispatchEvent(new Event("scroll", { bubbles: true }));
    const editor = document.createElement("textarea"); r.area.append(editor); editor.dispatchEvent(new Event("scroll", { bubbles: true }));
    expect(activity).not.toHaveBeenCalled();
    r.area.dispatchEvent(new Event("scroll")); expect(activity).toHaveBeenCalledWith("leaf-1", "session-1");
    r.state.normal = false; f.host.refresh(); f.advance(10); expect(f.seconds()).toBe(0);
    r.state.normal = true; f.host.refresh(); f.advance(5); expect(f.seconds()).toBe(5);
  });
  it("qualifies selection changes only when both selection ends belong to the registered reading area", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready;
    f.host.registerReader({ ...r.input, isActivity: event => event.type === "selectionchange" });
    const activity = vi.spyOn(f.stats, "activity"), selection = document.getSelection()!, range = document.createRange();
    range.setStart(r.area.firstChild!, 0); range.setEnd(r.area.firstChild!, 8); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange")); expect(activity).toHaveBeenCalledTimes(1);
    activity.mockClear(); range.selectNodeContents(r.toolbar); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange")); expect(activity).not.toHaveBeenCalled();
  });
  it.each(["session-1", "session-2"])("keeps replacement registration safe from old cleanup with session %s", async sessionId => {
    const f = fixture(), old = f.reader(), replacement = f.reader("leaf-1", sessionId); await f.host.ready;
    const oldPredicate = vi.fn(() => true), removeOld = f.host.registerReader({ ...old.input, isActivity: oldPredicate });
    f.advance(5);
    const removeNew = f.host.registerReader({ ...replacement.input, isActivity: () => true });
    removeOld(); old.area.dispatchEvent(new Event("scroll"));
    expect(oldPredicate).not.toHaveBeenCalled();
    f.advance(5); expect(f.seconds()).toBe(10); expect(f.host.snapshot().recording).toBe(true);
    removeNew(); f.advance(10); expect(f.seconds()).toBe(10);
  });
  it("fails a throwing state query closed without breaking other host operations", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready;
    r.getState.mockImplementation(() => { throw new Error("State unavailable"); }); f.host.registerReader(r.input);
    f.advance(10); expect(f.seconds()).toBe(0); expect(f.host.snapshot().error).toBe("State unavailable");
    r.getState.mockImplementation(() => ({ ...r.state })); f.host.refresh(); f.advance(5);
    expect(f.host.snapshot().error).toBeUndefined(); expect(f.seconds()).toBe(5);
  });
  it("preserves a real outside engagement fact received while the first host-state query is failing", async () => {
    const f = fixture(), r = f.reader(), sidebar = document.createElement("div"); document.body.append(sidebar); await f.host.ready;
    r.getState.mockImplementation(() => { throw new Error("State unavailable"); }); f.host.registerReader(r.input);
    f.pointer(sidebar); f.advance(10); expect(f.seconds()).toBe(0);
    r.getState.mockImplementation(() => ({ ...r.state })); f.host.refresh(); f.advance(5);
    expect(f.host.snapshot().error).toBeUndefined(); expect(f.seconds()).toBe(0);
    f.pointer(r.area); f.advance(5); expect(f.seconds()).toBe(5);
  });
  it("does not convert a later query failure into permission to override an already disengaged reader", async () => {
    const f = fixture(), r = f.reader(), sidebar = document.createElement("div"); document.body.append(sidebar); await f.host.ready;
    f.host.registerReader(r.input); f.advance(5); f.pointer(sidebar);
    r.getState.mockImplementation(() => { throw new Error("State unavailable"); }); f.host.refresh(); f.advance(10);
    expect(f.seconds()).toBe(5);
    r.getState.mockImplementation(() => ({ ...r.state })); f.host.refresh(); f.advance(5); expect(f.seconds()).toBe(5);
    f.pointer(r.area); f.advance(5); expect(f.seconds()).toBe(10);
  });
  it("stops detached reading roots even when the caller's old state still says active", async () => {
    const f = fixture(), r = f.reader(); await f.host.ready; f.host.registerReader(r.input); f.advance(5);
    r.root.remove(); f.emit("layout-change"); f.advance(10); expect(f.seconds()).toBe(5);
  });
  it("disposes SDK and DOM hooks once, prevents stale callbacks, and waits for core lease retirement", async () => {
    let release!: () => void, retired = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = fixture({ acquire: async () => async () => { await held; retired = true; } }), r = f.reader();
    await f.host.ready; const unsubscribe = f.host.registerReader({ ...r.input, isActivity: () => true }); f.advance(5);
    const stale = [...f.callbacks.get("active-leaf-change")!][0], closed = f.host.dispose();
    expect(f.host.dispose()).toBe(closed); expect(retired).toBe(false);
    unsubscribe(); stale(null); r.area.dispatchEvent(new Event("scroll")); window.dispatchEvent(new Event("pageshow")); f.advance(10);
    expect(f.seconds()).toBe(5); expect(f.workspace.offref).toHaveBeenCalledTimes(4);
    release(); expect(await closed).toBe(true); expect(retired).toBe(true);
    expect(f.host.snapshot().recording).toBe(false);
  });
  it("constructs the production core with actual host KV methods and refuses a missing lock primitive", async () => {
    const f = fixture();
    const view = { navigator: { locks: undefined }, setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window) } as unknown as Window;
    const requireApiVersion = vi.fn((version: string) => version === "1.8.7");
    const host = createLocalReadingStatsHost({ app: f.app, workspaceKey: "another-workspace", view, requireApiVersion }); hosts.push(host);
    await host.ready;
    expect(requireApiVersion).toHaveBeenCalledWith("1.8.7");
    expect(f.app.loadLocalStorage).toHaveBeenCalledWith("ob-ebook:local-reading-stats:v1:another-workspace");
    // Without a writer the missing goal cannot be initialized or presented as 0/30.
    expect(host.snapshot()).toMatchObject({ status: "unavailable", data: null, goalEdit: null, recording: false, ownershipReason: expect.stringContaining("unavailable") });
    expect(f.app.saveLocalStorage).not.toHaveBeenCalled();
  });
  it("does not assume API support when the application omitted the real SDK version guard", async () => {
    const f = fixture();
    const view = { navigator: { locks: undefined }, setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window) } as unknown as Window;
    const host = createLocalReadingStatsHost({ app: f.app, workspaceKey: "unguarded-workspace", view }); hosts.push(host);
    expect(await host.ready).toMatchObject({ status: "unavailable", recording: false, error: expect.stringContaining("device-local statistics storage") });
    expect(f.app.loadLocalStorage).not.toHaveBeenCalled(); expect(f.app.saveLocalStorage).not.toHaveBeenCalled();
  });
  it("reports initial host snapshots and unsubscribes observers without mutating their values", async () => {
    const f = fixture(), listener = vi.fn(); const stop = f.host.subscribe(listener);
    await f.host.ready; const r = f.reader(); f.host.registerReader(r.input); f.advance(5);
    expect(listener).toHaveBeenCalled(); const view = f.host.snapshot(); view.data!.days = {};
    expect(f.seconds()).toBe(5); stop(); listener.mockClear(); f.advance(5); expect(listener).not.toHaveBeenCalled();
  });
});
