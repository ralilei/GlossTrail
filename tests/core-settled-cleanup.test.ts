import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Disposable physical fixtures only.
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import type { SettledWorkingCopyRemoval } from "../src/data/adapter-contracts";
import { freezeWorkingCopyEvidence, retireSettledWorkingCopy } from "../src/data/working-copy-retirement";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import * as artifactTools from "../src/data/internal-artifact-tools";
import type { BookDocumentV3 } from "../src/data/v3-models";
import { type OperationContext, type Result } from "../src/data/contracts";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { retirementDiskVault, type RetirementDiskVaultOptions } from "./helpers/retirement-disk-vault";
const fixtures: ReturnType<typeof retirementDiskVault>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); vi.useRealTimers(); });
const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const ctx = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const bookId = "12345678-1234-4234-8234-123456789abc";
const time = "2026-11-03T00:00:00.000Z";
function take<T>(result: Result<T>): T { if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`); return result.value; }
async function seed(options: RetirementDiskVaultOptions = {}) {
  const f = retirementDiskVault(options); fixtures.push(f);
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(path => `${V3_ROOT}/${path}`)]) f.mkdir(path);
  f.write(V3_MARKER, encode({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "settled-core", createdAt: time }));
  const source = encode("test EPUB bytes");
  const sha = (await freezeWorkingCopyEvidence("", source)).sha256;
  const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Core cleanup fixture", authors: [], format: "epub" }, source: { path: "library/core.epub", sha256: sha, byteSize: source.length },
    note: { path: "notes/core.md", format: "reading-notes-v3" }, annotations: [], createdAt: time, updatedAt: time };
  f.write(`${V3_ROOT}/${book.source.path}`, source); f.write(`${V3_ROOT}/workspace/books/${bookId}.json`, encode(book));
  f.write(`${V3_ROOT}/${book.note.path}`, encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n`));
  const store = new V3WorkspaceStore(f.adapter); take(await store.validateExistingWorkspace(ctx()));
  return { ...f, store, book, source };
}
const stages = (f: Awaited<ReturnType<typeof seed>>) => [
  ...f.lookup("").children,
  ...(f.lookup(V3_ARTIFACTS)?.children ?? []),
].filter((node: { path: string }) => node.path.slice(node.path.lastIndexOf("/") + 1).startsWith("ob-ebook-staging-"));
async function write(f: Awaited<ReturnType<typeof seed>>, before: BookDocumentV3, after: BookDocumentV3, context: OperationContext) {
  return take(await f.store.writeBook({ bookId: before.bookId, precondition: { kind: "update", expectedRevision: before.revision }, expectedDocument: before, payload: after }, context));
}
async function ownedCopy(options: RetirementDiskVaultOptions = {}) {
  const f = await seed(options), context = ctx(), root = `ob-ebook-staging-${crypto.randomUUID()}`, file = `${root}/workspace/books/${bookId}.json.old`;
  for (const path of [root, `${root}/workspace`, `${root}/workspace/books`]) take(await f.adapter.mkdir(path, context));
  const old = encode("exact previous bytes"); take(await f.adapter.create(file, old, context));
  const request: SettledWorkingCopyRemoval = { kind: "json-replacement", root, directories: [root, `${root}/workspace`, `${root}/workspace/books`],
    files: [await freezeWorkingCopyEvidence(file, old)], guards: [{ path: V3_MARKER, expectedRaw: f.read(V3_MARKER) },
      { path: `${V3_ROOT}/workspace/books/${bookId}.json`, expectedRaw: f.read(`${V3_ROOT}/workspace/books/${bookId}.json`) }] };
  // Validate setup separately: the initial workspace marker check subscribes too.
  expect(f.listenerCount()).toBe(0);
  expect(f.state.unsubscriptions).toEqual(f.state.subscriptions);
  f.state.subscriptions.length = f.state.unsubscriptions.length = 0;
  return { ...f, context, root, file, old, request };
}

async function startIndexObservation(f: Awaited<ReturnType<typeof ownedCopy>>, context = f.context) {
  let subscribed!: () => void;
  const ready = new Promise<void>(resolve => { subscribed = resolve; });
  // Only the post-removal index reconciliation starts the 1500ms observation.
  f.state.onSubscribe = () => { if (!f.exists(f.root)) subscribed(); };
  const result = f.adapter.removeSettledWorkingCopy(f.request, context);
  await ready;
  return { result };
}

describe("production adapter exact ownership and irreversible removal", () => {
  it.each(["modified file", "stat only", "same stat event", "earlier guard", "working ancestor", "new member", "unrelated"])(
    "retains ownership evidence during the final guard read (%s)", async mode => {
      const f = await ownedCopy(), original = f.lookup(f.file), external = encode("external changes to the previous version");
      const lastGuard = f.request.guards!.at(-1)!.path;
      let checks = 0;
      f.state.beforeSourceRead = path => {
        if (path !== lastGuard || ++checks !== 2) return;
        if (mode === "modified file" || mode === "stat only") {
          f.write(f.file, external);
          expect(f.lookup(f.file)).toBe(original);
          if (mode === "modified file") f.emit("modify", original);
        }
        if (mode === "same stat event") f.emit("modify", original);
        if (mode === "earlier guard") {
          f.write(V3_MARKER, encode("other workspace"));
          f.emit("modify", f.lookup(V3_MARKER));
        }
        if (mode === "working ancestor") f.emit("rename", f.lookup(`${f.root}/workspace`));
        if (mode === "new member") {
          const incoming = `${f.root}/external.json`;
          f.write(incoming, external); f.emit("create", f.lookup(incoming));
        }
        if (mode === "unrelated") f.emit("modify", { path: `${f.root}-other/workspace/books/other.json.old` });
      };
      const result = await f.adapter.removeSettledWorkingCopy(f.request, f.context);
      expect(checks).toBe(2);
      const changed = mode !== "unrelated";
      expect(f.calls.filter(c => c.method === "retire-file")).toHaveLength(changed ? 0 : 1);
      if (changed) {
        expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect([...f.read(f.file)]).toEqual([...(mode === "modified file" || mode === "stat only" ? external : f.old)]);
      } else expect(result.ok).toBe(true);
      expect(f.listenerCount()).toBe(0);
    },
  );
  it("rejects discovered historical ownership even with identical bytes and UUID", async () => {
    const f = await ownedCopy();
    const fresh = new ObsidianVaultAdapter(f.host as unknown as Vault);
    expect(await fresh.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(Array.from(f.read(f.file))).toEqual(Array.from(f.old)); expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
  });
  it("refuses another operation or a missing canonical guard despite known owned bytes", async () => {
    const f = await ownedCopy();
    expect(await f.adapter.removeSettledWorkingCopy(f.request, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await f.adapter.removeSettledWorkingCopy({ ...f.request, guards: f.request.guards!.slice(0, 1) }, f.context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.exists(f.file)).toBe(true); expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
  });
  it.each(["file-identity", "root-identity", "foreign-member", "old-edit", "guard-edit"])("preserves observed %s before dispatch", async mode => {
    const f = await ownedCopy();
    if (mode === "file-identity") f.replaceIdentity(f.file, f.old);
    if (mode === "root-identity") { const original = f.host.getAbstractFileByPath; f.host.getAbstractFileByPath = path => path === f.root ? { ...original(path) } : original(path); }
    if (mode === "foreign-member") f.write(`${f.root}/workspace/books/unknown.json`, encode("foreign"));
    if (mode === "old-edit") f.write(f.file, encode("external old"));
    if (mode === "guard-edit") f.write(V3_MARKER, encode("external marker"));
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.exists(f.file)).toBe(true); expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
  });
  it.each(["unchanged", "extra member", "replaced file", "changed guard"])(
    "rechecks the on-demand folder index before retirement (%s)", async mode => {
      const f = await ownedCopy({ listOnDemand: true });
      const folder = `${f.root}/workspace/books`;
      const index = f.lookup(folder);
      expect(index.children).toHaveLength(1);
      if (mode === "extra member") f.write(`${folder}/other.json`, encode("foreign"));
      if (mode === "replaced file") f.replaceIdentity(f.file, encode("external replacement"));
      if (mode === "changed guard") f.write(V3_MARKER, encode("another workspace"));
      const result = await retireSettledWorkingCopy(f.adapter, f.request, f.context);
      const retire = mode === "unchanged";
      expect(result).toMatchObject({ cleanup: { status: retire ? "retired" : "retained" } });
      expect(f.exists(f.file)).toBe(!retire);
      expect(f.calls.some(call => call.method === "retire-file")).toBe(retire);
      if (mode === "extra member") {
        expect(f.lookup(folder)).toBe(index);
        expect(index.children).toHaveLength(2);
        expect(new TextDecoder().decode(f.read(`${folder}/other.json`))).toBe("foreign");
      }
    });
  it("uses the host adapter only for the exact transaction file", async () => {
    const f = await ownedCopy();
    const original = f.lookup(f.file);
    const unlink = vi.spyOn(f.host.adapter, "remove");
    const vaultDelete = vi.spyOn(f.host, "delete").mockRejectedValue(new Error("unexpected SDK deletion route"));
    const observer = vi.fn();
    const ref = f.host.on("delete", observer);
    try {
      expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: true });
      expect(unlink).toHaveBeenCalledExactlyOnceWith(f.file);
      expect(vaultDelete).not.toHaveBeenCalled();
      expect(observer).toHaveBeenCalledExactlyOnceWith(original);
      for (const guard of f.request.guards!) expect("expectedRaw" in guard && guard.expectedRaw).toEqual(f.read(guard.path));
      expect(f.measure().trashBytes).toBe(0);
    } finally {
      f.host.offref(ref);
    }
  });

  it.each(["late-error-absent", "late-error-replacement", "error-same-identity"])("independently observes %s and never re-dispatches", async mode => {
    const f = await ownedCopy(), remove = f.host.adapter.remove;
    f.host.adapter.remove = async (path) => {
      if (mode !== "error-same-identity") await remove(path);
      if (mode === "late-error-replacement") f.write(f.file, encode("same-name external bytes"));
      throw new Error("host deletion error");
    };
    const first = await f.adapter.removeSettledWorkingCopy(f.request, f.context);
    expect(first).toMatchObject({ ok: false, error: { code: "partial", cause: { observation: mode === "late-error-absent" ? "absent" : mode === "late-error-replacement" ? "replacement-present" : "same-identity-present" } } });
    const offset = f.calls.length;
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    expect(f.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
    if (mode === "late-error-replacement") expect(Array.from(f.read(f.file))).toEqual(Array.from(encode("same-name external bytes")));
  });
  it.each(["create", "rename"])("old operation cannot adopt another operation's same-byte %s replacement", async method => {
    const f = await ownedCopy(), other = ctx();
    f.removeFile(f.file);
    if (method === "create") take(await f.adapter.create(f.file, f.old, other));
    else {
      const transfer = `${f.root}/workspace/books/transfer.json.old`;
      take(await f.adapter.create(transfer, f.old, other)); take(await f.adapter.rename(transfer, f.file, other));
    }
    const replacement = f.lookup(f.file), offset = f.calls.length;
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    expect(f.lookup(f.file)).toBe(replacement); expect(Array.from(f.read(f.file))).toEqual(Array.from(f.old));
    expect(f.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
  });
  it.each(["create", "rename"])("dispatched path cannot be reauthorized by same-operation same-byte %s", async method => {
    const f = await ownedCopy(), remove = f.host.adapter.remove;
    f.host.adapter.remove = async (path) => { await remove(path); throw new Error("late deletion failure"); };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "partial" } });
    f.host.adapter.remove = remove;
    if (method === "create") take(await f.adapter.create(f.file, f.old, f.context));
    else {
      const transfer = `${f.root}/workspace/books/transfer.json.old`;
      take(await f.adapter.create(transfer, f.old, f.context)); take(await f.adapter.rename(transfer, f.file, f.context));
    }
    const replacement = f.lookup(f.file), offset = f.calls.length;
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    expect(f.lookup(f.file)).toBe(replacement); expect(Array.from(f.read(f.file))).toEqual(Array.from(f.old));
    expect(f.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
    expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(1);
  });
  it.each([
    { phase: "before-first-cleanup", sameContext: true }, { phase: "before-first-cleanup", sameContext: false },
    { phase: "after-success", sameContext: true }, { phase: "after-success", sameContext: false },
    { phase: "after-late-error", sameContext: true }, { phase: "after-late-error", sameContext: false },
  ])("never reauthorizes a recreated root ($phase, sameContext=$sameContext)", async ({ phase, sameContext }) => {
    const f = await ownedCopy(), originalRoot = f.lookup(f.root);
    if (phase === "after-success") take(await f.adapter.removeSettledWorkingCopy(f.request, f.context));
    else {
      if (phase === "after-late-error") {
        const remove = f.host.adapter.remove;
        f.host.adapter.remove = async (path) => { await remove(path); throw new Error("late root cleanup failure"); };
        expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "partial" } });
        f.host.adapter.remove = remove;
      } else f.removeFile(f.file);
      // Model external removal of the original now-empty tree, not a recursive product API.
      for (const directory of [...f.request.directories].reverse()) await f.host.adapter.rmdir(directory, false);
    }
    const recreatedContext = sameContext ? f.context : ctx();
    for (const directory of f.request.directories) take(await f.adapter.mkdir(directory, recreatedContext));
    take(await f.adapter.create(f.file, f.old, recreatedContext));
    const replacementRoot = f.lookup(f.root), replacement = f.lookup(f.file), offset = f.calls.length;
    expect(replacementRoot).not.toBe(originalRoot);
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    // Changing the caller to the recreating operation must not grant authority either.
    expect(await f.adapter.removeSettledWorkingCopy(f.request, recreatedContext)).toMatchObject({ ok: false });
    expect(f.lookup(f.root)).toBe(replacementRoot); expect(f.lookup(f.file)).toBe(replacement);
    expect(Array.from(f.read(f.file))).toEqual(Array.from(f.old));
    expect(f.calls.slice(offset).some(call => call.method === "retire-file" || call.method === "rmdir" || call.method === "trash")).toBe(false);
  });
  it.each([false, true])("keeps EPUB's distinct original role operations without adopting replaced roles (replaced=%s)", async replaced => {
    const f = await seed(), prepare = ctx(), source = ctx(), settle = ctx(), root = `ob-ebook-staging-import-${crypto.randomUUID()}`;
    for (const directory of [root, `${root}/workspace`]) take(await f.adapter.mkdir(directory, prepare));
    const intent = `${root}/workspace/import.json`, receipt = `${root}/workspace/import-source.json`, terminal = `${root}/workspace/import-settled.json`;
    const evidence = encode("exact role bytes");
    take(await f.adapter.create(intent, evidence, prepare)); take(await f.adapter.create(receipt, evidence, source)); take(await f.adapter.create(terminal, evidence, settle));
    if (replaced) { f.removeFile(intent); take(await f.adapter.create(intent, evidence, ctx())); }
    const request: SettledWorkingCopyRemoval = { kind: "epub-import", root, directories: [root, `${root}/workspace`],
      files: await Promise.all([receipt, intent, terminal].map(path => freezeWorkingCopyEvidence(path, evidence))),
      guards: [{ path: V3_MARKER, expectedRaw: f.read(V3_MARKER) }, { path: `${V3_ROOT}/workspace/books/${bookId}.json`, expectedRaw: f.read(`${V3_ROOT}/workspace/books/${bookId}.json`) }] };
    expect(await f.adapter.removeSettledWorkingCopy(request, settle)).toMatchObject({ ok: !replaced });
    expect(f.exists(intent)).toBe(replaced);
    expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(replaced ? 0 : 3);
    expect(f.measure().trashBytes).toBe(0);
  });
  it("stops before later files when a canonical guard changes after partial cleanup", async () => {
    const f = await ownedCopy(), second = `${f.root}/workspace/books/second.json.old`;
    take(await f.adapter.create(second, encode("second previous"), f.context));
    const secondCanonical = `${V3_ROOT}/workspace/books/second.json`;
    f.write(secondCanonical, encode("second committed"));
    const request = { ...f.request, files: [...f.request.files, await freezeWorkingCopyEvidence(second, encode("second previous"))],
      guards: [...f.request.guards!, { path: secondCanonical, expectedRaw: encode("second committed") }] };
    f.state.afterFile = () => f.write(V3_MARKER, encode("changed after first deletion"));
    expect(await f.adapter.removeSettledWorkingCopy(request, f.context)).toMatchObject({ ok: false });
    expect(f.exists(f.file)).toBe(false); expect(f.exists(second)).toBe(true);
    expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(1);
  });
  it("releases only an empty P1 candidate; necessary records and foreign arrivals survive", async () => {
    const f = await seed(), root = `ob-ebook-asset-import-${crypto.randomUUID()}`;
    f.mkdir(`${root}/candidate`); f.write(`${root}/intent.json`, encode("necessary P1 intent"));
    take(await f.adapter.removeEmptyTemporaryDirectory(`${root}/candidate`, ctx()));
    expect(await f.adapter.removeEmptyTemporaryDirectory(root, ctx())).toMatchObject({ ok: false });
    expect(f.exists(`${root}/intent.json`)).toBe(true);
    expect(await f.adapter.removeEmptyTemporaryDirectory(`${root}/records`, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });
});

describe("observed desktop rm incompatibility", () => {
  it.each([
    { code: "ENOTEMPTY", syscall: "rmdir", errno: -39 },
    { code: "EACCES", syscall: "rm", errno: -13 },
    { code: "EISDIR", syscall: "rm", errno: 21 },
    { code: "ERR_FS_EISDIR", syscall: "rmdir", errno: 21 },
    { code: "ERR_FS_EISDIR", syscall: "rm", errno: "21" },
    { message: "ERR_FS_EISDIR rm errno 21" },
  ])("does not mask another host failure %j", async error => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    f.host.adapter.rmdir = async () => { throw error; };
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
    expect(f.exists(`${f.root}/workspace/books`)).toBe(true); expect(f.measure().trashBytes).toBe(0);
  });
  it("does not load Node on mobile even when the host throws the observed error", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: false });
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.state.moduleLoads).toEqual([]); expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it("does not use Node when the public empty-only primitive succeeds", async () => {
    const f = await ownedCopy({ desktopApp: true });
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retired" } });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it("supports an explicitly settled no-file request without granting a path-only caller", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    f.removeFile(f.file);
    expect(await f.adapter.removeSettledWorkingCopy({ ...f.request, files: [] }, f.context)).toMatchObject({ ok: true });
    expect(f.exists(f.root)).toBe(false); expect(f.calls.filter(call => call.method === "native-rmdir")).toHaveLength(3);
  });
  it("does not grant Node removal to a path-only caller, even for a registered empty directory", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    f.removeFile(f.file);
    expect(await f.adapter.removeEmptyTemporaryDirectory(`${f.root}/workspace/books`, f.context)).toMatchObject({ ok: false });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it("does not adopt historical directories in a fresh desktop adapter", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    const fresh = new ObsidianVaultAdapter(f.host as unknown as Vault, { desktopApp: true, view: {} as Window });
    expect(await fresh.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.exists(f.file)).toBe(true); expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it.each(["foreign.txt", ".hidden-sync-member"])("physical rmdir refuses late member %s without replaying the committed file", async member => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), foreign = `${f.root}/workspace/books/${member}`;
    f.state.beforeNativeRmdir = () => f.write(foreign, encode("late external bytes"));
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.exists(f.file)).toBe(false); expect(Array.from(f.read(foreign))).toEqual(Array.from(encode("late external bytes")));
    const offset = f.calls.length;
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.calls.slice(offset).some(call => ["retire-file", "native-rmdir", "trash", "write", "create", "rename"].includes(call.method))).toBe(false);
    expect(f.measure().trashBytes).toBe(0);
  });
  it.each(["host-node", "physical-directory", "symlink", "ancestor-symlink", "escaped-path"])("rejects %s replacement before directory dispatch", async mode => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), leaf = `${f.root}/workspace/books`;
    f.state.afterFile = () => {
      if (mode === "host-node") {
        const original = f.host.getAbstractFileByPath;
        f.host.getAbstractFileByPath = path => path === leaf ? { ...original(path) } : original(path);
      } else if (mode === "escaped-path") f.host.adapter.getFullPath = path => f.physical(`../${path}`);
      else {
        const changed = mode === "ancestor-symlink" ? `${f.root}/workspace` : leaf;
        renameSync(f.physical(changed), f.physical(`${changed}-displaced`));
        if (mode === "physical-directory") mkdirSync(f.physical(changed));
        else symlinkSync(f.physical(`${changed}-displaced`), f.physical(changed), "dir");
      }
    };
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
    expect(f.calls.some(call => call.method === "rmdir")).toBe(false);
    expect(f.exists(leaf)).toBe(true); expect(f.measure().trashBytes).toBe(0);
  });
  it("settles when the public delete event catches up after 250ms without re-dispatching deletion", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f);
    let settled = false; void result.then(() => { settled = true; });
    const calls = f.calls.length;
    expect(f.exists(f.root)).toBe(false); expect(f.lookup(f.root)).not.toBeNull();
    expect(f.listenerCount()).toBe(3); expect(settled).toBe(false);
    setTimeout(() => f.reconcileDirectoryIndexes(), 250);
    await vi.advanceTimersByTimeAsync(249); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ ok: true }); expect(f.lookup(f.root)).toBeNull();
    expect(f.calls).toHaveLength(calls); expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(f.state.unsubscriptions).toEqual(["modify", "rename", "delete", "create", "delete", "create", "rename"]);
    f.emit("delete"); await vi.advanceTimersByTimeAsync(2000);
    expect(f.calls).toHaveLength(calls); expect(f.listenerCount()).toBe(0);
  });
  it("waits for every original directory rather than settling on the first delete event", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f);
    let settled = false; void result.then(() => { settled = true; });
    f.reconcileDirectoryIndex(`${f.root}/workspace/books`); await Promise.resolve();
    expect(settled).toBe(false); expect(f.listenerCount()).toBe(3);
    f.reconcileDirectoryIndexes(); expect(await result).toMatchObject({ ok: true });
    expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds a permanently stale index at 1500ms and releases listeners/timer without replay", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f);
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1499); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ ok: false, error: { code: "partial", cause: { status: "timeout" } } });
    expect(f.exists(f.root)).toBe(false); expect(f.lookup(f.root)).not.toBeNull();
    expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    const offset = f.calls.length;
    f.reconcileDirectoryIndexes(); await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toMatchObject({ ok: false, error: { cause: { status: "timeout" } } });
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    expect(f.calls.slice(offset).some(call => ["retire-file", "native-rmdir", "trash"].includes(call.method))).toBe(false);
  });
  it("rejects a same-name replacement immediately during index observation and never deletes it", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f), calls = f.calls.length;
    f.mkdir(f.root); f.write(`${f.root}/foreign.txt`, encode("replacement bytes"));
    const replacement = f.replaceDirectoryIndex(f.root);
    expect(await result).toMatchObject({ ok: false, error: { code: "partial", cause: { status: "replacement" } } });
    expect(f.lookup(f.root)).toBe(replacement);
    expect(Array.from(f.read(`${f.root}/foreign.txt`))).toEqual(Array.from(encode("replacement bytes")));
    expect(f.calls).toHaveLength(calls); expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("closes delete-event registration races by rechecking all original indexes before arming a timer", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      f.state.onSubscribe = event => { if (!f.exists(f.root) && event === "delete") f.reconcileDirectoryIndexes(); };
      expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: true });
      expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
      expect(f.state.subscriptions).toEqual(["modify", "rename", "delete", "create", "delete", "create", "rename"]);
      expect(f.state.unsubscriptions).toEqual(["modify", "rename", "delete", "create", "delete", "create", "rename"]);
      // A timer that was armed then cleared is not equivalent to no registration.
      expect(schedule.mock.calls.some(([, delay]) => delay === 1500)).toBe(false);
    } finally { schedule.mockRestore(); }
  });
  it("reads indexes once more at the deadline when an otherwise healthy delete event was missed", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f);
    const lookup = f.host.getAbstractFileByPath;
    f.host.getAbstractFileByPath = path => f.request.directories.includes(path) ? null : lookup(path);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toMatchObject({ ok: true }); expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("does not rewrite physically committed cleanup as cancelled while waiting for the watcher", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true }), controller = new AbortController();
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f, { ...f.context, signal: controller.signal });
    const calls = f.calls.length;
    controller.abort(); f.reconcileDirectoryIndexes();
    expect(await result).toMatchObject({ ok: true }); expect(f.calls).toHaveLength(calls);
    expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("releases all index listeners and the timer when public lookup fails", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true });
    vi.useFakeTimers();
    const { result } = await startIndexObservation(f);
    f.host.getAbstractFileByPath = () => { throw new Error("host index read failed"); };
    f.emit("delete");
    expect(await result).toMatchObject({ ok: false, error: { code: "partial", cause: { status: "failed" } } });
    expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("never dispatches with an incomplete retirement observer", async () => {
    const f = await ownedCopy(), on = f.host.on;
    f.host.on = (event, listener) => {
      if (event === "create") throw new Error("cannot observe new evidence");
      return on(event, listener);
    };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false });
    expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
    expect([...f.read(f.file)]).toEqual([...f.old]);
    expect(f.state.unsubscriptions).toEqual(["modify", "rename", "delete"]);
    expect(f.listenerCount()).toBe(0);
  });
  it("attempts all retirement observer releases after an in-place edit even when one offref fails", async () => {
    const f = await ownedCopy(), offref = f.host.offref;
    let edited = false;
    f.state.beforeSourceRead = path => {
      if (path !== f.file || !f.listenerCount() || edited) return;
      edited = true; f.emit("modify", f.lookup(f.file));
    };
    f.host.offref = ref => { offref(ref); if (ref.event === "modify") throw new Error("offref threw after release"); };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(edited).toBe(true);
    expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
    expect(f.state.unsubscriptions).toEqual(["modify", "rename", "delete", "create"]);
    expect(f.listenerCount()).toBe(0);
  });
  it("releases earlier listeners if later event registration throws", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true, staleDirectoryIndex: true }), on = f.host.on;
    vi.useFakeTimers();
    f.host.on = (event, listener) => { if (!f.exists(f.root) && event === "create") throw new Error("listener registration failed"); return on(event, listener); };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "partial", cause: { status: "failed" } } });
    expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("attempts every listener release even when an offref call throws", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), offref = f.host.offref;
    vi.useFakeTimers();
    f.host.offref = ref => { offref(ref); if (ref.event === "rename" && f.state.subscriptions.length === 7) throw new Error("offref threw after release"); };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, f.context)).toMatchObject({ ok: false, error: { code: "partial", cause: { status: "failed" } } });
    expect(f.state.unsubscriptions).toHaveLength(7); expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("stops after partial directory cleanup without retrying the settled business", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    f.state.beforeNativeRmdir = path => { if (path === `${f.root}/workspace`) throw new Error("native parent removal refused"); };
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.exists(`${f.root}/workspace/books`)).toBe(false); expect(f.exists(f.root)).toBe(true); expect(f.exists(f.file)).toBe(false);
    const offset = f.calls.length;
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.calls.slice(offset).some(call => ["retire-file", "native-rmdir", "trash"].includes(call.method))).toBe(false);
  });
  it("refuses a physical replacement arriving after the public EISDIR failure", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), leaf = `${f.root}/workspace/books`, remove = f.host.adapter.rmdir;
    f.host.adapter.rmdir = async (path, recursive) => {
      try { await remove(path, recursive); }
      catch (cause) {
        renameSync(f.physical(leaf), f.physical(`${leaf}-displaced`)); mkdirSync(f.physical(leaf));
        throw cause;
      }
    };
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.exists(leaf)).toBe(true); expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it("does not dispatch Node after cancellation during the failed public call", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), controller = new AbortController();
    f.host.adapter.rmdir = async () => { controller.abort(); throw { code: "ERR_FS_EISDIR", syscall: "rm", errno: 21 }; };
    expect(await f.adapter.removeSettledWorkingCopy(f.request, { ...f.context, signal: controller.signal })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false); expect(f.exists(f.root)).toBe(true);
  });
  it("does not retry a late native failure against a same-name replacement", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true }), leaf = `${f.root}/workspace/books`, foreign = `${leaf}/foreign.txt`;
    f.state.afterNativeRmdir = () => { f.mkdir(leaf); f.write(foreign, encode("replacement bytes")); throw new Error("native removal threw after dispatch"); };
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    const offset = f.calls.length;
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.calls.slice(offset).some(call => ["retire-file", "native-rmdir", "trash"].includes(call.method))).toBe(false);
    expect(Array.from(f.read(foreign))).toEqual(Array.from(encode("replacement bytes")));
  });
  it("reproduces ERR_FS_EISDIR with the old file absent and its index already gone", async () => {
    const f = await ownedCopy({ observedRm: true });
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retained" } });
    expect(f.exists(f.file)).toBe(false); expect(f.lookup(f.file)).toBeNull();
    expect(f.exists(`${f.root}/workspace/books`)).toBe(true);
    await expect(f.host.adapter.rmdir(`${f.root}/workspace/books`, false)).rejects.toMatchObject({ code: "ERR_FS_EISDIR", syscall: "rm", errno: 21 });
    expect(f.calls.some(call => call.method === "native-rmdir")).toBe(false);
  });
  it("removes only registered settled directories using physical nonrecursive rmdir after host EISDIR", async () => {
    const f = await ownedCopy({ observedRm: true, desktopApp: true });
    const before = f.measure(), canonical = f.read(`${V3_ROOT}/workspace/books/${bookId}.json`);
    expect(await retireSettledWorkingCopy(f.adapter, f.request, f.context)).toMatchObject({ cleanup: { status: "retired" } });
    expect(f.exists(f.root)).toBe(false); expect(f.lookup(f.file)).toBeNull();
    expect(f.read(`${V3_ROOT}/workspace/books/${bookId}.json`)).toEqual(canonical);
    expect(f.measure().directories).toBe(before.directories - 3); expect(f.measure().trashBytes).toBe(0);
    expect(f.calls.filter(call => call.method === "native-rmdir").map(call => call.path)).toEqual([...f.request.directories].reverse());
    for (const call of f.calls.filter(call => call.method === "native-rmdir")) {
      expect(f.calls.findIndex(candidate => candidate.method === "rmdir" && candidate.path === call.path)).toBeLessThan(f.calls.indexOf(call));
    }
  });
});

describe("artifact path tool wiring without a visibility host", () => {
  it("uses the original IDs and mkdir order for state and Book, without changing settlement ownership", async () => {
    const f = await seed(), context = ctx();
    const ids = ["12345678-1234-4234-8234-123456789ab1", "12345678-1234-4234-8234-123456789ab2"] as const;
    const random = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(ids[0]).mockReturnValueOnce(ids[1]);
    const describe = vi.spyOn(artifactTools, "describeArtifacts"), mkdir = vi.spyOn(f.adapter, "mkdir");
    try {
      const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 };
      take(await f.store.writeState({ bookId, precondition: { kind: "create" }, payload: state }, context));
      const after = { ...f.book, revision: 1 };
      await write(f, f.book, after, context);
      expect(random).toHaveBeenCalledTimes(2);
      expect(describe.mock.calls.map(([spec]) => spec)).toEqual([
        { kind: "json-replacement", id: ids[0], area: "states", bookId },
        { kind: "json-replacement", id: ids[1], area: "books", bookId },
      ]);
      expect(mkdir.mock.calls.map(([path]) => path)).toEqual(ids.flatMap((id, index) => {
        const root = `${V3_ARTIFACTS}/ob-ebook-staging-${id}`;
        return [root, `${root}/workspace`, `${root}/workspace/${index ? "books" : "states"}`];
      }));
      for (const [, actualContext] of mkdir.mock.calls) expect(actualContext).toEqual(context);
      expect([...f.read(`${V3_ROOT}/workspace/states/${bookId}.json`)]).toEqual([...encode(state)]);
      expect([...f.read(`${V3_ROOT}/workspace/books/${bookId}.json`)]).toEqual([...encode(after)]);
      expect(stages(f).map((node: { path: string }) => node.path)).toEqual([`${V3_ARTIFACTS}/ob-ebook-staging-${ids[1]}`]);
      take(await f.store.retireBookWorkingCopies(bookId, after, context));
      expect(stages(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
    } finally { random.mockRestore(); describe.mockRestore(); mkdir.mockRestore(); }
  });
  it("retires only the verified independent EPUB skeleton without introducing an import checkpoint", async () => {
    const f = await seed(), context = ctx(), source = encode("new independent EPUB bytes");
    const describe = vi.spyOn(artifactTools, "describeArtifacts"), retirement = vi.spyOn(f.adapter, "removeSettledWorkingCopy");
    try {
      const receipt = take(await f.store.stageSource({ source: { sourceId: "new-source", format: "epub", relativePath: "library/new.epub" },
        metadata: { title: "New source", authors: [], format: "epub" }, bytes: source }, context));
      expect(describe).toHaveBeenCalledOnce();
      expect(describe.mock.calls[0]![0]).toEqual({ kind: "epub-source", id: expect.any(String), sourcePath: "library/new.epub" });
      expect(receipt).toMatchObject({ path: "library/new.epub", byteSize: source.length, cleanup: { status: "retired" } });
      expect([...f.read(`${V3_ROOT}/library/new.epub`)]).toEqual([...source]);
      expect([...f.read(`${V3_ROOT}/library/core.epub`)]).toEqual([...f.source]);
      expect(retirement).toHaveBeenCalledOnce();
      const [removal] = retirement.mock.calls[0]!;
      expect(removal.files).toEqual([]);
      expect(removal.directories).toEqual([removal.root, `${removal.root}/library`]);
      expect(removal.guards?.map(guard => guard.path)).toEqual([V3_MARKER, `${V3_ROOT}/library/new.epub`]);
      const marker = removal.guards![0];
      expect("expectedRaw" in marker && [...marker.expectedRaw]).toEqual([...f.read(V3_MARKER)]);
      expect(removal.guards![1]).toEqual({ path: `${V3_ROOT}/library/new.epub`, sha256: receipt.sha256, byteSize: source.length });
      expect(stages(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
    } finally { describe.mockRestore(); retirement.mockRestore(); }
  });
});

describe("business-scoped compact cleanup responsibility", () => {
  it("settles a legal >1MiB BookDocument without dropping its old-copy responsibility", async () => {
    const f = await seed(), context = ctx(), before = { ...f.book, futureExtension: "x".repeat(1024 * 1024 + 17) };
    f.write(`${V3_ROOT}/workspace/books/${bookId}.json`, encode(before));
    const after = { ...before, revision: 1 }; await write(f, before, after, context);
    expect(stages(f)).toHaveLength(1);
    expect(await f.store.retireBookWorkingCopies(bookId, after, context)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(stages(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
    expect(new TextDecoder().decode(f.read(`${V3_ROOT}/workspace/books/${bookId}.json`))).toBe(JSON.stringify(after));
  });
  it("keeps every responsibility across 40 distinct books, with no 32-item eviction", async () => {
    const f = await seed({ listOnDemand: true }), owned: { book: BookDocumentV3; context: OperationContext }[] = [];
    for (let index = 0; index < 40; index++) {
      const id = crypto.randomUUID(), context = ctx();
      const before = { ...f.book, bookId: id, source: { path: `library/book-${index}.epub`, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize }, note: { ...f.book.note, path: `notes/book-${index}.md` } };
      f.write(`${V3_ROOT}/workspace/books/${id}.json`, encode(before)); f.write(`${V3_ROOT}/${before.source.path}`, f.source);
      for (const claim of await bookNoteOwnershipFiles("settled-core", id, before.note.path)) {
        f.write(`${V3_ROOT}/${claim.path}`, claim.bytes);
      }
      const after = { ...before, revision: 1 }; await write(f, before, after, context); owned.push({ book: after, context });
    }
    expect(stages(f)).toHaveLength(40);
    for (const item of owned) expect(await f.store.retireBookWorkingCopies(item.book.bookId, item.book, item.context)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(stages(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
    for (const { book } of owned) {
      expect(new TextDecoder().decode(f.read(`${V3_ROOT}/workspace/books/${book.bookId}.json`))).toBe(JSON.stringify(book));
    }
  }, 30000);
  it("continues an original opaque owner across explicit recovery, never a fresh or forged token", async () => {
    const f = await seed(), firstContext = ctx();
    const first = f.store.beginBookWorkingCopyScope(bookId, firstContext)!;
    const middle = { ...f.book, revision: 1 }; await write(f, f.book, middle, first.context); first.end();
    const recoveryContext = ctx();
    expect(f.store.beginBookWorkingCopyScope(bookId, recoveryContext, {})).toBeUndefined();
    const continuation = f.store.beginBookWorkingCopyScope(bookId, recoveryContext, first.owner)!;
    const final = { ...middle, revision: 2 };
    expect(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 1 },
      payload: final, expectedDocument: middle }, first.context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    await write(f, middle, final, continuation.context); continuation.end();
    expect(await f.store.retireBookWorkingCopies(bookId, final, recoveryContext)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    expect(stages(f)).toHaveLength(2);
    expect(await f.store.retireBookWorkingCopies(bookId, final, recoveryContext, first.owner)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(stages(f)).toEqual([]);
  });
  it("retains verified Markdown responsibility after a failed business barrier and settles only its original owner", async () => {
    const f = await seed(), notes = createV3BookNotes({ vaultAdapter: f.adapter, workspaceStore: f.store });
    const originalContext = ctx(), scope = f.store.beginBookWorkingCopyScope(bookId, originalContext)!;
    const begin = notes.beginMutation as (bookId: string, context: OperationContext, owner: object) => () => void;
    const finish = notes.finishMutation as (bookId: string, context: OperationContext, owner: object) => Promise<Result<void>>;
    const end = begin(bookId, scope.context, scope.owner), annotationId = crypto.randomUUID();
    const annotation: BookDocumentV3["annotations"][number] = { annotationId, type: "highlight", color: "yellow", sectionPath: [], excerpt: "Excerpt",
      locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} }, projectionState: "pending", createdAt: time, updatedAt: time };
    const pending = { ...f.book, revision: 1, annotations: [annotation] };
    await write(f, f.book, pending, scope.context);
    take(await notes.patch({ bookId, annotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: time, excerpt: "Excerpt", noteMarkdown: "retained owned note\n", eol: "\n" } }, scope.context));
    end(); scope.end(); // Simulated final-Book failure: this is NOT whole-business settlement.
    expect(stages(f)).toHaveLength(2);
    const recoveryContext = ctx(), continuation = f.store.beginBookWorkingCopyScope(bookId, recoveryContext, scope.owner)!;
    const resumedEnd = begin(bookId, continuation.context, scope.owner);
    const final = { ...pending, revision: 2, annotations: [{ ...annotation, projectionState: "consistent" as const }] };
    await write(f, pending, final, continuation.context);
    expect(await finish(bookId, recoveryContext, {})).toMatchObject({ ok: false }); expect(stages(f)).toHaveLength(3);
    take(await f.store.retireBookWorkingCopies(bookId, final, recoveryContext, scope.owner));
    take(await finish(bookId, recoveryContext, scope.owner)); resumedEnd(); continuation.end();
    expect(stages(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
  });
  it.each([false, true])("settles 20 real pending Book → multi-patch Markdown → final Book transactions with zero runtime residue (observed rm=%s)", async observedRm => {
    const f = await seed(observedRm ? { observedRm: true, desktopApp: true } : {}), notes = createV3BookNotes({ vaultAdapter: f.adapter, workspaceStore: f.store });
    let before = f.book;
    // A is a stable parent; unlike an operation root it persists once first allocated.
    const directories = f.measure().directories + (f.exists(V3_ARTIFACTS) ? 0 : 1);
    for (let round = 0; round < 20; round++) {
      const context = ctx(), scope = f.store.beginBookWorkingCopyScope(bookId, context)!;
      // Cast is temporary compatibility with the independently owned public contract wiring.
      const begin = notes.beginMutation as (bookId: string, context: OperationContext, owner: object) => () => void;
      const end = begin(bookId, scope.context, scope.owner);
      const annotationId = crypto.randomUUID();
      const annotation: BookDocumentV3["annotations"][number] = { annotationId, type: "highlight", color: "yellow", sectionPath: [], excerpt: "Excerpt",
        locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} }, projectionState: "pending", createdAt: time, updatedAt: time };
      const pending = { ...before, revision: before.revision + 1, annotations: [...before.annotations, annotation] };
      await write(f, before, pending, scope.context);
      const receipt = take(await notes.patch({ bookId, annotationId, precondition: { kind: "create" },
        payload: { operation: "create-unit", annotationCreatedAt: time, excerpt: "Excerpt", noteMarkdown: `initial ${round}\n`, eol: "\n" } }, scope.context));
      const updated = take(await notes.patch({ bookId, annotationId, precondition: { kind: "update", expectedEntryHash: receipt.entryHash! },
        payload: { operation: "set-note", noteMarkdown: `final ${round}\n` } }, scope.context));
      const final = { ...pending, revision: pending.revision + 1, annotations: pending.annotations.map(item => item.annotationId === annotationId ? { ...item, projectionState: "consistent" as const } : item) };
      await write(f, pending, final, scope.context);
      // Nothing can retire while the pending/cohort business boundary is still open.
      expect(stages(f)).toHaveLength(4);
      take(await f.store.retireBookWorkingCopies(bookId, final, context, scope.owner));
      const finish = notes.finishMutation as (bookId: string, context: OperationContext, owner: object) => Promise<Result<void>>;
      take(await finish(bookId, context, scope.owner)); end(); scope.end();
      expect(stages(f)).toEqual([]); expect(f.measure().directories).toBe(directories); expect(f.measure().trashBytes).toBe(0);
      const aggregate = take(await notes.load(bookId, context)); expect(aggregate.units.find(item => item.annotationId === annotationId)?.entryHash).toBe(updated.entryHash);
      before = final;
    }
    expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(80);
    expect(f.calls.some(call => call.method === "trash")).toBe(false);
  }, 30000);
});
