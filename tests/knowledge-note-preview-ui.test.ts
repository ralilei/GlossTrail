import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { listBackupSourceNotes, readBackupSourceNote } from "../src/data/backup-note-preview";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { memoryBackupFilePicker } from "./helpers/backup-file-target";
import { parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const context = () => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const mutations = new Set(["mkdir", "create", "write", "activate", "state-activate", "rename", "delete", "cleanup"]);
const snapshot = (vault: G3MemoryVault) => ({
  files: [...vault.files].map(([path, bytes]) => [path, Array.from(bytes)]).sort(), dirs: [...vault.dirs].sort(),
});

async function fixture(label: string, runtime = true, overrides: Record<string, unknown> = {}) {
  const dom = new JSDOM("<!doctype html><body></body>"), vault = new G3MemoryVault(), workspaceId = `f10-${label}-workspace`;
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(directory => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: 1, workspaceId, createdAt: "2026-11-10T12:00:00.000Z" })));
  const publication = { inspectBytes: async (_bytes: Uint8Array, _format: "epub", ctx: { operationId: string }) =>
    okResult(ctx.operationId, { title: `F10 ${label} fixture`, authors: [], format: "epub" as const }) } as unknown as PublicationService;
  const service = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault), vaultAdapter: vault, publicationService: publication });
  const initialized = await service.initialize(context()); if (!initialized.ok) throw initialized.error;
  const imported = await service.importBook({ bytes: encoder.encode(`self-owned synthetic ${label} source`), fileName: `${label}.epub` }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw Error("Could not prepare disposable F10 fixture");
  const plugin = { app: { vault: {} }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: runtime ? { enabled: true, application: { readerDataService: service } } : { enabled: false, reason: "fixture-unavailable" },
    _canImportV3BookAssetsFromSettings: () => runtime,
    _inspectV3BookAssetsFromSettings: vi.fn(), _importV3BookAssetsFromSettings: vi.fn(),
    _openV3AssetImportNote: vi.fn(), _prepareV3BackupRestoreFromSettings: vi.fn(), _restoreV3BackupSourceFromSettings: vi.fn() };
  const picker = memoryBackupFilePicker({ kind: "chosen-file" });
  const dependencies = { runAction: (action: () => Promise<void>) => { void action(); }, vaultAdapter: () => vault,
    chooseBackupFileTarget: picker.choose, getBackupFileTargetCapability: async () => "chosen-file" as const, ...overrides };
  let mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, dependencies);
  return { dom, vault, plugin, picker, service, dependencies, get mounted() { return mounted; },
    remount() { mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, dependencies); },
    close() { mounted.dispose(); disposeBackupRestoreTaskState(plugin); service.dispose?.(); dom.window.close(); } };
}

async function sourceArchive() {
  const f = await fixture("source");
  try {
    const bookPath = [...f.vault.files.keys()].find(path => /^ob-ebook\/workspace\/books\/.+\.json$/.test(path))!;
    const book = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!));
    // Importing an unannotated book need not create Markdown. Seed a legal,
    // explicitly owned free-note fixture before capturing the real backup.
    const notePath = `${V3_ROOT}/${book.note.path}`;
    const markdown = `---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${book.bookId}\n---\n\n# F10 self-owned note\n\nF10 literal note <script>window.f10Executed = true</script> [outside](https://invalid.test) 中文\n`;
    expect(await parseSemanticBookNoteV3(encoder.encode(markdown), book.bookId, f.plugin._v3WorkspaceId)).toMatchObject({ ok: true });
    f.vault.files.set(notePath, encoder.encode(markdown));
    f.dom.window.document.querySelector<HTMLInputElement>('.obe-v3-backup-choice-group[aria-label="Backup contents"] input[value="knowledge"]')!.click();
    const save = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!;
    await vi.waitFor(() => expect(save.textContent).toBe("Save backup")); save.click();
    await vi.waitFor(() => expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toMatchObject({ kind: "create", outcome: "completed", result: { profile: "knowledge" } }));
    expect(f.picker.targets[0]!.finish).toHaveBeenCalledOnce();
    return { bytes: f.picker.targets[0]!.bytes(), markdown };
  } finally { f.close(); }
}

async function selectSource(f: Awaited<ReturnType<typeof fixture>>, bytes: Uint8Array) {
  const doc = f.dom.window.document;
  doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
  expect(doc.querySelector(".obe-v3-backup-purpose")).toBeNull();
  chooseArchive(f, bytes);
  await vi.waitFor(() => {
    expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull();
    expect(getBackupRestoreTaskState(f.plugin).lastResult).toMatchObject({ kind: "import", outcome: "completed", result: { directSource: true } });
  });
}

function chooseArchive(f: Awaited<ReturnType<typeof fixture>>, bytes: Uint8Array) {
  const doc = f.dom.window.document;
  const picker = doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
  if (!picker.open) picker.querySelector<HTMLElement>("summary")!.click();
  const input = doc.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!, choose = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-import")!;
  expect(choose.disabled).toBe(false); expect(choose.closest("[hidden]")).toBeNull();
  const opened = vi.spyOn(input, "click"), count = opened.mock.calls.length;
  choose.click(); expect(opened).toHaveBeenCalledTimes(count + 1);
  Object.defineProperty(input, "files", { configurable: true, value: [new f.dom.window.File([bytes.slice().buffer], "self-owned-knowledge.zip", { type: "application/zip" })] });
  input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
}

function expectReadOnly(f: Awaited<ReturnType<typeof fixture>>, before: ReturnType<typeof snapshot>, offset: number) {
  expect(snapshot(f.vault)).toEqual(before);
  expect(f.vault.calls.slice(offset).filter(call => mutations.has(call.method))).toEqual([]);
  for (const action of [f.plugin._inspectV3BookAssetsFromSettings, f.plugin._importV3BookAssetsFromSettings,
    f.plugin._openV3AssetImportNote, f.plugin._prepareV3BackupRestoreFromSettings, f.plugin._restoreV3BackupSourceFromSettings, f.picker.choose]) expect(action).not.toHaveBeenCalled();
  expect(getBackupRestoreTaskState(f.plugin).lastBusinessResult).toBeNull();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const turns = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });

function holdFirstNoteResponse(operation: "list" | "read", outcome: "success" | "failure") {
  const release = deferred<void>(), entered = deferred<void>(), returned = deferred<void>();
  let first = true, signal: AbortSignal | undefined;
  const finish = async <T>(result: T, context: OperationContext) => {
    if (!first) return result;
    first = false; signal = context.signal; entered.resolve();
    await release.promise;
    returned.resolve();
    return outcome === "failure" ? errorResult(context.operationId, createDomainError("failed", { message: "obsolete F10 response" })) : result;
  };
  // Only delivery is held/faulted: source opening, verification and Markdown reads
  // still use real ports. These are controlled model faults, not Native evidence.
  const list = vi.fn(async (...args: Parameters<typeof listBackupSourceNotes>) => {
    const result = await listBackupSourceNotes(...args);
    return operation === "list" ? finish(result, args[2]) : result;
  });
  const read = vi.fn(async (...args: Parameters<typeof readBackupSourceNote>) => {
    const result = await readBackupSourceNote(...args);
    return operation === "read" ? finish(result, args[2]) : result;
  });
  return { entered, release, returned, list, read, get signal() { return signal; },
    dependencies: { listBackupSourceNotes: list, readBackupSourceNote: read } };
}

const invalidations = ["picker-reopen", "workflow", "source-mode", "source", "bad-source", "remount", "maintenance"] as const;
async function invalidate(f: Awaited<ReturnType<typeof fixture>>, kind: typeof invalidations[number], nextBytes: Uint8Array) {
  const doc = f.dom.window.document;
  if (kind === "picker-reopen") {
    const summary = doc.querySelector<HTMLElement>(".obe-v3-backup-source-picker > summary")!;
    summary.click(); await turns(); summary.click(); await turns();
  }
  else if (kind === "workflow") doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-backup")!.click();
  else if (kind === "source-mode") {
    const picker = doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
    picker.querySelector<HTMLElement>("summary")!.click(); await turns();
    const folder = Array.from(picker.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "Use a Vault-relative backup directory")!;
    folder.closest<HTMLDetailsElement>("details")!.open = true;
    folder.click();
  } else if (kind === "remount") f.remount();
  else if (kind === "maintenance") {
    const inspect = Array.from(doc.querySelectorAll<HTMLButtonElement>(".obe-v3-restore-card button"))
      .find(button => button.textContent === "Inspect recovery and process files")!;
    inspect.closest<HTMLDetailsElement>("details")!.open = true;
    inspect.click();
  }
  else {
    chooseArchive(f, kind === "source" ? nextBytes : encoder.encode("not an archive"));
    await vi.waitFor(() => {
      expect(getBackupRestoreTaskState(f.plugin).operation).toBeNull();
      expect(getBackupRestoreTaskState(f.plugin).lastResult?.outcome).toBe(kind === "source" ? "completed" : "failed");
    });
  }
}

describe("F10 knowledge notes / real verified source and visible panel", () => {
  it.each([true, false])(
    "previews actual knowledge Markdown without writer authority (runtime=%s)", async runtime => {
      const source = await sourceArchive(), f = await fixture("target", runtime);
      const before = snapshot(f.vault), offset = f.vault.calls.length;
      try {
        await selectSource(f, source.bytes);
        const doc = f.dom.window.document;
        await vi.waitFor(() => expect(doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")).not.toBeNull());
        const open = doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!;
        expect(open.disabled).toBe(false); expect(open.closest("[hidden]")).toBeNull(); open.focus(); open.click();
        await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-notes .obe-v3-source-note-text")?.textContent).toBe(source.markdown));
        const preview = doc.querySelector<HTMLElement>(".obe-v3-knowledge-notes .obe-v3-source-note-preview")!;
        expect(preview.textContent).toContain("Read-only backup note preview");
        expect(preview.querySelector("script,a,img,textarea,[contenteditable=true]")).toBeNull();
        expect((f.dom.window as any).f10Executed).toBeUndefined();
        expect(doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!.disabled).toBe(true);
        expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
        expect(doc.activeElement?.classList.contains("obe-v3-knowledge-note-open")).toBe(true);
        expectReadOnly(f, before, offset);
        const close = preview.querySelector<HTMLButtonElement>("button")!;
        close.focus(); close.click(); expect(doc.querySelector(".obe-v3-knowledge-notes .obe-v3-source-note-preview")).toBeNull();
        expect(doc.activeElement?.classList.contains("obe-v3-knowledge-note-open")).toBe(true);
        expectReadOnly(f, before, offset);
      } finally { f.close(); }
    },
  );

  it.each((["list", "read"] as const).flatMap(operation => invalidations.flatMap(change =>
    (["success", "failure"] as const).map(outcome => ({ operation, change, outcome })))))
  ("retires old $operation/$outcome delivery after $change", async ({ operation, change, outcome }) => {
    const source = await sourceArchive(), next = change === "source" ? await sourceArchive() : source;
    const gate = holdFirstNoteResponse(operation, outcome), f = await fixture("lifecycle", false, gate.dependencies);
    const before = snapshot(f.vault), offset = f.vault.calls.length;
    let oldOpen: HTMLButtonElement | null = null;
    try {
      await selectSource(f, source.bytes);
      const doc = f.dom.window.document;
      if (operation === "read") {
        await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
        oldOpen = doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!; oldOpen.click();
      }
      await gate.entered.promise;
      await invalidate(f, change, next.bytes);
      expect(gate.signal?.aborted).toBe(true);
      if (["picker-reopen", "remount", "source"].includes(change)) {
        await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
      } else expect(doc.querySelector<HTMLElement>(".obe-v3-knowledge-notes")!.hidden).toBe(true);
      const panel = doc.querySelector(".obe-v3-knowledge-notes")!, stable = panel.innerHTML;
      const reads = gate.read.mock.calls.length;
      oldOpen?.click(); expect(gate.read).toHaveBeenCalledTimes(reads);
      gate.release.resolve(); await gate.returned.promise; await turns();
      expect(panel.innerHTML).toBe(stable);
      expect(doc.querySelector(".obe-v3-knowledge-notes .obe-v3-source-note-text")).toBeNull();
      expect(panel.textContent).not.toContain("obsolete F10 response");
      expectReadOnly(f, before, offset);
    } finally { gate.release.resolve(); f.close(); }
  });

  it("retires the view read when Change backup opens, then rechecks after closing it", async () => {
    const source = await sourceArchive(), gate = holdFirstNoteResponse("read", "success"), f = await fixture("picker", false, gate.dependencies);
    const before = snapshot(f.vault), offset = f.vault.calls.length;
    try {
      await selectSource(f, source.bytes);
      const doc = f.dom.window.document;
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!.click(); await gate.entered.promise;
      const picker = doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")!;
      expect(picker.open).toBe(false); picker.querySelector<HTMLElement>("summary")!.click();
      await turns(); expect(picker.open).toBe(true);
      expect(gate.signal?.aborted).toBe(true);
      expect(doc.querySelector<HTMLElement>(".obe-v3-knowledge-notes")!.hidden).toBe(true);
      gate.release.resolve(); await gate.returned.promise; await turns();
      expect(doc.querySelector(".obe-v3-source-note-text")).toBeNull();
      picker.querySelector<HTMLElement>("summary")!.click(); await turns();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!.click();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-source-note-text")?.textContent).toBe(source.markdown));
      expectReadOnly(f, before, offset);
    } finally { gate.release.resolve(); f.close(); }
  });

  it("keeps the latest same-source read and ignores a retired read failure", async () => {
    const source = await sourceArchive(), gate = holdFirstNoteResponse("read", "failure"), f = await fixture("latest", true, gate.dependencies);
    const before = snapshot(f.vault), offset = f.vault.calls.length;
    try {
      await selectSource(f, source.bytes);
      const doc = f.dom.window.document;
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!.click(); await gate.entered.promise;
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!.click();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-source-note-text")?.textContent).toBe(source.markdown));
      expect(gate.signal?.aborted).toBe(true);
      const current = doc.querySelector(".obe-v3-source-note-preview");
      gate.release.resolve(); await gate.returned.promise; await turns();
      expect(doc.querySelector(".obe-v3-source-note-preview")).toBe(current);
      expect(doc.querySelector(".obe-v3-knowledge-notes")!.textContent).not.toContain("obsolete F10 response");
      expectReadOnly(f, before, offset);
    } finally { gate.release.resolve(); f.close(); }
  });

  it("retries a failed independent catalog read without granting writer authority", async () => {
    const source = await sourceArchive(), gate = holdFirstNoteResponse("list", "failure"), f = await fixture("retry", false, gate.dependencies);
    const before = snapshot(f.vault), offset = f.vault.calls.length;
    try {
      await selectSource(f, source.bytes); await gate.entered.promise; gate.release.resolve();
      const doc = f.dom.window.document;
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-retry")).not.toBeNull());
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-retry")!.click();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-knowledge-note-open")).not.toBeNull());
      doc.querySelector<HTMLButtonElement>(".obe-v3-knowledge-note-open")!.click();
      await vi.waitFor(() => expect(doc.querySelector(".obe-v3-source-note-text")?.textContent).toBe(source.markdown));
      expect(doc.querySelector(".obe-v3-knowledge-notes")!.textContent).not.toContain("obsolete F10 response");
      expectReadOnly(f, before, offset);
    } finally { gate.release.resolve(); f.close(); }
  });
});
