import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { LocalReadingStatsHost } from "../src/local-reading-stats-host";
import type { SharedReadingStatsView } from "../src/data/shared-reading-stats";
import { sharedReadingStatsHost } from "../src/shared-reading-stats-host";

const { service } = vi.hoisted(() => ({ service: vi.fn() }));
vi.mock("../src/data/shared-reading-stats", async original => ({ ...await original<typeof import("../src/data/shared-reading-stats")>(), createSharedReadingStats: service }));
afterEach(() => vi.useRealTimers());

describe("shared statistics host scheduling", () => {
  it("reads sharing evidence lazily and tears down hooks even before the predecessor is ready", async () => {
    let releaseReady!: () => void;
    const ready = new Promise<void>(resolve => { releaseReady = resolve; });
    const core = { initialize: vi.fn(), dispose: vi.fn(async () => {}) };
    service.mockReturnValue(core);
    const subscribe = vi.fn(() => vi.fn()), confirmedForSharing = vi.fn(() => null);
    const host = { ready, subscribe, stats: { confirmedForSharing, recordingEnabledForSync: true } } as unknown as LocalReadingStatsHost;
    const offref = vi.fn();
    const app = { vault: { on: vi.fn(() => ({})), offref } } as unknown as App;
    const session = sharedReadingStatsHost(app, host, "w", "reading", window, () => true, () => true);
    const wiring = service.mock.lastCall![0];
    expect(subscribe).toHaveBeenCalledOnce();
    expect(confirmedForSharing).not.toHaveBeenCalled();
    expect(wiring.readLocal()).toBeNull();
    expect(confirmedForSharing).toHaveBeenCalledOnce();
    await session.dispose();
    releaseReady();
    await ready;
    expect(core.initialize).not.toHaveBeenCalled();
    expect(core.dispose).toHaveBeenCalledOnce();
    expect(subscribe.mock.results[0].value).toHaveBeenCalledOnce();
    expect(offref).toHaveBeenCalledTimes(4);
    expect(wiring.readLocal()).toBeNull();
    expect(confirmedForSharing).toHaveBeenCalledOnce();
  });
  it("does not exchange in local-only mode; coalesces file events and confirmed checkpoints; fences late UI actions", async () => {
    vi.useFakeTimers();
    const state: SharedReadingStatsView = { status: "local", today: "2026-12-04", control: null, data: null, participantCount: 0,
      writable: true, cached: false, unsaved: false, goalEdit: null, isOwner: false };
    const handlers = new Map<string, (f: { path: string }) => void>(); const offref = vi.fn();
    const app = { vault: { on(event: string, cb: (f: { path: string }) => void) { handlers.set(event, cb); return {}; }, offref } } as unknown as App;
    let enabled = true;
    const core = { snapshot: () => state, initialize: async () => state, enableSync: vi.fn(async () => true), setPaused: vi.fn(async () => true), checkpoint: vi.fn(async () => true), refresh: vi.fn(async () => state), dispose: vi.fn(async () => true) };
    service.mockReturnValue(core);
    let notify!: (s: { today: string }) => void; const unsubscribe = vi.fn(), data = { epoch: 0, revision: 1, deviceScope: "my-device" };
    const recorder = { ready: Promise.resolve(), subscribe(cb: typeof notify) { notify = cb; return unsubscribe; }, stats: { get recordingEnabledForSync() { return enabled; }, confirmedForSharing: () => data } } as unknown as LocalReadingStatsHost;
    const session = sharedReadingStatsHost(app, recorder, "w", "reading", window, () => true, () => true);
    state.status = "loading"; expect(session.ui.snapshot().membership).toBe("unknown");
    state.status = "unavailable"; expect(session.ui.snapshot().membership).toBe("unknown");
    state.status = "local"; expect(session.ui.snapshot().membership).toBe("none");
    await vi.advanceTimersByTimeAsync(1000);
    notify(state); handlers.get("modify")!({ path: "reading/workspace/artifacts/ob-ebook-reading-stats/g/group.json" }); await vi.advanceTimersByTimeAsync(1000);
    expect(core.checkpoint).not.toHaveBeenCalled(); expect(core.refresh).not.toHaveBeenCalled();
    expect(core.enableSync).not.toHaveBeenCalled(); expect((await session.ui.setSyncEnabled(true)).status).toBe("saved");
    expect(core.enableSync).toHaveBeenCalledOnce();
    state.status = "active"; notify(state); notify(state); await vi.advanceTimersByTimeAsync(300);
    expect(core.checkpoint).toHaveBeenCalledTimes(1);
    notify(state); handlers.get("create")!({ path: "other/workspace/artifacts/ob-ebook-reading-stats/g/group.json" }); await vi.advanceTimersByTimeAsync(300);
    expect(core.refresh).not.toHaveBeenCalled();
    const f = { path: "reading/workspace/artifacts/ob-ebook-reading-stats/g/group.json" }; handlers.get("create")!(f); handlers.get("modify")!(f);
    await vi.advanceTimersByTimeAsync(300); expect(core.refresh).toHaveBeenCalledTimes(1);
    // Repeated notification at the same revision does not publish again, but an epoch reset does.
    data.epoch++; data.revision = 0; notify(state); await vi.advanceTimersByTimeAsync(300); expect(core.checkpoint).toHaveBeenCalledTimes(2);
    core.checkpoint.mockResolvedValueOnce(false); data.epoch++; notify(state); await vi.advanceTimersByTimeAsync(300);
    expect(session.ui.snapshot().unsaved).toBe(true);
    handlers.get("modify")!(f); await vi.advanceTimersByTimeAsync(300);
    expect(core.checkpoint).toHaveBeenCalledTimes(4); expect(session.ui.snapshot().unsaved).toBe(false);
    handlers.get("modify")!(f); enabled = false; notify(state); await vi.advanceTimersByTimeAsync(300);
    expect(core.refresh).toHaveBeenCalledTimes(1);
    expect((await session.ui.setSyncEnabled(true)).status).toBe("failed"); expect(core.setPaused).not.toHaveBeenCalled();
    enabled = true; state.control = { schemaVersion: 1, groupId: "existing", ownerDeviceId: "device", createdOn: state.today,
      revision: 0, goal: { changes: [{ date: state.today, minutes: 30 }], currentGoalMinutes: 30, revision: 0 } };
    expect((await session.ui.setSyncEnabled(false)).status).toBe("saved");
    expect(core.setPaused).toHaveBeenCalledWith(true, { groupId: "existing", membership: "active" });
    state.status = "paused"; expect((await session.ui.setSyncEnabled(true)).status).toBe("saved");
    expect(core.enableSync).toHaveBeenCalledTimes(2);
    await session.dispose(); await vi.advanceTimersByTimeAsync(300);
    expect(core.refresh).toHaveBeenCalledTimes(1); expect(unsubscribe).toHaveBeenCalledOnce(); expect(offref).toHaveBeenCalledTimes(4);
    expect((await session.ui.refresh()).status).toBe("stale-owner");
  });
});
