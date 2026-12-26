import { NEW_LIBRARY_ROOT, DEFAULT_WORKSPACE_ROOT } from "../src/data/workspace-location";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { captureV3ConfigurationHost, fixtureWorkspaceMarkerReader, readDesktopWorkspaceMarker, v3ConfigurationHostMethods } from "./helpers/v3-configuration-host";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { isStableId } from "../src/data/contracts";
import { isWorkspaceRecoveryCheckpoint, workspaceActivationFailureDetail, workspaceRecoveryCheckpoint } from "../src/data/reader-data-contracts";
import { createWorkspacePaths } from "../src/data/v3-paths";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupSnapshot } from "../src/workspace-binding";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = file.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing production declaration ${name}`);
  return node.getText(file);
}
function method(name: string, extras: Record<string, unknown> = {}) {
  let found: ts.MethodDeclaration | undefined;
  const walk = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) found = node;
    else ts.forEachChild(node, walk);
  };
  walk(file);
  if (!found) throw Error(`Missing production method ${name}`);
  const dependencies = { DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, captureV3ConfigurationHost, readDesktopWorkspaceMarker, isStableId, workspaceRecoveryCheckpoint, workspaceBindingSnapshot, sameWorkspaceBinding, workspaceBindingPayload, workspaceSetupSnapshot, createWorkspacePaths,
    uiText: (key: string) => key, ...extras };
  return Function(...Object.keys(dependencies), `${["unboundLibraryRoot", "configurationBlocksData", "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "v3WorkspaceRecoveryIsCurrent"].map(declaration).join("\n")}
    return ${found.getText(file).replace(name, "function")};`)(...Object.values(dependencies));
}
const binding = (workspaceId: string) => ({ version: 1, workspaceId });
const savedBinding = (workspaceId: string) => ({ version: 2, workspaceId, root: "ob-ebook" });
function host(initial: Record<string, unknown>) {
  let disk = structuredClone(initial);
  const plugin: any = { settings: { v3DataEnabled: true }, app: { vault: { adapter: {}, getAbstractFileByPath: () => null }, plugins: { plugins: {} } },
    // Association protocol tests receive an admitted host location; the actual
    // persisted-root location policy is exercised separately by R5 P0 cases.
    _checkV3CandidateLocation: vi.fn((root: string) => root),
    _v3WorkspaceBinding: workspaceBindingSnapshot(initial),
    loadData: vi.fn(async () => structuredClone(disk)), saveData: vi.fn(async (value: Record<string, unknown>) => { disk = structuredClone(value); }),
  };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  Object.assign(plugin, v3ConfigurationHostMethods);
  plugin._persistV3WorkspaceBinding = method("_persistV3WorkspaceBinding");
  plugin._persistV3WorkspaceRecoveryCheckpoint = method("_persistV3WorkspaceRecoveryCheckpoint");
  return { plugin, disk: () => structuredClone(disk), external: (value: Record<string, unknown>) => { disk = structuredClone(value); } };
}
function authorization(plugin: any, target: string) {
  const record = { expectedBinding: plugin._v3WorkspaceBinding, targetWorkspaceId: target, bindingConfirmed: true };
  plugin._v3BindingOperation = record;
  return record;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function recoveryFixture() {
  const operationId = "c6a15385-70ad-48f4-a754-d8a540803bba";
  const checkpoint = workspaceRecoveryCheckpoint({ operationId, mode: "new-identity", targetWorkspaceId: "C",
    stageRoot: `ob-ebook-staging-${operationId}`, retainedRoot: `ob-ebook-staging-preserved-${operationId}`,
    sourceDigest: "a".repeat(64), targetDigest: "b".repeat(64), phase: "staged" });
  if (!checkpoint) throw Error("invalid fixture checkpoint");
  const f = host({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: binding("A"), v3WorkspaceRecovery: checkpoint, foreign: "keep" });
  const record = { phase: "enable", verifiedWorkspaceId: "C", checkpoint };
  f.plugin._v3WorkspaceRecoveryOperation = record;
  return { ...f, checkpoint, record, update: { workspaceId: "C", expected: f.plugin._v3WorkspaceBinding, authorization: record } };
}

describe("production host workspace binding metadata", () => {
  it("registers only a validated first identity and preserves fresh opaque configuration", async () => {
    const f = host({ settings: { v3DataEnabled: true, foreign: { key: 1 } }, foreign: { nested: "keep" } });
    await f.plugin._persistV3WorkspaceBinding("A");
    expect(f.disk()).toEqual({ settings: { v3DataEnabled: true, foreign: { key: 1 } }, foreign: { nested: "keep" }, v3WorkspaceBinding: savedBinding("A") });
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    f.plugin.saveData.mockClear();
    await f.plugin._persistV3WorkspaceBinding("A");
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("refuses ordinary adoption of a different identity or an invalid field", async () => {
    for (const raw of [binding("A"), { version: 9, original: "keep" }]) {
      const f = host({ v3WorkspaceBinding: raw });
      await expect(f.plugin._persistV3WorkspaceBinding("B")).rejects.toThrow("Inspect and confirm");
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.disk().v3WorkspaceBinding).toEqual(raw);
    }
  });

  it("permits a host-owned explicit repair but not a forged or obsolete operation", async () => {
    const f = host({ v3WorkspaceBinding: { version: 9, original: { value: "keep" } } });
    const record = authorization(f.plugin, "B");
    await expect(f.plugin._persistV3WorkspaceBinding("B", { authorization: { ...record } })).rejects.toThrow();
    await f.plugin._persistV3WorkspaceBinding("B", { expected: record.expectedBinding, authorization: record });
    expect(f.disk().v3WorkspaceBinding).toEqual(savedBinding("B"));
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
  });

  it("rechecks the complete prior value after waiting for another configuration save", async () => {
    const f = host({ v3WorkspaceBinding: { version: 9, original: "one" } });
    const record = authorization(f.plugin, "B"), gate = deferred();
    f.plugin._settingsSaveTail = gate.promise;
    const saving = f.plugin._persistV3WorkspaceBinding("B", { expected: record.expectedBinding, authorization: record });
    f.external({ v3WorkspaceBinding: { version: 9, original: "two" } }); gate.resolve();
    await expect(saving).rejects.toThrow("association changed");
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("observes a late save error without replaying an already applied association", async () => {
    const f = host({ v3WorkspaceBinding: binding("A") }), record = authorization(f.plugin, "B");
    f.plugin.saveData.mockImplementation(async (value: Record<string, unknown>) => { f.external(value); throw Error("after write"); });
    await f.plugin._persistV3WorkspaceBinding("B", { expected: record.expectedBinding, authorization: record });
    expect(f.disk().v3WorkspaceBinding).toEqual(savedBinding("B")); expect(f.plugin.saveData).toHaveBeenCalledOnce();
  });

  it("does not save after the plugin owner changes during fresh-read", async () => {
    const f = host({}), gate = deferred();
    f.plugin.loadData.mockImplementationOnce(async () => { await gate.promise; return {}; });
    const saving = f.plugin._persistV3WorkspaceBinding("A");
    await Promise.resolve(); f.plugin.app.plugins.plugins["glosstrail"] = {}; gate.resolve();
    await expect(saving).rejects.toThrow("workspace-configuration-stale"); expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("does not discard another pending checkpoint while registering", async () => {
    const f = recoveryFixture();
    await expect(f.plugin._persistV3WorkspaceBinding("A")).rejects.toThrow("unfinished workspace recovery");
    expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.disk().v3WorkspaceRecovery).toEqual(f.checkpoint);
  });

  it("saves a verified recovery identity and clears only its checkpoint in one payload", async () => {
    const f = recoveryFixture();
    await f.plugin._persistV3WorkspaceRecoveryCheckpoint(null, f.checkpoint, f.update);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.disk()).toEqual({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: savedBinding("C"), foreign: "keep" });
    expect(f.plugin._v3WorkspaceBinding.workspaceId).toBe("C");
  });

  it("does not clear checkpoint or old association before a matching verified receipt", async () => {
    const f = recoveryFixture(); f.record.verifiedWorkspaceId = "other";
    await expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint(null, f.checkpoint, f.update)).rejects.toThrow("workspace-binding-not-confirmed");
    expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.disk().v3WorkspaceBinding).toEqual(binding("A"));
    expect(f.disk().v3WorkspaceRecovery).toEqual(f.checkpoint);
  });

  it("independently confirms both metadata fields after a late combined-save error", async () => {
    const f = recoveryFixture();
    f.plugin.saveData.mockImplementation(async (value: Record<string, unknown>) => { f.external(value); throw Error("after tuple write"); });
    await f.plugin._persistV3WorkspaceRecoveryCheckpoint(null, f.checkpoint, f.update);
    expect(f.plugin.saveData).toHaveBeenCalledOnce(); expect(f.disk().v3WorkspaceBinding).toEqual(savedBinding("C"));
    expect(f.disk()).not.toHaveProperty("v3WorkspaceRecovery");
  });

  it("does not authorize activation when the old association changes during checkpoint readback", async () => {
    const f = host({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: binding("A") }), { checkpoint } = recoveryFixture();
    f.plugin.saveData.mockImplementation(async (value: Record<string, unknown>) => { f.external({ ...value, v3WorkspaceBinding: binding("B") }); });
    await expect(f.plugin._persistV3WorkspaceRecoveryCheckpoint(checkpoint)).rejects.toThrow("checkpoint changed");
    expect(f.plugin.saveData).toHaveBeenCalledOnce(); expect(f.disk().v3WorkspaceBinding).toEqual(binding("B"));
    expect(f.disk().v3WorkspaceRecovery).toEqual(checkpoint); expect(f.plugin._v3WorkspaceBinding.workspaceId).toBe("A");
  });

  it.each(["abort", "pin", "runtime", "operation"])("does not settle recovery metadata after %s changes during fresh-read", async change => {
    const f = recoveryFixture(), gate = deferred(), controller = new AbortController();
    Object.assign(f.record, { controller });
    f.plugin._v3ExpectedWorkspaceId = "C"; f.plugin._v3RuntimeState = { enabled: false };
    f.plugin.loadData.mockImplementationOnce(async () => { await gate.promise; return f.disk(); });
    const saving = f.plugin._persistV3WorkspaceRecoveryCheckpoint(null, f.checkpoint, f.update);
    await vi.waitFor(() => expect(f.plugin.loadData).toHaveBeenCalledOnce());
    if (change === "abort") controller.abort();
    if (change === "pin") f.plugin._v3ExpectedWorkspaceId = "D";
    if (change === "runtime") f.plugin._v3RuntimeState = { enabled: false };
    if (change === "operation") f.plugin._v3WorkspaceRecoveryOperation = { ...f.record };
    gate.resolve();
    await expect(saving).rejects.toThrow("workspace-configuration-stale");
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.disk().v3WorkspaceBinding).toEqual(binding("A")); expect(f.disk().v3WorkspaceRecovery).toEqual(f.checkpoint);
  });

  it.each(["C", "B"])("reobserves a newly created target after the metadata queue (now %s)", async targetAfterWait => {
    const f = host({ settings: { v3DataEnabled: true }, v3WorkspaceBinding: binding("A") }), gate = deferred();
    let target = "C";
    const service = { initializeEmptyWorkspace: vi.fn(async () => ({ ok: true, value: { workspaceId: "C" } })),
      validateExistingWorkspace: vi.fn(async (_context: unknown, expected: string) => ({ ok: true, value: { workspaceId: target }, expected })),
      startExternalFileEvents: () => ({ ok: true, value: vi.fn() }), dispose: vi.fn() };
    const runtime = { enabled: true, application: { readerDataService: service } };
    Object.assign(f.plugin, { _v3ExpectedWorkspaceId: "A", _v3RuntimeState: { enabled: false }, _settingsSaveTail: gate.promise,
      _inspectV3RestoreActivations: async () => ({ ok: true, value: { blocked: false, records: [] } }) });
    const record = { bindingConfirmed: true, expectedBinding: f.plugin._v3WorkspaceBinding };
    f.plugin._v3LibraryCreation = record;
    f.plugin._initializeV3RuntimeBoundary = method("_initializeV3RuntimeBoundary", {
      workspaceActivationFailureDetail, isWorkspaceRecoveryCheckpoint, snapshotV3WorkspaceFailure: () => ({}),
      createV3CompositionInput: () => ({ vaultAdapter: { read: fixtureWorkspaceMarkerReader(() => target) } }), createV3Runtime: () => ({ ok: true, value: runtime }),
      runtimeWorkspaceVault: () => ({}),
      ObsidianVaultAdapter: class {}, Platform: { isDesktopApp: true }, isMobileHost: () => false,
      g2Context: () => ({ operationId: "binding-queue", signal: new AbortController().signal, generation: 0 }),
      LEGACY_STATS_EXCHANGE: "ob-ebook-stats-exchange", Notice: class {}, console: { error: vi.fn(), warn: vi.fn() },
    });
    const initializing = f.plugin._initializeV3RuntimeBoundary({ createEmpty: true, bindingAuthorization: record });
    await vi.waitFor(() => { expect(service.initializeEmptyWorkspace).toHaveBeenCalledOnce(); expect(f.plugin._settingsSaveTail).not.toBe(gate.promise); });
    target = targetAfterWait; gate.resolve();
    expect(await initializing).toBe(targetAfterWait === "C");
    expect(service.validateExistingWorkspace).toHaveBeenCalledOnce();
    expect(service.validateExistingWorkspace).toHaveBeenCalledWith(expect.anything(), "C");
    expect(service.initializeEmptyWorkspace).toHaveBeenCalledOnce();
    if (targetAfterWait === "C") { expect(f.disk().v3WorkspaceBinding).toEqual(savedBinding("C")); expect(f.plugin._v3RuntimeState).toBe(runtime); }
    else { expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.disk().v3WorkspaceBinding).toEqual(binding("A")); expect(f.plugin._v3RuntimeState.enabled).toBe(false); }
  });

  it.each([false, true])("does not save settings after an owner replacement during fresh-read (V3=%s)", async enabled => {
    const f = host({ settings: { v3DataEnabled: enabled }, v3WorkspaceBinding: binding("A") }), gate = deferred();
    f.plugin.settings.v3DataEnabled = enabled;
    f.plugin._settingsSaveBaseline = { ...f.plugin.settings };
    f.plugin.settings.maxLineCh = 60;
    f.plugin.loadData.mockImplementationOnce(async () => { await gate.promise; return f.disk(); });
    f.plugin._saveLocalData = method("_saveLocalData", {
      v3SettingsSnapshot: (settings: Record<string, unknown>) => ({ ...settings }),
      detectDeviceKey: () => "desktop", mergeV3Settings: () => { throw Error("must not merge after owner replacement"); },
    });
    const saving = f.plugin._saveLocalData();
    const rejected = expect(saving).rejects.toThrow("plugin-disposed");
    try {
      await vi.waitFor(() => expect(f.plugin.loadData).toHaveBeenCalledOnce());
      f.plugin.app.plugins.plugins["glosstrail"] = {};
    } finally {
      gate.resolve();
    }
    await rejected;
    expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.disk().v3WorkspaceBinding).toEqual(binding("A"));
  });
});
