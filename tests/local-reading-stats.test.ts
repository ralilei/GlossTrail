import { describe, expect, it, vi } from "vitest";
import { createLocalReadingStats, localReadingDayKey, summarizeLocalReadingStats, validateLocalReadingStats,
  type LocalReadingStatsData, type LocalReadingStatsOwnership, type LocalReadingStatsReader } from "../src/data/local-reading-stats";
import { createVerifiedStatsLocalStorage, createObsidianLocalReadingStatsStore, createWebLocksReadingStatsOwnership, localReadingStatsKeys, type LocalReadingStatsApp } from "../src/data/obsidian-local-reading-stats";

const reader: LocalReadingStatsReader = { readerId: "leaf-1", sessionId: "session-1", ready: true, normal: true, active: true, visible: true, blocked: false };
function lease(): LocalReadingStatsOwnership {
  let held = false;
  return { async acquire() { if (held) return null; held = true; return () => { held = false; }; } };
}
function fixture(start = new Date(2026, 10, 9, 10).getTime(), ownership = lease()) {
  let monotonic = 0, wall = start, stored: unknown = null, enabled: unknown = null, offset: number | undefined;
  const store = {
    load: vi.fn(async () => structuredClone(stored)),
    save: vi.fn(async (value: LocalReadingStatsData) => { stored = structuredClone(value); }),
    loadEnabled: vi.fn(async () => enabled),
    saveEnabled: vi.fn(async (value: boolean) => { enabled = value; }),
  };
  const options = { workspaceKey: "workspace-1", store, ownership,
    clock: { monotonicNow: () => monotonic, wallNow: () => {
      const date = new Date(wall); if (offset !== undefined) date.getTimezoneOffset = () => offset!; return date;
    } }, newDeviceScope: () => "device-1" };
  const stats = createLocalReadingStats(options);
  function advance(seconds: number, tick = true) { monotonic += seconds * 1_000; wall += seconds * 1_000; if (tick) stats.tick(); }
  const active = async () => { await stats.initialize(); stats.setReader(reader); };
  function read(seconds: number) { for (let left = seconds; left > 0; left -= 5) advance(Math.min(left, 5)); }
  return { stats, options, store, active, advance, read, date: () => new Date(wall),
    stored: () => structuredClone(stored), setStored: (value: unknown) => { stored = value; },
    shiftWall: (seconds: number) => { wall += seconds * 1_000; }, setOffset: (value: number) => { offset = value; } };
}
const seconds = (f: ReturnType<typeof fixture>) => Object.values(f.stats.snapshot().data?.days ?? {}).reduce((a, b) => a + b, 0);

/** Model the audited Native 1.15.0 App API, including JSON and falsy-value deletion. */
function nativeLocalStorage(snapshot: [string, string][] = [], appId = "profile-1") {
  const values = new Map(snapshot);
  const app = {
    appId,
    loadLocalStorage: vi.fn((key: string): unknown => {
      try { const value = values.get(`${appId}-${key}`); if (value) return JSON.parse(value); } catch { /* Host returns null on read failure. */ }
      return null;
    }),
    saveLocalStorage: vi.fn((key: string, value: unknown): void => {
      try {
        if (value) values.set(`${appId}-${key}`, JSON.stringify(value));
        else values.delete(`${appId}-${key}`);
      } catch { /* Host suppresses write failure; the adapter must verify readback. */ }
    }),
  };
  return { app, snapshot: () => [...values.entries()] };
}
const supportedHost = (version: string) => version === "1.8.7";

describe("device-local reading activity aggregate", () => {
  it("keeps sync gated until enabling recording has a confirmed readback", async () => {
    const f = fixture(); await f.active(); expect(f.stats.recordingEnabledForSync).toBe(true);
    await f.stats.setEnabled(false); expect(f.stats.recordingEnabledForSync).toBe(false);
    f.store.saveEnabled.mockRejectedValueOnce(new Error("unavailable")); const failed = f.stats.setEnabled(true);
    expect(f.stats.recordingEnabledForSync).toBe(false); expect(await failed).toBe(false);
    expect(f.stats.recordingEnabledForSync).toBe(false); expect(await f.stats.setEnabled(true)).toBe(true);
    expect(f.stats.recordingEnabledForSync).toBe(true); await f.stats.dispose();
  });
  it("offers only read-back-confirmed contributions from the live local writer", async () => {
    const f = fixture(); expect(f.stats.confirmedForSharing()).toBeNull(); await f.active(); f.read(10);
    expect(seconds(f)).toBe(10); expect(f.stats.confirmedForSharing()?.days).toEqual({});
    await f.stats.flush(); expect(f.stats.confirmedForSharing()?.days).toEqual({ "2026-11-09": 10 });
    await f.stats.clear(); expect(f.stats.confirmedForSharing()).toMatchObject({ epoch: 1, days: {} });
    await f.stats.dispose(); expect(f.stats.confirmedForSharing()).toBeNull();
  });
  it("records ninety real seconds and derives Monday-based thresholds without rounding daily values first", async () => {
    const f = fixture(); await f.active(); f.read(90); expect(await f.stats.flush()).toBe(true);
    const summary = summarizeLocalReadingStats(f.stats.snapshot().data!.days, f.date());
    expect(summary).toMatchObject({ todaySeconds: 90, weekSeconds: 90, readingDays: 1, hasRecords: true });
    expect(summary.days.slice(1).every(day => day.seconds === null)).toBe(true);
    const week = summarizeLocalReadingStats({ "2026-11-09": 59, "2026-11-10": 59 }, new Date(2026, 10, 10, 12));
    expect(week.weekSeconds).toBe(118); expect(week.readingDays).toBe(0);
    expect(f.stats.snapshot().unsaved).toBe(false); await f.stats.dispose();
  });
  it("caps an idle activity window at five minutes and resumes only after a valid operation", async () => {
    const f = fixture(); await f.active(); f.read(480); expect(seconds(f)).toBe(300);
    expect(f.stats.snapshot().recording).toBe(false);
    f.stats.activity(reader.readerId, "old-session"); f.read(10); expect(seconds(f)).toBe(300);
    f.stats.activity(reader.readerId, reader.sessionId); f.read(10); expect(seconds(f)).toBe(310);
    await f.stats.dispose();
  });
  it("drops suspended intervals and never uses wall-clock catch-up", async () => {
    const f = fixture(); await f.active(); f.read(10); f.advance(600); expect(seconds(f)).toBe(10);
    f.stats.activity(reader.readerId, reader.sessionId); f.read(5); expect(seconds(f)).toBe(15);
    f.shiftWall(-3600); f.advance(5); expect(seconds(f)).toBe(15);
    f.read(5); expect(seconds(f)).toBe(20); await f.stats.dispose();
  });
  it("discards a simulated timezone/DST offset discontinuity without rebucketing earlier totals", async () => {
    const f = fixture(); f.setOffset(0); await f.active(); f.read(10);
    const before = f.stats.snapshot().data!.days;
    f.setOffset(-60); f.advance(5); expect(f.stats.snapshot().data!.days).toEqual(before);
    f.read(5); expect(seconds(f)).toBe(15); await f.stats.dispose();
  });
  it("pauses for temporary source, blocking panels, inactive leaves, hidden pages and unready body", async () => {
    const f = fixture(); await f.active(); f.read(5);
    for (const condition of [{ normal: false }, { blocked: true }, { active: false }, { visible: false }, { ready: false }]) {
      f.stats.setReader({ ...reader, ...condition }); f.read(10); expect(seconds(f)).toBe(5);
    }
    f.stats.setReader(reader); f.read(5); expect(seconds(f)).toBe(10);
    await f.stats.dispose();
  });
  it("hands leaf ownership over once and ignores stale cleanup and activity", async () => {
    const f = fixture(); await f.active(); f.read(5);
    const second = { ...reader, readerId: "leaf-2", sessionId: "session-2" };
    f.stats.setReader(second); f.read(5); expect(seconds(f)).toBe(10);
    f.stats.removeReader("leaf-2", "stale"); f.stats.activity(reader.readerId, reader.sessionId);
    f.read(5); expect(seconds(f)).toBe(15);
    f.stats.removeReader("leaf-2", "session-2"); f.read(5); expect(seconds(f)).toBe(15);
    f.stats.setReader(reader); f.read(5); expect(seconds(f)).toBe(20);
    f.stats.removeReader(reader.readerId, reader.sessionId); f.read(5); expect(seconds(f)).toBe(20);
    await f.stats.dispose(); f.read(5); expect(seconds(f)).toBe(20);
  });
  it("splits confirmed intervals at local midnight without changing stored earlier dates", async () => {
    const f = fixture(new Date(2026, 10, 9, 23, 59, 57).getTime()); await f.active(); f.advance(5);
    expect(f.stats.snapshot().data?.days).toEqual({ "2026-11-09": 3, "2026-11-10": 2 });
    await f.stats.dispose();
  });
  it("retries the same absolute snapshot after failures without double counting and restarts only from saved totals", async () => {
    const f = fixture(); await f.active(); f.read(10);
    f.store.save.mockRejectedValueOnce(new Error("Disk full"));
    expect(await f.stats.flush()).toBe(false); expect(f.stats.snapshot()).toMatchObject({ unsaved: true, error: "Disk full" });
    expect(seconds(f)).toBe(10); expect(await f.stats.flush()).toBe(true); expect(await f.stats.flush()).toBe(true);
    const persisted = f.stored(); expect((persisted as LocalReadingStatsData).days[localReadingDayKey(f.date())]).toBe(10);
    await f.stats.dispose(); f.advance(3600, false);
    const restarted = createLocalReadingStats(f.options); await restarted.initialize();
    expect(restarted.snapshot().data?.days).toEqual((persisted as LocalReadingStatsData).days);
    expect(restarted.snapshot().recording).toBe(false); await restarted.dispose();
  });
  it("retains the initialization lease across unreadable readbacks and confirms without redispatch", async () => {
    const ownership = lease();
    const acquire = vi.spyOn(ownership, "acquire");
    const f = fixture(undefined, ownership);
    f.store.save.mockImplementationOnce(async value => {
      f.setStored(value);
      f.store.load.mockRejectedValueOnce(new Error("Readback failed"))
        .mockRejectedValueOnce(new Error("Independent read failed"));
    });
    const opening = f.stats.initialize();
    expect(f.stats.initialize()).toBe(opening);
    expect(await opening).toMatchObject({ status: "unavailable", data: null });
    expect(f.stats.confirmedForSharing()).toBeNull();
    expect(f.store.save).toHaveBeenCalledOnce();
    const saveCall = f.store.save.mock.invocationCallOrder[0];
    expect(f.store.load.mock.invocationCallOrder.filter(order => order > saveCall)).toHaveLength(2);
    const exact = f.stored() as LocalReadingStatsData;

    const otherWindow = createLocalReadingStats(f.options);
    expect(await otherWindow.initialize()).toMatchObject({ status: "ready", goalEdit: null });
    expect(otherWindow.confirmedForSharing()).toBeNull();
    expect(acquire).toHaveBeenCalledTimes(2);

    f.setStored({ ...exact, revision: exact.revision + 1 });
    expect(await f.stats.initialize()).toMatchObject({ status: "unavailable", data: null });
    expect(f.stats.confirmedForSharing()).toBeNull();
    expect(f.store.save).toHaveBeenCalledOnce();

    f.setStored(exact);
    expect(await f.stats.initialize()).toMatchObject({ status: "ready", goalEdit: expect.any(Object) });
    expect(f.stats.confirmedForSharing()).toEqual(exact);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(await f.stats.dispose()).toBe(true);
    expect(f.store.save).toHaveBeenCalledOnce();
    await otherWindow.dispose();
  });
  it.each(["older", "absent"])("rejects a clean shutdown when confirmed storage becomes %s", async state => {
    const f = fixture(); await f.active(); const initial = f.stored();
    f.read(60); expect(await f.stats.flush()).toBe(true);
    const before = f.stored(); expect(before).toMatchObject({ days: { "2026-11-09": 60 } });
    const changed = state === "older" ? initial : null;
    f.setStored(changed); f.store.save.mockClear();
    expect(await f.stats.dispose()).toBe(false);
    expect(f.store.save).not.toHaveBeenCalled(); expect(f.stored()).toEqual(changed);
  });

  it("retries unsaved seconds even if the separate pause preference still cannot be saved", async () => {
    const f = fixture(); await f.active(); f.read(60); expect(await f.stats.flush()).toBe(true);
    f.read(5);
    f.store.save.mockResolvedValueOnce(undefined);
    f.store.saveEnabled.mockRejectedValue(new Error("preference unavailable"));
    expect(await f.stats.setEnabled(false)).toBe(false);
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 60 } });
    expect(await f.stats.retry()).toBe(false);
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 65 } });
    expect(f.stats.snapshot()).toMatchObject({ recording: false, unsaved: true });
    await f.stats.dispose();
  });
  it("reconciles a compatible newer aggregate on explicit retry without any preference change", async () => {
    const f = fixture(); await f.active(); f.read(60); expect(await f.stats.flush()).toBe(true);
    const before = f.stored() as LocalReadingStatsData;
    f.read(5);
    f.setStored({ ...before, revision: 80, days: { "2026-11-09": 80 } });
    expect(await f.stats.flush()).toBe(false);
    expect(await f.stats.retry()).toBe(true);
    expect(f.stats.snapshot()).toMatchObject({ recording: true, unsaved: false, data: { revision: 81, days: { "2026-11-09": 85 } } });
    expect(f.store.saveEnabled).not.toHaveBeenCalled();
    await f.stats.dispose(); const cold = createLocalReadingStats(f.options);
    expect(await cold.initialize()).toMatchObject({ data: { days: { "2026-11-09": 85 } } }); await cold.dispose();
  });
  it("independently proves a save that threw after committing", async () => {
    const f = fixture(); await f.active(); f.read(5);
    f.store.save.mockImplementationOnce(async value => { f.setStored(structuredClone(value)); throw new Error("late storage error"); });
    expect(await f.stats.flush()).toBe(true); expect(f.stats.snapshot().unsaved).toBe(false); await f.stats.dispose();
  });
  it("fences old checkpoints when clearing during an in-flight write", async () => {
    const f = fixture(); await f.active(); f.read(10);
    f.store.save.mockClear();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.store.save.mockImplementationOnce(async value => { await gate; f.setStored(structuredClone(value)); });
    const old = f.stats.flush(); await vi.waitFor(() => expect(f.store.save).toHaveBeenCalledTimes(1));
    const clear = f.stats.clear(); release(); await old; expect(await clear).toBe(true);
    expect(f.stats.snapshot().data).toMatchObject({ epoch: 1, days: {} });
    expect(f.stored()).toMatchObject({ epoch: 1, days: {} });
    f.read(5); expect(seconds(f)).toBe(5); expect(await f.stats.flush()).toBe(true);
    expect(f.stored()).toMatchObject({ epoch: 1, days: { "2026-11-09": 5 } }); await f.stats.dispose();
  });
  it("recovers a committed pause after lost acknowledgement without issuing a second write", async () => {
    const f = fixture(); await f.active(); f.read(5);
    const save = f.store.saveEnabled.getMockImplementation()!;
    f.store.saveEnabled.mockImplementationOnce(async enabled => {
      await save(enabled);
      f.store.loadEnabled.mockRejectedValueOnce(new Error("readback lost"));
    });
    expect(await f.stats.setEnabled(false)).toBe(false);
    expect(f.stats.recordingEnabledForSync).toBe(false);
    expect(await f.stats.retry()).toBe(true);
    f.read(30);
    expect(f.stats.snapshot()).toMatchObject({ enabled: false, recording: false, unsaved: false });
    expect(seconds(f)).toBe(5);
    expect(f.store.saveEnabled.mock.calls).toEqual([[false]]);
    expect(await f.stats.dispose()).toBe(true);
  });
  it("does not undo a pause while recovering an unreadable preference", async () => {
    const f = fixture(); await f.active(); f.read(5);
    f.store.loadEnabled.mockRejectedValueOnce(new Error("reading paused"));
    expect(await f.stats.setEnabled(false)).toBe(false);
    expect(await f.stats.initialize()).toMatchObject({ enabled: false, unsaved: true });
    f.read(30);
    expect(seconds(f)).toBe(5);
    expect(f.store.saveEnabled).not.toHaveBeenCalled();
    expect(await f.stats.retry()).toBe(true);
    expect(f.store.saveEnabled.mock.calls).toEqual([[false]]);
    expect(await f.stats.dispose()).toBe(true);
  });
  it("keeps re-enable paused until the preference is read back, and never credits that wait", async () => {
    const f = fixture(); await f.active(); f.read(10);
    expect(await f.stats.setEnabled(false)).toBe(true);
    let committed = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const storeRead = f.store.loadEnabled.getMockImplementation()!;
    f.store.saveEnabled.mockImplementationOnce(async () => { await gate; committed = true; });
    f.store.loadEnabled.mockImplementation(async () => committed ? true : storeRead());
    const enabling = f.stats.setEnabled(true);
    let waiting, elapsed;
    try {
      await vi.waitFor(() => expect(f.store.saveEnabled).toHaveBeenLastCalledWith(true));
      f.read(83);
      waiting = f.stats.snapshot(); elapsed = seconds(f);
    } finally { release(); }
    expect(await enabling).toBe(true);
    expect(waiting).toMatchObject({ enabled: false, recording: false, unsaved: true });
    expect(elapsed).toBe(10);
    f.read(5); expect(seconds(f)).toBe(15); await f.stats.dispose();
  });
  it("finishes an admitted re-enable on retirement before lending the writer to a fresh instance", async () => {
    const f = fixture(); await f.active(); f.read(10);
    expect(await f.stats.setEnabled(false)).toBe(true);
    const enable = f.stats.setEnabled(true);
    const close = f.stats.dispose();
    const [enabled, retired] = await Promise.all([enable, close]);
    const reopened = createLocalReadingStats(f.options);
    const state = await reopened.initialize(); await reopened.dispose();
    expect({ enabled, retired }).toEqual({ enabled: true, retired: true });
    expect(state).toMatchObject({ status: "ready", enabled: true, recording: false, data: { days: { "2026-11-09": 10 } } });
  });
  it("keeps concurrent preference intents in admission order even when a subscriber submits the next one", async () => {
    const f = fixture(); await f.active();
    expect(await f.stats.setEnabled(false)).toBe(true); f.store.saveEnabled.mockClear();
    let pause: Promise<boolean> | undefined;
    const stop = f.stats.subscribe(state => {
      if (state.unsaved) { stop(); pause = f.stats.setEnabled(false); }
    });
    const resume = f.stats.setEnabled(true);
    expect(await resume).toBe(true); expect(await pause).toBe(true);
    const pref = await f.store.loadEnabled(); await f.stats.dispose();
    expect(f.store.saveEnabled.mock.calls).toEqual([[true], [false]]);
    expect(pref).toBe(false);
  });
  it("does not replay an unconfirmed re-enable after a newer pause is admitted during Retry", async () => {
    const f = fixture(); await f.active();
    expect(await f.stats.setEnabled(false)).toBe(true); f.store.saveEnabled.mockClear();
    f.store.saveEnabled.mockRejectedValueOnce(Error("Write failed"));
    expect(await f.stats.setEnabled(true)).toBe(false);
    let readStarted!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.store.loadEnabled.mockImplementationOnce(async () => { readStarted(); await gate; return false; });
    const retry = f.stats.retry(); await started;
    const pause = f.stats.setEnabled(false); release();
    expect(await retry).toBe(false); expect(await pause).toBe(true);
    expect(f.store.saveEnabled.mock.calls).toEqual([[true], [false]]);
    expect(f.stats.snapshot()).toMatchObject({ enabled: false, recording: false, unsaved: false });
    await f.stats.dispose();
  });
  it("keeps historical totals while disabled and persists the device-local preference", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.setEnabled(false)).toBe(true);
    f.read(60); expect(seconds(f)).toBe(10); expect(f.stats.snapshot().enabled).toBe(false);
    expect(await f.stats.setEnabled(true)).toBe(true); f.read(5); expect(seconds(f)).toBe(15); await f.stats.dispose();
  });
  it("never overwrites invalid or independently changed storage and stops unsafe recording", async () => {
    const bad = fixture(); bad.setStored({ schemaVersion: 99 });
    expect(await bad.stats.initialize()).toMatchObject({ status: "unavailable" }); expect(bad.store.save).not.toHaveBeenCalled();
    const f = fixture(); await f.active(); f.read(10); await f.stats.flush(); f.read(5);
    const external = { ...(f.stored() as LocalReadingStatsData), revision: 77 };
    f.setStored(external); expect(await f.stats.flush()).toBe(false);
    f.read(10); expect(seconds(f)).toBe(15); expect(f.stored()).toEqual(external); await f.stats.dispose();
  });
  it("keeps more than ninety dates and goal changes through write, restart, and validation", async () => {
    const f = fixture(), today = new Date(2026, 10, 9, 12), dates: string[] = [];
    for (let index = 120; index >= 1; index--) {
      const date = new Date(today); date.setDate(date.getDate() - index); dates.push(localReadingDayKey(date));
    }
    const days = Object.fromEntries(dates.map((date, index) => [date, index + 1]));
    const changes = dates.map((date, index) => ({ date, minutes: index + 1 }));
    const data: LocalReadingStatsData = { schemaVersion: 2, workspaceKey: "workspace-1", deviceScope: "device-1", epoch: 0, revision: 0,
      days, goal: { currentGoalMinutes: 120, revision: 119, changes } };
    f.setStored(data);
    await f.active();
    expect((await f.stats.saveGoal(45, f.stats.snapshot().goalEdit!)).status).toBe("saved");
    f.read(5); expect(await f.stats.flush()).toBe(true);
    expect(Object.keys(f.stats.snapshot().data!.days)).toHaveLength(121);
    expect(f.stats.snapshot().data?.goal?.changes).toHaveLength(121);
    expect(validateLocalReadingStats(f.stored(), "different-workspace")).toBeNull();
    expect(validateLocalReadingStats({ ...f.stats.snapshot().data!, days: { "2026-02-30": 5 } }, "workspace-1")).toBeNull();
    const persisted = f.stored(); await f.stats.dispose();
    const restarted = createLocalReadingStats(f.options);
    expect((await restarted.initialize()).data).toEqual(persisted);
    expect(Object.keys(restarted.snapshot().data!.days)).toHaveLength(121);
    expect(restarted.snapshot().data?.goal?.changes).toHaveLength(121);
    await restarted.dispose();
  });

  it("rejects same-epoch day or goal-history deletion instead of overwriting the external state", async () => {
    const f = fixture(), old = "2026-08-01", recent = "2026-11-08";
    f.setStored({ schemaVersion: 2, workspaceKey: "workspace-1", deviceScope: "device-1", epoch: 2, revision: 4,
      days: { [old]: 50, [recent]: 60 },
      goal: { currentGoalMinutes: 45, revision: 1, changes: [{ date: old, minutes: 30 }, { date: recent, minutes: 45 }] } });
    await f.stats.initialize();
    const before = f.stored() as Extract<LocalReadingStatsData, { schemaVersion: 2 }>;
    const external: Extract<LocalReadingStatsData, { schemaVersion: 2 }> = { ...before, revision: before.revision + 1, days: { [recent]: 60 },
      goal: { currentGoalMinutes: 60, revision: 2, changes: [{ date: recent, minutes: 60 }] } };
    f.setStored(external);
    expect(await f.stats.saveGoal(60, f.stats.snapshot().goalEdit!)).toMatchObject({ status: "failed", view: {
      status: "ready", error: expect.stringContaining("changed outside their owner"), data: { epoch: 2, days: before.days, goal: before.goal },
    } });
    expect(f.store.save).not.toHaveBeenCalled(); expect(f.stored()).toEqual(external);
    await f.stats.dispose();
  });
});

describe("guarded local reading goal persistence", () => {
  const legacy = (days: Record<string, number> = {}): LocalReadingStatsData => ({ schemaVersion: 1,
    workspaceKey: "workspace-1", deviceScope: "device-1", epoch: 0, revision: 0, days });
  const goalOf = (f: ReturnType<typeof fixture>) => (f.stored() as LocalReadingStatsData).goal!;
  const editOf = (f: ReturnType<typeof fixture>) => f.stats.snapshot().goalEdit!;

  it("L01 initializes known missing targets before publishing ready, retaining today and not backfilling yesterday", async () => {
    const f = fixture(new Date(2026, 11, 1, 10).getTime());
    const days = { "2026-11-30": 2040, "2026-12-01": 1560 };
    f.setStored(legacy(days));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.store.save.mockImplementationOnce(async value => { await gate; f.setStored(value); });
    const startup = f.stats.initialize();
    await vi.waitFor(() => expect(f.store.save).toHaveBeenCalledOnce());
    expect(f.stats.snapshot()).toMatchObject({ status: "loading", data: null, goalEdit: null });
    release();
    expect(await startup).toMatchObject({ status: "ready", today: "2026-12-01", unsaved: false, data: {
      schemaVersion: 2, days, goal: { currentGoalMinutes: 30, changes: [{ date: "2026-12-01", minutes: 30 }] },
    } });
    const bytes = f.stored(); await f.stats.dispose();
    const cold = createLocalReadingStats(f.options);
    expect((await cold.initialize()).data).toEqual(bytes);
    expect(f.store.save).toHaveBeenCalledOnce(); await cold.dispose();
  });

  it("L01 does not announce a default until a failed initialization has a confirmed retry", async () => {
    const f = fixture(); f.setStored(legacy({ "2026-11-09": 1560 }));
    f.store.save.mockImplementationOnce(async value => {
      f.setStored(value);
      f.store.load.mockRejectedValueOnce(new Error("Readback failed")).mockRejectedValueOnce(new Error("Read still failed"));
    });
    expect(await f.stats.initialize()).toMatchObject({ status: "unavailable", data: null, goalEdit: null });
    expect(await f.stats.initialize()).toMatchObject({ status: "ready", unsaved: false,
      data: { days: { "2026-11-09": 1560 }, goal: { currentGoalMinutes: 30 } } });
    expect(f.store.save).toHaveBeenCalledOnce(); await f.stats.dispose();
  });

  it("L02 rejects unreadable or unknown goal data without replacing it with defaults", async () => {
    const variants = [undefined, null, { currentGoalMinutes: 15, changes: [{ date: "2026-11-09", minutes: 15 }] },
      { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-02-30", minutes: 30 }] },
      { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-11-09", minutes: 30 }, { date: "2026-11-09", minutes: 30 }] },
      { currentGoalMinutes: 15, revision: 0, changes: [{ date: "2026-11-09", minutes: 30 }] }];
    for (const goal of variants) {
      const f = fixture(), stored = { ...legacy({ "2026-11-09": 1560 }), schemaVersion: 2, goal };
      f.setStored(stored);
      expect(await f.stats.initialize()).toMatchObject({ status: "unavailable", data: null, goalEdit: null });
      expect(f.store.save).not.toHaveBeenCalled(); expect(f.stored()).toEqual(stored); await f.stats.dispose();
    }
    const failed = fixture(); failed.setStored(legacy({ "2026-11-09": 1560 }));
    failed.store.load.mockRejectedValueOnce(new Error("Statistics read failed"));
    expect(await failed.stats.initialize()).toMatchObject({ status: "unavailable", data: null, error: "Statistics read failed" });
    expect(failed.store.save).not.toHaveBeenCalled();
    expect(await failed.stats.initialize()).toMatchObject({ status: "ready", data: { days: { "2026-11-09": 1560 } } });
    await failed.stats.dispose();
  });

  it("L02 fails closed on a host null caused by corrupt bytes without confusing another Vault with this Vault", async () => {
    const keys = localReadingStatsKeys("workspace-1"), physical = `target-profile-${keys.data}`;
    const failure = nativeLocalStorage([[physical, "{broken"]], "target-profile");
    const store = createObsidianLocalReadingStatsStore(failure.app, "workspace-1", supportedHost);
    localStorage.setItem(physical, "{broken");
    try {
      const f = fixture(), stats = createLocalReadingStats({ ...f.options, store });
      expect(await stats.initialize()).toMatchObject({ status: "unavailable", data: null });
      expect(failure.app.saveLocalStorage).not.toHaveBeenCalled(); expect(localStorage.getItem(physical)).toBe("{broken");
      await stats.dispose();
      const other = nativeLocalStorage([], "other-profile");
      const otherStore = createObsidianLocalReadingStatsStore(other.app, "workspace-1", supportedHost);
      const otherStats = createLocalReadingStats({ ...f.options, store: otherStore });
      expect((await otherStats.initialize()).data?.goal?.currentGoalMinutes).toBe(30);
      expect(localStorage.getItem(physical)).toBe("{broken");
      await otherStats.dispose();
      const unidentifiedApp = { loadLocalStorage: vi.fn(() => null), saveLocalStorage: vi.fn() };
      const unidentified = createLocalReadingStats({ ...f.options,
        store: createObsidianLocalReadingStatsStore(unidentifiedApp, "workspace-1", supportedHost) });
      expect(await unidentified.initialize()).toMatchObject({ status: "unavailable", data: null, error: expect.stringContaining("Cannot verify") });
      expect(unidentifiedApp.saveLocalStorage).not.toHaveBeenCalled(); await unidentified.dispose();
    } finally { localStorage.removeItem(physical); }
  });

  it("L02 pauses a live writer on an unknown aggregate and verifies storage before retrying, without losing trusted time", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    const edit = editOf(f), previous = f.stored() as LocalReadingStatsData;
    f.read(5);
    const unknown = { ...previous, schemaVersion: 99 };
    f.setStored(unknown);
    expect(await f.stats.saveGoal(45, edit)).toMatchObject({ status: "failed", view: {
      status: "unavailable", recording: false, data: null, goalEdit: null, error: expect.stringContaining("invalid"),
    } });
    f.read(15);
    expect(await f.stats.setEnabled(true)).toBe(false); expect(await f.stats.flush()).toBe(false);
    expect(await f.stats.initialize()).toMatchObject({ status: "unavailable", data: null, error: expect.stringContaining("invalid") });
    expect(f.store.saveEnabled).not.toHaveBeenCalled(); expect(f.store.save).toHaveBeenCalledTimes(2); expect(f.stored()).toEqual(unknown);
    const repaired = { ...previous, revision: previous.revision + 10, days: { "2026-11-09": 20 } };
    f.setStored(repaired);
    expect(await f.stats.initialize()).toMatchObject({ status: "ready", unsaved: true, data: { days: { "2026-11-09": 25 } } });
    expect(f.stored()).toEqual(repaired);
    expect((await f.stats.saveGoal(45, edit)).status).toBe("saved");
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 25 }, goal: { currentGoalMinutes: 45 } }); await f.stats.dispose();
  });

  it("L02/L18 keeps trusted counters visible on I/O failure, but a clean retry still has to read storage", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    f.store.load.mockRejectedValue(new Error("Read temporarily unavailable"));
    expect(await f.stats.saveGoal(45, editOf(f))).toMatchObject({ status: "failed", view: {
      status: "ready", data: { days: { "2026-11-09": 10 } }, error: "Read temporarily unavailable",
    } });
    expect(await f.stats.setEnabled(true)).toBe(false); expect(await f.stats.flush()).toBe(false);
    expect(f.stats.snapshot().error).toBe("Read temporarily unavailable"); expect(f.store.saveEnabled).not.toHaveBeenCalled();
    f.read(5);
    expect(f.stats.snapshot()).toMatchObject({ status: "ready", unsaved: true, data: { days: { "2026-11-09": 15 } } });
    f.store.load.mockImplementation(async () => f.stored());
    expect(await f.stats.setEnabled(true)).toBe(true); expect(await f.stats.flush()).toBe(true);
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 15 }, goal: { currentGoalMinutes: 30 } }); await f.stats.dispose();
  });

  it("L02 does not interpret bad preference bytes or unverified preference absence as enabled", async () => {
    const keys = localReadingStatsKeys("workspace-1"), profile = "preference-profile", physical = `${profile}-${keys.enabled}`;
    const history: [string, string] = [`${profile}-${keys.data}`, JSON.stringify(legacy({ "2026-11-09": 90 }))];
    const native = nativeLocalStorage([history, [physical, "{broken"]], profile), f = fixture();
    localStorage.setItem(physical, "{broken");
    try {
      const corrupt = createLocalReadingStats({ ...f.options, store: createObsidianLocalReadingStatsStore(native.app, "workspace-1", supportedHost) });
      expect(await corrupt.initialize()).toMatchObject({ status: "unavailable", recording: false, data: null });
      expect(await corrupt.setEnabled(true)).toBe(false); expect(native.app.saveLocalStorage).not.toHaveBeenCalled();
      expect(localStorage.getItem(physical)).toBe("{broken"); expect(new Map(native.snapshot()).get(physical)).toBe("{broken");
      await corrupt.dispose(); localStorage.removeItem(physical);
      const { appId: _unavailable, ...unidentified } = nativeLocalStorage([history], profile).app;
      const missing = createLocalReadingStats({ ...f.options, store: createObsidianLocalReadingStatsStore(unidentified, "workspace-1", supportedHost) });
      expect(await missing.initialize()).toMatchObject({ status: "unavailable", recording: false, data: null, error: expect.stringContaining("Cannot verify") });
      expect(unidentified.saveLocalStorage).not.toHaveBeenCalled(); await missing.dispose();
    } finally { localStorage.removeItem(physical); }
  });

  it("L06 updates a single daily entry, leaves earlier basis intact, and does not write a no-op", async () => {
    const f = fixture(new Date(2026, 11, 1, 10).getTime());
    f.setStored({ ...legacy(), schemaVersion: 2, goal: { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-11-30", minutes: 30 }] } });
    await f.stats.initialize();
    expect((await f.stats.saveGoal(30, editOf(f))).status).toBe("saved"); expect(f.store.save).not.toHaveBeenCalled();
    for (const value of [45, 20]) expect((await f.stats.saveGoal(value, editOf(f))).status).toBe("saved");
    expect(goalOf(f)).toEqual({ currentGoalMinutes: 20, revision: 2,
      changes: [{ date: "2026-11-30", minutes: 30 }, { date: "2026-12-01", minutes: 20 }] });
    expect(f.store.save).toHaveBeenCalledTimes(2); await f.stats.dispose();
  });

  it("L10 uses the actual commit date, including a midnight during the pre-write read", async () => {
    const f = fixture(new Date(2026, 10, 29, 23, 59, 57).getTime());
    await f.active();
    const edit = editOf(f), original = f.stats.snapshot();
    f.store.load.mockImplementationOnce(async () => { f.advance(5); return f.stored(); });
    const result = await f.stats.saveGoal(45, edit);
    expect(original.today).toBe("2026-11-29");
    expect(result).toMatchObject({ status: "saved", view: { today: "2026-11-30", data: { days: { "2026-11-29": 3, "2026-11-30": 2 } } } });
    expect(goalOf(f).changes).toEqual([{ date: "2026-11-29", minutes: 30 }, { date: "2026-11-30", minutes: 45 }]);
    await f.stats.dispose();
  });

  it("L10 refuses to backdate a goal change after a wall clock rollback", async () => {
    const f = fixture(new Date(2026, 11, 1, 10).getTime()); await f.stats.initialize();
    const edit = editOf(f), before = f.stored(); f.shiftWall(-86_400);
    expect(await f.stats.saveGoal(45, edit)).toMatchObject({ status: "failed", view: { today: "2026-11-30" } });
    expect(f.stored()).toEqual(before); expect(f.store.save).toHaveBeenCalledOnce(); await f.stats.dispose();
  });

  it("L11 tolerates definite write failure and a committed write with unavailable readback without duplicating either change or time", async () => {
    const f = fixture(); await f.active(); f.read(10);
    const edit = editOf(f);
    f.store.save.mockRejectedValueOnce(new Error("Disk full"));
    expect(await f.stats.saveGoal(45, edit)).toMatchObject({ status: "failed", view: { status: "ready", unsaved: true,
      data: { days: { "2026-11-09": 10 }, goal: { currentGoalMinutes: 30 } } } });
    f.store.save.mockImplementationOnce(async value => {
      f.setStored(value);
      f.store.load.mockRejectedValueOnce(new Error("Readback failed")).mockRejectedValueOnce(new Error("Independent read failed"));
    });
    expect(await f.stats.saveGoal(45, edit)).toMatchObject({ status: "failed", view: { status: "unavailable", data: null } });
    expect(f.store.save).toHaveBeenCalledTimes(3); // initialization, rejected write, committed write
    expect((await f.stats.initialize()).data?.goal?.currentGoalMinutes).toBe(45); // The UI may use an explicit read retry first.
    expect((await f.stats.saveGoal(45, edit)).status).toBe("saved");
    expect(f.store.save).toHaveBeenCalledTimes(3); expect(goalOf(f).changes).toEqual([{ date: "2026-11-09", minutes: 45 }]);
    expect((f.stored() as LocalReadingStatsData).days).toEqual({ "2026-11-09": 10 }); await f.stats.dispose();
  });

  it("L12 refuses an edit token after owner retirement and never applies it to a different workspace", async () => {
    const a = fixture(), b = fixture(); await a.stats.initialize();
    const edit = editOf(a), beforeA = a.stored();
    await a.stats.dispose();
    const next = createLocalReadingStats({ ...b.options, workspaceKey: "workspace-2" });
    await next.initialize();
    const beforeB = b.stored();
    expect((await next.saveGoal(45, edit)).status).toBe("stale-owner");
    expect((await a.stats.saveGoal(45, edit)).status).toBe("stale-owner");
    expect(a.stored()).toEqual(beforeA); expect(b.stored()).toEqual(beforeB);
    expect(a.store.save).toHaveBeenCalledOnce(); expect(b.store.save).toHaveBeenCalledOnce();
    const sameWorkspaceReplacement = createLocalReadingStats(a.options); await sameWorkspaceReplacement.initialize();
    expect((await sameWorkspaceReplacement.saveGoal(45, edit)).status).toBe("stale-owner");
    await sameWorkspaceReplacement.dispose(); await next.dispose();
  });

  it("L12 drains a dispatched goal write at owner retirement, then rejects the old token at the new owner", async () => {
    const a = fixture(); await a.stats.initialize(); const edit = editOf(a);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    a.store.save.mockImplementationOnce(async value => { await gate; a.setStored(value); });
    const saving = a.stats.saveGoal(45, edit);
    await vi.waitFor(() => expect(a.store.save).toHaveBeenCalledTimes(2));
    let retired = false;
    const retirement = a.stats.dispose().then(saved => { retired = true; return saved; });
    await Promise.resolve(); expect(retired).toBe(false);
    release(); expect((await saving).status).toBe("saved"); expect(await retirement).toBe(true);
    const sameWorkspaceReplacement = createLocalReadingStats(a.options);
    expect((await sameWorkspaceReplacement.initialize()).data?.goal?.currentGoalMinutes).toBe(45);
    expect((await sameWorkspaceReplacement.saveGoal(90, edit)).status).toBe("stale-owner");
    expect(goalOf(a).currentGoalMinutes).toBe(45); await sameWorkspaceReplacement.dispose();
  });

  it("L13 merges checkpoints both ahead of and behind an in-flight goal write", async () => {
    const f = fixture(); await f.active(); const edit = editOf(f);
    f.read(10); const before = f.stats.flush(); expect(await before).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.store.save.mockImplementationOnce(async value => { await gate; f.setStored(value); });
    const saving = f.stats.saveGoal(45, edit);
    await vi.waitFor(() => expect(f.store.save).toHaveBeenCalledTimes(3));
    f.read(5); const after = f.stats.flush(); release();
    expect((await saving).status).toBe("saved"); expect(await after).toBe(true);
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 15 }, goal: { currentGoalMinutes: 45, revision: 1 } });
    const coldBytes = f.stored(); await f.stats.dispose();
    const cold = createLocalReadingStats(f.options); expect((await cold.initialize()).data).toEqual(coldBytes);
    cold.setReader(reader); f.advance(5, false); cold.tick(); expect(cold.snapshot().unsaved).toBe(true);
    expect(await cold.flush()).toBe(true);
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 20 }, goal: { currentGoalMinutes: 45, revision: 1 } });
    await cold.dispose();
  });

  it.each([true, false])("L14 serializes goal-save/clear ordering (goal first: %s) and fences the old draft/checkpoint", async goalFirst => {
    const f = fixture(new Date(2026, 10, 9, 23, 59, 47).getTime()); await f.active();
    f.read(10);
    expect((await f.stats.saveGoal(40, editOf(f))).status).toBe("saved");
    const edit = editOf(f);
    f.advance(5); // clear must rebuild the basis on 11/10, not on the former effective date
    const first = goalFirst ? f.stats.saveGoal(45, edit) : f.stats.clear();
    const second = goalFirst ? f.stats.clear() : f.stats.saveGoal(45, edit);
    const oldCheckpoint = f.stats.flush();
    expect(await first).toEqual(goalFirst ? expect.objectContaining({ status: "saved" }) : true);
    expect(await second).toEqual(goalFirst ? true : expect.objectContaining({ status: "conflict", view: expect.objectContaining({ goalEdit: expect.any(Object) }) }));
    expect(await oldCheckpoint).toBe(false);
    expect(f.stored()).toMatchObject({ epoch: 1, days: {}, goal: { currentGoalMinutes: goalFirst ? 45 : 40,
      changes: [{ date: "2026-11-10", minutes: goalFirst ? 45 : 40 }] } });
    await f.stats.dispose();
  });

  it("L14 discards ticks during a dispatched clear and does not carry its old anchor or checkpoint into the new epoch", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    let complete!: () => void;
    const gate = new Promise<void>(resolve => { complete = resolve; });
    f.store.save.mockImplementationOnce(async value => { await gate; f.setStored(value); });
    const clearing = f.stats.clear();
    await vi.waitFor(() => expect(f.store.save).toHaveBeenCalledTimes(3));
    f.read(5); const oldCheckpoint = f.stats.flush();
    f.advance(2, false); // Still before clear's confirmed boundary; even an unsettled anchor must not add it back.
    complete(); expect(await clearing).toBe(true); expect(await oldCheckpoint).toBe(false);
    expect(f.stats.snapshot()).toMatchObject({ unsaved: false, data: { epoch: 1 } });
    expect(f.stats.snapshot().data?.days).toEqual({});
    f.stats.tick(); expect(await f.stats.flush()).toBe(true);
    expect(f.stored()).toMatchObject({ epoch: 1 }); expect((f.stored() as LocalReadingStatsData).days).toEqual({});
    f.read(5); expect(await f.stats.flush()).toBe(true);
    expect(f.stored()).toMatchObject({ epoch: 1, days: { "2026-11-09": 5 } }); await f.stats.dispose();
  });

  it("L14 clear does not restart an expired reader activity window", async () => {
    const f = fixture(); await f.active(); f.read(305);
    expect(f.stats.snapshot().recording).toBe(false);
    expect(await f.stats.clear()).toBe(true);
    f.read(5); expect(f.stats.snapshot().data?.days).toEqual({});
    expect(f.stats.snapshot().recording).toBe(false);
    f.stats.activity(reader.readerId, reader.sessionId); f.read(5); expect(seconds(f)).toBe(5);
    await f.stats.dispose();
  });

  it.each([false, true])("L15 does not claim or replay an unconfirmed clear (committed: %s)", async committed => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    const before = f.stored();
    f.store.save.mockRejectedValueOnce(new Error("Clear save failed"));
    expect(await f.stats.clear()).toBe(false);
    expect(f.stats.snapshot()).toMatchObject({ status: "ready", data: before });
    f.store.save.mockImplementationOnce(async value => {
      if (committed) f.setStored(value);
      f.store.load.mockRejectedValueOnce(new Error("Readback failed")).mockRejectedValueOnce(new Error("Read still failed"));
    });
    expect(await f.stats.clear()).toBe(false);
    expect(f.stats.snapshot()).toMatchObject({ status: "unavailable", data: null });
    const writes = f.store.save.mock.calls.length;
    expect(await f.stats.clear()).toBe(false); // no automatic or ambiguous repeat
    const recovered = await f.stats.initialize();
    expect(recovered).toMatchObject({ status: "ready", data: committed ? { epoch: 1, days: {} } : before });
    expect(f.store.save).toHaveBeenCalledTimes(writes); await f.stats.dispose();
  });

  it("L16 keeps all old days and goal changes without extending the first target backwards", async () => {
    const f = fixture(new Date(2026, 11, 1, 10).getTime());
    f.setStored({ ...legacy({ "2026-09-02": 1200, "2026-09-03": 1500 }), schemaVersion: 2,
      goal: { currentGoalMinutes: 40, revision: 7, changes: [{ date: "2026-07-01", minutes: 10 },
        { date: "2026-08-01", minutes: 20 }, { date: "2026-10-15", minutes: 40 }] } });
    expect(await f.stats.initialize()).toMatchObject({ status: "ready", data: { days: { "2026-09-02": 1200, "2026-09-03": 1500 },
      goal: { revision: 7, changes: [{ date: "2026-07-01", minutes: 10 }, { date: "2026-08-01", minutes: 20 },
        { date: "2026-10-15", minutes: 40 }] } } });
    expect(goalOf(f).changes.filter(change => change.date <= "2026-09-03").at(-1)?.minutes).toBe(20);
    await f.stats.dispose();
    const newlyEnabled = fixture(new Date(2026, 11, 1, 10).getTime());
    newlyEnabled.setStored({ ...legacy({ "2026-09-03": 1500 }), schemaVersion: 2,
      goal: { currentGoalMinutes: 40, revision: 0, changes: [{ date: "2026-10-15", minutes: 40 }] } });
    await newlyEnabled.stats.initialize();
    expect(goalOf(newlyEnabled).changes.filter(change => change.date <= "2026-09-03")).toEqual([]);
    expect(newlyEnabled.stats.snapshot().data?.days).toEqual({ "2026-09-03": 1500 });
    expect(newlyEnabled.store.save).not.toHaveBeenCalled(); await newlyEnabled.stats.dispose();
  });

  it("L17 permits target read/write and clear while disabled, leaving the preference off and not recording", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.setEnabled(false)).toBe(true);
    const result = await f.stats.saveGoal(45, editOf(f)); f.read(60);
    expect(result).toMatchObject({ status: "saved", view: { enabled: false, recording: false, data: { days: { "2026-11-09": 10 } } } });
    expect(f.stats.snapshot().data?.days).toEqual({ "2026-11-09": 10 });
    expect(await f.stats.clear()).toBe(true); expect(await f.store.loadEnabled()).toBe(false);
    expect(f.stored()).toMatchObject({ days: {}, goal: { currentGoalMinutes: 45 } }); await f.stats.dispose();
  });

  it("L18 exposes unacknowledged time only in the live instance, not on cold load", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    f.read(5); f.store.save.mockRejectedValue(new Error("Disk full"));
    expect(await f.stats.flush()).toBe(false);
    expect(f.stats.snapshot()).toMatchObject({ status: "ready", unsaved: true, data: { days: { "2026-11-09": 15 } } });
    expect(await f.stats.dispose()).toBe(false);
    const cold = createLocalReadingStats(f.options);
    expect(await cold.initialize()).toMatchObject({ status: "ready", unsaved: false, data: { days: { "2026-11-09": 10 } } });
    await cold.dispose();
  });

  it("L19 merges verified newer seconds but refreshes a draft on a same-scope goal conflict, even after an ABA edit", async () => {
    const f = fixture(); await f.active(); f.read(10); expect(await f.stats.flush()).toBe(true);
    const secondsOnly = editOf(f), prior = f.stored() as LocalReadingStatsData;
    f.read(3);
    f.setStored({ ...prior, revision: prior.revision + 1, days: { "2026-11-09": 20 } });
    expect((await f.stats.saveGoal(45, secondsOnly)).status).toBe("saved");
    expect(f.stored()).toMatchObject({ days: { "2026-11-09": 23 } });
    const stale = editOf(f), base = f.stored() as LocalReadingStatsData, other = goalOf(f);
    f.setStored({ ...base, revision: base.revision + 2, goal: { ...other, revision: other.revision + 2 }, days: { "2026-11-09": 30 } });
    const writes = f.store.save.mock.calls.length;
    const conflict = await f.stats.saveGoal(60, stale);
    expect(conflict).toMatchObject({ status: "conflict", view: { data: { days: { "2026-11-09": 30 }, goal: { currentGoalMinutes: 45 } } } });
    expect(f.store.save).toHaveBeenCalledTimes(writes);
    expect((await f.stats.saveGoal(60, conflict.view.goalEdit!)).status).toBe("saved");
    const staleAfterRealEdit = editOf(f);
    expect((await f.stats.saveGoal(50, editOf(f))).status).toBe("saved");
    expect(await f.stats.saveGoal(90, staleAfterRealEdit)).toMatchObject({ status: "conflict",
      view: { data: { days: { "2026-11-09": 30 }, goal: { currentGoalMinutes: 50 } } } });
    expect(goalOf(f).currentGoalMinutes).toBe(50); await f.stats.dispose();
  });
});

describe("verified host local KV and exclusive ownership adapters", () => {
  it("persists OFF across fresh host/store/stats instances and resumes ON without counting the disabled interval", async () => {
    const host = nativeLocalStorage();
    const key = localReadingStatsKeys("workspace-1").enabled;
    host.app.saveLocalStorage(key, false);
    expect(host.app.loadLocalStorage(key)).toBeNull(); // The real host deletes a bare false.
    const f = fixture();
    const store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const first = createLocalReadingStats({ ...f.options, store });
    expect(await first.initialize()).toMatchObject({ status: "ready", enabled: true });
    first.setReader(reader); f.advance(10, false); first.tick();
    const disabled = await first.setEnabled(false), paused = first.snapshot();
    const preserved = paused.data!;
    expect(preserved.days).toEqual({ "2026-11-09": 10 });
    f.advance(60, false); first.tick(); expect(first.snapshot().data).toEqual(preserved);
    await first.dispose();

    // Only serialized persisted bytes cross the restart boundary; no old service or app is reused.
    const coldHost = nativeLocalStorage(JSON.parse(JSON.stringify(host.snapshot())));
    const coldStore = createObsidianLocalReadingStatsStore(coldHost.app, "workspace-1", supportedHost);
    const cold = createLocalReadingStats({ ...f.options, store: coldStore, ownership: lease(), newDeviceScope: () => "different-device" });
    expect(await cold.initialize()).toMatchObject({ status: "ready", enabled: false, unsaved: false, data: preserved });
    expect(disabled).toBe(true);
    expect(paused).toMatchObject({ enabled: false, recording: false, unsaved: false });
    expect(host.app.loadLocalStorage(key)).toEqual({ schemaVersion: 1, enabled: false });
    cold.setReader(reader); f.advance(60, false); cold.tick(); expect(cold.snapshot().data).toEqual(preserved);
    expect(await cold.setEnabled(true)).toBe(true);
    f.advance(5, false); cold.tick();
    expect(cold.snapshot().data?.days).toEqual({ "2026-11-09": 15 });
    expect(await cold.dispose()).toBe(true);
    const enabledHost = nativeLocalStorage(coldHost.snapshot());
    const enabledStore = createObsidianLocalReadingStatsStore(enabledHost.app, "workspace-1", supportedHost);
    expect(await enabledStore.loadEnabled()).toBe(true);
  });
  it.each([
    { wire: null, enabled: true },
    { wire: true, enabled: true },
    { wire: false, enabled: false },
    { wire: { schemaVersion: 1, enabled: false }, enabled: false },
    { wire: { schemaVersion: 1, enabled: true }, enabled: true },
  ])("keeps compatible preference $wire and existing totals when migrating the aggregate", async ({ wire, enabled }) => {
    const keys = localReadingStatsKeys("workspace-1");
    const data: LocalReadingStatsData = { schemaVersion: 1, workspaceKey: "workspace-1", deviceScope: "legacy-device", epoch: 2, revision: 4, days: { "2026-11-09": 90 } };
    // Legacy false may exist on a host that stores booleans verbatim; seed bytes rather than the deleting API.
    const bytes: [string, string][] = [[`profile-1-${keys.data}`, JSON.stringify(data)]];
    if (wire !== null) bytes.push([`profile-1-${keys.enabled}`, JSON.stringify(wire)]);
    const host = nativeLocalStorage(bytes);
    const f = fixture(), store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const stats = createLocalReadingStats({ ...f.options, store });
    expect(await stats.initialize()).toMatchObject({ status: "ready", enabled, unsaved: false,
      data: { ...data, schemaVersion: 2, revision: 5, goal: { currentGoalMinutes: 30, changes: [{ date: "2026-11-09", minutes: 30 }] } } });
    await stats.dispose();
    expect(host.app.saveLocalStorage).toHaveBeenCalledExactlyOnceWith(keys.data, expect.objectContaining({ schemaVersion: 2 }));
    expect(new Map(host.snapshot()).get(`profile-1-${keys.enabled}`)).toBe(new Map(bytes).get(`profile-1-${keys.enabled}`));
  });
  it.each([
    { schemaVersion: 2, enabled: false }, { schemaVersion: 1, enabled: "false" },
    { enabled: false }, { schemaVersion: 1 }, { schemaVersion: 1, enabled: false, extra: true },
    [false], "false", 0,
  ])("fails closed on malformed preference %j without overwriting storage", async wire => {
    const keys = localReadingStatsKeys("workspace-1");
    const host = nativeLocalStorage([[`profile-1-${keys.enabled}`, JSON.stringify(wire)]]), before = host.snapshot();
    const f = fixture(), store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const stats = createLocalReadingStats({ ...f.options, store });
    expect(await stats.initialize()).toMatchObject({ status: "unavailable", recording: false, error: "Stored local statistics preference is invalid" });
    await stats.dispose();
    expect(host.app.saveLocalStorage).not.toHaveBeenCalled(); expect(host.snapshot()).toEqual(before);
  });
  it("keeps preference writes isolated by workspace and host-local device storage", async () => {
    const host = nativeLocalStorage(), keys = localReadingStatsKeys("workspace-1");
    const store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const otherWorkspace = createObsidianLocalReadingStatsStore(host.app, "workspace-2", supportedHost);
    await store.saveEnabled(false);
    expect(await otherWorkspace.loadEnabled()).toBeNull();
    await otherWorkspace.saveEnabled(true);
    expect(await store.loadEnabled()).toBe(false); expect(await otherWorkspace.loadEnabled()).toBe(true);
    expect(host.snapshot().map(([key]) => key)).toEqual([`profile-1-${keys.enabled}`, `profile-1-${localReadingStatsKeys("workspace-2").enabled}`]);
    const otherDevice = createObsidianLocalReadingStatsStore(nativeLocalStorage().app, "workspace-1", supportedHost);
    const otherVault = createObsidianLocalReadingStatsStore(nativeLocalStorage(host.snapshot(), "profile-2").app, "workspace-1", supportedHost);
    expect(await otherDevice.loadEnabled()).toBeNull(); expect(await otherVault.loadEnabled()).toBeNull();
  });
  it("reports a silently dropped preference write and retries without clearing historical totals", async () => {
    const host = nativeLocalStorage(), f = fixture();
    const store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const stats = createLocalReadingStats({ ...f.options, store });
    await stats.initialize(); stats.setReader(reader); f.advance(10, false); stats.tick(); await stats.flush();
    await store.saveEnabled(true);
    host.app.saveLocalStorage.mockImplementationOnce(() => {});
    expect(await stats.setEnabled(false)).toBe(false);
    expect(stats.snapshot()).toMatchObject({ enabled: false, recording: false, unsaved: true, error: "Device-local statistics preference was not saved" });
    expect(await store.loadEnabled()).toBe(true);
    f.advance(10, false); stats.tick(); expect(stats.snapshot().data?.days).toEqual({ "2026-11-09": 10 });
    expect(await stats.setEnabled(false)).toBe(true);
    expect(stats.snapshot()).toMatchObject({ enabled: false, unsaved: false });
    expect(await store.loadEnabled()).toBe(false); await stats.dispose();
  });
  it("holds the disabled writer lease through retirement and prevents read-only preference writes", async () => {
    const host = nativeLocalStorage(), f = fixture();
    let held = false, retiring = false, retire!: () => void;
    const retirement = new Promise<void>(resolve => { retire = resolve; });
    const locks = { request: vi.fn(async (_name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      if (held) { await callback(null); return; }
      held = true;
      try { await callback({}); retiring = true; await retirement; } finally { held = false; }
    }) };
    const ownership = createWebLocksReadingStatsOwnership(locks as unknown as LockManager, "workspace-1");
    const store = createObsidianLocalReadingStatsStore(host.app, "workspace-1", supportedHost);
    const first = createLocalReadingStats({ ...f.options, store, ownership });
    const second = createLocalReadingStats({ ...f.options, store, ownership });
    await first.initialize(); await second.initialize();
    first.setReader(reader); f.advance(10, false); first.tick();
    expect(await first.setEnabled(false)).toBe(true); expect(held).toBe(true);
    const writes = host.app.saveLocalStorage.mock.calls.length;
    expect(await second.setEnabled(true)).toBe(false);
    expect(host.app.saveLocalStorage).toHaveBeenCalledTimes(writes); expect(await store.loadEnabled()).toBe(false);
    let closed = false;
    const closing = first.dispose().then(value => { closed = true; return value; });
    await vi.waitFor(() => expect(retiring).toBe(true));
    expect(closed).toBe(false); expect(held).toBe(true);
    retire(); expect(await closing).toBe(true); expect(held).toBe(false);
    expect(await second.initialize()).toMatchObject({ enabled: false, data: { days: { "2026-11-09": 10 } } });
    expect(second.snapshot().ownershipReason).toBeUndefined(); await second.dispose();
  });
  it("uses only the actual App localStorage APIs and verifies write/readback", async () => {
    const values = new Map<string, unknown>();
    const app = { loadLocalStorage: vi.fn((key: string) => values.get(key) ?? null),
      saveLocalStorage: vi.fn((key: string, value: unknown) => { values.set(key, value); }) };
    const requireApiVersion = vi.fn((version: string) => version === "1.8.7");
    const store = createObsidianLocalReadingStatsStore(app, "workspace-1", requireApiVersion);
    const value: LocalReadingStatsData = { schemaVersion: 1, workspaceKey: "workspace-1", deviceScope: "device-1", epoch: 0, revision: 1, days: { "2026-11-09": 90 } };
    await store.save(value); expect(await store.load()).toEqual(value);
    await store.saveEnabled(false); expect(await store.loadEnabled()).toBe(false);
    expect(requireApiVersion).toHaveBeenCalledWith("1.8.7");
    expect([...values.keys()]).toEqual([localReadingStatsKeys("workspace-1").data, localReadingStatsKeys("workspace-1").enabled]);
    app.saveLocalStorage.mockImplementation(() => {});
    await expect(store.save({ ...value, revision: 2 })).rejects.toThrow("not saved");
  });
  it("does not replace an unreadable statistics wire with absence at the host port", async () => {
    const unreadable = { schemaVersion: 999, days: {} };
    const app = { loadLocalStorage: vi.fn(() => unreadable), saveLocalStorage: vi.fn() };
    const store = createObsidianLocalReadingStatsStore(app, "workspace-1", version => version === "1.8.7");
    const result = await store.load();
    expect(result).toBe(unreadable);
    expect(app.loadLocalStorage).toHaveBeenCalledExactlyOnceWith(localReadingStatsKeys("workspace-1").data);
    expect(app.saveLocalStorage).not.toHaveBeenCalled();
  });
  it("fails closed without invoking KV when the SDK version guard is missing or rejects support", async () => {
    const app = { loadLocalStorage: vi.fn(() => null), saveLocalStorage: vi.fn() }, rejected = vi.fn((_version: string) => false);
    for (const guard of [undefined, rejected]) {
      const store = createObsidianLocalReadingStatsStore(app, "workspace-1", guard);
      await expect(store.load()).rejects.toThrow("does not provide device-local statistics storage");
      await expect(store.loadEnabled()).rejects.toThrow("does not provide device-local statistics storage");
      await expect(store.saveEnabled(true)).rejects.toThrow("does not provide device-local statistics storage");
    }
    expect(rejected).toHaveBeenCalledWith("1.8.7");
    expect(app.loadLocalStorage).not.toHaveBeenCalled(); expect(app.saveLocalStorage).not.toHaveBeenCalled();
  });
  it("rechecks the version before even reading optional KV properties on each operation", () => {
    const reads = vi.fn(() => "stored"), writes = vi.fn();
    const load = vi.fn(() => reads), save = vi.fn(() => writes);
    const app = { get loadLocalStorage() { return load(); }, get saveLocalStorage() { return save(); } };
    let supported = true;
    const storage = createVerifiedStatsLocalStorage(app, version => supported && version === "1.8.7");
    expect(storage.readLocal("key")).toBe("stored");
    load.mockClear(); save.mockClear(); supported = false;
    expect(() => storage.readLocal("key")).toThrow("1.8.7");
    expect(() => storage.writeLocal("key", false)).toThrow("1.8.7");
    expect(load).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });
  it("reports unavailable on older hosts before invoking either optional KV method", async () => {
    const read = vi.fn(() => null);
    const incomplete = { loadLocalStorage: read } as unknown as LocalReadingStatsApp;
    const store = createObsidianLocalReadingStatsStore(incomplete, "workspace-1", version => version === "1.8.7");
    await expect(store.load()).rejects.toThrow("does not provide device-local statistics storage");
    await expect(store.loadEnabled()).rejects.toThrow("does not provide device-local statistics storage");
    await expect(store.saveEnabled(true)).rejects.toThrow("does not provide device-local statistics storage");
    expect(read).not.toHaveBeenCalled();
    const empty = createObsidianLocalReadingStatsStore({} as LocalReadingStatsApp, "workspace-1", version => version === "1.8.7");
    await expect(empty.load()).rejects.toThrow("does not provide device-local statistics storage");
  });
  it.each([false, true])("normalizes non-Error lock failure to Error while preserving its cause (async=%s)", async asynchronous => {
    const cause = { code: "host-lock-failure" };
    const locks = { request: vi.fn(() => {
      if (asynchronous) return Promise.reject(cause);
      throw cause;
    }) } as unknown as LockManager;
    const ownership = createWebLocksReadingStatsOwnership(locks, "workspace-1");
    await expect(ownership.acquire()).rejects.toMatchObject({ name: "Error", message: "Statistics ownership failed", cause });
  });
  it("refuses recording when an exclusive cross-window primitive is unavailable", async () => {
    const f = fixture(undefined, createWebLocksReadingStatsOwnership(undefined, "workspace-1"));
    await f.active(); f.read(90);
    expect(f.stats.snapshot()).toMatchObject({ status: "unavailable", data: null, goalEdit: null,
      recording: false, ownershipReason: expect.stringContaining("ownership is unavailable") });
    expect(seconds(f)).toBe(0); expect(f.store.save).not.toHaveBeenCalled(); await f.stats.dispose();
  });
  it("holds a real lock request through writer lifetime and leaves a second instance read-only", async () => {
    let held = false;
    const locks = { request: vi.fn(async (_name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      if (held) { await callback(null); return; }
      held = true; try { await callback({}); } finally { held = false; }
    }) };
    const ownership = createWebLocksReadingStatsOwnership(locks as unknown as LockManager, "workspace-1");
    const first = fixture(undefined, ownership), second = createLocalReadingStats({ ...first.options, ownership });
    await first.active(); await second.initialize(); second.setReader(reader);
    first.read(10); second.tick(); expect(seconds(first)).toBe(10);
    expect(second.snapshot()).toMatchObject({ recording: false, ownershipReason: expect.stringContaining("another instance") });
    expect(locks.request.mock.calls[0][1]).toEqual({ mode: "exclusive", ifAvailable: true });
    const closed = first.stats.dispose();
    expect(first.stats.dispose()).toBe(closed);
    await closed; expect(held).toBe(false);
    await second.initialize();
    expect(second.snapshot().ownershipReason).toBeUndefined(); await second.dispose();
  });
});
