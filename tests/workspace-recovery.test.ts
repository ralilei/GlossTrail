import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type JsonObject, type OperationContext, type Result } from "../src/data/contracts";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { isWorkspaceRecoveryCheckpoint, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail, type WorkspaceRecoveryCheckpoint, type MarkdownPatchReceipt } from "../src/data/reader-data-contracts";
import { parseSemanticBookNoteV3, patchSemanticBookNoteV3, rebindBookNoteWorkspaceV3 } from "../src/data/book-notes-v3-semantic";
import { validateV3PhysicalPath, V3_ARTIFACTS } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { isEmptyWorkingCopyDirectory } from "../src/data/working-copy-retirement";

const bookId = "123e4567-e89b-12d3-a456-426614174000";
const annotationId = "123e4567-e89b-12d3-a456-426614174001";
const markerPath = "ob-ebook/workspace/workspace.json";
const notePath = "ob-ebook/notes/book.md";
const bookPath = `ob-ebook/workspace/books/${bookId}.json`;
const statePath = `ob-ebook/workspace/states/${bookId}.json`;
const timestamp = "2026-10-20T00:00:00.000Z";
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "old-workspace", createdAt: timestamp };
const text = new TextEncoder();
const raw = (value: unknown) => text.encode(JSON.stringify(value, null, 2));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const ctx = (signal = new AbortController().signal): OperationContext => ({ operationId: "recovery-test", generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }

/** Disposable byte fixture only. Rename refuses occupied destinations, including injected arrivals. */
class RecoveryVault implements VaultAdapter {
  private readonly model = new G3MemoryVault();
  readonly files = this.model.files;
  readonly dirs = this.model.dirs;
  calls: string[] = [];
  before?: (operation: string, path: string, next?: string) => void | Promise<void>;
  after?: (operation: string, path: string, next?: string) => void;
  fail?: (operation: string, path: string, next?: string) => boolean;
  constructor() {
    this.model.hook = async (call, phase) => {
      if (phase === "after") { this.after?.(call.method, call.path, call.next); return; }
      this.calls.push(`${call.method}:${call.path}${call.next ? `->${call.next}` : ""}`);
      try {
        await this.before?.(call.method, call.path, call.next);
        if (this.fail?.(call.method, call.path, call.next)) return createDomainError("failed");
      } catch (cause) { return createDomainError("failed", { cause }); }
    };
  }
  exists(path: string, context = ctx()) { return this.model.exists(path, context); }
  list(path: string, context = ctx()) { return this.model.list(path, context); }
  listJsonStagingRoots(context = ctx()) { return this.model.listJsonStagingRoots(context); }
  listAssetImportRoots(context = ctx()) { return this.model.listAssetImportRoots(context); }
  listImportStageRoots(context = ctx()) { return this.model.listImportStageRoots(context); }
  listRestoreActivationRoots(context = ctx()) { return this.model.listRestoreActivationRoots(context); }
  captureBootstrapPublicationWitness: NonNullable<VaultAdapter["captureBootstrapPublicationWitness"]> = (request, context) =>
    this.model.captureBootstrapPublicationWitness(request, context);
  activateWorkspaceMarkerIfUnchanged: NonNullable<VaultAdapter["activateWorkspaceMarkerIfUnchanged"]> = (path, expected, proposed, context) =>
    this.model.activateWorkspaceMarkerIfUnchanged(path, expected, proposed, context);
  read(path: string, context = ctx()) { return this.model.read(path, context); }
  mkdir(path: string, context = ctx()) { return this.model.mkdir(path, context); }
  create(path: string, bytes: Uint8Array, context = ctx()) { return this.model.create(path, bytes, context); }
  write(path: string, bytes: Uint8Array, context = ctx()) { return this.model.write(path, bytes, context); }
  rename(path: string, next: string, context = ctx()) { return this.model.rename(path, next, context); }
  delete(path: string, context = ctx()) {
    this.calls.push(`delete:${path}`); return Promise.resolve(errorResult<JsonObject>(context.operationId, createDomainError("failed", { message: "forbidden" })));
  }
  cleanupTemporaryRoot(path: string, context = ctx()) {
    this.calls.push(`cleanup:${path}`); return Promise.resolve(errorResult<JsonObject>(context.operationId, createDomainError("failed", { message: "recovery must not trash" })));
  }
  subscribe() { return () => undefined; }
  mutations() { return this.calls.filter((call) => /^(mkdir|create|write|rename|delete|cleanup):/.test(call)); }
}

async function fixture(withNote = true) {
  const vault = new RecoveryVault();
  for (const directory of ["ob-ebook", "ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace", "ob-ebook/workspace/books", "ob-ebook/workspace/states"]) vault.dirs.add(directory);
  const source = text.encode("synthetic epub source, never a real user asset");
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", source))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const locator = { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } };
  const book = {
    kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
    metadata: { title: "Fixture", authors: ["Writer"], format: "epub" },
    source: { path: "library/book.epub", sha256: hash, byteSize: source.length },
    note: { path: "notes/book.md", format: "reading-notes-v3" },
    annotations: withNote ? [{ annotationId, type: "highlight", color: "yellow", locator: { ...locator, range: { start: 0, end: 5 }, quote: { exact: "quote" } }, sectionPath: ["Chapter"], excerpt: "quote", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp }] : [],
    bookmarks: [{ bookmarkId: "saved-bookmark", locator, createdAt: timestamp }],
    customExtension: { untouched: "legal book extension" }, createdAt: timestamp, updatedAt: timestamp,
  };
  vault.files.set("ob-ebook/library/book.epub", source);
  vault.files.set(bookPath, raw(book));
  vault.files.set(statePath, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 4, portableView: { readingMode: "scroll" } }));
  if (withNote) {
    const note = await patchSemanticBookNoteV3(null, bookId, marker.workspaceId, { bookId, annotationId, precondition: { kind: "create" }, payload: {
      operation: "create-unit", annotationCreatedAt: timestamp, bookTitle: "Fixture", chapterTitle: "Chapter", excerpt: "quote",
      noteMarkdown: "User Markdown 文\r\nold-workspace must stay\r\n", eol: "\r\n",
    } });
    if (!note.ok) throw new Error(note.reason);
    // New creation has a fixed label; a later user edit remains display-only.
    const edited = decode(note.value.bytes).replace("[返回原文](", "[My custom label](");
    expect(edited).toContain("[My custom label](");
    vault.files.set(notePath, text.encode(edited + "\r\nFree area old-workspace\r\n"));
  }
  return { vault, book, store: new V3WorkspaceStore(vault) };
}
function activeSnapshot(vault: RecoveryVault) { return [...vault.files].filter(([path]) => path.startsWith("ob-ebook/") && !path.startsWith(`${V3_ARTIFACTS}/`)).map(([path, bytes]) => [path, [...bytes]]); }
async function staged(f: Awaited<ReturnType<typeof fixture>>, mode: "original-marker" | "new-identity" = "new-identity") {
  const preview = value(await f.store.prepareWorkspaceRecovery(mode === "original-marker" ? { mode, markerBytes: raw(marker) } : { mode }, ctx()));
  expect(preview.blockers).toEqual([]); expect(preview.canCommit).toBe(true);
  return { preview, checkpoint: value(await f.store.stageWorkspaceRecovery(preview.previewId, ctx())) };
}

// These are acceptance/fault fixtures, not a claim of SDK CAS or safe concurrent multi-device writes.
describe("CORE explicit workspace recovery", () => {
  it.each([{}, { bookNoteOwnership: "unrecognized" }])("does not adopt a different schema 2 workspace (%o)", async extra => {
    const f = await fixture(false);
    f.vault.files.set(markerPath, raw({ ...marker, schemaVersion: 2, ...extra }));
    const before = activeSnapshot(f.vault);
    expect(await f.store.validateExistingWorkspace(ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    const recovery = await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx());
    expect(recovery.ok && recovery.value.canCommit).toBe(false);
    expect(activeSnapshot(f.vault)).toEqual(before); expect(f.vault.mutations()).toEqual([]);
  });
  it.each(["library/extra.tmp", "notes/extra.txt", "workspace/states/conflicted copy.json"])("reports the offending layout member %s without writes", async (path) => {
    const f = await fixture(false); f.vault.files.set(markerPath, raw(marker)); f.vault.files.set(`ob-ebook/${path}`, text.encode("kept"));
    const rejected = await f.store.validateExistingWorkspace(ctx());
    expect(rejected).toMatchObject({ ok: false, error: { message: "unknown V3 workspace member" } });
    if (rejected.ok) throw new Error("expected rejection");
    expect(workspaceRecoveryFailureDetail(rejected.error)?.issues).toEqual([{ phase: "layout", path, kind: "file", rule: "unknown-member", complete: false }]);
    expect(f.vault.mutations()).toEqual([]);
  });

  it("freezes the original bytes, previews without writes, and only adds the missing active marker", async () => {
    const f = await fixture(); const before = activeSnapshot(f.vault), bytes = raw(marker);
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: bytes, expectedWorkspaceId: marker.workspaceId }, ctx()));
    expect(preview).toMatchObject({ canCommit: true, counts: { books: 1, notes: 1, states: 1, bookmarks: 1 } });
    expect(f.vault.mutations()).toEqual([]); bytes.fill(0);
    const cp = value(await f.store.stageWorkspaceRecovery(preview.previewId, ctx()));
    expect(activeSnapshot(f.vault)).toEqual(before);
    const outcome = value(await f.store.activateWorkspaceRecovery(cp, ctx()));
    expect(outcome).toMatchObject({ kind: "workspace-recovered", workspaceId: marker.workspaceId });
    expect([...f.vault.files.get(markerPath)!]).toEqual([...raw(marker)]);
    expect(activeSnapshot(f.vault).filter(([path]) => path !== markerPath)).toEqual(before);
    expect(f.vault.calls.some((call) => /^(delete|cleanup|write):/.test(call))).toBe(false);
    expect(value(await new V3WorkspaceStore(f.vault).validateExistingWorkspace(ctx(), marker.workspaceId)).workspaceId).toBe(marker.workspaceId);
  });

  it.each(["valid", "foreign", "high-schema", "corrupt", "folder"])("does not replace an existing %s marker with the original", async (kind) => {
    const f = await fixture();
    if (kind === "folder") f.vault.dirs.add(markerPath);
    else f.vault.files.set(markerPath, kind === "corrupt" ? text.encode("broken") : raw({ ...marker, ...(kind === "foreign" ? { workspaceId: "foreign" } : {}), ...(kind === "high-schema" ? { schemaVersion: 99 } : {}) }));
    const before = activeSnapshot(f.vault);
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: raw(marker) }, ctx()));
    expect(preview.canCommit).toBe(false);
    expect(await f.store.stageWorkspaceRecovery(preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(activeSnapshot(f.vault)).toEqual(before); expect(f.vault.mutations()).toEqual([]);
  });

  it.each(["valid", "high-schema"])("blocks new identity for an existing %s marker", async (kind) => {
    const f = await fixture(); f.vault.files.set(markerPath, raw({ ...marker, ...(kind === "high-schema" ? { schemaVersion: 99 } : {}) }));
    expect(value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx())).canCommit).toBe(false);
    expect(f.vault.mutations()).toEqual([]);
  });

  it("preserves all original bytes in a non-cleanable sibling and changes only controlled URI scope", async () => {
    const f = await fixture(); f.vault.files.set(markerPath, text.encode("{damaged original marker"));
    const before = activeSnapshot(f.vault); const noteBefore = f.vault.files.get(notePath)!.slice();
    const { preview, checkpoint } = await staged(f);
    expect(validateV3PhysicalPath(checkpoint.retainedRoot)).toBeNull();
    expect(checkpoint.retainedRoot).toBe(`${V3_ARTIFACTS}/retained-${checkpoint.operationId}`);
    expect(isEmptyWorkingCopyDirectory(checkpoint.retainedRoot)).toBe(false);
    expect(/^ob-ebook-(?:staging|empty)-[0-9a-f-]{36}$/.test(checkpoint.retainedRoot)).toBe(false);
    expect(preview.identityEvidence).toMatchObject({ kind: "new-identity", historicalWorkspaceIds: [marker.workspaceId] });
    expect(activeSnapshot(f.vault)).toEqual(before);
    value(await f.store.activateWorkspaceRecovery(checkpoint, ctx()));
    for (const [path, bytes] of before) expect([...f.vault.files.get(checkpoint.retainedRoot + (path as string).slice("ob-ebook".length))!]).toEqual(bytes);
    for (const path of [bookPath, statePath, "ob-ebook/library/book.epub"]) {
      expect([...f.vault.files.get(path)!]).toEqual(before.find(([old]) => old === path)![1]);
    }
    const transformed = decode(noteBefore).replace(`workspace=${marker.workspaceId}&`, `workspace=${preview.workspaceId}&`);
    expect(decode(f.vault.files.get(notePath)!)).toBe(transformed);
    expect(await parseSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, preview.workspaceId)).toMatchObject({ ok: true });
    expect(await parseSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, marker.workspaceId)).toMatchObject({ ok: false });
    expect(value(await new V3WorkspaceStore(f.vault).validateExistingWorkspace(ctx(), preview.workspaceId)).workspaceId).toBe(preview.workspaceId);
  });

  it.each(["unknown-file", "bad-book", "source-missing", "same-size-source", "state-missing", "orphan-note", "pending-proof"])("blocks incomplete or unsafe inventory: %s", async (kind) => {
    const f = await fixture();
    if (kind === "unknown-file") f.vault.files.set("ob-ebook/library/extra.tmp", text.encode("kept"));
    if (kind === "bad-book") f.vault.files.set(bookPath, text.encode("{broken"));
    if (kind === "source-missing") f.vault.files.delete("ob-ebook/library/book.epub");
    if (kind === "same-size-source") f.vault.files.get("ob-ebook/library/book.epub")![0] ^= 1;
    if (kind === "state-missing") f.vault.files.delete(statePath);
    if (kind === "orphan-note") f.vault.files.set("ob-ebook/notes/unbound.md", text.encode("preserve"));
    if (kind === "pending-proof") f.vault.files.set(bookPath, raw({ ...f.book, tombstones: [{ annotationId, status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp }] }));
    const before = activeSnapshot(f.vault);
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    expect(preview.canCommit).toBe(false); expect(preview.blockers.length).toBeGreaterThan(0);
    expect(activeSnapshot(f.vault)).toEqual(before); expect(f.vault.mutations()).toEqual([]);
  });

  it("original-marker direct and checkpoint resume both reject a target foreign to the validated pin", async () => {
    const f = await fixture(false);
    f.vault.files.set(markerPath, raw(marker));
    value(await f.store.validateExistingWorkspace(ctx(), marker.workspaceId));
    f.vault.files.delete(markerPath);
    const foreign = { ...marker, workspaceId: "foreign-original-workspace" };
    const other = new V3WorkspaceStore(f.vault);
    const refused = value(await other.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: raw(foreign) }, ctx()));
    expect(refused.canCommit).toBe(false); // Even a new instance can see the original scope in the persisted claims.
    const foreignFixture = await fixture(false);
    const preview = value(await foreignFixture.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: raw(foreign) }, ctx()));
    expect(preview.canCommit).toBe(true);
    const checkpoint = value(await foreignFixture.store.stageWorkspaceRecovery(preview.previewId, ctx()));
    const before = activeSnapshot(f.vault), mutations = f.vault.mutations().length;
    const direct = await f.store.prepareWorkspaceRecovery({ mode: "original-marker", markerBytes: raw(foreign) }, ctx());
    const resumed = await f.store.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx());
    expect(direct).toMatchObject({ ok: false, error: { code: "security-rejected", message: "original marker does not match pinned identity" } });
    expect(resumed).toMatchObject({ ok: false, error: { code: "security-rejected", message: "original marker does not match pinned identity" } });
    expect(activeSnapshot(f.vault)).toEqual(before); expect(f.vault.mutations()).toHaveLength(mutations);
    expect(f.vault.files.has(markerPath)).toBe(false);
  });

  it.each(["original-marker", "new-identity"] as const)("resume keeps the validated pin for original-marker but allows explicit %s intent", async (mode) => {
    const f = await fixture(false);
    f.vault.files.set(markerPath, raw(marker));
    value(await f.store.validateExistingWorkspace(ctx(), marker.workspaceId));
    f.vault.files.delete(markerPath);
    const other = { ...f, store: new V3WorkspaceStore(f.vault) };
    const { checkpoint } = await staged(other, mode);
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview).toMatchObject({ canCommit: true, workspaceId: checkpoint.targetWorkspaceId, identityEvidence: { pinned: true } });
    const confirmed = value(await f.store.stageWorkspaceRecovery(preview.previewId, ctx()));
    const outcome = value(await f.store.activateWorkspaceRecovery(confirmed, ctx()));
    expect(outcome.workspaceId).toBe(mode === "original-marker" ? marker.workspaceId : checkpoint.targetWorkspaceId);
    if (mode === "new-identity") expect(outcome.workspaceId).not.toBe(marker.workspaceId);
  });

  it("rejects caller edits, stale preview, and an activation not authorized by this instance", async () => {
    const f = await fixture();
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    f.vault.files.get(statePath)![0] ^= 1;
    expect(await f.store.stageWorkspaceRecovery(preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(f.vault.mutations()).toEqual([]);
    const other = await fixture(); const { checkpoint } = await staged(other);
    expect(await new V3WorkspaceStore(other.vault).activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false });
    expect(await other.store.activateWorkspaceRecovery({ ...checkpoint, targetWorkspaceId: "changed" }, ctx())).toMatchObject({ ok: false });
  });

  it.each(["staged", "preserved", "activated"])("fresh instance resumes %s checkpoint without generating a second identity", async (phase) => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    if (phase !== "staged") {
      const stop = phase === "preserved" ? "ob-ebook/workspace/states" : `${checkpoint.stageRoot}/workspace/workspace.json`;
      f.vault.after = (operation, path) => { if (operation === "rename" && path === stop) throw new Error("stop at fixed role boundary"); };
      expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject(phase === "preserved"
        ? { ok: false, error: { code: "partial" } } : { ok: true });
      f.vault.after = undefined;
    }
    const restarted = new V3WorkspaceStore(f.vault), before = f.vault.mutations().length;
    const preview = value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview).toMatchObject({ canCommit: true, workspaceId: checkpoint.targetWorkspaceId, observation: phase === "staged" ? "source-active" : phase === "preserved" ? "source-preserved" : "target-active" });
    expect(f.vault.mutations()).toHaveLength(before);
    const resumed = value(await restarted.stageWorkspaceRecovery(preview.previewId, ctx()));
    expect(resumed).toEqual(checkpoint);
    expect(value(await restarted.activateWorkspaceRecovery(resumed, ctx())).workspaceId).toBe(checkpoint.targetWorkspaceId);
  });

  it("keeps a partially dispatched preservation and resumes from real roots, not the stale phase", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    f.vault.after = (operation, path) => { if (operation === "rename" && path === "ob-ebook/workspace/states") throw new Error("host interrupted after move"); };
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.dirs.has(checkpoint.retainedRoot)).toBe(true); expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    f.vault.after = undefined;
    const resumed = new V3WorkspaceStore(f.vault);
    const preview = value(await resumed.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview.observation).toBe("source-preserved");
    value(await resumed.activateWorkspaceRecovery(value(await resumed.stageWorkspaceRecovery(preview.previewId, ctx())), ctx()));
  });

  it("recognizes target committed before an SDK error and never replays the root moves", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    f.vault.after = (operation, path) => { if (operation === "rename" && path === `${checkpoint.stageRoot}/workspace/workspace.json`) throw new Error("host error after activation"); };
    // Complete target bytes plus the original marker object moving to its final slot prove this commit.
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: true });
    f.vault.after = undefined;
    const resumed = new V3WorkspaceStore(f.vault), before = f.vault.mutations().length;
    const preview = value(await resumed.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview.observation).toBe("target-active");
    value(await resumed.activateWorkspaceRecovery(value(await resumed.stageWorkspaceRecovery(preview.previewId, ctx())), ctx()));
    expect(f.vault.mutations()).toHaveLength(before);
  });

  it("retains both roots and refuses foreign arrivals between preservation and activation", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    f.vault.after = (operation, path) => { if (operation === "rename" && path === "ob-ebook/workspace/states") { f.vault.dirs.add("ob-ebook"); f.vault.files.set("ob-ebook/foreign.bin", text.encode("external")); } };
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(decode(f.vault.files.get("ob-ebook/foreign.bin")!)).toBe("external");
    expect(f.vault.dirs.has(checkpoint.retainedRoot)).toBe(true); expect(f.vault.dirs.has(checkpoint.stageRoot)).toBe(true);
    f.vault.after = undefined;
    const preview = value(await new V3WorkspaceStore(f.vault).prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview).toMatchObject({ canCommit: false, observation: "conflict" });
  });

  it.each(["create", "readback"])("stage %s failure never changes active root", async (fault) => {
    const f = await fixture(); const before = activeSnapshot(f.vault);
    const preview = value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    f.vault.fail = (operation, path) => path.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`) && operation === (fault === "create" ? "create" : "read");
    expect(await f.store.stageWorkspaceRecovery(preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(activeSnapshot(f.vault)).toEqual(before);
    expect(f.vault.calls.some((call) => call.startsWith("rename:ob-ebook->"))).toBe(false);
  });

  it.each(["source-active", "target-active"])("resumes original-marker %s without moving the original root", async (phase) => {
    const f = await fixture(); const { checkpoint } = await staged(f, "original-marker");
    if (phase === "target-active") value(await f.vault.rename(`${checkpoint.stageRoot}/workspace/workspace.json`, markerPath));
    const restarted = new V3WorkspaceStore(f.vault);
    const preview = value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()));
    expect(preview).toMatchObject({ canCommit: true, observation: phase, workspaceId: marker.workspaceId });
    const cp = value(await restarted.stageWorkspaceRecovery(preview.previewId, ctx()));
    value(await restarted.activateWorkspaceRecovery(cp, ctx()));
    expect(f.vault.dirs.has(checkpoint.retainedRoot)).toBe(false);
    expect(f.vault.calls.some((call) => call.startsWith("rename:ob-ebook->"))).toBe(false);
  });

  it.each(["staged-candidate", "active-source"])("refuses %s tamper after staging, preserving all roots", async (which) => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    const path = which === "staged-candidate" ? `${checkpoint.stageRoot}/workspace/books/${bookId}.json` : bookPath;
    f.vault.files.get(path)![0] ^= 1;
    const before = activeSnapshot(f.vault), mutations = f.vault.mutations().length;
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(activeSnapshot(f.vault)).toEqual(before); expect(f.vault.mutations()).toHaveLength(mutations);
  });

  it("preserves changed source bytes arriving in the guard-to-root-rename window", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    f.vault.before = (operation, path) => { if (operation === "rename" && path === "ob-ebook/workspace/states") f.vault.files.set(statePath, text.encode("external state bytes")); };
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(decode(f.vault.files.get(`${checkpoint.retainedRoot}/workspace/states/${bookId}.json`)!)).toBe("external state bytes");
    expect(f.vault.dirs.has(checkpoint.stageRoot)).toBe(true); expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    expect(f.vault.calls.some((call) => /^(cleanup|delete|write):/.test(call))).toBe(false);
  });

  it("cancellation after preservation leaves resumable roots rather than rolling back", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f), controller = new AbortController();
    f.vault.after = (operation, path) => { if (operation === "rename" && path === "ob-ebook/workspace/states") controller.abort(); };
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx(controller.signal))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.dirs.has(checkpoint.retainedRoot)).toBe(true); expect(f.vault.dirs.has(checkpoint.stageRoot)).toBe(true); expect(f.vault.dirs.has("ob-ebook")).toBe(true);
    f.vault.after = undefined;
    const restarted = new V3WorkspaceStore(f.vault);
    expect(value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()))).toMatchObject({ canCommit: true, observation: "source-preserved" });
  });

  it("reports final readback failure as partial and later observes the already activated root", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f); let activated = false;
    f.vault.after = (operation, path) => { if (operation === "rename" && path === `${checkpoint.stageRoot}/workspace/workspace.json`) activated = true; };
    f.vault.fail = (operation, path) => activated && operation === "read" && path === markerPath;
    expect(await f.store.activateWorkspaceRecovery(checkpoint, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.after = undefined; f.vault.fail = undefined;
    const restarted = new V3WorkspaceStore(f.vault);
    expect(value(await restarted.prepareWorkspaceRecovery({ mode: "resume", checkpoint }, ctx()))).toMatchObject({ canCommit: true, observation: "target-active" });
  });

  it("blocks duplicate listings and duplicate note ownership without skipping records", async () => {
    const f = await fixture(); const list = f.vault.list.bind(f.vault);
    f.vault.list = async (path) => { const result = await list(path); return result.ok && path === "ob-ebook/workspace/books" ? okResult(result.operationId, [...result.value, result.value[0]]) : result; };
    expect(value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx())).blockers).toContainEqual(expect.objectContaining({ path: `workspace/books/${bookId}.json`, rule: "duplicate-entry" }));
    expect(f.vault.mutations()).toEqual([]);
    const other = await fixture(); const otherId = "223e4567-e89b-12d3-a456-426614174000";
    other.vault.files.set(`ob-ebook/workspace/books/${otherId}.json`, raw({ ...other.book, bookId: otherId }));
    other.vault.files.set(`ob-ebook/workspace/states/${otherId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherId, revision: 0 }));
    expect(value(await other.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx())).blockers).toContainEqual(expect.objectContaining({ path: "notes/book.md", rule: "note-binding" }));
    expect(other.vault.mutations()).toEqual([]);
  });

  it("aborted preview is zero-I/O and a confirmed maintenance store cannot initialize or write", async () => {
    const f = await fixture(); const controller = new AbortController(); controller.abort();
    expect(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.vault.calls).toEqual([]);
    value(await f.store.prepareWorkspaceRecovery({ mode: "new-identity" }, ctx()));
    expect(await f.store.validateOrInitialize(ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.mutations()).toEqual([]);
  });
});

describe("CORE recovery byte scope and public guardrails", () => {
  it("strict checkpoint validation rejects accessor/extra/escaped roots without invoking getters", async () => {
    const f = await fixture(); const { checkpoint } = await staged(f);
    expect(isWorkspaceRecoveryCheckpoint(JSON.parse(JSON.stringify(checkpoint)))).toBe(true);
    const getter = vi.fn(() => checkpoint.operationId);
    const malicious = { ...checkpoint }; Object.defineProperty(malicious, "operationId", { enumerable: true, get: getter });
    expect(isWorkspaceRecoveryCheckpoint(malicious)).toBe(false); expect(getter).not.toHaveBeenCalled();
    const hidden = { ...checkpoint }; Object.defineProperty(hidden, "operationId", { value: checkpoint.operationId, enumerable: false });
    expect(isWorkspaceRecoveryCheckpoint(hidden)).toBe(false);
    for (const bad of [{ ...checkpoint, stageRoot: "ob-ebook" }, { ...checkpoint, retainedRoot: checkpoint.stageRoot }, { ...checkpoint, sourceDigest: "../x" }, { ...checkpoint, extra: true }]) expect(workspaceRecoveryCheckpoint(bad)).toBeUndefined();
  });

  it("does not invoke request/checkpoint getters during recovery preparation", async () => {
    const f = await fixture(), getter = vi.fn(() => "original-marker");
    const request = { markerBytes: raw(marker) };
    Object.defineProperty(request, "mode", { enumerable: true, get: getter });
    expect(await f.store.prepareWorkspaceRecovery(request as never, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(getter).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]);
  });

  it("does not invoke diagnostic getters or expose unknown rule/path fields", () => {
    const getter = vi.fn(() => "secret");
    const error = createDomainError("security-rejected", { cause: { kind: "workspace-issues", issues: [{ phase: "layout", path: "../private", kind: "file", rule: "unknown-member", complete: false }] } });
    expect(workspaceRecoveryFailureDetail(error)).toBeUndefined();
    Object.defineProperty(error, "cause", { get: getter });
    expect(workspaceRecoveryFailureDetail(error)).toBeUndefined(); expect(getter).not.toHaveBeenCalled();
  });

  it("rejects reference destinations and mixed real scope, leaving free-area backlinks alone", async () => {
    const f = await fixture(); const bytes = f.vault.files.get(notePath)!;
    const uri = `obsidian://ob-ebook-open?workspace=${marker.workspaceId}&book=${bookId}&annotation=${annotationId}`;
    const reference = text.encode(decode(bytes).replace(`[My custom label](${uri})`, "[My custom label][destination]") + `\r\n[destination]: ${uri}\r\n`);
    expect(await rebindBookNoteWorkspaceV3(reference, bookId, "new-workspace")).toMatchObject({ ok: false });
    const free = text.encode(decode(bytes) + `\r\nUser free link <${uri}>\r\n`);
    const rebound = await rebindBookNoteWorkspaceV3(free, bookId, "new-workspace");
    if (!rebound.ok) throw new Error(rebound.reason);
    expect(decode(rebound.value.bytes)).toBe(decode(free).replace(`workspace=${marker.workspaceId}&`, "workspace=new-workspace&"));
  });

  it.each(["\n", "\r\n", "\r"])("splices only encoded workspace values across multiple units with EOL %j", async (eol) => {
    const f = await fixture();
    const secondId = "123e4567-e89b-12d3-a456-426614174002";
    const added = await patchSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, marker.workspaceId, { bookId, annotationId: secondId, precondition: { kind: "create" }, payload: {
      operation: "create-unit", annotationCreatedAt: timestamp, bookTitle: "Fixture", chapterTitle: "Chapter", excerpt: "second", eol,
    } });
    if (!added.ok) throw new Error(added.reason);
    const oldUri = `obsidian://ob-ebook-open?workspace=${marker.workspaceId}&book=${bookId}&annotation=${annotationId}`;
    const reordered = `obsidian://ob-ebook-open?book=${bookId}&workspace=%6Fld-workspace&annotation=${annotationId}`;
    const edited = decode(added.value.bytes).replace("[返回原文](", "[自定义 \\*\\*display\\*\\*](");
    expect(edited).toContain("[自定义 \\*\\*display\\*\\*](");
    const source = text.encode(edited.replace(oldUri, reordered));
    const rebound = await rebindBookNoteWorkspaceV3(source, bookId, "target-workspace");
    if (!rebound.ok) throw new Error(rebound.reason);
    expect(decode(rebound.value.bytes)).toBe(decode(source).replace("workspace=%6Fld-workspace&", "workspace=target-workspace&").replace(`workspace=${marker.workspaceId}&`, "workspace=target-workspace&"));
    const before = await parseSemanticBookNoteV3(source, bookId, marker.workspaceId), after = await parseSemanticBookNoteV3(rebound.value.bytes, bookId, "target-workspace");
    if (!before.ok || !after.ok) throw new Error("semantic proof failed");
    expect(after.value.units.map((unit) => unit.entryHash)).not.toEqual(before.value.units.map((unit) => unit.entryHash));
    expect(rebound.value.changedAnnotationIds).toEqual([annotationId, secondId]);
    const mixed = text.encode(decode(source).replace(`workspace=${marker.workspaceId}&`, "workspace=foreign-scope&"));
    expect(await rebindBookNoteWorkspaceV3(mixed, bookId, "target-workspace")).toMatchObject({ ok: false });
  });

  it("G3 rejects maintenance while an accepted per-book operation is waiting", async () => {
    const f = await fixture(); f.vault.files.set(markerPath, raw(marker));
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService });
    value(await service.initialize(ctx()));
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { entered = resolve; });
    let held = false;
    f.vault.before = async (operation, path) => { if (!held && operation === "read" && path === bookPath) { held = true; entered(); await wait; } };
    const query = service.queryBook!(bookId, ctx()); await started;
    expect(await service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    release(); await query;
  });

  it.each(["prepare", "activate"] as const)("G3 mounts no subscriptions while recovery %s is held at a Vault await", async (phase) => {
    const f = await fixture();
    const notes = {
      load: vi.fn(async () => okResult("fixture", { bookId, units: [] })),
      patch: vi.fn(async () => errorResult<MarkdownPatchReceipt>("fixture", createDomainError("unsupported"))),
      subscribe: vi.fn(() => vi.fn()),
    };
    const noteDependency = vi.fn(() => notes);
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService,
      get bookNotes() { return noteDependency(); } });
    let checkpoint: WorkspaceRecoveryCheckpoint | undefined;
    if (phase === "activate") {
      const preview = value(await service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx()));
      checkpoint = value(await service.stageWorkspaceRecovery!(preview.previewId, ctx()));
    }
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { entered = resolve; });
    let held = false;
    f.vault.before = async (operation, path) => {
      if (!held && path === (phase === "prepare" ? "ob-ebook" : "ob-ebook/library") && operation === (phase === "prepare" ? "list" : "rename")) { held = true; entered(); await wait; }
    };
    const running = phase === "prepare" ? service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx()) : service.activateWorkspaceRecovery!(checkpoint!, ctx());
    await started;
    try {
      expect(service.subscribeBook!(bookId, vi.fn(), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(noteDependency).not.toHaveBeenCalled();
      expect(notes.subscribe).not.toHaveBeenCalled(); expect(notes.load).not.toHaveBeenCalled(); expect(notes.patch).not.toHaveBeenCalled();
    } finally {
      release();
      expect((await running).ok).toBe(true);
      service.dispose!();
    }
  });

  it("G3 exposes recovery but refuses it once ordinary work or the external watcher is active", async () => {
    const f = await fixture();
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: {} as PublicationService, vaultAdapter: f.vault });
    expect(value(await service.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx())).canCommit).toBe(true);
    expect(await service.queryBook!(bookId, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    const other = await fixture(); other.vault.files.set(markerPath, raw(marker));
    const active = createV3ReaderDataService({ workspaceStore: other.store, publicationService: {} as PublicationService, vaultAdapter: other.vault });
    value(await active.initialize(ctx())); expect(active.startExternalFileEvents!(ctx()).ok).toBe(true);
    const before = other.vault.calls.length;
    expect(await active.prepareWorkspaceRecovery!({ mode: "new-identity" }, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(other.vault.calls).toHaveLength(before); active.dispose!();
  });
});
