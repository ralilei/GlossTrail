import { describe, expect, it, vi } from "vitest";
import type { TFile, Vault } from "obsidian";
// @ts-expect-error Isolated Node fixture; production intentionally has no Node ambient types.
import * as fs from "node:fs/promises";
// @ts-expect-error Isolated Node fixture.
import * as nodePath from "node:path";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT, isBackupRoot } from "../src/data/v3-paths";
import { createG4RuntimeFixture } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const take = <T>(result: Result<T>): T => { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; };
const encoder = new TextEncoder(), decoder = new TextDecoder();
const encode = (value: unknown) => encoder.encode(JSON.stringify(value));
const readJSON = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes));
const context = (bookId?: string, signal = new AbortController().signal): OperationContext => ({
  operationId: crypto.randomUUID(), generation: 0, ...(bookId ? { bookId } : {}), signal,
});
const jobDir = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.CLAUDE_JOB_DIR;

async function fixture(options: { desktop?: boolean; ownership?: "paired" | "embedded"; removed?: boolean; pending?: boolean; native?: boolean } = {}) {
  const synthetic = await createG4RuntimeFixture(options.pending ? "pending-create-present" : "normal", 3, 2, options.ownership ?? "embedded");
  const disk = retirementDiskVault({ tempDirectory: jobDir ? `${jobDir}/tmp` : undefined });
  const runtimes: ReturnType<typeof compose>[] = [];
  const nativeRemove = (file: TFile) => {
    const path = file.path;
    expect(disk.lookup(path)).toBe(file);
    disk.removeFile(path);
    file.parent!.children = file.parent!.children.filter(child => child !== file);
    disk.emit("delete", file);
    return true;
  };
  // Only the injected native FileManager test double removes files. Neither Vault.trash/delete
  // nor any backup or user-preference code can make these assertions pass by accident.
  const prompt = vi.fn(async (file: TFile) => nativeRemove(file));
  function compose() {
    const desktopHost = options.desktop ? { desktopApp: true, view: { require(id: string) {
      if (id === "node:path") return nodePath;
      if (id === "node:fs") return { promises: fs };
      throw new Error(`Unexpected native module ${id}`);
    } } as unknown as Window } : undefined;
    const adapter = new ObsidianVaultAdapter(disk.host as unknown as Vault, desktopHost, V3_ROOT, undefined, options.native === false ? undefined : prompt);
    const store = new V3WorkspaceStore(adapter);
    const service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: adapter, publicationService: synthetic.publication });
    return { adapter, store, service };
  }
  const close = () => { for (const run of runtimes) run.service.dispose?.(); synthetic.service.dispose?.(); disk.dispose(); };
  try {
    for (const directory of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${directory}`);
    for (const member of synthetic.files) disk.write(member.path, member.bytes);
    const marker = readJSON(disk.read(V3_MARKER)), workspaceId: string = marker.workspaceId, bookId = synthetic.bookId;
    const reload = async () => {
      const runtime = compose(); runtimes.push(runtime);
      take(await runtime.store.validateExistingWorkspace(context(), workspaceId));
      return runtime;
    };
    const { service, store, adapter } = await reload();
    const checked = validateBookDocumentV3(take(await store.readBook(bookId, context(bookId))));
    if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
    const book = options.removed === false ? checked.value : take(await service.setLibraryRemoval!({ workspaceId, bookId,
      expectedDocument: checked.value, removed: true }, context(bookId))).book;
    const request = { workspaceId, bookId, expectedDocument: book };
    const source = `${V3_ROOT}/${book.source.path}`, sourceBytes = disk.read(source), note = `${V3_ROOT}/${book.note.path}`;
    const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`, state = `${V3_ROOT}/workspace/states/${bookId}.json`;
    const otherBookId = synthetic.otherBookId, other = `${V3_ROOT}/workspace/books/${otherBookId}.json`;
    const claims = options.ownership === "paired" ? (await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path)).map(item => `${V3_ROOT}/${item.path}`) : [];
    const paths = [state, note, ...claims, bookPath];
    return { disk, adapter, store, service, close, reload, source, sourceBytes, note, state, bookPath, other, otherBookId, request, paths, claims,
      prompt, nativeRemove, prompted: () => prompt.mock.calls.map(([file]) => file.path),
      run: (signal?: AbortSignal, stillCurrent?: () => boolean) => service.deleteRemovedBookRecords!(request, context(bookId, signal), stillCurrent) };
  } catch (cause) { close(); throw cause; }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function expectNoPluginDeletionOrBackup(f: Fixture, start: number) {
  const writes = f.disk.calls.slice(start).filter(call => isBackupRoot(call.path.split("/", 1)[0])
    || ["create", "write", "mkdir", "delete", "retire-file", "trash", "trash-local", "trash-system", "rename", "copy", "rmdir", "native-rmdir"].includes(call.method));
  expect(writes).toEqual([]);
}

describe("native removed Book record deletion", () => {
  it.each([{ desktop: false, ownership: "embedded" }, { desktop: true, ownership: "paired" }] as const)(
    "hands off exact canonical files and no EPUB or backup ($ownership)", async ({ desktop, ownership }) => {
      const f = await fixture({ desktop, ownership });
      try {
        const historical = take(await f.service.createBackup!({ profile: "full", bookId: f.request.bookId }, context(f.request.bookId)));
        const preserved = [V3_MARKER, f.other, `${historical.root}/backup-manifest.json`, `${historical.root}/${f.request.expectedDocument.source.path}`,
          `${V3_ROOT}/${readJSON(f.disk.read(f.other)).source.path}`].map(path => [path, f.disk.read(path)] as const);
        const expectedObjects = f.paths.map(path => f.disk.lookup(path));
        f.disk.removeFile(f.source);
        const start = f.disk.calls.length;
        expect(take(await f.run())).toEqual({ kind: "removed-book-records-deleted", bookId: f.request.bookId, removed: f.paths });
        expect(f.prompted()).toEqual(f.paths);
        f.prompt.mock.calls.forEach(([file], index) => expect(file).toBe(expectedObjects[index]));
        expect(f.paths.some(f.disk.exists)).toBe(false);
        for (const [path, bytes] of preserved) expect(f.disk.read(path), path).toEqual(bytes);
        expect(f.disk.exists(f.source)).toBe(false);
        expectNoPluginDeletionOrBackup(f, start);
      } finally { f.close(); }
    });

  it.each(["note", "state", "both"])("skips missing canonical records without recreating %s", async missing => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      if (missing !== "state") f.disk.removeFile(f.note);
      if (missing !== "note") f.disk.removeFile(f.state);
      const remaining = f.paths.filter(f.disk.exists), start = f.disk.calls.length;
      expect(take(await f.run()).removed).toEqual(remaining);
      expect(f.prompted()).toEqual(remaining);
      expectNoPluginDeletionOrBackup(f, start);
    } finally { f.close(); }
  });

  it.each(["active", "source", "portable-source", "stale", "shared-note", "foreign-note", "foreign-state", "pending", "foreign-workspace", "no-native"])(
    "cannot hand off an unproven record: %s", async reason => {
      const f = await fixture({ removed: reason !== "active", pending: reason === "pending", native: reason !== "no-native" });
      try {
        if (reason !== "source") f.disk.removeFile(f.source);
        if (reason === "portable-source") f.disk.write(f.source.replace(/([^/]+)$/, part => part.toUpperCase()), f.sourceBytes);
        if (reason === "stale") {
          const changed = structuredClone(f.request.expectedDocument); changed.metadata.title += " externally edited";
          f.disk.write(f.bookPath, encode(changed));
        }
        if (reason === "shared-note" || reason === "foreign-note") {
          const other = readJSON(f.disk.read(f.other));
          if (reason === "shared-note") { other.note.path = f.request.expectedDocument.note.path; f.disk.write(f.other, encode(other)); }
          else f.disk.write(f.note, f.disk.read(`${V3_ROOT}/${other.note.path}`));
        }
        if (reason === "foreign-state") f.disk.write(f.state, encode({ ...readJSON(f.disk.read(f.state)), bookId: f.otherBookId }));
        if (reason === "foreign-workspace") f.request.workspaceId = crypto.randomUUID();
        const before = f.paths.map(path => f.disk.read(path)), start = f.disk.calls.length;
        expect(await f.run()).toMatchObject({ ok: false });
        expect(f.prompt).not.toHaveBeenCalled();
        for (const [i, path] of f.paths.entries()) expect(f.disk.read(path)).toEqual(before[i]);
        expectNoPluginDeletionOrBackup(f, start);
      } finally { f.close(); }
    });

  it.each(["book-old", "state-old", "state-candidate", "numeric-state-copy"])("preserves and blocks on %s while canonical is present", async scenario => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      const old = scenario.endsWith("old"), role = scenario.startsWith("book") ? "books" : "states";
      const dir = `${V3_ROOT}/workspace/artifacts/ob-ebook-staging-${crypto.randomUUID()}/workspace/${role}`;
      const sidecar = scenario === "numeric-state-copy" ? f.state.replace(/\.json$/, " 1.json") : `${dir}/${f.request.bookId}.json${old ? ".old" : ""}`;
      if (scenario !== "numeric-state-copy") f.disk.mkdir(dir);
      const raw = f.disk.read(role === "books" ? f.bookPath : f.state);
      f.disk.write(sidecar, raw);
      expect(take(await f.store.queryJsonReplacements(context(f.request.bookId))).replacements).toEqual([]);
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.disk.read(sidecar)).toEqual(raw);
      expect(f.prompt).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("does not delete a present paired Note with an incomplete or wrong binding", async () => {
    const f = await fixture({ ownership: "paired" });
    try {
      f.disk.removeFile(f.source);
      const original = f.disk.read(f.claims[0]);
      f.disk.write(f.claims[0], encode({ workspaceId: "other" }));
      expect(await f.run()).toMatchObject({ ok: false });
      f.disk.write(f.claims[0], original);
      f.disk.removeFile(f.claims[0]);
      expect(await f.run()).toMatchObject({ ok: false });
      expect(f.prompt).not.toHaveBeenCalled();
      expect(f.disk.exists(f.note)).toBe(true);
      expect(f.disk.exists(f.bookPath)).toBe(true);
    } finally { f.close(); }
  });

  it("treats the first native false result as cancellation and permits a new explicit attempt", async () => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      f.prompt.mockResolvedValueOnce(false);
      const start = f.disk.calls.length;
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(f.prompted()).toEqual([f.state]);
      expect(f.paths.every(f.disk.exists)).toBe(true);
      f.prompt.mockClear();
      expect(take(await f.run()).removed).toEqual(f.paths);
      expect(f.prompted()).toEqual(f.paths);
      expectNoPluginDeletionOrBackup(f, start);
    } finally { f.close(); }
  });

  it("rejects a file with ambiguous folder properties before granting deletion authority", async () => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      Object.assign(f.disk.lookup(f.state)!, { children: null });
      const start = f.disk.calls.length;
      const prepared = await f.adapter.prepareRemovedBookRecordDisposal!(f.request.expectedDocument,
        readJSON(f.disk.read(V3_MARKER)), context(f.request.bookId));
      expect(prepared).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.prompt).not.toHaveBeenCalled();
      expect(f.paths.every(f.disk.exists)).toBe(true);
      expectNoPluginDeletionOrBackup(f, start);
    } finally { f.close(); }
  });

  it("spends the exact native witnesses before prompting, even when confirmation is cancelled", async () => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      const operation = context(f.request.bookId);
      const prepared = take(await f.adapter.prepareRemovedBookRecordDisposal!(f.request.expectedDocument, readJSON(f.disk.read(V3_MARKER)), operation));
      const authorize = vi.fn(async () => okResult(operation.operationId, undefined));
      f.prompt.mockResolvedValueOnce(false);
      expect(await prepared.prompt(authorize, () => true)).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(await prepared.prompt(authorize, () => true)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(authorize).toHaveBeenCalledOnce(); expect(f.prompted()).toEqual([f.state]);
      expect(f.paths.every(f.disk.exists)).toBe(true);
    } finally { f.close(); }
  });

  it.each(["same service", "fresh service"])("resumes an interrupted paired deletion through verified remaining records (%s)", async mode => {
    const f = await fixture({ ownership: "paired" });
    try {
      f.disk.removeFile(f.source);
      f.prompt.mockImplementationOnce(async file => f.nativeRemove(file)).mockImplementationOnce(async file => f.nativeRemove(file))
        .mockImplementationOnce(async file => f.nativeRemove(file)).mockResolvedValueOnce(false);
      const start = f.disk.calls.length, removed = f.paths.slice(0, 3), remaining = f.paths.slice(3);
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial", cause: { removed, remaining } } });
      expect(f.prompted()).toEqual(f.paths.slice(0, 4));
      expect(removed.some(f.disk.exists)).toBe(false);
      expect(remaining.every(f.disk.exists)).toBe(true);
      f.prompt.mockClear();
      const service = mode === "fresh service" ? (await f.reload()).service : f.service;
      expect(take(await service.deleteRemovedBookRecords!(f.request, context(f.request.bookId))).removed).toEqual(remaining);
      expect(f.prompted()).toEqual(remaining);
      expect(f.paths.some(f.disk.exists)).toBe(false);
      expectNoPluginDeletionOrBackup(f, start);
    } finally { f.close(); }
  });

  it.each(["throws before effect", "throws after effect", "true without effect", "false after effect"])(
    "reports unexpected native outcome without automatically prompting again: %s", async mode => {
      const f = await fixture();
      try {
        f.disk.removeFile(f.source);
        f.prompt.mockImplementationOnce(async file => {
          if (mode.includes("after effect")) f.nativeRemove(file);
          if (mode.startsWith("throws")) throw new Error("Native operation interrupted");
          return mode.startsWith("true");
        });
        const start = f.disk.calls.length;
        expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial", cause: { removed: [], remaining: f.paths, attempted: f.state } } });
        expect(f.prompted()).toEqual([f.state]);
        expect(f.disk.exists(f.note)).toBe(true);
        expect(f.disk.exists(f.bookPath)).toBe(true);
        expectNoPluginDeletionOrBackup(f, start);
      } finally { f.close(); }
    });

  it.each(["copied object", "edited binding", "shared Note", "returned EPUB", "closed host scope"])(
    "does not present another native prompt after %s", async change => {
      const f = await fixture({ ownership: "paired" });
      try {
        f.disk.removeFile(f.source);
        let current = true;
        f.prompt.mockImplementationOnce(async file => {
          f.nativeRemove(file);
          if (change === "copied object") f.disk.replaceIdentity(f.note, f.disk.read(f.note));
          if (change === "edited binding") f.disk.write(f.claims[0], encode({ changed: true }));
          if (change === "shared Note") {
            const other = readJSON(f.disk.read(f.other)); other.note.path = f.request.expectedDocument.note.path; f.disk.write(f.other, encode(other));
          }
          if (change === "returned EPUB") f.disk.write(f.source, f.sourceBytes);
          if (change === "closed host scope") current = false;
          return true;
        });
        expect(await f.run(undefined, () => current)).toMatchObject({ ok: false, error: { code: "partial", cause: { removed: [f.state], remaining: f.paths.slice(1) } } });
        expect(f.prompted()).toEqual([f.state]);
        expect(f.disk.exists(f.note)).toBe(true);
        expect(f.disk.exists(f.bookPath)).toBe(true);
      } finally { f.close(); }
    });

  it("native UI may await workspace reads and another Book's write without deadlocking", async () => {
    const f = await fixture();
    try {
      f.disk.removeFile(f.source);
      const other = validateBookDocumentV3(take(await f.store.readBook(f.otherBookId, context(f.otherBookId))));
      if (!other.ok) throw new Error("Invalid fixture other Book");
      f.prompt.mockImplementationOnce(async file => {
        expect(take(await f.service.listBooks(context())).some(book => book.bookId === f.request.bookId)).toBe(true);
        expect(await f.run()).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(f.service.retireForWorkspaceChange!(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(await f.service.createBackup!({ profile: "workspace" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(await f.service.setLibraryRemoval!({ ...f.request, removed: false }, context(f.request.bookId)))
          .toMatchObject({ ok: false, error: { code: "conflict", message: "Native deletion of reading records is in progress" } });
        take(await f.service.setLibraryRemoval!({ workspaceId: f.request.workspaceId, bookId: f.otherBookId,
          expectedDocument: other.value, removed: true }, context(f.otherBookId)));
        return f.nativeRemove(file);
      });
      expect(take(await f.run()).removed).toEqual(f.paths);
      expect(f.prompted()).toEqual(f.paths);
      expect(f.disk.exists(f.other)).toBe(true);
    } finally { f.close(); }
  });
});
