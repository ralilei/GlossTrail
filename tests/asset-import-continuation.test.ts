import { describe, expect, it } from "vitest";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createReaderDataService } from "../src/data/reader-data-service";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import type { BackupManifest, AssetImportContinuationPreview } from "../src/data/reader-data-contracts";
import { captureAssetImportContinuationRequest, captureAssetImportContinuationCommitRequest, captureAssetImportOriginalOperationsRequest, decodeAssetImportIntent, encodeAssetImportIntent } from "../src/data/asset-import";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { V3_DIRECTORIES, V3_MARKER, isAssetImportRoot } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const id = "11111111-1111-4111-8111-111111111111", stamp = "2026-11-08T00:00:00.000Z";
const root = "ob-ebook-backup-55555555-5555-4555-8555-555555555555";
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal });
const value = <T>(result: Result<T>): T => { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; };
const hash = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const mutations = (vault: G3MemoryVault) => vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method));
const roots = (vault: G3MemoryVault) => [...vault.dirs].filter(isAssetImportRoot);
const roles = ["source", "note", "state", "book"] as const;
const names = ["source.epub", "note.md", "state.json", "book.json"];
const targets = ["ob-ebook/library/recovery.epub", "ob-ebook/notes/recovery.md", `ob-ebook/workspace/states/${id}.json`, `ob-ebook/workspace/books/${id}.json`];

async function fixture(readingStatePolicy: "reset" | "from-backup" = "from-backup") {
  const vault = new G3MemoryVault();
  for (const path of ["ob-ebook", ...V3_DIRECTORIES.map(path => `ob-ebook/${path}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "recover-target", createdAt: stamp }));
  const source = new TextEncoder().encode("disposable EPUB bytes");
  const locator = { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start: 1, end: 1 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } };
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 7,
    metadata: { title: "Recovery fixture", authors: [], format: "epub" }, source: { path: "library/recovery.epub", byteSize: source.length, sha256: await hash(source) },
    note: { path: "notes/recovery.md", format: "reading-notes-v3" }, bookmarks: [],
    annotations: [{ annotationId: "22222222-2222-4222-8222-222222222222", type: "highlight", color: "yellow", locator, sectionPath: [], excerpt: "", projectionState: "consistent", createdAt: stamp, updatedAt: stamp }],
    createdAt: stamp, updatedAt: stamp };
  const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 13,
    resume: { locator, progress: 0.4, updatedAt: stamp }, portableView: { readingMode: "scroll" }, lastOpenedAt: stamp };
  const noteResult = await patchSemanticBookNoteV3(null, id, "recover-source", { bookId: id, annotationId: "22222222-2222-4222-8222-222222222222", precondition: { kind: "create" },
    payload: { operation: "create-unit", annotationCreatedAt: stamp, excerpt: "quote", noteMarkdown: "Free original knowledge\n", eol: "\n" } });
  if (!noteResult.ok) throw new Error(noteResult.reason);
  const note = noteResult.value;
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId: root.slice("ob-ebook-backup-".length), createdAt: stamp,
    workspaceId: "recover-source", profile: "full", dataModel: "ob-ebook-v3", sourceIncluded: true, files: [] };
  const members = [["workspace/workspace.json", "marker", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "recover-source", createdAt: stamp })],
    [`workspace/books/${id}.json`, "workspace", raw(book)], [`workspace/states/${id}.json`, "state", raw(state)], [book.note.path, "note", note.bytes], [book.source.path, "source", source]] as const;
  vault.dirs.add(root);
  for (const [path, kind, bytes] of members) {
    const parts = path.split("/"); for (let index = 1; index < parts.length; index++) vault.dirs.add(`${root}/${parts.slice(0, index).join("/")}`);
    vault.files.set(`${root}/${path}`, Uint8Array.from(bytes)); manifest.files.push({ path, kind, bytes: bytes.length, sha256: await hash(bytes) });
  }
  vault.files.set(`${root}/backup-manifest.json`, raw(manifest));
  const make = async () => { const store = new V3WorkspaceStore(vault, () => {}); value(await store.validateExistingWorkspace(context())); return store; };
  const store = await make(), request = { root, bookId: id, readingStatePolicy };
  const interrupt = async (method: "rename" | "create", member: string, phase: "before" | "after" = "before") => {
    const plan = value(await store.inspectBookAssets(request, context())); let once = false;
    vault.hook = (call, observed) => { if (!once && observed === phase && call.method === method && call.path.endsWith(`/candidate/${member}`)) { once = true; return createDomainError("failed", { message: "injected interruption" }); } };
    const result = await store.importBookAssets({ ...request, token: plan.token }, context());
    vault.hook = undefined; expect(once).toBe(true); expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    return roots(vault)[0];
  };
  const commit = (preview: AssetImportContinuationPreview) => ({ operationRoot: preview.operationRoot, bookId: id, previewId: preview.previewId });
  return { vault, store, make, state, manifest, interrupt, commit };
}

describe("source-independent original import discovery", () => {
  it("strictly captures only an optional finite book selector without getters or source capabilities", async () => {
    const f = await fixture(); let invoked = 0;
    const getter = Object.defineProperty({}, "bookId", { enumerable: true, get() { invoked++; return id; } });
    expect(captureAssetImportOriginalOperationsRequest({})).toEqual({});
    expect(captureAssetImportOriginalOperationsRequest({ bookId: id })).toEqual({ bookId: id });
    for (const input of [undefined, null, [], { bookId: undefined }, { sourceRoot: root }, getter]) {
      expect(captureAssetImportOriginalOperationsRequest(input)).toBeUndefined();
      f.vault.calls.length = 0;
      expect(await f.store.listOriginalBookAssetImports(input as never, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect(f.vault.calls).toHaveLength(0);
    }
    expect(invoked).toBe(0);
  });

  it("limits discovery to the current workspace and optional book scope without widening scoped callers", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "source.epub");
    const current = value(await f.store.listOriginalBookAssetImports({ bookId: id }, context()));
    expect(current).toMatchObject([{ operationRoot, bookId: id }]);
    expect(value(await f.store.listOriginalBookAssetImports({}, { ...context(), bookId: id }))).toEqual(current);
    const otherId = "33333333-3333-4333-8333-333333333333";
    expect(value(await f.store.listOriginalBookAssetImports({ bookId: otherId }, context()))).toEqual([]);
    f.vault.calls.length = 0;
    expect(await f.store.listOriginalBookAssetImports({ bookId: id }, { ...context(), bookId: otherId })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.vault.calls).toHaveLength(0);
    const intent = decodeAssetImportIntent(f.vault.files.get(`${operationRoot}/intent.json`)!)!;
    f.vault.files.set(`${operationRoot}/intent.json`, encodeAssetImportIntent({ ...intent, target: { ...intent.target, workspaceId: "another-workspace" } }));
    expect(value(await f.store.listOriginalBookAssetImports({}, context()))).toEqual([]);
  });

  it.each(["future", "result", "foreign", "read-failure"])("preserves and refuses %s history instead of omitting it", async mode => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "source.epub");
    if (mode === "future") {
      const intent = decodeAssetImportIntent(f.vault.files.get(`${operationRoot}/intent.json`)!)!;
      f.vault.files.set(`${operationRoot}/intent.json`, raw({ ...intent, schemaVersion: 4 }));
    } else if (mode === "result") f.vault.files.set(`${operationRoot}/result.json`, raw({ kind: "unknown" }));
    else if (mode === "foreign") f.vault.files.set(`${operationRoot}/candidate/foreign.txt`, raw("preserve"));
    else f.vault.hook = (call, phase) => call.method === "read" && phase === "before" && call.path === `${operationRoot}/intent.json` ? createDomainError("failed") : undefined;
    f.vault.calls.length = 0;
    expect((await f.store.listOriginalBookAssetImports({}, context())).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("returns all 32 matching records, but refuses an overflowing discovery rather than choosing or truncating", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "source.epub");
    const original = decodeAssetImportIntent(f.vault.files.get(`${operationRoot}/intent.json`)!)!;
    const parent = operationRoot.slice(0, operationRoot.lastIndexOf("/"));
    const add = () => {
      const operationId = crypto.randomUUID(), selectedRoot = `${parent}/ob-ebook-asset-import-${operationId}`;
      f.vault.dirs.add(selectedRoot); f.vault.files.set(`${selectedRoot}/intent.json`, encodeAssetImportIntent({ ...original, operationId }));
    };
    for (let index = 1; index < 32; index++) add();
    f.vault.calls.length = 0;
    expect(value(await f.store.listOriginalBookAssetImports({}, context()))).toHaveLength(32);
    expect(mutations(f.vault)).toHaveLength(0);
    add(); f.vault.calls.length = 0;
    expect(await f.store.listOriginalBookAssetImports({}, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("excludes closed legacy not-published attempts without rewriting them", async () => {
    const f = await fixture("reset"), operationRoot = await f.interrupt("create", "source.epub");
    const original = [...f.vault.files.get(`${operationRoot}/result.json`)!]; f.vault.calls.length = 0;
    expect(value(await f.store.listOriginalBookAssetImports({}, context()))).toEqual([]);
    expect(mutations(f.vault)).toHaveLength(0); expect([...f.vault.files.get(`${operationRoot}/result.json`)!]).toEqual(original);
  });

  it("refuses a workspace marker changed during namespace discovery", async () => {
    const f = await fixture(); await f.interrupt("rename", "source.epub");
    f.vault.hook = (call, phase) => { if (call.method === "asset-import-roots" && phase === "after") {
      const marker = JSON.parse(new TextDecoder().decode(f.vault.files.get(V3_MARKER)!));
      f.vault.files.set(V3_MARKER, raw({ ...marker, createdAt: "2026-11-07T00:00:00.000Z" }));
    } };
    f.vault.calls.length = 0;
    expect(await f.store.listOriginalBookAssetImports({}, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("discovers a completed original operation after restart without any selected source and settles with zero data replay", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    for (const path of [...f.vault.files.keys()]) if (path.startsWith(`${root}/`)) f.vault.files.delete(path);
    for (const path of [...f.vault.dirs]) if (path === root || path.startsWith(`${root}/`)) f.vault.dirs.delete(path);
    const restarted = await f.make(); f.vault.calls.length = 0;
    const discovered = value(await restarted.listOriginalBookAssetImports!({}, context()));
    expect(discovered).toEqual([{ operationRoot, bookId: id, readingStatePolicy: "from-backup", responsibility: "pending" }]);
    expect(mutations(f.vault)).toHaveLength(0);
    expect(f.vault.calls.some(call => call.path === root || call.path.startsWith(`${root}/`))).toBe(false);
    expect(discovered.every(record => !Object.prototype.hasOwnProperty.call(record, "previewId") && !Object.prototype.hasOwnProperty.call(record, "sourceRoot"))).toBe(true);
    expect(await restarted.settleBookAssetImport({ operationRoot, bookId: id, previewId: "00000000-0000-0000-0000-000000000000" }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    const preview = value(await restarted.previewBookAssetImport({ operationRoot: discovered[0].operationRoot, bookId: discovered[0].bookId }, context()));
    expect(preview.status).toBe("settle"); f.vault.calls.length = 0;
    expect(value(await restarted.settleBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", association: "proven" });
    expect(f.vault.calls.filter(call => ["rename", "write"].includes(call.method))).toHaveLength(0);
    expect(f.vault.calls.filter(call => call.method === "create").map(call => call.path)).toEqual([`${operationRoot}/result.json`]);
  });
});

describe("service ownership and repeated current-state confirmation", () => {
  it.each([true, false])("requires this G2/G3 service to issue the original preview even with a shared Store (G2=%s)", async g2 => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    // These settlement paths must never invoke Publication; an accidental dependency cannot pass.
    const dependencies = { workspaceStore: f.store, publicationService: {} as PublicationService };
    const a = g2 ? createReaderDataService(dependencies) : createV3ReaderDataService(dependencies);
    const b = g2 ? createReaderDataService(dependencies) : createV3ReaderDataService(dependencies);
    try {
      const preview = value(await a.previewBookAssetImport!({ operationRoot, bookId: id }, context())); f.vault.calls.length = 0;
      expect(await b.settleBookAssetImport!(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(mutations(f.vault)).toHaveLength(0);
      expect(value(await a.settleBookAssetImport!(f.commit(preview), context()))).toMatchObject({ status: "published", association: "proven" });
    } finally { a.dispose?.(); b.dispose?.(); }
  });

  it.each([true, false])("invalidates service previews on dispose and service reconstruction (G2=%s)", async g2 => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const dependencies = { workspaceStore: f.store, publicationService: {} as PublicationService };
    const a = g2 ? createReaderDataService(dependencies) : createV3ReaderDataService(dependencies);
    const preview = value(await a.previewBookAssetImport!({ operationRoot, bookId: id }, context()));
    a.dispose?.(); f.vault.calls.length = 0;
    expect(await a.settleBookAssetImport!(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "cancelled" } });
    const rebuilt = g2 ? createReaderDataService(dependencies) : createV3ReaderDataService(dependencies);
    try {
      expect(await rebuilt.settleBookAssetImport!(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(mutations(f.vault)).toHaveLength(0);
      const fresh = value(await rebuilt.previewBookAssetImport!({ operationRoot, bookId: id }, context()));
      expect(value(await rebuilt.settleBookAssetImport!(f.commit(fresh), context()))).toMatchObject({ status: "published", association: "proven" });
    } finally { rebuilt.dispose?.(); }
  });

  it("does not let an older completed Store preview replace a newer preview in the same service", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const service = createReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService });
    const previewFromStore = f.store.previewBookAssetImport.bind(f.store);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let completed!: (preview: Result<AssetImportContinuationPreview>) => void;
    const captured = new Promise<Result<AssetImportContinuationPreview>>(resolve => { completed = resolve; });
    const oldContext = context();
    f.store.previewBookAssetImport = async function(input, ctx) {
      const result = this === f.store ? await previewFromStore(input, ctx)
        : { ok: false as const, operationId: ctx.operationId, error: createDomainError("failed", { message: "Store receiver was lost" }) };
      if (ctx.operationId === oldContext.operationId) {
        completed(result);
        await held;
      }
      return result;
    };
    try {
      const older = service.previewBookAssetImport!({ operationRoot, bookId: id }, oldContext);
      const first = value(await Promise.race([captured, older]));
      const newer = value(await service.previewBookAssetImport!({ operationRoot, bookId: id }, context()));
      expect(newer.previewId).not.toBe(first.previewId);
      release();
      await expect(older).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
      f.vault.calls.length = 0;
      await expect(service.settleBookAssetImport!(f.commit(first), context())).resolves.toMatchObject({ ok: false, error: { code: "stale" } });
      expect(mutations(f.vault)).toEqual([]);
      await expect(service.settleBookAssetImport!(f.commit(newer), context())).resolves.toMatchObject({ ok: true, value: { status: "published" } });
    } finally { release(); service.dispose?.(); }
  });

  it("requires fresh preview when a repeated verification observes later legal progress on the same SDK State object", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const stateObject = f.vault.fileIdentity(targets[2]), current = raw({ ...f.state, revision: 30, resume: { ...f.state.resume, progress: 0.99 } });
    let verified = 0;
    f.vault.hook = (call, phase) => { if (call.method === "asset-witness-verify" && phase === "after" && ++verified === 2) f.vault.files.set(targets[2], current); };
    f.vault.calls.length = 0;
    expect((await f.store.settleBookAssetImport(f.commit(preview), context())).ok).toBe(false);
    expect(verified).toBeGreaterThanOrEqual(2); expect(f.vault.fileIdentity(targets[2])).toBe(stateObject);
    expect(mutations(f.vault)).toHaveLength(0); expect([...f.vault.files.get(targets[2])!]).toEqual([...current]);
    f.vault.hook = undefined;
    const fresh = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(value(await f.store.settleBookAssetImport(f.commit(fresh), context()))).toMatchObject({ status: "published", association: "proven" });
  });
});

describe("selected original single-book import continuation", () => {
  it.each([0, 3])("real SDK adapter continues prefix %i and retires original process terminal-last", async failedIndex => {
    const memory = await fixture(), disk = retirementDiskVault({ desktopApp: true });
    try {
      for (const directory of [...memory.vault.dirs].sort((a, b) => a.length - b.length)) disk.mkdir(directory);
      for (const [path, bytes] of memory.vault.files) disk.write(path, bytes);
      const store = new V3WorkspaceStore(disk.adapter, () => {}); value(await store.validateExistingWorkspace(context()));
      const request = { root, bookId: id, readingStatePolicy: "from-backup" as const };
      const plan = value(await store.inspectBookAssets(request, context()));
      const originalRename = disk.host.rename; let once = false;
      disk.host.rename = async (...args) => { await originalRename(...args); if (!once && args[1] === targets[failedIndex]) { once = true; throw Error("late SDK interruption"); } };
      expect(await store.importBookAssets({ ...request, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "partial" } });
      disk.host.rename = originalRename;
      const operationRoot = value(await disk.adapter.listAssetImportRoots(context()))[0].path;
      const restarted = new V3WorkspaceStore(disk.adapter, () => {}); value(await restarted.validateExistingWorkspace(context()));
      const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id }, context()));
      expect(preview.status).toBe(failedIndex === 3 ? "settle" : "continue");
      const before = disk.calls.length;
      const result = value(await restarted.continueBookAssetImport(memory.commit(preview), context()));
      expect(result).toMatchObject({ status: "published", association: "proven", cleanup: { status: "removed" } });
      expect(disk.calls.slice(before).filter(call => call.method === "rename").map(call => call.path))
        .toEqual(names.slice(failedIndex + 1).map(name => `${operationRoot}/candidate/${name}`));
      expect(disk.calls.slice(before).filter(call => call.method === "retire-file").map(call => call.path))
        .toEqual([`${operationRoot}/intent.json`, `${operationRoot}/result.json`, `${operationRoot}/cleanup-complete.json`]);
      expect(disk.exists(operationRoot)).toBe(false); expect(disk.exists(root)).toBe(true);
      expect(disk.calls.some(call => call.method === "trash")).toBe(false);
    } finally { disk.dispose(); }
  });

  it.each([1, 2] as const)("continues legacy intent v%s under reset semantics without rewriting its record", async version => {
    const f = await fixture("reset"), operationRoot = await f.interrupt("rename", "note.md");
    if (version === 2) {
      const intent = decodeAssetImportIntent(f.vault.files.get(`${operationRoot}/intent.json`)!)!;
      const { packagePath: _packagePath, ...source } = intent.source;
      f.vault.files.set(`${operationRoot}/intent.json`, encodeAssetImportIntent({ ...intent, schemaVersion: 2,
        source: { ...source, location: { kind: "vault-backup", root } } }));
    }
    const original = [...f.vault.files.get(`${operationRoot}/intent.json`)!];
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(preview.readingStatePolicy).toBe("reset"); expect(preview.savedPosition).toBeUndefined();
    f.vault.calls.length = 0;
    expect(value(await f.store.continueBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", readingStatePolicy: "reset" });
    expect([...f.vault.files.get(`${operationRoot}/intent.json`)!]).toEqual(original);
    expect(JSON.parse(new TextDecoder().decode(f.vault.files.get(targets[2])!)))
      .toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 0 });
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual(targets.slice(1));
  });

  it("continues workspace-only knowledge and saved position while keeping the original EPUB slot absent", async () => {
    const f = await fixture();
    f.manifest.profile = "workspace"; f.manifest.sourceIncluded = false;
    f.manifest.files = f.manifest.files.filter(member => member.kind !== "source");
    f.vault.files.delete(`${root}/library/recovery.epub`); f.vault.dirs.delete(`${root}/library`);
    f.vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest));
    const operationRoot = await f.interrupt("rename", "state.json", "after"), restarted = await f.make();
    const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(preview).toMatchObject({ sourceMissing: true, savedPosition: "available", publishedRoles: ["note", "state"], remainingRoles: ["book"] });
    f.vault.calls.length = 0;
    expect(value(await restarted.continueBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", sourceMissing: true });
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual([targets[3]]);
    expect(f.vault.files.has(targets[0])).toBe(false);
    expect(JSON.parse(new TextDecoder().decode(f.vault.files.get(targets[2])!))).toEqual({ ...f.state, revision: 0 });
  });

  it("rejects an occupied omitted EPUB slot before issuing an original preview", async () => {
    const f = await fixture();
    const backupEpub = `${root}/library/recovery.epub`, original = f.vault.files.get(backupEpub)!;
    f.manifest.profile = "workspace"; f.manifest.sourceIncluded = false;
    f.manifest.files = f.manifest.files.filter(member => member.kind !== "source");
    f.vault.files.delete(backupEpub); f.vault.dirs.delete(`${root}/library`);
    f.vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest));
    const operationRoot = await f.interrupt("rename", "state.json", "after");
    f.vault.files.set(targets[0], original.slice());
    f.vault.calls.length = 0;
    expect(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()))
      .toMatchObject({ ok: false, error: { code: "conflict", message: "An omitted original role is occupied" } });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(Array.from(f.vault.files.get(targets[0])!)).toEqual(Array.from(original));
    expect(f.vault.files.has(targets[3])).toBe(false);
  });

  it("exposes only matching original roots as bounded read-only discovery after restart", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "state.json"), restarted = await f.make();
    f.vault.calls.length = 0;
    const inspected = value(await restarted.inspectBookAssets({ root, bookId: id, readingStatePolicy: "from-backup" }, context()));
    expect(inspected).toMatchObject({ status: "candidate", originalOperations: [{ operationRoot, bookId: id, readingStatePolicy: "from-backup", responsibility: "pending" }] });
    expect(mutations(f.vault)).toHaveLength(0);
    // Discovery carries no previewId and cannot itself become a continuation confirmation.
    expect(await restarted.continueBookAssetImport({ operationRoot, bookId: id, previewId: "00000000-0000-0000-0000-000000000000" }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it("captures exact bounded continuation DTOs without invoking source or preview getters", () => {
    const operationRoot = "ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174099";
    const previewId = "123e4567-e89b-12d3-a456-426614174099";
    expect(captureAssetImportContinuationRequest({ operationRoot, bookId: id, sourceRoot: root })).toEqual({ operationRoot, bookId: id, sourceRoot: root });
    expect(captureAssetImportContinuationCommitRequest({ operationRoot, bookId: id, previewId })).toEqual({ operationRoot, bookId: id, previewId });
    let invoked = 0;
    expect(captureAssetImportContinuationRequest(Object.defineProperty({ operationRoot, bookId: id }, "sourceRoot", { enumerable: true, get() { invoked++; return root; } }))).toBeUndefined();
    expect(captureAssetImportContinuationCommitRequest(Object.defineProperty({ operationRoot, bookId: id }, "previewId", { enumerable: true, get() { invoked++; return previewId; } }))).toBeUndefined();
    expect(invoked).toBe(0);
    expect(captureAssetImportContinuationCommitRequest({ operationRoot, bookId: id, previewId, sourceRoot: root })).toBeUndefined();
  });

  it.each(names.flatMap((member, index) => (["before", "after"] as const).map(phase => ({ member, index, phase }))))("fresh preview after $member $phase error publishes only the remaining reachable prefix", async ({ member, index, phase }) => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", member, phase), restarted = await f.make();
    f.vault.calls.length = 0;
    const prefix = index + (phase === "after" ? 1 : 0);
    const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(preview).toMatchObject({ readingStatePolicy: "from-backup", status: prefix === 4 ? "settle" : "continue", publishedRoles: roles.slice(0, prefix), remainingRoles: roles.slice(prefix) });
    expect(mutations(f.vault)).toHaveLength(0);
    const result = prefix === 4 ? await restarted.settleBookAssetImport(f.commit(preview), context()) : await restarted.continueBookAssetImport(f.commit(preview), context());
    expect(value(result)).toMatchObject({ status: "published", association: "proven", readingStatePolicy: "from-backup" });
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual(targets.slice(prefix));
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.includes("/candidate/"))).toHaveLength(0);
    expect(roots(f.vault)).toEqual([operationRoot]);
    expect(JSON.parse(new TextDecoder().decode(f.vault.files.get(targets[2])!))).toEqual({ ...f.state, revision: 0 });
    expect(await restarted.continueBookAssetImport(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it.each([{ method: "create", suffix: "/intent.json", phase: "after" }, { method: "read", suffix: "/intent.json", phase: "before" },
    { method: "mkdir", suffix: "/candidate", phase: "before" }, { method: "mkdir", suffix: "/candidate", phase: "after" }] as const)("resumes original intent/candidate preparation $method $phase without a second root", async boundary => {
    const f = await fixture(), request = { root, bookId: id, readingStatePolicy: "from-backup" as const };
    const plan = value(await f.store.inspectBookAssets(request, context())); let once = false;
    f.vault.hook = (call, phase) => { if (!once && call.method === boundary.method && call.path.endsWith(boundary.suffix) && phase === boundary.phase) { once = true; return createDomainError("failed"); } };
    expect(await f.store.importBookAssets({ ...request, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(once).toBe(true); f.vault.hook = undefined;
    const operationRoot = roots(f.vault)[0], restarted = await f.make();
    const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id, sourceRoot: root }, context()));
    f.vault.calls.length = 0;
    expect(value(await restarted.continueBookAssetImport(f.commit(preview), context())).status).toBe("published");
    expect(roots(f.vault)).toEqual([operationRoot]);
    expect(f.vault.calls.filter(call => call.method === "mkdir").map(call => call.path)).toEqual(boundary.method === "mkdir" && boundary.phase === "after" ? [] : [`${operationRoot}/candidate`]);
  });

  it.each(names)("preparation interrupted before %s requires a matching fresh source and fills only the same candidate", async member => {
    const f = await fixture(), operationRoot = await f.interrupt("create", member), restarted = await f.make();
    const existing = [...f.vault.files].filter(([path]) => path.startsWith(`${operationRoot}/candidate/`)).map(([path, bytes]) => [path, [...bytes]]);
    f.vault.calls.length = 0;
    const required = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(required.status).toBe("source-required"); expect(mutations(f.vault)).toHaveLength(0);
    const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id, sourceRoot: root }, context()));
    expect(preview.status).toBe("continue"); expect(mutations(f.vault)).toHaveLength(0);
    expect(value(await restarted.continueBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", association: "proven" });
    expect(roots(f.vault)).toEqual([operationRoot]);
    for (const [path] of existing) expect(f.vault.calls.some(call => call.method === "create" && call.path === path)).toBe(false);
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual(targets);
  });

  it("rejects a source with different manifest before preparing any candidate", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("create", "book.json");
    const changed = { ...f.manifest, createdAt: "2026-11-07T00:00:00.000Z" };
    f.vault.files.set(`${root}/backup-manifest.json`, raw(changed)); f.vault.calls.length = 0;
    expect(await f.store.previewBookAssetImport({ operationRoot, bookId: id, sourceRoot: root }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("settles complete data without source access or replay and retains later legitimate progress", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const current = raw({ ...f.state, revision: 19, resume: { ...f.state.resume, progress: 0.9 } });
    f.vault.files.set(targets[2], current);
    for (const path of [...f.vault.files.keys()]) if (path.startsWith(`${root}/`)) f.vault.files.delete(path);
    const restarted = await f.make(); f.vault.calls.length = 0;
    const preview = value(await restarted.previewBookAssetImport({ operationRoot, bookId: id }, context())); expect(preview.status).toBe("settle");
    expect(value(await restarted.settleBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", association: "proven" });
    expect(f.vault.calls.filter(call => ["rename", "write"].includes(call.method))).toHaveLength(0);
    expect(f.vault.calls.filter(call => call.method === "create").map(call => call.path)).toEqual([`${operationRoot}/result.json`]);
    expect([...f.vault.files.get(targets[2])!]).toEqual([...current]);
  });

  it("keeps the original no-saved-position fact after a complete book acquires later legitimate progress", async () => {
    const f = await fixture();
    const { resume: _resume, ...noResume } = f.state;
    const sourceBytes = raw(noResume), member = f.manifest.files.find(file => file.kind === "state")!;
    f.vault.files.set(`${root}/${member.path}`, sourceBytes); member.bytes = sourceBytes.length; member.sha256 = await hash(sourceBytes);
    f.vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest));
    const operationRoot = await f.interrupt("rename", "book.json", "after");
    const current = raw({ ...f.state, revision: 24 }); f.vault.files.set(targets[2], current);
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(preview).toMatchObject({ status: "settle", savedPosition: "not-saved" });
    expect(value(await f.store.settleBookAssetImport(f.commit(preview), context()))).toMatchObject({ savedPosition: "not-saved", status: "published" });
    expect([...f.vault.files.get(targets[2])!]).toEqual([...current]);
  });

  it("late receipt create requires fresh settlement, never copies or recreates the original result", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    f.vault.hook = (call, phase) => call.method === "create" && phase === "after" && call.path.endsWith("/result.json") ? createDomainError("failed") : undefined;
    expect(value(await f.store.settleBookAssetImport(f.commit(preview), context()))).toMatchObject({ status: "published", receiptPending: true, association: "unproven" });
    const original = [...f.vault.files.get(`${operationRoot}/result.json`)!];
    f.vault.hook = undefined;
    const fresh = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    f.vault.calls.length = 0;
    expect(value(await f.store.settleBookAssetImport(f.commit(fresh), context()))).toMatchObject({ status: "published", association: "proven" });
    expect(mutations(f.vault)).toHaveLength(0); expect([...f.vault.files.get(`${operationRoot}/result.json`)!]).toEqual(original);
  });

  it("Stop after final dispatched Book settles without replaying the saved State", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const controller = new AbortController();
    f.vault.hook = (call, phase) => { if (call.method === "rename" && call.next === targets[3] && phase === "after") controller.abort(); };
    f.vault.calls.length = 0;
    expect(value(await f.store.continueBookAssetImport(f.commit(preview), context(controller.signal))))
      .toMatchObject({ status: "published", association: "proven" });
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual([targets[3]]);
  });

  it("a late valid progress change invalidates confirmation without rewinding or creating a receipt", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "book.json", "after");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const current = raw({ ...f.state, revision: 20, resume: { ...f.state.resume, progress: 0.99 } });
    f.vault.files.set(targets[2], current); f.vault.calls.length = 0;
    expect(await f.store.settleBookAssetImport(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0); expect([...f.vault.files.get(targets[2])!]).toEqual([...current]);
    expect(value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context())).status).toBe("settle");
  });

  it("settle refuses incomplete publication with zero writes and consumes its confirmation", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "state.json"), preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    f.vault.calls.length = 0;
    expect(await f.store.settleBookAssetImport(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(await f.store.continueBookAssetImport(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it.each(["both", "missing", "nonprefix", "foreign", "future"])("refuses %s original evidence without writing", async mode => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "note.md", "after");
    if (mode === "both") f.vault.files.set(`${operationRoot}/candidate/source.epub`, f.vault.files.get(targets[0])!.slice());
    if (mode === "missing") f.vault.files.delete(`${operationRoot}/candidate/state.json`);
    if (mode === "nonprefix") { f.vault.files.set(targets[3], f.vault.files.get(`${operationRoot}/candidate/book.json`)!); f.vault.files.delete(`${operationRoot}/candidate/book.json`); }
    if (mode === "foreign") f.vault.files.set(`${operationRoot}/candidate/foreign.txt`, raw("preserve"));
    if (mode === "future") { const intent = decodeAssetImportIntent(f.vault.files.get(`${operationRoot}/intent.json`)!)!; f.vault.files.set(`${operationRoot}/intent.json`, raw({ ...intent, schemaVersion: 4 })); }
    f.vault.calls.length = 0;
    expect((await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context())).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["candidate", "formal", "root", "marker", "intent"])("rejects same-byte %s object replacement after preview", async slot => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "note.md", "after");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    if (slot === "root") f.vault.replaceDirectoryIdentity(operationRoot);
    else f.vault.replaceFileIdentity(slot === "candidate" ? `${operationRoot}/candidate/state.json` : slot === "formal" ? targets[0] : slot === "marker" ? V3_MARKER : `${operationRoot}/intent.json`);
    f.vault.calls.length = 0;
    expect((await f.store.continueBookAssetImport(f.commit(preview), context())).ok).toBe(false); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("does not accept another Store instance's preview or superseded confirmation", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "state.json");
    const old = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const fresh = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    expect(await f.store.continueBookAssetImport(f.commit(old), context())).toMatchObject({ ok: false, error: { code: "stale" } });
    const restarted = await f.make(); f.vault.calls.length = 0;
    expect(await restarted.continueBookAssetImport(f.commit(fresh), context())).toMatchObject({ ok: false, error: { code: "stale" } }); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("does not let a wrong operation root consume the exact original preview", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "state.json");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const wrongRoot = `${operationRoot.slice(0, operationRoot.lastIndexOf("/") + 1)}ob-ebook-asset-import-${crypto.randomUUID()}`;
    const commit = f.commit(preview);
    f.vault.calls.length = 0;
    expect(await f.store.continueBookAssetImport({ ...commit, operationRoot: wrongRoot }, context()))
      .toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.vault.calls).toHaveLength(0);
    expect(value(await f.store.continueBookAssetImport(commit, context()))).toMatchObject({ status: "published", operationRoot });
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual(targets.slice(2));
    expect(roots(f.vault)).toEqual([operationRoot]);
  });

  it("Stop observes the dispatched original move but never replays it on explicit continuation", async () => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", "source.epub");
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context()));
    const controller = new AbortController();
    f.vault.hook = (call, phase) => { if (call.method === "rename" && phase === "after") controller.abort(); };
    f.vault.calls.length = 0;
    expect(await f.store.continueBookAssetImport(f.commit(preview), context(controller.signal))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.calls.filter(call => call.method === "rename")).toHaveLength(1);
    f.vault.hook = undefined;
    const next = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context())); expect(next.publishedRoles).toEqual(["source"]);
    f.vault.calls.length = 0;
    expect(value(await f.store.continueBookAssetImport(f.commit(next), context())).status).toBe("published");
    expect(f.vault.calls.filter(call => call.method === "rename").map(call => call.next)).toEqual(targets.slice(1));
  });

  it.each(names)("continuation %s late error stays partial; only fresh preview recognizes its moved prefix", async member => {
    const f = await fixture(), operationRoot = await f.interrupt("rename", member);
    const preview = value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context())); let once = false;
    f.vault.hook = (call, phase) => { if (!once && call.method === "rename" && phase === "after") { once = true; return createDomainError("failed"); } };
    f.vault.calls.length = 0;
    expect(await f.store.continueBookAssetImport(f.commit(preview), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.calls.filter(call => call.method === "rename")).toHaveLength(1); expect(f.vault.files.has(`${operationRoot}/result.json`)).toBe(false);
    f.vault.hook = undefined;
    expect(value(await f.store.previewBookAssetImport({ operationRoot, bookId: id }, context())).publishedRoles).toEqual(roles.slice(0, names.indexOf(member) + 1));
  });
});
