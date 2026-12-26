import { describe, expect, it, vi } from "vitest";
import { captureBackupInventoryRequest, inspectBackupInventory } from "../src/data/backup-inventory";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupInventoryRequest, ImportInventory, JsonReplacementInventory } from "../src/data/reader-data-contracts";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { inspectBookNoteIdentityV3, parseBookNoteV3 } from "../src/data/book-notes-v3";
import { validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { V3WorkspaceStore } from "../src/data/workspace-store";

const firstId = "123e4567-e89b-12d3-a456-426614174000";
const secondId = "123e4567-e89b-12d3-a456-426614174002";
const annotationId = "123e4567-e89b-12d3-a456-426614174001";
const workspaceId = "backup-workspace";
const timestamp = "2026-10-26T00:00:00.000Z";
const encoder = new TextEncoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value, null, 2));
const bookPath = (id = firstId) => `workspace/books/${id}.json`;
const statePath = (id = firstId) => `workspace/states/${id}.json`;
const context = (bookId?: string, signal = new AbortController().signal): OperationContext => ({ operationId: "backup-test", generation: 0, signal, ...(bookId ? { bookId } : {}) });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }
const absolute = (path: string) => `${V3_ROOT}/${path}`;
const paths = (result: Awaited<ReturnType<typeof inspectBackupInventory>>) => value(result).files.map((file) => file.path).sort();

async function fixture(two = false, withNote = true) {
  const vault = new G3MemoryVault();
  for (const dir of ["", ...V3_DIRECTORIES]) vault.dirs.add(dir ? absolute(dir) : V3_ROOT);
  vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId, createdAt: timestamp }));
  const source = encoder.encode("Synthetic EPUB raw bytes, never parsed or executed. 中文\r\n");
  const sha256 = await hash(source);
  const books: BookDocumentV3[] = [];
  for (const [index, id] of (two ? [firstId, secondId] : [firstId]).entries()) {
    const book: BookDocumentV3 = {
      kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 3,
      metadata: { title: "Same title", authors: ["Writer"], format: "epub" },
      source: { path: `library/book-${index}.epub`, sha256, byteSize: source.length },
      note: { path: `notes/book-${index}.md`, format: "reading-notes-v3" },
      annotations: [], bookmarks: [{ bookmarkId: `bookmark-${index}`, locator: { kind: "epub-text", href: "chapter.xhtml",
        range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } }, createdAt: timestamp }],
      createdAt: timestamp, updatedAt: timestamp,
    };
    vault.files.set(absolute(book.source.path), source.slice());
    vault.files.set(absolute(statePath(id)), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 1 }));
    if (withNote) vault.files.set(absolute(book.note.path), encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${id}\r\n---\r\n\r\n# 自由区\r\nKeep ﻿ BOM here, é and é unchanged.\r\n`));
    expect(validateBookDocumentV3(book).ok).toBe(true);
    vault.files.set(absolute(bookPath(id)), raw(book));
    books.push(book);
  }
  let imports: ImportInventory = { imports: [], issues: [] };
  let replacements: JsonReplacementInventory = { workspaceId, replacements: [] };
  const retained = {
    queryImports: vi.fn(async (ctx: OperationContext) => okResult(ctx.operationId, imports)),
    queryJsonReplacements: vi.fn(async (ctx: OperationContext) => okResult(ctx.operationId, replacements)),
  };
  const inspect = (request: BackupInventoryRequest = { profile: "full" }, ctx = context()) => inspectBackupInventory(vault, workspaceId, request, ctx, retained);
  const save = (book = books[0]) => { expect(validateBookDocumentV3(book).ok).toBe(true); vault.files.set(absolute(bookPath(book.bookId)), raw(book)); };
  return { vault, books, retained, inspect, save, setImports: (next: ImportInventory) => { imports = next; },
    setReplacements: (next: JsonReplacementInventory) => { replacements = next; } };
}
function snapshot(vault: G3MemoryVault) { return [...vault.files].map(([path, bytes]) => [path, [...bytes]]); }
function noMutation(vault: G3MemoryVault) { expect(vault.calls.filter((call) => !["list", "read", "json-roots", "import-roots", "exists"].includes(call.method))).toEqual([]); }

async function addUnit(f: Awaited<ReturnType<typeof fixture>>) {
  const book = f.books[0];
  const note = await patchSemanticBookNoteV3(null, firstId, workspaceId, { bookId: firstId, annotationId, precondition: { kind: "create" }, payload: {
    operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "quote 中文", noteMarkdown: "Original user note\r\n[[双链]]\n", eol: "\r\n",
  } });
  if (!note.ok) throw new Error(note.reason);
  f.vault.files.set(absolute(book.note.path), note.value.bytes);
  book.annotations = [{ annotationId, type: "highlight", color: "yellow", locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 0, end: 8 }, quote: { exact: "quote 中文" } },
    sectionPath: ["Chapter"], excerpt: "quote 中文", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp }];
  f.save();
  return note.value;
}

describe("backup inventory request capture", () => {
  it.each([undefined, null, "not-a-uuid"])("keeps the public note parser's expected identity mandatory (%s)", async (expected) => {
    const f = await fixture(), bytes = f.vault.files.get(absolute(f.books[0].note.path))!;
    expect(inspectBookNoteIdentityV3(bytes)).toMatchObject({ ok: true, value: { bookId: firstId } });
    expect(await parseBookNoteV3(bytes, expected as unknown as string)).toMatchObject({ ok: false });
    expect(await parseBookNoteV3(bytes, firstId)).toMatchObject({ ok: true, value: { bookId: firstId } });
  });

  it("captures only profile/stable book identity without invoking accessors", () => {
    const getter = vi.fn(() => "full");
    for (const input of [null, [], {}, { profile: "other" }, { profile: "full", bookId: "../bad" }, { profile: "full", bookId: undefined },
      { profile: "full", extra: true }, Object.create({ profile: "full" }), Object.defineProperty({}, "profile", { enumerable: true, get: getter }),
      { profile: "full", [Symbol("extra")]: 1 }]) expect(captureBackupInventoryRequest(input)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    expect(captureBackupInventoryRequest({ profile: "knowledge", bookId: firstId })).toEqual({ profile: "knowledge", bookId: firstId });
    expect(captureBackupInventoryRequest(new Proxy({}, { ownKeys() { throw new Error("proxy"); } }))).toBeUndefined();
  });

  it("rejects mismatching context and freezes request/context before first await", async () => {
    const f = await fixture(true);
    expect(await f.inspect({ profile: "full" }, context(firstId))).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await f.inspect({ profile: "full", bookId: firstId }, context(secondId))).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const request: BackupInventoryRequest = { profile: "knowledge", bookId: firstId }, ctx = context(firstId);
    const pending = f.inspect(request, ctx);
    request.profile = "full"; request.bookId = secondId; ctx.bookId = secondId;
    const result = value(await pending);
    expect(result).toMatchObject({ profile: "knowledge", bookId: firstId, canPackage: true });
    expect(result.files.map((file) => file.path)).toEqual([f.books[0].note.path]);
  });
});

describe("read-only complete backup inventory", () => {
  it.each(["knowledge", "workspace", "full"] as const)("selects exact %s whole-library and single-book profile members", async (profile) => {
    const f = await fixture(true), before = snapshot(f.vault);
    const expected = (indexes: number[]) => indexes.flatMap((index) => [f.books[index].note.path,
      ...(profile !== "knowledge" ? [bookPath(f.books[index].bookId), statePath(f.books[index].bookId)] : []),
      ...(profile === "full" ? [f.books[index].source.path] : [])]).concat(profile !== "knowledge" ? ["workspace/workspace.json"] : []).sort();
    expect(paths(await f.inspect({ profile }))).toEqual(expected([0, 1]));
    const single = await f.inspect({ profile, bookId: firstId });
    expect(paths(single)).toEqual(expected([0]));
    expect(value(single)).toMatchObject({ canPackage: true, counts: { books: 1, notes: 1, states: 1, sources: 1, bookmarks: 1 } });
    // Same title AND same SHA never collapse independent book identities.
    expect(value(await f.inspect({ profile })).counts.books).toBe(2);
    expect(snapshot(f.vault)).toEqual(before); noMutation(f.vault);
    if (profile === "knowledge") expect(value(single).issues.some((issue) => issue.rule === "knowledge-not-activatable")).toBe(true);
  });

  it("hashes original note/JSON bytes, preserving CRLF, Unicode, BOM, and free content", async () => {
    const f = await fixture(); await addUnit(f);
    const notePath = absolute(f.books[0].note.path), bytes = f.vault.files.get(notePath)!;
    const suffix = encoder.encode("\r\n# Free\r\n﻿ é é\r\n````text\r\nuntouched\r\n````\r\n");
    f.vault.files.set(notePath, new Uint8Array([...bytes, ...suffix]));
    const before = snapshot(f.vault), result = value(await f.inspect());
    expect(result.canPackage).toBe(true);
    for (const file of result.files) expect(file).toMatchObject({ bytes: f.vault.files.get(absolute(file.path))!.length, sha256: await hash(f.vault.files.get(absolute(file.path))!) });
    expect(snapshot(f.vault)).toEqual(before); noMutation(f.vault);
  });

  it.each(["missing", "changed"])("handles %s source as warning for workspace/knowledge, blocker for full", async (mode) => {
    const f = await fixture();
    if (mode === "missing") f.vault.files.delete(absolute(f.books[0].source.path));
    else f.vault.files.set(absolute(f.books[0].source.path), encoder.encode("changed source"));
    for (const profile of ["knowledge", "workspace", "full"] as const) {
      const result = value(await f.inspect({ profile }));
      expect(result.canPackage).toBe(profile !== "full");
      expect(result.issues).toContainEqual(expect.objectContaining({ rule: mode === "missing" ? "source-missing" : "source-changed", severity: profile === "full" ? "error" : "warning" }));
      if (profile === "full" && mode === "changed") expect(result.files.some((file) => file.kind === "source")).toBe(true);
    }
  });

  it("allows never-materialized empty note, but diagnoses lost state/note when required", async () => {
    const f = await fixture(false, false);
    expect(value(await f.inspect())).toMatchObject({ canPackage: true, counts: { notes: 0 } });
    await addUnit(f); f.vault.files.delete(absolute(f.books[0].note.path)); f.vault.files.delete(absolute(statePath()));
    const result = value(await f.inspect());
    expect(result.canPackage).toBe(false);
    expect(result.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["note-missing", "state-missing"]));
    noMutation(f.vault);
  });

  it.each(["invalid-json", "identity-mismatch", "invalid-document"])("keeps selected %s JSON in files rather than scan-and-skip", async (mode) => {
    const f = await fixture();
    f.vault.files.set(absolute(bookPath()), mode === "invalid-json" ? encoder.encode("{invalid") : raw({ ...f.books[0], ...(mode === "identity-mismatch" ? { bookId: secondId } : { schemaVersion: 99 }) }));
    const result = value(await f.inspect());
    expect(result.canPackage).toBe(false);
    expect(result.files.some((file) => file.path === bookPath())).toBe(true);
    expect(result.issues).toContainEqual(expect.objectContaining({ path: bookPath(), rule: mode, severity: "error" }));
  });

  it("keeps malformed notes, leading BOM, invalid states and marker explicit without rewriting", async () => {
    const f = await fixture();
    const note = absolute(f.books[0].note.path);
    f.vault.files.set(note, new Uint8Array([0xef, 0xbb, 0xbf, ...f.vault.files.get(note)!]));
    f.vault.files.set(absolute(statePath()), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: secondId, revision: 1 }));
    f.vault.files.set(V3_MARKER, encoder.encode("{broken marker"));
    const before = snapshot(f.vault), result = value(await f.inspect());
    expect(result.canPackage).toBe(false);
    expect(result.files).toHaveLength(5);
    expect(result.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["invalid-note-identity", "identity-mismatch", "invalid-json"]));
    expect(snapshot(f.vault)).toEqual(before); noMutation(f.vault);
  });

  it("does not claim whole-library protection when a single-book request tolerates unrelated invalid assets", async () => {
    const f = await fixture(true);
    f.vault.files.set(absolute(bookPath(secondId)), encoder.encode("broken other JSON"));
    expect(value(await f.inspect()).canPackage).toBe(false);
    const single = value(await f.inspect({ profile: "full", bookId: firstId }));
    expect(single.canPackage).toBe(true);
    expect(single.files.some((file) => file.path === bookPath(secondId))).toBe(false);
    expect(single.issues).toContainEqual(expect.objectContaining({ path: bookPath(secondId), severity: "warning" }));
    expect(single.issues.some((issue) => issue.rule === "single-book-scope-not-library-protection")).toBe(true);
  });

  it.each(["unknown", "kind", "duplicate", "nfc", "case", "fold"])("rejects %s layout ambiguity without traversing unknown subtrees", async (mode) => {
    const f = await fixture();
    if (mode === "unknown") { f.vault.dirs.add(absolute("notes/private")); f.vault.files.set(absolute("notes/private/secret.md"), encoder.encode("never read")); }
    if (mode === "kind") { f.vault.files.delete(absolute(f.books[0].note.path)); f.vault.dirs.add(absolute(f.books[0].note.path)); }
    if (mode === "duplicate") {
      const list = f.vault.list.bind(f.vault);
      f.vault.list = async (path, ctx) => { const result = await list(path, ctx); return result.ok && path === absolute("notes") ? okResult(ctx.operationId, [...result.value, ...result.value]) : result; };
    }
    if (mode === "nfc" || mode === "case" || mode === "fold") {
      for (const path of mode === "nfc" ? ["notes/é.md", "notes/é.md"] : mode === "fold" ? ["notes/ß.md", "notes/SS.md"] : ["notes/A.md", "notes/a.md"]) {
        f.vault.files.set(absolute(path), f.vault.files.get(absolute(f.books[0].note.path))!.slice());
      }
    }
    const result = value(await f.inspect());
    expect(result.canPackage).toBe(false);
    expect(result.issues.some((issue) => issue.rule === ({ unknown: "unknown-member", kind: "invalid-member-kind", duplicate: "duplicate-entry", nfc: "portable-name-collision", case: "portable-name-collision", fold: "portable-name-collision" })[mode])).toBe(true);
    expect(f.vault.calls.some((call) => call.path.includes("notes/private/"))).toBe(false);
    noMutation(f.vault);
  });

  it("rejects non-direct list entries and missing fixed directories", async () => {
    const f = await fixture(); f.vault.dirs.delete(absolute("library"));
    const list = f.vault.list.bind(f.vault);
    f.vault.list = async (path, ctx) => { const result = await list(path, ctx); return result.ok && path === absolute("notes") ? okResult(ctx.operationId, [...result.value, { path: absolute("notes/nested/fake.md"), kind: "file" }]) : result; };
    const result = value(await f.inspect());
    expect(result.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["unknown-member", "missing-directory", "source-missing"]));
    expect(result.canPackage).toBe(false);
    expect(f.vault.calls.some((call) => call.method === "read" && call.path.endsWith("fake.md"))).toBe(false);
  });

  it("blocks duplicate note/source ownership without treating identical source SHA as identity", async () => {
    const f = await fixture(true); f.books[1].note.path = f.books[0].note.path; f.books[1].source.path = f.books[0].source.path; f.save(f.books[1]);
    const result = value(await f.inspect({ profile: "full", bookId: firstId }));
    expect(result.canPackage).toBe(false);
    expect(result.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["duplicate-note-ownership", "duplicate-source-ownership"]));
    expect(result.files.some((file) => file.path === bookPath(secondId))).toBe(false);
  });

  it("preserves orphan records with warnings without including an unregistered EPUB", async () => {
    const f = await fixture();
    f.vault.files.delete(absolute(bookPath()));
    const all = value(await f.inspect());
    expect(all.canPackage).toBe(true);
    expect(all.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["orphan-note", "orphan-state", "orphan-source"]));
    expect(all.files.map((file) => file.path)).toEqual(expect.arrayContaining([f.books[0].note.path, statePath()]));
    expect(all.files.some((file) => file.kind === "source")).toBe(false);
    expect(all.counts.sources).toBe(0);
    expect(f.vault.files.has(absolute(f.books[0].source.path))).toBe(true);
    const knowledge = value(await f.inspect({ profile: "knowledge", bookId: firstId }));
    expect(knowledge.canPackage).toBe(true); expect(knowledge.files.map((file) => file.path)).toEqual([f.books[0].note.path]);
    const full = value(await f.inspect({ profile: "full", bookId: firstId }));
    expect(full.canPackage).toBe(false); expect(full.files.some((file) => file.kind === "source")).toBe(false);
  });

  it("reports pending/detached/orphan units and deletion lifecycle without reconciliation", async () => {
    const f = await fixture(); const note = await addUnit(f), book = f.books[0];
    book.annotations[0].projectionState = "pending";
    book.annotations = [...book.annotations, { ...book.annotations[0], annotationId: secondId, projectionState: "detached" },
      { ...book.annotations[0], annotationId: "pending-delete", projectionState: "consistent" }];
    book.tombstones = [{ annotationId: "finalized", status: "finalized", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp, finalizedAt: timestamp },
      { annotationId: "pending-delete", status: "pending", expectedEntryHash: `sha256:${"b".repeat(64)}`, createdAt: timestamp }];
    f.save(); const before = snapshot(f.vault), result = value(await f.inspect());
    expect(result.canPackage).toBe(true);
    expect(result.counts).toMatchObject({ annotations: 3, pendingAnnotations: 1, pendingDeletions: 1, finalizedDeletions: 1, bookmarks: 1 });
    expect(result.issues.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["pending-annotation", "detached-annotation", "pending-deletion", "finalized-deletion"]));
    book.annotations = []; book.tombstones = []; f.save();
    expect(value(await f.inspect()).issues.map((issue) => issue.rule)).toContain("orphan-unit");
    expect(snapshot(f.vault).find(([path]) => path === absolute(book.note.path))).toEqual(before.find(([path]) => path === absolute(book.note.path)));
    expect(note.receipt.entryHash).toMatch(/^sha256:/); noMutation(f.vault);
  });

  it("blocks changed tombstone proof for technical profiles but permits byte-readable knowledge export", async () => {
    const f = await fixture(); await addUnit(f);
    f.books[0].tombstones = [{ annotationId, status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp }]; f.save();
    expect(value(await f.inspect()).issues).toContainEqual(expect.objectContaining({ rule: "deletion-conflict", severity: "error" }));
    expect(value(await f.inspect({ profile: "knowledge" })).canPackage).toBe(true);
  });

  it("never reads/adopts numeric copy bodies, and blocks missing-canonical technical scope", async () => {
    const f = await fixture(); const copy = absolute(`workspace/states/${firstId} 2.json`);
    f.vault.files.set(copy, encoder.encode("even invalid, never inspected"));
    const before = snapshot(f.vault);
    expect(value(await f.inspect()).canPackage).toBe(true);
    f.vault.files.delete(absolute(statePath()));
    expect(value(await f.inspect()).canPackage).toBe(false);
    expect(value(await f.inspect({ profile: "knowledge" })).canPackage).toBe(true);
    expect(f.vault.calls.some((call) => call.method === "read" && call.path === copy)).toBe(false);
    expect(value(await f.inspect()).files.some((file) => file.path.endsWith(" 2.json"))).toBe(false);
    expect([...f.vault.files.get(copy)!]).toEqual(before.find(([path]) => path === copy)![1]); noMutation(f.vault);
  });

  it("makes pending/blocked imports and retained JSON exclusions explicit without reading retained bytes", async () => {
    const f = await fixture();
    const root = "ob-ebook-staging-123e4567-e89b-12d3-a456-426614174099";
    f.vault.dirs.add(root); f.vault.files.set(`${root}/workspace/books/${firstId}.json.old`, encoder.encode("never read old"));
    f.vault.files.set(`${root}/workspace/books/${firstId}.json`, encoder.encode("never read candidate"));
    let result = value(await f.inspect());
    expect(result.canPackage).toBe(true);
    expect(result.issues.map((issue) => issue.rule)).toContain("retained-json-root-excluded");
    for (const status of ["pending", "blocked"] as const) {
      f.setImports({ imports: [{ attemptId: "attempt", bookId: firstId, title: "Pending", sha256: f.books[0].source.sha256, byteSize: 1, token: "token", status, needsSource: true }], issues: [] });
      expect(value(await f.inspect()).canPackage).toBe(false);
      expect(value(await f.inspect({ profile: "knowledge" })).canPackage).toBe(true);
    }
    f.setImports({ imports: [], issues: [{ path: "ob-ebook-staging-import-foreign", reason: "unrecognized" }] });
    expect(value(await f.inspect()).issues.some((issue) => issue.rule === "import-inspection:unrecognized" && issue.severity === "error")).toBe(true);
    f.setImports({ imports: [], issues: [] });
    f.setReplacements({ workspaceId, replacements: [{ bookId: firstId, kind: "books", canonicalPath: absolute(bookPath()), backupPath: `${root}/workspace/books/${firstId}.json.old`, candidatePath: `${root}/workspace/books/${firstId}.json`, reason: "canonical-missing" }] });
    result = value(await f.inspect()); expect(result.canPackage).toBe(false);
    expect(result.issues.map((issue) => issue.rule)).toContain("json-replacement-canonical-missing");
    expect(f.vault.calls.some((call) => call.method === "read" && call.path.startsWith(root))).toBe(false); noMutation(f.vault);
  });

  it("limits known retained evidence to exact single-book scope", async () => {
    const f = await fixture(true);
    f.setImports({ imports: [{ attemptId: "other-attempt", bookId: secondId, title: "same title", sha256: f.books[1].source.sha256, byteSize: 1, token: "token", status: "pending", needsSource: true }], issues: [] });
    expect(value(await f.inspect()).canPackage).toBe(false);
    expect(value(await f.inspect({ profile: "full", bookId: firstId })).canPackage).toBe(true);
  });

  it.each(["capability", "query", "throw", "abort", "io"])("returns failure rather than healthy emptiness for %s", async (mode) => {
    const f = await fixture(), controller = new AbortController();
    if (mode === "capability") Object.defineProperty(f.vault, "listJsonStagingRoots", { value: undefined });
    if (mode === "query") f.retained.queryImports.mockImplementation(async (ctx) => errorResult(ctx.operationId, createDomainError("failed")));
    if (mode === "throw") f.retained.queryImports.mockImplementation(async () => { throw new Error("provider threw"); });
    if (mode === "abort") f.vault.hook = (call, phase) => { if (phase === "after" && call.method === "read") controller.abort(); };
    if (mode === "io") f.vault.hook = (call) => { if (call.method === "read") return createDomainError("failed"); };
    const result = await f.inspect({ profile: "full" }, context(undefined, controller.signal));
    expect(result).toMatchObject({ ok: false, error: { code: mode === "capability" ? "unsupported" : mode === "abort" ? "cancelled" : "failed" } });
    noMutation(f.vault);
  });

  it.each(["bytes", "listing", "marker", "retained", "root-names"])("rejects before/after %s changes instead of returning a mixed inventory", async (mode) => {
    const f = await fixture(); let sourceReads = 0;
    f.vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "read" || call.path !== absolute(f.books[0].source.path) || ++sourceReads !== 1) return;
      if (mode === "bytes") f.vault.files.set(call.path, encoder.encode("external source changed"));
      if (mode === "listing") f.vault.files.set(absolute("notes/arrival.md"), encoder.encode("arrival"));
      if (mode === "marker") f.vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "foreign", createdAt: timestamp }));
      if (mode === "retained") f.setImports({ imports: [], issues: [{ path: "retained-arrival", reason: "changed" }] });
      if (mode === "root-names") f.vault.dirs.add("ob-ebook-staging-123e4567-e89b-12d3-a456-426614174099");
    };
    expect(await f.inspect()).toMatchObject({ ok: false, error: { code: "conflict" } }); noMutation(f.vault);
  });

  it("integrates actual retained queries, leaving healthy canonical plus foreign .old usable", async () => {
    const f = await fixture();
    const root = "ob-ebook-staging-123e4567-e89b-12d3-a456-426614174099";
    for (const dir of [root, `${root}/workspace`, `${root}/workspace/books`]) f.vault.dirs.add(dir);
    const oldPath = `${root}/workspace/books/${firstId}.json.old`;
    const candidatePath = oldPath.slice(0, -4);
    f.vault.files.set(oldPath, encoder.encode("foreign old body must not be inspected"));
    f.vault.files.set(candidatePath, encoder.encode("foreign candidate must not be inspected"));
    const store = new V3WorkspaceStore(f.vault);
    value(await store.validateExistingWorkspace(context(), workspaceId));
    f.vault.calls.length = 0; // Legacy admission can write ownership; the inventory itself must remain read-only.
    const before = snapshot(f.vault);
    const result = value(await inspectBackupInventory(f.vault, workspaceId, { profile: "full" }, context(), store));
    expect(result.canPackage).toBe(true);
    expect(result.issues.map((issue) => issue.rule)).toContain("retained-json-root-excluded");
    expect(f.vault.calls.some((call) => call.method === "read" && [oldPath, candidatePath].includes(call.path))).toBe(false);
    expect(snapshot(f.vault)).toEqual(before); noMutation(f.vault);
  });

  it("never infers missing single-book source/note bindings from titles, hashes, or filenames", async () => {
    const f = await fixture(true);
    f.vault.files.delete(absolute(bookPath()));
    f.vault.files.delete(absolute(f.books[0].note.path));
    // Even a matching-looking filename is no identity: this note belongs to the other stable book.
    const guessed = `notes/${firstId}.md`;
    f.vault.files.set(absolute(guessed), f.vault.files.get(absolute(f.books[1].note.path))!.slice());
    const result = value(await f.inspect({ profile: "full", bookId: firstId }));
    expect(result.canPackage).toBe(false);
    expect(result.files.map((file) => file.path).sort()).toEqual([statePath(), "workspace/workspace.json"].sort());
  });

  it("rechecks marker bytes after retained queries finish", async () => {
    const f = await fixture(); let calls = 0;
    const original = f.retained.queryJsonReplacements.getMockImplementation()!;
    f.retained.queryJsonReplacements.mockImplementation(async (ctx) => {
      if (++calls === 2) f.vault.files.set(V3_MARKER, raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "changed-late", createdAt: timestamp }));
      return original(ctx);
    });
    expect(await f.inspect()).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("keeps the frozen digest for captured scope and unordered retained evidence", async () => {
    const f = await fixture(true);
    const issueA = { path: "staging-a", reason: "unrecognized" };
    const issueB = { path: "staging-b", reason: "changed" };
    f.vault.dirs.add("ob-ebook-staging-123e4567-e89b-12d3-a456-426614174099");
    f.setImports({ imports: [], issues: [issueB, issueA] });
    const result = value(await f.inspect({ bookId: firstId, profile: "full" }));
    expect(result.observationDigest).toMatchInlineSnapshot(`"6bcc702aab923be76429c04d68e90396bce26b9c45c7090bd1e05f37fddb109d"`);
    f.setImports({ imports: [], issues: [issueA, issueB] });
    expect(value(await f.inspect({ profile: "full", bookId: firstId })).observationDigest).toBe(result.observationDigest);
    f.setImports({ imports: [], issues: [issueA] });
    expect(value(await f.inspect({ profile: "full", bookId: firstId })).observationDigest).not.toBe(result.observationDigest);
    noMutation(f.vault);
  });

  it("runs per-file reads sequentially and provides stable observation evidence", async () => {
    const f = await fixture(true); let active = 0, maximum = 0;
    const read = f.vault.read.bind(f.vault);
    f.vault.read = async (path, ctx) => { active++; maximum = Math.max(maximum, active); try { await Promise.resolve(); return await read(path, ctx); } finally { active--; } };
    const first = value(await f.inspect()), second = value(await f.inspect());
    expect(maximum).toBe(1); expect(first.observationDigest).toMatch(/^[0-9a-f]{64}$/); expect(first.observationDigest).toBe(second.observationDigest);
  });
});
