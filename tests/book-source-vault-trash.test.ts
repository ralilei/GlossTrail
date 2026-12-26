import type { TAbstractFile, TFile, TFolder, Vault } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import type { VaultChange } from "../src/data/adapter-contracts";
import { createLibrarySourceRecovery } from "../src/data/library-source-recovery-service";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { BookDocumentV3 } from "../src/data/v3-models";
import { sha256Hex } from "../src/data/source-bytes";

const workspace = "managed/books-v3", sourcePath = `${workspace}/library/Café.epub`;
const bytes = new Uint8Array([4, 9, 255, 2]);
const expectedSource = { path: "library/Café.epub", byteSize: bytes.length, sha256: await sha256Hex(bytes) };
const target = { workspaceId: "workspace-a", bookId: "book-a", expectedSource };
const operation = (operationId = "resolve-test", signal = new AbortController().signal): OperationContext =>
  ({ operationId, bookId: "book-a", generation: 1, signal });
const removedBook = (): BookDocumentV3 => ({ bookId: "book-a", createdAt: "2025-01-01T00:00:00.000Z", revision: 4,
  source: { ...expectedSource }, libraryMetadata: { removedFromLibraryAt: "2025-01-02T00:00:00.000Z" } } as BookDocumentV3);

function resolverFixture() {
  let book = removedBook(), owner: string | null = "book-a", workspaceCreated = "2025-01-01T00:00:00.000Z";
  const readBook = vi.fn(async (id: string, context: OperationContext): Promise<Result<BookDocumentV3>> =>
    okResult(context.operationId, structuredClone(book)));
  const validateWorkspace = vi.fn(async (context: OperationContext) =>
    okResult(context.operationId, { workspaceId: target.workspaceId, createdAt: workspaceCreated }));
  const resolveOwner = vi.fn(async (path: string, context: OperationContext) =>
    okResult(context.operationId, owner));
  const inspectAliases = vi.fn(async (path: string, context: OperationContext) => okResult(context.operationId, undefined));
  const read = vi.fn(async (path: string, context: OperationContext) => okResult(context.operationId, bytes.slice()));
  const listBackupRoots = vi.fn(async (context: OperationContext) => okResult(context.operationId, []));
  const listeners = new Set<(change: VaultChange) => void>();
  const subscribe = vi.fn((handler: (change: VaultChange) => void) => {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  });
  const vault = { workspaceRoot: workspace, read, inspectBookSourceAliases: inspectAliases, listBackupRoots, subscribe };
  const store = { workspaceRoot: workspace, validateWorkspace, resolveBookIdBySourcePath: resolveOwner };
  const service = createLibrarySourceRecovery({ vault: vault as never, store: store as never, readBook, current: () => true,
    restore: vi.fn(async (_request, context) => okResult(context.operationId, { kind: "book-source-restored", workspaceId: target.workspaceId,
      bookId: target.bookId, status: "already-present" } as const)) });
  return { service, readBook, validateWorkspace, resolveOwner, inspectAliases, read, listBackupRoots, subscribe, listeners,
    setBook(value: BookDocumentV3) { book = value; }, setOwner(value: string | null) { owner = value; }, setWorkspaceCreated(value: string) { workspaceCreated = value; } };
}

describe("read-only removed-book source resolution", () => {
  it("returns the exact active-workspace Vault path only after byte and scope verification", async () => {
    const f = resolverFixture();
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toEqual({
      ok: true, operationId: "resolve-test", value: sourcePath,
    });
    expect(f.read).toHaveBeenCalledWith(sourcePath, expect.objectContaining({ operationId: "resolve-test" }));
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.subscribe).toHaveBeenCalledOnce();
    expect(f.listeners.size).toBe(0);
    expect(f.inspectAliases).toHaveBeenCalledOnce();
    expect(f.validateWorkspace).toHaveBeenCalledTimes(2);
    expect(f.resolveOwner).toHaveBeenCalledTimes(2);
    expect(f.readBook).toHaveBeenCalledTimes(2);
    expect(f.listBackupRoots).not.toHaveBeenCalled();
  });

  it("refuses handoff after a silent source replacement during the final ownership checks", async () => {
    const f = resolverFixture(), changed = bytes.slice();
    changed[0] ^= 1;
    f.read.mockResolvedValueOnce(okResult("resolve-test", bytes.slice()))
      .mockResolvedValueOnce(okResult("resolve-test", changed));
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({
      ok: false, error: { code: "source-changed" },
    });
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.listeners.size).toBe(0);
  });

  it("does not authorize handoff when the Vault cannot observe the workspace", async () => {
    const f = resolverFixture();
    f.subscribe.mockImplementationOnce(() => { throw new Error("offline"); });
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({ ok: false });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it("refuses a book that is still on the shelf without reading its EPUB", async () => {
    const f = resolverFixture(), book = removedBook();
    delete book.libraryMetadata;
    f.setBook(book);
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.inspectAliases).not.toHaveBeenCalled();
    expect(f.listBackupRoots).not.toHaveBeenCalled();
  });

  it("refuses a missing or shared Book owner before opening the source", async () => {
    const f = resolverFixture();
    f.setOwner(null);
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.inspectAliases).not.toHaveBeenCalled();
  });

  it("hashes the registered original before alias inspection and rejects changed bytes", async () => {
    const f = resolverFixture();
    f.read.mockResolvedValueOnce(okResult("resolve-test", Uint8Array.of(0, 1, 2)));
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({ ok: false, error: { code: "source-changed" } });
    expect(f.inspectAliases).not.toHaveBeenCalled();
    expect(f.readBook).toHaveBeenCalledOnce();
    expect(f.listBackupRoots).not.toHaveBeenCalled();
  });

  it("rechecks the removed Book identity after source reading and alias inspection", async () => {
    const f = resolverFixture();
    const changed = removedBook();
    changed.libraryMetadata = { removedFromLibraryAt: "2025-01-03T00:00:00.000Z" };
    f.readBook.mockResolvedValueOnce(okResult("resolve-test", removedBook()))
      .mockResolvedValueOnce(okResult("resolve-test", changed));
    await expect(f.service.resolveRemovedBookSource(target, operation())).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.inspectAliases).toHaveBeenCalledOnce();
    expect(f.readBook).toHaveBeenCalledTimes(2);
    expect(f.listBackupRoots).not.toHaveBeenCalled();
  });
});

function sdkAliasFixture() {
  type Folder = TFolder & { path: string; children: (Folder | TFile)[] };
  type File = TFile & { path: string; parent: Folder; stat: { size: number; ctime: number; mtime: number }; extension: string };
  const entries = new Map<string, TAbstractFile>(), content = new Map<File, Uint8Array>();
  const folder = (path: string, parent?: Folder): Folder => {
    const node = { path, ...(parent ? { parent } : {}), children: [] } as unknown as Folder;
    entries.set(path, node);
    parent?.children.push(node);
    return node;
  };
  const root = folder("managed"), base = folder("managed/books-v3", root), library = folder(`${workspace}/library`, base);
  const addFile = (path: string, raw: Uint8Array): File => {
    const node = { path, parent: library, stat: { size: raw.length, ctime: 2, mtime: 3 }, extension: "epub" } as unknown as File;
    library.children.push(node);
    entries.set(path, node); content.set(node, raw.slice());
    return node;
  };
  const live = addFile(sourcePath, bytes), sibling = addFile(`${workspace}/library/Other.epub`, bytes);
  const vault = { getAbstractFileByPath: (path: string) => entries.get(path) ?? null,
    readBinary: async (file: File) => content.get(file)!.slice().buffer } as unknown as Vault;
  return { adapter: new ObsidianVaultAdapter(vault, undefined, workspace), live, sibling };
}

describe("Obsidian source isolation without physical metadata", () => {
  it("distinguishes a missing SDK parent property from an explicitly detached file", async () => {
    const f = sdkAliasFixture();
    const indexedParent = f.live.parent;
    // Keep both folder and file indexed and use the same actual source bytes in both probes.
    Object.defineProperty(f.live, "parent", { configurable: true, value: null });
    await expect(f.adapter.inspectBookSourceAliases(sourcePath, operation())).resolves.toMatchObject({ ok: false,
      error: { code: "security-rejected", message: "The registered Library EPUB is not its exact physical file" } });
    indexedParent.children.splice(indexedParent.children.indexOf(f.sibling), 1);
    Reflect.deleteProperty(f.live, "parent"); // Older SDKs need not provide the parent object.
    await expect(f.adapter.inspectBookSourceAliases(sourcePath, operation())).resolves.toMatchObject({ ok: true });
  });

  it("conservatively refuses a byte-identical Library EPUB sibling on SDK-only hosts", async () => {
    const f = sdkAliasFixture();
    const result = await f.adapter.inspectBookSourceAliases(sourcePath, operation());
    expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.adapter).not.toHaveProperty("trashBookSourceFile");
  });
});
