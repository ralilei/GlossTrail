import { describe, expect, it } from "vitest";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import type { AssetImportPlan, BackupInventoryFile, BackupManifest } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { patchSemanticBookNoteV3, parseSemanticBookNoteV3, rebindBookNoteWorkspaceV3 } from "../src/data/book-notes-v3-semantic";
import { AssetImports, captureAssetImportRequest, captureAssetImportCommitRequest, decodeAssetImportIntent, decodeAssetImportResult, encodeAssetImportIntent } from "../src/data/asset-import";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, isAssetImportRoot } from "../src/data/v3-paths";
import { validateWorkspaceMarkerV3, type BookDocumentV3 } from "../src/data/v3-models";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { enableEmptyWorkingCopyRemoval } from "./helpers/empty-working-copy-removal";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value));
const bookId = "11111111-1111-4111-8111-111111111111", annotationId = "22222222-2222-4222-8222-222222222222";
const otherId = "33333333-3333-4333-8333-333333333333", deletedId = "44444444-4444-4444-8444-444444444444";
const backupId = "55555555-5555-4555-8555-555555555555", root = `ob-ebook-backup-${backupId}`;
const stamp = "2026-10-30T00:00:00.000Z", sourceWorkspace = "asset-source", targetWorkspace = "asset-target";
const bookPath = `ob-ebook/workspace/books/${bookId}.json`, statePath = `ob-ebook/workspace/states/${bookId}.json`;
const request = { root, bookId };
function context(signal = new AbortController().signal): OperationContext { return { operationId: crypto.randomUUID(), generation: 0, signal }; }
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join(""); }
function snapshot(vault: G3MemoryVault, select: (path: string) => boolean = () => true) {
  return [...vault.files].filter(([path]) => select(path)).sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => [path, [...bytes]]);
}
function mutations(vault: G3MemoryVault) { return vault.calls.filter(c => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(c.method)); }
function operationRoots(vault: G3MemoryVault) { return [...vault.dirs].filter(isAssetImportRoot); }
function relocateRoot(vault: G3MemoryVault, from: string, to: string, copy = false) {
  const mapped = (path: string) => `${to}${path.slice(from.length)}`;
  const directories = [...vault.dirs].filter(path => path === from || path.startsWith(`${from}/`));
  const files = [...vault.files].filter(([path]) => path.startsWith(`${from}/`));
  if (!copy) for (const path of directories) vault.dirs.delete(path);
  for (const path of directories) vault.dirs.add(mapped(path));
  for (const [path, bytes] of files) vault.files.set(mapped(path), bytes.slice());
}

async function fixture(profile: "workspace" | "full" = "workspace", withNote = true, sameScope = false) {
  const vault = new G3MemoryVault(), source = encoder.encode("Synthetic raw EPUB bytes; never parsed/executed. 中文\r\n");
  for (const dir of ["ob-ebook", ...V3_DIRECTORIES.map(p => `ob-ebook/${p}`)]) vault.dirs.add(dir);
  vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: sameScope ? sourceWorkspace : targetWorkspace, createdAt: stamp }));
  const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
    metadata: { title: "Portable knowledge", authors: ["Writer"], format: "epub" },
    source: { path: "library/portable.epub", sha256: await hash(source), byteSize: source.length },
    note: { path: "notes/portable.md", format: "reading-notes-v3" }, annotations: [],
    bookmarks: [{ bookmarkId: "bookmark-original", locator: { kind: "epub-text", href: "chapter.xhtml", range: { unit: "utf16", start: 3, end: 3 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } }, createdAt: stamp }],
    tombstones: [{ annotationId: deletedId, status: "finalized", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: stamp, finalizedAt: stamp }],
    createdAt: stamp, updatedAt: stamp };
  let note: Uint8Array | undefined;
  if (withNote) {
    const patched = await patchSemanticBookNoteV3(null, bookId, sourceWorkspace, { bookId, annotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: stamp, excerpt: "quote 中文", noteMarkdown: "# User note\r\n[[自由链接]]\n", eol: "\r\n" } });
    if (!patched.ok) throw new Error(patched.reason);
    note = new Uint8Array([...patched.value.bytes, ...encoder.encode(`\r\n# Free bytes\r\n﻿ é é\r\n[old user link](obsidian://ob-ebook-open?workspace=${sourceWorkspace}&book=${bookId}&annotation=${annotationId})\r\n`)]);
    book.annotations = [{ annotationId, type: "highlight", color: "yellow", locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 0, end: 8 }, quote: { exact: "quote 中文" } },
      sectionPath: ["Chapter"], excerpt: "JSON is not the Markdown authority", projectionState: "consistent", createdAt: stamp, updatedAt: stamp }];
  }
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: stamp,
    workspaceId: sourceWorkspace, profile, dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: [] };
  vault.dirs.add(root);
  const put = (path: string, kind: BackupInventoryFile["kind"], bytes: Uint8Array) => {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) vault.dirs.add(`${root}/${parts.slice(0, i).join("/")}`);
    vault.files.set(`${root}/${path}`, bytes.slice());
    if (!manifest.files.some(f => f.path === path)) manifest.files.push({ path, kind, bytes: 0, sha256: "0".repeat(64) });
  };
  const saveBook = () => put(`workspace/books/${bookId}.json`, "workspace", raw(book));
  put("workspace/workspace.json", "marker", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: sourceWorkspace, createdAt: stamp }));
  saveBook();
  put(`workspace/states/${bookId}.json`, "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 99, lastOpenedAt: stamp, portableView: { readingMode: "scroll" } }));
  if (note) put(book.note.path, "note", note);
  if (profile === "full") put(book.source.path, "source", source);
  async function refresh() {
    for (const file of manifest.files) { const bytes = vault.files.get(`${root}/${file.path}`)!; file.bytes = bytes.length; file.sha256 = await hash(bytes); }
    vault.files.set(`${root}/backup-manifest.json`, raw(manifest));
  }
  await refresh();
  const make = async () => { const store = new V3WorkspaceStore(vault, () => {}); value(await store.validateExistingWorkspace(context())); return store; };
  const store = await make();
  vault.calls.length = 0;
  const inspect = async (): Promise<AssetImportPlan> => value(await store.inspectBookAssets(request, context()));
  const execute = async (plan = undefined as AssetImportPlan | undefined, signal?: AbortSignal) => {
    const chosen = plan ?? await inspect();
    return store.importBookAssets({ ...request, token: chosen.token }, context(signal));
  };
  return { vault, store, book, manifest, note, source, make, inspect, execute, refresh, saveBook, put };
}

describe("whole missing-book recovery reading-state policy", () => {
  const recover = { ...request, readingStatePolicy: "from-backup" as const };
  const resume = { locator: { kind: "epub-text", href: "chapter.xhtml",
    range: { unit: "utf16", start: 3, end: 3 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" },
    cfi: "epubcfi(/6/2!/4/2:3)" }, progress: 0.42, updatedAt: stamp };
  const savedState = () => ({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 99,
    resume, lastOpenedAt: stamp, portableView: { readingMode: "scroll" } });

  it.each(["workspace", "full"] as const)("recovers %s saved state at local revision0 without changing backup bytes", async profile => {
    const f = await fixture(profile);
    f.put(`workspace/states/${bookId}.json`, "state", raw(savedState())); await f.refresh();
    const before = snapshot(f.vault, path => path.startsWith(`${root}/`) || path === V3_MARKER);
    const plan = value(await f.store.inspectBookAssets(recover, context()));
    expect(plan).toMatchObject({ status: "new", readingStatePolicy: "from-backup", savedPosition: "available" });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(value(await f.store.importBookAssets({ ...recover, token: plan.token }, context())))
      .toMatchObject({ status: "published", readingStatePolicy: "from-backup", savedPosition: "available" });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!))).toEqual({ ...savedState(), revision: 0 });
    expect(snapshot(f.vault, path => path.startsWith(`${root}/`) || path === V3_MARKER)).toEqual(before);
    const intentRaw = f.vault.files.get(`${operationRoots(f.vault)[0]}/intent.json`)!;
    const intent = decodeAssetImportIntent(intentRaw)!;
    expect(intent).toMatchObject({ schemaVersion: 3, readingStatePolicy: "from-backup", source: { location: { kind: "vault-backup", root } } });
    expect([...encodeAssetImportIntent(intent)]).toEqual([...intentRaw]);
    expect(decodeAssetImportIntent(raw({ ...intent, schemaVersion: 4 }))).toBeUndefined();
  });

  it("keeps explicit reset and legacy v1/v2 codec semantics unchanged", async () => {
    const f = await fixture();
    const reset = { ...request, readingStatePolicy: "reset" as const };
    const plan = value(await f.store.inspectBookAssets(reset, context()));
    expect(plan.savedPosition).toBeUndefined();
    expect(value(await f.store.importBookAssets({ ...reset, token: plan.token }, context())))
      .toMatchObject({ status: "published", readingStatePolicy: "reset" });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!))).toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 });
    const originalRaw = f.vault.files.get(`${operationRoots(f.vault)[0]}/intent.json`)!;
    const legacy = decodeAssetImportIntent(originalRaw)!;
    expect(legacy.schemaVersion).toBe(1); expect(legacy.readingStatePolicy).toBeUndefined();
    expect([...encodeAssetImportIntent(legacy)]).toEqual([...originalRaw]);
    const { packagePath: _packagePath, ...source } = legacy.source;
    const v2 = { ...legacy, schemaVersion: 2 as const, source: { ...source, location: { kind: "vault-backup" as const, root } } };
    const v2Raw = encodeAssetImportIntent(v2);
    expect(decodeAssetImportIntent(v2Raw)).toEqual(v2);
    expect([...encodeAssetImportIntent(decodeAssetImportIntent(v2Raw)!)]).toEqual([...v2Raw]);
    expect(decodeAssetImportIntent(raw({ ...legacy, readingStatePolicy: "from-backup" }))).toBeUndefined();
    expect(decodeAssetImportIntent(raw({ ...v2, readingStatePolicy: "from-backup" }))).toBeUndefined();
  });

  it("reports an absent resume explicitly, while retaining legal portable state", async () => {
    const f = await fixture();
    const plan = value(await f.store.inspectBookAssets(recover, context()));
    expect(plan).toMatchObject({ savedPosition: "not-saved" });
    const result = value(await f.store.importBookAssets({ ...recover, token: plan.token }, context()));
    expect(result).toMatchObject({ savedPosition: "not-saved" });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!))).toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1,
      bookId, revision: 0, lastOpenedAt: stamp, portableView: { readingMode: "scroll" } });
  });

  it.each(["workspace", "full"] as const)("never rewinds an existing book when a %s backup has a different saved position", async profile => {
    const f = await fixture(profile); value(await f.execute());
    const current = raw({ ...savedState(), revision: 8, resume: { ...resume, progress: 0.9 } });
    f.vault.files.set(statePath, current);
    f.put(`workspace/states/${bookId}.json`, "state", raw(savedState())); await f.refresh();
    f.vault.calls.length = 0; const before = snapshot(f.vault);
    const plan = value(await f.store.inspectBookAssets(recover, context()));
    expect(plan).toMatchObject({ status: "candidate", readingRecordsDiffer: true });
    expect(plan.canReviewReadingRecords).toBe(profile === "full" ? true : undefined);
    expect(value(await f.store.importBookAssets({ ...recover, token: plan.token }, context())).status).toBe("candidate");
    expect(f.vault.files.get(statePath)).toEqual(current); expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["identity", "resume", "unreadable"] as const)("rejects %s source state before the first write", async mode => {
    const f = await fixture();
    if (mode !== "unreadable") {
      f.put(`workspace/states/${bookId}.json`, "state", raw(mode === "identity" ? { ...savedState(), bookId: otherId }
        : { ...savedState(), resume: { ...resume, progress: 2 } }));
      await f.refresh();
    } else f.vault.hook = (call, phase) => phase === "before" && call.method === "read"
      && call.path === `${root}/workspace/states/${bookId}.json` ? createDomainError("failed") : undefined;
    f.vault.calls.length = 0;
    expect((await f.store.inspectBookAssets(recover, context())).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["reset", "from-backup"] as const)("binds %s confirmation to its exact policy", async readingStatePolicy => {
    const f = await fixture(), chosen = { ...request, readingStatePolicy };
    const plan = value(await f.store.inspectBookAssets(chosen, context()));
    const changed = { ...chosen, readingStatePolicy: readingStatePolicy === "reset" ? "from-backup" as const : "reset" as const };
    expect(await f.store.importBookAssets({ ...changed, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(await f.store.importBookAssets({ ...chosen, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it("retains interrupted recovery preparation as the original pending operation, never a fresh second tree", async () => {
    const f = await fixture();
    const plan = value(await f.store.inspectBookAssets(recover, context()));
    f.vault.hook = (call, phase) => phase === "before" && call.method === "create" && call.path.endsWith("/candidate/book.json")
      ? createDomainError("failed") : undefined;
    expect(await f.store.importBookAssets({ ...recover, token: plan.token }, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    const operationRoot = operationRoots(f.vault)[0];
    expect(f.vault.files.has(`${operationRoot}/intent.json`)).toBe(true);
    expect(f.vault.files.has(`${operationRoot}/result.json`)).toBe(false);
    expect(f.vault.calls.filter(call => call.method === "rename")).toHaveLength(0);
    f.vault.hook = undefined; const restarted = await f.make(); f.vault.calls.length = 0;
    const fresh = value(await restarted.inspectBookAssets(recover, context()));
    expect(fresh).toMatchObject({ status: "candidate", reasons: ["asset-import-protected"] });
    expect(value(await restarted.importBookAssets({ ...recover, token: fresh.token }, context())).status).toBe("candidate");
    expect(mutations(f.vault)).toHaveLength(0); expect(operationRoots(f.vault)).toEqual([operationRoot]);
  });

  it("captures optional policies without executing accessors or accepting explicit undefined/unknown values", () => {
    expect(captureAssetImportRequest(request)).toEqual(request);
    expect(captureAssetImportRequest(recover)).toEqual(recover);
    expect(captureAssetImportCommitRequest({ ...recover, token: "a".repeat(64) })).toEqual({ ...recover, token: "a".repeat(64) });
    let invoked = 0;
    expect(captureAssetImportRequest(Object.defineProperty({ ...request }, "readingStatePolicy", { enumerable: true,
      get() { invoked++; return "from-backup"; } }))).toBeUndefined();
    expect(invoked).toBe(0);
    for (const readingStatePolicy of [undefined, null, "merge", true]) expect(captureAssetImportRequest({ ...request, readingStatePolicy })).toBeUndefined();
  });
});

describe("P1 single-book asset import", () => {
  it.each(["workspace", "full"] as const)("publishes %s with original identities/history, local revision0, book last and immutable source", async profile => {
    const f = await fixture(profile), original = snapshot(f.vault, p => p.startsWith(`${root}/`) || p === V3_MARKER);
    const plan = await f.inspect();
    expect(plan).toMatchObject({ status: "new", sourceMissing: profile === "workspace", association: "unproven" });
    expect(mutations(f.vault)).toHaveLength(0);
    const outcome = value(await f.execute(plan));
    expect(outcome).toMatchObject({ status: "published", association: "proven" });
    expect(snapshot(f.vault, p => p.startsWith(`${root}/`) || p === V3_MARKER)).toEqual(original);
    const imported = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!));
    expect(imported).toEqual({ ...f.book, revision: 0 });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!))).toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 });
    const expected = await rebindBookNoteWorkspaceV3(f.note!, bookId, targetWorkspace);
    if (!expected.ok) throw new Error(expected.reason);
    expect(f.vault.files.get(`ob-ebook/${f.book.note.path}`)).toEqual(expected.value.bytes);
    expect(decoder.decode(expected.value.bytes)).toContain(`[old user link](obsidian://ob-ebook-open?workspace=${sourceWorkspace}`);
    const parsed = await parseSemanticBookNoteV3(expected.value.bytes, bookId, targetWorkspace);
    expect(parsed.ok && parsed.value.units[0].noteMarkdown).toBe("# User note\r\n[[自由链接]]\n");
    expect(f.vault.files.has(`ob-ebook/${f.book.source.path}`)).toBe(profile === "full");
    expect(f.vault.calls.filter(c => c.method === "rename").map(c => c.next)).toEqual([
      ...(profile === "full" ? [`ob-ebook/${f.book.source.path}`] : []), `ob-ebook/${f.book.note.path}`, statePath, bookPath,
    ]);
    const op = operationRoots(f.vault)[0];
    expect(op.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
    expect(f.vault.dirs.has(op.slice(`${V3_ARTIFACTS}/`.length))).toBe(false);
    expect(decodeAssetImportIntent(f.vault.files.get(`${op}/intent.json`)!)).toMatchObject({ source: { bookRevision: 7, profile }, target: { sourceMode: profile === "full" ? "included" : "missing" } });
    expect(decodeAssetImportResult(f.vault.files.get(`${op}/result.json`)!)).toMatchObject({ outcome: "published" });
    expect([...f.vault.files.keys()].filter(p => p.startsWith(`${op}/candidate/`))).toEqual([]);
    expect(f.vault.calls.some(c => ["write", "delete", "cleanup"].includes(c.method))).toBe(false);
  });

  it("does not materialize an absent legal note", async () => {
    const f = await fixture("workspace", false);
    expect(value(await f.execute()).status).toBe("published");
    expect(f.vault.files.has(`ob-ebook/${f.book.note.path}`)).toBe(false);
    expect(f.vault.calls.filter(c => c.method === "rename").map(c => c.next)).toEqual([statePath, bookPath]);
  });

  it("same-scope note bytes are unchanged", async () => {
    const f = await fixture("full", true, true);
    expect(value(await f.execute()).status).toBe("published");
    expect(f.vault.files.get(`ob-ebook/${f.book.note.path}`)).toEqual(f.note);
  });

  it("retains the confirmed process when exact retirement capability is unavailable, never falling back to path deletion", async () => {
    const f = await fixture(); enableEmptyWorkingCopyRemoval(f.vault);
    expect(value(await f.execute())).toMatchObject({ status: "published", association: "proven", reasons: ["process-cleanup-retained"],
      cleanup: { status: "retained" } });
    const op = operationRoots(f.vault)[0]!;
    expect(f.vault.dirs.has(op)).toBe(true); expect(f.vault.dirs.has(`${op}/candidate`)).toBe(true);
    expect(f.vault.files.has(`${op}/intent.json`)).toBe(true); expect(f.vault.files.has(`${op}/result.json`)).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
    expect(f.vault.calls.some(call => ["delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("retains and reports a late foreign candidate member without revising the published import", async () => {
    const f = await fixture(); enableEmptyWorkingCopyRemoval(f.vault);
    f.vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path.endsWith("/result.json")) {
        const root = call.path.slice(0, -"/result.json".length);
        f.vault.files.set(`${root}/candidate/foreign-arrival.txt`, encoder.encode("keep foreign arrival"));
      }
    };
    const published = value(await f.execute());
    const op = operationRoots(f.vault)[0]!;
    expect(published).toMatchObject({ status: "published", association: "proven", reasons: ["process-cleanup-retained"] });
    expect(f.vault.dirs.has(`${op}/candidate`)).toBe(true);
    expect(decoder.decode(f.vault.files.get(`${op}/candidate/foreign-arrival.txt`)!)).toBe("keep foreign arrival");
    expect(f.vault.files.has(`${op}/intent.json`)).toBe(true); expect(f.vault.files.has(`${op}/result.json`)).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "empty-rmdir")).toHaveLength(0);
  });

  it.each([
    ["full", "exact", "existing"], ["workspace", "exact", "existing"], ["workspace", "changed", "candidate"],
  ] as const)("checks a native %s record read-only when its original is %s", async (profile, original, status) => {
    const f = await fixture(profile, true, true);
    value(await f.store.reserveBookNoteOwnership(f.book, context()));
    f.vault.files.set(bookPath, f.vault.files.get(`${root}/workspace/books/${bookId}.json`)!.slice());
    f.vault.files.set(statePath, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 14, lastOpenedAt: stamp }));
    f.vault.files.set(`ob-ebook/${f.book.note.path}`, f.note!);
    const source = f.source.slice();
    if (original === "changed") source[0] ^= 1;
    f.vault.files.set(`ob-ebook/${f.book.source.path}`, source);
    const before = snapshot(f.vault); f.vault.calls.length = 0;
    const plan = await f.inspect();
    expect(plan, plan.reasons.join(", ")).toMatchObject({ status, association: "unproven" });
    expect(value(await f.execute(plan)).status).toBe(status);
    expect(snapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("deduplicates after restart and source-state/backup metadata changes without resetting current progress", async () => {
    const f = await fixture();
    expect(value(await f.execute()).status).toBe("published");
    const progress = raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 2, lastOpenedAt: stamp, portableView: { readingMode: "paged" } });
    f.vault.files.set(statePath, progress);
    f.put(`workspace/states/${bookId}.json`, "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 100 }));
    f.manifest.backupId = "66666666-6666-4666-8666-666666666666";
    await f.refresh();
    const restarted = await f.make(); f.vault.calls.length = 0;
    const plan = value(await restarted.inspectBookAssets(request, context()));
    expect(plan).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
    expect(value(await restarted.importBookAssets({ ...request, token: plan.token }, context()))).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
    expect(f.vault.files.get(statePath)).toEqual(progress);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("complete target without receipt is a zero-write usable match, never a repaired historical receipt", async () => {
    const f = await fixture(); value(await f.execute());
    const op = operationRoots(f.vault)[0]; f.vault.files.delete(`${op}/result.json`);
    const restarted = await f.make(); f.vault.calls.length = 0;
    const plan = value(await restarted.inspectBookAssets(request, context()));
    expect(plan).toMatchObject({ status: "existing", association: "unproven", reasons: ["association-receipt-unconfirmed"] });
    expect(value(await restarted.importBookAssets({ ...request, token: plan.token }, context()))).toMatchObject({ status: "existing", receiptPending: true });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(f.vault.files.has(`${op}/result.json`)).toBe(false);
  });

  it.each(["edited", "partial-missing", "new-source-revision"])("preserves current assets for %s without overwriting or resurrecting", async mode => {
    const f = await fixture(); value(await f.execute());
    if (mode === "edited") { const book = JSON.parse(decoder.decode(f.vault.files.get(bookPath)!)); book.metadata.title = "User edit"; book.revision++; f.vault.files.set(bookPath, raw(book)); }
    if (mode === "partial-missing") f.vault.files.delete(bookPath);
    if (mode === "new-source-revision") { f.book.revision++; f.saveBook(); await f.refresh(); }
    f.vault.calls.length = 0; const before = snapshot(f.vault), expected = mode === "partial-missing" ? "candidate" : "existing";
    const plan = await f.inspect(); expect(plan.status).toBe(expected);
    expect(value(await f.execute(plan)).status).toBe(expected);
    expect(snapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("allows truly vacant targets only after a new inspection and explicit confirmation, not old history or stale consent", async () => {
    const f = await fixture(), originalPlan = await f.inspect(); value(await f.execute(originalPlan));
    // Model the exact healthy-retirement shape; production disk deletion is checked separately.
    for (const op of operationRoots(f.vault)) {
      for (const path of [...f.vault.files.keys()]) if (path.startsWith(`${op}/`)) f.vault.files.delete(path);
      for (const path of [...f.vault.dirs]) if (path === op || path.startsWith(`${op}/`)) f.vault.dirs.delete(path);
    }
    expect(operationRoots(f.vault)).toEqual([]);
    for (const path of [bookPath, statePath, `ob-ebook/${f.book.note.path}`]) f.vault.files.delete(path);
    f.vault.calls.length = 0;
    expect(await f.execute(originalPlan)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
    const fresh = await f.inspect(); expect(fresh.status).toBe("new");
    expect(mutations(f.vault)).toHaveLength(0);
    expect(value(await f.execute(fresh)).status).toBe("published");
    expect(JSON.parse(decoder.decode(f.vault.files.get(bookPath)!)).bookId).toBe(bookId);
  });

  it("never accepts a confirmation issued by a previous Store instance", async () => {
    const f = await fixture(), old = await f.inspect(), restarted = await f.make();
    f.vault.calls.length = 0;
    expect(await restarted.importBookAssets({ ...request, token: old.token }, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
    const fresh = value(await restarted.inspectBookAssets(request, context()));
    expect(fresh.token).not.toBe(old.token);
    expect(value(await restarted.importBookAssets({ ...request, token: fresh.token }, context())).status).toBe("published");
  });

  it("invalidates earlier consent when the same unchanged book is inspected again", async () => {
    const f = await fixture(), old = await f.inspect(), fresh = await f.inspect();
    expect(fresh.token).not.toBe(old.token);
    expect(await f.execute(old)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
    expect(value(await f.execute(fresh)).status).toBe("published");
  });

  it("same SHA under a distinct book identity does not merge or share paths", async () => {
    const f = await fixture("full");
    const other = { ...structuredClone(f.book), bookId: otherId, revision: 0, annotations: [], bookmarks: [], tombstones: [], source: { ...f.book.source, path: "library/other.epub" }, note: { ...f.book.note, path: "notes/other.md" } };
    f.vault.files.set(`ob-ebook/workspace/books/${otherId}.json`, raw(other));
    f.vault.files.set(`ob-ebook/workspace/states/${otherId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherId, revision: 3, lastOpenedAt: stamp }));
    f.vault.files.set("ob-ebook/library/other.epub", f.source);
    const before = snapshot(f.vault, p => p.includes(otherId) || p === "ob-ebook/library/other.epub");
    expect(value(await f.execute()).status).toBe("published");
    expect(snapshot(f.vault, p => p.includes(otherId) || p === "ob-ebook/library/other.epub")).toEqual(before);
  });

  it.each(["bad-book", "shared-missing-path", "numeric-state-copy", "foreign-source", "foreign-note"])("refuses new writes with %s", async mode => {
    const f = await fixture();
    if (mode === "bad-book") f.vault.files.set(`ob-ebook/workspace/books/${otherId}.json`, raw({ bad: true }));
    if (mode === "shared-missing-path") f.vault.files.set(`ob-ebook/workspace/books/${otherId}.json`, raw({ ...f.book, bookId: otherId, annotations: [], bookmarks: [], tombstones: [], revision: 0 }));
    if (mode === "numeric-state-copy") f.vault.files.set(`ob-ebook/workspace/states/${bookId} 1.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 }));
    if (mode === "foreign-source") f.vault.files.set(`ob-ebook/${f.book.source.path}`, f.source);
    if (mode === "foreign-note") f.vault.files.set(`ob-ebook/${f.book.note.path}`, f.note!);
    const before = snapshot(f.vault); f.vault.calls.length = 0;
    const plan = await f.inspect(); expect(plan.status).toBe("candidate");
    expect(value(await f.execute(plan)).status).toBe("candidate");
    expect(snapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["pending", "detached", "pending-deletion"])("retains %s source as a candidate without reconciling", async mode => {
    const f = await fixture();
    if (mode === "pending" || mode === "detached") f.book.annotations[0].projectionState = mode;
    else { const parsed = await parseSemanticBookNoteV3(f.note!, bookId, sourceWorkspace); if (!parsed.ok) throw new Error(parsed.reason); f.book.tombstones = [...f.book.tombstones!, { annotationId, status: "pending", expectedEntryHash: parsed.value.units[0].entryHash, createdAt: stamp }]; }
    f.saveBook(); await f.refresh(); f.vault.calls.length = 0;
    expect((await f.inspect()).status).toBe("candidate"); expect(mutations(f.vault)).toHaveLength(0);
  });

  it("does not exempt damaged source state because historical progress is not consumed", async () => {
    const f = await fixture();
    f.put(`workspace/states/${bookId}.json`, "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: -1 }));
    await f.refresh(); f.vault.calls.length = 0;
    expect((await f.store.inspectBookAssets(request, context())).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("binds confirmation to source, target and interruption observations", async () => {
    const f = await fixture(), plan = await f.inspect();
    f.vault.files.set(`ob-ebook/${f.book.note.path}`, f.note!); f.vault.calls.length = 0;
    expect(await f.execute(plan)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("does not turn a damaged receipt into a normal-reading dependency or a new binding", async () => {
    const f = await fixture(); value(await f.execute());
    const op = operationRoots(f.vault)[0];
    f.vault.files.set(`${op}/result.json`, raw({ kind: "ob-ebook-asset-import-result", outcome: "unknown" }));
    const restarted = await f.make(); f.vault.calls.length = 0;
    const plan = value(await restarted.inspectBookAssets(request, context()));
    expect(plan).toMatchObject({ status: "existing", association: "unproven" });
    expect((await restarted.readBook(bookId, context())).ok).toBe(true);
    expect(value(await restarted.importBookAssets({ ...request, token: plan.token }, context())).status).toBe("existing");
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("rejects a mixed-time target observation rather than claiming a complete match", async () => {
    const f = await fixture(); value(await f.execute()); let removed = false;
    f.vault.hook = (call, phase) => {
      if (!removed && call.method === "asset-import-roots" && phase === "before") { removed = true; f.vault.files.delete(statePath); }
    };
    expect(await f.store.inspectBookAssets(request, context())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(removed).toBe(true);
  });

  it("rejects a changed owner listing before reading the next target directory", async () => {
    const f = await fixture(), pendingPath = "ob-ebook/library/arriving.epub";
    let arrived = false;
    f.vault.hook = (call, phase) => {
      if (!arrived && phase === "after" && call.method === "list" && call.path === "ob-ebook/library") {
        arrived = true;
        f.vault.files.set(pendingPath, f.source.slice());
      }
    };
    expect(await f.store.inspectBookAssets(request, context()))
      .toMatchObject({ ok: false, error: { code: "stale", message: "Target listing changed during inspection" } });
    const targetListings = f.vault.calls.filter(call => call.method === "list" && ["ob-ebook/library", "ob-ebook/notes"].includes(call.path));
    expect(targetListings.slice(-2).map(call => call.path)).toEqual(["ob-ebook/library", "ob-ebook/library"]);
    expect(Array.from(f.vault.files.get(pendingPath)!)).toEqual(Array.from(f.source));
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("binds preparation to the marker's exact bytes rather than its parsed JSON", async () => {
    const f = await fixture();
    const marker = f.vault.files.get(V3_MARKER)!;
    const formatted = encoder.encode(`${decoder.decode(marker)}\r\n`);
    f.vault.files.set(V3_MARKER, formatted);
    let candidateIntent: Uint8Array | undefined;
    f.vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path.endsWith("/intent.json")) {
        candidateIntent = f.vault.files.get(call.path)?.slice();
      }
    };
    const plan = value(await f.store.inspectBookAssets(request, context()));
    expect(plan.status).toBe("new");
    expect(value(await f.execute(plan)).status).toBe("published");
    expect(decodeAssetImportIntent(candidateIntent!)?.target.markerSha256).toBe(await hash(formatted));
    expect(Array.from(f.vault.files.get(V3_MARKER)!)).toEqual(Array.from(formatted));
  });

  it("uses legacy P1 history in place without migration or writes", async () => {
    const f = await fixture();
    expect(value(await f.execute()).status).toBe("published");
    const internalRoot = operationRoots(f.vault)[0];
    expect(internalRoot.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
    const legacyRoot = internalRoot.split("/").at(-1)!;
    relocateRoot(f.vault, internalRoot, legacyRoot);
    const restarted = await f.make(); f.vault.calls.length = 0;

    const plan = value(await restarted.inspectBookAssets(request, context()));
    expect(plan).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
    expect(operationRoots(f.vault)).toEqual([legacyRoot]);
    expect(f.vault.files.has(`${legacyRoot}/intent.json`)).toBe(true);
    expect(f.vault.files.has(`${legacyRoot}/result.json`)).toBe(true);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("conflicts when the same P1 operation identity exists in both legacy and internal roots", async () => {
    const f = await fixture();
    expect(value(await f.execute()).status).toBe("published");
    const internalRoot = operationRoots(f.vault)[0];
    const legacyRoot = internalRoot.split("/").at(-1)!;
    relocateRoot(f.vault, internalRoot, legacyRoot, true);
    const before = snapshot(f.vault); f.vault.calls.length = 0;

    expect(await f.store.inspectBookAssets(request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(f.vault)).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => call.method === "read" && [internalRoot, legacyRoot].some(root => call.path.startsWith(`${root}/`)))).toEqual([]);
  });

  it("does not relax the ordinary create source requirement", async () => {
    const f = await fixture("workspace", false);
    f.vault.files.set(statePath, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 }));
    expect(await f.store.writeBook({ bookId, precondition: { kind: "create" }, payload: { ...f.book, revision: 0 } }, context())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(f.vault.files.has(bookPath)).toBe(false);
  });
});

describe("P1 dispatched I/O and metadata settlement", () => {
  it("consumes the confirmation before a held backup read without dispatching a duplicate", async () => {
    const f = await fixture(), plan = await f.inspect(), originalContext = context();
    let reached!: () => void, release!: () => void, heldOnce = false;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    f.vault.hook = async (call, phase) => {
      if (!heldOnce && call.context.operationId === originalContext.operationId && phase === "before"
        && call.method === "read" && call.path === `${root}/backup-manifest.json`) {
        heldOnce = true;
        reached();
        await held;
      }
    };
    const confirmed = { ...request, token: plan.token };
    const original = f.store.importBookAssets(confirmed, originalContext);
    try {
      await Promise.race([entered, original.then(() => { throw Error("Original did not wait at the backup read"); })]);
      expect(mutations(f.vault)).toHaveLength(0);
      const calls = f.vault.calls.length;
      expect(await f.store.importBookAssets(confirmed, context())).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(f.vault.calls).toHaveLength(calls);
    } finally {
      release();
      await original;
    }
    expect(value(await original)).toMatchObject({ status: "published", association: "proven" });
    expect(operationRoots(f.vault)).toHaveLength(1);
    expect(f.vault.calls.filter(call => call.method === "rename" && call.next === bookPath)).toHaveLength(1);
  });

  it("reports the operation identity carried by the scoped context when preparation rejects", async () => {
    const f = await fixture(), caller = context();
    const validated = validateWorkspaceMarkerV3(value(await f.store.validateExistingWorkspace(context())));
    if (!validated.ok) throw Error("Invalid test marker");
    const marker = validated.value;
    let rejecting = false;
    const imports = new AssetImports({ vault: f.vault, store: f.store, ready: async operation => {
      if (rejecting) {
        operation.operationId = "asset-scoped-host-id";
        throw Error("synthetic preparation rejection");
      }
      return { ok: true, value: marker, operationId: operation.operationId };
    } });
    const plan = value(await imports.inspect(request, context()));
    const originalId = caller.operationId;
    rejecting = true;
    expect(await imports.import({ ...request, token: plan.token }, caller)).toMatchObject({
      ok: false, operationId: "asset-scoped-host-id", error: { code: "failed", message: "Asset import operation failed" },
    });
    expect(caller.operationId).toBe(originalId);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("writes not-published after cancellation before canonical dispatch, permitting a fresh operation", async () => {
    const f = await fixture(), plan = await f.inspect(), controller = new AbortController(); let once = false;
    f.vault.hook = (call, phase) => { if (!once && phase === "after" && call.method === "create" && call.path.endsWith("/candidate/book.json")) { once = true; controller.abort(); } };
    expect(await f.execute(plan, controller.signal)).toMatchObject({ ok: false, error: { code: "partial" } });
    const old = operationRoots(f.vault)[0];
    expect(decodeAssetImportResult(f.vault.files.get(`${old}/result.json`)!)).toMatchObject({ outcome: "not-published" });
    expect(f.vault.calls.some(c => c.method === "rename")).toBe(false);
    f.vault.hook = undefined; const restarted = await f.make();
    const fresh = value(await restarted.inspectBookAssets(request, context())); expect(fresh.status).toBe("new");
    expect(value(await restarted.importBookAssets({ ...request, token: fresh.token }, context())).status).toBe("published");
    expect(operationRoots(f.vault)).toHaveLength(2);
  });

  it.each(["source.epub", "note.md", "state.json", "book.json"].flatMap(member => (["before", "after"] as const).map(phase => ({ member, phase }))))("retains candidate create $phase failure for $member without canonical writes", async ({ member, phase }) => {
    const f = await fixture("full"), plan = await f.inspect(); let once = false;
    f.vault.hook = (call, observed) => { if (!once && observed === phase && call.method === "create" && call.path.endsWith(`/candidate/${member}`)) { once = true; return createDomainError("failed"); } };
    expect(await f.execute(plan)).toMatchObject({ ok: false, error: { code: "partial" } });
    const op = operationRoots(f.vault)[0];
    expect(decodeAssetImportResult(f.vault.files.get(`${op}/result.json`)!)).toMatchObject({ outcome: "not-published" });
    expect(f.vault.calls.some(c => c.method === "rename")).toBe(false);
    expect(f.vault.files.has(bookPath)).toBe(false);
    expect(f.vault.calls.some(c => ["write", "delete", "cleanup"].includes(c.method))).toBe(false);
  });

  it("settles a completed final activation even if Stop arrives after that dispatch", async () => {
    const f = await fixture(), plan = await f.inspect(), controller = new AbortController();
    f.vault.hook = (call, phase) => { if (phase === "after" && call.method === "rename" && call.next === bookPath) controller.abort(); };
    expect(value(await f.execute(plan, controller.signal))).toMatchObject({ status: "published", association: "proven" });
    expect(controller.signal.aborted).toBe(true);
  });

  it.each(["source.epub", "note.md", "state.json", "book.json"])("never promotes %s rename late error from matching disk bytes", async member => {
    const f = await fixture("full"), plan = await f.inspect(); let once = false;
    f.vault.hook = (call, phase) => { if (!once && phase === "after" && call.method === "rename" && call.path.endsWith(`/candidate/${member}`)) { once = true; return createDomainError("failed", { message: "late rename error" }); } };
    expect(await f.execute(plan)).toMatchObject({ ok: false, error: { code: "partial" } });
    const op = operationRoots(f.vault)[0]; expect(f.vault.files.has(`${op}/result.json`)).toBe(false);
    f.vault.hook = undefined; const restarted = await f.make(); f.vault.calls.length = 0;
    const observed = value(await restarted.inspectBookAssets(request, context()));
    expect(observed.status).toBe(member === "book.json" ? "existing" : "candidate");
    expect(observed.association).toBe("unproven");
    value(await restarted.importBookAssets({ ...request, token: observed.token }, context()));
    expect(mutations(f.vault)).toHaveLength(0); expect(f.vault.files.has(`${op}/result.json`)).toBe(false);
  });

  it.each(["return", "throw"])("independently settles result create late %s without replay", async mode => {
    const f = await fixture();
    f.vault.hook = (call, phase) => { if (phase === "after" && call.method === "create" && call.path.endsWith("/result.json")) { if (mode === "throw") throw new Error("late receipt throw"); return createDomainError("failed"); } };
    expect(value(await f.execute())).toMatchObject({ status: "published", association: "proven" });
    expect(f.vault.calls.filter(c => c.method === "rename")).toHaveLength(3);
    expect(f.vault.calls.filter(c => c.method === "create" && c.path.endsWith("/result.json"))).toHaveLength(1);
  });

  it("keeps confirmed data usable when success receipt cannot be written", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => phase === "before" && call.method === "create" && call.path.endsWith("/result.json") ? createDomainError("failed") : undefined;
    expect(value(await f.execute())).toMatchObject({ status: "published", receiptPending: true, association: "unproven" });
    f.vault.hook = undefined;
    expect((await f.inspect()).status).toBe("existing");
    expect(f.vault.files.has(bookPath)).toBe(true);
  });

  it("retains target arrival even when its bytes equal the planned output", async () => {
    const f = await fixture(), plan = await f.inspect(); let once = false;
    f.vault.hook = (call, phase) => { if (!once && phase === "before" && call.method === "rename") { once = true; f.vault.files.set(call.next!, f.vault.files.get(call.path)!.slice()); } };
    expect(await f.execute(plan)).toMatchObject({ ok: false, error: { code: "partial" } });
    const op = operationRoots(f.vault)[0]; expect(f.vault.files.has(`${op}/candidate/note.md`)).toBe(true);
    expect(f.vault.files.has(`${op}/result.json`)).toBe(false);
    expect(f.vault.files.has(bookPath)).toBe(false);
  });

  it("protects an empty target after an interrupted dispatched activation", async () => {
    const f = await fixture(); let once = false;
    f.vault.hook = (call, phase) => { if (!once && phase === "before" && call.method === "rename") { once = true; return createDomainError("failed"); } };
    expect((await f.execute()).ok).toBe(false);
    f.vault.hook = undefined; const restarted = await f.make();
    const plan = value(await restarted.inspectBookAssets(request, context())); expect(plan.status).toBe("candidate");
    expect(plan.reasons).toContain("asset-import-protected");
  });
});
