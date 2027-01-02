// @vitest-environment node
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
// @ts-ignore Vitest runs on Node; this project does not include Node ambient types.
import { appendFile, link, lstat, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
// @ts-ignore Node-only disposable fixtures.
import { tmpdir } from "node:os";
// @ts-ignore Node-only disposable fixtures.
import { join } from "node:path";
import { chooseBackupFileTarget, type BackupNativeFileDriver } from "../src/backup-file-target";
import { createDomainError, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { mountBackupRestoreSettings, getBackupRestoreTaskState } from "../src/backup-restore-ui.js";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { resolveBackupSource, releaseBackupSource } from "../src/data/backup-source";

const encoder = new TextEncoder();
const timestamp = "2026-11-02T12:00:00.000Z";
const workspaceId = "ui-host-core-large-backup-workspace";
const backupId = "11111111-2222-4333-8444-555555555555";
const MiB = 1024 * 1024;
const context = (signal = new AbortController().signal): OperationContext => ({
  operationId: crypto.randomUUID(), generation: 0, signal,
});

type SliceRead = { offset: number; length: number };
type Deferred = { promise: Promise<void>; resolve(): void };
type SummaryCounts = { books: number; notes: number; states: number; sources: number };
type BusinessTaskSummary = {
  kind: string;
  outcome: string;
  result?: {
    delivery?: string;
    fileName?: string;
    profile?: string;
    root?: string;
    archiveBytes?: number;
    counts?: Partial<SummaryCounts>;
    preview?: { root?: string; canStage?: boolean };
  };
};

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function bytesEqual(actual: Uint8Array | undefined, expected: Uint8Array): boolean {
  if (!actual || actual.byteLength !== expected.byteLength) return false;
  for (let index = 0; index < expected.byteLength; index++) if (actual[index] !== expected[index]) return false;
  return true;
}

function json(value: unknown): Uint8Array { return encoder.encode(JSON.stringify(value)); }

async function createActiveFixture(bookCount: number, sourceBytes: number) {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(directory => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, json({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3",
    workspaceId, createdAt: timestamp }));

  const bookIds: string[] = [];
  for (let index = 0; index < bookCount; index++) {
    const bookId = `12345678-1234-4234-8234-123456789ab${index}`;
    bookIds.push(bookId);
    const source = new Uint8Array(sourceBytes);
    // Deterministic, distinct bytes make the STORE ZIP exceed 64MiB without large test fixtures.
    for (let at = 0; at < source.length; at++) source[at] = (at * 31 + (at >>> 16) + index * 53) & 0xff;
    const sourceHash = await sha256(source);
    const note = encoder.encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n\n# 原始笔记 ${index}\r\né é\n`);
    const book = json({ kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 1,
      metadata: { title: `Large integration fixture ${index}`, authors: [], format: "epub" },
      source: { path: `library/${index}.epub`, sha256: sourceHash, byteSize: source.byteLength },
      note: { path: `notes/${index}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp });
    const state = json({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 });
    vault.files.set(`${V3_ROOT}/library/${index}.epub`, source);
    vault.files.set(`${V3_ROOT}/notes/${index}.md`, note);
    vault.files.set(`${V3_ROOT}/workspace/books/${bookId}.json`, book);
    vault.files.set(`${V3_ROOT}/workspace/states/${bookId}.json`, state);
  }

  const store = new V3WorkspaceStore(vault);
  const service = createV3ReaderDataService({
    workspaceStore: store,
    vaultAdapter: vault,
    publicationService: {} as PublicationService,
    newBackupId: () => backupId,
    now: () => timestamp,
  });
  value(await service.initialize(context()));
  const inventory = value(await service.inspectBackup!({ profile: "full" }, context()));
  if (!inventory.canPackage || inventory.counts.books !== bookCount) {
    throw new Error("The real G3 fixture was not eligible for a full backup");
  }
  return { vault, store, service, inventory, bookIds };
}

function makePlugin(service: ReturnType<typeof createV3ReaderDataService>, active: boolean) {
  return {
    app: { vault: {} },
    settings: { v3DataEnabled: active, language: "en" },
    _dataDisposed: false,
    _v3WorkspaceId: workspaceId,
    _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: active ? { enabled: true, application: { readerDataService: service } } : undefined,
  } as any;
}

function mount(dom: JSDOM, plugin: any, vault: G3MemoryVault, extra: Record<string, unknown> = {}) {
  return mountBackupRestoreSettings(plugin, dom.window.document.body, {
    createContext: (operationId: string, signal: AbortSignal) => ({
      operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal,
    }),
    runAction: (action: () => Promise<void>) => { void action(); },
    vaultAdapter: () => vault,
    ...extra,
  } as any);
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function diskRange(path: string, offset: number, length: number): Promise<ArrayBuffer> {
  const handle: any = await open(path, "r");
  try {
    const bytes = new Uint8Array(length);
    let total = 0;
    while (total < length) {
      const result = await handle.read(bytes, total, length - total, offset + total);
      if (result.bytesRead <= 0) throw new Error(`Short disk read at ${offset + total}`);
      total += result.bytesRead;
    }
    return bytes.buffer as ArrayBuffer;
  } finally { await handle.close(); }
}

function fileSnapshot(path: string, name: string, size: number, slices: SliceRead[], wholeArrayBufferCalls: { count: number }): File {
  return {
    name,
    size,
    async arrayBuffer() {
      wholeArrayBufferCalls.count++;
      throw new Error("The selected ZIP must be read only with bounded File.slice ranges");
    },
    slice(start = 0, end = size) {
      const offset = Math.max(0, Math.min(size, Math.trunc(start)));
      const finish = Math.max(offset, Math.min(size, Math.trunc(end)));
      const length = finish - offset;
      slices.push({ offset, length });
      return { arrayBuffer: async () => diskRange(path, offset, length) } as Blob;
    },
  } as unknown as File;
}

/** Replace only Electron's UI. The driver uses the real filesystem in an owned directory. */
function diskNativeSelection(directory: string, options: { fileName: string; onWrite?: (chunk: Uint8Array) => Promise<void> }) {
  const fileName = options.fileName;
  const path = join(directory, fileName);
  const metrics = { writeCalls: 0, maxWriteBytes: 0, writerCloses: 0, hostSlices: [] as SliceRead[] };
  const showSaveDialog = vi.fn(async (_options: Parameters<BackupNativeFileDriver["showSaveDialog"]>[0]) =>
    ({ canceled: false, filePath: path }));
  function choose(view: Window, suggestedName: string, signal: AbortSignal) {
    Object.defineProperty(view, "require", { configurable: true, value(id: string) {
      if (id === "@electron/remote") return { dialog: { showSaveDialog } };
      if (id === "node:fs") return { promises: {
        lstat,
        async open(filePath: string, flags: "ax" | "r") {
          expect(filePath).toBe(path);
          const file = await open(filePath, flags);
          return {
            stat: (options?: object) => file.stat(options),
            async write(buffer: Uint8Array, offset: number, length: number, position: number | null) {
              metrics.writeCalls++;
              metrics.maxWriteBytes = Math.max(metrics.maxWriteBytes, length);
              await options.onWrite?.(buffer);
              return file.write(buffer, offset, length, position);
            },
            async read(buffer: Uint8Array, offset: number, length: number, position: number) {
              metrics.hostSlices.push({ offset: position, length });
              return file.read(buffer, offset, length, position);
            },
            async close() {
              if (flags === "ax") metrics.writerCloses++;
              return file.close();
            },
          };
        },
      } };
      throw new Error("unexpected module");
    } });
    return chooseBackupFileTarget({ view, desktopApp: true, suggestedName, signal });
  }
  return { path, fileName, metrics, showSaveDialog, choose };
}

function mutatingCalls(vault: G3MemoryVault) {
  return vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"].includes(call.method));
}

async function sourceDigestSnapshot(vault: G3MemoryVault): Promise<Map<string, string>> {
  return new Map(await Promise.all([...vault.files].map(async ([path, bytes]) => [path, await sha256(bytes)] as const)));
}

function validateSlices(slices: SliceRead[], fileSize: number): void {
  expect(slices.length).toBeGreaterThan(0);
  for (const slice of slices) {
    expect(Number.isSafeInteger(slice.offset)).toBe(true);
    expect(Number.isSafeInteger(slice.length)).toBe(true);
    expect(slice.offset).toBeGreaterThanOrEqual(0);
    expect(slice.offset + slice.length).toBeLessThanOrEqual(fileSize);
    expect(slice.length).toBeGreaterThan(0);
    expect(slice.length).toBeLessThanOrEqual(MiB);
  }
}

describe("native backup destination identity through the lazy desktop driver", () => {
  it.each([0, 186])("leaves an existing %i-byte ZIP untouched when both selectors are present", async size => {
    const directory = await mkdtemp(join(tmpdir(), "glosstrail-exclusive-save-"));
    const path = join(directory, "KEEP-UNCHANGED.zip");
    const original = new Uint8Array(size).fill(173);
    await writeFile(path, original, { flag: "wx" });
    const openFile = vi.fn(open);
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: path }));
    const browserPicker = vi.fn(async () => {
      // Model a host that changes the chosen path before it hands control back.
      await writeFile(path, new Uint8Array());
      throw new Error("unsafe browser save picker was called");
    });
    const getDirectory = vi.fn();
    const view = {
      isSecureContext: true,
      showSaveFilePicker: browserPicker,
      navigator: { storage: { getDirectory } },
      require(id: string) {
        if (id === "@electron/remote") return { dialog: { showSaveDialog } };
        if (id === "node:fs") return { promises: { open: openFile, lstat } };
        throw new Error("unexpected module");
      },
    } as unknown as Window;
    try {
      const outcome = await chooseBackupFileTarget({
        view, desktopApp: true, suggestedName: "KEEP-UNCHANGED.zip", signal: context().signal,
      }).then(target => ({ target }), error => ({ error }));
      const actual = new Uint8Array(await readFile(path));
      expect({ outcome, actual }).toMatchObject({ outcome: { error: { code: "existing-file" } }, actual: original });
      expect(await sha256(actual)).toBe(await sha256(original));
      expect(showSaveDialog).toHaveBeenCalledExactlyOnceWith({ defaultPath: "KEEP-UNCHANGED.zip", filters: [{ name: "ZIP backup", extensions: ["zip"] }] });
      expect(openFile).toHaveBeenCalledExactlyOnceWith(path, "ax");
      expect(browserPicker).not.toHaveBeenCalled();
      expect(getDirectory).not.toHaveBeenCalled();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.each(["first write", "between chunks", "same-size edit", "truncation", "replaced path",
    "during dispatch", "short write", "cancel at inspection", "unchanged"])(
    "keeps other native file bytes and checks each dispatch (%s)", async phase => {
      const directory = await mkdtemp(join(tmpdir(), "ob-ebook-output-race-"));
      const path = join(directory, "chosen.zip"), previous = join(directory, "moved.zip");
      const signal = new AbortController();
      const foreign = Uint8Array.of(97), first = Uint8Array.of(8), next = Uint8Array.of(1, 2, 3);
      let calls = 0, closing = 0, reading = 0, armed = false;
      const view = {
        require(id: string) {
          if (id === "@electron/remote") return { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path }) } };
          if (id === "node:fs") return { promises: {
            async lstat(entry: string, options: object) {
              const value = await lstat(entry, options);
              if (armed && phase === "cancel at inspection") signal.abort();
              return value;
            },
            async open(entry: string, flags: string) {
              const file = await open(entry, flags);
              if (flags === "r") { reading++; return file; }
              return {
                stat: (options: object) => file.stat(options),
                close() { closing++; return file.close(); },
                async write(buffer: Uint8Array, offset: number, length: number, position: number | null) {
                  calls++;
                  if (armed && phase === "during dispatch") await appendFile(path, foreign);
                  const short = armed && phase === "short write";
                  const result = await file.write(buffer, offset, short ? 1 : length, position);
                  if (short && offset === 0) await appendFile(path, foreign);
                  return result;
                },
              };
            },
          } };
          throw new Error("unexpected module");
        },
      } as unknown as Window;
      try {
        const target = (await chooseBackupFileTarget({ view, desktopApp: true,
          suggestedName: "chosen.zip", signal: signal.signal }))!;
        try {
          if (phase !== "first write") await target.write(first);
          if (phase === "first write" || phase === "between chunks") await appendFile(path, foreign);
          if (phase === "same-size edit") {
            const edit = await open(path, "r+");
            try { await edit.write(foreign, 0, 1, 0); await edit.utimes(2000, 4000); }
            finally { await edit.close(); }
          }
          if (phase === "truncation") await writeFile(path, new Uint8Array());
          if (phase === "replaced path") {
            await rename(path, previous);
            await writeFile(path, foreign, { flag: "wx" });
          }
          armed = true;
          if (phase === "unchanged") {
            await target.write(next);
            const file = await target.finish();
            expect([...await file.read(0, 4)]).toEqual([8, 1, 2, 3]);
            await target.confirm!();
          } else {
            const failure = { code: phase === "cancel at inspection" ? "cancelled" : "failed" };
            await expect(target.write(next)).rejects.toMatchObject(failure);
            await expect(target.write(Uint8Array.of(5))).rejects.toMatchObject(failure);
            await expect(target.finish()).rejects.toMatchObject(failure);
          }
        } finally { await target.release(); }
        expect(closing).toBe(1);
        expect(reading).toBe(phase === "unchanged" ? 1 : 0);
        expect(calls).toBe(phase === "first write" ? 0 :
          ["unchanged", "during dispatch", "short write"].includes(phase) ? 2 : 1);
        const content = [...await readFile(path)];
        if (phase === "replaced path") expect([...await readFile(previous)]).toEqual([8]);
        if (phase === "unchanged") expect(content).toEqual([8, 1, 2, 3]);
        else if (phase === "cancel at inspection") expect(content).toEqual([8]);
        else if (phase === "truncation") expect(content).toEqual([]);
        else if (phase === "short write") expect(content).toEqual([8, 1, 97]);
        else if (phase === "during dispatch") expect(content.slice(0, 2)).toEqual([8, 97]);
        else if (phase === "between chunks") expect(content).toEqual([8, 97]);
        else expect(content).toEqual([97]);
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  );

  it.each(["hard link", "after last write", "replaced during selection", "unchanged short writes"])(
    "checks native ownership through the entire output (%s)", async phase => {
      const directory = await mkdtemp(join(tmpdir(), "ob-ebook-output-seal-"));
      const path = join(directory, "chosen.zip"), other = join(directory, "other.zip");
      let calls = 0, closed = 0;
      const view = {
        require(id: string) {
          if (id === "@electron/remote") return { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path }) } };
          if (id === "node:fs") return { promises: { lstat, async open(entry: string, flags: string) {
            const file = await open(entry, flags);
            if (flags === "r") return file;
            if (phase === "replaced during selection") {
              await rename(path, other);
              await writeFile(path, Uint8Array.of(99), { flag: "wx" });
            }
            return {
              stat: (options: object) => file.stat(options),
              close() { closed++; return file.close(); },
              write(buffer: Uint8Array, offset: number, length: number, position: number | null) {
                calls++;
                return file.write(buffer, offset, Math.min(length, 1), position);
              },
            };
          } } };
          throw new Error("unexpected module");
        },
      } as unknown as Window;
      try {
        const selected = chooseBackupFileTarget({ view, desktopApp: true,
          suggestedName: "chosen.zip", signal: new AbortController().signal });
        if (phase === "replaced during selection") {
          await expect(selected).rejects.toMatchObject({ code: "failed", externalFileSelected: true });
          expect([...await readFile(path)]).toEqual([99]);
          expect([...await readFile(other)]).toEqual([]);
          expect(calls).toBe(0);
        } else {
          const target = (await selected)!;
          try {
            if (phase === "hard link") {
              await link(path, other);
              await expect(target.write(Uint8Array.of(3))).rejects.toMatchObject({ code: "failed" });
              expect([...await readFile(other)]).toEqual([]);
              expect(calls).toBe(0);
            } else {
              await target.write(Uint8Array.of(4, 5, 6));
              expect(calls).toBe(3);
              if (phase === "after last write") {
                const file = await open(path, "r+");
                try {
                  await file.write(Uint8Array.of(88), 0, 1, 0);
                  await file.utimes(3000, 7000);
                } finally { await file.close(); }
                await expect(target.finish()).rejects.toMatchObject({ code: "failed" });
                expect([...await readFile(path)]).toEqual([88, 5, 6]);
              } else {
                const result = await target.finish();
                expect([...await result.read(0, 3)]).toEqual([4, 5, 6]);
                await target.confirm!();
              }
            }
          } finally { await target.release(); }
        }
        expect(closed).toBe(1);
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  );

  it.each(["before reopening", "during readback", "same-size edit", "unchanged"])("checks the selected file %s", async phase => {
    const directory = await mkdtemp(join(tmpdir(), "ob-ebook-output-identity-"));
    const path = join(directory, "chosen.zip"), previous = join(directory, "old.zip");
    const original = Uint8Array.of(6, 7), replacement = Uint8Array.of(3, 2);
    const replace = async () => { await rename(path, previous); await writeFile(path, replacement, { flag: "wx" }); };
    const view = {
      require(id: string) {
        if (id === "@electron/remote") return { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path }) } };
        if (id === "node:fs") return { promises: { lstat, async open(entry: string, flags: string) {
          if (flags === "r" && phase === "before reopening") await replace();
          return open(entry, flags);
        } } };
        throw new Error("unexpected module");
      },
    } as unknown as Window;
    try {
      const target = (await chooseBackupFileTarget({ view, desktopApp: true,
        suggestedName: "chosen.zip", signal: new AbortController().signal }))!;
      try {
        await target.write(original);
        if (phase === "before reopening") {
          await expect(target.finish()).rejects.toMatchObject({ code: "failed" });
        } else {
          const snapshot = await target.finish();
          if (phase === "during readback") await replace();
          expect(await snapshot.read(0, 2)).toEqual(original);
          if (phase === "same-size edit") {
            const file = await open(path, "r+");
            try {
              await file.write(replacement, 0, 2, 0);
              await file.utimes(5000, 6000);
            } finally { await file.close(); }
          }
          if (phase === "unchanged") await target.confirm!();
          else await expect(target.confirm!()).rejects.toMatchObject({ code: "failed" });
        }
      } finally { await target.release(); }
      expect([...await readFile(path)]).toEqual([...(phase === "unchanged" ? original : replacement)]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("backup Settings → G3 core → host disk → Settings ZIP import", () => {
  it("reports the existing ZIP and does not start capture or fall back inside the Vault", async () => {
    const active = await createActiveFixture(1, 256);
    const dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(active.service, true);
    const directory = await mkdtemp(join(tmpdir(), "glosstrail-zip-conflict-ui-"));
    const disk = diskNativeSelection(directory, { fileName: "KEEP-UNCHANGED.zip" });
    const sample = encoder.encode("Protected existing backup");
    await writeFile(disk.path, sample, { flag: "wx" });
    const save = vi.spyOn(active.service, "saveBackupArchive"), createFolder = vi.spyOn(active.service, "createBackup");
    const mounted = mount(dom, plugin, active.vault, {
      chooseBackupFileTarget: (suggestedName: string, signal: AbortSignal) => disk.choose(dom.window as unknown as Window, suggestedName, signal),
    });
    try {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => getBackupRestoreTaskState(plugin).lastBusinessResult?.outcome === "failed", "visible existing ZIP conflict");
      expect(dom.window.document.body.textContent).toContain("Existing files were not overwritten.");
      expect(dom.window.document.body.textContent).not.toContain("Backup saved and verified");
      expect(save).not.toHaveBeenCalled();
      expect(createFolder).not.toHaveBeenCalled();
      expect(disk.showSaveDialog).toHaveBeenCalledOnce();
      expect(disk.metrics.writeCalls).toBe(0);
      expect(await sha256(new Uint8Array(await readFile(disk.path)))).toBe(await sha256(sample));
    } finally {
      mounted.dispose(); active.service.dispose?.(); dom.window.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("saves and physically reads back a >64MiB selected ZIP, then verifies its read-only source through bounded UI slices", async () => {
    const active = await createActiveFixture(3, 23 * MiB);
    const sourceDom = new JSDOM("<!doctype html><body></body>");
    const sourcePlugin = makePlugin(active.service, true);
    const tempDirectory = await mkdtemp(join(tmpdir(), "ob-ebook-backup-save-ui-"));
    const disk = diskNativeSelection(tempDirectory, { fileName: "selected-real-disk-backup.zip" });
    const originalDirs = [...active.vault.dirs].sort();
    const originalPaths = [...active.vault.files.keys()].sort();
    const originalDigests = await sourceDigestSnapshot(active.vault);
    const writesBefore = mutatingCalls(active.vault).length;
    const sourceMount = mount(sourceDom, sourcePlugin, active.vault, {
      chooseBackupFileTarget: (suggestedName: string, signal: AbortSignal) => disk.choose(sourceDom.window as unknown as Window, suggestedName, signal),
    });

    const importDom = new JSDOM("<!doctype html><body></body>");
    const importVault = new G3MemoryVault();
    const importPlugin = makePlugin(active.service, false);
    const importMount = mount(importDom, importPlugin, importVault);
    const importSlices: SliceRead[] = [], wholeFileReads = { count: 0 };
    let testSourceHashes: Map<string, string> | undefined;
    try {
      const createButton = sourceDom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!;
      expect(createButton.disabled).toBe(false);
      createButton.click();
      await waitFor(() => getBackupRestoreTaskState(sourcePlugin).lastBusinessResult?.kind === "create"
        && getBackupRestoreTaskState(sourcePlugin).operation === null, "real large external backup save");

      const created = getBackupRestoreTaskState(sourcePlugin).lastBusinessResult! as unknown as BusinessTaskSummary;
      const createdResult = created.result!;
      expect(created.outcome, JSON.stringify(created)).toBe("completed");
      expect(createdResult).toMatchObject({ delivery: "saved", fileName: disk.fileName, profile: "full",
        counts: { books: 3, notes: 3, states: 3, sources: 3 } });
      expect(createdResult.root).toBe("");
      expect(disk.showSaveDialog).toHaveBeenCalledOnce();
      expect(disk.showSaveDialog.mock.calls[0]?.[0].defaultPath).toMatch(/^GlossTrail-backup-.*\.zip$/);
      expect(disk.metrics.writeCalls).toBeGreaterThan(0);
      expect(disk.metrics.maxWriteBytes).toBeLessThanOrEqual(MiB);
      expect(disk.metrics.writerCloses).toBe(1);

      const outputInfo = await stat(disk.path);
      expect(outputInfo.size).toBe(createdResult.archiveBytes);
      expect(outputInfo.size).toBeGreaterThanOrEqual(69 * MiB);
      expect(outputInfo.size).toBeLessThan(70 * MiB);
      expect(outputInfo.size).toBeLessThanOrEqual(512 * MiB);
      validateSlices(disk.metrics.hostSlices, outputInfo.size);
      expect(disk.metrics.hostSlices.some(slice => slice.length > 0)).toBe(true);

      expect([...active.vault.dirs].sort()).toEqual(originalDirs);
      expect([...active.vault.files.keys()].sort()).toEqual(originalPaths);
      expect(mutatingCalls(active.vault)).toHaveLength(writesBefore);
      for (const [path, expectedDigest] of originalDigests) {
        const bytes = active.vault.files.get(path)!;
        expect(await sha256(bytes)).toBe(expectedDigest);
      }
      testSourceHashes = originalDigests;

      importDom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      expect(importDom.window.document.querySelector(".obe-v3-backup-purpose")).toBeNull();
      const selectedFile = fileSnapshot(disk.path, disk.fileName, outputInfo.size, importSlices, wholeFileReads);
      const fileInput = importDom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
      Object.defineProperty(fileInput, "files", { configurable: true, value: [selectedFile] });
      fileInput.dispatchEvent(new importDom.window.Event("change", { bubbles: true }));
      await waitFor(() => getBackupRestoreTaskState(importPlugin).lastResult?.kind === "import"
        && getBackupRestoreTaskState(importPlugin).lastResult?.outcome === "completed"
        && getBackupRestoreTaskState(importPlugin).operation === null, "bounded read-only source verification and independent preview");
      expect(getBackupRestoreTaskState(importPlugin).lastBusinessResult).toBeNull();
      const imported = getBackupRestoreTaskState(importPlugin).lastResult! as unknown as BusinessTaskSummary;
      const importedResult = imported.result!;
      expect(importedResult.profile).toBe("full");
      expect(importedResult.counts).toMatchObject({ books: 3, notes: 3, states: 3, sources: 3 });
      expect(importedResult.preview?.root).toBe(importedResult.root);
      expect(importedResult.preview?.canStage).toBe(true);
      expect(wholeFileReads.count).toBe(0);
      validateSlices(importSlices, outputInfo.size);

      const importedRoot = importedResult.root!;
      const selectedSource = resolveBackupSource(importedRoot, importPlugin)!;
      expect(selectedSource).toBeDefined();
      expect(importedRoot).toMatch(/^backup-source-/);
      expect([...importVault.files]).toEqual([]);
      expect([...importVault.dirs]).toEqual([]);
      expect(mutatingCalls(importVault)).toEqual([]);
      const manifestBytes = value(await selectedSource.read("backup-manifest.json", context()));
      const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
        workspaceId: string;
        profile: string;
        files: Array<{ path: string; kind: string; bytes: number; sha256: string }>;
      };
      expect(manifest.workspaceId).toBe(workspaceId);
      expect(manifest.profile).toBe("full");
      expect(manifest.files.length).toBeGreaterThan(0);
      expect(Math.max(...manifest.files.map(file => file.bytes))).toBeLessThanOrEqual(32 * MiB);
      const manifestBookIds = manifest.files.filter(file => file.path.startsWith("workspace/books/") && file.path.endsWith(".json"))
        .map(file => file.path.slice("workspace/books/".length, -".json".length)).sort();
      expect(manifestBookIds).toEqual([...active.bookIds].sort());

      const kinds = new Map(manifest.files.map(file => [file.path, file.kind]));
      expect([...kinds.values()].filter(kind => kind === "source")).toHaveLength(3);
      expect([...kinds.values()].filter(kind => kind === "note")).toHaveLength(3);
      expect([...kinds.values()].filter(kind => kind === "state")).toHaveLength(3);
      expect([...kinds.values()].filter(kind => kind === "workspace")).toHaveLength(3);
      for (const member of manifest.files) {
        const original = active.vault.files.get(`${V3_ROOT}/${member.path}`);
        const actual = value(await selectedSource.read(member.path, context()));
        expect(original).toBeDefined();
        expect(actual.byteLength).toBe(member.bytes);
        expect(bytesEqual(actual, original!)).toBe(true);
        expect(await sha256(actual)).toBe(member.sha256);
      }
      expect(wholeFileReads.count).toBe(0);
      validateSlices(importSlices, outputInfo.size);
      expect([...importVault.files]).toEqual([]);
      expect([...importVault.dirs]).toEqual([]);
      expect(mutatingCalls(importVault)).toEqual([]);
      // The active workspace is still byte-for-byte the captured source state after both UI operations.
      expect([...active.vault.dirs].sort()).toEqual(originalDirs);
      expect([...active.vault.files.keys()].sort()).toEqual(originalPaths);
      expect(mutatingCalls(active.vault)).toHaveLength(writesBefore);
      for (const [path, expectedDigest] of testSourceHashes!) expect(await sha256(active.vault.files.get(path)!)).toBe(expectedDigest);
    } finally {
      sourceMount.dispose(); importMount.dispose(); releaseBackupSource(importPlugin); active.service.dispose?.();
      sourceDom.window.close(); importDom.window.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 240_000);

  it("routes UI Stop to the real host writer and keeps G3 backup admission closed until the pending write settles", async () => {
    const active = await createActiveFixture(1, 256);
    const dom = new JSDOM("<!doctype html><body></body>"), plugin = makePlugin(active.service, true);
    const tempDirectory = await mkdtemp(join(tmpdir(), "ob-ebook-backup-save-stop-"));
    const writeStarted = deferred(), releaseWrite = deferred();
    const disk = diskNativeSelection(tempDirectory, { fileName: "stopped-backup.zip", onWrite: async () => {
      writeStarted.resolve(); await releaseWrite.promise;
    } });
    const originalDirs = [...active.vault.dirs].sort();
    const originalPaths = [...active.vault.files.keys()].sort();
    const originalDigests = await sourceDigestSnapshot(active.vault);
    const writesBefore = mutatingCalls(active.vault).length;
    plugin._v3MaintenanceChanged = vi.fn();
    const mounted = mount(dom, plugin, active.vault, {
      chooseBackupFileTarget: (suggestedName: string, signal: AbortSignal) => disk.choose(dom.window as unknown as Window, suggestedName, signal),
    });
    let laterLoadFinished = false;
    try {
      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-create")!.click();
      await waitFor(() => disk.metrics.writeCalls > 0
        || getBackupRestoreTaskState(plugin).operation === null && getBackupRestoreTaskState(plugin).lastBusinessResult?.kind === "create",
      "external writer entry or task failure", 10_000);
      expect(disk.metrics.writeCalls, JSON.stringify(getBackupRestoreTaskState(plugin).lastBusinessResult)).toBeGreaterThan(0);
      await writeStarted.promise;
      expect(getBackupRestoreTaskState(plugin).operation?.phase).toBe("copying");
      expect(plugin._v3MaintenanceChanged).toHaveBeenLastCalledWith({ savingPaused: true, taskKind: "create" });

      dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
      expect(disk.metrics.writerCloses).toBe(0);
      expect(getBackupRestoreTaskState(plugin).operation?.status).toBe("stopping");
      const laterLoad = active.service.loadBook(active.bookIds[0]!, context()).then(result => {
        laterLoadFinished = true;
        return result;
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(laterLoadFinished).toBe(false);
      expect(getBackupRestoreTaskState(plugin).operation?.status).toBe("stopping");
      expect(getBackupRestoreTaskState(plugin).lastBusinessResult).toBeNull();

      releaseWrite.resolve();
      await waitFor(() => getBackupRestoreTaskState(plugin).operation === null, "stopped host write to settle");
      const stopped = getBackupRestoreTaskState(plugin).lastBusinessResult! as unknown as BusinessTaskSummary;
      expect(stopped.kind).toBe("create");
      expect(stopped.outcome).not.toBe("completed");
      expect(stopped.result?.delivery).toBeUndefined();
      expect(disk.metrics.writerCloses).toBe(1);
      // A native write already in flight can finish. Only its newly reserved output remains.
      expect(disk.metrics.writeCalls).toBe(1);
      expect(disk.metrics.hostSlices).toHaveLength(0);
      expect((await stat(disk.path)).size).toBeGreaterThan(0);
      expect((await stat(disk.path)).size).toBeLessThanOrEqual(disk.metrics.maxWriteBytes);
      value(await laterLoad);
      expect(laterLoadFinished).toBe(true);

      expect([...active.vault.dirs].sort()).toEqual(originalDirs);
      expect([...active.vault.files.keys()].sort()).toEqual(originalPaths);
      expect(mutatingCalls(active.vault)).toHaveLength(writesBefore);
      for (const [path, expectedDigest] of originalDigests) expect(await sha256(active.vault.files.get(path)!)).toBe(expectedDigest);
    } finally {
      releaseWrite.resolve(); mounted.dispose(); active.service.dispose?.(); dom.window.close();
      await rm(tempDirectory, { recursive: true, force: true });
    }
  }, 120_000);
});
