import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type JsonObject, type OperationContext, type Result } from "../src/data/contracts";
import type { BootstrapWitnessRequest, VaultAdapter, VaultEntry } from "../src/data/adapter-contracts";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import { createV3ReaderDataService, type G3ColorUpdatedOutcome } from "../src/data/v3-reader-data-service";
import { validateDataOutcome, workspaceActivationFailureDetail } from "../src/data/reader-data-contracts";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { projectionNoteHash } from "../src/data/projection-coverage-v1";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { V3ReaderSession } from "../src/data/reader-session";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { captureBootstrapObjectWitness } from "../src/data/bootstrap-witness";
import { isAssetImportRoot, isImportStageRoot, isRestoreActivationRoot, isJsonStagingRoot, v3BookPath, v3VaultPath, validateV3PhysicalPath } from "../src/data/v3-paths";

const context: OperationContext = { operationId: "v3-test", generation: 0, signal: new AbortController().signal };
const text = new TextEncoder();
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "ws-1", createdAt: "2026-09-23T00:00:00.000Z" };
const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 };
const source = text.encode("epub test");
const book = {
  kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-1", revision: 0,
  metadata: { title: "Test", authors: ["Author"], format: "epub" },
  source: { path: "library/test--1.epub", sha256: "c26c1e2ca3af8eacee04eddb83093022c4358f3966624c2f0948557a9a4798fb", byteSize: 9 },
  note: { path: "notes/test--1.md", format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
};

class MemoryVault implements VaultAdapter {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();
  readonly calls: string[] = [];
  fail?: string;
  tamper?: string;
  private readonly sdk = new Map<string, { path: string; kind: "file" | "folder"; bytes?: Uint8Array }>();
  private sdkObject = (path: string): object | null => {
    const kind = this.files.has(path) ? "file" : this.dirs.has(path) ? "folder" : undefined;
    if (!kind) return null;
    let node = this.sdk.get(path);
    if (!node || node.kind !== kind || kind === "file" && node.bytes !== this.files.get(path)) { node = { path, kind, bytes: this.files.get(path) }; this.sdk.set(path, node); }
    return node;
  };
  async captureBootstrapPublicationWitness(request: BootstrapWitnessRequest, operation: OperationContext) {
    return okResult(operation.operationId, captureBootstrapObjectWitness(request, {
      lookup: this.sdkObject,
      describe: value => {
        const node = value as { path: string; kind: "file" | "folder" };
        const direct = (path: string) => path.startsWith(`${node.path}/`) && !path.slice(node.path.length + 1).includes("/");
        return { path: node.path, kind: node.kind, ...(node.kind === "folder" ? { children: [...this.dirs, ...this.files.keys()].filter(direct).map(path => this.sdkObject(path)!) } : {}) };
      },
      rename: (from, to, _context, fence) => { fence(); return this.rename(from, to); },
    }));
  }
  listAssetImportRoots() { return Promise.resolve(this.result("asset-roots", [...this.dirs].filter(isAssetImportRoot).map(path => ({ path, kind: "folder" as const })))); }
  listImportStageRoots() { return Promise.resolve(this.result("import-roots", [...this.dirs].filter(isImportStageRoot).map(path => ({ path, kind: "folder" as const })))); }
  listRestoreActivationRoots() { return Promise.resolve(this.result("restore-roots", [...this.dirs].filter(isRestoreActivationRoot).map(path => ({ path, kind: "folder" as const })))); }
  private result<T>(name: string, value: T, operation = context): Result<T> {
    this.calls.push(name);
    return this.fail === name ? errorResult(operation.operationId, createDomainError("failed", { cause: name })) : okResult(operation.operationId, value);
  }
  exists(path: string, operation = context): Promise<Result<boolean>> { return Promise.resolve(this.result(`exists:${path}`, this.dirs.has(path) || this.files.has(path), operation)); }
  list(path: string, operation = context): Promise<Result<readonly VaultEntry[]>> {
    const prefix = `${path}/`;
    const folders: VaultEntry[] = [...this.dirs]
      .filter((entry) => entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/"))
      .map((entry) => ({ path: entry, kind: "folder" }));
    const files: VaultEntry[] = [...this.files.keys()]
      .filter((entry) => entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/"))
      .map((entry) => ({ path: entry, kind: "file" }));
    return Promise.resolve(this.result(`list:${path}`, [...folders, ...files], operation));
  }
  listJsonStagingRoots(operation = context): Promise<Result<readonly VaultEntry[]>> {
    return Promise.resolve(this.result("json-roots", [...this.dirs].filter(isJsonStagingRoot)
      .map((path): VaultEntry => ({ path, kind: "folder" })), operation));
  }
  mkdir(path: string): Promise<Result<{}>> {
    const result = this.result(`mkdir:${path}`, {});
    if (result.ok) {
      if (path.startsWith("ob-ebook/workspace/artifacts/")) for (const parent of ["ob-ebook", "ob-ebook/workspace", "ob-ebook/workspace/artifacts"]) this.dirs.add(parent);
      this.dirs.add(path);
    }
    return Promise.resolve(result);
  }
  create(path: string, bytes: Uint8Array): Promise<Result<{}>> {
    if (this.files.has(path) || !this.dirs.has(path.slice(0, path.lastIndexOf("/")))) return Promise.resolve(errorResult(context.operationId, createDomainError("conflict")));
    const result = this.result(`create:${path}`, {});
    if (result.ok) this.files.set(path, bytes.slice());
    return Promise.resolve(result);
  }
  write(path: string, bytes: Uint8Array): Promise<Result<{}>> { const result = this.result(`write:${path}`, {}); if (result.ok) this.files.set(path, bytes.slice()); return Promise.resolve(result); }
  activateWorkspaceMarkerIfUnchanged(path: string, expected: Uint8Array, proposed: Uint8Array, operation: OperationContext) {
    if (path !== "ob-ebook/workspace/workspace.json") throw new Error("unexpected marker path");
    return this.activateExistingReadingStateIfUnchanged(path, expected, proposed, operation);
  }
  async activateExistingReadingStateIfUnchanged(path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, operation: OperationContext) {
    const identity = this.files.get(path), expected = expectedRaw.slice(), proposed = proposedRaw.slice();
    if (operation.signal.aborted) return errorResult<{ path: string; activation: "applied" }>(operation.operationId, createDomainError("cancelled"));
    const result = this.result(`process:${path}`, {});
    const current = this.files.get(path);
    if (!result.ok) return result;
    if (!identity || current !== identity || current.length !== expected.length || current.some((byte, index) => byte !== expected[index])) return errorResult<{ path: string; activation: "applied" }>(operation.operationId, createDomainError("conflict"));
    this.files.set(path, proposed);
    return okResult(operation.operationId, { path, activation: "applied" as const });
  }
  read(path: string, operation = context): Promise<Result<Uint8Array>> {
    const value = this.files.get(path);
    if (!value) return Promise.resolve(errorResult(operation.operationId, createDomainError("missing")));
    return Promise.resolve(this.result(`read:${path}`, path === this.tamper ? text.encode("corrupted") : value.slice(), operation));
  }
  rename(path: string, next: string): Promise<Result<{}>> {
    if (this.files.has(next) || this.dirs.has(next)) return Promise.resolve(errorResult(context.operationId, createDomainError("conflict")));
    const result = this.result(`rename:${path}->${next}`, {});
    if (!result.ok) return Promise.resolve(result);
    if (this.dirs.has(path)) {
      for (const dir of [...this.dirs].filter((entry) => entry === path || entry.startsWith(`${path}/`))) {
        this.dirs.delete(dir); this.dirs.add(next + dir.slice(path.length));
      }
      for (const [file, bytes] of [...this.files].filter(([entry]) => entry.startsWith(`${path}/`))) {
        this.files.delete(file); this.files.set(next + file.slice(path.length), bytes);
      }
    } else {
      const bytes = this.files.get(path);
      if (!bytes) return Promise.resolve(errorResult(context.operationId, createDomainError("missing")));
      this.files.delete(path); this.files.set(next, bytes);
    }
    for (const [key, node] of [...this.sdk]) if (key === path || key.startsWith(`${path}/`)) {
      this.sdk.delete(key); node.path = `${next}${key.slice(path.length)}`; this.sdk.set(node.path, node);
    }
    return Promise.resolve(result);
  }
  delete(path: string): Promise<Result<{}>> { this.files.delete(path); return Promise.resolve(this.result(`delete:${path}`, {})); }
  cleanupTemporaryRoot(path: string): Promise<Result<{}>> {
    if (!/^ob-ebook-(?:staging|empty)-[0-9a-f-]{36}$/.test(path)) return Promise.resolve(errorResult(context.operationId, createDomainError("security-rejected")));
    if (!this.dirs.has(path)) return Promise.resolve(errorResult(context.operationId, createDomainError("missing")));
    const result = this.result(`cleanup:${path}`, {});
    if (result.ok) {
      for (const dir of [...this.dirs]) if (dir === path || dir.startsWith(`${path}/`)) this.dirs.delete(dir);
      for (const file of [...this.files.keys()]) if (file.startsWith(`${path}/`)) this.files.delete(file);
    }
    return Promise.resolve(result);
  }
  subscribe(): () => void { return () => undefined; }
}

function seeded() {
  const vault = new MemoryVault();
  for (const dir of ["ob-ebook", "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/states"]) vault.dirs.add(dir);
  vault.files.set("ob-ebook/workspace/workspace.json", text.encode(JSON.stringify(marker)));
  return vault;
}

describe("explicit empty-workspace creation", () => {
  it("creates a fresh workspace only through the explicit service action", async () => {
    const vault = new MemoryVault(), store = new V3WorkspaceStore(vault);
    const service = createV3ReaderDataService({ workspaceStore: store, publicationService: {} as PublicationService });
    expect(vault.files.size).toBe(0);
    const created = await service.initializeEmptyWorkspace!(context);
    expect(created.ok).toBe(true);
    expect(vault.files.has("ob-ebook/workspace/workspace.json")).toBe(true);
    const before = [...vault.files], offset = vault.calls.length;
    expect(await service.initializeEmptyWorkspace!(context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect([...vault.files]).toEqual(before);
    expect(vault.calls.slice(offset).some((call) => /^(create|write|rename|delete|cleanup|mkdir):/.test(call))).toBe(false);
  });
  it.each(["valid", "foreign"])("refuses a nonempty %s destination without adopting its identity", async (kind) => {
    const vault = kind === "valid" ? seeded() : new MemoryVault();
    if (kind === "foreign") { vault.dirs.add("ob-ebook"); vault.files.set("ob-ebook/foreign.md", text.encode("keep foreign content")); }
    const before = [...vault.files];
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context, true)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect([...vault.files]).toEqual(before);
    expect(vault.calls.some((call) => /^(create|write|rename|delete|cleanup|mkdir):/.test(call))).toBe(false);
  });
});

const colorUpdatedAt = "2026-09-23T00:00:01.000Z";
const targetAnnotation = {
  annotationId: "annotation-1", type: "highlight", color: "yellow",
  locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 0 }, quote: { exact: "Selected" } },
  sectionPath: ["Chapter"], excerpt: "Selected", projectionState: "consistent",
  createdAt: book.createdAt, updatedAt: book.updatedAt,
};
const untouchedAnnotation = {
  annotationId: "annotation-2", type: "highlight", color: "blue",
  locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 10 }, quote: { exact: "Other" } },
  sectionPath: ["Chapter"], excerpt: "Other", projectionState: "consistent",
  createdAt: book.createdAt, updatedAt: book.updatedAt,
};
const colorBook = { ...book, annotations: [targetAnnotation, untouchedAnnotation] };
const protectedColorPaths = [
  "ob-ebook/library/test--1.epub",
  "ob-ebook/notes/test--1.md",
  "ob-ebook/workspace/states/book-1.json",
];

function seededColorWorkspace() {
  const vault = seeded();
  vault.files.set("ob-ebook/workspace/books/book-1.json", text.encode(JSON.stringify(colorBook)));
  vault.files.set(protectedColorPaths[0], source.slice());
  // This conformance slice treats the Markdown projection as opaque and verifies color never mutates it.
  vault.files.set(protectedColorPaths[1], text.encode("# Reading notes\nUser-authored content.\n"));
  vault.files.set(protectedColorPaths[2], text.encode(JSON.stringify(state)));
  const protectedBytes = new Map(protectedColorPaths.map((path) => [path, vault.files.get(path)!.slice()]));
  return { vault, store: new V3WorkspaceStore(vault), protectedBytes };
}

function createColorService(store: V3WorkspaceStore) {
  return createV3ReaderDataService({
    workspaceStore: store,
    publicationService: {} as PublicationService,
    now: () => colorUpdatedAt,
  });
}

function expectProtectedFilesUnchanged(vault: MemoryVault, before: ReadonlyMap<string, Uint8Array>) {
  for (const path of protectedColorPaths) expect(vault.files.get(path)).toEqual(before.get(path));
  const writesToProtectedFiles = vault.calls.filter((call) => protectedColorPaths.some((path) =>
    call === `create:${path}` || call === `write:${path}` || call === `delete:${path}`
    || call.startsWith(`rename:${path}->`) || call.endsWith(`->${path}`)));
  expect(writesToProtectedFiles).toEqual([]);
}

describe("Observed single-color replacement in the real V3 store", () => {
  const bookId = "123e4567-e89b-12d3-a456-426614174000";
  const otherBookId = "123e4567-e89b-12d3-a456-426614174001";
  const annotationId = "123e4567-e89b-12d3-a456-426614174002";
  const secondId = "123e4567-e89b-12d3-a456-426614174003";
  const activePath = `ob-ebook/workspace/books/${bookId}.json`;
  const otherPath = `ob-ebook/workspace/books/${otherBookId}.json`;
  const notePath = protectedColorPaths[1];
  const secondAnnotation = { ...untouchedAnnotation, annotationId: secondId };
  const baseline = { ...colorBook, bookId, annotations: [{ ...targetAnnotation, annotationId }, secondAnnotation] };

  async function fixture() {
    const vault = seeded(), store = new V3WorkspaceStore(vault);
    const unit = await patchSemanticBookNoteV3(null, bookId, marker.workspaceId, {
      bookId, annotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: book.createdAt, excerpt: "Selected", eol: "\n" },
    });
    if (!unit.ok || !unit.value.receipt.entryHash) throw new Error("unable to create a canonical fixture note");
    const second = await patchSemanticBookNoteV3(unit.value.bytes, bookId, marker.workspaceId, {
      bookId, annotationId: secondId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: book.createdAt, excerpt: "Other", eol: "\n" },
    });
    if (!second.ok || !second.value.receipt.entryHash) throw new Error("unable to append second canonical fixture unit");
    vault.files.set(activePath, text.encode(JSON.stringify(baseline)));
    vault.files.set(otherPath, text.encode(JSON.stringify({ ...book, bookId: otherBookId, note: { ...book.note, path: "notes/other.md" } })));
    vault.files.set(notePath, second.value.bytes.slice());
    vault.files.set(protectedColorPaths[0], source.slice());
    vault.files.set("ob-ebook/notes/other.md", text.encode("not part of this operation"));
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const service = createV3ReaderDataService({ vaultAdapter: vault, workspaceStore: store,
      bookNotes: createV3BookNotes({ vaultAdapter: vault, workspaceStore: store }),
      publicationService: {} as PublicationService, now: () => colorUpdatedAt });
    const projection = await service.queryBook!(bookId, context);
    if (!projection.ok || !projection.value.coverage) throw new Error("canonical fixture needs a verified projection");
    const entryHash = unit.value.receipt.entryHash;
    const command = { kind: "set-color", bookId, annotationId,
      payload: { expectedRevision: 0, color: "green", expectedBookHash: projection.value.coverage.bookHash, expectedEntryHash: entryHash } };
    vault.calls.length = 0;
    return { vault, store, service, command, entryHash, secondHash: second.value.receipt.entryHash, noteBytes: second.value.bytes };
  }

  it("completes via a buffered barrier with a verified receipt, no EPUB or other note reads, and no Markdown writes", async () => {
    const { vault, service, command, entryHash, noteBytes } = await fixture();
    const ticket = service.bufferMutation!(command, context);
    if (!ticket.ok) throw new Error(JSON.stringify(ticket.error));
    const flushed = service.flushPendingWrites!(context, bookId);
    const receipt = await ticket.value.completion;
    expect((await flushed).ok).toBe(true);
    if (!receipt.ok) throw new Error(JSON.stringify(receipt.error));
    const expected = { ...baseline, revision: 1, updatedAt: colorUpdatedAt,
      annotations: [{ ...baseline.annotations[0], color: "green", updatedAt: colorUpdatedAt }, secondAnnotation] };
    expect(receipt.value).toMatchObject({ kind: "color-updated", book: expected, bookId, annotationId,
      revision: 1, color: "green", entryHash, noteHash: await projectionNoteHash(noteBytes) });
    expect(validateDataOutcome(receipt.value)).toBeNull();
    expect(vault.files.get(activePath)).toEqual(text.encode(JSON.stringify(expected)));
    expect(vault.files.get(notePath)).toEqual(noteBytes);
    expect(vault.calls).not.toContain(`read:${otherPath}`);
    expect(vault.calls.filter(call => call.startsWith("list:"))).toEqual([]);
    expect(vault.calls.filter(call => call.startsWith("read:ob-ebook/library/") || call === "read:ob-ebook/notes/other.md")).toEqual([]);
    expect(vault.calls.filter(call => !call.startsWith("read:") && call.includes(notePath))).toEqual([]);
  });

  it("rejects incomplete proofs and the retired full-document color input", async () => {
    const { vault, service, command } = await fixture();
    const { expectedBookHash, expectedEntryHash, ...legacy } = command.payload;
    for (const payload of [{ ...legacy, expectedBookHash }, { ...legacy, expectedEntryHash },
      { ...legacy, expectedEntryHash, expectedDocument: baseline }]) {
      expect(await service.apply({ ...command, payload }, context)).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    }
    expect(vault.calls).toEqual([]);
  });

  it("rejects an import check returned for an unrelated operation before changing color", async () => {
    const { vault, store, service, command } = await fixture();
    const writer = vi.spyOn(store, "writeBookWithColorProof");
    const exists = vault.exists.bind(vault);
    vi.spyOn(vault, "exists").mockImplementation(path => exists(path, context));
    const before = [...vault.files];
    expect(await service.apply(command, { ...context, operationId: "different-color" })).toMatchObject({
      ok: false, error: { code: "partial", cause: { kind: "book-record-import-pending", bookId } },
    });
    expect(writer).not.toHaveBeenCalled();
    expect([...vault.files]).toEqual(before);
  });

  it.each([false, true])("forwards paired colors only across exact own Book lineage (external=%s)", async external => {
    const { vault, store, service, command, secondHash } = await fixture();
    const writer = vi.spyOn(store, "writeBookWithColorProof");
    if (external) {
      const read = store.readBook.bind(store);
      vi.spyOn(store, "readBook").mockImplementation(async (id, ctx) => {
        if (ctx.operationId === "second-color") {
          const current = JSON.parse(new TextDecoder().decode(vault.files.get(activePath)));
          vault.files.set(activePath, text.encode(JSON.stringify({ ...current, metadata: { ...current.metadata, title: "External change" } })));
        }
        return read(id, ctx);
      });
    }
    const first = service.bufferMutation!(command, context);
    const second = service.bufferMutation!({ ...command, annotationId: secondId,
      payload: { ...command.payload, color: "pink", expectedEntryHash: secondHash } }, { ...context, operationId: "second-color" });
    if (!first.ok || !second.ok) throw new Error("both colors must be admitted with their prior observation");
    const flushed = service.flushPendingWrites!(context, bookId);
    expect(await first.value.completion).toMatchObject({ ok: true, value: { kind: "color-updated", revision: 1 } });
    expect(await second.value.completion).toMatchObject(external ? { ok: false, error: { code: "conflict" } }
      : { ok: true, value: { kind: "color-updated", revision: 2, entryHash: secondHash } });
    expect((await flushed).ok).toBe(!external);
    expect(writer).toHaveBeenCalledTimes(external ? 1 : 2);
    const persisted = JSON.parse(new TextDecoder().decode(vault.files.get(activePath)));
    expect(persisted.annotations.map((item: { color: string }) => item.color)).toEqual(external ? ["green", "blue"] : ["green", "pink"]);
  });

  it("keeps responsibility when a custom guarded writer activates but returns an ordinary error", async () => {
    const { store, service, command } = await fixture();
    const guarded = store.writeBookWithColorProof.bind(store);
    vi.spyOn(store, "writeBookWithColorProof").mockImplementation(async (request, target, ctx) => {
      const result = await guarded(request, target, ctx);
      return result.ok ? errorResult(ctx.operationId, createDomainError("conflict")) : result;
    });
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(true);
  });

  it.each(["after backup", "after activation", "during retirement"])("returns current whole-note hash after a non-target edit %s", async phase => {
    const { vault, service, command, entryHash, noteBytes } = await fixture();
    const external = text.encode(new TextDecoder().decode(noteBytes).replace("> Other", "> External edit to another unit"));
    expect(external).not.toEqual(noteBytes);
    if (phase === "during retirement") {
      const remove: NonNullable<VaultAdapter["removeSettledWorkingCopy"]> = async (_request, ctx) => {
        vault.files.set(notePath, external);
        return errorResult(ctx.operationId, createDomainError("conflict"));
      };
      Object.assign(vault, { removeSettledWorkingCopy: remove });
    } else {
      const rename = vault.rename.bind(vault);
      vi.spyOn(vault, "rename").mockImplementation(async (from, next) => {
        const result = await rename(from, next);
        if (result.ok && (phase === "after backup" ? from === activePath : next === activePath)) vault.files.set(notePath, external);
        return result;
      });
    }
    expect(await service.apply(command, context)).toMatchObject({ ok: true, value: {
      kind: "color-updated", revision: 1, entryHash, noteHash: await projectionNoteHash(external),
    } });
    expect(vault.files.get(notePath)).toEqual(external);
  });

  it.each(["same-revision Book", "target hash", "authority slot tampering"])("rejects a changed %s without active Book mutation", async conflictKind => {
    const { vault, service, command, noteBytes } = await fixture();
    if (conflictKind === "same-revision Book") {
      vault.files.set(activePath, text.encode(JSON.stringify({ ...baseline, metadata: { ...baseline.metadata, title: "External change" } })));
    } else if (conflictKind === "target hash") {
      vault.files.set(notePath, text.encode(new TextDecoder().decode(noteBytes).replace("Selected", "External change")));
    } else {
      // A later Book declaration is not authority. Exercise the real conflict by
      // tampering the immutable reverse owner slot that the write gate reads.
      const [foreignOwnerSlot] = await bookNoteOwnershipFiles(marker.workspaceId, otherBookId, baseline.note.path);
      vault.files.set(`ob-ebook/${foreignOwnerSlot.path}`, foreignOwnerSlot.bytes);
    }
    const before = vault.files.get(activePath)!.slice();
    const noteBefore = vault.files.get(notePath)!.slice();
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: {
      code: conflictKind === "authority slot tampering" ? "security-rejected" : "conflict",
    } });
    expect(vault.files.get(activePath)).toEqual(before);
    expect(vault.files.get(notePath)).toEqual(noteBefore);
    expect(vault.calls.filter(call => call.startsWith(`rename:${activePath}->`) || call.endsWith(`->${activePath}`))).toEqual([]);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(false);
  });

  it("restores the exact Book when the target Markdown changes after backup but before activation", async () => {
    const { vault, service, command, noteBytes } = await fixture();
    const rename = vault.rename.bind(vault);
    const preimage = vault.files.get(activePath)?.slice();
    const external = text.encode(new TextDecoder().decode(noteBytes).replace("Selected", "External change"));
    vi.spyOn(vault, "rename").mockImplementation(async (from, next) => {
      const result = await rename(from, next);
      if (from === activePath && result.ok) vault.files.set(notePath, external);
      return result;
    });
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(activePath)).toEqual(preimage);
    expect(vault.files.get(notePath)).toEqual(external);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(false);
  });

  it("puts back the actual external Book bytes that arrived between the final guard and the backup move", async () => {
    const { vault, service, command, noteBytes } = await fixture();
    const external = text.encode(JSON.stringify({ ...baseline, metadata: { ...baseline.metadata, title: "Later external title" } }, null, 2));
    const rename = vault.rename.bind(vault);
    const moves = vi.spyOn(vault, "rename").mockImplementation((from, next) => {
      if (from === activePath && next.endsWith(".old")) vault.files.set(activePath, external);
      return rename(from, next);
    });
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(Array.from(vault.files.get(activePath)!)).toEqual(Array.from(external));
    expect(vault.files.get(notePath)).toEqual(noteBytes);
    const [[from, preimage], [restored, to]] = moves.mock.calls;
    expect(moves).toHaveBeenCalledTimes(2);
    expect([from, restored, to]).toEqual([activePath, preimage, activePath]);
    expect(preimage.endsWith(".json.old")).toBe(true);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(false);
  });

  it("keeps the original backup and rejects the buffered color when guarded retirement cannot prove its Markdown", async () => {
    const { vault, service, command, noteBytes } = await fixture();
    const originalBookBytes = vault.files.get(activePath)!.slice();
    const [byNote, byBook] = await bookNoteOwnershipFiles(marker.workspaceId, bookId, baseline.note.path);
    const external = text.encode(new TextDecoder().decode(noteBytes).replace("Selected", "External change"));
    const remove: NonNullable<VaultAdapter["removeSettledWorkingCopy"]> = async (request, ctx) => {
      expect(request.guards?.map(item => item.path)).toEqual(["ob-ebook/workspace/workspace.json", activePath,
        `ob-ebook/${byNote.path}`, `ob-ebook/${byBook.path}`, notePath]);
      vault.files.set(notePath, external);
      return errorResult(ctx.operationId, createDomainError("conflict"));
    };
    const removal = vi.fn(remove);
    Object.assign(vault, { removeSettledWorkingCopy: removal });
    const accepted = service.bufferMutation!(command, context);
    if (!accepted.ok) throw new Error(JSON.stringify(accepted.error));
    const flushing = service.flushPendingWrites!(context, bookId);
    const [result] = await Promise.all([accepted.value.completion, flushing]);
    expect(removal).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(activePath)))).toEqual({ ...baseline, revision: 1,
      updatedAt: colorUpdatedAt, annotations: [{ ...baseline.annotations[0], color: "green", updatedAt: colorUpdatedAt }, baseline.annotations[1]] });
    expect(vault.files.get(notePath)).toEqual(external);
    const backups = [...vault.files].filter(([path]) => path.endsWith(`${bookId}.json.old`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toEqual(originalBookBytes);
  });

  it.each(["foreign claim", "corrupt claim"])("retains the original backup when a %s appears after Book activation", async ownership => {
    const { vault, service, command, noteBytes } = await fixture();
    const originalBookBytes = vault.files.get(activePath)!.slice();
    const [targetOwnerSlot] = await bookNoteOwnershipFiles(marker.workspaceId, bookId, baseline.note.path);
    const [foreignOwnerSlot] = await bookNoteOwnershipFiles(marker.workspaceId, otherBookId, baseline.note.path);
    const ownerPath = `ob-ebook/${targetOwnerSlot.path}`;
    const targetOwnerBytes = vault.files.get(ownerPath)!.slice();
    const rename = vault.rename.bind(vault);
    vi.spyOn(vault, "rename").mockImplementation(async (from, next) => {
      const result = await rename(from, next);
      if (next === activePath && result.ok) {
        // Another Book declaration is not authority. Change the exact canonical reverse slot
        // after activation so the post-activation proof must fail and keep the .old preimage.
        vault.files.set(ownerPath, ownership === "foreign claim" ? foreignOwnerSlot.bytes : text.encode("corrupt owner slot"));
      }
      return result;
    });
    const result = await service.apply(command, context);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(notePath)).toEqual(noteBytes);
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(activePath))).annotations[0].color).toBe("green");
    expect(vault.files.get(ownerPath)).toEqual(ownership === "foreign claim" ? foreignOwnerSlot.bytes : text.encode("corrupt owner slot"));
    const backups = [...vault.files].filter(([path]) => path.endsWith(`${bookId}.json.old`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toEqual(originalBookBytes);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(true);
  });

  it("does not issue a success receipt when retirement finds a tampered authority slot", async () => {
    const { vault, store, service, command, noteBytes } = await fixture();
    const originalBookBytes = vault.files.get(activePath)!.slice();
    const [targetOwnerSlot] = await bookNoteOwnershipFiles(marker.workspaceId, bookId, baseline.note.path);
    const [foreignOwnerSlot] = await bookNoteOwnershipFiles(marker.workspaceId, otherBookId, baseline.note.path);
    const ownerPath = `ob-ebook/${targetOwnerSlot.path}`;
    const remove = vi.fn(async (_request, ctx: OperationContext) => okResult(ctx.operationId, {}));
    Object.assign(vault, { removeSettledWorkingCopy: remove });
    const read = vault.read.bind(vault);
    let tampered = false;
    vault.read = path => {
      const active = vault.files.get(activePath);
      if (!tampered && path === ownerPath && active && JSON.parse(new TextDecoder().decode(active)).revision === 1) {
        // Tamper only when the post-activation authority gate rereads the owner slot.
        tampered = true;
        vault.files.set(ownerPath, foreignOwnerSlot.bytes);
      }
      return read(path);
    };
    const result = await service.apply(command, context);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(tampered).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(vault.files.get(notePath)).toEqual(noteBytes);
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(activePath))).annotations[0].color).toBe("green");
    expect(vault.files.get(ownerPath)).toEqual(foreignOwnerSlot.bytes);
    const backups = [...vault.files].filter(([path]) => path.endsWith(`${bookId}.json.old`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toEqual(originalBookBytes);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(true);
  });

  it("does not issue a success receipt if target Markdown changes after Book activation", async () => {
    const { vault, service, command, noteBytes } = await fixture();
    const rename = vault.rename.bind(vault);
    const external = text.encode(new TextDecoder().decode(noteBytes).replace("Selected", "External change"));
    vi.spyOn(vault, "rename").mockImplementation(async (from, next) => {
      const result = await rename(from, next);
      if (next === activePath && result.ok) vault.files.set(notePath, external);
      return result;
    });
    expect(await service.apply(command, context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(notePath)).toEqual(external);
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(activePath))).revision).toBe(1);
    expect([...vault.files.keys()].some(path => path.endsWith(`${bookId}.json.old`))).toBe(true);
    expect(service.hasUnsettledBookResponsibility!(bookId)).toBe(true);
  });
});

const createState = { bookId: "book-1", precondition: { kind: "create" as const }, payload: state };
const createBook = { bookId: "book-1", precondition: { kind: "create" as const }, payload: book };

describe("G2 V3 paths and WorkspaceStore", () => {
  it("shares only undispatched library marker reads, leaving every Book and State independent", async () => {
    const vault = seeded(), store = new V3WorkspaceStore(vault);
    const markerPath = "ob-ebook/workspace/workspace.json";
    expect((await store.validateExistingWorkspace(context)).ok).toBe(true);
    const ids = ["first", "second", "third", "fourth"];
    for (const bookId of ids) {
      vault.files.set(`ob-ebook/workspace/books/${bookId}.json`, text.encode(JSON.stringify({ ...book, bookId })));
      vault.files.set(`ob-ebook/workspace/states/${bookId}.json`, text.encode(JSON.stringify({ ...state, bookId })));
    }
    vault.calls.length = 0;
    const results = await Promise.all(ids.flatMap(bookId => [
      store.readBook(bookId, { ...context, bookId, operationId: "book-" + bookId }),
      store.readState(bookId, { ...context, bookId, operationId: "state-" + bookId }),
    ]));
    expect(results.map(result => result.operationId)).toEqual(ids.flatMap(id => ["book-" + id, "state-" + id]));
    expect(results.map(result => result.ok && result.value.bookId)).toEqual(ids.flatMap(id => [id, id]));
    expect(vault.calls.filter(call => call === "read:" + markerPath)).toHaveLength(1);
    expect(vault.calls.filter(call => call.startsWith("read:"))).toHaveLength(9);

    vault.calls.length = 0;
    const request = { ...context, bookId: ids[0] };
    await Promise.all([store.readBook(ids[0], request), store.readBook(ids[0], { ...request, generation: 1 }),
      store.readBook(ids[0], { ...request, signal: new AbortController().signal })]);
    expect(vault.calls.filter(call => call === "read:" + markerPath)).toHaveLength(3);

    const read = vault.read.bind(vault);
    let release!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(vault, "read").mockImplementationOnce(async (path, ctx) => {
      const captured = await read(path, ctx);
      started(); await held; return captured;
    });
    const first = store.readBook(ids[0], request);
    await dispatched;
    vault.files.set(markerPath, text.encode(JSON.stringify({ ...marker, workspaceId: "changed" })));
    const later = store.readState(ids[0], request);
    release();
    expect((await first).ok).toBe(true);
    expect(await later).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });

  it("rejects traversal, absolute paths, unknown roots and invalid IDs", () => {
    for (const value of ["../library/a.epub", "/library/a.epub", "library/../x", "library//x", "library/\\x", "file:///x", "legacy/a", "workspace/../../x"]) {
      expect(v3VaultPath(value)).not.toEqual(expect.any(String));
    }
    expect(v3BookPath("../bad", "books")).not.toEqual(expect.any(String));
    expect(validateV3PhysicalPath("ob-ebook/workspace/../../secret")).not.toBeNull();
    expect(validateV3PhysicalPath("old-root/book.epub")).not.toBeNull();
    expect(v3VaultPath("library/a.epub")).toBe("ob-ebook/library/a.epub");
    expect(v3VaultPath("notes/a:bad.md")).not.toEqual(expect.any(String));
    expect(validateV3PhysicalPath("ob-ebook/library/a.pdf")).not.toBeNull();
  });

  it.each(["absent", "empty"])("initializes an %s root via staging and marker readback", async (start) => {
    const vault = new MemoryVault();
    if (start === "empty") vault.dirs.add("ob-ebook");
    const store = new V3WorkspaceStore(vault);
    const initialized = await store.validateOrInitialize(context);
    expect(initialized.ok).toBe(true);
    expect(vault.files.has("ob-ebook/workspace/workspace.json")).toBe(true);
    expect((await store.scanBookDocuments(context)).ok).toBe(true);
    expect([...vault.dirs].some((dir) => /^ob-ebook-staging-/.test(dir))).toBe(false);
    // Stable R/W/A stay in place; only the fixed formal roles move and marker is last.
    expect(vault.dirs.has("ob-ebook")).toBe(true);
    expect(vault.calls.filter(call => call.startsWith("rename:")).map(call => call.split("->")[1])).toEqual([
      "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace/books", "ob-ebook/workspace/states", "ob-ebook/workspace/workspace.json",
    ]);
    expect(vault.calls.some(call => /^rename:ob-ebook(?:\/workspace(?:\/artifacts)?)?->/.test(call))).toBe(false);
    expect(vault.calls.filter((call) => call.startsWith("cleanup:"))).toEqual([]);
  });

  it("leaves archive paths untouched when cleaning successful workspace activation", async () => {
    const vault = new MemoryVault();
    vault.dirs.add("ob-ebook-archive");
    vault.files.set("ob-ebook-archive/keep.epub", source.slice());
    expect((await new V3WorkspaceStore(vault).validateOrInitialize(context)).ok).toBe(true);
    expect(vault.dirs.has("ob-ebook-archive")).toBe(true);
    expect(vault.files.get("ob-ebook-archive/keep.epub")).toEqual(source);
  });

  it("reuses a valid marker without rewriting it; rejects unknown and invalid roots untouched", async () => {
    const vault = seeded();
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    expect(vault.calls.some((call) => call.startsWith("create:"))).toBe(false);
    for (const mutate of [(v: MemoryVault) => v.files.set("ob-ebook/unexpected", text.encode("x")),
      (v: MemoryVault) => v.files.set("ob-ebook/workspace/workspace.json", text.encode('{"schemaVersion":2}')),
      (v: MemoryVault) => { v.files.delete("ob-ebook/workspace/workspace.json"); v.files.set("ob-ebook/library/original.epub", source.slice()); }]) {
      const unknown = seeded(); mutate(unknown);
      const before = [...unknown.files].map(([path, bytes]) => [path, [...bytes]]);
      expect((await new V3WorkspaceStore(unknown).validateOrInitialize(context)).ok).toBe(false);
      expect([...unknown.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
      expect(unknown.calls.some((call) => call.startsWith("mkdir:"))).toBe(false);
    }
  });

  it("distinguishes a mismatched on-disk workspace marker from an in-memory identity pin", async () => {
    const pinnedVault = seeded(), pinned = new V3WorkspaceStore(pinnedVault);
    expect((await pinned.validateExistingWorkspace(context, marker.workspaceId)).ok).toBe(true);
    const callsBefore = pinnedVault.calls.length;
    const inMemoryPinMismatch = await pinned.validateExistingWorkspace(context, "other-workspace");
    expect(inMemoryPinMismatch).toMatchObject({ ok: false, error: {
      code: "security-rejected", message: "V3 workspace identity changed", cause: { kind: "workspace-identity-changed" },
    } });
    expect(pinnedVault.calls).toHaveLength(callsBefore);

    const markerMismatch = await new V3WorkspaceStore(seeded()).validateExistingWorkspace(context, "other-workspace");
    expect(markerMismatch).toMatchObject({ ok: false, error: {
      code: "security-rejected", message: "V3 workspace identity changed", cause: { kind: "workspace-marker-identity-mismatch" },
    } });
  });

  it("keeps marker readback failures in staging without activating a root", async () => {
    const vault = new MemoryVault();
    const store = new V3WorkspaceStore(vault);
    vault.fail = "read:ob-ebook-staging-"; // replaced by exact operation below
    const originalRead = vault.read.bind(vault);
    vault.read = (path) => path.includes("staging") ? Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: "readback" }))) : originalRead(path);
    expect((await store.validateOrInitialize(context)).ok).toBe(false);
    expect(vault.dirs.has("ob-ebook")).toBe(true);
    expect(vault.files.has("ob-ebook/workspace/workspace.json")).toBe(false);
    expect([...vault.dirs].some(isJsonStagingRoot)).toBe(true);
    expect(vault.calls.some(call => call.startsWith("rename:"))).toBe(false);
  });

  it("writes and scans only validated books, with independent states and source verification", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    await store.validateOrInitialize(context);
    expect((await store.writeBook(createBook, context)).ok).toBe(false);
    expect((await store.writeState(createState, context)).ok).toBe(true);
    const staged = await store.stageSource({
      source: { sourceId: "source-1", relativePath: "library/test--1.epub", format: "epub" },
      metadata: { title: "Test", authors: ["Author"], format: "epub" }, bytes: source,
    }, context);
    if (!staged.ok) throw new Error(JSON.stringify(staged.error));
    const sourceStage = (staged.value.cleanup as JsonObject).path;
    expect(typeof sourceStage).toBe("string"); expect(vault.dirs.has(sourceStage as string)).toBe(true);
    expect(staged.value).toEqual({ path: "library/test--1.epub", sha256: book.source.sha256, byteSize: 9,
      cleanup: { status: "retained", path: sourceStage, reason: "safe-cleanup-unavailable", diagnostic: {
        kind: "json-replacement", phase: "retirement", disposition: "retained", operationId: context.operationId,
        relativePath: sourceStage, reasonCode: "unsupported",
      } } });
    const created = await store.writeBook(createBook, context);
    expect(created.ok).toBe(true);
    expect((await store.readState("book-1", context)).ok).toBe(true);
    expect((await store.readBook("book-1", context)).ok).toBe(true);
    const scan = await store.scanBookDocuments(context);
    expect(scan.ok && scan.value).toEqual([{ bookId: "book-1", metadata: book.metadata }]);
    expect((await store.writeBook(createBook, context)).ok).toBe(false);
    const update = await store.writeState({ ...createState, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...state, revision: 1 } }, context);
    expect(update.ok).toBe(true);
    expect((await store.readState("book-1", context)).ok).toBe(true);
    // This legacy adapter lacks both retirement capabilities: retain skeletons and exact recovery
    // bytes, never interpret its recursive cleanup fake as evidence of production zero residue.
    expect(vault.dirs.has(`${sourceStage}/library`)).toBe(true);
    const retained = [...vault.files].filter(([path]) => path.startsWith("ob-ebook/workspace/artifacts/"));
    expect(retained).toHaveLength(0);
    expect(vault.calls.filter(call => call === "process:ob-ebook/workspace/states/book-1.json")).toHaveLength(1);
    expect(vault.calls.some(call => call.startsWith("cleanup:"))).toBe(false);
  });

  it("enforces tombstone lifecycle at the latest revision before staging an update", async () => {
    const vault = seeded();
    const store = new V3WorkspaceStore(vault);
    const active = "ob-ebook/workspace/books/book-1.json";
    vault.files.set(active, text.encode(JSON.stringify(book)));
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const annotation = {
      annotationId: "annotation-1", type: "highlight", color: "yellow",
      locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
      sectionPath: [], excerpt: "Selected", projectionState: "consistent",
      createdAt: book.createdAt, updatedAt: book.updatedAt,
    };
    const tombstone = {
      annotationId: "annotation-1", status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`,
      createdAt: book.createdAt,
    };
    const pending = { ...book, revision: 1, annotations: [annotation], tombstones: [tombstone] };
    const write = (payload: object, expectedRevision: number) => store.writeBook({
      bookId: book.bookId, precondition: { kind: "update", expectedRevision }, payload: payload as JsonObject,
      expectedDocument: JSON.parse(new TextDecoder().decode(vault.files.get(active)!)),
    }, context);
    expect(await write({ ...book, revision: 1, tombstones: [{ ...tombstone,
      status: "finalized", finalizedAt: "2026-09-23T00:00:01Z",
    }] }, 0)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect((await write(pending, 0)).ok).toBe(true);
    const pendingBytes = vault.files.get(active)?.slice();
    expect(await write({ ...pending, revision: 2, annotations: [{ ...annotation,
      locator: { kind: "pdf", page: 1 },
    }] }, 1)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.get(active)).toEqual(pendingBytes);
    const unsafePending = [
      { ...pending, revision: 2, annotations: [{ ...annotation, color: "green" }] },
      { ...pending, revision: 2, annotations: [{ ...annotation, locator: {
        kind: "epub-text", href: "different.xhtml", range: {}, quote: {},
      } }] },
      { ...pending, revision: 2, annotations: [{ ...annotation, excerpt: "Changed" }] },
      { ...pending, revision: 2, tombstones: [] },
      { ...pending, revision: 2, tombstones: [{ ...tombstone, expectedEntryHash: `sha256:${"b".repeat(64)}` }] },
      { ...pending, revision: 2, tombstones: [{ ...tombstone, createdAt: "2026-09-23T00:00:01Z" }] },
      { ...pending, revision: 2, annotations: [{ ...annotation, annotationId: "other" }], tombstones: [{ ...tombstone, annotationId: "other" }] },
    ];
    for (const candidate of unsafePending) {
      const stagedCount = vault.calls.filter((call) => call.startsWith("mkdir:ob-ebook-staging-")).length;
      expect(await write(candidate, 1)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(vault.files.get(active)).toEqual(pendingBytes);
      expect(vault.calls.filter((call) => call.startsWith("mkdir:ob-ebook-staging-")).length).toBe(stagedCount);
    }
    const finalized = { ...book, revision: 2, tombstones: [{ ...tombstone,
      status: "finalized", finalizedAt: "2026-09-23T00:00:01Z",
    }] };
    expect((await write(finalized, 1)).ok).toBe(true);
    const finalizedBytes = vault.files.get(active)?.slice();
    for (const candidate of [
      { ...book, revision: 3 },
      { ...pending, revision: 3 },
      { ...finalized, revision: 3, tombstones: [{ ...finalized.tombstones[0], finalizedAt: "2026-09-23T00:00:02Z" }] },
    ]) {
      expect(await write(candidate, 2)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(vault.files.get(active)).toEqual(finalizedBytes);
    }
    expect((await store.readBook(book.bookId, context)).ok).toBe(true);
  });

  it("omits invalid and mismatched books after startup conversion without changing their bytes", async () => {
    const vault = seeded();
    const diagnostic = vi.fn();
    const store = new V3WorkspaceStore(vault, diagnostic);
    // A damaged schema-1 inventory is no longer an admissible upgrade input;
    // validate an empty legacy root first, then exercise the tolerant read-only scanner.
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const invalidPath = "ob-ebook/workspace/books/other.json";
    const unknownPath = "ob-ebook/workspace/books/unknown.tmp";
    const validPath = "ob-ebook/workspace/books/book-1.json";
    const invalidBytes = text.encode(JSON.stringify(book));
    const unknownBytes = text.encode("unknown data");
    vault.files.set(invalidPath, invalidBytes.slice());
    vault.files.set(unknownPath, unknownBytes.slice());
    vault.files.set(validPath, text.encode(JSON.stringify(book)));
    vault.calls.length = 0;
    const scanned = await store.scanBookDocuments(context);
    expect(scanned.ok && scanned.value).toEqual([{ bookId: "book-1", metadata: book.metadata }]);
    expect(vault.files.get(invalidPath)).toEqual(invalidBytes);
    expect(vault.files.get(unknownPath)).toEqual(unknownBytes);
    expect(diagnostic).toHaveBeenCalledWith({ path: invalidPath, reason: "identity-mismatch" });
    expect(diagnostic).toHaveBeenCalledWith({ path: unknownPath, reason: "invalid-path" });
    expect(vault.calls.some((call) => call.startsWith("write:") || call.startsWith("delete:") || call.startsWith("create:"))).toBe(false);
  });

  it("keeps Vault I/O errors fatal while skipping malformed book JSON after conversion", async () => {
    const vault = seeded();
    const diagnostic = vi.fn();
    const store = new V3WorkspaceStore(vault, diagnostic);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    vault.files.set("ob-ebook/workspace/books/bad.json", text.encode("not-json"));
    vault.files.set("ob-ebook/workspace/books/book-1.json", text.encode(JSON.stringify(book)));
    expect((await store.scanBookDocuments(context)).ok).toBe(true);
    expect(diagnostic).toHaveBeenCalledWith({ path: "ob-ebook/workspace/books/bad.json", reason: "invalid-json" });
    vault.calls.length = 0;
    vault.fail = "read:ob-ebook/workspace/books/book-1.json";
    const scanned = await store.scanBookDocuments(context);
    expect(scanned.ok).toBe(false);
    if (!scanned.ok) expect(scanned.error.cause).toBe("read:ob-ebook/workspace/books/book-1.json");
  });

  it("never publishes a book on staged write or activation failure", async () => {
    for (const mode of ["stage-read", "activation"]) {
      const vault = seeded(); const store = new V3WorkspaceStore(vault);
      await store.validateOrInitialize(context);
      await store.writeState(createState, context);
      vault.files.set("ob-ebook/library/test--1.epub", source);
      if (mode === "stage-read") {
        const read = vault.read.bind(vault);
        vault.read = (path) => path.includes("staging") ? Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: mode }))) : read(path);
      } else {
        const rename = vault.rename.bind(vault);
        vault.rename = (path, next) => next === "ob-ebook/workspace/books/book-1.json" ? Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: mode }))) : rename(path, next);
      }
      expect((await store.writeBook(createBook, context)).ok).toBe(false);
      const scanned = await store.scanBookDocuments(context);
      expect(scanned.ok && scanned.value).toEqual([]);
      expect([...vault.files.keys()].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-") && path.endsWith("book-1.json"))).toBe(true);
    }
  });

  it("keeps a failed source stage outside the active library", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    await store.validateOrInitialize(context);
    const read = vault.read.bind(vault);
    vault.read = (path) => path.includes("staging") ? Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: "injected readback" }))) : read(path);
    const result = await store.stageSource({
      source: { sourceId: "source-1", relativePath: "library/test--1.epub", format: "epub" },
      metadata: { title: "Test", authors: ["Author"], format: "epub" }, bytes: source,
    }, context);
    expect(result.ok).toBe(false);
    expect(vault.files.has("ob-ebook/library/test--1.epub")).toBe(false);
    expect((await store.scanBookDocuments(context)).ok).toBe(true);
    expect([...vault.files.keys()].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-"))).toBe(true);
  });

  it("does not skip the original library listing's disappearing destination entry during duplicate verification", async () => {
    const vault = seeded(), store = new V3WorkspaceStore(vault);
    expect(await store.validateOrInitialize(context)).toMatchObject({ ok: true });
    const relativePath = "library/disappearing.epub", physical = `ob-ebook/${relativePath}`;
    const list = vault.list.bind(vault);
    vi.spyOn(vault, "list").mockImplementation(path => path === "ob-ebook/library"
      ? Promise.resolve(okResult(context.operationId, [{ kind: "file", path: physical }])) : list(path));
    const read = vi.spyOn(vault, "read");
    vault.calls.length = 0;
    expect(await store.stageSource({ source: { sourceId: "source-1", relativePath, format: "epub" }, metadata: {
      title: "Test", authors: ["Author"], format: "epub",
    }, bytes: source, duplicateDecision: "separate-copy" }, context)).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(vault.calls).toContain(`exists:${physical}`);
    expect(read).toHaveBeenCalledWith(physical, expect.objectContaining({ operationId: context.operationId }));
    expect(vault.calls.some(call => /^(mkdir|create|rename|write|delete|cleanup):/.test(call))).toBe(false);
    expect(vault.files.has(physical)).toBe(false);
  });

  it("retains source staging without letting unavailable cleanup fail a verified source", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    await store.validateOrInitialize(context);
    const cleanup = vi.spyOn(vault, "cleanupTemporaryRoot").mockImplementation((path) =>
      Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: path }))));
    const result = await store.stageSource({ source: { sourceId: "source-1", relativePath: "library/test--1.epub", format: "epub" },
      metadata: { title: "Test", authors: ["Author"], format: "epub" }, bytes: source }, context);
    expect(result).toMatchObject({ ok: true, value: { cleanup: { status: "retained", reason: "safe-cleanup-unavailable" } } });
    expect(vault.files.has("ob-ebook/library/test--1.epub")).toBe(true);
    expect([...vault.dirs].some((dir) => dir.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-"))).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("rejects duplicate source SHA and retains unproved active state and backup on readback failure", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    await store.validateOrInitialize(context);
    vault.files.set("ob-ebook/library/existing.epub", source);
    const importInput = { source: { sourceId: "source-1", relativePath: "library/test--1.epub", format: "epub" as const },
      metadata: { title: "Test", authors: ["Author"], format: "epub" as const }, bytes: source };
    const duplicate = await store.stageSource(importInput, context);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error.code).toBe("conflict");
    expect(vault.files.has("ob-ebook/library/test--1.epub")).toBe(false);
    const confirmed = await store.stageSource({ ...importInput, duplicateDecision: "separate-copy" }, context);
    expect(confirmed).toMatchObject({ ok: true, value: { path: "library/test--1.epub", sha256: book.source.sha256 } });
    await store.writeState(createState, context);
    vault.files.set("ob-ebook/workspace/books/book-1.json", text.encode(JSON.stringify(book)));
    const active = "ob-ebook/workspace/states/book-1.json";
    const read = vault.read.bind(vault);
    vault.read = (path) => path === active && JSON.parse(new TextDecoder().decode(vault.files.get(active))).revision === 1
      ? Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: "active readback" }))) : read(path);
    const update = await store.writeState({ ...createState, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...state, revision: 1 } }, context);
    expect(update.ok).toBe(false);
    expect(update).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(JSON.parse(new TextDecoder().decode(vault.files.get(active)))?.revision).toBe(1);
    const backups = [...vault.files.keys()].filter(path => path.endsWith(".old"));
    expect(backups).toHaveLength(0); // Ordinary SDK state update has no independently durable preimage.
    expect(vault.calls.filter(call => call === `process:${active}`)).toHaveLength(1);
    expect(vault.calls.some((call) => call.startsWith(`rename:${active}->`) && !call.endsWith(".old"))).toBe(false);
  });

  it("rejects unsafe IDs and missing source bytes before any host calls", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    expect((await store.readBook("../escape", context)).ok).toBe(false);
    expect((await store.writeBook({ ...createBook, bookId: "../escape" }, context)).ok).toBe(false);
    expect(vault.calls).toEqual([]);
    const stage = await store.stageSource({ source: { sourceId: "s1", relativePath: "library/a.epub", format: "epub" }, metadata: { title: "T", authors: [], format: "epub" } }, context);
    expect(stage.ok).toBe(false);
    if (!stage.ok) expect(stage.error.code).toBe("invalid-input");
    expect(vault.calls).toEqual([]);
  });
});

describe("G3 schema-1 Workspace BookNotes authority upgrade", () => {
  const markerPath = "ob-ebook/workspace/workspace.json";
  const canonicalPath = (id: string) => `ob-ebook/workspace/books/${id}.json`;
  const otherBook = { ...book, bookId: "book-2", metadata: { ...book.metadata, title: "Other" },
    source: { ...book.source, path: "library/other.epub" }, note: { ...book.note, path: "notes/other.md" } };
  const noteBytes = text.encode("# preserved user note\nDo not rewrite this during ownership admission.\n");

  it("converts valid legacy Books into exact bidirectional claims and keeps the valid access window point-scoped", async () => {
    const vault = seeded();
    const targetBytes = text.encode(JSON.stringify(book)), otherBytes = text.encode(JSON.stringify(otherBook));
    vault.files.set(canonicalPath(book.bookId), targetBytes.slice());
    vault.files.set(canonicalPath(otherBook.bookId), otherBytes.slice());
    vault.files.set("ob-ebook/notes/test--1.md", noteBytes.slice());
    vault.files.set("ob-ebook/notes/other.md", noteBytes.slice());
    const store = new V3WorkspaceStore(vault);
    const promoted = await store.validateOrInitialize(context);
    expect(promoted).toMatchObject({ ok: true, value: { schemaVersion: 2, workspaceId: marker.workspaceId } });
    const targetClaims = await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path);
    const otherClaims = await bookNoteOwnershipFiles(marker.workspaceId, otherBook.bookId, otherBook.note.path);
    for (const claim of [...targetClaims, ...otherClaims]) {
      expect(vault.files.get(`ob-ebook/${claim.path}`)).toEqual(claim.bytes);
    }
    expect(vault.files.get(canonicalPath(book.bookId))).toEqual(targetBytes);
    expect(vault.files.get(canonicalPath(otherBook.bookId))).toEqual(otherBytes);
    expect(vault.files.get("ob-ebook/notes/test--1.md")).toEqual(noteBytes);
    expect(vault.files.get("ob-ebook/notes/other.md")).toEqual(noteBytes);

    // A restarted schema-2 reader must use the exact Book + two ownership slots,
    // not list directories or inspect another Book in the successful query window.
    const reopened = new V3WorkspaceStore(vault);
    expect((await reopened.validateExistingWorkspace(context)).ok).toBe(true);
    vault.calls.length = 0;
    expect(await reopened.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: true, value: {
      bookId: book.bookId, workspaceId: marker.workspaceId, notePath: "ob-ebook/notes/test--1.md",
    } });
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    expect(vault.calls).not.toContain(`read:${canonicalPath(otherBook.bookId)}`);
    expect(vault.calls).toEqual(expect.arrayContaining([
      `read:${markerPath}`, `read:${canonicalPath(book.bookId)}`,
      ...targetClaims.map(claim => `read:ob-ebook/${claim.path}`),
    ]));
  });

  it.each(["duplicate note ownership", "damaged BookDocument"]) ("does not upgrade legacy workspaces with %s", async issue => {
    const vault = seeded();
    const markerBytes = vault.files.get(markerPath)!.slice();
    const targetBytes = text.encode(JSON.stringify(book));
    vault.files.set(canonicalPath(book.bookId), targetBytes.slice());
    vault.files.set("ob-ebook/notes/test--1.md", noteBytes.slice());
    if (issue === "duplicate note ownership") {
      const duplicate = { ...otherBook, note: { ...otherBook.note, path: "notes/TEST--1.md" } };
      vault.files.set(canonicalPath(duplicate.bookId), text.encode(JSON.stringify(duplicate)));
    } else {
      vault.files.set("ob-ebook/workspace/books/broken.json", text.encode("{damaged JSON"));
    }
    const before = new Map([...vault.files].map(([path, bytes]) => [path, bytes.slice()]));
    const result = await new V3WorkspaceStore(vault).validateOrInitialize(context);
    expect(result.ok).toBe(false);
    if (issue === "duplicate note ownership") expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(markerPath)).toEqual(markerBytes);
    expect(vault.files).toEqual(before);
    expect(vault.calls.some(call => call === `process:${markerPath}`)).toBe(false);
    expect([...vault.files.keys()].some(path => /\.(?:note-owner|note-book)$/.test(path))).toBe(false);
  });

  it("resumes an interrupted conversion without changing Book or Markdown bytes", async () => {
    const vault = seeded();
    const targetBytes = text.encode(JSON.stringify(book));
    vault.files.set(canonicalPath(book.bookId), targetBytes.slice());
    vault.files.set("ob-ebook/notes/test--1.md", noteBytes.slice());
    const [byNote, byBook] = await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path);
    vault.fail = `create:ob-ebook/${byBook.path}`;
    const first = await new V3WorkspaceStore(vault).validateOrInitialize(context);
    expect(first.ok).toBe(false);
    expect(vault.files.get(markerPath)).toEqual(text.encode(JSON.stringify(marker)));
    expect(vault.files.get(`ob-ebook/${byNote.path}`)).toEqual(byNote.bytes);
    expect(vault.files.has(`ob-ebook/${byBook.path}`)).toBe(false);
    expect(vault.files.get(canonicalPath(book.bookId))).toEqual(targetBytes);
    expect(vault.files.get("ob-ebook/notes/test--1.md")).toEqual(noteBytes);

    vault.fail = undefined;
    const resumed = await new V3WorkspaceStore(vault).validateOrInitialize(context);
    expect(resumed).toMatchObject({ ok: true, value: { schemaVersion: 2, workspaceId: marker.workspaceId } });
    expect(vault.files.get(`ob-ebook/${byNote.path}`)).toEqual(byNote.bytes);
    expect(vault.files.get(`ob-ebook/${byBook.path}`)).toEqual(byBook.bytes);
    expect(vault.files.get(canonicalPath(book.bookId))).toEqual(targetBytes);
    expect(vault.files.get("ob-ebook/notes/test--1.md")).toEqual(noteBytes);
  });

  it("requires a cold unscoped client for schema-1 conversion and rejects unknown marker versions untouched", async () => {
    const legacy = seeded();
    legacy.files.set(canonicalPath(book.bookId), text.encode(JSON.stringify(book)));
    const markerBytes = legacy.files.get(markerPath)!.slice();
    const oldClient = await new V3WorkspaceStore(legacy).validateExistingWorkspace({ ...context, bookId: book.bookId });
    expect(oldClient).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(legacy.files.get(markerPath)).toEqual(markerBytes);
    const claims = await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path);
    expect(claims.every(claim => !legacy.files.has(`ob-ebook/${claim.path}`))).toBe(true);

    const unknown = seeded();
    const unknownMarker = { ...marker, schemaVersion: 3 };
    unknown.files.set(markerPath, text.encode(JSON.stringify(unknownMarker)));
    unknown.files.set(canonicalPath(book.bookId), text.encode(JSON.stringify(book)));
    const before = new Map([...unknown.files].map(([path, bytes]) => [path, bytes.slice()]));
    expect((await new V3WorkspaceStore(unknown).validateOrInitialize(context)).ok).toBe(false);
    expect(unknown.files).toEqual(before);
    expect(unknown.calls.some(call => call === `process:${markerPath}`)).toBe(false);
    expect(claims.every(claim => !unknown.files.has(`ob-ebook/${claim.path}`))).toBe(true);
  });

  it("does not transfer a Book's note authority through a Book.note.path update", async () => {
    const vault = seeded();
    const targetBytes = text.encode(JSON.stringify(book)), otherBytes = text.encode(JSON.stringify(otherBook));
    vault.files.set(canonicalPath(book.bookId), targetBytes.slice());
    vault.files.set(canonicalPath(otherBook.bookId), otherBytes.slice());
    vault.files.set("ob-ebook/notes/test--1.md", noteBytes.slice());
    vault.files.set("ob-ebook/notes/other.md", noteBytes.slice());
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const targetClaims = await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path);
    const otherClaims = await bookNoteOwnershipFiles(marker.workspaceId, otherBook.bookId, otherBook.note.path);
    const moved = { ...book, revision: 1, updatedAt: colorUpdatedAt, note: { ...book.note, path: otherBook.note.path } };
    vault.calls.length = 0;
    expect(await store.writeBook({ bookId: book.bookId, precondition: { kind: "update", expectedRevision: 0 },
      expectedDocument: book, payload: moved }, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.files.get(canonicalPath(book.bookId))).toEqual(targetBytes);
    expect(vault.files.get(canonicalPath(otherBook.bookId))).toEqual(otherBytes);
    expect(vault.files.get("ob-ebook/notes/test--1.md")).toEqual(noteBytes);
    expect(vault.files.get("ob-ebook/notes/other.md")).toEqual(noteBytes);
    for (const claim of [...targetClaims, ...otherClaims]) expect(vault.files.get(`ob-ebook/${claim.path}`)).toEqual(claim.bytes);
    expect(vault.calls.some(call => call.startsWith(`rename:${canonicalPath(book.bookId)}->`) || call.endsWith(`->${canonicalPath(book.bookId)}`))).toBe(false);
  });

  it.each(["missing", "tampered"]) ("rejects Book writes when the %s authority slot is unavailable and preserves the note", async fault => {
    const vault = seeded();
    const targetBytes = text.encode(JSON.stringify(book));
    vault.files.set(canonicalPath(book.bookId), targetBytes.slice());
    vault.files.set("ob-ebook/notes/test--1.md", noteBytes.slice());
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const [byNote] = await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path);
    const ownershipPath = `ob-ebook/${byNote.path}`;
    const authorityBytes = vault.files.get(ownershipPath)!.slice();
    if (fault === "missing") vault.files.delete(ownershipPath);
    else vault.files.set(ownershipPath, text.encode("forged ownership record"));
    const beforeNote = vault.files.get("ob-ebook/notes/test--1.md")!.slice();
    const update = { ...book, revision: 1, updatedAt: colorUpdatedAt, metadata: { ...book.metadata, title: "Updated" } };
    vault.calls.length = 0;
    expect(await store.writeBook({ bookId: book.bookId, precondition: { kind: "update", expectedRevision: 0 },
      expectedDocument: book, payload: update }, context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.files.get(canonicalPath(book.bookId))).toEqual(targetBytes);
    expect(vault.files.get("ob-ebook/notes/test--1.md")).toEqual(beforeNote);
    expect(vault.files.get(ownershipPath)).toEqual(fault === "missing" ? undefined : text.encode("forged ownership record"));
    expect(vault.calls.some(call => call.startsWith(`rename:${canonicalPath(book.bookId)}->`) || call.endsWith(`->${canonicalPath(book.bookId)}`))).toBe(false);
    expect(authorityBytes).toEqual((await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path))[0].bytes);
  });
});

describe("G3 read-only BookNotes binding capability", () => {
  const bookPath = (id: string) => `ob-ebook/workspace/books/${id}.json`;
  const otherBook = { ...book, bookId: "book-2", source: { ...book.source, path: "library/other.epub" },
    note: { ...book.note, path: "notes/other.md" } };

  it("uses fresh marker and point authority without reading source, notes, or creating files", async () => {
    const vault = seeded();
    vault.files.set(bookPath(book.bookId), text.encode(JSON.stringify(book)));
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    vault.calls.splice(0);
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toEqual(okResult(context.operationId, {
      bookId: book.bookId, workspaceId: marker.workspaceId, notePath: "ob-ebook/notes/test--1.md",
    }));
    expect(vault.calls.some((call) => /^(?:mkdir|create|write|rename|delete|cleanup):/.test(call))).toBe(false);
    expect(vault.calls.some((call) => call.startsWith("read:ob-ebook/library/") || call.startsWith("read:ob-ebook/notes/"))).toBe(false);
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    vault.files.set("ob-ebook/workspace/workspace.json", text.encode(JSON.stringify({ ...marker, schemaVersion: 2, workspaceId: "other-workspace" })));
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });

  it("does not derive target authority from another Book declaration or a tolerant scan", async () => {
    const vault = seeded();
    vault.files.set(bookPath(book.bookId), text.encode(JSON.stringify(book)));
    const store = new V3WorkspaceStore(vault, () => undefined);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);

    // A later canonical declaration cannot seize a note whose schema-2 slots belong to book-1.
    vault.files.set(bookPath(otherBook.bookId), text.encode(JSON.stringify({ ...otherBook, note: book.note })));
    vault.calls.length = 0;
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: true, value: {
      bookId: book.bookId, workspaceId: marker.workspaceId, notePath: "ob-ebook/notes/test--1.md",
    } });
    expect(vault.calls.some(call => call.startsWith(`read:${bookPath(otherBook.bookId)}`))).toBe(false);
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    vault.calls.length = 0;
    expect(await store.readBookNoteBinding(otherBook.bookId, { ...context, bookId: otherBook.bookId }))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);

    vault.files.set(bookPath(otherBook.bookId), text.encode("invalid JSON"));
    expect((await store.scanBookDocuments(context)).ok).toBe(true);
    vault.calls.length = 0;
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: true });
    expect(vault.calls.some(call => call.startsWith(`read:${bookPath(otherBook.bookId)}`))).toBe(false);
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    vault.files.set("ob-ebook/unexpected", text.encode("unknown root member"));
    vault.calls.length = 0;
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: true });
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    expect(await store.validateExistingWorkspace(context)).toMatchObject({ ok: false });
  });

  it("keeps a point authority lookup independent of duplicate directory listings and unrelated Books", async () => {
    const vault = seeded();
    vault.files.set(bookPath(book.bookId), text.encode(JSON.stringify(book)));
    vault.files.set(bookPath(otherBook.bookId), text.encode(JSON.stringify(otherBook)));
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    vault.calls.length = 0;
    const list = vault.list.bind(vault);
    vault.list = async (path) => {
      const result = await list(path);
      return path === "ob-ebook" && result.ok ? okResult(context.operationId, [result.value[0], result.value[0], result.value[2]]) : result;
    };
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: book.bookId })).toMatchObject({ ok: true });
    expect(vault.calls.some(call => call.startsWith("list:"))).toBe(false);
    expect(vault.calls.some(call => call.startsWith(`read:${bookPath(otherBook.bookId)}`))).toBe(false);
  });

  it("never initializes a query and rejects bad scopes/cancellation before Vault access", async () => {
    const vault = new MemoryVault();
    const store = new V3WorkspaceStore(vault);
    expect(await store.readBookNoteBinding(book.bookId, context)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await store.readBookNoteBinding(book.bookId, { ...context, bookId: "another-book" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    const controller = new AbortController(); controller.abort();
    expect(await store.readBookNoteBinding(book.bookId, { ...context, signal: controller.signal })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.calls).toEqual([]);
  });
});

describe("G3 set-color against V3WorkspaceStore", () => {
  it("updates only the target annotation with a revision precondition and verified readback", async () => {
    const { vault, store, protectedBytes } = seededColorWorkspace();
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const writeBook = vi.spyOn(store, "writeBook");
    const begin = vi.spyOn(store, "beginBookWorkingCopyScope");
    const service = createColorService(store);
    const expectedBook = {
      ...colorBook,
      revision: 1,
      updatedAt: colorUpdatedAt,
      annotations: [
        { ...targetAnnotation, color: "green", updatedAt: colorUpdatedAt },
        untouchedAnnotation,
      ],
    };

    expect(await service.apply({
      kind: "set-color", bookId: book.bookId, annotationId: targetAnnotation.annotationId,
      payload: { color: "green", expectedRevision: 0 },
    }, context)).toMatchObject({ ok: true, value: {
      kind: "color-updated", bookId: book.bookId, annotationId: targetAnnotation.annotationId,
      revision: 1, color: "green",
    } });
    expect(writeBook).toHaveBeenCalledTimes(1);
    expect(writeBook.mock.calls[0][0].precondition).toEqual({ kind: "update", expectedRevision: 0 });
    expect(writeBook.mock.calls[0][0].payload).toEqual(expectedBook);
    const issued = begin.mock.results[0].value?.context;
    expect(issued).toEqual({ ...context, bookId: book.bookId });
    expect(writeBook.mock.calls[0][1]).toBe(issued);
    expect(writeBook.mock.calls[0][1].signal).toBe(context.signal);
    const readback = await store.readBook(book.bookId, context);
    if (!readback.ok) throw new Error(JSON.stringify(readback.error));
    expect(readback.value).toEqual(expectedBook);
    expectProtectedFilesUnchanged(vault, protectedBytes);
  });

  it("commits set-color through the active V3 reader session", async () => {
    const { vault, store, protectedBytes } = seededColorWorkspace();
    const sessionContext: OperationContext = {
      operationId: "g3-session-color", generation: 0, signal: new AbortController().signal,
    };
    // Schema-1 conversion is startup-scoped; the validated session may proceed only afterward.
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    expect((await store.validateOrInitialize(sessionContext)).ok).toBe(true);

    const handle: PublicationHandle = {
      metadata: () => ({ title: "Test", authors: ["Author"], format: "epub" }),
      navigation: () => ({ entries: [] }),
      search: async () => okResult(sessionContext.operationId, []),
      captureLocator: async () => okResult(sessionContext.operationId, { kind: "epub-text", payload: {} }),
      resolveLocator: async () => okResult(sessionContext.operationId, { status: "exact", payload: {} }),
      close: async () => okResult(sessionContext.operationId, undefined),
    };
    const publicationService: PublicationService = {
      inspect: async () => okResult(sessionContext.operationId, handle.metadata()),
      open: async () => okResult(sessionContext.operationId, handle),
    };
    const session = new V3ReaderSession({
      publicationService,
      readerDataService: createColorService(store),
    });

    const loaded = await session.load(book.bookId, sessionContext);
    expect(loaded).toMatchObject({ ok: true, value: { bookId: book.bookId, data: colorBook } });
    expect(session.currentBookId).toBe(book.bookId);

    const committed: G3ColorUpdatedOutcome = {
      kind: "color-updated", bookId: book.bookId,
      annotationId: targetAnnotation.annotationId, revision: 1, color: "green",
    };
    const result = await session.apply({
      kind: "set-color", bookId: book.bookId, annotationId: targetAnnotation.annotationId,
      payload: { color: "green", expectedRevision: 0 },
    }, sessionContext);
    expect(result).toEqual(okResult(sessionContext.operationId, { ...committed,
      cleanupWarning: createDomainError("partial", { message: "Knowledge was saved; JSON working copies were retained" }),
    }));

    const persisted = await store.readBook(book.bookId, sessionContext);
    if (!persisted.ok) throw new Error(JSON.stringify(persisted.error));
    expect(persisted.value).toEqual({
      ...colorBook,
      revision: 1,
      updatedAt: colorUpdatedAt,
      annotations: [
        { ...targetAnnotation, color: "green", updatedAt: colorUpdatedAt },
        untouchedAnnotation,
      ],
    });
    expectProtectedFilesUnchanged(vault, protectedBytes);
    expect((await session.dispose(sessionContext)).ok).toBe(true);
  });

  it("returns a stale revision conflict without creating staging data", async () => {
    const { vault, store, protectedBytes } = seededColorWorkspace();
    const currentBook = { ...colorBook, revision: 1 };
    const activeBookPath = "ob-ebook/workspace/books/book-1.json";
    vault.files.set(activeBookPath, text.encode(JSON.stringify(currentBook)));
    const activeBytes = vault.files.get(activeBookPath)?.slice();
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const writeBook = vi.spyOn(store, "writeBook");
    const service = createColorService(store);

    expect(await service.apply({
      kind: "set-color", bookId: book.bookId, annotationId: targetAnnotation.annotationId,
      payload: { color: "green", expectedRevision: 0 },
    }, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(writeBook).not.toHaveBeenCalled();
    expect(vault.files.get(activeBookPath)).toEqual(activeBytes);
    expect(vault.calls.filter((call) => call.startsWith("mkdir:ob-ebook-staging-"))).toHaveLength(0);
    expect([...vault.dirs].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-"))).toBe(false);
    expect([...vault.files.keys()].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-"))).toBe(false);
    expectProtectedFilesUnchanged(vault, protectedBytes);
  });

  it("keeps the prior BookDocument and protected files after activation failure", async () => {
    const { vault, store, protectedBytes } = seededColorWorkspace();
    const activeBookPath = "ob-ebook/workspace/books/book-1.json";
    const activeBytes = vault.files.get(activeBookPath)?.slice();
    expect((await store.validateOrInitialize(context)).ok).toBe(true);
    const writeBook = vi.spyOn(store, "writeBook");
    const rename = vault.rename.bind(vault);
    let failActivation = true;
    vault.rename = (path, next) => {
      if (next === activeBookPath && failActivation) {
        failActivation = false;
        return Promise.resolve(errorResult(context.operationId, createDomainError("failed", { cause: "activation" })));
      }
      return rename(path, next);
    };
    const service = createColorService(store);

    // A dispatched native rename may mutate before reporting failure. The BookDocument guard now
    // reports partial even when independently verified restoration succeeds; it retains staging evidence.
    expect(await service.apply({
      kind: "set-color", bookId: book.bookId, annotationId: targetAnnotation.annotationId,
      payload: { color: "green", expectedRevision: 0 },
    }, context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(writeBook).toHaveBeenCalledTimes(1);
    expect(writeBook.mock.calls[0][0].precondition).toEqual({ kind: "update", expectedRevision: 0 });
    expect(vault.files.get(activeBookPath)).toEqual(activeBytes);
    const readback = await store.readBook(book.bookId, context);
    if (!readback.ok) throw new Error(JSON.stringify(readback.error));
    expect(readback.value).toEqual(colorBook);
    expectProtectedFilesUnchanged(vault, protectedBytes);
  });
});


describe("CORE validation-only workspace recovery", () => {
  it("recovers delayed marker without writes and never initializes empty/missing retry root", async () => {
    const vault = seeded(); vault.files.delete("ob-ebook/workspace/workspace.json"); vault.files.set("ob-ebook/library/original.epub", source.slice()); const store = new V3WorkspaceStore(vault);
    expect((await store.validateOrInitialize(context)).ok).toBe(false);
    vault.files.set("ob-ebook/workspace/workspace.json", text.encode(JSON.stringify(marker))); vault.calls.splice(0);
    expect(await store.validateWorkspace(context, marker.workspaceId)).toMatchObject({ ok: true, value: { workspaceId: marker.workspaceId } });
    expect(vault.calls.some((call) => /^(mkdir|create|write|rename|cleanup|delete):/.test(call))).toBe(false);
    for (const empty of [true, false]) {
      const other = new MemoryVault(); if (empty) other.dirs.add("ob-ebook");
      expect((await new V3WorkspaceStore(other).validateWorkspace(context)).ok).toBe(false);
      expect(other.files.size).toBe(0); expect(other.calls.some((call) => /^(mkdir|create|write|rename|cleanup|delete):/.test(call))).toBe(false);
    }
  });
  it("pins known workspace identity on readonly retry", async () => {
    const vault = seeded(); const store = new V3WorkspaceStore(vault);
    expect(await store.validateWorkspace(context, "other-workspace")).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls.some((call) => /^(mkdir|create|write|rename|cleanup|delete):/.test(call))).toBe(false);
  });
});


describe("CORE folder-aware initialization races", () => {
  it("preserves arrivals between empty-list and reserve rename, without activation or trash", async () => {
    const vault = new MemoryVault(); vault.dirs.add("ob-ebook"); vault.dirs.add("ob-ebook/library"); const rename = vault.rename.bind(vault); let reservedRoot = "";
    vault.rename = async (path, next) => {
      if (path === "ob-ebook/library") { vault.files.set("ob-ebook/library/foreign.epub", text.encode("foreign bytes")); reservedRoot = next; }
      return rename(path, next);
    };
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(`${reservedRoot}/foreign.epub`)).toEqual(text.encode("foreign bytes"));
    expect(vault.dirs.has("ob-ebook")).toBe(true); expect(vault.calls.some((call) => call.startsWith("cleanup:"))).toBe(false);
    expect(vault.calls.filter(call => call.startsWith("rename:"))).toHaveLength(1);
    expect([...vault.files.keys()].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-") && path.endsWith("workspace.json"))).toBe(true);
  });
  it.each(["missing-marker", "wrong-id", "throw-after-rename"])("retains activated root and typed intended identity on %s", async (fault) => {
    const vault = new MemoryVault(); const rename = vault.rename.bind(vault); let intendedId = "";
    vault.rename = async (path, next) => {
      if (next === "ob-ebook/workspace/workspace.json") intendedId = JSON.parse(new TextDecoder().decode(vault.files.get(path)!)).workspaceId;
      const result = await rename(path, next);
      if (next === "ob-ebook/workspace/workspace.json" && result.ok) {
        vault.files.set("ob-ebook/library/foreign.epub", text.encode("arrived after activation"));
        if (fault === "missing-marker") vault.files.delete("ob-ebook/workspace/workspace.json");
        if (fault === "wrong-id") vault.files.set("ob-ebook/workspace/workspace.json", text.encode(JSON.stringify({ ...marker, workspaceId: "foreign-workspace" })));
        if (fault === "throw-after-rename") throw new Error("host stream interrupted after rename");
      }
      return result;
    };
    const store = new V3WorkspaceStore(vault); const result = await store.validateOrInitialize(context);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } }); if (result.ok) throw new Error("expected partial");
    expect(workspaceActivationFailureDetail(result.error)).toMatchObject({ kind: "workspace-activation-incomplete", expectedWorkspaceId: intendedId });
    expect(vault.files.get("ob-ebook/library/foreign.epub")).toEqual(text.encode("arrived after activation"));
    expect(vault.dirs.has("ob-ebook")).toBe(true); expect(vault.calls.some((call) => call.startsWith("rename:ob-ebook->") || call.startsWith("cleanup:"))).toBe(false);
    if (fault === "missing-marker") {
      vault.files.set("ob-ebook/workspace/workspace.json", text.encode(JSON.stringify({ ...marker, workspaceId: intendedId })));
      // An externally restored marker does not discharge the original pending bootstrap intent.
      expect((await store.validateExistingWorkspace(context, intendedId)).ok).toBe(false);
    } else if (fault === "wrong-id") expect((await store.validateExistingWorkspace(context)).ok).toBe(false);
  });
  it("does not trash a generated staging name that reappears after activation", async () => {
    const vault = new MemoryVault(); const rename = vault.rename.bind(vault); let stage = "";
    vault.rename = async (path, next) => {
      const result = await rename(path, next);
      if (next === "ob-ebook/workspace/workspace.json" && result.ok) { stage = path.slice(0, -"/workspace/workspace.json".length); vault.dirs.add(stage); vault.files.set(`${stage}/foreign.bin`, text.encode("foreign stage")); }
      return result;
    };
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get(`${stage}/foreign.bin`)).toEqual(text.encode("foreign stage")); expect(vault.dirs.has("ob-ebook")).toBe(true);
    expect(vault.calls.some((call) => call.startsWith("cleanup:"))).toBe(false);
  });
  it("rejects occupied activation destination and preserves both roots", async () => {
    const vault = new MemoryVault(); const rename = vault.rename.bind(vault);
    vault.rename = async (path, next) => {
      if (next === "ob-ebook/library") { vault.dirs.add("ob-ebook/library"); vault.files.set("ob-ebook/library/foreign.epub", text.encode("occupied target")); }
      return rename(path, next);
    };
    expect(await new V3WorkspaceStore(vault).validateOrInitialize(context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.get("ob-ebook/library/foreign.epub")).toEqual(text.encode("occupied target"));
    expect([...vault.files.keys()].some((path) => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-staging-") && path.endsWith("workspace.json"))).toBe(true);
    expect(vault.calls.some((call) => call.startsWith("cleanup:"))).toBe(false);
  });
});
