import { NEW_LIBRARY_ROOT, DEFAULT_WORKSPACE_ROOT } from "../src/data/workspace-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { captureV3ConfigurationHost, fixtureWorkspaceMarkerReader, readDesktopWorkspaceMarker, v3ConfigurationHostMethods } from "./helpers/v3-configuration-host";
import { combinedRuntimeSource as source, findRuntimeClassMethod } from "./helpers/runtime-sources";
import { getPluginDisplayName } from "../src/plugin-display-name";
import { resolveUiLocale } from "../src/i18n";
import { readReaderPreferences } from "../src/reader-settings";
import { captureV3PluginPreferencePatch, mergeV3PluginPreferencePatch, readV3PluginPreferences } from "../src/v3-plugin-preferences";
import { createHomeLibraryHost } from "../src/home-library-host";
import { mountBackupRestoreSettings } from "../src/backup-restore-ui";
import { startG2AfterLayoutReady } from "../src/data/g2-startup";
import { inspectRestoreActivations } from "../src/data/backup-restore";
import { createDomainError, isSafeRelativePath, isStableId, sameJsonValue } from "../src/data/contracts";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupSnapshot } from "../src/workspace-binding";
import { createWorkspacePaths, isInternalArtifactRoot, artifactWorkspaceRoot } from "../src/data/v3-paths";
import { LEGACY_STATS_EXCHANGE, migrateLegacyReadingStats } from "../src/data/workspace-artifacts";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { readerLoadingSdkDom, realV3ReaderLoadingBindings, v3ReaderLoadingAstSources } from "./helpers/v3-reader-loading-ast";
import { isWorkspaceRecoveryCheckpoint, readingStateCopyProtectionDetail, workspaceActivationFailureDetail, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail } from "../src/data/reader-data-contracts";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const originalDocumentWin = Object.getOwnPropertyDescriptor(document, "win");
beforeEach(() => {
  Object.defineProperty(document, "win", { configurable: true, value: readerLoadingSdkDom(document) });
});
afterEach(() => {
  if (originalDocumentWin) Object.defineProperty(document, "win", originalDocumentWin);
  else Reflect.deleteProperty(document, "win");
});
// All injected globals must come from the runtime module, never a nested local.
// Index once so a single cold, focused case does not repeatedly walk the whole AST.
const declarations = new Map<string, ts.FunctionDeclaration | ts.ClassDeclaration | ts.VariableDeclaration>();
for (const statement of file.statements) {
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
    declarations.set(statement.name.text, statement);
  } else if (ts.isVariableStatement(statement)) {
    for (const variable of statement.declarationList.declarations) {
      if (ts.isIdentifier(variable.name)) declarations.set(variable.name.text, variable);
    }
  }
}
const members = new Map<string, string>();
function declaration(name: string): string {
  const found = declarations.get(name);
  if (!found) throw new Error(`missing ${name}`);
  return ts.isVariableDeclaration(found) ? `const ${found.getText(file)};` : found.getText(file);
}
function method(className: string, name: string, globals: Record<string, unknown> = {}): (...args: any[]) => any {
  const key = `${className}.${name}`;
  const found = members.get(key) || findRuntimeClassMethod(file, className, name)?.getText(file) || "";
  if (!found) throw new Error(`missing ${className}.${name}`);
  members.set(key, found);
  const bindings = { DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, getPluginDisplayName, ...realV3ReaderLoadingBindings, Modal: class {}, Notice: class {}, renderSvgIcon: setSdkIcon,
    requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn(), uiText: (key: string) => key, ...globals };
  return Function(...Object.keys(bindings), `${declaration("unboundLibraryRoot")}\n${v3ReaderLoadingAstSources()}\n${declaration("beginV3OrdinaryLeafRoute")}\n${declaration("settleV3OrdinaryLeafRoute")}\nreturn ({${found}}).${name}`)(...Object.values(bindings));
}
function stateCopyFunctionBindings(): Record<string, (...args: any[]) => any> {
  const names = ["readerHost", "docOf", "winOf", "installV3ReaderKeyboard", "g2Context", "v3HostIsCurrent", "v3NoteRequestOwner", "v3PositionAttemptSettled", "invokeV3UiAction",
    "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
    "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies",
    "openV3ReadingPositionResolution"];
  return Function("Modal", "readingStateCopyProtectionDetail", "uiText",
    `${names.map(declaration).join("\n")} return {${names.join(",")}};`)(class {}, readingStateCopyProtectionDetail, (key: string) => key);
}
function globals(): Record<string, any> {
  const names = ["V3_DEFAULT_SETTINGS", "deviceKeys", "detectDeviceKey", "applyDeviceProfile", "captureDeviceProfile", "obsidianUiLanguage",
    "configurationBlocksData", "initializationUiAvailable", "readablePluginConfiguration", "configuredV3DataEnabled", "v3WorkspaceRecoverySame",
    "v3DiagnosticDataProperty", "v3WorkspaceDiagnosticPath", "sanitizeV3WorkspaceFailureSnapshot", "snapshotV3WorkspaceFailure",
    "V3_SETTING_KEYS", "v3SettingsSnapshot", "mergeV3Settings", "isMobileHost",
    "V3_VIEW_TYPE", "isV3ReaderMode", "readerContentReady", "v3WorkspaceRecoveryState",
    "v3WorkspaceRecoveryIsCurrent", "appendV3WorkspaceFailureFacts", "v3InitializationFailurePresentation", "appendV3WorkspaceRecoveryActions", "mountV3WorkspaceSettingsFailure"];
  const notices: string[] = [];
  const mountBackupRestoreSettingsEntry = Function("uiText", `${declaration("mountBackupRestoreSettingsEntry")}\nreturn mountBackupRestoreSettingsEntry;`)((key: string) => key);
  const bindings = { ...realV3ReaderLoadingBindings, captureV3ConfigurationHost, readDesktopWorkspaceMarker, LIBRARY_VIEW_TYPE: "ob-ebook-library", Platform: { isPhone: false, isTablet: false, isDesktopApp: true }, renderSvgIcon: setSdkIcon,
    getLanguage: () => "ru",
    requestV3ReaderClose: vi.fn(async () => false), Notice: class { constructor(message: string) { notices.push(message); } },
    uiText: (key: string) => key, isV3ManagedPath: () => false, desktopWorkspaceInspection: () => undefined,
    V3_DIAGNOSTIC_BUILD_TAG: "g3-ordinary-open-evidence-1",
    recordV3Diagnostic: vi.fn(), copyV3DiagnosticsForPlugin: vi.fn(async () => undefined), isWorkspaceRecoveryCheckpoint, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail,
    isStableId, isSafeRelativePath, workspaceBindingSnapshot, sameWorkspaceBinding, workspaceBindingPayload, workspaceSetupSnapshot,
    createWorkspacePaths, isInternalArtifactRoot, artifactWorkspaceRoot, workspaceActivationFailureDetail,
    invokeV3UiAction: (action: () => unknown) => action(), mountBackupRestoreSettings, mountBackupRestoreSettingsEntry };
  return { ...bindings, notices, ...Function(...Object.keys(bindings), `${names.map(declaration).join("\n")}\n${v3ReaderLoadingAstSources(names)} return {${names.join(",")}};`)(...Object.values(bindings)) };
}
function settingsElement(tag = "div"): any {
  const element: any = document.createElement(tag);
  element.createEl = (childTag: string, options: any = {}) => {
    const child = settingsElement(childTag);
    if (options.cls) child.className = options.cls;
    if (options.text !== undefined) child.textContent = options.text;
    for (const [key, value] of Object.entries(options.attr || {})) child.setAttribute(key, String(value));
    element.appendChild(child); return child;
  };
  element.createDiv = (cls = "") => element.createEl("div", { cls });
  element.createSpan = (options: any = {}) => element.createEl("span", options);
  element.addClass = (...names: string[]) => { element.classList.add(...names); return element; };
  element.removeClass = (...names: string[]) => { element.classList.remove(...names); return element; };
  element.empty = () => { element.replaceChildren(); return element; };
  element.setText = (text: string) => { element.textContent = text; return element; };
  element.appendText = (text: string) => element.appendChild(document.createTextNode(text));
  return element;
}

function fixture(persisted: any): any {
  const g = globals();
  let disk = structuredClone(persisted);
  const plugin: any = { app: { workspace: { getLeavesOfType: () => [] } },
    settings: { v3DataEnabled: false }, progress: {}, highlights: {}, thumbCache: {}, _technicalHighlights: {}, progressBackups: {},
    _v3RuntimeDispose: null, _installV3WorkspaceExplorerVisibility: vi.fn(),
    loadData: vi.fn(async () => structuredClone(disk)), saveData: vi.fn(async (data: any) => { disk = structuredClone(data); }),
    _loadThumbCache: vi.fn(), _loadProgressFromVault: vi.fn(async () => ({})), _loadHighlightsFromVault: vi.fn(async () => ({})),
    _saveProgressToVault: vi.fn(), _dataFolder: vi.fn(() => "Books"),
  };
  Object.assign(plugin, v3ConfigurationHostMethods);
  const setLocale = vi.fn();
  const preferenceBindings = { ...g, resolveUiLocale, setUiLocale: setLocale, captureV3PluginPreferencePatch, mergeV3PluginPreferencePatch, readV3PluginPreferences, sameJsonValue };
  for (const name of ["loadAll", "_publishV3PluginPreferences", "_saveV3PluginPreferences", "_saveVerifiedPluginConfiguration"]) plugin[name] = method("ReadingLibraryPlugin", name, preferenceBindings);
  for (const name of ["_observeV3WorkspaceRecoveryState", "_configurationUnavailable", "_configurationNeedsReload", "_persistV3WorkspaceBinding"]) plugin[name] = method("ReadingLibraryPlugin", name, g);
  plugin._saveLocalData = method("ReadingLibraryPlugin", "_saveLocalData", g);
  plugin.saveAll = method("ReadingLibraryPlugin", "saveAll", g);
  plugin._disposeV3LocalReadingStats = method("ReadingLibraryPlugin", "_disposeV3LocalReadingStats", g);
  plugin._disposeV3RuntimeBoundary = method("ReadingLibraryPlugin", "_disposeV3RuntimeBoundary", g);
  plugin._v3MaintenanceChanged = method("ReadingLibraryPlugin", "_v3MaintenanceChanged", g);
  return { plugin, g, setLocale, disk: () => disk, external: (data: any) => { disk = structuredClone(data); } };
}
function v3OnlySetting(names: string[]) {
  const control = { setValue() { return this; }, onChange() { return this; }, setDisabled() { return this; } };
  return class {
    setName(name: string) { names.push(name); return this; }
    setDesc(_text: string) { return this; }
    addToggle(callback: (toggle: any) => void) { callback(control); return this; }
    addText() { throw new Error("legacy text setting rendered in V3 mode"); }
    addDropdown() { throw new Error("legacy dropdown rendered in V3 mode"); }
    addButton() { throw new Error("legacy button rendered in V3 mode"); }
  };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("G3 exclusive bootstrap and settings preservation", () => {
  beforeAll(() => { globals(); }, 20000);
  it("switches V3 language back to automatic without rewriting the saved language or other fields", async () => {
    const initial = { settings: { language: "zh-cn", languagePicked: true, pageTurnAnimation: false, perDevice: true,
      deviceProfiles: { desktop: { fontSize: 25 }, phone: { fontSize: 19 } }, mobileTopInset: 24,
      showTechnicalWorkspace: true, aiEnabled: true, aiBase: "https://example.invalid", aiKey: "fixture-only" },
      v3WorkspaceSetup: { opaque: true }, unknown: { retained: true } };
    const { plugin, disk, setLocale } = fixture(initial);
    await plugin.loadAll();
    expect(plugin.settings).toMatchObject({ language: "zh-CN", fontSize: 25 });
    expect(disk()).toEqual(initial);
    await plugin._saveV3PluginPreferences({ languagePicked: false });
    expect(disk()).toEqual({ ...initial, settings: { ...initial.settings, languagePicked: false } });
    expect(plugin._v3PluginPreferences.language).toBe("zh-CN");
    expect(plugin.settings.language).toBe("ru");
    expect(setLocale).toHaveBeenLastCalledWith("ru");
    expect(plugin._saveProgressToVault).not.toHaveBeenCalled();
  });

  it("queues V3 preference, Reader, and binding writes without copying stale keys across owners", async () => {
    const initial = { settings: { v3DataEnabled: true, quoteTemplate: "old", quoteBacklinkLabel: "Old label", aiEnabled: true,
      translateEnabled: false, deviceProfiles: { phone: { fontSize: 28 } }, unknown: { keep: true } } };
    const { plugin, disk, external } = fixture(initial);
    await plugin.loadAll();
    let release!: () => void, entered!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const dispatch = new Promise<void>(resolve => { entered = resolve; });
    plugin.saveData.mockImplementationOnce(async (data: unknown) => { entered(); await hold; external(data); });
    const quote = plugin._saveV3PluginPreferences({ quoteTemplate: "new", quoteBacklinks: false, quoteBacklinkLabel: "Keep label" });
    await dispatch;
    expect(plugin.settings.quoteTemplate).toBe("old");
    plugin.settings.fontSize = 32;
    const reader = plugin.saveAll(); // captured before the quote patch was published
    const association = plugin._persistV3WorkspaceBinding("new-library");
    const translation = plugin._saveV3PluginPreferences({ translateEnabled: true });
    release();
    await Promise.all([quote, reader, association, translation]);
    expect(disk().settings).toMatchObject({ quoteTemplate: "new", quoteBacklinks: false, quoteBacklinkLabel: "Keep label", translateEnabled: true,
      fontSize: 32, aiEnabled: true, deviceProfiles: { phone: { fontSize: 28 } }, unknown: { keep: true } });
    expect(disk().settings.translateTo).toBeUndefined();
    expect(disk().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-library", root: "ob-ebook" });
    expect(plugin._saveProgressToVault).not.toHaveBeenCalled();
  });

  it("refuses inaccessible or malformed fresh configuration and publishes only after a successful save", async () => {
    const initial = { settings: { v3DataEnabled: true, quoteTemplate: "original" }, foreign: true };
    const { plugin, disk, external } = fixture(initial);
    await plugin.loadAll();
    plugin.loadData.mockRejectedValueOnce(new Error("unreadable"));
    await expect(plugin._saveV3PluginPreferences({ quoteTemplate: "draft" })).rejects.toThrow("unreadable");
    external({ settings: [] });
    await expect(plugin._saveV3PluginPreferences({ quoteTemplate: "draft" })).rejects.toThrow("plugin-configuration-unavailable");
    expect(plugin.saveData).not.toHaveBeenCalled();
    expect(disk()).toEqual({ settings: [] });
    external(initial);
    plugin.saveData.mockRejectedValueOnce(new Error("no space"));
    await expect(plugin._saveV3PluginPreferences({ quoteTemplate: "draft" })).rejects.toThrow("no space");
    expect(plugin.settings.quoteTemplate).toBe("original");
    expect(disk()).toEqual(initial);
    await plugin._saveV3PluginPreferences({ quoteTemplate: "draft" });
    expect(plugin.settings.quoteTemplate).toBe("draft");
    expect(disk()).toEqual({ ...initial, settings: { ...initial.settings, quoteTemplate: "draft" } });
  });

  it.each([false, true])("branches on persisted true before legacy hydration (embedded=%s)", async (embedded) => {
    const opaque = { settings: { v3DataEnabled: true, perDevice: true, languagePicked: true, language: "zh-cn", fontSize: 18, pageTurnAnimation: null,
      deviceProfiles: { desktop: { fontSize: 25, theme: "sepia" } }, bookNotePrompted: { old: true }, bookRecords: { old: { secret: 1 } }, promptedRepaired: false },
      ...(embedded ? { progress: { old: { pct: 0.4 } }, thumbCacheVer: 2, thumbCache: { old: "cover" } } : {}), lastBookPath: "Books/old.epub" };
    const { plugin, disk, setLocale } = fixture(opaque);
    await plugin.loadAll();
    expect(plugin.settings.v3DataEnabled).toBe(true);
    expect(plugin.settings.language).toBe("zh-CN");
    expect(setLocale).toHaveBeenCalledExactlyOnceWith("zh-CN");
    expect(plugin.settings.fontSize).toBe(25);
    expect(plugin.settings.theme).toBe("sepia");
    expect(plugin.settings.pageTurnAnimation).toBe(true);
    for (const name of ["_loadThumbCache", "_loadProgressFromVault", "_loadHighlightsFromVault", "_saveProgressToVault", "saveData", "_dataFolder"]) expect(plugin[name]).not.toHaveBeenCalled();
    expect(plugin.settings.bookRecords).toBeUndefined();
    expect(plugin.settings.bookNotePrompted).toBeUndefined();
    expect(plugin.progress).toEqual({});
    expect(plugin.thumbCache).toEqual({});
    expect(plugin._lastBookPath || "").toBe("");
    expect(disk()).toEqual(opaque);
  });

  it.each([false, true])("keeps a saved V3 switch and two-page preference (enabled=%s)", async enabled => {
    const { plugin, disk } = fixture({ settings: { v3DataEnabled: enabled, columns: "2", promptedRepaired: true, figuresShownByDefault: true } });
    await plugin.loadAll();
    expect(plugin.settings.v3DataEnabled).toBe(enabled);
    expect(plugin.settings.columns).toBe("2");
    expect(disk().settings).toMatchObject({ v3DataEnabled: enabled, columns: "2" });
    expect(plugin._loadProgressFromVault).not.toHaveBeenCalled();
  });

  it("preserves fresh top-level, nested book/unknown fields and other-device profiles on both save entry points", async () => {
    const { plugin, external, disk } = fixture({ settings: { v3DataEnabled: true, perDevice: true } });
    await plugin.loadAll();
    const fresh = { foreign: { nested: "external" }, progress: { old: 1 }, lastBookPath: "external.epub", progressBackups: { old: [1] },
      highlightsBackups: { old: [2] }, thumbCacheVer: 2, thumbCache: { old: "opaque cover" },
      settings: { v3DataEnabled: true, bookRecords: { old: { unknown: "external" } }, bookTemplates: { old: "template" }, bookNoteLinks: { old: "note" }, bookNotePrompted: { old: true }, coverFits: { old: "contain" }, bookTags: { old: ["tag"] },
        readingLog: { yesterday: 75 }, lifetimeSeconds: 75, lastBookPath: "settings-external.epub", promptedRepaired: false, figuresShownByDefault: false, unknown: { nested: "external" },
        deviceProfiles: { phone: { fontSize: 42, unknown: 1 }, desktop: { unknown: 2 } } } };
    external(fresh);
    plugin.settings.fontSize = 30;
    plugin.settings.bookRecords = { accidental: {} };
    await plugin.saveAll();
    expect(plugin._saveProgressToVault).not.toHaveBeenCalled();
    const saved = disk();
    expect(saved.foreign).toEqual(fresh.foreign);
    expect(saved.progress).toEqual(fresh.progress);
    expect(saved.lastBookPath).toBe(fresh.lastBookPath);
    for (const key of ["progressBackups", "highlightsBackups", "thumbCacheVer", "thumbCache"]) expect(saved[key]).toEqual((fresh as any)[key]);
    for (const key of ["bookRecords", "bookTemplates", "bookNoteLinks", "bookNotePrompted", "coverFits", "bookTags", "readingLog", "lifetimeSeconds", "lastBookPath", "promptedRepaired", "figuresShownByDefault", "unknown"]) expect(saved.settings[key]).toEqual((fresh.settings as any)[key]);
    expect(saved.settings.deviceProfiles.phone).toEqual(fresh.settings.deviceProfiles.phone);
    expect(saved.settings.deviceProfiles.desktop).toMatchObject({ unknown: 2, fontSize: 30 });
    external({ ...saved, foreign: { nested: "newer" }, settings: { ...saved.settings, unknown: { nested: "newer" } } });
    plugin.settings.libCoverSize = 200;
    await plugin._saveLocalData();
    expect(disk().foreign).toEqual({ nested: "newer" });
    expect(disk().settings.unknown).toEqual({ nested: "newer" });
    expect(disk().settings.libCoverSize).toBe(200);
  });

  it("serializes captured settings updates and recovers its tail without swallowing a save failure", async () => {
    const { plugin, disk } = fixture({ settings: { v3DataEnabled: true } });
    await plugin.loadAll();
    const gate = deferred();
    const save = plugin.saveData;
    plugin.saveData = vi.fn().mockImplementationOnce(async () => { await gate.promise; throw new Error("write failed"); }).mockImplementation(save);
    plugin.settings.fontSize = 20;
    const first = plugin._saveLocalData();
    const rejected = expect(first).rejects.toThrow("write failed");
    await vi.waitFor(() => expect(plugin.saveData).toHaveBeenCalledOnce());
    plugin.settings.fontSize = 30;
    const second = plugin._saveLocalData();
    await Promise.resolve();
    expect(plugin.saveData).toHaveBeenCalledOnce();
    gate.resolve();
    await rejected;
    await second;
    expect(disk().settings.fontSize).toBe(30);
    // Startup, two fresh reads and one verified readback after the successful write.
    expect(plugin.loadData).toHaveBeenCalledTimes(4);
  });

  it("does not let an older successful write overtake a later settings update, and fresh-reads for the next save", async () => {
    const { plugin, disk, external } = fixture({ settings: { v3DataEnabled: true }, opaque: "initial" });
    await plugin.loadAll();
    const gate = deferred();
    const save = plugin.saveData;
    plugin.saveData = vi.fn().mockImplementationOnce(async (data: any) => {
      await gate.promise;
      await save(data);
      external({ ...disk(), opaque: "between own saves", settings: { ...disk().settings, foreign: { changed: true } } });
    }).mockImplementation(save);
    plugin.settings.fontSize = 20;
    const first = plugin._saveLocalData();
    await vi.waitFor(() => expect(plugin.saveData).toHaveBeenCalledOnce());
    plugin.settings.fontSize = 30;
    const second = plugin._saveLocalData();
    await Promise.resolve();
    expect(plugin.saveData).toHaveBeenCalledOnce();
    expect(plugin.saveData.mock.calls[0][0].settings.fontSize).toBe(20);
    gate.resolve();
    await Promise.all([first, second]);
    expect(disk().settings.fontSize).toBe(30);
    expect(disk().opaque).toBe("between own saves");
    expect(disk().settings.foreign).toEqual({ changed: true });
  });

  it("propagates a fresh configuration read failure and allows the next queued save", async () => {
    const { plugin, disk } = fixture({ settings: { v3DataEnabled: true }, opaque: 1 });
    await plugin.loadAll();
    const load = plugin.loadData;
    plugin.loadData = vi.fn().mockRejectedValueOnce(new Error("read failed")).mockImplementation(load);
    await expect(plugin._saveLocalData()).rejects.toThrow("read failed");
    expect(plugin.saveData).not.toHaveBeenCalled();
    plugin.settings.fontSize = 27;
    await plugin._saveLocalData();
    expect(disk().settings.fontSize).toBe(27);
    expect(disk().opaque).toBe(1);
  });

  it("keeps a V3-boot instance exclusive when disabling before and during queued saves", async () => {
    const initial = { settings: { v3DataEnabled: true, bookRecords: { old: { sentinel: 1 } } }, progress: { old: 1 } };
    const { plugin, disk } = fixture(initial);
    await plugin.loadAll();
    const gate = deferred();
    const load = plugin.loadData;
    plugin.loadData = vi.fn().mockImplementationOnce(async () => { await gate.promise; return load(); }).mockImplementation(load);
    const first = plugin._saveLocalData();
    await vi.waitFor(() => expect(plugin.loadData).toHaveBeenCalledOnce());
    plugin.settings.v3DataEnabled = false;
    plugin.settings.fontSize = 35;
    const second = plugin.saveAll();
    gate.resolve();
    await first;
    await second;
    await expect(plugin.saveAll()).rejects.toThrow("plugin-configuration-unavailable");
    expect(plugin.saveData).toHaveBeenCalledOnce();
    expect(disk().settings.v3DataEnabled).toBe(false);
    expect(disk().settings.fontSize).toBe(35);
    expect(disk().settings.bookRecords).toEqual(initial.settings.bookRecords);
    expect(disk().progress).toEqual(initial.progress);
    expect(plugin._saveProgressToVault).not.toHaveBeenCalled();
    const next = fixture(disk()).plugin;
    await next.loadAll();
    expect(next._loadProgressFromVault).not.toHaveBeenCalled();
  });

  it("rejects queued V3 settings saves on disposal, including a pending fresh configuration read", async () => {
    const { plugin } = fixture({ settings: { v3DataEnabled: true } });
    await plugin.loadAll();
    const gate = deferred();
    const load = plugin.loadData;
    plugin.loadData = vi.fn(async () => { await gate.promise; return load(); });
    const first = plugin._saveLocalData();
    const firstRejected = expect(first).rejects.toThrow("plugin-disposed");
    const second = plugin._saveLocalData();
    const secondRejected = expect(second).rejects.toThrow("plugin-disposed");
    await vi.waitFor(() => expect(plugin.loadData).toHaveBeenCalledOnce());
    method("ReadingLibraryPlugin", "onunload", { ...globals(), window: { clearTimeout: vi.fn(), clearInterval: vi.fn() } }).call(plugin);
    gate.resolve();
    await Promise.all([firstRejected, secondRejected]);
    expect(plugin.saveData).not.toHaveBeenCalled();
    expect(plugin.loadData).toHaveBeenCalledOnce();
    await expect(plugin._saveLocalData()).rejects.toThrow("plugin-disposed");
  });

  it("does not even read protected settings maps when loading or saving V3 configuration", async () => {
    const { plugin, g } = fixture({ settings: { v3DataEnabled: true } });
    const settings: any = { v3DataEnabled: true };
    for (const key of ["bookRecords", "bookTemplates", "bookNoteLinks", "bookNotePrompted", "coverFits", "bookTags", "readingLog", "lifetimeSeconds", "promptedRepaired"]) {
      Object.defineProperty(settings, key, { enumerable: false, get: () => { throw new Error(`consumed ${key}`); } });
    }
    plugin.loadData = vi.fn(async () => ({ settings }));
    await plugin.loadAll();
    Object.defineProperty(plugin.settings, "bookRecords", { get: () => { throw new Error("runtime map consumed"); } });
    await plugin._saveLocalData();
    // This added setting preserves old absence as no indentation, rather than
    // changing legacy defaults to the recommended new-install "auto" value.
    expect(g.V3_SETTING_KEYS.filter((key: string) => !Object.hasOwn(g.V3_DEFAULT_SETTINGS, key))).toEqual(["firstLineIndent"]);
    expect(Object.hasOwn(plugin.settings, "firstLineIndent")).toBe(false);
    expect(readReaderPreferences(g.V3_DEFAULT_SETTINGS).firstLineIndent).toBe("none");
    expect(readReaderPreferences(plugin.settings).firstLineIndent).toBe("none");
  });

  it("uses the G3 factory only when enabled and retains the runtime workspaceId without legacy hydration", async () => {
    for (const enabled of [false, true]) {
      const { plugin, io, g } = vaultFixture(enabled);
      for (const name of ["_loadThumbCache", "_loadProgressFromVault", "_loadHighlightsFromVault", "_saveProgressToVault", "saveAll", "_saveLocalData"])
        plugin[name] = vi.fn(plugin[name]);
      const exists = vi.fn(async (_path: string, context: { operationId: string }) => ({ ok: true, value: true, operationId: context.operationId }));
      const list = vi.fn(async (_path: string, context: { operationId: string }) => ({ ok: true, value: [{ path: "ob-ebook/workspace", kind: "folder" }], operationId: context.operationId }));
      const roots = vi.fn(async (context: { operationId: string }) => ({ ok: true, value: [], operationId: context.operationId }));
      const input = { g3: true, vaultAdapter: { exists, list, listRestoreActivationRoots: roots, read: fixtureWorkspaceMarkerReader(() => "runtime-workspace") } };
      plugin._inspectV3RestoreActivations = method("ReadingLibraryPlugin", "_inspectV3RestoreActivations", { ...g, inspectRestoreActivations });
      const validated = vi.fn(async (_context: unknown, _expectedWorkspaceId?: string) => ({ ok: true, value: { workspaceId: "runtime-workspace" }, operationId: "startup" }));
      const initialize = vi.fn(), createEmpty = vi.fn();
      const stopExternal = vi.fn(); const dispose = vi.fn();
      const startExternal = vi.fn(() => ({ ok: true, value: stopExternal, operationId: "external-start" }));
      const createG3 = vi.fn(() => input);
      const createG2 = vi.fn(() => { throw new Error("G2 factory must not be selected by enabled startup"); });
      const createRuntime = vi.fn((_operationId: string, settings: { v3DataEnabled: boolean }, _input: unknown) => ({
        ok: true as const, operationId: "plugin-startup", value: settings.v3DataEnabled
          ? { enabled: true as const, application: { readerDataService: { validateExistingWorkspace: validated,
            initialize, initializeEmptyWorkspace: createEmpty, startExternalFileEvents: startExternal, dispose } } }
          : { enabled: false as const, reason: "flag-off" as const },
      }));
      const adapter = class { constructor(readonly vault: unknown, readonly desktopHost: unknown) {} };
      const start = method("ReadingLibraryPlugin", "_initializeV3RuntimeBoundary", {
        ...g, createG2CompositionInput: createG2, createV3CompositionInput: createG3,
        createV3Runtime: createRuntime, ObsidianVaultAdapter: adapter,
        runtimeWorkspaceVault: (app: any) => new adapter(app.vault, { desktopApp: true, view: window }),
        indexedWorkspaceEvidenceRoots: () => [],
        readCandidateRegistry: async () => ({ books: [], issues: [] }),
        LEGACY_STATS_EXCHANGE,
        migrateLegacyReadingStats,
        createDomainError,
        g2Context: (operationId: string) => ({ operationId, generation: 0, signal: new AbortController().signal }),
        console: { error: vi.fn(), warn: vi.fn() },
      });

      await start.call(plugin);

      expect(createG2).not.toHaveBeenCalled();
      if (enabled) {
        expect(createG3).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ vault: plugin.app.vault,
          desktopHost: { desktopApp: true, view: window } }),
          { kind: "desktop", subscribeLifecycle: expect.any(Function) }, { operationId: undefined });
        expect(createRuntime).toHaveBeenCalledWith("plugin-startup", { v3DataEnabled: true }, input);
        expect(exists).toHaveBeenCalledExactlyOnceWith("ob-ebook", expect.any(Object));
        expect(list).toHaveBeenCalledExactlyOnceWith("ob-ebook", expect.any(Object));
        expect(validated).toHaveBeenNthCalledWith(1, expect.objectContaining({ operationId: "g2-startup" }), undefined);
        expect(validated).toHaveBeenNthCalledWith(2, expect.objectContaining({ operationId: "g2-startup" }), "runtime-workspace");
        expect(roots).toHaveBeenCalledOnce();
        expect(roots.mock.invocationCallOrder[0]).toBeLessThan(validated.mock.invocationCallOrder[0]);
        expect(startExternal).toHaveBeenCalledOnce();
        expect(validated.mock.invocationCallOrder[0]).toBeLessThan(startExternal.mock.invocationCallOrder[0]);
        expect(startExternal.mock.invocationCallOrder[0]).toBeLessThan(validated.mock.invocationCallOrder[1]);
        expect(validated.mock.invocationCallOrder[1]).toBeLessThan(plugin.saveData.mock.invocationCallOrder[0]);
        expect(plugin._v3WorkspaceId).toBe("runtime-workspace");
        expect(plugin._v3RuntimeState.enabled).toBe(true);
        plugin._disposeV3RuntimeBoundary(); plugin._disposeV3RuntimeBoundary();
        expect(stopExternal).toHaveBeenCalledOnce(); expect(dispose).toHaveBeenCalledOnce();
      } else {
        expect(createG3).not.toHaveBeenCalled();
        expect(createRuntime).toHaveBeenCalledWith("plugin-startup", { v3DataEnabled: false }, undefined);
        expect(roots).not.toHaveBeenCalled();
        expect(exists).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled(); expect(validated).not.toHaveBeenCalled();
        expect(startExternal).not.toHaveBeenCalled(); expect(dispose).not.toHaveBeenCalled();
        expect(plugin._v3WorkspaceId).toBeUndefined();
        expect(plugin._v3RuntimeState).toEqual({ enabled: false, reason: "flag-off" });
      }
      expect(initialize).not.toHaveBeenCalled(); expect(createEmpty).not.toHaveBeenCalled();
      expect(io).not.toHaveBeenCalled();
      for (const name of ["_loadThumbCache", "_loadProgressFromVault", "_loadHighlightsFromVault", "_saveProgressToVault", "saveAll", "_saveLocalData"])
        expect(plugin[name]).not.toHaveBeenCalled();
    }
  });

  it("preserves the pending workspace recovery checkpoint through bootstrap and a fresh settings-only save", async () => {
    const operationId = "00000000-0000-4000-8000-000000000001";
    const checkpoint = {
      operationId, mode: "original-marker", targetWorkspaceId: "00000000-0000-4000-8000-000000000002",
      stageRoot: `ob-ebook-staging-${operationId}`, retainedRoot: `ob-ebook-staging-preserved-${operationId}`,
      sourceDigest: "a".repeat(64), targetDigest: "b".repeat(64), phase: "staged",
    };
    const opaque = { foreign: { preserved: true }, v3WorkspaceRecovery: checkpoint,
      settings: { v3DataEnabled: true, language: "en", languagePicked: true } };
    const { plugin, disk } = fixture(opaque);
    await plugin.loadAll();
    expect(plugin._v3WorkspaceRecoveryState).toEqual({ checkpoint, invalid: false });
    for (const name of ["_loadThumbCache", "_loadProgressFromVault", "_loadHighlightsFromVault", "_saveProgressToVault"])
      expect(plugin[name]).not.toHaveBeenCalled();
    plugin.settings.fontSize = 23;
    await plugin._saveLocalData();
    expect(disk().v3WorkspaceRecovery).toEqual(checkpoint);
    expect(disk().foreign).toEqual({ preserved: true });
    expect(disk().settings.fontSize).toBe(23);
  });
});

function vaultFixture(enabled = true): any {
  const g = globals();
  const io = vi.fn(() => { throw new Error("unexpected legacy Vault I/O"); });
  // Marker-name metadata probes are now part of legacy exclusion, never a
  // legacy content read. Keep their ledger separate; every other lookup still traps.
  const markerLookup = vi.fn((_path: string) => null);
  const vault: any = { adapter: { exists: io, read: io, write: io },
    getAbstractFileByPath: (path: string) => ["ob-ebook/workspace", "GlossTrail/workspace"].includes(path) || path.endsWith("/workspace/workspace.json")
      || /^ob-ebook-reading-stats\/[A-Za-z0-9_-]{1,128}(?:\.move\.json)?$/.test(path) ? markerLookup(path) : io(), getFiles: io,
    getMarkdownFiles: io, createFolder: io, create: io, read: io, process: io, modify: io };
  let appData: Record<string, unknown> = { settings: { v3DataEnabled: enabled } };
  const loadData = vi.fn(async () => structuredClone(appData));
  const saveData = vi.fn(async (data: Record<string, unknown>) => { appData = structuredClone(data); });
  const plugin: any = { settings: { v3DataEnabled: enabled }, app: { vault, workspace: {} }, progress: {}, highlights: {}, thumbCache: {},
    progressBackups: {}, _technicalHighlights: {}, _readingDirty: true, _v3RuntimeDispose: null, _settingsSaveTail: Promise.resolve(),
    _v3WorkspaceBinding: workspaceBindingSnapshot(appData), _v3WorkspaceRecoveryState: g.v3WorkspaceRecoveryState(appData),
    _installV3WorkspaceExplorerVisibility: vi.fn(), loadData, saveData, manifest: { dir: ".obsidian/plugins/glosstrail" },
    // This metadata/startup fixture supplies an admitted host location. R5 P0
    // executes the actual host policy with real SDK-shaped folders/ancestors.
    _checkV3CandidateLocation: vi.fn((root: string) => root) };
  plugin.app.plugins = { plugins: { "glosstrail": plugin } };
  Object.assign(plugin, v3ConfigurationHostMethods);
  const callbacks: Array<() => any> = [];
  const win = { clearTimeout: vi.fn(), clearInterval: vi.fn(), setTimeout: vi.fn((fn: () => any) => { callbacks.push(fn); return 1; }) };
  const methods = ["_disposeV3LocalReadingStats", "_disposeV3RuntimeBoundary", "_v3MaintenanceChanged"];
  const bindings = { ...g, window: win, erPath: (x: string) => x, console };
  for (const name of methods) plugin[name] = method("ReadingLibraryPlugin", name, bindings);
  for (const spyName of ["_loadThumbCache", "_loadProgressFromVault", "_loadHighlightsFromVault", "_saveProgressToVault", "saveAll", "_saveLocalData"]) {
    plugin[spyName] = vi.fn(async () => undefined);
  }
  plugin._persistV3WorkspaceBinding = method("ReadingLibraryPlugin", "_persistV3WorkspaceBinding", bindings);
  plugin._persistV3WorkspaceRecoveryCheckpoint = method("ReadingLibraryPlugin", "_persistV3WorkspaceRecoveryCheckpoint", bindings);
  return { plugin, io, markerLookup, vault, g, callbacks, bindings, appData: () => structuredClone(appData),
    externalData: (data: Record<string, unknown>) => { appData = structuredClone(data); } };
}

function confirmedLibraryCreation(plugin: any, targetWorkspaceId: string) {
  const record: any = { kind: "create", controller: new AbortController(), bindingConfirmed: true,
    expectedBinding: plugin._v3WorkspaceBinding, expectedPin: plugin._v3ExpectedWorkspaceId, runtime: plugin._v3RuntimeState,
    targetWorkspaceId };
  record.current = () => plugin._v3LibraryCreation === record && !record.controller.signal.aborted
    && plugin._v3ExpectedWorkspaceId === record.expectedPin && plugin._v3RuntimeState === record.runtime;
  plugin._v3LibraryCreation = record;
  return record;
}

function restoreStartupFixture(inspection: any, workspaceId = "restored-workspace") {
  const { plugin, g, appData } = vaultFixture();
  const diagnostics = ["v3DiagnosticDataProperty", "v3WorkspaceDiagnosticPath", "sanitizeV3WorkspaceFailureSnapshot", "snapshotV3WorkspaceFailure"];
  const snapshotV3WorkspaceFailure = Function("workspaceRecoveryFailureDetail", "isSafeRelativePath", `${diagnostics.map(declaration).join("\n")} return snapshotV3WorkspaceFailure;`)(workspaceRecoveryFailureDetail, isSafeRelativePath);
  const inspect = vi.fn(async (context: { operationId: string }) => inspection.error
    ? { ok: false, operationId: context.operationId, error: inspection.error }
    : { ok: true, operationId: context.operationId, value: { kind: "restore-activation-inspection", ...inspection } });
  plugin._inspectV3RestoreActivations = inspect;
  const validate = vi.fn(async (context: { operationId: string }) => ({ ok: true, operationId: context.operationId, value: { workspaceId } }));
  const initialize = vi.fn(), createEmpty = vi.fn(), stopWatch = vi.fn();
  const watch = vi.fn(() => ({ ok: true, value: stopWatch, operationId: "watch" }));
  const adapter = {
    read: fixtureWorkspaceMarkerReader(() => workspaceId),
    exists: vi.fn(async (_path: string, context: { operationId: string }) => ({ ok: true, operationId: context.operationId, value: true })),
    list: vi.fn(async (_path: string, context: { operationId: string }) => ({ ok: true, operationId: context.operationId, value: [{ path: "ob-ebook/workspace", kind: "folder" }] })),
  };
  const application = { readerDataService: { validateExistingWorkspace: validate, initialize, initializeEmptyWorkspace: createEmpty, startExternalFileEvents: watch, dispose: vi.fn() } };
  const start = method("ReadingLibraryPlugin", "_initializeV3RuntimeBoundary", {
    ...g, workspaceActivationFailureDetail, snapshotV3WorkspaceFailure,
    ObsidianVaultAdapter: class {}, createV3CompositionInput: () => ({ vaultAdapter: adapter }),
    runtimeWorkspaceVault: () => adapter,
    indexedWorkspaceEvidenceRoots: () => [],
    readCandidateRegistry: async () => ({ books: [], issues: [] }),
    LEGACY_STATS_EXCHANGE,
    migrateLegacyReadingStats,
    createDomainError,
    createV3Runtime: () => ({ ok: true, value: { enabled: true, application } }),
    g2Context: (operationId: string) => ({ operationId, generation: 0, signal: new AbortController().signal }), console: { error: vi.fn(), warn: vi.fn() },
  });
  return { plugin, inspect, validate, initialize, createEmpty, watch, stopWatch, appData, start };
}

describe("G5 restore activation startup protection", () => {
  it.each(["pending", "invalid"].flatMap(status => [false, true].map(createEmpty => ({ status, createEmpty }))))("blocks $status activation evidence before validation or initialization (createEmpty=$createEmpty)", async ({ status, createEmpty }) => {
    const f = restoreStartupFixture({ blocked: true, records: [{ root: "evidence", status, workspaceId: "restored-workspace" }] });
    const bindingAuthorization = createEmpty ? confirmedLibraryCreation(f.plugin, "new-workspace") : undefined;
    expect(await f.start.call(f.plugin, { createEmpty, bindingAuthorization })).toBe(false);
    expect(f.inspect).toHaveBeenCalledOnce(); expect(f.validate).not.toHaveBeenCalled();
    expect(f.initialize).not.toHaveBeenCalled(); expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.plugin._v3WorkspaceFailure.phase).toBe("checkpoint");
  });

  it("fails closed when activation evidence cannot be read", async () => {
    const f = restoreStartupFixture({ error: { code: "failed", message: "evidence unreadable" } });
    expect(await f.start.call(f.plugin)).toBe(false);
    expect(f.validate).not.toHaveBeenCalled(); expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.plugin._v3WorkspaceFailure.phase).toBe("checkpoint");
  });

  it("does not enable startup when validated identity metadata fails read-back", async () => {
    const f = restoreStartupFixture({ blocked: false, records: [] });
    f.plugin.saveData.mockRejectedValueOnce(new Error("metadata write failed"));
    expect(await f.start.call(f.plugin)).toBe(false);
    expect(f.validate).toHaveBeenCalledTimes(2); expect(f.watch).toHaveBeenCalledOnce();
    expect(f.validate.mock.invocationCallOrder[1]).toBeLessThan(f.plugin.saveData.mock.invocationCallOrder[0]);
    expect(f.stopWatch).toHaveBeenCalledOnce();
    expect(f.plugin._v3RuntimeState).toEqual({ enabled: false, reason: "not-wired" });
    expect(f.plugin._v3WorkspaceFailure.phase).toBe("identity");
    expect(f.appData()).not.toHaveProperty("v3WorkspaceBinding");
    expect(f.plugin._v3WorkspaceBinding.kind).toBe("unbound");
  });

  it.each([false, true])("pins the validated current identity rather than completed history (multiple histories=%s)", async multiple => {
    const records = [{ root: "evidence", status: "settled", workspaceId: "restored-workspace" }];
    if (multiple) records.push({ root: "other", status: "settled", workspaceId: "another-workspace" });
    const f = restoreStartupFixture({ blocked: false, records }, "current-workspace");
    expect(await f.start.call(f.plugin)).toBe(true);
    expect(f.validate).toHaveBeenNthCalledWith(1, expect.objectContaining({ operationId: "g2-startup" }), undefined);
    expect(f.validate).toHaveBeenNthCalledWith(2, expect.objectContaining({ operationId: "g2-startup" }), "current-workspace");
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("current-workspace");
    expect(f.plugin._v3WorkspaceId).toBe("current-workspace");
    expect(f.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", workspaceId: "current-workspace" });
    expect(f.appData().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "current-workspace", root: "ob-ebook" });
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.inspect.mock.invocationCallOrder[0]).toBeLessThan(f.validate.mock.invocationCallOrder[0]);
    expect(f.watch.mock.invocationCallOrder[0]).toBeLessThan(f.validate.mock.invocationCallOrder[1]);
    expect(f.validate.mock.invocationCallOrder[1]).toBeLessThan(f.plugin.saveData.mock.invocationCallOrder[0]);
    expect(f.watch).toHaveBeenCalledOnce();
    expect(f.initialize).not.toHaveBeenCalled(); expect(f.createEmpty).not.toHaveBeenCalled();
  });

  it("still rejects changing the current session identity despite completed restore history", async () => {
    const f = restoreStartupFixture({ blocked: false, records: [{ root: "evidence", status: "settled", workspaceId: "restored-workspace" }] });
    f.plugin._v3ExpectedWorkspaceId = "protected-workspace";
    expect(await f.start.call(f.plugin)).toBe(false);
    expect(f.validate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "g2-startup" }), "protected-workspace");
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("protected-workspace");
    expect(f.initialize).not.toHaveBeenCalled(); expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.plugin._v3WorkspaceFailure.phase).toBe("identity");
  });

  it("refuses direct empty-workspace activation without host-owned confirmation", async () => {
    const f = restoreStartupFixture({ blocked: false, records: [{ root: "evidence", status: "settled", workspaceId: "restored-workspace" }] });
    f.createEmpty.mockResolvedValueOnce({ ok: true, operationId: "g2-startup", value: { workspaceId: "new-workspace" } });
    expect(await f.start.call(f.plugin, { createEmpty: true })).toBe(false);
    expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.appData()).not.toHaveProperty("v3WorkspaceBinding");
    expect(f.plugin._v3WorkspaceFailure.phase).toBe("identity");
  });

  it("creates an empty workspace only for a host-owned confirmed record and persists its identity", async () => {
    const f = restoreStartupFixture({ blocked: false, records: [{ root: "evidence", status: "settled", workspaceId: "restored-workspace" }] }, "new-workspace");
    f.createEmpty.mockResolvedValueOnce({ ok: true, operationId: "g2-startup", value: { workspaceId: "new-workspace" } });
    const record = confirmedLibraryCreation(f.plugin, "new-workspace");
    expect(await f.start.call(f.plugin, { createEmpty: true, bindingAuthorization: record })).toBe(true);
    expect(f.createEmpty).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "g2-startup" }));
    expect(f.inspect.mock.invocationCallOrder[0]).toBeLessThan(f.createEmpty.mock.invocationCallOrder[0]);
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("new-workspace");
    expect(f.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", workspaceId: "new-workspace" });
    expect(f.appData().v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "new-workspace", root: "ob-ebook" });
    expect(f.validate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "g2-startup" }), "new-workspace");
    expect(f.validate.mock.invocationCallOrder[0]).toBeLessThan(f.plugin.saveData.mock.invocationCallOrder[0]);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.watch).toHaveBeenCalledOnce(); expect(f.initialize).not.toHaveBeenCalled();
  });
});

describe("G5 restored identity compatibility with G4 repair", () => {
  it.each(["pending", "invalid", "read-error"])("refuses %s before recovery can stage or change assets", async scenario => {
    const f = restoreStartupFixture(scenario === "read-error" ? { error: { code: "failed", message: "unreadable evidence" } }
      : { blocked: true, records: [{ root: "evidence", status: scenario, workspaceId: "restored-workspace" }] });
    const check = method("ReadingLibraryPlugin", "_validateV3WorkspaceRecoveryRestoreHistory", { ...globals(), createDomainError });
    await expect(check.call(f.plugin, "original-marker", { operationId: "admission", generation: 0, signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: scenario === "read-error" ? "failed" : "conflict" });
    expect(f.inspect).toHaveBeenCalledOnce(); expect(f.validate).not.toHaveBeenCalled();
    expect(f.initialize).not.toHaveBeenCalled(); expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.plugin._v3RecoveryVolatileCheckpoint).toBeUndefined(); expect(f.plugin._v3ExpectedWorkspaceId).toBeUndefined();
  });

  it.each(["new-identity", "foreign-resume", "foreign-pin", "original-marker", "resume"])("leaves %s admission to ordinary recovery without adding a completed-history pin", async scenario => {
    const f = restoreStartupFixture({ blocked: false, records: [{ root: "evidence", status: "settled", workspaceId: "restored-workspace" }] });
    if (scenario === "resume" || scenario === "foreign-resume") f.plugin._v3WorkspaceRecoveryState = { checkpoint: { mode: "original-marker", targetWorkspaceId: scenario === "resume" ? "restored-workspace" : "foreign-workspace" } };
    if (scenario === "foreign-pin") f.plugin._v3ExpectedWorkspaceId = "protected-workspace";
    const before = structuredClone(f.plugin._v3WorkspaceRecoveryState);
    const mode = scenario === "new-identity" ? "new-identity" : scenario.endsWith("resume") ? "resume" : "original-marker";
    const check = method("ReadingLibraryPlugin", "_validateV3WorkspaceRecoveryRestoreHistory", { ...globals(), createDomainError });
    await expect(check.call(f.plugin, mode, { operationId: "admission", generation: 0, signal: new AbortController().signal })).resolves.toBeUndefined();
    expect(f.plugin._v3ExpectedWorkspaceId).toBe(scenario === "foreign-pin" ? "protected-workspace" : undefined);
    expect(f.plugin._v3WorkspaceRecoveryState).toEqual(before); expect(f.plugin._v3RecoveryVolatileCheckpoint).toBeUndefined();
    expect(f.inspect).toHaveBeenCalledOnce(); expect(f.validate).not.toHaveBeenCalled(); expect(f.watch).not.toHaveBeenCalled();
    expect(f.createEmpty).not.toHaveBeenCalled(); expect(f.initialize).not.toHaveBeenCalled();
  });
});

describe("G3 legacy route and stale callback isolation", () => {
  it("guards a direct mobile constructor before legacy paginator setup", async () => {
    const { plugin, io, g } = vaultFixture();
    const cls = declaration("V3MobileReaderModal");
    class Modal { contentEl = { empty: vi.fn(), replaceChildren: vi.fn() }; close = vi.fn(); constructor(_app: unknown) {} }
    const Constructor = Function("Modal", "attachSpreadChangeSave", ...Object.keys(g), `return (${cls});`)(Modal, () => ({}), ...Object.values(g));
    const book = { path: "Books/old.epub", extension: "epub" };
    const modal = new Constructor(plugin.app, plugin, book);
    expect(modal._legacyBlocked).toBe(true);
    expect(modal.file).toBeNull();
    await modal.onOpen();
    await modal.onClose();
    expect(modal.close).toHaveBeenCalledOnce();
    expect(io).not.toHaveBeenCalled();
  });

  it("still dispatches a valid V3 mobile bookId after safe-area setup without any legacy call", async () => {
    const { plugin, io, g } = vaultFixture();
    const openHost = vi.fn(async () => undefined);
    const element = () => ({ addClass: vi.fn(), classList: { add: vi.fn() }, style: { setProperty: vi.fn() } });
    const buildOriginalUi = vi.fn();
    plugin._revealReaderTarget = vi.fn();
    const reader: any = { plugin, _v3BookId: "book-id", modalEl: element(), containerEl: element(), contentEl: element(),
      scope: { keys: [] }, _applyTheme: vi.fn(), _buildDOM: buildOriginalUi, close: io };
    const observe = vi.fn();
    await method("ReaderModal", "_openReaderUi", { ...g, openV3ReaderHost: openHost, subscribeUiLocale: vi.fn(),
      docOf: () => ({ querySelectorAll: () => [], body: {} }), MutationObserver: class { observe = observe; },
    }).call(reader);
    expect(openHost).toHaveBeenCalledExactlyOnceWith(reader, "book-id");
    expect(buildOriginalUi).toHaveBeenCalledOnce();
    expect(plugin._revealReaderTarget).toHaveBeenCalledExactlyOnceWith(reader);
    expect(observe).not.toHaveBeenCalled();
    expect(reader.containerEl.classList.add).toHaveBeenCalledWith("obe-fullscreen-container");
    expect(reader.contentEl.classList.add).toHaveBeenCalledWith("obe-fullscreen-content");
    expect(reader.modalEl.addClass).toHaveBeenCalledWith("obe-fullscreen-modal");
    expect(io).not.toHaveBeenCalled();
  });

  it("keeps the actual V3 host fail-closed after startup rejection instead of creating a legacy reader", async () => {
    const { plugin, io, g } = vaultFixture();
    plugin._v3Startup = Promise.resolve().then(() => { throw new Error("initialization failed"); });
    plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    const contentEl: any = { createDiv: () => ({ parentElement: contentEl, setAttribute: vi.fn(), setText: vi.fn() }) };
    const reader: any = { plugin, contentEl, containerEl: document.createElement("div"), areaEl: { empty: vi.fn(), addClass: vi.fn(), removeClass: vi.fn() },
      hlPopup: {}, closePanel: vi.fn(), ensureBookRecord: io };
    reader.leaf = { view: reader };
    const status = vi.fn();
    const bindings = { ...g, ...realV3ReaderLoadingBindings, ...stateCopyFunctionBindings(), window: { clearTimeout: vi.fn() }, Modal: class {},
      svgIcon: setSdkIcon, requestV3ReaderClose: vi.fn(async () => false), closeOwnedV3ReaderHost: vi.fn(),
      clearFoundIn: vi.fn(), clearV3SemanticReturn: vi.fn(),
      nextV3ReaderToken: (host: any) => (host._v3Token = 1), resolveV3ReaderLayout: vi.fn(),
      updateV3SelectionActions: vi.fn(), refreshV3ReaderHostLocale: vi.fn(),
      setV3ReaderStatus: status, closeV3ReaderPanel: vi.fn(), V3ReaderSession: io, console: { error: vi.fn() },
      failV3ReaderOpening: (_reader: unknown, _error: unknown, settle: () => void) => settle(),
      beginV3OpeningEvidence: vi.fn(() => null), recordV3OpeningException: vi.fn() };
    const open = Function(...Object.keys(bindings), `${v3ReaderLoadingAstSources()}\n${declaration("openV3ReaderHost")}; return openV3ReaderHost;`)(...Object.values(bindings));
    await open(reader, "book-id");
    expect(status).toHaveBeenLastCalledWith(reader, "Reader unavailable");
    expect(io).not.toHaveBeenCalled();
  });
});

describe("G3 workspace restoration before layout readiness", () => {
  function gate<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  }
  async function turns() { for (let i = 0; i < 16; i++) await Promise.resolve(); }
  function startupFixture(scheduleStartup = true) {
    const callbacks: Array<() => void> = [];
    const workspace = { layoutReady: false,
      onLayoutReady(callback: () => void) { if (this.layoutReady) callback(); else callbacks.push(callback); },
      finishLayout() { this.layoutReady = true; for (const callback of callbacks.splice(0)) callback(); },
      on: vi.fn(() => ({})) };
    const initialized = gate();
    const service = {};
    const plugin: any = { settings: { v3DataEnabled: true }, app: { workspace }, _g2Readers: new Set(),
      _installV3WorkspaceExplorerVisibility: vi.fn(),
      _v3MaintenanceChanged: method("ReadingLibraryPlugin", "_v3MaintenanceChanged", globals()),
      _v3RuntimeState: { enabled: false, reason: "not-wired" } };
    plugin.app.plugins = { plugins: { "glosstrail": plugin } };
    const initialize = vi.fn(async () => {
      await initialized.promise;
      plugin._v3WorkspaceId = restoredWorkspaceId;
      plugin._v3ExpectedWorkspaceId = restoredWorkspaceId;
      plugin._v3RuntimeState = { enabled: true, application: { readerDataService: service } };
    });
    if (scheduleStartup) {
      plugin._v3Startup = startG2AfterLayoutReady(workspace, initialize);
      // The plugin onload boundary reports startup failures; this fixture observes the same rejection.
      void plugin._v3Startup.catch(() => undefined);
    }
    return { workspace, initialized, service, plugin, initialize };
  }
  function libraryFixture() {
    const f = startupFixture();
    const listed = gate();
    const element = settingsElement();
    const errors = vi.fn();
    const library: any = { plugin: f.plugin, app: f.plugin.app, contentEl: element, containerEl: element,
      _buildG2LibraryPresentation: vi.fn(function (this: any) { this._grid = {}; this._g2LibraryUi = { input: {}, grid: settingsElement() }; }),
      _mountG2HomeLibraryUi: vi.fn(function (this: any) { this._g2HomeUi = { update: vi.fn() }; }),
      _prepareG2LibraryCovers: vi.fn(), _watchG2Candidates: vi.fn(),
      _showG2LibraryState: vi.fn(), refreshG2Library: vi.fn(() => listed.promise) };
    library.leaf = { view: library };
    const gValues = globals();
    const captureG2LibraryRefresh = Function("LIBRARY_VIEW_TYPE", "console",
      `${declaration("captureG2LibraryRefresh")} return captureG2LibraryRefresh;`)(gValues.LIBRARY_VIEW_TYPE, { error: errors });
    const activationGlobals = { ...gValues, createHomeLibraryHost, captureG2LibraryRefresh,
      ResizeObserver: class { observe = vi.fn(); disconnect = vi.fn(); },
      window: { clearTimeout: vi.fn(), setTimeout: vi.fn(() => 1) },
      autoFocus: vi.fn(), blurOnTapOutside: vi.fn(), console: { error: errors } };
    library._publishG2HomeLibrarySnapshot = method("LibraryView", "_publishG2HomeLibrarySnapshot");
    library._activateG2Library = method("LibraryView", "_activateG2Library", activationGlobals);
    library.openG2Library = method("LibraryView", "openG2Library", activationGlobals);
    const open = method("LibraryView", "onOpen", globals());
    library._cancelG2CoverSizing = method("LibraryView", "_cancelG2CoverSizing");
    library._disposeG2LibraryCovers = method("LibraryView", "_disposeG2LibraryCovers");
    library.onClose = method("LibraryView", "onClose");
    return { ...f, library, listed, errors, open: () => open.call(library) };
  }
  const restoredWorkspaceId = "123e4567-e89b-12d3-a456-426614174000";
  function readerFixture(scheduleStartup = true) {
    const f = startupFixture(scheduleStartup);
    const loaded = gate();
    const pages = gate();
    const status = vi.fn();
    const errors = vi.fn();
    const sessionLoad = vi.fn(async (bookId: string) => {
      await loaded.promise;
      return { ok: true, value: { generation: 1, data: { metadata: { title: bookId }, annotations: [] },
        publication: { content: () => [], metadata: () => ({ format: "epub" }), navigation: () => ({ entries: [] }) } } };
    });
    const sessions: any[] = [];
    class Session {
      currentGeneration = 1;
      currentBookId: string | null = null;
      constructor() { sessions.push(this); }
      isCurrent() { return true; }
      hasUnsettledBookResponsibility() { return false; }
      async load(bookId: string) { this.currentBookId = bookId; return sessionLoad(bookId); }
      subscribeBook() { return { ok: true, value: vi.fn() }; }
      restoreReadingState = vi.fn(async () => ({ ok: true, value: { kind: "none" } }));
      isNavigationCurrent() { return true; }
      dispose = vi.fn(async () => ({ ok: true }));
    }
    const bindings: Record<string, any> = { ...globals(), Modal: class {}, readingStateCopyProtectionDetail, window,
      clearFoundIn: vi.fn(), clearV3SemanticReturn: vi.fn(), closeV3HighlightPopup: vi.fn(),
      updateV3SelectionActions: vi.fn(), refreshV3ReaderHostLocale: vi.fn(), setV3ReaderStatus: status,
      closeV3ReaderPanel: vi.fn(), V3ReaderSession: Session, beginV3OpeningEvidence: () => null,
      recordV3OpeningException: vi.fn(), v3BacklinkRequestOwnsHost: () => false,
      buildV3ReaderPages: vi.fn(async () => { await pages.promise; return [0, 1]; }),
      updateV3ReaderPageUI: vi.fn(), buildV3ReaderTocPanel: vi.fn(), refreshV3BookProjection: vi.fn(async () => undefined),
      g2Context: () => ({}), console: { error: errors, debug: vi.fn() },
      retainV3Draft: vi.fn() };
    Object.assign(bindings, Function(...Object.keys(bindings), `${["readerHost", "docOf", "winOf", "installV3ReaderKeyboard", "v3HostIsCurrent", "v3NoteRequestOwner", "v3PositionAttemptSettled",
      "v3StateCopyOwner", "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
      "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies",
      "openV3ReadingPositionResolution", "resolveV3ReaderLayout", "nextV3ReaderToken", "disposeV3ReaderSession", "installV3LocalReadingStats",
      "v3BacklinkRequestOwnsHost", "installV3BufferedWriteLifecycle", "openV3ReaderHost", "closeV3ReaderHost",
      "closeOwnedV3ReaderHost", "failV3ReaderOpening"].map(declaration).join("\n")}\n      ${v3ReaderLoadingAstSources()} return { openV3ReaderHost, closeV3ReaderHost, disposeV3ReaderSession, beginV3ReaderLoading,
        disposeV3ReaderLoading, adoptV3ReaderLoading, v3ReaderLoadingIsCurrent, startV3ReaderHost };`)(...Object.values(bindings)));
    const originalOnOpen = method("ReaderView", "onOpen", { ...bindings, subscribeUiLocale: vi.fn(),
      ResizeObserver: class { observe() {} }, readerContentReady: () => false });
    class ReaderShell {
      plugin = f.plugin;
      app = f.plugin.app;
      leaf: any = { view: this, detach: vi.fn(() => this.onClose()) };
      contentEl = { empty: vi.fn(), createDiv: () => ({ parentElement: this.contentEl, setAttribute: vi.fn(), setText: vi.fn() }) };
      containerEl = document.createElement("div");
      areaEl: any;
      hlPopup: any;
      pager = { builtWidth: 900 };
      _uiBindings = { bindAttribute: vi.fn() };
      buildDOM() { this.areaEl = { empty: vi.fn(), addClass: vi.fn(), removeClass: vi.fn() }; this.hlPopup = {}; }
      registerEvent = vi.fn();
      onOpen() { return originalOnOpen.call(this); }
      onClose() { return bindings.closeV3ReaderHost(this); }
    }
    const Constructor = Function("V3DesktopReaderBase", ...Object.keys(bindings), `${v3ReaderLoadingAstSources()}\n${declaration("V3ReaderView")} return V3ReaderView;`)(ReaderShell, ...Object.values(bindings));
    const reader = new Constructor();
    f.plugin._g2Readers.add(reader);
    return { ...f, reader, sessions, loaded, pages, sessionLoad, status, errors, bindings };
  }

  it("lets restored Library onOpen release the workspace while real startup and listing remain pending", async () => {
    const f = libraryFixture();
    let returned = false;
    const opening = f.open().then(() => { returned = true; });
    try {
      await turns();
      expect(returned).toBe(true);
      expect(f.workspace.layoutReady).toBe(false);
      expect(f.initialize).not.toHaveBeenCalled();
      expect(f.library.refreshG2Library).not.toHaveBeenCalled();
      expect(f.library._g2Service).toBeNull();
      f.workspace.finishLayout();
      await turns();
      expect(f.library.refreshG2Library).not.toHaveBeenCalled();
      f.initialized.resolve();
      await turns();
      expect(f.library.refreshG2Library).toHaveBeenCalledOnce();
      let listed = false;
      void f.library._g2Opening.then(() => { listed = true; });
      await turns();
      expect(listed).toBe(false);
      f.listed.resolve();
      await f.library._g2Opening;
      expect(listed).toBe(true);
      expect(f.library._g2Service).toBe(f.service);
    } finally {
      f.workspace.finishLayout(); f.initialized.resolve(); f.listed.resolve();
      await opening;
    }
  });

  it("lets restored Reader onOpen/setState release the workspace without claiming data/layout readiness", async () => {
    const f = readerFixture();
    await f.reader.onOpen();
    let returned = false;
    const opening = f.reader.setState({ bookId: "restored-book", workspaceId: restoredWorkspaceId }).then(() => { returned = true; });
    let ready = false;
    void f.reader._v3LayoutReady.then(() => { ready = true; });
    try {
      await turns();
      expect(returned).toBe(true);
      expect(f.reader.getState()).toEqual({ bookId: "restored-book", workspaceId: restoredWorkspaceId });
      expect(f.reader._v3Session).toBeUndefined();
      expect(f.reader._v3Publication).toBeNull();
      expect(f.reader._v3ActionsEnabled).toBe(false);
      expect(ready).toBe(false);
      expect(f.initialize).not.toHaveBeenCalled();
      expect(f.sessionLoad).not.toHaveBeenCalled();
      f.workspace.finishLayout();
      await turns();
      expect(f.sessionLoad).not.toHaveBeenCalled();
      f.initialized.resolve();
      await turns();
      expect(f.sessionLoad).toHaveBeenCalledExactlyOnceWith("restored-book");
      expect(ready).toBe(false);
      f.loaded.resolve();
      await turns();
      expect(ready).toBe(false);
      f.pages.resolve();
      await f.reader._v3HostOpening;
      expect(await f.reader._v3LayoutReady).toMatchObject({ bookId: "restored-book", session: f.sessions[0] });
      expect(f.sessions[0].restoreReadingState).toHaveBeenCalledOnce();
    } finally {
      f.workspace.finishLayout(); f.initialized.resolve(); f.loaded.resolve(); f.pages.resolve();
      await opening;
    }
  });

  it("still awaits the actual Library listing when layout is already ready", async () => {
    const f = libraryFixture();
    f.workspace.finishLayout(); f.initialized.resolve();
    let returned = false;
    const opening = f.open().then(() => { returned = true; });
    try {
      await turns();
      expect(f.library.refreshG2Library).toHaveBeenCalledOnce();
      expect(returned).toBe(false);
      f.listed.resolve(); await opening;
      expect(returned).toBe(true);
    } finally { f.listed.resolve(); await opening; }
  });

  it("still awaits Reader load, pages and state restoration when layout is already ready", async () => {
    const f = readerFixture();
    f.workspace.finishLayout(); f.initialized.resolve();
    await f.reader.onOpen();
    let returned = false;
    const opening = f.reader.setState({ bookId: "ready-book", workspaceId: restoredWorkspaceId }).then(() => { returned = true; });
    try {
      await turns();
      expect(f.sessionLoad).toHaveBeenCalledOnce();
      expect(returned).toBe(false);
      f.loaded.resolve(); await turns();
      expect(returned).toBe(false);
      f.pages.resolve(); await opening;
      expect(f.sessions[0].restoreReadingState).toHaveBeenCalledOnce();
      expect(returned).toBe(true);
    } finally { f.loaded.resolve(); f.pages.resolve(); await opening; }
  });

  it.each(["close", "unload", "owner", "disable"])("fences a restored Library after %s even if startup rejects late", async (exit) => {
    for (const rejects of [false, true]) {
      const f = libraryFixture();
      await f.open();
      const pending = f.library._g2Opening;
      if (exit === "close") f.library.onClose();
      if (exit === "unload") f.plugin._dataDisposed = true;
      if (exit === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (exit === "disable") f.plugin.settings.v3DataEnabled = false;
      f.library._showG2LibraryState.mockClear();
      f.workspace.finishLayout();
      if (rejects) f.initialized.reject(new Error("late startup rejection")); else f.initialized.resolve();
      await pending;
      expect(f.library.refreshG2Library).not.toHaveBeenCalled();
      expect(f.library._showG2LibraryState).not.toHaveBeenCalled();
      expect(f.library._g2Service).toBeNull();
      expect(f.errors).not.toHaveBeenCalled();
    }
  });

  it.each(["owner", "disable"])("does not publish a restored Library list after %s changes during the actual query", async (exit) => {
    for (const succeeds of [true, false]) {
      const f = libraryFixture(), listing = gate<any>();
      const listBooks = vi.fn(() => listing.promise);
      Object.assign(f.service, { listBooks });
      const initialBooks = [{ bookId: "previous-book" }];
      Object.assign(f.library, { _g2Books: initialBooks, _setG2LibraryStatus: vi.fn(), _renderG2LibraryBooks: vi.fn() });
      f.library.refreshG2Library = method("LibraryView", "refreshG2Library", { g2Context: () => ({}), console: { error: f.errors } });
      await f.open(); f.workspace.finishLayout(); f.initialized.resolve();
      try {
        await turns(); expect(listBooks).toHaveBeenCalledOnce();
        // The real Home host may publish its owned loading state. Only the
        // subsequent stale list result must leave this exact state untouched.
        const previous = f.library._g2Books, snapshot = f.library._g2HomeSnapshot;
        const update = f.library._g2HomeUi.update, updates = update.mock.calls.length;
        if (exit === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
        else f.plugin.settings.v3DataEnabled = false;
        f.library._showG2LibraryState.mockClear();
        listing.resolve(succeeds ? { ok: true, value: [{ bookId: "old-owner-book" }] }
          : { ok: false, error: { code: "failed", message: "stale list failure" } });
        await f.library._g2Opening;
        expect(f.library._g2Books).toBe(previous);
        expect(f.library._g2HomeSnapshot).toBe(snapshot);
        expect(update).toHaveBeenCalledTimes(updates);
        expect(f.library._renderG2LibraryBooks).not.toHaveBeenCalled();
        expect(f.library._setG2LibraryStatus).not.toHaveBeenCalled();
        expect(f.library._showG2LibraryState).not.toHaveBeenCalled();
        expect(f.errors).not.toHaveBeenCalled();
      } finally {
        listing.resolve({ ok: true, value: [] }); await f.library._g2Opening;
      }
    }
  });

  it("gives only the latest restored Library controller the startup continuation", async () => {
    const f = libraryFixture();
    await f.open();
    const first = f.library._g2Opening;
    const controller = f.library._g2Controller;
    await f.open();
    expect(controller.signal.aborted).toBe(true);
    f.workspace.finishLayout(); f.initialized.resolve(); f.listed.resolve();
    await Promise.all([first, f.library._g2Opening]);
    expect(f.library.refreshG2Library).toHaveBeenCalledOnce();
  });

  it("shows a failed restored Library startup instead of leaving its shell permanently loading", async () => {
    const f = libraryFixture();
    await f.open();
    const rejected = expect(f.library._g2Opening).rejects.toThrow("startup failed");
    f.workspace.finishLayout(); f.initialized.reject(new Error("startup failed"));
    await rejected;
    expect(f.library._showG2LibraryState).toHaveBeenLastCalledWith("error", "Could not initialize the reading library.");
    expect(f.errors).toHaveBeenCalledOnce();
    expect(f.library.refreshG2Library).not.toHaveBeenCalled();
  });

  it.each(["close", "unload", "owner", "replace", "disable"])("fences a restored Reader after %s even if startup rejects late", async (exit) => {
    for (const rejects of [false, true]) {
      const f = readerFixture();
      await f.reader.onOpen(); await f.reader.setState({ bookId: "old-book" });
      const pending = f.reader._v3HostOpening;
      const layout = f.reader._v3LayoutReady;
      if (exit === "close") await f.reader.onClose();
      if (exit === "unload") f.plugin._dataDisposed = true;
      if (exit === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (exit === "replace") f.reader.leaf.view = { plugin: f.plugin };
      if (exit === "disable") f.plugin.settings.v3DataEnabled = false;
      f.status.mockClear();
      f.workspace.finishLayout();
      if (rejects) f.initialized.reject(new Error("late startup rejection")); else f.initialized.resolve();
      await pending;
      expect(await layout).toBeNull();
      expect(f.sessionLoad).not.toHaveBeenCalled();
      expect(f.status).not.toHaveBeenCalled();
      expect(f.bindings.notices).toEqual([]);
      expect(f.errors).not.toHaveBeenCalled();
    }
  });

  it("preserves each accepted restored identity but loads only final A after pre-layout A/B/A switches", async () => {
    const f = readerFixture();
    await f.reader.onOpen(); await f.reader.setState({ bookId: "book-A", workspaceId: restoredWorkspaceId });
    expect(f.reader.getState()).toEqual({ bookId: "book-A", workspaceId: restoredWorkspaceId });
    const first = f.reader._v3HostOpening;
    const firstLayout = f.reader._v3LayoutReady;
    await f.reader.setState({ bookId: "book-B", workspaceId: restoredWorkspaceId });
    expect(f.reader.getState()).toEqual({ bookId: "book-B", workspaceId: restoredWorkspaceId });
    const second = f.reader._v3HostOpening;
    const secondLayout = f.reader._v3LayoutReady;
    await f.reader.setState({ bookId: "book-A", workspaceId: restoredWorkspaceId });
    expect(f.reader.getState()).toEqual({ bookId: "book-A", workspaceId: restoredWorkspaceId });
    expect(await firstLayout).toBeNull(); expect(await secondLayout).toBeNull();
    expect(f.initialize).not.toHaveBeenCalled();
    expect(f.sessionLoad).not.toHaveBeenCalled();
    f.workspace.finishLayout(); f.initialized.resolve(); f.loaded.resolve(); f.pages.resolve();
    await Promise.all([first, second, f.reader._v3HostOpening]);
    expect(f.sessionLoad).toHaveBeenCalledExactlyOnceWith("book-A");
    expect(await f.reader._v3LayoutReady).toMatchObject({ bookId: "book-A" });
    expect(f.reader._v3BookTitle).toBe("book-A");
  });

  it("fences delayed old SDK hooks after pre-host Close and a replacement plugin route", async () => {
    const f = readerFixture(false);
    const reader = f.reader;
    const leaf = reader.leaf;
    f.plugin.app.plugins = { plugins: { "glosstrail": f.plugin } };
    reader._v3BookId = "old-book";
    const oldOpening = { plugin: f.plugin, target: leaf, bookId: "old-book", route: 101, cancelled: false };
    f.plugin._v3OrdinaryOpening = oldOpening;
    reader._v3OrdinaryRouteIntent = oldOpening;
    leaf._v3OrdinaryRouteIntent = oldOpening;
    const oldLoading = f.bindings.beginV3ReaderLoading(f.plugin, "old-book", reader.containerEl,
      { target: leaf, ordinaryOpening: oldOpening });
    const close = oldLoading.ui.element.querySelector(".obe-reader-loading-close") as HTMLButtonElement | null;
    if (!close) throw new Error("missing real loading Close control");
    close.click();
    expect(oldOpening.cancelled).toBe(true);
    expect(f.plugin._v3OrdinaryOpening).toBeNull();
    expect(oldLoading.disposed).toBe(true);

    const replacement: any = { app: f.plugin.app, settings: { v3DataEnabled: true }, _dataDisposed: false,
      _v3RuntimeState: { enabled: true }, _v3BacklinkRequest: 0 };
    replacement.app.plugins.plugins["glosstrail"] = replacement;
    const nextOpening = { plugin: replacement, target: leaf, bookId: "new-book", route: 102, cancelled: false };
    replacement._v3OrdinaryOpening = nextOpening;
    leaf._v3OrdinaryRouteIntent = nextOpening;
    const newLoading = f.bindings.beginV3ReaderLoading(replacement, "new-book", reader.containerEl,
      { target: leaf, ordinaryOpening: nextOpening });
    const oldLoadCount = f.sessionLoad.mock.calls.length;

    await reader.onOpen();
    await reader.setState({ bookId: "old-book", _v3OpeningRoute: oldOpening.route });
    await f.bindings.startV3ReaderHost(reader, "old-book");
    expect(f.bindings.adoptV3ReaderLoading(reader, "old-book", reader._v3SwitchRequest)).toBeNull();

    expect(f.sessionLoad).toHaveBeenCalledTimes(oldLoadCount);
    expect(reader._v3Loading).toBeUndefined();
    expect(reader._v3Session).toBeUndefined();
    expect(newLoading.disposed).toBe(false);
    expect(newLoading.ui.active).toBe(true);
    expect(newLoading.ui.element.parentElement).toBe(reader.containerEl);
    expect(replacement._v3ReaderLoading).toBe(newLoading);
    expect(f.plugin._v3ReaderLoading).toBeNull();
    f.bindings.disposeV3ReaderLoading(newLoading);
  });

  it("settles a rejected restored Reader startup without an unhandled rejection or repeated failure notice", async () => {
    const f = readerFixture();
    await f.reader.onOpen(); await f.reader.setState({ bookId: "failed-book" });
    const layout = f.reader._v3LayoutReady;
    f.workspace.finishLayout(); f.initialized.reject(new Error("startup failed"));
    await f.reader._v3HostOpening;
    expect(await layout).toBeNull();
    expect(f.status).toHaveBeenCalledWith(f.reader, "Reader unavailable");
    expect(f.sessionLoad).not.toHaveBeenCalled();
    expect(f.bindings.notices).toEqual(["Could not display book safely"]);
    expect(f.reader.leaf.detach).not.toHaveBeenCalled();
    expect(f.reader.leaf.view).toBe(f.reader);
    expect(f.plugin._g2Readers.has(f.reader)).toBe(true);
    expect(f.reader._v3HostClosePromise).toBeFalsy();
    expect(f.reader._v3Loading.ui.element.dataset.state).toBe("error");
    await vi.waitFor(() => expect(f.reader._v3Loading.retryable).toBe(true));
    expect(f.reader._v3Loading.ui.element.parentElement).toBe(f.reader.containerEl);
  });

  it("keeps the public Reader route fail-closed while restored workspace startup is pending", async () => {
    const f = readerFixture(), getLeaf = vi.fn(() => f.reader.leaf);
    Object.assign(f.workspace, { getLeavesOfType: () => [], getLeaf, revealLeaf: vi.fn(async () => undefined) });
    const open = method("ReadingLibraryPlugin", "openReaderForBook", { ...f.bindings, isMobileHost: () => false });
    try {
      expect(open.call(f.plugin, "route-book")).toBeUndefined();
      expect(getLeaf).not.toHaveBeenCalled();
      expect(f.initialize).not.toHaveBeenCalled(); expect(f.sessionLoad).not.toHaveBeenCalled();
      expect(f.bindings.notices).toEqual(["Reader unavailable"]);
      f.workspace.finishLayout(); f.initialized.resolve(); await f.plugin._v3Startup;
      expect(getLeaf).not.toHaveBeenCalled(); expect(f.sessionLoad).not.toHaveBeenCalled();
    } finally { f.workspace.finishLayout(); f.initialized.resolve(); }
  });

  it("does not bypass the runtime gate for ordinary opens after workspace layout is ready", async () => {
    const f = readerFixture();
    f.workspace.layoutReady = true;
    const open = method("ReadingLibraryPlugin", "openReaderForBook", { ...f.bindings, isMobileHost: () => false });
    expect(open.call(f.plugin, "unavailable-book")).toBeUndefined();
    expect(f.bindings.notices).toEqual(["Reader unavailable"]);
    f.initialized.resolve(); f.workspace.finishLayout(); await f.plugin._v3Startup;
  });

  async function wirePluginOnload(f: ReturnType<typeof readerFixture>) {
    const plugin = f.plugin;
    plugin.settings.onboarded = true;
    plugin.settings.lastSeenVersion = "current";
    plugin.manifest = { version: "current" };
    plugin._localizedCommands = [];
    plugin._bookLocalizedCommands = [];
    plugin.loadAll = vi.fn(async () => undefined);
    plugin._initializeV3RuntimeBoundary = f.initialize;
    plugin.registerExtensions = vi.fn((extensions: string[], type: string) => {
      expect(extensions).toEqual(["epub"]); expect(type).toBe("v3");
    });
    for (const name of ["register", "registerView", "registerEvent", "registerObsidianProtocolHandler", "addSettingTab", "addRibbonIcon"]) plugin[name] = vi.fn();
    plugin.addCommand = vi.fn((command) => command);
    class InfoModal {}
    await method("ReadingLibraryPlugin", "onload", { ...f.bindings, startG2AfterLayoutReady, subscribeUiLocale: vi.fn(),
      autoFocus: vi.fn(), V3_VIEW_TYPE: "v3", LIBRARY_VIEW_TYPE: "library", V3DesktopReaderBase: InfoModal, V3ReaderView: InfoModal,
      V3LibraryView: InfoModal, V3SettingsTab: InfoModal }).call(plugin);
  }

  it("reports actual onload startup rejection only once across the restored Reader task", async () => {
    const f = readerFixture(false);
    await wirePluginOnload(f);
    await f.reader.onOpen(); await f.reader.setState({ bookId: "failed-book" });
    f.workspace.finishLayout(); f.initialized.reject(new Error("startup failed"));
    await f.reader._v3HostOpening; await f.reader._v3HostClosePromise;
    expect(f.bindings.notices).toEqual(["The library runtime could not be started"]);
    expect(await f.reader._v3LayoutReady).toBeNull();
    expect(f.sessionLoad).not.toHaveBeenCalled();
  });

  it.each(["unload", "owner", "disable"])("does not initialize the actual stale onload owner after %s before layout", async (exit) => {
    const f = readerFixture(false);
    await wirePluginOnload(f);
    if (exit === "unload") f.plugin._dataDisposed = true;
    if (exit === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
    if (exit === "disable") f.plugin.settings.v3DataEnabled = false;
    f.plugin._v3Exclusive = true;
    f.workspace.finishLayout(); f.initialized.resolve();
    await f.plugin._v3Startup;
    expect(f.initialize).not.toHaveBeenCalled();
    expect(f.bindings.notices).toEqual([]);
  });

  it("does not let a late rejected old load close or notify the newer Reader book", async () => {
    const f = readerFixture();
    const late = gate<any>();
    f.sessionLoad.mockImplementationOnce(() => late.promise);
    await f.reader.onOpen(); await f.reader.setState({ bookId: "first-book", workspaceId: restoredWorkspaceId });
    const first = f.reader._v3HostOpening;
    f.workspace.finishLayout(); f.initialized.resolve(); await turns();
    expect(f.sessionLoad).toHaveBeenCalledExactlyOnceWith("first-book");
    f.loaded.resolve(); f.pages.resolve();
    await f.reader.setState({ bookId: "latest-book", workspaceId: restoredWorkspaceId });
    const layout = f.reader._v3LayoutReady;
    expect(f.errors.mock.calls, "the newer opening must be healthy before the old load rejects").toEqual([]);
    expect(f.bindings.notices).toEqual([]);
    f.status.mockClear();
    late.reject(new Error("late old load rejection"));
    await first;
    expect(await layout).toMatchObject({ bookId: "latest-book" });
    expect(f.reader._v3BookTitle).toBe("latest-book");
    expect(f.status).not.toHaveBeenCalled();
    expect(f.bindings.notices).toEqual([]);
    expect(f.reader.leaf.detach).not.toHaveBeenCalled();
  });
});

describe("G3 deferred onload routes", () => {
  it.each(["normal", "failed-init", "disposed"])("runs actual V3 onload lifecycle and commands (%s)", async (variant) => {
    const { plugin, g, disk } = fixture({ settings: { v3DataEnabled: true }, opaque: { old: 1 } });
    const ready: Array<() => any> = [];
    const protocols = new Map<string, (params: any) => any>();
    const commands: any[] = [];
    const unexpected = vi.fn(() => { throw new Error("unexpected legacy callback"); });
    plugin.app = { workspace: { getActiveViewOfType: () => null, onLayoutReady: (callback: () => any) => { ready.push(callback); }, on: unexpected }, vault: { on: unexpected, getAbstractFileByPath: unexpected } };
    plugin.manifest = { version: "new" };
    plugin._g2Readers = new Set();
    plugin._localizedCommands = [];
    plugin._initializeV3RuntimeBoundary = vi.fn(async () => { if (variant === "failed-init") throw new Error("init failed"); });
    for (const name of ["register", "registerView", "registerEvent", "addSettingTab"]) plugin[name] = vi.fn();
    plugin.registerExtensions = vi.fn((extensions: string[], type: string) => {
      expect(extensions).toEqual(["epub"]);
      expect(type).toBe("v3");
    });
    plugin.addRibbonIcon = vi.fn(() => ({ setAttribute: vi.fn() }));
    plugin.addCommand = vi.fn((command: any) => { commands.push(command); return command; });
    plugin.registerObsidianProtocolHandler = (name: string, callback: (params: any) => any) => protocols.set(name, callback);
    class ViewStub { open = vi.fn(); }
    const errors = vi.fn();
    const onload = method("ReadingLibraryPlugin", "onload", {
      ...g, startG2AfterLayoutReady, subscribeUiLocale: vi.fn(), autoFocus: vi.fn(), V3_VIEW_TYPE: "v3", LIBRARY_VIEW_TYPE: "library",
      V3ReaderView: ViewStub, V3LibraryView: ViewStub, V3SettingsTab: ViewStub, console: { error: errors },
    });
    await onload.call(plugin);
    expect(plugin.registerExtensions).toHaveBeenCalledExactlyOnceWith(["epub"], "v3");
    expect(ready).toHaveLength(1);
    if (variant === "disposed") {
      plugin._initializeV3RuntimeBoundary = method("ReadingLibraryPlugin", "_initializeV3RuntimeBoundary", { ...g, createV3CompositionInput: unexpected });
      method("ReadingLibraryPlugin", "onunload", { ...g, window: { clearTimeout: vi.fn(), clearInterval: vi.fn() } }).call(plugin);
    }
    await Promise.all(ready.map((callback) => callback()));
    await plugin._v3Startup.catch(() => undefined);
    expect([...protocols.keys()]).toEqual(["ob-ebook-open"]);
    await protocols.get("ob-ebook-open")!({ book: "old-id" });
    expect(commands.map((command) => command.id)).toEqual([
      "open-library", "open-library-window", "show-onboarding", "search-in-book", "backup-and-restore", "retry-v3-workspace", "recover-v3-workspace",
      "copy-v3-workspace-diagnostics", "copy-v3-diagnostics",
    ]);
    const diagnosticsCommand = commands.find((command) => command.id === "copy-v3-diagnostics");
    expect(diagnosticsCommand.checkCallback(true)).toBe(variant !== "disposed");
    const backupCommand = commands.find((command) => command.id === "backup-and-restore");
    const openBackup = plugin._openV3BackupRestoreDialog = vi.fn();
    expect(backupCommand.checkCallback(true)).toBe(variant !== "disposed");
    expect(openBackup).not.toHaveBeenCalled();
    expect(backupCommand.checkCallback(false)).toBe(variant !== "disposed");
    expect(openBackup).toHaveBeenCalledTimes(variant === "disposed" ? 0 : 1);
    expect(disk().opaque).toEqual({ old: 1 });
    expect(plugin.saveData).not.toHaveBeenCalled();
    if (variant === "failed-init") {
      expect(plugin._v3RuntimeState).toEqual({ enabled: false, reason: "not-wired" });
      expect(errors).toHaveBeenCalledOnce();
    }
  });
});

describe("G4 Library owned layout tasks", () => {
  function ownedTasks() {
    let next = 0;
    const frames = new Map<number, () => void>(), timers = new Map<number, () => void>();
    const clock = {
      requestAnimationFrame: (callback: () => void) => { frames.set(++next, callback); return next; },
      cancelAnimationFrame: (id: number) => frames.delete(id),
      setTimeout: (callback: () => void, _delay: number) => { timers.set(++next, callback); return next; },
      clearTimeout: (id: number) => timers.delete(id),
    };
    const app: any = { plugins: { plugins: {} } };
    const plugin = { app, settings: { v3DataEnabled: true }, _dataDisposed: false,
      _v3MaintenanceChanged: method("ReadingLibraryPlugin", "_v3MaintenanceChanged", globals()) };
    app.plugins.plugins["glosstrail"] = plugin;
    const library: any = { app, plugin, _g2Controller: new AbortController(), _g2Closed: false,
      _grid: document.createElement("div"), contentEl: { empty: vi.fn(), replaceChildren: vi.fn() }, _sizeCovers: vi.fn(),
      _coverResizeObs: { disconnect: vi.fn() } };
    library._scheduleG2CoverSizing = method("LibraryView", "_scheduleG2CoverSizing", { window: clock });
    // Resolve the cleanup only when the production method calls it, so the old implementation reaches the actual RED assertion.
    library._cancelG2CoverSizing = () => method("LibraryView", "_cancelG2CoverSizing", { window: clock }).call(library);
    library._disposeG2LibraryCovers = method("LibraryView", "_disposeG2LibraryCovers");
    library.onClose = method("LibraryView", "onClose", { window: clock });
    const take = () => { const callbacks = [...frames.values(), ...timers.values()]; frames.clear(); timers.clear(); return callbacks; };
    return { library, frames, timers, clock, take, run: () => take().forEach((callback) => callback()) };
  }

  it("cancels frame and delayed cover work and drops the old grid on close", () => {
    const f = ownedTasks(); f.library._scheduleG2CoverSizing();
    expect([f.frames.size, f.timers.size]).toEqual([1, 3]);
    f.library.onClose();
    expect([f.frames.size, f.timers.size]).toEqual([0, 0]);
    f.run(); expect(f.library._sizeCovers).not.toHaveBeenCalled();
    expect(f.library._grid).toBeNull();
  });

  it("coalesces repeated renders while preserving every current sizing phase", () => {
    const f = ownedTasks();
    for (let index = 0; index < 20; index++) f.library._scheduleG2CoverSizing();
    expect([f.frames.size, f.timers.size]).toEqual([1, 3]);
    f.run(); expect(f.library._sizeCovers).toHaveBeenCalledTimes(4);
    expect([f.frames.size, f.timers.size]).toEqual([0, 0]);
  });

  it("does not let an already queued old callback act on a reopened Library", () => {
    const f = ownedTasks(); f.library._scheduleG2CoverSizing();
    const stale = f.take(); f.library.onClose();
    f.library._g2Closed = false; f.library._g2Controller = new AbortController();
    f.library._scheduleG2CoverSizing();
    stale.forEach((callback) => callback());
    expect(f.library._sizeCovers).not.toHaveBeenCalled();
    f.run(); expect(f.library._sizeCovers).toHaveBeenCalledTimes(4);
  });

  it("ignores an old queued batch even when the controller has not changed", () => {
    const f = ownedTasks(); f.library._scheduleG2CoverSizing(); const stale = f.take();
    f.library._scheduleG2CoverSizing(); stale.forEach((callback) => callback());
    expect(f.library._sizeCovers).not.toHaveBeenCalled();
    f.run(); expect(f.library._sizeCovers).toHaveBeenCalledTimes(4);
  });

  it("does not close a replacement owner's Library during old plugin unload", () => {
    const old = ownedTasks(), current = ownedTasks(); current.library._scheduleG2CoverSizing();
    old.library.app.workspace = { getLeavesOfType: () => [{ view: current.library }] };
    old.library.plugin._disposeV3RuntimeBoundary = vi.fn();
    method("ReadingLibraryPlugin", "onunload", { ...globals(), window: old.clock }).call(old.library.plugin);
    expect(current.library._g2Closed).toBe(false);
    expect([current.frames.size, current.timers.size]).toEqual([1, 3]);
    current.run(); expect(current.library._sizeCovers).toHaveBeenCalledTimes(4);
  });

  it.each(["owner", "disable", "unload"])("rejects sizing callbacks after %s ownership is lost", (exit) => {
    const f = ownedTasks(); f.library._scheduleG2CoverSizing();
    if (exit === "owner") f.library.app.plugins.plugins["glosstrail"] = {};
    else if (exit === "disable") f.library.plugin.settings.v3DataEnabled = false;
    else f.library.plugin._dataDisposed = true;
    f.run(); expect(f.library._sizeCovers).not.toHaveBeenCalled();
  });
});
