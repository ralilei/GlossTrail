import { expect, it } from "vitest";
import { exportBackupArchive } from "../src/data/backup-transfer";
import { okResult, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { BackupArchiveSource } from "../src/data/reader-data-contracts";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: Uint8Array) => JSON.parse(new TextDecoder().decode(value));
const jobDir = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.CLAUDE_JOB_DIR;

async function fixture(format: "paired" | "embedded", desktopApp: boolean) {
  const f = await createG4RuntimeFixture("normal", 2, 2, format), all = g4FixtureContext(), ctx = g4FixtureContext(f.bookId);
  const sourceService = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication, vaultAdapter: f.vault });
  const backup = take(await sourceService.createBackup!({ profile: format === "paired" ? "full" : "workspace", bookId: f.bookId }, ctx));
  const archive = take(await exportBackupArchive(f.vault, backup.root, all));
  const source: BackupArchiveSource = { size: archive.bytes.length, read: async (start, length, c) => okResult(c.operationId, archive.bytes.slice(start, start + length)) };
  const disk = retirementDiskVault({ desktopApp, ...(desktopApp ? { sourceCopy: "exclusive" } : {}),
    tempDirectory: jobDir ? `${jobDir}/tmp` : undefined }), store = new V3WorkspaceStore(disk.adapter);
  const service = createV3ReaderDataService({ workspaceStore: store, publicationService: f.publication, vaultAdapter: disk.adapter });
  for (const dir of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${dir}`);
  for (const member of f.files) { disk.mkdir(member.path.slice(0, member.path.lastIndexOf("/"))); disk.write(member.path, member.bytes); }
  const workspaceId = decode(disk.read(V3_MARKER)).workspaceId as string;
  take(await store.validateExistingWorkspace(all, workspaceId));
  const parsed = validateBookDocumentV3(take(await store.readBook(f.bookId, ctx)));
  if (!parsed.ok) throw new Error("Invalid fixture Book");
  take(await service.setLibraryRemoval!({ workspaceId, bookId: f.bookId, expectedDocument: parsed.value, removed: true }, ctx));
  const sourcePath = `${V3_ROOT}/${f.book.source.path}`, bookPath = `${V3_ROOT}/workspace/books/${f.bookId}.json`;
  const notePath = f.notePath, statePath = `${V3_ROOT}/workspace/states/${f.bookId}.json`;
  const note = disk.read(notePath), state = disk.read(statePath), book = disk.read(bookPath);
  disk.removeFile(sourcePath);
  return { disk, store, notePath, statePath, sourcePath, bookPath, book, note, state, workspaceId,
    restore: () => service.restoreMissingBookRecords!({ workspaceId, bookId: f.bookId, expectedSource: f.book.source, source, name: archive.fileName }, ctx),
    dispose: () => { service.dispose?.(); sourceService.dispose?.(); f.service.dispose?.(); disk.dispose(); },
  };
}

it.each(["paired", "embedded"] as const)("restores only the missing %s Note and State, without an EPUB or a membership change", async format => {
  const f = await fixture(format, true);
  try {
    f.disk.removeFile(f.notePath); f.disk.removeFile(f.statePath);
    const offset = f.disk.calls.length;
    expect(take(await f.restore())).toMatchObject({ kind: "book-records-restored", restored: ["note", "state"], preserved: [] });
    expect([...f.disk.read(f.notePath)]).toEqual([...f.note]);
    expect([...f.disk.read(f.statePath)]).toEqual([...f.state]);
    expect([...f.disk.read(f.bookPath)]).toEqual([...f.book]);
    expect(f.disk.exists(f.sourcePath)).toBe(false);
    expect(f.disk.calls.slice(offset).filter(call => call.method === "copy" && [f.notePath, f.statePath, f.bookPath, f.sourcePath].includes(call.path)))
      .toEqual([{ method: "copy", path: f.notePath }, { method: "copy", path: f.statePath }]);
  } finally { f.dispose(); }
});

it("preserves newer current progress and refuses a verified Note with incompatible Book relations", async () => {
  const f = await fixture("embedded", true);
  try {
    const newer = encode({ ...decode(f.state), revision: 91, portableView: { readingMode: "paged" } });
    f.disk.write(f.statePath, newer); f.disk.removeFile(f.notePath);
    expect(take(await f.restore())).toMatchObject({ restored: ["note"], preserved: ["state"] });
    expect([...f.disk.read(f.statePath)]).toEqual([...newer]);
    const book = decode(f.book);
    f.disk.write(f.bookPath, encode({ ...book, revision: book.revision + 1, annotations: [] }));
    f.disk.removeFile(f.notePath);
    expect(await f.restore()).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.disk.exists(f.notePath)).toBe(false);
    expect([...f.disk.read(f.statePath)]).toEqual([...newer]);
  } finally { f.dispose(); }
});

it("does not reconstruct a Note that was externally moved, and preserves current Note edits when filling State only", async () => {
  const f = await fixture("embedded", true);
  try {
    f.disk.removeFile(f.notePath); f.disk.removeFile(f.statePath);
    const moved = `${V3_ROOT}/notes/user-moved.md`, newerNote = new Uint8Array([...f.note, ...new TextEncoder().encode("\nUser edit after backup\n")]);
    f.disk.write(moved, newerNote);
    expect(await f.restore()).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.disk.exists(f.notePath)).toBe(false); expect(f.disk.exists(f.statePath)).toBe(false);
    expect([...f.disk.read(moved)]).toEqual([...newerNote]);
    f.disk.removeFile(moved); f.disk.write(f.notePath, newerNote);
    expect(take(await f.restore())).toMatchObject({ restored: ["state"], preserved: ["note"] });
    expect([...f.disk.read(f.notePath)]).toEqual([...newerNote]);
  } finally { f.dispose(); }
});

it("reports partial and preserves a competing State that appears at the real copy dispatch", async () => {
  const f = await fixture("embedded", true);
  try {
    f.disk.removeFile(f.notePath); f.disk.removeFile(f.statePath);
    const newer = encode({ ...decode(f.state), revision: 92 });
    f.disk.state.beforeCopy = path => { if (path === f.statePath) f.disk.write(path, newer); };
    expect(await f.restore()).toMatchObject({ ok: false, error: { code: "partial", cause: { restored: ["note"] } } });
    expect([...f.disk.read(f.notePath)]).toEqual([...f.note]);
    expect([...f.disk.read(f.statePath)]).toEqual([...newer]);
    expect([...f.disk.read(f.bookPath)]).toEqual([...f.book]);
    expect(f.disk.exists(f.sourcePath)).toBe(false);
    f.disk.state.beforeCopy = undefined;
    expect(take(await f.restore())).toMatchObject({ restored: [], preserved: ["note", "state"] });
    expect([...f.disk.read(f.statePath)]).toEqual([...newer]);
  } finally { f.dispose(); }
});

it("reports unknown publication as partial rather than treating it as a clean refusal or replaying it", async () => {
  const f = await fixture("embedded", true);
  try {
    f.disk.removeFile(f.statePath);
    let calls = 0;
    Object.defineProperty(f.disk.adapter, "restoreBookRecordIfAbsent", { value: async () => {
      ++calls;
      f.disk.write(f.statePath, f.state);
      throw new Error("Host response lost after commit");
    } });
    expect(await f.restore()).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(calls).toBe(1);
    expect(take(await f.restore())).toMatchObject({ restored: [], preserved: ["note", "state"] });
    expect(calls).toBe(1);
    expect([...f.disk.read(f.statePath)]).toEqual([...f.state]);
  } finally { f.dispose(); }
});

it("does not emulate exclusive creation on mobile, and treats already present records as a zero-write confirmation", async () => {
  const f = await fixture("embedded", false);
  try {
    expect(f.disk.adapter.restoreBookRecordIfAbsent).toBeUndefined();
    const offset = f.disk.calls.length;
    expect(take(await f.restore())).toMatchObject({ restored: [], preserved: ["note", "state"] });
    f.disk.removeFile(f.statePath);
    expect(await f.restore()).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.disk.exists(f.statePath)).toBe(false);
    expect(f.disk.calls.slice(offset).filter(call => call.method !== "read")).toEqual([]);
  } finally { f.dispose(); }
});
