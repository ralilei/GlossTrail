// @vitest-environment node
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import { BACKUP_STREAM_LIMITS, exportBackupArchive, exportBackupArchiveToTarget, importBackupArchive, importBackupArchiveSource } from "../src/data/backup-transfer";
import JSZip from "jszip";
import { memoryBackupFilePicker, memoryBackupFileTarget } from "./helpers/backup-file-target";
import { BackupFileTargetError, chooseBackupFileTarget, type BackupNativeFileDriver } from "../src/backup-file-target";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { activateStagedRestoreNew, inspectRestoreActivations, restoreBackupSourceNew, stageRestoreNew, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { isBackupSourceId, openBackupVaultSource, resolveBackupSource } from "../src/data/backup-source";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT, artifactRootForPath, isJsonStagingRoot } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const timestamp = "2026-10-29T12:00:00.000Z";
let backupIdSequence = 1;
const context = (signal = new AbortController().signal): OperationContext => ({
  operationId: crypto.randomUUID(), generation: 0, signal,
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function publication(): PublicationService {
  return {
    inspectBytes: async (_bytes: Uint8Array, format: "epub", operation: OperationContext) => okResult(operation.operationId, {
      title: "Synthetic UI test book", authors: ["Fixture author"], format,
    }),
  } as unknown as PublicationService;
}

const plugins = new Set<object>();
afterEach(() => { for (const plugin of plugins) disposeBackupRestoreTaskState(plugin); plugins.clear(); });
function makePlugin(v3DataEnabled = false) {
  const plugin = {
    app: { vault: {} },
    settings: { v3DataEnabled, language: "en" },
    _dataDisposed: false,
    _activateV3StagedRestoreFromSettings: async () => undefined,
    _restoreV3BackupSourceFromSettings: async () => undefined,
  } as any;
  plugins.add(plugin);
  return plugin;
}

function mount(dom: JSDOM, plugin: any, vault: G3MemoryVault, options: Record<string, unknown> = {}) {
  const dependencies = {
    createContext: (operationId: string, signal: AbortSignal) => ({ operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); },
    vaultAdapter: () => vault,
    restoreDependencies: { vault, publicationService: publication() },
    chooseBackupFileTarget: memoryBackupFilePicker().choose,
    ...options,
  };
  return mountBackupRestoreSettings(plugin, dom.window.document.body, dependencies as any);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the backup business workflow");
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function sourceBackup(title: string, profile: "full" | "workspace" = "full") {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((directory) => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId: `workspace-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    createdAt: "2026-10-29T00:00:00.000Z" })));
  const publicationService = publication();
  let fixtureClock = Date.parse(timestamp);
  const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault,
    publicationService, newBackupId: () => `11111111-1111-4111-8111-${String(backupIdSequence++).padStart(12, "0")}`,
    now: () => new Date(fixtureClock++).toISOString() });
  const initialized = await service.initialize(context());
  if (!initialized.ok) throw initialized.error;
  const imported = await service.importBook({ bytes: encoder.encode(`Synthetic source bytes for ${title}`), fileName: `${title}.epub` }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error("Could not create the UI backup fixture book");
  const backup = value(await service.createBackup!({ profile }, context()));
  const archive = value(await exportBackupArchive(vault, backup.root, context()));
  return { vault, service, backup, archive, publicationService };
}

function setFile(dom: JSDOM, fileName: string, bytes: Uint8Array, size = bytes.length, read = vi.fn(async () => Uint8Array.from(bytes).buffer)) {
  const input = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
  Object.defineProperty(input, "files", { configurable: true, value: [{ name: fileName, size,
    arrayBuffer: () => { throw new Error("The UI must not read the whole archive"); },
    slice: (start: number, end: number) => ({ arrayBuffer: async () => (await read()).slice(start, end) }),
  }] });
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  return read;
}

function taskResult(plugin: any, kind: string) {
  const state = getBackupRestoreTaskState(plugin);
  return state.lastResult?.kind === kind ? state.lastResult : state.lastBusinessResult?.kind === kind ? state.lastBusinessResult : null;
}
function completed(plugin: any, kind: string) {
  const result = taskResult(plugin, kind) as any;
  return result?.outcome === "completed";
}

function mutations(vault: G3MemoryVault) {
  return vault.calls.filter((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"].includes(call.method));
}

function byteSnapshot(vault: G3MemoryVault) {
  return [...vault.files].map(([path, bytes]) => [path, [...bytes]] as const).sort(([a], [b]) => a.localeCompare(b));
}
function copyCanonicalBackup(source: G3MemoryVault, target: G3MemoryVault, root: string, destination = root) {
  for (const path of [...source.dirs]) if (path === root || path.startsWith(`${root}/`)) target.dirs.add(destination + path.slice(root.length));
  for (const [path, bytes] of [...source.files]) if (path.startsWith(`${root}/`)) target.files.set(destination + path.slice(root.length), bytes.slice());
}

async function missingOriginalFixture(scope = "workspace") {
  const source = await sourceBackup("Missing original guidance"), dom = new JSDOM("<!doctype html><body></body>");
  const plugin = makePlugin(true);
  plugin._v3WorkspaceId = source.backup.manifest.workspaceId;
  plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
  const sourcePath = source.backup.manifest.files.find(file => file.kind === "source")!.path;
  const bookPath = source.backup.manifest.files.find(file => file.kind === "workspace")!.path;
  const bookId = bookPath.slice("workspace/books/".length, -".json".length);
  source.vault.files.delete(`ob-ebook/${sourcePath}`);
  const create = vi.spyOn(source.service, "saveBackupArchive"), inspect = vi.spyOn(source.service, "inspectBackup");
  const picker = memoryBackupFilePicker();
  let mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose });
  const doc = dom.window.document;
  if (scope === "book") {
    const select = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!;
    select.value = "book"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "books"
      && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
    const book = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-book")!;
    book.value = bookId; book.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  }
  const runCreate = async () => {
    doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
    await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "create"
      && getBackupRestoreTaskState(plugin).operation === null);
  };
  return { ...source, dom, doc, plugin, sourcePath, bookId, create, inspect, runCreate, picker,
    remount() { mounted.dispose(); doc.body.replaceChildren(); mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose }); },
    close() { mounted.dispose(); source.service.dispose?.(); dom.window.close(); } };
}

async function externalBackupFixture(title: string, options: Record<string, unknown> = {}) {
  const source = await sourceBackup(title), dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(true);
  plugin._v3WorkspaceId = source.backup.manifest.workspaceId;
  plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
  const picker = memoryBackupFilePicker(), before = byteSnapshot(source.vault), dirs = [...source.vault.dirs].sort(), writes = mutations(source.vault).length;
  const mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose, ...options });
  return { ...source, dom, plugin, picker, mounted, before, dirs, writes,
    async create() {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "create" && getBackupRestoreTaskState(plugin).operation === null);
      return getBackupRestoreTaskState(plugin).lastBusinessResult!;
    },
    unchanged() {
      expect(byteSnapshot(source.vault)).toEqual(before); expect([...source.vault.dirs].sort()).toEqual(dirs);
      expect(mutations(source.vault)).toHaveLength(writes);
    },
    close() { mounted.dispose(); source.service.dispose?.(); dom.window.close(); },
  };
}

function openZipSource(dom: JSDOM) {
  const doc = dom.window.document;
  const restore = doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!;
  if (restore.getAttribute("aria-selected") !== "true") restore.click();
  const picker = doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
  if (!picker.open) picker.querySelector("summary")!.click();
  const choose = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-import")!;
  expect(choose.disabled).toBe(false);
  choose.click();
}
async function importIntoSettings(dom: JSDOM, plugin: any, vault: G3MemoryVault, archive: Uint8Array, fileName = "backup.zip") {
  openZipSource(dom);
  setFile(dom, fileName, archive);
  await waitFor(() => completed(plugin, "import") && getBackupRestoreTaskState(plugin).operation === null);
  return taskResult(plugin, "import") as any;
}
async function clickRestoreImpact(dom: JSDOM) {
  const doc = dom.window.document;
  const restoreRun = doc.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
  expect(restoreRun.hidden).toBe(false);
  expect(restoreRun.disabled).toBe(false);
  expect(restoreRun.textContent).toBe("Restore entire reading library");
  restoreRun.click();

  const confirmationPanel = doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!;
  await waitFor(() => !confirmationPanel.hidden);
  const target = doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation .obe-v3-backup-code")!;
  const association = doc.querySelector<HTMLInputElement>(".obe-v3-restore-confirmation input[type=\"checkbox\"]")!;
  const primary = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
  expect(confirmationPanel.querySelector(".obe-v3-restore-confirm-fields")?.textContent).toContain("Target folder");
  expect(target.textContent).toBe(V3_ROOT);
  expect(association.checked).toBe(false);
  expect(primary.hidden).toBe(false);
  expect(primary.disabled).toBe(true);

  association.click();
  expect(association.checked).toBe(true);
  expect(primary.disabled).toBe(false);
  return primary;
}
async function checkRestoreImpact(dom: JSDOM, plugin: any) {
  await waitFor(() => {
    const state = getBackupRestoreTaskState(plugin), result = state.lastResult;
    return state.operation === null && result?.outcome === "completed"
      && ["preview", "import", "inspect-restore", "discover"].includes(result.kind);
  });
  return clickRestoreImpact(dom);
}

function folderAdapter(vault: G3MemoryVault, physicalRoot: string, selectedRoot: string) {
  const physical = (path: string) => path === selectedRoot ? physicalRoot : path.startsWith(`${selectedRoot}/`)
    ? physicalRoot + path.slice(selectedRoot.length) : "outside-selected-source";
  return {
    async stat(path: string) {
      const mapped = physical(path);
      return vault.dirs.has(mapped) ? { type: "folder" as const, size: 0, ctime: 0, mtime: 0 }
        : vault.files.has(mapped) ? { type: "file" as const, size: vault.files.get(mapped)!.length, ctime: 0, mtime: 0 } : null;
    },
    async list(path: string) {
      const mapped = physical(path), direct = (child: string) => child.startsWith(`${mapped}/`) && !child.slice(mapped.length + 1).includes("/");
      const selected = (child: string) => selectedRoot + child.slice(physicalRoot.length);
      return { files: [...vault.files.keys()].filter(direct).map(selected), folders: [...vault.dirs].filter(direct).map(selected) };
    },
    async readBinary(path: string) {
      const bytes = vault.files.get(physical(path));
      if (!bytes) throw new Error("missing selected folder member");
      return Uint8Array.from(bytes).buffer as ArrayBuffer;
    },
  };
}

describe("backup import and one-confirmation restore business flow", () => {
  it("saves and verifies an external ZIP without a new Vault backup, then restores the selected File", async () => {
    const source = await sourceBackup("Saved ZIP roundtrip"), sourceDom = new JSDOM("<!doctype html><body></body>");
    Object.defineProperty(sourceDom.window, "File", { value: globalThis.File });
    const sourcePlugin = makePlugin(true), picker = memoryBackupFilePicker();
    sourcePlugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const before = byteSnapshot(source.vault), beforeDirs = [...source.vault.dirs].sort(), writes = mutations(source.vault).length;
    const sourceMount = mount(sourceDom, sourcePlugin, source.vault, { chooseBackupFileTarget: picker.choose });
    const targetDom = new JSDOM("<!doctype html><body></body>"), targetPlugin = makePlugin(true), targetVault = new G3MemoryVault();
    const targetService = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(targetVault), vaultAdapter: targetVault,
      publicationService: source.publicationService });
    targetPlugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    targetPlugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext) => {
      const activated = value(await restoreBackupSourceNew({ vault: targetVault, publicationService: source.publicationService }, resolveBackupSource(request.root, targetPlugin)!, request.manifestSha256, operation));
      targetPlugin._v3RuntimeState = { enabled: true, application: { readerDataService: targetService } };
      return okResult(operation.operationId, { ...activated, runtimeReady: true });
    });
    const targetMount = mount(targetDom, targetPlugin, targetVault);
    try {
      (sourceDom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
      await waitFor(() => completed(sourcePlugin, "create") && getBackupRestoreTaskState(sourcePlugin).operation === null);
      const created = (getBackupRestoreTaskState(sourcePlugin).lastBusinessResult as any).result;
      expect(created.fileName).toMatch(/\.zip$/); expect(created.delivery).toBe("saved"); expect(created.root).toBe("");
      expect(picker.choose).toHaveBeenCalledOnce(); expect(picker.targets[0].finish).toHaveBeenCalledOnce();
      expect(picker.targets[0].release).toHaveBeenCalledOnce();
      expect(byteSnapshot(source.vault)).toEqual(before); expect([...source.vault.dirs].sort()).toEqual(beforeDirs);
      expect(mutations(source.vault)).toHaveLength(writes);
      expect(sourceDom.window.document.querySelector(".obe-v3-backup-export")).toBeNull();
      expect(sourceDom.window.document.querySelector(".obe-v3-backup-save-file")).toBeNull();
      openZipSource(targetDom);
      const input = targetDom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
      Object.defineProperty(input, "files", { value: [picker.targets[0].file()] });
      input.dispatchEvent(new targetDom.window.Event("change", { bubbles: true }));
      await waitFor(() => completed(targetPlugin, "import") && getBackupRestoreTaskState(targetPlugin).operation === null);
      const selected = (taskResult(targetPlugin, "import") as any).result;
      expect(selected.manifestSha256).toBe(created.manifestSha256);
      const confirm = await checkRestoreImpact(targetDom, targetPlugin);
      expect(targetDom.window.document.querySelector(".obe-v3-restore-confirm-row:nth-child(2) dd")?.textContent)
        .toBe("Books and reading data (recommended) · 1 book");
      confirm.click();
      await waitFor(() => completed(targetPlugin, "restore") && getBackupRestoreTaskState(targetPlugin).operation === null);
      expect(targetPlugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      for (const member of source.backup.manifest.files) expect(targetVault.files.get(`ob-ebook/${member.path}`)).toEqual(source.vault.files.get(`ob-ebook/${member.path}`));
    } finally {
      sourceMount.dispose(); targetMount.dispose(); source.service.dispose?.(); targetService.dispose?.(); sourceDom.window.close(); targetDom.window.close();
    }
  });

  it("auto-inspects a selected ZIP into the catalog while retaining its source result", async () => {
    const source = await sourceBackup("Automatic catalog"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true), workspaceId = source.backup.manifest.workspaceId;
    plugin._v3WorkspaceId = workspaceId;
    plugin._v3ExpectedWorkspaceId = workspaceId;
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    plugin._canImportV3BookAssetsFromSettings = vi.fn(() => true);
    const bookPath = source.backup.manifest.files.find(file => file.kind === "workspace"
      && /^workspace\/books\/[^/]+\.json$/.test(file.path))!.path;
    const bookId = bookPath.slice("workspace/books/".length, -".json".length);
    const inspect = plugin._inspectV3BookAssetsFromSettings = vi.fn(async (request: any, operation: OperationContext) =>
      okResult(operation.operationId, { ...request, status: "new", token: "b".repeat(64), manifestSha256: source.backup.manifestSha256,
        sourceMissing: false, association: "unproven", reasons: [] }));
    const importBook = plugin._importV3BookAssetsFromSettings = vi.fn();
    const list = vi.fn(async (_vault: unknown, root: string, operation: OperationContext) => okResult(operation.operationId, {
      root, manifestSha256: source.backup.manifestSha256, profile: "full", sourceWorkspaceId: workspaceId,
      books: [{ bookId, title: "Synthetic UI test book", hasNote: true }],
    }));
    const before = byteSnapshot(source.vault), beforeDirs = [...source.vault.dirs].sort(), writes = mutations(source.vault).length;
    const mounted = mount(dom, plugin, source.vault, { listAssetImportBooks: list });
    try {
      openZipSource(dom);
      expect(dom.window.document.querySelector(".obe-v3-backup-purpose")).toBeNull();
      expect(dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!.open).toBe(true);
      setFile(dom, "automatic-catalog.zip", source.archive.bytes);
      await waitFor(() => getBackupRestoreTaskState(plugin).operation === null
        && getBackupRestoreTaskState(plugin).lastResult?.kind === "import"
        && list.mock.calls.length === 1 && inspect.mock.calls.length > 0);

      const state = getBackupRestoreTaskState(plugin), selected = state.lastResult!.result as any;
      expect(selected).toMatchObject({ root: expect.stringMatching(/^backup-source-/),
        manifestSha256: source.backup.manifestSha256, directSource: true });
      expect(state.lastResult).toMatchObject({ kind: "import", outcome: "completed", request: { fileName: "automatic-catalog.zip" } });
      expect(state.lastBusinessResult).toBeNull();
      expect(list).toHaveBeenCalledOnce();
      expect(list.mock.calls[0]![1]).toBe(selected.root);
      expect(inspect).toHaveBeenCalled();
      expect(inspect.mock.calls[0]![0]).toMatchObject({ root: selected.root, bookId, workspaceId });
      expect(dom.window.document.querySelector<HTMLElement>(".obe-v3-asset-import-panel")!.hidden).toBe(false);
      expect(dom.window.document.querySelector<HTMLElement>(".obe-v3-backup-restore")!.dataset.obeBackupScreen).toBe("catalog");
      expect(dom.window.document.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!.checked).toBe(false);
      expect(importBook).not.toHaveBeenCalled();
      expect(byteSnapshot(source.vault)).toEqual(before);
      expect([...source.vault.dirs].sort()).toEqual(beforeDirs);
      expect(mutations(source.vault)).toHaveLength(writes);
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("warns about a possible empty output when Stop lands during exclusive native creation", async () => {
    const source = await sourceBackup("Stop during native creation"), dom = new JSDOM(), plugin = makePlugin(true);
    const opening = deferred<void>(), close = vi.fn(async () => {});
    const driver: BackupNativeFileDriver = {
      async showSaveDialog() { return { canceled: false, filePath: "synthetic-host/example.zip" }; },
      openExclusive: vi.fn(async () => {
        await opening.promise;
        const unexpected = async () => { throw new Error("no data calls on the cancelled output"); };
        return { write: unexpected, read: unexpected, stat: unexpected, close };
      }),
      openReadOnly: vi.fn(async () => { throw new Error("unexpected reopen"); }),
    };
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const before = byteSnapshot(source.vault), writes = mutations(source.vault).length;
    const mounted = mount(dom, plugin, source.vault, {
      chooseBackupFileTarget: (suggestedName: string, signal: AbortSignal) => chooseBackupFileTarget({
        view: dom.window as unknown as Window, desktopApp: true, suggestedName, signal,
        testLoaders: { loadNativeDriver: async () => driver },
      }),
    });
    try {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => vi.mocked(driver.openExclusive).mock.calls.length === 1);
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
      opening.resolve();
      await waitFor(() => getBackupRestoreTaskState(plugin).operation === null);
      expect(close).toHaveBeenCalledOnce();
      expect(driver.openReadOnly).not.toHaveBeenCalled();
      expect(byteSnapshot(source.vault)).toEqual(before);
      expect(mutations(source.vault)).toHaveLength(writes);
      expect(dom.window.document.body.textContent).toContain("may contain an incomplete file");
      expect(dom.window.document.body.textContent).not.toContain("before a destination was selected");
      expect(dom.window.document.body.textContent).not.toContain("synthetic-host");
    } finally { opening.resolve(); mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("withholds the saved receipt when the selected path changes after archive validation", async () => {
    const source = await sourceBackup("Final destination"), dom = new JSDOM(), plugin = makePlugin(true);
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const target = memoryBackupFileTarget("selected.zip");
    const confirm = vi.fn(async () => { throw new BackupFileTargetError("failed", "changed destination"); });
    const mounted = mount(dom, plugin, source.vault, {
      chooseBackupFileTarget: async () => ({ ...target, confirm }),
    });
    try {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => !!getBackupRestoreTaskState(plugin).lastBusinessResult);
      expect(confirm).toHaveBeenCalledOnce();
      expect(target.finish.mock.invocationCallOrder[0]).toBeLessThan(confirm.mock.invocationCallOrder[0]!);
      expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(target.release.mock.invocationCallOrder[0]!);
      expect(target.release).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome).toBe("partial");
      expect(dom.window.document.body.textContent).toContain("may contain an incomplete file");
      expect(dom.window.document.body.textContent).not.toContain("Backup saved and verified");
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("settles an in-flight external write after Stop without a Vault backup or replay on remount", async () => {
    const source = await sourceBackup("Stop external ZIP"), dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(true);
    const pending = deferred<void>(); let writing = false;
    const picker = memoryBackupFilePicker({ onWrite: async () => { writing = true; await pending.promise; } });
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    plugin._v3MaintenanceChanged = vi.fn();
    const before = byteSnapshot(source.vault), beforeDirs = [...source.vault.dirs].sort(), writes = mutations(source.vault).length;
    let mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose });
    try {
      (dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
      await waitFor(() => writing);
      expect(getBackupRestoreTaskState(plugin).operation?.phase).toBe("copying");
      expect(plugin._v3MaintenanceChanged).toHaveBeenLastCalledWith({ savingPaused: true, taskKind: "create" });
      (dom.window.document.querySelector(".obe-v3-backup-stop") as HTMLButtonElement).click();
      expect(picker.choose.mock.calls[0][1].aborted).toBe(true);
      expect(getBackupRestoreTaskState(plugin).operation?.status).toBe("stopping");
      expect(picker.targets[0].abort).not.toHaveBeenCalled();
      pending.resolve();
      await waitFor(() => getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome).toBe("partial");
      expect(picker.targets[0].abort).toHaveBeenCalledOnce(); expect(picker.targets[0].release).toHaveBeenCalledOnce();
      expect(picker.targets[0].finish).not.toHaveBeenCalled();
      expect(byteSnapshot(source.vault)).toEqual(before); expect([...source.vault.dirs].sort()).toEqual(beforeDirs);
      expect(mutations(source.vault)).toHaveLength(writes);
      expect(source.vault.files.has(`${source.backup.root}/backup-manifest.json`)).toBe(true);
      expect(dom.window.document.querySelector(".obe-v3-backup-save-file")).toBeNull();
      expect(dom.window.document.body.textContent).toContain("may contain an incomplete file");
      mounted.dispose(); dom.window.document.body.replaceChildren();
      mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose });
      expect(picker.choose).toHaveBeenCalledOnce(); expect(picker.targets[0].write).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome).toBe("partial");
    } finally { pending.resolve(); mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("imports a user-named Vault folder and keeps its verified source while another path is invalid", async () => {
    const source = await sourceBackup("Folder path UI"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(), vault = new G3MemoryVault(), selectedPath = "Backups/My copied backup";
    plugin.app.vault.adapter = folderAdapter(source.vault, source.backup.root, selectedPath);
    const mounted = mount(dom, plugin, vault);
    try {
      const picker = dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
      const more = Array.from(picker.querySelectorAll<HTMLDetailsElement>("details.obe-v3-backup-technical-details"))
        .find(details => details.querySelector("summary")?.textContent === "More source options")!;
      const sourceMode = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
      expect(picker.open).toBe(true);
      expect(more.open).toBe(false);
      more.querySelector("summary")!.click();
      expect(more.open).toBe(true);
      const directoryChoice = Array.from(more.querySelectorAll("button"))
        .find(button => button.textContent?.includes("Use a Vault-relative backup directory"))!;
      directoryChoice.click();
      const input = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
      const submit = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!;
      expect(sourceMode.value).toBe("directory");
      expect(input.closest("details")).toBe(more);
      expect(input.closest("details")).not.toBe(picker);
      expect((dom.window.document.querySelector(".obe-v3-backup-source-directory") as HTMLElement).hidden).toBe(false);
      expect((dom.window.document.querySelector(".obe-v3-backup-source-zip") as HTMLElement).hidden).toBe(true);
      expect(submit.disabled).toBe(true);
      input.value = selectedPath; input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); submit.click();
      await waitFor(() => completed(plugin, "import"));
      const result = (taskResult(plugin, "import") as any).result;
      expect((dom.window.document.querySelector(".obe-v3-backup-choices") as HTMLSelectElement).value).toBe(result.root);
      expect(isBackupSourceId(result.root)).toBe(true);
      expect(mutations(vault)).toHaveLength(0);
      expect(result.manifestSha256).toBe(source.backup.manifestSha256);
      const sourceResult = getBackupRestoreTaskState(plugin).lastResult;
      expect(sourceResult).toMatchObject({ kind: "import", outcome: "completed", request: { folderPath: selectedPath },
        result: { root: result.root, manifestSha256: result.manifestSha256, directSource: true } });
      expect(resolveBackupSource(result.root, plugin)?.location).toEqual({ kind: "vault-directory", path: selectedPath });
      input.value = ".trash/not-a-backup"; input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      expect(submit.disabled).toBe(true);
      expect(resolveBackupSource(result.root, plugin)?.location).toEqual({ kind: "vault-directory", path: selectedPath });
      expect(getBackupRestoreTaskState(plugin).lastResult).toEqual(sourceResult);
      expect(getBackupRestoreTaskState(plugin).operation).toBeNull();
      expect(source.vault.files.get(`${source.backup.root}/backup-manifest.json`)).toBeDefined();
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });
  it("retains a complete Vault package only after the explicit advanced retention action", async () => {
    const source = await sourceBackup("Explicit retention"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(), vault = new G3MemoryVault(), mounted = mount(dom, plugin, vault);
    try {
      const selected = await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const sourceId = selected.result.root;
      expect(isBackupSourceId(sourceId)).toBe(true); expect(mutations(vault)).toHaveLength(0);
      const retain = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-source-retain")!;
      expect(retain.hidden).toBe(false); expect(retain.disabled).toBe(false); retain.click();
      await waitFor(() => completed(plugin, "import") && getBackupRestoreTaskState(plugin).operation === null);
      const retained = taskResult(plugin, "import") as any;
      expect(retained.request).toMatchObject({ sourceId, retainInVault: true });
      const root = (retained.result as any).root as string;
      expect(root).toMatch(/^GlossTrail-backup-/); expect(vault.dirs.has("ob-ebook")).toBe(false);
      for (const file of [...source.backup.manifest.files, { path: "backup-manifest.json" }]) {
        expect(vault.files.get(`${root}/${file.path}`)).toEqual(source.vault.files.get(`${source.backup.root}/${file.path}`));
      }
      expect(vault.calls.filter(call => call.method === "create").at(-1)?.path).toBe(`${root}/backup-manifest.json`);
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("selects real ZIPs without copies, rejects a released selection and changed source without fallback", async () => {
    const first = await sourceBackup("First package"), second = await sourceBackup("Second package");
    const dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(), vault = new G3MemoryVault();
    const mounted = mount(dom, plugin, vault);
    try {
      const firstImport = await importIntoSettings(dom, plugin, vault, first.archive.bytes, "first.zip");
      const choices = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
      const firstRoot = firstImport.result.root as string;
      expect(choices.value).toBe(firstRoot);
      const selection = dom.window.document.querySelector(".obe-v3-restore-selection");
      expect(selection?.textContent).toContain("Package: Books and reading data (recommended) · 1 book");
      expect(selection?.textContent).toMatch(/Package contents: 1 book, 0 notes, [01] reading states?, 0 highlights, 0 bookmarks\./);
      expect(getBackupRestoreTaskState(plugin).lastResult).toMatchObject({ kind: "import", outcome: "completed",
        request: { fileName: "first.zip" }, result: { root: firstRoot, manifestSha256: firstImport.result.manifestSha256, directSource: true } });

      const secondImport = await importIntoSettings(dom, plugin, vault, second.archive.bytes, "second.zip");
      const secondRoot = secondImport.result.root as string;
      expect(secondRoot).not.toBe(firstRoot);
      expect(choices.value).toBe(secondRoot);
      expect(secondImport.result.manifestSha256).not.toBe(firstImport.result.manifestSha256);
      expect(getBackupRestoreTaskState(plugin).lastResult).toMatchObject({ kind: "import", outcome: "completed",
        request: { fileName: "second.zip" }, result: { root: secondRoot, manifestSha256: secondImport.result.manifestSha256, directSource: true } });

      choices.value = firstRoot;
      choices.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "preview"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "failed");
      expect(choices.value).toBe(firstRoot);
      expect(dom.window.document.querySelector(".obe-v3-restore-selection")?.textContent).not.toContain("Selected backup:");
      expect(mutations(vault)).toHaveLength(0);

      // A changed selection revoked the previous handle. Reselect its real file before testing mutation.
      const selectedAgain = await importIntoSettings(dom, plugin, vault, second.archive.bytes, "second-again.zip");
      const changedRoot = selectedAgain.result.root as string;
      // Corrupt the original selected ZIP. There is no materialized Vault copy to mutate.
      second.archive.bytes.fill(0);
      choices.value = changedRoot;
      choices.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "preview"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "failed");
      expect(choices.value).toBe(changedRoot);
      expect(dom.window.document.querySelector(".obe-v3-restore-selection")?.textContent).not.toContain("Package contents:");
      expect(dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.hidden).toBe(true);

      (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "discover"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      expect(choices.value).toBe("");
      expect(dom.window.document.querySelector(".obe-v3-restore-selection")?.textContent).not.toContain("Package contents:");
      expect(dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!.hidden).toBe(true);
      expect(getBackupRestoreTaskState(plugin).lastResult).toMatchObject({ kind: "discover", outcome: "completed" });
    } finally {
      mounted.dispose();
      first.service.dispose?.(); second.service.dispose?.();
      dom.window.close();
    }
  });

  it("invalidates a previously selected import before rejecting an oversize file without reading it", async () => {
    const source = await sourceBackup("Oversize check"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(), vault = new G3MemoryVault(), mounted = mount(dom, plugin, vault);
    try {
      const selected = await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      expect(resolveBackupSource(selected.result.root, plugin)).toBeDefined();
      const restoreRun = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
      expect(restoreRun.hidden).toBe(false); expect(restoreRun.disabled).toBe(false);
      openZipSource(dom);
      const read = vi.fn(async () => new ArrayBuffer(0));
      setFile(dom, "too-large.zip", new Uint8Array(), BACKUP_STREAM_LIMITS.maxArchiveBytes + 1, read);
      await waitFor(() => taskResult(plugin, "import")?.outcome === "failed"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(read).not.toHaveBeenCalled();
      expect(resolveBackupSource(selected.result.root, plugin)).toBeUndefined();
      expect(dom.window.document.querySelector(".obe-v3-restore-selection")?.textContent).not.toContain("Package contents:");
      expect(restoreRun.hidden).toBe(true);
      expect(dom.window.document.body.textContent).toContain("Choose a ZIP backup");
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it.each(["full", "workspace"] as const)("routes the default canonical %s restore through the pinned Source and one candidate", async profile => {
    const source = await sourceBackup(`Canonical ${profile}`, profile), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(false), vault = new G3MemoryVault();
    copyCanonicalBackup(source.vault, vault, source.backup.root);
    const originalBackup = byteSnapshot(vault).filter(([path]) => path === source.backup.root || path.startsWith(`${source.backup.root}/`));
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    const entered = deferred<void>(), resume = deferred<void>();
    plugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext) => {
      const selected = resolveBackupSource(request.root, plugin);
      expect(selected?.location).toEqual({ kind: "vault-backup", root: source.backup.root });
      expect(isBackupSourceId(request.root)).toBe(true);
      entered.resolve(); await resume.promise;
      return restoreBackupSourceNew({ vault, publicationService: source.publicationService }, selected!, request.manifestSha256, operation);
    });
    let mounted = mount(dom, plugin, vault);
    try {
      const manual = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-backup-path")!;
      manual.value = source.backup.root; manual.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-manual-preview")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "preview");
      expect(getBackupRestoreTaskState(plugin).lastResult?.outcome).toBe("completed");
      const confirm = await checkRestoreImpact(dom, plugin);
      vault.calls.length = 0;
      confirm.click();
      await entered.promise;
      const sourceId = (plugin._restoreV3BackupSourceFromSettings.mock.calls[0][0] as { root: string }).root;
      expect(resolveBackupSource(sourceId, plugin)).toBeDefined();
      mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mount(dom, plugin, vault);
      expect(resolveBackupSource(sourceId, plugin)).toBeDefined();
      resume.resolve();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome).toBe("completed");
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      expect(plugin._activateV3StagedRestoreFromSettings).not.toHaveBeenCalled();
      const candidates = vault.calls.filter(call => call.method === "mkdir" && isJsonStagingRoot(call.path));
      expect(candidates).toHaveLength(1); expect(candidates[0].path.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
      expect(vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual([
        "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace/books", "ob-ebook/workspace/states", V3_MARKER,
      ]);
      expect([...vault.dirs].filter(path => /^ob-ebook-staging(?:-|\/)/.test(path))).toEqual([]);
      expect(byteSnapshot(vault).filter(([path]) => path === source.backup.root || path.startsWith(`${source.backup.root}/`))).toEqual(originalBackup);
      expect(vault.files.has("ob-ebook/backup-manifest.json")).toBe(false);
      mounted.dispose();
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("rejects a canonical package changed after confirmation before creating any candidate", async () => {
    const source = await sourceBackup("Changed after confirmation"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true), vault = new G3MemoryVault(); copyCanonicalBackup(source.vault, vault, source.backup.root);
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    const opener = vi.fn(async (adapter: G3MemoryVault, root: string, operation: OperationContext, progress?: (value: any) => void) => {
      const opened = await openBackupVaultSource(adapter, root, operation, progress);
      if (!opened.ok) return opened;
      const member = source.backup.manifest.files.find(file => file.kind === "source")!;
      adapter.files.set(`${root}/${member.path}`, encoder.encode("changed after confirmation"));
      return opened;
    });
    plugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext) =>
      restoreBackupSourceNew({ vault, publicationService: source.publicationService }, resolveBackupSource(request.root, plugin)!, request.manifestSha256, operation));
    const mounted = mount(dom, plugin, vault, { openVaultBackupSource: opener });
    try {
      const manual = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-backup-path")!;
      manual.value = source.backup.root; manual.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-manual-preview")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "preview");
      const confirm = await checkRestoreImpact(dom, plugin);
      confirm.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(opener).toHaveBeenCalledOnce();
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome).toBe("failed");
      expect(vault.calls.some(call => call.method === "mkdir" && isJsonStagingRoot(call.path))).toBe(false);
      expect(vault.dirs.has("ob-ebook")).toBe(false);
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("uses one confirmation for one canonical-only candidate and activation, preflights before writes, and survives a Settings remount", async () => {
    const source = await sourceBackup("One confirm"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(false), vault = new G3MemoryVault();
    const targetService = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault,
      publicationService: source.publicationService });
    const heldPreflight = deferred<Result<true>>();
    const preflightWrites: number[] = [];
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => {
      preflightWrites.push(mutations(vault).length);
      if (preflightWrites.length === 2) return heldPreflight.promise;
      return okResult(operation.operationId, true);
    });
    plugin._inspectV3RestoreActivations = vi.fn((operation: OperationContext) => inspectRestoreActivations(vault, operation));
    plugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext, progress: any, explicitOptIn: boolean) => {
      expect(explicitOptIn).toBe(true);
      await plugin._checkV3BackupRestoreTarget(operation);
      const activated = await restoreBackupSourceNew({ vault, publicationService: source.publicationService, onProgress: progress }, resolveBackupSource(request.root, plugin)!, request.manifestSha256, operation);
      if (!activated.ok) return activated;
      plugin._v3RuntimeState = { enabled: true, application: { readerDataService: targetService } };
      return okResult(operation.operationId, { ...activated.value, runtimeReady: true, runtimeRequiresReload: false });
    });
    const firstMount = mount(dom, plugin, vault);
    try {
      const imported = await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const importedRoot = imported.result.root as string;
      expect(isBackupSourceId(importedRoot)).toBe(true);
      expect(mutations(vault)).toHaveLength(0);
      // Verifying the source and opening confirmation remain read-only; authorization only starts at the checked footer action.
      const beforeImpactFiles = new Map([...vault.files].map(([path, bytes]) => [path, bytes.slice()] as const));
      const beforeImpactDirs = new Set(vault.dirs);
      vault.calls.length = 0;
      const confirm = await checkRestoreImpact(dom, plugin);
      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledOnce();
      expect(preflightWrites).toEqual([0]);
      expect(mutations(vault)).toHaveLength(0);
      expect(vault.files).toEqual(beforeImpactFiles);
      expect(vault.dirs).toEqual(beforeImpactDirs);
      confirm.click();
      await waitFor(() => preflightWrites.length === 2 && getBackupRestoreTaskState(plugin).operation?.kind === "restore");
      expect(preflightWrites).toEqual([0, 0]);
      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledTimes(2);
      expect(mutations(vault)).toHaveLength(0);

      firstMount.dispose();
      dom.window.document.body.replaceChildren();
      confirm.click(); // The old, detached confirmation control cannot replay the consumed authorization.
      const secondMount = mount(dom, plugin, vault);
      expect(getBackupRestoreTaskState(plugin).operation?.kind).toBe("restore");
      expect(dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Checking data…");
      heldPreflight.resolve(okResult((plugin._checkV3BackupRestoreTarget.mock.calls[1][0] as OperationContext).operationId, true));
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "completed");

      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledTimes(3);
      expect(preflightWrites).toEqual([0, 0, 0]);
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      expect(plugin._restoreV3BackupSourceFromSettings.mock.calls[0][0]).toMatchObject({ root: importedRoot });
      expect(plugin._restoreV3BackupSourceFromSettings.mock.calls[0][3]).toBe(true);
      expect(vault.dirs.has("ob-ebook")).toBe(true);
      for (const file of source.backup.manifest.files) {
        expect(vault.files.get(`ob-ebook/${file.path}`)).toEqual(source.vault.files.get(`${source.backup.root}/${file.path}`));
      }
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.result).toMatchObject({ root: "ob-ebook", runtimeReady: true });
      secondMount.dispose();
    } finally {
      firstMount.dispose();
      targetService.dispose?.(); source.service.dispose?.(); dom.window.close();
    }
  });

  it.each(["rejected", "unknown"] as const)("blocks before confirmation and dispatch when target preflight is %s", async mode => {
    const source = await sourceBackup(`Preflight ${mode}`), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(false), vault = new G3MemoryVault();
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => mode === "rejected"
      ? okResult(operation.operationId, false) : okResult(operation.operationId, undefined));
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    plugin._restoreV3BackupSourceFromSettings = vi.fn();
    const mounted = mount(dom, plugin, vault);
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      expect(mutations(vault)).toHaveLength(0);
      const beforeImpactFiles = new Map([...vault.files].map(([path, bytes]) => [path, bytes.slice()] as const));
      const beforeImpactDirs = new Set(vault.dirs);
      vault.calls.length = 0;
      const restoreRun = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-run")!;
      const confirmation = dom.window.document.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!;
      const warning = dom.window.document.querySelector<HTMLElement>(".obe-v3-restore-target-warning")!;
      const primary = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      restoreRun.click();
      await waitFor(() => warning.textContent?.includes("could not be confirmed empty") === true);
      expect(confirmation.hidden).toBe(true);
      expect(primary.disabled).toBe(true);
      expect(getBackupRestoreTaskState(plugin).operation).toBeNull();
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult).toBeNull();
      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledOnce();
      expect(plugin._restoreV3BackupSourceFromSettings).not.toHaveBeenCalled();
      expect(plugin._activateV3StagedRestoreFromSettings).not.toHaveBeenCalled();
      expect(mutations(vault)).toHaveLength(0);
      expect(vault.files).toEqual(beforeImpactFiles);
      expect(vault.dirs).toEqual(beforeImpactDirs);
      expect(dom.window.document.querySelector(".obe-v3-restore-continue")).toBeNull();
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("rejects a target that becomes occupied after an empty preflight and before submission", async () => {
    const source = await sourceBackup("Late target arrival"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(false), vault = new G3MemoryVault(), arrivedFile = `${V3_ROOT}/arrived.md`;
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => vault.files.has(arrivedFile)
      ? errorResult(operation.operationId, createDomainError("conflict", { cause: { kind: "restore-target-occupied" } }))
      : okResult(operation.operationId, true));
    plugin._restoreV3BackupSourceFromSettings = vi.fn();
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    const mounted = mount(dom, plugin, vault);
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const primary = await checkRestoreImpact(dom, plugin);
      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledOnce();
      expect(mutations(vault)).toHaveLength(0);
      expect(vault.dirs.has(V3_ROOT)).toBe(false);
      expect(vault.files.has(arrivedFile)).toBe(false);

      vault.dirs.add(V3_ROOT);
      vault.files.set(arrivedFile, encoder.encode("External Markdown arrived after confirmation."));
      const arrivedBytes = byteSnapshot(vault), arrivedDirs = new Set(vault.dirs);
      vault.calls.length = 0;
      primary.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "failed"
        && getBackupRestoreTaskState(plugin).operation === null);

      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledTimes(2);
      expect(plugin._restoreV3BackupSourceFromSettings).not.toHaveBeenCalled();
      expect(plugin._activateV3StagedRestoreFromSettings).not.toHaveBeenCalled();
      expect(mutations(vault)).toHaveLength(0);
      expect(byteSnapshot(vault)).toEqual(arrivedBytes);
      expect(vault.dirs).toEqual(arrivedDirs);
      expect(plugin.settings.v3DataEnabled).toBe(false);
      const doc = dom.window.document;
      const notice = doc.querySelector(".obe-v3-backup-statebar-text")?.textContent;
      expect(notice).toContain("The target folder (ob-ebook) is occupied");
      expect(doc.querySelector(".obe-v3-restore-selection")?.textContent).not.toContain(notice);
      expect(doc.querySelector(".obe-v3-backup-result > .obe-v3-backup-warning")?.textContent || "").not.toContain(notice);
      expect(doc.querySelector(".obe-v3-backup-result details")?.textContent).toContain(notice);
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("invalidates a visible confirmation when backup selection changes and ignores the retained button", async () => {
    const source = await sourceBackup("Confirmation invalidation"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(), vault = new G3MemoryVault();
    copyCanonicalBackup(source.vault, vault, source.backup.root);
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    const mounted = mount(dom, plugin, vault);
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-source-existing-choice")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "discover"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      const choices = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
      expect(Array.from(choices.options).some(option => option.value === source.backup.root)).toBe(true);
      const sourcePicker = dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
      if (sourcePicker.open) sourcePicker.querySelector("summary")!.click();
      await settle();
      expect(sourcePicker.open).toBe(false);
      const stale = await checkRestoreImpact(dom, plugin);
      choices.value = source.backup.root;
      choices.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "preview"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastResult?.outcome).toBe("completed");
      expect((dom.window.document.querySelector(".obe-v3-restore-confirmation") as HTMLElement).hidden).toBe(true);
      stale.click();
      await settle();
      expect(plugin._checkV3BackupRestoreTarget).toHaveBeenCalledOnce();
      expect(plugin._activateV3StagedRestoreFromSettings).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(plugin).operation).toBeNull();
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("retains a partial canonical-only candidate after copy error without activating or replaying it", async () => {
    const source = await sourceBackup("Retained stage"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(), vault = new G3MemoryVault();
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext) =>
      restoreBackupSourceNew({ vault, publicationService: source.publicationService }, resolveBackupSource(request.root, plugin)!, request.manifestSha256, operation));
    const mounted = mount(dom, plugin, vault);
    let retainedRoot = "", injected = false;
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const confirm = await checkRestoreImpact(dom, plugin);
      vault.calls.length = 0;
      vault.hook = (call, phase) => {
        const root = artifactRootForPath(call.path);
        if (!injected && call.method === "create" && phase === "after" && root && isJsonStagingRoot(root)) {
          injected = true;
          retainedRoot = root;
          return createDomainError("failed", { message: "controlled post-create failure" });
        }
      };
      confirm.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "failed");
      expect(injected).toBe(true);
      expect(retainedRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
      expect(isJsonStagingRoot(retainedRoot)).toBe(true);
      expect(vault.dirs.has(retainedRoot)).toBe(true);
      expect(vault.files.has(`${retainedRoot}/${source.backup.manifest.files[0]!.path}`)).toBe(true);
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      const continueButton = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-continue")!;
      expect(continueButton).toBeNull();
      expect(vault.files.has(`${retainedRoot}/backup-manifest.json`)).toBe(false);
      expect(vault.dirs.has("ob-ebook")).toBe(true);
      expect(vault.files.has(V3_MARKER)).toBe(false);
      expect(vault.calls.filter(call => call.method === "rename")).toEqual([]);
      const before = byteSnapshot(vault), writes = mutations(vault).length;
      vault.hook = undefined;
      confirm.click();
      await settle();
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      expect(byteSnapshot(vault)).toEqual(before);
      expect(mutations(vault)).toHaveLength(writes);
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("legacy compatibility: settles matching pending evidence from a verified recovery copy without staging again", async () => {
    const source = await sourceBackup("Pending settlement"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(false), vault = new G3MemoryVault();
    const evidenceRoot = "ob-ebook-restore-activation-11111111-2222-4333-8444-555555555555";
    const stageRoot = "ob-ebook-staging-restore-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const restoreDependencies = { vault, publicationService: source.publicationService };
    const importedResult = value(await importBackupArchive({ vault }, source.archive.bytes, context()));
    // Seed an actual pre-existing legacy layout; new stage allocations must remain internal.
    copyCanonicalBackup(vault, vault, importedResult.root, stageRoot);
    const staged = value(await verifyStagedRestoreNew(restoreDependencies, stageRoot, context()));
    expect(staged.root).toBe(stageRoot);
    plugin._v3RestoreActivationInspection = { blocked: true, records: [{ root: evidenceRoot, status: "pending", stageRoot, workspaceId: staged.manifest.workspaceId }] };
    plugin._inspectV3RestoreActivations = vi.fn((operation: OperationContext) => Promise.resolve(okResult(operation.operationId, plugin._v3RestoreActivationInspection)));
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._activateV3StagedRestoreFromSettings = vi.fn();
    plugin._settleV3RestoreActivationFromSettings = vi.fn(async (request: any, operation: OperationContext) => okResult(operation.operationId, {
      ...staged, kind: "restore-activated", root: "ob-ebook", stageRoot, evidenceRoot,
      workspaceId: staged.manifest.workspaceId, activated: true, identityPolicy: "preserve", runtimeReady: true,
    }));
    const mounted = mount(dom, plugin, vault);
    try {
      vault.calls.length = 0;
      (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "discover"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      const recovery = dom.window.document.querySelector<HTMLButtonElement>(`.obe-v3-recovery-choice[data-obe-recovery-root="${stageRoot}"]`)!;
      expect(recovery).not.toBeNull();
      recovery.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "inspect-restore"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      const confirm = await clickRestoreImpact(dom);
      confirm.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "restore"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "completed");
      expect(plugin._settleV3RestoreActivationFromSettings).toHaveBeenCalledOnce();
      expect(plugin._settleV3RestoreActivationFromSettings.mock.calls[0][0]).toEqual({ root: evidenceRoot, manifestSha256: staged.manifestSha256 });
      expect(plugin._settleV3RestoreActivationFromSettings.mock.calls[0][3]).toBe(true);
      expect(plugin._checkV3BackupRestoreTarget).not.toHaveBeenCalled();
      expect(plugin._activateV3StagedRestoreFromSettings).not.toHaveBeenCalled();
      expect(mutations(vault)).toHaveLength(0);
      expect(vault.dirs.has(stageRoot)).toBe(true);
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it.each(["reload", "runtime-failure", "stopped-after-commit"] as const)("keeps committed data without replay when the primary restore needs %s", async mode => {
    const source = await sourceBackup(`Committed ${mode}`), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(mode !== "reload"), vault = new G3MemoryVault();
    const targetService = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault,
      publicationService: source.publicationService });
    const held = deferred<void>();
    let committed = false;
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    plugin._restoreV3BackupSourceFromSettings = vi.fn(async (request: any, operation: OperationContext) => {
      const activated = value(await restoreBackupSourceNew({ vault, publicationService: source.publicationService }, resolveBackupSource(request.root, plugin)!, request.manifestSha256, operation));
      plugin.settings.v3DataEnabled = true;
      plugin._v3ExpectedWorkspaceId = activated.workspaceId;
      plugin._v3RestoreReloadRequired = mode === "reload";
      committed = true;
      if (mode === "stopped-after-commit") await held.promise;
      return okResult(operation.operationId, { ...activated, runtimeReady: false, runtimeRequiresReload: mode === "reload" });
    });
    plugin._retryV3WorkspaceInitialization = vi.fn(async () => {
      plugin._v3RuntimeState = { enabled: true, application: { readerDataService: targetService } };
      return true;
    });
    const mounted = mount(dom, plugin, vault);
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const confirm = await checkRestoreImpact(dom, plugin);
      expect(dom.window.document.querySelector(".obe-v3-restore-confirmation")?.textContent).toContain("not an independent clone");
      confirm.click();
      await waitFor(() => committed);
      if (mode === "stopped-after-commit") {
        (dom.window.document.querySelector(".obe-v3-backup-stop") as HTMLButtonElement).click();
        expect(getBackupRestoreTaskState(plugin).operation?.status).toBe("stopping");
        expect(getBackupRestoreTaskState(plugin).lastBusinessResult).toBeNull();
        held.resolve();
      }
      await waitFor(() => completed(plugin, "restore") && getBackupRestoreTaskState(plugin).operation === null);
      const before = byteSnapshot(vault), writes = mutations(vault).length;
      expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
      expect(dom.window.document.querySelector(".obe-v3-restore-open-library")).toBeNull();
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-statebar > button")!.click();
      expect(dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")!.open).toBe(true);
      const retry = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-retry-enable");
      if (mode === "reload") {
        expect(retry).toBeNull();
      } else {
        expect(retry).not.toBeNull();
        expect(retry!.disabled).toBe(false);
        expect(retry!.textContent).toContain("Retry enabling reading library");
      }
      expect(dom.window.document.querySelector(".obe-v3-restore-continue")).toBeNull();
      for (const file of source.backup.manifest.files) {
        expect(vault.files.get(`ob-ebook/${file.path}`)).toEqual(source.vault.files.get(`${source.backup.root}/${file.path}`));
      }
      if (mode === "reload") {
        expect(dom.window.document.querySelector(".obe-v3-restore-next-step")?.textContent)
          .toContain("Fully quit and reopen Obsidian to read the restored library");
        expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.result).toMatchObject({
          runtimeReady: false, runtimeRequiresReload: true, associationPending: false,
        });
        expect(dom.window.document.querySelector(".obe-v3-restore-retry-enable")).toBeNull();
        expect(plugin._retryV3WorkspaceInitialization).not.toHaveBeenCalled();
      } else if (mode === "runtime-failure") {
        retry!.click();
        await waitFor(() => completed(plugin, "enable-restored") && getBackupRestoreTaskState(plugin).operation === null);
        expect(plugin._retryV3WorkspaceInitialization).toHaveBeenCalledOnce();
        expect(plugin._restoreV3BackupSourceFromSettings).toHaveBeenCalledOnce();
        const openLibrary = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-open-library");
        expect(openLibrary).not.toBeNull();
        expect(openLibrary!.textContent).toBe("Open reading library");
      }
      expect(byteSnapshot(vault)).toEqual(before);
      expect(mutations(vault)).toHaveLength(writes);
    } finally {
      held.resolve(); mounted.dispose(); targetService.dispose?.(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("legacy compatibility: independently verifies and explicitly activates a pre-existing full v1 recovery copy", async () => {
    const source = await sourceBackup("Existing prepared copy"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true), vault = new G3MemoryVault();
    plugin._checkV3BackupRestoreTarget = vi.fn(async (operation: OperationContext) => okResult(operation.operationId, true));
    const mounted = mount(dom, plugin, vault, { importArchiveSource: importBackupArchiveSource });
    try {
      await importIntoSettings(dom, plugin, vault, source.archive.bytes);
      const legacyRoot = "ob-ebook-staging-restore-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      copyCanonicalBackup(source.vault, vault, source.backup.root, legacyRoot);
      const staged = value(await verifyStagedRestoreNew({ vault, publicationService: source.publicationService }, legacyRoot, context()));
      expect(staged.root).toBe(legacyRoot);
      const stageBytes = byteSnapshot(vault).filter(([path]) => path === staged.root || path.startsWith(`${staged.root}/`));
      const activate = vi.fn(async (request: any, operation: OperationContext) => activateStagedRestoreNew(
        { vault, publicationService: source.publicationService }, request, operation));
      plugin._activateV3StagedRestoreFromSettings = activate;
      const stagedPath = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-staged-path")!;
      stagedPath.value = staged.root; stagedPath.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      vault.calls.length = 0;
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-verify")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "verify-stage"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastResult?.outcome).toBe("completed");
      expect(byteSnapshot(vault).filter(([path]) => path === staged.root || path.startsWith(`${staged.root}/`))).toEqual(stageBytes);
      expect(vault.calls.every(call => call.path === staged.root || call.path.startsWith(`${staged.root}/`))).toBe(true);
      const confirm = dom.window.document.querySelector<HTMLInputElement>(".obe-v3-restore-activate-confirm")!;
      confirm.checked = true; confirm.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-restore-activate")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "activate"
        && getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastResult?.outcome).toBe("completed");
      expect(activate).toHaveBeenCalledOnce();
      expect(byteSnapshot(vault).filter(([path]) => path === staged.root || path.startsWith(`${staged.root}/`))).toEqual(stageBytes);
      expect(vault.files.has(`${staged.root}/backup-manifest.json`)).toBe(true);
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it.each(["workspace", "book"])("guides a missing-original full %s backup to an explicit, rechecked reading-data backup", async scope => {
    const f = await missingOriginalFixture(scope), before = byteSnapshot(f.vault), writes = mutations(f.vault).length;
    try {
      await f.runCreate();
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("failed");
      expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain("Original book file is missing");
      expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain(f.sourcePath);
      expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!.value).toBe("full");
      expect(byteSnapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(writes);
      const stale = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")!;
      expect(stale).not.toBeNull(); f.remount(); stale.click(); expect(f.inspect).not.toHaveBeenCalled();
      f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")!.click();
      await waitFor(() => completed(f.plugin, "inventory"));
      expect(f.inspect).toHaveBeenCalledOnce();
      const request = { profile: "workspace", ...(scope === "book" ? { bookId: f.bookId } : {}) };
      expect(f.inspect.mock.calls[0]![0]).toEqual(request);
      expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!.value).toBe("workspace");
      expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!.value).toBe(scope);
      expect(f.create).toHaveBeenCalledOnce(); expect(mutations(f.vault)).toHaveLength(writes);
      expect(f.doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Choose a location");
      await f.runCreate(); expect(completed(f.plugin, "create")).toBe(true);
      expect(f.create).toHaveBeenCalledTimes(2); expect(f.create.mock.calls[1]![0]).toEqual(request);
      const result = getBackupRestoreTaskState(f.plugin).lastBusinessResult!.result as any;
      const archive = await JSZip.loadAsync(f.picker.targets.at(-1)!.bytes());
      const manifest = JSON.parse(await archive.file("backup-manifest.json")!.async("string"));
      expect(manifest.profile).toBe("workspace"); expect(manifest.sourceIncluded).toBe(false);
      expect(manifest.files.some((file: any) => file.kind === "source")).toBe(false);
      expect(result.delivery).toBe("saved"); expect(result.root).toBe("");
      expect(byteSnapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(writes);
      expect(f.vault.files.has(`ob-ebook/${f.sourcePath}`)).toBe(false);
    } finally { f.close(); }
  });

  it.each(["before-check", "after-check"])("keeps other blockers explicit and rechecks them before writing (%s)", async timing => {
    const f = await missingOriginalFixture();
    try {
      await f.runCreate();
      const breakState = () => f.vault.files.set(`ob-ebook/workspace/states/${f.bookId}.json`, encoder.encode("{invalid state"));
      if (timing === "before-check") breakState();
      f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")!.click();
      await waitFor(() => completed(f.plugin, "inventory"));
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.result).toMatchObject({ canPackage: timing === "after-check" });
      expect(f.create).toHaveBeenCalledOnce();
      // A successful read-only check is not permission to use stale live bytes.
      if (timing === "after-check") breakState();
      const before = byteSnapshot(f.vault), writes = mutations(f.vault).length;
      await f.runCreate();
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("failed");
      expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain("This item needs review");
      const rule = Array.from(f.doc.querySelectorAll(".obe-v3-backup-issue-rule")).find(node => node.textContent === "invalid-json");
      expect(rule).toBeDefined(); expect(rule!.closest("details")!.open).toBe(false);
      expect(f.doc.querySelector(".obe-v3-backup-use-workspace")).toBeNull();
      const profile = f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!;
      profile.value = "full"; profile.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      await f.runCreate();
      expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain("Original book file is missing");
      expect(f.doc.querySelector(".obe-v3-backup-use-workspace")).toBeNull();
      expect(byteSnapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(writes);
    } finally { f.close(); }
  });

  it("does not apply an old missing-original fallback after the reading library changes", async () => {
    const f = await missingOriginalFixture();
    try {
      await f.runCreate();
      const fallback = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")!;
      expect(fallback).not.toBeNull(); f.plugin._v3WorkspaceId = "different-workspace";
      fallback.click(); expect(f.inspect).not.toHaveBeenCalled(); expect(f.create).toHaveBeenCalledOnce();
      expect(f.doc.querySelector<HTMLSelectElement>(".obe-v3-backup-profile")!.value).toBe("full");
      f.remount(); expect(f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")?.disabled).toBe(true);
    } finally { f.close(); }
  });

  it.each(["source-changed", "late-blocker", "profile", "scope", "malformed", "eligible", "partial"])("does not offer a missing-source fallback for %s evidence", async kind => {
    const f = await missingOriginalFixture(), before = byteSnapshot(f.vault), writes = mutations(f.vault).length;
    try {
      f.create.mockImplementationOnce(async (request, _target, operation) => {
        const inventory: any = structuredClone(value(await f.service.inspectBackup!(request, operation)));
        const missing = inventory.issues.find((issue: any) => issue.rule === "source-missing");
        if (kind === "source-changed") missing.rule = "source-changed";
        if (kind === "late-blocker") inventory.issues = [...Array.from({ length: 100 }, () => ({ ...missing })),
          { path: "notes/<img src=x>.md", rule: "<img src=x onerror=alert(1)>", severity: "error" }];
        if (kind === "profile") inventory.profile = "workspace";
        if (kind === "scope") inventory.bookId = "other-book";
        if (kind === "malformed") inventory.issues.push({ path: "unknown", rule: "unknown", severity: "unknown" });
        if (kind === "eligible") inventory.canPackage = true;
        const error = createDomainError("security-rejected", { message: "backup range is not eligible for packaging", cause: { inventory } });
        return errorResult(operation.operationId, kind === "partial" ? createDomainError("partial", {
          message: "Backup was not confirmed", cause: { kind: "backup-generation-interrupted", root: f.backup.root, error },
        }) : error);
      });
      await f.runCreate();
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe(kind === "partial" ? "partial" : "failed");
      expect(f.doc.querySelector(".obe-v3-backup-use-workspace")).toBeNull();
      if (["profile", "scope", "malformed", "eligible", "partial"].includes(kind)) expect(f.doc.querySelector(".obe-v3-backup-blockers")).toBeNull();
      if (kind === "source-changed") expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain("Original book file has changed");
      if (kind === "late-blocker") {
        expect(f.doc.querySelector(".obe-v3-backup-blockers")?.textContent).toContain("100 findings of 101");
        expect(f.doc.querySelector(".obe-v3-backup-task-status img")).toBeNull();
      }
      if (kind === "partial") expect(f.doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain(f.backup.root);
      expect(byteSnapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(writes);
    } finally { f.close(); }
  });

  it("stops a fallback check without starting creation or reusing its old action", async () => {
    const f = await missingOriginalFixture();
    try {
      await f.runCreate();
      const read = deferred<Result<any>>(); let accepted: OperationContext | undefined;
      f.inspect.mockImplementationOnce(async (_request, operation) => { accepted = operation; return read.promise; });
      const fallback = f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-use-workspace")!;
      fallback.click(); fallback.click(); expect(f.inspect).toHaveBeenCalledOnce(); expect(f.create).toHaveBeenCalledOnce();
      f.doc.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click(); expect(accepted?.signal.aborted).toBe(true);
      read.resolve(errorResult(accepted!.operationId, createDomainError("cancelled")));
      await waitFor(() => getBackupRestoreTaskState(f.plugin).operation === null);
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("cancelled");
      fallback.click(); expect(f.inspect).toHaveBeenCalledOnce(); expect(f.create).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("reviews the failed create's original range and permits explicit preservation of checked bytes", async () => {
    const source = await sourceBackup("Failed create review"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true);
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    // paired-v1 also has ownership records in this directory; only a canonical Book carries the selected ID.
    const bookPath = source.backup.manifest.files.find((file) => file.kind === "workspace" && /^workspace\/books\/[^/]+\.json$/.test(file.path))!.path;
    const bookId = bookPath.slice("workspace/books/".length, -".json".length);
    const statePath = `ob-ebook/workspace/states/${bookId}.json`;
    const broken = encoder.encode("{invalid saved reading state");
    source.vault.files.set(statePath, broken.slice());
    const create = vi.spyOn(source.service, "saveBackupArchive").mockImplementation(async (_request, _target, operation) =>
      errorResult(operation.operationId, createDomainError("failed", { message: "controlled backup creation failure" })));
    const inspect = vi.spyOn(source.service, "inspectBackup");
    const mounted = mount(dom, plugin, source.vault);
    try {
      const scope = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!;
      scope.value = "book";
      scope.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "books"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      const bookSelect = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-book")!;
      bookSelect.value = bookId;
      bookSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      expect((dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).disabled).toBe(false);
      (dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "create"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "failed");
      expect(create).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult?.request).toEqual({ profile: "full", bookId });
      const review = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-review-findings")!;
      expect(review).not.toBeNull();
      review.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "inventory"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "completed");
      expect(inspect).toHaveBeenCalledOnce();
      expect(inspect.mock.calls[0]![0]).toEqual({ profile: "full", bookId });
      const brokenChoice = dom.window.document.querySelector<HTMLInputElement>(
        `.obe-v3-preserve-file[data-obe-preserve-path="workspace/states/${bookId}.json"]`)!;
      expect(brokenChoice).not.toBeNull();
      brokenChoice.click();
      (dom.window.document.querySelector(".obe-v3-preserve-create") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "preserve"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "completed");
      const preserved = getBackupRestoreTaskState(plugin).lastBusinessResult as any;
      expect(preserved.result.root).toMatch(/^ob-ebook-preservation-/);
      expect(source.vault.files.get(statePath)).toEqual(broken);
      expect([...source.vault.files].some(([path, bytes]) => path.startsWith(`${preserved.result.root}/`)
        && bytes.length === broken.length && bytes.every((byte, index) => byte === broken[index]))).toBe(true);
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("retains a completed create result and original bytes alongside a later discovery failure", async () => {
    const source = await sourceBackup("Metadata retention"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true);
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const discoveryFailure = async () => { throw createDomainError("failed", { message: "controlled discovery failure" }); };
    const picker = memoryBackupFilePicker();
    const mounted = mount(dom, plugin, source.vault, { discoverBackups: discoveryFailure, chooseBackupFileTarget: picker.choose });
    try {
      (dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).operation === null);
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult, JSON.stringify(getBackupRestoreTaskState(plugin).lastBusinessResult))
        .toMatchObject({ kind: "create", outcome: "completed" });
      const created = getBackupRestoreTaskState(plugin).lastBusinessResult as any;
      const beforeMetadata = byteSnapshot(source.vault), savedZip = picker.targets[0].bytes();
      (dom.window.document.querySelector(".obe-v3-backup-discover") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastResult?.kind === "discover"
        && getBackupRestoreTaskState(plugin).lastResult?.outcome === "failed");
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult).toMatchObject({ kind: "create", outcome: "completed",
        result: { fileName: created.result.fileName, manifestSha256: created.result.manifestSha256, delivery: "saved" } });
      expect(dom.window.document.body.textContent).toContain("Backup saved and verified");
      expect(dom.window.document.body.textContent).toContain("Could not find backups");
      expect(dom.window.document.body.textContent).toContain("controlled discovery failure");
      expect(byteSnapshot(source.vault)).toEqual(beforeMetadata);
      expect(picker.targets[0].bytes()).toEqual(savedZip);
    } finally {
      mounted.dispose(); source.service.dispose?.(); dom.window.close();
    }
  });

  it("binds share tokens, deduplicates handoffs, and preserves an explicitly retained folder on ZIP retry failure", async () => {
    const source = await sourceBackup("File export"), dom = new JSDOM("<!doctype html><body></body>");
    const plugin = makePlugin(true);
    plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const holdSave = deferred<void>(), savedFiles: File[] = [];
    const share = vi.fn(async (file: File) => { savedFiles.push(file); await holdSave.promise; return "shared" as const; });
    const picker = memoryBackupFilePicker({ kind: "system-share", FileType: dom.window.File as typeof File, onShare: share });
    const exportArchiveToTarget = vi.fn(async (_vault: unknown, _root: string, _target: unknown, operation: OperationContext) =>
      errorResult(operation.operationId, createDomainError("failed", { message: "controlled export failure" })));
    const before = byteSnapshot(source.vault);
    const mounted = mount(dom, plugin, source.vault, { chooseBackupFileTarget: picker.choose, exportArchiveToTarget });
    try {
      const prepare = async () => {
        (dom.window.document.querySelector(".obe-v3-backup-create") as HTMLButtonElement).click();
        await waitFor(() => getBackupRestoreTaskState(plugin).operation === null);
        expect(getBackupRestoreTaskState(plugin).lastBusinessResult).toMatchObject({ kind: "create", outcome: "completed", result: { delivery: "prepared", root: "" } });
        expect(dom.window.document.querySelector(".obe-v3-backup-save-file")).not.toBeNull();
        expect(dom.window.document.body.textContent).not.toContain("Backup saved and verified");
      };
      await prepare();
      const staleSave = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!;
      const firstToken = (getBackupRestoreTaskState(plugin).lastBusinessResult as any).result.downloadToken;
      expect(firstToken).toEqual(expect.any(String));
      await prepare();
      expect((getBackupRestoreTaskState(plugin).lastBusinessResult as any).result.downloadToken).not.toBe(firstToken);
      expect(picker.targets[0].release).toHaveBeenCalledOnce();
      expect(byteSnapshot(source.vault)).toEqual(before);
      staleSave.click(); await settle(); expect(share).not.toHaveBeenCalled();
      const currentSave = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!;
      currentSave.click(); currentSave.click(); await settle(); expect(share).toHaveBeenCalledOnce();
      const file = savedFiles[0]!;
      expect(file).toBeInstanceOf(dom.window.File); expect(file.name).toMatch(/^GlossTrail-backup-.*\.zip$/);
      expect(file.type).toBe("application/zip"); expect(file.size).toBeGreaterThan(0);
      holdSave.resolve(); await settle();
      expect(dom.window.document.body.textContent).toContain("handed to the system");
      expect((getBackupRestoreTaskState(plugin).lastBusinessResult as any).result.delivery).toBe("shared");
      expect(dom.window.document.body.textContent).not.toContain("Backup saved and verified");

      // Vault output is now an explicit advanced choice, never the default prerequisite.
      (dom.window.document.querySelector(".obe-v3-backup-create-folder") as HTMLButtonElement).click();
      await waitFor(() => completed(plugin, "create") && getBackupRestoreTaskState(plugin).operation === null);
      const retained = (getBackupRestoreTaskState(plugin).lastBusinessResult as any).result;
      expect(retained.folderOnly).toBe(true); const retainedRoot = retained.root;
      const retainedBefore = byteSnapshot(source.vault);
      (dom.window.document.querySelector(".obe-v3-backup-export") as HTMLButtonElement).click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "export"
        && getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "failed");
      expect(exportArchiveToTarget).toHaveBeenCalledOnce();
      expect((getBackupRestoreTaskState(plugin).lastBusinessResult as any).result.root).toBe(retainedRoot);
      expect(dom.window.document.querySelector(".obe-v3-backup-save-file")).toBeNull();
      (dom.window.document.querySelector(".obe-v3-backup-export") as HTMLButtonElement).click();
      await waitFor(() => exportArchiveToTarget.mock.calls.length === 2 && getBackupRestoreTaskState(plugin).operation === null);
      expect(dom.window.document.body.textContent).toContain("controlled export failure");
      expect(byteSnapshot(source.vault)).toEqual(retainedBefore);
    } finally { holdSave.resolve(); mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });
});

describe("external backup destination and completion states", () => {
  it.each([true, false])("opens a removed book's backup with its own identity (missing original: %s) and rejects a workspace switch", async missing => {
    const source = await sourceBackup("Shelf selection"), dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(true);
    const workspaceId = source.backup.manifest.workspaceId;
    const bookId = source.backup.manifest.files.find(file => file.path.startsWith("workspace/books/") && file.path.endsWith(".json"))!.path.split("/").pop()!.slice(0, -5);
    plugin._v3WorkspaceId = workspaceId; plugin._v3RuntimeState = { enabled: true, application: { readerDataService: source.service } };
    const doc = dom.window.document;
    if (missing) source.vault.files.delete(`${V3_ROOT}/${source.backup.manifest.files.find(file => file.kind === "source")!.path}`);
    const mounted = mount(dom, plugin, source.vault, { backupBook: { workspaceId, bookId, title: "A specific book", readingDataOnly: missing } });
    const save = vi.spyOn(source.service, "saveBackupArchive");
    try {
      const scope = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!, target = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-book")!;
      expect(scope.value).toBe("book"); expect(scope.disabled).toBe(true); expect(target.value).toBe(bookId);
      expect(target.selectedOptions[0].textContent).toBe("A specific book"); expect(save).not.toHaveBeenCalled();
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => completed(plugin, "create"));
      expect(save.mock.calls[0][0]).toEqual({ profile: missing ? "workspace" : "full", bookId });
      plugin._v3WorkspaceId = "another-library";
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click(); expect(save).toHaveBeenCalledTimes(1);
      mounted.dispose(); doc.body.replaceChildren(); plugin._v3WorkspaceId = workspaceId;
      const general = mount(dom, plugin, source.vault);
      expect(doc.querySelector<HTMLSelectElement>(".obe-v3-backup-scope")!.value).toBe("workspace"); general.dispose();
    } finally { mounted.dispose(); source.service.dispose?.(); dom.window.close(); }
  });

  it("cancels destination selection without starting capture or creating Vault artifacts", async () => {
    const choose = vi.fn(async () => null), f = await externalBackupFixture("Cancel destination", { chooseBackupFileTarget: choose });
    const save = vi.spyOn(f.service, "saveBackupArchive"), folder = vi.spyOn(f.service, "createBackup");
    try {
      const result = await f.create();
      expect(result).toMatchObject({ outcome: "cancelled", result: { externalOutput: true, targetChosen: false } });
      expect(choose).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled(); expect(folder).not.toHaveBeenCalled(); f.unchanged();
    } finally { f.close(); }
  });

  it.each(["unsupported", "existing-file"] as const)("does not fall back to a Vault folder for %s", async code => {
    const f = await externalBackupFixture(`Destination ${code}`, { chooseBackupFileTarget: async () => { throw new BackupFileTargetError(code, "raw platform diagnostic"); } });
    const save = vi.spyOn(f.service, "saveBackupArchive");
    try {
      expect((await f.create()).outcome).toBe("failed"); expect(save).not.toHaveBeenCalled(); f.unchanged();
      const text = f.dom.window.document.body.textContent!;
      expect(text).toContain(code === "unsupported" ? "does not provide a supported file destination" : "Existing files were not overwritten");
      expect(text).not.toContain("Backup saved and verified");
    } finally { f.close(); }
  });

  it.each(["workspace", "service"])("rejects a late destination after the %s changes", async changed => {
    const pending = deferred<ReturnType<typeof memoryBackupFileTarget>>();
    const choose = vi.fn(() => pending.promise), target = memoryBackupFileTarget("late.zip");
    const f = await externalBackupFixture(`Late ${changed}`, { chooseBackupFileTarget: choose });
    const save = vi.spyOn(f.service, "saveBackupArchive");
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => choose.mock.calls.length === 1);
      if (changed === "workspace") f.plugin._v3WorkspaceId = "another-workspace";
      else f.plugin._v3RuntimeState = { enabled: true, application: { readerDataService: { saveBackupArchive: vi.fn() } } };
      pending.resolve(target);
      await waitFor(() => getBackupRestoreTaskState(f.plugin).operation === null);
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe("failed");
      expect(save).not.toHaveBeenCalled(); expect(target.write).not.toHaveBeenCalled(); expect(target.finish).not.toHaveBeenCalled();
      expect(target.release).toHaveBeenCalledOnce(); f.unchanged();
    } finally { pending.resolve(target); f.close(); }
  });

  it.each(["write", "close", "readback"])("does not report saved after a target %s failure", async phase => {
    const target = memoryBackupFileTarget("unconfirmed.zip", {
      onWrite: phase === "write" ? async () => { throw new Error("controlled write failure"); } : undefined,
      onFinish: phase === "close" ? async () => { throw new Error("controlled close failure"); } : undefined,
    });
    if (phase === "readback") {
      const finish = target.finish.getMockImplementation()!;
      target.finish.mockImplementationOnce(async () => {
        const stored = await finish();
        return { size: stored.size, read: async () => { throw new Error("controlled readback failure"); } };
      });
    }
    const f = await externalBackupFixture(`Failed ${phase}`, { chooseBackupFileTarget: async () => target });
    try {
      const result = await f.create();
      expect(result.outcome).toBe("partial"); expect(result.result).not.toHaveProperty("delivery");
      expect(target.abort).toHaveBeenCalledOnce(); expect(target.release).toHaveBeenCalledOnce(); f.unchanged();
      expect(f.dom.window.document.body.textContent).not.toContain("Backup saved and verified");
      expect(f.dom.window.document.body.textContent).toContain(`controlled ${phase} failure`);
      expect(f.dom.window.document.querySelector(".obe-v3-backup-save-file")).toBeNull();
    } finally { f.close(); }
  });

  it("keeps the verified saved result explicit when only handle release fails", async () => {
    const target = memoryBackupFileTarget("saved.zip", { onRelease: async () => { throw new Error("release diagnostic"); } });
    const f = await externalBackupFixture("Release warning", { chooseBackupFileTarget: async () => target });
    try {
      const result = await f.create();
      expect(result).toMatchObject({ outcome: "completed", result: { delivery: "saved", releaseWarning: "release diagnostic" } });
      expect(target.finish).toHaveBeenCalledOnce(); expect(target.abort).not.toHaveBeenCalled();
      expect(f.dom.window.document.body.textContent).toContain("releasing its temporary resources failed"); f.unchanged();
    } finally { f.close(); }
  });

  it("retains a prepared file after system-share cancellation without claiming external save", async () => {
    let first = true;
    const target = memoryBackupFileTarget("prepared.zip", { kind: "system-share", onShare: async () => {
      if (first) { first = false; return "cancelled"; } return "shared";
    } });
    const f = await externalBackupFixture("Share cancellation", { chooseBackupFileTarget: async () => target });
    try {
      expect(await f.create()).toMatchObject({ outcome: "completed", result: { delivery: "prepared" } });
      const save = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-save-file")!;
      expect(target.share).not.toHaveBeenCalled(); save.click(); await settle();
      expect(f.dom.window.document.body.textContent).toContain("System saving was cancelled"); expect(target.release).not.toHaveBeenCalled();
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.result).toMatchObject({ delivery: "prepared" });
      save.click(); await settle(); expect(target.share).toHaveBeenCalledTimes(2);
      expect(f.dom.window.document.body.textContent).toContain("handed to the system");
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.result).toMatchObject({ delivery: "shared" });
      expect(f.dom.window.document.body.textContent).not.toContain("Backup saved and verified"); f.unchanged();
    } finally { f.close(); }
  });

  it.each(["profile", "bookId"])("rejects a mismatched %s in the otherwise verified live receipt", async field => {
    const f = await externalBackupFixture(`Mismatched ${field}`), save = f.service.saveBackupArchive!.bind(f.service);
    vi.spyOn(f.service, "saveBackupArchive").mockImplementationOnce(async (request, target, operation, progress) => {
      const saved = value(await save(request, target, operation, progress));
      return okResult(operation.operationId, field === "profile" ? { ...saved, manifest: { ...saved.manifest, profile: "knowledge" } }
        : { ...saved, bookId: "other-book" });
    });
    try {
      expect((await f.create()).outcome).toBe("failed");
      expect(f.dom.window.document.body.textContent).toContain("did not match the selected contents");
      expect(f.dom.window.document.body.textContent).not.toContain("Backup saved and verified"); f.unchanged();
    } finally { f.close(); }
  });

  it.each([false, true])("binds a retained-directory export to its real root (wrong root=%s)", async wrong => {
    const exportTo = vi.fn(async (vault: G3MemoryVault, root: string, target: any, operation: OperationContext, progress: any) => {
      const result = await exportBackupArchiveToTarget(vault, root, target, operation, progress);
      return wrong && result.ok ? okResult(operation.operationId, { ...result.value, sourceRoot: `${root}-wrong` }) : result;
    });
    const f = await externalBackupFixture("Retained directory", { exportArchiveToTarget: exportTo });
    const oldRoot = `ob-ebook-backup-${f.backup.manifest.backupId}`;
    for (const path of [...f.vault.dirs]) {
      if (path === f.backup.root || path.startsWith(`${f.backup.root}/`)) {
        f.vault.dirs.add(oldRoot + path.slice(f.backup.root.length));
      }
    }
    for (const [path, bytes] of [...f.vault.files]) {
      if (path.startsWith(`${f.backup.root}/`)) f.vault.files.set(oldRoot + path.slice(f.backup.root.length), bytes.slice());
    }
    const original = byteSnapshot(f.vault), directories = new Set(f.vault.dirs), writes = mutations(f.vault).length;
    try {
      const doc = f.dom.window.document;
      doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const mode = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
      mode.value = "existing"; mode.dispatchEvent(new f.dom.window.Event("change"));
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click();
      await waitFor(() => getBackupRestoreTaskState(f.plugin).lastResult?.kind === "discover" && getBackupRestoreTaskState(f.plugin).operation === null);
      const choices = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
      choices.value = oldRoot; choices.dispatchEvent(new f.dom.window.Event("change"));
      await waitFor(() => getBackupRestoreTaskState(f.plugin).lastResult?.kind === "preview" && getBackupRestoreTaskState(f.plugin).operation === null);
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-export")!.click();
      await waitFor(() => getBackupRestoreTaskState(f.plugin).lastBusinessResult?.kind === "export" && getBackupRestoreTaskState(f.plugin).operation === null);
      expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.outcome).toBe(wrong ? "failed" : "completed");
      expect(exportTo).toHaveBeenCalledOnce(); expect(exportTo.mock.calls[0][1]).toBe(oldRoot);
      expect(f.picker.choose).toHaveBeenCalledWith(`${f.backup.root}.zip`, expect.any(AbortSignal));
      expect(byteSnapshot(f.vault)).toEqual(original); expect(f.vault.dirs).toEqual(directories);
      expect(mutations(f.vault)).toHaveLength(writes);
      if (!wrong) {
        expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult?.result).toMatchObject({ delivery: "saved", manifestSha256: f.backup.manifestSha256 });
        const zip = await JSZip.loadAsync(f.picker.targets[0].bytes());
        expect(await zip.file("backup-manifest.json")!.async("uint8array")).toEqual(f.vault.files.get(`${oldRoot}/backup-manifest.json`));
      }
    } finally { f.close(); }
  });
});
