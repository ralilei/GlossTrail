import { describe, expect, it, vi } from "vitest";
import type { OperationContext, Result } from "../src/data/contracts";
import type { BookSourceTarget } from "../src/data/library-source-recovery";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createPublicationService } from "../src/data/publication-service";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT, isBackupRoot } from "../src/data/v3-paths";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { createG4RuntimeFixture, renderFixtureNode } from "./helpers/g4-runtime-fixtures";

const take = <T>(result: Result<T>): T => {
  if (!result.ok) throw Object.assign(new Error(JSON.stringify(result.error)), { cause: result.error });
  return result.value;
};
function checkedBook(value: unknown) {
  const checked = validateBookDocumentV3(value);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return checked.value;
}
const context = (bookId?: string, signal: AbortSignal = new AbortController().signal): OperationContext => ({
  operationId: crypto.randomUUID(), ...(bookId ? { bookId } : {}), generation: 0, signal,
});
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const jobDir = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.CLAUDE_JOB_DIR;
const jobTmp = jobDir ? `${jobDir}/tmp` : undefined;

type Ownership = "paired" | "embedded";
type ResolveRemovedBookSource = (target: BookSourceTarget, context: OperationContext) => Promise<Result<string>>;

function makeRuntime(disk: ReturnType<typeof retirementDiskVault>) {
  const store = new V3WorkspaceStore(disk.adapter);
  const notes = createV3BookNotes({ vaultAdapter: disk.adapter, workspaceStore: store });
  const publication = take(createPublicationService(`source-resolve-${crypto.randomUUID()}`, {
    adapters: [new EpubPublicationAdapter(disk.adapter)],
  }));
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication, vaultAdapter: disk.adapter });
  return { store, notes, publication, service };
}

async function fixture(ownership: Ownership = "paired", options: { desktop?: boolean; removed?: boolean; desktopRestore?: boolean; mobileRestore?: boolean } = {}) {
  const desktop = options.desktop ?? true;
  const synthetic = await createG4RuntimeFixture("normal", 4, 2, ownership);
  const workspaceId = JSON.parse(decoder.decode(synthetic.vault.files.get(V3_MARKER)!)).workspaceId as string;
  const disk = retirementDiskVault({ desktopApp: desktop, desktopRestore: options.desktopRestore ?? false, mobileRestore: options.mobileRestore ?? false, tempDirectory: jobTmp });
  const runtimes: ReturnType<typeof makeRuntime>[] = [];
  const make = () => { const runtime = makeRuntime(disk); runtimes.push(runtime); return runtime; };
  try {
    for (const directory of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${directory}`);
    for (const member of synthetic.files) {
      disk.mkdir(member.path.slice(0, member.path.lastIndexOf("/")));
      disk.write(member.path, member.bytes);
    }
    const runtime = make();
    take(await runtime.store.validateExistingWorkspace(context(), workspaceId));
    let book = checkedBook(take(await runtime.store.readBook(synthetic.bookId, context(synthetic.bookId))));
    if (options.removed !== false) {
      book = take(await runtime.service.setLibraryRemoval!({ workspaceId, bookId: synthetic.bookId, expectedDocument: book, removed: true }, context(synthetic.bookId))).book;
    }
    const target: BookSourceTarget = { workspaceId, bookId: synthetic.bookId, expectedSource: { ...book.source } };
    return { synthetic, disk, workspaceId, book, target, runtimes, make, runtime };
  } catch (cause) {
    for (const runtime of runtimes) runtime.service.dispose?.();
    disk.dispose(); synthetic.service.dispose?.();
    throw cause;
  }
}

function resolver(f: Awaited<ReturnType<typeof fixture>>) {
  const service = f.runtime.service as typeof f.runtime.service & { resolveRemovedBookSource?: ResolveRemovedBookSource };
  expect(service.resolveRemovedBookSource).toEqual(expect.any(Function));
  return service.resolveRemovedBookSource!.bind(f.runtime.service);
}
function snapshotFiles(f: Awaited<ReturnType<typeof fixture>>) {
  return new Map(f.synthetic.files.map(member => [member.path, f.disk.read(member.path)]));
}
function expectFilesUnchanged(f: Awaited<ReturnType<typeof fixture>>, before: Map<string, Uint8Array>) {
  for (const [path, raw] of before) expect(f.disk.read(path), path).toEqual(raw);
}
function observeBackupOperations(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    create: vi.spyOn(f.runtime.service, "createBackup"),
    inspect: vi.spyOn(f.runtime.service, "inspectBackup"),
    verify: vi.spyOn(f.runtime.service, "verifyBackup"),
    list: vi.spyOn(f.disk.adapter, "listBackupRoots"),
  };
}
function expectNoBackupOperations(f: Awaited<ReturnType<typeof fixture>>, observed: ReturnType<typeof observeBackupOperations>) {
  expect(observed.create).not.toHaveBeenCalled();
  expect(observed.inspect).not.toHaveBeenCalled();
  expect(observed.verify).not.toHaveBeenCalled();
  expect(observed.list).not.toHaveBeenCalled();
  expect(f.disk.calls.filter(call => call.path?.split("/").some(isBackupRoot)
    && ["read", "write", "create", "mkdir", "delete", "retire-file", "trash", "trash-local", "rename", "copy"].includes(call.method))).toEqual([]);
}
function expectNoMutation(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.disk.calls.filter(call => ["write", "create", "mkdir", "delete", "retire-file", "trash", "trash-local", "trash-system", "rename", "copy", "rmdir", "native-rmdir"].includes(call.method))).toEqual([]);
}
function destroy(f: Awaited<ReturnType<typeof fixture>>) {
  for (const runtime of f.runtimes) runtime.service.dispose?.();
  f.synthetic.service.dispose?.();
  f.disk.dispose();
}

async function createManualBackup(f: Awaited<ReturnType<typeof fixture>>) {
  return take(await f.runtime.service.createBackup!({ profile: "full", bookId: f.synthetic.bookId }, context(f.synthetic.bookId)));
}
async function verifyBody(f: Awaited<ReturnType<typeof fixture>>) {
  const handle = take(await f.runtime.publication.open({ sourceId: f.synthetic.bookId, format: "epub", relativePath: f.book.source.path },
    context(f.synthetic.bookId), { expectedSha256: f.book.source.sha256 }));
  try {
    const body = document.createElement("div");
    for (const node of handle.content!()[0].nodes) body.append(renderFixtureNode(node));
    expect(body.textContent).toContain("G4 passage 1-0.");
  } finally { take(await handle.close(context(f.synthetic.bookId))); }
}

const hostAndOwnership = [
  { desktop: true, ownership: "paired" as const },
  { desktop: true, ownership: "embedded" as const },
  { desktop: false, ownership: "paired" as const },
  { desktop: false, ownership: "embedded" as const },
];

describe("G3 resolution of a removed book's registered source", () => {
  for (const desktop of [true, false]) {
    it.each(["marker", "book", "unrelated"] as const)(
      "rechecks %s events at the last " + (desktop ? "desktop copy" : "mobile create") + " boundary", async change => {
      const f = await fixture("embedded", { desktop, desktopRestore: desktop, mobileRestore: !desktop });
      try {
        const { disk, target } = f, path = V3_ROOT + "/" + target.expectedSource.path, bytes = disk.read(path);
        disk.removeFile(path);
        const owner = V3_ROOT + "/workspace/books/" + target.bookId + ".json";
        const changed = change === "marker" ? V3_MARKER : change === "book" ? owner : f.synthetic.notePath;
        const snapshot = disk.read(changed), node = disk.lookup(changed), stat = { ...node.stat };
        const count = disk.listenerCount(), start = disk.calls.length, last = desktop ? 3 : 2;
        let calls = 0;
        disk.state.beforeExists = slot => {
          if (slot === path && ++calls === last) disk.emit("modify", node);
        };
        const result = await f.runtime.service.restoreBookSource!({ ...target, bytes }, context(target.bookId));
        expect(calls).toBe(last);
        expect(disk.lookup(changed)).toBe(node);
        expect(node.stat).toEqual(stat);
        expect(disk.read(changed)).toEqual(snapshot);
        expect(disk.listenerCount()).toBe(count);
        const publications = disk.calls.slice(start).filter(call => ["copy", "create"].includes(call.method) && call.path === path);
        if (change === "unrelated") {
          expect(result).toMatchObject({ ok: true, value: { status: "restored" } });
          expect(publications).toEqual([{ method: desktop ? "copy" : "create", path }]);
          expect(disk.read(path)).toEqual(bytes);
        } else {
          expect(publications).toEqual([]);
          expect(disk.exists(path)).toBe(false);
          expect(result.ok).toBe(false);
        }
      } finally { destroy(f); }
    });
  }

  it.each(["restore", "resolve"] as const)("rechecks SDK aliases if a sibling appeared after the scan: %s", async operation => {
    for (const duplicate of [true, false]) {
      const f = await fixture("embedded", { desktop: false });
      try {
        const { disk, target } = f, source = V3_ROOT + "/" + target.expectedSource.path;
        const other = V3_ROOT + "/library/second-copy.epub", bytes = disk.read(source);
        const inspect = disk.adapter.inspectBookSourceAliases.bind(disk.adapter);
        let checks = 0;
        disk.adapter.inspectBookSourceAliases = async (...args) => {
          const result = await inspect(...args);
          if (++checks === 1) {
            const second = bytes.slice();
            if (!duplicate) second[0] ^= 1;
            disk.write(other, second);
            disk.emit("create", disk.lookup(other));
          }
          return result;
        };
        disk.calls.length = 0;
        const result = operation === "resolve" ? await resolver(f)(target, context(target.bookId))
          : await f.runtime.service.restoreBookSource!({ ...target, bytes }, context(target.bookId));
        expect(result.ok).toBe(!duplicate);
        expect(checks).toBe(2);
        expect(disk.read(source)).toEqual(bytes);
        expectNoMutation(f);
      } finally { destroy(f); }
    }
  });

  it.each(["source", "book", "marker", "unrelated"] as const)(
    "keeps the removed source and its authority under observation during resolution: %s", async change => {
    const f = await fixture("embedded");
    try {
      const { disk, target } = f, path = V3_ROOT + "/" + target.expectedSource.path;
      const watched = change === "source" ? path : change === "book" ? V3_ROOT + "/workspace/books/" + target.bookId + ".json"
        : change === "marker" ? V3_MARKER : f.synthetic.notePath;
      const count = disk.listenerCount();
      const inspect = disk.adapter.inspectBookSourceAliases.bind(disk.adapter);
      let injected = false;
      disk.adapter.inspectBookSourceAliases = async (...args) => {
        const answer = await inspect(...args);
        injected = true;
        disk.emit("modify", disk.lookup(watched));
        return answer;
      };
      disk.calls.length = 0;
      const result = await resolver(f)(target, context(target.bookId));
      expect(injected).toBe(true);
      expect(disk.listenerCount()).toBe(count);
      expectNoMutation(f);
      expect(result.ok).toBe(change === "unrelated");
    } finally { destroy(f); }
  });

  it.each(hostAndOwnership)("returns the registered Vault path without backup work or deletion (desktop=$desktop; ownership=$ownership)", async ({ desktop, ownership }) => {
    const f = await fixture(ownership, { desktop });
    const sourcePath = `${V3_ROOT}/${f.target.expectedSource.path}`;
    const original = snapshotFiles(f);
    const backupCalls = observeBackupOperations(f);
    try {
      expect(f.disk.exists(sourcePath)).toBe(true);
      expect(f.book.libraryMetadata?.removedFromLibraryAt).toBeTruthy();
      f.disk.calls.length = 0;

      // This G3 test only resolves the registered path. It does not model or claim to exercise
      // the native host file menu; the real entry-point interaction is covered separately.
      expect(take(await resolver(f)(f.target, context(f.synthetic.bookId)))).toBe(sourcePath);
      expectNoBackupOperations(f, backupCalls);
      expectNoMutation(f);
      expectFilesUnchanged(f, original);
      expect(f.disk.exists(sourcePath)).toBe(true);

      // A malformed historical package must not be inspected or block path resolution.
      const badRoot = `${V3_ARTIFACTS}/ob-ebook-backup-2026-11-21_12-34-56-000Z--deadbeef`;
      const badManifest = `${badRoot}/manifest.json`;
      const badBytes = encoder.encode("{ this is not a backup manifest }");
      f.disk.mkdir(V3_ARTIFACTS);
      f.disk.mkdir(badRoot);
      f.disk.write(badManifest, badBytes);
      f.disk.calls.length = 0;

      expect(take(await resolver(f)(f.target, context(f.synthetic.bookId)))).toBe(sourcePath);
      expectNoBackupOperations(f, backupCalls);
      expectNoMutation(f);
      expectFilesUnchanged(f, original);
      expect([...f.disk.read(badManifest)]).toEqual([...badBytes]);
      expect(f.disk.exists(sourcePath)).toBe(true);
    } finally { destroy(f); }
  });

  it.each([
    { name: "the request was cancelled", desktop: true, ownership: "paired" as const, change: "cancel" as const },
    { name: "the book was put back on the shelf", desktop: false, ownership: "embedded" as const, change: "put-back" as const },
    { name: "the registered source path changed", desktop: true, ownership: "embedded" as const, change: "reassigned" as const },
    { name: "the original path now contains a different edition", desktop: false, ownership: "paired" as const, change: "edition" as const },
    { name: "another Book also claims the source", desktop: true, ownership: "paired" as const, change: "shared" as const },
  ])("refuses unsafe resolution when $name without mutating either book", async ({ desktop, ownership, change }) => {
    const f = await fixture(ownership, { desktop });
    const sourcePath = `${V3_ROOT}/${f.target.expectedSource.path}`;
    let signal = new AbortController().signal;
    try {
      if (change === "cancel") {
        const cancelled = new AbortController(); cancelled.abort(); signal = cancelled.signal;
      } else if (change === "put-back") {
        const latest = checkedBook(take(await f.runtime.store.readBook(f.synthetic.bookId, context(f.synthetic.bookId))));
        take(await f.runtime.service.setLibraryRemoval!({ workspaceId: f.workspaceId, bookId: f.synthetic.bookId,
          expectedDocument: latest, removed: false }, context(f.synthetic.bookId)));
      } else if (change === "reassigned") {
        const bookPath = `${V3_ROOT}/workspace/books/${f.synthetic.bookId}.json`;
        const latest = checkedBook(take(await f.runtime.store.readBook(f.synthetic.bookId, context(f.synthetic.bookId))));
        f.disk.write(bookPath, encoder.encode(JSON.stringify({ ...latest, source: { ...latest.source, path: "library/reassigned.epub" } })));
      } else if (change === "edition") {
        const replacement = f.disk.read(sourcePath); replacement[0] ^= 0xff; f.disk.write(sourcePath, replacement);
      } else {
        const otherPath = `${V3_ROOT}/workspace/books/${f.synthetic.otherBookId}.json`;
        const other = checkedBook(take(await f.runtime.store.readBook(f.synthetic.otherBookId, context(f.synthetic.otherBookId))));
        f.disk.write(otherPath, encoder.encode(JSON.stringify({ ...other, source: { ...f.target.expectedSource } })));
      }

      const before = snapshotFiles(f), backupCalls = observeBackupOperations(f);
      f.disk.calls.length = 0;
      expect(await resolver(f)(f.target, context(f.synthetic.bookId, signal))).toMatchObject({ ok: false });
      expectNoBackupOperations(f, backupCalls);
      expectNoMutation(f);
      expectFilesUnchanged(f, before);
      expect(f.disk.exists(sourcePath)).toBe(true);
    } finally { destroy(f); }
  });

  it("still restores the original EPUB from an independent manual full backup after it is missing", async () => {
    const f = await fixture("paired", { desktop: true, desktopRestore: true });
    const sourcePath = `${V3_ROOT}/${f.target.expectedSource.path}`;
    const original = snapshotFiles(f), sourceBytes = f.disk.read(sourcePath);
    try {
      const manual = await createManualBackup(f);
      expect(manual.manifest.profile).toBe("full");
      expect(manual.manifest.sourceIncluded).toBe(true);
      expect(manual.manifest.files.some(file => file.kind === "source" && file.path === f.target.expectedSource.path)).toBe(true);
      const rootsBeforeRemoval = take(await f.disk.adapter.listBackupRoots!(context()));
      expect(rootsBeforeRemoval.map(entry => entry.path)).toContain(manual.root);

      // Simulate the original file being absent after a separate host action; this is not
      // a simulation of the native file-menu UI or of G3 resolving that menu action.
      f.disk.removeFile(sourcePath);
      const reopened = f.make(); f.runtime = reopened;
      expect(await reopened.service.restoreBookSourceFromBackup!(f.target, context(f.synthetic.bookId))).toMatchObject({
        ok: true, value: { kind: "book-source-restored", status: "restored", workspaceId: f.workspaceId, bookId: f.synthetic.bookId },
      });
      expect(f.disk.read(sourcePath)).toEqual(sourceBytes);
      for (const [path, raw] of original) if (path !== sourcePath) expect(f.disk.read(path)).toEqual(raw);
      expect(take(await f.disk.adapter.listBackupRoots!(context()))).toEqual(rootsBeforeRemoval);
      expect(take(await reopened.service.verifyBackup!(manual.root, context(f.synthetic.bookId)))).toMatchObject({ manifest: { profile: "full" } });
      expect(checkedBook(take(await reopened.store.readBook(f.synthetic.bookId, context(f.synthetic.bookId)))).libraryMetadata?.removedFromLibraryAt).toBeTruthy();
      await verifyBody(f);
    } finally { destroy(f); }
  }, 20000);
});
