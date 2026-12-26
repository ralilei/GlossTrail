import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { okResult } from "../src/data/contracts";
import { V3_ARTIFACTS } from "../src/data/v3-paths";

const workspaceId = "11111111-2222-4333-8444-555555555555";
const otherWorkspaceId = "99999999-2222-4333-8444-555555555555";
const root = `${V3_ARTIFACTS}/ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174099`;
const otherRoot = `${V3_ARTIFACTS}/ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174088`;
const previewId = "123e4567-e89b-12d3-a456-426614174077";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw Error("Timed out waiting for completed-import cleanup UI task");
}

async function waitTask(plugin: any, kind: string): Promise<void> {
  await waitFor(() => getBackupRestoreTaskState(plugin).operation === null
    && getBackupRestoreTaskState(plugin).lastResult?.kind === kind);
}

function fixture() {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://p1-cleanup-ui.test/" });
  const list = vi.fn(async context => okResult(context.operationId, [
    { root, kind: "completed", bookId: "cleanup_book_one" }, { root: otherRoot, kind: "empty" },
  ]));
  const previewPending = deferred<unknown>();
  const cleanupPending = deferred<unknown>();
  const preview = vi.fn(async (_root: string, context: any) => previewPending.promise.then(value => value ?? okResult(context.operationId,
    { root, kind: "completed", previewId })));
  const cleanup = vi.fn(async (_previewId: string, _context: any) => cleanupPending.promise);
  const service: any = { listCompletedAssetImportCleanup: list, previewCompletedAssetImportCleanup: preview,
    cleanupCompletedAssetImport: cleanup };
  const plugin: any = {
    app: { vault: {}, plugins: { plugins: {} } }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service } },
    _canImportV3BookAssetsFromSettings: vi.fn(() => true),
    _inspectV3BookAssetsFromSettings: vi.fn(), _importV3BookAssetsFromSettings: vi.fn(),
    _refreshV3AssetImportViews: vi.fn(), _openV3AssetImportNote: vi.fn(), openLibrary: vi.fn(),
    _v3BackupRestoreDialog: { close: vi.fn() },
  };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  const discover = vi.fn(async context => okResult(context.operationId, []));
  const deps = {
    createContext: (operationId: string, signal: AbortSignal) => ({ operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); },
    vaultAdapter: () => ({} as never), discoverBackups: discover,
  };
  let mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, deps);
  // Maintenance is a global route; no new restore intent or backup source is needed.
  dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
  return { dom, plugin, service, list, preview, cleanup, discover, previewPending, cleanupPending,
    remount() { mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, deps); },
    close() { mounted.dispose(); disposeBackupRestoreTaskState(plugin); dom.window.close(); } };
}

async function listRoots(f: ReturnType<typeof fixture>): Promise<void> {
  const check = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-check");
  expect(check).not.toBeNull();
  expect(f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")?.value).toBe("");
  check!.click(); await waitTask(f.plugin, "asset-cleanup-list");
}

async function inspectRoot(f: ReturnType<typeof fixture>, selectedRoot = root): Promise<void> {
  const row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-cleanup-root="${selectedRoot}"]`);
  expect(row).not.toBeNull();
  row!.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-inspect")!.click();
  await waitFor(() => f.preview.mock.calls.some(call => call[0] === selectedRoot));
}

describe("completed P1 process cleanup UI", () => {
  it("lists without a selected backup, previews before consent, preserves the one-shot task across remount, and reports retained without reimport", async () => {
    const f = fixture();
    try {
      await listRoots(f);
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.dom.window.document.querySelectorAll("[data-obe-asset-cleanup-root]")).toHaveLength(2);
      expect(f.dom.window.document.querySelector("[data-obe-asset-cleanup-root]")?.getAttribute("data-obe-asset-cleanup-root")).toBe(root);

      await inspectRoot(f);
      f.remount();
      expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("asset-cleanup-preview");
      expect(f.dom.window.document.querySelector(".obe-v3-backup-task-status")).not.toBeNull();
      f.previewPending.resolve(undefined);
      await waitTask(f.plugin, "asset-cleanup-preview");
      let row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-cleanup-root="${root}"]`)!;
      const consent = row.querySelector<HTMLInputElement>(".obe-v3-asset-cleanup-consent")!;
      const finish = row.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-finish")!;
      expect(f.preview).toHaveBeenCalledOnce();
      expect(f.preview.mock.calls[0]![0]).toBe(root);
      expect(row.querySelector(".obe-v3-cleanup-members-unavailable")?.textContent).toContain("Precise member information is unavailable");
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(finish.disabled).toBe(true);
      expect(JSON.stringify(getBackupRestoreTaskState(f.plugin))).not.toContain(previewId);

      consent.click(); expect(finish.disabled).toBe(false); finish.click();
      await waitFor(() => f.cleanup.mock.calls.length === 1);
      expect(f.cleanup.mock.calls[0]![0]).toBe(previewId);
      finish.click();
      expect(f.cleanup).toHaveBeenCalledOnce();
      f.remount();
      expect(getBackupRestoreTaskState(f.plugin).operation?.kind).toBe("asset-cleanup");
      expect(f.dom.window.document.querySelector(".obe-v3-asset-cleanup-finish")).toBeNull();
      expect(JSON.stringify(getBackupRestoreTaskState(f.plugin))).not.toContain(previewId);
      finish.click();
      expect(f.cleanup).toHaveBeenCalledOnce();
      const operationContext = f.cleanup.mock.calls[0]![1];
      f.cleanupPending.resolve(okResult(operationContext.operationId, { root, status: "retained", reason: "outside writer" }));
      await waitTask(f.plugin, "asset-cleanup");
      expect(getBackupRestoreTaskState(f.plugin).lastResult?.result).toMatchObject({ root, status: "retained" });
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toBeNull();
      expect(f.dom.window.document.body.textContent).toContain("Import process files retained");
      expect(f.dom.window.document.body.textContent).toContain("Books and notes were not changed");
      expect(f.plugin._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
      expect(f.cleanup).toHaveBeenCalledOnce();
      row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-cleanup-root="${otherRoot}"]`)!;
      expect(row).not.toBeNull();
    } finally { f.close(); }
  });

  it("shows display-only member conditions with textContent and submits only the original preview ID", async () => {
    const f = fixture();
    try {
      await listRoots(f); await inspectRoot(f);
      const operation = f.preview.mock.calls[0]![1];
      const path = `${root}/<img src=x onerror=alert(1)>`;
      const members = [
        { path, kind: "file", action: "remove", phase: "existing" },
        { path: `${root}/cleanup-complete.json`, kind: "file", action: "remove", phase: "cleanup-record" },
        { path: `${root}/candidate`, kind: "folder", action: "remove-if-empty", phase: "existing" },
      ];
      f.previewPending.resolve(okResult(operation.operationId, { root, kind: "completed", previewId, members }));
      await waitTask(f.plugin, "asset-cleanup-preview");
      const row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-cleanup-root="${root}"]`)!;
      expect(row.querySelectorAll(".obe-v3-cleanup-member")).toHaveLength(3);
      expect(row.querySelector(".obe-v3-cleanup-member-path")?.textContent).toBe(path);
      expect(row.querySelector("img")).toBeNull();
      expect(row.textContent).toContain("remove only if empty");
      expect(row.textContent).toContain("created during this cleanup, then retired");
      expect(JSON.stringify(getBackupRestoreTaskState(f.plugin))).not.toContain('"members"');
      expect(JSON.stringify(getBackupRestoreTaskState(f.plugin))).not.toContain(previewId);
      members[0]!.path = "ob-ebook/workspace/books/protected.json";
      row.querySelector<HTMLInputElement>(".obe-v3-asset-cleanup-consent")!.click();
      row.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-finish")!.click();
      await waitFor(() => f.cleanup.mock.calls.length === 1);
      expect(f.cleanup).toHaveBeenCalledWith(previewId, expect.objectContaining({ operationId: expect.any(String), signal: expect.any(AbortSignal) }));
      const context = f.cleanup.mock.calls[0]![1];
      f.cleanupPending.resolve(okResult(context.operationId, { root, status: "removed" }));
      await waitTask(f.plugin, "asset-cleanup");
      expect(f.cleanup).toHaveBeenCalledOnce();
      expect(f.plugin._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(["foreign-root", "wrong-action", "traversal", "prefix-sibling"] as const)("keeps files and refuses confirmation for %s display evidence", async failure => {
    const f = fixture();
    try {
      await listRoots(f); await inspectRoot(f);
      const operation = f.preview.mock.calls[0]![1];
      const member = failure === "foreign-root"
        ? { path: "ob-ebook/workspace/books/protected.json", kind: "file", action: "remove", phase: "existing" }
        : failure === "wrong-action"
          ? { path: `${root}/candidate`, kind: "folder", action: "remove", phase: "existing" }
          : { path: failure === "traversal" ? `${root}/../protected.json` : `${root}-sibling/intent.json`,
            kind: "file", action: "remove", phase: "existing" };
      f.previewPending.resolve(okResult(operation.operationId, { root, kind: "completed", previewId, members: [member] }));
      await waitTask(f.plugin, "asset-cleanup-preview");
      const row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-cleanup-root="${root}"]`)!;
      expect(row.querySelector(".obe-v3-cleanup-members-unavailable")?.textContent).toContain("Files kept");
      const consent = row.querySelector<HTMLInputElement>(".obe-v3-asset-cleanup-consent")!;
      const finish = row.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-finish")!;
      expect(consent.disabled).toBe(true); expect(finish.disabled).toBe(true);
      consent.checked = true; consent.dispatchEvent(new f.dom.window.Event("change")); finish.click();
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(f.plugin._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("keeps the previous business outcome while reporting retained cleanup as a separate maintenance result", async () => {
    const f = fixture();
    try {
      f.service.createBackup = vi.fn();
      f.service.inspectBackup = vi.fn(async (_request: unknown, operation: { operationId: string }) => okResult(operation.operationId,
        { profile: "full", canPackage: true, files: [], issues: [], counts: {} }));
      f.remount();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-back")!.click();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-backup")!.click();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-inspect")!.click();
      await waitTask(f.plugin, "inventory");
      const previous = getBackupRestoreTaskState(f.plugin).lastBusinessResult;
      expect(previous).toMatchObject({ kind: "inventory", outcome: "completed", result: { canPackage: true } });
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
      await listRoots(f); await inspectRoot(f); f.previewPending.resolve(undefined);
      await waitTask(f.plugin, "asset-cleanup-preview");
      f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-cleanup-consent")!.click();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-cleanup-finish")!.click();
      await waitFor(() => f.cleanup.mock.calls.length === 1);
      const context = f.cleanup.mock.calls[0]![1];
      f.cleanupPending.resolve(okResult(context.operationId, { root, status: "retained", reason: "outside writer" }));
      await waitTask(f.plugin, "asset-cleanup");
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toEqual(previous);
      expect(getBackupRestoreTaskState(f.plugin).lastResult).toMatchObject({ kind: "asset-cleanup", result: { status: "retained", reason: "outside writer" } });
      expect(f.dom.window.document.body.textContent).toContain("Saved data meets current package checks");
      expect(f.dom.window.document.body.textContent).toContain("Import process files retained");
      expect(f.service.createBackup).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(["service", "runtime", "workspace"] as const)("rejects confirmation after the captured %s changes", async change => {
    const f = fixture();
    try {
      await listRoots(f);
      await inspectRoot(f);
      f.previewPending.resolve(undefined);
      await waitTask(f.plugin, "asset-cleanup-preview");
      const finish = f.dom.window.document.querySelector<HTMLButtonElement>(`[data-obe-asset-cleanup-root="${root}"] .obe-v3-asset-cleanup-finish`)!;
      const consent = f.dom.window.document.querySelector<HTMLInputElement>(`[data-obe-asset-cleanup-root="${root}"] .obe-v3-asset-cleanup-consent`)!;
      consent.click(); expect(finish.disabled).toBe(false);
      if (change === "service") f.plugin._v3RuntimeState.application.readerDataService = { replacement: true };
      if (change === "runtime") f.plugin._v3RuntimeState = { enabled: true, application: { readerDataService: f.service } };
      if (change === "workspace") f.plugin._v3WorkspaceId = f.plugin._v3ExpectedWorkspaceId = otherWorkspaceId;
      finish.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull();
      expect(f.plugin._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.close(); }
  });
});
