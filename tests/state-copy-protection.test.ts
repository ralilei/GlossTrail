import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import { matchesWorkingCopyEvidence } from "../src/data/working-copy-retirement";
import type { VaultAdapter, VaultEntry } from "../src/data/adapter-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { readingStateCopyProtectionDetail, validateReadingStateCopiesSnapshot, type ReadingStateCopiesSnapshot } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { classifyReadingStateCopy, validateV3PhysicalPath, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { enableEmptyWorkingCopyRemoval } from "./helpers/empty-working-copy-removal";

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const ctx = (bookId?: string, controller = new AbortController()): OperationContext => ({ operationId: "copy-protection", generation: 0, signal: controller.signal, ...(bookId ? { bookId } : {}) });
const canonical = (id = "book-A") => `${V3_ROOT}/workspace/states/${id}.json`;
const copy = (id = "book-A", suffix = "3") => `${V3_ROOT}/workspace/states/${id} ${suffix}.json`;
const state = (bookId = "book-A", revision = 0) => ({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision } as const);
const book = (bookId: string) => ({ kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: bookId, authors: [], format: "epub" }, source: { path: `library/${bookId}.epub`, sha256: "a".repeat(64), byteSize: 4 },
  note: { path: `notes/${bookId}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" });
const create = (id = "book-A") => ({ bookId: id, precondition: { kind: "create" as const }, payload: state(id) });
const update = (id = "book-A") => ({ bookId: id, precondition: { kind: "update" as const, expectedRevision: 0 }, payload: state(id, 1), expectedState: state(id) });
function fixture() {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT); for (const dir of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${dir}`);
  vault.files.set(V3_MARKER, encode({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "ws-copy", createdAt: "2026-10-01T00:00:00Z" }));
  for (const id of ["book-A", "book-B"]) {
    vault.files.set(`${V3_ROOT}/workspace/books/${id}.json`, encode(book(id)));
    vault.files.set(`${V3_ROOT}/library/${id}.epub`, encode("epub")); vault.files.set(canonical(id), encode(state(id)));
  }
  const store = new V3WorkspaceStore(vault);
  const service = createV3ReaderDataService({ workspaceStore: store, publicationService: {} as PublicationService, now: () => "2026-10-02T00:00:00Z" });
  return { vault, store, service };
}
async function ready() { const f = fixture(); expect(await f.service.initialize(ctx())).toMatchObject({ ok: true }); f.vault.calls.length = 0; return f; }
function expectCopiesUntouched(vault: G3MemoryVault, before: Map<string, Uint8Array>) {
  for (const [path, bytes] of before) expect(vault.files.get(path)).toEqual(bytes);
  expect(vault.calls.filter((call) => before.has(call.path) || call.next && before.has(call.next))).toEqual([]);
}
function gate() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }

 describe("reading-state copy exact name boundary", () => {
  it.each(["1", "3", "9007199254740993000000000000000000000000"])("accepts %s without numeric parsing, but grants no physical operation authority", (suffix) => {
    expect(classifyReadingStateCopy(copy("book-A", suffix), "file")).toEqual({ bookId: "book-A", canonicalPath: "workspace/states/book-A.json", copyPath: `workspace/states/book-A ${suffix}.json` });
    expect(validateV3PhysicalPath(copy("book-A", suffix))).not.toBeNull();
  });
  it.each(["book-A 0.json", "book-A 01.json", "book-A  1.json", "book-A\t1.json", "book-A 1.json", "book-A 1.json.old", "book-A 1.JSON", "book-A conflicted copy.json", "book-A +1.json", "book-A 1.0.json", " book-A 1.json", "book-A 1.json\n", "../book-A 1.json", "x/book-A 1.json", `${"a".repeat(129)} 1.json`])("rejects %s", (name) => {
    expect(classifyReadingStateCopy(`${V3_ROOT}/workspace/states/${name}`, "file")).toBeUndefined();
  });
  it("rejects alternate roots, unsafe full paths, overlong names, and every non-file kind", () => {
    for (const path of [copy().replace(V3_ROOT, "ob-ebook-staging-safe"), `/${copy()}`, `${V3_ROOT}/workspace/../states/book-A 1.json`, copy("book-A", "1".repeat(5000))]) expect(classifyReadingStateCopy(path, "file")).toBeUndefined();
    for (const kind of ["folder", "symlink", "unknown", undefined]) expect(classifyReadingStateCopy(copy(), kind)).toBeUndefined();
  });
});

describe("real Store copy protection and names-only diagnostics", () => {
  it("initializes, reads and updates both canonical states despite invalid-byte and orphan copies, with zero side-copy I/O", async () => {
    const f = fixture(); const protectedFiles = new Map<string, Uint8Array>();
    for (const path of [copy(), copy("book-A", "1"), copy("book-B"), copy("orphan")]) { const bytes = new Uint8Array([255, 0, 254]); f.vault.files.set(path, bytes); protectedFiles.set(path, bytes.slice()); }
    expect(await f.service.initialize(ctx())).toMatchObject({ ok: true });
    for (const id of ["book-A", "book-B"]) {
      expect(await f.service.loadReadingState(id, ctx(id))).toMatchObject({ ok: true, value: { bookId: id } });
      expect(await f.store.writeState(update(id), ctx(id))).toMatchObject({ ok: true });
    }
    expect(await f.service.queryReadingStateCopies!(ctx())).toMatchObject({ ok: true, value: { workspaceId: "ws-copy", total: 4, truncated: false,
      copies: [{ bookId: "book-A", total: 2 }, { bookId: "book-B", total: 1 }, { bookId: "orphan", total: 1 }] } });
    expectCopiesUntouched(f.vault, protectedFiles);
  });
  it.each(["missing", "json", "schema", "bookId"])("protects %s A without creating it, preserving B and original error semantics", async (mode) => {
    const f = await ready(); f.vault.files.set(copy(), encode("not JSON"));
    if (mode === "missing") f.vault.files.delete(canonical());
    else f.vault.files.set(canonical(), encode(mode === "json" ? "{" : mode === "schema" ? { schemaVersion: 900 } : state("other-book")));
    const before = f.vault.files.get(canonical())?.slice();
    const read = await f.service.loadReadingState("book-A", ctx("book-A"));
    expect(read).toMatchObject({ ok: false, error: { code: mode === "missing" ? "conflict" : "security-rejected", userAction: "repair" } });
    if (read.ok) throw new Error("expected protection");
    expect(readingStateCopyProtectionDetail(read.error)).toMatchObject({ kind: "reading-state-copy-protection", workspaceId: "ws-copy", bookId: "book-A", canonicalPath: "workspace/states/book-A.json",
      copyPaths: ["workspace/states/book-A 3.json"], total: 1, truncated: false, reason: mode === "missing" ? "canonical-missing" : "canonical-invalid", originalError: { code: mode === "missing" ? "missing" : "security-rejected" } });
    const write = await f.store.writeState(mode === "missing" ? create() : update(), ctx("book-A"));
    expect(write.ok).toBe(false); if (!write.ok) expect(readingStateCopyProtectionDetail(write.error)).toBeDefined();
    expect(f.vault.files.get(canonical())).toEqual(before);
    expect(await f.store.writeState(update("book-B"), ctx("book-B"))).toMatchObject({ ok: true });
    expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
  });
  it.each(["read", "update"])("protects canonical disappearance between exists and %s without reading copies", async (operation) => {
    const f = await ready(); f.vault.files.set(copy(), encode("bad")); let removed = false;
    f.vault.hook = (call, phase) => {
      if (!removed && call.method === "read" && call.path === canonical() && phase === "before") { removed = true; f.vault.files.delete(canonical()); }
    };
    const result = operation === "read" ? await f.store.readState("book-A", ctx()) : await f.store.writeState(update(), ctx());
    expect(result).toMatchObject({ ok: false, error: { code: "conflict", cause: { kind: "reading-state-copy-protection", reason: "canonical-missing" } } });
    expect(f.vault.files.has(canonical())).toBe(false); expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
  });
  it.each(["valid-read", "create", "json", "schema", "bookId", "io"])("review P2 rechecks canonical-first then copy arrivals for %s", async (mode) => {
    const f = await ready(); f.vault.files.delete(canonical()); let absentObserved = false, inserted = false;
    const arrivals: string[] = [];
    const external = mode === "json" ? encode("{") : mode === "schema" ? encode({ schemaVersion: 900 }) : encode(state(mode === "bookId" ? "book-B" : "book-A", 4));
    f.vault.hook = (call, phase) => {
      if (call.method === "exists" && call.path === canonical() && phase === "after" && !f.vault.files.has(canonical())) absentObserved = true;
      if (!inserted && absentObserved && call.method === "list" && call.path.endsWith("/states") && phase === "before") {
        inserted = true; f.vault.files.set(canonical(), external); arrivals.push("canonical");
        expect(f.vault.files.has(canonical())).toBe(true); f.vault.files.set(copy(), encode("bad")); arrivals.push("copy");
      }
      if (mode === "io" && inserted && call.method === "read" && call.path === canonical() && phase === "before") return createDomainError("failed", { message: "external canonical I/O" });
    };
    const result = mode === "create" ? await f.store.writeState(create(), ctx()) : await f.store.readState("book-A", ctx());
    expect(arrivals).toEqual(["canonical", "copy"]); expect(f.vault.files.get(canonical())).toEqual(external);
    if (mode === "valid-read") expect(result).toMatchObject({ ok: true, value: { bookId: "book-A", revision: 4 } });
    else {
      expect(result).toMatchObject({ ok: false, error: { code: mode === "create" ? "conflict" : mode === "io" ? "failed" : "security-rejected" } });
      if (result.ok) throw new Error("expected rejection");
      if (mode === "create" || mode === "io") expect(readingStateCopyProtectionDetail(result.error)).toBeUndefined();
      else expect(readingStateCopyProtectionDetail(result.error)?.reason).toBe("canonical-invalid");
    }
    expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
    expect(f.vault.calls.some((call) => call.method === "rename" && call.next === canonical())).toBe(false);
  });
  it("keeps plain missing first creation", async () => {
    const f = await ready(); f.vault.files.delete(canonical());
    expect(await f.store.readState("book-A", ctx())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(await f.store.writeState(create(), ctx())).toMatchObject({ ok: true });
    expect(await f.store.readState("book-A", ctx())).toMatchObject({ ok: true, value: state() });
  });
  it.each(["failed", "missing", "cancelled", "security-rejected"] as const)("does not turn failed %s inventory into creatable missing", async (code) => {
    const f = await ready(); f.vault.files.delete(canonical());
    f.vault.hook = (call) => { if (call.method === "list" && call.path.endsWith("/states")) return createDomainError(code); };
    const read = await f.store.readState("book-A", ctx());
    expect(read.ok).toBe(false); if (!read.ok) { expect(read.error.code).toBe(code === "missing" ? "failed" : code); expect(readingStateCopyProtectionDetail(read.error)).toBeUndefined(); }
    expect((await f.store.writeState(create(), ctx())).ok).toBe(false);
    expect(f.vault.files.has(canonical())).toBe(false);
  });
  it.each(["exists", "read"] as const)("marks %s failures on only the canonical state path as state-only unavailable", async method => {
    const f = await ready(); f.vault.files.set(copy(), encode("{"));
    const originalError = createDomainError("failed", { message: `canonical ${method} failed` });
    f.vault.hook = call => call.method === method && call.path === canonical() ? originalError : undefined;
    const read = await f.store.readState("book-A", ctx());
    expect(read).toMatchObject({ ok: false, error: { code: "failed", cause: { kind: "reading-state-read-unavailable",
      workspaceId: "ws-copy", bookId: "book-A", canonicalPath: "workspace/states/book-A.json", originalError: { code: "failed" } } } });
    if (!read.ok) expect(readingStateCopyProtectionDetail(read.error)).toBeUndefined();
    expect(f.vault.calls.filter(call => call.path === copy() || call.next === copy())).toEqual([]);
  });
  it("does not tag workspace marker failures as canonical-state I/O", async () => {
    const f = await ready(); const originalError = createDomainError("security-rejected", { message: "invalid workspace marker" });
    f.vault.hook = call => call.method === "read" && call.path === V3_MARKER ? originalError : undefined;
    const read = await f.store.readState("book-A", ctx());
    expect(read).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    if (!read.ok) expect(read.error.cause).not.toMatchObject({ kind: "reading-state-read-unavailable" });
  });
  it("does not disguise marker failures as book-level protection", async () => {
    const f = await ready(); f.vault.files.delete(canonical()); f.vault.files.set(copy(), encode("{")); f.vault.files.set(V3_MARKER, encode("{"));
    const result = await f.store.readState("book-A", ctx()); expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    if (!result.ok) expect(readingStateCopyProtectionDetail(result.error)).toBeUndefined();
  });
  it("bounds display while counting and protecting all copies, with stable scoped sorting and no state content reads", async () => {
    const f = await ready();
    for (let group = 39; group >= 0; group--) for (let index = 40; index >= 1; index--) f.vault.files.set(copy(`group-${String(group).padStart(2, "0")}`, String(index)), encode("bad"));
    f.vault.calls.length = 0;
    const all = await f.store.queryReadingStateCopies(ctx()); expect(all.ok).toBe(true); if (!all.ok) return;
    expect(all.value).toMatchObject({ total: 1600, truncated: true }); expect(all.value.copies).toHaveLength(32);
    expect(all.value.copies[0]).toMatchObject({ bookId: "group-00", total: 40, truncated: true }); expect(all.value.copies[0].copyPaths).toHaveLength(32);
    expect(validateReadingStateCopiesSnapshot(all.value)).toBeNull();
    const scoped = await f.store.queryReadingStateCopies(ctx("group-39")); expect(scoped).toMatchObject({ ok: true, value: { total: 40, truncated: true, copies: [{ bookId: "group-39", total: 40 }] } });
    expect(f.vault.calls.filter((call) => call.method !== "list" && !(call.method === "read" && call.path === V3_MARKER))).toEqual([]);
    expect(await f.store.writeState(create("group-39"), ctx("group-39"))).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
  it.each(["book-A conflicted copy.json", "unexpected.txt", "book-A 01.json"])("still rejects unknown state member %s", async (name) => {
    const f = fixture(); f.vault.files.set(`${V3_ROOT}/workspace/states/${name}`, encode("bad")); expect((await f.service.initialize(ctx())).ok).toBe(false);
  });
  it("rejects copy-shaped folders, out-of-bound listings, and duplicate copy listings", async () => {
    for (const mode of ["folder", "escape", "duplicate"]) {
      const f = await ready(); const list = f.vault.list.bind(f.vault);
      vi.spyOn(f.vault, "list").mockImplementation(async (path, context) => {
        const result = await list(path, context); if (!result.ok || path !== `${V3_ROOT}/workspace/states`) return result;
        const entry: VaultEntry = { path: mode === "escape" ? "outside/book-A 3.json" : copy(), kind: mode === "folder" ? "folder" : "file" };
        return okResult(context.operationId, [...result.value, entry, ...(mode === "duplicate" ? [entry] : [])]);
      });
      expect(await f.store.queryReadingStateCopies(ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect((await f.store.writeState(update(), ctx())).ok).toBe(false);
    }
  });
  it("recovery inventory rejects but never reads numeric copies", async () => {
    const f = await ready(); f.vault.files.set(copy(), encode("bad")); const markerBytes = f.vault.files.get(V3_MARKER)!.slice(); f.vault.files.delete(V3_MARKER);
    const result = await f.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes }, ctx());
    expect(result).toMatchObject({ ok: true, value: { canCommit: false, blockers: expect.arrayContaining([expect.objectContaining({ path: "workspace/states/book-A 3.json", rule: "unknown-member" })]) } });
    expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
  });
});

describe("create checkpoints and update backup ownership", () => {
  it.each(["initial", "staged-readback", "final-vacancy"])("rejects copy arrival at %s before activation", async (point) => {
    const f = await ready(); f.vault.files.delete(canonical()); let inserted = false; let vacancies = 0, stagedReads = 0;
    f.vault.hook = (call, phase) => {
      if (call.method === "exists" && call.path === canonical() && phase === "after") vacancies++;
      if (call.method === "read" && call.path.includes("/workspace/artifacts/ob-ebook-staging-") && phase === "after") stagedReads++;
      const match = point === "initial" ? call.method === "exists" && call.path === canonical() && phase === "after" && vacancies === 1
        : point === "staged-readback" ? call.method === "read" && call.path.includes("/workspace/artifacts/ob-ebook-staging-") && phase === "after"
        : call.method === "exists" && call.path === canonical() && phase === "after" && stagedReads === 2;
      if (!inserted && match) { inserted = true; f.vault.files.set(copy(), encode("bad")); }
    };
    const result = await f.store.writeState(create(), ctx()); expect(inserted).toBe(true);
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } }); if (!result.ok) expect(readingStateCopyProtectionDetail(result.error)?.reason).toBe("canonical-missing");
    expect(f.vault.files.has(canonical())).toBe(false); expect(f.vault.calls.some((call) => call.method === "rename" && call.next === canonical())).toBe(false);
  });
  it.each(["before-activation", "after-activation", "after-cleanup"])("keeps confirmed creation successful for copy arrival %s after the last inventory", async (point) => {
    const f = await ready(); f.vault.files.delete(canonical()); let inserted = false;
    enableEmptyWorkingCopyRemoval(f.vault);
    const host: VaultAdapter = f.vault;
    let cleanupRoot: string | undefined;
    host.removeSettledWorkingCopy = async (request, operation) => {
      cleanupRoot = request.root;
      if (request.files.length || request.guards?.length !== 2) throw Error("expected guarded first publication");
      for (const guard of request.guards) {
        const raw = f.vault.files.get(guard.path);
        if (!raw || !await matchesWorkingCopyEvidence(raw, guard)) throw Error("stale cleanup evidence");
      }
      for (const dir of [...request.directories].sort((a,b) => b.length - a.length)) {
        const removed = await host.removeEmptyTemporaryDirectory!(dir, operation);
        if (!removed.ok) return removed;
      }
      return okResult(operation.operationId, { path: request.root });
    };
    f.vault.hook = (call, phase) => {
      if (!inserted && (point === "after-cleanup" ? call.method === "empty-rmdir" && call.path === cleanupRoot && phase === "after"
        : call.method === "rename" && call.next === canonical() && phase === (point === "before-activation" ? "before" : "after"))) {
        inserted = true; f.vault.files.set(copy(), encode("late"));
      }
    };
    expect(await f.store.writeState(create(), ctx())).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } }); expect(inserted).toBe(true);
    expect(await f.store.readState("book-A", ctx())).toMatchObject({ ok: true, value: state() }); expect(f.vault.files.get(copy())).toEqual(encode("late"));
  });
  it("verifies an applied SDK update after late cancellation without staging or replay", async () => {
    const { vault, store } = await ready();
    const path = canonical(), controller = new AbortController(), operation = ctx("book-A", controller);
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "state-activate" && call.path === path) controller.abort();
    };
    expect(await store.writeState(update(), operation)).toMatchObject({ ok: true, value: { path, revision: 1 } });
    const activation = vault.calls.findIndex(call => call.method === "state-activate");
    expect(activation).toBeGreaterThanOrEqual(0);
    expect(vault.calls[activation].context.signal).toBe(operation.signal);
    const readbacks = vault.calls.slice(activation + 1).filter(call => call.method === "read" && call.path === path);
    expect(readbacks).toHaveLength(2);
    expect(readbacks.every(call => call.context.signal !== operation.signal && !call.context.signal.aborted && call.context.operationId === operation.operationId)).toBe(true);
    expect(vault.calls.filter(call => call.method === "state-activate")).toHaveLength(1);
    expect(vault.calls.some(call => ["mkdir", "create", "rename", "write", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("updates the canonical file in place despite a protected numeric copy", async () => {
    const f = await ready(), protectedCopy = encode("bad"); f.vault.files.set(copy(), protectedCopy); f.vault.calls.length = 0;
    expect(await f.store.writeState(update(), ctx())).toMatchObject({ ok: true, value: { path: canonical(), revision: 1 } });
    expect(Array.from(f.vault.files.get(canonical())!)).toEqual(Array.from(encode(state("book-A", 1))));
    expect(f.vault.files.get(copy())).toEqual(protectedCopy);
    expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
    expect(f.vault.calls.some((call) => call.method === "state-activate" && call.path === canonical())).toBe(true);
    expect(f.vault.calls.filter((call) => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
  });
  it.each(["same-revision-prestate", "state-activate-before", "state-activate-after"] as const)("preserves exact external canonical bytes at %s despite protected copies", async (point) => {
    const f = await ready(); f.vault.files.set(copy(), encode("bad"));
    const external = encode({ ...state(), portableView: { readingMode: "scroll" } }); let inserted = false;
    if (point === "same-revision-prestate") { f.vault.files.set(canonical(), external); inserted = true; }
    f.vault.hook = (call, phase) => {
      const match = call.method === "state-activate" && call.path === canonical()
        && phase === (point === "state-activate-after" ? "after" : "before");
      if (!inserted && match) { inserted = true; f.vault.files.set(canonical(), external); }
    };
    const result = await f.store.writeState(update(), ctx());
    expect(result).toMatchObject({ ok: false, error: { code: point === "state-activate-after" ? "partial" : "conflict" } });
    expect(inserted).toBe(true); expect(f.vault.files.get(canonical())).toEqual(external);
    expect(f.vault.calls.filter((call) => call.path === copy() || call.next === copy())).toEqual([]);
  });
  it("queues public same-book reads behind SDK update but allows other books and internal save/readback without deadlock", async () => {
    const f = await ready(); f.vault.files.set(copy(), encode("bad")); const entered = gate(), release = gate();
    f.vault.hook = async (call, phase) => {
      if (call.method === "state-activate" && call.path === canonical() && phase === "before") { entered.resolve(); await release.promise; }
    };
    const patch = { payload: { expectedRevision: 0, expectedSource: book("book-A").source, reason: "toc", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } } } };
    const saving = f.service.saveReadingState("book-A", patch, ctx("book-A")); await entered.promise;
    let resolved = false; const reading = f.service.loadReadingState("book-A", ctx("book-A")).then((result) => { resolved = true; return result; });
    expect(await f.service.loadReadingState("book-B", ctx("book-B"))).toMatchObject({ ok: true }); expect(resolved).toBe(false);
    expect(await f.service.queryReadingStateCopies!(ctx("book-A"))).toMatchObject({ ok: true, value: { total: 1 } });
    release.resolve(); expect(await saving).toMatchObject({ ok: true, value: { revision: 1 } }); expect(await reading).toMatchObject({ ok: true, value: { revision: 1 } });
  });
});

describe("guarded metadata contracts", () => {
  it("extracts genuine protection descriptors but never executes getters or proxy traps", async () => {
    const f = await ready(); f.vault.files.delete(canonical()); f.vault.files.set(copy(), encode("bad")); const read = await f.store.readState("book-A", ctx());
    if (read.ok) throw new Error("expected error"); const detail = readingStateCopyProtectionDetail(read.error)!; expect(detail.originalError.code).toBe("missing");
    let getters = 0;
    for (const value of [Object.defineProperty({}, "cause", { get() { getters++; throw new Error("getter"); } }),
      { code: "conflict", cause: Object.defineProperty({}, "kind", { get() { getters++; return "reading-state-copy-protection"; } }) },
      { code: "conflict", cause: { ...detail, copyPaths: ["workspace/states/book-B 3.json"] } },
      { code: "conflict", cause: { ...detail, originalError: Object.defineProperty({}, "code", { get() { getters++; return "missing"; } }) } },
      new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } })]) expect(readingStateCopyProtectionDetail(value)).toBeUndefined();
    expect(getters).toBe(0);
    const paths = [...detail.copyPaths]; Object.defineProperty(paths, "0", { get() { getters++; return detail.copyPaths[0]; } });
    expect(readingStateCopyProtectionDetail({ code: "conflict", cause: { ...detail, copyPaths: paths } })).toBeUndefined(); expect(getters).toBe(0);
  });
  it.each(["invalid-result", "invalid-dto", "cross-book", "cancel-after", "throw"])("G2 rejects %s metadata response", async (mode) => {
    const f = await ready(); const controller = new AbortController(); const context = ctx("book-A", controller);
    vi.spyOn(f.store, "queryReadingStateCopies").mockImplementation(async () => {
      if (mode === "throw") throw new Error("inventory unavailable");
      if (mode === "invalid-result") return {} as Result<ReadingStateCopiesSnapshot>;
      if (mode === "cancel-after") controller.abort();
      return okResult(context.operationId, mode === "invalid-dto" ? { workspaceId: "ws-copy", copies: [], total: 1, truncated: false } : {
        workspaceId: "ws-copy", copies: [{ bookId: mode === "cross-book" ? "book-B" : "book-A", canonicalPath: `workspace/states/${mode === "cross-book" ? "book-B" : "book-A"}.json`, copyPaths: [`workspace/states/${mode === "cross-book" ? "book-B" : "book-A"} 3.json`], total: 1, truncated: false }], total: 1, truncated: false });
    });
    const service = createReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService });
    expect(await service.queryReadingStateCopies!(context)).toMatchObject({ ok: false, error: { code: mode === "cancel-after" ? "cancelled" : mode === "throw" ? "failed" : "security-rejected" } });
  });
  it.each(["book", "workspace"])("review P2 G2 rejects Result value getters changing %s without invoking them", async (fault) => {
    const f = await ready(); let gets = 0;
    const snapshot = (bookId: string, workspaceId: string): ReadingStateCopiesSnapshot => ({ workspaceId, copies: [{ bookId, canonicalPath: `workspace/states/${bookId}.json`, copyPaths: [`workspace/states/${bookId} 3.json`], total: 1, truncated: false }], total: 1, truncated: false });
    const legal = snapshot("book-A", "ws-copy"), foreign = snapshot(fault === "book" ? "book-B" : "book-A", fault === "workspace" ? "foreign-workspace" : "ws-copy");
    const response = Object.defineProperty({ ok: true, operationId: "copy-protection" }, "value", { enumerable: true, get() { return ++gets <= 4 ? legal : foreign; } });
    vi.spyOn(f.store, "queryReadingStateCopies").mockResolvedValue(response as Result<ReadingStateCopiesSnapshot>);
    const service = createReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService });
    expect(await service.queryReadingStateCopies!(ctx("book-A"))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(gets).toBe(0);
  });
  it("rejects hidden out-of-scope group counts and stops pre-cancelled or invalid queries before Store dispatch", async () => {
    const f = await ready(); const query = vi.spyOn(f.store, "queryReadingStateCopies").mockResolvedValue(okResult("copy-protection", {
      workspaceId: "ws-copy", copies: [{ bookId: "book-A", canonicalPath: "workspace/states/book-A.json", copyPaths: ["workspace/states/book-A 3.json"], total: 1, truncated: false }], total: 2, truncated: true,
    }));
    expect(await f.service.queryReadingStateCopies!(ctx("book-A"))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    const controller = new AbortController(); controller.abort();
    expect(await f.service.queryReadingStateCopies!(ctx("book-A", controller))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect((await f.service.queryReadingStateCopies!({ ...ctx(), bookId: "../escape" })).ok).toBe(false); expect(query).toHaveBeenCalledTimes(1);
  });
  it("counts G3 unqueued copy queries against recovery entry and releases accounting afterwards", async () => {
    const f = await ready(); const entered = gate(), release = gate();
    f.vault.hook = async (call, phase) => { if (call.method === "list" && call.path.endsWith("/states") && phase === "before") { entered.resolve(); await release.promise; } };
    const query = f.service.queryReadingStateCopies!(ctx()); await entered.promise;
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    release.resolve(); expect((await query).ok).toBe(true);
    const recovery = await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx()); expect(recovery.ok).toBe(true);
    expect(await f.service.queryReadingStateCopies!(ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
});
