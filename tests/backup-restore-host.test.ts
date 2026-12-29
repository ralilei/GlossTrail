import { createEl } from "../src/document-elements";
import { isComposingKey } from "../src/keyboard-composition";
import { setModalTitle } from "../src/modal-title";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { captureV3ConfigurationHost, readDesktopWorkspaceMarker, v3ConfigurationHostMethods } from "./helpers/v3-configuration-host";
// @ts-ignore Node-only full stylesheet fixture; this does not measure Native hit geometry.
import { readFileSync } from "node:fs";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { activateStagedRestoreNew, captureRestoreActivationRequest, captureRestoreActivationSettlementRequest, captureRestoreNewRequest, continueRestoreActivation, inspectRestoreActivations, previewRestoreActivationContinuation, restoreBackupSourceNew, settleRestoreActivation, stageRestoreNew, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { captureBackupSourceRequest, holdBackupSource, isBackupSourceId, openBackupDirectorySource, releaseBackupSource, resolveBackupSource } from "../src/data/backup-source";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { mountBackupOverlayViewport } from "../src/library-overlay-viewport";
import { applyLibraryDialogChrome } from "../src/library-dialog-chrome";
import type { BackupDirectoryAdapter } from "../src/data/backup-directory-import";
import { createDomainError, errorResult, isStableId, okResult } from "../src/data/contracts";
import { workspaceActivationFailureDetail, workspaceRecoveryCheckpoint } from "../src/data/reader-data-contracts";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { logicalEmptyBootstrapTarget } from "../src/data/bootstrap-publication";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { V3_ARTIFACTS, V3_MARKER, artifactRootForPath, artifactWorkspaceRoot, createWorkspacePaths, isBackupRoot, isInternalArtifactRoot, isJsonStagingRoot, isRestoreStageRoot, isV3ManagedPath } from "../src/data/v3-paths";
import { DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, normalizeWorkspaceRoot, pathsOverlap } from "../src/data/workspace-location";
import { sameWorkspaceBinding, workspaceBindingPayload, workspaceBindingSnapshot, workspaceSetupSnapshot } from "../src/workspace-binding";
import { LEGACY_STATS_EXCHANGE, migrateLegacyReadingStats } from "../src/data/workspace-artifacts";
import { verifyBackupPackage } from "../src/data/backup-package";
import { exportBackupArchiveToTarget } from "../src/data/backup-transfer";
import { memoryBackupFileTarget } from "./helpers/backup-file-target";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
// Index the production AST once. Finding each method separately made the
// first Escape case traverse millions of nodes before it could open the modal.
const hostMethods = new Map<string, ts.MethodDeclaration>();
function indexHostMethods(node: ts.Node): void {
  if (ts.isMethodDeclaration(node)) {
    const key = node.name.getText(file);
    if (!hostMethods.has(key)) hostMethods.set(key, node);
  }
  ts.forEachChild(node, indexHostMethods);
}
indexHostMethods(file);

function method(name: string) {
  const found = hostMethods.get(name);
  if (!found) throw new Error(`Missing host method ${name}`);
  return found.getText(file).replace(name, "function");
}
function declaration(name: string) {
  const node = file.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (node) return node.getText(file);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const value = statement.declarationList.declarations.find(item => item.name.getText(file) === name);
    if (value) return `const ${value.getText(file)};`;
  }
  throw new Error(`Missing host declaration ${name}`);
}
const restoreRootDependencies = new Function("DEFAULT_WORKSPACE_ROOT", "NEW_LIBRARY_ROOT",
  `${declaration("unboundLibraryRoot")}
${declaration("restoreLibraryRoot")}
return { unboundLibraryRoot, restoreLibraryRoot };`,
)(DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT);
const owners = new Set<object>();
afterEach(() => { for (const owner of owners) { disposeBackupRestoreTaskState(owner); releaseBackupSource(owner); } owners.clear(); document.body.replaceChildren(); });
const request = { root: "ob-ebook-staging-restore-dddddddd-dddd-4ddd-8ddd-dddddddddddd", manifestSha256: "5a02a1de524d1bab2a7812153b9e3cd67beeda8487432b0773bc6a9bb073202c" };
const settlement = { ...request, root: "ob-ebook-restore-activation-dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
const fixtureMarkerBytes = new TextEncoder().encode("{\"kind\":\"ob-ebook-workspace\",\"schemaVersion\":1,\"dataModel\":\"ob-ebook-v3\",\"workspaceId\":\"restored-workspace\",\"createdAt\":\"2026-11-02T00:00:00.000Z\"}");
const fixtureManifestBytes = new TextEncoder().encode("{\"format\":\"ob-ebook-backup\",\"formatVersion\":1,\"backupId\":\"11111111-1111-4111-8111-111111111111\",\"createdAt\":\"2026-11-02T00:00:00.000Z\",\"workspaceId\":\"restored-workspace\",\"profile\":\"workspace\",\"dataModel\":\"ob-ebook-v3\",\"sourceIncluded\":false,\"files\":[{\"path\":\"workspace/workspace.json\",\"kind\":\"marker\",\"bytes\":147,\"sha256\":\"0091c61b5e71b7e180a5d0aedbeeec1a88853e490aec749e39abd6538333ac75\"}]}");
function seedVerifiedStage(vault: G3MemoryVault, root = request.root) {
  vault.dirs.add(root); vault.dirs.add(`${root}/workspace`);
  vault.files.set(`${root}/backup-manifest.json`, fixtureManifestBytes.slice());
  vault.files.set(`${root}/workspace/workspace.json`, fixtureMarkerBytes.slice());
}
function clearSeededStage(vault: G3MemoryVault) {
  for (const path of [...vault.dirs]) if (path === request.root || path.startsWith(`${request.root}/`)) vault.dirs.delete(path);
  for (const path of [...vault.files.keys()]) if (path === request.root || path.startsWith(`${request.root}/`)) vault.files.delete(path);
}
function fixture(enabled = false, desktopApp = true, persistedBinding?: unknown, expectedPin?: string) {
  const vault = new G3MemoryVault(), controller = new AbortController(), events: string[] = [];
  seedVerifiedStage(vault);
  const adapterHosts: Array<{ desktopApp: boolean; view: Window } | undefined> = [];
  let data: any = { settings: { v3DataEnabled: enabled, opaquePreference: "preserved" }, opaque: { legacy: "untouched" },
    ...(persistedBinding === undefined ? {} : { v3WorkspaceBinding: structuredClone(persistedBinding) }) };
  const receipt = { kind: "restore-activated", root: "ob-ebook", stageRoot: request.root, evidenceRoot: settlement.root,
    manifestSha256: request.manifestSha256, activated: true, identityPolicy: "preserve", workspaceId: "restored-workspace",
    manifest: { workspaceId: "restored-workspace" } };
  const publishLifecycleWorkspace = () => {
    for (const path of ["ob-ebook", "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/states"]) vault.dirs.add(path);
    vault.files.set("ob-ebook/workspace/workspace.json", fixtureMarkerBytes.slice());
  };
  const identityService = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault, publicationService: {} as any });
  const service = {
    activateStagedRestoreNew: vi.fn(async () => { events.push("activate"); publishLifecycleWorkspace(); return okResult("restore-host", receipt); }),
    settleRestoreActivation: vi.fn(async () => { events.push("settle"); publishLifecycleWorkspace(); return okResult("restore-host", receipt); }),
    previewRestoreActivationContinuation: vi.fn(async (_request: Parameters<typeof previewRestoreActivationContinuation>[1],
      context: Parameters<typeof previewRestoreActivationContinuation>[2]): ReturnType<typeof previewRestoreActivationContinuation> => okResult(context.operationId, {
      kind: "restore-continuation-preview" as const, operationId: context.operationId, root: settlement.root, manifestSha256: request.manifestSha256,
      previewId: "fresh-restore", workspaceId: receipt.workspaceId, prefix: 1, total: 5, complete: false, intentSha256: "a".repeat(64), observationDigest: "b".repeat(64) })),
    continueRestoreActivation: vi.fn(async () => { events.push("continue"); publishLifecycleWorkspace(); return okResult("restore-host", receipt); }),
    previewWorkspaceInitializationContinuation: vi.fn(async () => okResult("restore-host", { root: `${V3_ARTIFACTS}/ob-ebook-staging-dddddddd-dddd-4ddd-8ddd-dddddddddddd`, previewId: "fresh-init", workspaceId: receipt.workspaceId, prefix: 1, total: 5 })),
    continueWorkspaceInitialization: vi.fn(async () => okResult("restore-host", { workspaceId: receipt.workspaceId })),
    validateExistingWorkspace: (context: any, expectedWorkspaceId?: string) => identityService.validateExistingWorkspace!(context, expectedWorkspaceId),
    inspectBackup: (request: any, context: any) => identityService.inspectBackup!(request, context),
    dispose: vi.fn(),

  };
  const verificationServices: Array<{ validateExistingWorkspace: ReturnType<typeof vi.fn>; inspectBackup: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = [];
  const runtime = vi.fn((purpose: string) => {
    if (purpose === "restore-association-validation") {
      const fresh = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault, publicationService: {} as any });
      const verifier = { validateExistingWorkspace: vi.fn((context: any, expected?: string) => fresh.validateExistingWorkspace!(context, expected)),
        inspectBackup: vi.fn((request: any, context: any) => fresh.inspectBackup!(request, context)), dispose: vi.fn(() => fresh.dispose?.()) };
      verificationServices.push(verifier);
      return { ok: true, value: { enabled: true, application: { readerDataService: verifier } } };
    }
    return { ok: true, value: { enabled: true, application: { readerDataService: service } } };
  });
  const notices: string[] = [], inspect = vi.fn(inspectRestoreActivations), confirmations: any[] = [];
  class ConfirmModalFixture {
    open = vi.fn();
    close = vi.fn(() => this.options.onNo());
    constructor(_app: unknown, readonly options: any) { confirmations.push(this); }
  }
  class TFolder { constructor(readonly path: string) {} }
  const direct = (path: string, parent: string) => path.startsWith(`${parent}/`) && !path.slice(parent.length + 1).includes("/");
  const physical = {
    exists: vi.fn(async (path: string) => vault.dirs.has(path) || vault.files.has(path)),
    stat: vi.fn(async (path: string) => ({ type: vault.dirs.has(path) ? "folder" : "file" })),
    list: vi.fn(async (path: string) => ({ files: [...vault.files.keys()].filter(member => direct(member, path)), folders: [...vault.dirs].filter(member => direct(member, path)) })),
  };
  const plugin: any = {
    settings: { v3DataEnabled: enabled }, app: { vault: { adapter: physical, configDir: ".obsidian",
      getAbstractFileByPath: (path: string) => vault.dirs.has(path) ? new TFolder(path) : vault.files.has(path) ? { path } : null,
    }, plugins: { plugins: {} }, workspace: { getLeavesOfType: vi.fn(() => []) } },
    _g2Readers: new Set(), _readerSessions: new Set(), _settingsSaveTail: Promise.resolve(),
    loadData: vi.fn(async () => structuredClone(data)),
    saveData: vi.fn(async (value: any) => { events.push("persist"); data = structuredClone(value); }),
    _initializeV3RuntimeBoundary: vi.fn(async () => { events.push("enable"); return true; }),
    _refreshV3WorkspaceBoundaryViews: vi.fn(async () => { events.push("refresh"); return true; }),
    _confirmV3BootstrapContinuation: vi.fn(async () => true),
  };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  plugin._v3WorkspaceBinding = workspaceBindingSnapshot(data);
  plugin._v3ExpectedWorkspaceId = expectedPin || plugin._v3WorkspaceBinding.workspaceId;
  owners.add(plugin);
  Object.assign(plugin, v3ConfigurationHostMethods);
  const dependencies = {
    captureV3ConfigurationHost, readDesktopWorkspaceMarker, captureRestoreActivationRequest, captureRestoreActivationSettlementRequest, captureRestoreNewRequest,
    inspectRestoreActivations: inspect, captureBackupSourceRequest, isBackupSourceId, resolveBackupSource,
    restoreBackupSourceNew: vi.fn(restoreBackupSourceNew), stageRestoreNew, verifyStagedRestoreNew, verifyBackupPackage,
    activateStagedRestoreNew, previewRestoreActivationContinuation, continueRestoreActivation, settleRestoreActivation,
    createDomainError, errorResult, isStableId, okResult, workspaceRecoveryCheckpoint, workspaceActivationFailureDetail,
    workspaceBindingSnapshot, sameWorkspaceBinding, workspaceBindingPayload, workspaceSetupSnapshot, logicalEmptyBootstrapTarget, inspectBootstrapResponsibilities, V3_ARTIFACTS,
    createWorkspacePaths, artifactRootForPath, artifactWorkspaceRoot, isInternalArtifactRoot, normalizeWorkspaceRoot, pathsOverlap, isV3ManagedPath, TFolder,
    LEGACY_STATS_EXCHANGE, migrateLegacyReadingStats, DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, ...restoreRootDependencies,
    ObsidianVaultAdapter: class { constructor(_vault: unknown, host?: { desktopApp: boolean; view: Window }) { adapterHosts.push(host); return vault; } },
    Platform: { isDesktopApp: desktopApp },
    createV3CompositionInput: () => ({ vaultAdapter: vault }), createV3Runtime: runtime,
    // The extracted host methods close over this production module helper. Keep its SDK adapter isolated
    // behind this fixture and record the same public host capability options the helper supplies.
    runtimeWorkspaceVault: (_app: unknown, _root: string) => { adapterHosts.push({ desktopApp, view: window }); return vault; },
    desktopWorkspaceInspection: () => undefined,
    isMobileHost: () => !desktopApp,
    uiText: (text: string) => text, g2Context: () => ({ operationId: "restore-host", generation: 0, signal: controller.signal }),
    Notice: class { constructor(text: string) { notices.push(text); } },
    ConfirmModal: ConfirmModalFixture, resolveReaderTheme: () => "light", console: { error: vi.fn() },
    snapshotV3WorkspaceFailure: (error: any, phase: string) => ({ code: error.code, phase }),
  };
  const helpers = ["V3_DEFAULT_SETTINGS", "readablePluginConfiguration", "configuredV3DataEnabled", "configurationBlocksData", "v3WorkspacePaths", "v3WorkspaceRecoveryIsCurrent", "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "v3WorkspaceRecoveryHasDrafts"].map(declaration).join("\n");
  const persistBinding = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method("_persistV3WorkspaceBinding")};`)(...Object.values(dependencies));
  plugin._persistV3WorkspaceBinding = vi.fn(async (...args: any[]) => {
    try { return await persistBinding.apply(plugin, args); }
    catch (error) { events.push(`persist-error:${(error as Error).message}`); throw error; }
  });
  plugin._confirmV3BindingAction = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method("_confirmV3BindingAction")};`)(...Object.values(dependencies));
  const actualConfirmV3BootstrapContinuation = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method("_confirmV3BootstrapContinuation")};`)(...Object.values(dependencies));
  const actualInitializeV3RuntimeBoundary = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method("_initializeV3RuntimeBoundary")};`)(...Object.values(dependencies));
  plugin._confirmV3BootstrapContinuation = vi.fn(async () => true);
  for (const name of ["_checkV3CandidateLocation", "_v3LocationHasReadingWork", "_retireV3RuntimeForLocation",
    "_prepareV3RuntimeRetirementForLocation", "_commitV3RuntimeRetirementForLocation", "_v3BindingActionBusy", "_captureV3BindingAction", "_recheckV3BindingAction", "_inspectAndReassociateV3Workspace", "_validateV3WorkspaceRecoveryRestoreHistory", "_checkV3BackupRestoreTarget", "_prepareV3BackupRestoreFromSettings", "_activateV3StagedRestoreFromSettings", "_settleV3RestoreActivationFromSettings", "_continueV3RestoreActivationFromSettings", "_continueV3WorkspaceInitialization", "_restoreV3BackupSourceFromSettings",
    "_retryV3WorkspaceInitialization", "_v3BackupDraftsPresent"]) {
    plugin[name] = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method(name)};`)(...Object.values(dependencies));
  }
  plugin._inspectV3RestoreActivations = vi.fn(new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method("_inspectV3RestoreActivations")};`)(...Object.values(dependencies)));
  const context = { operationId: "restore-host", generation: 0, signal: controller.signal };
  return { plugin, vault, context, controller, service, runtime, verificationServices, events, notices, receipt, inspect, physical, adapterHosts, confirmations,
    actualConfirmV3BootstrapContinuation, actualInitializeV3RuntimeBoundary, restoreBackupSourceNew: dependencies.restoreBackupSourceNew, publishLifecycleWorkspace,
    get data() { return data; }, set data(value: any) { data = structuredClone(value); } };
}
const writes = (f: ReturnType<typeof fixture>) => f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "remove"].includes(call.method));

function dialogScopeFixture(options: { closeClass?: "modal-close-button" | "modal-header-button"; beforeOpen?: () => void } = {}) {
  const f = fixture();
  type Binding = { modifiers: null; key: string; listener: (event: KeyboardEvent) => unknown };
  const scopes: ScopePort[] = [], parentScope = { inheritedKeys: ["Enter", "Tab"] };
  class ScopePort {
    bindings: Binding[] = [];
    register = vi.fn((modifiers: null, key: string, listener: Binding["listener"]) => {
      const binding = { modifiers, key, listener }; this.bindings.push(binding); return binding;
    });
    unregister = vi.fn((binding: Binding) => { this.bindings = this.bindings.filter(item => item !== binding); });
    constructor(readonly parent: unknown) { scopes.push(this); }
  }
  const contentEl = document.createElement("section");
  Object.assign(contentEl, { empty: () => contentEl.replaceChildren() });
  const modalEl = document.createElement("section"), closeButton = document.createElement(options.closeClass === "modal-header-button" ? "div" : "button");
  closeButton.className = options.closeClass || "modal-close-button"; closeButton.tabIndex = 0;
  modalEl.append(closeButton, contentEl); document.body.append(modalEl);
  const modal = { contentEl, modalEl, containerEl: modalEl, scope: parentScope, setTitle: vi.fn(), close: vi.fn(),
    onOpen() {}, onClose() {}, open() { this.onOpen(); closeButton.focus(); } };
  modal.close.mockImplementation(() => { modal.onClose(); modalEl.remove(); });
  let resolveDiscovery: ((result: unknown) => void) | undefined;
  let discoveryContext: { operationId: string; signal: AbortSignal } | undefined;
  const discover = vi.fn((_vault: unknown, context: { operationId: string; signal: AbortSignal }) => {
    discoveryContext = context;
    return new Promise(resolve => { resolveDiscovery = resolve; });
  });
  const mounts = vi.fn((plugin: object, container: HTMLElement, dependencies: Parameters<typeof mountBackupRestoreSettings>[2]) =>
    mountBackupRestoreSettings(plugin, container, { ...dependencies, vaultAdapter: () => f.vault, discoverBackups: discover }));
  const choose = vi.fn(async () => null), capability = vi.fn(async () => "unsupported" as const);
  const deps = { ...restoreRootDependencies, isComposingKey, setModalTitle, Modal: class { constructor() { return modal; } }, Scope: ScopePort, uiText: (text: string) => text,
    mountBackupRestoreSettings: mounts, subscribeUiLocale: () => vi.fn(),
    g2Context: (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }),
    invokeV3UiAction: (action: () => Promise<void>) => { void action(); }, isMobileHost: () => false,
    applyReaderOverlayTheme: vi.fn(), applyLibraryDialogChrome, resolveReaderTheme: () => ({}), chooseBackupFileTarget: choose,
    getBackupFileTargetCapability: capability, mountBackupOverlayViewport, Platform: { isDesktopApp: true } };
  const open = new Function(...Object.keys(deps), `return ${method("_openV3BackupRestoreDialog")};`)(...Object.values(deps));
  f.plugin._openV3BackupRestoreNativeModal = new Function(...Object.keys(deps), `return ${method("_openV3BackupRestoreNativeModal")};`)(...Object.values(deps));
  options.beforeOpen?.(); open.call(f.plugin, { kind: "command" });
  const scope = scopes[0]!, binding = scope.bindings[0]!;
  const escape = (event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })) => {
    const returned = binding.listener(event);
    // Exact SDK contract from obsidian.d.ts: returning false automatically prevents the native default.
    if (returned === false) event.preventDefault();
    return { event, returned };
  };
  const finishDiscovery = () => { if (resolveDiscovery && discoveryContext) resolveDiscovery(okResult(discoveryContext.operationId, [])); };
  return { ...f, modal, scope, binding, parentScope, mounts, discover, choose, capability, escape, finishDiscovery,
    get discoverySignal() { return discoveryContext?.signal; },
    close() { finishDiscovery(); if (modalEl.isConnected) modal.close(); } };
}

describe("backup Modal Escape scope", () => {
  it.each(["ordinary", "library-menu"] as const)("Task29 returns Escape dismissal to a current %s invoker", route => {
    const owner = document.createElement("section"), invoker = document.createElement("button"), menu = document.createElement("div");
    if (route === "library-menu") {
      owner.className = "obe-home-library"; invoker.dataset.focus = "page-menu";
      invoker.setAttribute("aria-haspopup", "menu"); invoker.setAttribute("aria-expanded", "true");
      menu.className = "obe-home-library-menu-host"; menu.tabIndex = -1;
    }
    owner.append(invoker, menu); document.body.append(owner);
    const f = dialogScopeFixture({ beforeOpen: () => (route === "ordinary" ? invoker : menu).focus() });
    let expected = invoker;
    try {
      if (route === "library-menu") {
        // The real menu callback removes its transient busy menu and rerenders the stable semantic trigger.
        menu.remove(); expected = invoker.cloneNode(true) as HTMLButtonElement;
        expected.setAttribute("aria-expanded", "false"); invoker.replaceWith(expected);
      }
      f.escape();
      expect(f.modal.close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(expected);
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.close(); owner.remove(); }
  });

  it.each(["modal-close-button", "modal-header-button"] as const)("Task29 covers the %s host close target without changing other modals", async closeClass => {
    const f = dialogScopeFixture({ closeClass }), style = document.createElement("style"), outside = document.createElement("div");
    try {
      outside.className = closeClass; document.body.append(outside);
      style.textContent = ".modal-close-button,.modal-header-button {width:24px;height:24px;min-width:0;min-height:0;}\n" + readFileSync("styles.css", "utf8");
      document.head.append(style);
      const close = f.modal.modalEl.querySelector<HTMLElement>(`.${closeClass}`)!;
      const css = getComputedStyle(close);
      expect(css.width).toBe("44px"); expect(css.height).toBe("44px");
      expect(css.minWidth).toBe("44px"); expect(css.minHeight).toBe("44px");
      expect(close.getAttribute("aria-label")).toBe("Close backup and restore");
      expect(getComputedStyle(outside).width).toBe("24px");
      document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
      document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-check")!.click();
      expect(close.getAttribute("aria-label")).toBe("Hide backup and restore panel");
      await vi.waitFor(() => expect(f.discover).toHaveBeenCalledOnce());
      expect(f.discoverySignal?.aborted).toBe(false);
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { style.remove(); outside.remove(); f.close(); }
  });

  it.each(["new-focus", "new-focus-then-body", "window-blur", "detached-owner", "hidden", "disabled", "runtime", "workspace", "disposed"] as const)(
    "Task29 does not restore a dismissed menu's inapplicable focus owner (%s)", mode => {
      const owner = document.createElement("section"), trigger = document.createElement("button"), menu = document.createElement("div");
      owner.className = "obe-home-library"; trigger.dataset.focus = "page-menu";
      trigger.setAttribute("aria-expanded", "true"); menu.className = "obe-home-library-menu-host"; menu.tabIndex = -1;
      owner.append(trigger, menu); document.body.append(owner);
      const f = dialogScopeFixture({ beforeOpen: () => menu.focus() });
      const replacement = trigger.cloneNode(true) as HTMLButtonElement, outside = document.createElement("button");
      try {
        menu.remove(); trigger.replaceWith(replacement); document.body.append(outside);
        if (mode === "new-focus" || mode === "new-focus-then-body") {
          outside.focus(); if (mode === "new-focus-then-body") outside.blur();
        } else if (mode === "window-blur") window.dispatchEvent(new Event("blur"));
        else if (mode === "detached-owner") {
          owner.remove(); const lookalike = owner.cloneNode(true); document.body.append(lookalike);
        } else if (mode === "hidden") owner.style.display = "none";
        else if (mode === "disabled") replacement.disabled = true;
        else if (mode === "runtime") f.plugin._v3RuntimeState = {};
        else if (mode === "workspace") f.plugin._v3WorkspaceId = "another-library";
        else f.plugin._dataDisposed = true;
        const restore = vi.spyOn(replacement, "focus");
        f.modal.close();
        expect(restore).not.toHaveBeenCalled();
        expect(document.activeElement === (mode === "new-focus" ? outside : document.body)).toBe(true);
        expect(f.scope.unregister).toHaveBeenCalledWith(f.binding);
        expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
      } finally { f.close(); owner.remove(); outside.remove(); }
    },
  );

  it("inherits the Modal scope, owns only Escape, and returns from a detail layer without closing", () => {
    const f = dialogScopeFixture();
    try {
      expect(f.scope.parent).toBe(f.parentScope);
      expect(f.scope.bindings.map(binding => [binding.modifiers, binding.key])).toEqual([[null, "Escape"]]);
      expect(f.parentScope.inheritedKeys).toEqual(["Enter", "Tab"]);
      expect(document.querySelector<HTMLElement>(".obe-v3-backup-maintenance-bar")!.hidden).toBe(true);
      document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const advanced = Array.from(document.querySelectorAll<HTMLButtonElement>(".obe-v3-restore-card button"))
        .find(button => button.textContent === "Inspect recovery and process files")!;
      advanced.closest<HTMLDetailsElement>("details")!.open = true;
      advanced.click();
      expect(document.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupLayer).toBe("detail");
      const { event, returned } = f.escape();
      expect(returned).toBe(false); expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupLayer).toBe("form");
      expect(f.modal.close).not.toHaveBeenCalled();
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.close(); }
  });

  it("hides a busy first-layer Modal without aborting or replaying the application-owned task", async () => {
    const f = dialogScopeFixture();
    try {
      document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      expect(document.querySelector(".obe-v3-backup-purpose")).toBeNull();
      document.querySelector<HTMLButtonElement>(".obe-v3-backup-source-existing-choice")!.click();
      await vi.waitFor(() => expect(f.discover).toHaveBeenCalledOnce());
      expect(document.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupBusy).toBe("true");
      expect(f.modal.modalEl.querySelector(".modal-close-button")!.getAttribute("aria-label")).toBe("Hide backup and restore panel");
      const { returned } = f.escape();
      expect(returned).toBe(false); expect(f.modal.close).toHaveBeenCalledOnce();
      expect(f.discoverySignal?.aborted).toBe(false);
      expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("discover");
      expect(f.scope.unregister).toHaveBeenCalledWith(f.binding);
      expect(f.scope.bindings).toEqual([]);
      f.finishDiscovery();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull());
      expect(f.discover).toHaveBeenCalledOnce(); expect(f.choose).not.toHaveBeenCalled();
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.close(); }
  });

  it.each(["event-flag", "legacy-229", "tracked-composition"] as const)("leaves the native IME Escape default intact for %s", mode => {
    const f = dialogScopeFixture();
    try {
      if (mode === "tracked-composition") document.querySelector(".obe-v3-backup-restore")!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const event = new KeyboardEvent("keydown", { key: "Escape", isComposing: mode === "event-flag", cancelable: true });
      if (mode === "legacy-229") Object.defineProperty(event, "keyCode", { value: 229 });
      const result = f.escape(event);
      expect(result.returned).toBe(true); expect(event.defaultPrevented).toBe(false);
      expect(f.modal.close).not.toHaveBeenCalled();
      expect(f.plugin._v3BackupRestoreDialog).toBe(f.modal);
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.close(); }
  });

  it("does not let an old owner close the new Modal or reclaim focus, and unregisters its own Escape binding", () => {
    const f = dialogScopeFixture();
    const replacement = { close: vi.fn() }, currentFocus = document.createElement("button");
    try {
      document.body.append(currentFocus); currentFocus.focus();
      f.plugin._v3BackupRestoreDialog = replacement;
      const stale = f.escape();
      expect(stale.returned).toBe(true); expect(stale.event.defaultPrevented).toBe(false);
      expect(f.modal.close).not.toHaveBeenCalled(); expect(replacement.close).not.toHaveBeenCalled();
      f.modal.close();
      expect(f.scope.unregister).toHaveBeenCalledWith(f.binding);
      expect(f.scope.bindings).toEqual([]);
      expect(f.plugin._v3BackupRestoreDialog).toBe(replacement);
      expect(document.activeElement === currentFocus).toBe(true);
      const late = f.escape();
      expect(late.returned).toBe(true); expect(late.event.defaultPrevented).toBe(false);
      expect(f.modal.close).toHaveBeenCalledOnce(); expect(replacement.close).not.toHaveBeenCalled();
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.close(); }
  });
});

describe("explicit bootstrap continuation host boundary", () => {
  it.each(["accept", "decline", "abort", "stale", "pre-abort"])("settles the actual confirmation promise on %s without leaving an abort listener", async mode => {
    type Options = { onYes: () => void; onNo: () => void; titleKey: string; bodyArgs: unknown[] };
    let modal: ModalFixture | undefined;
    class ModalFixture {
      open = vi.fn(); close = vi.fn(() => this.options.onNo());
      constructor(_app: unknown, readonly options: Options) { modal = this; }
    }
    const confirm = new Function("ConfirmModal", "resolveReaderTheme", `return ${method("_confirmV3BootstrapContinuation")};`)(ModalFixture, () => "light");
    const controller = new AbortController(), remove = vi.spyOn(controller.signal, "removeEventListener"); let current = true;
    if (mode === "pre-abort") controller.abort();
    const promise = confirm.call({ app: {}, settings: {} }, { root: settlement.root, prefix: 1, total: 5 }, controller.signal, () => current);
    if (mode === "pre-abort") { expect(await promise).toBe(false); expect(modal).toBeUndefined(); return; }
    expect(modal?.options.titleKey).toBe("Continue interrupted restore?");
    expect(modal?.options.bodyArgs).toEqual([settlement.root, 1, 5]);
    if (mode === "abort") controller.abort();
    else if (mode === "decline") modal!.options.onNo();
    else { if (mode === "stale") current = false; modal!.options.onYes(); }
    expect(await promise).toBe(mode === "accept"); expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    if (mode === "abort") expect(modal?.close).toHaveBeenCalledOnce();
  });
  it.each(["accept", "decline", "abort", "owner", "pin"])("restore binds fresh preview and explicit %s before publishing", async mode => {
    const f = fixture(true);
    f.inspect.mockResolvedValue(okResult("restore-host", { kind: "restore-activation-inspection", blocked: true,
      records: [{ root: settlement.root, stageRoot: request.root, status: "pending", continuable: true }] }));
    f.plugin._confirmV3BootstrapContinuation.mockImplementationOnce(async () => {
      expect(f.service.continueRestoreActivation).not.toHaveBeenCalled();
      if (mode === "abort") f.controller.abort();
      if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (mode === "pin") f.plugin._v3ExpectedWorkspaceId = "foreign";
      return mode !== "decline";
    });
    const result = await f.plugin._continueV3RestoreActivationFromSettings(settlement, f.context);
    expect(f.service.previewRestoreActivationContinuation).toHaveBeenCalledOnce();
    expect(f.service.settleRestoreActivation).not.toHaveBeenCalled(); expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    if (mode === "accept") {
      expect(result).toMatchObject({ ok: true, value: { activated: true } });
      expect(f.service.continueRestoreActivation).toHaveBeenCalledWith("fresh-restore", expect.anything(), undefined, "restored-workspace");
    } else { expect(result.ok).toBe(false); expect(f.service.continueRestoreActivation).not.toHaveBeenCalled(); }
    expect(f.plugin._v3RestoreActivation).toBeNull(); expect(f.service.dispose).toHaveBeenCalledOnce();
  });
  it.each(["accept", "decline", "abort", "owner", "pin"])("initialization preserves the original identity across %s confirmation", async mode => {
    const f = fixture(true), root = `${V3_ARTIFACTS}/ob-ebook-staging-dddddddd-dddd-4ddd-8ddd-dddddddddddd`;
    f.plugin._v3ExpectedWorkspaceId = f.receipt.workspaceId;
    f.plugin._v3WorkspaceFailure = { error: { code: "partial", cause: { kind: "workspace-activation-incomplete", stage: root, expectedWorkspaceId: f.receipt.workspaceId } } };
    f.plugin._confirmV3BootstrapContinuation.mockImplementationOnce(async () => {
      expect(f.service.continueWorkspaceInitialization).not.toHaveBeenCalled();
      if (mode === "abort") f.controller.abort();
      if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (mode === "pin") f.plugin._v3ExpectedWorkspaceId = "foreign";
      return mode !== "decline";
    });
    expect(await f.plugin._continueV3WorkspaceInitialization(f.context)).toBe(mode === "accept");
    expect(f.service.previewWorkspaceInitializationContinuation).toHaveBeenCalledWith(root, expect.anything());
    if (mode === "accept") {
      expect(f.service.continueWorkspaceInitialization).toHaveBeenCalledWith("fresh-init", expect.anything());
      expect(f.plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true,
        bindingAuthorization: expect.objectContaining({ targetWorkspaceId: f.receipt.workspaceId, bindingConfirmed: true }) });
      expect(f.plugin._v3ExpectedWorkspaceId).toBe(f.receipt.workspaceId);
    } else expect(f.service.continueWorkspaceInitialization).not.toHaveBeenCalled();
    expect(f.plugin._v3InitializationContinuation).toBeNull(); expect(f.service.dispose).toHaveBeenCalledOnce();
  });
});

// Desktop chrome also belongs to the SDK. Observe the host boundary without
// reimplementing its focus trap, positioning or background isolation in jsdom.
class DesktopBackupModalFixture {
  containerEl = document.createElement("div");
  modalEl = document.createElement("div");
  contentEl = Object.assign(document.createElement("div"), { empty: () => this.contentEl.replaceChildren() });
  titleEl = document.createElement("div");
  closeButton = document.createElement("button");
  context: unknown = null;
  closed: Promise<void> = Promise.resolve();
  constructor() {
    this.containerEl.className = "modal-container"; this.modalEl.className = "modal"; this.contentEl.className = "modal-content";
    this.closeButton.className = "modal-close-button";
    this.closeButton.addEventListener("click", () => this.close());
    this.modalEl.append(this.titleEl, this.closeButton, this.contentEl); this.containerEl.append(this.modalEl);
  }
  setTitle(text: string) { this.titleEl.textContent = text; }
  onOpen() {}
  onClose() {}
  open() { document.body.append(this.containerEl); this.onOpen(); }
  close() { this.onClose(); this.containerEl.remove(); }
}

function wireDesktopLibraryBackup(plugin: Record<string, any>, overrides: Record<string, unknown>) {
  const deps = { ...restoreRootDependencies, isComposingKey, setModalTitle, Modal: DesktopBackupModalFixture, uiText: (text: string) => text, subscribeUiLocale: () => vi.fn(),
    mountBackupRestoreSettings, g2Context: (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }),
    invokeV3UiAction: (action: () => Promise<void>) => { void action(); }, isMobileHost: () => false,
    applyReaderOverlayTheme: vi.fn(), applyLibraryDialogChrome, resolveReaderTheme: () => ({}), resolveLibraryTheme: () => ({}), chooseBackupFileTarget: vi.fn(async () => null),
    getBackupFileTargetCapability: vi.fn(async () => "unsupported"), mountBackupOverlayViewport, Platform: { isDesktopApp: true }, ...overrides };
  for (const name of ["_openV3BackupRestoreDialog", "_openV3BackupRestorePluginPage", "_openV3BackupRestoreNativeModal",
    "_refreshV3BackupRestoreDialogForOwner", "_closeV3BackupRestoreDialogForOwner"]) {
    plugin[name] = new Function(...Object.keys(deps), `return ${method(name)};`)(...Object.values(deps));
  }
}

describe("one-confirmation restore host admission", () => {
  it.each([false, true])("checks an absent or genuinely empty target read-only (enabled=%s)", async (enabled) => {
    const f = fixture(enabled);
    for (const emptyFolder of [false, true]) {
      if (emptyFolder) f.vault.dirs.add("ob-ebook");
      expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: true, value: true });
    }
    expect(f.plugin.settings.v3DataEnabled).toBe(enabled);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(writes(f)).toEqual([]);
  });

  it("admits logical-empty stable containers and roles without moving or clearing them", async () => {
    const f = fixture(true);
    for (const path of ["ob-ebook", "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/states", V3_ARTIFACTS]) f.vault.dirs.add(path);
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: true, value: true });
    expect(writes(f)).toEqual([]); expect(f.plugin.saveData).not.toHaveBeenCalled();
    f.vault.files.set("ob-ebook/library/sync-arrival.epub", new Uint8Array([1]));
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(writes(f)).toEqual([]);
  });

  it.each([
    { label: "a fresh Vault", binding: undefined, indexedRoot: undefined, root: NEW_LIBRARY_ROOT },
    { label: "a historical v1 association", binding: { version: 1, workspaceId: "original" }, indexedRoot: undefined, root: DEFAULT_WORKSPACE_ROOT },
    { label: "a v2 custom path", binding: { version: 2, workspaceId: "custom", root: "Books/My Library" }, indexedRoot: undefined, root: "Books/My Library" },
    { label: "an unbound legacy library", binding: undefined, indexedRoot: DEFAULT_WORKSPACE_ROOT, root: DEFAULT_WORKSPACE_ROOT },
  ])("opens the backup command for $label with a read-only target", ({ binding, indexedRoot, root }) => {
    const f = fixture(false, true, binding), mounts = vi.fn((_plugin: object, _target: HTMLElement, _options: object) =>
      ({ dispose: vi.fn(), handleEscape: vi.fn(() => false) }));
    if (indexedRoot) f.vault.dirs.add(`${indexedRoot}/workspace`);
    const contentEl = Object.assign(document.createElement("section"), { empty: vi.fn() });
    const modalEl = document.createElement("section"); modalEl.append(contentEl); document.body.append(modalEl);
    const modal = { contentEl, modalEl, containerEl: modalEl, setTitle: vi.fn(), close: vi.fn(), open() { this.onOpen(); }, onOpen() {} };
    const choose = vi.fn(async () => null), capability = vi.fn(async () => "unsupported");
    const deps = { ...restoreRootDependencies, isComposingKey, setModalTitle, Modal: class { constructor() { return modal; } }, uiText: (x: string) => x, mountBackupRestoreSettings: mounts,
      subscribeUiLocale: () => vi.fn(), g2Context: vi.fn(), invokeV3UiAction: vi.fn(), isMobileHost: () => false,
      applyReaderOverlayTheme: vi.fn(), applyLibraryDialogChrome, resolveReaderTheme: vi.fn(() => ({})), chooseBackupFileTarget: choose,
      getBackupFileTargetCapability: capability, mountBackupOverlayViewport, Platform: { isDesktopApp: true } };
    const open = new Function(...Object.keys(deps), `return ${method("_openV3BackupRestoreDialog")};`)(...Object.values(deps));
    f.plugin._openV3BackupRestoreNativeModal = new Function(...Object.keys(deps), `return ${method("_openV3BackupRestoreNativeModal")};`)(...Object.values(deps));
    expect(open.call(f.plugin, { kind: "command" })).toBe(modal);
    expect(mounts).toHaveBeenCalledOnce();
    expect(mounts.mock.calls[0]?.[2]).toMatchObject({ workspaceRoot: root });
    expect(choose).not.toHaveBeenCalled(); expect(capability).not.toHaveBeenCalled();
    expect(f.plugin.settings.v3DataEnabled).toBe(false);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.vault.calls).toEqual([]);
  });

  it.each([false, true])("wires file output lazily to the owning host window (desktop=%s)", async desktopApp => {
    let dependencies: ts.ArrowFunction | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(file) === "makeDependencies" && node.initializer && ts.isArrowFunction(node.initializer)) {
        dependencies = node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(file); expect(dependencies).toBeDefined();
    const view = document.defaultView, c = document.createElement("section");
    const choose = vi.fn(async () => null), capability = vi.fn(async () => "chosen-file"), signal = new AbortController().signal;
    const deps = { ...restoreRootDependencies, Platform: { isDesktopApp: desktopApp }, chooseBackupFileTarget: choose, getBackupFileTargetCapability: capability,
      // These are the outer locals in _openV3BackupRestoreDialog; this case has no book-scoped target.
      context: { kind: "command" }, target: undefined, targetRuntime: undefined, g2Context: vi.fn(), invokeV3UiAction: vi.fn() };
    const make = new Function(...Object.keys(deps), `return (${dependencies!.getText(file)});`)
      .call(fixture().plugin, ...Object.values(deps));
    const options = make(c, "modal");
    expect(options.presentation).toBe("modal"); expect(options.firstReadSettings).toBe(false);
    expect(options.workspaceRoot).toBe(NEW_LIBRARY_ROOT);
    expect(choose).not.toHaveBeenCalled(); expect(capability).not.toHaveBeenCalled();
    expect(await options.getBackupFileTargetCapability()).toBe("chosen-file");
    expect(capability).toHaveBeenCalledOnce(); expect(capability).toHaveBeenCalledWith({ view, desktopApp });
    expect(choose).not.toHaveBeenCalled();
    expect(await options.chooseBackupFileTarget("chosen-backup.zip", signal)).toBeNull();
    expect(choose).toHaveBeenCalledOnce();
    expect(choose).toHaveBeenCalledWith({ view, desktopApp, suggestedName: "chosen-backup.zip", signal });
  });

  it("mounts host Settings inline and closes only its panel owner", () => {
    const f = fixture(), dispose = vi.fn(), closeSettings = vi.fn();
    const container = document.createElement("div"); document.body.append(container);
    const mounts = vi.fn((_plugin: object, target: HTMLElement, options: Record<string, unknown>) => {
      const close = document.createElement("button"); close.className = "obe-v3-backup-embedded-close"; target.append(close);
      return { dispose, handleEscape: vi.fn(() => false), options };
    });
    const Modal = vi.fn(class { constructor() { throw new Error("Settings must not open a Modal"); } });
    const deps = { ...restoreRootDependencies, isComposingKey, setModalTitle, Modal, uiText: (x: string) => x, mountBackupRestoreSettings: mounts, subscribeUiLocale: () => vi.fn(),
      g2Context: vi.fn(), invokeV3UiAction: vi.fn(), isMobileHost: () => true, applyReaderOverlayTheme: vi.fn(), resolveReaderTheme: vi.fn(() => ({})),
      chooseBackupFileTarget: vi.fn(), getBackupFileTargetCapability: vi.fn(), Platform: { isDesktopApp: false } };
    const open = new Function(...Object.keys(deps), `return ${method("_openV3BackupRestoreDialog")};`)(...Object.values(deps));
    const handle = open.call(f.plugin, { kind: "host-settings", container, onClose: closeSettings });
    expect(handle).toBeTruthy(); expect(Modal).not.toHaveBeenCalled(); expect(mounts).toHaveBeenCalledOnce();
    expect(mounts.mock.calls[0]![2]).toMatchObject({ presentation: "embedded", onClose: expect.any(Function) });
    expect(container.querySelector(".obe-v3-backup-embedded-close")).not.toBeNull();
    expect(closeSettings).not.toHaveBeenCalled(); expect(f.plugin._v3BackupRestoreDialog).toBe(handle);
    handle.close();
    expect(dispose).toHaveBeenCalledOnce(); expect(container.childElementCount).toBe(0);
    expect(closeSettings).toHaveBeenCalledWith(false); expect(f.plugin._v3BackupRestoreDialog).toBeNull();
    expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]);
  });

  it("wires the Settings entry to an embedded owner and releases it on toggle or disposal", () => {
    const f = fixture(), handles: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    f.plugin._openV3BackupRestoreDialog = vi.fn((context: any) => {
      const handle = { context, close: vi.fn() }; handles.push(handle); return handle;
    });
    const buildEntry = new Function("createEl", "uiText", `${declaration("mountBackupRestoreSettingsEntry")}\nreturn mountBackupRestoreSettingsEntry;`)(createEl, (text: string) => text);
    const parent = document.createElement("section"); document.body.append(parent);
    const entry = buildEntry(f.plugin, parent) as { entry: HTMLButtonElement; dispose: () => void };
    expect(entry.entry.textContent).toBe("Backup and restore"); expect(entry.entry.type).toBe("button");
    entry.entry.click();
    expect(f.plugin._openV3BackupRestoreDialog).toHaveBeenCalledOnce();
    const context = vi.mocked(f.plugin._openV3BackupRestoreDialog).mock.calls[0]![0] as any;
    expect(context.kind).toBe("host-settings"); expect(context.container.hidden).toBe(false);
    expect(context.container.parentElement).toBe(parent); expect(typeof context.onClose).toBe("function");
    entry.entry.click(); expect(handles[0]!.close).toHaveBeenCalledWith({ notifyOwner: false });
    expect(context.container.hidden).toBe(true); expect(context.container.childElementCount).toBe(0);
    entry.entry.click(); expect(f.plugin._openV3BackupRestoreDialog).toHaveBeenCalledTimes(2);
    entry.dispose(); entry.entry.click(); expect(f.plugin._openV3BackupRestoreDialog).toHaveBeenCalledTimes(2);
    expect(entry.entry.isConnected).toBe(false); expect(parent.querySelector(".obe-v3-backup-settings-slot")).toBeNull();
  });

  it("mounts the V3 Settings entry in a native Modal, restores its owner callback, and leaves legacy inline entry available", async () => {
    const f = fixture(), parent = document.createElement("section"), origin = document.createElement("button");
    parent.append(origin); document.body.append(parent);
    const refreshed = vi.fn(), returned = vi.fn();
    f.plugin._v3WorkspaceSettingsLocation = { refresh: refreshed };
    wireDesktopLibraryBackup(f.plugin, {});
    const buildEntry = new Function("createEl", "uiText", `${declaration("mountBackupRestoreSettingsEntry")}\nreturn mountBackupRestoreSettingsEntry;`)(createEl, (text: string) => text);
    const entry = buildEntry(f.plugin, parent, "Backup and restore", null, null, true) as {
      entry: HTMLButtonElement; open: (focus: HTMLElement, workflow: string, onReturn: (restored?: unknown) => void, firstRead: boolean) => unknown;
      dispose: () => void;
    };
    try {
      origin.focus();
      const modal = entry.open(origin, "restore", returned, true) as DesktopBackupModalFixture;
      expect(modal).toBeInstanceOf(DesktopBackupModalFixture);
      expect(modal.context).toMatchObject({ kind: "host-settings", nativeModal: true, firstReadSettings: true });
      expect(modal.containerEl.parentElement).toBe(document.body);
      expect(parent.contains(modal.containerEl)).toBe(false);
      expect(parent.querySelector(".obe-v3-backup-settings-slot, .obe-v3-backup-restore")).toBeNull();
      expect(modal.modalEl.matches(".obe-v3-backup-modal.obe-g2-lifecycle-modal:not(.obe-v3-backup-modal-mobile)")).toBe(true);
      expect(modal.contentEl.querySelector<HTMLElement>(".obe-v3-backup-restore")?.dataset.obeBackupPresentation).toBe("modal");
      modal.closeButton.click(); await modal.closed;
      expect(document.activeElement).toBe(origin);
      expect(returned).toHaveBeenCalledWith(undefined);
      expect(refreshed).toHaveBeenCalledOnce();
      expect(f.plugin._v3BackupRestoreDialog).toBeNull();
    } finally { entry.dispose(); parent.remove(); }
  });

  it("opens an uninitialized Library recovery surface before Home UI exists without activating runtime", async () => {
    const f = fixture(), ownerRoot = document.createElement("div"), grid = document.createElement("div");
    const recovery = document.createElement("button"); recovery.className = "obe-v3-open-restore"; recovery.textContent = "Restore from backup";
    grid.append(recovery); ownerRoot.append(grid); document.body.append(ownerRoot);
    const owner = { plugin: f.plugin, contentEl: ownerRoot, _g2Closed: false, _g2Controller: new AbortController(), _g2LibraryUi: { grid } };
    expect(ownerRoot.isConnected).toBe(true); expect((owner as any)._g2HomeUi).toBeUndefined();
    const dispose = vi.fn(), mounts = vi.fn((plugin: object, content: HTMLElement, inputs: Parameters<typeof mountBackupRestoreSettings>[2]) => {
      const mounted = mountBackupRestoreSettings(plugin, content, { ...inputs, vaultAdapter: () => f.vault });
      return { ...mounted, dispose() { dispose(); mounted.dispose(); } };
    });
    wireDesktopLibraryBackup(f.plugin, { mountBackupRestoreSettings: mounts });
    try {
      recovery.focus();
      const handle = f.plugin._openV3BackupRestoreDialog({ kind: "plugin-page", ownerKind: "library", owner, returnFocus: recovery, initialWorkflow: "restore" });
      expect(handle).toBeInstanceOf(DesktopBackupModalFixture);
      expect(handle.context.owner).toBe(owner); expect(mounts).toHaveBeenCalledOnce();
      expect(handle.containerEl.parentElement).toBe(document.body); expect(ownerRoot.contains(handle.containerEl)).toBe(false);
      expect(handle.modalEl.matches(".obe-v3-backup-modal:not(.obe-v3-backup-modal-mobile)")).toBe(true);
      expect(handle.containerEl.matches(".obe-g2-library-sheet-host")).toBe(false);
      expect(handle.contentEl.querySelector('.obe-v3-workflow-restore[aria-selected="true"]')).not.toBeNull();
      expect(handle.contentEl.querySelector('.obe-v3-backup-purpose input:checked')).toBeNull();
      expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull(); expect(f.plugin.settings.v3DataEnabled).toBe(false);
      expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled(); expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect(f.vault.calls).toEqual([]);
      handle.closeButton.click(); await handle.closed;
      expect(dispose).toHaveBeenCalledOnce(); expect(handle.containerEl.isConnected).toBe(false);
      expect(grid.inert).not.toBe(true); expect(f.plugin._v3BackupRestoreDialog).toBeNull();
      expect(document.activeElement).toBe(recovery); expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]);
    } finally { f.plugin._closeV3BackupRestoreDialogForOwner(owner); ownerRoot.remove(); }
  });

  it("keeps the desktop native floating panel bound to its Library owner without leaking focus or its task", async () => {
    const f = fixture(), unsubscribes = [vi.fn(), vi.fn()], activeLeafListeners: Array<(leaf: unknown) => void> = [];
    f.plugin._inspectV3RestoreActivations = vi.fn(async (context: { operationId: string }) => okResult(context.operationId, { blocked: false, records: [] }));
    const workspace = Object.assign(f.plugin.app.workspace, {
      on: vi.fn((_name: string, listener: (leaf: unknown) => void) => { activeLeafListeners.push(listener); return {}; }),
      offref: vi.fn(),
    });
    const makeOwner = (workspaceKey: string) => {
      const root = document.createElement("section"); root.className = "obe-home-library";
      const trigger = document.createElement("button"); trigger.dataset.focus = "page-menu"; trigger.setAttribute("aria-expanded", "true");
      const menu = document.createElement("div"); menu.className = "obe-home-library-menu-host";
      const menuItem = document.createElement("button"); menu.append(menuItem);
      const surface = document.createElement("div"); surface.append(trigger, menu); root.append(surface);
      const contentEl = document.createElement("div"); contentEl.className = "obe-home-library-content"; contentEl.append(root); document.body.append(contentEl);
      return { root, contentEl, surface, trigger, menu, menuItem, owner: { plugin: f.plugin, contentEl, _g2Closed: false, _g2Controller: new AbortController(),
        _g2HomeSnapshot: { workspaceKey }, _g2HomeUi: { element: root } } };
    };
    const first = makeOwner("first-workspace"), second = makeOwner("second-workspace");
    first.menuItem.focus();
    let mountIndex = 0, resolveDiscovery!: (result: unknown) => void, discoverySignal: AbortSignal | undefined;
    const discover = vi.fn((_vault: unknown, context: { operationId: string; signal: AbortSignal }) => {
      discoverySignal = context.signal;
      return new Promise(resolve => { resolveDiscovery = resolve; });
    });
    const mounts = vi.fn((plugin: object, container: HTMLElement, dependencies: Parameters<typeof mountBackupRestoreSettings>[2]) =>
      mountBackupRestoreSettings(plugin, container, { ...dependencies, vaultAdapter: () => f.vault, discoverBackups: discover }));
    const subscribeUiLocale = vi.fn(() => unsubscribes[mountIndex++] || vi.fn());
    wireDesktopLibraryBackup(f.plugin, { mountBackupRestoreSettings: mounts, subscribeUiLocale });
    const open = (owner: unknown) => f.plugin._openV3BackupRestoreDialog({ kind: "plugin-page", ownerKind: "library", owner }) as
      DesktopBackupModalFixture & { context: object; closed: Promise<void> };
    try {
      const firstHandle = open(first.owner);
      expect(firstHandle).toBeInstanceOf(DesktopBackupModalFixture);
      expect(firstHandle.context).toMatchObject({ kind: "plugin-page", owner: first.owner });
      expect(mounts).toHaveBeenCalledOnce(); expect(mounts.mock.calls[0]![2]).toMatchObject({ presentation: "modal" });
      expect(firstHandle.containerEl.parentElement).toBe(document.body);
      expect(firstHandle.modalEl.matches(".obe-v3-backup-modal:not(.obe-v3-backup-modal-mobile)")).toBe(true);
      expect(firstHandle.containerEl.matches(".obe-g2-library-sheet-host")).toBe(false);
      expect(first.contentEl.querySelector(".obe-v3-backup-restore")).toBeNull();
      expect(first.root.inert).not.toBe(true);
      expect(document.activeElement).toBe(firstHandle.closeButton);
      firstHandle.contentEl.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
      const discoveryButton = firstHandle.contentEl.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-check")!;
      expect(discoveryButton.disabled).toBe(false); discoveryButton.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("discover"));
      expect(f.plugin._inspectV3RestoreActivations).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("discover");
      first.menu.remove(); const restoredTrigger = first.trigger.cloneNode(true) as HTMLButtonElement;
      restoredTrigger.setAttribute("aria-expanded", "false"); first.trigger.replaceWith(restoredTrigger);
      const updatedRoot = first.root.cloneNode(true) as HTMLElement;
      first.root.replaceWith(updatedRoot); first.root = updatedRoot; first.owner._g2HomeUi.element = updatedRoot;
      f.plugin._refreshV3BackupRestoreDialogForOwner(first.owner);
      expect(f.plugin._v3BackupRestoreDialog).toBe(firstHandle);
      expect(firstHandle.containerEl.isConnected).toBe(true);
      expect(updatedRoot.inert).not.toBe(true); expect(discoverySignal?.aborted).toBe(false);
      expect(discover).toHaveBeenCalledOnce(); expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("discover");

      const secondHandle = open(second.owner);
      await firstHandle.closed;
      expect(secondHandle).not.toBe(firstHandle); expect(firstHandle.containerEl.isConnected).toBe(false);
      expect(secondHandle.containerEl.isConnected).toBe(true); expect(first.root.inert).not.toBe(true);
      expect(document.activeElement).toBe(secondHandle.closeButton);
      expect(unsubscribes[0]).toHaveBeenCalledOnce(); expect(mounts).toHaveBeenCalledTimes(2);
      expect(discoverySignal?.aborted).toBe(false); expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("discover");
      expect(discover).toHaveBeenCalledOnce();
      f.plugin._closeV3BackupRestoreDialogForOwner(first.owner);
      expect(f.plugin._v3BackupRestoreDialog).toBe(secondHandle);
      const outsideFocus = document.createElement("button"); document.body.append(outsideFocus); outsideFocus.focus();
      activeLeafListeners[1]({ view: {} }); await secondHandle.closed;
      expect(document.activeElement).toBe(outsideFocus); outsideFocus.remove();
      expect(discoverySignal?.aborted).toBe(false);
      resolveDiscovery(okResult("owner-switch-discovery", []));
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull());
      expect(secondHandle.containerEl.isConnected).toBe(false); expect(second.root.inert).not.toBe(true);
      expect(unsubscribes[1]).toHaveBeenCalledOnce(); expect(workspace.offref).toHaveBeenCalledTimes(2);
      expect(f.plugin._v3BackupRestoreDialog).toBeNull();
      const bookRequest = { kind: "plugin-page", ownerKind: "library", owner: second.owner,
        backupBook: { workspaceId: "second-workspace", bookId: "specific-book", title: "Removed title", readingDataOnly: true } };
      f.plugin._v3WorkspaceId = "different-workspace";
      expect(f.plugin._openV3BackupRestoreDialog(bookRequest)).toBeNull();
      f.plugin._v3WorkspaceId = bookRequest.backupBook.workspaceId;
      const scoped = f.plugin._openV3BackupRestoreDialog(bookRequest) as DesktopBackupModalFixture;
      expect(scoped).toBeInstanceOf(DesktopBackupModalFixture);
      expect(scoped.contentEl.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!.value).toBe("book");
      expect(scoped.contentEl.querySelector<HTMLSelectElement>(".obe-v3-backup-book")!.value).toBe("specific-book");
      const profileSelector = ".obe-v3-backup-profile";
      expect(scoped.contentEl.querySelector<HTMLSelectElement>(profileSelector)!.value).toBe("workspace");
      expect(f.plugin._openV3BackupRestoreDialog(bookRequest)).toBe(scoped);
      const withSource = { ...bookRequest, backupBook: { ...bookRequest.backupBook, readingDataOnly: false } };
      const normal = f.plugin._openV3BackupRestoreDialog(withSource) as DesktopBackupModalFixture;
      expect(normal).not.toBe(scoped);
      expect(normal.contentEl.querySelector<HTMLSelectElement>(profileSelector)?.value).toBe("full");
      const missingAgain = f.plugin._openV3BackupRestoreDialog(bookRequest) as DesktopBackupModalFixture;
      expect(missingAgain).not.toBe(normal);
      const locked = missingAgain.contentEl.querySelector<HTMLSelectElement>(profileSelector)!;
      expect(locked.value).toBe("workspace"); expect(locked.disabled).toBe(true);
      missingAgain.close();
    } finally {
      resolveDiscovery?.(okResult("owner-switch-discovery", []));
      f.plugin._closeV3BackupRestoreDialogForOwner?.(first.owner);
      f.plugin._closeV3BackupRestoreDialogForOwner?.(second.owner);
      first.contentEl.remove(); second.contentEl.remove();
    }
  });

  it("uses a native mobile sheet for a live fallback Library and detaches view ownership without cancelling its action", async () => {
    const f = fixture(false, false), parent = document.createElement("div"), grid = document.createElement("div");
    const { backup } = await addRealFullBackup(f, "mobile-panel-source");
    const zip = await verifiedBackupZip(f, backup.root);
    const trigger = document.createElement("button"), outside = document.createElement("button");
    trigger.className = "obe-v3-open-restore"; grid.append(trigger); parent.append(grid); document.body.append(parent, outside);
    const owner = { plugin: f.plugin, contentEl: parent, _g2Closed: false, _g2Controller: new AbortController(), _g2LibraryUi: { grid } };
    const workspace = Object.assign(f.plugin.app.workspace, { on: vi.fn(() => ({})), offref: vi.fn() });
    const unsubscribe = vi.fn(); let finish!: (result: unknown) => void, signal!: AbortSignal;
    const discoverBackups = vi.fn((_vault: unknown, operation: { signal: AbortSignal }) => {
      signal = operation.signal; return new Promise(resolve => { finish = resolve; });
    });
    const runAction = vi.fn((action: () => Promise<void>) => { void action(); });
    const instances: MobileModal[] = [];
    class MobileModal {
      containerEl = document.createElement("div"); modalEl = document.createElement("div");
      contentEl = Object.assign(document.createElement("div"), { empty: () => this.contentEl.replaceChildren() });
      titleEl = document.createElement("div");
      onOpen = () => {}; onClose = () => {}; closed = Promise.resolve();
      constructor() {
        this.containerEl.className = "modal-container"; this.modalEl.className = "modal"; this.contentEl.className = "modal-content";
        const header = document.createElement("header"); header.className = "modal-header"; header.append(this.titleEl);
        this.modalEl.append(header, this.contentEl); this.containerEl.append(this.modalEl); instances.push(this);
      }
      setTitle(text: string) { this.titleEl.textContent = text; }
      open() { document.body.append(this.containerEl); this.onOpen(); }
      close() { this.onClose(); this.containerEl.remove(); }
    }
    const deps = { ...restoreRootDependencies, isComposingKey, setModalTitle, Modal: MobileModal, uiText: (text: string) => text, subscribeUiLocale: () => unsubscribe,
      mountBackupRestoreSettings: (plugin: object, container: HTMLElement, inputs: Parameters<typeof mountBackupRestoreSettings>[2]) =>
        mountBackupRestoreSettings(plugin, container, { ...inputs, vaultAdapter: () => f.vault, discoverBackups }),
      g2Context: (operationId: string, signal: AbortSignal) => ({ operationId, signal, generation: 0 }), invokeV3UiAction: runAction,
      isMobileHost: () => true, resolveReaderTheme: () => ({}), resolveLibraryTheme: () => ({}), applyReaderOverlayTheme: vi.fn(), applyLibraryDialogChrome,
      mountBackupOverlayViewport, Platform: { isDesktopApp: false }, getBackupFileTargetCapability: async () => "unsupported" };
    for (const name of ["_openV3BackupRestoreDialog", "_openV3BackupRestorePluginPage", "_openV3BackupRestoreNativeModal", "_closeV3BackupRestoreDialogForOwner"]) {
      f.plugin[name] = new Function(...Object.keys(deps), `return ${method(name)};`)(...Object.values(deps));
    }
    const context = { kind: "plugin-page", ownerKind: "library", owner, returnFocus: trigger };
    const open = () => f.plugin._openV3BackupRestoreDialog(context) as MobileModal;
    try {
      trigger.focus(); const modal = open();
      expect(modal).toBe(instances[0]); expect(open()).toBe(modal); expect(instances).toHaveLength(1);
      expect(modal.containerEl.parentElement).toBe(document.body);
      expect(modal.containerEl.classList.contains("obe-g2-library-sheet-host")).toBe(true);
      expect(modal.modalEl.classList.contains("obe-g2-lifecycle-modal")).toBe(true);
      expect(modal.titleEl.textContent).toBe("Backup and restore");
      expect(parent.querySelector(".obe-v3-backup-restore")).toBeNull();
      expect(modal.contentEl.querySelector(".obe-v3-backup-body .obe-v3-backup-primary")).toBeNull();
      expect(modal.contentEl.querySelector(".obe-v3-backup-footer .obe-v3-backup-primary")).not.toBeNull();
      const close = modal.modalEl.querySelector<HTMLButtonElement>(".obe-g2-sheet-close")!;
      expect(document.activeElement).toBe(close);
      const panel = modal.contentEl.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      const expectScreen = (screen: string) => {
        expect(panel.dataset.obeBackupScreen).toBe(screen);
        expect(modal.modalEl.dataset.obeBackupScreen).toBe(screen);
      };
      panel.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      expectScreen("source");
      const input = panel.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
      Object.defineProperty(input, "files", { configurable: true, value: [zip] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin)).toMatchObject({
        operation: null, lastResult: { kind: "import", outcome: "completed" },
      }));
      expectScreen("catalog");
      panel.querySelector<HTMLButtonElement>(".obe-v3-workflow-backup")!.click();
      expectScreen("backup");
      runAction.mockClear();
      // A temporary focus move (such as a picker) does not break the eventual
      // handoff once the user returns to and explicitly closes this live panel.
      outside.focus(); close.focus(); close.click(); await modal.closed;
      expect(document.activeElement).toBe(trigger); expect(modal.containerEl.isConnected).toBe(false);
      expect(modal.modalEl.dataset.obeBackupScreen).toBeUndefined();
      expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
      const second = open();
      second.contentEl.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
      second.contentEl.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-check")!.click();
      await vi.waitFor(() => expect(discoverBackups).toHaveBeenCalledOnce());
      expect(runAction).toHaveBeenCalledOnce(); expect(signal.aborted).toBe(false);
      expect(second.modalEl.querySelector(".obe-g2-sheet-close")?.getAttribute("aria-label")).toBe("Hide backup and restore panel");
      outside.focus(); owner._g2Controller.abort(); await second.closed;
      expect(document.activeElement).toBe(outside); expect(f.plugin._v3BackupRestoreDialog).toBeNull();
      expect(second.containerEl.isConnected).toBe(false); expect(open()).toBeNull();
      expect(unsubscribe).toHaveBeenCalledTimes(2); expect(workspace.offref).toHaveBeenCalledTimes(2);
      expect(signal.aborted).toBe(false); finish(okResult("mobile-discovery", []));
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull());
      expect(f.plugin.saveData).not.toHaveBeenCalled(); expect(writes(f)).toEqual([]);
    } finally { f.plugin._closeV3BackupRestoreDialogForOwner(owner); parent.remove(); outside.remove(); }
  });

  it("keeps explicit opt-in strict and disabled by default", async () => {
    const f = fixture();
    for (const optIn of [undefined, false, "true", 1]) {
      expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, optIn)).toMatchObject({ ok: false });
    }
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(source).toContain("v3DataEnabled: false");
  });

  const blockers: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["active runtime", f => { f.plugin._v3RuntimeState = { enabled: true }; }],
    ["protected pin", f => { f.plugin._v3ExpectedWorkspaceId = "foreign"; }],
    ["bound workspace", f => { f.plugin._v3WorkspaceId = "foreign"; }],
    ["foreign/nonempty root", f => { f.vault.dirs.add("ob-ebook"); f.vault.files.set("ob-ebook/foreign.txt", new Uint8Array([1])); }],
    ["canonical root is a file", f => { f.vault.files.set("ob-ebook", new Uint8Array([1])); }],
    ["root contains only an empty subfolder", f => { f.vault.dirs.add("ob-ebook"); f.vault.dirs.add("ob-ebook/foreign"); }],
    ["invalid persisted settings", f => { f.data.settings = "invalid"; }],
    ["invalid durable recovery", f => { f.data.v3WorkspaceRecovery = { unknown: true }; }],
    ["volatile recovery", f => { f.plugin._v3RecoveryVolatileCheckpoint = {}; }],
    ["active recovery", f => { f.plugin._v3WorkspaceRecoveryOperation = {}; }],
    ["retained draft", f => { f.plugin._v3RetainedDrafts = new Map([["book", { draft: "keep" }]]); }],
    ["V3 Reader", f => { f.plugin._g2Readers.add({ plugin: f.plugin, _v3Session: {} }); }],
    ["legacy session", f => { f.plugin._readerSessions.add({}); }],
    ["legacy modal", f => { f.plugin._openReaderModal = {}; }],
    ["dirty legacy timer", f => { f.plugin._readingDirty = true; }],
    ["legacy write in flight", f => { f.plugin._hlFileChain = Promise.resolve(); }],
    ["initialization in flight", f => { f.plugin._v3InitializationAttempt = {}; }],
    ["cancelled", f => { f.controller.abort(); }],
    ["disposed", f => { f.plugin._dataDisposed = true; }],
    ["replaced owner", f => { f.plugin.app.plugins.plugins["glosstrail"] = {}; }],
  ];
  it.each(blockers)("denies %s before opt-in or activation", async (_name, block) => {
    const f = fixture(); block(f);
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.plugin.settings.v3DataEnabled).toBe(false);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(writes(f)).toEqual([]);
  });

  it.each(["abort", "owner", "reader"])("denies late %s during read-only preflight", async (mode) => {
    const f = fixture();
    f.vault.hook = (call, phase) => {
      if (call.method !== "exists" || phase !== "after") return;
      if (mode === "abort") f.controller.abort();
      if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (mode === "reader") f.plugin._readerSessions.add({});
    };
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });

  it("cancels while waiting for settings admission without changing the opt-in", async () => {
    const f = fixture();
    let release!: () => void;
    f.plugin._settingsSaveTail = new Promise<void>(resolve => { release = resolve; });
    const running = f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true);
    f.controller.abort(); release();
    expect(await running).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.plugin.settings.v3DataEnabled).toBe(false);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });

  it("fails closed on target read failure", async () => {
    const f = fixture();
    vi.spyOn(f.vault, "exists").mockImplementation(async (_path, context) => errorResult(context.operationId, createDomainError("failed")));
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it.each(["unindexed file", "unindexed folder", "stat failure", "list failure", "exists failure", "unavailable port"])("rejects physical %s before opting in", async (mode) => {
    const f = fixture();
    f.physical.exists.mockResolvedValue(true);
    f.physical.stat.mockResolvedValue({ type: "folder" });
    if (mode === "unindexed file") f.physical.list.mockResolvedValue({ files: ["ob-ebook/.unindexed"], folders: [] });
    if (mode === "unindexed folder") f.physical.list.mockResolvedValue({ files: [], folders: ["ob-ebook/.unindexed"] });
    if (mode === "stat failure") f.physical.stat.mockRejectedValue(new Error("stat failed"));
    if (mode === "list failure") f.physical.list.mockRejectedValue(new Error("list failed"));
    if (mode === "exists failure") f.physical.exists.mockRejectedValue(new Error("exists failed"));
    if (mode === "unavailable port") f.plugin.app.vault.adapter = {};
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.plugin.settings.v3DataEnabled).toBe(false);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });

  it("does not bypass unknown pending restore evidence", async () => {
    const f = fixture();
    f.vault.dirs.add(settlement.root);
    f.vault.files.set(`${settlement.root}/activation.json`, new TextEncoder().encode("invalid in-flight record"));
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });
});

describe("restore opt-in persistence and committed outcomes", () => {
  it.each([false, true])("passes the actual platform gate to the writable adapter (desktop=%s)", async (desktopApp) => {
    const f = fixture(false, desktopApp);
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: true });
    expect(f.adapterHosts.filter(Boolean)).toEqual([{ desktopApp, view: window }, { desktopApp, view: window }]);
    expect(f.verificationServices).toHaveLength(1);
    expect(f.verificationServices[0].dispose).toHaveBeenCalledOnce();
  });

  it.each([false, true])("persists only explicit instance opt-in before empty-target activation (empty folder=%s)", async (empty) => {
    const f = fixture(); if (empty) f.vault.dirs.add("ob-ebook");
    const result = await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { activated: true, runtimeReady: false, runtimeRequiresReload: true } });
    expect(f.events).toEqual(["persist", "activate", "persist"]);
    expect(f.data).toEqual({ settings: { v3DataEnabled: true, opaquePreference: "preserved" }, opaque: { legacy: "untouched" },
      v3WorkspaceBinding: { version: 2, workspaceId: "restored-workspace", root: "ob-ebook" } });
    expect(f.plugin.settings.v3DataEnabled).toBe(true);
    expect(f.plugin._v3Exclusive).toBe(true);
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(await f.plugin._retryV3WorkspaceInitialization()).toBe(false);
    expect(f.notices.join(" ")).toContain("Reload Obsidian");
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.service.activateStagedRestoreNew).toHaveBeenCalledOnce();
  });

  it.each(["throw", "readback"])("does not activate after settings persistence %s failure", async (mode) => {
    const f = fixture();
    if (mode === "throw") f.plugin.saveData.mockRejectedValueOnce(new Error("settings disk error"));
    else f.plugin.saveData.mockResolvedValueOnce(undefined);
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(writes(f)).toEqual([]);
  });

  it.each(["abort", "unload", "owner", "occupied", "recovery"])("rechecks after persistence when %s changes", async (mode) => {
    const f = fixture(), save = f.plugin.saveData.getMockImplementation()!;
    f.plugin.saveData.mockImplementationOnce(async (data: any) => {
      await save(data);
      if (mode === "abort") f.controller.abort();
      if (mode === "unload") f.plugin._dataDisposed = true;
      if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (mode === "occupied") { f.vault.dirs.add("ob-ebook"); f.vault.files.set("ob-ebook/arrived.md", new Uint8Array([1])); }
      if (mode === "recovery") f.data.v3WorkspaceRecovery = {};
    });
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context, undefined, false, true)).toMatchObject({ ok: false });
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });

  it("retains original flag-on activation and settings behavior", async () => {
    const f = fixture(true);
    const result = await f.plugin._activateV3StagedRestoreFromSettings(request, f.context);
    expect(result, JSON.stringify({ result, events: f.events, data: f.data, binding: f.plugin._v3WorkspaceBinding, pin: f.plugin._v3ExpectedWorkspaceId })).toMatchObject({ ok: true, value: { runtimeReady: true } });
    expect(f.events).toEqual(["activate", "persist", "enable", "refresh"]);
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "restored-workspace", root: "ob-ebook" });
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.plugin._initializeV3RuntimeBoundary).toHaveBeenCalledWith({ validationOnly: true,
      bindingAuthorization: expect.objectContaining({ targetWorkspaceId: "restored-workspace", bindingConfirmed: true, bindingSaved: true }) });
  });

  it("does not dispatch if the opt-in is disabled during final preflight", async () => {
    const f = fixture(true);
    f.vault.hook = (call, phase) => {
      if (call.method === "exists" && phase === "after") f.plugin.settings.v3DataEnabled = false;
    };
    expect(await f.plugin._activateV3StagedRestoreFromSettings(request, f.context)).toMatchObject({ ok: false });
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(f.plugin.saveData).not.toHaveBeenCalled();
  });

  it("checks the selected pending settlement without imposing an empty-root preflight", async () => {
    const f = fixture(true);
    f.publishLifecycleWorkspace();
    f.inspect.mockResolvedValue(okResult(f.context.operationId, {
      kind: "restore-activation-inspection", blocked: true,
      records: [{ root: settlement.root, stageRoot: request.root, manifestSha256: request.manifestSha256, status: "pending", workspaceId: "restored-workspace" }],
    }) as any);
    const check = vi.spyOn(f.plugin, "_checkV3BackupRestoreTarget");
    const result = await f.plugin._settleV3RestoreActivationFromSettings(settlement, f.context);
    expect(result, JSON.stringify({ result, events: f.events, data: f.data })).toMatchObject({ ok: true, value: { runtimeReady: true } });
    expect(check).toHaveBeenCalledTimes(2);
    for (const [, activation] of check.mock.calls) expect(activation).toMatchObject({ settlement: true, request: { root: settlement.root } });
    expect(f.service.settleRestoreActivation).toHaveBeenCalledOnce();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
  });

  it("permits only selected pending settlement to opt in with an occupied target, never copying", async () => {
    const f = fixture(); f.publishLifecycleWorkspace();
    f.inspect.mockResolvedValue(okResult(f.context.operationId, {
      kind: "restore-activation-inspection", blocked: true, records: [{ root: settlement.root, stageRoot: request.root,
        status: "pending", workspaceId: "restored-workspace" }],
    }) as any);
    expect(await f.plugin._checkV3BackupRestoreTarget(f.context)).toMatchObject({ ok: false });
    expect(await f.plugin._settleV3RestoreActivationFromSettings(settlement, f.context, undefined, true)).toMatchObject({
      ok: true, value: { activated: true, runtimeReady: false, runtimeRequiresReload: true },
    });
    expect(f.events).toEqual(["persist", "settle", "persist"]);
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "restored-workspace", root: "ob-ebook" });
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
  });

  it.each(["abort", "unload", "owner", "boot", "refresh", "cleanup", "abort-refresh", "unload-refresh", "owner-refresh"])("never loses a committed restore after late %s", async (mode) => {
    const f = fixture(true);
    f.service.activateStagedRestoreNew.mockImplementationOnce(async () => {
      if (mode === "abort") f.controller.abort();
      if (mode === "unload") f.plugin._dataDisposed = true;
      if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      f.publishLifecycleWorkspace();
      return okResult(f.context.operationId, f.receipt);
    });
    if (mode === "boot") f.plugin._initializeV3RuntimeBoundary.mockRejectedValueOnce(new Error("boot"));
    if (mode === "refresh") f.plugin._refreshV3WorkspaceBoundaryViews.mockRejectedValueOnce(new Error("view"));
    if (mode === "cleanup") f.service.dispose.mockImplementationOnce(() => { throw new Error("cleanup"); });
    if (mode.endsWith("-refresh")) f.plugin._refreshV3WorkspaceBoundaryViews.mockImplementationOnce(async () => {
      if (mode === "abort-refresh") f.controller.abort();
      if (mode === "unload-refresh") f.plugin._dataDisposed = true;
      if (mode === "owner-refresh") f.plugin.app.plugins.plugins["glosstrail"] = {};
      return true;
    });
    const result = await f.plugin._activateV3StagedRestoreFromSettings(request, f.context);
    expect(result, JSON.stringify({ result, events: f.events, data: f.data })).toMatchObject({ ok: true, value: { activated: true, runtimeReady: mode === "cleanup" } });
    if (["abort", "unload", "owner"].includes(mode)) expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.plugin._v3RestoreActivation).toBeNull();
    expect(f.service.activateStagedRestoreNew).toHaveBeenCalledOnce();
  });
});


/** Real selected directory reader, production UI and extracted production host gate; no real Vault. */
async function directFixture(enabled = true, workspaceId = "direct-source-workspace", persistedBinding?: unknown) {
  const f = fixture(enabled, true, persistedBinding); clearSeededStage(f.vault);
  const stamp = "2026-11-02T00:00:00.000Z", path = "Incoming/Selected backup";
  const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const marker = raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId, createdAt: stamp });
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", marker))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const manifest = raw({ format: "ob-ebook-backup", formatVersion: 1, backupId: "11111111-1111-4111-8111-111111111111", createdAt: stamp,
    workspaceId, profile: "workspace", dataModel: "ob-ebook-v3", sourceIncluded: false,
    files: [{ path: "workspace/workspace.json", kind: "marker", bytes: marker.length, sha256: digest }] });
  const bytes = new Map([[`${path}/backup-manifest.json`, manifest], [`${path}/workspace/workspace.json`, marker]]);
  const adapter: BackupDirectoryAdapter = {
    async stat(name) { const member = bytes.get(name); return member ? { type: "file", size: member.length, ctime: 0, mtime: 0 }
      : name === path || name === `${path}/workspace` ? { type: "folder", size: 0, ctime: 0, mtime: 0 } : null; },
    async list(name) { return name === path ? { files: [`${path}/backup-manifest.json`], folders: [`${path}/workspace`] }
      : { files: [`${path}/workspace/workspace.json`], folders: [] }; },
    async readBinary(name) { return bytes.get(name)!.slice().buffer as ArrayBuffer; },
  };
  const source = await openBackupDirectorySource(adapter, path, f.context);
  if (!source.ok) throw new Error(JSON.stringify(source.error));
  const deps = { vaultAdapter: () => f.vault, sourceDirectoryAdapter: () => adapter,
    createContext: (_id: string, signal: AbortSignal) => ({ operationId: "restore-host", generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); } };
  let mounted = mountBackupRestoreSettings(f.plugin, document.body, deps);
  async function waitFor(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error("Timed out waiting for real direct restore host workflow");
  }
  async function select() {
    document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
    expect(document.querySelector(".obe-v3-backup-purpose")).toBeNull();
    const input = document.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
    const more = input.closest<HTMLDetailsElement>("details")!; more.open = true;
    more.querySelector<HTMLButtonElement>("button")!.click();
    expect(input.closest<HTMLElement>(".obe-v3-backup-source-directory")!.hidden).toBe(false);
    input.value = path; input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!.click();
    await waitFor(() => getBackupRestoreTaskState(f.plugin).lastResult?.kind === "import" && getBackupRestoreTaskState(f.plugin).operation === null);
    expect(getBackupRestoreTaskState(f.plugin).lastResult).toMatchObject({ outcome: "completed", result: { directSource: true, preview: { canStage: true } } });
    expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toBeNull();
  }
  return { ...f, source: source.value, path, workspaceId, select, waitFor,
    get data() { return f.data; },
    remount() { mounted.dispose(); document.body.replaceChildren(); mounted = mountBackupRestoreSettings(f.plugin, document.body, deps); },
    close() { mounted.dispose(); } };
}

async function canonicalFixture(enabled = false, workspaceId = "canonical-source-workspace", persistedBinding?: unknown) {
  const f = fixture(enabled, true, persistedBinding); clearSeededStage(f.vault);
  const stamp = "2026-11-02T00:00:00.000Z", backupId = "11111111-1111-4111-8111-111111111111";
  const root = `ob-ebook-backup-${backupId}`, raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const marker = raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId, createdAt: stamp });
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", marker))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const manifest = raw({ format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: stamp, workspaceId,
    profile: "workspace", dataModel: "ob-ebook-v3", sourceIncluded: false,
    files: [{ path: "workspace/workspace.json", kind: "marker", bytes: marker.length, sha256: digest }] });
  const manifestSha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", manifest))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  f.vault.dirs.add(root); f.vault.dirs.add(`${root}/workspace`);
  f.vault.files.set(`${root}/backup-manifest.json`, manifest); f.vault.files.set(`${root}/workspace/workspace.json`, marker);
  const deps = { vaultAdapter: () => f.vault,
    createContext: (_id: string, signal: AbortSignal) => ({ operationId: "restore-host", generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); } };
  let mounted = mountBackupRestoreSettings(f.plugin, document.body, deps);
  async function waitFor(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error("Timed out waiting for canonical Source restore workflow");
  }
  async function select() {
    document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
    expect(document.querySelector(".obe-v3-backup-purpose")).toBeNull();
    document.querySelector<HTMLButtonElement>(".obe-v3-backup-source-existing-choice")!.click();
    await waitFor(() => getBackupRestoreTaskState(f.plugin).lastResult?.kind === "discover" && getBackupRestoreTaskState(f.plugin).operation === null);
    const choices = document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
    expect(choices.value).toBe("");
    choices.value = root; choices.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => getBackupRestoreTaskState(f.plugin).lastResult?.kind === "preview" && getBackupRestoreTaskState(f.plugin).operation === null);
    expect(getBackupRestoreTaskState(f.plugin).lastResult?.outcome).toBe("completed");
  }
  return { ...f, root, manifest, marker, manifestSha256, workspaceId, select, waitFor,
    get data() { return f.data; },
    close() { mounted.dispose(); } };
}

async function reviewPendingRestore(plugin: any, root: string): Promise<HTMLButtonElement> {
  document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
  const findRow = () => Array.from(document.querySelectorAll<HTMLElement>(".obe-v3-restore-original-choice"))
    .find(row => row.querySelector("code")?.textContent === root);
  expect(document.querySelector(".obe-v3-restore-original-confirm")).toBeNull();
  const row = findRow(); expect(row).toBeDefined();
  row!.querySelector<HTMLButtonElement>(".obe-v3-restore-original-inspect")!.click();
  await vi.waitFor(() => expect(getBackupRestoreTaskState(plugin)).toMatchObject({ operation: null,
    lastResult: { kind: "restore-original-preview", outcome: "completed", request: { root } } }));
  const selected = document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value;
  expect(!isBackupSourceId(selected) || !resolveBackupSource(selected, plugin)).toBe(true);
  const confirm = findRow()!.querySelector<HTMLButtonElement>(".obe-v3-restore-original-confirm")!;
  expect(confirm).not.toBeNull(); expect(confirm.disabled).toBe(false);
  return confirm;
}

/** A real disposable G3 backup gives interruption tests multiple publishable roles and original bytes. */
async function addRealFullBackup(f: ReturnType<typeof fixture>, workspaceId: string) {
  const sourceVault = new G3MemoryVault(), stamp = "2026-11-03T00:00:00.000Z";
  for (const path of ["ob-ebook", "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/states"])
    sourceVault.dirs.add(path);
  sourceVault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", schemaVersion: 1,
    dataModel: "ob-ebook-v3", workspaceId, createdAt: stamp })));
  const publicationService = {
    inspectBytes: async (_bytes: Uint8Array, _format: "epub", context: { operationId: string }) =>
      okResult(context.operationId, { title: "Restore fixture book", authors: [], format: "epub" as const }),
    resolveSourceLocators: async (request: { locators: unknown[] }, context: { operationId: string }) =>
      okResult(context.operationId, request.locators.map(() => ({ status: "exact" as const,
        payload: { href: "chapter.xhtml", start: 0, end: 0, sectionIndex: 0 } }))),
  } as any;
  const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(sourceVault), vaultAdapter: sourceVault, publicationService });
  const context = () => ({ operationId: "real-restore-backup", generation: 0, signal: new AbortController().signal });
  const initialized = await service.initialize(context()); if (!initialized.ok) throw initialized.error;
  const imported = await service.importBook({ bytes: new TextEncoder().encode("disposable synthetic source bytes"), fileName: "fixture.epub" }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error("Could not create the real restore backup fixture");
  const backup = await service.createBackup!({ profile: "full" }, context()); if (!backup.ok) throw backup.error;
  for (const path of sourceVault.dirs) if (path === backup.value.root || path.startsWith(`${backup.value.root}/`)) f.vault.dirs.add(path);
  for (const [path, bytes] of sourceVault.files) if (path === backup.value.root || path.startsWith(`${backup.value.root}/`)) f.vault.files.set(path, bytes.slice());
  service.dispose?.();
  return { backup: backup.value, publicationService, original: [...f.vault.files]
    .filter(([path]) => path === backup.value.root || path.startsWith(`${backup.value.root}/`))
    .map(([path, bytes]) => [path, [...bytes]]) };
}

async function verifiedBackupZip(f: ReturnType<typeof fixture>, root: string) {
  const fileTarget = memoryBackupFileTarget("verified-full-backup.zip", { FileType: window.File as unknown as typeof File });
  const archive = await exportBackupArchiveToTarget(f.vault, root, {
    write: async (chunk, context) => { await fileTarget.write(chunk); return okResult(context.operationId, undefined); },
    close: async context => {
      const input = await fileTarget.finish();
      return okResult(context.operationId, { size: input.size,
        read: async (offset, length, readContext) => okResult(readContext.operationId, await input.read(offset, length)) });
    },
    abort: fileTarget.abort,
  }, f.context);
  expect(archive.ok, JSON.stringify(archive)).toBe(true);
  return fileTarget.file();
}

/** Real backup/stage/activation APIs with the extracted production host and its real metadata persistence. */
function wireRealRestoreService(f: ReturnType<typeof fixture>, publicationService: any = {}) {
  const dependencies = { vault: f.vault, publicationService };
  const service: any = f.service;
  (f.runtime as any).mockReturnValue({ ok: true, value: { enabled: true, application: { readerDataService: service, publicationService } } });
  service.activateStagedRestoreNew.mockImplementation((request: any, context: any, onProgress: any) =>
    activateStagedRestoreNew({ ...dependencies, onProgress }, request, context));
  service.previewRestoreActivationContinuation.mockImplementation((request: any, context: any) =>
    previewRestoreActivationContinuation(dependencies, request, context));
  service.settleRestoreActivation.mockImplementation((request: any, context: any, onProgress: any) =>
    settleRestoreActivation({ ...dependencies, onProgress }, request, context));
  service.continueRestoreActivation.mockImplementation((previewId: string, context: any, onProgress: any, expectedWorkspaceId?: string) =>
    continueRestoreActivation({ ...dependencies, onProgress }, previewId, context, expectedWorkspaceId));
  return { publicationService, dependencies };
}

async function waitForBindingConfirmation(f: ReturnType<typeof fixture>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const modal = [...f.confirmations].reverse().find(item => item.open.mock.calls.length > 0);
    if (modal) return modal;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for the production workspace-binding confirmation");
}

async function interruptRealRestoreSettlement(f: ReturnType<typeof fixture>, workspaceId: string) {
  clearSeededStage(f.vault);
  const { backup, publicationService } = await addRealFullBackup(f, workspaceId);
  const { dependencies } = wireRealRestoreService(f, publicationService);
  const staged = await stageRestoreNew(dependencies, { root: backup.root, manifestSha256: backup.manifestSha256 }, f.context);
  if (!staged.ok) throw staged.error;
  const activationId = "11111111-2222-4333-8444-555555555555";
  const evidenceRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${activationId}`;
  f.vault.hook = (call, phase) => call.method === "create" && call.path === `${evidenceRoot}/settled.json` && phase === "before"
    ? createDomainError("failed") : undefined;
  const interrupted = await activateStagedRestoreNew({ ...dependencies, newActivationId: () => activationId },
    { root: staged.value.root, manifestSha256: backup.manifestSha256, expectedWorkspaceId: workspaceId }, f.context);
  f.vault.hook = undefined;
  expect(interrupted).toMatchObject({ ok: false, error: { code: "partial" } });
  expect(await inspectRestoreActivations(f.vault, f.context)).toMatchObject({ ok: true,
    value: { blocked: true, records: [{ root: evidenceRoot, status: "pending", workspaceId }] } });
  expect(await f.service.validateExistingWorkspace(f.context)).toMatchObject({ ok: true, value: { workspaceId } });
  expect(await f.service.inspectBackup({ profile: "workspace" }, f.context)).toMatchObject({ ok: true,
    value: { workspaceId, canPackage: true } });
  return { backup, evidenceRoot, dependencies };
}

async function acceptAssociationIfOffered(f: ReturnType<typeof fixture>) {
  let finished = false;
  const running = f.plugin._inspectAndReassociateV3Workspace().finally(() => { finished = true; });
  await vi.waitFor(() => expect(finished || f.confirmations.some(modal => modal.open.mock.calls.length)).toBe(true));
  if (!finished) f.confirmations.at(-1)!.options.onYes();
  return running;
}

function reviewReadbackDuty(kind: "checkpoint" | "setup") {
  const operationId = "16161616-1717-4818-8919-202020202020";
  if (kind === "setup") return { field: "v3WorkspaceSetup", value: { version: 1, kind: "empty-workspace", root: "Review/Pending C", operationId } };
  const value = workspaceRecoveryCheckpoint({ operationId, mode: "original-marker", targetWorkspaceId: "pending-C",
    stageRoot: `ob-ebook-staging-${operationId}`, retainedRoot: `ob-ebook-staging-preserved-${operationId}`,
    sourceDigest: "a".repeat(64), targetDigest: "b".repeat(64), phase: "staged" });
  if (!value) throw new Error("invalid review checkpoint fixture");
  return { field: "v3WorkspaceRecovery", value };
}

describe("INIT R3 committed identity after late metadata refusal", () => {
  it.each(["checkpoint", "setup"] as const)("INIT R3 association retains B fact and pin after a new %s appears at M readback", async kind => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" }); f.publishLifecycleWorkspace();
    f.plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    const duty = reviewReadbackDuty(kind), before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.plugin.saveData.mockImplementationOnce(async (data: any) => { f.data = { ...data, [duty.field]: duty.value }; });
    const result = await acceptAssociationIfOffered(f);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.data[duty.field]).toEqual(duty.value);
    expect(result, JSON.stringify({ result, binding: f.data.v3WorkspaceBinding, observed: f.plugin._v3WorkspaceBinding, pin: f.plugin._v3ExpectedWorkspaceId })).toBe(true);
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, root: "ob-ebook", workspaceId: "restored-workspace" });
    expect(f.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", root: "ob-ebook", workspaceId: "restored-workspace" });
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("restored-workspace");
    expect(f.data[duty.field]).toEqual(duty.value); expect(f.plugin._v3RuntimeState.enabled).toBe(false);
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled(); expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(writes(f)).toEqual([]); expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.notices.at(-1)).toContain("Workspace association saved");
  });
  it.each(["checkpoint", "setup"] as const)("INIT R3 restore reports association committed after a new %s appears at M readback without replay", async kind => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" }), duty = reviewReadbackDuty(kind);
    f.plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    f.plugin.saveData.mockImplementationOnce(async (data: any) => { f.data = { ...data, [duty.field]: duty.value }; });
    const running = f.plugin._activateV3StagedRestoreFromSettings(request, f.context);
    (await waitForBindingConfirmation(f)).options.onYes(); const result = await running;
    expect(f.plugin.saveData).toHaveBeenCalledOnce(); expect(f.data[duty.field]).toEqual(duty.value);
    expect(result, JSON.stringify({ result, binding: f.data.v3WorkspaceBinding, pin: f.plugin._v3ExpectedWorkspaceId })).toMatchObject({ ok: true, value: { activated: true, runtimeReady: false, associationPending: false, workspaceId: "restored-workspace" } });
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, root: "ob-ebook", workspaceId: "restored-workspace" });
    expect(f.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", root: "ob-ebook", workspaceId: "restored-workspace" });
    expect(f.plugin._v3ExpectedWorkspaceId).toBe("restored-workspace");
    expect(f.data[duty.field]).toEqual(duty.value); expect(f.plugin._v3RuntimeState.enabled).toBe(false);
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled(); expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.service.activateStagedRestoreNew).toHaveBeenCalledOnce(); expect(f.service.continueRestoreActivation).not.toHaveBeenCalled();
    expect(f.service.settleRestoreActivation).not.toHaveBeenCalled(); expect(f.events.filter(event => event === "activate")).toHaveLength(1);
  });
});

describe("workspace reassociation restore-activation boundary", () => {
  it("does not save an association while verified B still has a real pending restore settlement", async () => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" });
    await interruptRealRestoreSettlement(f, "verified-B");
    f.plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    f.plugin._initializeV3RuntimeBoundary = f.actualInitializeV3RuntimeBoundary;
    expect(await f.plugin._initializeV3RuntimeBoundary({ validationOnly: true })).toBe(false);
    expect(f.plugin._v3WorkspaceFailure).toMatchObject({ phase: "checkpoint" });
    expect(f.data.v3WorkspaceBinding.workspaceId).toBe("previous-A");
    const before = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    f.vault.calls.length = 0;
    const result = await acceptAssociationIfOffered(f);
    expect.soft(f.plugin.saveData).not.toHaveBeenCalled();
    expect.soft(f.data.v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "previous-A" });
    expect.soft(result).toBe(false);
    expect(f.plugin._v3RuntimeState.enabled).toBe(false);
    expect(writes(f)).toEqual([]);
    expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
    expect(await inspectRestoreActivations(f.vault, f.context)).toMatchObject({ ok: true, value: { blocked: true } });
  });

  it("reassociates after the original settlement without replaying restore data", async () => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" });
    const pending = await interruptRealRestoreSettlement(f, "verified-B");
    expect(await settleRestoreActivation(pending.dependencies,
      { root: pending.evidenceRoot, manifestSha256: pending.backup.manifestSha256, expectedWorkspaceId: "verified-B" }, f.context))
      .toMatchObject({ ok: true, value: { activated: true, workspaceId: "verified-B" } });
    const before = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    f.plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    Object.assign(f.service, { startExternalFileEvents: () => okResult(f.context.operationId, () => undefined) });
    f.plugin._initializeV3RuntimeBoundary = f.actualInitializeV3RuntimeBoundary;
    f.vault.calls.length = 0;
    expect(await acceptAssociationIfOffered(f)).toBe(true);
    expect(f.plugin.saveData).toHaveBeenCalledOnce();
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "verified-B", root: "ob-ebook" });
    expect(f.plugin._v3RuntimeState.enabled).toBe(true);
    expect(f.plugin._v3WorkspaceId).toBe("verified-B");
    expect(writes(f)).toEqual([]);
    expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
  });

  it("offers the original staged settlement in the management UI without selecting another source", async () => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" });
    const pending = await interruptRealRestoreSettlement(f, "verified-B");
    f.plugin._v3RuntimeState = { enabled: false, reason: "not-wired" };
    Object.assign(f.service, { startExternalFileEvents: () => okResult(f.context.operationId, () => undefined) });
    f.plugin._initializeV3RuntimeBoundary = f.actualInitializeV3RuntimeBoundary;
    expect(await f.plugin._initializeV3RuntimeBoundary({ validationOnly: true })).toBe(false);
    const canonical = () => [...f.vault.files].filter(([path]) => path === V3_MARKER
      || /^ob-ebook\/(?:library|notes|workspace\/(?:books|states))\//.test(path)).map(([path, bytes]) => [path, [...bytes]]);
    const before = canonical();
    const mounted = mountBackupRestoreSettings(f.plugin, document.body, { vaultAdapter: () => f.vault,
      createContext: (_id: string, signal: AbortSignal) => ({ ...f.context, signal }),
      discoverBackups: async () => [], runAction: (action: () => Promise<void>) => { void action(); } });
    const settleButton = await reviewPendingRestore(f.plugin, pending.evidenceRoot);
    expect(f.service.settleRestoreActivation).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value).toBe("");
    f.vault.calls.length = 0;
    settleButton.click();
    const confirmation = await waitForBindingConfirmation(f); confirmation.options.onYes();
    await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.kind).toBe("settle-restore"));
    expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("completed");
    expect(f.plugin._v3RuntimeState.enabled).toBe(true);
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "verified-B", root: "ob-ebook" });
    expect(f.service.settleRestoreActivation).toHaveBeenCalledOnce();
    expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
    expect(f.service.continueRestoreActivation).not.toHaveBeenCalled();
    expect(f.vault.calls.filter(call => call.method === "rename")).toEqual([]);
    expect(canonical()).toEqual(before);
    mounted.dispose();
  });

  it.each(["confirmation", "metadata-queue"] as const)("rejects a real pending restore arriving during %s", async phase => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" });
    const pending = await interruptRealRestoreSettlement(f, "verified-B");
    const roots = [pending.evidenceRoot, `${V3_ARTIFACTS}/ob-ebook-staging-11111111-2222-4333-8444-555555555555`];
    const belongs = (path: string) => roots.some(root => path === root || path.startsWith(`${root}/`));
    const retainedFiles = [...f.vault.files].filter(([path]) => belongs(path)).map(([path, bytes]) => [path, bytes.slice()] as const);
    const retainedDirs = [...f.vault.dirs].filter(belongs);
    const arrive = () => {
      for (const path of [...f.vault.files.keys()]) if (belongs(path)) f.vault.files.delete(path);
      for (const path of [...f.vault.dirs]) if (belongs(path)) f.vault.dirs.delete(path);
      for (const path of retainedDirs) f.vault.dirs.add(path);
      for (const [path, bytes] of retainedFiles) f.vault.files.set(path, bytes.slice());
    };
    expect(await settleRestoreActivation(pending.dependencies,
      { root: pending.evidenceRoot, manifestSha256: pending.backup.manifestSha256, expectedWorkspaceId: "verified-B" }, f.context))
      .toMatchObject({ ok: true, value: { activated: true } });
    const running = f.plugin._inspectAndReassociateV3Workspace();
    const confirmation = await waitForBindingConfirmation(f);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    if (phase === "metadata-queue") f.plugin._settingsSaveTail = gate;
    if (phase === "confirmation") {
      arrive();
      expect(await inspectRestoreActivations(f.vault, f.context)).toMatchObject({ ok: true, value: { blocked: true } });
    }
    confirmation.options.onYes();
    if (phase === "metadata-queue") {
      await vi.waitFor(() => expect(f.plugin._settingsSaveTail).not.toBe(gate));
      arrive();
      expect(await inspectRestoreActivations(f.vault, f.context)).toMatchObject({ ok: true, value: { blocked: true } });
      release();
    }
    const before = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    f.vault.calls.length = 0;
    expect(await running).toBe(false);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "previous-A" });
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(writes(f)).toEqual([]);
    expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
    expect(await inspectRestoreActivations(f.vault, f.context)).toMatchObject({ ok: true, value: { blocked: true } });
  });

  it("does not treat an unreadable restore history as absence", async () => {
    const f = fixture(true, true, { version: 1, workspaceId: "previous-A" });
    f.publishLifecycleWorkspace();
    f.inspect.mockResolvedValueOnce(errorResult(f.context.operationId, createDomainError("failed", { message: "fixture read denied" })));
    const before = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    f.vault.calls.length = 0;
    expect(await acceptAssociationIfOffered(f)).toBe(false);
    expect(f.confirmations).toEqual([]);
    expect(f.plugin.saveData).not.toHaveBeenCalled();
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "previous-A" });
    expect(writes(f)).toEqual([]);
    expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
  });
});

describe("workspace binding restore host acceptance", () => {
  it("prepares without opting in, then restores only the verified target identity and byte-for-byte package", async () => {
    const previous = { version: 1, workspaceId: "workspace-A" }, targetWorkspaceId = "workspace-B";
    const f = await canonicalFixture(false, targetWorkspaceId, previous), real = wireRealRestoreService(f);
    const original = [...f.vault.files].filter(([path]) => path === f.root || path.startsWith(`${f.root}/`))
      .map(([path, bytes]) => [path, [...bytes]]);
    try {
      const prepare = f.plugin._prepareV3BackupRestoreFromSettings({ root: f.root, manifestSha256: f.manifestSha256,
        expectedWorkspaceId: "ui-summary-not-authoritative" }, f.context);
      const prepareConfirmation = await waitForBindingConfirmation(f);
      expect(prepareConfirmation.options.titleKey).toBe("Prepare a recovery copy for another workspace?");
      expect(prepareConfirmation.options.bodyArgs).toEqual([previous.workspaceId, targetWorkspaceId]);
      expect(writes(f)).toEqual([]);
      expect(f.plugin.saveData).not.toHaveBeenCalled();
      prepareConfirmation.options.onYes();
      const staged = await prepare;
      expect(staged).toMatchObject({ ok: true, value: { kind: "restore-staged", activated: false, identityPolicy: "pending",
        manifest: { workspaceId: targetWorkspaceId } } });
      const stageRoot = (staged as any).value.root as string;
      expect(isRestoreStageRoot(stageRoot)).toBe(true);
      expect(f.data.settings.v3DataEnabled).toBe(false);
      expect(f.data.v3WorkspaceBinding).toEqual(previous);
      expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();

      const verified = await verifyStagedRestoreNew(real.dependencies, stageRoot, f.context);
      expect(verified).toMatchObject({ ok: true, value: { manifestSha256: f.manifestSha256, manifest: { workspaceId: targetWorkspaceId } } });
      f.confirmations.length = 0;
      f.vault.calls.length = 0;
      const activate = f.plugin._activateV3StagedRestoreFromSettings({ root: stageRoot, manifestSha256: f.manifestSha256,
        expectedWorkspaceId: "forged-ui-summary-id" }, f.context, undefined, false, true);
      const activationConfirmation = await waitForBindingConfirmation(f);
      expect(activationConfirmation.options.titleKey).toBe("Restore and replace the previous workspace association?");
      expect(activationConfirmation.options.bodyArgs).toEqual([previous.workspaceId, targetWorkspaceId]);
      expect(writes(f)).toEqual([]);
      activationConfirmation.options.onYes();
      const restored = await activate;
      expect(restored, JSON.stringify({ restored, events: f.events })).toMatchObject({ ok: true, value: {
        activated: true, workspaceId: targetWorkspaceId, associationPending: false, runtimeReady: false, runtimeRequiresReload: true,
      } });
      expect(f.service.activateStagedRestoreNew).toHaveBeenCalledOnce();
      expect((f.service.activateStagedRestoreNew as any).mock.calls[0]?.[0]).toMatchObject({ expectedWorkspaceId: targetWorkspaceId });
      expect(f.plugin.saveData).toHaveBeenCalledTimes(2);
      expect(f.data).toEqual({ settings: { v3DataEnabled: true, opaquePreference: "preserved" }, opaque: { legacy: "untouched" },
        v3WorkspaceBinding: { version: 2, workspaceId: targetWorkspaceId, root: "ob-ebook" } });
      expect(f.plugin._v3WorkspaceBinding).toMatchObject({ kind: "bound", workspaceId: targetWorkspaceId });
      expect([...f.vault.files.get("ob-ebook/workspace/workspace.json")!]).toEqual([...f.marker]);
      expect([...f.vault.files].filter(([path]) => path === f.root || path.startsWith(`${f.root}/`))
        .map(([path, bytes]) => [path, [...bytes]])).toEqual(original);
      expect(f.vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
    } finally { f.close(); }
  });

  it.each(["settlement", "continue"] as const)("captures real core %s completion and binding-verification outcome", async mode => {
    const workspaceId = "same-workspace", f = fixture(true, true, { version: 1, workspaceId });
    clearSeededStage(f.vault);
    const { backup, publicationService, original } = await addRealFullBackup(f, workspaceId);
    const real = wireRealRestoreService(f, publicationService), stage = await f.plugin._prepareV3BackupRestoreFromSettings(
      { root: backup.root, manifestSha256: backup.manifestSha256 }, f.context);
    expect(stage).toMatchObject({ ok: true, value: { kind: "restore-staged", manifest: { workspaceId } } });
    const stageRoot = (stage as any).value.root as string;
    const activationId = "11111111-2222-4333-8444-555555555555";
    const evidenceRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${activationId}`;
    const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${activationId}`;
    f.vault.hook = (call, phase) => mode === "settlement"
      ? call.method === "create" && call.path === `${evidenceRoot}/settled.json` && phase === "before" ? createDomainError("failed") : undefined
      : call.method === "rename" && call.path === `${candidateRoot}/library` && phase === "after" ? createDomainError("failed") : undefined;
    const interrupted = await activateStagedRestoreNew({ ...real.dependencies, newActivationId: () => activationId },
      { root: stageRoot, manifestSha256: backup.manifestSha256, expectedWorkspaceId: workspaceId }, f.context);
    expect(interrupted).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const inspected = await inspectRestoreActivations(f.vault, f.context);
    expect(inspected).toMatchObject({ ok: true, value: { blocked: true, records: [{ root: evidenceRoot, status: "pending", workspaceId }] } });
    f.vault.calls.length = 0;

    let hostResult: any;
    if (mode === "settlement") {
      hostResult = await f.plugin._settleV3RestoreActivationFromSettings({ root: evidenceRoot, manifestSha256: backup.manifestSha256 }, f.context);
      const coreResult = await f.service.settleRestoreActivation.mock.results[0]?.value;
      expect(coreResult, JSON.stringify(coreResult)).toMatchObject({ ok: true, value: { activated: true, workspaceId } });
      expect((f.service.settleRestoreActivation as any).mock.calls[0]?.[0]).toMatchObject({ expectedWorkspaceId: workspaceId });
    } else {
      f.plugin._confirmV3BootstrapContinuation = f.actualConfirmV3BootstrapContinuation;
      const continuing = f.plugin._continueV3RestoreActivationFromSettings({ root: evidenceRoot, manifestSha256: backup.manifestSha256 }, f.context);
      const modal = await waitForBindingConfirmation(f);
      expect(modal.options.titleKey).toBe("Continue interrupted restore?");
      expect(modal.options.bodyArgs[0]).toBe(evidenceRoot);
      modal.options.onYes();
      hostResult = await continuing;
      const coreResult = await f.service.continueRestoreActivation.mock.results[0]?.value;
      expect(coreResult, JSON.stringify(coreResult)).toMatchObject({ ok: true, value: { activated: true, workspaceId } });
      expect((f.service.continueRestoreActivation as any).mock.calls[0]?.[3]).toBe(workspaceId);
    }
    expect(hostResult, JSON.stringify({ mode, hostResult, events: f.events, persisted: f.data,
      bindingSnapshot: f.plugin._v3WorkspaceBinding })).toMatchObject({ ok: true, value: {
      activated: true, workspaceId, associationPending: false, runtimeReady: true,
    } });
    expect(f.events.filter(event => event.startsWith("persist-error:"))).toEqual([]);
    expect(f.data.v3WorkspaceBinding).toEqual({ version: 1, workspaceId });
    const expectedMarker = original.find(([path]) => path === `${backup.root}/workspace/workspace.json`)?.[1] as number[];
    expect([...f.vault.files.get("ob-ebook/workspace/workspace.json")!]).toEqual(expectedMarker);
    expect([...f.vault.files].filter(([path]) => path === backup.root || path.startsWith(`${backup.root}/`))
      .map(([path, bytes]) => [path, [...bytes]])).toEqual(original);
  });

  it.each([
    ["invalid extra field", { version: 1, workspaceId: "old-workspace", futureField: { keep: true } }],
    ["future version", { version: 9, workspaceId: "old-workspace", futureField: { keep: true } }],
  ] as const)("requires the actual host modal for %s and stage-only keeps the complete old field", async (_label, previous) => {
    const targetWorkspaceId = "verified-target", f = await canonicalFixture(false, targetWorkspaceId, previous);
    try {
      const prepare = f.plugin._prepareV3BackupRestoreFromSettings({ root: f.root, manifestSha256: f.manifestSha256 }, f.context);
      const modal = await waitForBindingConfirmation(f);
      expect(modal.options.titleKey).toBe("Prepare a recovery copy for another workspace?");
      expect(modal.options.bodyArgs).toEqual(["Unknown or unsupported association", targetWorkspaceId]);
      modal.options.onYes();
      const result = await prepare;
      expect(result).toMatchObject({ ok: true, value: { kind: "restore-staged", manifest: { workspaceId: targetWorkspaceId } } });
      expect(f.data.v3WorkspaceBinding).toEqual(previous);
      expect(f.data.settings.v3DataEnabled).toBe(false);
      expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(["cancel", "field", "owner", "pin"] as const)("keeps A→B preparation at zero mutations when host confirmation is %s", async mode => {
    const f = await canonicalFixture(false, "workspace-B", { version: 1, workspaceId: "workspace-A" });
    const beforeFiles = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]), beforeDirs = [...f.vault.dirs];
    try {
      const pending = f.plugin._prepareV3BackupRestoreFromSettings({ root: f.root, manifestSha256: f.manifestSha256 }, f.context);
      const modal = await waitForBindingConfirmation(f);
      expect(modal.options.titleKey).toBe("Prepare a recovery copy for another workspace?");
      expect(writes(f)).toEqual([]); expect(f.plugin.saveData).not.toHaveBeenCalled();
      if (mode === "cancel") modal.options.onNo();
      else {
        if (mode === "field") f.data.v3WorkspaceBinding.future = { editedAfterInspection: true };
        if (mode === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
        if (mode === "pin") f.plugin._v3ExpectedWorkspaceId = "foreign-pin";
        modal.options.onYes();
      }
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(writes(f)).toEqual([]); expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(beforeFiles);
      expect([...f.vault.dirs]).toEqual(beforeDirs);
      expect(f.data.settings.v3DataEnabled).toBe(false);
    } finally { f.close(); }
  });

  it("does not proceed after the selected original source changes during A→B confirmation", async () => {
    const f = await directFixture(false, "workspace-B", { version: 1, workspaceId: "workspace-A" });
    holdBackupSource(f.plugin, f.source);
    try {
      const pending = f.plugin._restoreV3BackupSourceFromSettings({ root: f.source.id, manifestSha256: f.source.report.manifestSha256 }, f.context, undefined, true);
      const modal = await waitForBindingConfirmation(f);
      expect(modal.options.titleKey).toBe("Restore and replace the previous workspace association?");
      expect(modal.options.bodyArgs).toEqual(["workspace-A", "workspace-B"]);
      expect(writes(f)).toEqual([]); expect(f.plugin.saveData).not.toHaveBeenCalled();
      releaseBackupSource(f.plugin);
      modal.options.onYes();
      expect(await pending).toMatchObject({ ok: false });
      expect(writes(f)).toEqual([]); expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect(f.data.v3WorkspaceBinding).toEqual({ version: 1, workspaceId: "workspace-A" });
      expect(f.plugin.settings.v3DataEnabled).toBe(false);
    } finally { f.close(); }
  });
});

describe("native full-library confirmation target preflight", () => {
  it("rejects a verified ZIP when physical Markdown is outside the lagging SDK index, then rechecks after empty-target consent", async () => {
    const f = fixture(false);
    clearSeededStage(f.vault);
    const { backup, publicationService } = await addRealFullBackup(f, "restored-workspace");
    wireRealRestoreService(f, publicationService);
    const checkTarget = vi.spyOn(f.plugin, "_checkV3BackupRestoreTarget");
    const zip = await verifiedBackupZip(f, backup.root);

    const indexedExists = f.physical.exists.getMockImplementation()!;
    const indexedStat = f.physical.stat.getMockImplementation()!;
    const indexedList = f.physical.list.getMockImplementation()!;
    let physicalMarkdown = true;
    const targetRoot = "ob-ebook";
    const markdownPath = `${targetRoot}/ordinary.md`;
    f.physical.exists.mockImplementation(async path => physicalMarkdown && path === targetRoot ? true : indexedExists(path));
    f.physical.stat.mockImplementation(async path => physicalMarkdown && path === targetRoot ? { type: "folder" } : indexedStat(path));
    f.physical.list.mockImplementation(async path => physicalMarkdown && path === targetRoot
      ? { files: [markdownPath], folders: [] } : indexedList(path));

    const beforeFiles = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]);
    const beforeDirs = [...f.vault.dirs];
    const beforeData = structuredClone(f.data);
    const beforeBinding = structuredClone(f.plugin._v3WorkspaceBinding);
    f.vault.calls.length = 0;
    const mounted = mountBackupRestoreSettings(f.plugin, document.body, {
      vaultAdapter: () => f.vault, restoreDependencies: { vault: f.vault, publicationService },
      createContext: (operationId, signal) => ({ ...f.context, operationId, signal }),
      runAction: action => { void action(); },
    });
    const doc = document;
    const writesBefore = () => f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "remove"].includes(call.method));
    const unchanged = () => {
      expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(beforeFiles);
      expect([...f.vault.dirs]).toEqual(beforeDirs);
      expect(writesBefore()).toEqual([]);
      expect(f.plugin.saveData).not.toHaveBeenCalled();
      expect(f.data).toEqual(beforeData);
      expect(f.plugin._v3WorkspaceBinding).toEqual(beforeBinding);
      expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
      expect(f.restoreBackupSourceNew).not.toHaveBeenCalled();
    };
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const input = doc.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
      Object.defineProperty(input, "files", { configurable: true, value: [zip] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin)).toMatchObject({ operation: null,
        lastResult: { kind: "import", outcome: "completed" } }));
      expect(getBackupRestoreTaskState(f.plugin).lastResult?.result).toMatchObject({ profile: "full", preview: { canStage: true } });
      expect(f.vault.dirs.has(targetRoot)).toBe(false);
      expect(f.vault.files.has(markdownPath)).toBe(false);

      const whole = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
      const warning = doc.querySelector<HTMLElement>(".obe-v3-restore-target-warning")!;
      const confirmation = doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!;
      const primary = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(whole.hidden).toBe(false); whole.click();
      await vi.waitFor(() => expect(warning.textContent).toContain("occupied"));
      expect(warning.hidden).toBe(false);
      expect(confirmation.hidden).toBe(true);
      expect(primary.disabled).toBe(true);
      expect(checkTarget).toHaveBeenCalledOnce();
      unchanged();

      physicalMarkdown = false;
      whole.click();
      await vi.waitFor(() => expect(confirmation.hidden).toBe(false));
      expect(warning.hidden).toBe(true);
      expect(primary.disabled).toBe(true);
      expect(doc.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!.checked).toBe(false);
      const details = confirmation.querySelector<HTMLDetailsElement>("details")!;
      expect(details.open).toBe(false);
      expect(details.querySelector(".obe-v3-restore-workspace-id")?.textContent).toContain("restored-workspace");
      expect(checkTarget).toHaveBeenCalledTimes(2);
      unchanged();

      doc.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!.click();
      expect(primary.disabled).toBe(false);
      // A real-world sync arrival after consent is visible to the physical adapter even though
      // the Vault SDK's indexed target and file map still report that no folder exists.
      physicalMarkdown = true;
      primary.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin)).toMatchObject({ operation: null,
        lastBusinessResult: { kind: "restore", outcome: "failed" } }));
      expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("occupied");
      expect(checkTarget).toHaveBeenCalledTimes(3);
      unchanged();
    } finally {
      mounted.dispose(); f.service.dispose?.();
    }
  });
});

describe("direct Source production UI and host integration", () => {
  it("routes the default canonical-backup confirmation through the production host gate and one candidate", async () => {
    const f = await canonicalFixture(false), original = [...f.vault.files].filter(([path]) => path === f.root || path.startsWith(`${f.root}/`))
      .map(([path, bytes]) => [path, [...bytes]]);
    try {
      await f.select(); expect(writes(f)).toHaveLength(0);
      expect(getBackupRestoreTaskState(f.plugin).lastResult?.result).toMatchObject({ root: f.root, canStage: true });
      document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.click();
      await f.waitFor(() => !(document.querySelector(".obe-v3-restore-confirmation") as HTMLElement).hidden);
      f.vault.calls.length = 0;
      const association = document.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!;
      const confirm = document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(association.checked).toBe(false); expect(confirm.disabled).toBe(true);
      association.click(); expect(confirm.disabled).toBe(false);
      confirm.click();
      await f.waitFor(() => getBackupRestoreTaskState(f.plugin).lastBusinessResult?.kind === "restore" && getBackupRestoreTaskState(f.plugin).operation === null);
      const result = getBackupRestoreTaskState(f.plugin).lastBusinessResult!;
      expect(result.outcome, JSON.stringify(result)).toBe("completed");
      const direct = (result.result as any).stageRoot as string;
      expect(isBackupSourceId(direct)).toBe(true);
      expect(resolveBackupSource(direct, f.plugin)?.location).toEqual({ kind: "vault-backup", root: f.root });
      expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
      expect(f.restoreBackupSourceNew.mock.calls[0]?.[4]).toBe("canonical-source-workspace");
      const candidates = f.vault.calls.filter(call => call.method === "mkdir" && isJsonStagingRoot(call.path));
      expect(candidates).toHaveLength(1); expect(candidates[0].path.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
      expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual([
        "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace/books", "ob-ebook/workspace/states", V3_MARKER,
      ]);
      expect((result.result as any).candidateCleanup).toMatchObject({ status: "retained", path: candidates[0].path });
      expect([...f.vault.dirs].some(path => /^ob-ebook-staging(?:-|\/)/.test(path))).toBe(false);
      expect([...f.vault.files].filter(([path]) => path === f.root || path.startsWith(`${f.root}/`)).map(([path, bytes]) => [path, [...bytes]])).toEqual(original);
      expect(f.vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
      expect(f.plugin.saveData).toHaveBeenCalledTimes(2);
      expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "canonical-source-workspace", root: "ob-ebook" });
      expect(f.plugin.settings.v3DataEnabled).toBe(true);
    } finally { f.close(); }
  });

  it.each([true, false])("restores one canonical-only candidate through the original host gate (enabled=%s)", async enabled => {
    const f = await directFixture(enabled);
    try {
      await f.select(); expect(writes(f)).toHaveLength(0);
      const selected = document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value;
      expect(isBackupSourceId(selected)).toBe(true);
      f.remount(); expect(resolveBackupSource(selected, f.plugin)).toBeDefined();
      document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.click();
      await f.waitFor(() => !(document.querySelector(".obe-v3-restore-confirmation") as HTMLElement).hidden);
      const association = document.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!;
      const confirm = document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(association.checked).toBe(false); expect(confirm.disabled).toBe(true);
      association.click(); expect(confirm.disabled).toBe(false);
      confirm.click();
      await f.waitFor(() => getBackupRestoreTaskState(f.plugin).lastBusinessResult?.kind === "restore" && getBackupRestoreTaskState(f.plugin).operation === null);
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toMatchObject({ outcome: "completed", result: { root: "ob-ebook", stageRoot: selected,
        runtimeReady: enabled, runtimeRequiresReload: !enabled } });
      expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
      expect(f.restoreBackupSourceNew.mock.calls[0]?.[4]).toBe("direct-source-workspace");
      expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual([
        "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace/books", "ob-ebook/workspace/states", V3_MARKER,
      ]);
      const candidates = f.vault.calls.filter(call => call.method === "mkdir" && isJsonStagingRoot(call.path));
      expect(candidates).toHaveLength(1); expect(candidates[0].path.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
      expect([...f.vault.dirs].some(root => root.startsWith("ob-ebook-staging") || isBackupRoot(root))).toBe(false);
      expect(f.vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
      expect(f.plugin.saveData).toHaveBeenCalledTimes(enabled ? 1 : 2);
      expect(f.data.v3WorkspaceBinding).toEqual({ version: 2, workspaceId: "direct-source-workspace", root: "ob-ebook" });
      expect(f.plugin._initializeV3RuntimeBoundary).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(f.service.dispose).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("rejects source IDs owned by another app and descriptor getters without changing settings or assets", async () => {
    const f = await directFixture(), other = {}; owners.add(other); holdBackupSource(other, f.source);
    try {
      const req = { root: f.source.id, manifestSha256: f.source.report.manifestSha256 };
      expect(await f.plugin._restoreV3BackupSourceFromSettings(req, f.context)).toMatchObject({ ok: false, error: { code: "stale" } });
      const getter = vi.fn(() => req.root);
      const unsafe = { get root() { return getter(); }, manifestSha256: req.manifestSha256 };
      expect(captureBackupSourceRequest(unsafe)).toBeUndefined();
      expect(await f.plugin._restoreV3BackupSourceFromSettings(unsafe, f.context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect(getter).not.toHaveBeenCalled(); expect(writes(f)).toHaveLength(0); expect(f.plugin.saveData).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("does not dispatch an accepted source if its app changes selection while awaiting startup", async () => {
    const f = await directFixture(); holdBackupSource(f.plugin, f.source);
    let resume!: () => void; f.plugin._v3Startup = new Promise<void>(resolve => { resume = resolve; });
    const pending = f.plugin._restoreV3BackupSourceFromSettings({ root: f.source.id, manifestSha256: f.source.report.manifestSha256 }, f.context);
    releaseBackupSource(f.plugin); resume();
    try {
      expect(await pending).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(writes(f)).toHaveLength(0); expect(f.plugin.saveData).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("settles a committed v3 receipt after remount without a source handle, full stage, or copied asset replay", async () => {
    const f = await directFixture();
    try {
      await f.select();
      f.vault.hook = (call, phase) => call.method === "create" && call.path.endsWith("/settled.json") && phase === "before" ? createDomainError("failed") : undefined;
      document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.click();
      await f.waitFor(() => !(document.querySelector(".obe-v3-restore-confirmation") as HTMLElement).hidden);
      const association = document.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!;
      const confirm = document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(association.checked).toBe(false); expect(confirm.disabled).toBe(true);
      association.click(); expect(confirm.disabled).toBe(false);
      confirm.click();
      await f.waitFor(() => getBackupRestoreTaskState(f.plugin).lastBusinessResult?.kind === "restore" && getBackupRestoreTaskState(f.plugin).operation === null);
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("failed");
      f.vault.hook = undefined;
      releaseBackupSource(f.plugin);
      const inspected = await inspectRestoreActivations(f.vault, f.context); if (!inspected.ok) throw new Error("Invalid evidence fixture");
      f.plugin._v3RestoreActivationInspection = inspected.value;
      // A selected direct-source receipt must be identity-checked against its actual V3 intent,
      // not the unrelated canned workspace preview used by the lightweight fixture.
      f.service.previewRestoreActivationContinuation.mockImplementation((request, operation) =>
        previewRestoreActivationContinuation({ vault: f.vault }, request, operation));
      f.service.settleRestoreActivation.mockImplementation(async (request?: any, operation?: any) => settleRestoreActivation({ vault: f.vault }, request, operation) as any);
      f.remount(); f.vault.calls.length = 0;
      const settle = await reviewPendingRestore(f.plugin, inspected.value.records[0].root);
      expect(f.service.settleRestoreActivation).not.toHaveBeenCalled();
      settle.click();
      await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin)).toMatchObject({ operation: null,
        lastResult: { kind: "settle-restore", outcome: "completed" } }));
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("completed");
      expect(writes(f).map(call => [call.method, call.path])).toEqual([["create", `${inspected.value.records[0].root}/settled.json`]]);
      expect(f.service.activateStagedRestoreNew).not.toHaveBeenCalled();
      expect(f.service.settleRestoreActivation).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });
});
