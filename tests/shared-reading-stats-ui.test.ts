import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalReadingStatsUi } from "../src/local-reading-stats-ui";
import { mountLocalReadingStatsSettings } from "../src/local-reading-stats-settings";
import type { LocalReadingStatsView } from "../src/data/local-reading-stats";
import type { LocalReadingStatsHost } from "../src/local-reading-stats-host";
import type { SharedReadingGoalEdit } from "../src/data/shared-reading-stats";
import { resolveReadingStatsScope, type SharedReadingStatsUiPort, type SharedReadingStatsUiResult, type SharedReadingStatsUiView } from "../src/shared-reading-stats-ui-port";

const text = (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
const localEditToken = Object.freeze({}) as NonNullable<LocalReadingStatsView["goalEdit"]>;
const sharedEditToken = Object.freeze({}) as unknown as SharedReadingGoalEdit;
const localView = (patch: Partial<LocalReadingStatsView> = {}): LocalReadingStatsView => ({
  status: "ready", enabled: true, recording: false, unsaved: false, today: "2026-12-03", goalEdit: localEditToken,
  data: { schemaVersion: 2, workspaceKey: "workspace-ui-test", deviceScope: "device-ui-test", epoch: 0, revision: 1,
    days: { "2026-12-03": 300 }, goal: { currentGoalMinutes: 30, revision: 1, changes: [{ date: "2026-12-03", minutes: 30 }] } },
  ...patch,
});
const sharedView = (patch: Partial<SharedReadingStatsUiView> = {}): SharedReadingStatsUiView => ({
  status: "ready", membership: "active", today: "2026-12-03", groupId: "group-test",
  participantCount: 2, canEditGoal: true, goalEdit: sharedEditToken, unsaved: false,
  data: { days: { "2026-12-03": 3_600, "2026-12-02": 1_800 }, goal: { currentGoalMinutes: 60, revision: 7,
    changes: [{ date: "2026-12-01", minutes: 60 }] } },
  ...patch,
});
function sharedFixture(initial: SharedReadingStatsUiView = sharedView()) {
  let view = initial;
  const listeners = new Set<(next: SharedReadingStatsUiView) => void>();
  const publish = (next: SharedReadingStatsUiView) => { view = next; listeners.forEach(listener => listener(view)); };
  const result = (next: SharedReadingStatsUiView = view): SharedReadingStatsUiResult => ({ status: "saved", view: next });
  const port: SharedReadingStatsUiPort = {
    snapshot: () => view,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    refresh: vi.fn(async () => result()),
    setSyncEnabled: vi.fn(async enabled => {
      const next = { ...view, membership: enabled ? "active" as const : "none" as const,
        data: enabled ? view.data ?? sharedView().data : null };
      publish(next); return result(next);
    }),
    saveGoal: vi.fn(async (minutes: number, expectedRevision: number, _edit?: SharedReadingGoalEdit): Promise<SharedReadingStatsUiResult> => {
      const data = view.data!;
      if (expectedRevision !== data.goal.revision) return { status: "conflict", view };
      const next = { ...view, data: { ...data, goal: { currentGoalMinutes: minutes, revision: data.goal.revision + 1,
        changes: [...data.goal.changes.filter(change => change.date !== view.today), { date: view.today, minutes }] } } };
      publish(next); return result(next);
    }),
  };
  return { port, snapshot: () => view, publish };
}
function localHost(initial: LocalReadingStatsView = localView()) {
  let state = initial;
  const listeners = new Set<(view: LocalReadingStatsView) => void>();
  const publish = (next: LocalReadingStatsView) => { state = next; listeners.forEach(listener => listener(state)); };
  const stats = {
    setEnabled: vi.fn(async (enabled: boolean) => { publish({ ...state, enabled }); return true; }),
    clear: vi.fn(async () => true), retry: vi.fn(async () => true), flush: vi.fn(async () => true), initialize: vi.fn(async () => state),
  };
  const host = {
    stats, ready: Promise.resolve(state), snapshot: () => state,
    subscribe: (listener: (view: LocalReadingStatsView) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    refresh() {}, registerReader: () => () => {}, dispose: async () => true,
  } as unknown as LocalReadingStatsHost;
  return { host, stats, snapshot: () => state, publish };
}
const click = (root: ParentNode, selector: string) => {
  const element = root.querySelector<HTMLElement>(selector); expect(element, selector).not.toBeNull(); element!.click(); return element!;
};
const setChecked = (input: HTMLInputElement, value: boolean) => {
  input.checked = value; input.dispatchEvent(new Event("change", { bubbles: true }));
};
const attachStatsUi = (root: HTMLElement, local: ReturnType<typeof localHost>, shared: ReturnType<typeof sharedFixture>, isCurrent = () => true) =>
  createLocalReadingStatsUi({ root, getSnapshot: local.snapshot, subscribe: listener => local.host.subscribe(listener), isCurrent,
    uiText: text, icon: () => {}, sharedStats: shared.port, saveGoal: vi.fn(async () => ({ status: "saved" as const, view: local.snapshot() })) });

afterEach(() => document.body.replaceChildren());

describe("minimal multi-device reading statistics UI", () => {
  it("resolves one source for both Home and the panel, waiting when membership is unknown", () => {
    expect(resolveReadingStatsScope(true, undefined)).toBe("local");
    expect(resolveReadingStatsScope(true, { membership: "unknown" })).toBe("pending");
    expect(resolveReadingStatsScope(true, { membership: "active" })).toBe("shared");
    expect(resolveReadingStatsScope(true, { membership: "paused" })).toBe("local");
    expect(resolveReadingStatsScope(true, { membership: "none" })).toBe("local");
    expect(resolveReadingStatsScope(false, { membership: "unknown" })).toBe("local");
  });

  it("automatically chooses shared or local data without adding panel controls or notices", () => {
    const root = document.createElement("div"); document.body.append(root);
    root.getBoundingClientRect = () => ({ width: 393, height: 800, top: 0, left: 0, right: 393, bottom: 800, x: 0, y: 0, toJSON() {} });
    const local = localHost(), shared = sharedFixture(), ui = attachStatsUi(root, local, shared);
    ui.show();
    expect(root.querySelector(".obe-reading-stats-scopes")).toBeNull();
    expect(root.querySelectorAll(".obe-reading-stats-scope-local, .obe-reading-stats-scope-multi-device")).toHaveLength(0);
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Synced statistics · Current reading library");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toContain("1 h");
    expect(root.querySelector(".obe-reading-stats-status")?.textContent).toBe("");
    const info = root.querySelector<HTMLButtonElement>(".obe-reading-stats-info")!;
    expect(info.textContent).toBe("Reading time details");
    info.click();
    expect(root.querySelector<HTMLElement>(".obe-reading-stats-explanation")!.hidden).toBe(false);
    expect(root.querySelector(".obe-reading-stats-explanation")?.textContent).toContain("Totals combine reading time for this library across devices");

    shared.publish({ ...shared.snapshot(), membership: "paused" });
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("This device · Current reading library");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toContain("5 min");

    shared.publish({ ...shared.snapshot(), membership: "active", status: "partial", syncNotice: "remote-pending" });
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Synced statistics · Current reading library");
    expect(root.querySelector(".obe-reading-stats-status")?.textContent).toBe("");

    local.publish(localView({ enabled: false }));
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("This device · Current reading library");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toContain("5 min");
    ui.dispose();
  });

  it("never flashes local figures while sync membership is loading or unavailable", () => {
    const root = document.createElement("div"); document.body.append(root);
    root.getBoundingClientRect = () => ({ width: 393, height: 800, top: 0, left: 0, right: 393, bottom: 800, x: 0, y: 0, toJSON() {} });
    const local = localHost(), shared = sharedFixture(sharedView({ status: "loading", membership: "unknown", data: null }));
    const ui = attachStatsUi(root, local, shared); ui.show();
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Checking reading statistics");
    expect(root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Loading reading statistics");
    expect((root.querySelector(".obe-reading-stats-main") as HTMLElement).hidden).toBe(true);
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("");

    shared.publish(sharedView({ status: "unavailable", membership: "unknown", data: null }));
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Checking reading statistics");
    expect(root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Multi-device reading statistics are unavailable");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("");

    shared.publish(sharedView({ status: "ready", membership: "active" }));
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Synced statistics · Current reading library");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toContain("1 h");
    shared.publish(sharedView({ status: "issue", membership: "active", syncNotice: "conflict" }));
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("Synced statistics · Current reading library");
    expect((root.querySelector(".obe-reading-stats-main") as HTMLElement).hidden).toBe(true);
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("");
    shared.publish(sharedView({ status: "ready", membership: "paused" }));
    expect(root.querySelector(".obe-reading-stats-device")?.textContent).toBe("This device · Current reading library");
    expect(root.querySelector(".obe-reading-stats-today strong")?.textContent).toContain("5 min");
    ui.dispose();
  });

  it("mentions the shared contribution only when clearing active multi-device history", () => {
    const root = document.createElement("div"); document.body.append(root);
    const local = localHost(), shared = sharedFixture();
    let request: { message(): string } | undefined;
    const dispose = mountLocalReadingStatsSettings({ root, host: local.host, isCurrent: () => true, uiText: text,
      sharedStats: shared.port, confirmClear: value => { request = value; return () => {}; } });
    click(root, ".obe-local-stats-clear");
    expect(request?.message()).toBe("Clear this device's reading time and goal history for the current library? Its time will be deducted from multi-device totals.");
    expect(root.querySelector(".obe-shared-stats-settings")).toBeNull();
    dispose();
  });

  it("does not present unknown sync membership as off in settings or claim local-only clearing", () => {
    const root = document.createElement("div"); document.body.append(root);
    const local = localHost(), shared = sharedFixture(sharedView({ status: "unavailable", membership: "unknown", data: null }));
    let request: { message(): string } | undefined;
    const dispose = mountLocalReadingStatsSettings({ root, host: local.host, isCurrent: () => true, uiText: text,
      sharedStats: shared.port, confirmClear: value => { request = value; return () => {}; } });
    const sync = root.querySelector<HTMLInputElement>(".obe-local-stats-sync-toggle input")!;
    expect(sync.indeterminate).toBe(true); expect(sync.disabled).toBe(true);
    click(root, ".obe-local-stats-clear");
    expect(request?.message()).toBe("Clear reading time and goal history on this device for the current library? If multi-device sync is active, its time will be removed from the total.");
    dispose();
  });

  it("retries a local preference before sync and hides sync errors when recording is off", async () => {
    const root = document.createElement("div"); document.body.append(root);
    const local = localHost(), shared = sharedFixture(sharedView({ status: "unavailable", membership: "unknown", data: null }));
    const dispose = mountLocalReadingStatsSettings({ root, host: local.host, isCurrent: () => true, uiText: text, sharedStats: shared.port });
    const status = root.querySelector('[role="status"]')!;
    const retry = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Retry")!;
    const toggle = root.querySelector<HTMLInputElement>(".obe-local-stats-toggle input")!;
    expect(status.textContent).toContain("Multi-device reading statistics are unavailable");
    retry.click();
    await vi.waitFor(() => expect(retry.disabled).toBe(false));
    expect(shared.port.refresh).toHaveBeenCalledOnce();

    local.stats.setEnabled.mockImplementationOnce(async enabled => { local.publish(localView({ enabled, unsaved: true })); return false; });
    local.stats.retry.mockImplementationOnce(async () => { local.publish(localView({ enabled: false })); return true; });
    setChecked(toggle, false);
    await vi.waitFor(() => expect(status.textContent).toBe("Local statistics could not be saved. Your reading assets were not changed."));
    retry.click();
    await vi.waitFor(() => expect(retry.hidden).toBe(true));
    expect(local.stats.setEnabled.mock.calls).toEqual([[false]]);
    expect(local.stats.retry).toHaveBeenCalledOnce();
    expect(shared.port.refresh).toHaveBeenCalledOnce();
    expect(status.textContent).toBe("");
    dispose();
  });

  it("shows the one sync checkbox in both settings containers only while local recording is enabled", async () => {
    for (const compact of [false, true]) {
      const root = document.createElement("div"); document.body.append(root);
      const local = localHost(), shared = sharedFixture(sharedView({ membership: "none", data: null, canEditGoal: false, goalEdit: null }));
      const dispose = mountLocalReadingStatsSettings({ root, host: local.host, isCurrent: () => true, uiText: text,
        sharedStats: shared.port, ...(compact ? { confirmClear: () => () => {} } : {}) });
      const section = root.querySelector<HTMLElement>(".obe-local-stats-settings")!;
      expect(section.querySelector(".obe-shared-stats-settings")).toBeNull();
      expect(section.querySelectorAll(".obe-local-stats-sync-toggle input[type=checkbox]")).toHaveLength(1);
      const syncToggle = section.querySelector<HTMLInputElement>(".obe-local-stats-sync-toggle input")!;
      expect(section.querySelector<HTMLElement>(".obe-local-stats-sync-toggle")!.hidden).toBe(false);
      expect(section.querySelector(".obe-local-stats-sync-toggle")?.textContent).toBe("Multi-device sync");
      setChecked(syncToggle, true);
      await vi.waitFor(() => expect(shared.port.setSyncEnabled).toHaveBeenCalledWith(true));
      expect(syncToggle.checked).toBe(true);

      const localToggle = section.querySelector<HTMLInputElement>(".obe-local-stats-toggle input")!;
      setChecked(localToggle, false);
      await vi.waitFor(() => expect(local.stats.setEnabled).toHaveBeenCalledWith(false));
      expect(section.querySelector<HTMLElement>(".obe-local-stats-sync-toggle")!.hidden).toBe(true);
      expect(shared.port.setSyncEnabled).toHaveBeenCalledTimes(1);
      dispose(); root.remove();
    }
  });

  it("cancels an unsubmitted local or shared goal draft whenever the automatic source changes", () => {
    const root = document.createElement("div"); document.body.append(root);
    root.getBoundingClientRect = () => ({ width: 393, height: 800, top: 0, left: 0, right: 393, bottom: 800, x: 0, y: 0, toJSON() {} });
    const local = localHost(), shared = sharedFixture(sharedView({ membership: "paused" })), localSave = vi.fn(async () => ({ status: "saved" as const, view: local.snapshot() }));
    const ui = createLocalReadingStatsUi({ root, getSnapshot: local.snapshot, subscribe: listener => local.host.subscribe(listener),
      isCurrent: () => true, uiText: text, icon: () => {}, sharedStats: shared.port, saveGoal: localSave });
    ui.show(); click(root, ".obe-reading-stats-goal");
    const localSaveButton = root.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!;
    const input = root.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));
    shared.publish(sharedView()); // Local draft must not become a write to the new shared source.
    expect(root.querySelector(".obe-reading-stats-input")).toBeNull();
    localSaveButton.click(); expect(localSave).not.toHaveBeenCalled();

    click(root, ".obe-reading-stats-goal");
    const sharedSaveButton = root.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!;
    const sharedInput = root.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    sharedInput.value = "75"; sharedInput.dispatchEvent(new Event("input", { bubbles: true }));
    local.publish(localView({ enabled: false })); // Shared draft must not become a local write after the source switch.
    expect(root.querySelector(".obe-reading-stats-input")).toBeNull();
    sharedSaveButton.click(); expect(shared.port.saveGoal).not.toHaveBeenCalled();
    expect(localSave).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("keeps shared goal editing on the creator endpoint and rejects callbacks after invalidation", async () => {
    const root = document.createElement("div"); document.body.append(root);
    root.getBoundingClientRect = () => ({ width: 393, height: 800, top: 0, left: 0, right: 393, bottom: 800, x: 0, y: 0, toJSON() {} });
    const local = localHost(), shared = sharedFixture(); let valid = true;
    const ui = createLocalReadingStatsUi({ root, getSnapshot: local.snapshot, subscribe: listener => local.host.subscribe(listener),
      isCurrent: () => valid, uiText: text, icon: () => {}, sharedStats: shared.port });
    ui.show(); click(root, ".obe-reading-stats-goal");
    const input = root.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "75"; input.dispatchEvent(new Event("input", { bubbles: true }));
    click(root, ".obe-reading-stats-save");
    await vi.waitFor(() => expect(root.querySelector(".obe-reading-stats-input")).toBeNull());
    expect(shared.port.saveGoal).toHaveBeenCalledExactlyOnceWith(75, 7, sharedEditToken);

    valid = false;
    click(root, ".obe-reading-stats-goal");
    expect(shared.port.saveGoal).toHaveBeenCalledOnce();
    ui.dispose();
  });

  it("refuses the previous shared goal token when the group changes before its UI notification", () => {
    const root = document.createElement("div"); document.body.append(root);
    const local = localHost(), shared = sharedFixture(), ui = attachStatsUi(root, local, shared);
    expect(ui.show()).toBe(true);
    click(root, ".obe-reading-stats-goal");
    const input = root.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "75";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const save = root.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!;
    expect(save.disabled).toBe(false);

    const nextToken = Object.freeze({}) as unknown as SharedReadingGoalEdit;
    shared.port.snapshot = () => sharedView({ groupId: "new-group", goalEdit: nextToken });
    save.click(); // The new snapshot is visible to submit, but has not reached subscribe yet.
    expect(shared.port.saveGoal).not.toHaveBeenCalled();
    expect(root.querySelector(".obe-reading-stats-input")).toBeNull();
    ui.dispose();
  });
});
