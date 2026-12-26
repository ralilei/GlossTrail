import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult } from "../src/data/contracts";
import { getUiLocale, setUiLocale, uiText } from "../src/i18n";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { stageRestoreNew } from "../src/data/backup-restore";
import { exportBackupArchiveToTarget } from "../src/data/backup-transfer";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { memoryBackupFilePicker, memoryBackupFileTarget } from "./helpers/backup-file-target";
import {
  archiveFileSource,
  disposeBackupRestoreTaskState,
  getBackupRestoreTaskState,
  subscribeBackupRestoreTaskState,
  mountBackupRestoreSettings,
} from "../src/backup-restore-ui.js";

const backupRoot = "ob-ebook-backup-2026-10-27_12-00-00-000Z--deadbeef";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function plugin() {
  return {
    app: { vault: {} },
    settings: { v3DataEnabled: false, language: "en" },
    _dataDisposed: false,
  };
}

function discoveryResult() {
  return {
    ok: true,
    value: [{
      root: backupRoot,
      kind: "backup",
      status: "unverified",
      manifest: {
        backupId: "11111111-2222-3333-4444-555555555555",
        createdAt: "2026-10-27T12:00:00.000Z",
        profile: "full",
        files: [],
      },
    }],
  };
}

function mount(dom: JSDOM, targetPlugin: ReturnType<typeof plugin>, discoverBackups: (vault: unknown, context: { signal: AbortSignal }) => Promise<unknown>, extras: Record<string, unknown> = {}) {
  return mountBackupRestoreSettings(targetPlugin, dom.window.document.body, {
    createContext: (operationId: string, signal: AbortSignal) => ({ operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); },
    chooseBackupFileTarget: memoryBackupFilePicker().choose,
    discoverBackups,
    ...extras,
  });
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the backup UI task");
}

async function preparedRestore(profile: "full" | "workspace" = "full", secondBook = false, workspaceRoot: string = V3_ROOT) {
  const dom = new JSDOM("<!doctype html><body></body>");
  const vault = new G3MemoryVault(workspaceRoot);
  for (const path of [workspaceRoot, ...V3_DIRECTORIES.map((directory) => `${workspaceRoot}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(`${workspaceRoot}/workspace/workspace.json`, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId: "ui-recovery-workspace", createdAt: "2026-10-27T12:00:00.000Z" })));
  const publication = {
    inspectBytes: async (_bytes: Uint8Array, _format: "epub", context: { operationId: string }) =>
      okResult(context.operationId, { title: "Recovery UI book", authors: [], format: "epub" as const }),
  } as unknown as PublicationService;
  const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault, publicationService: publication });
  const context = () => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
  const initialized = await service.initialize(context());
  if (!initialized.ok) throw initialized.error;
  const imported = await service.importBook({ bytes: new TextEncoder().encode("synthetic recovery source"), fileName: "recovery.epub" }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error("Could not import the recovery fixture book");
  if (secondBook) {
    const second = await service.importBook({ bytes: new TextEncoder().encode("Another synthetic source"), fileName: "second.epub" }, context());
    if (!second.ok || second.value.kind !== "imported") throw new Error("Could not import the second fixture book");
  }
  const backup = await service.createBackup!({ profile }, context());
  if (!backup.ok) throw backup.error;
  const targetPlugin = plugin() as ReturnType<typeof plugin> & { _v3RuntimeState?: object };
  targetPlugin.settings.v3DataEnabled = true;
  targetPlugin._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
  const noDiscovery = async () => { throw new Error("Direct recovery verification must not discover backup roots"); };
  const prepare = vi.fn((request: any, operation: any, onProgress: any) =>
    stageRestoreNew({ vault, publicationService: publication, onProgress }, request, operation));
  const activationAdmission = vi.fn();
  Object.assign(targetPlugin, { _prepareV3BackupRestoreFromSettings: prepare, _activateV3StagedRestoreFromSettings: activationAdmission });
  const uiDependencies = { workspaceRoot, vaultAdapter: () => vault, restoreDependencies: { vault, publicationService: publication } };
  let mounted = mount(dom, targetPlugin, noDiscovery, uiDependencies);
  const path = dom.window.document.querySelector(".obe-v3-restore-backup-path") as HTMLInputElement;
  path.value = backup.value.root;
  path.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  (dom.window.document.querySelector(".obe-v3-restore-manual-preview") as HTMLButtonElement).click();
  await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "preview");
  expect(getBackupRestoreTaskState(targetPlugin).lastResult?.outcome).toBe("completed");
  (dom.window.document.querySelector(".obe-v3-restore-stage") as HTMLButtonElement).click();
  await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "stage");
  const staged = getBackupRestoreTaskState(targetPlugin).lastResult;
  expect(staged?.outcome).toBe("completed");
  const root = (staged?.result as { stageRoot: string }).stageRoot;
  targetPlugin._v3RuntimeState = { enabled: true, application: { readerDataService: service } };
  mounted.dispose(); dom.window.document.body.replaceChildren();
  mounted = mount(dom, targetPlugin, noDiscovery, uiDependencies);
  return { dom, vault, service, targetPlugin, mounted, noDiscovery, prepare, backup: backup.value, root };
}

async function activationFixture(runtimeReady = true, workspaceRoot: string = V3_ROOT) {
  const f = await preparedRestore("full", false, workspaceRoot);
  (f.dom.window.document.querySelector(".obe-v3-restore-continue-verify") as HTMLButtonElement).click();
  await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "verify-stage");
  const context = { operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal };
  const verified = await f.service.verifyStagedRestoreNew!(f.root, context);
  if (!verified.ok) throw verified.error;
  const readyRuntime = { enabled: true, application: { readerDataService: f.service } };
  const activate = vi.fn(async (_request: unknown, operation: { operationId: string }) => {
    if (runtimeReady) f.targetPlugin._v3RuntimeState = readyRuntime;
    return okResult(operation.operationId, { ...verified.value, kind: "restore-activated", root: workspaceRoot, stageRoot: f.root,
      workspaceId: verified.value.manifest.workspaceId, activated: true, identityPolicy: "preserve", runtimeReady });
  });
  const open = vi.fn(async () => {}), close = vi.fn();
  const enable = vi.fn(async () => { f.targetPlugin._v3RuntimeState = readyRuntime; return true; });
  Object.assign(f.targetPlugin, { _v3RuntimeState: { enabled: false, reason: "workspace-uninitialized" },
    _activateV3StagedRestoreFromSettings: activate, openLibrary: open, _retryV3WorkspaceInitialization: enable,
    _v3BackupRestoreDialog: { close } });
  f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
  const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
  return { ...f, mounted, activate, open, close, enable, verified: verified.value };
}

describe("backup entry intent", () => {
  it.each([false, true])("preselects only an explicit restore tab and does not replay intent on remount (restore=%s)", async restore => {
    const dom = new JSDOM("<!doctype html><body></body>"), doc = dom.window.document;
    const request = vi.fn<() => "restore" | undefined>().mockReturnValueOnce(restore ? "restore" : undefined);
    const checkTarget = vi.fn(), executeRestore = vi.fn(), discover = vi.fn(async () => discoveryResult());
    const p = Object.assign(plugin(), { _v3RuntimeState: { enabled: false, reason: "workspace-uninitialized" },
      _checkV3BackupRestoreTarget: checkTarget, _restoreV3BackupSourceFromSettings: executeRestore });
    const deps = { takeInitialWorkflow: request };
    let mounted = mount(dom, p, discover, deps);
    const selected = () => doc.querySelector('.obe-v3-backup-workflows [aria-selected="true"]');
    try {
      expect(selected()?.classList.contains(restore ? "obe-v3-workflow-restore" : "obe-v3-workflow-backup")).toBe(true);
      expect(doc.querySelector('.obe-v3-backup-purpose input:checked')).toBeNull();
      expect(doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      expect(getBackupRestoreTaskState(p).operation).toBeNull();
      doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-backup")!.click();
      mounted.dispose(); doc.body.replaceChildren(); mounted = mount(dom, p, discover, deps);
      expect(selected()?.classList.contains("obe-v3-workflow-backup")).toBe(true);
      expect(doc.querySelector('.obe-v3-backup-purpose input:checked')).toBeNull();
      expect(getBackupRestoreTaskState(p).lastResult).toBeNull();
      expect(checkTarget).not.toHaveBeenCalled(); expect(executeRestore).not.toHaveBeenCalled(); expect(discover).not.toHaveBeenCalled();
    } finally { mounted.dispose(); dom.window.close(); }
  });
});

describe("ZIP source and restore confirmation feedback", () => {
  it.each(["occupied", "ready", "reload", "association", "failed", "stale", "stale-check", "stale-dispatch"] as const)("reports verification and running-target conditions truthfully (%s)", async outcome => {
    const occupied = outcome === "occupied";
    const f = await preparedRestore();
    f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
    const file = memoryBackupFileTarget("restore-source.zip", { FileType: f.dom.window.File as unknown as typeof File }), operation = () => ({
      operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal,
    });
    const archive = await exportBackupArchiveToTarget(f.vault, f.backup.root, {
      write: async (chunk, ctx) => { await file.write(chunk); return okResult(ctx.operationId, undefined); },
      close: async ctx => {
        const input = await file.finish();
        return okResult(ctx.operationId, { size: input.size,
          read: async (offset, length, readCtx) => okResult(readCtx.operationId, await input.read(offset, length)) });
      },
      abort: file.abort,
    }, operation());
    expect(archive.ok, JSON.stringify(archive)).toBe(true);
    const target = occupied ? f.vault : new G3MemoryVault();
    const beforeBytes = [...target.files].map(([path, data]) => [path, [...data]]), beforeDirs = [...target.dirs];
    const writes = () => target.calls.filter(call => ["create", "mkdir", "write", "rename", "delete", "remove"].includes(call.method));
    const beforeWrites = writes();
    const finish = deferred<void>();
    const restoration = vi.fn(async (request: { root: string }, ctx: { operationId: string }, notifyProgress: (update: { phase: string }) => void) => {
      // While the confirmed operation owns the target, the next operation's
      // admission correctly refuses it. That is not a current restore failure.
      p._v3RestoreActivation = { running: true };
      notifyProgress({ phase: "verifying" });
      await finish.promise;
      p._v3RestoreActivation = null;
      if (outcome === "failed") return errorResult(ctx.operationId, createDomainError("failed", { message: "Restore write failed" }));
      if (outcome === "ready") {
        // Successful, live activation makes its formerly empty target an occupied library.
        p._v3RuntimeState = { enabled: true, application: { readerDataService: f.service } };
      }
      p._v3RestoreReloadRequired = outcome === "reload";
      return okResult(ctx.operationId, { ...f.backup, root: V3_ROOT, stageRoot: request.root, kind: "restore-activated",
        activated: true, identityPolicy: "preserve", workspaceId: f.backup.manifest.workspaceId, runtimeReady: outcome === "ready",
        runtimeRequiresReload: outcome === "reload", associationPending: outcome === "association", locatorChecks: [] });
    });
    const targetChecked = deferred<void>();
    const checkTarget = vi.fn(async (ctx: { operationId: string }) => {
      if ((outcome === "stale-check" && checkTarget.mock.calls.length === 1)
        || (outcome === "stale-dispatch" && checkTarget.mock.calls.length === 2)) await targetChecked.promise;
      return occupied
        ? errorResult(ctx.operationId, createDomainError("conflict", { cause: { kind: "restore-target-occupied" } }))
        : okResult(ctx.operationId, true);
    });
    const activateStaged = vi.fn();
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" },
      _v3RuntimeState: { enabled: false, reason: "workspace-uninitialized" } as {
        enabled: boolean; reason?: string; application?: { readerDataService: typeof f.service };
      },
      _v3RestoreActivation: null as { running: boolean } | null, _v3RestoreReloadRequired: false,
      _checkV3BackupRestoreTarget: checkTarget, _activateV3StagedRestoreFromSettings: activateStaged,
      _restoreV3BackupSourceFromSettings: restoration });
    const mounted = mount(f.dom, p, f.noDiscovery, { vaultAdapter: () => target });
    const doc = f.dom.window.document;
    const panel = doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
    type FrameState = { busy: boolean; canGoBack: boolean; workflow: string; title: string };
    const frameEvents: Array<{ detail: FrameState; screen: string | undefined; layer: string | undefined }> = [];
    doc.addEventListener("obe-backup-panel-state", (event) => {
      if (event.target === panel) {
        frameEvents.push({ detail: (event as CustomEvent<FrameState>).detail, screen: panel.dataset.obeBackupScreen, layer: panel.dataset.obeBackupLayer });
      }
    });
    const click = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!.click();
    const headline = () => doc.querySelector(".obe-v3-backup-statebar-text")?.textContent;
    const verified = uiText("Selected ZIP verified; no restore has been performed.");
    const completed = uiText("Restore completed; reading library ready");
    const unchanged = () => {
      expect([...target.files].map(([path, data]) => [path, [...data]])).toEqual(beforeBytes);
      expect([...target.dirs]).toEqual(beforeDirs); expect(writes()).toEqual(beforeWrites);
      expect(restoration).not.toHaveBeenCalled(); expect(activateStaged).not.toHaveBeenCalled();
    };
    try {
      click(".obe-v3-workflow-restore");
      expect(doc.querySelector(".obe-v3-backup-purpose")).toBeNull();
      const input = doc.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
      const filePicker = vi.spyOn(input, "click").mockImplementation(() => {});
      try {
        click(".obe-v3-backup-import");
        // No microtask boundary: the native picker needs the originating gesture.
        expect(filePicker).toHaveBeenCalledOnce();
      } finally { filePicker.mockRestore(); }
      unchanged();
      const chooseZip = (files: File[]) => {
        Object.defineProperty(input, "files", { configurable: true, value: files });
        input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      };
      const savedFile = file.file();
      chooseZip([savedFile]);
      await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === "import");
      expect(headline()).toBe(verified); unchanged();
      const catalog = doc.querySelector(".obe-v3-asset-import-selection")!.textContent;
      expect(catalog).toContain("Recovery UI book");
      chooseZip([]); // A cancelled system picker provides no concrete source.
      expect(doc.querySelector(".obe-v3-asset-import-selection")!.textContent).toBe(catalog);
      expect(headline()).toBe(verified); unchanged();
      const primary = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      const warning = doc.querySelector<HTMLElement>(".obe-v3-restore-target-warning")!;
      const whole = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
      expect(whole.hidden).toBe(false); expect(whole.disabled).toBe(false);
      expect(warning.hidden).toBe(true);
      if (occupied) {
        whole.click();
        await waitFor(() => warning.textContent?.includes("occupied") === true);
        expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
        expect(warning.hidden).toBe(false);
        expect(headline()).toBe(verified); unchanged();
        const corrupt = new f.dom.window.File(["not a ZIP archive"], "invalid.zip") as unknown as File;
        chooseZip([corrupt]);
        await waitFor(() => getBackupRestoreTaskState(p).lastResult?.outcome === "failed");
        expect(doc.querySelector(".obe-v3-asset-import-selection")?.textContent).not.toContain("Recovery UI book");
        expect(doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupScreen).toBe("source");
        expect(whole.hidden).toBe(true); expect(checkTarget).toHaveBeenCalledOnce(); unchanged(); return;
      }
      if (outcome === "stale-check") {
        const cancel = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-cancel")!;
        const focusConfirmation = vi.spyOn(cancel, "focus");
        whole.click();
        expect(checkTarget).toHaveBeenCalledOnce();
        expect(whole.disabled).toBe(true);
        p._v3RuntimeState = { ...p._v3RuntimeState };
        targetChecked.resolve();
        await waitFor(() => !whole.disabled);
        expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
        expect(focusConfirmation).not.toHaveBeenCalled();
        unchanged();
        whole.click();
        await waitFor(() => !doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden);
        expect(focusConfirmation).toHaveBeenCalledOnce();
        expect(checkTarget).toHaveBeenCalledTimes(2);
        unchanged();
        return;
      }
      whole.click();
      await waitFor(() => !doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden);
      expect(panel.dataset.obeBackupScreen).toBe("workspace-confirm");
      expect(frameEvents.at(-1)).toEqual({ screen: "workspace-confirm", layer: "detail",
        detail: { busy: false, canGoBack: true, workflow: "restore", title: uiText("Restore entire reading library") } });
      expect(doc.querySelector<HTMLElement>(".obe-v3-backup-back")!.hidden).toBe(true);
      expect(primary.hidden).toBe(false);
      expect(primary.disabled).toBe(true);
      const link = doc.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=checkbox]")!;
      expect(link.checked).toBe(false);
      const technicalDetails = doc.querySelector<HTMLDetailsElement>(".obe-v3-restore-confirmation details")!;
      expect(technicalDetails.open).toBe(false);
      expect(technicalDetails.querySelector(".obe-v3-restore-workspace-id")?.textContent).toContain(f.backup.manifest.workspaceId);
      if (outcome === "stale-dispatch") {
        link.click();
        primary.click();
        await waitFor(() => checkTarget.mock.calls.length === 2);
        expect(restoration).not.toHaveBeenCalled();
        p._v3RuntimeState = { ...p._v3RuntimeState };
        targetChecked.resolve();
        finish.resolve();
        await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === "restore");
        expect(restoration).not.toHaveBeenCalled();
        expect(getBackupRestoreTaskState(p).lastResult?.outcome).toBe("failed");
        unchanged();
        return;
      }
      link.click();
      click(".obe-v3-restore-cancel"); expect(headline()).toBe(verified); unchanged();
      whole.click(); await waitFor(() => !doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden);
      expect(link.checked).toBe(false); expect(checkTarget).toHaveBeenCalledTimes(2); unchanged();
      if (outcome === "stale") {
        // Equal values in a new runtime do not inherit the prior confirmation.
        p._v3RuntimeState = { ...p._v3RuntimeState };
        link.click();
        expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
        expect(primary.disabled).toBe(true);
        primary.click(); unchanged();
        whole.click(); await waitFor(() => !doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden);
        expect(link.checked).toBe(false); expect(checkTarget).toHaveBeenCalledTimes(3);
        unchanged();
        return;
      }
      link.click(); expect(primary.disabled).toBe(false);
      const confirmationClick = vi.fn();
      doc.querySelector<HTMLButtonElement>(".obe-v3-restore-confirm")!.addEventListener("click", confirmationClick);
      primary.click();
      expect(confirmationClick).toHaveBeenCalledOnce();
      await waitFor(() => restoration.mock.calls.length === 1);
      expect(headline()).not.toBe(completed); expect(checkTarget).toHaveBeenCalledTimes(3);
      expect(p._v3RestoreActivation).toEqual({ running: true });
      expect(frameEvents.at(-1)?.detail).toEqual({ busy: true, canGoBack: false, workflow: "restore", title: uiText("Backup and restore") });
      expect(panel.dataset.obeBackupBusy).toBe("true");
      expect(primary.hidden && primary.disabled).toBe(true);
      expect(warning.hidden).toBe(true); expect(warning.textContent).toBe("");
      finish.resolve(); await waitFor(() => getBackupRestoreTaskState(p).lastBusinessResult?.kind === "restore");
      expect(getBackupRestoreTaskState(p).lastBusinessResult).toMatchObject({ kind: "restore", outcome: outcome === "failed" ? "failed" : "completed" });
      if (outcome === "reload") {
        expect(headline()).toBe(uiText("Fully quit and reopen Obsidian to read the restored library"));
        expect(doc.querySelector(".obe-v3-backup-result-title")?.textContent).toBe(uiText("Restored data and library association saved"));
        expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(uiText("Fully quit and reopen Obsidian to read the restored library"));
        expect(headline()).not.toContain(uiText("Restore completed; reading library ready"));
        return;
      }
      if (outcome === "association") {
        expect(headline()).toBe(uiText("Files were restored, but the workspace association is pending. Inspect and reassociate this library; do not restore the backup again."));
        expect(doc.querySelector(".obe-v3-restore-reassociate")).not.toBeNull();
        expect(doc.querySelector(".obe-v3-restore-open-library")).toBeNull();
        expect(doc.querySelector(".obe-v3-backup-result-title")?.textContent).toBe(uiText("Data restored; reading library is not ready"));
        expect(headline()).not.toContain(uiText("Restore completed; reading library ready"));
        return;
      }
      if (outcome === "failed") {
        expect(headline()).toBe(uiText("Operation needs attention; view details"));
        expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Restore write failed");
        return;
      }
      expect(headline()).toBe(completed); expect(warning.hidden).toBe(true);
      if (outcome === "ready") expect(whole.hidden).toBe(true);
      const restoreReceipt = getBackupRestoreTaskState(p).lastBusinessResult;
      chooseZip([savedFile]);
      await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === 'import');
      expect(getBackupRestoreTaskState(p).lastBusinessResult).toEqual(restoreReceipt);
      expect(warning.hidden).toBe(true);
      if (outcome === "ready") expect(whole.hidden).toBe(true);
      expect(restoration).toHaveBeenCalledTimes(1);
    } finally { targetChecked.resolve(); finish.resolve(); mounted.dispose(); f.dom.window.close(); }
  });
});

describe("completed restore process cleanup", () => {
  it.each(["retired", "retained"] as const)("requires a precise explicit selection and reports %s without another restore", async status => {
    const dom = new JSDOM("<!doctype html><body></body>"), root = "ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555";
    const request = { root, evidenceDigest: "a".repeat(64) };
    const p = Object.assign(plugin(), { _v3RuntimeState: { enabled: true }, _v3ExpectedWorkspaceId: "live-workspace",
      _v3RestoreActivationInspection: { blocked: false, records: [{ root, status: "settled", cleanupRequest: request }] } });
    const finish = vi.fn(async (selected: typeof request, context: { operationId: string }) => {
      expect(selected).toEqual(request);
      p._v3RestoreActivationInspection = { blocked: false, records: [] };
      return okResult(context.operationId, { kind: "restore-cleanup", root, cleanup: { status, path: root, ...(status === "retained" ? { reason: "conflict" } : {}) } });
    });
    Object.assign(p, { _finishV3CompletedRestoreFromSettings: finish });
    const mounted = mount(dom, p, async () => discoveryResult());
    const consent = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-cleanup-consent")!;
    const button = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-cleanup")!;
    expect(button).not.toBeNull(); expect(button.disabled).toBe(true);
    button.click(); expect(finish).not.toHaveBeenCalled();
    consent.checked = true; consent.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(button.disabled).toBe(false); button.click();
    await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === "finish-restore");
    expect(finish).toHaveBeenCalledOnce();
    expect(dom.window.document.body.textContent).toContain(status === "retired" ? "Restore process files removed" : "Restore complete; process cleanup remains");
    expect(dom.window.document.body.textContent).toContain("The reading library does not depend on completed restore process files.");
    button.click(); expect(finish).toHaveBeenCalledOnce();
    expect(p._v3RuntimeState.enabled).toBe(true);
    mounted.dispose(); dom.window.close();
  });

  it("does not apply consent to an equal-looking replacement inspection", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const root = "ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555";
    const inspection = () => ({ blocked: false, records: [{ root, status: "settled", cleanupRequest: { root, evidenceDigest: "a".repeat(64) } }] });
    const finish = vi.fn(async (_request: unknown, context: { operationId: string }) =>
      okResult(context.operationId, { kind: "restore-cleanup", root, cleanup: { status: "retired", path: root } }));
    const p = Object.assign(plugin(), { _v3RuntimeState: { enabled: true }, _v3ExpectedWorkspaceId: "live-workspace",
      _v3RestoreActivationInspection: inspection(), _finishV3CompletedRestoreFromSettings: finish });
    const mounted = mount(dom, p, async () => discoveryResult());
    try {
      const consent = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-cleanup-consent")!;
      const action = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-cleanup")!;
      consent.click();
      expect(action.disabled).toBe(false);
      const replacement = inspection();
      expect(replacement).toEqual(p._v3RestoreActivationInspection);
      p._v3RestoreActivationInspection = replacement;
      action.click();
      await settle();
      expect(finish).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(p).operation).toBeNull();
    } finally { mounted.dispose(); dom.window.close(); }
  });
});

describe("backup settings task lifetime", () => {
  it.each(["en", "zh-CN", "ru"] as const)("uses shared readable precheck findings with folded technical codes in %s", async locale => {
    const previousLocale = getUiLocale(); setUiLocale(locale);
    const dom = new JSDOM("<!doctype html><body></body>"), targetPlugin = plugin();
    targetPlugin.settings.v3DataEnabled = true; targetPlugin.settings.language = locale;
    const unknownRule = "future-rule-<img src=x onerror=alert(1)>";
    const fullIssues = [
      { path: "library/alpha.epub", rule: "source-missing", severity: "error", bookId: "alpha" },
      { path: "library/bravo.epub", rule: "source-changed", severity: "error", bookId: "bravo" },
      { path: "workspace/states/alpha.json", rule: "state-missing", severity: "error", bookId: "alpha" },
      { path: "notes/alpha.md", rule: "note-missing", severity: "error", bookId: "alpha" },
      { path: ".", rule: "retained-artifacts-excluded", severity: "warning" },
      { path: "notes/charlie.md", rule: "note-not-materialized", severity: "warning", bookId: "charlie" },
      { path: "notes/<script>.md", rule: unknownRule, severity: "error" },
    ];
    const inventory = (profile: string) => ({ workspaceId: "precheck-workspace", profile, files: [],
      counts: { books: 3, notes: 1, states: 2, annotations: 1, bookmarks: 0, sources: 1 },
      canPackage: profile === "workspace", issues: profile === "full" ? structuredClone(fullIssues)
        : [fullIssues[0]!, fullIssues[4]!, fullIssues[5]!].map(issue => ({ ...issue, severity: "warning" })) });
    const inspectBackup = vi.fn(async (request: { profile: string }, operation: { operationId: string }) => okResult(operation.operationId, inventory(request.profile)));
    const createBackup = vi.fn(async (request: { profile: string }, _target: unknown, operation: { operationId: string }) => errorResult(operation.operationId,
      createDomainError("security-rejected", { message: "backup range is not eligible for packaging", cause: { inventory: inventory(request.profile) } })));
    Object.assign(targetPlugin, { _v3WorkspaceId: "precheck-workspace", _v3RuntimeState: { enabled: true, application: { readerDataService: { inspectBackup, saveBackupArchive: createBackup } } } });
    const mounted = mount(dom, targetPlugin, async () => discoveryResult()), doc = dom.window.document;
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-inspect")!.click(); await settle();
      const expected = ["Original book file is missing", "Original book file has changed", "Saved reading state is missing",
        "Required Markdown note is missing", "Retained files and folders are not included in this backup",
        "No Markdown note has been generated for this book yet", "This item needs review"].map(key => uiText(key));
      const summaries = Array.from(doc.querySelectorAll<HTMLElement>(".obe-v3-backup-issue-summary"));
      expect(summaries.map(node => node.textContent)).toEqual(expected);
      summaries.forEach((summary, index) => {
        const row = summary.parentElement!;
        expect(row.textContent).toContain(uiText(fullIssues[index]!.severity === "error" ? "Blocked" : "Warning"));
        expect(row.textContent).toContain(fullIssues[index]!.path);
        const code = row.querySelector(".obe-v3-backup-issue-rule")!;
        expect(code.textContent).toBe(fullIssues[index]!.rule);
        expect(code.closest("details")!.open).toBe(false);
        expect(summary.textContent).not.toContain(fullIssues[index]!.rule);
      });
      expect(doc.querySelector(".obe-v3-backup-task-status img,.obe-v3-backup-task-status script")).toBeNull();
      expect(getBackupRestoreTaskState(targetPlugin).lastResult?.result).toMatchObject({ canPackage: false, issues: fullIssues.map(({ bookId: _bookId, ...issue }) => issue) });
      expect(createBackup).not.toHaveBeenCalled();
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click(); await settle();
      expect(Array.from(doc.querySelectorAll(".obe-v3-backup-blockers .obe-v3-backup-issue-summary"), node => node.textContent))
        .toEqual([expected[0], expected[1], expected[2], expected[3], expected[6]]);
      expect(doc.querySelector(".obe-v3-backup-use-workspace")).toBeNull();
      const profile = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!;
      profile.value = "workspace"; profile.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-inspect")!.click(); await settle();
      expect(getBackupRestoreTaskState(targetPlugin).lastResult?.result).toMatchObject({ canPackage: true });
      expect(Array.from(doc.querySelectorAll(".obe-v3-backup-issue-summary"), node => node.textContent)).toEqual([expected[0], expected[4], expected[5]]);
      expect(doc.querySelector(".obe-v3-backup-result-title")?.textContent).toBe(uiText("Saved data meets current package checks"));
      for (const summary of Array.from(doc.querySelectorAll(".obe-v3-backup-issue-summary"))) expect(summary.parentElement?.textContent).toContain(uiText("Warning"));
      expect(createBackup).toHaveBeenCalledOnce(); expect(inspectBackup).toHaveBeenCalledTimes(2);
    } finally { mounted.dispose(); dom.window.close(); setUiLocale(previousLocale); }
  });

  it.each([
    ["en", "Saved data: 1 book, 0 notes, 2 reading states, 1 highlight, 1 bookmark.", "Checked 1 file."],
    ["zh-CN", "已保存数据：1 本书籍、0 份笔记、2 份阅读状态、1 条高亮、1 个书签。", "已检查 1 个文件。"],
    ["ru", "Сохранённые данные: книг — 1, заметок — 0, состояний чтения — 2, выделений — 1, закладок — 1.", "Проверено файлов: 1."],
  ] as const)("uses localized saved-data and file counts (%s)", async (locale, summary, checked) => {
    const previous = getUiLocale(), dom = new JSDOM("<!doctype html><body></body>"), targetPlugin = plugin();
    setUiLocale(locale);
    targetPlugin.settings.v3DataEnabled = true;
    targetPlugin.settings.language = locale;
    const createBackup = vi.fn();
    Object.assign(targetPlugin, { _v3WorkspaceId: "count-fixture", _v3RuntimeState: {
      enabled: true, application: { readerDataService: { createBackup, inspectBackup: vi.fn(async () => ({ ok: true,
        value: { workspaceId: "count-fixture", profile: "full", canPackage: true,
          files: [{ path: "workspace/workspace.json", bytes: 24 }], issues: [],
          counts: { books: 1, notes: 0, states: 2, annotations: 1, bookmarks: 1, sources: 1 } },
      })) } },
    } });
    const mounted = mount(dom, targetPlugin, async () => discoveryResult()), doc = dom.window.document;
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-inspect")!.click();
      await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "inventory");
      const result = doc.querySelector(".obe-v3-backup-result");
      expect(result?.textContent).toContain(summary);
      expect(result?.textContent).toContain(checked);
      expect(createBackup).not.toHaveBeenCalled();
    } finally { mounted.dispose(); dom.window.close(); setUiLocale(previous); }
  });

  it("offers only checked problem files for explicit preservation and resets selection on remount", async () => {
    const dom = new JSDOM("<!doctype html><body></body>"), targetPlugin = plugin();
    const path = "workspace/states/problem-book.json", copy = "workspace/states/problem-book 1.json";
    const source = { path, bytes: 4, sha256: "a".repeat(64), kind: "state" };
    const inspectBackup = vi.fn(async () => ({ ok: true, value: { profile: "full", canPackage: false,
      files: [source], counts: { books: 1, notes: 0, states: 1, annotations: 0, bookmarks: 0, sources: 0 },
      issues: [{ path, rule: "invalid-json", severity: "error" }, { path: copy, rule: "numeric-state-copy-excluded", severity: "warning" }] } }));
    let progress!: (value: unknown) => void;
    const maintenance = vi.fn(), pending = deferred<unknown>();
    const preserveBackupFindings = vi.fn(async (_request: unknown, _context: unknown, onProgress: (value: unknown) => void) => {
      progress = onProgress; return pending.promise;
    });
    Object.assign(targetPlugin, { _v3MaintenanceChanged: maintenance });
    targetPlugin.settings.v3DataEnabled = true;
    Object.assign(targetPlugin, { _v3RuntimeState: { enabled: true, application: { readerDataService: {
      createBackup: vi.fn(), inspectBackup, preserveBackupFindings } } } });
    const discover = vi.fn(async () => discoveryResult());
    let mounted = mount(dom, targetPlugin, discover);
    (dom.window.document.querySelector(".obe-v3-backup-inspect") as HTMLButtonElement).click();
    await settle();
    const checks = dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-preserve-file");
    expect(checks).toHaveLength(1); expect(checks[0]!.checked).toBe(false);
    expect(checks[0]!.dataset.obePreservePath).toBe(path);
    const staleButton = dom.window.document.querySelector(".obe-v3-preserve-create") as HTMLButtonElement;
    expect(staleButton.disabled).toBe(true); checks[0]!.click(); expect(staleButton.disabled).toBe(false);
    expect(preserveBackupFindings).not.toHaveBeenCalled();
    mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mount(dom, targetPlugin, discover);
    staleButton.click(); expect(preserveBackupFindings).not.toHaveBeenCalled();
    expect((dom.window.document.querySelector(".obe-v3-preserve-file") as HTMLInputElement).checked).toBe(false);
    const chosen = dom.window.document.querySelector(".obe-v3-preserve-file") as HTMLInputElement;
    chosen.click(); const submit = dom.window.document.querySelector(".obe-v3-preserve-create") as HTMLButtonElement;
    submit.click(); submit.click(); await settle(); expect(preserveBackupFindings).toHaveBeenCalledOnce();
    progress({ phase: "verifying", completed: 1, total: 2 });
    expect(maintenance).toHaveBeenLastCalledWith({ savingPaused: true, taskKind: "preserve" });
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Verifying the preservation copy…");
    const exposed = getBackupRestoreTaskState(targetPlugin).operation!.request as { files: { path: string }[] };
    exposed.files[0]!.path = "workspace/states/unselected.json";
    expect(preserveBackupFindings.mock.calls[0]![0]).toEqual({ files: [{ path, bytes: 4, sha256: "a".repeat(64), rules: ["invalid-json"] }] });
    pending.resolve({ ok: false, error: createDomainError("conflict", { message: "selected file changed" }) }); await settle();
    expect(getBackupRestoreTaskState(targetPlugin).lastResult).toMatchObject({ kind: "preserve", outcome: "failed" });
    expect(dom.window.document.body.textContent).toContain("Run the saved-data check again before selecting files for another attempt.");
    expect(dom.window.document.querySelector(".obe-v3-preserve-create")).toBeNull();
    expect(discover).not.toHaveBeenCalled(); mounted.dispose(); dom.window.close();
  });

  it.each(["root", "path", "hash"])("rejects a preservation report with mismatched %s rather than claiming the selected originals are safe", async mode => {
    const f = await preparedRestore();
    const path = [...f.vault.files.keys()].find(member => /^ob-ebook\/workspace\/states\/[^/]+\.json$/.test(member))!;
    f.vault.files.set(path, new TextEncoder().encode("{invalid state for explicit preservation"));
    const before = [...f.vault.files].map(([member, bytes]) => [member, Array.from(bytes)]);
    const preserve = vi.spyOn(f.service, "preserveBackupFindings").mockImplementation(async (request, context) => okResult(context.operationId, {
      kind: "backup-findings-preserved", root: mode === "root" ? backupRoot : "ob-ebook-preservation-11111111-2222-3333-4444-555555555555",
      reportSha256: "a".repeat(64), files: request.files.map((file, index) => ({ ...file,
        path: mode === "path" ? "workspace/states/unselected.json" : file.path,
        sha256: mode === "hash" ? "f".repeat(64) : file.sha256, storedPath: `files/${String(index + 1).padStart(4, "0")}.bin` })),
    }));
    const root = f.dom.window.document.body;
    (root.querySelector(".obe-v3-backup-inspect") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "inventory");
    const choice = Array.from(root.querySelectorAll<HTMLInputElement>(".obe-v3-preserve-file"))
      .find(input => `ob-ebook/${input.dataset.obePreservePath}` === path)!;
    expect(choice).toBeDefined(); choice.click();
    (root.querySelector(".obe-v3-preserve-create") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "preserve");
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
    expect(root.textContent).toContain("The preservation result did not match the selected files.");
    expect(root.querySelector(".obe-v3-restore-activate,.obe-v3-preserve-create")).toBeNull();
    expect(preserve).toHaveBeenCalledOnce(); expect([...f.vault.files].map(([member, bytes]) => [member, Array.from(bytes)])).toEqual(before);
    f.mounted.dispose(); f.service.dispose?.(); f.dom.window.close();
  });

  it.each(["copying", "locators"])("shows actual %s counters and independent top Stop across remount", async phase => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin(), pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const create = vi.fn(async (_request: unknown, _target: unknown, context: { signal: AbortSignal }, onProgress: (value: unknown) => void) => {
      signal = context.signal;
      onProgress({ phase, completed: 2, total: 5, bytes: 1024, totalBytes: 2048 });
      return pending.promise;
    });
    targetPlugin.settings.v3DataEnabled = true;
    Object.assign(targetPlugin, { _v3RuntimeState: { enabled: true, application: { readerDataService: { saveBackupArchive: create } } } });
    const discover = vi.fn(async () => discoveryResult());
    let mounted = mount(dom, targetPlugin, discover);
    const check = () => {
      const root = dom.window.document.querySelector(".obe-v3-backup-restore")!;
      const task = root.querySelector(".obe-v3-backup-task")!;
      expect(task).not.toBeNull();
      expect(root.querySelector(".obe-v3-backup-workflows")).not.toBeNull();
      for (const selector of [".obe-v3-backup-card", ".obe-v3-restore-card"]) {
        expect(task.compareDocumentPosition(root.querySelector(selector)!) & dom.window.Node.DOCUMENT_POSITION_PRECEDING).not.toBe(0);
      }
      const stop = root.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar .obe-v3-backup-stop")!;
      expect(stop === root.querySelector(".obe-v3-backup-stop")).toBe(true);
      expect(stop.closest(".obe-v3-backup-footer")).toBeNull();
      expect(stop.hidden).toBe(false); expect(stop.disabled).toBe(false);
      expect(task.textContent).toContain(phase === "locators" ? "Checked 2 of 5 books" : "2 of 5 files");
      expect(task.textContent).toContain("1,024 of 2,048 bytes");
      expect(task.textContent).not.toContain("bytes of");
      expect((task as HTMLElement).hidden).toBe(false);
    };
    (dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
    await settle();
    try {
      check(); mounted.dispose(); dom.window.document.body.replaceChildren();
      mounted = mount(dom, targetPlugin, discover); check();
      expect(create).toHaveBeenCalledOnce(); expect(discover).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      (dom.window.document.querySelector(".obe-v3-backup-stop") as HTMLButtonElement).click();
      expect(signal?.aborted).toBe(true);
      expect(dom.window.document.querySelector(".obe-v3-backup-task")?.textContent).toContain("Stop requested");
    } finally {
      pending.resolve({ ok: false, error: createDomainError("cancelled") });
      await settle(); mounted.dispose(); dom.window.close();
    }
  });

  it("updates empty-library and backup availability in place after final restore", async () => {
    const f = await activationFixture();
    const root = f.dom.window.document.body;
    expect((root.querySelector(".obe-v3-create-empty-workspace") as HTMLElement).hidden).toBe(false);
    expect((root.querySelector(".obe-v3-backup-unavailable") as HTMLElement)?.hidden).toBe(false);
    (root.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement).click();
    (root.querySelector(".obe-v3-restore-activate") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    expect((root.querySelector(".obe-v3-create-empty-workspace") as HTMLElement).hidden).toBe(true);
    expect((root.querySelector(".obe-v3-empty-library-note") as HTMLElement).hidden).toBe(true);
    expect((root.querySelector(".obe-v3-backup-unavailable") as HTMLElement).hidden).toBe(true);
    expect((root.querySelector(".obe-v3-backup-create") as HTMLButtonElement).disabled).toBe(false);
    expect(f.activate).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.service.dispose?.(); f.dom.window.close();
  });

  it("refreshes all mounted workflows after explicitly creating an empty library", async () => {
    const dom = new JSDOM("<!doctype html><body></body>"), other = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin(), pending = deferred<boolean>();
    targetPlugin.settings.v3DataEnabled = true;
    const create = vi.fn(async () => {
      await pending.promise;
      Object.assign(targetPlugin, { _v3RuntimeState: { enabled: true, application: { readerDataService: { saveBackupArchive: vi.fn() } } } });
      return true;
    });
    Object.assign(targetPlugin, { _v3RuntimeState: { enabled: false, reason: "workspace-uninitialized" },
      _createV3EmptyWorkspaceFromSettings: create });
    const discover = vi.fn(async () => discoveryResult());
    const first = mount(dom, targetPlugin, discover), second = mount(other, targetPlugin, discover);
    (dom.window.document.querySelector(".obe-v3-create-empty-workspace") as HTMLButtonElement).click();
    await settle(); expect(create).toHaveBeenCalledOnce(); pending.resolve(true); await settle();
    for (const view of [dom, other]) {
      expect((view.window.document.querySelector(".obe-v3-create-empty-workspace") as HTMLElement).hidden).toBe(true);
      expect((view.window.document.querySelector(".obe-v3-backup-unavailable") as HTMLElement)?.hidden).toBe(true);
      expect((view.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).disabled).toBe(false);
    }
    expect(discover).not.toHaveBeenCalled(); first.dispose(); second.dispose(); dom.window.close(); other.window.close();
  });

  it("keeps metadata discovery alive when its view unsubscribes and restores results on remount", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin();
    const pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    let discoveryCalls = 0;
    const discover = async (_vault: unknown, context: { signal: AbortSignal }) => {
      discoveryCalls++;
      signal = context.signal;
      return pending.promise;
    };

    const firstMount = mount(dom, targetPlugin, discover);
    const oldStatus = dom.window.document.querySelector(".obe-v3-backup-task-status") as HTMLElement;
    const oldChooseButton = dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement;
    oldChooseButton.click();
    await settle();
    expect(getBackupRestoreTaskState(targetPlugin).operation?.kind).toBe("discover");

    firstMount.dispose();
    dom.window.document.body.replaceChildren();
    expect(signal?.aborted).toBe(false);
    pending.resolve(discoveryResult());
    await settle();

    expect(signal?.aborted).toBe(false);
    expect(getBackupRestoreTaskState(targetPlugin).operation).toBeNull();
    expect(getBackupRestoreTaskState(targetPlugin).lastResult?.outcome).toBe("completed");
    expect(oldStatus.textContent).toBe("Checking data…");
    oldChooseButton.click();
    await settle();
    expect(discoveryCalls).toBe(1);

    const secondMount = mount(dom, targetPlugin, discover);
    const options = Array.from(dom.window.document.querySelectorAll<HTMLOptionElement>(".obe-v3-backup-choices option"));
    expect(discoveryCalls).toBe(1);
    expect(options.some((option) => option.value === backupRoot && option.textContent?.includes("Not yet verified"))).toBe(true);
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Backup list updated");
    secondMount.dispose();
    dom.window.close();
  });

  it("keeps Stop in a stopping state until the operation settles and treats late success as completion", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin();
    const pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const discover = async (_vault: unknown, context: { signal: AbortSignal }) => {
      signal = context.signal;
      // This metadata provider deliberately settles after abort, as a host I/O may do.
      return pending.promise;
    };

    const mounted = mount(dom, targetPlugin, discover);
    (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
    await settle();
    (dom.window.document.querySelector(".obe-v3-backup-stop") as HTMLButtonElement).click();
    expect(signal?.aborted).toBe(true);
    expect(getBackupRestoreTaskState(targetPlugin).operation?.status).toBe("stopping");
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Stop requested");

    pending.resolve(discoveryResult());
    await settle();
    const task = getBackupRestoreTaskState(targetPlugin);
    expect(task.operation).toBeNull();
    expect(task.lastResult?.outcome).toBe("completed");
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Backup list updated");
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).not.toContain("operation stopped");
    mounted.dispose();
    dom.window.close();
  });

  it("consumes a preview after stage cancellation and requires a fresh preview after remount", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const vault = new G3MemoryVault();
    for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((directory) => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
    vault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
      schemaVersion: 1, workspaceId: "ui-backup-workspace", createdAt: "2026-10-27T12:00:00.000Z" })));
    const workspaceStore = new V3WorkspaceStore(vault);
    const publication = {
      inspectBytes: async (_bytes: Uint8Array, _format: "epub", operationContext: { operationId: string }) =>
        okResult(operationContext.operationId, { title: "UI test book", authors: [], format: "epub" as const }),
    } as unknown as PublicationService;
    const service = createV3ReaderDataService({ workspaceStore, vaultAdapter: vault, publicationService: publication });
    const context = () => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
    const initialized = await service.initialize(context());
    if (!initialized.ok) throw initialized.error;
    const imported = await service.importBook({ bytes: new TextEncoder().encode("synthetic source bytes"), fileName: "ui-test.epub" }, context());
    if (!imported.ok || imported.value.kind !== "imported") throw new Error("Could not create the real backup UI fixture");
    const created = await service.createBackup!({ profile: "full" }, context());
    if (!created.ok) throw created.error;
    const targetPlugin = plugin() as ReturnType<typeof plugin> & { _v3RuntimeState?: object };
    targetPlugin.settings.v3DataEnabled = true;
    targetPlugin._v3RuntimeState = { enabled: false, reason: "workspace-uninitialized" };
    const prepareHost = vi.fn(async (_request: unknown, operationContext: { operationId: string }) => ({
      ok: false as const, operationId: operationContext.operationId, error: createDomainError("cancelled"),
    }));
    Object.assign(targetPlugin, { _prepareV3BackupRestoreFromSettings: prepareHost, _activateV3StagedRestoreFromSettings: vi.fn() });
    const noDiscovery = async () => { throw new Error("Manual path preview does not discover Vault roots"); };
    const uiDependencies = { vaultAdapter: () => vault, restoreDependencies: { vault, publicationService: publication } };
    const first = mount(dom, targetPlugin, noDiscovery, uiDependencies);
    const manualPath = dom.window.document.querySelector(".obe-v3-restore-backup-path") as HTMLInputElement;
    manualPath.value = created.value.root;
    manualPath.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    (dom.window.document.querySelector(".obe-v3-restore-manual-preview") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "preview");
    const prepare = dom.window.document.querySelector(".obe-v3-restore-stage") as HTMLButtonElement;
    expect(prepare.disabled).toBe(false);

    prepare.click();
    await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "stage");
    expect(getBackupRestoreTaskState(targetPlugin).lastResult?.outcome).toBe("cancelled");
    expect(prepareHost).toHaveBeenCalledOnce();
    first.dispose();
    dom.window.document.body.replaceChildren();
    const second = mount(dom, targetPlugin, noDiscovery, uiDependencies);
    expect((dom.window.document.querySelector(".obe-v3-restore-stage") as HTMLButtonElement).disabled).toBe(true);

    const retryPath = dom.window.document.querySelector(".obe-v3-restore-backup-path") as HTMLInputElement;
    retryPath.value = created.value.root;
    retryPath.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    (dom.window.document.querySelector(".obe-v3-restore-manual-preview") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(targetPlugin).lastResult?.kind === "preview");
    expect((dom.window.document.querySelector(".obe-v3-restore-stage") as HTMLButtonElement).disabled).toBe(false);
    second.dispose();
    dom.window.close();
  });

  it.each(["full", "workspace"] as const)("offers a direct, remount-safe independent verification step for a prepared %s copy", async (profile) => {
    const f = await preparedRestore(profile);
    const verify = vi.spyOn(f.service, "verifyStagedRestoreNew");
    const oldContinue = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue-verify")!;
    expect(oldContinue).not.toBeNull();
    const taskDetails = oldContinue.closest<HTMLDetailsElement>(".obe-v3-backup-task")!;
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar button")!.click();
    expect(taskDetails.open).toBe(true);
    expect(oldContinue.closest(".obe-v3-backup-advanced")).toBeNull();
    expect(oldContinue.disabled).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    f.mounted.dispose();
    f.dom.window.document.body.replaceChildren();
    oldContinue.click();
    expect(verify).not.toHaveBeenCalled();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
    const next = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue-verify")!;
    expect(next).not.toBeNull();
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar button")!.click();
    expect(next.closest<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(true);
    expect(next.closest(".obe-v3-backup-advanced")).toBeNull();
    expect(f.dom.window.document.querySelector(".obe-v3-restore-next-step")?.textContent).toContain("independently verify");
    if (profile === "workspace") expect(f.dom.window.document.body.textContent).toContain("cannot be opened until their source files are supplied");
    // Remove only this disposable fixture's original package to prove the next step checks the copy itself.
    for (const path of f.vault.files.keys()) if (path.startsWith(`${f.backup.root}/`)) f.vault.files.delete(path);
    const before = new Map([...f.vault.files].map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
    const dirs = new Set(f.vault.dirs);
    f.vault.calls.length = 0;
    const advancedPath = f.dom.window.document.querySelector(".obe-v3-restore-staged-path") as HTMLInputElement;
    advancedPath.value = "ob-ebook-staging-restore-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    advancedPath.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    next.click(); next.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "verify-stage");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).toBe(f.root);
    const result = getBackupRestoreTaskState(f.targetPlugin).lastResult;
    expect(result?.outcome).toBe("completed");
    expect(result?.result).toMatchObject({ stageRoot: f.root, activated: false, identityPolicy: "pending" });
    expect(f.dom.window.document.querySelector(".obe-v3-restore-next-step")?.textContent).toContain("Confirm below to restore this copy");
    expect((f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement).disabled).toBe(true);
    expect((f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement).disabled).toBe(true);
    expect(f.dom.window.document.querySelector(".obe-v3-restore-continue-verify")).toBeNull();
    expect(f.dom.window.document.body.textContent).toContain("not ready to read");
    expect(f.vault.calls.length).toBeGreaterThan(0);
    expect(f.vault.calls.every((call) => call.path === f.root || call.path.startsWith(`${f.root}/`))).toBe(true);
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"].includes(call.method))).toBe(false);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]))
      .toEqual([...before].map(([path, bytes]) => [path, Array.from(bytes)])); expect(f.vault.dirs).toEqual(dirs);
    mounted.dispose(); f.dom.window.close();
  });

  it("keeps a corrupt recovery copy after direct verification fails and retries the same copy without writes", async () => {
    const f = await preparedRestore();
    const verify = vi.spyOn(f.service, "verifyStagedRestoreNew");
    const source = f.backup.manifest.files.find((file) => file.kind === "source")!;
    f.vault.files.set(`${f.root}/${source.path}`, new TextEncoder().encode("corrupt recovery source"));
    const before = new Map([...f.vault.files].map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
    f.vault.calls.length = 0;
    const next = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue-verify")!;
    expect(next).not.toBeNull(); next.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "verify-stage");
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
    expect(f.dom.window.document.body.textContent).toContain("has not passed independent verification");
    expect(f.dom.window.document.body.textContent).not.toContain("Prepared recovery copy checked");
    const retry = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-retry-verify")!;
    expect(retry).not.toBeNull();
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar button")!.click();
    expect(retry.closest<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(true);
    expect(retry.closest(".obe-v3-backup-advanced")).toBeNull();
    retry.click();
    await waitFor(() => verify.mock.calls.length === 2 && getBackupRestoreTaskState(f.targetPlugin).operation === null);
    expect(verify.mock.calls.map(([root]) => root)).toEqual([f.root, f.root]);
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
    expect(f.vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"].includes(call.method))).toBe(false);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]))
      .toEqual([...before].map(([path, bytes]) => [path, Array.from(bytes)]));
    f.mounted.dispose(); f.dom.window.close();
  });

  it("rejects verification reports for a different recovery copy instead of presenting the requested copy as verified", async () => {
    const f = await preparedRestore();
    const original = f.service.verifyStagedRestoreNew!.bind(f.service);
    vi.spyOn(f.service, "verifyStagedRestoreNew").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!result.ok) return result;
      return okResult(result.operationId, { ...result.value, root: "ob-ebook-staging-restore-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    });
    const next = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue-verify")!;
    expect(next).not.toBeNull(); next.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "verify-stage");
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
    expect(f.dom.window.document.body.textContent).not.toContain("Prepared recovery copy checked");
    expect(f.dom.window.document.querySelector(".obe-v3-restore-retry-verify")).not.toBeNull();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("requires fresh explicit activation confirmation after remount and opens the ready Library without replaying restore", async () => {
    const f = await activationFixture();
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    const activate = f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement;
    expect(confirm.disabled).toBe(false); expect(confirm.checked).toBe(false); expect(activate.disabled).toBe(true);
    activate.dispatchEvent(new f.dom.window.MouseEvent("click", { bubbles: true }));
    expect(f.activate).not.toHaveBeenCalled();
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
    expect(activate.disabled).toBe(false);
    f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
    activate.click(); expect(f.activate).not.toHaveBeenCalled();
    const freshConfirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    const freshActivate = f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement;
    expect(freshConfirm.checked).toBe(false); expect(freshActivate.disabled).toBe(true);
    freshConfirm.checked = true; freshConfirm.dispatchEvent(new f.dom.window.Event("change"));
    freshActivate.click(); freshActivate.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    expect(f.activate).toHaveBeenCalledOnce();
    expect(f.activate.mock.calls[0][0]).toEqual({ root: f.root, manifestSha256: f.verified.manifestSha256 });
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Restore completed; reading library ready");
    const open = f.dom.window.document.querySelector(".obe-v3-restore-open-library") as HTMLButtonElement;
    expect(open).not.toBeNull(); open.click(); await settle();
    expect(f.open).toHaveBeenCalledOnce(); expect(f.close).toHaveBeenCalledOnce();
    freshActivate.click(); expect(f.activate).toHaveBeenCalledOnce();
    mounted.dispose(); f.dom.window.close();
  });

  it.each(["retired", "retained", "wrong-id", "stable-parent"] as const)("separates candidate cleanup from restore process cleanup (%s)", async mode => {
    const f = await activationFixture();
    const id = "11111111-2222-4333-8444-555555555555";
    const evidenceRoot = `${V3_ARTIFACTS}/ob-ebook-restore-activation-${id}`;
    const candidateRoot = `${V3_ARTIFACTS}/ob-ebook-staging-${id}`;
    const activate = f.activate.getMockImplementation()!;
    f.activate.mockImplementationOnce(async (...args) => {
      const result = await activate(...args);
      if (!result.ok) return result;
      return { ...result, value: { ...result.value, evidenceRoot,
        cleanup: { status: "retired", path: evidenceRoot }, candidateCleanup: { status: mode === "retired" ? "retired" : "retained",
          path: mode === "wrong-id" ? `${V3_ARTIFACTS}/ob-ebook-staging-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`
            : mode === "stable-parent" ? V3_ARTIFACTS : candidateRoot } } };
    });
    const confirm = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-activate-confirm")!;
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-activate")!.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    const result = getBackupRestoreTaskState(f.targetPlugin).lastResult!;
    expect(result.outcome).toBe(mode === "retired" || mode === "retained" ? "completed" : "failed");
    const text = f.dom.window.document.body.textContent;
    if (mode === "retained") {
      expect(text).toContain("Restore completed; reading library ready"); expect(text).toContain(candidateRoot);
      expect(text).toContain("Restoration is complete. Some process files remain; do not restore the data again.");
      expect(text).not.toContain("Restore process files were removed.");
    } else if (mode === "retired") expect(text).toContain("Restore process files were removed.");
    else expect(text).toContain("The restore cleanup result could not be confirmed.");
    expect(f.activate).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("retries only runtime enabling after a committed restore cannot start reading, without copying again", async () => {
    const f = await activationFixture(false);
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
    (f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement).click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Data restored; reading library is not ready");
    expect(f.dom.window.document.querySelector(".obe-v3-restore-open-library")).toBeNull();
    const retry = f.dom.window.document.querySelector(".obe-v3-restore-retry-enable") as HTMLButtonElement;
    expect(retry).not.toBeNull(); retry.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "enable-restored");
    expect(f.enable).toHaveBeenCalledOnce(); expect(f.activate).toHaveBeenCalledOnce();
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Restore completed; reading library ready");
    expect(f.dom.window.document.querySelector(".obe-v3-restore-open-library")).not.toBeNull();
    f.mounted.dispose(); f.dom.window.close();
  });

  it.each(["ob-ebook", "GlossTrail", "Reading/Custom"])("pins the verified stage and reassociation after cancel to %s", async root => {
    const f = await activationFixture(false, root);
    const committed = f.activate.getMockImplementation()!;
    f.activate.mockImplementationOnce(async (...args) => {
      const result = await committed(...args);
      if (!result.ok) return result;
      return { ...result, value: { ...result.value, associationPending: true, runtimeReady: false,
        runtimeRequiresReload: false, runtimeError: "Inspect and reassociate; do not restore again." } };
    });
    let attempts = 0;
    const reassociate = vi.fn(async (_current: () => boolean) => {
      attempts++;
      if (attempts === 1) return null;
      f.targetPlugin._v3RuntimeState = { enabled: true, application: { readerDataService: f.service } };
      return true;
    });
    const retryEnable = vi.fn(async () => true), refresh = vi.fn(async () => true);
    Object.assign(f.targetPlugin, { _inspectAndReassociateV3Workspace: reassociate,
      _retryV3WorkspaceInitialization: retryEnable, _refreshV3WorkspaceBoundaryViews: refresh });
    try {
      const confirm = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-activate-confirm")!;
      confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-activate")!.click();
      await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
      expect(f.dom.window.document.body.textContent).toContain("Inspect and reassociate; do not restore again.");
      const repair = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-reassociate")!;
      expect(repair).not.toBeNull(); expect(repair.textContent).toBe("Inspect and reassociate workspace");
      expect(f.dom.window.document.querySelector(".obe-v3-restore-retry-enable")).toBeNull();
      repair.click();
      await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "enable-restored"
        && getBackupRestoreTaskState(f.targetPlugin).operation === null);
      expect(reassociate).toHaveBeenCalledOnce(); expect(reassociate.mock.calls[0]?.[0]).toEqual(expect.any(Function));
      expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("cancelled");
      expect(f.dom.window.document.body.textContent).not.toContain("The restored reading library could not be enabled");
      expect(f.activate).toHaveBeenCalledOnce(); expect(retryEnable).not.toHaveBeenCalled();
      const retry = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-reassociate")!;
      expect(retry).not.toBeNull(); expect(f.dom.window.document.querySelector(".obe-v3-restore-retry-enable")).toBeNull();
      retry.click();
      await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "enable-restored"
        && getBackupRestoreTaskState(f.targetPlugin).operation === null && getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome === "completed");
      expect(reassociate).toHaveBeenCalledTimes(2); expect(retryEnable).not.toHaveBeenCalled();
      expect(f.activate.mock.calls[0].at(-1)).toBe(root);
      for (const call of reassociate.mock.calls) expect(call).toEqual([expect.any(Function), root, f.verified.manifest.workspaceId]);
      expect(f.targetPlugin._v3RuntimeState).toMatchObject({ enabled: true });
      expect(refresh).toHaveBeenCalledOnce(); expect(f.activate).toHaveBeenCalledOnce();
    } finally { f.mounted.dispose(); f.service.dispose?.(); f.dom.window.close(); }
  });

  it("keeps final activation stopping until a committed late success settles instead of reporting cancellation", async () => {
    const f = await activationFixture();
    const committed = f.activate.getMockImplementation()!, held = deferred<void>();
    f.activate.mockImplementationOnce(async (...args) => { const result = await committed(...args); await held.promise; return result; });
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
    (f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement).click();
    await settle();
    (f.dom.window.document.querySelector(".obe-v3-backup-stop") as HTMLButtonElement).click();
    expect(getBackupRestoreTaskState(f.targetPlugin).operation?.status).toBe("stopping");
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")).toBeNull();
    held.resolve();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("completed");
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Restore completed; reading library ready");
    expect(f.activate).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("consumes activation confirmation on an interrupted restore and does not replay it after remount", async () => {
    const f = await activationFixture();
    f.activate.mockImplementationOnce(async () => { throw createDomainError("partial", { message: "activation needs inspection" }); });
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    const activate = f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement;
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change")); activate.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "activate");
    expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
    expect(f.dom.window.document.body.textContent).toContain("Any new restore files were retained");
    expect(f.dom.window.document.querySelector(".obe-v3-restore-activate")).toBeNull();
    expect(f.dom.window.document.querySelector(".obe-v3-restore-retry-verify")).not.toBeNull();
    f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
    activate.click(); expect(f.activate).toHaveBeenCalledOnce();
    expect(f.dom.window.document.querySelector(".obe-v3-restore-activate")).toBeNull();
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Restore activation did not complete");
    mounted.dispose(); f.dom.window.close();
  });

  it("offers explicit receipt settlement for matching pending evidence without dispatching another activation", async () => {
    const f = await activationFixture();
    const evidenceRoot = "ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555";
    const settleActivation = vi.fn(async (_request: unknown, context: { operationId: string }) => {
      f.targetPlugin._v3RuntimeState = { enabled: true, application: { readerDataService: f.service } };
      return okResult(context.operationId, { ...f.verified, kind: "restore-activated", root: "ob-ebook", stageRoot: f.root, evidenceRoot,
        workspaceId: f.verified.manifest.workspaceId, activated: true, identityPolicy: "preserve", runtimeReady: true });
    });
    Object.assign(f.targetPlugin, { _v3RestoreActivationInspection: { blocked: true, records: [{ root: evidenceRoot, status: "pending",
      stageRoot: f.root, workspaceId: f.verified.manifest.workspaceId }] }, _settleV3RestoreActivationFromSettings: settleActivation });
    f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
    expect(f.dom.window.document.querySelector(".obe-v3-restore-activate")).toBeNull();
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    const settleButton = f.dom.window.document.querySelector(".obe-v3-restore-settle") as HTMLButtonElement;
    expect(confirm.checked).toBe(false); expect(settleButton.disabled).toBe(true);
    confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change")); settleButton.click();
    await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "settle-restore");
    expect(settleActivation).toHaveBeenCalledOnce(); expect(f.activate).not.toHaveBeenCalled();
    expect(settleActivation.mock.calls[0][0]).toEqual({ root: evidenceRoot, manifestSha256: f.verified.manifestSha256 });
    expect(f.dom.window.document.querySelector(".obe-v3-backup-result-title")?.textContent).toBe("Restore completed; reading library ready");
    mounted.dispose(); f.dom.window.close();
  });

  it("keeps activation disabled for unknown evidence even after forcing the confirmation checkbox", async () => {
    const f = await activationFixture();
    Object.assign(f.targetPlugin, { _v3RestoreActivationInspection: { blocked: true, records: [{ root: "unknown-evidence", status: "invalid" }] } });
    f.mounted.dispose(); f.dom.window.document.body.replaceChildren();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery);
    const confirm = f.dom.window.document.querySelector(".obe-v3-restore-activate-confirm") as HTMLInputElement;
    const activate = f.dom.window.document.querySelector(".obe-v3-restore-activate") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true); confirm.checked = true; confirm.dispatchEvent(new f.dom.window.Event("change"));
    activate.dispatchEvent(new f.dom.window.MouseEvent("click", { bubbles: true }));
    expect(activate.disabled).toBe(true); expect(f.activate).not.toHaveBeenCalled();
    mounted.dispose(); f.dom.window.close();
  });

  it("enables advanced verification when either backup path is entered manually", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin();
    const noDiscovery = async () => { throw new Error("Discovery is not needed for manual verification controls"); };
    const mounted = mount(dom, targetPlugin, noDiscovery);
    const verifyPath = dom.window.document.querySelector(".obe-v3-backup-verify-path") as HTMLInputElement;
    const verifyButton = dom.window.document.querySelector(".obe-v3-backup-verify") as HTMLButtonElement;
    const stagedPath = dom.window.document.querySelector(".obe-v3-restore-staged-path") as HTMLInputElement;
    const verifyStageButton = dom.window.document.querySelector(".obe-v3-restore-verify") as HTMLButtonElement;
    expect(verifyButton.disabled).toBe(true);
    expect(verifyStageButton.disabled).toBe(true);

    verifyPath.value = backupRoot;
    verifyPath.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    expect(verifyButton.disabled).toBe(false);
    stagedPath.value = "ob-ebook-staging-restore-11111111-2222-3333-4444-555555555555";
    stagedPath.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(verifyStageButton.disabled).toBe(false);
    mounted.dispose();
    dom.window.close();
  });

  it("restores a non-default one-book range and disambiguates duplicate book titles without a new lookup", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const targetPlugin = plugin() as ReturnType<typeof plugin> & { _v3RuntimeState?: object };
    targetPlugin.settings.v3DataEnabled = true;
    targetPlugin._v3RuntimeState = {
      enabled: true,
      application: {
        readerDataService: {
          createBackup: async () => { throw new Error("This test must not create a package"); },
          inspectBackup: async () => { throw new Error("This test must not inspect a package"); },
          listBooks: async (context: { operationId: string }) => ({
            ok: true,
            operationId: context.operationId,
            value: [
              { bookId: "book_one", metadata: { title: "Same title" } },
              { bookId: "book_two", metadata: { title: "Same title" } },
            ],
          }),
        },
      },
    };
    const noDiscovery = async () => { throw new Error("Discovery is user-triggered only"); };
    const first = mount(dom, targetPlugin, noDiscovery);
    const profile = dom.window.document.querySelector(".obe-v3-backup-profile") as HTMLSelectElement;
    profile.value = "workspace";
    profile.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    const scope = dom.window.document.querySelector(".obe-v3-backup-scope") as HTMLSelectElement;
    scope.value = "book";
    scope.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await settle();
    expect(getBackupRestoreTaskState(targetPlugin).lastResult?.request).toMatchObject({ profile: "workspace", scope: "book" });
    const bookSelect = dom.window.document.querySelector(".obe-v3-backup-book") as HTMLSelectElement;
    expect(Array.from(bookSelect.options).some((option) => option.value === "book_one" && option.textContent === "Same title (book_one)")).toBe(true);
    bookSelect.value = "book_one";
    bookSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    first.dispose();
    dom.window.document.body.replaceChildren();
    const second = mount(dom, targetPlugin, noDiscovery);
    expect((dom.window.document.querySelector(".obe-v3-backup-profile") as HTMLSelectElement).value).toBe("workspace");
    expect((dom.window.document.querySelector(".obe-v3-backup-scope") as HTMLSelectElement).value).toBe("book");
    expect((dom.window.document.querySelector(".obe-v3-backup-book") as HTMLSelectElement).value).toBe("book_one");
    expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Book list loaded");
    second.dispose();
    dom.window.close();
  });

  it("gives each backup subscriber a separate snapshot without taking ownership of the task", async () => {
    const dom = new JSDOM("<!doctype html><body></body>"), targetPlugin = plugin();
    const pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const mounted = mount(dom, targetPlugin, async (_vault: unknown, context: { signal: AbortSignal }) => {
      signal = context.signal;
      return pending.promise;
    });
    type Snapshot = ReturnType<typeof getBackupRestoreTaskState>;
    const corruptFirstSnapshot = vi.fn((snapshot: Snapshot) => {
      if (snapshot.operation) snapshot.operation.status = "stopping";
    });
    const observeSecondSnapshot = vi.fn((_snapshot: Snapshot) => {});
    const unsubscribeFirst = subscribeBackupRestoreTaskState(targetPlugin, corruptFirstSnapshot);
    const unsubscribeSecond = subscribeBackupRestoreTaskState(targetPlugin, observeSecondSnapshot);
    try {
      (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
      await settle();
      expect(observeSecondSnapshot.mock.lastCall?.[0].operation?.status).toBe("running");
      expect(getBackupRestoreTaskState(targetPlugin).operation?.status).toBe("running");
      expect(signal?.aborted).toBe(false);
      unsubscribeFirst();
      const firstCallCount = corruptFirstSnapshot.mock.calls.length;
      pending.resolve(discoveryResult());
      await settle();
      expect(corruptFirstSnapshot).toHaveBeenCalledTimes(firstCallCount);
      expect(observeSecondSnapshot.mock.lastCall?.[0]).toMatchObject({ operation: null, lastResult: { kind: "discover", outcome: "completed" } });
      expect(signal?.aborted).toBe(false);
    } finally { unsubscribeFirst(); unsubscribeSecond(); mounted.dispose(); dom.window.close(); }
  });

  it("lets a queued backup task settle with its own aborted signal after plugin unload", async () => {
    const dom = new JSDOM("<!doctype html><body></body>"), targetPlugin = plugin();
    const pending = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const queue: Array<() => Promise<void>> = [];
    const discover = vi.fn(async (_vault: unknown, context: { signal: AbortSignal }) => {
      signal = context.signal;
      return pending.promise;
    });
    const mounted = mount(dom, targetPlugin, discover, { runAction: (action: () => Promise<void>) => queue.push(action) });
    const listener = vi.fn();
    const unsubscribe = subscribeBackupRestoreTaskState(targetPlugin, listener);
    try {
      (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
      expect(queue).toHaveLength(1);
      expect(getBackupRestoreTaskState(targetPlugin).operation?.status).toBe("running");
      expect(discover).not.toHaveBeenCalled();
      targetPlugin._dataDisposed = true;
      disposeBackupRestoreTaskState(targetPlugin);
      expect(listener.mock.lastCall?.[0].operation?.status).toBe("stopping");
      const observed = listener.mock.calls.length;
      const settled = queue[0]!();
      expect(discover).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(true);
      pending.resolve(discoveryResult());
      await settled;
      expect(getBackupRestoreTaskState(targetPlugin)).toMatchObject({ operation: null, lastResult: { kind: "discover", outcome: "completed" } });
      expect(listener).toHaveBeenCalledTimes(observed);
    } finally { unsubscribe(); mounted.dispose(); dom.window.close(); }
  });

  it.each([false, true])("re-reads the exact original restore intent before continuation (changed=%s)", async changed => {
    const f = await activationFixture(), doc = f.dom.window.document;
    const root = "ob-ebook-restore-activation-33333333-3333-4333-8333-333333333333";
    const path = `${root}/activation.json`;
    const digest = f.verified.manifestSha256;
    const intent = { version: 3, stageRoot: f.root, manifestSha256: digest };
    const writeFixture = (manifestSha256: string) => {
      f.vault.files.set(path, new TextEncoder().encode(JSON.stringify({ ...intent, manifestSha256 })));
    };
    writeFixture(digest);
    const record = { root, stageRoot: f.root, status: "pending", continuable: true, manifestSha256: digest };
    const inspection = { blocked: true, records: [record] };
    const inspect = vi.fn(async (context: { operationId: string }) => okResult(context.operationId, inspection));
    const settleOriginal = vi.fn(), continueOriginal = vi.fn(async (_request: unknown, context: { operationId: string }) =>
      okResult(context.operationId, { ...f.verified, kind: "restore-activated", root: "ob-ebook", stageRoot: f.root,
        evidenceRoot: root, workspaceId: f.verified.manifest.workspaceId, activated: true, identityPolicy: "preserve", runtimeReady: false }));
    Object.assign(f.targetPlugin, { _v3RestoreActivationInspection: inspection, _inspectV3RestoreActivations: inspect,
      _settleV3RestoreActivationFromSettings: settleOriginal, _continueV3RestoreActivationFromSettings: continueOriginal });
    f.mounted.dispose();
    doc.body.replaceChildren();
    const mounted = mount(f.dom, f.targetPlugin, f.noDiscovery, { vaultAdapter: () => f.vault });
    try {
      const readStart = f.vault.calls.length;
      doc.querySelector<HTMLButtonElement>(".obe-v3-restore-original-inspect")!.click();
      await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "restore-original-preview");
      expect(inspect).toHaveBeenCalledOnce();
      const confirm = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-original-confirm")!;
      expect(confirm.disabled).toBe(false);
      expect(continueOriginal).not.toHaveBeenCalled();
      if (changed) writeFixture(digest[0] === "a" ? "b".repeat(64) : "a".repeat(64));
      confirm.click();
      await waitFor(() => getBackupRestoreTaskState(f.targetPlugin).lastResult?.kind === "continue-restore");
      if (changed) {
        expect(continueOriginal).not.toHaveBeenCalled();
        expect(getBackupRestoreTaskState(f.targetPlugin).lastResult?.outcome).toBe("failed");
      } else {
        expect(continueOriginal).toHaveBeenCalledOnce();
        expect(continueOriginal.mock.calls[0]?.[0]).toEqual({ root, manifestSha256: digest });
      }
      expect(f.vault.calls.slice(readStart).filter(call => call.method === "read" && call.path === path)).toHaveLength(2);
      expect(settleOriginal).not.toHaveBeenCalled();
      expect(f.activate).not.toHaveBeenCalled();
    } finally { mounted.dispose(); f.service.dispose?.(); f.dom.window.close(); }
  });
});

describe("backup view navigation", () => {
  it.each([false, true])("keeps IME Escape and restores only owned maintenance focus (outside=%s)", outside => {
    const dom = new JSDOM("<!doctype html><body><button id=outside>Outside</button></body>");
    const doc = dom.window.document;
    const discover = vi.fn(async () => discoveryResult());
    const close = vi.fn();
    const p = plugin();
    const mounted = mount(dom, p, discover, { presentation: "embedded", onClose: close });
    try {
      const workflow = doc.querySelector<HTMLElement>(".obe-v3-backup-workflows")!;
      const backup = workflow.querySelector<HTMLButtonElement>(".obe-v3-workflow-backup")!;
      const restore = workflow.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!;
      const keyboard = (target: Element, key: string) => {
        const event = new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event;
      };
      expect(keyboard(workflow, "End").defaultPrevented).toBe(true);
      expect(restore.getAttribute("aria-selected")).toBe("true");
      expect(doc.activeElement).toBe(restore);
      expect(keyboard(restore, "ArrowLeft").defaultPrevented).toBe(true);
      expect(backup.getAttribute("aria-selected")).toBe("true");
      expect(doc.activeElement).toBe(backup);
      keyboard(workflow, "End");
      const root = doc.querySelector<HTMLElement>(".obe-v3-backup-restore")!;
      const diagnostics = root.querySelector<HTMLDetailsElement>(".obe-v3-restore-card > details.obe-v3-backup-technical-details")!;
      const entry = diagnostics.querySelector<HTMLButtonElement>("button")!;
      entry.click();
      expect(root.dataset.obeBackupScreen).toBe("maintenance");
      const check = root.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-check")!;
      check.focus();
      check.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
      expect(keyboard(check, "Escape").defaultPrevented).toBe(false);
      expect(root.dataset.obeBackupScreen).toBe("maintenance");
      expect(close).not.toHaveBeenCalled();
      check.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true }));
      const focused = outside ? doc.querySelector<HTMLButtonElement>("#outside")! : check;
      focused.focus();
      expect(doc.activeElement).toBe(focused);
      expect(keyboard(check, "Escape").defaultPrevented).toBe(true);
      expect(root.dataset.obeBackupScreen).toBe("source");
      expect(doc.activeElement === (outside ? focused : entry)).toBe(true);
      expect(diagnostics.open).toBe(!outside);
      expect(close).not.toHaveBeenCalled();
      expect(keyboard(restore, "Escape").defaultPrevented).toBe(true);
      expect(close).toHaveBeenCalledExactlyOnceWith(true);
      expect(discover).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(p).operation).toBeNull();
    } finally { mounted.dispose(); dom.window.close(); }
  });
});

describe("backup ZIP delivery ownership", () => {
  it("does not write to a chosen ZIP after the captured workspace changes", async () => {
    const f = await preparedRestore();
    f.mounted.dispose();
    const doc = f.dom.window.document;
    doc.body.replaceChildren();
    const chosen = deferred<void>();
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" }, _v3WorkspaceId: f.backup.manifest.workspaceId,
      _v3RuntimeState: { enabled: true, application: { readerDataService: f.service } } });
    const target = memoryBackupFileTarget("selected.zip");
    const chooseBackupFileTarget = vi.fn(async () => { await chosen.promise; return target; });
    const mounted = mount(f.dom, p, f.noDiscovery, { chooseBackupFileTarget });
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      expect(chooseBackupFileTarget).toHaveBeenCalledOnce();
      p._v3WorkspaceId = "new-workspace";
      chosen.resolve();
      await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === "create");
      expect(target.write).not.toHaveBeenCalled();
      expect(target.finish).not.toHaveBeenCalled();
      expect(target.release).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(p).lastResult?.outcome).toBe("failed");
    } finally { chosen.resolve(); mounted.dispose(); disposeBackupRestoreTaskState(p); f.dom.window.close(); }
  });

  it.each([false, true])("does not borrow a later input to share the ZIP (interrupted=%s)", async interrupted => {
    const f = await preparedRestore();
    f.mounted.dispose();
    const doc = f.dom.window.document;
    doc.body.replaceChildren();
    const ready = deferred<void>();
    const workspaceId = f.backup.manifest.workspaceId;
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" }, _v3WorkspaceId: workspaceId,
      _v3RuntimeState: { enabled: true, application: { readerDataService: f.service } } });
    const target = memoryBackupFileTarget("handoff.zip", { kind: "system-share", FileType: f.dom.window.File as unknown as typeof File });
    Object.defineProperty(f.dom.window.navigator, "userActivation", { value: { isActive: true } });
    const chooseBackupFileTarget = vi.fn(async () => { await ready.promise; return target; });
    const mounted = mount(f.dom, p, f.noDiscovery, { chooseBackupFileTarget, getBackupFileTargetCapability: () => "system-share" });
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      expect(chooseBackupFileTarget).toHaveBeenCalledOnce();
      // The browser's activation remains true; this input belongs to a different gesture.
      if (interrupted) doc.body.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { bubbles: true, key: "x" }));
      ready.resolve();
      await waitFor(() => getBackupRestoreTaskState(p).lastBusinessResult?.kind === "create");
      if (interrupted) {
        expect(target.share).not.toHaveBeenCalled();
        doc.querySelector<HTMLButtonElement>(".obe-v3-backup-delivery .obe-v3-backup-save-file")!.click();
      }
      expect(target.share).toHaveBeenCalledOnce();
      expect(target.finish).toHaveBeenCalledOnce();
      expect(chooseBackupFileTarget).toHaveBeenCalledOnce();
      await waitFor(() => (getBackupRestoreTaskState(p).lastBusinessResult?.result as { delivery?: string } | undefined)?.delivery === "shared");
    } finally { ready.resolve(); mounted.dispose(); disposeBackupRestoreTaskState(p); f.dom.window.close(); }
  });

  it("resumes a prepared ZIP only in the matching Book view without generating it again", async () => {
    const f = await preparedRestore();
    f.mounted.dispose();
    const doc = f.dom.window.document;
    const books = await f.service.listBooks({ operationId: "delivery-books", generation: 0, signal: new AbortController().signal });
    if (!books.ok || books.value.length !== 1) throw new Error("Expected the one prepared book");
    const { bookId } = books.value[0]!;
    if (typeof bookId !== "string") throw new Error("Invalid prepared book identity");
    const workspaceId = f.backup.manifest.workspaceId;
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" }, _v3WorkspaceId: workspaceId,
      _v3RuntimeState: { enabled: true, application: { readerDataService: f.service } } });
    const target = memoryBackupFileTarget("prepared.zip", { kind: "system-share", FileType: f.dom.window.File as unknown as typeof File });
    const chooseBackupFileTarget = vi.fn(async () => target);
    const openBook = (id: string) => {
      doc.body.replaceChildren();
      return mount(f.dom, p, f.noDiscovery, { backupBook: { bookId: id, title: "Recovery UI book", workspaceId },
        chooseBackupFileTarget, getBackupFileTargetCapability: () => "system-share" });
    };
    const inline = () => doc.querySelector<HTMLButtonElement>(".obe-v3-backup-delivery .obe-v3-backup-save-file");
    let mounted = openBook(bookId);
    try {
      const launch = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!;
      expect(launch.disabled).toBe(false);
      launch.click();
      await waitFor(() => Boolean(inline()));
      expect(target.finish).toHaveBeenCalledOnce();
      expect(target.share).not.toHaveBeenCalled();
      const bytes = target.bytes();
      const readyButton = inline()!;
      mounted.dispose();
      mounted = openBook("delivery-other-book");
      expect(inline() === null).toBe(true);
      readyButton.click();
      expect(target.share).not.toHaveBeenCalled();
      mounted.dispose();
      mounted = openBook(bookId);
      const resumed = inline();
      expect(Boolean(resumed)).toBe(true);
      resumed!.click();
      expect(target.share).toHaveBeenCalledOnce();
      expect(chooseBackupFileTarget).toHaveBeenCalledOnce();
      expect(target.finish).toHaveBeenCalledOnce();
      expect(target.bytes()).toEqual(bytes);
      await waitFor(() => (getBackupRestoreTaskState(p).lastBusinessResult?.result as { delivery?: string } | undefined)?.delivery === "shared");
    } finally { mounted.dispose(); disposeBackupRestoreTaskState(p); f.dom.window.close(); }
  });
});

describe("backup archive file port", () => {
  it("uses the selected file realm for range reads and skips a pre-cancelled read", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    try {
      const file = new dom.window.File([Uint8Array.of(17, 23, 31, 47)], "backup.zip");
      const slice = vi.spyOn(file, "slice");
      const source = archiveFileSource(file, dom.window);
      expect(source.size).toBe(4);
      const getContext = (controller: AbortController, operationId: string) => ({ operationId, generation: 0, signal: controller.signal });
      const cancelled = new AbortController(); cancelled.abort();
      expect(await source.read(1, 2, getContext(cancelled, "cancelled-range"))).toMatchObject({
        ok: false, operationId: "cancelled-range", error: { code: "cancelled" },
      });
      expect(slice).not.toHaveBeenCalled();
      const active = new AbortController();
      const range = await source.read(1, 2, getContext(active, "picked-range"));
      expect(range).toMatchObject({ ok: true, operationId: "picked-range", value: Uint8Array.of(23, 31) });
      expect(slice).toHaveBeenCalledExactlyOnceWith(1, 3);
      if (range.ok) range.value[0] = 99;
      expect(await source.read(1, 2, getContext(active, "rechecked-range"))).toMatchObject({ ok: true, value: Uint8Array.of(23, 31) });
    } finally { dom.window.close(); }
  });
});

describe("backup asset batch settlement", () => {
  it("preserves a late publication receipt after Stop and does not dispatch the next book", async () => {
    const f = await preparedRestore("full", true);
    f.mounted.dispose();
    const doc = f.dom.window.document;
    doc.body.replaceChildren();
    const workspaceId = f.backup.manifest.workspaceId;
    const release = deferred<void>();
    const resetReads = new Map<string, number>();
    const inspect = vi.fn(async (request: { root: string; bookId: string; readingStatePolicy?: "from-backup" }, ctx: { operationId: string }) => {
      const position = request.readingStatePolicy === "from-backup";
      if (!position) resetReads.set(request.bookId, 1 + (resetReads.get(request.bookId) ?? 0));
      return okResult(ctx.operationId, { root: request.root, bookId: request.bookId, status: "new",
        token: (position ? "c" : resetReads.get(request.bookId) === 1 ? "a" : "b").repeat(64),
        manifestSha256: f.backup.manifestSha256, association: "proven", sourceMissing: false, reasons: [],
        ...(position ? { readingStatePolicy: "from-backup", savedPosition: "not-saved" } : {}) });
    });
    const writeBook = vi.fn(async (request: { bookId: string; token: string }, ctx: { operationId: string; signal: AbortSignal }) => {
      await release.promise;
      return okResult(ctx.operationId, { kind: "asset-import", bookId: request.bookId,
        status: "published", sourceMissing: false, association: "proven", reasons: [] });
    });
    const refresh = vi.fn(async () => true);
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" }, _v3WorkspaceId: workspaceId,
      _v3ExpectedWorkspaceId: workspaceId, _v3RuntimeState: { enabled: true, application: { readerDataService: f.service } },
      _inspectV3BookAssetsFromSettings: inspect, _canImportV3BookAssetsFromSettings: () => true,
      _importV3BookAssetsFromSettings: writeBook, _refreshV3AssetImportViews: refresh });
    const mounted = mount(f.dom, p, f.noDiscovery, { vaultAdapter: () => f.vault });
    try {
      const button = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!;
      button(".obe-v3-workflow-restore").click();
      const path = doc.querySelector<HTMLInputElement>(".obe-v3-restore-backup-path")!;
      path.value = f.backup.root;
      path.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      button(".obe-v3-restore-manual-preview").click();
      const boxes = () => Array.from(doc.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"));
      await waitFor(() => boxes().length === 2 && boxes().every(box => !box.disabled));
      const [first, second] = boxes().map(box => box.value);
      button(".obe-v3-asset-import-select-all").click();
      const primary = button(".obe-v3-backup-primary");
      expect(primary.disabled).toBe(false);
      primary.click();
      await waitFor(() => writeBook.mock.calls.length === 1);
      expect(writeBook.mock.calls[0]![0]).toMatchObject({ bookId: first, token: "b".repeat(64) });
      expect(primary.disabled).toBe(true);
      expect(primary.getAttribute("aria-busy")).toBe("true");
      button(".obe-v3-backup-stop").click();
      expect(writeBook.mock.calls[0]![1].signal.aborted).toBe(true);
      release.resolve();
      await waitFor(() => getBackupRestoreTaskState(p).lastBusinessResult?.kind === "asset-import");
      expect(getBackupRestoreTaskState(p).lastBusinessResult).toMatchObject({ kind: "asset-import", outcome: "partial",
        result: { books: [{ bookId: first, status: "published" }, { bookId: second, status: "unprocessed" }] } });
      expect(writeBook).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledExactlyOnceWith(workspaceId);
    } finally { release.resolve(); mounted.dispose(); disposeBackupRestoreTaskState(p); f.dom.window.close(); }
  });
});

describe("backup catalog read ownership", () => {
  it("retires catalog evidence if the live runtime changes during the final read", async () => {
    const f = await preparedRestore();
    f.mounted.dispose();
    const doc = f.dom.window.document;
    doc.body.replaceChildren();
    const workspaceId = f.backup.manifest.workspaceId;
    const hold = deferred<void>();
    const inspect = vi.fn(async (request: { root: string; bookId: string }, ctx: { operationId: string }) => {
      await hold.promise;
      return okResult(ctx.operationId, { root: request.root, bookId: request.bookId, status: "candidate", token: "a".repeat(64),
        manifestSha256: f.backup.manifestSha256, sourceMissing: false, association: "unproven", reasons: ["Synthetic review"] });
    });
    const writeAsset = vi.fn();
    const p = Object.assign(plugin(), { settings: { v3DataEnabled: true, language: "en" }, _v3WorkspaceId: workspaceId,
      _v3ExpectedWorkspaceId: workspaceId, _v3RuntimeState: { enabled: true, application: { readerDataService: f.service } },
      _inspectV3BookAssetsFromSettings: inspect, _canImportV3BookAssetsFromSettings: () => true,
      _importV3BookAssetsFromSettings: writeAsset });
    const writeCount = () => f.vault.calls.filter(call => ["create", "mkdir", "write", "rename", "delete", "remove"].includes(call.method)).length;
    const before = writeCount();
    const mounted = mount(f.dom, p, f.noDiscovery, { vaultAdapter: () => f.vault });
    try {
      doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const path = doc.querySelector<HTMLInputElement>(".obe-v3-restore-backup-path")!;
      path.value = f.backup.root;
      path.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      doc.querySelector<HTMLButtonElement>(".obe-v3-restore-manual-preview")!.click();
      await waitFor(() => inspect.mock.calls.length === 1);
      expect(getBackupRestoreTaskState(p).operation?.kind).toBe("asset-books");
      p._v3RuntimeState = { ...p._v3RuntimeState };
      hold.resolve();
      await waitFor(() => getBackupRestoreTaskState(p).operation === null);
      expect(getBackupRestoreTaskState(p).lastResult).toMatchObject({ kind: "asset-books", outcome: "failed" });
      expect(doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
      expect(inspect).toHaveBeenCalledOnce();
      expect(writeAsset).not.toHaveBeenCalled();
      expect(writeCount()).toBe(before);
    } finally { hold.resolve(); mounted.dispose(); disposeBackupRestoreTaskState(p); f.dom.window.close(); }
  });

  it("waits for the read-only restore inspection before discovering backup metadata", async () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const checked = deferred<void>();
    const discovery = vi.fn(async () => discoveryResult());
    const p = Object.assign(plugin(), { _v3RestoreActivationInspection: { blocked: false, records: [] } });
    const inspect = vi.fn(async function(this: typeof p, context: { operationId: string }, onProgress: unknown, scanOnly: boolean) {
      expect(this).toBe(p);
      expect(onProgress).toBeUndefined();
      expect(scanOnly).toBe(true);
      await checked.promise;
      return okResult(context.operationId, p._v3RestoreActivationInspection);
    });
    Object.assign(p, { _inspectV3RestoreActivations: inspect });
    const mounted = mount(dom, p, discovery);
    try {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click();
      await waitFor(() => inspect.mock.calls.length === 1);
      expect(discovery).not.toHaveBeenCalled();
      checked.resolve();
      await waitFor(() => getBackupRestoreTaskState(p).lastResult?.kind === "discover");
      expect(discovery).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(p).lastResult?.outcome).toBe("completed");
    } finally { checked.resolve(); mounted.dispose(); dom.window.close(); }
  });
});
