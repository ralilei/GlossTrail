import { describe, expect, it, vi } from "vitest";
import {
  createDomainError, errorResult, okResult, validateEpubTextLocator, type DomainError, type JsonObject, type OperationContext, type Result, type LocatorResolution,
} from "../src/data/contracts";
import type { ExistingMarkdownActivationReceipt, WorkingCopyRetirement, VaultAdapter, VaultChange, VaultEntry } from "../src/data/adapter-contracts";
import type { CreateMarkdownUnitCommand, MarkdownPatchCommand, WorkspaceStore } from "../src/data/reader-data-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createV3BookNotes, type V3BookNotesDiagnostic } from "../src/data/book-notes-adapter-v3";
import { patchSemanticBookNoteV3, parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { bookNoteOwnershipFiles, bookNoteOwnershipKey } from "../src/data/book-note-ownership";
import { readBookNoteOwnershipFiles } from "../src/data/book-note-authority";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT, artifactRootForPath, isJsonStagingRoot, validateV3PhysicalPath } from "../src/data/v3-paths";
import { projectionBookHash, projectionNoteHash } from "../src/data/projection-coverage-v1";

const bookId = "12345678-1234-4234-8234-123456789abc";
const otherBookId = "22345678-1234-4234-8234-123456789abc";
const annotationId = "11111111-1234-4234-8234-123456789abc";
const otherAnnotationId = "22222222-1234-4234-8234-123456789abc";
const workspaceId = "workspace-notes-test";
const timestamp = "2026-10-02T00:00:00.000Z";
const notePath = `${V3_ROOT}/notes/user-chosen-name.md`;
const otherNotePath = `${V3_ROOT}/notes/another-book.md`;
const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
const otherBookPath = `${V3_ROOT}/workspace/books/${otherBookId}.json`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (text: string) => encoder.encode(text);
const context = (controller = new AbortController()): OperationContext => ({ operationId: "notes-adapter-test", bookId, generation: 3, signal: controller.signal });
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId, createdAt: timestamp };
const annotation = {
  annotationId, type: "highlight", color: "yellow",
  locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
  sectionPath: ["Chapter"], excerpt: "Excerpt", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp,
};
const book = {
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: "Display title is not the note filename", authors: ["Author"], format: "epub" },
  source: { path: "library/original.epub", sha256: "a".repeat(64), byteSize: 4 },
  note: { path: "notes/user-chosen-name.md", format: "reading-notes-v3" },
  annotations: [annotation], createdAt: timestamp, updatedAt: timestamp,
};
const otherBook = { ...book, bookId: otherBookId, note: { ...book.note, path: "notes/another-book.md" }, annotations: [] };
const forwardClaimPath = `${V3_ROOT}/workspace/books/${bookId}.note-book`;
const ownedEmpty = (id = bookId) => bytes(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${id}\r\n---\r\n`);
const createCommand = (id = annotationId, owner = bookId): MarkdownPatchCommand => ({
  bookId: owner, annotationId: id, precondition: { kind: "create" },
  payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "Excerpt", noteMarkdown: "Original note\r\n", eol: "\r\n" },
});
const updateCommand = (hash: string, operation = "set-note"): MarkdownPatchCommand => ({
  bookId, annotationId, precondition: { kind: "update", expectedEntryHash: hash },
  payload: operation === "set-note" ? { operation, noteMarkdown: "**Exact**\r\n用户笔记\r" } : { operation },
});

interface Call {
  method: string;
  path: string;
  next?: string;
  context: OperationContext;
}
type Hook = (call: Call, phase: "before" | "after") => void | DomainError | Promise<void | DomainError>;

/** Models native occupied-destination rejection and exposes races before and after dispatched mutations. */
class NativeMemoryVault implements VaultAdapter {
  readonly files = new Map<string, Uint8Array>();
  readonly identities = new Map<string, { path: string; deleted: boolean }>();
  fileIdentity(path: string) {
    if (!this.files.has(path)) return undefined;
    if (!this.identities.has(path)) this.identities.set(path, { path, deleted: false });
    return this.identities.get(path)!;
  }
  readonly dirs = new Set<string>();
  readonly calls: Call[] = [];
  readonly listeners = new Set<(change: VaultChange) => void>();
  readonly savedListeners: Array<(change: VaultChange) => void> = [];
  hook?: Hook;
  aliasReads = false;
  attaches = 0;
  detaches = 0;

  private async run<T>(call: Call, action: () => Result<T>): Promise<Result<T>> {
    this.calls.push(call);
    const badPath = validateV3PhysicalPath(call.path) ?? (call.next ? validateV3PhysicalPath(call.next) : null);
    if (badPath) return errorResult(call.context.operationId, badPath);
    if (call.context.signal.aborted) return errorResult(call.context.operationId, createDomainError("cancelled"));
    const before = await this.hook?.(call, "before");
    if (before) return errorResult(call.context.operationId, before);
    const result = action();
    if (call.method === "activate" && !result.ok) return result;
    try {
      const after = await this.hook?.(call, "after");
      if (after && call.method === "activate" && result.ok) return errorResult(call.context.operationId, createDomainError("partial", {
        message: "activation returned an error after commit", cause: { cause: after, verifiedCommitted: true },
      }));
      return after ? errorResult(call.context.operationId, after) : result;
    } catch (cause) {
      if (call.method === "activate" && result.ok) return errorResult(call.context.operationId, createDomainError("partial", {
        message: "activation threw after commit", cause: { cause, verifiedCommitted: true },
      }));
      throw cause;
    }
  }
  exists(path: string, ctx: OperationContext) {
    return this.run<boolean>({ method: "exists", path, context: ctx }, () => okResult(ctx.operationId, this.files.has(path) || this.dirs.has(path)));
  }
  list(path: string, ctx: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run<readonly VaultEntry[]>({ method: "list", path, context: ctx }, () => {
      if (!this.dirs.has(path)) return errorResult(ctx.operationId, createDomainError("missing"));
      const direct = (entry: string) => entry.startsWith(`${path}/`) && !entry.slice(path.length + 1).includes("/");
      return okResult(ctx.operationId, [
        ...[...this.dirs].filter(direct).map((entry): VaultEntry => ({ path: entry, kind: "folder" })),
        ...[...this.files.keys()].filter(direct).map((entry): VaultEntry => ({ path: entry, kind: "file" })),
      ]);
    });
  }
  listJsonStagingRoots(ctx: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "json-roots", path: "ob-ebook", context: ctx }, () => okResult(ctx.operationId,
      [...this.dirs].filter(isJsonStagingRoot).map((path): VaultEntry => ({ path, kind: "folder" }))));
  }
  mkdir(path: string, ctx: OperationContext, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "mkdir", path, context: ctx }, () => {
      if (isCurrent && !isCurrent()) return errorResult(ctx.operationId, createDomainError("stale"));
      if (path.startsWith(`${V3_ARTIFACTS}/`)) for (const parent of [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS]) this.dirs.add(parent);
      this.dirs.add(path); return okResult(ctx.operationId, {});
    });
  }
  read(path: string, ctx: OperationContext) {
    return this.run<Uint8Array>({ method: "read", path, context: ctx }, () => {
      const value = this.files.get(path);
      return value ? okResult(ctx.operationId, this.aliasReads ? value : Uint8Array.from(value))
        : errorResult(ctx.operationId, createDomainError("missing"));
    });
  }
  create(path: string, value: Uint8Array, ctx: OperationContext, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "create", path, context: ctx }, () => {
      if (isCurrent && !isCurrent()) return errorResult(ctx.operationId, createDomainError("stale"));
      if (this.files.has(path) || this.dirs.has(path)) return errorResult(ctx.operationId, createDomainError("conflict"));
      if (!this.dirs.has(path.slice(0, path.lastIndexOf("/")))) return errorResult(ctx.operationId, createDomainError("missing"));
      this.files.set(path, Uint8Array.from(value)); this.emit({ kind: "create", path });
      return okResult(ctx.operationId, {});
    });
  }
  write(path: string, value: Uint8Array, ctx: OperationContext) {
    return this.run({ method: "write", path, context: ctx }, () => {
      this.files.set(path, Uint8Array.from(value)); this.emit({ kind: "modify", path }); return okResult(ctx.operationId, {});
    });
  }
  activateExistingMarkdownIfUnchanged(path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, ctx: OperationContext, isCurrent?: () => boolean): Promise<Result<ExistingMarkdownActivationReceipt>> {
    const expected = Uint8Array.from(expectedRaw); const proposed = Uint8Array.from(proposedRaw); ctx = { ...ctx };
    const identity = this.fileIdentity(path);
    return this.run<ExistingMarkdownActivationReceipt>({ method: "activate", path, context: ctx }, () => {
      if (isCurrent && !isCurrent()) return errorResult(ctx.operationId, createDomainError("stale"));
      const current = this.files.get(path);
      if (!identity || identity !== this.fileIdentity(path) || !current || current.length !== expected.length
        || current.some((byte, index) => byte !== expected[index])) return errorResult(ctx.operationId, createDomainError("conflict"));
      this.files.set(path, proposed); this.emit({ kind: "modify", path });
      return okResult(ctx.operationId, { path, activation: "applied" });
    });
  }
  captureWorkspaceMarker() {
    const identity = this.fileIdentity(V3_MARKER);
    return () => !!identity && identity === this.fileIdentity(V3_MARKER);
  }
  rename(path: string, next: string, ctx: OperationContext, _onlyCreatedCandidate?: true, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "rename", path, next, context: ctx }, () => {
      if (isCurrent && !isCurrent()) return errorResult(ctx.operationId, createDomainError("stale"));
      if (this.files.has(next) || this.dirs.has(next)) return errorResult(ctx.operationId, createDomainError("conflict"));
      const value = this.files.get(path);
      if (!value) return errorResult(ctx.operationId, createDomainError("missing"));
      if (!this.dirs.has(next.slice(0, next.lastIndexOf("/")))) return errorResult(ctx.operationId, createDomainError("missing"));
      const identity = this.fileIdentity(path);
      this.files.delete(path); this.files.set(next, value);
      this.identities.delete(path);
      if (identity) { identity.path = next; this.identities.set(next, identity); }
      this.emit({ kind: "rename", path: next, previousPath: path });
      return okResult(ctx.operationId, {});
    });
  }
  delete(path: string, ctx: OperationContext) {
    return this.run({ method: "delete", path, context: ctx }, () => {
      const identity = this.fileIdentity(path);
      if (identity) identity.deleted = true;
      this.identities.delete(path);
      this.files.delete(path); this.emit({ kind: "delete", path }); return okResult(ctx.operationId, {});
    });
  }
  /** This fixture has synchronous exclusive map ownership; production SDKs do not inherit it. */
  retireWorkingCopy(request: WorkingCopyRetirement, ctx: OperationContext, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "cleanup", path: request.root, context: ctx }, () => {
      if (isCurrent && !isCurrent()) return errorResult(ctx.operationId, createDomainError("stale"));
      const files = [...this.files.keys()].filter(path => path.startsWith(`${request.root}/`));
      const dirs = [...this.dirs].filter(path => path === request.root || path.startsWith(`${request.root}/`));
      const exact = (actual: readonly string[], expected: readonly string[]) => actual.length === expected.length && expected.every(path => actual.includes(path));
      if (!exact(files, request.files.map(file => file.path)) || !exact(dirs, request.directories)
        || [...request.files, ...(request.guards ?? [])].some(file => {
          const actual = this.files.get(file.path);
          return !actual || actual.length !== file.expectedRaw.length || actual.some((byte, index) => byte !== file.expectedRaw[index]);
        })) return errorResult(ctx.operationId, createDomainError("conflict"));
      for (const file of request.files) this.files.delete(file.path);
      for (const path of [...request.directories].sort((a, b) => b.length - a.length)) this.dirs.delete(path);
      return okResult(ctx.operationId, {});
    });
  }
  cleanupTemporaryRoot(path: string, ctx: OperationContext) {
    return this.run<JsonObject>({ method: "cleanup", path, context: ctx }, () => {
      if (!isJsonStagingRoot(path)) return errorResult(ctx.operationId, createDomainError("security-rejected"));
      for (const member of [...this.files.keys()]) if (member.startsWith(`${path}/`)) {
        const identity = this.identities.get(member);
        if (identity) identity.deleted = true;
        this.identities.delete(member); this.files.delete(member);
      }
      for (const member of [...this.dirs]) if (member === path || member.startsWith(`${path}/`)) this.dirs.delete(member);
      return okResult(ctx.operationId, {});
    });
  }
  subscribe(listener: (change: VaultChange) => void) {
    this.attaches++; this.listeners.add(listener); this.savedListeners.push(listener);
    let live = true;
    return () => { if (live) { live = false; this.detaches++; this.listeners.delete(listener); } };
  }
  emit(change: VaultChange) { for (const listener of [...this.listeners]) listener(change); }
}

function seededVault() {
  const vault = new NativeMemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const path of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${path}`);
  vault.files.set(V3_MARKER, bytes(JSON.stringify(marker)));
  vault.files.set(bookPath, bytes(JSON.stringify(book)));
  vault.files.set(`${V3_ROOT}/library/original.epub`, bytes("EPUB"));
  vault.files.set(`${V3_ROOT}/workspace/states/${bookId}.json`, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  return vault;
}
async function fixture(raw: Uint8Array | null = null) {
  const vault = seededVault();
  vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1" })));
  for (const claim of await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path)) vault.files.set(`${V3_ROOT}/${claim.path}`, claim.bytes);
  if (raw !== null) vault.files.set(notePath, Uint8Array.from(raw));
  const store = new V3WorkspaceStore(vault, () => undefined);
  const initialized = await store.validateOrInitialize(context());
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  vault.calls.splice(0);
  const diagnostics: V3BookNotesDiagnostic[] = [];
  const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store, onDiagnostic: (value) => diagnostics.push(value) });
  return { vault, store, notes, diagnostics };
}
async function noteFixture() {
  const built = await patchSemanticBookNoteV3(ownedEmpty(), bookId, workspaceId, createCommand());
  if (!built.ok) throw new Error(built.reason);
  const free = bytes("\r\n# 我的自由内容\r\n\r\n```text\r\nDo not rewrite me.\r\n```\r\n");
  const raw = new Uint8Array(built.value.bytes.length + free.length);
  raw.set(built.value.bytes); raw.set(free, built.value.bytes.length);
  return { ...await fixture(raw), original: raw, hash: built.value.receipt.entryHash!, free };
}
function expectBytes(actual: Uint8Array | undefined, expected: Uint8Array) {
  expect(actual === undefined ? undefined : Array.from(actual)).toEqual(Array.from(expected));
}
function protectedSnapshots(vault: NativeMemoryVault) {
  return new Map([...vault.files].filter(([path]) => path !== notePath && !isJsonStagingRoot(artifactRootForPath(path))).map(([path, value]) => [path, Uint8Array.from(value)]));
}
function expectProtected(vault: NativeMemoryVault, snapshot: Map<string, Uint8Array>) {
  for (const [path, value] of snapshot) expectBytes(vault.files.get(path), value);
  expect(vault.calls.filter((call) => ["create", "write", "delete", "rename"].includes(call.method)
    && (snapshot.has(call.path) || (call.next !== undefined && snapshot.has(call.next))))).toEqual([]);
  expect(vault.calls.filter((call) => call.method === "read" && call.path.startsWith(`${V3_ROOT}/library/`))).toEqual([]);
}
function stageFiles(vault: NativeMemoryVault) { return [...vault.files.keys()].filter((path) => isJsonStagingRoot(artifactRootForPath(path))); }
function failure(message: string) { return createDomainError("failed", { message }); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function settle() {
  // Authority-only work drains here; hash-backed refreshes must wait for their observable callback.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("standalone V3 BookNotes read authority", () => {
  it("reuses only exact JSON validation and rechecks same-length, same-revision external edits", async () => {
    const { store, vault } = await noteFixture();
    const large = { ...book, metadata: { ...book.metadata, title: "book ".repeat(1500) } };
    const original = bytes(JSON.stringify(large));
    vault.files.set(bookPath, original);
    const first = await store.readBook(bookId, context());
    if (!first.ok) throw new Error(first.error.message);
    (first.value.metadata as { title: string }).title = "caller changed its own copy";
    expect(await store.readBook(bookId, context())).toMatchObject({ ok: true, value: large });
    expect(await store.readBookNoteBinding(bookId, context())).toMatchObject({ ok: true });
    const changed = { ...large, metadata: { ...large.metadata, title: "text ".repeat(1500) } };
    vault.files.set(bookPath, bytes(JSON.stringify(changed)));
    expect(await store.readBook(bookId, context())).toMatchObject({ ok: true, value: changed });
    const invalid = bytes(JSON.stringify({ ...changed, annotations: [{ ...annotation, color: "purple" }] }));
    expect(invalid).toHaveLength(original.length);
    vault.files.set(bookPath, invalid);
    expect(await store.readBook(bookId, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await store.readBookNoteBinding(bookId, context())).toMatchObject({ ok: false });
    vault.files.set(bookPath, original);
    expect(await store.readBook(bookId, context())).toMatchObject({ ok: true, value: large });
  });

  it.each([false, true])("checks the Result operation before a late abort and stops at the first claim (foreign=%s)", async foreign => {
    const vault = new NativeMemoryVault();
    const claims = await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path);
    const controller = new AbortController(), operation = context(controller);
    const read = vi.spyOn(vault, "read").mockImplementationOnce(async (_path, ctx) => {
      controller.abort();
      return errorResult(foreign ? "unrelated-observation" : ctx.operationId, createDomainError("missing"));
    });
    expect(await readBookNoteOwnershipFiles(vault, claims, operation)).toMatchObject({
      ok: false, operationId: operation.operationId,
      error: foreign ? { code: "security-rejected", message: "Invalid BookNotes ownership observation" } : { code: "cancelled" },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(`${V3_ROOT}/${claims[0].path}`, operation);
    expect(vault.calls).toEqual([]);
  });

  it("does not accept a non-byte ownership readback even when its indexed values match", async () => {
    const vault = new NativeMemoryVault();
    const claims = await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path);
    const operation = context();
    const impostor = { ...claims[0].bytes, length: claims[0].bytes.length };
    const read = vi.spyOn(vault, "read").mockResolvedValueOnce(okResult(operation.operationId, impostor as unknown as Uint8Array));
    await expect(readBookNoteOwnershipFiles(vault, claims, operation)).rejects.toBeInstanceOf(TypeError);
    expect(read).toHaveBeenCalledExactlyOnceWith(`${V3_ROOT}/${claims[0].path}`, operation);
  });

  it("uses the authoritative note path, never creates on missing load, and accepts owned empty units", async () => {
    const { vault, notes } = await fixture();
    expect(validateBookDocumentV3(book).ok).toBe(true);
    const snapshot = protectedSnapshots(vault);
    expect(await notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
    expect(vault.files.has(notePath)).toBe(false);
    vault.files.set(notePath, ownedEmpty());
    expect(await notes.load(bookId, context())).toMatchObject({ ok: true, value: { bookId, units: [] } });
    expectProtected(vault, snapshot);
  });

  it.each(["empty", "unknown-kind", "unknown-version", "extra-frontmatter", "foreign-book", "invalid-utf8"])("refuses existing %s bytes without replacing them", async (mode) => {
    const text = decoder.decode(ownedEmpty());
    const raw = mode === "empty" ? new Uint8Array() : mode === "invalid-utf8" ? new Uint8Array([255])
      : bytes(mode === "unknown-kind" ? text.replace("ob-ebook-markdown-book-note", "other")
        : mode === "unknown-version" ? text.replace("schemaVersion: 1", "schemaVersion: 99")
          : mode === "extra-frontmatter" ? text.replace("bookId:", "unknown: value\r\nbookId:")
            : text.replace(bookId, otherBookId));
    const { vault, notes } = await fixture(raw);
    expect((await notes.load(bookId, context())).ok).toBe(false);
    expect((await notes.patch(createCommand(), context())).ok).toBe(false);
    expectBytes(vault.files.get(notePath), raw);
    expect(stageFiles(vault)).toEqual([]);
  });

  it("fails closed for absent capability, unvalidated root, malformed context, noncanonical IDs and scope mismatch", async () => {
    const vault = seededVault();
    const unvalidated = createV3BookNotes({ vaultAdapter: vault, workspaceStore: new V3WorkspaceStore(vault) });
    expect(await unvalidated.load(bookId, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    const unavailable = createV3BookNotes({ vaultAdapter: vault, workspaceStore: {} as WorkspaceStore });
    expect(await unavailable.load(bookId, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    const { notes, vault: active } = await fixture();
    for (const id of ["book-1", bookId.toUpperCase(), "../notes", ""]) expect((await notes.load(id, context())).ok).toBe(false);
    expect(await notes.load(bookId, { ...context(), bookId: otherBookId })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await notes.load(bookId, { ...context(), generation: -1 })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(active.calls).toEqual([]);
  });

  it.each(["duplicate-owner", "invalid-owner", "unsafe-reference", "marker-change", "missing-claim"])("rejects %s without initialization or source reads", async (mode) => {
    const { vault, notes } = await fixture(ownedEmpty());
    if (mode === "duplicate-owner") vault.files.set(forwardClaimPath, bytes(JSON.stringify(otherBook)));
    if (mode === "invalid-owner") vault.files.set(forwardClaimPath, bytes("invalid JSON"));
    if (mode === "unsafe-reference") vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/../escape.md" } })));
    if (mode === "marker-change") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "different-workspace" })));
    if (mode === "missing-claim") vault.files.delete(forwardClaimPath);
    const before = [...vault.files].map(([path, value]) => [path, Array.from(value)]);
    expect((await notes.load(bookId, context())).ok).toBe(false);
    expect((await notes.patch(createCommand(), context())).ok).toBe(false);
    expect([...vault.files].map(([path, value]) => [path, Array.from(value)])).toEqual(before);
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it.each(["marker", "path", "bytes"])("rejects an observed %s change during load instead of returning a stale aggregate", async (mode) => {
    const { notes, vault } = await noteFixture();
    let changed = false;
    vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "read" || call.path !== notePath || changed) return;
      changed = true;
      if (mode === "marker") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "changed-during-load" })));
      if (mode === "path") vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/changed-during-load.md" } })));
      if (mode === "bytes") vault.files.set(notePath, bytes("external changed note"));
    };
    expect((await notes.load(bookId, context())).ok).toBe(false);
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("returns structured results for thrown reads and invalid binding DTOs", async () => {
    const { vault, notes, store } = await fixture(ownedEmpty());
    vault.hook = (call) => { if (call.method === "read" && call.path === notePath) throw new Error("read threw"); };
    expect(await notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "failed" } });
    vi.spyOn(store, "readBookNoteBinding").mockResolvedValue(okResult("bad-binding", { bookId, workspaceId, notePath: "ob-ebook/notes/../x.md" }));
    expect(await notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });
});

describe("V3 mutation read cost", () => {
  it("drops the reusable parse when a committed edit grows beyond the mutation budget", async () => {
    const { notes, hash, vault } = await noteFixture();
    const ctx = context();
    const end = notes.beginMutation!(bookId, ctx);
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect((await notes.loadForMutation!(bookId, ctx)).ok).toBe(true);
      const noteMarkdown = "a".repeat(1024 * 1024) + "\r\n";
      const result = await notes.patch({
        ...updateCommand(hash), payload: { operation: "set-note", noteMarkdown },
      }, ctx);
      if (!result.ok) throw Error(result.error.message);
      expect(vault.files.get(notePath)!.byteLength).toBeGreaterThan(noteMarkdown.length);
      for (let i = 0; i < 2; i++) {
        digest.mockClear();
        const actual = await notes.loadForMutation!(bookId, ctx);
        expect(actual.ok && actual.value.units[0].noteMarkdown?.startsWith(noteMarkdown)).toBe(true);
        expect(digest.mock.calls.some(([, input]) => input.byteLength >= noteMarkdown.length)).toBe(true);
      }
    } finally { digest.mockRestore(); end(); }
  });

  it.each([false, true])("uses only two ownership samples per refresh and checks live Markdown (edit=%s)", async edit => {
    const { notes, vault, original, store } = await noteFixture();
    const listener = vi.fn();
    const lookup = vi.spyOn(store, "readBookNoteBinding");
    const off = notes.subscribe(bookId, listener);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    await lookup.mock.results[0].value;
    await settle();
    try {
      vault.calls.length = 0;
      let changed = false;
      vault.hook = (call, phase) => {
        if (edit && !changed && phase === "after" && call.method === "read" && call.path === notePath) {
          changed = true;
          vault.files.set(notePath, bytes(decoder.decode(original).replace("Original note", "External note")));
        }
      };
      vault.emit({ kind: "modify", path: notePath });
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      expect(listener.mock.calls[0][0].payload).toMatchObject(edit
        ? { kind: "diagnostic", code: "conflict" } : { kind: "refreshed", coverage: expect.any(Object) });
      const reads = vault.calls.filter(call => call.method === "read").map(call => call.path);
      expect(reads.filter(path => path === notePath)).toHaveLength(2);
      expect(reads.filter(path => path === forwardClaimPath)).toHaveLength(4);
    } finally { off(); }
  });

  it("uses both verified paired Book samples for watched coverage and detects an edit between them", async () => {
    const f = await noteFixture();
    const off = f.notes.subscribe(bookId, vi.fn());
    await settle();
    try {
      const observed = async () => {
        f.vault.calls.length = 0;
        const result = await f.notes.load(bookId, context());
        if (!result.ok) throw Error(result.error.message);
        const reads = f.vault.calls.filter(call => call.method === "read").map(call => call.path);
        return { aggregate: result.value, reads };
      };
      const cold = await observed(), warm = await observed();
      expect(warm.aggregate).toEqual(cold.aggregate);
      expect(warm.aggregate.coverage).toBeDefined();
      expect(warm.reads.length).toBeLessThan(cold.reads.length);
      expect(warm.reads.filter(path => path === notePath)).toHaveLength(2);
      expect(warm.reads.filter(path => path === forwardClaimPath)).toHaveLength(4);
      let changed = false;
      f.vault.hook = (call, phase) => {
        if (!changed && phase === "after" && call.method === "read" && call.path === notePath) {
          changed = true;
          f.vault.files.set(notePath, bytes(decoder.decode(f.original).replace("Original note", "External note")));
        }
      };
      expect(await f.notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect((await observed()).aggregate.units[0].noteMarkdown).toContain("External note");
      f.vault.files.delete(notePath);
      expect(await f.notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "missing" } });
    } finally { off(); }
  });

  it("shares a paired parse only for identical active bytes while rereading ownership and returning isolated units", async () => {
    const { vault, notes, original } = await noteFixture();
    const operation = context();
    const end = notes.beginMutation!(bookId, operation);
    try {
      const load = () => notes.loadForMutation!(bookId, operation);
      const first = await load();
      if (!first.ok) throw Error(first.error.message);
      const expected = structuredClone(first.value);
      (first.value.units[0] as { noteMarkdown: string }).noteMarkdown = "caller edit";
      vault.calls.length = 0;
      expect(await load()).toMatchObject({ ok: true, value: expected });
      expect(vault.calls.filter(c => c.method === "read" && c.path === notePath)).toHaveLength(2);
      expect(vault.calls.filter(c => c.method === "read" && c.path === forwardClaimPath)).toHaveLength(4);
      const edited = bytes(decoder.decode(original).replace("Original note", "External note"));
      expect(edited.length).toBe(original.length);
      vault.files.set(notePath, edited);
      const changed = await load();
      expect(changed.ok && changed.value.units[0].noteMarkdown).toContain("External note");
      vault.files.delete(forwardClaimPath);
      expect(await load()).toMatchObject({ ok: false });
    } finally { end(); }
  });

  it("omits unused coverage reads while preserving fresh ownership gates and exact note units", async () => {
    const { notes, vault } = await noteFixture(); vault.calls.splice(0);
    const display = await notes.load(bookId, context());
    const displayReads = vault.calls.filter(call => call.method === "read" && call.path === bookPath).length;
    vault.calls.splice(0);
    const mutation = await notes.loadForMutation!(bookId, context());
    const mutationReads = vault.calls.filter(call => call.method === "read" && call.path === bookPath).length;
    expect(display.ok && display.value.coverage).toBeDefined(); expect(mutation.ok && mutation.value.coverage).toBeUndefined();
    expect(display.ok && display.value.units).toEqual(mutation.ok && mutation.value.units);
    expect(displayReads - mutationReads).toBe(2);
    // Both gates read the authoritative record; neither lists the collection.
    expect(vault.calls.filter(call => call.method === "read" && call.path === forwardClaimPath).length).toBeGreaterThanOrEqual(2);
    expect(vault.calls.filter(call => call.method === "list" && call.path === `${V3_ROOT}/workspace/books`)).toHaveLength(0);
    expect(vault.calls.some(call => ["create", "rename", "activate", "cleanup"].includes(call.method))).toBe(false);
  });
});

describe("V3 BookNotes conditional identity activation", () => {
  it.each(["set-note", "remove-note", "remove-unit"])("preserves canonical identity for %s without rename, write or delete", async (operation) => {
    const { notes, vault, hash, original } = await noteFixture();
    const identity = vault.fileIdentity(notePath);
    const command = updateCommand(hash, operation);
    const planned = await patchSemanticBookNoteV3(original, bookId, workspaceId, command);
    if (!planned.ok) throw new Error(planned.reason);
    expect(await notes.patch(command, context())).toEqual(okResult(context().operationId, planned.value.receipt));
    expect(vault.fileIdentity(notePath)).toBe(identity);
    expect(identity).toEqual({ path: notePath, deleted: false });
    expectBytes(vault.files.get(notePath), planned.value.bytes);
    expect(vault.calls.filter((call) => ["rename", "write", "delete"].includes(call.method))).toEqual([]);
    expect(vault.calls.filter((call) => call.method === "activate")).toHaveLength(1);
  });

  it("fails unsupported before staging when existing-file capability is missing, while reads and absent create remain compatible", async () => {
    const { notes, vault, original, hash } = await noteFixture();
    Object.defineProperty(vault, "activateExistingMarkdownIfUnchanged", { value: undefined });
    expect((await notes.load(bookId, context())).ok).toBe(true);
    vault.calls.splice(0);
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expectBytes(vault.files.get(notePath), original);
    expect(vault.calls.some((call) => ["mkdir", "create", "activate", "rename", "write", "delete", "cleanup"].includes(call.method))).toBe(false);
    const absent = await fixture();
    Object.defineProperty(absent.vault, "activateExistingMarkdownIfUnchanged", { value: undefined });
    expect((await absent.notes.patch(createCommand(), context())).ok).toBe(true);
    expect(absent.vault.calls.filter((call) => call.method === "rename")).toHaveLength(1);
  });

  it.each(["throw-before", "throw-after", "invalid-before", "invalid-after", "wrong-path", "wrong-activation"])("inspects actual state and retains partial on capability %s", async (mode) => {
    const { notes, vault, hash, original } = await noteFixture();
    const command = updateCommand(hash);
    const planned = await patchSemanticBookNoteV3(original, bookId, workspaceId, command);
    if (!planned.ok) throw new Error(planned.reason);
    const apply = vault.activateExistingMarkdownIfUnchanged;
    const after = mode === "throw-after" || mode === "invalid-after" || mode === "wrong-path" || mode === "wrong-activation";
    vault.activateExistingMarkdownIfUnchanged = async function (path, expected, proposed, ctx) {
      if (after) await apply.call(this, path, expected, proposed, ctx);
      if (mode.startsWith("throw")) throw new Error("uncertain capability failure");
      return mode === "wrong-path" ? okResult(ctx.operationId, { path: otherNotePath, activation: "applied" })
        : mode === "wrong-activation" ? okResult(ctx.operationId, { path, activation: "ignored" }) as never
          : undefined as never;
    };
    const ctx = context();
    const result = await notes.patch(command, ctx);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expectBytes(vault.files.get(notePath), after ? planned.value.bytes : original);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
    expect(vault.calls.some((call) => ["cleanup", "rename", "write", "delete"].includes(call.method))).toBe(false);
    const inspected = vault.calls.filter((call) => call.method === "read" && call.path === notePath);
    expect(inspected.some((call) => call.context.signal !== ctx.signal && !call.context.signal.aborted)).toBe(true);
  });

  it("does not treat identical proposed bytes on a replaced foreign identity as proved commit", async () => {
    const { notes, vault, hash } = await noteFixture();
    const originalIdentity = vault.fileIdentity(notePath);
    vault.activateExistingMarkdownIfUnchanged = async (path, _expected, proposed) => {
      vault.files.set(path, Uint8Array.from(proposed));
      vault.identities.set(path, { path, deleted: false });
      throw new Error("foreign identity with matching proposed bytes");
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(vault.fileIdentity(notePath)).not.toBe(originalIdentity);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
    expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
  });

  it("captures the capability with its receiver and supplies nonaliased copies", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const apply = vault.activateExistingMarkdownIfUnchanged;
    let invoked = false;
    vault.activateExistingMarkdownIfUnchanged = async function (path, expected, proposed, ctx) {
      invoked = true;
      expect(this).toBe(vault);
      expect(expected.buffer).not.toBe(proposed.buffer);
      const result = await apply.call(this, path, expected, proposed, ctx);
      expected.fill(0); proposed.fill(0);
      return result;
    };
    let replaced = false;
    vault.hook = (call, phase) => {
      if (!replaced && call.method === "create" && phase === "before") {
        replaced = true;
        vault.activateExistingMarkdownIfUnchanged = async () => { throw new Error("must not dispatch replacement capability"); };
      }
    };
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(true);
    expect(invoked).toBe(true);
    const planned = await patchSemanticBookNoteV3(original, bookId, workspaceId, updateCommand(hash));
    if (!planned.ok) throw new Error(planned.reason);
    expectBytes(vault.files.get(notePath), planned.value.bytes);
  });

  it.each(["error", "throw"])("keeps post-mutation %s partial even when actual bytes prove commit", async (mode) => {
    const { notes, vault, hash, original } = await noteFixture();
    const planned = await patchSemanticBookNoteV3(original, bookId, workspaceId, updateCommand(hash));
    if (!planned.ok) throw new Error(planned.reason);
    vault.hook = (call, phase) => {
      if (call.method !== "activate" || phase !== "after") return;
      if (mode === "throw") throw new Error("after mutation");
      return failure("after mutation");
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } });
    expectBytes(vault.files.get(notePath), planned.value.bytes);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
    expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
  });

  it.each(["error", "throw", "malformed"])("inspects post-dispatch %s independently of a late UI abort", async (mode) => {
    const { notes, vault, hash } = await noteFixture();
    const controller = new AbortController(); const ctx = context(controller);
    const apply = vault.activateExistingMarkdownIfUnchanged;
    vault.activateExistingMarkdownIfUnchanged = async function (path, expected, proposed, recovery) {
      const result = await apply.call(this, path, expected, proposed, recovery);
      controller.abort();
      if (mode === "throw") throw new Error("dispatch completed before abort");
      return mode === "malformed" ? undefined as never
        : errorResult(recovery.operationId, createDomainError("partial", { cause: { verifiedCommitted: result.ok } }));
    };
    expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: mode === "error" } } });
    expect(controller.signal.aborted).toBe(true);
    const dispatch = vault.calls.findIndex((call) => call.method === "activate");
    const inspection = vault.calls.slice(dispatch + 1).filter((call) => call.method === "read" && call.path === notePath);
    expect(inspection.length).toBeGreaterThan(0);
    expect(inspection.every((call) => call.context.signal !== ctx.signal && !call.context.signal.aborted)).toBe(true);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
  });

  it.each(["active-read", "authority"])("does not inherit a capability commit proof when recovery %s fails", async (mode) => {
    const { notes, vault, hash } = await noteFixture();
    vault.hook = (call, phase) => {
      if (call.method === "activate" && phase === "after") {
        if (mode === "authority") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "revoked-after-commit" })));
        return failure("committed with later failure");
      }
      if (mode === "active-read" && call.method === "read" && call.path === notePath && phase === "before"
        && vault.calls.some((prior) => prior.method === "activate")) return failure("recovery read denied");
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
    expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
  });

  it("owns an independent previous copy without persisting proposed bytes while canonical remains present", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const identity = vault.fileIdentity(notePath);
    let inspected = false;
    vault.hook = (call, phase) => {
      if (call.method !== "activate" || phase !== "before") return;
      inspected = true;
      expect(vault.fileIdentity(notePath)).toBe(identity);
      expectBytes(vault.files.get(notePath), original);
      const backup = vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!)!;
      expect(stageFiles(vault).some(path => path.endsWith("/proposed.md"))).toBe(false);
      expectBytes(backup, original);
      expect(backup.buffer).not.toBe(vault.files.get(notePath)!.buffer);
    };
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(true);
    expect(inspected).toBe(true);
  });
});

describe("V3 BookNotes semantic writes", () => {
  it("rejects malformed creation-cohort shells before any Vault access", async () => {
    const f = await fixture(ownedEmpty()); let accessed = 0;
    const accessor: MarkdownPatchCommand[] = [];
    Object.defineProperty(accessor, "0", { enumerable: true, get: () => { accessed++; return createCommand(); } });
    const revoked = Proxy.revocable([createCommand()], {}); revoked.revoke();
    const malformed: unknown[] = [new Array<MarkdownPatchCommand>(1), accessor, revoked.proxy,
      [createCommand(), createCommand()], Object.assign([createCommand()], { extra: true })];
    for (const commands of malformed) {
      expect(await f.notes.patchCreateBatch!(commands as readonly CreateMarkdownUnitCommand[], context()))
        .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    }
    expect(accessed).toBe(0); expect(f.vault.calls).toEqual([]);
  });
  it("does not rematerialize an embedded note deleted after the initial binding read", async () => {
    const f = await fixture(ownedEmpty());
    for (const claim of await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path)) f.vault.files.delete(`${V3_ROOT}/${claim.path}`);
    f.vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" })));
    const store = new V3WorkspaceStore(f.vault);
    const admitted = await store.validateExistingWorkspace({ ...context(), bookId: undefined });
    if (!admitted.ok) throw new Error(JSON.stringify(admitted));
    const notes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: store });
    let hit = false;
    const originalBinding = store.readBookNoteBinding.bind(store);
    vi.spyOn(store, "readBookNoteBinding").mockImplementation(async (...args) => {
      const proof = await originalBinding(...args);
      if (proof.ok && !hit) { hit = true; f.vault.files.delete(notePath); }
      return proof;
    });
    const offset = f.vault.calls.length;
    expect((await notes.patch(createCommand(), context())).ok).toBe(false);
    expect(hit).toBe(true); expect(f.vault.files.has(notePath)).toBe(false);
    expect(f.vault.calls.slice(offset).some(call => ["mkdir", "create", "write", "rename", "activate", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
  it("runtime requireExistingFile rejects actual missing raw before planning or write IO", async () => {
    const { vault, notes } = await fixture(); const command = createCommand();
    command.payload = { ...command.payload, requireExistingFile: true };
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect(await notes.patch(command, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(vault.calls.some((call) => call.method === "exists" && call.path === notePath)).toBe(true);
      expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
      expect(digest.mock.calls.map(([, input]) => new TextDecoder().decode(input as ArrayBuffer))).toEqual([bookNoteOwnershipKey(book.note.path)]); expect(vault.files.has(notePath)).toBe(false); expect(stageFiles(vault)).toEqual([]);
    } finally { digest.mockRestore(); }
  });
  it.each([undefined, false])("runtime requireExistingFile=%s preserves legacy first-file creation and wire", async (flag) => {
    const { vault, notes } = await fixture(); const command = createCommand();
    if (flag !== undefined) command.payload = { ...command.payload, requireExistingFile: flag };
    const expected = await patchSemanticBookNoteV3(null, bookId, workspaceId, createCommand());
    if (!expected.ok) throw new Error(expected.reason);
    expect(await notes.patch(command, context())).toEqual(okResult(context().operationId, expected.value.receipt));
    expectBytes(vault.files.get(notePath), expected.value.bytes); expect(decoder.decode(vault.files.get(notePath)!)).not.toContain("requireExistingFile");
  });
  it("runtime requireExistingFile=true permits an owned existing file without changing its bytes/hash contract", async () => {
    const { vault, notes } = await fixture(ownedEmpty()); const command = createCommand();
    command.payload = { ...command.payload, requireExistingFile: true };
    const expected = await patchSemanticBookNoteV3(ownedEmpty(), bookId, workspaceId, createCommand());
    if (!expected.ok) throw new Error(expected.reason);
    expect(await notes.patch(command, context())).toEqual(okResult(context().operationId, expected.value.receipt));
    expectBytes(vault.files.get(notePath), expected.value.bytes); expect(stageFiles(vault)).toEqual([]);
  });
  it("runtime requireExistingFile retains a post-stage deletion instead of activating or restoring the note", async () => {
    const { vault, notes } = await fixture(ownedEmpty()); const command = createCommand(); command.payload = { ...command.payload, requireExistingFile: true };
    let deleted = false;
    vault.hook = (call, phase) => { if (!deleted && call.method === "create" && call.path.endsWith("/notes/previous.md") && phase === "after") {
      deleted = true; vault.files.delete(notePath);
    } };
    expect(await notes.patch(command, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(deleted).toBe(true); expect(vault.files.has(notePath)).toBe(false);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    expect(stageFiles(vault).length).toBeGreaterThan(0);
  });
  it("runtime requireExistingFile is captured before authority awaits and cannot be relaxed by caller mutation", async () => {
    const { vault, notes } = await fixture(); const command = createCommand(); command.payload = { ...command.payload, requireExistingFile: true };
    let mutated = false;
    vault.hook = (_call, phase) => { if (!mutated && phase === "before") { mutated = true; command.payload = { ...command.payload, requireExistingFile: false }; } };
    expect(await notes.patch(command, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutated).toBe(true); expect(vault.files.has(notePath)).toBe(false);
    expect(vault.calls.some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
  it.each(["string", "number", "null", "unknown", "update", "getter"])("runtime requireExistingFile rejects %s scope/type before IO", async (invalid) => {
    const { vault, notes } = await fixture(); const command = createCommand();
    if (invalid === "string") command.payload = { ...command.payload, requireExistingFile: "true" };
    if (invalid === "number") command.payload = { ...command.payload, requireExistingFile: 1 };
    if (invalid === "null") command.payload = { ...command.payload, requireExistingFile: null };
    if (invalid === "unknown") command.payload = { ...command.payload, requireExistingFile: true, allowReplacement: true };
    if (invalid === "update") { command.precondition = { kind: "update", expectedEntryHash: `sha256:${"a".repeat(64)}` }; command.payload = { operation: "set-note", noteMarkdown: "body", requireExistingFile: true }; }
    if (invalid === "getter") Object.defineProperty(command.payload, "requireExistingFile", { enumerable: true, get: () => { throw new Error("getter must not execute"); } });
    expect(await notes.patch(command, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } }); expect(vault.calls).toEqual([]);
  });
  it("only explicit nonempty create initializes an absent note; append preserves free bytes and non-target hashes", async () => {
    const { vault, notes } = await fixture();
    const protectedFiles = protectedSnapshots(vault);
    expect(await notes.patch({ ...createCommand(), payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: " " } }, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(vault.files.has(notePath)).toBe(false);
    const first = await notes.patch(createCommand(), context());
    expect(first).toMatchObject({ ok: true, value: { bookId, annotationId, operation: "create-unit", previousEntryHash: null, removed: false } });
    if (!first.ok) throw new Error(JSON.stringify(first));
    const original = vault.files.get(notePath)!;
    const free = bytes("\r\n自由 bytes with *Markdown*\r\n");
    const external = new Uint8Array(original.length + free.length); external.set(original); external.set(free, original.length);
    vault.files.set(notePath, external);
    const second = await notes.patch(createCommand(otherAnnotationId), context());
    expect(second.ok).toBe(true);
    expectBytes(vault.files.get(notePath)!.subarray(0, external.length), external);
    const aggregate = await notes.load(bookId, context());
    expect(aggregate.ok && aggregate.value.units.map((unit) => unit.annotationId)).toEqual([annotationId, otherAnnotationId]);
    expect(aggregate.ok && aggregate.value.units[0].entryHash).toBe(first.value.entryHash);
    expectProtected(vault, protectedFiles);
    expect(stageFiles(vault)).toEqual([]);
    expect(vault.calls.filter((call) => call.method === "write" || call.method === "delete")).toEqual([]);
    for (const call of vault.calls) expect(validateV3PhysicalPath(call.path)).toBeNull();
  });

  it("edits the exact body, removes only the note slot, and leaves owned frontmatter/free bytes after last-unit removal", async () => {
    const { vault, notes, original, hash, free } = await noteFixture();
    const protectedFiles = protectedSnapshots(vault);
    const expectedEdit = await patchSemanticBookNoteV3(original, bookId, workspaceId, updateCommand(hash));
    if (!expectedEdit.ok) throw new Error(expectedEdit.reason);
    const edited = await notes.patch(updateCommand(hash), context());
    expect(edited).toEqual(okResult(context().operationId, expectedEdit.value.receipt));
    expectBytes(vault.files.get(notePath), expectedEdit.value.bytes);
    const loaded = await notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units[0].noteMarkdown).toBe("**Exact**\r\n用户笔记\r");
    const removal = updateCommand(expectedEdit.value.receipt.entryHash!, "remove-note");
    const expectedRemoval = await patchSemanticBookNoteV3(expectedEdit.value.bytes, bookId, workspaceId, removal);
    if (!expectedRemoval.ok) throw new Error(expectedRemoval.reason);
    expect((await notes.patch(removal, context())).ok).toBe(true);
    expectBytes(vault.files.get(notePath), expectedRemoval.value.bytes);
    const removeUnit = updateCommand(expectedRemoval.value.receipt.entryHash!, "remove-unit");
    expect(await notes.patch(removeUnit, context())).toMatchObject({ ok: true, value: { removed: true, entryHash: null } });
    const final = vault.files.get(notePath)!;
    expectBytes(final.subarray(final.length - free.length), free);
    expectBytes(final, bytes(decoder.decode(ownedEmpty()) + decoder.decode(free)));
    expect(await notes.load(bookId, context())).toMatchObject({ ok: true, value: { bookId, units: [] } });
    expectProtected(vault, protectedFiles);
  });

  it("rejects stale target hashes and wrong annotations without staging", async () => {
    const { notes, vault, original, hash } = await noteFixture();
    for (const command of [updateCommand(`sha256:${"b".repeat(64)}`), { ...updateCommand(hash), annotationId: otherAnnotationId }, createCommand()]) {
      expect(await notes.patch(command, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    }
    expectBytes(vault.files.get(notePath), original);
    expect(stageFiles(vault)).toEqual([]);
  });

  it.each(["free", "target", "non-target"])("preserves an observed external %s edit made after staging", async (mode) => {
    const { notes, vault, original, hash } = await noteFixture();
    let external = bytes(decoder.decode(original) + "external free bytes\n");
    if (mode === "target") external = bytes(decoder.decode(original).replace("Original note", "External note"));
    if (mode === "non-target") {
      const extra = await patchSemanticBookNoteV3(original, bookId, workspaceId, createCommand(otherAnnotationId));
      if (!extra.ok) throw new Error(extra.reason);
      external = extra.value.bytes;
    }
    vault.hook = (call, phase) => { if (phase === "after" && call.method === "create" && call.path.endsWith("/previous.md")) vault.files.set(notePath, external); };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectBytes(vault.files.get(notePath), external);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    expect(stageFiles(vault).some((path) => path.endsWith("/previous.md"))).toBe(true);
    expect(stageFiles(vault).some((path) => path.endsWith("/proposed.md"))).toBe(false);
  });

  it("allows unrelated book revision/color changes without freezing the entire BookDocument", async () => {
    const { notes, vault, hash } = await noteFixture();
    const changedBook = { ...book, revision: 1, annotations: [{ ...annotation, color: "blue" }] };
    vault.hook = (call, phase) => { if (phase === "after" && call.method === "create") vault.files.set(bookPath, bytes(JSON.stringify(changedBook))); };
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(true);
    expectBytes(vault.files.get(bookPath), bytes(JSON.stringify(changedBook)));
  });

  it("copies adapter-owned byte buffers before later awaits instead of retaining an alias", async () => {
    const { notes, vault, original, hash } = await noteFixture();
    vault.aliasReads = true;
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "create") vault.files.get(notePath)![vault.files.get(notePath)!.length - 2] = 88;
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(Array.from(vault.files.get(notePath)!)).not.toEqual(Array.from(original));
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
  });
});

describe("V3 BookNotes workspace marker fencing", () => {
  const otherWorkspaceMarker = () => bytes(JSON.stringify({ ...marker, schemaVersion: 2, bookNoteOwnership: "paired-v1", workspaceId: "replacement-workspace" }));

  it.each([true, false])("stops before canonical activation when final binding observes the old workspace (first=%s)", async first => {
    const f = await noteFixture();
    if (first) f.vault.files.delete(notePath);
    const originalBinding = f.store.readBookNoteBinding.bind(f.store);
    let checks = 0;
    vi.spyOn(f.store, "readBookNoteBinding").mockImplementation(async (id, ctx) => {
      const result = await originalBinding(id, ctx);
      if (++checks === 2) f.vault.files.set(V3_MARKER, otherWorkspaceMarker());
      return result;
    });
    const result = await f.notes.patch(first ? createCommand() : updateCommand(f.hash), context());
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(f.vault.calls.filter(call => ["activate", "rename", "cleanup"].includes(call.method))).toEqual([]);
    expect(f.vault.files.get(notePath)).toEqual(first ? undefined : f.original);
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.listeners.size).toBe(0);
    expect(f.vault.attaches).toBe(f.vault.detaches);
  });

  it.each([true, false])("declines canonical activation after an observed ancestor rename in the SDK dispatch (first=%s)", async first => {
    const f = await noteFixture();
    if (first) f.vault.files.delete(notePath);
    let entered = 0;
    f.vault.hook = (call, phase) => {
      if (call.method === (first ? "rename" : "activate") && phase === "before") {
        entered++;
        f.vault.emit({ kind: "rename", path: "other-root/workspace", previousPath: V3_ROOT + "/workspace" });
      }
    };
    const result = await f.notes.patch(first ? createCommand() : updateCommand(f.hash), context());
    expect(entered).toBe(1);
    expect(f.vault.files.get(notePath)).toEqual(first ? undefined : f.original);
    expect(f.vault.calls.filter(call => call.method === "cleanup")).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.vault.listeners.size).toBe(0);
  });

  it("accepts its exact legacy marker promotion and releases the Note and workspace watches", async () => {
    const vault = new G3MemoryVault();
    const seeded = seededVault();
    for (const [path, value] of seeded.files) vault.files.set(path, value);
    for (const path of seeded.dirs) vault.dirs.add(path);
    const subscribe = vi.spyOn(vault, "subscribe");
    const store = new V3WorkspaceStore(vault, () => undefined);
    const admitted = await store.validateExistingWorkspace({ ...context(), bookId: undefined }, workspaceId, "read-only");
    expect(admitted, JSON.stringify(admitted)).toMatchObject({ ok: true, value: { schemaVersion: 1 } });
    const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
    const saved = await notes.patch(createCommand(), context());
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true });
    expect(JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!))).toMatchObject({
      workspaceId, schemaVersion: 2, bookNoteOwnership: "paired-v1",
    });
    expect(vault.calls.filter(call => call.method === "rename" && call.next === notePath)).toHaveLength(1);
    // Note preflight, store-owned promotion, then the exact new marker.
    expect(subscribe).toHaveBeenCalledTimes(3);
    expect(vault.listeners.size).toBe(0);
  });

  it("blocks cleanup in a differently marked workspace even when the deferred lease and note still match", async () => {
    const { notes, vault, original, hash } = await noteFixture();
    const ctx = context(), owner = {};
    const release = notes.beginMutation!(bookId, ctx, owner);
    try {
      expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: true });
      const copy = stageFiles(vault).find(path => path.endsWith("/previous.md"));
      expect(copy).toBeDefined();
      const initial = JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
      vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...initial, createdAt: "2027-01-01T00:00:00.000Z" })));
      expect(await notes.finishMutation!(bookId, ctx, owner)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(copy && vault.files.get(copy)).toEqual(original);
      expect(vault.calls.some(call => call.method === "cleanup")).toBe(false);
      expect(vault.listeners.size).toBe(0);
    } finally { release(); }
  });

  it("retains preimage and stays uncertain if the marker changes and returns after activation", async () => {
    const { notes, vault, original, hash } = await noteFixture();
    let commits = 0;
    vault.hook = (call, phase) => {
      if (call.method !== "activate" || phase !== "after") return;
      commits++;
      const initial = vault.files.get(V3_MARKER)!;
      vault.files.set(V3_MARKER, otherWorkspaceMarker());
      vault.emit({ kind: "modify", path: V3_MARKER });
      vault.files.set(V3_MARKER, initial);
    };
    const result = await notes.patch(updateCommand(hash), context());
    expect(commits).toBe(1);
    expect(vault.files.get(notePath)).not.toEqual(original);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(vault.calls.filter(call => call.method === "cleanup")).toEqual([]);
    const copy = stageFiles(vault).find(path => path.endsWith("/previous.md"));
    expect(copy && vault.files.get(copy)).toEqual(original);
    expect(vault.listeners.size).toBe(0);
  });
});

describe("V3 BookNotes failure boundaries and conservative recovery", () => {
  it.each(["first-read", "last-read", "reappeared"])("protects the real absent-file candidate against %s corruption", async mode => {
    const { vault, notes } = await fixture();
    const foreign = bytes("Foreign candidate bytes must survive\r\n"); let reads = 0, candidate = "";
    vault.hook = (call, phase) => {
      if (call.path.endsWith("/proposed.md") && call.method === "read" && phase === "before") {
        candidate = call.path; reads++;
        if (mode === "first-read" && reads === 1 || mode === "last-read" && reads === 2) vault.files.set(candidate, foreign);
      }
      if (mode === "reappeared" && call.method === "rename" && call.path.endsWith("/proposed.md") && phase === "after") {
        candidate = call.path; vault.files.set(candidate, foreign);
      }
    };
    expect((await notes.patch(createCommand(), context())).ok).toBe(false);
    expectBytes(vault.files.get(candidate), foreign);
    expect(vault.calls.some(call => call.method === "cleanup")).toBe(false);
    expect(vault.files.has(notePath)).toBe(mode === "reappeared");
  });
  it.each(["stage-exists", "stage-root", "stage-notes", "backup-copy", "backup-read", "activation", "final-read", "cleanup-list", "cleanup"])("retains diagnostics and safe bytes on %s failure", async (mode) => {
    const { vault, notes, original, hash } = await noteFixture();
    let fired = false;
    vault.hook = (call, phase) => {
      if (phase !== "before" || fired) return;
      const staged = isJsonStagingRoot(artifactRootForPath(call.path));
      const match = mode === "stage-exists" ? call.method === "exists" && staged
        : mode === "stage-root" ? call.method === "mkdir" && staged && call.path === artifactRootForPath(call.path)
          : mode === "stage-notes" ? call.method === "mkdir" && call.path.endsWith("/notes")
            : mode === "stage-create" ? call.method === "create" && call.path.endsWith("/proposed.md")
              : mode === "stage-read" ? call.method === "read" && call.path.endsWith("/proposed.md")
                : mode === "backup-copy" ? call.method === "create" && call.path.endsWith("/previous.md")
                  : mode === "backup-read" ? call.method === "read" && call.path.endsWith("/previous.md")
                    : mode === "activation" ? call.method === "activate"
                      : mode === "final-read" ? call.method === "read" && call.path === notePath && vault.calls.some((prior) => prior.method === "activate")
                        : mode === "cleanup-list" ? call.method === "list" && staged
                          : call.method === "cleanup";
      if (match) { fired = true; return failure(mode); }
    };
    const result = await notes.patch(updateCommand(hash), context());
    expect(fired).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("fault did not fail");
    expect(result.error.cause).toMatchObject({ paths: { stageRoot: expect.stringMatching(/^ob-ebook\/workspace\/artifacts\/ob-ebook-staging-[0-9a-f-]{36}$/), staged: expect.stringMatching(/\/notes\/proposed\.md$/), backup: expect.stringMatching(/\/notes\/previous\.md$/) } });
    expect(result.error.code).toBe(["final-read", "cleanup-list", "cleanup"].includes(mode) ? "partial" : "failed");
    expect(vault.calls.some((call) => ["rename", "write", "delete"].includes(call.method))).toBe(false);
    if (["final-read", "cleanup-list", "cleanup"].includes(mode)) {
      expect(Array.from(vault.files.get(notePath)!)).not.toEqual(Array.from(original));
      expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    } else expectBytes(vault.files.get(notePath), original);
  });

  it.each(["final-corruption", "backup-corruption", "unknown-stage-member"])("does not clean or overwrite observed %s bytes", async (mode) => {
    const { notes, vault, original, hash } = await noteFixture();
    const foreign = bytes("External Markdown must survive\r\n");
    let stageReads = 0;
    vault.hook = (call, phase) => {
      if (phase !== "before") return;
      if (call.method === "read" && call.path.endsWith("/proposed.md")) {
        stageReads++;
        if ((mode === "stage-corruption" && stageReads === 1) || (mode === "stage-second-read" && stageReads === 2)
          || (mode === "cleanup-stage-corruption" && stageReads === 3)) vault.files.set(call.path, foreign);
      }
      if (mode === "final-corruption" && call.method === "read" && call.path === notePath
        && vault.calls.some((prior) => prior.method === "activate")) vault.files.set(notePath, foreign);
      if (mode === "backup-corruption" && call.method === "list" && isJsonStagingRoot(artifactRootForPath(call.path))) {
        const backup = stageFiles(vault).find((path) => path.endsWith("/previous.md"));
        if (backup) vault.files.set(backup, foreign);
      }
      if (mode === "unknown-stage-member" && call.method === "list" && isJsonStagingRoot(artifactRootForPath(call.path))) vault.files.set(`${artifactRootForPath(call.path)}/notes/foreign.md`, foreign);
    };
    const result = await notes.patch(updateCommand(hash), context());
    expect(result.ok).toBe(false);
    expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
    if (mode === "final-corruption") expectBytes(vault.files.get(notePath), foreign);
    if (mode.startsWith("stage-")) { expectBytes(vault.files.get(notePath), original); expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/proposed.md"))!), foreign); }
    if (mode === "cleanup-stage-corruption") {
      expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/proposed.md"))!), foreign);
      expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    }
    if (mode === "backup-corruption") expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), foreign);
    if (mode === "unknown-stage-member") expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/foreign.md"))!), foreign);
  });

  it.each(["marker", "path", "duplicate-owner"])("rejects %s changes across staging awaits without active mutation", async (mode) => {
    const { vault, notes, original, hash } = await noteFixture();
    vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "create") return;
      if (mode === "marker") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "replaced-root" })));
      if (mode === "path") vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/moved.md" } })));
      if (mode === "duplicate-owner") vault.files.set(forwardClaimPath, bytes(JSON.stringify(otherBook)));
    };
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(false);
    expectBytes(vault.files.get(notePath), original);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
  });

  it("rechecks the binding after the final active precondition read rather than activating under a changed note path", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    let reads = 0;
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "read" && call.path === notePath && ++reads === 2) {
        vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/new-reference.md" } })));
      }
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectBytes(vault.files.get(notePath), original);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(vault.calls.filter((call) => call.method === "activate" || call.method === "rename")).toEqual([]);
  });

  it.each(["marker", "path"])("retains the backup if %s changes after conditional activation", async (mode) => {
    const { vault, notes, original, hash } = await noteFixture();
    vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "activate" || call.path !== notePath) return;
      if (mode === "marker") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "replaced-root" })));
      else vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/moved.md" } })));
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.has(notePath)).toBe(true);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(vault.calls.filter((call) => call.method === "activate")).toHaveLength(1);
    expect(vault.calls.filter((call) => call.method === "rename")).toEqual([]);
  });

  it.each(["content", "marker", "path"])("retains recovery bytes when %s changes during cleanup inspection", async (mode) => {
    const { notes, vault, original, hash } = await noteFixture();
    const foreign = bytes("External active bytes during cleanup\r\n");
    let changed = false;
    vault.hook = (call, phase) => {
      if (changed || phase !== "after" || call.method !== "list" ||
        !isJsonStagingRoot(call.path)) return;
      changed = true;
      if (mode === "content") vault.files.set(notePath, foreign);
      if (mode === "marker") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "changed-during-cleanup" })));
      if (mode === "path") vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/new-reference.md" } })));
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(changed).toBe(true);
    expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
    const backup = stageFiles(vault).find((path) => path.endsWith("/previous.md"));
    expect(backup).toBeDefined();
    expectBytes(vault.files.get(backup!), original);
    if (mode === "content") expectBytes(vault.files.get(notePath), foreign);
    else expect(vault.files.has(notePath)).toBe(true);
  });

  it("rejects the final read-to-conditional race and preserves latest bytes instead of the stale snapshot", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const latest = bytes("External edit before native conditional activation\r\n");
    let afterHook = false;
    vault.hook = (call, phase) => {
      if (call.method !== "activate") return;
      if (phase === "before") vault.files.set(notePath, latest);
      else afterHook = true;
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict", cause: { verifiedCommitted: false } } });
    expectBytes(vault.files.get(notePath), latest);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(afterHook).toBe(false);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
  });

  it("retains a changed backup copy and newer active bytes without moving either", async () => {
    const { notes, vault, hash } = await noteFixture();
    const changed = bytes("Externally changed backup copy\n");
    const active = bytes("Newer active content while backup is verified\n");
    vault.hook = (call, phase) => {
      if (call.method !== "read" || !call.path.endsWith("/previous.md") || phase !== "before") return;
      vault.files.set(call.path, changed); vault.files.set(notePath, active);
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectBytes(vault.files.get(notePath), active);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), changed);
    expect(vault.calls.filter((call) => ["rename", "activate", "cleanup"].includes(call.method))).toEqual([]);
  });

  it("rejects a same-byte foreign identity at conditional activation without displacing it", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const identity = vault.fileIdentity(notePath);
    vault.hook = (call, phase) => {
      if (call.method === "activate" && phase === "before") vault.identities.set(notePath, { path: notePath, deleted: false });
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.fileIdentity(notePath)).not.toBe(identity);
    expectBytes(vault.files.get(notePath), original);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(stageFiles(vault)).toHaveLength(1); // Only previous bytes persist; proposed is operation-owned memory.
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
  });

  it.each(["vacant-success", "foreign-different", "foreign-same", "own-rename-then-error"] as const)(
    "N-NOTE-ABSENT-PROOF distinguishes commit proof from matching bytes (mode=%s)", async (mode) => {
      const { notes, vault } = await fixture();
      const command = createCommand();
      const planned = await patchSemanticBookNoteV3(null, bookId, workspaceId, command);
      if (!planned.ok) throw new Error(planned.reason);
      const snapshot = protectedSnapshots(vault);
      let proposedIdentity: ReturnType<NativeMemoryVault["fileIdentity"]>;
      let foreignIdentity: ReturnType<NativeMemoryVault["fileIdentity"]>;
      const foreign = mode === "foreign-same" ? Uint8Array.from(planned.value.bytes) : bytes("Foreign destination\n");
      vault.hook = (call, phase) => {
        if (call.method !== "rename" || !call.path.endsWith("/proposed.md")) return;
        if (phase === "before") {
          proposedIdentity = vault.fileIdentity(call.path);
          if (mode.startsWith("foreign-")) {
            vault.files.set(notePath, foreign); foreignIdentity = vault.fileIdentity(notePath);
          }
        } else if (mode === "own-rename-then-error") return failure("vacancy activation returned an error after mutation");
      };
      const result = await notes.patch(command, context());
      expect(vault.calls.filter((call) => call.method === "rename")).toHaveLength(1);
      expect(vault.calls.some((call) => ["activate", "write", "delete"].includes(call.method))).toBe(false);
      if (mode === "vacant-success") {
        expect(result).toMatchObject({ ok: true, value: planned.value.receipt });
        expect(vault.fileIdentity(notePath)).toBe(proposedIdentity);
        expectBytes(vault.files.get(notePath), planned.value.bytes);
        expect(stageFiles(vault)).toEqual([]);
        expect(vault.calls.filter((call) => call.method === "cleanup")).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
        expect(vault.calls.some((call) => call.method === "cleanup")).toBe(false);
        if (mode.startsWith("foreign-")) {
          expect(vault.fileIdentity(notePath)).toBe(foreignIdentity);
          expect(vault.fileIdentity(notePath)).not.toBe(proposedIdentity);
          expectBytes(vault.files.get(notePath), foreign);
          const proposed = stageFiles(vault).find((path) => path.endsWith("/proposed.md"))!;
          expect(vault.fileIdentity(proposed)).toBe(proposedIdentity);
          expectBytes(vault.files.get(proposed), planned.value.bytes);
        } else {
          // The mutation happened, but a failed rename Result has no activation-identity proof.
          expect(vault.fileIdentity(notePath)).toBe(proposedIdentity);
          expectBytes(vault.files.get(notePath), planned.value.bytes);
          expect(stageFiles(vault)).toEqual([]);
        }
      }
      expectProtected(vault, snapshot);
    },
  );

  it("does not initialize over a foreign file that arrives at the absent-note activation boundary", async () => {
    const { notes, vault } = await fixture();
    const foreign = bytes("User created this before activation\n");
    vault.hook = (call, phase) => { if (phase === "before" && call.method === "rename" && call.path.endsWith("/proposed.md")) vault.files.set(notePath, foreign); };
    expect(await notes.patch(createCommand(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expectBytes(vault.files.get(notePath), foreign);
    expect(stageFiles(vault).some((path) => path.endsWith("/proposed.md"))).toBe(true);
    expect(vault.calls.some((call) => call.method === "rename" && call.path === notePath)).toBe(false);
  });

  it("unknown activation failure retains newer active content rather than attempting guarded rollback", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const foreign = bytes("Newer active content before unknown activation failure\n");
    vault.hook = (call, phase) => {
      if (phase !== "before" || call.method !== "activate") return;
      vault.files.set(notePath, foreign); throw new Error("unknown activation outcome");
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expectBytes(vault.files.get(notePath), foreign);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(vault.calls.filter((call) => call.method === "activate")).toHaveLength(1);
    expect(vault.calls.some((call) => ["rename", "write", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("unknown activation failure never recreates a deleted canonical from its retained backup", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const foreign = bytes("Backup externally changed before recovery inspection\n");
    vault.hook = (call, phase) => {
      if (phase !== "before" || call.method !== "activate") return;
      vault.files.delete(notePath);
      vault.files.set(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!, foreign);
      throw new Error("canonical deleted during activation");
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(vault.files.has(notePath)).toBe(false);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), foreign);
    expect(Array.from(original)).not.toEqual(Array.from(foreign));
    expect(vault.calls.some((call) => ["rename", "write", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("does not displace foreign active content after a failed post-commit read", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const foreign = bytes("External post-commit content\n");
    vault.hook = (call, phase) => {
      if (phase === "before" && call.method === "read" && call.path === notePath
        && vault.calls.some((prior) => prior.method === "activate")) {
        vault.files.set(notePath, foreign); return failure("read denied after external edit");
      }
    };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expectBytes(vault.files.get(notePath), foreign);
    expectBytes(vault.files.get(stageFiles(vault).find((path) => path.endsWith("/previous.md"))!), original);
    expect(vault.calls.filter((call) => call.method === "activate")).toHaveLength(1);
    expect(vault.calls.filter((call) => call.method === "rename")).toEqual([]);
  });

  it("reports partial for conditional activation that mutates then returns an error instead of claiming rollback", async () => {
    const { notes, vault, hash } = await noteFixture();
    vault.hook = (call, phase) => { if (phase === "after" && call.method === "activate") return failure("uncertain activation"); };
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.files.has(notePath)).toBe(true);
    expect(vault.calls.filter((call) => call.method === "activate")).toHaveLength(1);
    expect(vault.calls.filter((call) => call.method === "rename")).toEqual([]);
  });
});

describe("V3 BookNotes cancellation, DTO capture and independent books", () => {
  it.each(["before-call", "after-stage", "before-absent-activation"])("honors pre-dispatch abort at %s", async (mode) => {
    const { notes, vault } = await fixture();
    const controller = new AbortController();
    if (mode === "before-call") controller.abort();
    let stageReads = 0;
    vault.hook = (call, phase) => {
      if (phase !== "after") return;
      if (mode === "after-stage" && call.method === "create") controller.abort();
      if (call.method === "read" && call.path.endsWith("/proposed.md")) {
        stageReads++;
        if (mode === "before-absent-activation" && stageReads === 2) controller.abort();
      }
    };
    expect(await notes.patch(createCommand(), context(controller))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.files.has(notePath)).toBe(false);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
  });

  it("honors abort after backup copy without dispatching canonical activation", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const controller = new AbortController();
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path.endsWith("/previous.md")) controller.abort();
    };
    expect(await notes.patch(updateCommand(hash), context(controller))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(controller.signal.aborted).toBe(true);
    expectBytes(vault.files.get(notePath), original);
    expect(vault.calls.some((call) => call.method === "activate" || call.method === "rename")).toBe(false);
  });

  it.each(["before", "after"])("finishes verification after abort at dispatched conditional activation %s", async (when) => {
    const { notes, vault, hash } = await noteFixture();
    const controller = new AbortController();
    vault.hook = (call, phase) => { if (phase === when && call.method === "activate") controller.abort(); };
    expect((await notes.patch(updateCommand(hash), context(controller))).ok).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    const dispatched = vault.calls.filter((call) => call.method === "activate");
    expect(dispatched).toHaveLength(1);
    expect(dispatched.every((call) => call.context.signal !== controller.signal && !call.context.signal.aborted)).toBe(true);
    expect(stageFiles(vault).filter(path => path.endsWith("/previous.md"))).toHaveLength(1);
    expect(vault.calls.some(call => call.method === "cleanup")).toBe(false);
  });

  it("allows a real patch under a contextless notification barrier without claiming its preimage", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const ctx = context(), stop = notes.beginMutation!(bookId);
    try {
      expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: true });
      const backup = stageFiles(vault).find(path => path.endsWith("/previous.md"));
      if (!backup) throw new Error("expected retained preimage under notification barrier");
      expect(await notes.finishMutation!(bookId, ctx)).toMatchObject({ ok: true });
      expectBytes(vault.files.get(backup), original);
      expect(vault.calls.some(call => call.method === "cleanup")).toBe(false);
    } finally { stop(); }
  });

  it("keeps a dispatched preimage with the original owner when a new lease opens", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const entered = deferred<void>(), release = deferred<void>();
    const controller = new AbortController();
    const owner = {}, originalContext = context(controller);
    const endOriginal = notes.beginMutation!(bookId, originalContext, owner);
    vault.hook = async (call, phase) => {
      if (call.method === "activate" && phase === "after") { entered.resolve(); await release.promise; }
    };
    const patch = notes.patch(updateCommand(hash), originalContext);
    await entered.promise;
    const replacement = context(), otherOwner = {};
    controller.abort(); endOriginal();
    const endReplacement = notes.beginMutation!(bookId, replacement, otherOwner);
    try {
      expect(await notes.finishMutation!(bookId, replacement, otherOwner)).toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally { release.resolve(); }
    expect(await patch).toMatchObject({ ok: true });
    const backup = stageFiles(vault).find(path => path.endsWith("/previous.md"));
    if (!backup) throw new Error("dispatched preimage was not retained");
    expect(await notes.finishMutation!(bookId, replacement, otherOwner)).toMatchObject({ ok: true });
    expectBytes(vault.files.get(backup), original);
    endReplacement();
    const recovery = context(), endRecovery = notes.beginMutation!(bookId, recovery, owner);
    try {
      expect(await notes.finishMutation!(bookId, recovery, owner)).toMatchObject({ ok: true });
      expect(stageFiles(vault)).toEqual([]);
      expect(vault.calls.filter(call => call.method === "activate")).toHaveLength(1);
    } finally { endRecovery(); }
  });

  it("honors a finish signal cancelled mid-inspection without ending the owner lease", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const owner = {}, ctx = context(), end = notes.beginMutation!(bookId, ctx, owner);
    try {
      expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: true });
      const backup = stageFiles(vault).find(path => path.endsWith("/previous.md"));
      if (!backup) throw new Error("fixture did not create a preimage");
      const requested = new AbortController();
      let inspected = false;
      vault.hook = (call, phase) => {
        if (call.method === "list" && phase === "after" && backup.startsWith(`${call.path}/`)) {
          inspected = true;
          requested.abort();
        }
      };
      expect(await notes.finishMutation!(bookId, { ...ctx, signal: requested.signal }, owner)).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(inspected).toBe(true);
      expect(vault.calls.some(call => call.method === "cleanup")).toBe(false);
      expectBytes(vault.files.get(backup), original);
      vault.hook = undefined;
      expect(await notes.finishMutation!(bookId, ctx, owner)).toMatchObject({ ok: true });
      expect(stageFiles(vault)).toEqual([]);
    } finally { end(); }
  });

  it("does not let unowned legacy scopes borrow another live or spent context with the same ID and generation", async () => {
    const { notes, vault, hash, original } = await noteFixture();
    const ctx = context(), borrowed = { ...ctx };
    const end = notes.beginMutation!(bookId, ctx);
    try {
      expect(await notes.patch(updateCommand(hash), borrowed)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(stageFiles(vault)).toEqual([]);
      expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: true });
      const [backup] = stageFiles(vault);
      expect(await notes.finishMutation!(bookId, borrowed)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expectBytes(vault.files.get(backup), original);
      expect(await notes.finishMutation!(bookId, ctx)).toMatchObject({ ok: true });
      expect(stageFiles(vault)).toEqual([]);
    } finally { end(); }
    expect(await notes.patch(updateCommand(hash), ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vault.calls.filter(call => call.method === "activate")).toHaveLength(1);
  });

  it("snapshots context, command, payload and precondition before the first asynchronous lookup", async () => {
    const { notes, vault, hash } = await noteFixture();
    const entered = deferred<void>(); const release = deferred<void>();
    let held = false;
    vault.hook = async (call, phase) => {
      if (phase === "before" && call.method === "read" && call.path === V3_MARKER && !held) {
        held = true; entered.resolve(); await release.promise;
      }
    };
    const ctx = context();
    const command = updateCommand(hash);
    const pending = notes.patch(command, ctx);
    await entered.promise;
    ctx.operationId = "mutated-operation"; ctx.bookId = otherBookId; ctx.generation = 900;
    const substituted = new AbortController(); substituted.abort(); ctx.signal = substituted.signal;
    command.bookId = otherBookId; command.annotationId = otherAnnotationId;
    if (command.precondition.kind === "update") command.precondition.expectedEntryHash = `sha256:${"c".repeat(64)}`;
    (command.payload as Record<string, string>).noteMarkdown = "mutated existing payload";
    command.precondition = { kind: "create" };
    command.payload = { operation: "remove-unit" };
    release.resolve();
    expect(await pending).toMatchObject({ ok: true, operationId: "notes-adapter-test", value: { bookId, annotationId, operation: "set-note" } });
    const parsed = await parseSemanticBookNoteV3(vault.files.get(notePath)!, bookId, workspaceId);
    expect(parsed.ok && parsed.value.units[0].noteMarkdown).toBe("**Exact**\r\n用户笔记\r");
  });

  it("rejects overlapping same-book storage activation but lets another book progress", async () => {
    const { notes, vault, hash } = await noteFixture();
    vault.files.set(otherBookPath, bytes(JSON.stringify(otherBook)));
    const entered = deferred<void>(); const release = deferred<void>();
    let held = false;
    vault.hook = async (call, phase) => {
      if (phase === "before" && call.method === "create" && !held) { held = true; entered.resolve(); await release.promise; }
    };
    const first = notes.patch(updateCommand(hash), context());
    await entered.promise;
    expect(await notes.patch(updateCommand(hash), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const claim of await bookNoteOwnershipFiles(workspaceId, otherBookId, otherBook.note.path)) vault.files.set(`${V3_ROOT}/${claim.path}`, claim.bytes);
    const other = await notes.patch(createCommand(otherAnnotationId, otherBookId), { ...context(), bookId: otherBookId });
    expect(other.ok).toBe(true); expect(vault.files.has(otherNotePath)).toBe(true);
    release.resolve(); expect((await first).ok).toBe(true);
  });
});

async function expectedRefreshed(vault: NativeMemoryVault) {
  const checked = validateBookDocumentV3(JSON.parse(decoder.decode(vault.files.get(bookPath)!)));
  if (!checked.ok) throw new Error("Invalid notification fixture");
  const path = `ob-ebook/${checked.value.note.path}`;
  return { bookId, payload: { kind: "refreshed", coverage: { kind: "book-notes-v1", bookId, workspaceId,
    notePath: path, bookHash: await projectionBookHash(checked.value), noteHash: await projectionNoteHash(vault.files.get(path)!) } } };
}

describe("V3 BookNotes book-scoped notifications", () => {
  it("attaches one lazy upstream subscription and filters unrelated books and staging events", async () => {
    const { notes, vault } = await noteFixture();
    vault.files.set(otherBookPath, bytes(JSON.stringify(otherBook)));
    vault.files.set(otherNotePath, ownedEmpty(otherBookId));
    const first = vi.fn(); const second = vi.fn(); const other = vi.fn();
    expect(vault.attaches).toBe(0);
    const offFirst = notes.subscribe(bookId, first); const offSecond = notes.subscribe(bookId, second); const offOther = notes.subscribe(otherBookId, other);
    await settle();
    expect(vault.attaches).toBe(1); expect(first).not.toHaveBeenCalled();
    vault.emit({ kind: "modify", path: otherNotePath });
    await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled(); expect(other).toHaveBeenCalledTimes(1);
    vault.emit({ kind: "create", path: "ob-ebook-staging-12345678-1234-4234-8234-123456789abc/notes/proposed.md" }); await settle();
    expect(first).not.toHaveBeenCalled(); expect(other).toHaveBeenCalledTimes(1);
    vault.emit({ kind: "modify", path: notePath });
    await vi.waitFor(async () => expect(first).toHaveBeenCalledWith(await expectedRefreshed(vault)));
    expect(first).toHaveBeenCalledWith(await expectedRefreshed(vault)); expect(second).toHaveBeenCalledTimes(1);
    offFirst(); offFirst(); expect(vault.detaches).toBe(0);
    offSecond(); expect(vault.detaches).toBe(0); offOther(); expect(vault.detaches).toBe(1);
    vault.savedListeners[0]({ kind: "modify", path: notePath }); await settle();
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
    const offAgain = notes.subscribe(bookId, vi.fn()); expect(vault.attaches).toBe(2); offAgain(); expect(vault.detaches).toBe(2);
  });

  it("rejects callbacks from a detached upstream after a new subscription generation starts", async () => {
    const { notes, vault } = await noteFixture();
    const oldListener = vi.fn();
    const offOld = notes.subscribe(bookId, oldListener);
    await settle();
    const staleUpstream = vault.savedListeners[0];
    offOld();
    const listener = vi.fn();
    const off = notes.subscribe(bookId, listener);
    await settle();
    const readsBeforeStaleEvent = vault.calls.length;
    staleUpstream({ kind: "modify", path: notePath });
    expect(vault.calls).toHaveLength(readsBeforeStaleEvent);
    await settle();
    expect(listener).not.toHaveBeenCalled();
    expect(oldListener).not.toHaveBeenCalled();
    vault.emit({ kind: "modify", path: notePath });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    off();
    expect(vault.attaches).toBe(2);
    expect(vault.detaches).toBe(2);
  });

  it.each(["mutation", "sibling"])("catches a missed ownership event during a %s refresh", async signal => {
    const { notes, store, vault } = await noteFixture();
    const listener = vi.fn();
    const readBinding = vi.spyOn(store, "readBookNoteBinding");
    const off = notes.subscribe(bookId, listener);
    await vi.waitFor(() => expect(readBinding.mock.settledResults[0]?.type).toBe("fulfilled"));
    await settle();
    const end = signal === "mutation" ? notes.beginMutation!(bookId, context()) : null;
    vault.files.delete(forwardClaimPath); // sync can change files without delivering every event
    if (end) end();
    else vault.emit({ kind: "modify", path: otherBookPath });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({
      bookId, payload: expect.objectContaining({ kind: "diagnostic", code: "security-rejected" }),
    }));
    off();
  });

  it("refreshes ownership invalidation and recovery from a changed authority record without notifying unaffected changes", async () => {
    const { notes, vault } = await noteFixture();
    vault.files.set(otherBookPath, bytes(JSON.stringify(otherBook)));
    const originalClaim = vault.files.get(forwardClaimPath)!;
    const listener = vi.fn();
    const off = notes.subscribe(bookId, listener);
    await settle();
    vault.files.set(otherBookPath, bytes(JSON.stringify({ ...otherBook, metadata: { ...otherBook.metadata, title: "Unrelated title edit" } })));
    vault.emit({ kind: "modify", path: otherBookPath });
    await settle();
    expect(listener).not.toHaveBeenCalled();
    vault.files.set(forwardClaimPath, bytes("different owner"));
    vault.emit({ kind: "modify", path: forwardClaimPath });
    await settle();
    expect((await notes.load(bookId, context())).ok).toBe(false);
    expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "diagnostic" }) });
    vault.files.set(forwardClaimPath, originalClaim);
    vault.emit({ kind: "modify", path: forwardClaimPath });
    await settle();
    await vi.waitFor(async () => expect(listener).toHaveBeenLastCalledWith(await expectedRefreshed(vault)));
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it("replays ownership recovery after an overlapping patch fails before active dispatch", async () => {
    const { notes, vault, store, hash, original } = await noteFixture();
    vault.files.set(otherBookPath, bytes(JSON.stringify(otherBook)));
    const originalClaim = vault.files.get(forwardClaimPath)!;
    const listener = vi.fn();
    const off = notes.subscribe(bookId, listener);
    await settle();
    vault.files.set(forwardClaimPath, bytes("different owner"));
    vault.emit({ kind: "modify", path: forwardClaimPath });
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "diagnostic" }) }));

    const recoveryEntered = deferred<void>();
    const releaseRecovery = deferred<void>();
    const stageEntered = deferred<void>();
    const releaseStage = deferred<DomainError>();
    const recoveryLoaded = deferred<void>();
    const readBinding = store.readBookNoteBinding.bind(store);
    let recoveryLookups = 0;
    let recoveryReads = 0;
    store.readBookNoteBinding = async (owner, ctx) => {
      if (ctx.operationId === "v3-notes-notification" && ++recoveryLookups === 2) {
        recoveryEntered.resolve();
        await releaseRecovery.promise;
      }
      return readBinding(owner, ctx);
    };
    vault.hook = async (call, phase) => {
      if (phase === "before" && call.method === "create" && call.path.endsWith("/previous.md")) {
        stageEntered.resolve();
        return await releaseStage.promise;
      }
      if (phase === "after" && call.method === "read" && call.path === notePath &&
        call.context.operationId === "v3-notes-notification" && ++recoveryReads === 2) recoveryLoaded.resolve();
    };
    vault.files.set(forwardClaimPath, originalClaim);
    vault.emit({ kind: "modify", path: forwardClaimPath });
    await recoveryEntered.promise;
    const patch = notes.patch(updateCommand(hash), context());
    await stageEntered.promise;
    releaseRecovery.resolve();
    await recoveryLoaded.promise;
    await settle();
    expect(listener).toHaveBeenCalledTimes(1);
    releaseStage.resolve(failure("pre-dispatch stage create rejected"));
    expect(await patch).toMatchObject({ ok: false, error: { code: "failed" } });
    await vi.waitFor(async () => expect(listener).toHaveBeenLastCalledWith(await expectedRefreshed(vault)));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(vault.calls.some((call) => call.method === "rename")).toBe(false);
    expectBytes(vault.files.get(notePath), original);
    off();
  });

  it("reports a missing embedded note on first subscription and recognizes its external restoration without writing", async () => {
    const { vault, original } = await noteFixture();
    for (const claim of await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path)) vault.files.delete(`${V3_ROOT}/${claim.path}`);
    vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" })));
    vault.files.delete(notePath);
    const store = new V3WorkspaceStore(vault);
    const admitted = await store.validateExistingWorkspace({ ...context(), bookId: undefined });
    if (!admitted.ok) throw new Error(JSON.stringify(admitted));
    const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
    const offset = vault.calls.length, listener = vi.fn();
    const off = notes.subscribe(bookId, listener);
    try {
      await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "missing" }) }));
      vault.files.set(notePath, original); vault.emit({ kind: "create", path: notePath });
      await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "refreshed" }) }));
      expect(vault.calls.slice(offset).some(call => ["mkdir", "create", "write", "rename", "activate", "delete", "cleanup"].includes(call.method))).toBe(false);
    } finally { off(); }
  });

  it("refreshes external delete/rename/binding and marker changes without implicit writes", async () => {
    const { notes, vault, original } = await noteFixture();
    const listener = vi.fn(); const off = notes.subscribe(bookId, listener); await settle();
    const beforeWrites = vault.calls.filter((call) => ["create", "write", "rename", "delete", "cleanup", "mkdir"].includes(call.method)).length;
    vault.files.delete(notePath); vault.emit({ kind: "delete", path: notePath }); await settle();
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "missing", code: "missing" }) }));
    const nextPath = `${V3_ROOT}/notes/renamed.md`;
    vault.files.set(nextPath, original); vault.emit({ kind: "rename", path: nextPath, previousPath: notePath }); await settle();
    expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "missing" }) });
    for (const claim of await bookNoteOwnershipFiles(workspaceId, bookId, "notes/renamed.md")) vault.files.set(`${V3_ROOT}/${claim.path}`, claim.bytes);
    vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/renamed.md" } })));
    vault.emit({ kind: "modify", path: bookPath });
    await vi.waitFor(async () => expect(listener).toHaveBeenLastCalledWith(await expectedRefreshed(vault)));
    const count = listener.mock.calls.length;
    vault.emit({ kind: "modify", path: notePath }); await settle(); expect(listener).toHaveBeenCalledTimes(count);
    vault.emit({ kind: "modify", path: nextPath });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(count + 1));
    vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...marker, workspaceId: "different" })));
    vault.emit({ kind: "modify", path: V3_MARKER }); await settle();
    expect(listener).toHaveBeenLastCalledWith({ bookId, payload: expect.objectContaining({ kind: "diagnostic", code: "security-rejected" }) });
    expect(vault.calls.filter((call) => ["create", "write", "rename", "delete", "cleanup", "mkdir"].includes(call.method))).toHaveLength(beforeWrites);
    off();
  });

  it("coalesces own activation notifications and emits final matched state without transient deletion", async () => {
    const { notes, vault, hash } = await noteFixture();
    const listener = vi.fn(); const off = notes.subscribe(bookId, listener); await settle();
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(true);
    await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    expect(listener.mock.calls.every(([notification]) => notification.bookId === bookId && notification.payload.kind === "refreshed")).toBe(true);
    expect(vault.attaches).toBe(2);
    expect(vault.detaches).toBe(1);
    expect(vault.listeners.size).toBe(1);
    off();
    expect(vault.listeners.size).toBe(0);
  });

  it("refreshes settled own writes even when the Vault port does not echo mutation events", async () => {
    const { notes, vault, hash } = await noteFixture();
    const listener = vi.fn(); const off = notes.subscribe(bookId, listener); await settle();
    vault.emit = () => undefined;
    expect((await notes.patch(updateCommand(hash), context())).ok).toBe(true);
    await vi.waitFor(async () => expect(listener).toHaveBeenCalledWith(await expectedRefreshed(vault)));
    off();
  });

  it("suppresses callbacks after unsubscribe during an asynchronous refresh", async () => {
    const { notes, vault } = await noteFixture();
    const listener = vi.fn(); const off = notes.subscribe(bookId, listener); await settle();
    const entered = deferred<void>(); const release = deferred<void>(); let held = false;
    vault.hook = async (call, phase) => { if (phase === "before" && call.method === "read" && call.path === V3_MARKER && !held) { held = true; entered.resolve(); await release.promise; } };
    vault.emit({ kind: "modify", path: notePath }); await entered.promise; off(); release.resolve(); await settle();
    expect(listener).not.toHaveBeenCalled(); expect(vault.detaches).toBe(1);
  });

  it("reports consumer exceptions and async binding errors through explicit diagnostics", async () => {
    const { notes, vault, diagnostics } = await noteFixture();
    const off = notes.subscribe(bookId, () => { throw new Error("listener failure"); }); await settle();
    vault.emit({ kind: "modify", path: notePath });
    await vi.waitFor(() => expect(diagnostics.some((value) => value.error.message === "BookNotes subscriber threw")).toBe(true));
    vault.hook = (call) => { if (call.method === "read" && call.path === V3_MARKER) throw new Error("marker read failure"); };
    vault.emit({ kind: "modify", path: notePath }); await settle();
    expect(diagnostics.some((value) => value.error.code === "failed" && value.error.message === "BookNotes binding lookup threw")).toBe(true);
    off();
  });
});

describe("standalone real-store notes compatibility with G3 service", () => {
  it("edits and removes a note through the existing service without changing JSON revisions or unrelated bytes", async () => {
    const { notes, vault, store, hash } = await noteFixture();
    const protectedFiles = protectedSnapshots(vault);
    const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: {} as PublicationService, now: () => timestamp });
    const edited = await service.apply({ kind: "edit-note", bookId, annotationId, payload: { expectedEntryHash: hash, userMarkdown: "service-owned intent, Markdown-owned content" } }, context());
    expect(edited).toMatchObject({ ok: true, value: { kind: "note-updated", bookId, annotationId, revision: 0 } });
    if (!edited.ok || edited.value.kind !== "note-updated") throw new Error(JSON.stringify(edited));
    const removed = await service.apply({ kind: "remove-note", bookId, annotationId, payload: { expectedEntryHash: edited.value.entryHash } }, context());
    expect(removed).toMatchObject({ ok: true, value: { kind: "note-removed", revision: 0 } });
    const loaded = await notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units[0].noteMarkdown).toBeNull();
    expectProtected(vault, protectedFiles);
  });
});


describe("V3 verified source-order insertion", () => {
  async function orderedFixture(mode = "exact") {
    const f = await fixture(ownedEmpty());
    const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes("EPUB"))), b => b.toString(16).padStart(2, "0")).join("");
    const make = (id: string, start: number, state = "consistent") => ({ ...annotation, annotationId: id, projectionState: state,
      locator: { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start, end: start + 2 },
        quote: { normalization: "safe-content-utf16-v1", exact: "📚", prefix: "", suffix: "" } } });
    const initial = await patchSemanticBookNoteV3(ownedEmpty(), bookId, workspaceId, createCommand(annotationId));
    if (!initial.ok) throw Error(initial.reason);
    f.vault.files.set(notePath, initial.value.bytes);
    f.vault.files.set(bookPath, bytes(JSON.stringify({ ...book, source: { ...book.source, sha256: sha },
      annotations: [make(annotationId, 20), make(otherAnnotationId, mode === "equal" ? 20 : 2, "pending")] })));
    const close = vi.fn(async (ctx: OperationContext) => okResult(ctx.operationId, undefined));
    const resolve = vi.fn(async (locator: any, ctx: OperationContext) => okResult(ctx.operationId,
      mode === "ambiguous" ? { status: "ambiguous", candidates: [] } : mode === "surrogate-split" ? { status: "missing", reason: "invalid-utf16-boundary" } :
      mode === "source-changed" ? { status: "source-changed", reason: "source-lost" } : { status: "exact", payload: {
        href: locator.payload.href, sectionIndex: 0, start: locator.payload.range.start + (mode === "shifted" ? 1 : 0), end: locator.payload.range.end } }));
    const publication = { open: vi.fn(async (_source: any, ctx: OperationContext, options: any) => {
      expect(options).toEqual({ expectedSha256: sha });
      return okResult(ctx.operationId, { resolveLocator: resolve, close });
    }) } as unknown as PublicationService;
    const notes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: f.store, publicationService: publication });
    return { ...f, notes, publication, close, resolve, initial: initial.value };
  }
  async function batchFixture() {
    const f = await orderedFixture();
    const batch = vi.fn<NonNullable<PublicationService["resolveSourceLocators"]>>(async (request, ctx) => {
      const values: LocatorResolution[] = [];
      for (const input of request.locators) {
        const checked = validateEpubTextLocator(input); if (!checked.ok) throw Error("invalid fixture locator");
        values.push({ status: "exact", payload: { href: checked.value.payload.href, sectionIndex: 7,
          start: checked.value.payload.range.start, end: checked.value.payload.range.end } });
      }
      return okResult(ctx.operationId, values);
    });
    f.publication.resolveSourceLocators = batch;
    return { ...f, batch };
  }
  it("dispatches legacy source proof open on the digest continuation before a later abort", async () => {
    const f = await orderedFixture(), controller = new AbortController();
    const digest = await crypto.subtle.digest("SHA-256", bytes("EPUB"));
    const openObserved: boolean[] = [];
    vi.mocked(f.publication.open).mockImplementationOnce(async (_source, ctx) => {
      openObserved.push(ctx.signal.aborted);
      return errorResult(ctx.operationId, createDomainError(ctx.signal.aborted ? "cancelled" : "missing"));
    });
    const actualDigest = crypto.subtle.digest.bind(crypto.subtle);
    const intercept = vi.spyOn(crypto.subtle, "digest").mockImplementation((algorithm, data) => {
      if (!ArrayBuffer.isView(data) || decoder.decode(data) !== "EPUB") return actualDigest(algorithm, data);
      const ready = Promise.resolve(digest);
      void ready.then(() => queueMicrotask(() => controller.abort()));
      return ready;
    });
    try {
      expect(await f.notes.patch(createCommand(otherAnnotationId), context(controller))).toMatchObject({ ok: false, error: { code: "missing" } });
      expect(openObserved).toEqual([false]);
      expect(controller.signal.aborted).toBe(true);
      expect(f.vault.calls.some((call) => call.method === "activate")).toBe(false);
    } finally { intercept.mockRestore(); }
  });

  it("G4 batch source proof preserves current bytes/order and all pre/post activation source reads without reopening", async () => {
    const f = await batchFixture(); f.vault.calls.splice(0);
    expect(await f.notes.patch(createCommand(otherAnnotationId), context())).toMatchObject({ ok: true, value: { placement: { kind: "source-order" } } });
    expect(f.batch).toHaveBeenCalledTimes(1); expect(f.publication.open).not.toHaveBeenCalled(); expect(f.close).not.toHaveBeenCalled();
    const request = f.batch.mock.calls[0][0];
    expect(request.source).toEqual({ sourceId: bookId, format: "epub", relativePath: book.source.path });
    expect(Array.from(request.bytes)).toEqual(Array.from(bytes("EPUB"))); expect(request.expectedByteSize).toBe(4);
    expect(request.locators.map(input => input.payload.range)).toEqual([{ unit: "utf16", start: 2, end: 4 }, { unit: "utf16", start: 20, end: 22 }]);
    // One proof read, one pre-activation check, and both committed/settled post-activation checks.
    expect(f.vault.calls.filter(call => call.method === "read" && call.path === `${V3_ROOT}/library/original.epub`)).toHaveLength(4);
    const after = f.vault.files.get(notePath)!, parsed = await parseSemanticBookNoteV3(after, bookId, workspaceId);
    expect(parsed.ok && parsed.value.units.map(unit => unit.annotationId)).toEqual([otherAnnotationId, annotationId]);
    if (!parsed.ok) throw Error(parsed.reason);
    const preserved = parsed.value.units[1]; expect(preserved.entryHash).toBe(f.initial.receipt.entryHash);
    const beforeParsed = await parseSemanticBookNoteV3(f.initial.bytes, bookId, workspaceId);
    if (!beforeParsed.ok) throw Error(beforeParsed.reason);
    const original = beforeParsed.value.units[0];
    expectBytes(after.subarray(preserved.start, preserved.end), f.initial.bytes.subarray(original.start, original.end));
  });
  it("rejects a same-size last-byte edit during the pre-activation EPUB comparison", async () => {
    const f = await batchFixture();
    const path = `${V3_ROOT}/library/original.epub`;
    let reads = 0;
    f.vault.hook = (call, phase) => {
      if (call.method !== "read" || call.path !== path || phase !== "before" || ++reads !== 2) return;
      const changed = f.vault.files.get(path)!.slice();
      changed[changed.length - 1] ^= 1;
      f.vault.files.set(path, changed);
    };
    expect(await f.notes.patch(createCommand(otherAnnotationId), context())).toMatchObject({
      ok: false, error: { code: "source-changed" },
    });
    expect(reads).toBe(2);
    expectBytes(f.vault.files.get(notePath)!, f.initial.bytes);
    expect(f.vault.calls.some(call => call.method === "activate" && call.path === notePath)).toBe(false);
  });

  it.each([false, true])("deferred create retirement checks the source at receipt without a pre-cleanup read (source replaced=%s)", async replace => {
    const f = await batchFixture(), ctx = context(), end = f.notes.beginMutation!(bookId, ctx);
    const path = `${V3_ROOT}/library/original.epub`;
    let activated = false;
    f.vault.calls.splice(0);
    f.vault.hook = (call, phase) => {
      if (call.method === "activate" && phase === "after") {
        activated = true;
        if (replace) f.vault.files.set(path, bytes("changed after Note activation"));
      }
    };
    try {
      const result = await f.notes.patch(createCommand(otherAnnotationId), ctx);
      expect(activated).toBe(true);
      if (replace) expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } });
      else expect(result).toMatchObject({ ok: true, value: { placement: { kind: "source-order" } } });
      expect(f.vault.calls.filter(call => call.method === "read" && call.path === path)).toHaveLength(3);
      expect([...f.vault.files.keys()].some(key => key.endsWith("/notes/previous.md"))).toBe(true);
    } finally { end(); }
  });
  it.each(["bad-capability", "count", "operation", "bytes", "source", "locator", "nested-range", "context", "failed", "throw", "unsupported", "cancelled"])("G4 batch proof does not fallback or mutate assets for %s", async mode => {
    const f = await batchFixture(), before = f.vault.files.get(notePath)!, original = f.batch.getMockImplementation()!;
    if (mode === "bad-capability") f.publication.resolveSourceLocators = true as never;
    f.batch.mockImplementationOnce(async (request, ctx) => {
      if (mode === "throw") throw Error("teardown failed");
      if (["failed", "unsupported", "cancelled"].includes(mode)) return errorResult(ctx.operationId, createDomainError(mode as "failed" | "unsupported" | "cancelled"));
      const result = await original(request, ctx);
      if (mode === "count") return okResult(ctx.operationId, []);
      if (mode === "operation") return { ...result, operationId: "foreign-operation" };
      if (mode === "bytes") request.bytes.fill(0);
      if (mode === "source") request.source.sourceId = "foreign-source";
      if (mode === "nested-range") {
        const checked = validateEpubTextLocator(request.locators[0]);
        if (!checked.ok) throw Error("invalid fixture locator");
        checked.value.payload.range.end++;
      }
      if (mode === "locator") request.locators[0].payload = { ...request.locators[0].payload, href: "foreign.xhtml" };
      if (mode === "context") ctx.generation++;
      return result;
    });
    const patched = await f.notes.patch(createCommand(otherAnnotationId), context());
    expect(patched).toMatchObject({ ok: false });
    if (mode === "nested-range") expect(patched).toMatchObject({ error: { code: "security-rejected" } });
    expect(f.publication.open).not.toHaveBeenCalled(); expectBytes(f.vault.files.get(notePath), before);
    expect(f.vault.calls.some(call => call.method === "activate" || call.method === "rename")).toBe(false);
  });
  it.each(["hole", "inherited"])("G4 dense source proof rejects %s results before staging or fallback", async mode => {
    const f = await batchFixture(), before = Uint8Array.from(f.vault.files.get(notePath)!);
    f.batch.mockImplementationOnce(async (request, ctx) => {
      const values = new Array<LocatorResolution>(request.locators.length);
      if (mode === "inherited") Object.setPrototypeOf(values, Object.assign(Object.create(Array.prototype), {
        0: { status: "missing", reason: "not-found" }, 1: { status: "missing", reason: "not-found" },
      }));
      return okResult(ctx.operationId, values);
    });
    expect(await f.notes.patch(createCommand(otherAnnotationId), context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.publication.open).not.toHaveBeenCalled(); expectBytes(f.vault.files.get(notePath), before);
    expect(f.vault.calls.some(call => call.method === "activate" || call.method === "rename")).toBe(false);
  });
  it.each(["shifted", "reordered", "fractional", "ambiguous"])("G4 batch exact proof cannot invent order for %s", async mode => {
    const f = await batchFixture(), before = f.vault.files.get(notePath)!, original = f.batch.getMockImplementation()!;
    f.batch.mockImplementationOnce(async (request, ctx) => {
      const result = await original(request, ctx); if (!result.ok) return result;
      const values = structuredClone([...result.value]);
      if (mode === "reordered") values.reverse();
      else if (mode === "ambiguous") values[0] = { status: "ambiguous", candidates: [{ href: "chapter.xhtml", sectionIndex: 0 }, { href: "chapter.xhtml", sectionIndex: 1 }] };
      else if (values[0].status === "exact") values[0].payload = { ...values[0].payload, [mode === "shifted" ? "start" : "sectionIndex"]: mode === "shifted" ? 3 : 0.5 };
      return okResult(ctx.operationId, values);
    });
    expect(await f.notes.patch(createCommand(otherAnnotationId), context())).toMatchObject({ ok: true, value: { placement: { kind: "safe-append", reason: "unproved-position" } } });
    expectBytes(f.vault.files.get(notePath)!.subarray(0, before.length), before); expect(f.publication.open).not.toHaveBeenCalled();
  });
  it.each(["late-source", "late-book", "late-note", "post-activation-source"])("G4 batch proof keeps existing fresh/CAS protection for %s", async mode => {
    const f = await batchFixture(), before = f.vault.files.get(notePath)!; let hit = false;
    f.vault.hook = (call, phase) => {
      const trigger = mode === "post-activation-source" ? call.method === "activate" && phase === "after"
        : call.method === "create" && call.path.endsWith("/notes/previous.md") && phase === "after";
      if (hit || !trigger) return; hit = true;
      if (mode.endsWith("source")) f.vault.files.set(`${V3_ROOT}/library/original.epub`, bytes("changed source"));
      if (mode === "late-note") f.vault.files.set(notePath, bytes(decoder.decode(before) + "external raw draft"));
      if (mode === "late-book") { const doc = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!)); doc.revision++; f.vault.files.set(bookPath, bytes(JSON.stringify(doc))); }
    };
    const result = await f.notes.patch(createCommand(otherAnnotationId), context()); expect(hit).toBe(true); expect(result.ok).toBe(false);
    if (mode === "post-activation-source") expect(result).toMatchObject({ error: { code: "partial", cause: { verifiedCommitted: true } } });
    else { expectBytes(f.vault.files.get(notePath), mode === "late-note" ? bytes(decoder.decode(before) + "external raw draft") : before);
      expect(f.vault.calls.some(call => call.method === "activate" || call.method === "rename")).toBe(false); }
    expect(f.publication.open).not.toHaveBeenCalled();
  });
  it("inserts a reverse-position new unit using verified current source, not chapter labels", async () => {
    const f = await orderedFixture();
    const result = await f.notes.patch(createCommand(otherAnnotationId), context());
    expect(result).toMatchObject({ ok: true, value: { placement: { kind: "source-order" } } });
    const loaded = await f.notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units.map(unit => unit.annotationId)).toEqual([otherAnnotationId, annotationId]);
    expect(loaded.ok && loaded.value.units[1].entryHash).toBe(f.initial.receipt.entryHash);
    expect(f.publication.open).toHaveBeenCalledTimes(1); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it.each(["ambiguous", "surrogate-split", "shifted"])("keeps unknown %s positions as an explicit safe append", async mode => {
    const f = await orderedFixture(mode); const before = f.vault.files.get(notePath)!;
    const result = await f.notes.patch(createCommand(otherAnnotationId), context());
    expect(result).toMatchObject({ ok: true, value: { placement: { kind: "safe-append", reason: "unproved-position" } } });
    expectBytes(f.vault.files.get(notePath)!.subarray(0, before.length), before);
    const loaded = await f.notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units.map(unit => unit.annotationId)).toEqual([annotationId, otherAnnotationId]);
    expect(f.close).toHaveBeenCalledTimes(1);
  });
  it("keeps equal source positions stable after existing units", async () => {
    const f = await orderedFixture("equal");
    expect(await f.notes.patch(createCommand(otherAnnotationId), context())).toMatchObject({ ok: true, value: { placement: { kind: "source-order" } } });
    const loaded = await f.notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units.map(unit => unit.annotationId)).toEqual([annotationId, otherAnnotationId]);
  });
  it.each(["wrong-source", "late-source", "late-book", "late-note", "resolution-source-changed", "close-failure"])("refuses %s without overwriting any active knowledge", async mode => {
    const f = await orderedFixture(mode === "resolution-source-changed" ? "source-changed" : "exact");
    const before = f.vault.files.get(notePath)!; let hit = false;
    if (mode === "wrong-source") f.vault.files.set(`${V3_ROOT}/library/original.epub`, bytes("WRONG"));
    if (mode === "close-failure") f.close.mockImplementationOnce(async ctx => errorResult(ctx.operationId, createDomainError("failed")));
    f.vault.hook = (call, phase) => {
      if (hit || call.method !== "create" || !call.path.endsWith("/notes/previous.md") || phase !== "after") return;
      hit = true;
      if (mode === "late-source") f.vault.files.set(`${V3_ROOT}/library/original.epub`, bytes("FOREIGN SOURCE"));
      if (mode === "late-book") { const current = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!)); current.revision++; f.vault.files.set(bookPath, bytes(JSON.stringify(current))); }
      if (mode === "late-note") f.vault.files.set(notePath, bytes(decoder.decode(before) + "External free content\r\n"));
    };
    const result = await f.notes.patch(createCommand(otherAnnotationId), context());
    expect(result.ok).toBe(false);
    expectBytes(f.vault.files.get(notePath), mode === "late-note" ? bytes(decoder.decode(before) + "External free content\r\n") : before);
    expect(f.vault.calls.some(call => call.method === "activate" || call.method === "rename")).toBe(false);
    if (mode !== "wrong-source") expect(f.close).toHaveBeenCalledTimes(1);
  });
  it.each(["other-pending", "pending-delete", "orphan", "opaque", "missing-capability"])("never guesses order across %s", async mode => {
    const f = await orderedFixture(); const current = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!));
    if (mode === "other-pending") current.annotations[0].projectionState = "pending";
    if (mode === "pending-delete") current.tombstones = [{ annotationId, status: "pending", expectedEntryHash: f.initial.receipt.entryHash, createdAt: timestamp }];
    if (mode === "orphan") current.annotations = current.annotations.filter((item: any) => item.annotationId !== annotationId);
    if (mode === "opaque") { current.annotations[0].locator.range = {}; current.annotations[0].locator.quote = {}; }
    f.vault.files.set(bookPath, bytes(JSON.stringify(current)));
    const notes = mode === "missing-capability" ? createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: f.store }) : f.notes;
    const result = await notes.patch(createCommand(otherAnnotationId), context());
    expect(result).toMatchObject({ ok: true, value: { placement: { kind: "safe-append" } } });
    expectBytes(f.vault.files.get(notePath)!.subarray(0, f.initial.bytes.length), f.initial.bytes);
    if (mode !== "opaque") expect(f.publication.open).not.toHaveBeenCalled();
  });

  it("reports a late source change after activation as committed partial without rolling back knowledge", async () => {
    const f = await orderedFixture(); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "activate" && phase === "after") { hit = true; f.vault.files.set(`${V3_ROOT}/library/original.epub`, bytes("late foreign source")); }
    };
    const result = await f.notes.patch(createCommand(otherAnnotationId), context());
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: true } } });
    const loaded = await f.notes.load(bookId, context());
    expect(loaded.ok && loaded.value.units.map(unit => unit.annotationId)).toEqual([otherAnnotationId, annotationId]);
    expect(loaded.ok && loaded.value.units[1].entryHash).toBe(f.initial.receipt.entryHash);
    expect([...f.vault.files.keys()].some(path => isJsonStagingRoot(artifactRootForPath(path)) && path.endsWith("previous.md"))).toBe(true);
    expectBytes(f.vault.files.get(`${V3_ROOT}/library/original.epub`), bytes("late foreign source"));
  });
  it.each(["source-input", "sha-options", "resolve-input", "resolve-operation", "close-operation", "close-value"])("rejects an untrustworthy %s proof and closes the source handle", async mode => {
    const f = await orderedFixture(); const before = f.vault.files.get(notePath)!;
    if (mode === "source-input" || mode === "sha-options") {
      const original = f.publication.open.bind(f.publication);
      vi.spyOn(f.publication, "open").mockImplementationOnce(async (source, ctx, options) => {
        const result = await original(source, ctx, options);
        if (mode === "source-input") source.sourceId = "foreign-source";
        if (mode === "sha-options" && options) options.expectedSha256 = "0".repeat(64);
        return result;
      });
    }
    if (mode === "resolve-input") {
      const original = f.resolve.getMockImplementation()!;
      f.resolve.mockImplementationOnce(async (locator, ctx) => { const result = await original(locator, ctx); locator.payload.href = "foreign.xhtml"; return result; });
    }
    if (mode === "resolve-operation") f.resolve.mockImplementationOnce(async () => okResult("foreign-operation", { status: "exact", payload: { href: "chapter.xhtml", sectionIndex: 0, start: 2, end: 4 } }));
    if (mode === "close-operation") f.close.mockImplementationOnce(async () => okResult("foreign-operation", undefined));
    if (mode === "close-value") f.close.mockImplementationOnce(async ctx => okResult(ctx.operationId, "not void") as unknown as Result<undefined>);
    expect((await f.notes.patch(createCommand(otherAnnotationId), context())).ok).toBe(false);
    expectBytes(f.vault.files.get(notePath), before);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.vault.calls.some(call => call.method === "activate" || call.method === "rename")).toBe(false);
  });

});


describe("G4 optional coverage preserves native read boundaries", () => {
  it.each(["throws", "invalid", "changes"])("omits auxiliary %s evidence without swallowing original errors", async mode => {
    const f = await noteFixture(), read = f.store.readBook.bind(f.store);
    let attempts = 0;
    vi.spyOn(f.store, "readBook").mockImplementation(async (id, ctx) => {
      if (ctx.operationId.endsWith("-coverage")) {
        attempts++;
        if (mode === "throws") throw Error("Controlled auxiliary read failure");
        if (mode === "invalid") return okResult(ctx.operationId, { invalid: true });
        const value = await read(id, ctx);
        if (value.ok && attempts === 2) return okResult(ctx.operationId, { ...value.value, metadata: { ...book.metadata, title: "Unstable auxiliary observation" } });
        return value;
      }
      return read(id, ctx);
    });
    const result = await f.notes.load(bookId, context()); expect(attempts).toBe(2);
    expect(result.ok).toBe(true); if (!result.ok) throw Error("Original read failed");
    expect(result.value.coverage).toBeUndefined(); expectBytes(f.vault.files.get(notePath), f.original);
    f.vault.hook = call => call.method === "read" && call.path === notePath ? failure("Original note read must still fail") : undefined;
    expect(await f.notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "failed" } });
  });
  it("keeps final raw and binding verification after auxiliary hashing/read work", async () => {
    const f = await noteFixture(), read = f.store.readBook.bind(f.store); let auxiliary = 0, changed = false;
    vi.spyOn(f.store, "readBook").mockImplementation(async (id, ctx) => {
      const value = await read(id, ctx);
      if (ctx.operationId.endsWith("-coverage") && ++auxiliary === 2) {
        f.vault.files.set(notePath, bytes(decoder.decode(f.original) + "\r\nLate free bytes\r\n")); changed = true;
      }
      return value;
    });
    expect(await f.notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(changed).toBe(true);
    expect(decoder.decode(f.vault.files.get(notePath)!)).toContain("Late free bytes");
  });
  it("captures orphan raw input but never grants coverage to missing or duplicate files", async () => {
    const f = await noteFixture();
    f.vault.files.set(bookPath, bytes(JSON.stringify({ ...book, annotations: [] })));
    const orphan = await f.notes.load(bookId, context());
    expect(orphan).toMatchObject({ ok: true, value: { coverage: { kind: "book-notes-v1" }, units: [{ annotationId }] } });
    const parsed = await parseSemanticBookNoteV3(f.original, bookId, workspaceId); if (!parsed.ok) throw Error(parsed.reason);
    const unit = parsed.value.units[0];
    f.vault.files.set(notePath, bytes(decoder.decode(f.original) + "\n" + decoder.decode(f.original.subarray(unit.start, unit.end))));
    expect((await f.notes.load(bookId, context())).ok).toBe(false);
    f.vault.files.delete(notePath);
    expect(await f.notes.load(bookId, context())).toMatchObject({ ok: false, error: { code: "missing" } });
  });
});

describe("embedded semantic snapshot validation", () => {
  async function embeddedFixture() {
    const f = await noteFixture(), vault = f.vault;
    for (const claim of await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path)) vault.files.delete(`${V3_ROOT}/${claim.path}`);
    const embedded = { ...marker, schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" };
    vault.files.set(V3_MARKER, bytes(JSON.stringify(embedded)));
    const store = new V3WorkspaceStore(vault);
    expect((await store.validateExistingWorkspace({ ...context(), bookId: undefined })).ok).toBe(true);
    const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
    return { ...f, embedded, store, notes };
  }
  it("reuses derivation, never Book authority or consumer DTOs, and forgets the parse when the business scope ends", async () => {
    const { vault, notes, original } = await embeddedFixture();
    const wire = await parseSemanticBookNoteV3(original, bookId, workspaceId);
    if (!wire.ok) throw Error(wire.reason);
    const unit = wire.value.units[0], template = decoder.decode(original.subarray(unit.start, unit.end));
    const ids = Array.from({ length: 300 }, (_, i) => `${i.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`);
    const markdown = decoder.decode(original.subarray(0, unit.start)) + ids.map(id => template.replaceAll(annotationId, id)).join("\n");
    vault.files.set(notePath, bytes(markdown));
    const end = notes.beginMutation!(bookId, context()), digest = vi.spyOn(crypto.subtle, "digest");
    const observe = async () => {
      const result = await notes.loadMutationObservation!(bookId, context());
      if (!result.ok || !result.value) throw Error("Missing joint observation");
      return result.value;
    };
    try {
      const before = await observe(); expect(before.aggregate.units).toHaveLength(300);
      expect(digest.mock.calls.length).toBeGreaterThanOrEqual(300);
      const hash = before.aggregate.units[0].entryHash;
      before.aggregate.units[0].entryHash = "tampered DTO";
      const current = JSON.parse(decoder.decode(vault.files.get(bookPath)));
      current.metadata.title = "Edited while saving"; vault.files.set(bookPath, bytes(JSON.stringify(current)));
      const start = vault.calls.length; digest.mockClear();
      const after = await observe();
      expect(after.book.metadata.title).toBe(current.metadata.title); expect(after.aggregate.units[0].entryHash).toBe(hash);
      expect(digest).not.toHaveBeenCalled();
      const reads = vault.calls.slice(start).filter(c => c.method === "read").map(c => c.path);
      expect(reads).toEqual(expect.arrayContaining([V3_MARKER, bookPath, notePath]));
      vault.files.set(notePath, bytes(markdown + "\nExternal free text\n"));
      expect((await observe()).aggregate.units).toHaveLength(300);
      expect(digest.mock.calls.length).toBeGreaterThanOrEqual(300);
      end(); digest.mockClear(); await observe(); expect(digest.mock.calls.length).toBeGreaterThanOrEqual(300);
    } finally { end(); digest.mockRestore(); }
  });
  it.each([false, true])("detects an external edit between the first sample and verification (subscribed=%s)", async subscribed => {
    const { vault, notes, original } = await embeddedFixture();
    const stop = subscribed ? notes.subscribe(bookId, vi.fn()) : undefined;
    await settle();
    const external = bytes(decoder.decode(original) + "\nExternal edit\n");
    try {
      expect((await notes.load(bookId, context())).ok).toBe(true);
      const end = notes.beginMutation!(bookId, context());
      let edited = false;
      vault.hook = (call, phase) => {
        if (!edited && call.method === "read" && call.path === notePath && phase === "after") {
          edited = true;
          vault.files.set(notePath, external);
        }
      };
      try {
        expect(await notes.loadMutationObservation!(bookId, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(edited).toBe(true);
        expectBytes(vault.files.get(notePath)!, external);
      } finally { end(); }
    } finally { stop?.(); }
  });

  it("reuses only the Reader parse on first edit and verifies both fresh observations", async () => {
    const { vault, notes, store } = await embeddedFixture();
    const stop = notes.subscribe(bookId, vi.fn());
    await settle();
    const read = vi.spyOn(store, "readEmbeddedNoteSnapshot");
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect((await notes.load(bookId, context())).ok).toBe(true);
      const end = notes.beginMutation!(bookId, context());
      try {
        const offset = vault.calls.length;
        read.mockClear(); digest.mockClear();
        const current = await notes.loadMutationObservation!(bookId, context());
        expect(current).toMatchObject({ ok: true, value: { aggregate: { units: [{ annotationId }] } } });
        expect(read.mock.calls.map(([, , phase]) => phase)).toEqual(["sample", "verify"]);
        expect(vault.calls.slice(offset).filter(call => call.method === "read" && call.path === notePath)).toHaveLength(4);
        expect(digest).not.toHaveBeenCalled();
      } finally { end(); }
      stop(); await settle(); digest.mockClear();
      expect((await notes.loadMutationObservation!(bookId, context())).ok).toBe(true);
      expect(digest).toHaveBeenCalled();
    } finally {
      stop(); read.mockRestore(); digest.mockRestore();
    }
  });

  it.each(["late-edit", "foreign", "removed"] as const)("cannot reuse a previous parse across %s", async mode => {
    const { vault, notes, store, original } = await embeddedFixture(), end = notes.beginMutation!(bookId, context());
    try {
      expect((await notes.loadMutationObservation!(bookId, context())).ok).toBe(true);
      if (mode === "late-edit") {
        const check = store.readEmbeddedNoteSnapshot.bind(store);
        vi.spyOn(store, "readEmbeddedNoteSnapshot").mockImplementationOnce(async (...args) => {
          expect(args[2]).toBe("verify"); const observed = await check(...args);
          vault.files.set(notePath, bytes(decoder.decode(original) + "\nLate external edit\n")); return observed;
        });
      } else if (mode === "removed") vault.files.delete(notePath);
      else vault.files.set(notePath, bytes(decoder.decode(original).replace(`bookId: ${bookId}`, `bookId: ${otherBookId}`)));
      expect((await notes.loadMutationObservation!(bookId, context())).ok).toBe(false);
    } finally { end(); }
  });
  it.each(["stable", "book-edit", "note-edit", "last-note-edit", "rebound", "missing", "marker-change"] as const)("only returns current data after %s", async mode => {
    const f = await embeddedFixture(), { vault, store, notes, embedded } = f;
    const snapshot = store.readEmbeddedNoteSnapshot.bind(store);
    const calls = vi.spyOn(store, "readEmbeddedNoteSnapshot").mockImplementation(async (id, ctx, phase) => {
      const observed = await snapshot(id, ctx, phase);
      if (phase === "sample" && mode === "book-edit") vault.files.set(bookPath, bytes(JSON.stringify({ ...book, metadata: { ...book.metadata, title: "Changed outside Reader" } })));
      if (phase === "sample" && mode === "missing") vault.files.delete(notePath);
      if (phase === "sample" && mode === "marker-change") vault.files.set(V3_MARKER, bytes(JSON.stringify({ ...embedded, workspaceId: "other-workspace" })));
      if (phase === "sample" && mode === "rebound") {
        vault.files.set(`${V3_ROOT}/notes/new.md`, f.original);
        vault.files.set(bookPath, bytes(JSON.stringify({ ...book, note: { ...book.note, path: "notes/new.md" } })));
      }
      if ((phase === "sample" && mode === "note-edit") || (phase === "verify" && mode === "last-note-edit")) vault.files.set(notePath, bytes(decoder.decode(f.original) + "\nUser edit\n"));
      return observed;
    });
    const offset = vault.calls.length, result = await notes.load(bookId, context());
    expect(calls.mock.calls.map(call => call[2])).toEqual(["sample", "verify"]);
    if (mode === "stable" || mode === "book-edit") {
      expect(result).toMatchObject({ ok: true, value: { units: [{ annotationId }] } });
      if (!result.ok) throw Error("load failed");
      if (mode === "stable") expect(result.value.coverage?.noteHash).toBe(await projectionNoteHash(f.original));
      else expect(result.value.coverage).toBeUndefined();
    } else expect(result.ok).toBe(false);
    expect(vault.calls.slice(offset).some(call => ["mkdir", "create", "write", "rename", "activate", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
});

describe("G4 auxiliary hash failure", () => {
  it("omits failed whole-note coverage hashing while retaining semantic parsing and final raw checks", async () => {
    const f = await noteFixture(), digest = crypto.subtle.digest.bind(crypto.subtle); let triggered = false;
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, input) => {
      const current = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
      if (current.length === f.original.length && current.every((byte, index) => byte === f.original[index])) {
        triggered = true; throw Error("Optional complete-note digest unavailable");
      }
      return digest(algorithm, input);
    });
    try {
      const result = await f.notes.load(bookId, context());
      expect(triggered).toBe(true); expect(result.ok).toBe(true); if (!result.ok) throw Error("Original parsing failed");
      expect(result.value.coverage).toBeUndefined(); expect(result.value.units[0].entryHash).toBe(f.hash);
      expectBytes(f.vault.files.get(notePath), f.original);
    } finally { spy.mockRestore(); }
  });
});

describe("BookNotes reuse during a Reader subscription", () => {
  it("avoids reparsing identical Markdown while repeating reads and revalidating book coverage", async () => {
    const f = await noteFixture();
    const parsed = await parseSemanticBookNoteV3(f.original, bookId, workspaceId);
    if (!parsed.ok) throw Error(parsed.reason);
    const unit = parsed.value.units[0], template = decoder.decode(f.original.subarray(unit.start, unit.end));
    const ids = Array.from({ length: 300 }, (_, i) =>
      `${i.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`);
    const markdown = decoder.decode(f.original.subarray(0, unit.start)) +
      ids.map(id => template.replaceAll(annotationId, id)).join("\n");
    f.vault.files.set(notePath, bytes(markdown));

    const off = f.notes.subscribe(bookId, vi.fn());
    await settle();
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const load = async () => {
        const offset = f.vault.calls.length;
        const result = await f.notes.load(bookId, context());
        expect(result.ok).toBe(true);
        if (!result.ok) throw Error("note load failed");
        const noteReads = f.vault.calls.slice(offset)
          .filter(call => call.method === "read" && call.path === notePath).length;
        return { aggregate: result.value, noteReads };
      };

      const cold = await load();
      expect(digest.mock.calls.length).toBeGreaterThanOrEqual(ids.length);
      const originalHash = cold.aggregate.units[0].entryHash;
      cold.aggregate.units[0].entryHash = "mutated in consumer";
      digest.mockClear();

      const warm = await load();
      expect(warm.aggregate.units[0].entryHash).toBe(originalHash);
      expect(warm.aggregate.coverage).toEqual(cold.aggregate.coverage);
      expect(warm.noteReads).toBe(cold.noteReads);
      expect(warm.noteReads).toBeGreaterThanOrEqual(2);
      expect(digest.mock.calls.length).toBeLessThan(12);
      expect(cold.aggregate.coverage).toBeDefined();

      // The exact byte comparison also catches an external edit without a Vault event.
      f.vault.files.set(notePath, bytes(markdown.replace("Original note", "original note")));
      expect(decoder.decode(f.vault.files.get(notePath)) === markdown).toBe(false);
      const edited = await load();
      expect(edited.aggregate.coverage?.noteHash).not.toBe(warm.aggregate.coverage?.noteHash);

      off();
      digest.mockClear();
      await load();
      expect(digest.mock.calls.length).toBeGreaterThanOrEqual(ids.length);
    } finally {
      off();
      digest.mockRestore();
    }
  });
});

describe("G4 coverage representative read cost", () => {
  it.each([1, 300])("measures independent physical read/hash/binding work for %s units", async count => {
    const f = await noteFixture(), parsed = await parseSemanticBookNoteV3(f.original, bookId, workspaceId);
    if (!parsed.ok) throw Error(parsed.reason);
    const unit = parsed.value.units[0], template = decoder.decode(f.original.subarray(unit.start, unit.end));
    const ids = Array.from({ length: count }, (_, index) => index === 0 ? annotationId : `${index.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`);
    f.vault.files.set(notePath, bytes(decoder.decode(f.original.subarray(0, unit.start)) + ids.map(id => template.replaceAll(annotationId, id)).join("\n") + decoder.decode(f.original.subarray(unit.end))));
    f.vault.files.set(bookPath, bytes(JSON.stringify({ ...book, annotations: ids.map(id => ({ ...annotation, annotationId: id })) })));
    const reads = vi.spyOn(f.store, "readBook"), bindings = vi.spyOn(f.store, "readBookNoteBinding"), digest = vi.spyOn(crypto.subtle, "digest");
    const measurements: any[] = [];
    try {
      const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: {
        inspect: async (_source, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
        open: async (_source, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
      } });
      for (const operation of ["aggregate", "projection"]) {
        reads.mockClear(); bindings.mockClear(); digest.mockClear(); f.vault.calls.splice(0);
        const start = performance.now();
        const result = operation === "aggregate" ? await f.notes.load(bookId, context()) : await service.queryBook!(bookId, context());
        const durationMs = performance.now() - start; expect(result.ok).toBe(true);
        measurements.push({ operation, durationMs, bookReads: reads.mock.calls.length, auxiliaryBookReads: reads.mock.calls.filter(([, ctx]) => ctx.operationId.endsWith("-coverage")).length,
          bindings: bindings.mock.calls.length, digests: digest.mock.calls.length, noteReads: f.vault.calls.filter(call => call.method === "read" && call.path === notePath).length,
          physicalReads: f.vault.calls.filter(call => call.method === "read").length,
          coverage: result.ok && "coverage" in result.value });
      }
      const environment = Reflect.get(globalThis, "process") as { env: Record<string, string | undefined> };
      const directory = environment.env.OB_EBOOK_COVERAGE_COST_DIR;
      if (directory) {
        const { writeFileSync } = await import("node:fs");
        const writeUnique = writeFileSync as (path: string, data: string, options: { flag: "wx" }) => void;
        writeUnique(`${directory}/coverage-cost-${environment.env.OB_EBOOK_COVERAGE_COST_LABEL || "current"}-${count}.json`, JSON.stringify({ count, markdownBytes: f.vault.files.get(notePath)!.length,
          bookBytes: f.vault.files.get(bookPath)!.length, measurements, qualification: "Single disposable Node fixture sample; call accounting, not device performance acceptance." }, null, 2), { flag: "wx" });
      }
    } finally { reads.mockRestore(); bindings.mockRestore(); digest.mockRestore(); }
  });
});
