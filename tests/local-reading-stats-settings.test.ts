import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalReadingStats, type LocalReadingStatsData } from "../src/data/local-reading-stats";
import type { LocalReadingStatsHost } from "../src/local-reading-stats-host";
import { setUiLocale, uiText } from "../src/i18n";
import { mountLocalReadingStatsSettings, type LocalReadingStatsSettingsOptions } from "../src/local-reading-stats-settings";

const text = (key: string) => key;
const localDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
type FixtureOptions = {
  owned?: boolean;
  stored?: LocalReadingStatsData | null;
  preference?: boolean;
  loadError?: Error;
  confirmClear?: LocalReadingStatsSettingsOptions["confirmClear"];
  localized?: boolean;
  mobile?: boolean;
};
async function fixture(options: FixtureOptions = {}) {
  const root = document.createElement("div"); document.body.append(root);
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const historyDay = localDay(today);
  const defaultData: LocalReadingStatsData = { schemaVersion: 2, workspaceKey: "workspace-settings", deviceScope: "device-settings",
    epoch: 2, revision: 3, days: { [historyDay]: 120 }, goal: { currentGoalMinutes: 45, revision: 1, changes: [{ date: historyDay, minutes: 45 }] } };
  let stored: LocalReadingStatsData | null = options.stored === undefined ? defaultData : structuredClone(options.stored);
  let preference = options.preference ?? true, failPreference = false, failDataSave = false;
  const save = vi.fn(async (value: LocalReadingStatsData) => {
    if (failDataSave) throw Error("Statistics write failed");
    stored = structuredClone(value);
  });
  const saveEnabled = vi.fn(async (value: boolean) => { if (failPreference) throw Error("Preference write failed"); preference = value; });
  const loadEnabled = vi.fn(async () => preference);
  const stats = createLocalReadingStats({ workspaceKey: "workspace-settings", ownership: { acquire: async () => options.owned === false ? null : () => {} },
    clock: { monotonicNow: () => 0, wallNow: () => new Date(today) },
    store: { load: async () => { if (options.loadError) throw options.loadError; return stored; }, save, loadEnabled, saveEnabled } });
  const ready = stats.initialize(); await ready;
  const host: LocalReadingStatsHost = { stats, ready, snapshot: () => stats.snapshot(), subscribe: listener => stats.subscribe(listener),
    refresh() {}, registerReader: () => () => {}, dispose: () => stats.dispose() };
  let current = true;
  const dispose = mountLocalReadingStatsSettings({ root, host, mobile: options.mobile, uiText: options.localized ? uiText : text, isCurrent: () => current,
    ...(options.confirmClear ? { confirmClear: options.confirmClear } : {}) });
  const button = (name: string) => Array.from(root.querySelectorAll<HTMLButtonElement>("button")).filter(node => node.textContent === name);
  return { root, stats, host, dispose, save, saveEnabled, loadEnabled, historyDay, button, stored: () => stored,
    failPreference: (value: boolean) => { failPreference = value; }, failDataSave: (value: boolean) => { failDataSave = value; },
    stale: () => { current = false; } };
}
async function close(f: Awaited<ReturnType<typeof fixture>>): Promise<void> { f.dispose(); await f.stats.dispose(); }
afterEach(() => { setUiLocale("en"); document.body.replaceChildren(); });

describe("local statistics controls in plugin settings", () => {
  it("refreshes the concise scope and clear-impact copy in the effective language", async () => {
    setUiLocale("en");
    const f = await fixture({ localized: true });
    const section = f.root.querySelector<HTMLElement>(".obe-local-stats-settings")!;
    expect(section.querySelector("h3")?.textContent).toBe("Local reading statistics");
    expect(section.querySelector(".obe-local-stats-settings-confirm p")?.textContent).toContain("for the current library");
    setUiLocale("zh-CN");
    expect(section.querySelector("h3")?.textContent).toBe("本机阅读统计");
    expect(section.querySelectorAll("p")[0].textContent).toBe("记录你在本库的阅读时间。开启多端同步可查看各设备的合计；关闭记录不会删除历史。");
    expect(section.textContent).not.toMatch(/90|备份/);
    expect(section.querySelector(".obe-local-stats-toggle span")?.textContent).toBe("记录阅读时长");
    expect(section.querySelector<HTMLButtonElement>(".obe-local-stats-clear")?.textContent).toBe("清除本机阅读统计");
    expect(section.querySelector(".obe-local-stats-settings-confirm p")?.textContent)
      .toBe("清除本机当前阅读库的阅读时长和目标历史？每日目标与记录开关保留；书籍、札记、高亮、书签和阅读位置不变。");
    await close(f);
  });

  it.each([false, true])("flows the V3 statistics disclosure in one dynamically translated paragraph (%s surface)", async mobile => {
    setUiLocale("en");
    const f = await fixture({ mobile, localized: true, confirmClear: vi.fn(() => () => {}) });
    const section = f.root.querySelector<HTMLElement>(".obe-v3-stats-card")!;
    const descriptions = section.querySelectorAll<HTMLElement>(".setting-item-description");
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0].textContent)
      .toBe("Record your reading time in this library. Turn on multi-device sync to view totals for this library across devices. Turning recording off keeps history.");
    setUiLocale("zh-CN");
    expect(descriptions[0].textContent)
      .toBe("记录你在本库的阅读时间。开启多端同步可查看各设备的合计；关闭记录不会删除历史。");
    await close(f);
  });

  it("turns recording off through local storage only and retains clearable history", async () => {
    const f = await fixture(), input = f.root.querySelector<HTMLInputElement>("input")!, clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    input.checked = false; input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(f.saveEnabled).toHaveBeenCalledWith(false));
    expect(f.stats.snapshot().enabled).toBe(false); expect(f.stored()?.days).toEqual({ [f.historyDay]: 120 }); expect(f.save).not.toHaveBeenCalled();
    expect(clear.hidden).toBe(false); expect(clear.disabled).toBe(false);
    await close(f);
  });

  it.each([false, true])("toggles the shared statistics card by its title, not its hint or clear action (%s surface)", async mobile => {
    const confirmClear = vi.fn(() => () => {});
    const f = await fixture({ mobile, confirmClear });
    const section = f.root.querySelector<HTMLElement>(".obe-v3-stats-card")!;
    expect(section.classList.contains("obe-v3-mobile-stats-card")).toBe(true); // Keep the existing compatibility selector.
    const input = section.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(input.getAttribute("aria-label")).toBe("Record reading time");
    section.querySelector<HTMLElement>(".setting-item-name")!.click();
    await vi.waitFor(() => expect(f.stats.snapshot().enabled).toBe(false));
    section.querySelector<HTMLElement>(".setting-item-description")!.click();
    const clear = section.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    await vi.waitFor(() => expect(clear.disabled).toBe(false));
    expect(f.stats.snapshot().enabled).toBe(false);
    clear.click();
    expect(confirmClear).toHaveBeenCalledOnce(); expect(f.saveEnabled).toHaveBeenCalledTimes(1);
    expect(f.stored()?.days).toEqual({ [f.historyDay]: 120 });
    await close(f);
  });

  it("can clear known history while recording is off and leaves the preference off", async () => {
    const f = await fixture({ preference: false });
    const clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    const input = f.root.querySelector<HTMLInputElement>("input")!;
    const confirm = f.button("Clear local reading statistics").find(node => node !== clear)!;
    expect(clear.hidden).toBe(false); expect(clear.disabled).toBe(false); expect(input.checked).toBe(false);
    clear.click(); confirm.click();
    await vi.waitFor(() => expect(f.save).toHaveBeenCalledOnce());
    expect(f.stored()?.days).toEqual({}); expect(f.stats.snapshot().enabled).toBe(false);
    expect(input.checked).toBe(false); expect(f.saveEnabled).not.toHaveBeenCalled();
    await close(f);
  });

  it("requires explicit inline confirmation, keeps cancellation write-free, and clears only the aggregate", async () => {
    const f = await fixture(), clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    const [inlineConfirm] = f.button("Clear local reading statistics").filter(node => node !== clear);
    expect(clear.hidden).toBe(false);
    expect(inlineConfirm.closest<HTMLElement>(".obe-local-stats-settings-confirm")!.hidden).toBe(true);
    clear.click(); expect(f.save).not.toHaveBeenCalled(); f.button("Cancel")[0].click(); expect(f.save).not.toHaveBeenCalled();
    clear.click(); inlineConfirm.click();
    await vi.waitFor(() => expect(f.save).toHaveBeenCalledOnce());
    expect(f.stored()).toMatchObject({ epoch: 3, revision: 0, days: {} }); expect(f.saveEnabled).not.toHaveBeenCalled();
    expect(clear.hidden).toBe(true); expect(f.root.querySelector<HTMLInputElement>("input")!.checked).toBe(true);
    await close(f);
  });

  it("shows history only when recent positive local records can be confirmed", async () => {
    const empty = await fixture({ stored: { schemaVersion: 1, workspaceKey: "workspace-settings", deviceScope: "device-settings", epoch: 0, revision: 0, days: {} } });
    expect(empty.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!.hidden).toBe(true);
    await close(empty);
    const zero = await fixture({ stored: { schemaVersion: 1, workspaceKey: "workspace-settings", deviceScope: "device-settings",
      epoch: 0, revision: 0, days: { [localDay(new Date())]: 0 } } });
    expect(zero.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!.hidden).toBe(true);
    await close(zero);
    const old = await fixture({ owned: false, stored: { schemaVersion: 1, workspaceKey: "workspace-settings", deviceScope: "device-settings",
      epoch: 0, revision: 0, days: { "2020-01-01": 600 } } });
    expect(old.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!.hidden).toBe(true);
    await close(old);
  });

  it("does not present an unreadable preference as an off switch or an empty history", async () => {
    const f = await fixture({ loadError: new Error("Device-local storage is unavailable") });
    const input = f.root.querySelector<HTMLInputElement>("input")!, clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    expect(input.disabled).toBe(true); expect(input.indeterminate).toBe(true); expect(input.checked).toBe(false);
    expect(clear.hidden).toBe(true); expect(f.root.querySelector('[role="status"]')?.textContent).toContain("Device-local storage is unavailable");
    await close(f);
  });

  it("keeps a failed clear visible and reports that the aggregate was not saved", async () => {
    const f = await fixture(), clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    const confirm = f.button("Clear local reading statistics").find(node => node !== clear)!;
    const clearStats = vi.spyOn(f.stats, "clear"); f.failDataSave(true);
    clear.click(); confirm.click();
    await vi.waitFor(() => expect(f.root.querySelector('[role="status"]')?.textContent).toContain("could not be saved"));
    expect(clearStats).toHaveBeenCalledOnce(); expect(clear.hidden).toBe(false);
    expect(f.stored()?.days).toEqual({ [f.historyDay]: 120 });
    await close(f);
  });

  it("does not clear when another instance owns recording", async () => {
    const f = await fixture({ owned: false }), input = f.root.querySelector<HTMLInputElement>("input")!, clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!;
    const clearStats = vi.spyOn(f.stats, "clear");
    expect(input.disabled).toBe(true); expect(clear.hidden).toBe(false); expect(clear.disabled).toBe(true);
    clear.dispatchEvent(new Event("click")); expect(clearStats).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); expect(f.saveEnabled).not.toHaveBeenCalled();
    expect(f.root.textContent).toContain("another instance");
    await close(f);
  });

  it("uses the injected confirmation owner and returns focus to the toggle only after success", async () => {
    let request: Parameters<NonNullable<LocalReadingStatsSettingsOptions["confirmClear"]>>[0] | undefined;
    const disposeOwner = vi.fn();
    const f = await fixture({ confirmClear: value => { request = value; return disposeOwner; } });
    const clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!, input = f.root.querySelector<HTMLInputElement>("input")!;
    clear.click();
    expect(request?.trigger).toBe(clear); expect(request?.returnFocus()).toBe(clear);
    expect(request?.message()).toBe("Clear reading time and goal history on this device for the current library? Goals and recording settings stay; books and reading data are unchanged.");
    expect(f.save).not.toHaveBeenCalled();
    expect(await request!.clear()).toBe(true);
    expect(f.stored()?.days).toEqual({}); expect(clear.hidden).toBe(true); expect(request!.returnFocus()).toBe(input);
    // The modal owns its normal success close so it can restore the toggle's focus.
    // The settings layer must not call its owner-teardown path during success.
    expect(disposeOwner).not.toHaveBeenCalled(); expect(f.saveEnabled).not.toHaveBeenCalled();
    await close(f); expect(disposeOwner).not.toHaveBeenCalled();
  });

  it("does not write on native confirmation cancellation and releases its owner on invalidation", async () => {
    let request: Parameters<NonNullable<LocalReadingStatsSettingsOptions["confirmClear"]>>[0] | undefined;
    const disposeOwner = vi.fn();
    const f = await fixture({ confirmClear: value => { request = value; return disposeOwner; } });
    f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!.click();
    expect(request).toBeDefined(); expect(f.save).not.toHaveBeenCalled(); expect(f.saveEnabled).not.toHaveBeenCalled();
    f.stale(); f.stats.tick();
    expect(disposeOwner).toHaveBeenCalledOnce(); expect(await request!.clear()).toBe(false);
    expect(f.save).not.toHaveBeenCalled();
    await close(f); expect(disposeOwner).toHaveBeenCalledOnce();
  });

  it("keeps failed local preferences visibly unsaved and retries the same preference", async () => {
    const f = await fixture(); f.failPreference(true);
    const input = f.root.querySelector<HTMLInputElement>("input")!; input.checked = false; input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(f.root.querySelector('[role="status"]')?.textContent).toContain("could not be saved"));
    expect(f.stats.snapshot().unsaved).toBe(true); f.failPreference(false); f.button("Retry")[0].click();
    await vi.waitFor(() => expect(f.stats.snapshot().unsaved).toBe(false));
    expect(f.saveEnabled.mock.calls.every(([value]) => value === false)).toBe(true); expect(f.stored()?.days).toEqual({ [f.historyDay]: 120 });
    await close(f);
  });

  it("fences stale or disposed settings callbacks without changing local storage", async () => {
    const f = await fixture(), clear = f.root.querySelector<HTMLButtonElement>(".obe-local-stats-clear")!, input = f.root.querySelector<HTMLInputElement>("input")!;
    const confirm = f.button("Clear local reading statistics").find(node => node !== clear)!;
    clear.click(); f.stale(); confirm.click(); input.checked = false; input.dispatchEvent(new Event("change"));
    expect(f.save).not.toHaveBeenCalled(); expect(f.saveEnabled).not.toHaveBeenCalled();
    f.dispose(); expect(f.root.children).toHaveLength(0); confirm.click(); expect(f.save).not.toHaveBeenCalled(); await f.stats.dispose();
  });

  it("confirms an ON write after failed readback from a single settings Retry without writing again", async () => {
    const f = await fixture({ preference: false });
    const input = f.root.querySelector<HTMLInputElement>("input")!;
    f.loadEnabled.mockResolvedValueOnce(false).mockRejectedValueOnce(Error("Preference readback temporarily unavailable"));
    input.checked = true; input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(input.indeterminate).toBe(true));
    expect(f.saveEnabled).toHaveBeenCalledExactlyOnceWith(true);
    const retry = f.button("Retry")[0]; retry.click();
    await vi.waitFor(() => expect(retry.disabled).toBe(false));
    expect(f.stats.snapshot()).toMatchObject({ status: "ready", enabled: true, unsaved: false });
    expect(input.checked).toBe(true); expect(retry.hidden).toBe(true);
    expect(f.saveEnabled).toHaveBeenCalledExactlyOnceWith(true);
    await close(f);
  });

  it.each([false, true])("does not announce a failed recording change to %s as ON and retries the original intent", async enabled => {
    const f = await fixture({ preference: !enabled }); f.failPreference(true);
    const input = f.root.querySelector<HTMLInputElement>("input")!; input.checked = enabled; input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(f.root.querySelector('[role="status"]')?.textContent).toContain("could not be saved"));
    expect(input.checked).toBe(false);
    expect(f.stats.snapshot().unsaved).toBe(true); f.failPreference(false); f.button("Retry")[0].click();
    await vi.waitFor(() => expect(f.stats.snapshot().unsaved).toBe(false));
    expect(input.checked).toBe(enabled);
    expect(f.saveEnabled.mock.calls).toEqual([[enabled], [enabled]]);
    expect(f.stored()?.days).toEqual({ [f.historyDay]: 120 });
    await close(f);
  });
});
