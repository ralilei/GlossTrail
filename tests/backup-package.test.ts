import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectBackupPackageContents, validateBackupManifest, verifyBackupPackage } from "../src/data/backup-package";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupInventoryFile, BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import { parseSemanticBookNoteV3, patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import type { VaultEntry } from "../src/data/adapter-contracts";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { backupRootName } from "../src/data/v3-paths";
import type { BackupProgress } from "../src/data/backup-progress";

const backupId = "123e4567-e89b-12d3-a456-426614174090";
const root = `ob-ebook-backup-${backupId}`;
const firstId = "123e4567-e89b-12d3-a456-426614174000";
const secondId = "123e4567-e89b-12d3-a456-426614174002";
const annotationId = "123e4567-e89b-12d3-a456-426614174001";
const workspaceId = "package-workspace";
const timestamp = "2026-10-26T00:00:00.000Z";
const manifestPath = "backup-manifest.json";
const encoder = new TextEncoder(), decoder = new TextDecoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value, null, 2));
const absolute = (path: string) => `${root}/${path}`;
const bookPath = (id = firstId) => `workspace/books/${id}.json`;
const statePath = (id = firstId) => `workspace/states/${id}.json`;
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "package-test", generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }
const observed: G3MemoryVault[] = [];
function memory() { const vault = new G3MemoryVault(); observed.push(vault); return vault; }
function snapshot(vault: G3MemoryVault) { return [...vault.files].map(([path, bytes]) => [path, [...bytes]]); }
afterEach(() => {
  for (const vault of observed.splice(0)) {
    expect(vault.calls.every((call) => ["read", "list"].includes(call.method))).toBe(true);
    expect(vault.calls.every((call) => call.path === root || call.path.startsWith(`${root}/`))).toBe(true);
  }
});

async function fixture(profile: BackupProfile = "full", count = 1, published = true) {
  const vault = memory(), books: BookDocumentV3[] = [];
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: timestamp,
    workspaceId, profile, dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: [] };
  vault.dirs.add(root);
  const put = (path: string, kind: BackupInventoryFile["kind"], bytes: Uint8Array) => {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) vault.dirs.add(absolute(parts.slice(0, index).join("/")));
    vault.files.set(absolute(path), bytes.slice());
    if (!manifest.files.some((file) => file.path === path)) manifest.files.push({ path, kind, bytes: 0, sha256: "0".repeat(64) });
  };
  const source = encoder.encode("Synthetic EPUB bytes. Not parsed or executed. 中文\r\n");
  const sha256 = await hash(source);
  for (const [index, id] of [firstId, secondId].slice(0, count).entries()) {
    const book: BookDocumentV3 = {
      kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 3,
      metadata: { title: "Same title", authors: ["Writer"], format: "epub" },
      source: { path: `library/book-${index}.epub`, sha256, byteSize: source.length },
      note: { path: `notes/book-${index}.md`, format: "reading-notes-v3" }, annotations: [],
      createdAt: timestamp, updatedAt: timestamp,
    };
    expect(validateBookDocumentV3(book).ok).toBe(true);
    books.push(book);
    put(book.note.path, "note", encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${id}\r\n---\r\n\r\n# 自由区\r\nKeep ﻿ BOM here, é and é unchanged.\r\n`));
    if (profile !== "knowledge") {
      put(bookPath(id), "workspace", raw(book));
      put(statePath(id), "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 1 }));
    }
    if (profile === "full") put(book.source.path, "source", source);
  }
  if (profile !== "knowledge") put("workspace/workspace.json", "marker", raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId, createdAt: timestamp }));
  async function refresh() {
    for (const file of manifest.files) {
      const bytes = vault.files.get(absolute(file.path));
      if (bytes) { file.bytes = bytes.length; file.sha256 = await hash(bytes); }
    }
    if (published) vault.files.set(absolute(manifestPath), raw(manifest));
  }
  const save = (book = books[0]) => { expect(validateBookDocumentV3(book).ok).toBe(true); vault.files.set(absolute(bookPath(book.bookId)), raw(book)); };
  const remove = (path: string) => { vault.files.delete(absolute(path)); manifest.files = manifest.files.filter((file) => file.path !== path); };
  const verify = (ctx = context()) => verifyBackupPackage(vault, root, ctx);
  await refresh();
  return { vault, manifest, books, put, refresh, save, remove, verify };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function addUnit(f: Fixture, withNote = true) {
  const patched = await patchSemanticBookNoteV3(null, firstId, workspaceId, { bookId: firstId, annotationId,
    precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp,
      excerpt: "quote 中文", ...(withNote ? { noteMarkdown: "Original user note\r\n[[双链]]\n" } : {}), eol: "\r\n" } });
  if (!patched.ok) throw new Error(patched.reason);
  const bytes = new Uint8Array([...patched.value.bytes, ...encoder.encode("\r\n# Free\r\n﻿ é é\r\n````text\r\nuntouched\r\n````\r\n")]);
  f.vault.files.set(absolute(f.books[0].note.path), bytes);
  f.books[0].annotations = [{ annotationId, type: "highlight", color: "yellow",
    locator: { kind: "epub-text", href: "chapter.xhtml", range: { start: 0, end: 8 }, quote: { exact: "quote 中文" } },
    sectionPath: ["Chapter"], excerpt: "quote 中文", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp }];
  if (f.manifest.profile !== "knowledge") f.save();
  await f.refresh();
  return patched.value.receipt.entryHash!;
}
function diagnostics(result: Result<unknown>): string[] {
  if (result.ok) throw new Error("expected rejection");
  const detail = result.error.cause as { issues?: { rule: string }[] } | undefined;
  return detail?.issues?.map((issue) => issue.rule) ?? [];
}

describe("backup progress and readable namespace", () => {
  it("keeps the frozen content digest independent of equivalent manifest whitespace", async () => {
    const f = await fixture("full", 2);
    const original = value(await f.verify());
    expect(original.inventory.observationDigest).toMatchInlineSnapshot(`"21463974bbb001405c83275bad87894162732895dfb39288b79fe89ba9bf23cd"`);
    f.vault.files.set(absolute(manifestPath), encoder.encode(JSON.stringify(f.manifest)));
    const compact = value(await f.verify());
    expect(compact.manifestSha256).not.toBe(original.manifestSha256);
    expect(compact.inventory.observationDigest).toBe(original.inventory.observationDigest);
    expect(compact.inventory.files).toEqual(original.inventory.files);
  });

  it("verifies a new timestamp-named package independently of its legacy root and active workspace", async () => {
    const f = await fixture(), fresh = new G3MemoryVault(), destination = backupRootName(backupId, timestamp)!;
    for (const path of f.vault.dirs) fresh.dirs.add(path.replace(root, destination));
    for (const [path, bytes] of f.vault.files) fresh.files.set(path.replace(root, destination), bytes.slice());
    expect(await verifyBackupPackage(fresh, destination, context())).toMatchObject({ ok: true, value: { root: destination, manifest: f.manifest } });
    expect(fresh.calls.every(call => call.path === destination || call.path.startsWith(`${destination}/`))).toBe(true);
  });

  it("reports both real verification passes without exposing authority or trusting an observer", async () => {
    const f = await fixture(), progress: BackupProgress[] = [], frozen: boolean[] = [];
    const result = await verifyBackupPackage(f.vault, root, context(), item => {
      progress.push({ ...item }); frozen.push(Object.isFrozen(item));
      item.completed = 999; // Frozen event mutation throws; optional observation cannot affect I/O.
    });
    expect(result.ok).toBe(true);
    const checks = progress.filter(item => item.phase === "verifying"), total = f.manifest.files.length * 2;
    expect(checks.map(item => item.completed)).toEqual(Array.from({ length: total + 1 }, (_, i) => i));
    expect(checks.at(-1)).toMatchObject({ total, completed: total, bytes: f.manifest.files.reduce((sum, file) => sum + file.bytes, 0) * 2 });
    expect(frozen.every(Boolean)).toBe(true);
    expect(progress.every(item => Object.keys(item).every(key => ["phase", "completed", "total", "bytes", "totalBytes"].includes(key)))).toBe(true);
  });

  it("does not report a corrupted member as completed", async () => {
    const f = await fixture(), progress: BackupProgress[] = [];
    f.vault.files.set(absolute(f.manifest.files[0].path), encoder.encode("corrupt"));
    expect((await verifyBackupPackage(f.vault, root, context(), item => progress.push({ ...item }))).ok).toBe(false);
    const counts = progress.filter(item => item.phase === "verifying");
    expect(counts.at(-1)?.completed).toBeLessThan(f.manifest.files.length * 2);
  });
});

describe("backup manifest exact wire validation", () => {
  it("captures/freeze-isolates valid metadata and accepts empty full with explicit sourceIncluded=true", async () => {
    const f = await fixture("full", 0), checked = validateBackupManifest(f.manifest)!;
    expect(checked).toEqual(f.manifest);
    expect(checked).not.toBe(f.manifest); expect(checked.files).not.toBe(f.manifest.files);
    f.manifest.files[0].sha256 = "b".repeat(64);
    expect(checked.files[0].sha256).not.toBe(f.manifest.files[0].sha256);
    expect(value(await f.verify()).inventory.counts.books).toBe(0);
  });

  it("accepts upper- and lowercase backup UUIDs without enforcing UUID version bits", async () => {
    const f = await fixture("knowledge");
    for (const backupId of ["abcdef12-3456-f789-0123-abcdef012345", "ABCDEF12-3456-F789-0123-ABCDEF012345"]) {
      f.manifest.backupId = backupId;
      await f.refresh();
      expect(value(await f.verify()).manifest.backupId).toBe(backupId);
    }
  });

  it("captures a knowledge manifest with null-prototype records and no workspace marker", async () => {
    const f = await fixture("knowledge");
    const original = Object.assign(Object.create(null), f.manifest, {
      files: f.manifest.files.map(file => Object.assign(Object.create(null), file)),
    });
    const captured = validateBackupManifest(original);
    expect(captured).toEqual(f.manifest);
    expect(captured?.files.map(file => file.kind)).toEqual(["note"]);
    const before = snapshot(f.vault);
    f.vault.files.delete(absolute(manifestPath));
    const unpublished = snapshot(f.vault);
    expect(value(await inspectBackupPackageContents(f.vault, root, captured!, context())).counts.books).toBe(0);
    expect(snapshot(f.vault)).toEqual(unpublished);
    expect(before).toHaveLength(unpublished.length + 1);
  });

  it.each([
    ["format", "other"], ["formatVersion", 2], ["dataModel", "ob-ebook-v4"], ["backupId", "not-a-uuid"], ["backupId", `${backupId}\n`],
    ["createdAt", "2026-02-30T00:00:00.000Z"], ["createdAt", "2026-10-26T01:00:00+01:00"],
    ["workspaceId", "../escape"], ["profile", "other"], ["sourceIncluded", false], ["scope", "library"],
  ])("rejects invalid/unknown %s=%s", async (key, bad) => {
    const f = await fixture();
    expect(validateBackupManifest({ ...f.manifest, [key]: bad })).toBeUndefined();
  });

  it("rejects accessors, inherited fields, symbols, sparse arrays and extra fields without executing getters", async () => {
    const f = await fixture(), getter = vi.fn(() => f.manifest.files);
    const accessor = Object.defineProperty({ ...f.manifest }, "files", { enumerable: true, get: getter });
    const fileGetter = Object.defineProperty({ ...f.manifest.files[0] }, "sha256", { enumerable: true, get: getter });
    const arrayGetter = Object.defineProperty([f.manifest.files[0]], "0", { enumerable: true, get: getter });
    for (const input of [null, [], {}, Object.create(f.manifest), accessor, { ...f.manifest, [Symbol("extra")]: true },
      { ...f.manifest, files: [fileGetter] }, { ...f.manifest, files: arrayGetter }, { ...f.manifest, files: new Array(2) },
      { ...f.manifest, files: Object.assign([...f.manifest.files], { extra: 1 }) },
      { ...f.manifest, files: [{ ...f.manifest.files[0], extra: 1 }] },
      new Proxy({}, { ownKeys() { throw new Error("reflection failed"); } })]) expect(validateBackupManifest(input)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["../escape.md", "/tmp/note.md", "notes/../secret.md", "notes/nested/private.md", "notes\\escape.md", "notes/C:secret.md",
    "backup-manifest.json", "workspace/import.json", `workspace/states/${firstId} 2.json`, `workspace/books/${firstId}.json.old`,
    ".obsidian/config.json", "node_modules/package.json", "dist/main.js", "workspace/tmp/file.json", "notes/file.md.tmp"])("rejects untyped/unsafe member %s", async (path) => {
    const f = await fixture("knowledge");
    f.manifest.files[0].path = path;
    expect(validateBackupManifest(f.manifest)).toBeUndefined();
  });

  it.each(["duplicate", "nfc", "case", "fold", "kind", "bytes", "hash", "marker", "profile", "self"])("rejects %s manifest members", async (mode) => {
    const f = await fixture(), file = f.manifest.files[0];
    if (mode === "duplicate") f.manifest.files.push({ ...file });
    if (["nfc", "case", "fold"].includes(mode)) {
      const pair = mode === "nfc" ? ["notes/é.md", "notes/é.md"] : mode === "fold" ? ["notes/ß.md", "notes/SS.md"] : ["notes/A.md", "notes/a.md"];
      f.manifest.files.push(...pair.map((path) => ({ ...file, path })));
    }
    if (mode === "kind") file.kind = "source";
    if (mode === "bytes") file.bytes = -1;
    if (mode === "hash") file.sha256 = "SHA256:" + file.sha256;
    if (mode === "marker") f.manifest.files = f.manifest.files.filter((item) => item.kind !== "marker");
    if (mode === "profile") { f.manifest.profile = "workspace"; f.manifest.sourceIncluded = false; }
    if (mode === "self") file.path = manifestPath;
    expect(validateBackupManifest(f.manifest)).toBeUndefined();
  });
});

describe("independent read-only backup verification", () => {
  it.each(["knowledge", "workspace", "full"] as const)("verifies %s using only package bytes, without scope claims or writes", async (profile) => {
    const f = await fixture(profile, 2); await addUnit(f);
    const before = snapshot(f.vault), report = value(await f.verify());
    expect(report).toMatchObject({ kind: "backup-verified", root, manifest: f.manifest,
      manifestSha256: await hash(f.vault.files.get(absolute(manifestPath))!), inventory: { canPackage: true, profile, workspaceId } });
    expect(report.inventory.files).toEqual([...f.manifest.files].sort((a, b) => a.path < b.path ? -1 : 1));
    expect(report.inventory.bookId).toBeUndefined(); expect("scope" in report.manifest).toBe(false);
    expect(report.inventory.counts.books).toBe(profile === "knowledge" ? 0 : 2);
    expect(report.inventory.observationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot(f.vault)).toEqual(before);
    for (const file of report.inventory.files) expect(file.sha256).toBe(await hash(f.vault.files.get(absolute(file.path))!));
  });

  it.each(["knowledge", "workspace", "full"] as const)("accepts empty %s and only profile-appropriate optional standard empty directories", async (profile) => {
    const f = await fixture(profile, 0);
    for (const path of profile === "full" ? ["library", "notes", "workspace", "workspace/books", "workspace/states"]
      : profile === "workspace" ? ["notes", "workspace/books", "workspace/states"] : ["notes"]) f.vault.dirs.add(absolute(path));
    expect(value(await f.verify()).inventory.counts).toMatchObject({ books: 0, notes: 0, sources: 0 });
    if (profile !== "full") {
      f.vault.dirs.add(absolute("library"));
      expect(diagnostics(await f.verify())).toContain("unknown-member");
      expect(f.vault.calls.some((call) => call.path === absolute("library"))).toBe(false);
    }
  });

  it("verifies a one-book subset independently of two same-title/same-SHA originals and fresh instances", async () => {
    const f = await fixture("full", 2);
    for (const path of [bookPath(secondId), statePath(secondId), f.books[1].note.path, f.books[1].source.path]) f.remove(path);
    await f.refresh();
    const fresh = memory();
    for (const dir of f.vault.dirs) fresh.dirs.add(dir);
    for (const [path, bytes] of f.vault.files) fresh.files.set(path, bytes.slice());
    const report = value(await verifyBackupPackage(fresh, root, context()));
    expect(report.inventory.counts.books).toBe(1);
    expect(report.inventory.bookId).toBeUndefined();
    expect(fresh.calls.some((call) => call.path.startsWith("ob-ebook/"))).toBe(false);
    expect(report.inventory.issues.some((item) => item.rule === "single-book-scope-not-library-protection")).toBe(false);
  });

  it("rejects arbitrary roots before any I/O", async () => {
    const f = await fixture();
    for (const path of ["ob-ebook", "ob-ebook-staging-" + backupId, "ob-ebook-backup-bad", `${root}/nested`, `../${root}`, `${root}.old`]) {
      expect(await verifyBackupPackage(f.vault, path, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect(await inspectBackupPackageContents(f.vault, path, f.manifest, context())).toMatchObject({ ok: false });
    }
    expect(f.vault.calls).toHaveLength(0);
  });

  it.each(["manifest-missing", "manifest-json", "manifest-schema", "manifest-id", "missing", "corrupt", "size", "extra", "extra-dir"])("rejects %s without repair", async (mode) => {
    const f = await fixture(), sourcePath = absolute(f.books[0].source.path);
    if (mode === "manifest-missing") f.vault.files.delete(absolute(manifestPath));
    if (mode === "manifest-json") f.vault.files.set(absolute(manifestPath), encoder.encode("{broken"));
    if (mode === "manifest-schema") f.vault.files.set(absolute(manifestPath), raw({ ...f.manifest, formatVersion: 9 }));
    if (mode === "manifest-id") f.vault.files.set(absolute(manifestPath), raw({ ...f.manifest, backupId: "not-a-uuid" }));
    if (mode === "missing") f.vault.files.delete(sourcePath);
    if (mode === "corrupt") { const source = f.vault.files.get(sourcePath)!.slice(); source[0] ^= 1; f.vault.files.set(sourcePath, source); }
    if (mode === "size") f.vault.files.set(sourcePath, encoder.encode("short"));
    if (mode === "extra") f.vault.files.set(absolute("notes/extra.md"), encoder.encode("not listed"));
    if (mode === "extra-dir") { f.vault.dirs.add(absolute("notes/private")); f.vault.files.set(absolute("notes/private/secret.md"), encoder.encode("secret")); }
    const before = snapshot(f.vault), result = await f.verify();
    expect(result.ok).toBe(false); expect(diagnostics(result).length).toBeGreaterThan(0);
    expect(f.vault.calls.some((call) => call.path.includes("notes/private/"))).toBe(false);
    expect(snapshot(f.vault)).toEqual(before);
  });

  it.each(["unknown-kind", "symlink", "duplicate", "case", "nfc", "non-direct", "traversal", "wrong-parent", "folder-file"])("rejects %s runtime listing before following it", async (mode) => {
    const f = await fixture(), list = f.vault.list.bind(f.vault);
    f.vault.list = async (path, ctx) => {
      const result = await list(path, ctx);
      if (!result.ok || path !== absolute("notes")) return result;
      let extra: VaultEntry;
      if (mode === "unknown-kind" || mode === "symlink") extra = { path: absolute("notes/evil.md"), kind: mode === "symlink" ? "symlink" : "device" } as unknown as VaultEntry;
      else if (mode === "duplicate") extra = result.value[0];
      else if (mode === "case") extra = { path: absolute("notes/BOOK-0.md"), kind: "file" };
      else if (mode === "nfc") return okResult(ctx.operationId, [...result.value, { path: absolute("notes/é.md"), kind: "file" }, { path: absolute("notes/é.md"), kind: "file" }]);
      else if (mode === "non-direct") extra = { path: absolute("notes/nested/evil.md"), kind: "file" };
      else if (mode === "traversal") extra = { path: absolute("notes/../evil.md"), kind: "file" };
      else if (mode === "wrong-parent") extra = { path: "ob-ebook/notes/evil.md", kind: "file" };
      else return okResult(ctx.operationId, [{ ...result.value[0], kind: "folder" }]);
      return okResult(ctx.operationId, [...result.value, extra]);
    };
    expect((await f.verify()).ok).toBe(false);
    expect(f.vault.calls.some((call) => call.path.includes("evil.md"))).toBe(false);
    expect(f.vault.calls.filter((call) => call.method === "read").map((call) => call.path)).toEqual([absolute(manifestPath)]);
  });

  it.each(["marker", "book-id", "state-id", "schema", "json", "note-header", "note-grammar", "backlink"])("rejects %s semantic evidence even when raw manifest hashes match", async (mode) => {
    const f = await fixture();
    if (["note-grammar", "backlink"].includes(mode)) await addUnit(f);
    if (mode === "marker") f.vault.files.set(absolute("workspace/workspace.json"), raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "foreign", createdAt: timestamp }));
    if (mode === "book-id") f.vault.files.set(absolute(bookPath()), raw({ ...f.books[0], bookId: secondId }));
    if (mode === "state-id") f.vault.files.set(absolute(statePath()), raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: secondId, revision: 1 }));
    if (mode === "schema") f.vault.files.set(absolute(bookPath()), raw({ ...f.books[0], schemaVersion: 99 }));
    if (mode === "json") f.vault.files.set(absolute(bookPath()), encoder.encode("{broken"));
    const notePath = absolute(f.books[0].note.path);
    if (mode === "note-header") f.vault.files.set(notePath, encoder.encode("---\nkind: unknown\n---\n"));
    if (mode === "note-grammar") f.vault.files.set(notePath, encoder.encode(decoder.decode(f.vault.files.get(notePath)).replace("> quote 中文", "unknown structure")));
    if (mode === "backlink") f.vault.files.set(notePath, encoder.encode(decoder.decode(f.vault.files.get(notePath)).replace(`workspace=${workspaceId}`, "workspace=foreign")));
    await f.refresh(); const before = snapshot(f.vault), result = await f.verify();
    expect(diagnostics(result)).toContain(({ marker: "workspace-identity-mismatch", "book-id": "identity-mismatch", "state-id": "identity-mismatch",
      schema: "invalid-document", json: "invalid-json", "note-header": "invalid-note-identity", "note-grammar": "invalid-note", backlink: "invalid-note" })[mode]);
    expect(snapshot(f.vault)).toEqual(before);
  });

  it.each(["workspace", "full"] as const)("uses %s relationship source-missing eligibility, not sourceIncluded inference", async (profile) => {
    const f = await fixture(profile);
    if (profile === "full") { f.remove(f.books[0].source.path); await f.refresh(); }
    const result = await f.verify();
    if (profile === "workspace") expect(value(result).inventory.issues).toContainEqual(expect.objectContaining({ rule: "source-missing", severity: "warning" }));
    else expect(diagnostics(result)).toContain("source-missing");
    const knowledge = await fixture("knowledge");
    expect(value(await knowledge.verify()).inventory.canPackage).toBe(true);
  });

  it("rejects changed bound source, missing required state/note and duplicate owners", async () => {
    for (const mode of ["source", "state", "note", "note-owner", "source-owner", "note-identity"]) {
      const f = await fixture("full", 2); await addUnit(f);
      if (mode === "source") f.vault.files.set(absolute(f.books[0].source.path), encoder.encode("new source; manifest rehashed, binding unchanged"));
      if (mode === "state") f.remove(statePath());
      if (mode === "note") f.remove(f.books[0].note.path);
      if (mode === "note-owner") { f.books[1].note.path = f.books[0].note.path; f.save(f.books[1]); }
      if (mode === "source-owner") { f.books[1].source.path = f.books[0].source.path; f.save(f.books[1]); }
      if (mode === "note-identity") f.vault.files.set(absolute(f.books[1].note.path), f.vault.files.get(absolute(f.books[0].note.path))!.slice());
      await f.refresh(); const result = await f.verify();
      expect(diagnostics(result)).toContain(({ source: "source-changed", state: "state-missing", note: "note-missing", "note-owner": "duplicate-note-ownership", "source-owner": "duplicate-source-ownership", "note-identity": "duplicate-note-identity" })[mode]);
    }
  });

  it.each(["knowledge", "workspace", "full"] as const)("rejects duplicate annotation markers without dropping or repairing raw bytes (%s)", async (profile) => {
    const f = await fixture(profile); await addUnit(f, false);
    const path = absolute(f.books[0].note.path), original = f.vault.files.get(path)!;
    const parsed = await parseSemanticBookNoteV3(original, firstId, workspaceId);
    if (!parsed.ok) throw new Error(parsed.reason);
    const unit = parsed.value.units[0];
    const duplicated = new Uint8Array([...original, ...original.subarray(unit.start, unit.end)]);
    const checked = await parseSemanticBookNoteV3(duplicated, firstId, workspaceId);
    expect(checked).toMatchObject({ ok: false, reason: "nested or duplicate annotation marker" });
    f.vault.files.set(path, duplicated); await f.refresh(); const before = snapshot(f.vault);
    const result = await f.verify();
    expect(diagnostics(result)).toContain("invalid-note");
    expect(snapshot(f.vault)).toEqual(before);
  });

  it("retains orphan, pending, detached, finalized and delete evidence as warnings without reconciliation", async () => {
    const f = await fixture(), entryHash = await addUnit(f), book = f.books[0];
    book.annotations = [...book.annotations, { ...book.annotations[0], annotationId: "pending-annotation", projectionState: "pending" },
      { ...book.annotations[0], annotationId: secondId, projectionState: "detached" }];
    book.tombstones = [{ annotationId, status: "pending", expectedEntryHash: entryHash, createdAt: timestamp },
      { annotationId: "finalized", status: "finalized", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp, finalizedAt: timestamp }];
    f.save(); await f.refresh(); const before = snapshot(f.vault), report = value(await f.verify());
    expect(report.inventory.counts).toMatchObject({ pendingAnnotations: 1, pendingDeletions: 1, finalizedDeletions: 1 });
    expect(report.inventory.issues.map((item) => item.rule)).toEqual(expect.arrayContaining(["pending-annotation", "detached-annotation", "pending-deletion", "finalized-deletion"]));
    expect(snapshot(f.vault)).toEqual(before);
    f.remove(bookPath()); await f.refresh();
    expect(value(await f.verify()).inventory.issues.map((item) => item.rule)).toEqual(expect.arrayContaining(["orphan-note", "orphan-unit", "orphan-state", "orphan-source"]));
  });

  it("blocks conflicting deletion proof in technical profiles while knowledge only validates included note bytes", async () => {
    const f = await fixture(); await addUnit(f);
    f.books[0].tombstones = [{ annotationId, status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp }];
    f.save(); await f.refresh(); expect(diagnostics(await f.verify())).toContain("deletion-conflict");
    const knowledge = await fixture("knowledge"); await addUnit(knowledge);
    expect(value(await knowledge.verify()).inventory.canPackage).toBe(true);
    knowledge.put("notes/another.md", "note", knowledge.vault.files.get(absolute(knowledge.books[0].note.path))!); await knowledge.refresh();
    expect(diagnostics(await knowledge.verify())).toContain("duplicate-note-identity");
  });

  it.each(["member", "member-in-place", "manifest", "manifest-whitespace", "listing", "directory-disappears"])("rejects concurrent %s change", async (mode) => {
    const f = await fixture(); let count = 0;
    f.vault.aliasReads = mode === "member-in-place";
    f.vault.hook = (call, phase) => {
      if (phase !== "after" || call.method !== "read" || call.path !== absolute(f.books[0].source.path) || ++count !== 1) return;
      if (mode === "member") f.vault.files.set(call.path, encoder.encode("interrupted replacement"));
      if (mode === "member-in-place") f.vault.files.get(call.path)![0] ^= 1;
      if (mode === "manifest") f.vault.files.set(absolute(manifestPath), raw({ ...f.manifest, createdAt: "2026-10-26T01:00:00.000Z" }));
      if (mode === "manifest-whitespace") f.vault.files.set(absolute(manifestPath), encoder.encode(JSON.stringify(f.manifest)));
      if (mode === "listing") f.vault.files.set(absolute("notes/arrived.md"), encoder.encode("arrival"));
      if (mode === "directory-disappears") f.vault.dirs.delete(absolute("notes"));
    };
    expect((await f.verify()).ok).toBe(false);
  });

  it.each(["abort-before", "abort-read", "abort-list", "io", "throw", "missing-read"])("returns Result failure for %s and never mutates", async (mode) => {
    const f = await fixture(), controller = new AbortController();
    if (mode === "abort-before") controller.abort();
    f.vault.hook = (call, phase) => {
      if (mode === "abort-read" && call.method === "read" && phase === "after") controller.abort();
      if (mode === "abort-list" && call.method === "list" && phase === "after") controller.abort();
      if (phase === "before" && call.path === absolute(f.books[0].source.path)) {
        if (mode === "io") return createDomainError("failed", { message: "read denied" });
        if (mode === "throw") throw new Error("provider interrupted");
        if (mode === "missing-read") return createDomainError("missing");
      }
    };
    expect(await f.verify(context(controller.signal))).toMatchObject({ ok: false, error: { code: mode.startsWith("abort") ? "cancelled" : mode === "missing-read" ? "missing" : "failed" } });
    if (mode === "abort-before") expect(f.vault.calls).toHaveLength(0);
  });

  it("runs sequential member reads and hashes without overlapping library reads", async () => {
    const f = await fixture("full", 2), read = f.vault.read.bind(f.vault); let active = 0, maximum = 0;
    f.vault.read = async (path, ctx) => { active++; maximum = Math.max(maximum, active); try { await Promise.resolve(); return await read(path, ctx); } finally { active--; } };
    const first = value(await f.verify()), second = value(await f.verify());
    expect(maximum).toBe(1); expect(first.inventory.observationDigest).toBe(second.inventory.observationDigest);
    for (const file of f.manifest.files) expect(f.vault.calls.filter((call) => call.method === "read" && call.path === absolute(file.path))).toHaveLength(4);
    expect(f.vault.calls.filter((call) => call.method === "read" && call.path === absolute(manifestPath))).toHaveLength(4);
  });
});

describe("pre-publication independent contents inspection", () => {
  it.each(["knowledge", "workspace", "full"] as const)("verifies %s before manifest exists, then standalone re-reads disk", async (profile) => {
    const f = await fixture(profile, 1, false), before = snapshot(f.vault);
    expect(value(await inspectBackupPackageContents(f.vault, root, f.manifest, context())).canPackage).toBe(true);
    expect(snapshot(f.vault)).toEqual(before);
    expect(f.vault.calls.some((call) => call.path === absolute(manifestPath))).toBe(false);
    f.vault.files.set(absolute(manifestPath), raw(f.manifest));
    expect((await f.verify()).ok).toBe(true);
    f.vault.files.set(absolute(f.books[0].note.path), encoder.encode("damaged after precheck"));
    expect((await f.verify()).ok).toBe(false);
  });

  it("rejects pre-existing/arriving manifest, provided invalid manifest and corruption without publication", async () => {
    const f = await fixture();
    expect(diagnostics(await inspectBackupPackageContents(f.vault, root, f.manifest, context()))).toContain("manifest-already-present");
    f.vault.files.delete(absolute(manifestPath));
    expect(diagnostics(await inspectBackupPackageContents(f.vault, root, { ...f.manifest, formatVersion: 9 } as unknown as BackupManifest, context()))).toContain("invalid-manifest");
    let once = false;
    f.vault.hook = (call, phase) => { if (!once && phase === "after" && call.method === "read") { once = true; f.vault.files.set(absolute(manifestPath), raw(f.manifest)); } };
    expect((await inspectBackupPackageContents(f.vault, root, f.manifest, context())).ok).toBe(false);
  });

  it("captures provided manifest/context before yielding, rejecting mutation as new authority", async () => {
    const f = await fixture("full", 1, false), ctx = context();
    const pending = inspectBackupPackageContents(f.vault, root, f.manifest, ctx);
    f.manifest.files[0].sha256 = "b".repeat(64); f.manifest.workspaceId = "foreign"; ctx.operationId = "mutated-operation";
    const report = value(await pending);
    expect(report.workspaceId).toBe(workspaceId);
    expect(report.files[0].sha256).not.toBe("b".repeat(64));
  });

  it("propagates list I/O Result errors rather than treating an empty/absent tree as valid", async () => {
    const f = await fixture("knowledge", 0, false);
    f.vault.list = async (_path, ctx) => errorResult(ctx.operationId, createDomainError("failed", { message: "permission" }));
    expect(await inspectBackupPackageContents(f.vault, root, f.manifest, context())).toMatchObject({ ok: false, error: { code: "failed" } });
  });
});
