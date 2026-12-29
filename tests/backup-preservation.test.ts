import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { capturePreservationRequest, preserveBackupFindings } from "../src/data/backup-preservation";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupInventory, PreservationRequest, ReadingStatePatch } from "../src/data/reader-data-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_ROOT, V3_MARKER, V3_DIRECTORIES, isPreservationRoot, isV3ManagedPath, validateV3PhysicalPath } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bookId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const root = `ob-ebook-preservation-${id}`, reportPath = `${root}/preservation-report.json`;
const bookPath = "workspace/books/broken.json", notePath = "notes/broken.md";
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result)); return result.value; }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
function snapshot(vault: G3MemoryVault) { return [...vault.files].filter(([path]) => path.startsWith(`${V3_ROOT}/`)).map(([path, raw]) => [path, Array.from(raw)]); }
function selection(inventory: BackupInventory, paths = [bookPath, notePath]): PreservationRequest {
  return { files: paths.map(path => {
    const file = inventory.files.find(file => file.path === path)!;
    return { path, bytes: file.bytes, sha256: file.sha256, rules: [...new Set(inventory.issues.filter(issue => issue.path === path).map(issue => issue.rule))] };
  }) };
}
async function fixture(includeUnknown = false) {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(dir => `${V3_ROOT}/${dir}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
    workspaceId: "preservation-workspace", createdAt: "2026-10-28T00:00:00.000Z" })));
  const store = new V3WorkspaceStore(vault);
  const publication = { inspectBytes: async () => okResult("metadata", { title: "Fixture", authors: [], format: "epub" }) } as unknown as PublicationService;
  const service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: vault, publicationService: publication,
    newBookId: () => bookId, newPreservationId: () => id, now: () => "2026-10-28T00:00:00.000Z" });
  value(await service.initialize(context()));
  const imported = value(await service.importBook({ bytes: encoder.encode("disposable synthetic publication"), fileName: "fixture.epub" }, context()));
  if (imported.kind !== "imported") throw new Error("fixture import failed");
  // Non-roundtrippable UTF-8, BOM and invalid JSON/Markdown must survive unchanged, not become repaired documents.
  vault.files.set(`${V3_ROOT}/${bookPath}`, new Uint8Array([239, 187, 191, 123, 255, 13, 10, 0]));
  vault.files.set(`${V3_ROOT}/${notePath}`, encoder.encode("---\r\nnot a valid note: [\r\nsecret-user-text\r\n"));
  vault.files.set(`${V3_ROOT}/notes/unselected.md`, encoder.encode("unselected private bytes"));
  vault.files.set(`${V3_ROOT}/workspace/states/${bookId} 1.json`, encoder.encode("numeric state copy remains unread"));
  if (includeUnknown) {
    vault.dirs.add(`${V3_ROOT}/notes/unknown`);
    vault.files.set(`${V3_ROOT}/notes/unknown/private.md`, encoder.encode("unknown subtree remains unread"));
  }
  const inventory = value(await service.inspectBackup!({ profile: "full" }, context()));
  const request = selection(inventory);
  const state = value(await store.readState(bookId, context()));
  const patch: ReadingStatePatch = { payload: { expectedRevision: state.revision, expectedSnapshot: state,
    expectedSource: imported.book.source, reason: "page", resume: { progress: 0.25,
      locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } } } };
  vault.calls.length = 0;
  return { vault, store, service, inventory, request, patch };
}

function noMutation(vault: G3MemoryVault) {
  expect(vault.calls.filter(call => ["write", "rename", "delete", "cleanup", "activate"].includes(call.method))).toEqual([]);
  expect(vault.calls.filter(call => ["create", "mkdir"].includes(call.method)).every(call => call.path === root || call.path.startsWith(`${root}/`))).toBe(true);
}

describe("selected raw preservation DTO and path authority", () => {
  const descriptor = () => ({ path: bookPath, bytes: 1, sha256: "a".repeat(64), rules: ["invalid-json"] });
  it("captures independent plain owned descriptors, including null-prototype objects", () => {
    const input = { files: [descriptor()] }, captured = capturePreservationRequest(input)!;
    input.files[0].rules.push("invalid-document"); input.files[0].path = notePath;
    expect(captured).toEqual({ files: [descriptor()] });
    expect(capturePreservationRequest(Object.assign(Object.create(null), { files: [descriptor()] }))).toEqual(captured);
  });
  it("bounds descriptor count without claiming a total-byte ceiling", () => {
    const files = Array.from({ length: 100 }, (_, index) => ({ ...descriptor(), path: `notes/file-${index}.md`, bytes: Number.MAX_SAFE_INTEGER }));
    expect(capturePreservationRequest({ files })?.files).toHaveLength(100);
    expect(capturePreservationRequest({ files: [...files, { ...descriptor(), path: "notes/extra.md" }] })).toBeUndefined();
  });
  it.each(["accessor", "inherited", "extra", "symbol", "sparse", "array-accessor", "array-extra", "rules-accessor", "duplicate", "huge", "empty", "bad-size", "bad-sha", "bad-rule"])("refuses %s without invoking getters", mode => {
    const get = vi.fn(() => descriptor()), input: { files: unknown[]; [key: string]: unknown } = { files: [descriptor()] };
    if (mode === "accessor") Object.defineProperty(input.files[0], "path", { get, enumerable: true });
    if (mode === "inherited") input.files[0] = Object.create(descriptor());
    if (mode === "extra") input.extra = true;
    if (mode === "symbol") Object.defineProperty(input, Symbol("extra"), { value: true });
    if (mode === "sparse") input.files = Array(2);
    if (mode === "array-accessor") Object.defineProperty(input.files, "0", { get, enumerable: true });
    if (mode === "array-extra") Object.defineProperty(input.files, "extra", { value: true });
    if (mode === "rules-accessor") Object.defineProperty((input.files[0] as ReturnType<typeof descriptor>).rules, "0", { get, enumerable: true });
    if (mode === "duplicate") input.files.push(descriptor());
    if (mode === "huge") input.files = Array.from({ length: 101 }, descriptor);
    if (mode === "empty") input.files = [];
    if (mode === "bad-size") (input.files[0] as ReturnType<typeof descriptor>).bytes = -1;
    if (mode === "bad-sha") (input.files[0] as ReturnType<typeof descriptor>).sha256 = "A".repeat(64);
    if (mode === "bad-rule") (input.files[0] as ReturnType<typeof descriptor>).rules = ["source plaintext preview"];
    expect(capturePreservationRequest(input)).toBeUndefined(); expect(get).not.toHaveBeenCalled();
  });
  it.each(["workspace/states/book 1.json", "workspace/states/book.json.old", "workspace/import.json", "unknown/subtree.md",
    "notes/subtree/file.md", "../old/book.md", "ob-ebook-staging-import-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/library/x.epub", ".trash/notes/x.md", "old/library/x.epub", "notes", "workspace/books"])("refuses unsupported source %s", path => {
    expect(capturePreservationRequest({ files: [{ ...descriptor(), path }] })).toBeUndefined();
  });
  it("reserves only the exact output layout and excludes preservation from legacy authority", () => {
    expect(isPreservationRoot(root)).toBe(true);
    for (const path of [root, `${root}/files`, `${root}/files/1.bin`, `${root}/files/100.bin`, reportPath]) expect(validateV3PhysicalPath(path)).toBeNull();
    for (const path of [`${root}/files/0.bin`, `${root}/files/01.bin`, `${root}/files/101.bin`, `${root}/backup-manifest.json`, `${root}/notes/book.md`,
      `${root}/../ob-ebook/notes/x.md`, "ob-ebook-preservation-invalid/files/1.bin"]) expect(validateV3PhysicalPath(path)).not.toBeNull();
    const member = { path: `${root}/files/1.bin`, extension: "epub" };
    expect(isV3ManagedPath(member.path)).toBe(true);
  });
});

describe("G5 raw selected findings preservation", () => {
  it.each(["Books/My Reading", "阅读资料/ob-ebook"])("INIT R4 preserves actual findings within %s without listing its external ancestors", async workspaceRoot => {
    const f = await fixture(), vault = new G3MemoryVault(workspaceRoot);
    // Move only disposable fixture bytes/metadata, retaining relative documents
    // and the actual inspection's member hashes. This is not a migration API.
    for (const path of f.vault.dirs) if (path === V3_ROOT || path.startsWith(`${V3_ROOT}/`)) vault.dirs.add(`${workspaceRoot}${path.slice(V3_ROOT.length)}`);
    for (const [path, bytes] of f.vault.files) if (path.startsWith(`${V3_ROOT}/`)) vault.files.set(`${workspaceRoot}${path.slice(V3_ROOT.length)}`, bytes.slice());
    vault.files.set("Other library/keep.md", encoder.encode("outside bytes stay exact"));
    const before = new Map([...vault.files].map(([path, bytes]) => [path, bytes.slice()]));
    const list = vault.list.bind(vault), outside: string[] = [];
    const listing = vi.spyOn(vault, "list").mockImplementation((path, context) => {
      const error = validateV3PhysicalPath(path, workspaceRoot);
      if (error) { outside.push(path); return Promise.resolve(errorResult(context.operationId, error)); }
      return list(path, context);
    });
    const outcome = await preserveBackupFindings({ vault, inventory: f.inventory, newPreservationId: () => id }, f.request, context());
    expect(outcome.ok, JSON.stringify({ outcome, outside })).toBe(true);
    expect(outside).toEqual([]);
    if (!outcome.ok) throw new Error("asserted success");
    for (const file of outcome.value.files) {
      const stored = vault.files.get(`${root}/${file.storedPath}`)!;
      expect(Array.from(stored)).toEqual(Array.from(before.get(`${workspaceRoot}/${file.path}`)!));
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", stored))].map(byte => byte.toString(16).padStart(2, "0")).join("");
      expect(digest).toBe(file.sha256);
    }
    for (const [path, bytes] of before) expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(bytes));
    expect(listing.mock.calls.every(([path]) => path === workspaceRoot || path.startsWith(`${workspaceRoot}/`) || path === root || path === `${root}/files`)).toBe(true);
    expect(vault.files.has(V3_MARKER)).toBe(false);
  });
  it("preserves invalid original bytes, writes report last, reads only selected bodies, and is never a standard backup", async () => {
    const f = await fixture(true), before = snapshot(f.vault), progress = vi.fn(() => { throw new Error("UI failure"); });
    const result = value(await f.service.preserveBackupFindings!(f.request, context(), progress));
    expect(result).toMatchObject({ kind: "backup-findings-preserved", root });
    expect(result.files).toEqual(f.request.files.map((file, index) => ({ ...file, storedPath: `files/${index + 1}.bin` })));
    for (const file of result.files) expect(Array.from(f.vault.files.get(`${root}/${file.storedPath}`)!)).toEqual(Array.from(f.vault.files.get(`${V3_ROOT}/${file.path}`)!));
    const report = decoder.decode(f.vault.files.get(reportPath));
    expect(report).toBe(JSON.stringify({ kind: "ob-ebook-preservation", version: 1, restorable: false,
      workspaceId: f.inventory.workspaceId, files: result.files }, null, 2));
    const createReport = f.vault.calls.findIndex(call => call.method === "create" && call.path === reportPath);
    expect(f.vault.calls.slice(createReport + 1).filter(call => call.method === "read").map(call => call.path))
      .toEqual([reportPath, `${root}/files/1.bin`, `${root}/files/2.bin`, reportPath]);
    expect(report).not.toContain("secret-user-text"); expect(report).not.toContain("unselected private bytes");
    expect(result.reportSha256).toMatch(/^[0-9a-f]{64}$/);
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", f.vault.files.get(reportPath)!))].map(byte => byte.toString(16).padStart(2, "0")).join("");
    expect(result.reportSha256).toBe(digest);
    expect(f.vault.calls.filter(call => call.method === "create").map(call => call.path)).toEqual([`${root}/files/1.bin`, `${root}/files/2.bin`, reportPath]);
    const allowedReads = new Set([V3_MARKER, ...f.request.files.map(file => `${V3_ROOT}/${file.path}`)]);
    expect(f.vault.calls.filter(call => call.method === "read" && call.path.startsWith(`${V3_ROOT}/`)).every(call => allowedReads.has(call.path))).toBe(true);
    expect(snapshot(f.vault)).toEqual(before); noMutation(f.vault);
    expect(f.vault.files.has(`${root}/backup-manifest.json`)).toBe(false);
    f.vault.calls.length = 0;
    expect(await f.service.verifyBackup!(root, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await f.service.previewRestoreNew!(root, context())).toMatchObject({ ok: false });
    expect(f.vault.calls).toEqual([]);
    expect(value(await f.vault.listBackupRoots(context()))).toEqual([]);
  });
  it("preserves syntactically valid JSON with invalid schema without normalization", async () => {
    const f = await fixture(), path = "workspace/states/schema-broken.json";
    const raw = encoder.encode('{\r\n  "kind": "unknown-state", "user-extra": [1, 2]\r\n}\r\n');
    f.vault.files.set(`${V3_ROOT}/${path}`, raw);
    const checked = value(await f.service.inspectBackup!({ profile: "full" }, context()));
    expect(checked.issues).toContainEqual(expect.objectContaining({ path, rule: "invalid-document" }));
    f.vault.calls.length = 0;
    const result = value(await f.service.preserveBackupFindings!(selection(checked, [path]), context()));
    expect(result.files).toHaveLength(1);
    expect(Array.from(f.vault.files.get(`${root}/files/1.bin`)!)).toEqual(Array.from(raw));
    expect(f.vault.files.has(`${root}/files/2.bin`)).toBe(false);
  });
  it("requires owned matching inspection evidence, not a caller-forged or mutated inventory", async () => {
    const f = await fixture();
    // A request matching a tampered returned observation must be refused before source reads.
    const observed = f.inventory.files.find(file => file.path === bookPath)!;
    observed.bytes++;
    expect(await f.service.preserveBackupFindings!(selection(f.inventory, [bookPath]), context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.vault.calls).toEqual([]);
    const invented = { ...f.request, files: [{ ...f.request.files[0], path: "notes/unselected.md" }] };
    expect(await f.service.preserveBackupFindings!(invented, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await f.service.preserveBackupFindings!({ files: [{ ...f.request.files[0], rules: ["invented-rule"] }] }, context())).toMatchObject({ ok: false });
    expect(f.vault.calls).toEqual([]);
    value(await f.service.preserveBackupFindings!(f.request, context()));
    f.vault.calls.length = 0;
    expect(await f.service.preserveBackupFindings!(f.request, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.vault.calls).toEqual([]);
  });
  it.each(["changed", "missing", "marker", "scope"])("refuses %s confirmation before any destination dispatch", async mode => {
    const f = await fixture();
    if (mode === "changed") f.vault.files.set(`${V3_ROOT}/${bookPath}`, encoder.encode("changed bytes"));
    if (mode === "missing") f.vault.files.delete(`${V3_ROOT}/${bookPath}`);
    if (mode === "marker") {
      const marker = JSON.parse(decoder.decode(f.vault.files.get(V3_MARKER))); marker.workspaceId = "replacement-workspace";
      f.vault.files.set(V3_MARKER, encoder.encode(JSON.stringify(marker)));
    }
    const result = await f.service.preserveBackupFindings!(f.request, { ...context(), ...(mode === "scope" ? { bookId } : {}) });
    expect(result.ok).toBe(false);
    expect(f.vault.calls.some(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
  it.each(["member-error", "member-throw", "member-late-error", "member-readback", "source-change", "marker-change", "report-error", "report-throw", "report-readback", "extra-member", "abort"])("retains exact root without cleanup/replay after %s", async mode => {
    const f = await fixture(), before = snapshot(f.vault), controller = new AbortController(); let hit = false;
    f.vault.hook = (call, phase) => {
      if (hit) return;
      if (["member-error", "member-throw"].includes(mode) && call.method === "create" && call.path.endsWith("/1.bin") && phase === "before") {
        hit = true; if (mode === "member-throw") throw new Error("member host throw"); return createDomainError("failed");
      }
      if (mode === "member-late-error" && call.method === "create" && call.path.endsWith("/1.bin") && phase === "after") { hit = true; return createDomainError("failed"); }
      if (mode === "member-readback" && call.method === "create" && call.path.endsWith("/1.bin") && phase === "after") { hit = true; f.vault.files.set(call.path, encoder.encode("corrupt target")); }
      if (["source-change", "marker-change", "extra-member", "abort"].includes(mode) && call.method === "create" && call.path.endsWith("/1.bin") && phase === "after") {
        hit = true;
        if (mode === "source-change") f.vault.files.set(`${V3_ROOT}/${bookPath}`, encoder.encode("changed while copying"));
        if (mode === "marker-change") f.vault.files.set(V3_MARKER, encoder.encode("changed marker"));
        if (mode === "extra-member") f.vault.files.set(`${root}/foreign.txt`, encoder.encode("retain foreign bytes"));
        if (mode === "abort") controller.abort();
      }
      if (["report-error", "report-throw"].includes(mode) && call.method === "create" && call.path === reportPath && phase === "before") {
        hit = true; if (mode === "report-throw") throw new Error("report host throw"); return createDomainError("failed");
      }
      if (mode === "report-readback" && call.method === "read" && call.path === reportPath && phase === "before") { hit = true; return createDomainError("failed"); }
    };
    expect(await f.service.preserveBackupFindings!(f.request, { ...context(), signal: controller.signal })).toMatchObject({ ok: false, error: { code: "partial", cause: { root } } });
    expect(hit).toBe(true); expect(f.vault.dirs.has(root)).toBe(true); noMutation(f.vault);
    if (!["source-change", "marker-change"].includes(mode)) expect(snapshot(f.vault)).toEqual(before);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path === reportPath).length).toBeLessThanOrEqual(1);
  });
  it.each(["error", "throw", "abort", "dispose"])("recognizes independently complete report after late %s", async mode => {
    const f = await fixture(), controller = new AbortController(); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "create" && call.path === reportPath && phase === "after") {
        hit = true;
        if (mode === "abort") controller.abort();
        else if (mode === "dispose") f.service.dispose!();
        else if (mode === "throw") throw new Error("late committed host throw");
        else return createDomainError("failed");
      }
    };
    expect(await f.service.preserveBackupFindings!(f.request, { ...context(), signal: controller.signal })).toMatchObject({ ok: true, value: { kind: "backup-findings-preserved", root } });
    expect(hit).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path === reportPath)).toHaveLength(1);
    expect(f.vault.calls.filter(call => call.method === "read" && call.path === reportPath).every(call => !call.context.signal.aborted)).toBe(true);
  });
  it("does not mistake a late committed report for completion when a fresh member observation fails", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (call.method === "create" && call.path === reportPath && phase === "after") {
        f.vault.files.set(`${root}/files/1.bin`, encoder.encode("corrupted after report dispatch"));
        throw new Error("late host failure");
      }
    };
    expect(await f.service.preserveBackupFindings!(f.request, context())).toMatchObject({ ok: false, error: { code: "partial", cause: { root, phase: "report" } } });
    expect(f.vault.files.has(reportPath)).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path === reportPath)).toHaveLength(1);
    noMutation(f.vault);
  });
  it.each(["preexisting", "arriving"])("refuses %s destination collision without changing its bytes", async mode => {
    const f = await fixture(), old = encoder.encode("preexisting evidence");
    const arrive = () => { f.vault.dirs.add(root); f.vault.files.set(reportPath, old); };
    if (mode === "preexisting") arrive();
    else f.vault.hook = (call, phase) => { if (call.method === "mkdir" && call.path === root && phase === "before") arrive(); };
    expect(await f.service.preserveBackupFindings!(f.request, context())).toMatchObject({ ok: false, error: { code: mode === "preexisting" ? "conflict" : "partial" } });
    expect(f.vault.files.get(reportPath)).toEqual(old);
    expect(f.vault.calls.some(call => call.method === "create")).toBe(false); noMutation(f.vault);
  });
  it.each(["finish", "abort", "dispose"])("holds maintenance admission, freezes selection, and retains queued saves on %s", async mode => {
    const f = await fixture(), entered = deferred(), release = deferred(), controller = new AbortController(); let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "mkdir" && call.path === root && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const request = structuredClone(f.request), ctx = { ...context(), signal: controller.signal }, operationId = ctx.operationId;
    const preserving = f.service.preserveBackupFindings!(request, ctx); await entered.promise;
    (request.files[0] as { path: string }).path = "notes/unselected.md";
    (request.files[0].rules as string[]).push("invented-rule"); ctx.operationId = "changed-after-await";
    const saveContext = context(), saving = f.service.saveReadingState(bookId, f.patch, saveContext);
    await Promise.resolve(); expect(f.vault.calls.some(call => call.context.operationId === saveContext.operationId)).toBe(false);
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.stageRestoreNew!({ root: `ob-ebook-backup-${id}`, manifestSha256: "a".repeat(64) }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.preserveBackupFindings!(f.request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    if (mode === "abort") controller.abort(); else if (mode === "dispose") f.service.dispose!();
    release.resolve();
    const result = await preserving;
    expect(result.operationId).toBe(operationId);
    expect(result.ok).toBe(mode === "finish");
    value(await saving); expect(value(await f.store.readState(bookId, context())).revision).toBe(1);
  });
  it("does not accept DTO getters or uninspected paths through the public service", async () => {
    const f = await fixture(), get = vi.fn(() => f.request.files);
    expect(await f.service.preserveBackupFindings!(Object.defineProperty({}, "files", { get, enumerable: true }) as PreservationRequest, context())).toMatchObject({ ok: false });
    expect(get).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]);
    const fresh = createV3ReaderDataService({ workspaceStore: f.store, vaultAdapter: f.vault, publicationService: {} as PublicationService });
    expect(await fresh.preserveBackupFindings!(f.request, context())).toMatchObject({ ok: false });
    expect(f.vault.calls).toEqual([]);
  });
  it("refuses an already-aborted direct operation without writes", async () => {
    const f = await fixture();
    expect(await preserveBackupFindings({ vault: f.vault, inventory: f.inventory }, f.request, { ...context(), signal: AbortSignal.abort() })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.vault.calls).toEqual([]);
  });
});

describe("native adapter preservation boundaries", () => {
  it("uses binary create/read only and excludes preservation roots from package discovery", async () => {
    const raw = new Uint8Array([0, 255, 239, 187, 191]), file = { path: `${root}/files/1.bin`, stat: {}, extension: "bin" };
    const rootEntry = { path: root, children: [] }, host = { createFolder: vi.fn(async () => {}), createBinary: vi.fn(async () => file),
      getAbstractFileByPath: vi.fn((path: string) => path === file.path ? file : null), readBinary: vi.fn(async () => raw.slice().buffer),
      getRoot: () => ({ children: [rootEntry] }), modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault), ctx = context();
    expect((await adapter.mkdir(root, ctx)).ok).toBe(true);
    expect((await adapter.create(file.path, raw, ctx)).ok).toBe(true);
    expect(value(await adapter.read(file.path, ctx))).toEqual(raw);
    expect(host.createBinary.mock.calls[0]).toEqual([file.path, raw.buffer]);
    expect(value(await adapter.listBackupRoots(ctx))).toEqual([]);
    host.getAbstractFileByPath.mockClear();
    expect(await adapter.write(file.path, raw, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.rename(file.path, V3_MARKER, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.rename(V3_MARKER, file.path, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect((await adapter.delete(root, ctx)).ok).toBe(false);
    expect((await adapter.removeEmptyTemporaryDirectory(root, ctx)).ok).toBe(false);
    for (const method of [host.getAbstractFileByPath, host.modifyBinary, host.rename, host.trash]) expect(method).not.toHaveBeenCalled();
  });
});
