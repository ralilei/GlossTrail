/// <reference types="vite/client" />
import { combinedRuntimeSource as mainSource, extractRuntimeClassMethod, extractRuntimeFunction, parseRuntimeSourceFile } from "./helpers/runtime-sources";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHomeLibraryUi, type HomeLibrarySession, type HomeLibraryUiOptions } from "../src/home-library-ui";
import { createLocalReadingStatsUi } from "../src/local-reading-stats-ui";
import { summarizeLocalReadingStats } from "../src/data/local-reading-stats";
import { resolveReadingStatsScope } from "../src/shared-reading-stats-ui-port";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import type { HomeLibrarySnapshot } from "../src/home-library-model";

const ast = parseRuntimeSourceFile(mainSource);
const text = (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(dispose => dispose()); document.body.replaceChildren(); vi.restoreAllMocks(); });
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

// Use the production handoff, native adapter and both Home callbacks. A refresh
// synchronously republishes Home and replaces the statistics entry on both sides.
const methods = [
  "_openV3LocalReadingStats",
  "_openV3LibraryReadingStats",
  "_closeV3LocalReadingStats",
].map(name => extractRuntimeClassMethod(ast, "ReadingLibraryPlugin", name)).join("\n");
const publishCallback = mainSource.match(/library\.setHomeLibraryStatistics\(summary, (.+)\);/)![1];
const homeCallback = mainSource.match(/onOpenStats: ([\s\S]+?),\n      onPreferencesChange:/)![1];
const sessionCallback = mainSource.match(/onSessionChange: ([\s\S]+?),\n      getBookActions:/)![1];
const publishMethod = extractRuntimeClassMethod(ast, "LibraryView", "_publishG2HomeLibrarySnapshot");
const publishSnapshot = new Function(`return ({${publishMethod}})._publishG2HomeLibrarySnapshot;`)() as (snapshot: HomeLibrarySnapshot) => void;
const getStatsHostMethod = extractRuntimeClassMethod(ast, "ReadingLibraryPlugin", "_getV3LocalReadingStats");
const statsPublisherMethod = extractRuntimeClassMethod(ast, "ReadingLibraryPlugin", "_publishV3LocalReadingStats");
const disposeStatsMethod = extractRuntimeClassMethod(ast, "ReadingLibraryPlugin", "_disposeV3LocalReadingStats");
const createStatsPublisher = new Function("summarizeLocalReadingStats", "resolveReadingStatsScope", "LIBRARY_VIEW_TYPE",
  `return class { ${statsPublisherMethod} };`)(summarizeLocalReadingStats, resolveReadingStatsScope, "ob-ebook-library") as new () => {
    _publishV3LocalReadingStats(owner?: unknown): void;
    _v3LocalStats: unknown;
    _dataDisposed: boolean;
    app: unknown;
  };
const createStatsLifecyclePlugin = new Function("createLocalReadingStatsHost", "sharedReadingStatsHost", "isStableId", "pathsOverlap",
  "LEGACY_STATS_EXCHANGE", "requireApiVersion", "summarizeLocalReadingStats", "resolveReadingStatsScope", "LIBRARY_VIEW_TYPE",
  `return class { ${getStatsHostMethod} ${statsPublisherMethod} ${disposeStatsMethod} };`);
const retryV3LocalReadingStats = new Function(`${extractRuntimeFunction(ast, "retryV3LocalReadingStats")}; return retryV3LocalReadingStats;`)();
const openV3LocalReadingStatsSettings = new Function(`${extractRuntimeFunction(ast, "openV3LocalReadingStatsSettings")}; return openV3LocalReadingStatsSettings;`)();
const createPlugin = new Function("createLocalReadingStatsUi", "uiText", "v3ReaderIcon", "getIntlLocale",
  "retryV3LocalReadingStats", "openV3LocalReadingStatsSettings",
  `return class { ${methods} };`)(createLocalReadingStatsUi, text, () => {}, () => "en", retryV3LocalReadingStats, openV3LocalReadingStatsSettings);

function fixture(width = 600, mobile = false, knownZero = false, recordingEnabled = true) {
  const root = document.createElement("div"); document.body.append(root);
  const snapshot: HomeLibrarySnapshot = { workspaceKey: "workspace-test", status: "ready", books: [{
    bookId: "book-B", title: "Book B", authors: [], libraryMembership: { status: "ready", value: "active" },
    reading: { status: "ready", value: { hasResume: true, hasHistory: true } },
    source: { status: "ready", value: "available" }, intent: { status: "ready", value: { wanted: false, completed: false } },
    notes: { status: "ready", value: { highlights: 1, withNotes: 1 } },
  }], stats: { status: "ready", value: { enabled: recordingEnabled, scope: "local", hasRecords: !knownZero, todaySeconds: knownZero ? 0 : 61,
    weekSeconds: knownZero ? 0 : 61, weekDays: knownZero ? 0 : 1 } } };
  const plugin = new createPlugin(), surfaces = createLibrarySurfaceHostFixture(root, mobile), paused: boolean[] = [];
  const unsubscribe = vi.fn(), goalEdit = Object.freeze({}), statsListeners = new Set<(view: unknown) => void>();
  const statsData = { schemaVersion: 2 as const, workspaceKey: snapshot.workspaceKey, deviceScope: "device-test", epoch: 0,
    revision: knownZero ? 1 : 0, days: knownZero ? { "2026-11-11": 0 } : { "2026-11-11": 61 },
    goal: { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-11-01", minutes: 30 }] } };
  const statsState = { status: "ready" as const, enabled: recordingEnabled, recording: false, unsaved: false,
    error: undefined as string | undefined, ownershipReason: undefined as string | undefined };
  const viewSnapshot = () => ({ ...statsState, today: "2026-11-11", goalEdit, data: structuredClone(statsData) });
  const statsService = { saveGoal: vi.fn(async (_minutes: number, _edit: unknown) => ({ status: "saved", view: viewSnapshot() })),
    initialize: vi.fn(async () => viewSnapshot()), setEnabled: vi.fn(async () => true), flush: vi.fn(async () => true), retry: vi.fn(async () => true) };
  const statsHost = { snapshot: viewSnapshot, stats: statsService,
    subscribe: vi.fn((listener: (view: unknown) => void) => { statsListeners.add(listener); return () => { statsListeners.delete(listener); unsubscribe(); }; }),
    refresh: vi.fn(() => {
      paused.push(plugin._v3LocalStats.panels.size > 0); statsListeners.forEach(listener => listener(viewSnapshot()));
      ui.update(library._g2HomeSnapshot);
    }) };
  plugin._v3LocalStats = { panels: new Set(), host: statsHost };
  plugin._getV3LocalReadingStats = () => statsHost;
  const library = { plugin, _g2StatsOpen: new Function(`return (${publishCallback});`).call(plugin), _g2HomeSnapshot: snapshot,
    _g2HomeSession: null as HomeLibrarySession | null, _g2HomeUi: null as ReturnType<typeof createHomeLibraryUi> | null,
    _g2LibraryUi: { grid: { empty: vi.fn(), hidden: false } }, publishSnapshot };
  const isCurrent = () => !plugin._dataDisposed;
  const onOpenStats = new Function("surfaceHost", "isCurrent", "workspaceKey", `return (${homeCallback});`)
    .call(library, surfaces.surfaceHost, isCurrent, snapshot.workspaceKey) as HomeLibraryUiOptions["onOpenStats"];
  const onSessionChange = new Function(`return (${sessionCallback});`).call(library) as HomeLibraryUiOptions["onSessionChange"];
  const ui = createHomeLibraryUi({ root, snapshot, surfaceHost: surfaces.surfaceHost, isCurrent, mobile, uiText: text,
    onOpenBook: vi.fn(), onImport: vi.fn(), onOpenStats, onSessionChange });
  library._g2HomeUi = ui;
  ui.element.getBoundingClientRect = () => DOMRect.fromRect({ width, height: 700 });
  cleanups.push(() => { plugin._closeV3LocalReadingStats(ui.element); ui.dispose(); surfaces.dispose(); });
  const find = (key: string) => ui.element.querySelector<HTMLElement>(`[data-focus="${key}"]`)!;
  const portal = () => surfaces.mount.querySelector<HTMLElement>('[data-library-panel="stats"]');
  async function open() {
    find("stats").focus(); find("stats").click(); await settle();
    expect(portal()).not.toBeNull();
    return portal()!;
  }
  function close(kind: "Escape" | "check" | "backdrop") {
    const active = portal()!;
    if (kind === "Escape") active.querySelector(".obe-reading-stats-day")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    else if (kind === "check") active.querySelector<HTMLButtonElement>(".obe-reading-stats-header button")!.click();
    else active.click();
  }
  return { ui, snapshot, plugin, library, statsHost, statsService, statsState, statsListeners, unsubscribe, paused, surfaces, find, portal, open, close,
    setStats(patch: Partial<typeof statsState>) { Object.assign(statsState, patch); statsListeners.forEach(listener => listener(statsHost.snapshot())); } };
}

describe("Home reading statistics in the Library SDK host", () => {
  it("publishes matching local/shared snapshots and withholds unknown or failed scope instead of falling back", () => {
    type PublisherState = { status: "loading" | "ready" | "unavailable"; enabled: boolean; today: string;
      data: { days: Record<string, number> } | null; error?: string; ownershipReason?: string; unsaved: boolean };
    type SharedSnapshot = { status: "loading" | "ready" | "partial" | "issue" | "unavailable";
      membership: "unknown" | "none" | "active" | "paused"; today: string;
      data: { days: Record<string, number> } | null; unsaved: boolean };
    type Published = { status: string; message?: string; value?: { enabled: boolean; scope: "local" | "shared"; hasRecords: boolean; todaySeconds: number } };
    let state: PublisherState = { status: "ready", enabled: false, today: "2026-11-11", data: { days: {} }, unsaved: false };
    let shared: SharedSnapshot = { status: "loading", membership: "unknown", today: state.today, data: null, unsaved: false };
    const publications: Published[] = [];
    const latest = () => publications.at(-1);
    const plugin = new createStatsPublisher(); plugin._dataDisposed = false;
    const owner = { key: "workspace-test", host: { snapshot: () => state }, shared: { ui: { snapshot: () => shared } } };
    plugin._v3LocalStats = owner;
    const library = { plugin, _g2HomeWorkspace: owner.key, _g2Closed: false,
      setHomeLibraryStatistics: (summary: Published) => { publications.push(summary); } };
    plugin.app = { workspace: { getLeavesOfType: () => [{ view: library }] } };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.status).toBe("ready");
    expect(latest()?.value).toMatchObject({ enabled: false, scope: "local", hasRecords: false, todaySeconds: 0 });
    state = { ...state, enabled: true, data: { days: { [state.today]: 60 } } };
    shared = { status: "ready", membership: "active", today: state.today, data: { days: { [state.today]: 240 } }, unsaved: false };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.value).toMatchObject({ enabled: true, scope: "shared", todaySeconds: 240 });
    shared = { ...shared, status: "partial" };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.value).toMatchObject({ scope: "shared", todaySeconds: 240 });
    shared = { ...shared, status: "loading", membership: "unknown", data: null };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.status).toBe("loading"); expect(latest()?.value).toBeUndefined();
    shared = { ...shared, status: "unavailable" };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.status).toBe("error"); expect(latest()?.value).toBeUndefined();
    shared = { ...shared, status: "ready", membership: "none" };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.value).toMatchObject({ scope: "local", todaySeconds: 60 });
    state = { ...state, ownershipReason: "Reading statistics are recording in another instance" };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.status).toBe("error"); expect(latest()?.value).toBeUndefined();
    state = { status: "unavailable", enabled: false, today: state.today, data: null, error: "Local storage failed", unsaved: false };
    plugin._publishV3LocalReadingStats(owner);
    expect(latest()?.status).toBe("error"); expect(latest()?.value).toBeUndefined();
  });

  it("updates Home on shared contributions without reopening and retires the shared subscription", async () => {
    const key = "workspace-test", today = "2026-11-11", homeRoot = document.createElement("div"); document.body.append(homeRoot);
    const snapshot: HomeLibrarySnapshot = { workspaceKey: key, status: "ready", books: [{
      bookId: "book-B", title: "Book B", authors: [], libraryMembership: { status: "ready", value: "active" },
      reading: { status: "ready", value: { hasResume: true, hasHistory: true } },
      source: { status: "ready", value: "available" }, intent: { status: "ready", value: { wanted: false, completed: false } },
      notes: { status: "ready", value: { highlights: 0, withNotes: 0 } },
    }] };
    type SharedSnapshot = { status: "loading" | "ready" | "partial" | "issue" | "unavailable";
      membership: "unknown" | "none" | "active" | "paused"; today: string;
      data: { days: Record<string, number> } | null; unsaved: boolean };
    let sharedView: SharedSnapshot = { status: "loading", membership: "unknown", today, data: null, unsaved: false };
    const sharedListeners = new Set<(view: SharedSnapshot) => void>(), sharedUnsubscribe = vi.fn();
    const sharedUi = { snapshot: () => sharedView, subscribe(listener: (view: SharedSnapshot) => void) {
      sharedListeners.add(listener); return () => { sharedListeners.delete(listener); sharedUnsubscribe(); };
    } };
    const sharedHost = { ui: sharedUi, dispose: vi.fn(async () => true) };
    const localState = { status: "ready" as const, enabled: true, today, recording: false, unsaved: false,
      data: { days: { [today]: 60 } }, error: undefined as string | undefined, ownershipReason: undefined as string | undefined };
    const localUnsubscribe = vi.fn(), localHost = { ready: Promise.resolve(localState), snapshot: () => localState,
      subscribe: vi.fn(() => localUnsubscribe), dispose: vi.fn(async () => true), stats: { saveGoal: vi.fn() }, refresh: vi.fn() };
    const Plugin = createStatsLifecyclePlugin(() => localHost, () => sharedHost, () => true, () => false,
      "legacy-statistics", () => true, summarizeLocalReadingStats, resolveReadingStatsScope, "ob-ebook-library") as new () => any;
    const plugin = new Plugin(); plugin._dataDisposed = false; plugin.settings = { v3DataEnabled: true };
    plugin._v3WorkspaceId = key; plugin._v3ExpectedWorkspaceId = key;
    plugin._v3RuntimeState = { enabled: true, application: { vaultAdapter: { workspaceRoot: "Books" } } };
    const library: any = { plugin, _g2HomeWorkspace: key, _g2Closed: false, _g2HomeSnapshot: snapshot, _g2HomeUi: null,
      setHomeLibraryStatistics(summary: HomeLibrarySnapshot["stats"], openPanel?: HomeLibraryUiOptions["onOpenStats"]) {
        this._g2HomeSnapshot = { ...this._g2HomeSnapshot, stats: summary }; this._g2StatsOpen = openPanel;
        this._g2HomeUi?.update(this._g2HomeSnapshot);
      } };
    plugin.app = { workspace: { containerEl: homeRoot, getLeavesOfType: () => [{ view: library }] }, vault: { on: () => ({}) } };
    const surfaces = createLibrarySurfaceHostFixture(homeRoot);
    const ui = createHomeLibraryUi({ root: homeRoot, snapshot, surfaceHost: surfaces.surfaceHost, isCurrent: () => true,
      uiText: text, onOpenBook: vi.fn(), onImport: vi.fn(), onOpenStats: vi.fn() });
    library._g2HomeUi = ui;
    const host = plugin._getV3LocalReadingStats(); await settle();
    expect(host).toBe(localHost);
    expect(ui.element.querySelector(".obe-home-library-stats-summary")).toBeNull();
    sharedView = { status: "partial", membership: "active", today, data: { days: { [today]: 300 } }, unsaved: false };
    sharedListeners.forEach(listener => listener(sharedView));
    expect(ui.element.querySelector('[data-focus="stats"]')?.textContent).toContain("Today 5 min");
    expect(ui.element.querySelector('[data-focus="stats"]')?.textContent).toContain("Synced statistics");
    sharedView = { ...sharedView, data: { days: { [today]: 600 } } };
    sharedListeners.forEach(listener => listener(sharedView));
    expect(ui.element.querySelector('[data-focus="stats"]')?.textContent).toContain("Today 10 min");
    expect(library._g2HomeUi).toBe(ui);
    plugin._disposeV3LocalReadingStats(); await plugin._v3LocalStatsRetirement;
    expect(sharedUnsubscribe).toHaveBeenCalledOnce(); expect(sharedListeners.size).toBe(0);
    expect(localUnsubscribe).toHaveBeenCalledOnce();
    ui.dispose(); surfaces.dispose();
  });

  it.each([[0, "0 days"], [1, "1 day"], [2, "2 days"]] as const)(
    "formats the visible and accessible English weekly day summary for %s days",
    (weekDays, expected) => {
      const f = fixture();
      const stats = { enabled: true, scope: "local" as const, hasRecords: true,
        todaySeconds: 60, weekSeconds: 120, weekDays };
      f.ui.update({ ...f.snapshot, stats: { status: "ready", value: stats } });
      const summary = f.find("stats");
      expect(summary.querySelector(".obe-home-library-button-label")?.textContent).toBe(`Today 1 min · ${expected} this week`);
      expect(summary.getAttribute("aria-label")).toBe(`Today 1 min · ${expected} this week · This device`);
    },
  );

  it("opens the read-only statistics surface from the original shelf entry for a known zero", async () => {
    const f = fixture(600, false, true);
    expect(f.find("stats").textContent).toContain("Today 0 min");
    const panel = await f.open();
    expect(panel.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("0 min");
    expect(panel.querySelector(".obe-reading-stats-week strong")?.textContent).toBe("0 min");
    expect(panel.querySelector(".obe-reading-stats-days strong")?.textContent).toBe("0 days");
    f.close("check");
  });

  it("opens the same read-only entry after recording is stopped without showing a numeric summary", async () => {
    const f = fixture(600, false, true, false);
    expect(f.find("stats").textContent).toContain("Reading statistics · This device");
    expect(f.find("stats").textContent).not.toContain("Today");
    const panel = await f.open();
    expect(panel.querySelector(".obe-reading-stats-status")?.textContent).toContain("Reading statistics are turned off");
    expect(panel.querySelector(".obe-reading-stats-today strong")?.textContent).toBe("0 min");
    expect(panel.querySelector(".obe-reading-stats-week strong")?.textContent).toBe("0 min");
    f.close("check");
  });

  it.each([[340, false, "Escape"], [1200, false, "backdrop"], [390, true, "check"]] as const)(
    "uses the native platform, not the leaf width (%ipx, mobile=%s), and restores the republished Home entry on %s", async (width, mobile, kind) => {
      const f = fixture(width, mobile), original = f.find("stats"), modal = await f.open();
      expect(original.isConnected).toBe(false);
      expect(modal.classList.contains("obe-g2-library-sheet-host")).toBe(mobile);
      expect(modal.querySelector(".modal-content .obe-reading-stats-native-content")).not.toBeNull();
      expect(modal.contains(document.activeElement)).toBe(true);
      expect(f.ui.element.querySelector(".obe-reading-stats-overlay")).toBeNull();
      expect(f.ui.scrollElement.inert).not.toBe(true);
      expect(f.ui.scrollElement.hasAttribute("inert")).toBe(false);
      expect(modal.querySelector('input, [data-action="clear"], [data-action="save"]')).toBeNull();
      f.close(kind);
      expect(f.portal()).toBeNull();
      expect(f.plugin._v3LocalStats.panels.size).toBe(0);
      expect(document.activeElement).toBe(f.find("stats"));
      expect(f.paused).toEqual([true, false]);
      expect(f.unsubscribe).toHaveBeenCalledOnce();
    });

  it("saves an edited goal through the captured service token without replacing the native host", async () => {
    const f = fixture(), panel = await f.open(), token = f.statsHost.snapshot().goalEdit;
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-goal")!.click();
    const input = panel.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "45"; input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!.click(); await settle();
    expect(f.statsService.saveGoal).toHaveBeenCalledExactlyOnceWith(45, token);
    expect(panel.querySelector(".obe-reading-stats-input")).toBeNull();
    expect(f.portal()).toBe(panel); expect(f.paused).toEqual([true]);
    f.close("check"); expect(f.portal()).toBeNull(); expect(f.paused).toEqual([true, false]);
  });

  it.each(["Escape", "backdrop"] as const)("intercepts %s once to cancel an edit and leaves the main native panel open", async kind => {
    const f = fixture(), panel = await f.open();
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-goal")!.click();
    const input = panel.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "45"; input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    f.close(kind);
    expect(f.portal()).toBe(panel);
    expect(panel.querySelector(".obe-reading-stats-input")).toBeNull();
    expect(panel.querySelector(".obe-reading-stats-goal")).not.toBeNull();
    expect(f.statsService.saveGoal).not.toHaveBeenCalled();
    expect(f.paused).toEqual([true]);
    f.close("check"); expect(f.portal()).toBeNull(); expect(f.paused).toEqual([true, false]);
  });

  it("blocks dismiss requests while saving but lets owner teardown force-unmount the panel", async () => {
    const f = fixture();
    let completeSave!: (value: any) => void;
    const saving = new Promise<any>(resolve => { completeSave = resolve; });
    f.statsService.saveGoal.mockImplementationOnce(() => saving);
    const panel = await f.open();
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-goal")!.click();
    const input = panel.querySelector<HTMLInputElement>(".obe-reading-stats-input")!;
    input.value = "45"; input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-save")!.click();
    expect(f.statsService.saveGoal).toHaveBeenCalledOnce();
    f.close("Escape"); f.close("backdrop");
    expect(f.portal()).toBe(panel); expect(panel.querySelector(".obe-reading-stats-input")).toBe(input);
    expect(f.statsService.saveGoal).toHaveBeenCalledOnce(); expect(f.paused).toEqual([true]);
    f.plugin._closeV3LocalReadingStats(f.ui.element);
    expect(f.portal()).toBeNull(); expect(f.plugin._v3LocalStats.panels.size).toBe(0);
    expect(f.paused).toEqual([true, false]);
    completeSave({ status: "saved", view: f.statsHost.snapshot() }); await settle();
    expect(panel.isConnected).toBe(false);
  });

  it("keeps the V3 settings jump and retries through the existing host writer", async () => {
    const f = fixture(600, false, true, false), setting = { open: vi.fn(), openTabById: vi.fn() };
    f.plugin.app = { setting }; f.plugin.manifest = { id: "glosstrail" };
    const panel = await f.open();
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-settings")!.click();
    expect(setting.open).toHaveBeenCalledOnce(); expect(setting.openTabById).toHaveBeenCalledExactlyOnceWith("glosstrail");
    f.setStats({ error: "write failed" });
    panel.querySelector<HTMLButtonElement>(".obe-reading-stats-retry")!.click(); await settle();
    expect(f.statsService.retry).toHaveBeenCalledOnce();
    expect(f.statsService.setEnabled).not.toHaveBeenCalled();
    expect(f.statsService.flush).not.toHaveBeenCalled();
    f.close("check");
  });

  it("allows reopening from Home, while keeping statistics out of the Library plus menu", async () => {
    const f = fixture(); await f.open(); f.close("check"); await f.open(); f.close("Escape");
    expect(f.paused).toEqual([true, false, true, false]);
    f.ui.showLibrary(); f.find("library-actions").click();
    expect(f.surfaces.menuElements()).toHaveLength(1);
    expect(f.surfaces.menuElements()[0].textContent).not.toContain("Reading statistics");
  });

  it("lets the next native panel take focus while releasing the statistics pause", async () => {
    const f = fixture(); await f.open();
    f.find("home-search").click();
    const search = f.surfaces.mount.querySelector('[data-library-panel="search"] input');
    expect(search).not.toBeNull(); expect(document.activeElement).toBe(search);
    expect(f.portal()).toBeNull(); expect(f.paused).toEqual([true, false]);
    expect(f.unsubscribe).toHaveBeenCalledOnce();
  });

  it("releases the stats subscription and pause if the SDK refuses to open", () => {
    const f = fixture();
    const scope = { isCurrent: () => true, surfaceHost: {openPanel: () => null} };
    expect(f.plugin._openV3LibraryReadingStats(f.ui.element, () => f.find("stats"), scope)).toBe(false);
    expect(f.plugin._v3LocalStats.panels.size).toBe(0);
    expect(f.paused).toEqual([false]); expect(f.unsubscribe).toHaveBeenCalledOnce();
  });

  it("returns to the nearest surviving Home control when the statistics entry disappears", async () => {
    const f = fixture(), panel = await f.open();
    expect(f.find("all:reading")).toBeTruthy();
    f.library.publishSnapshot({ ...f.snapshot, stats: { status: "error", message: "cleared" } });
    expect(f.ui.element.querySelector('[data-focus="stats"]')).toBeNull();
    f.close("check");
    expect(document.activeElement).toBe(f.find("menu:book-B"));
    expect(f.paused).toEqual([true, false]);
    expect(panel.isConnected).toBe(false);
  });

  it("does not reclaim focus after the user moves to a neighboring leaf", async () => {
    const f = fixture(); await f.open();
    const neighbor = document.createElement("button"); document.body.append(neighbor); neighbor.focus();
    f.close("check"); expect(document.activeElement).toBe(neighbor); expect(f.paused).toEqual([true, false]);
  });

  it("retires on navigation and workspace changes without refocusing an old Home entry", async () => {
    const f = fixture(); await f.open(); f.ui.showLibrary();
    expect(f.portal()).toBeNull(); expect(f.ui.captureSession().route).toBe("library");
    f.ui.showHome(); await f.open();
    const old = f.find("stats"), focus = vi.spyOn(old, "focus");
    f.library.publishSnapshot({ ...f.snapshot, workspaceKey: "workspace-other" });
    expect(f.portal()).toBeNull(); expect(f.plugin._v3LocalStats.panels.size).toBe(0);
    expect(focus).not.toHaveBeenCalled(); expect(f.paused).toEqual([true, false, true, false]);
  });

  it("finds the portal by its owning leaf even after that leaf disconnects", async () => {
    const f = fixture(), modal = await f.open(); f.ui.element.remove();
    expect(modal.isConnected).toBe(true);
    f.plugin._closeV3LocalReadingStats(f.ui.element);
    expect(modal.isConnected).toBe(false); expect(f.paused).toEqual([true, false]);
    expect(f.unsubscribe).toHaveBeenCalledOnce();
  });
});
