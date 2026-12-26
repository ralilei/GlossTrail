// @ts-ignore Disposable physical fixture only; production does not depend on Node APIs.
import { existsSync, readdirSync, statSync } from "node:fs";
// @ts-ignore Disposable physical fixture only.
import { tmpdir } from "node:os";
// @ts-ignore Disposable physical fixture only.
import { env } from "node:process";
// @ts-ignore Disposable physical fixture only.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { LibraryMarkUpdatedOutcome, LibraryReadingMark } from "../src/data/library-reading-marks";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ARTIFACTS, V3_ROOT } from "../src/data/v3-paths";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import { retirementDiskVault, type RetirementDiskVaultOptions } from "./helpers/retirement-disk-vault";

const BOOK_A = "12345678-1234-4234-8234-123456789abc";
const BOOK_B = "22345678-1234-4234-8234-123456789abc";
const fixedNow = "2026-11-27T12:00:00.000Z";
const jobTemp = env.CLAUDE_JOB_DIR ? join(env.CLAUDE_JOB_DIR, "tmp") : tmpdir();
const activeDisks: ReturnType<typeof retirementDiskVault>[] = [];
let operationNumber = 0;

afterEach(() => { for (const disk of activeDisks.splice(0)) disk.dispose(); });

const context = (bookId?: string, signal: AbortSignal = new AbortController().signal): OperationContext => ({
  operationId: `workspace-artifact-mark-${++operationNumber}`,
  ...(bookId ? { bookId } : {}),
  generation: 0,
  signal,
});
function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message ?? "operation failed"}`);
  return result.value;
}
function outcome(result: Result<LibraryMarkUpdatedOutcome>) {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message ?? "mark failed"}`);
  return result.value as LibraryMarkUpdatedOutcome & { cleanup?: { status: "retired" | "retained"; reason?: string } };
}
function checkedBook(value: unknown): BookDocumentV3 {
  const result = validateBookDocumentV3(value);
  if (!result.ok) throw new Error(`invalid fixture BookDocument: ${JSON.stringify(result.issues)}`);
  return result.value;
}

async function makeRuntime(options: RetirementDiskVaultOptions = {}) {
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true, tempDirectory: jobTemp, ...options });
  activeDisks.push(disk);
  let nextId = 0;
  const store = new V3WorkspaceStore(disk.adapter);
  const service = createV3ReaderDataService({
    workspaceStore: store,
    vaultAdapter: disk.adapter,
    publicationService: { inspectBytes: async (_bytes: Uint8Array, _format: "epub", operation: OperationContext) =>
      okResult(operation.operationId, { title: "Disposable mark fixture", authors: [], format: "epub" }) } as unknown as PublicationService,
    newBookId: () => [BOOK_A, BOOK_B][nextId++] ?? (() => { throw new Error("unexpected extra synthetic book"); })(),
    now: () => fixedNow,
  });
  take(await store.validateOrInitialize(context(), true));
  take(await service.initialize(context()));
  const book = await importBook(service, BOOK_A, "first");
  return { disk, store, service, book };
}

async function importBook(service: ReturnType<typeof createV3ReaderDataService>, bookId: string, suffix: string): Promise<BookDocumentV3> {
  const bytes = new TextEncoder().encode(`synthetic publication bytes for ${suffix}; never a Vault file`);
  const imported = take(await service.importBook({ fileName: `${suffix}.epub`, bytes }, context(bookId)));
  if (imported.kind !== "imported" || imported.book.bookId !== bookId) throw new Error("synthetic import did not create the requested book");
  return checkedBook(imported.book);
}

async function setMark(service: ReturnType<typeof createV3ReaderDataService>, book: BookDocumentV3,
  mark: LibraryReadingMark, value: boolean, signal?: AbortSignal) {
  return service.setLibraryMark!({ bookId: book.bookId, mark, value, expectedRevision: book.revision,
    expectedDocument: structuredClone(book) }, context(book.bookId, signal));
}

function artifactFootprint(disk: ReturnType<typeof retirementDiskVault>) {
  const root = disk.physical(V3_ARTIFACTS);
  let files = 0, directories = 0, bytes = 0;
  const visit = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name), stat = statSync(child);
      if (stat.isDirectory()) { directories++; visit(child); }
      else { files++; bytes += stat.size; }
    }
  };
  if (existsSync(root)) visit(root);
  return { files, directories, bytes };
}

function listArtifactFiles(disk: ReturnType<typeof retirementDiskVault>): string[] {
  const root = disk.physical(V3_ARTIFACTS);
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const visit = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) visit(child);
      else files.push(child);
    }
  };
  visit(root);
  return files;
}

const writeMethods = new Set(["mkdir", "create", "write", "rename", "process", "retire-file", "trash", "delete", "rmdir", "native-rmdir"]);
function writesSince(disk: ReturnType<typeof retirementDiskVault>, offset: number) {
  return disk.calls.slice(offset).filter(call => writeMethods.has(call.method));
}

async function preflightCalls(disk: ReturnType<typeof retirementDiskVault>, operation: OperationContext) {
  const calls: Record<string, number> = {};
  const observed = new Proxy(disk.adapter as unknown as VaultAdapter, {
    get(target, key) {
      const method = Reflect.get(target, key, target);
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        const name = String(key);
        calls[name] = (calls[name] ?? 0) + 1;
        return method.apply(target, args);
      };
    },
  });
  const result = await inspectBootstrapResponsibilities(observed, operation);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return calls;
}

async function createExternalBookReplacement(disk: ReturnType<typeof retirementDiskVault>, book: BookDocumentV3) {
  const outsider = new V3WorkspaceStore(disk.adapter);
  take(await outsider.validateOrInitialize(context()));
  const before = checkedBook(take(await outsider.readBook(book.bookId, context(book.bookId))));
  const next = { ...before, revision: before.revision + 1, updatedAt: fixedNow };
  const write = take(await outsider.writeBook({ bookId: book.bookId,
    precondition: { kind: "update", expectedRevision: before.revision }, expectedDocument: before, payload: next }, context(book.bookId)));
  const root = (write.cleanup as { path?: string } | undefined)?.path;
  if (!root) throw new Error("external transaction did not leave its own replacement evidence");
  const oldPath = `${root}/workspace/books/${book.bookId}.json.old`;
  return { outsider, before, next, root, oldPath, oldBytes: disk.read(oldPath) };
}

describe("persistent workspace-artifact lifecycle for G3 library marks", () => {
  it("retires 100 alternating real mark writes, stays bounded at preflight, and survives a fresh Store/Service", async () => {
    const f = await makeRuntime();
    try {
      const bookPath = `${V3_ROOT}/workspace/books/${BOOK_A}.json`;
      expect(artifactFootprint(f.disk)).toEqual({ files: 0, directories: 0, bytes: 0 });
      const preflightBefore = await preflightCalls(f.disk, context());
      let book = f.book;
      const cleanupStatuses: (string | undefined)[] = [], reusedFlags: boolean[] = [];
      let canonicalRenames = 0;
      const nativeRename = f.disk.host.rename;
      f.disk.host.rename = async (file, nextPath) => {
        await nativeRename.call(f.disk.host, file, nextPath);
        if (nextPath === bookPath) canonicalRenames++;
      };
      for (let index = 0; index < 100; index++) {
        const mark: LibraryReadingMark = index % 2 === 0 ? "want-to-read" : "completed";
        const value = Math.floor(index / 2) % 2 === 0;
        const changed = outcome(await setMark(f.service, book, mark, value));
        reusedFlags.push(changed.reused);
        cleanupStatuses.push(changed.cleanup?.status);
        book = changed.book;
      }
      const canonicalRenamesAfter100 = canonicalRenames;
      const footprintAfter100 = artifactFootprint(f.disk), trashAfter100 = f.disk.measure().trashBytes;
      const preflightAfter = await preflightCalls(f.disk, context());

      const freshStore = new V3WorkspaceStore(f.disk.adapter);
      const freshService = createV3ReaderDataService({ workspaceStore: freshStore, vaultAdapter: f.disk.adapter,
        publicationService: {} as PublicationService, now: () => fixedNow });
      take(await freshService.initialize(context()));
      const reopened = checkedBook(take(await freshService.loadBook(BOOK_A, context(BOOK_A))));
      const afterRestart = outcome(await setMark(freshService, reopened, "completed", true));
      const verified = checkedBook(take(await freshService.loadBook(BOOK_A, context(BOOK_A))));
      const finalFootprint = artifactFootprint(f.disk), finalTrashBytes = f.disk.measure().trashBytes;
      expect({
        cleanupStatuses,
        reusedFlags,
        canonicalRenames: canonicalRenamesAfter100,
        revisionAfter100: book.revision,
        footprintAfter100,
        trashAfter100,
        trashEntries: f.disk.localTrashEntries,
        preflightStable: preflightAfter,
        reopenedRevision: reopened.revision,
        reopenedWantToRead: reopened.libraryMetadata?.wantToReadAt,
        reopenedCompleted: reopened.libraryMetadata?.completedAt,
        restartedCleanup: afterRestart.cleanup?.status,
        verifiedCompleted: verified.libraryMetadata?.completedAt,
        verifiedRevision: verified.revision,
        finalFootprint,
        finalTrashBytes,
      }).toEqual({
        cleanupStatuses: Array(100).fill("retired"),
        reusedFlags: Array(100).fill(false),
        canonicalRenames: 100,
        revisionAfter100: f.book.revision + 100,
        footprintAfter100: { files: 0, directories: 0, bytes: 0 },
        trashAfter100: 0,
        trashEntries: [],
        preflightStable: preflightBefore,
        reopenedRevision: f.book.revision + 100,
        reopenedWantToRead: undefined,
        reopenedCompleted: undefined,
        restartedCleanup: "retired",
        verifiedCompleted: fixedNow,
        verifiedRevision: reopened.revision + 1,
        finalFootprint: { files: 0, directories: 0, bytes: 0 },
        finalTrashBytes: 0,
      });
    } finally { f.disk.dispose(); }
  }, 60_000);

  it("makes an already-satisfied no-op write-free and does not claim another Store's same-book preimage", async () => {
    const f = await makeRuntime();
    try {
      const marked = outcome(await setMark(f.service, f.book, "want-to-read", true));
      expect(marked.cleanup?.status).toBe("retired");
      const external = await createExternalBookReplacement(f.disk, marked.book);
      expect(f.disk.exists(external.oldPath)).toBe(true);
      const oldBytes = f.disk.read(external.oldPath);
      const offset = f.disk.calls.length;
      const noOp = await f.service.setLibraryMark!({ bookId: BOOK_A, mark: "want-to-read", value: true,
        expectedRevision: external.next.revision, expectedDocument: external.next }, context(BOOK_A));
      expect(noOp).toMatchObject({ ok: true, value: { reused: true, book: { revision: external.next.revision } } });
      // No cleanup field is required for this idempotent observation.
      expect(writesSince(f.disk, offset)).toEqual([]);
      expect(f.disk.read(external.oldPath)).toEqual(oldBytes);
      expect(f.disk.exists(external.root)).toBe(true);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it("keeps committed preimages on cancellation after activation and reports nonblocking retained cleanup", async () => {
    const f = await makeRuntime();
    try {
      const controller = new AbortController(), bookPath = `${V3_ROOT}/workspace/books/${BOOK_A}.json`;
      const offset = f.disk.calls.length;
      const rename = f.disk.host.rename;
      f.disk.host.rename = async (file, nextPath) => {
        await rename.call(f.disk.host, file, nextPath);
        if (nextPath === bookPath) controller.abort();
      };
      const result = outcome(await setMark(f.service, f.book, "want-to-read", true, controller.signal));
      expect(result.book.libraryMetadata?.wantToReadAt).toBe(fixedNow);
      expect(result.cleanup).toMatchObject({ status: "retained" });
      const old = listArtifactFiles(f.disk).find(path => path.endsWith(`/workspace/books/${BOOK_A}.json.old`));
      expect(old).toBeDefined();
      expect(existsSync(old!)).toBe(true);
      expect(f.disk.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it("retains an uncertain post-commit readback and does not dispatch retirement", async () => {
    const f = await makeRuntime();
    try {
      const bookPath = `${V3_ROOT}/workspace/books/${BOOK_A}.json`;
      const offset = f.disk.calls.length;
      const originalRead = f.disk.host.readBinary, originalRename = f.disk.host.rename;
      let activated = false, failReadback = true;
      f.disk.host.rename = async (file, nextPath) => {
        await originalRename.call(f.disk.host, file, nextPath);
        if (nextPath === bookPath) activated = true;
      };
      f.disk.host.readBinary = async file => {
        if (activated && failReadback && file.path === bookPath) {
          failReadback = false;
          throw new Error("simulated post-activation Book readback failure");
        }
        return originalRead.call(f.disk.host, file);
      };
      const result = await setMark(f.service, f.book, "completed", true);
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      const live = JSON.parse(new TextDecoder().decode(f.disk.read(bookPath))) as BookDocumentV3;
      expect(live.libraryMetadata?.completedAt).toBe(fixedNow);
      expect(listArtifactFiles(f.disk).some(path => path.endsWith(`/workspace/books/${BOOK_A}.json.old`))).toBe(true);
      expect(f.disk.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it("returns success with retained cleanup when retirement is blocked and a retry no-op does not replay it", async () => {
    const f = await makeRuntime();
    try {
      let attempts = 0;
      f.disk.state.beforeRetirement = () => { attempts++; };
      const nativeDelete = f.disk.host.delete;
      f.disk.host.delete = async (file, force) => {
        if (file.path.endsWith(`${BOOK_A}.json.old`)) throw new Error("simulated cleanup refusal before delete");
        return nativeDelete.call(f.disk.host, file, force);
      };
      const first = outcome(await setMark(f.service, f.book, "want-to-read", true));
      expect(first.book.libraryMetadata?.wantToReadAt).toBe(fixedNow);
      expect(first.cleanup?.status).toBe("retained");
      expect(attempts).toBe(1);
      const old = listArtifactFiles(f.disk).find(path => path.endsWith(`/workspace/books/${BOOK_A}.json.old`));
      expect(old).toBeDefined();
      const offset = f.disk.calls.length, beforeAttempts = attempts;
      const retried = await f.service.setLibraryMark!({ bookId: BOOK_A, mark: "want-to-read", value: true,
        expectedRevision: first.book.revision, expectedDocument: first.book }, context(BOOK_A));
      expect(retried).toMatchObject({ ok: true, value: { reused: true } });
      expect(writesSince(f.disk, offset)).toEqual([]);
      expect(attempts).toBe(beforeAttempts);
      expect(existsSync(old!)).toBe(true);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it.each(["foreign-arrival", "same-name-replacement"] as const)("preserves %s instead of retiring unowned data", async mode => {
    const f = await makeRuntime();
    try {
      const foreign = new TextEncoder().encode(`external ${mode} bytes`);
      let root = "", changedPath = "";
      f.disk.state.beforeRetirement = request => {
        root = request.root;
        if (mode === "foreign-arrival") {
          changedPath = `${root}/foreign-arrival.bin`;
          f.disk.write(changedPath, foreign);
        } else {
          changedPath = request.files[0]!.path;
          f.disk.replaceIdentity(changedPath, foreign);
        }
      };
      const changed = outcome(await setMark(f.service, f.book, "completed", true));
      expect(changed.book.libraryMetadata?.completedAt).toBe(fixedNow);
      expect(changed.cleanup?.status).toBe("retained");
      expect(root).not.toBe("");
      expect(f.disk.exists(changedPath)).toBe(true);
      expect(Array.from(f.disk.read(changedPath))).toEqual(Array.from(foreign));
      expect(f.disk.exists(root)).toBe(true);
      expect(f.disk.calls.some(call => call.method === "trash")).toBe(false);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });

  it("retires this book's mark artifact without touching a separate book transaction", async () => {
    const f = await makeRuntime();
    try {
      const secondBook = await importBook(f.service, BOOK_B, "second");
      const other = await createExternalBookReplacement(f.disk, secondBook);
      const mark = outcome(await setMark(f.service, f.book, "completed", true));
      expect(mark.cleanup?.status).toBe("retired");
      expect(f.disk.exists(other.root)).toBe(true);
      expect(f.disk.read(other.oldPath)).toEqual(other.oldBytes);
      expect(listArtifactFiles(f.disk).some(path => path.endsWith(`/workspace/books/${BOOK_B}.json.old`))).toBe(true);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.disk.dispose(); }
  });
});
