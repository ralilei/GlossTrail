import { describe, expect, it, vi } from "vitest";
import { AUTOMATIC_READING_STATS_GROUP_ID as AUTO, createSharedReadingStats, type SharedReadingStatsContribution, type SharedReadingStatsControl, type SharedReadingStatsEpochFence,
  type SharedReadingStatsLocalState, type SharedReadingStatsStore } from "../src/data/shared-reading-stats";
import { localReadingDayKey, type LocalReadingStatsData } from "../src/data/local-reading-stats";

const TODAY = "2026-12-04", YESTERDAY = "2026-12-03", OLDER = "2026-06-01", TOMORROW = "2026-12-05";
const copy = <T>(value: T): T => structuredClone(value);
const key = (group: string, device: string): string => `${group}/${device}`;
function exchange() {
  const controls = new Map<string, SharedReadingStatsControl>(), contributions = new Map<string, SharedReadingStatsContribution>();
  const fences = new Map<string, SharedReadingStatsEpochFence[]>();
  const proposals = new Map<string, SharedReadingStatsControl>(), autoGoals = new Map<string, SharedReadingStatsControl>();
  const currentAuto = (writerId: string) => autoGoals.get(writerId) ?? proposals.get(writerId) ?? null;
  const store = {
    automatic: {
      listGroupIds: vi.fn(async () => [...new Set([...controls.keys(), ...[...contributions.values()].map(lane => lane.groupId),
        ...(proposals.size || autoGoals.size ? [AUTO] : [])])]),
      listProposals: vi.fn(async (): Promise<{ writerId: string; value: unknown }[]> => [...proposals].map(([writerId, value]) => ({ writerId, value: copy(value) }))),
      writeProposal: vi.fn(async (value: SharedReadingStatsControl) => {
        expect(proposals.has(value.ownerDeviceId)).toBe(false); proposals.set(value.ownerDeviceId, copy(value));
      }),
    },
    listEpochFences: vi.fn(async (groupId: string) => copy(fences.get(groupId) ?? [])),
    readControl: vi.fn(async (groupId: string, writerId?: string) => copy(groupId === AUTO ? currentAuto(writerId!) : controls.get(groupId) ?? null)),
    writeControl: vi.fn(async (next: SharedReadingStatsControl, before: SharedReadingStatsControl | null) => {
      if (next.groupId === AUTO) {
        expect(currentAuto(next.ownerDeviceId)).toEqual(before); autoGoals.set(next.ownerDeviceId, copy(next));
      } else {
        expect(controls.get(next.groupId) ?? null).toEqual(before); controls.set(next.groupId, copy(next));
      }
    }),
    readContribution: vi.fn(async (groupId: string, deviceId: string) => copy(contributions.get(key(groupId, deviceId)) ?? null)),
    writeContribution: vi.fn(async (next: SharedReadingStatsContribution, before: SharedReadingStatsContribution | null) => {
      const id = key(next.groupId, next.deviceId);
      expect(contributions.get(id) ?? null).toEqual(before); contributions.set(id, copy(next));
    }),
    listContributions: vi.fn(async (groupId: string) => [...contributions.entries()].filter(([id]) => id.startsWith(`${groupId}/`))
      .map(([, lane]) => ({ deviceId: lane.deviceId, value: copy(lane) }))),
  } satisfies SharedReadingStatsStore;
  return { store, controls, contributions, fences, proposals, autoGoals };
}
function installation(store: SharedReadingStatsStore, name: string, days: Record<string, number> = {}, deviceScope = `source-${name}`) {
  let durable: SharedReadingStatsLocalState | null = null, counter = 0, locked = false;
  let date = TODAY;
  const local: LocalReadingStatsData = { schemaVersion: 2, workspaceKey: "workspace-shared", deviceScope, epoch: 0, revision: 0, days,
    goal: { currentGoalMinutes: 40, revision: 4, changes: [{ date: OLDER, minutes: 20 }, { date: YESTERDAY, minutes: 40 }] } };
  const release = vi.fn(async () => { locked = false; });
  const ownership = { acquire: vi.fn(async () => { if (locked) return null; locked = true; return release; }) };
  const port = {
    load: vi.fn(async () => copy(durable)),
    save: vi.fn(async value => { durable = copy(value); }),
  };
  const open = () => createSharedReadingStats({ workspaceKey: local.workspaceKey, store, ownership, localStore: port,
    readLocal: () => local, newId: () => `${name}-${++counter}`, now: () => new Date(`${date}T12:00:00`) });
  const stats = open();
  return { stats, local, ownership, port, release, open, moveTo(day: string) { date = day; }, loseCredentials() { durable = null; },
    buckets(days: Record<string, number>, clear = false) { local.days = days; if (clear) { local.epoch++; local.revision = 0; } else local.revision++; } };
}
async function group(a: ReturnType<typeof installation>, includeHistory = false): Promise<string> {
  expect(await a.stats.create({ includeHistory })).toBe(true);
  return a.stats.snapshot().control!.groupId;
}
function gate() {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  return { blocked, release };
}

describe("automatic shared reading statistics binding", () => {
  it("starts with only today, finds the same group online, and resumes without creating another identity", async () => {
    const { store, controls, proposals, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 20, [YESTERDAY]: 80, [TOMORROW]: 50 });
    const b = installation(store, "b", { [TODAY]: 30, [YESTERDAY]: 90 });
    expect((await a.stats.initialize()).status).toBe("local");
    expect(store.automatic.listGroupIds).not.toHaveBeenCalled();
    expect(await a.stats.enableSync()).toBe(true);
    expect(a.stats.snapshot()).toMatchObject({ status: "active", isOwner: true, participantCount: 1, data: { days: { [TODAY]: 20 } } });
    expect(await b.stats.enableSync()).toBe(true);
    expect(b.stats.snapshot()).toMatchObject({ control: { groupId: AUTO, ownerDeviceId: "a-1" }, isOwner: false, participantCount: 2 });
    expect(b.stats.snapshot().data?.days).toEqual({ [TODAY]: 50 });
    expect(proposals.size).toBe(1);
    expect(controls.size).toBe(0);
    const oldLane = copy(contributions.get(key(AUTO, b.local.deviceScope))!);
    expect(await b.stats.pause()).toBe(true);
    b.buckets({ [TODAY]: 75, [YESTERDAY]: 90 });
    const scans = store.automatic.listGroupIds.mock.calls.length;
    expect(await b.stats.enableSync()).toBe(true);
    expect(await b.stats.enableSync()).toBe(true);
    expect(store.automatic.listGroupIds).toHaveBeenCalledTimes(scans);
    expect(contributions.get(key(AUTO, b.local.deviceScope))).toEqual({ ...oldLane, revision: 1, days: { [TODAY]: 75 } });
    expect((await a.stats.refresh()).data?.days).toEqual({ [TODAY]: 95 });
    expect(store.automatic.writeProposal).toHaveBeenCalledTimes(1);
  });

  it("does not publish an automatic contribution until the elected control can be reread", async () => {
    const { store, proposals, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 20 });
    store.readControl.mockResolvedValueOnce(null);
    expect(await a.stats.enableSync()).toBe(false);
    expect(store.readControl).toHaveBeenCalledWith(AUTO, "a-1");
    expect(proposals.get("a-1")).toMatchObject({ groupId: AUTO, revision: 0 });
    expect(a.stats.snapshot()).toMatchObject({ status: "unavailable", control: null, data: null, unsaved: true });
    expect(store.writeContribution).not.toHaveBeenCalled();

    expect(await a.stats.retryPending()).toBe(true);
    expect(a.stats.snapshot()).toMatchObject({ status: "active", isOwner: true, unsaved: false });
    expect(contributions.get(key(AUTO, a.local.deviceScope))?.days).toEqual({ [TODAY]: 20 });
    expect(store.automatic.writeProposal).toHaveBeenCalledOnce();
    expect(store.writeContribution).toHaveBeenCalledOnce();
    await a.stats.dispose();
  });

  it("converges two independent offline opt-ins without migrating lanes, replaying old owner goals, or losing clear fences", async () => {
    const left = exchange(), right = exchange();
    const a = installation(left.store, "a", { [TODAY]: 20, [YESTERDAY]: 180 });
    const z = installation(right.store, "z", { [TODAY]: 30, [YESTERDAY]: 300 });
    expect(await Promise.all([a.stats.enableSync(), z.stats.enableSync()])).toEqual([true, true]);
    expect(a.stats.snapshot().control).toMatchObject({ groupId: AUTO, ownerDeviceId: "a-1" });
    expect(z.stats.snapshot().control).toMatchObject({ groupId: AUTO, ownerDeviceId: "z-1" });
    a.buckets({ [TODAY]: 40, [YESTERDAY]: 180 });
    expect(await a.stats.checkpoint()).toBe(true);
    const aLane = key(AUTO, a.local.deviceScope), zLane = key(AUTO, z.local.deviceScope);
    const immutableA = copy(left.proposals.get("a-1")!), immutableZ = copy(right.proposals.get("z-1")!);
    expect((await a.stats.saveGoal(45, a.stats.snapshot().goalEdit!)).status).toBe("saved");
    expect((await z.stats.saveGoal(55, z.stats.snapshot().goalEdit!)).status).toBe("saved");
    const staleGoal = z.stats.snapshot().goalEdit!;
    right.store.writeControl.mockRejectedValueOnce(new Error("local goal write failed"));
    expect((await z.stats.saveGoal(65, staleGoal)).status).toBe("failed");
    expect(z.stats.snapshot().unsaved).toBe(true);

    // Lanes may arrive independently of proposals; they already use the final group and lane IDs.
    left.contributions.set(zLane, copy(right.contributions.get(zLane)!));
    right.contributions.set(aLane, copy(left.contributions.get(aLane)!));
    expect((await a.stats.refresh()).data?.days).toEqual({ [TODAY]: 70 });
    expect(await z.stats.refresh()).toMatchObject({ unsaved: true, error: expect.stringContaining("awaiting confirmation") });
    // The other founder's proposal can arrive before that founder's goal edits.
    right.proposals.set("a-1", immutableA);
    expect((await z.stats.saveGoal(65, staleGoal)).status).toBe("stale-owner");
    expect(z.stats.snapshot()).toMatchObject({ isOwner: false, unsaved: false, data: { goal: { currentGoalMinutes: 40 } } });
    right.autoGoals.set("a-1", copy(left.autoGoals.get("a-1")!));
    left.proposals.set("z-1", immutableZ);
    left.autoGoals.set("z-1", copy(right.autoGoals.get("z-1")!));
    for (const device of [a, z]) {
      const view = await device.stats.refresh();
      expect(view).toMatchObject({ control: { groupId: AUTO, ownerDeviceId: "a-1", revision: 1 }, participantCount: 2 });
      expect(view.data?.days).toEqual({ [TODAY]: 70 });
      expect(view.data?.goal.currentGoalMinutes).toBe(45);
    }
    expect(right.store.writeControl).toHaveBeenCalledTimes(2);
    expect(left.store.writeContribution).toHaveBeenCalledTimes(2);
    expect(right.store.writeContribution).toHaveBeenCalledTimes(1);

    const delayed = copy(right.contributions.get(zLane)!);
    expect(await z.stats.clear()).toBe(true);
    const cleared = right.contributions.get(zLane)!;
    expect(cleared).toMatchObject({ epoch: 1, days: {}, writerId: delayed.writerId });
    left.fences.set(AUTO, [{ deviceId: cleared.deviceId, sourceId: cleared.sourceId, epoch: cleared.epoch }]);
    expect((await a.stats.refresh()).data?.days).toEqual({ [TODAY]: 40 });
    expect(await a.stats.dispose()).toBe(true);
    expect((await a.open().initialize()).data?.days).toEqual({ [TODAY]: 40 });

    // A temporarily absent winning proposal must not resurrect the former owner or its goal.
    expect(await z.stats.dispose()).toBe(true);
    right.proposals.delete("a-1");
    const restarted = z.open();
    expect(await restarted.initialize()).toMatchObject({ control: { ownerDeviceId: "a-1", revision: 1 }, isOwner: false,
      cached: true, goalEdit: null, data: { days: { [TODAY]: 40 }, goal: { currentGoalMinutes: 45 } } });
    right.proposals.set("a-1", immutableA);
    expect((await restarted.refresh()).error).toBeUndefined();
  });

  it("preserves the earlier founder's goal timeline when a later proposal has a smaller ID", async () => {
    const early = exchange(), late = exchange();
    const z = installation(early.store, "z", { [TODAY]: 20, [YESTERDAY]: 150 });
    const a = installation(late.store, "a", { [TODAY]: 100, [TOMORROW]: 30 });
    expect(await z.stats.enableSync()).toBe(true);
    z.moveTo(TOMORROW);
    a.moveTo(TOMORROW);
    expect(await a.stats.enableSync()).toBe(true);
    expect((await z.stats.saveGoal(45, z.stats.snapshot().goalEdit!)).status).toBe("saved");
    const winner = copy(early.proposals.get("z-1")!), loser = copy(late.proposals.get("a-1")!);
    late.proposals.set("z-1", winner);
    late.autoGoals.set("z-1", copy(early.autoGoals.get("z-1")!));
    early.proposals.set("a-1", loser);
    const aLane = key(AUTO, a.local.deviceScope), zLane = key(AUTO, z.local.deviceScope);
    early.contributions.set(aLane, copy(late.contributions.get(aLane)!));
    late.contributions.set(zLane, copy(early.contributions.get(zLane)!));
    for (const device of [z, a]) {
      const view = await device.stats.refresh();
      expect(view.control).toMatchObject({ ownerDeviceId: "z-1", createdOn: TODAY, revision: 1 });
      expect(view.data?.goal.changes).toEqual([{ date: TODAY, minutes: 40 }, { date: TOMORROW, minutes: 45 }]);
      expect(view.data?.days).toEqual({ [TODAY]: 20, [TOMORROW]: 30 });
    }
    // Losing proposal still has the smaller ID, but cannot take over when the earlier file is missing.
    late.proposals.delete("z-1");
    expect(await a.stats.refresh()).toMatchObject({ cached: true, control: { ownerDeviceId: "z-1" }, goalEdit: null });
  });

  it("retries the same proposal after lost readback and supersedes today's staged import if the recorder was cleared", async () => {
    const { store, proposals, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 40, [YESTERDAY]: 100 });
    const writeProposal = store.automatic.writeProposal.getMockImplementation()!;
    store.automatic.writeProposal.mockImplementationOnce(async proposal => {
      await writeProposal(proposal);
      store.automatic.listProposals.mockRejectedValueOnce(new Error("proposal readback disconnected"));
    });
    expect(await a.stats.enableSync()).toBe(false);
    expect(a.stats.snapshot()).toMatchObject({ status: "unavailable", unsaved: true });
    expect(contributions.size).toBe(0);
    expect(await a.stats.dispose()).toBe(true);
    a.moveTo(TOMORROW);
    a.buckets({ [TOMORROW]: 9 }, true);
    const restarted = a.open();
    expect(await restarted.enableSync()).toBe(true);
    expect(proposals.get("a-1")).toMatchObject({ createdOn: TODAY, revision: 0, ownerDeviceId: "a-1" });
    expect(store.automatic.writeProposal).toHaveBeenCalledTimes(1);
    expect(contributions.get(key(AUTO, a.local.deviceScope))).toMatchObject({ epoch: 1, days: { [TOMORROW]: 9 }, writerId: "a-1" });
    expect(restarted.snapshot().unsaved).toBe(false);
  });

  it("keeps a unique experimental group and refuses to select among multiple or incomplete groups", async () => {
    const { store, contributions, controls } = exchange();
    const a = installation(store, "a", { [TODAY]: 10 }), b = installation(store, "b", { [TODAY]: 20, [YESTERDAY]: 90 });
    const legacy = await group(a);
    expect(await b.stats.enableSync()).toBe(true);
    expect(b.stats.snapshot()).toMatchObject({ control: { groupId: legacy }, data: { days: { [TODAY]: 30 } } });
    expect(store.automatic.writeProposal).not.toHaveBeenCalled();
    const extra = installation(store, "extra");
    await group(extra);
    const c = installation(store, "c", { [TODAY]: 500 });
    expect(await c.stats.enableSync()).toBe(false);
    expect(c.stats.snapshot().error).toMatch(/Multiple/);
    expect(c.port.save).not.toHaveBeenCalled();
    expect(await b.stats.pause()).toBe(true);
    expect(await b.stats.enableSync()).toBe(true);
    expect(b.stats.snapshot().control?.groupId).toBe(legacy);
    expect(contributions.size).toBe(3);
    controls.clear(); // A directory can arrive with a lane but without its control file.
    store.automatic.listGroupIds.mockResolvedValueOnce([legacy]);
    expect(await c.stats.enableSync()).toBe(false);
    expect(c.stats.snapshot().error).toMatch(/not available yet/);
    expect(c.port.save).not.toHaveBeenCalled();
    expect(store.automatic.writeProposal).not.toHaveBeenCalled();
  });

  it("will not guess between a legacy and an automatic group or accept unverifiable discovery", async () => {
    const { store } = exchange();
    const a = installation(store, "a"), b = installation(store, "b"), c = installation(store, "c");
    expect(await a.stats.enableSync()).toBe(true);
    const legacy = await group(b);
    expect(await c.stats.enableSync()).toBe(false);
    expect(c.stats.snapshot().error).toMatch(/Multiple/);
    expect(c.port.save).not.toHaveBeenCalled();
    store.automatic.listGroupIds.mockResolvedValueOnce([legacy]);
    store.automatic.listProposals.mockResolvedValueOnce([{ writerId: "different-writer", value: a.stats.snapshot().control }]);
    expect(await c.stats.enableSync()).toBe(false);
    expect(c.stats.snapshot().error).toMatch(/proposal could not be verified/);
    expect(c.port.save).not.toHaveBeenCalled();
    expect(store.writeContribution).toHaveBeenCalledTimes(2);
  });
});

describe("shared reading statistics", () => {
  it("joins the exact group, defaults to today, imports all history only with consent, and starts the shared goal on creation day", async () => {
    const { store } = exchange();
    const a = installation(store, "a", { [TODAY]: 20, [YESTERDAY]: 80, [OLDER]: 90, [TOMORROW]: 5 });
    const b = installation(store, "b", { [TODAY]: 40, [YESTERDAY]: 100, [OLDER]: 80 });
    const groupId = await group(a);
    expect(a.stats.snapshot().data).toEqual({ days: { [TODAY]: 20 }, goal: { currentGoalMinutes: 40, revision: 0,
      changes: [{ date: TODAY, minutes: 40 }] } });
    store.readControl.mockResolvedValueOnce(a.stats.snapshot().control);
    expect(await b.stats.join({ groupId: "wrong-id", includeHistory: true })).toBe(false);
    expect(b.port.save).not.toHaveBeenCalled();
    expect(await b.stats.join({ groupId, includeHistory: true })).toBe(true);
    expect(b.stats.snapshot().data?.days).toEqual({ [OLDER]: 80, [TODAY]: 60, [YESTERDAY]: 100 });
    const c = installation(store, "c", { [TODAY]: 10, [YESTERDAY]: 300 });
    expect(await c.stats.join({ groupId })).toBe(true);
    expect(c.stats.snapshot().data?.days).toEqual({ [OLDER]: 80, [TODAY]: 70, [YESTERDAY]: 100 });
    const d = installation(store, "d", { [TODAY]: 3, [YESTERDAY]: 2, [OLDER]: 4, [TOMORROW]: 6 });
    await group(d, true);
    expect(d.stats.snapshot().data?.days).toEqual({ [OLDER]: 4, [TODAY]: 3, [YESTERDAY]: 2 });
    expect(d.stats.snapshot().data?.goal.changes).toEqual([{ date: TODAY, minutes: 40 }]);
  });

  it("keeps more than ninety shared days and one hundred goal changes through cached restart", async () => {
    const { store } = exchange(), historicalDays: Record<string, number> = {};
    const today = new Date(`${TODAY}T12:00:00`);
    for (let index = 1; index <= 120; index++) {
      const date = new Date(today); date.setDate(date.getDate() - index);
      historicalDays[localReadingDayKey(date)] = index;
    }
    const a = installation(store, "long-history", historicalDays);
    await group(a, true);
    expect(Object.keys(a.stats.snapshot().data!.days)).toHaveLength(120);
    expect(a.stats.snapshot().data?.days).toEqual(historicalDays);

    const goalDate = new Date(`${TODAY}T12:00:00`);
    for (let index = 1; index <= 100; index++) {
      goalDate.setDate(goalDate.getDate() + 1);
      a.moveTo(localReadingDayKey(goalDate));
      expect((await a.stats.saveGoal(40 + index, a.stats.snapshot().goalEdit!)).status).toBe("saved");
    }
    expect(a.stats.snapshot().control?.goal.changes).toHaveLength(101);
    expect(await a.stats.dispose()).toBe(true);

    const restarted = a.open(), view = await restarted.initialize();
    expect(view.data?.days).toEqual(historicalDays);
    expect(view.control?.goal.changes).toHaveLength(101);
    await restarted.dispose();
  });

  it("keeps a cross-device cache when a same-epoch lane omits old days", async () => {
    const { store, contributions } = exchange(), historicalDays: Record<string, number> = {};
    const today = new Date(`${TODAY}T12:00:00`);
    for (let index = 1; index <= 120; index++) {
      const date = new Date(today); date.setDate(date.getDate() - index);
      historicalDays[localReadingDayKey(date)] = index;
    }
    const a = installation(store, "history-source", historicalDays), b = installation(store, "cache-reader", { [TODAY]: 2 });
    const groupId = await group(a, true);
    expect(await b.stats.join({ groupId })).toBe(true);
    const id = key(groupId, a.local.deviceScope), prior = copy(contributions.get(id)!);
    contributions.set(id, { ...prior, revision: prior.revision + 1, days: { [TODAY]: 10 } });

    const view = await b.stats.refresh();
    expect(view).toMatchObject({ cached: true, error: expect.stringContaining("received revision") });
    expect(view.data?.days).toMatchObject(historicalDays);
    expect(Object.keys(view.data!.days)).toHaveLength(121);
  });

  it("sums absolute lane snapshots once even after transport replay and repeated checkpoints", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 40 });
    const b = installation(store, "b", { [TODAY]: 65 });
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    a.buckets({ [TODAY]: 70 });
    b.buckets({ [TODAY]: 75 });
    expect(await a.stats.checkpoint()).toBe(true);
    expect(await b.stats.checkpoint()).toBe(true);
    expect(await a.stats.checkpoint()).toBe(true);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(145);
    expect((await b.stats.refresh()).data?.days[TODAY]).toBe(145);
    expect(contributions.size).toBe(2);
    expect(store.writeContribution).toHaveBeenCalledTimes(4);
  });

  it("persists the inbox across cold restart, missing files and stale snapshots", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 20 }), b = installation(store, "b", { [TODAY]: 60 });
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    const id = key(groupId, b.local.deviceScope), stale = copy(contributions.get(id)!);
    b.buckets({ [TODAY]: 75 });
    expect(await b.stats.checkpoint()).toBe(true);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(95);
    expect(await a.stats.dispose()).toBe(true);
    contributions.delete(id);
    const reloaded = a.open();
    expect((await reloaded.initialize()).data?.days[TODAY]).toBe(95);
    contributions.set(id, stale);
    expect((await reloaded.refresh()).data?.days[TODAY]).toBe(95);
    store.listContributions.mockRejectedValueOnce(new Error("sync read unavailable"));
    expect(await reloaded.refresh()).toMatchObject({ data: { days: { [TODAY]: 95 } }, cached: true });
  });

  it("clears only the caller's lane, preserving the other device and never reviving a delayed previous epoch", async () => {
    const { store, contributions, controls } = exchange();
    const a = installation(store, "a", { [TODAY]: 20 }), b = installation(store, "b", { [TODAY]: 80 });
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    const id = key(groupId, b.local.deviceScope), stale = copy(contributions.get(id)!);
    const before = copy(controls.get(groupId));
    expect(await b.stats.clear()).toBe(true);
    expect(contributions.get(id)).toMatchObject({ epoch: 1, revision: 0, days: {}, withdrawn: false });
    expect(controls.get(groupId)).toEqual(before);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(20);
    contributions.set(id, stale);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(20);
    expect(await a.stats.dispose()).toBe(true);
    expect((await a.open().initialize()).data?.days[TODAY]).toBe(20);
    expect(b.stats.snapshot().data?.days[TODAY]).toBe(20);
  });

  it("fences even an empty old lane and publishes post-clear buckets first seen on a later day", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a");
    const groupId = await group(a);
    expect(await a.stats.pause()).toBe(true);
    a.buckets({ [TODAY]: 35, [TOMORROW]: 5 }, true);
    a.moveTo(TOMORROW);
    expect(await a.stats.resume()).toBe(true);
    expect(contributions.get(key(groupId, a.local.deviceScope))).toMatchObject({ epoch: 1, revision: 0,
      days: { [TODAY]: 35, [TOMORROW]: 5 } });
    expect(a.stats.snapshot().data?.days).toEqual({ [TODAY]: 35, [TOMORROW]: 5 });
  });

  it("does not exchange while paused and backfills the continued local recording on resume", async () => {
    const { store } = exchange();
    const a = installation(store, "a", { [TODAY]: 25 });
    await group(a);
    expect(await a.stats.pause()).toBe(true);
    const counts = [store.readControl.mock.calls.length, store.writeContribution.mock.calls.length, store.listContributions.mock.calls.length];
    a.buckets({ [TODAY]: 85 });
    expect(await a.stats.checkpoint()).toBe(true);
    expect((await a.stats.refresh()).status).toBe("paused");
    expect([store.readControl.mock.calls.length, store.writeContribution.mock.calls.length, store.listContributions.mock.calls.length]).toEqual(counts);
    expect(await a.stats.resume()).toBe(true);
    expect(a.stats.snapshot().data?.days[TODAY]).toBe(85);
  });

  it("withdraws using a durable source tombstone without clearing the local recorder or the group", async () => {
    const { store, contributions, controls } = exchange();
    const a = installation(store, "a", { [TODAY]: 12 }), b = installation(store, "b", { [TODAY]: 20 });
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    const id = key(groupId, b.local.deviceScope), stale = copy(contributions.get(id)!);
    expect(await b.stats.withdraw()).toBe(true);
    expect(b.stats.snapshot()).toMatchObject({ status: "local", data: null });
    expect(b.local.days).toEqual({ [TODAY]: 20 });
    expect(controls.has(groupId)).toBe(true);
    expect(contributions.get(id)).toMatchObject({ epoch: 1, revision: 0, days: {}, withdrawn: true });
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(12);
    expect(a.stats.snapshot().participantCount).toBe(1);
    contributions.set(id, stale);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(12);
  });

  it("restores without credentials into its own lane, neither importing nor withdrawing the original writer's history", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 80, [YESTERDAY]: 30 }), b = installation(store, "b");
    const groupId = await group(a, true);
    expect(await b.stats.join({ groupId })).toBe(true);
    const oldKey = key(groupId, a.local.deviceScope), original = copy(contributions.get(oldKey)!);
    const restored = installation(store, "restored", { [TODAY]: 80, [YESTERDAY]: 30 }, a.local.deviceScope);
    expect(await restored.stats.join({ groupId, includeHistory: true })).toBe(true);
    expect(restored.stats.snapshot()).toMatchObject({ isOwner: false, goalEdit: null, data: { days: { [TODAY]: 80, [YESTERDAY]: 30 } } });
    expect(contributions.size).toBe(3);
    expect(contributions.get(oldKey)).toEqual(original);
    const recoveryKey = key(groupId, "restored-1");
    expect(contributions.get(recoveryKey)).toMatchObject({ epoch: 0, sourceId: a.local.deviceScope, days: {} });
    restored.buckets({ [TODAY]: 115, [YESTERDAY]: 30 });
    a.buckets({ [TODAY]: 90, [YESTERDAY]: 30 });
    expect(await a.stats.checkpoint()).toBe(true);
    expect(await restored.stats.checkpoint()).toBe(true);
    expect((await b.stats.refresh()).data?.days).toEqual({ [TODAY]: 125, [YESTERDAY]: 30 });
    const latestOriginal = copy(contributions.get(oldKey)!);
    expect(await restored.stats.withdraw()).toBe(true);
    expect(contributions.get(recoveryKey)).toMatchObject({ withdrawn: true, epoch: 1 });
    expect(contributions.get(oldKey)).toEqual(latestOriginal);
    expect((await b.stats.refresh()).data?.days).toEqual({ [TODAY]: 90, [YESTERDAY]: 30 });
    a.loseCredentials();
    expect(await a.stats.checkpoint()).toBe(false);
    expect(a.stats.snapshot()).toMatchObject({ status: "unavailable", data: null });
  });

  it("retains a staged upload across failed readback and cold restart without reapplying a delta", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 20 });
    const groupId = await group(a);
    a.buckets({ [TODAY]: 60 });
    const read = store.readContribution.getMockImplementation()!;
    store.readContribution.mockImplementationOnce(read).mockRejectedValueOnce(new Error("readback disconnected"));
    expect(await a.stats.checkpoint()).toBe(false);
    expect(a.stats.snapshot()).toMatchObject({ unsaved: true, data: { days: { [TODAY]: 20 } } });
    expect(contributions.get(key(groupId, a.local.deviceScope))?.days[TODAY]).toBe(60);
    expect(await a.stats.dispose()).toBe(true);
    const restarted = a.open();
    expect((await restarted.initialize()).data?.days[TODAY]).toBe(60);
    expect(await restarted.checkpoint()).toBe(true);
    expect(restarted.snapshot().unsaved).toBe(false);
    expect(store.writeContribution).toHaveBeenCalledTimes(2);
  });

  it("does not receive the wrong bytes at a pending revision, so the exact candidate can later be confirmed", async () => {
    const { store, contributions } = exchange(), a = installation(store, "a", { [TODAY]: 20 });
    const groupId = await group(a), id = key(groupId, a.local.deviceScope);
    a.buckets({ [TODAY]: 50 });
    store.writeContribution.mockImplementationOnce(async next => { contributions.set(id, { ...next, days: { [TODAY]: 65 } }); });
    expect(await a.stats.checkpoint()).toBe(false);
    expect(await a.stats.refresh()).toMatchObject({ unsaved: true, error: expect.stringContaining("pending revision"), data: { days: { [TODAY]: 20 } } });
    expect(await a.stats.retryPending()).toBe(false);
    expect(store.writeContribution).toHaveBeenCalledTimes(2);
    contributions.set(id, copy(store.writeContribution.mock.calls[1][0]));
    expect(await a.stats.refresh()).toMatchObject({ unsaved: false, data: { days: { [TODAY]: 50 } } });
  });

  it("persists fence-only high water, hides cached older epochs, and never re-imports the source on recovery", async () => {
    const { store, contributions, fences } = exchange();
    const a = installation(store, "a", { [TODAY]: 80 }), b = installation(store, "b", { [TODAY]: 20 });
    const groupId = await group(a), id = key(groupId, a.local.deviceScope);
    expect(await b.stats.join({ groupId })).toBe(true);
    expect(b.stats.snapshot().data?.days[TODAY]).toBe(100);
    const fence = { deviceId: a.local.deviceScope, sourceId: a.local.deviceScope, epoch: 2 };
    fences.set(groupId, [fence]);
    store.listContributions.mockRejectedValueOnce(new Error("snapshot unavailable"));
    expect((await b.stats.refresh()).data?.days[TODAY]).toBe(20);
    expect(await b.stats.dispose()).toBe(true);
    fences.set(groupId, [{ ...fence, epoch: 1 }]);
    const reopened = b.open();
    expect((await reopened.initialize()).data?.days[TODAY]).toBe(20);
    fences.delete(groupId);
    expect((await reopened.refresh()).data?.days[TODAY]).toBe(20);
    contributions.delete(id);
    fences.set(groupId, [fence]);
    const restored = installation(store, "restored", { [TODAY]: 80, [YESTERDAY]: 50 }, a.local.deviceScope);
    expect(await restored.stats.join({ groupId, includeHistory: true })).toBe(true);
    expect(contributions.has(id)).toBe(false);
    const newId = key(groupId, "restored-1");
    expect(contributions.get(newId)).toMatchObject({ sourceId: a.local.deviceScope, days: {} });
    restored.buckets({ [TODAY]: 95, [YESTERDAY]: 50 });
    expect(await restored.stats.checkpoint()).toBe(true);
    expect(contributions.get(newId)?.days).toEqual({ [TODAY]: 15 });
  });

  it.each(["retry", "cold checkpoint", "resume"])("supersedes the old outbox before %s after an offline local clear", async mode => {
    const { store, contributions } = exchange(), a = installation(store, "a", { [TODAY]: 20 });
    const groupId = await group(a), id = key(groupId, a.local.deviceScope);
    const prior = copy(contributions.get(id)!);
    a.buckets({ [TODAY]: 80 });
    if (mode === "retry") store.writeContribution.mockRejectedValueOnce(new Error("offline"));
    else store.readContribution.mockResolvedValueOnce(prior).mockRejectedValueOnce(new Error("lost readback"));
    expect(await a.stats.checkpoint()).toBe(false);
    const canceled = copy(store.writeContribution.mock.calls[1][0]);
    if (mode === "resume") expect(await a.stats.pause()).toBe(true);
    a.buckets({ [TODAY]: 7, [TOMORROW]: 12 }, true);
    a.moveTo(TOMORROW);
    const writes = store.writeContribution.mock.calls.length;
    if (mode === "retry") expect(await a.stats.retryPending()).toBe(true);
    else if (mode === "resume") expect(await a.stats.resume()).toBe(true);
    else {
      expect(await a.stats.dispose()).toBe(true);
      const restarted = a.open();
      expect(await restarted.initialize()).toMatchObject({ unsaved: true, data: { days: { [TODAY]: 20 } } });
      expect(await restarted.checkpoint()).toBe(true);
    }
    expect(store.writeContribution).toHaveBeenCalledTimes(writes + 1);
    expect(store.writeContribution.mock.calls.at(-1)?.[1]).toEqual(mode === "retry" ? prior : canceled);
    expect(contributions.get(id)).toMatchObject({ epoch: 1, revision: 0, days: { [TODAY]: 7, [TOMORROW]: 12 } });
  });

  it("accepts a late superseded candidate only as the exact precondition, not a new receipt", async () => {
    const { store, contributions } = exchange(), a = installation(store, "a", { [TODAY]: 20 });
    const groupId = await group(a), id = key(groupId, a.local.deviceScope);
    a.buckets({ [TODAY]: 80 });
    store.writeContribution.mockRejectedValueOnce(new Error("offline"));
    expect(await a.stats.checkpoint()).toBe(false);
    const canceled = copy(store.writeContribution.mock.calls[1][0]);
    a.buckets({ [TODAY]: 9 }, true);
    store.writeContribution.mockRejectedValueOnce(new Error("still offline"));
    expect(await a.stats.retryPending()).toBe(false);
    contributions.set(id, { ...canceled, days: { [TODAY]: 81 } });
    expect(await a.stats.refresh()).toMatchObject({ unsaved: true, error: expect.stringContaining("superseded revision"), data: { days: { [TODAY]: 20 } } });
    expect(await a.stats.retryPending()).toBe(false);
    contributions.set(id, canceled);
    expect(await a.stats.refresh()).toMatchObject({ unsaved: true, data: { days: { [TODAY]: 20 } } });
    expect(await a.stats.retryPending()).toBe(true);
    expect(store.writeContribution.mock.calls.at(-1)?.[1]).toEqual(canceled);
    expect(contributions.get(id)).toMatchObject({ epoch: 1, revision: 0, days: { [TODAY]: 9 } });
  });

  it("repairs a proven rollback only from the original writer and can finish the pending absolute update", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 10 }), b = installation(store, "b");
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    const id = key(groupId, a.local.deviceScope), stale = copy(contributions.get(id)!);
    a.buckets({ [TODAY]: 40 });
    expect(await a.stats.checkpoint()).toBe(true);
    expect((await b.stats.refresh()).data?.days[TODAY]).toBe(40);
    contributions.set(id, stale);
    const writes = store.writeContribution.mock.calls.length;
    expect(await b.stats.retryPending()).toBe(true);
    expect(store.writeContribution).toHaveBeenCalledTimes(writes);
    expect(await a.stats.retryPending()).toBe(true);
    expect(contributions.get(id)).toMatchObject({ revision: 1, days: { [TODAY]: 40 } });
    contributions.set(id, stale);
    a.buckets({ [TODAY]: 70 });
    expect(await a.stats.checkpoint()).toBe(false);
    expect(a.stats.snapshot().unsaved).toBe(true);
    expect(await a.stats.retryPending()).toBe(true);
    expect(contributions.get(id)).toMatchObject({ revision: 2, days: { [TODAY]: 70 } });
    expect((await b.stats.refresh()).data?.days[TODAY]).toBe(70);
    const foreign = { ...stale, writerId: "foreign-writer" };
    contributions.set(id, foreign);
    await a.stats.retryPending();
    expect(contributions.get(id)).toEqual(foreign);
  });

  it("does not publish a clear before readback and never retries an already committed tombstone", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 25 });
    const groupId = await group(a);
    const read = store.readContribution.getMockImplementation()!;
    store.readContribution.mockImplementationOnce(read).mockImplementationOnce(read).mockRejectedValueOnce(new Error("readback disconnected"));
    expect(await a.stats.clear()).toBe(false);
    expect(a.stats.snapshot()).toMatchObject({ unsaved: true, data: { days: { [TODAY]: 25 } } });
    expect(contributions.get(key(groupId, a.local.deviceScope))).toMatchObject({ epoch: 1, revision: 0, days: {} });
    expect(await a.stats.dispose()).toBe(true);
    const restarted = a.open();
    expect(await restarted.initialize()).toMatchObject({ unsaved: false, data: { days: {} } });
    expect(await restarted.checkpoint()).toBe(true);
    expect(store.writeContribution).toHaveBeenCalledTimes(2);
  });

  it("ignores misidentified lanes and same-revision conflicting payloads without losing verified receipts", async () => {
    const { store, contributions } = exchange();
    const a = installation(store, "a", { [TODAY]: 10 }), b = installation(store, "b", { [TODAY]: 20 });
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(30);
    const id = key(groupId, b.local.deviceScope), old = copy(contributions.get(id)!);
    store.listContributions.mockResolvedValueOnce([
      { deviceId: "other-source", value: { ...old, days: { [TODAY]: 5000 } } },
      { deviceId: old.deviceId, value: { ...old, days: { [TODAY]: 8000 } } },
    ]);
    expect(await a.stats.refresh()).toMatchObject({ data: { days: { [TODAY]: 30 } }, cached: true, error: expect.any(String) });
    expect((await a.stats.refresh()).data?.days[TODAY]).toBe(30);
  });

  it("does not write the Vault if persisting the outbox fails or if the source binding was replaced", async () => {
    const { store } = exchange();
    const a = installation(store, "a", { [TODAY]: 8 });
    await group(a);
    a.buckets({ [TODAY]: 18 });
    a.port.save.mockResolvedValueOnce(undefined);
    expect(await a.stats.checkpoint()).toBe(false);
    expect(store.writeContribution).toHaveBeenCalledTimes(1);
    a.local.deviceScope = "foreign-source";
    expect(await a.stats.checkpoint()).toBe(false);
    expect(store.writeContribution).toHaveBeenCalledTimes(1);
  });

  it("single-writes goals, rejects stale owners and old edits, and recognizes an exact late commit without a second write", async () => {
    const { store } = exchange();
    const a = installation(store, "a"), b = installation(store, "b");
    const groupId = await group(a);
    expect(await b.stats.join({ groupId })).toBe(true);
    const edit = a.stats.snapshot().goalEdit!, stale = a.stats.snapshot().goalEdit!;
    expect((await b.stats.saveGoal(45, edit)).status).toBe("stale-owner");
    const read = store.readControl.getMockImplementation()!;
    store.readControl.mockImplementationOnce(read).mockImplementationOnce(read).mockRejectedValueOnce(new Error("late control readback"));
    expect((await a.stats.saveGoal(45, edit)).status).toBe("failed");
    expect(a.stats.snapshot()).toMatchObject({ unsaved: true, data: { goal: { currentGoalMinutes: 40 } } });
    expect((await a.stats.saveGoal(45, edit)).status).toBe("saved");
    expect((await a.stats.saveGoal(45, edit)).status).toBe("saved");
    expect((await a.stats.saveGoal(60, stale)).status).toBe("conflict");
    expect((await b.stats.refresh()).data?.goal).toMatchObject({ currentGoalMinutes: 45, changes: [{ date: TODAY, minutes: 45 }] });
    expect(store.writeControl).toHaveBeenCalledTimes(2);
    expect(await a.stats.pause()).toBe(true);
    expect(await a.stats.resume()).toBe(true);
    expect((await a.stats.saveGoal(40, edit)).status).toBe("stale-owner");
  });

  it("retires the held lease before a replacement can write, rejecting queued work from the old instance", async () => {
    const { store } = exchange();
    const a = installation(store, "a");
    const groupId = await group(a);
    a.buckets({ [TODAY]: 15 });
    const wait = gate(), entered = gate();
    const write = store.writeContribution.getMockImplementation()!;
    store.writeContribution.mockImplementationOnce(async (...input) => { entered.release(); await wait.blocked; await write(...input); });
    const running = a.stats.checkpoint();
    await entered.blocked;
    const queued = a.stats.checkpoint(), retiring = a.stats.dispose();
    const replacement = a.open();
    expect((await replacement.initialize()).writable).toBe(false);
    expect(a.release).not.toHaveBeenCalled();
    wait.release();
    expect(await running).toBe(false);
    expect(await queued).toBe(false);
    expect(await retiring).toBe(true);
    expect((await replacement.initialize()).writable).toBe(true);
    expect(await replacement.join({ groupId })).toBe(false);
    expect(await replacement.checkpoint()).toBe(true);
    expect(replacement.snapshot().data?.days[TODAY]).toBe(15);
    expect(store.writeContribution).toHaveBeenCalledTimes(2);
  });
});
