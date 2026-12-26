import { readFileSync } from "node:fs";
import { createI18n } from "../src/i18n";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalReadingStatsUi } from "../src/local-reading-stats-ui";
import type { LocalReadingGoalEdit, LocalReadingGoalSaveResult, LocalReadingStatsView } from "../src/data/local-reading-stats";

const text = (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
const opaqueEdit = () => Object.freeze({}) as LocalReadingGoalEdit;
function readyView(todaySeconds = 1_560, goalMinutes = 30, token = opaqueEdit(), today = "2026-12-01"): LocalReadingStatsView {
  return {
    status: "ready", enabled: true, recording: false, unsaved: false,
    today, goalEdit: token,
    data: { schemaVersion: 2, workspaceKey: "workspace-test", deviceScope: "device-test", epoch: 0, revision: 3,
      days: { "2026-11-30": 2_040, "2026-12-01": 1_560, "2026-12-02": 0, [today]: todaySeconds },
      goal: { currentGoalMinutes: goalMinutes, revision: 1, changes: [{ date: "2026-11-30", minutes: goalMinutes }] } },
  };
}
function fixture(loading = false, locale = "en", uiText: typeof text = text) {
  const root = document.createElement("div"); document.body.append(root);
  root.getBoundingClientRect = () => ({ width: 393, height: 800, top: 0, left: 0, right: 393, bottom: 800, x: 0, y: 0, toJSON() {} });
  const trigger = document.createElement("button"); trigger.textContent = "Statistics"; root.append(trigger);
  let snapshot: LocalReadingStatsView = loading
    ? { ...readyView(), status: "loading", data: null, goalEdit: null }
    : readyView();
  const listeners = new Set<(value: LocalReadingStatsView) => void>();
  const onClosed = vi.fn(); let current = true;
  const saveGoal = vi.fn(async (_minutes: number, _edit: LocalReadingGoalEdit): Promise<LocalReadingGoalSaveResult> => ({ status: "saved", view: snapshot }));
  const retry = vi.fn(async () => undefined);
  const options = { root, getSnapshot: () => snapshot, isCurrent: () => current, uiText,
    icon: (element: HTMLElement, name: string) => { element.dataset.icon = name; }, locale, onClosed, saveGoal, retry,
    subscribe: (listener: (value: LocalReadingStatsView) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
  const ui = createLocalReadingStatsUi(options);
  const publish = (value: LocalReadingStatsView) => { snapshot = value; listeners.forEach(listener => listener(snapshot)); };
  return { root, trigger, ui, options, onClosed, listeners, saveGoal, retry, view: () => snapshot,
    setCurrent: (value: boolean) => { current = value; }, publish,
    update: (patch: Partial<LocalReadingStatsView>) => publish({ ...snapshot, ...patch }) };
}
const day = (root: ParentNode, date: string) => root.querySelector<HTMLButtonElement>(`.obe-reading-stats-day[data-date="${date}"]`);
const editInput = (root: ParentNode) => root.querySelector<HTMLInputElement>('input[inputmode="numeric"]');
const click = (element: HTMLElement | null) => { expect(element).not.toBeNull(); element!.click(); };
afterEach(() => document.body.replaceChildren());

describe("local reading goals and statistics surface", () => {
  it("renders the frozen English fixture as today's goal ring and a stateful seven-day week", () => {
    const f = fixture(); expect(f.ui.show(f.trigger)).toBe(true);
    const today = f.root.querySelector<HTMLElement>(".obe-reading-stats-today")!;
    expect(today.querySelector("strong")?.textContent).toBe("26 min");
    expect(today.textContent).not.toContain("%");
    expect(today.querySelector("svg circle")?.getAttribute("pathLength")).toBe("1");
    expect(today.closest("button")).toBeNull();
    expect(f.root.querySelector(".obe-reading-stats-goal")?.textContent).toContain("30");
    expect(f.root.querySelectorAll(".obe-reading-stats-day")).toHaveLength(7);
    expect(day(f.root, "2026-11-30")?.tagName).toBe("BUTTON");
    expect(day(f.root, "2026-11-30")?.dataset.state).toBe("reached");
    expect(day(f.root, "2026-12-01")?.dataset.state).toBe("partial");
    expect(day(f.root, "2026-12-02")?.dataset.state).toBe("future");
    for (const date of ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]) {
      expect(day(f.root, date)?.dataset.state).toBe("future");
      expect(day(f.root, date)?.disabled).toBe(true);
    }
    expect(f.root.querySelector(".obe-reading-stats-week")?.textContent).toContain("1 h");
    expect(f.root.querySelector(".obe-reading-stats-days")?.textContent).toMatch(/1/);
    expect(f.root.querySelector<HTMLElement>(".obe-reading-stats-detail")?.hidden).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-table")).toBeNull();
    expect(f.root.querySelector(".obe-reading-stats-bar")).toBeNull();
    f.ui.dispose();
  });

  it("uses one circled weekday per date; selection preserves both goal rings", () => {
    const f = fixture(false, "zh-CN");
    // Wednesday: Monday reached the goal, Tuesday read 26/30, today read 10/30.
    f.publish(readyView(600, 30, opaqueEdit(), "2026-12-02")); f.ui.show();
    const cells = Array.from(f.root.querySelectorAll<HTMLButtonElement>(".obe-reading-stats-day"));
    const labels = cells.map(cell => cell.querySelector(".obe-reading-stats-mark > time")?.textContent);
    expect(labels).toEqual(["一", "二", "三", "四", "五", "六", "日"]);
    expect(cells.map(cell => cell.textContent)).toEqual(labels);
    const arc = (el: Element) => el.querySelector<SVGCircleElement>(".obe-goal-arc")!;
    expect(cells.map(cell => cell.dataset.state)).toEqual(["reached", "partial", "partial", "future", "future", "future", "future"]);
    expect(cells[2].getAttribute("aria-current")).toBe("date");
    expect(arc(cells[1]).getAttribute("transform")).toBe("rotate(-90 50 50)");
    expect(arc(cells[1]).getAttribute("stroke-dasharray")).toBe(`${1560 / 1800} 1`);
    for (const cell of cells.slice(3)) { expect(cell.disabled).toBe(true); expect(arc(cell).style.visibility).toBe("hidden"); }
    const mainArc = arc(f.root.querySelector(".obe-reading-stats-dial")!);
    const fractions = () => [mainArc, ...cells.map(arc)].map(a => a.getAttribute("stroke-dasharray"));
    const before = fractions(); cells[0].click(); cells[3].click();
    expect(cells[0].getAttribute("aria-expanded")).toBe("true");
    expect(cells[0].dataset.state).toBe("reached"); expect(fractions()).toEqual(before);
    cells[1].click(); expect(cells[1].getAttribute("aria-expanded")).toBe("true");
    expect(cells[1].dataset.state).toBe("partial"); expect(fractions()).toEqual(before);
    const reached = readyView(1800, 30, opaqueEdit(), "2026-12-02"); f.publish(reached);
    expect(cells[2].dataset.state).toBe("reached"); expect(cells[2].getAttribute("aria-current")).toBe("date");
    f.ui.dispose();
  });

  it("groups week badge fills by record and date without counting pre-goal time as an achievement", () => {
    const f = fixture(), style = document.createElement("style");
    style.textContent = readFileSync("styles.css", "utf8"); document.body.append(style);
    f.root.style.setProperty("--interactive-accent", "rgb(21, 151, 197)");
    f.root.style.setProperty("--color-base-40", "rgb(160, 160, 160)");
    const view = readyView(600, 30, opaqueEdit(), "2026-12-04");
    if (!view.data?.goal) throw new Error("missing fixture goal");
    view.data.goal.changes = [{ date: "2026-12-01", minutes: 30 }];
    view.data.days = { "2026-11-30": 90, "2026-12-01": 1800, "2026-12-02": 1799, [view.today]: 600 };
    f.publish(view); f.ui.show();
    const cells = Array.from(f.root.querySelectorAll<HTMLButtonElement>(".obe-reading-stats-day"));
    const fill = (i: number) => getComputedStyle(cells[i].querySelector(".obe-reading-stats-mark")!).backgroundColor;
    const ringVisible = (i: number) => getComputedStyle(cells[i].querySelector("svg")!).display !== "none";
    const accent = fill(1), gray = fill(3), hollow = fill(6);
    expect(accent).toMatch(/--interactive-accent|rgb\(21, 151, 197\)/);
    expect(gray).toMatch(/--color-base-40|rgb\(160, 160, 160\)/);
    expect(hollow).toBe("rgba(0, 0, 0, 0)");
    expect(cells.map((_, i) => fill(i))).toEqual([accent, accent, gray, gray, hollow, hollow, hollow]);
    expect(cells.map((_, i) => ringVisible(i))).toEqual([false, false, false, false, true, true, true]);
    cells[0].click();
    expect(f.root.querySelector(".obe-reading-stats-detail")?.textContent).toContain("No goal recorded");
    expect(f.root.querySelector(".obe-reading-stats-days strong")?.textContent).toBe("1 day");
    expect(cells[6].disabled).toBe(true);
    // At midnight yesterday's live arc turns gray, and a new day with no record starts gray.
    f.publish({ ...view, today: "2026-12-05" });
    expect([fill(4), fill(5), fill(6)]).toEqual([gray, gray, hollow]);
    expect([ringVisible(4), ringVisible(5), ringVisible(6)]).toEqual([false, false, true]);
    f.publish({ ...view, today: "2026-12-05", data: { ...view.data, days: { ...view.data.days, "2026-12-05": 1800 } } });
    expect(fill(5)).toBe(accent); expect(ringVisible(5)).toBe(false);
    f.ui.dispose();
  });

  it("opens the Chinese weekday detail without decorating the selected glyph or reducing the ring to a toolbar icon", () => {
    const f = fixture(false, "zh-CN"), style = document.createElement("style");
    style.textContent = `.modal button svg { width:1em; height:1em; max-width:1em; max-height:1em; }\n${readFileSync("styles.css", "utf8")}`;
    f.root.className = "modal"; document.body.append(style); f.ui.show();
    for (const date of ["2026-11-30", "2026-12-01"]) {
      const cell = day(f.root, date)!, label = cell.querySelector("time")!;
      cell.click(); expect(cell.getAttribute("aria-expanded")).toBe("true");
      expect(getComputedStyle(cell).textDecoration).not.toContain("underline");
      expect(getComputedStyle(label).textDecoration).not.toContain("underline");
      expect(label.textContent).toBe(date.endsWith("30") ? "一" : "二");
    }
    const mark = day(f.root, "2026-12-01")!.querySelector(".obe-reading-stats-mark")!;
    const badgeStyle = getComputedStyle(mark);
    expect(badgeStyle.height).not.toBe("auto");
    expect(badgeStyle.width).toBe(badgeStyle.height);
    const svg = mark.querySelector("svg")!;
    expect(getComputedStyle(svg).maxWidth).toBe("none");
    expect(getComputedStyle(svg).maxHeight).toBe("none");
    expect(f.root.querySelector<HTMLElement>(".obe-reading-stats-detail")!.hidden).toBe(false);
    f.ui.dispose();
  });

  it.each([
    [1_799, "29 min", /Less than 1 minute to go/],
    [1_800, "30 min", /Today's goal reached/],
    [2_520, "42 min", /Today's goal reached/],
  ])("uses exact seconds at the %i-second target boundary", (seconds, expectedDuration, expectedStatus) => {
    const f = fixture(); f.update(readyView(seconds)); f.ui.show();
    const today = f.root.querySelector<HTMLElement>(".obe-reading-stats-today")!;
    expect(today.querySelector("strong")?.textContent).toBe(expectedDuration);
    expect(today.textContent).toMatch(expectedStatus);
    expect(today.querySelector("svg circle")?.getAttribute("pathLength")).toBe("1");
    f.ui.dispose();
  });

  it("marks recorded pre-goal history unknown, and expands/replaces/collapses one in-place day detail", () => {
    const f = fixture();
    const oldDay = readyView(0, 30, opaqueEdit(), "2026-12-02");
    if (oldDay.data?.schemaVersion !== 2) throw new Error("fixture must use the goal-aware statistics schema");
    oldDay.data.goal.changes = [{ date: "2026-12-01", minutes: 30 }];
    f.publish(oldDay); f.ui.show();
    expect(day(f.root, "2026-12-02")?.dataset.state).toBe("empty");
    expect(day(f.root, "2026-11-30")?.dataset.state).toBe("unknown");
    expect(f.root.querySelector(".obe-reading-stats-week")?.textContent).toContain("1 h");
    const todayReadout = f.root.querySelector(".obe-reading-stats-today strong")?.textContent;
    const monday = day(f.root, "2026-11-30")!;
    click(monday);
    expect(monday.getAttribute("aria-expanded")).toBe("true");
    expect(f.root.querySelector(".obe-reading-stats-detail")?.textContent).toMatch(/Nov 30, 2026/);
    expect(f.root.querySelector(".obe-reading-stats-detail")?.textContent).toMatch(/34 min/);
    expect(f.root.querySelector(".obe-reading-stats-detail")?.textContent).toMatch(/no goal|no target/i);
    const tuesday = day(f.root, "2026-12-01")!;
    click(tuesday);
    expect(monday.getAttribute("aria-expanded")).not.toBe("true");
    expect(tuesday.getAttribute("aria-expanded")).toBe("true");
    expect(f.root.querySelectorAll(".obe-reading-stats-detail")).toHaveLength(1);
    expect(f.root.querySelector(".obe-reading-stats-detail")?.textContent).toMatch(/Dec 1, 2026/);
    expect(f.root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe(todayReadout);
    click(tuesday);
    expect(tuesday.getAttribute("aria-expanded")).not.toBe("true");
    expect(f.root.querySelector<HTMLElement>(".obe-reading-stats-detail")?.hidden).toBe(true);
    expect(day(f.root, "2026-12-06")?.getAttribute("aria-expanded")).not.toBe("true");
    f.ui.dispose();
  });

  it("refreshes from Sunday to Monday during editing and drops the old-week detail on cancel", () => {
    const f = fixture();
    const sunday = readyView(1_800, 30, opaqueEdit(), "2026-12-06");
    f.publish(sunday); f.ui.show();
    const sundayButton = day(f.root, "2026-12-06")!;
    click(sundayButton);
    expect(sundayButton.getAttribute("aria-expanded")).toBe("true");
    click(f.root.querySelector(".obe-reading-stats-goal"));
    const input = editInput(f.root)!; input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));

    const monday = readyView(900, 30, opaqueEdit(), "2026-12-07");
    f.publish(monday);
    expect(f.root.querySelector(".obe-reading-stats-preview")?.textContent).toMatch(/15 min.*30 min to go/);
    click(f.root.querySelector(".obe-reading-stats-cancel"));
    expect(f.saveGoal).not.toHaveBeenCalled();
    expect(f.root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("15 min");
    expect(f.root.querySelector(".obe-reading-stats-caption")?.textContent).toMatch(/Dec 7.*Dec 13/);
    expect(day(f.root, "2026-12-07")).not.toBeNull();
    expect(day(f.root, "2026-12-06")).toBeNull();
    expect(f.root.querySelector<HTMLElement>(".obe-reading-stats-detail")?.hidden).toBe(true);
    expect(f.root.querySelectorAll('.obe-reading-stats-day[aria-expanded="true"]')).toHaveLength(0);
    f.ui.dispose();
  });

  it("retains the keyboard-focused date node while a service view refreshes", () => {
    const f = fixture(); f.ui.show();
    const date = day(f.root, "2026-12-01")!; date.focus();
    expect(document.activeElement).toBe(date);
    f.update({ unsaved: true });
    expect(document.activeElement).toBe(date);
    expect(day(f.root, "2026-12-01")).toBe(date);
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Statistics not yet saved");
    f.ui.dispose();
  });

  it("does not fabricate zero minutes or the default target while loading or unavailable", async () => {
    const f = fixture(true); f.ui.show();
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Loading reading statistics");
    expect(f.root.querySelector(".obe-reading-stats-today")?.textContent).not.toMatch(/0 min|30 min/);
    expect((f.root.querySelector(".obe-reading-stats-main") as HTMLElement).hidden).toBe(true);
    f.update({ status: "unavailable", error: "Local storage failed" });
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Reading statistics are unavailable");
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).not.toContain("Local storage failed");
    expect((f.root.querySelector(".obe-reading-stats-main") as HTMLElement).hidden).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("");
    expect((f.root.querySelector(".obe-reading-stats-retry") as HTMLButtonElement).hidden).toBe(false);
    f.root.querySelector(".obe-reading-stats-retry")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.waitFor(() => expect(f.retry).toHaveBeenCalledTimes(1));
    f.ui.dispose();
  });

  it("validates integer minutes without rounding, clamping, or dispatching a save", async () => {
    for (const invalid of ["", "0", "1441", "30.5", "-1", "abc", "1e2"]) {
      const f = fixture(); f.ui.show(); click(f.root.querySelector(".obe-reading-stats-goal"));
      const input = editInput(f.root); expect(input).not.toBeNull();
      input!.value = invalid; input!.dispatchEvent(new Event("input", { bubbles: true }));
      expect(input!.value).toBe(invalid);
      expect(f.root.querySelector(".obe-reading-stats-validation")?.textContent).toMatch(/1 to 1440|integer/i);
      expect((f.root.querySelector(".obe-reading-stats-save") as HTMLButtonElement | null)?.disabled).toBe(true);
      expect((f.root.querySelector(".obe-reading-stats-minus") as HTMLButtonElement | null)?.disabled).toBe(true);
      expect((f.root.querySelector(".obe-reading-stats-plus") as HTMLButtonElement | null)?.disabled).toBe(true);
      click(f.root.querySelector(".obe-reading-stats-save"));
      expect(f.saveGoal).not.toHaveBeenCalled();
      f.ui.dispose();
    }
  });

  it("steps by five, respects the 1/1440 boundaries, and previews the unchanged actual reading time", () => {
    const f = fixture(); f.ui.show(); click(f.root.querySelector(".obe-reading-stats-goal"));
    const input = editInput(f.root)!;
    expect(input.inputMode).toBe("numeric"); expect(input.value).toBe("30");
    click(f.root.querySelector(".obe-reading-stats-plus")); expect(input.value).toBe("35");
    expect(f.root.querySelector(".obe-reading-stats-preview")?.textContent).toMatch(/26 min/);
    input.value = "1"; input.dispatchEvent(new Event("input", { bubbles: true }));
    expect((f.root.querySelector(".obe-reading-stats-minus") as HTMLButtonElement).disabled).toBe(true);
    click(f.root.querySelector(".obe-reading-stats-plus")); expect(input.value).toBe("6");
    input.value = "1440"; input.dispatchEvent(new Event("input", { bubbles: true }));
    expect((f.root.querySelector(".obe-reading-stats-plus") as HTMLButtonElement).disabled).toBe(true);
    click(f.root.querySelector(".obe-reading-stats-minus")); expect(input.value).toBe("1435");
    f.ui.dispose();
  });

  it("cancels a changed draft without writing and returns focus to the goal row", () => {
    const f = fixture(); f.ui.show();
    const goal = f.root.querySelector<HTMLElement>(".obe-reading-stats-goal")!; goal.focus(); goal.click();
    const input = editInput(f.root)!; input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));
    click(f.root.querySelector(".obe-reading-stats-cancel"));
    expect(f.saveGoal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(goal);
    expect(f.root.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("26 min");
    expect(f.root.querySelector(".obe-reading-stats-goal")?.textContent).toContain("30");
    f.ui.dispose();
  });

  it("returns without a no-op goal write when Save is pressed unchanged", () => {
    const f = fixture(); f.ui.show();
    const goal = f.root.querySelector<HTMLElement>(".obe-reading-stats-goal")!; goal.focus(); goal.click();
    expect(editInput(f.root)?.value).toBe("30");
    click(f.root.querySelector(".obe-reading-stats-save"));
    expect(f.saveGoal).not.toHaveBeenCalled();
    expect(editInput(f.root)).toBeNull();
    expect(document.activeElement).toBe(goal);
    f.ui.dispose();
  });

  it("keeps the trusted preview and original token through an inconclusive save, then retries after subscription recovery", async () => {
    const f = fixture(); f.ui.show(); click(f.root.querySelector(".obe-reading-stats-goal"));
    const input = editInput(f.root)!; input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));
    const originalToken = f.view().goalEdit!;
    const unavailableView: LocalReadingStatsView = { ...f.view(), status: "unavailable", data: null, goalEdit: null,
      error: "private persistence details" };
    f.saveGoal.mockImplementationOnce(async () => {
      f.publish(unavailableView);
      return { status: "failed", view: unavailableView };
    });
    click(f.root.querySelector(".obe-reading-stats-save"));
    await vi.waitFor(() => expect(f.root.querySelector(".obe-reading-stats-validation")?.textContent).toMatch(/not saved|retry/i));
    expect(f.view().status).toBe("unavailable"); expect(f.view().data).toBeNull(); expect(f.view().goalEdit).toBeNull();
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).toContain("Reading statistics are unavailable");
    expect(f.root.querySelector(".obe-reading-stats-status")?.textContent).not.toContain("private persistence details");
    expect(editInput(f.root)?.value).toBe("45");
    expect(f.root.querySelector(".obe-reading-stats-preview")?.textContent).toMatch(/26 min.*19 min to go/);
    expect((f.root.querySelector(".obe-reading-stats-save") as HTMLButtonElement).disabled).toBe(false);

    const recoveredView = readyView();
    f.saveGoal.mockImplementationOnce(async (_minutes, token) => {
      expect(token).toBe(originalToken);
      f.publish(recoveredView);
      return { status: "saved", view: recoveredView };
    });
    click(f.root.querySelector(".obe-reading-stats-save"));
    await vi.waitFor(() => expect(editInput(f.root)).toBeNull());
    expect(f.saveGoal).toHaveBeenCalledTimes(2);
    expect(f.saveGoal.mock.calls[0][0]).toBe(45); expect(f.saveGoal.mock.calls[0][1]).toBe(originalToken);
    expect(f.saveGoal.mock.calls[1][0]).toBe(45); expect(f.saveGoal.mock.calls[1][1]).toBe(originalToken);
    f.ui.dispose();
  });

  it("preserves the draft on a goal conflict, adopts the returned token, and commits once retried", async () => {
    const f = fixture(); f.ui.show(); click(f.root.querySelector(".obe-reading-stats-goal"));
    const input = editInput(f.root)!; input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));
    const initialToken = f.view().goalEdit!;
    const freshToken = opaqueEdit();
    const conflictView = readyView(1_800, 50, freshToken);
    f.saveGoal.mockImplementationOnce(async () => {
      f.publish(conflictView);
      return { status: "conflict", view: conflictView };
    });
    click(f.root.querySelector(".obe-reading-stats-save"));
    await vi.waitFor(() => expect(f.root.querySelector(".obe-reading-stats-validation")?.textContent).toMatch(/changed|conflict|refresh/i));
    expect(editInput(f.root)?.value).toBe("45");
    expect(f.root.querySelector(".obe-reading-stats-preview")?.textContent).toMatch(/15 min/);
    const savedView = readyView(1_800, 45, opaqueEdit());
    if (savedView.data?.schemaVersion !== 2) throw new Error("fixture must use the goal-aware statistics schema");
    savedView.data.revision = 4;
    savedView.data.goal = { currentGoalMinutes: 45, revision: 3,
      changes: [{ date: "2026-11-30", minutes: 30 }, { date: "2026-12-01", minutes: 45 }] };
    f.saveGoal.mockImplementationOnce(async () => {
      f.publish(savedView);
      return { status: "saved", view: savedView };
    });
    click(f.root.querySelector(".obe-reading-stats-save"));
    await vi.waitFor(() => expect(editInput(f.root)).toBeNull());
    expect(f.saveGoal).toHaveBeenCalledTimes(2);
    expect(f.saveGoal.mock.calls[0][0]).toBe(45); expect(f.saveGoal.mock.calls[0][1]).toBe(initialToken);
    expect(f.saveGoal.mock.calls[1][0]).toBe(45); expect(f.saveGoal.mock.calls[1][1]).toBe(freshToken);
    expect(f.root.querySelector(".obe-reading-stats-goal")?.textContent).toContain("45");
    f.ui.dispose();
  });

  it("prevents duplicate submit and component close gestures during an in-flight commit", async () => {
    const f = fixture(); f.ui.show(); click(f.root.querySelector(".obe-reading-stats-goal"));
    const input = editInput(f.root)!; input.value = "45"; input.dispatchEvent(new Event("input", { bubbles: true }));
    let resolveSave!: (result: LocalReadingGoalSaveResult) => void;
    f.saveGoal.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve; }));
    click(f.root.querySelector(".obe-reading-stats-save"));
    await vi.waitFor(() => expect(f.root.querySelector(".obe-reading-stats-save")?.textContent).toContain("Saving"));
    const save = f.root.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!;
    const cancel = f.root.querySelector<HTMLButtonElement>(".obe-reading-stats-cancel")!;
    expect(save.disabled).toBe(true); expect(cancel.disabled).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-header .obe-reading-stats-close")).toBeNull();
    save.click(); cancel.click();
    f.root.querySelector(".obe-reading-stats")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(f.saveGoal).toHaveBeenCalledTimes(1);
    expect(editInput(f.root)).not.toBeNull();
    resolveSave({ status: "saved", view: f.view() });
    await vi.waitFor(() => expect(editInput(f.root)).toBeNull());
    f.ui.dispose();
  });

  it("expands the statistics explanation in place", () => {
    const f = fixture(); f.ui.show();
    const info = f.root.querySelector<HTMLElement>(".obe-reading-stats-info")!;
    click(info);
    expect(info.getAttribute("aria-expanded")).toBe("true");
    expect(f.root.querySelector<HTMLElement>(".obe-reading-stats-main .obe-reading-stats-explanation")?.hidden).toBe(false);
    expect(f.root.querySelector(".obe-reading-stats-main .obe-reading-stats-explanation")?.textContent).toMatch(/current library|five minutes/i);
    expect(f.root.querySelector(".obe-reading-stats-main .obe-reading-stats-explanation")?.textContent).not.toMatch(/90|backup/i);
    f.ui.dispose();
  });

  it("closes from the main surface without save, clear or navigation and restores its entry focus", () => {
    const f = fixture(); f.ui.show(f.trigger); expect(f.trigger.inert).toBe(true);
    expect(f.root.querySelector(".obe-reading-stats-goal")).not.toBeNull();
    expect(f.root.querySelector('[data-action="clear"]')).toBeNull();
    f.root.querySelector<HTMLButtonElement>(".obe-reading-stats-header button")!.click();
    expect(f.onClosed).toHaveBeenCalledExactlyOnceWith(true); expect(f.ui.element.hidden).toBe(true);
    expect(f.trigger.inert).toBe(false); expect(document.activeElement).toBe(f.trigger);
    expect(f.saveGoal).not.toHaveBeenCalled();
    f.ui.dispose(); expect(f.listeners.size).toBe(0);
  });

  it("does not let an old disposed surface unlock the newer surface's background", () => {
    const f = fixture(); f.ui.show(f.trigger);
    const newer = createLocalReadingStatsUi(f.options); newer.show(f.trigger);
    f.ui.dispose(); expect(f.trigger.inert).toBe(true);
    newer.dispose(); expect(f.trigger.inert).toBe(false);
  });

  it("does not steal focus after a user activates another leaf", () => {
    const f = fixture(); f.ui.show(f.trigger);
    const neighbor = document.createElement("button"); document.body.append(neighbor); neighbor.focus();
    f.ui.requestClose(); expect(document.activeElement).toBe(neighbor);
    expect(f.onClosed).toHaveBeenCalledExactlyOnceWith(false); f.ui.dispose();
  });

  it("resolves the replacement trigger after synchronous onClosed teardown/publication", () => {
    const f = fixture(); f.ui.dispose();
    let replacement = f.trigger;
    const ui = createLocalReadingStatsUi({ ...f.options, getReturnFocus: () => replacement, onClosed: () => {
      ui.dispose(); replacement = document.createElement("button"); replacement.textContent = "New summary";
      f.trigger.replaceWith(replacement);
    } });
    ui.show(f.trigger); ui.requestClose(); expect(document.activeElement).toBe(replacement);
  });

  it("does not return focus over a surface opened reentrantly by onClosed", () => {
    const f = fixture(); f.ui.dispose();
    const newer = createLocalReadingStatsUi(f.options);
    const old = createLocalReadingStatsUi({ ...f.options, onClosed: () => { old.dispose(); newer.show(f.trigger); } });
    old.show(f.trigger); old.requestClose();
    expect(newer.element.contains(document.activeElement)).toBe(true); expect(f.trigger.inert).toBe(true);
    old.dispose(); expect(f.trigger.inert).toBe(true); newer.dispose(); expect(f.trigger.inert).toBe(false);
  });

  it("does not let an old close refocus or unlock a newer live surface", () => {
    const f = fixture(); f.ui.show(f.trigger);
    const newer = createLocalReadingStatsUi(f.options); newer.show(f.trigger);
    f.ui.requestClose();
    expect(newer.element.contains(document.activeElement)).toBe(true); expect(f.trigger.inert).toBe(true);
    expect(f.onClosed).toHaveBeenCalledExactlyOnceWith(false);
    f.ui.dispose(); expect(f.trigger.inert).toBe(true); newer.dispose(); expect(f.trigger.inert).toBe(false);
  });

  it("does not restore focus after a reentrant newer show is already disposed", () => {
    const f = fixture(); f.ui.dispose();
    const newer = createLocalReadingStatsUi(f.options);
    const old = createLocalReadingStatsUi({ ...f.options, getReturnFocus: () => f.trigger, onClosed: () => {
      old.dispose(); newer.show(f.trigger); newer.dispose();
    } });
    old.show(f.trigger); old.requestClose();
    expect(document.activeElement).toBe(document.body); expect(f.trigger.inert).toBe(false);
  });

  it("preserves an originally inert sibling instead of unconditionally enabling it", () => {
    const f = fixture(); f.trigger.inert = true; f.trigger.setAttribute("inert", "");
    f.ui.show(f.trigger); f.ui.requestClose();
    expect(f.trigger.inert).toBe(true); expect(f.trigger.hasAttribute("inert")).toBe(true); f.ui.dispose();
  });

  it("selects the local dialog from actual root width and isolates disposal callbacks", () => {
    const f = fixture();
    f.root.getBoundingClientRect = () => ({ width: 900, height: 800, top: 0, left: 0, right: 900, bottom: 800, x: 0, y: 0, toJSON() {} });
    f.ui.show(); expect(f.root.querySelector<HTMLElement>(".obe-reading-stats")!.dataset.surface).toBe("dialog");
    f.setCurrent(false); expect(f.ui.requestClose()).toBe(false); f.ui.dispose();
    f.update({ unsaved: true }); expect(f.onClosed).not.toHaveBeenCalled(); expect(f.root.querySelector(".obe-reading-stats")).toBeNull();
  });

  it("localizes the visible Russian statistics headings and day summary", () => {
    const i18n = createI18n({ initialLocale: "ru", uiCatalogs: { ru: RU_UI_CATALOG, "zh-CN": ZH_CN_UI_CATALOG } });
    const f = fixture(false, i18n.getIntlLocale(), i18n.uiText);
    expect(f.ui.show(f.trigger)).toBe(true);
    expect(f.root.querySelector(".obe-reader-sheet-title")?.textContent).toBe("Статистика чтения");
    expect(f.root.querySelector(".obe-reading-stats-chart")?.getAttribute("aria-label")).toBe("Эта неделя");
    const labels = Array.from(f.root.querySelectorAll(".obe-reading-stats-label"), element => element.textContent);
    expect(labels).toContain("Чтение сегодня");
    expect(labels).toContain("Дней с выполненной целью");
    expect(labels).toContain("Чтение за неделю");
    expect(f.root.querySelector(".obe-reading-stats-days strong")?.textContent).toBe("1 день");
    f.ui.dispose();
  });
});
