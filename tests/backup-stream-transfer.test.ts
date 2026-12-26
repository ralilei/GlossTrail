// @vitest-environment node
import { describe, expect, it } from "vitest";
// @ts-ignore Vitest runs on Node; this project does not include Node ambient types.
import { mkdtemp, open, rm } from "node:fs/promises";
// @ts-ignore Node-only disposable fixtures.
import { tmpdir } from "node:os";
// @ts-ignore Node-only disposable fixtures.
import { join } from "node:path";
import type { PublicationService } from "../src/data/publication-contracts";
import { BACKUP_STREAM_LIMITS, exportBackupArchiveToTarget, importBackupArchiveSource, openRangeArchive, saveBackupArchive } from "../src/data/backup-transfer";
import type { BackupProgress } from "../src/data/backup-progress";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupArchiveSource, BackupArchiveTarget } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { V3_DIRECTORIES } from "../src/data/v3-paths";
import { READING_STATS_ARTIFACT_PATH } from "../src/data/reading-stats-artifact";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const enc = new TextEncoder();
const raw = (x: unknown) => enc.encode(JSON.stringify(x));
const time = "2026-11-02T00:00:00.000Z", backupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ctx = (signal = new AbortController().signal): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal });
function value<T>(r: Result<T>): T { if (!r.ok) throw new Error(JSON.stringify(r.error)); return r.value; }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function hash(b: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map(byte => byte.toString(16).padStart(2, "0")).join(""); }
async function fixture(big = false, bookCount = big ? 3 : 1) {
  const vault = new G3MemoryVault();
  for (const path of ["ob-ebook", ...V3_DIRECTORIES.map(d => `ob-ebook/${d}`)]) vault.dirs.add(path);
  vault.files.set("ob-ebook/workspace/workspace.json", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "stream-workspace", createdAt: time }));
  // STORE output makes this a genuine >64MiB wire without retaining a whole ZIP buffer.
  const source = new Uint8Array(big ? 23 * 1024 * 1024 : 43);
  for (let i = 0; i < source.length; i++) source[i] = (i * 31 + (i >>> 16)) & 255;
  const digest = await hash(source);
  for (let i = 0; i < bookCount; i++) {
    const id = `12345678-1234-4234-8234-123456789ab${i}`;
    vault.files.set(`ob-ebook/library/${i}.epub`, source);
    vault.files.set(`ob-ebook/notes/${i}.md`, enc.encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${id}\n---\n\n# 原字节\r\né é\n`));
    vault.files.set(`ob-ebook/workspace/books/${id}.json`, raw({ kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 1,
      metadata: { title: `Book ${i}`, authors: [], format: "epub" }, source: { path: `library/${i}.epub`, sha256: digest, byteSize: source.length },
      note: { path: `notes/${i}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: time, updatedAt: time }));
    vault.files.set(`ob-ebook/workspace/states/${id}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 1 }));
  }
  const store = new V3WorkspaceStore(vault);
  const service = createV3ReaderDataService({ vaultAdapter: vault, workspaceStore: store,
    publicationService: {} as PublicationService, newBackupId: () => backupId, now: () => time });
  value(await service.initialize(ctx())); vault.calls.length = 0;
  return { vault, store, service, dependencies: { vault, inspect: store.inspectBackup.bind(store), newBackupId: () => backupId, now: () => time } };
}
async function targetFixture() {
  const dir = await mkdtemp(join(tmpdir(), "ob-ebook-stream-")), path = join(dir, "selected.zip");
  let writer = await open(path, "wx"), written = 0, aborted = 0, maxWrite = 0, maxRead = 0;
  const source: BackupArchiveSource = { get size() { return written; }, async read(offset, length, context) {
    maxRead = Math.max(maxRead, length); const f = await open(path, "r");
    try { const bytes = new Uint8Array(length); const result = await f.read(bytes, 0, length, offset); return okResult(context.operationId, bytes.subarray(0, result.bytesRead)); }
    finally { await f.close(); }
  } };
  const target: BackupArchiveTarget = {
    async write(chunk, context) { maxWrite = Math.max(maxWrite, chunk.length); let at = 0;
      while (at < chunk.length) { const n = await writer.write(chunk, at, chunk.length - at); at += n.bytesWritten; }
      written += chunk.length; return okResult(context.operationId, undefined); },
    async close(context) { await writer.sync(); await writer.close(); return okResult(context.operationId, source); },
    async abort() { aborted++; await writer.close().catch(() => {}); },
  };
  return { target, source, path, stats: () => ({ written, aborted, maxWrite, maxRead }), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe("bounded external backup ZIP", () => {
  it("writes >64MiB directly, range-imports into a fresh Vault, preserves identities and all raw assets", async () => {
    const f = await fixture(true), t = await targetFixture();
    try {
      const saved = value(await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx()));
      expect(saved.byteLength).toBeGreaterThan(64 * 1024 * 1024);
      expect(saved.manifest).toMatchObject({ backupId, profile: "full", workspaceId: "stream-workspace" });
      expect([...f.vault.dirs].every(p => p === "ob-ebook" || p.startsWith("ob-ebook/"))).toBe(true);
      expect(f.vault.calls.some(c => ["create", "mkdir", "write", "delete", "rename"].includes(c.method))).toBe(false);
      const fresh = new G3MemoryVault(), imported = value(await importBackupArchiveSource({ vault: fresh,
        newImportId: () => "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }, t.source, ctx()));
      expect(imported.manifest).toEqual(saved.manifest); expect(imported.inventory.counts.books).toBe(3);
      for (const file of saved.manifest.files) {
        const actual = fresh.files.get(`${imported.root}/${file.path}`)!;
        expect(actual.length).toBe(file.bytes); expect(await hash(actual)).toBe(file.sha256);
        const original = f.vault.files.get(`ob-ebook/${file.path}`)!;
        expect(actual.every((byte, index) => byte === original[index])).toBe(true);
      }
      expect(t.stats()).toMatchObject({ aborted: 0 });
      expect(t.stats().maxRead).toBeLessThanOrEqual(1024 * 1024); expect(t.stats().maxWrite).toBeLessThanOrEqual(1024 * 1024);
      // The user's retained-directory failure site can explicitly retry with the same bounded writer.
      const retry = await targetFixture(), offset = fresh.calls.length;
      try {
        const retried = value(await exportBackupArchiveToTarget(fresh, imported.root, retry.target, ctx()));
        expect(retried.byteLength).toBe(saved.byteLength); expect(retried.manifestSha256).toBe(saved.manifestSha256);
        expect(retried.sourceRoot).toBe(imported.root);
        expect(retried.sourceRoot).not.toContain(backupId.slice(0, 8));
        expect(saved.sourceRoot).toBeUndefined();
        expect(fresh.calls.slice(offset).every(c => ["read", "list"].includes(c.method))).toBe(true);
        expect(retry.stats().maxWrite).toBeLessThanOrEqual(1024 * 1024);
      } finally { await retry.cleanup(); }
    } finally { await t.cleanup(); }
  }, 120000);

  it.each(["knowledge", "workspace", "full"] as const)("saves %s without creating a Vault backup", async profile => {
    const f = await fixture(), t = await targetFixture();
    try { const saved = value(await saveBackupArchive(f.dependencies, { profile }, t.target, ctx()));
      expect(saved.manifest.profile).toBe(profile); expect(saved.inventory.canPackage).toBe(true);
      expect(f.vault.calls.some(c => ["create", "mkdir", "delete", "write", "rename"].includes(c.method))).toBe(false);
    } finally { await t.cleanup(); }
  });

  it("reports confirmed payload bytes without counting ZIP headers as copied files", async () => {
    const f = await fixture(), t = await targetFixture();
    try {
      const copying: BackupProgress[] = [];
      const saved = value(await saveBackupArchive(f.dependencies, { profile: "full" }, t.target, ctx(), progress => {
        if (progress.phase === "copying") copying.push(progress);
      }));
      const archive = await openRangeArchive(t.source, ctx());
      const sizes = [0, ...saved.manifest.files.map(file => file.bytes), archive.manifestBytes.length];
      const total = sizes.length - 1;
      let bytes = 0;
      expect(copying).toEqual(sizes.map((size, completed) => ({ phase: "copying", completed, total, bytes: bytes += size })));
      expect(saved.byteLength).toBeGreaterThan(bytes);
    } finally { await t.cleanup(); }
  });

  it.each(["whole", "one", "knowledge"] as const)("round-trips %s scope without confusing shared statistics with per-book assets", async scope => {
    const f = await fixture(false, 2), target = await targetFixture();
    const id = "12345678-1234-4234-8234-123456789ab0";
    const relative = `${READING_STATS_ARTIFACT_PATH}/auto-v1/epoch-3-lane.json`;
    const frame = raw({ workspaceId: "stream-workspace", format: "ob-ebook-stats-v1",
      payload: { groupId: "auto-v1", deviceId: "lane", sourceId: "source", epoch: 3 } });
    for (const path of ["workspace/artifacts", READING_STATS_ARTIFACT_PATH, `${READING_STATS_ARTIFACT_PATH}/auto-v1`]) f.vault.dirs.add(`ob-ebook/${path}`);
    f.vault.files.set(`ob-ebook/${relative}`, frame);
    try {
      const request = scope === "knowledge" ? { profile: "knowledge" as const } : { profile: "full" as const, ...(scope === "one" ? { bookId: id } : {}) };
      const saved = value(await f.service.saveBackupArchive!(request, target.target, ctx()));
      const receiver = new G3MemoryVault();
      const imported = value(await importBackupArchiveSource({ vault: receiver }, target.source, ctx()));
      expect(imported.manifest).toEqual(saved.manifest);
      expect(imported.manifest.files.filter(file => file.kind === "reading-stats").map(file => file.path)).toEqual(scope === "whole" ? [relative] : []);
      expect(receiver.files.get(`${imported.root}/${relative}`)).toEqual(scope === "whole" ? frame : undefined);
      expect(imported.inventory.counts).toMatchObject({ books: scope === "knowledge" ? 0 : scope === "one" ? 1 : 2, notes: scope === "one" ? 1 : 2 });
      if (scope === "one") expect(imported.manifest.files.filter(file => file.kind === "workspace").map(file => file.path)).toEqual([`workspace/books/${id}.json`]);
      if (scope === "knowledge") expect(imported.manifest.files.every(file => file.kind === "note")).toBe(true);
    } finally { await target.cleanup(); f.service.dispose?.(); }
  });

  it("uses the same managed scope for a new directory and direct ZIP, not loose EPUBs with the same bytes", async () => {
    const f = await fixture(), t = await targetFixture(), path = "ob-ebook/library/loose.epub";
    const loose = f.vault.files.get("ob-ebook/library/0.epub")!.slice();
    f.vault.files.set(path, loose);
    try {
      const directory = value(await f.service.createBackup!({ profile: "full" }, ctx()));
      const saved = value(await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx()));
      expect(saved.manifest).toEqual(directory.manifest);
      expect(saved.manifestSha256).toBe(directory.manifestSha256);
      expect(saved.manifest.files.filter(file => file.kind === "source").map(file => file.path)).toEqual(["library/0.epub"]);
      expect(f.vault.files.has(`${directory.root}/library/loose.epub`)).toBe(false);
      expect(f.vault.files.get(path)).toEqual(loose);
    } finally { await t.cleanup(); }
  });

  it("rejects a changed manifest before reading any archive member or writing to the dismissible destination", async () => {
    const f = await fixture(), t = await targetFixture();
    try {
      const backup = value(await f.service.createBackup!({ profile: "workspace" }, ctx()));
      const path = backup.root + "/backup-manifest.json";
      const manifest = f.vault.files.get(path)!;
      f.vault.files.set(path, enc.encode(new TextDecoder().decode(manifest) + " "));
      const previous = f.vault.calls.length;
      const result = await exportBackupArchiveToTarget(f.vault, backup.root, t.target, ctx(), undefined, backup.manifestSha256);
      expect(result).toMatchObject({ ok: false, error: { code: "stale", cause: { kind: "backup-preview-changed" } } });
      expect(f.vault.calls.slice(previous)).toMatchObject([{ method: "read", path }]);
      expect(t.stats()).toMatchObject({ written: 0, aborted: 1 });
    } finally { await t.cleanup(); }
  });

  it("binds a live single-book receipt to the request without inventing scope in historical manifests", async () => {
    const f = await fixture(false, 2), t = await targetFixture(), historical = await targetFixture();
    const bookId = "12345678-1234-4234-8234-123456789ab1";
    try {
      const saved = value(await f.service.saveBackupArchive!({ profile: "full", bookId }, t.target, ctx()));
      expect(saved.bookId).toBe(bookId); expect(saved.inventory.bookId).toBeUndefined(); expect(saved.sourceRoot).toBeUndefined();
      expect(saved.inventory.counts.books).toBe(1);
      expect(saved.manifest.files.filter(file => file.kind === "workspace").map(file => file.path)).toEqual([`workspace/books/${bookId}.json`]);
      const directory = value(await f.service.createBackup!({ profile: "full", bookId }, ctx()));
      const retried = value(await exportBackupArchiveToTarget(f.vault, directory.root, historical.target, ctx()));
      expect(retried.bookId).toBeUndefined(); expect(retried.sourceRoot).toBe(directory.root);
      expect(retried.manifestSha256).toBe(directory.manifestSha256);
    } finally { await t.cleanup(); await historical.cleanup(); }
  });

  it("retains a matching pre-copy missing-source inventory and supports only an explicit workspace retry", async () => {
    const f = await fixture(), t = await targetFixture(), retry = await targetFixture();
    f.vault.files.delete("ob-ebook/library/0.epub");
    try {
      const blocked = await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx());
      expect(blocked).toMatchObject({ ok: false, error: { code: "security-rejected", cause: { inventory: { profile: "full", canPackage: false,
        issues: expect.arrayContaining([expect.objectContaining({ rule: "source-missing", severity: "error" })]) } } } });
      expect(t.stats()).toMatchObject({ written: 0, aborted: 1 });
      expect(f.vault.calls.some(call => ["create", "mkdir", "write", "delete", "rename"].includes(call.method))).toBe(false);
      const saved = value(await f.service.saveBackupArchive!({ profile: "workspace" }, retry.target, ctx()));
      expect(saved.manifest.profile).toBe("workspace"); expect(saved.manifest.sourceIncluded).toBe(false);
    } finally { await t.cleanup(); await retry.cleanup(); }
  });

  it.each(["profile", "scope", "false-empty", "true-errors"])("does not expose safe-fallback inventory for contradictory %s evidence", async mode => {
    const f = await fixture(), t = await targetFixture(), before = value(await f.store.inspectBackup({ profile: "full" }, ctx()));
    if (mode === "profile") before.profile = "workspace";
    if (mode === "scope") before.bookId = "another-book";
    if (mode === "false-empty") before.canPackage = false;
    if (mode === "true-errors") before.issues = [{ path: "library/0.epub", rule: "source-missing", severity: "error" }];
    try {
      const result = await saveBackupArchive({ ...f.dependencies, inspect: async (_request, context) => okResult(context.operationId, before) }, { profile: "full" }, t.target, ctx());
      expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
      if (!result.ok) expect((result.error.cause as { inventory?: unknown } | undefined)?.inventory).toBeUndefined();
      expect(t.stats()).toMatchObject({ written: 0, aborted: 1 });
    } finally { await t.cleanup(); }
  });

  it("retains a pre-write abort failure and the original source diagnosis without offering unsafe fallback", async () => {
    const f = await fixture(), t = await targetFixture(), abort = t.target.abort;
    f.vault.files.delete("ob-ebook/library/0.epub");
    t.target.abort = async () => { await abort(); throw 0; };
    try {
      expect(await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx())).toMatchObject({ ok: false, error: {
        code: "security-rejected", message: "backup range is not eligible for packaging", cause: {
          kind: "backup-archive-target-abort-failed", abortError: 0,
          error: { code: "security-rejected", cause: { inventory: { profile: "full", canPackage: false } } },
        },
      } });
      expect(t.stats()).toMatchObject({ written: 0, aborted: 1 });
    } finally { await t.cleanup(); }
  });

  it("never exposes a late blocker as a direct pre-copy fallback inventory", async () => {
    const f = await fixture(), t = await targetFixture(), before = value(await f.store.inspectBackup({ profile: "full" }, ctx()));
    let inspections = 0;
    try {
      const result = await saveBackupArchive({ ...f.dependencies, inspect: async (_request, context) => okResult(context.operationId, ++inspections === 1 ? before : {
        ...before, canPackage: false, issues: [{ path: "library/0.epub", rule: "source-missing", severity: "error" }],
      }) }, { profile: "full" }, t.target, ctx());
      expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "backup-archive-unconfirmed", error: { code: "conflict" } } } });
      if (!result.ok) expect((result.error.cause as { inventory?: unknown }).inventory).toBeUndefined();
      expect(t.stats().written).toBeGreaterThan(0); expect(t.stats().aborted).toBe(1);
    } finally { await t.cleanup(); }
  });

  it.each(["write", "close", "read"] as const)("does not report success on external %s failure", async phase => {
    const f = await fixture(), t = await targetFixture();
    if (phase === "read") t.source.read = async (_a, _b, c) => errorResult(c.operationId, createDomainError("failed"));
    else t.target[phase] = async (...args: any[]) => errorResult(args.at(-1).operationId, createDomainError("failed"));
    try { expect((await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx())).ok).toBe(false); expect(t.stats().aborted).toBe(1); }
    finally { await t.cleanup(); }
  });

  it("aborts a cancelled writer and rejects a source changed while writing", async () => {
    for (const mode of ["cancel", "change"]) {
      const f = await fixture(), t = await targetFixture(), c = new AbortController(), write = t.target.write;
      let changed = false;
      t.target.write = async (chunk, context) => { const r = await write(chunk, context); if (!changed) { changed = true;
        if (mode === "cancel") c.abort(); else f.vault.files.set("ob-ebook/notes/0.md", enc.encode("changed externally"));
      } return r; };
      try { expect((await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx(c.signal))).ok).toBe(false); expect(t.stats().aborted).toBe(1); }
      finally { await t.cleanup(); }
    }
  });

  it("drains accepted operations, keeps later work behind the barrier and settles a cancelled write before reopening", async () => {
    const f = await fixture(), t = await targetFixture(), c = new AbortController();
    const acceptedEntered = deferred(), acceptedRelease = deferred(), writeEntered = deferred(), writeRelease = deferred();
    let held = false, laterDone = false, settled = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path.includes("workspace/books/") && phase === "before") {
        held = true; acceptedEntered.resolve(); await acceptedRelease.promise;
      }
    };
    const bookId = "12345678-1234-4234-8234-123456789ab0";
    const accepted = f.service.loadBook(bookId, ctx()); await acceptedEntered.promise;
    const original = t.target.write;
    t.target.write = async (bytes, context) => { writeEntered.resolve(); await writeRelease.promise; return original(bytes, context); };
    const saving = f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx(c.signal)).then(r => { settled = true; return r; });
    const later = f.service.loadBook(bookId, ctx()).then(r => { laterDone = true; return r; });
    try {
      expect(t.stats().written).toBe(0); expect(laterDone).toBe(false);
      acceptedRelease.resolve(); value(await accepted); await writeEntered.promise;
      expect(await f.service.createBackup!({ profile: "full" }, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
      c.abort(); await Promise.resolve();
      expect(settled).toBe(false); expect(laterDone).toBe(false);
      writeRelease.resolve(); expect(await saving).toMatchObject({ ok: false, error: { code: "partial" } });
      value(await later); expect(t.stats().aborted).toBe(1);
    } finally { acceptedRelease.resolve(); writeRelease.resolve(); await t.cleanup(); }
  });

  it.each(["cancel", "dispose", "abort-error"] as const)("settles the selected target when %s arrives before source capture", async mode => {
    const f = await fixture(), t = await targetFixture(), entered = deferred(), release = deferred(), controller = new AbortController();
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path.includes("workspace/books/") && phase === "before") {
        held = true; entered.resolve(); await release.promise;
      }
    };
    const bookId = "12345678-1234-4234-8234-123456789ab0", accepted = f.service.loadBook(bookId, ctx());
    await entered.promise;
    if (mode === "abort-error") {
      const abort = t.target.abort;
      t.target.abort = async () => { await abort(); throw new Error("external abort failed after settling"); };
    }
    const saving = f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx(controller.signal));
    try {
      if (mode === "dispose") f.service.dispose!(); else controller.abort();
      release.resolve(); value(await accepted);
      expect(await saving).toMatchObject({ ok: false, error: { code: mode === "abort-error" ? "failed" : "cancelled" } });
      expect(t.stats()).toMatchObject({ written: 0, aborted: 1 });
      expect(f.vault.calls.some(call => ["create", "mkdir", "write", "delete", "rename"].includes(call.method))).toBe(false);
      if (mode !== "dispose") value(await f.service.loadBook(bookId, ctx()));
    } finally { release.resolve(); await t.cleanup(); }
  });

  it("keeps maintenance admission closed through independent external readback", async () => {
    const f = await fixture(), t = await targetFixture(), entered = deferred(), release = deferred();
    const read = t.source.read; let first = true, laterDone = false;
    t.source.read = async (a, b, c) => { if (first) { first = false; entered.resolve(); await release.promise; } return read(a, b, c); };
    const saving = f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx()); await entered.promise;
    const later = f.service.loadBook("12345678-1234-4234-8234-123456789ab0", ctx()).then(r => { laterDone = true; return r; });
    try { await Promise.resolve(); expect(laterDone).toBe(false); release.resolve(); value(await saving); value(await later); }
    finally { release.resolve(); await t.cleanup(); }
  });

  it("rejects an archive above the transport cap without reading or allocating it", async () => {
    const fresh = new G3MemoryVault(); let reads = 0;
    expect(await importBackupArchiveSource({ vault: fresh }, { size: BACKUP_STREAM_LIMITS.maxArchiveBytes + 1,
      async read(_a, _b, c) { reads++; return okResult(c.operationId, new Uint8Array()); } }, ctx()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(reads).toBe(0); expect(fresh.calls).toHaveLength(0);
  });

  it("checks cumulative expansion and compressed-member caps in central metadata before payload reads", async () => {
    for (const mode of ["expanded", "compressed"]) {
      const count = mode === "expanded" ? 17 : 1, centralLength = count * 46;
      const bytes = new Uint8Array(1 + centralLength + 22), view = new DataView(bytes.buffer), end = 1 + centralLength;
      for (let i = 0; i < count; i++) {
        const at = 1 + i * 46; view.setUint32(at, 0x02014b50, true);
        view.setUint32(at + 24, mode === "expanded" ? BACKUP_STREAM_LIMITS.maxMemberBytes : 0, true);
        view.setUint32(at + 20, mode === "compressed" ? BACKUP_STREAM_LIMITS.maxCompressedMemberBytes + 1 : 0, true);
      }
      view.setUint32(end, 0x06054b50, true); view.setUint16(end + 8, count, true); view.setUint16(end + 10, count, true);
      view.setUint32(end + 12, centralLength, true); view.setUint32(end + 16, 1, true);
      const fresh = new G3MemoryVault(), observed: number[][] = [];
      expect(await importBackupArchiveSource({ vault: fresh }, { size: bytes.length, async read(offset, length, c) {
        observed.push([offset, length]); return okResult(c.operationId, bytes.slice(offset, offset + length));
      } }, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected", message: "ZIP member exceeds range-transfer limits" } });
      expect(observed).toEqual([[0, bytes.length], [1, centralLength]]); expect(fresh.calls).toHaveLength(0);
    }
  });

  it("rejects range truncation, false dimensions and CRC tampering without publishing a manifest", async () => {
    const f = await fixture(), t = await targetFixture();
    try {
      value(await f.service.saveBackupArchive!({ profile: "full" }, t.target, ctx()));
      for (const mode of ["truncated", "short-read", "size", "crc"]) {
        const original = t.source.read;
        const source: BackupArchiveSource = { size: t.source.size + (mode === "size" ? 3 : mode === "truncated" ? -1 : 0), async read(a, b, c) {
          const result = await original(a, b, c); if (!result.ok) return result;
          const bytes = result.value;
          if (mode === "short-read") return okResult(c.operationId, bytes.subarray(1));
          // First STORE member's content, leaving headers/declared CRC untouched.
          if (mode === "crc" && a <= 60 && a + b > 60) bytes[60 - a] ^= 1;
          return okResult(c.operationId, bytes);
        } };
        const fresh = new G3MemoryVault(); expect((await importBackupArchiveSource({ vault: fresh }, source, ctx())).ok).toBe(false);
        expect([...fresh.files.keys()].some(p => p.endsWith("/backup-manifest.json"))).toBe(false);
      }
    } finally { await t.cleanup(); }
  });
});
