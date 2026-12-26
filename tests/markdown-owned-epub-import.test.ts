import { describe, expect, it } from "vitest";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { createEmptyBookNoteV3, parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createDomainError, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ARTIFACTS, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const bookId = "12345678-1234-4234-8234-123456789abc", copyId = "87654321-1234-4234-8234-123456789abc";
const input = { fileName: "external-name.epub", bytes: encoder.encode("EPUB upload fixture bytes") };
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const formalNote = (stem: string) => `${V3_ROOT}/notes/${stem}.md`;
const formalSource = (stem: string) => `${V3_ROOT}/library/${stem}.epub`;
const formalBook = `${V3_ROOT}/workspace/books/${bookId}.json`;
const readResult = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

async function makeService(vault: VaultAdapter, title: string, newBookId = () => bookId) {
  const store = new V3WorkspaceStore(vault);
  const service = createReaderDataService({ workspaceStore: store,
    publicationService: { inspectBytes: async (_bytes: Uint8Array, _format: "epub", ctx: OperationContext) => okResult(ctx.operationId,
      { title, authors: [], format: "epub" }) } as unknown as PublicationService,
    newBookId, now: () => "2026-10-26T00:00:00.000Z" });
  readResult(await service.initialize(context()));
  return { store, service };
}

async function runtime(title = "The Real Title") {
  const vault = new G3MemoryVault();
  let latest = bookId;
  const make = () => makeService(vault, title, () => latest);
  const first = await make();
  expect(JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!))).toMatchObject({ schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" });
  vault.calls.length = 0;
  return { vault, ...first, make, useCopyId() { latest = copyId; } };
}

function forbidWrites(f: Awaited<ReturnType<typeof runtime>>) {
  expect(f.vault.calls.filter(call => ["create", "write", "rename", "delete", "mkdir"].includes(call.method))).toEqual([]);
}

describe("new-workspace EPUB import and Markdown ownership", () => {
  it("publishes editable, identity-bound Markdown before the book without a fabricated annotation", async () => {
    const title = "一本书 & A Book";
    const f = await runtime(title);
    const outside = `outside/${input.fileName}`;
    f.vault.files.set(outside, input.bytes.slice());
    const outcome = readResult(await f.service.importBook(input, context()));
    expect(outcome).toMatchObject({ kind: "imported", bookId, book: { source: { path: `library/${title}.epub` }, note: { path: `notes/${title}.md` }, annotations: [] } });
    expect(f.vault.files.get(outside)).toEqual(input.bytes);
    expect(Array.from(f.vault.files.get(formalSource(title))!)).toEqual(Array.from(input.bytes));
    const bytes = f.vault.files.get(formalNote(title))!;
    expect(decoder.decode(bytes)).toContain("# 一本书 \\& A Book\n");
    const marker = JSON.parse(decoder.decode(f.vault.files.get(V3_MARKER)!));
    expect(await parseSemanticBookNoteV3(bytes, bookId, marker.workspaceId)).toMatchObject({ ok: true, value: { bookId, units: [] } });
    const noteRename = f.vault.calls.findIndex(call => call.method === "rename" && call.next === formalNote(title));
    const bookRename = f.vault.calls.findIndex(call => call.method === "rename" && call.next === formalBook);
    expect(noteRename).toBeGreaterThanOrEqual(0);
    expect(bookRename).toBeGreaterThan(noteRename);
    expect([...f.vault.files.keys()].filter(path => path.startsWith(`${V3_ROOT}/workspace/books/`))).toEqual([formalBook]);
  });

  it.each([false, true])("retires import working files terminal-last through the production disk adapter (loose candidate: %s)", async loose => {
    const jobDir = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.CLAUDE_JOB_DIR;
    const f = retirementDiskVault({ observedRm: true, desktopApp: true, tempDirectory: jobDir ? `${jobDir}/tmp` : undefined });
    try {
      const title = "Disk-backed 书名 (2026)", stem = loose ? `${title} (2)` : title;
      const { service } = await makeService(f.adapter, title);
      const loosePath = formalSource(title);
      if (loose) f.write(loosePath, input.bytes);
      const looseFile = loose ? f.lookup(loosePath) : null;
      const before = f.measure();
      f.calls.length = 0;
      await expect(service.importBook({ ...input, ...(loose ? { allowLooseSourceMatch: true } : {}) }, context())).resolves.toMatchObject({ ok: true, value: {
        kind: "imported", bookId, cleanup: { status: "retired" }, book: { note: { path: `notes/${stem}.md` } },
      } });
      const retired = f.calls.filter(call => call.method === "retire-file" && call.path.includes("/ob-ebook-staging-import-"));
      expect(retired.map(call => call.path.split("/").at(-1))).toEqual(["import-note.json", "import-source.json", "import.json", "import-settled.json"]);
      expect(retired.every(call => call.recursive === false)).toBe(true);
      expect(readResult(await f.adapter.list(V3_ARTIFACTS, context()))).toEqual([]);
      expect(readResult(await f.adapter.list(`${V3_ROOT}/workspace/books`, context()))).toEqual([{ path: formalBook, kind: "file" }]);
      expect(decoder.decode(f.read(formalNote(stem)))).toContain(`bookId: ${bookId}\n`);
      expect(Array.from(f.read(formalSource(stem)))).toEqual(Array.from(input.bytes));
      const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
      const publishedBytes = [formalSource(stem), formalNote(stem), formalBook, statePath].reduce((n, path) => n + f.read(path).length, 0);
      expect(f.measure()).toEqual({ directories: before.directories, bytes: before.bytes + publishedBytes, trashBytes: 0 });
      if (loose) {
        expect(looseFile).not.toBeNull();
        expect(f.lookup(loosePath)).toBe(looseFile);
        expect(Array.from(f.read(loosePath))).toEqual(Array.from(input.bytes));
      }
    } finally { f.dispose(); }
  });

  it.each((["source", "note"] as const).flatMap(role =>
    (["fresh replacement", "resumed replacement", "resumed unchanged"] as const).map(mode => ({ role, mode })),
  ))("uses the original $role SDK object up to host dispatch: $mode", async ({ role, mode }) => {
    const f = retirementDiskVault({ desktopApp: false });
    try {
      const title = "Pinned import candidate";
      const canonical = role === "source" ? formalSource(title) : formalNote(title);
      const isCandidate = (path: string) => path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-import-`)
        && path.endsWith(role === "source" ? `/library/${title}.epub` : "/workspace/import-note.md");
      const first = await makeService(f.adapter, title);
      let adapter = f.adapter, candidate = "", resume: (() => Promise<Result<unknown>>) | undefined;
      if (mode !== "fresh replacement") {
        const rename = f.host.rename;
        f.host.rename = async (file, next) => {
          if (isCandidate(file.path)) { candidate = file.path; throw new Error("interrupted before candidate move"); }
          return rename(file, next);
        };
        expect(await first.service.importBook(input, context())).toMatchObject({ ok: false, error: { code: "partial" } });
        f.host.rename = rename;
        expect(candidate).not.toBe("");
        const original = f.lookup(candidate);
        // Neither the original Store nor the original adapter's volatile create leases survive.
        adapter = new ObsidianVaultAdapter(f.host as unknown as Vault);
        const fresh = await makeService(adapter, title);
        const { imports: [preview] } = readResult(await fresh.store.queryImports(context()));
        expect(preview.status).toBe("pending");
        expect(f.lookup(candidate)).toBe(original);
        resume = () => fresh.store.resumeImport!({ attemptId: preview.attemptId, token: preview.token, bytes: input.bytes }, context());
      }
      let dispatchWindow = false, reads = 0, replacement: unknown, originalBytes: Uint8Array | undefined;
      const captureReadCounts: number[] = [], renameFlags: (true | undefined)[] = [];
      const lookup = f.host.getAbstractFileByPath;
      f.host.getAbstractFileByPath = path => {
        if (dispatchWindow && !replacement && mode !== "resumed unchanged" && isCandidate(path)) {
          candidate = path;
          originalBytes = f.read(path);
          const original = lookup(path);
          replacement = f.replaceIdentity(path, originalBytes);
          expect(replacement).not.toBe(original);
        }
        return lookup(path);
      };
      f.state.beforeSourceRead = path => { if (isCandidate(path)) reads++; };
      const replaceOnDispatch = async <T>(call: () => Promise<T>) => {
        dispatchWindow = true;
        try { return await call(); }
        finally { dispatchWindow = false; }
      };
      const rename = adapter.rename.bind(adapter);
      adapter.rename = (from, to, op, onlyCreatedCandidate) => {
        if (!isCandidate(from)) return rename(from, to, op, onlyCreatedCandidate);
        renameFlags.push(onlyCreatedCandidate);
        return replaceOnDispatch(() => rename(from, to, op, onlyCreatedCandidate));
      };
      const capture = adapter.captureEpubImportCandidate.bind(adapter);
      adapter.captureEpubImportCandidate = async (from, to, op) => {
        if (!isCandidate(from)) return capture(from, to, op);
        captureReadCounts.push(reads);
        const witness = await capture(from, to, op);
        return witness.ok ? okResult(op.operationId, { publish: move => replaceOnDispatch(() => witness.value.publish(move)) }) : witness;
      };
      const offset = f.calls.length, saved = candidate && f.lookup(candidate);
      const outcome = await (resume ? resume() : first.service.importBook(input, context()));
      // Resumed: capture before the first confirmation read. Fresh: no capture, just the create witness.
      expect(captureReadCounts).toEqual(resume ? [0] : []);
      expect(renameFlags).toEqual(resume ? [] : [true]);
      const actions = f.calls.slice(offset);
      expect(actions.some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
      expect(f.measure().trashBytes).toBe(0);
      if (mode === "resumed unchanged") {
        expect(outcome).toMatchObject({ ok: true, value: { kind: "imported", bookId, cleanup: { status: "retained" } } });
        expect(f.lookup(canonical)).toBe(saved);
        expect(actions.filter(call => call.method === "rename" && call.path === candidate)).toHaveLength(1);
        expect(f.exists(candidate)).toBe(false);
      } else {
        expect(outcome).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(replacement).toBeDefined();
        expect(f.lookup(candidate)).toBe(replacement);
        expect(f.read(candidate)).toEqual(originalBytes);
        expect(f.exists(canonical)).toBe(false);
        expect(f.exists(formalBook)).toBe(false);
        expect(actions.filter(call => call.method === "rename" && call.path === candidate)).toEqual([]);
      }
      const [stage] = readResult(await adapter.listImportStageRoots(context()));
      expect(f.exists(`${stage.path}/workspace/import.json`)).toBe(true);
      expect(f.exists(`${stage.path}/workspace/import-${role}.json`)).toBe(true);
    } finally { f.dispose(); }
  });

  it.each(["same adapter", "new adapter", "same-byte replacement", "cancelled"] as const)(
    "settles after rebuilding Store with %s without replaying canonical assets", async mode => {
      const f = retirementDiskVault({ desktopApp: false });
      try {
        const title = "Persistent import ownership";
        const { service } = await makeService(f.adapter, title);
        const before = f.measure();
        const create = f.host.createBinary;
        f.host.createBinary = async (path, bytes) => {
          if (path.endsWith("/import-settled.json")) throw new Error("simulate settlement not dispatched");
          return create(path, bytes);
        };
        expect(await service.importBook(input, context())).toMatchObject({ ok: true, value: { kind: "imported", settlementPending: true } });
        f.host.createBinary = create;
        const [stage] = readResult(await f.adapter.listImportStageRoots(context()));
        const root = stage.path, journal = `${root}/workspace/import.json`, terminal = `${root}/workspace/import-settled.json`;
        const recordPaths = [`${root}/workspace/import-note.json`, `${root}/workspace/import-source.json`, journal];
        const records = recordPaths.map(f.read);
        const paths = [formalSource(title), formalNote(title), `${V3_ROOT}/workspace/states/${bookId}.json`, formalBook];
        const formal = paths.map(path => ({ path, bytes: f.read(path), node: f.lookup(path) }));
        const fresh = await makeService(mode === "new adapter" ? new ObsidianVaultAdapter(f.host as unknown as Vault) : f.adapter, title);
        const { imports: [preview] } = readResult(await fresh.store.queryImports(context()));
        expect(preview.status).toBe("published");
        let replacement: unknown;
        const controller = new AbortController();
        if (mode === "same-byte replacement") {
          f.state.beforeRetirement = request => { if (request.root === root) replacement = f.replaceIdentity(journal, records[2]); };
        } else if (mode === "cancelled") {
          f.state.beforeSourceRead = path => { if (path === terminal) controller.abort(); };
        }
        const offset = f.calls.length;
        const result = await fresh.store.resumeImport!({ attemptId: preview.attemptId, token: preview.token, bytes: input.bytes },
          { ...context(), signal: controller.signal });
        expect(result).toMatchObject({ ok: true, value: { kind: "imported", bookId,
          cleanup: { status: mode === "same adapter" ? "retired" : "retained", ...(mode === "cancelled" ? { reason: "cancelled" } : {}) } } });
        expect(result.ok && !Object.hasOwn(result.value, "settlementPending")).toBe(true);
        const calls = f.calls.slice(offset);
        expect(calls.filter(call => call.method === "rename" || call.method === "write" || call.method === "trash")).toEqual([]);
        expect(calls.filter(call => call.method === "create").map(call => call.path)).toEqual([terminal]);
        for (const { path, bytes, node } of formal) { expect(f.lookup(path)).toBe(node); expect(f.read(path)).toEqual(bytes); }
        expect(f.measure().trashBytes).toBe(0);
        if (mode === "same adapter") {
          expect(calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual([...recordPaths, terminal]);
          expect(f.exists(root)).toBe(false);
          expect(f.measure()).toEqual({ directories: before.directories, bytes: before.bytes + formal.reduce((n, x) => n + x.bytes.length, 0), trashBytes: 0 });
        } else {
          expect(calls.filter(call => call.method === "retire-file" || call.method === "rmdir")).toEqual([]);
          expect(recordPaths.map(f.read)).toEqual(records);
          const settled = JSON.parse(decoder.decode(f.read(terminal)));
          expect(settled).toMatchObject({ kind: "ob-ebook-import-settled", schemaVersion: 2, attemptId: preview.attemptId,
            bookId, descriptorRaw: decoder.decode(records[2]) });
          if (mode === "same-byte replacement") { expect(replacement).toBeDefined(); expect(f.lookup(journal)).toBe(replacement); }
        }
      } finally { f.dispose(); }
    },
  );

  it.each(["new candidate import", "explicit retry of the R2 failure"] as const)("imports a manually returned loose EPUB: %s", async mode => {
    const f = await runtime("Ｃａｆｅ́ (2026)");
    const stem = "Café (2026)", originalPath = formalSource(stem), notePath = formalNote(stem);
    expect(readResult(await f.service.importBook(input, context())).kind).toBe("imported");
    const oldEvidence = [...f.vault.files.entries()].filter(([path]) => path.endsWith("/import-settled.json") || path.endsWith("/import.json"));
    expect(oldEvidence).toHaveLength(2);
    const otherId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const other = await makeService(f.vault, "Other book", () => otherId);
    expect(readResult(await other.service.importBook({ ...input, bytes: encoder.encode("different EPUB") }, context())).kind).toBe("imported");
    const otherPaths = [`${V3_ROOT}/workspace/books/${otherId}.json`, `${V3_ROOT}/workspace/states/${otherId}.json`,
      formalSource("Other book"), formalNote("Other book")];
    const read = (path: string) => Array.from(f.vault.files.get(path)!);
    const otherBytes = otherPaths.map(read);
    for (const path of [originalPath, notePath, formalBook, `${V3_ROOT}/workspace/states/${bookId}.json`]) {
      expect(f.vault.files.delete(path)).toBe(true);
    }
    const copiedPaths = [originalPath, formalSource("Second loose copy"), "Inbox/external-name.epub"];
    for (const path of copiedPaths) f.vault.files.set(path, input.bytes.slice());
    expect(readResult(await f.store.queryImports(context()))).toEqual({ imports: [], issues: [] });
    f.useCopyId();
    const candidate = { ...input, allowLooseSourceMatch: true as const };
    let service = f.service, resumeImport: { attemptId: string; token: string } | undefined;
    if (mode === "explicit retry of the R2 failure") {
      // The old request form still reaches the same durable refusal and leaves an unchanged intent.
      await expect(service.importBook(input, context())).resolves.toMatchObject({ ok: false, error: { code: "partial",
        cause: { cause: { code: "conflict", message: "Duplicate source requires an explicit separate-copy decision" } } } });
      service = (await f.make()).service;
      f.vault.calls.length = 0;
      const pending = readResult(await service.importBook(candidate, context()));
      expect(pending).toMatchObject({ kind: "interrupted-import", imports: [{ bookId: copyId, status: "pending", needsSource: true }] });
      if (pending.kind !== "interrupted-import") throw new Error("The original pending import was not found");
      const [{ attemptId, token }] = pending.imports;
      await expect(service.importBook({ ...candidate, resumeImport: { attemptId, token: "0".repeat(64) } }, context())).resolves
        .toMatchObject({ ok: false, error: { code: "conflict" } });
      forbidWrites(f);
      resumeImport = { attemptId, token };
    }
    const result = readResult(await service.importBook({ ...candidate, ...(resumeImport ? { resumeImport } : {}) }, context()));
    expect(result).toMatchObject({ kind: "imported", bookId: copyId,
      book: { source: { path: `library/${stem} (2).epub` }, note: { path: `notes/${stem} (2).md` }, annotations: [] } });
    for (const path of [...copiedPaths, formalSource(`${stem} (2)`)]) expect(read(path)).toEqual(Array.from(input.bytes));
    expect(f.vault.files.has(formalBook)).toBe(false);
    expect(f.vault.files.has(`${V3_ROOT}/workspace/states/${bookId}.json`)).toBe(false);
    expect(f.vault.files.has(notePath)).toBe(false);
    expect(otherPaths.map(read)).toEqual(otherBytes);
    for (const [path, bytes] of oldEvidence) expect(read(path)).toEqual(Array.from(bytes));
    expect(readResult(await service.queryImports!(context()))).toEqual({ imports: [], issues: [] });
  });

  it("resolves Unicode-folded collisions in both folders without overwriting or deduplicating implicitly", async () => {
    const f = await runtime("Café");
    const occupiedSource = formalSource("CAFÉ"), occupiedNote = formalNote("CAFÉ (2)");
    const originalAsset = encoder.encode("different book bytes"), originalNote = encoder.encode("native note, not owned by plugin");
    f.vault.files.set(occupiedSource, originalAsset);
    f.vault.files.set(occupiedNote, originalNote);
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: true, value: { kind: "imported", bookId,
      book: { source: { path: "library/Café (3).epub" }, note: { path: "notes/Café (3).md" } } } });
    expect(f.vault.files.get(occupiedSource)).toEqual(originalAsset);
    expect(f.vault.files.get(occupiedNote)).toEqual(originalNote);
    f.useCopyId();
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: true, value: { kind: "duplicate-source", existingBookIds: [bookId] } });
    await expect(f.service.importBook({ ...input, duplicateDecision: "separate-copy" }, context())).resolves.toMatchObject({ ok: true, value: { kind: "imported", bookId: copyId,
      book: { source: { path: "library/Café (4).epub" }, note: { path: "notes/Café (4).md" } } } });
  });

  it("keeps a prior confirmed book's vacant note and source paths reserved", async () => {
    const f = await runtime();
    expect(readResult(await f.service.importBook(input, context())).kind).toBe("imported");
    const source = formalSource("The Real Title"), note = formalNote("The Real Title");
    f.vault.files.delete(source); f.vault.files.delete(note);
    f.useCopyId();
    await expect(f.service.importBook({ ...input, bytes: encoder.encode("a different edition") }, context())).resolves.toMatchObject({ ok: true,
      value: { kind: "imported", bookId: copyId, book: { source: { path: "library/The Real Title (2).epub" }, note: { path: "notes/The Real Title (2).md" } } } });
    expect(f.vault.files.has(source)).toBe(false);
    expect(f.vault.files.has(note)).toBe(false);
  });

  it("does not reuse a vacant path from an original pending checkpoint for a separate copy", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "create" && call.path.endsWith("/library/The Real Title.epub") && phase === "before"
      ? createDomainError("failed", { message: "simulated source staging interruption" }) : undefined;
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    expect(f.vault.files.has(formalSource("The Real Title"))).toBe(false);
    expect(f.vault.files.has(formalNote("The Real Title"))).toBe(false);
    f.useCopyId();
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: true,
      value: { kind: "interrupted-import", imports: [{ bookId, status: "pending" }] } });
    await expect(f.service.importBook({ ...input, duplicateDecision: "separate-copy" }, context())).resolves.toMatchObject({ ok: true,
      value: { kind: "imported", bookId: copyId, book: { source: { path: "library/The Real Title (2).epub" }, note: { path: "notes/The Real Title (2).md" } } } });
    expect(f.vault.files.has(formalBook)).toBe(false);
    const inventory = readResult(await f.store.queryImports(context())).imports;
    expect(inventory).toMatchObject([{ bookId, status: "pending" }]);
    const [{ attemptId, token }] = inventory;
    // Rechecking Book claims at dispatch also protects an existing book whose canonical
    // EPUB is absent, including a Book created after this original attempt was prepared.
    expect(f.vault.files.delete(formalSource("The Real Title (2)"))).toBe(true);
    f.vault.files.set(formalSource("Loose copy"), input.bytes.slice());
    f.vault.calls.length = 0;
    await expect(f.service.importBook({ ...input, allowLooseSourceMatch: true, resumeImport: { attemptId, token } }, context()))
      .resolves.toMatchObject({ ok: false, error: { code: "partial", cause: { cause: { code: "conflict",
        message: "Duplicate source requires an explicit separate-copy decision" } } } });
    forbidWrites(f);
    expect(f.vault.files.has(formalBook)).toBe(false);
  });

  it.each([["LPT¹.txt. ", "Book LPT1.txt"], ["../../a:b\\c", "-..-a-b-c"], ["书".repeat(110), "书".repeat(40)]])(
    "sanitizes the title %s without exposing the book ID or cutting a UTF-8 code point", async (title, stem) => {
      const f = await runtime(title);
      await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: true, value: { kind: "imported",
        book: { source: { path: `library/${stem}.epub` }, note: { path: `notes/${stem}.md` } } } });
    });

  it.each(["before", "after"] as const)("continues the original note activation across a %s-dispatch failure", async phase => {
    const f = await runtime();
    f.vault.hook = (call, at) => call.method === "rename" && call.next === formalNote("The Real Title") && at === phase
      ? createDomainError("failed", { message: "simulated note activation interruption" }) : undefined;
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has(formalBook)).toBe(false);
    expect(f.vault.files.has(formalNote("The Real Title"))).toBe(phase === "after");
    f.vault.hook = undefined;
    const rebuilt = await f.make();
    const [{ attemptId, token, status }] = readResult(await rebuilt.store.queryImports(context())).imports;
    expect(status).toBe("pending");
    f.vault.calls.length = 0;
    await expect(rebuilt.service.importBook({ ...input, resumeImport: { attemptId, token } }, context())).resolves.toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    expect(f.vault.calls.filter(call => call.method === "rename" && call.next === formalNote("The Real Title"))).toHaveLength(phase === "before" ? 1 : 0);
    expect(f.vault.files.has(formalBook)).toBe(true);
  });

  it.each(["before-evidence", "after-evidence"] as const)("does not adopt an external same-byte note present %s", async when => {
    const f = await runtime();
    const destination = formalNote("The Real Title");
    const bytes = createEmptyBookNoteV3(bookId, "The Real Title");
    f.vault.hook = (call, phase) => {
      const reached = when === "before-evidence" ? call.method === "rename" && call.next === formalSource("The Real Title")
        : call.method === "create" && call.path.endsWith("/workspace/import-note.json");
      if (reached && phase === "after") f.vault.files.set(destination, bytes);
    };
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const rebuilt = await f.make();
    const [{ attemptId, token, status }] = readResult(await rebuilt.store.queryImports(context())).imports;
    expect(status).toBe("blocked");
    expect(f.vault.files.has(formalBook)).toBe(false);
    f.vault.calls.length = 0;
    await expect(rebuilt.service.importBook({ ...input, resumeImport: { attemptId, token } }, context())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    forbidWrites(f);
    expect(f.vault.files.get(destination)).toBe(bytes);
  });

  it("never recreates a genuinely published note missing before checkpoint settlement", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "create" && call.path.endsWith("/workspace/import-settled.json") && phase === "before"
      ? createDomainError("failed", { message: "simulated settlement interruption" }) : undefined;
    await expect(f.service.importBook(input, context())).resolves.toMatchObject({ ok: true, value: { kind: "imported", settlementPending: true } });
    f.vault.hook = undefined;
    f.vault.files.delete(formalNote("The Real Title"));
    const rebuilt = await f.make();
    const [{ attemptId, token, status }] = readResult(await rebuilt.store.queryImports(context())).imports;
    expect(status).toBe("blocked");
    f.vault.calls.length = 0;
    await expect(rebuilt.service.importBook({ ...input, resumeImport: { attemptId, token } }, context())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    forbidWrites(f);
    expect(f.vault.files.has(formalNote("The Real Title"))).toBe(false);
  });
});
