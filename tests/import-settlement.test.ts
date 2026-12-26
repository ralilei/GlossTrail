import { describe, expect, it } from "vitest";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { createDomainError, okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const bytes = encoder.encode("import persistence fixture, inspected by a metadata stub");
const bookIds = ["12345678-1234-4234-8234-123456789abc", "87654321-1234-4234-8234-123456789abc"];
const input = { fileName: "fixture.epub", bytes };
const operation = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });

async function fixture() {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((relative) => `${V3_ROOT}/${relative}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
    workspaceId: "import-workspace", createdAt: "2026-10-26T00:00:00.000Z" })));
  let generated = 0;
  const create = () => createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(vault),
    publicationService: { inspectBytes: async () => okResult("inspection", { title: "Same title", authors: [], format: "epub" }) } as unknown as PublicationService,
    newBookId: () => bookIds[generated++], now: () => "2026-10-26T00:00:00.000Z" });
  const service = create();
  expect((await service.initialize(operation())).ok).toBe(true);
  vault.calls.length = 0;
  return { vault, service, create, generated: () => generated };
}

async function expectOnlyPublishedBook(vault: G3MemoryVault, bookId: string) {
  const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
  const { note } = JSON.parse(new TextDecoder().decode(vault.files.get(bookPath)));
  // This older schema1 fixture is upgraded to paired ownership by initialization.
  const claims = await bookNoteOwnershipFiles("import-workspace", bookId, note.path);
  expect([...vault.files.keys()].filter(path => path.startsWith(`${V3_ROOT}/workspace/books/`)).sort())
    .toEqual([bookPath, ...claims.map(file => `${V3_ROOT}/${file.path}`)].sort());
  for (const file of claims) expect(Array.from(vault.files.get(`${V3_ROOT}/${file.path}`)!)).toEqual(Array.from(file.bytes));
}

describe("G5 import admission and settlement", () => {
  it("serializes the final duplicate check through publication for simultaneous same-byte imports", async () => {
    const { vault, service, generated } = await fixture();
    const results = await Promise.all([service.importBook(input, operation()), service.importBook(input, operation())]);
    expect(results.map((result) => result.ok ? result.value.kind : result.error.code)).toEqual(["imported", "duplicate-source"]);
    expect(generated()).toBe(1);
    expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/library/"))).toHaveLength(1);
    await expectOnlyPublishedBook(vault, bookIds[0]);
  });

  it("still honors simultaneous explicit separate-copy choices as distinct logical books", async () => {
    const { service, generated } = await fixture();
    const results = await Promise.all([service.importBook(input, operation()),
      service.importBook({ ...input, duplicateDecision: "separate-copy" }, operation())]);
    expect(results.map((result) => result.ok ? result.value.kind : result.error.code)).toEqual(["imported", "imported"]);
    expect(generated()).toBe(2);
  });

  it("does not let a cancelled waiting import write or poison the next admitted request", async () => {
    const { vault, service } = await fixture();
    let started!: () => void; let release!: () => void;
    const paused = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path === V3_MARKER && phase === "before") { held = true; started(); await resume; }
    };
    const first = service.importBook(input, operation());
    await paused;
    const controller = new AbortController();
    const secondContext = { ...operation(), signal: controller.signal };
    const second = service.importBook(input, secondContext);
    controller.abort(); release();
    expect(await first).toMatchObject({ ok: true, value: { kind: "imported" } });
    expect(await second).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.calls.some((call) => call.context.operationId === secondContext.operationId)).toBe(false);
    expect(await service.importBook(input, operation())).toMatchObject({ ok: true, value: { kind: "duplicate-source" } });
  });

  it("snapshots waiting input and keeps accepted imports inside the recovery admission count", async () => {
    const { vault, service } = await fixture();
    let started!: () => void; let release!: () => void;
    const paused = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path === V3_MARKER && phase === "before") { held = true; started(); await resume; }
    };
    const first = service.importBook(input, operation());
    await paused;
    const mutable = { ...input, bytes: bytes.slice(), duplicateDecision: "separate-copy" as const };
    const context = operation(); const operationId = context.operationId;
    const second = service.importBook(mutable, context);
    mutable.bytes.fill(0); mutable.fileName = "invalid.pdf";
    context.operationId = "changed-operation"; context.signal = AbortSignal.abort();
    const recovering = await service.prepareWorkspaceRecovery!({ mode: "new-identity" } as never, operation());
    expect(recovering).toMatchObject({ ok: false, error: { code: "conflict" } });
    release();
    expect(await first).toMatchObject({ ok: true, value: { kind: "imported" } });
    expect(await second).toMatchObject({ ok: true, operationId, value: { kind: "imported" } });
    const sourceFiles = [...vault.files].filter(([path]) => path.startsWith("ob-ebook/library/"));
    expect(sourceFiles).toHaveLength(2);
    for (const [, source] of sourceFiles) expect(Array.from(source)).toEqual(Array.from(bytes));
  });

  it("drains already accepted imports on service disposal but rejects new admission", async () => {
    const { vault, service, generated } = await fixture();
    let started!: () => void; let release!: () => void;
    const paused = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path === V3_MARKER && phase === "before") { held = true; started(); await resume; }
    };
    const first = service.importBook(input, operation());
    await paused;
    const waiting = service.importBook({ ...input, duplicateDecision: "separate-copy" }, operation());
    service.dispose!();
    const rejectedContext = operation();
    expect(await service.importBook(input, rejectedContext)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    release();
    expect(await first).toMatchObject({ ok: true, value: { kind: "imported" } });
    expect(await waiting).toMatchObject({ ok: true, value: { kind: "imported" } });
    expect(generated()).toBe(2);
    expect(vault.calls.some((call) => call.context.operationId === rejectedContext.operationId)).toBe(false);
  });

  it("reports an interrupted import as partial after source activation, not an ordinary uncommitted failure", async () => {
    const { vault, service } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before") return createDomainError("failed");
    };
    expect(await service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial", retryable: false } });
    expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/library/"))).toHaveLength(1);
    expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/workspace/books/"))).toHaveLength(0);
  });

  it.each(["source-only", "source-state", "book-published"])("discovers and settles %s after replacing both Store and Service", async (boundary) => {
    const { vault, service, create, generated } = await fixture();
    let hit = false;
    vault.hook = (call, phase) => {
      const target = boundary === "source-only" ? call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
        : boundary === "source-state" ? call.method === "mkdir" && call.path.endsWith("/workspace/books") && phase === "before"
          : call.method === "rename" && call.next === `ob-ebook/workspace/books/${bookIds[0]}.json` && phase === "after";
      if (!hit && target) { hit = true; return createDomainError("failed", { message: "interrupted" }); }
    };
    const first = await service.importBook(input, operation());
    expect(hit).toBe(true);
    if (boundary === "book-published") expect(first).toMatchObject({ ok: true, value: { kind: "imported", bookId: bookIds[0] } });
    else expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
    vault.hook = undefined;
    const restarted = create();
    expect((await restarted.initialize(operation())).ok).toBe(true);
    const inventory = await restarted.queryImports!(operation());
    expect(inventory.ok).toBe(true);
    if (!inventory.ok) throw new Error("import inventory failed");
    if (boundary !== "book-published") {
      expect(inventory.value.imports).toHaveLength(1);
      const preview = inventory.value.imports[0];
      expect(preview.bookId).toBe(bookIds[0]);
      expect(await restarted.importBook(input, operation())).toMatchObject({ ok: true, value: { kind: "interrupted-import" } });
      expect(generated()).toBe(1);
      expect(await restarted.importBook({ ...input, resumeImport: { attemptId: preview.attemptId, token: preview.token } }, operation()))
        .toMatchObject({ ok: true, value: { kind: "imported", bookId: bookIds[0] } });
    }
    expect(generated()).toBe(1);
    expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/library/"))).toHaveLength(1);
    await expectOnlyPublishedBook(vault, bookIds[0]);
    expect(await restarted.queryImports!(operation())).toMatchObject({ ok: true, value: { imports: [] } });
    expect(vault.calls.some((call) => call.method === "delete")).toBe(false);
  });

  it("rejects stale confirmation after external source changes without moving or overwriting any file", async () => {
    const { vault, service } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before") return createDomainError("failed");
    };
    await service.importBook(input, operation());
    vault.hook = undefined;
    const inventory = await service.queryImports!(operation());
    if (!inventory.ok || inventory.value.imports.length !== 1) throw new Error("missing import preview");
    const preview = inventory.value.imports[0];
    const sourcePath = [...vault.files.keys()].find((path) => path.startsWith("ob-ebook/library/"))!;
    const foreign = encoder.encode("foreign source"); vault.files.set(sourcePath, foreign);
    const before = [...vault.files].map(([path, value]) => [path, Array.from(value)]);
    vault.calls.length = 0;
    expect(await service.importBook({ ...input, resumeImport: { attemptId: preview.attemptId, token: preview.token } }, operation()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect([...vault.files].map(([path, value]) => [path, Array.from(value)])).toEqual(before);
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
  });

  it.each(["changed-state", "numeric-copy", "existing-note"])("does not overwrite or adopt %s while settling", async (problem) => {
    const { vault, service } = await fixture();
    vault.hook = (call, phase) => {
      if (call.method === "mkdir" && call.path.endsWith("/workspace/books") && phase === "before") return createDomainError("failed");
    };
    await service.importBook(input, operation()); vault.hook = undefined;
    const inventory = await service.queryImports!(operation());
    if (!inventory.ok || inventory.value.imports.length !== 1) throw new Error("missing import preview");
    const statePath = `ob-ebook/workspace/states/${bookIds[0]}.json`;
    if (problem === "changed-state") vault.files.set(statePath, encoder.encode(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: bookIds[0], revision: 1 })));
    else if (problem === "numeric-copy") {
      vault.files.delete(statePath);
      vault.files.set(`ob-ebook/workspace/states/${bookIds[0]} 1.json`, encoder.encode("PRIVATE COPY; DO NOT READ"));
    } else vault.files.set(`ob-ebook/notes/same-title--12345678.md`, encoder.encode("User-owned note"));
    const fresh = await service.queryImports!(operation());
    if (!fresh.ok || fresh.value.imports.length !== 1) throw new Error("missing blocked preview");
    const preview = fresh.value.imports[0];
    const before = [...vault.files].map(([path, value]) => [path, Array.from(value)]);
    vault.calls.length = 0;
    const result = await service.importBook({ ...input, resumeImport: { attemptId: preview.attemptId, token: preview.token } }, operation());
    expect(result.ok).toBe(false);
    expect([...vault.files].map(([path, value]) => [path, Array.from(value)])).toEqual(before);
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "cleanup", "delete"].includes(call.method))).toBe(false);
    expect(vault.calls.some((call) => call.method === "read" && call.path.endsWith(" 1.json"))).toBe(false);
  });

  it("copies a verified Not imported candidate with legacy note ownership records present", async () => {
    const { vault, service } = await fixture();
    await expect(service.importBook({ ...input, bytes: encoder.encode("other book") }, operation())).resolves
      .toMatchObject({ ok: true, value: { kind: "imported", bookId: bookIds[0] } });
    const orphan = `${V3_ROOT}/library/unowned.epub`;
    vault.files.set(orphan, bytes.slice());
    const imported = await service.importBook({ ...input, allowLooseSourceMatch: true }, operation());
    if (!imported.ok) throw new Error(JSON.stringify(imported.error));
    expect(imported.value).toMatchObject({ kind: "imported", bookId: bookIds[1], book: { source: { path: "library/same-title--87654321.epub" } } });
    expect(Array.from(vault.files.get(orphan)!)).toEqual(Array.from(bytes));
    expect(Array.from(vault.files.get(`${V3_ROOT}/library/same-title--87654321.epub`)!)).toEqual(Array.from(bytes));
  });

  it("preserves an unrelated same-SHA orphan rather than adopting it as the interrupted book", async () => {
    const { vault, service } = await fixture();
    const orphan = "ob-ebook/library/unowned.epub";
    vault.files.set(orphan, bytes.slice());
    const result = await service.importBook(input, operation());
    expect(result.ok).toBe(false);
    expect(Array.from(vault.files.get(orphan)!)).toEqual(Array.from(bytes));
    expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/workspace/books/"))).toEqual([]);
    expect(vault.calls.some((call) => call.method === "rename" && call.path === orphan || call.method === "delete")).toBe(false);
  });
});
