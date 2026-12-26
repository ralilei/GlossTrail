import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { EpubImportArtifacts, inspectImportCheckpointResponsibility } from "../src/data/workspace-artifacts-epub-import";
import { isImportStageRoot, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const sourceBytes = encoder.encode("bounded import-checkpoint acceptance fixture");
const bookId = "12345678-1234-4234-8234-123456789abc";
const input = { fileName: "checkpoint acceptance.epub", bytes: sourceBytes };
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
  workspaceId: "import-workspace", createdAt: "2026-10-26T00:00:00.000Z" };
const operation = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const stagePrefix = "ob-ebook-staging-import-";
const sourceEvidence = (root: string) => `${root}/workspace/import-source.json`;

function snapshot(vault: G3MemoryVault) {
  return {
    dirs: [...vault.dirs].sort(),
    files: [...vault.files].sort(([left], [right]) => left.localeCompare(right))
      .map(([path, bytes]) => [path, Array.from(bytes)]),
  };
}
function mutations(vault: G3MemoryVault) {
  return vault.calls.filter(({ method }) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(method));
}
function stageRoots(vault: G3MemoryVault) {
  return [...vault.dirs].filter(isImportStageRoot);
}
function relocateRoot(vault: G3MemoryVault, from: string, to: string, copy = false) {
  const mapped = (path: string) => `${to}${path.slice(from.length)}`;
  const directories = [...vault.dirs].filter(path => path === from || path.startsWith(`${from}/`));
  const files = [...vault.files].filter(([path]) => path.startsWith(`${from}/`));
  if (!copy) for (const path of directories) vault.dirs.delete(path);
  for (const path of directories) vault.dirs.add(mapped(path));
  for (const [path, bytes] of files) vault.files.set(mapped(path), bytes.slice());
}

async function runtime(vault = new G3MemoryVault()) {
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((relative) => `${V3_ROOT}/${relative}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify(marker)));
  const make = () => {
    const store = new V3WorkspaceStore(vault);
    const service = createReaderDataService({
      workspaceStore: store,
      publicationService: { inspectBytes: async (_bytes: Uint8Array, _format: "epub", context: OperationContext) => okResult(context.operationId,
        { title: "Checkpoint Acceptance", authors: [], format: "epub" }) } as unknown as PublicationService,
      newBookId: () => bookId,
      now: () => "2026-10-26T00:00:00.000Z",
    });
    return { store, service };
  };
  const first = make();
  expect((await first.service.initialize(operation())).ok).toBe(true);
  vault.calls.length = 0;
  return { vault, ...first, make };
}

async function publishedWithoutTerminal() {
  const f = await runtime();
  let prevented = false;
  f.vault.hook = (call, phase) => {
    if (!prevented && call.method === "create" && call.path.endsWith("/workspace/import-settled.json") && phase === "before") {
      prevented = true;
      return createDomainError("failed", { message: "simulated terminal-marker refusal" });
    }
  };
  const imported = await f.service.importBook(input, operation());
  expect(prevented).toBe(true);
  expect(imported).toMatchObject({ ok: true, value: { kind: "imported", bookId, settlementPending: true } });
  const createdRoot = stageRoots(f.vault)[0];
  expect(createdRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
  expect(f.vault.dirs.has(createdRoot.slice(`${V3_ARTIFACTS}/`.length))).toBe(false);
  f.vault.hook = undefined;
  const inventory = await f.store.queryImports(operation());
  expect(inventory).toMatchObject({ ok: true, value: { imports: [{ bookId, status: "published" }] } });
  if (!inventory.ok) throw new Error("published import inventory unavailable");
  return { ...f, preview: inventory.value.imports[0] };
}

describe("durable import checkpoint acceptance", () => {
  it("discovers only direct-child exact namespace names and kinds through the Obsidian adapter", async () => {
    const validFolder = `${stagePrefix}12345678-1234-4234-8234-123456789abc`;
    const validFile = `${stagePrefix}87654321-1234-4234-8234-123456789abc`;
    const unrelatedFolder = { path: "ordinary-folder", children: [] };
    const internalFolder = `${V3_ARTIFACTS}/${stagePrefix}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const support = { path: V3_ARTIFACTS, children: [
      { path: internalFolder, children: [] },
      { path: `${V3_ARTIFACTS}/${stagePrefix}not-a-uuid`, children: [] },
      { path: `${V3_ARTIFACTS}/ordinary/${stagePrefix}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`, children: [] },
    ] };
    const root = { path: "", children: [
      { path: validFolder, children: [] },
      { path: validFile, stat: {}, extension: "json" },
      { path: `${stagePrefix}not-a-uuid`, children: [] },
      { path: `ordinary-folder/${stagePrefix}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, children: [] },
      unrelatedFolder,
    ] };
    const getRoot = vi.fn(() => root);
    const getAbstractFileByPath = vi.fn((path: string) => path === V3_ARTIFACTS ? support : null);
    const readBinary = vi.fn();
    const adapter = new ObsidianVaultAdapter({ getRoot, getAbstractFileByPath, readBinary } as unknown as Vault);

    await expect(adapter.listImportStageRoots(operation())).resolves.toMatchObject({ ok: true, value: [
      { path: validFolder, kind: "folder" }, { path: validFile, kind: "file" }, { path: internalFolder, kind: "folder" },
    ] });
    expect(getRoot).toHaveBeenCalledOnce();
    expect(getAbstractFileByPath).toHaveBeenCalledExactlyOnceWith(V3_ARTIFACTS);
    expect(readBinary).not.toHaveBeenCalled();
  });

  it("allows only the exact staging import records and candidates, never import records under active roots", async () => {
    const root = `${stagePrefix}12345678-1234-4234-8234-123456789abc`;
    const internalRoot = `${V3_ARTIFACTS}/${root}`;
    const lookup = vi.fn(() => null);
    const adapter = new ObsidianVaultAdapter({ getAbstractFileByPath: lookup } as unknown as Vault);
    const allowed = [
      `${root}/workspace/import.json`,
      `${root}/workspace/import-settled.json`,
      `${root}/workspace/import-source.json`,
      `${root}/library/book.epub`,
      `${internalRoot}/workspace/import.json`,
      `${internalRoot}/workspace/import-settled.json`,
      `${internalRoot}/workspace/import-source.json`,
      `${internalRoot}/workspace/import-note.json`,
      `${internalRoot}/workspace/import-note.md`,
      `${internalRoot}/library/book.epub`,
      `${V3_ROOT}/workspace/workspace.json`,
      `${V3_ROOT}/workspace/books/${bookId}.json`,
      `${V3_ROOT}/workspace/states/${bookId}.json`,
    ];
    for (const path of allowed) {
      lookup.mockClear();
      const result = await adapter.read(path, operation());
      expect(result).toMatchObject({ ok: false, error: { code: "missing" } });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(path);
    }
    const denied = [
      `${V3_ROOT}/workspace/import.json`,
      `${V3_ROOT}/workspace/import-settled.json`,
      `${V3_ROOT}/workspace/import-source.json`,
      `${V3_ROOT}/workspace/import-note.json`,
      `${V3_ROOT}/workspace/import-note.md`,
      `${root}/workspace/books/${bookId}.json`,
      `${root}/workspace/states/${bookId}.json`,
      `${root}/workspace/unrelated.json`,
      `${internalRoot}/workspace/books/${bookId}.json`,
      `${internalRoot}/workspace/states/${bookId}.json`,
      `${internalRoot}/workspace/unrelated.json`,
      `${V3_ARTIFACTS}/${stagePrefix}not-a-uuid/workspace/import.json`,
      `${stagePrefix}not-a-uuid/workspace/import.json`,
    ];
    for (const path of denied) {
      lookup.mockClear();
      const result = await adapter.read(path, operation());
      expect.soft(result, `staging path should be outside the import namespace allowlist: ${path}`)
        .toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect.soft(lookup, `rejected path must not reach the host: ${path}`).not.toHaveBeenCalled();
    }
  });

  it.each(["checkpoint-create-before-error", "checkpoint-create-after-error", "checkpoint-create-after-throw", "checkpoint-readback-error"] as const)(
    "%s keeps publication behind a readable durable descriptor", async (fault) => {
      const f = await runtime();
      let hit = false;
      f.vault.hook = (call, phase) => {
        if (hit) return;
        const checkpointCreate = call.method === "create" && call.path.endsWith("/workspace/import.json");
        const checkpointRead = call.method === "read" && call.path.endsWith("/workspace/import.json") && phase === "before";
        const matches = fault === "checkpoint-create-before-error" ? checkpointCreate && phase === "before"
          : fault === "checkpoint-create-after-error" || fault === "checkpoint-create-after-throw" ? checkpointCreate && phase === "after"
            : checkpointRead;
        if (!matches) return;
        hit = true;
        if (fault === "checkpoint-create-after-throw") throw new Error("simulated post-create throw");
        return createDomainError("failed", { message: "simulated checkpoint dispatch/readback failure" });
      };

      const first = await f.service.importBook(input, operation());
      expect(hit).toBe(true);
      expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
      expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/library/`))).toEqual([]);
      expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/workspace/states/`))).toEqual([]);
      expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/workspace/books/`))).toEqual([]);
      f.vault.hook = undefined;

      const inventory = await f.store.queryImports(operation());
      expect(inventory.ok).toBe(true);
      if (!inventory.ok) throw new Error("checkpoint inventory unavailable");
      if (fault === "checkpoint-create-before-error") {
        expect(inventory.value.imports).toEqual([]);
        // Empty generated skeletons contain no descriptor/source to recover or replay. Discovery
        // ignores them but never adopts them for deletion (including a pre-descriptor interruption).
        expect(inventory.value.issues).toEqual([]);
        return;
      }
      expect(inventory.value.imports).toHaveLength(1);
      const preview = inventory.value.imports[0];
      expect(preview.status).toBe("pending");
      await expect(f.store.resumeImport!({ attemptId: preview.attemptId, token: preview.token, bytes: sourceBytes }, operation()))
        .resolves.toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    },
  );

  it("skips an empty slot in the stage discovery result before creating a checkpoint", async () => {
    const f = await publishedWithoutTerminal();
    const artifacts = new EpubImportArtifacts(f.vault);
    const loaded = await artifacts.readJournal(stageRoots(f.vault)[0], f.preview.attemptId, operation());
    expect(loaded).toBeDefined();
    const id = crypto.randomUUID();
    const context = operation();
    const intent = { ...loaded!.intent, attemptId: id };
    vi.spyOn(f.vault, "listImportStageRoots").mockResolvedValueOnce(okResult(context.operationId, new Array(1)));
    const beforeDispatch = vi.fn(async () => undefined);
    const onDispatch = vi.fn();

    const prepared = await artifacts.prepare(intent, context, beforeDispatch, onDispatch);
    expect(prepared.intent.attemptId).toBe(id);
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(onDispatch).toHaveBeenCalledExactlyOnceWith(prepared.root);
    expect(f.vault.files.get(artifacts.checkpointPath(prepared.root))).toEqual(prepared.bytes);
  });

  it("does not automatically adopt a matching candidate that appeared during journal creation", async () => {
    const f = await runtime();
    let candidate = "";
    f.vault.hook = (call, phase) => {
      if (call.method !== "create" || !call.path.endsWith("/workspace/import.json") || phase !== "after") return;
      const root = stageRoots(f.vault)[0];
      const { book } = JSON.parse(new TextDecoder().decode(f.vault.files.get(call.path)!));
      candidate = `${root}/${book.source.path}`;
      f.vault.dirs.add(`${root}/library`);
      f.vault.files.set(candidate, sourceBytes.slice());
    };
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial",
      cause: { cause: { code: "conflict", message: "An unexpected candidate appeared during import preparation" } } } });
    expect(candidate).not.toBe("");
    expect(Array.from(f.vault.files.get(candidate)!)).toEqual(Array.from(sourceBytes));
    expect(mutations(f.vault).filter(call => call.method === "rename" || call.method === "delete")).toEqual([]);
  });

  it.each(["post-rename-error", "post-rename-abort"] as const)(
    "retains a pending checkpoint after source activation %s and resumes without moving the source again", async (boundary) => {
      const f = await runtime();
      const controller = new AbortController();
      const context = { ...operation(), signal: controller.signal };
      let hit = false;
      f.vault.hook = (call, phase) => {
        if (hit || call.method !== "rename" || !call.next?.startsWith(`${V3_ROOT}/library/`) || phase !== "after") return;
        hit = true;
        if (boundary === "post-rename-abort") controller.abort();
        else return createDomainError("failed", { message: "simulated source activation response loss" });
      };
      const first = await f.service.importBook(input, context);
      expect(hit).toBe(true);
      expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
      const sourcePath = [...f.vault.files.keys()].find((path) => path.startsWith(`${V3_ROOT}/library/`));
      expect(sourcePath).toBeDefined();
      expect(Array.from(f.vault.files.get(sourcePath!)!)).toEqual(Array.from(sourceBytes));
      expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/workspace/books/`))).toEqual([]);
      f.vault.hook = undefined;

      const fresh = f.make();
      expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
      const inventory = await fresh.store.queryImports(operation());
      expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "pending", needsSource: false }] } });
      if (!inventory.ok) throw new Error("source-activated checkpoint inventory unavailable");
      const beforeResume = snapshot(f.vault);
      const resumed = await fresh.store.resumeImport!({ attemptId: inventory.value.imports[0].attemptId,
        token: inventory.value.imports[0].token, bytes: sourceBytes }, operation());
      expect(resumed).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
      expect(f.vault.calls.filter((call) => call.method === "rename" && call.next === sourcePath)).toHaveLength(1);
      expect(sourcePath).toBeDefined();
      expect(Array.from(f.vault.files.get(sourcePath!)!)).toEqual(Array.from(sourceBytes));
      expect(f.vault.files.has(sourceEvidence(stageRoots(f.vault)[0]))).toBe(true);
      expect(beforeResume.files.find(([path]) => path === sourcePath)).toBeDefined();
    },
  );

  it("resumes after an error returned after ReadingState activation without replacing that state", async () => {
    const f = await runtime();
    const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
    let hit = false;
    f.vault.hook = (call, phase) => {
      if (hit || call.method !== "rename" || call.next !== statePath || phase !== "after") return;
      hit = true;
      return createDomainError("failed", { message: "simulated ReadingState activation response loss" });
    };
    const first = await f.service.importBook(input, operation());
    expect(hit).toBe(true);
    expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has(statePath)).toBe(true);
    expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/workspace/books/`))).toEqual([]);
    const originalState = f.vault.files.get(statePath)!.slice();
    const originalIdentity = f.vault.fileIdentity(statePath);
    f.vault.hook = undefined;

    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    const inventory = await fresh.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "pending" }] } });
    if (!inventory.ok) throw new Error("state-activated checkpoint inventory unavailable");
    f.vault.calls.length = 0;
    const resumed = await fresh.store.resumeImport!({ attemptId: inventory.value.imports[0].attemptId,
      token: inventory.value.imports[0].token, bytes: sourceBytes }, operation());
    expect(resumed).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    expect(f.vault.calls.filter((call) => call.method === "rename" && call.next === statePath)).toHaveLength(0);
    expect(f.vault.fileIdentity(statePath)).toBe(originalIdentity);
    expect(Array.from(f.vault.files.get(statePath)!)).toEqual(Array.from(originalState));
  });

  it("blocks a same-byte canonical arrival when the import never proved ownership of a staged EPUB", async () => {
    const f = await runtime();
    let hit = false;
    const canonical = `${V3_ROOT}/library/checkpoint-acceptance--${bookId.slice(0, 8)}.epub`;
    f.vault.hook = (call, phase) => {
      if (hit || call.method !== "mkdir" || !call.path.endsWith("/library") || phase !== "after") return;
      hit = true;
      // Model a sync/editor arrival after the stage library directory exists but before source bytes were staged.
      f.vault.files.set(canonical, sourceBytes.slice());
      return createDomainError("failed", { message: "simulated directory create uncertainty" });
    };
    const first = await f.service.importBook(input, operation());
    expect(hit).toBe(true);
    expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has(canonical)).toBe(true);
    expect(stageRoots(f.vault).some(root => f.vault.dirs.has(`${root}/library`))).toBe(true);
    const root = stageRoots(f.vault)[0];
    expect(f.vault.files.has(sourceEvidence(root))).toBe(false);
    f.vault.hook = undefined;

    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    const inventory = await fresh.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "blocked" }] } });
    if (!inventory.ok) throw new Error("unowned canonical source inventory unavailable");
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;
    const attempted = await fresh.service.importBook({ ...input, allowLooseSourceMatch: true,
      resumeImport: { attemptId: inventory.value.imports[0].attemptId, token: inventory.value.imports[0].token } }, operation());
    expect(attempted).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(Array.from(f.vault.files.get(canonical)!)).toEqual(Array.from(sourceBytes));
  });

  it("does not adopt malformed, foreign-kind, or near-match discovery records and preserves diagnostics", async () => {
    const f = await runtime();
    const fileRoot = `${stagePrefix}aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const invalidRoot = `${stagePrefix}bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;
    const nearMatchRoot = `${stagePrefix}cccccccc-cccc-4ccc-8ccc-cccccccccccc-extra`;
    const protectedRootBytes = encoder.encode("FOREIGN_ROOT_BYTES");
    const invalidBytes = encoder.encode("{not-json");
    f.vault.files.set(fileRoot, protectedRootBytes.slice());
    f.vault.dirs.add(invalidRoot);
    f.vault.dirs.add(`${invalidRoot}/workspace`);
    f.vault.files.set(`${invalidRoot}/workspace/import.json`, invalidBytes.slice());
    f.vault.dirs.add(nearMatchRoot);
    f.vault.files.set(`${nearMatchRoot}/workspace/import.json`, encoder.encode("DO_NOT_DISCOVER"));
    const before = snapshot(f.vault);

    const inventory = await f.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [] } });
    if (!inventory.ok) throw new Error("malformed import inventory unavailable");
    expect(inventory.value.issues.map((issue) => issue.path)).toEqual(expect.arrayContaining([fileRoot, invalidRoot]));
    expect(f.vault.calls.some((call) => call.method === "read" && call.path === fileRoot)).toBe(false);
    expect(f.vault.calls.some((call) => call.method === "read" && call.path === `${nearMatchRoot}/workspace/import.json`)).toBe(false);
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(Array.from(f.vault.files.get(fileRoot)!)).toEqual(Array.from(protectedRootBytes));
    expect(Array.from(f.vault.files.get(`${invalidRoot}/workspace/import.json`)!)).toEqual(Array.from(invalidBytes));
  });

  it("changes confirmation tokens when unknown stage members appear and leaves them unread and untouched", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
      ? createDomainError("failed", { message: "stop after source publication" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const initial = await f.store.queryImports(operation());
    if (!initial.ok || initial.value.imports.length !== 1) throw new Error("missing initial checkpoint preview");
    const previous = initial.value.imports[0];
    const root = stageRoots(f.vault)[0];
    const unknownPath = `${root}/workspace/foreign.bin`;
    const unknownBytes = encoder.encode("PRESERVE_AND_NEVER_READ");
    f.vault.files.set(unknownPath, unknownBytes.slice());
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;

    const changed = await f.store.queryImports(operation());
    expect(changed).toMatchObject({ ok: true, value: { imports: [{ status: "blocked" }] } });
    if (!changed.ok) throw new Error("changed checkpoint inventory unavailable");
    expect(changed.value.imports[0].token).not.toBe(previous.token);
    expect(changed.value.issues.some((issue) => issue.path === root)).toBe(true);
    expect(f.vault.calls.some((call) => call.method === "read" && call.path === unknownPath)).toBe(false);

    const result = await f.service.importBook({ ...input,
      resumeImport: { attemptId: previous.attemptId, token: previous.token } }, operation());
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(Array.from(f.vault.files.get(unknownPath)!)).toEqual(Array.from(unknownBytes));
    expect(f.vault.calls.some((call) => call.method === "read" && call.path === unknownPath)).toBe(false);
  });

  it("keeps a checkpoint bound to the exact marker bytes after replacing Store and Service", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
      ? createDomainError("failed", { message: "stop after source publication" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const root = stageRoots(f.vault)[0];
    // Change the pinned bytes, not the admitted storage format: downgrade rejection is a different gate.
    const changedMarker = { ...JSON.parse(new TextDecoder().decode(f.vault.files.get(V3_MARKER))), createdAt: "2026-10-27T00:00:00.000Z" };
    f.vault.files.set(V3_MARKER, encoder.encode(JSON.stringify(changedMarker)));
    const beforeQuery = snapshot(f.vault);
    f.vault.calls.length = 0;

    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    const inventory = await fresh.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [] } });
    if (!inventory.ok) throw new Error("fresh marker-scope inventory unavailable");
    expect(inventory.value.issues.some((issue) => issue.path === root)).toBe(true);
    expect(snapshot(f.vault)).toEqual(beforeQuery);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("treats ReadingState authority read failures as protected, never as missing state", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
      ? createDomainError("failed", { message: "stop after source publication" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    f.store.readState = async (_id, context) => errorResult(context.operationId,
      createDomainError("failed", { message: "simulated ReadingState read outage" }));
    const inventory = await f.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "blocked", issue: expect.stringMatching(/state authority/i) }] } });
    if (!inventory.ok) throw new Error("protected state inventory unavailable");
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;

    const result = await f.service.importBook({ ...input,
      resumeImport: { attemptId: inventory.value.imports[0].attemptId, token: inventory.value.imports[0].token } }, operation());
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect([...f.vault.files.keys()].filter((path) => path.startsWith(`${V3_ROOT}/workspace/states/`))).toEqual([]);
  });

  it("does not turn a stale token into settlement when a published import lacks its terminal marker", async () => {
    const f = await publishedWithoutTerminal();
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;
    const staleToken = `${f.preview.token[0] === "0" ? "1" : "0"}${f.preview.token.slice(1)}`;

    const result = await f.store.resumeImport!({ attemptId: f.preview.attemptId, token: staleToken, bytes: sourceBytes }, operation());
    expect.soft(result).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("does not settle a published import from a different reselected byte sequence", async () => {
    const f = await publishedWithoutTerminal();
    const before = snapshot(f.vault);
    const differentBytes = sourceBytes.slice();
    differentBytes[0] ^= 0xff;
    f.vault.calls.length = 0;

    const result = await f.store.resumeImport!({ attemptId: f.preview.attemptId, token: f.preview.token,
      bytes: differentBytes }, operation());
    expect.soft(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("settles a published import after a terminal-marker refusal without replaying published assets", async () => {
    const f = await publishedWithoutTerminal();
    const root = stageRoots(f.vault)[0];
    expect(f.vault.files.has(sourceEvidence(root))).toBe(true);
    const sourcePath = [...f.vault.files.keys()].find((path) => path.startsWith(`${V3_ROOT}/library/`))!;
    const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
    const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
    const sourceIdentity = f.vault.fileIdentity(sourcePath);
    const stateIdentity = f.vault.fileIdentity(statePath);
    const bookIdentity = f.vault.fileIdentity(bookPath);
    f.vault.hook = (call, phase) => call.method === "create" && call.path.endsWith("/workspace/import-settled.json") && phase === "before"
      ? createDomainError("failed", { message: "terminal marker still unavailable" }) : undefined;
    f.vault.calls.length = 0;

    const result = await f.store.resumeImport!({ attemptId: f.preview.attemptId, token: f.preview.token,
      bytes: sourceBytes }, operation());
    expect(result).toMatchObject({ ok: true, value: { kind: "imported", bookId, settlementPending: true } });
    expect(f.vault.fileIdentity(sourcePath)).toBe(sourceIdentity);
    expect(f.vault.fileIdentity(statePath)).toBe(stateIdentity);
    expect(f.vault.fileIdentity(bookPath)).toBe(bookIdentity);
    expect(f.vault.calls.some((call) => ["mkdir", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
    expect(f.vault.calls.filter((call) => call.method === "create" && call.path === `${root}/workspace/import-settled.json`)).toHaveLength(1);
    const inventory = await f.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "published" }] } });
  });

  it("acknowledges a valid terminal without importing again after canonical assets change", async () => {
    const f = await publishedWithoutTerminal();
    const root = stageRoots(f.vault)[0];
    const resumeRequest = { attemptId: f.preview.attemptId, token: f.preview.token, bytes: sourceBytes };
    await expect(f.store.resumeImport!(resumeRequest, operation())).resolves.toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    const terminal = `${root}/workspace/import-settled.json`;
    expect(f.vault.files.has(terminal)).toBe(true);
    const source = [...f.vault.files.keys()].find(path => path.startsWith(`${V3_ROOT}/library/`))!;
    expect(f.vault.files.delete(source)).toBe(true);
    const modifiedBook = encoder.encode("independent later Book bytes");
    const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
    f.vault.files.set(bookPath, modifiedBook);
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;

    const result = await f.store.resumeImport!({ ...resumeRequest, token: "0".repeat(64) }, operation());
    expect(result).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    expect(result.ok && Object.hasOwn(result.value, "cleanup")).toBe(false);
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.some(({ path }) => path === source || path === bookPath)).toBe(false);
    const wrong = sourceBytes.slice();
    wrong[0] ^= 1;
    await expect(f.store.resumeImport!({ ...resumeRequest, bytes: wrong }, operation())).resolves.toMatchObject({
      ok: false, error: { code: "conflict", message: "Reselected EPUB does not match this import" },
    });
    expect(mutations(f.vault)).toEqual([]);
  });

  it("keeps a late terminal write pending in the original lease and reads its embedded responsibility without republishing", async () => {
    const f = await publishedWithoutTerminal();
    const root = stageRoots(f.vault)[0];
    const artifacts = new EpubImportArtifacts(f.vault);
    const context = operation();
    const loaded = await artifacts.readJournal(root, f.preview.attemptId, context);
    expect(loaded).toBeDefined();
    const publication = {
      source: f.vault.files.get(`${V3_ROOT}/${loaded!.intent.book.source.path}`)!,
      state: f.vault.files.get(`${V3_ROOT}/workspace/states/${bookId}.json`)!,
      book: f.vault.files.get(`${V3_ROOT}/workspace/books/${bookId}.json`)!,
    };
    expect(Object.values(publication).every(bytes => bytes instanceof Uint8Array)).toBe(true);
    const { scope } = await artifacts.resume(loaded!, context, async () => undefined);
    const terminal = `${root}/workspace/import-settled.json`;
    f.vault.hook = (call, phase) => call.method === "create" && call.path === terminal && phase === "after"
      ? createDomainError("failed", { message: "late terminal refusal" }) : undefined;
    f.vault.calls.length = 0;
    try {
      const verify = vi.fn(async () => publication);
      await expect(scope.settle(verify)).resolves.toEqual({
        settlementPending: true, cleanup: { status: "retained", reason: "settlement-pending" },
      });
      expect(f.vault.files.has(terminal)).toBe(true);
      await expect(scope.settle(verify)).rejects.toThrow();
      expect(verify).toHaveBeenCalledOnce();
      expect(mutations(f.vault).map(({ method, path }) => [method, path])).toEqual([["create", terminal]]);
    } finally {
      scope.close();
    }

    // Simulate the retirement window after the journal is gone but the terminal remains.
    f.vault.files.delete(artifacts.checkpointPath(root));
    f.vault.hook = undefined;
    f.vault.calls.length = 0;
    await expect(inspectImportCheckpointResponsibility(f.vault, root, operation()))
      .resolves.toMatchObject({ ok: true, value: { pending: false } });
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.some(({ path }) => path === V3_MARKER || path === `${V3_ROOT}/${loaded!.intent.book.source.path}`)).toBe(false);
  });

  it("reads and resumes a legacy checkpoint at its discovered root without moving its evidence", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
      ? createDomainError("failed", { message: "leave a pending durable checkpoint" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    const internalRoot = stageRoots(f.vault)[0];
    expect(internalRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
    const legacyRoot = internalRoot.split("/").at(-1)!;
    relocateRoot(f.vault, internalRoot, legacyRoot);
    f.vault.hook = undefined;

    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    f.vault.calls.length = 0;
    const inventory = await fresh.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [{ status: "pending" }] } });
    if (!inventory.ok) throw new Error("legacy checkpoint inventory unavailable");
    expect(stageRoots(f.vault)).toEqual([legacyRoot]);
    const beforeResume = snapshot(f.vault);
    f.vault.calls.length = 0;
    const resumed = await fresh.store.resumeImport!({ attemptId: inventory.value.imports[0].attemptId,
      token: inventory.value.imports[0].token, bytes: sourceBytes }, operation());
    expect(resumed).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    expect(snapshot(f.vault)).not.toEqual(beforeResume);
    expect(f.vault.calls.some(call => call.path.startsWith(`${V3_ARTIFACTS}/${internalRoot.split("/").at(-1)}`))).toBe(false);
    expect(f.vault.dirs.has(legacyRoot)).toBe(true);
    expect(f.vault.files.has(`${legacyRoot}/workspace/import.json`)).toBe(true);
  });

  it.each(["duplicate-root", "changed-candidate"] as const)("refuses a %s after activation evidence and before source transfer", async (change) => {
    const f = await runtime();
    // Rebuild with the original journal but no candidate or activation evidence yet.
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/library") && phase === "before"
      ? createDomainError("failed", { message: "leave the original journal for explicit resume" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const root = stageRoots(f.vault)[0], journalPath = `${root}/workspace/import.json`;
    const journal = f.vault.files.get(journalPath)!.slice();
    const { book } = JSON.parse(new TextDecoder().decode(journal));
    const canonical = `${V3_ROOT}/${book.source.path}`, candidate = `${root}/${book.source.path}`;
    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    const inventory = await fresh.store.queryImports(operation());
    if (!inventory.ok || inventory.value.imports.length !== 1) throw new Error("original checkpoint missing");
    const { attemptId, token } = inventory.value.imports[0];
    const legacyRoot = root.split("/").at(-1)!;
    const replacement = encoder.encode("external replacement after original candidate readback");
    let hit = false;
    f.vault.calls.length = 0;
    f.vault.hook = (call, phase) => {
      if (hit || !f.vault.files.has(sourceEvidence(root)) || call.method !== "exists" || call.path !== canonical || phase !== "after") return;
      hit = true;
      if (change === "duplicate-root") relocateRoot(f.vault, root, legacyRoot, true);
      else f.vault.files.set(candidate, replacement);
    };
    const result = await fresh.store.resumeImport!({ attemptId, token, bytes: sourceBytes }, operation());
    expect(hit).toBe(true);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { cause: { code: "conflict" } } } });
    expect(f.vault.files.get(journalPath)).toEqual(journal);
    expect(f.vault.files.has(sourceEvidence(root))).toBe(true);
    const staged = f.vault.files.get(candidate);
    expect(staged && Array.from(staged)).toEqual(Array.from(change === "duplicate-root" ? sourceBytes : replacement));
    if (change === "duplicate-root") expect(f.vault.files.get(`${legacyRoot}/workspace/import.json`)).toEqual(journal);
    expect(f.vault.files.has(canonical)).toBe(false);
    expect(f.vault.files.has(`${V3_ROOT}/workspace/states/${bookId}.json`)).toBe(false);
    expect(f.vault.files.has(`${V3_ROOT}/workspace/books/${bookId}.json`)).toBe(false);
    expect(mutations(f.vault).filter(call => ["rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
  });

  it("rejects a rebuilt resume if the confirmed journal changes while admission is being reconstructed", async () => {
    const f = await publishedWithoutTerminal();
    const root = stageRoots(f.vault)[0], path = `${root}/workspace/import.json`;
    const original = f.vault.files.get(path)!.slice();
    const changed = encoder.encode(`${new TextDecoder().decode(original)}\n`);
    const fresh = f.make();
    expect(await fresh.service.initialize(operation())).toMatchObject({ ok: true });
    const before = snapshot(f.vault);
    let journalReads = 0, hit = false;
    f.vault.calls.length = 0;
    f.vault.hook = (call, phase) => {
      // The observed token still sees all original slots. Change the exact bytes just after its
      // fingerprint read, while preserving the parsed journal fields and attemptId.
      if (call.method !== "read" || call.path !== path || phase !== "after" || ++journalReads !== 5) return;
      f.vault.files.set(path, changed);
      hit = true;
    };
    expect(await fresh.store.resumeImport!({ attemptId: f.preview.attemptId, token: f.preview.token, bytes: sourceBytes }, operation()))
      .toMatchObject({ ok: false, error: { code: "stale" } });
    expect(hit).toBe(true);
    expect(f.vault.files.get(path)).toEqual(changed);
    expect(snapshot(f.vault)).toEqual({ ...before, files: before.files.map(([key, bytes]) => [key, key === path ? Array.from(changed) : bytes]) });
    expect(mutations(f.vault)).toEqual([]);
  });

  it("blocks the same attempt identity in legacy and internal roots instead of choosing one", async () => {
    const f = await runtime();
    f.vault.hook = (call, phase) => call.method === "mkdir" && call.path.endsWith("/workspace/states") && phase === "before"
      ? createDomainError("failed", { message: "leave a pending durable checkpoint" }) : undefined;
    expect(await f.service.importBook(input, operation())).toMatchObject({ ok: false, error: { code: "partial" } });
    const internalRoot = stageRoots(f.vault)[0];
    const attemptId = internalRoot.split("/").at(-1)!.slice(stagePrefix.length);
    const legacyRoot = `ob-ebook-staging-import-${attemptId}`;
    f.vault.hook = undefined;
    const beforeInventory = await f.store.queryImports(operation());
    if (!beforeInventory.ok || beforeInventory.value.imports.length !== 1) throw new Error("pending checkpoint unavailable");
    const preview = beforeInventory.value.imports[0];
    relocateRoot(f.vault, internalRoot, legacyRoot, true);
    const before = snapshot(f.vault);
    f.vault.calls.length = 0;

    const inventory = await f.store.queryImports(operation());
    expect(inventory).toMatchObject({ ok: true, value: { imports: [], issues: expect.arrayContaining([
      { path: legacyRoot, reason: expect.stringMatching(/multiple artifact layouts/) },
      { path: internalRoot, reason: expect.stringMatching(/multiple artifact layouts/) },
    ]) } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => call.method === "read" && [legacyRoot, internalRoot].some(root => call.path.startsWith(`${root}/`)))).toEqual([]);
    f.vault.calls.length = 0;
    const resumed = await f.store.resumeImport!({ attemptId: preview.attemptId, token: preview.token, bytes: sourceBytes }, operation());
    expect(resumed).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => call.method === "read" && [legacyRoot, internalRoot].some(root => call.path.startsWith(`${root}/`)))).toEqual([]);
  });
});
