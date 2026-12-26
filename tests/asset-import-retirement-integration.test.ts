import { describe, expect, it } from "vitest";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { createPublicationService } from "../src/data/publication-service";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { V3_ARTIFACTS, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { rebindBookNoteWorkspaceV3 } from "../src/data/book-notes-v3-semantic";
import type { OperationContext, Result } from "../src/data/contracts";
import { createG4RuntimeFixture } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const value = <T>(result: Result<T>): T => { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; };
const context = (bookId?: string): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0,
  signal: new AbortController().signal, ...(bookId ? { bookId } : {}) });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}
const sameBytes = (left: Uint8Array, right: Uint8Array) => expect(Array.from(left)).toEqual(Array.from(right));
const isMutation = (method: string) => ["mkdir", "create", "write", "rename", "delete", "retire-file", "native-rmdir"].includes(method);

async function diskFixture(profile: "workspace" | "full", desktopRestore = false) {
  const source = await createG4RuntimeFixture("normal", 4, 4);
  const sourceService = createV3ReaderDataService({ workspaceStore: source.store, bookNotes: source.notes,
    publicationService: source.publication, vaultAdapter: source.vault });
  const backup = value(await sourceService.createBackup!({ profile }, context()));
  const targetSeed = await createG4RuntimeFixture("normal", 3, 2);
  const disk = retirementDiskVault({ desktopApp: true, observedRm: true, desktopRestore });
  for (const path of targetSeed.vault.dirs) disk.mkdir(path);
  for (const [path, bytes] of targetSeed.vault.files) disk.write(path, bytes);
  for (const path of source.vault.dirs) if (path === backup.root || path.startsWith(`${backup.root}/`)) disk.mkdir(path);
  for (const [path, bytes] of source.vault.files) if (path.startsWith(`${backup.root}/`)) disk.write(path, bytes);
  disk.mkdir(V3_ARTIFACTS);

  const store = new V3WorkspaceStore(disk.adapter, () => {});
  value(await store.validateExistingWorkspace(context()));
  const notes = createV3BookNotes({ vaultAdapter: disk.adapter, workspaceStore: store });
  const publication = value(createPublicationService(`p1-retirement-${crypto.randomUUID()}`, {
    adapters: [new EpubPublicationAdapter(disk.adapter)],
  }));
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes,
    publicationService: publication, vaultAdapter: disk.adapter });
  const originalTarget = new Map([...targetSeed.vault.files].map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
  const originalBackup = new Map([...source.vault.files].filter(([path]) => path.startsWith(`${backup.root}/`))
    .map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
  return { source, sourceService, targetSeed, backup, disk, store, service, originalTarget, originalBackup };
}

async function verifyRestart(f: Awaited<ReturnType<typeof diskFixture>>, bookId: string) {
  const restarted = new V3WorkspaceStore(f.disk.adapter, () => {});
  value(await restarted.validateExistingWorkspace(context()));
  const book = value(await restarted.readBook(bookId, context(bookId)));
  const state = value(await restarted.readState(bookId, context(bookId)));
  const notes = createV3BookNotes({ vaultAdapter: f.disk.adapter, workspaceStore: restarted });
  const publication = value(createPublicationService(`p1-restart-${crypto.randomUUID()}`, {
    adapters: [new EpubPublicationAdapter(f.disk.adapter)],
  }));
  const service = createV3ReaderDataService({ workspaceStore: restarted, bookNotes: notes,
    publicationService: publication, vaultAdapter: f.disk.adapter });
  const books = value(await service.listBooks(context()));
  return { restarted, book, state, books, close: () => service.dispose?.() };
}

describe("P1 production import retirement on disposable disk", () => {
  it("fills only the registered EPUB from a later full backup after a records-only import", async () => {
    const f = await diskFixture("workspace", true);
    try {
      const id = f.source.bookId, request = { root: f.backup.root, bookId: id };
      const partial = value(await f.service.inspectBookAssets!(request, context()));
      expect(partial).toMatchObject({ status: "new", sourceMissing: true });
      value(await f.service.importBookAssets!({ ...request, token: partial.token }, context()));
      const path = `${V3_ROOT}/${f.source.book.source.path}`;
      expect(f.disk.exists(path)).toBe(false);
      const preserve = new Map([`${V3_ROOT}/workspace/books/${id}.json`, `${V3_ROOT}/workspace/states/${id}.json`, `${V3_ROOT}/${f.source.book.note.path}`]
        .map(name => [name, f.disk.read(name)] as const));
      const full = value(await f.sourceService.createBackup!({ profile: "full" }, context()));
      for (const name of f.source.vault.dirs) if (name === full.root || name.startsWith(`${full.root}/`)) f.disk.mkdir(name);
      for (const [name, bytes] of f.source.vault.files) if (name.startsWith(`${full.root}/`)) f.disk.write(name, bytes);
      const fill = { root: full.root, bookId: id }, plan = value(await f.service.inspectBookAssets!(fill, context()));
      expect(plan).toMatchObject({ status: "reuse", existingBookAction: "restore-source" });
      expect(f.disk.exists(path)).toBe(false);
      const result = value(await f.service.importBookAssets!({ ...fill, token: plan.token }, context()));
      expect(result).toMatchObject({ status: "published", sourceMissing: false, existingBookAction: "restore-source" });
      sameBytes(f.disk.read(path), f.disk.read(`${full.root}/${f.source.book.source.path}`));
      for (const [name, bytes] of [...preserve, ...f.originalTarget, ...f.originalBackup]) sameBytes(f.disk.read(name), bytes);
      const rebuilt = await verifyRestart(f, id);
      try { expect(rebuilt.books.filter(item => item.bookId === id)).toHaveLength(1); } finally { rebuilt.close(); }
    } finally { f.service.dispose?.(); f.sourceService.dispose?.(); f.disk.dispose(); }
  });
  it.each(["workspace", "full"] as const)("publishes and retires a real %s import, rejects an obsolete existing-plan token after vacancy, then accepts a fresh confirmation", async profile => {
    const f = await diskFixture(profile);
    try {
      const bookId = f.source.bookId;
      const inputBook = JSON.parse(decoder.decode(f.disk.read(`${f.backup.root}/workspace/books/${bookId}.json`)));
      const inputNote = f.disk.read(`${f.backup.root}/${inputBook.note.path}`);
      const initialArtifacts = await f.disk.host.adapter.list!(V3_ARTIFACTS);
      const initialDisk = f.disk.measure();
      const initial = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId }, context(bookId)));
      expect(initial).toMatchObject({ status: "new", association: "unproven", sourceMissing: profile === "workspace" });
      const imported = value(await f.store.importBookAssets({ root: f.backup.root, bookId, token: initial.token }, context(bookId)));
      expect(imported).toMatchObject({ status: "published", association: "proven", cleanup: { status: "removed" } });
      const firstRoot = imported.operationRoot;
      if (!firstRoot) throw Error("Published P1 import did not return its process root");
      expect(firstRoot).toMatch(/^ob-ebook\/workspace\/artifacts\/ob-ebook-asset-import-[0-9a-f-]{36}$/);
      expect(f.disk.exists(firstRoot)).toBe(false);
      expect(f.disk.calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual([
        `${firstRoot}/intent.json`, `${firstRoot}/result.json`, `${firstRoot}/cleanup-complete.json`,
      ]);
      expect(f.disk.calls.some(call => call.method === "trash" || call.recursive === true)).toBe(false);
      expect(await f.disk.host.adapter.list!(V3_ARTIFACTS)).toEqual(initialArtifacts);
      expect(f.disk.measure()).toMatchObject({ trashBytes: 0, directories: initialDisk.directories });

      const targetMarker = JSON.parse(decoder.decode(f.disk.read(V3_MARKER)));
      const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
      const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
      const notePath = `${V3_ROOT}/${inputBook.note.path}`;
      const importedBook = JSON.parse(decoder.decode(f.disk.read(bookPath)));
      expect(importedBook).toEqual({ ...inputBook, revision: 0 });
      expect(JSON.parse(decoder.decode(f.disk.read(statePath)))).toEqual({
        kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0,
      });
      const reboundNote = await rebindBookNoteWorkspaceV3(inputNote, bookId, targetMarker.workspaceId);
      expect(reboundNote.ok).toBe(true);
      if (reboundNote.ok) sameBytes(f.disk.read(notePath), reboundNote.value.bytes);
      if (profile === "full") sameBytes(f.disk.read(`${V3_ROOT}/${inputBook.source.path}`), f.disk.read(`${f.backup.root}/${inputBook.source.path}`));
      else expect(f.disk.exists(`${V3_ROOT}/${inputBook.source.path}`)).toBe(false);
      for (const [path, bytes] of f.originalTarget) sameBytes(f.disk.read(path), bytes);
      for (const [path, bytes] of f.originalBackup) sameBytes(f.disk.read(path), bytes);

      const reopened = await verifyRestart(f, bookId);
      expect(reopened.book).toMatchObject({ bookId, revision: 0, metadata: inputBook.metadata });
      expect(reopened.state).toMatchObject({ bookId, revision: 0 });
      expect(reopened.books.some(book => book.bookId === bookId)).toBe(true);
      reopened.close();

      // A legal progress save proves process retirement does not pin old state bytes.
      const beforeProgress = value(await f.store.readState(bookId, context(bookId)));
      const progress = { ...beforeProgress, revision: beforeProgress.revision + 1, lastOpenedAt: "2026-11-06T12:00:00.000Z" };
      value(await f.store.writeState({ bookId, precondition: { kind: "update", expectedRevision: beforeProgress.revision },
        expectedState: beforeProgress, payload: progress }, context(bookId)));
      const savedProgress = f.disk.read(statePath);
      expect(value(await f.store.readState(bookId, context(bookId)))).toEqual(progress);
      const current = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId }, context(bookId)));
      expect(current).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
      expect(f.disk.read(statePath)).toEqual(savedProgress);

      const plannedTargets = [bookPath, statePath, notePath, ...(profile === "full" ? [`${V3_ROOT}/${inputBook.source.path}`] : [])];
      for (const path of plannedTargets) f.disk.removeFile(path);
      expect(plannedTargets.every(path => !f.disk.exists(path))).toBe(true);
      f.disk.calls.length = 0;
      const originalConsent = await f.store.importBookAssets({ root: f.backup.root, bookId, token: initial.token }, context(bookId));
      expect(originalConsent).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(f.disk.calls.filter(call => ["mkdir", "create", "write", "rename", "retire-file", "rmdir", "native-rmdir"].includes(call.method))).toHaveLength(0);
      const obsolete = await f.store.importBookAssets({ root: f.backup.root, bookId, token: current.token }, context(bookId));
      expect(obsolete).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(f.disk.calls.filter(call => isMutation(call.method))).toEqual([]);

      const fresh = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId }, context(bookId)));
      expect(fresh).toMatchObject({ status: "new", association: "unproven" });
      expect(f.disk.calls.filter(call => isMutation(call.method))).toEqual([]);
      const republished = value(await f.store.importBookAssets({ root: f.backup.root, bookId, token: fresh.token }, context(bookId)));
      expect(republished).toMatchObject({ status: "published", cleanup: { status: "removed" } });
      if (!republished.operationRoot) throw Error("Republished P1 import did not return its process root");
      expect(f.disk.exists(republished.operationRoot)).toBe(false);
      const finalRestart = await verifyRestart(f, bookId);
      expect(finalRestart.book).toMatchObject({ bookId, revision: 0 });
      expect(finalRestart.books.some(book => book.bookId === bookId)).toBe(true);
      finalRestart.close();
    } finally {
      f.service.dispose?.(); f.sourceService.dispose?.();
      f.disk.dispose();
    }
  });

  it("does not adopt a byte-identical candidate replacement between the active readback and the SDK move", async () => {
    const f = await diskFixture("full");
    try {
      const bookId = f.source.bookId, request = { root: f.backup.root, bookId, readingStatePolicy: "from-backup" as const };
      const plan = value(await f.store.inspectBookAssets(request, context(bookId)));
      const originalRename = f.disk.adapter.rename.bind(f.disk.adapter);
      let swapped: { path: string; target: string; bytes: Uint8Array; replacement: unknown } | undefined;
      f.disk.adapter.rename = (path, target, operation, onlyCreatedCandidate) => {
        if (!swapped && path.endsWith("/candidate/source.epub")) {
          const bytes = f.disk.read(path);
          swapped = { path, target, bytes, replacement: f.disk.replaceIdentity(path, bytes) };
        }
        return originalRename(path, target, operation, onlyCreatedCandidate);
      };
      f.disk.calls.length = 0;
      const outcome = await f.store.importBookAssets({ ...request, token: plan.token }, context(bookId));
      expect(outcome).toMatchObject({ ok: false, error: { code: "partial", cause: { error: { code: "conflict" } } } });
      expect(swapped).toBeDefined();
      if (!swapped) throw Error("Candidate replacement was not injected");
      expect(f.disk.exists(swapped.target)).toBe(false);
      expect(f.disk.lookup(swapped.path)).toBe(swapped.replacement);
      sameBytes(f.disk.read(swapped.path), swapped.bytes);
      expect(f.disk.calls.filter(call => ["rename", "delete", "retire-file", "trash", "native-rmdir"].includes(call.method))).toEqual([]);
      const operationRoot = swapped.path.slice(0, -"/candidate/source.epub".length);
      expect(f.disk.exists(`${operationRoot}/intent.json`)).toBe(true);
      expect(f.disk.exists(`${operationRoot}/result.json`)).toBe(false);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally {
      f.service.dispose?.(); f.sourceService.dispose?.(); f.disk.dispose();
    }
  });

  it.each(["active", "continued"] as const)("settles %s Book after Stop without deleting process evidence or replaying publication", async mode => {
    const f = await diskFixture("full");
    try {
      const bookId = f.source.bookId, request = { root: f.backup.root, bookId, readingStatePolicy: "from-backup" as const };
      const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
      const plan = value(await f.store.inspectBookAssets(request, context(bookId)));
      const originalRename = f.disk.host.rename.bind(f.disk.host);
      const controller = new AbortController(), operation = { ...context(bookId), signal: controller.signal };
      let commit = () => f.store.importBookAssets({ ...request, token: plan.token }, operation);
      if (mode === "continued") {
        f.disk.host.rename = async (file, next) => {
          if (next === bookPath) throw Error("interrupted before Book publication");
          return originalRename(file, next);
        };
        expect(await f.store.importBookAssets({ ...request, token: plan.token }, context(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
        const reopened = new V3WorkspaceStore(f.disk.adapter, () => {});
        value(await reopened.validateExistingWorkspace(context()));
        const [pending] = value(await reopened.listOriginalBookAssetImports({ bookId }, context(bookId)));
        if (!pending) throw Error("Missing interrupted P1 root");
        const preview = value(await reopened.previewBookAssetImport({ operationRoot: pending.operationRoot, bookId }, context(bookId)));
        expect(preview.remainingRoles).toEqual(["book"]);
        commit = () => reopened.continueBookAssetImport({ operationRoot: pending.operationRoot, bookId, previewId: preview.previewId }, operation);
      }
      f.disk.host.rename = async (file, next) => {
        await originalRename(file, next);
        if (next === bookPath) controller.abort();
      };
      f.disk.calls.length = 0;
      const result = value(await commit());
      expect(result).toMatchObject({ status: "published", association: "proven", cleanup: { status: "retained" } });
      expect(controller.signal.aborted).toBe(true);
      const operationRoot = result.operationRoot!;
      expect(f.disk.exists(`${operationRoot}/intent.json`)).toBe(true);
      expect(f.disk.exists(`${operationRoot}/result.json`)).toBe(true);
      expect(f.disk.exists(`${operationRoot}/cleanup-complete.json`)).toBe(false);
      expect(f.disk.calls.filter(call => ["delete", "retire-file", "trash", "native-rmdir", "rmdir"].includes(call.method))).toEqual([]);
      const moves = f.disk.calls.filter(call => call.method === "rename");
      expect(moves).toHaveLength(mode === "active" ? 4 : 1);
      expect(moves.at(-1)?.path).toBe(`${operationRoot}/candidate/book.json`);
      expect(f.disk.measure().trashBytes).toBe(0);
      const reopened = await verifyRestart(f, bookId);
      try {
        expect(reopened.book).toMatchObject({ bookId, revision: 0 });
        expect(reopened.state).toMatchObject({ bookId, revision: 0 });
        expect(value(await reopened.restarted.listCompletedAssetImportCleanup(context())).map(item => item.root)).toContain(operationRoot);
        f.disk.calls.length = 0;
        const existing = value(await reopened.restarted.inspectBookAssets(request, context(bookId)));
        expect(value(await reopened.restarted.importBookAssets({ ...request, token: existing.token }, context(bookId))).status).toBe("existing");
        expect(f.disk.calls.filter(call => isMutation(call.method))).toEqual([]);
      } finally { reopened.close(); }
    } finally {
      f.service.dispose?.(); f.sourceService.dispose?.(); f.disk.dispose();
    }
  });

  it.each(["terminal-created", "intent-deleted"] as const)("honors Stop during %s and preserves the reachable retirement suffix", async checkpoint => {
    const f = await diskFixture("workspace");
    try {
      const bookId = f.source.bookId, request = { root: f.backup.root, bookId };
      const plan = value(await f.store.inspectBookAssets(request, context(bookId)));
      const controller = new AbortController();
      if (checkpoint === "terminal-created") {
        const original = f.disk.host.createBinary.bind(f.disk.host);
        f.disk.host.createBinary = async (path, contents) => {
          const created = await original(path, contents);
          if (path.endsWith("/cleanup-complete.json")) controller.abort();
          return created;
        };
      } else f.disk.state.afterFile = path => { if (path.endsWith("/intent.json")) controller.abort(); };
      f.disk.calls.length = 0;
      const outcome = value(await f.store.importBookAssets({ ...request, token: plan.token }, { ...context(bookId), signal: controller.signal }));
      expect(outcome).toMatchObject({ status: "published", association: "proven", cleanup: { status: "retained" } });
      expect(controller.signal.aborted).toBe(true);
      const root = outcome.operationRoot!;
      expect(f.disk.calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual(
        checkpoint === "terminal-created" ? [] : [`${root}/intent.json`]);
      expect(f.disk.exists(`${root}/intent.json`)).toBe(checkpoint === "terminal-created");
      expect(f.disk.exists(`${root}/result.json`)).toBe(true);
      expect(f.disk.exists(`${root}/cleanup-complete.json`)).toBe(true);
      expect(f.disk.measure().trashBytes).toBe(0);
      const reopened = await verifyRestart(f, bookId);
      try {
        const selection = value(await reopened.restarted.listCompletedAssetImportCleanup(context()));
        expect(selection).toContainEqual({ root, bookId, kind: "completed" });
      } finally { reopened.close(); }
    } finally {
      f.service.dispose?.(); f.sourceService.dispose?.(); f.disk.dispose();
    }
  });

  it.each(["terminal", "delete"] as const)("honors a microtask Stop between the last inspection and %s dispatch", async target => {
    const f = await diskFixture("workspace");
    try {
      const bookId = f.source.bookId, request = { root: f.backup.root, bookId };
      const plan = value(await f.store.inspectBookAssets(request, context(bookId)));
      const controller = new AbortController(), lookup = f.disk.host.getAbstractFileByPath.bind(f.disk.host);
      let suffix: string[] = [], hits = 0, stopped = false, resetQueued = false;
      f.disk.host.getAbstractFileByPath = path => {
        const node = lookup(path), leaf = path.slice(path.lastIndexOf("/") + 1), root = path.slice(0, path.lastIndexOf("/"));
        if (!resetQueued) { resetQueued = true; queueMicrotask(() => { suffix = []; resetQueued = false; }); }
        suffix = [...suffix.slice(-3), leaf];
        if (root.includes("/ob-ebook-asset-import-") && !f.disk.exists(`${root}/candidate`) && f.disk.exists(`${root}/result.json`)) {
          // inspect() re-reads these exact member identities together after all async checks.
          // For deletion, the first such scan is the whole lease check; the second precedes intent deletion.
          const isFinal = target === "terminal" ? !f.disk.exists(`${root}/cleanup-complete.json`)
            && suffix.slice(-3).join() === "cleanup-complete.json,intent.json,result.json"
            : suffix.join() === "cleanup-complete.json,intent.json,result.json,cleanup-complete.json";
          if (isFinal && ++hits === (target === "terminal" ? 1 : 2)) queueMicrotask(() => { stopped = true; controller.abort(); });
        }
        return node;
      };
      f.disk.calls.length = 0;
      const result = value(await f.store.importBookAssets({ ...request, token: plan.token }, { ...context(bookId), signal: controller.signal }));
      expect(stopped).toBe(true);
      expect(result).toMatchObject({ status: "published", cleanup: { status: "retained" } });
      expect(f.disk.exists(`${result.operationRoot}/intent.json`)).toBe(true);
      expect(f.disk.exists(`${result.operationRoot}/result.json`)).toBe(true);
      expect(f.disk.exists(`${result.operationRoot}/cleanup-complete.json`)).toBe(target === "delete");
      expect(f.disk.calls.filter(call => call.method === "retire-file")).toEqual([]);
    } finally { f.service.dispose?.(); f.sourceService.dispose?.(); f.disk.dispose(); }
  });

  // This case performs four production imports plus selected retirement against real disposable-disk I/O.
  it("explicitly retires only a selected completed root after legal progress changes; pending and unselected roots remain untouched", async () => {
    const f = await diskFixture("full");
    try {
      const sourceBookIds = f.source.files.filter(file => /^ob-ebook\/workspace\/books\/[^/]+\.json$/.test(file.path))
        .map(file => JSON.parse(decoder.decode(file.bytes)).bookId);
      expect(sourceBookIds).toHaveLength(4);
      const bookIds = sourceBookIds.slice(0, 2);
      const pendingBookId = sourceBookIds[2]!;
      const nonemptyBookId = sourceBookIds[3]!;
      const targetRoots: string[] = [];
      const createBinary = f.disk.host.createBinary.bind(f.disk.host);
      const refuseTerminal = async (path: string, bytes: ArrayBuffer) => {
        if (path.endsWith("/cleanup-complete.json")) throw Error("controlled refusal to seed a retained completed root");
        return createBinary(path, bytes);
      };
      f.disk.host.createBinary = refuseTerminal;
      for (const bookId of bookIds) {
        const plan = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId }, context(bookId)));
        const outcome = value(await f.store.importBookAssets({ root: f.backup.root, bookId, token: plan.token }, context(bookId)));
        expect(outcome).toMatchObject({ status: "published", cleanup: { status: "retained" } });
        targetRoots.push(outcome.cleanup!.root);
      }
      f.disk.host.createBinary = createBinary;

      const rename = f.disk.host.rename.bind(f.disk.host);
      f.disk.host.rename = async (file, next) => {
        if (next === `${V3_ROOT}/workspace/books/${pendingBookId}.json`) throw Error("controlled interruption before final Book publication");
        return rename(file, next);
      };
      const pendingPlan = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId: pendingBookId }, context(pendingBookId)));
      const pendingImport = await f.store.importBookAssets({ root: f.backup.root, bookId: pendingBookId, token: pendingPlan.token }, context(pendingBookId));
      expect(pendingImport.ok).toBe(false);
      f.disk.host.rename = rename;

      f.disk.host.createBinary = refuseTerminal;
      const nonemptyPlan = value(await f.store.inspectBookAssets({ root: f.backup.root, bookId: nonemptyBookId }, context(nonemptyBookId)));
      const nonemptyImport = value(await f.store.importBookAssets({ root: f.backup.root, bookId: nonemptyBookId, token: nonemptyPlan.token }, context(nonemptyBookId)));
      expect(nonemptyImport).toMatchObject({ status: "published", cleanup: { status: "retained" } });
      f.disk.host.createBinary = createBinary;
      const nonemptyRoot = nonemptyImport.cleanup!.root;
      f.disk.mkdir(`${nonemptyRoot}/candidate`);
      f.disk.write(`${nonemptyRoot}/candidate/foreign-arrival.txt`, encoder.encode("preserve this unknown candidate"));
      const invalidRoot = `${V3_ARTIFACTS}/ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174066`;
      f.disk.mkdir(invalidRoot);
      f.disk.write(`${invalidRoot}/foreign.json`, encoder.encode("not a P1 process record"));

      const statePath = `${V3_ROOT}/workspace/states/${bookIds[0]}.json`;
      const originalState = value(await f.store.readState(bookIds[0]!, context(bookIds[0])));
      const progress = { ...originalState, revision: originalState.revision + 1, lastOpenedAt: "2026-11-06T12:30:00.000Z" };
      value(await f.store.writeState({ bookId: bookIds[0]!, precondition: { kind: "update", expectedRevision: originalState.revision },
        expectedState: originalState, payload: progress }, context(bookIds[0])));
      const progressBytes = f.disk.read(statePath);
      expect(value(await f.store.readState(bookIds[0]!, context(bookIds[0])))).toEqual(progress);

      const candidates = value(await f.store.listCompletedAssetImportCleanup(context()));
      expect(candidates).toHaveLength(targetRoots.length);
      expect(candidates.map(item => ({ ...item })).sort((left, right) => left.root.localeCompare(right.root))).toEqual(
        targetRoots.map((root, index) => ({ root, bookId: bookIds[index], kind: "completed" }))
          .sort((left, right) => left.root.localeCompare(right.root)));

      const allP1 = value(await f.disk.adapter.listAssetImportRoots!(context()));
      expect(allP1).toHaveLength(targetRoots.length + 3);
      const rejectedRoots = [nonemptyRoot, invalidRoot];
      const pendingRoot = allP1.find(entry => !targetRoots.includes(entry.path) && !rejectedRoots.includes(entry.path))?.path;
      expect(pendingRoot).toBeTruthy();
      for (const rejected of [...rejectedRoots, pendingRoot!]) expect(candidates.some(item => item.root === rejected)).toBe(false);

      const selected = targetRoots[0]!;
      const preview = value(await f.store.previewCompletedAssetImportCleanup(selected, context()));
      expect(preview).toMatchObject({ root: selected, bookId: bookIds[0], kind: "completed" });
      const start = f.disk.calls.length;
      const cleanup = value(await f.store.cleanupCompletedAssetImport(preview.previewId, context()));
      expect(cleanup).toMatchObject({ root: selected, status: "removed" });
      expect(f.disk.exists(selected)).toBe(false);
      expect(f.disk.exists(targetRoots[1]!)).toBe(true);
      expect(f.disk.exists(pendingRoot!)).toBe(true);
      expect(f.disk.exists(nonemptyRoot)).toBe(true);
      expect(f.disk.exists(invalidRoot)).toBe(true);
      const dispatches = f.disk.calls.slice(start).filter(call => call.method === "retire-file");
      expect(dispatches.map(call => call.path)).toEqual([
        `${selected}/intent.json`, `${selected}/result.json`, `${selected}/cleanup-complete.json`,
      ]);
      expect(dispatches.every(call => call.path.startsWith(`${selected}/`))).toBe(true);
      expect(f.disk.read(statePath)).toEqual(progressBytes);
      expect(value(await f.store.readState(bookIds[0]!, context(bookIds[0])))).toEqual(progress);
      expect(f.disk.measure().trashBytes).toBe(0);

      const reused = await f.store.cleanupCompletedAssetImport(preview.previewId, context());
      expect(reused).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(f.disk.exists(targetRoots[1]!)).toBe(true);
    } finally {
      f.service.dispose?.(); f.sourceService.dispose?.();
      f.disk.dispose();
    }
  }, 15000);

  it("cancels a selected cleanup queued behind an accepted P1 import when the G3 service is disposed", async () => {
    const f = await diskFixture("full");
    const entered = deferred<void>(), release = deferred<void>();
    let importing: Promise<any> | undefined;
    let queuedCleanup: Promise<any> | undefined;
    try {
      const selectedBook = f.source.bookId;
      const nextBook = f.source.otherBookId;
      const createBinary = f.disk.host.createBinary;
      f.disk.host.createBinary = async (path, bytes) => {
        if (path.endsWith("/cleanup-complete.json")) throw Error("controlled refusal to retain selected cleanup root");
        return createBinary(path, bytes);
      };
      const selectedPlan = value(await f.service.inspectBookAssets!({ root: f.backup.root, bookId: selectedBook }, context(selectedBook)));
      const selectedOutcome = value(await f.service.importBookAssets!({ root: f.backup.root, bookId: selectedBook, token: selectedPlan.token }, context(selectedBook)));
      expect(selectedOutcome).toMatchObject({ status: "published", cleanup: { status: "retained" } });
      f.disk.host.createBinary = createBinary;
      const selectedRoot = selectedOutcome.cleanup!.root;
      const preview = value(await f.service.previewCompletedAssetImportCleanup!(selectedRoot, context()));

      const nextPlan = value(await f.service.inspectBookAssets!({ root: f.backup.root, bookId: nextBook }, context(nextBook)));
      expect(nextPlan.status).toBe("new");
      const rename = f.disk.host.rename;
      f.disk.host.rename = async (file, next) => {
        if (next === `${V3_ROOT}/workspace/books/${nextBook}.json`) {
          entered.resolve(); await release.promise;
        }
        return rename(file, next);
      };
      importing = f.service.importBookAssets!({ root: f.backup.root, bookId: nextBook, token: nextPlan.token }, context(nextBook));
      await entered.promise;

      let cleanupStoreCalls = 0;
      const storeCleanup = f.store.cleanupCompletedAssetImport;
      f.store.cleanupCompletedAssetImport = (id, operation) => {
        cleanupStoreCalls++;
        return storeCleanup(id, operation);
      };
      queuedCleanup = f.service.cleanupCompletedAssetImport!(preview.previewId, context());
      let cleanupSettled = false;
      void queuedCleanup.then(() => { cleanupSettled = true; });
      await Promise.resolve();
      expect(cleanupSettled).toBe(false);
      expect(cleanupStoreCalls).toBe(0);
      expect(f.disk.exists(selectedRoot)).toBe(true);

      f.service.dispose?.();
      release.resolve();
      const imported = await importing;
      expect(imported).toMatchObject({ ok: true, value: { status: "published" } });
      const cancelled = await queuedCleanup;
      expect(cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(cleanupStoreCalls).toBe(0);
      expect(f.disk.exists(selectedRoot)).toBe(true);
      expect(f.disk.calls.filter(call => call.method === "retire-file" && call.path.startsWith(`${selectedRoot}/`))).toEqual([]);
    } finally {
      release.resolve();
      f.service.dispose?.(); f.sourceService.dispose?.();
      if (importing) await Promise.allSettled([importing]);
      if (queuedCleanup) await Promise.allSettled([queuedCleanup]);
      f.disk.dispose();
    }
  });
});
