import { afterEach, describe, expect, it, vi } from "vitest";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { bookArtifactFollowThrough } from "../src/data/book-artifact-scopes";
import { artifactBasename, artifactRootForPath, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { retirementDiskVault, type RetirementDiskVaultOptions } from "./helpers/retirement-disk-vault";

const fixtures: ReturnType<typeof retirementDiskVault>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose(); });
const disk = (options: RetirementDiskVaultOptions = {}) => { const fixture = retirementDiskVault(options); fixtures.push(fixture); return fixture; };
const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "retirement-workspace", createdAt: "2026-11-02T00:00:00.000Z" };
const bookId = "12345678-1234-4234-8234-123456789abc";
const source = encode("disposable EPUB retirement fixture");
const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
const initialState = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 } as const;
function take<T>(result: Result<T>): T { if (!result.ok) throw new Error(result.error.message ?? result.error.code); return result.value; }
async function recoveryDigest(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
  const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const entries: unknown[] = V3_DIRECTORIES.map(path => [path, "folder"]);
  for (const [path, bytes] of [...files].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    entries.push([path, "file", bytes.length, await digest(bytes)]);
  }
  return digest(encode(JSON.stringify(entries)));
}
async function seed(exclusive = false, options: RetirementDiskVaultOptions = {}) {
  const f = disk(options);
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(path => `${V3_ROOT}/${path}`)]) f.mkdir(path);
  f.write(V3_MARKER, encode(marker));
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", source)), byte => byte.toString(16).padStart(2, "0")).join("");
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Retirement fixture", authors: [], format: "epub" },
    source: { path: "library/retirement.epub", sha256: sha, byteSize: source.length },
    note: { path: "notes/retirement.md", format: "reading-notes-v3" }, annotations: [],
    createdAt: "2026-11-02T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z" } as const;
  f.write(`${V3_ROOT}/${book.source.path}`, source); f.write(bookPath, encode(book)); f.write(statePath, encode(initialState));
  if (exclusive) f.enableExclusiveRetirement();
  const store = new V3WorkspaceStore(f.adapter); take(await store.validateExistingWorkspace(context()));
  return { ...f, store, book: JSON.parse(JSON.stringify(book)) };
}
async function writeState(f: Awaited<ReturnType<typeof seed>>, revision: number, ctx = context()) {
  return f.store.writeState({ bookId, precondition: { kind: "update", expectedRevision: revision - 1 },
    expectedState: { ...initialState, revision: revision - 1 }, expectedSource: f.book.source,
    payload: { ...initialState, revision } }, ctx);
}
const stageRoots = (f: ReturnType<typeof disk>) => [
  ...f.lookup("").children,
  ...(f.lookup(V3_ARTIFACTS)?.children ?? []),
].filter((entry: { path: string }) => artifactBasename(entry.path).startsWith("ob-ebook-staging-"));

async function importRuntime(exclusive = true, options: RetirementDiskVaultOptions = {}) {
  const f = disk(options);
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(path => `${V3_ROOT}/${path}`)]) f.mkdir(path);
  f.write(V3_MARKER, encode(marker)); if (exclusive) f.enableExclusiveRetirement();
  const make = () => {
    const store = new V3WorkspaceStore(f.adapter);
    const service = createReaderDataService({ workspaceStore: store,
      publicationService: { inspectBytes: async (_bytes: Uint8Array, _format: "epub", ctx: OperationContext) => okResult(ctx.operationId,
        { title: "Retirement fixture", authors: [], format: "epub" }) } as unknown as PublicationService,
      newBookId: () => bookId, now: () => "2026-11-02T00:00:00.000Z" });
    return { store, service };
  };
  const runtime = make(); take(await runtime.service.initialize(context()));
  return { ...f, ...runtime, make };
}

describe("physical empty-only skeleton release", () => {
  it("uses SDK rmdir(path,false), counts real directories, and never creates trash", async () => {
    const f = disk(), root = `ob-ebook-staging-${crypto.randomUUID()}`; f.mkdir(`${root}/workspace/books`);
    expect(f.measure()).toEqual({ directories: 3, bytes: 0, trashBytes: 0 });
    for (const path of [`${root}/workspace/books`, `${root}/workspace`, root]) expect(take(await f.adapter.removeEmptyTemporaryDirectory(path, context()))).toEqual({ path });
    expect(f.measure()).toEqual({ directories: 0, bytes: 0, trashBytes: 0 });
    expect(f.calls.filter(call => call.method === "rmdir")).toHaveLength(3);
    expect(f.calls.every(call => call.method !== "rmdir" || call.recursive === false)).toBe(true);
  });
  it("preserves a foreign member arriving immediately before physical rmdir, even with an empty cached listing", async () => {
    const f = disk(), root = `ob-ebook-staging-${crypto.randomUUID()}`; f.mkdir(root);
    const remove = f.host.adapter.rmdir;
    f.host.adapter.rmdir = async (path, recursive) => { f.write(`${root}/foreign.txt`, encode("external bytes")); return remove(path, recursive); };
    expect(await f.adapter.removeEmptyTemporaryDirectory(root, context())).toMatchObject({ ok: false });
    expect(Array.from(f.read(`${root}/foreign.txt`))).toEqual(Array.from(encode("external bytes"))); expect(f.measure().trashBytes).toBe(0);
  });
  it.each([V3_ROOT, ".trash", "ob-ebook-staging-unknown", `ob-ebook-backup-${bookId}`, `ob-ebook-preservation-${bookId}`, `ob-ebook-staging-preserved-${bookId}`,
    `ob-ebook-asset-import-${bookId}/records`, `ob-ebook-staging-restore-${bookId}`, `ob-ebook-staging-${bookId}/workspace/books/book.json.old`])("refuses non-skeleton path %s before host I/O", async path => {
    const f = disk(); expect(await f.adapter.removeEmptyTemporaryDirectory(path, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } }); expect(f.calls).toEqual([]);
  });
  it("publishes five fixed workspace roles marker-last while keeping R, W and A in place", async () => {
    const f = disk(); f.mkdir(V3_ROOT); const store = new V3WorkspaceStore(f.adapter);
    const operation = context(), initialized = take(await store.validateOrInitialize(operation));
    const roleMoves = f.calls.filter(call => call.method === "rename").map(call => call.path);
    expect(roleMoves).toHaveLength(5);
    const candidateRoot = roleMoves[0]!.slice(0, -"/library".length);
    expect(candidateRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
    expect(roleMoves).toEqual([
      `${candidateRoot}/library`, `${candidateRoot}/notes`, `${candidateRoot}/workspace/books`,
      `${candidateRoot}/workspace/states`, `${candidateRoot}/workspace/workspace.json`,
    ]);
    expect(initialized).toMatchObject({ cleanup: { status: "retired" } });
    expect(f.exists(candidateRoot)).toBe(false); expect(f.lookup(V3_ARTIFACTS).children).toEqual([]);
    expect(f.exists(V3_MARKER)).toBe(true);
    const stable = [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS].map(path => ({ path, node: f.lookup(path) }));
    const workspaceId = initialized.workspaceId;
    if (typeof workspaceId !== "string") throw new Error("initialization omitted workspace identity");
    expect(workspaceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const fresh = new V3WorkspaceStore(f.adapter); expect(await fresh.validateExistingWorkspace(context(), workspaceId)).toMatchObject({ ok: true });
    for (const item of stable) expect(f.lookup(item.path)).toBe(item.node);
    expect(f.calls.filter(call => call.method === "rename").every(call => ![V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS].includes(call.path))).toBe(true);
  });
});

describe("settled JSON working copies on disposable physical disk", () => {
  it.each([false, true])("repeated updates use only the canonical SDK callback and leave the physical tree unchanged (desktop rm=%s)", async observedRm => {
    const f = await seed(false, observedRm ? { observedRm: true, desktopApp: true } : {}), before = f.measure();
    const bookBytes = f.read(bookPath), sourceBytes = f.read(`${V3_ROOT}/${f.book.source.path}`), contexts = Array.from({ length: 20 }, context);
    const offset = f.calls.length; // Initialization can upgrade the marker before the first ordinary save.
    const uuid = vi.spyOn(crypto, "randomUUID");
    try {
      for (let revision = 1; revision <= 20; revision++) {
        expect(await writeState(f, revision, contexts[revision - 1]!)).toMatchObject({ ok: true, value: { path: statePath, revision } });
        expect(JSON.parse(new TextDecoder().decode(f.read(statePath))).revision).toBe(revision);
      }
      expect(uuid).not.toHaveBeenCalled(); expect(stageRoots(f)).toEqual([]); expect(f.exists(V3_ARTIFACTS)).toBe(false);
      expect(f.measure()).toEqual({ ...before, bytes: before.bytes + encode({ ...initialState, revision: 20 }).length - encode(initialState).length });
      const writes = f.calls.slice(offset);
      expect(writes.filter(call => call.method === "process").map(call => call.path)).toEqual(Array(20).fill(statePath));
      expect(writes.some(call => ["mkdir", "create", "write", "rename", "retire-file", "trash", "rmdir", "native-rmdir"].includes(call.method))).toBe(false);
      expect(f.read(bookPath)).toEqual(bookBytes); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(sourceBytes);
    } finally { uuid.mockRestore(); }
  });
  it("does not roll back or replay an ambiguous ordinary state callback", async () => {
    const f = await seed(), process = f.host.process, bookBytes = f.read(bookPath), sourceBytes = f.read(`${V3_ROOT}/${f.book.source.path}`);
    f.host.process = async (file, callback) => { await process(file, callback); throw new Error("simulated late SDK interruption"); };
    expect(await writeState(f, 1)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(JSON.parse(new TextDecoder().decode(f.read(statePath))).revision).toBe(1);
    const dispatches = f.calls.filter(call => call.method === "process").length;
    f.host.process = process;
    expect(await writeState(f, 1)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.calls.filter(call => call.method === "process")).toHaveLength(dispatches);
    expect(f.read(bookPath)).toEqual(bookBytes); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(sourceBytes);
    expect(stageRoots(f)).toEqual([]); expect(f.measure().trashBytes).toBe(0);
  });
  it("measures why legacy trash is not retirement: local trash preserves all previous bytes", async () => {
    const f = disk(), root = `ob-ebook-staging-${crypto.randomUUID()}`; f.mkdir(`${root}/workspace/states`);
    const previous = encode("previous full JSON"); f.write(`${root}/workspace/states/book.json.old`, previous);
    take(await f.adapter.cleanupTemporaryRoot(root, context()));
    expect(f.exists(root)).toBe(false); expect(f.measure().bytes).toBe(0); expect(f.measure().trashBytes).toBe(previous.length);
  });
  it.each(["extra-member", "external-old", "external-commit"])("retains BookDocument preimages on %s without changing the confirmed commit", async mode => {
    const f = await seed(true), ctx = context(), next = { ...f.book, revision: 1 };
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: next }, ctx));
    let retained = "";
    f.state.beforeRetirement = request => {
      retained = request.root;
      if (mode === "extra-member") f.write(`${request.root}/workspace/books/unknown.json`, encode("foreign"));
      else if (mode === "external-old") f.write(request.files[0].path, encode("external old bytes"));
      else f.write(bookPath, encode({ ...next, portableView: { external: true } }));
    };
    expect(await f.store.retireBookWorkingCopies(bookId, next, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    expect(JSON.parse(new TextDecoder().decode(f.read(bookPath))).revision).toBe(1);
    expect(f.exists(`${retained}/workspace/books/${bookId}.json.old`)).toBe(true);
    expect(f.calls.some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
    if (mode === "external-old") expect(Array.from(f.read(`${retained}/workspace/books/${bookId}.json.old`))).toEqual(Array.from(encode("external old bytes")));
  });
  it("keeps a confirmed BookDocument commit when physical preimage retirement is interrupted", async () => {
    const f = await seed(true), ctx = context(), next = { ...f.book, revision: 1 };
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: next }, ctx));
    f.state.afterFile = () => { throw new Error("simulated physical retirement interruption"); };
    expect(await f.store.retireBookWorkingCopies(bookId, next, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    expect(JSON.parse(new TextDecoder().decode(f.read(bookPath))).revision).toBe(1);
    expect(f.measure().trashBytes).toBe(0); expect(stageRoots(f)).toHaveLength(1);
    const offset = f.calls.length;
    expect(await f.store.retireBookWorkingCopies(bookId, next, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    expect(f.calls.slice(offset).some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
  });
  it("defers all BookDocument .old files to explicit same-operation whole-business settlement", async () => {
    const f = await seed(true), ctx = context(); const before = f.measure(), stableArtifactGrowth = f.exists(V3_ARTIFACTS) ? 0 : 1;
    const claims = (await bookNoteOwnershipFiles(marker.workspaceId, bookId, f.book.note.path)).map(file => `${V3_ROOT}/${file.path}`);
    const first = { ...f.book, revision: 1 }, final = { ...f.book, revision: 2 };
    const start = f.calls.length;
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: first }, ctx));
    // Observe both slots at each rename gate and the two reads around the
    // post-activation binding proof, independent of the public binding reader.
    const gates = f.calls.slice(start).filter(call => call.method === "rename" || call.method === "read" && claims.includes(call.path));
    const candidate = `${stageRoots(f)[0].path}/workspace/books/${bookId}.json`;
    expect(gates.map(call => call.path)).toEqual([...claims, bookPath, ...claims, candidate, ...claims, ...claims]);
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 1 }, expectedDocument: first, payload: final }, ctx));
    expect(f.calls.filter(call => call.method === "retire-file")).toEqual([]); expect(stageRoots(f)).toHaveLength(2);
    expect(await f.store.retireBookWorkingCopies(bookId, final, context())).toMatchObject({ ok: true, value: { cleanup: { status: "retained", reason: "no-operation-owned-evidence" } } });
    expect(stageRoots(f)).toHaveLength(2);
    expect(await f.store.retireBookWorkingCopies(bookId, final, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(f.measure()).toEqual({ ...before, directories: before.directories + stableArtifactGrowth }); expect(stageRoots(f)).toEqual([]);
  });
  it("separates same-ID top-level writers and never retires a different context's preimage", async () => {
    const f = await seed(true), firstContext = context(), secondContext = { ...firstContext };
    const first = { ...f.book, revision: 1 }, final = { ...f.book, revision: 2 };
    const write = (before: typeof f.book, after: typeof f.book, ctx: OperationContext) => f.store.writeBook({
      bookId, precondition: { kind: "update", expectedRevision: before.revision }, expectedDocument: before, payload: after,
    }, ctx);
    take(await write(f.book, first, firstContext));
    const originalRoot = stageRoots(f)[0].path;
    take(await write(first, final, secondContext));
    for (const stranger of [{ ...secondContext }, { ...secondContext, generation: 2 }, { ...secondContext, signal: context().signal }]) {
      expect(await f.store.retireBookWorkingCopies(bookId, final, stranger)).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
      expect(stageRoots(f)).toHaveLength(2);
    }
    expect(await f.store.retireBookWorkingCopies(bookId, final, secondContext)).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(stageRoots(f).map(entry => entry.path)).toEqual([originalRoot]);
    expect([...f.read(`${originalRoot}/workspace/books/${bookId}.json.old`)]).toEqual([...encode(f.book)]);
    expect([...f.read(bookPath)]).toEqual([...encode(final)]);
  });
  it("requires the bound context for ambient writes, ordinary settlement and owner retirement", async () => {
    const f = await seed(true), actual = { ...context(), bookId }, scope = f.store.beginBookWorkingCopyScope(bookId, actual)!;
    const command = { bookId, precondition: { kind: "update" as const, expectedRevision: 0 }, expectedDocument: f.book,
      payload: { ...f.book, revision: 1 } };
    try {
      for (const stranger of [{ ...actual }, { ...actual, generation: 2 }, { ...actual, signal: context().signal }]) {
        expect(await f.store.writeBook(command, stranger)).toMatchObject({ ok: false, error: { code: "conflict" } });
        expect(await f.store.inspectOrdinaryHighlight(f.book, "create", "other-unit", stranger, true))
          .toMatchObject({ ok: false, error: { code: "security-rejected" } });
      }
      expect(stageRoots(f)).toEqual([]);
      take(await f.store.writeBook(command, scope.context));
      expect(await f.store.retireBookWorkingCopies(bookId, command.payload, { ...actual }, scope.owner))
        .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
      const originalSignal = actual.signal;
      actual.signal = context().signal;
      try {
        expect(await f.store.retireBookWorkingCopies(bookId, command.payload, actual, scope.owner))
          .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
      } finally { actual.signal = originalSignal; }
      expect(stageRoots(f)).toHaveLength(1);
      expect(await f.store.retireBookWorkingCopies(bookId, command.payload, actual, scope.owner))
        .toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
      expect(stageRoots(f)).toEqual([]);
    } finally { scope.end(); }
  });
  it("does not let a closed knowledge write borrow a newer generation or downgrade to standalone", async () => {
    const f = await seed(true), original = { ...context(), bookId };
    const old = f.store.beginBookWorkingCopyScope(bookId, original)!;
    const late = old.context;
    const delayed = bookArtifactFollowThrough(late);
    old.end();
    original.generation++;
    const next = f.store.beginBookWorkingCopyScope(bookId, original)!;
    const command = { bookId, precondition: { kind: "update" as const, expectedRevision: 0 }, expectedDocument: f.book, payload: { ...f.book, revision: 1 } };
    try {
      for (const ctx of [late, delayed, original]) {
        expect(await f.store.writeBook(command, ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
      }
    } finally { next.end(); }
    for (const ctx of [late, delayed, original, bookArtifactFollowThrough(original)]) {
      expect(await f.store.writeBook(command, ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    }
    expect(stageRoots(f)).toEqual([]);
  });
  it("derives knowledge authority only for the issuing scope, not another Store or Book sharing its input", async () => {
    const f = await seed(true), other = await seed(true), original = context(), anotherBookId = crypto.randomUUID();
    const another = { ...f.book, bookId: anotherBookId, source: { ...f.book.source, path: "library/another.epub" },
      note: { ...f.book.note, path: "notes/another.md" } };
    f.write(`${V3_ROOT}/workspace/books/${anotherBookId}.json`, encode(another));
    f.write(`${V3_ROOT}/${another.source.path}`, source);
    const local = f.store.beginBookWorkingCopyScope(bookId, original)!;
    const remote = other.store.beginBookWorkingCopyScope(bookId, original)!;
    const secondBook = f.store.beginBookWorkingCopyScope(anotherBookId, original)!;
    const derived = bookArtifactFollowThrough(local.context);
    const precondition = { kind: "update" as const, expectedRevision: 0 };
    const command = { bookId, precondition, expectedDocument: f.book, payload: { ...f.book, revision: 1 } };
    const anotherCommand = { bookId: anotherBookId, precondition, expectedDocument: another, payload: { ...another, revision: 1 } };
    try {
      expect(await other.store.writeBook(command, derived)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(await f.store.writeBook(anotherCommand, derived)).toMatchObject({ ok: false, error: { code: "conflict" } });
      take(await f.store.writeBook(command, derived));
      expect(secondBook.context.bookId).toBe(anotherBookId);
      expect([...f.read(`${V3_ROOT}/workspace/books/${anotherBookId}.json`)]).toEqual([...encode(another)]);
      expect(stageRoots(other)).toEqual([]);
      expect(stageRoots(f)).toHaveLength(1);
    } finally { local.end(); remote.end(); secondBook.end(); }
  });
  it("allows a new standalone generation on the same context without inheriting old cleanup", async () => {
    const f = await seed(true), original = { ...context(), bookId };
    const write = (revision: number, ctx: OperationContext) => f.store.writeBook({ bookId,
      precondition: { kind: "update", expectedRevision: revision - 1 }, expectedDocument: { ...f.book, revision: revision - 1 },
      payload: { ...f.book, revision },
    }, ctx);
    take(await write(1, original));
    const oldPath = stageRoots(f)[0].path;
    original.generation++;
    original.signal = context().signal;
    take(await write(2, original));
    expect(await f.store.retireBookWorkingCopies(bookId, { ...f.book, revision: 2 }, original))
      .toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
    expect(stageRoots(f).map(entry => entry.path)).toEqual([oldPath]);
    expect([...f.read(`${oldPath}/workspace/books/${bookId}.json.old`)]).toEqual([...encode(f.book)]);
  });
  it("keeps the Book occupied until an admitted write finishes even if its scope is ended", async () => {
    const f = await seed(true), actual = { ...context(), bookId }, scope = f.store.beginBookWorkingCopyScope(bookId, actual)!;
    const command = { bookId, precondition: { kind: "update" as const, expectedRevision: 0 }, expectedDocument: f.book,
      payload: { ...f.book, revision: 1 } };
    let entered!: () => void, release!: () => void;
    const entering = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const read = f.adapter.read.bind(f.adapter);
    const spy = vi.spyOn(f.adapter, "read").mockImplementationOnce(async (path, ctx) => {
      entered(); await released; return read(path, ctx);
    });
    const pending = f.store.writeBook(command, scope.context);
    try {
      await entering;
      expect(await f.store.writeBook(command, scope.context)).toMatchObject({ ok: false, error: { code: "conflict" } });
      scope.end();
      expect(f.store.beginBookWorkingCopyScope(bookId, { ...actual })).toBeUndefined();
      expect(await f.store.retireBookWorkingCopies(bookId, command.payload, actual, scope.owner))
        .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    } finally { release(); await pending; scope.end(); spy.mockRestore(); }
    expect(stageRoots(f)).toHaveLength(1);
    expect(await f.store.retireBookWorkingCopies(bookId, command.payload, actual, scope.owner))
      .toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
  });
  it.each(["annotation", "tombstone"])("never retires a valid pending %s duty", async duty => {
    const f = await seed(true), ctx = context();
    const annotation = { annotationId: "pending-unit", type: "highlight", color: "yellow", sectionPath: [], excerpt: "Selected",
      locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 0 }, quote: { exact: "Selected" } },
      projectionState: duty === "annotation" ? "pending" : "consistent", createdAt: f.book.createdAt, updatedAt: f.book.updatedAt };
    const next = { ...f.book, revision: 1, annotations: [annotation], ...(duty === "tombstone" ? { tombstones: [{ annotationId: annotation.annotationId,
      status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: f.book.createdAt }] } : {}) };
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: next }, ctx));
    expect(await f.store.retireBookWorkingCopies(bookId, next, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retained", reason: "business-unsettled" } } });
    expect(stageRoots(f)).toHaveLength(1); expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
  });
  it("does not retire on a same-revision, semantically identical external reformat", async () => {
    const f = await seed(true), ctx = context();
    const next = { ...f.book, revision: 1 };
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: next }, ctx));
    const formatted = encode(JSON.stringify(next, null, 2));
    f.write(bookPath, formatted);
    const offset = f.calls.length;
    expect(await f.store.retireBookWorkingCopies(bookId, next, ctx)).toMatchObject({ ok: true,
      value: { cleanup: { status: "retained", reason: "active-changed" } } });
    expect([...f.read(bookPath)]).toEqual([...formatted]);
    expect(stageRoots(f)).toHaveLength(1);
    expect(f.calls.slice(offset).some(call => call.method === "retire-file")).toBe(false);
  });

  it("refuses stale whole-business settlement without deleting current-operation evidence", async () => {
    const f = await seed(true), ctx = context(); const next = { ...f.book, revision: 1 };
    take(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument: f.book, payload: next }, ctx));
    expect(await f.store.retireBookWorkingCopies(bookId, f.book, ctx)).toMatchObject({ ok: true, value: { cleanup: { status: "retained", reason: "active-changed" } } });
    expect(stageRoots(f)).toHaveLength(1); expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
  });
});

describe("physical original-marker recovery without library duplication", () => {
  async function stagedMarker() {
    const f = await seed(); f.mkdir(V3_ARTIFACTS); f.removeFile(V3_MARKER);
    const before = f.measure(), offset = f.calls.length, stableArtifactGrowth = f.exists(V3_ARTIFACTS) ? 0 : 1, recoveryContext = context();
    const preview = take(await f.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: encode(marker), expectedWorkspaceId: marker.workspaceId }, recoveryContext));
    expect(preview.canCommit).toBe(true);
    const checkpoint = take(await f.store.stageWorkspaceRecovery(preview.previewId, recoveryContext));
    return { ...f, checkpoint, before, offset, stableArtifactGrowth, recoveryContext };
  }
  async function legacyMarkerCheckpoint() {
    const f = await seed(), markerBytes = f.read(V3_MARKER), operationId = crypto.randomUUID(), recoveryContext = context();
    f.removeFile(V3_MARKER);
    const sourceFiles = new Map<string, Uint8Array>();
    // Seed validates the workspace first and may materialize paired Note claims. A legacy
    // full-tree checkpoint must inventory those real files too, rather than omit them.
    for (const role of ["library", "notes", "workspace/books", "workspace/states"]) {
      for (const entry of f.lookup(`${V3_ROOT}/${role}`).children as { path: string }[]) {
        sourceFiles.set(entry.path.slice(V3_ROOT.length + 1), f.read(entry.path));
      }
    }
    const targetFiles = new Map(sourceFiles); targetFiles.set("workspace/workspace.json", markerBytes);
    const stageRoot = `ob-ebook-staging-${operationId}`;
    for (const path of [stageRoot, ...V3_DIRECTORIES.map(relative => `${stageRoot}/${relative}`)]) f.mkdir(path);
    for (const [relative, bytes] of targetFiles) f.write(`${stageRoot}/${relative}`, bytes);
    const checkpoint = { operationId, mode: "original-marker" as const, targetWorkspaceId: marker.workspaceId, stageRoot,
      retainedRoot: `ob-ebook-staging-preserved-${operationId}`, sourceDigest: await recoveryDigest(sourceFiles),
      targetDigest: await recoveryDigest(targetFiles), phase: "staged" as const };
    const store = new V3WorkspaceStore(f.adapter);
    const preview = take(await store.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, recoveryContext));
    expect(preview).toMatchObject({ canCommit: true, observation: "source-active" });
    return { ...f, store, checkpoint: take(await store.stageWorkspaceRecovery(preview.previewId, recoveryContext)), markerBytes, recoveryContext };
  }
  it("stages a marker-only candidate and immutable intent inside A without recopying original data", async () => {
    const f = await stagedMarker(), previousBook = f.read(bookPath), previousSource = f.read(`${V3_ROOT}/${f.book.source.path}`);
    const intentPath = `${f.checkpoint.stageRoot}/bootstrap.json`;
    expect(f.checkpoint.stageRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
    expect(f.measure().directories - f.before.directories).toBe(f.stableArtifactGrowth + 2);
    expect(f.measure().bytes - f.before.bytes).toBe(encode(marker).length + f.read(intentPath).length);
    expect(f.calls.slice(f.offset).filter(call => call.method === "create").map(call => call.path)).toEqual([
      `${f.checkpoint.stageRoot}/workspace/workspace.json`, intentPath,
    ]);
    const activated = take(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext));
    expect(activated).toMatchObject({ kind: "workspace-recovered", checkpoint: { phase: "activated" },
      cleanup: { status: "retained", reason: "host-checkpoint-not-cleared" } });
    expect(f.exists(V3_MARKER)).toBe(true); expect(f.exists(intentPath)).toBe(true);
    expect(f.exists(`${f.checkpoint.stageRoot}/settled.json`)).toBe(true);
    expect(f.calls.slice(f.offset).some(call => call.method === "retire-file")).toBe(false);
    // No host checkpoint exists in this Store fixture; the caller now confirms absence before finish.
    expect(take(await f.store.finishWorkspaceRecovery(activated.checkpoint, context()))).toMatchObject({
      kind: "workspace-recovered", cleanup: { status: "retired", path: f.checkpoint.stageRoot },
    });
    expect(f.exists(f.checkpoint.stageRoot)).toBe(false); expect(f.exists(f.checkpoint.retainedRoot)).toBe(false);
    expect(f.read(bookPath)).toEqual(previousBook); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(previousSource);
    expect(f.measure()).toEqual({ ...f.before, bytes: f.before.bytes + encode(marker).length });
    const fresh = new V3WorkspaceStore(f.adapter);
    expect(await fresh.validateExistingWorkspace(context(), marker.workspaceId)).toMatchObject({ ok: true });
    expect(f.read(bookPath)).toEqual(previousBook); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(previousSource);
  });
  it("passes through retained marker-only skeleton cleanup without relabeling recovery success", async () => {
    const f = await stagedMarker();
    f.host.adapter.rmdir = async () => { throw new Error("empty directory removal refused"); };
    const activated = take(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext));
    expect(activated).toMatchObject({ kind: "workspace-recovered", cleanup: { status: "retained", reason: "host-checkpoint-not-cleared" } });
    expect(await f.store.finishWorkspaceRecovery(activated.checkpoint, context())).toMatchObject({ ok: true, value: {
      kind: "workspace-recovered", cleanup: { status: "retained", reason: "failed" },
    } });
    expect(f.exists(V3_MARKER)).toBe(true); expect(f.exists(f.checkpoint.stageRoot)).toBe(true);
    expect(f.measure().trashBytes).toBe(0);
  });
  it("independently confirms a marker-last move that committed before the host threw", async () => {
    const f = await stagedMarker(), rename = f.host.rename, previousBook = f.read(bookPath), previousSource = f.read(`${V3_ROOT}/${f.book.source.path}`);
    f.host.rename = async (file, next) => { await rename(file, next); if (next === V3_MARKER) throw new Error("host threw after moving marker"); };
    const activated = take(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext));
    expect(activated).toMatchObject({ kind: "workspace-recovered", checkpoint: { phase: "activated" },
      cleanup: { status: "retained", reason: "host-checkpoint-not-cleared" } });
    expect(f.exists(`${f.checkpoint.stageRoot}/bootstrap.json`)).toBe(true);
    expect(await f.store.finishWorkspaceRecovery(activated.checkpoint, context())).toMatchObject({ ok: true, value: {
      kind: "workspace-recovered", checkpoint: { phase: "activated" }, cleanup: { status: "retired" },
    } });
    expect(f.exists(V3_MARKER)).toBe(true); expect(f.exists(f.checkpoint.stageRoot)).toBe(false);
    expect(f.read(bookPath)).toEqual(previousBook); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(previousSource);
    expect(f.calls.slice(f.offset).filter(call => call.method === "rename").map(call => call.path)).toEqual([`${f.checkpoint.stageRoot}/workspace/workspace.json`]);
    f.host.rename = rename;
    expect(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext)).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
  it.each(["source-edit", "foreign-stage-member"])("refuses %s after confirmation without publishing marker or deleting bytes", async change => {
    const f = await stagedMarker();
    const path = change === "source-edit" ? `${V3_ROOT}/${f.book.source.path}` : `${f.checkpoint.stageRoot}/workspace/unknown.json`;
    const external = encode("foreign original bytes"); f.write(path, external);
    expect(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(Array.from(f.read(path))).toEqual(Array.from(external)); expect(f.exists(V3_MARKER)).toBe(false); expect(f.measure().trashBytes).toBe(0);
  });
  it("continues a legacy external full-tree checkpoint without retiring historical payload", async () => {
    const f = await legacyMarkerCheckpoint(), previousBook = f.read(bookPath), previousSource = f.read(`${V3_ROOT}/${f.book.source.path}`);
    expect(f.checkpoint.stageRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(false);
    const offset = f.calls.length;
    take(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext));
    expect(f.read(V3_MARKER)).toEqual(f.markerBytes);
    expect(f.read(bookPath)).toEqual(previousBook); expect(f.read(`${V3_ROOT}/${f.book.source.path}`)).toEqual(previousSource);
    expect(f.exists(`${f.checkpoint.stageRoot}/${f.book.source.path}`)).toBe(true);
    expect(f.calls.slice(offset).filter(call => call.method === "rename").map(call => call.path)).toEqual([`${f.checkpoint.stageRoot}/workspace/workspace.json`]);
    expect(f.calls.slice(offset).some(call => call.method === "retire-file" || call.method === "trash")).toBe(false);
    expect(f.measure().trashBytes).toBe(0);
  });
  it("rejects a same-byte legacy marker replacement after its final read without moving or deleting the old tree", async () => {
    const f = await legacyMarkerCheckpoint();
    const from = `${f.checkpoint.stageRoot}/workspace/workspace.json`, offset = f.calls.length;
    const read = f.adapter.read.bind(f.adapter);
    let reads = 0;
    f.adapter.read = async (member, op) => {
      const result = await read(member, op);
      if (member === from && ++reads === 2) f.replaceIdentity(from, f.markerBytes);
      return result;
    };
    expect(await f.store.activateWorkspaceRecovery(f.checkpoint, f.recoveryContext)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(reads).toBe(2);
    expect(f.exists(V3_MARKER)).toBe(false);
    expect(f.read(from)).toEqual(f.markerBytes);
    expect(f.exists(`${f.checkpoint.stageRoot}/${f.book.source.path}`)).toBe(true);
    expect(f.calls.slice(offset).some(call => ["rename", "retire-file", "trash"].includes(call.method))).toBe(false);
  });
});

describe("ordinary EPUB settlement retirement and restart", () => {
  it.each([false, true])("retires only current operation records after durable source/state/book confirmation, with physical zero staging/trash (observed rm=%s)", async observedRm => {
    const f = await importRuntime(true, observedRm ? { observedRm: true, desktopApp: true } : {}); const before = f.measure();
    const stableArtifactGrowth = f.exists(V3_ARTIFACTS) ? 0 : 1;
    expect(await f.service.importBook({ fileName: "retirement.epub", bytes: source }, context())).toMatchObject({ ok: true, value: { kind: "imported", bookId, cleanup: { status: "retired" } } });
    expect(stageRoots(f)).toEqual([]); expect(f.measure().directories).toBe(before.directories + stableArtifactGrowth); expect(f.measure().trashBytes).toBe(0);
    const book = JSON.parse(new TextDecoder().decode(f.read(bookPath)));
    // This fixture upgrades a legacy workspace to paired note ownership: the two canonical
    // claims count as published bytes, not as staging debris or an initial Markdown body.
    const claims = await bookNoteOwnershipFiles(marker.workspaceId, bookId, book.note.path);
    for (const claim of claims) expect([...f.read(`${V3_ROOT}/${claim.path}`)]).toEqual([...claim.bytes]);
    expect(f.exists(`${V3_ROOT}/${book.note.path}`)).toBe(false);
    expect(f.measure().bytes - before.bytes).toBe(f.read(statePath).length + f.read(bookPath).length + source.length
      + claims.reduce((total, claim) => total + claim.bytes.length, 0));
    expect(f.calls.filter(call => call.method === "retire-file").map(call => call.path.slice(call.path.lastIndexOf("/") + 1)))
      .toEqual(["import-source.json", "import.json", "import-settled.json"]);
  });
  it.each([0, 1, 2])("restart after retirement interruption following file %i never blocks healthy imports or replays assets", async boundary => {
    const f = await importRuntime(); let attemptId = "";
    f.state.afterFile = (path, index) => {
      attemptId = artifactBasename(path).split("/")[0]!.slice("ob-ebook-staging-import-".length);
      if (index === boundary) throw new Error("simulated retirement process interruption");
    };
    expect(await f.service.importBook({ fileName: "retirement.epub", bytes: source }, context())).toMatchObject({ ok: true, value: { kind: "imported", bookId, cleanup: { status: "retained" } } });
    const fresh = f.make(); take(await fresh.service.initialize(context()));
    expect(await fresh.store.queryImports(context())).toMatchObject({ ok: true, value: { imports: [], issues: [] } });
    // Later legitimate edits do not turn terminal observation into publication/repair permission.
    const live = JSON.parse(new TextDecoder().decode(f.read(bookPath))); f.write(bookPath, encode({ ...live, revision: 1, metadata: { ...live.metadata, title: "later edit" } }));
    const original = f.read(bookPath), offset = f.calls.length;
    const resumed = await fresh.store.resumeImport!({ attemptId, token: "0".repeat(64), bytes: source }, context());
    expect(resumed).toMatchObject(boundary < 2 ? { ok: true, value: { kind: "imported", bookId } } : { ok: false });
    expect(f.read(bookPath)).toEqual(original);
    expect(f.calls.slice(offset).some(call => ["create", "rename", "write", "trash", "retire-file", "rmdir"].includes(call.method))).toBe(false);
  });
  it("keeps failed cleanup nonblocking and never adopts legacy roots for deletion after restart", async () => {
    const f = await importRuntime(false);
    f.host.delete = async () => { throw new Error("temporary deletion refusal"); };
    expect(await f.service.importBook({ fileName: "retirement.epub", bytes: source }, context())).toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    const root = stageRoots(f).find((entry: { path: string }) => artifactBasename(entry.path).startsWith("ob-ebook-staging-import-"))!.path;
    const terminalPath = `${root}/workspace/import-settled.json`;
    const terminal = JSON.parse(new TextDecoder().decode(f.read(terminalPath))); const { descriptorRaw: _descriptor, ...v1 } = terminal;
    f.write(terminalPath, encode({ ...v1, schemaVersion: 1 })); f.enableExclusiveRetirement();
    const fresh = f.make(); take(await fresh.service.initialize(context())); const offset = f.calls.length;
    expect(await fresh.store.queryImports(context())).toMatchObject({ ok: true, value: { imports: [], issues: [] } });
    expect(f.calls.slice(offset).some(call => ["retire-file", "rmdir", "trash"].includes(call.method))).toBe(false);
    expect(f.exists(terminalPath)).toBe(true); expect(f.measure().trashBytes).toBe(0);
  });
  it("rejects a forged self-contained terminal after descriptor removal rather than authorizing replay", async () => {
    const f = await importRuntime(); let root = "";
    f.state.afterFile = (path, index) => { root = artifactRootForPath(path) ?? ""; if (index === 1) throw new Error("interrupted"); };
    take(await f.service.importBook({ fileName: "retirement.epub", bytes: source }, context()));
    const path = `${root}/workspace/import-settled.json`, terminal = JSON.parse(new TextDecoder().decode(f.read(path)));
    terminal.descriptorRaw = terminal.descriptorRaw.replace("Retirement fixture", "tampered title"); f.write(path, encode(terminal));
    const fresh = f.make(); take(await fresh.service.initialize(context())); const offset = f.calls.length;
    const inventory = take(await fresh.store.queryImports(context())); expect(inventory.imports).toEqual([]); expect(inventory.issues).toHaveLength(1);
    expect(await fresh.store.resumeImport!({ attemptId: root.slice("ob-ebook-staging-import-".length), token: "0".repeat(64), bytes: source }, context())).toMatchObject({ ok: false });
    expect(f.calls.slice(offset).some(call => ["create", "rename", "write", "trash", "retire-file", "rmdir"].includes(call.method))).toBe(false);
  });
});
