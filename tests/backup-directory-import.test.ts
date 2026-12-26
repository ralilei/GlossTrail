// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importBackupDirectory, type BackupDirectoryAdapter } from "../src/data/backup-directory-import";
import { captureBackupDirectoryPath, verifyBackupPackage } from "../src/data/backup-package";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { backupRootName } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const selected = "Backups/My reading backup";
const timestamp = "2026-10-29T12:00:00.000Z";
const importId = "123e4567-e89b-42d3-a456-426614174090";
const destination = backupRootName(importId, timestamp)!;
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "directory-test", generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join(""); }
function mutations(vault: G3MemoryVault) { return vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method)); }
async function fixture() {
  const note = encoder.encode("---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: 123e4567-e89b-42d3-a456-426614174000\r\n---\r\n\r\n# 原始笔记\r\n用户内容 é\r\n");
  const manifest = encoder.encode(JSON.stringify({ format: "ob-ebook-backup", formatVersion: 1,
    backupId: "223e4567-e89b-42d3-a456-426614174090", createdAt: timestamp, workspaceId: "directory-workspace",
    profile: "knowledge", dataModel: "ob-ebook-v3", sourceIncluded: false,
    files: [{ path: "notes/book.md", kind: "note", bytes: note.length, sha256: await hash(note) }] }, null, 2));
  const files = new Map([[`${selected}/backup-manifest.json`, manifest], [`${selected}/notes/book.md`, note]]);
  const dirs = new Set([selected, `${selected}/notes`]);
  const calls: { method: string; path: string }[] = [];
  const source: BackupDirectoryAdapter = {
    async stat(path) {
      calls.push({ method: "stat", path });
      return dirs.has(path) ? { type: "folder", size: 0, ctime: 0, mtime: 0 }
        : files.has(path) ? { type: "file", size: files.get(path)!.length, ctime: 0, mtime: 0 } : null;
    },
    async list(path) {
      calls.push({ method: "list", path });
      const direct = (child: string) => child.startsWith(`${path}/`) && !child.slice(path.length + 1).includes("/");
      return { files: [...files.keys()].filter(direct), folders: [...dirs].filter(direct) };
    },
    async readBinary(path) {
      calls.push({ method: "readBinary", path });
      if (!files.has(path)) throw new Error("missing source fixture");
      return Uint8Array.from(files.get(path)!).buffer as ArrayBuffer;
    },
  };
  const vault = new G3MemoryVault();
  vault.files.set("ob-ebook/notes/live.md", encoder.encode("live asset must not change"));
  const dependencies = { vault, sourceAdapter: source, newImportId: () => importId, now: () => timestamp };
  return { note, manifest, files, dirs, calls, source, vault, dependencies };
}

describe("explicit backup folder import", () => {
  it("imports a nested, freely named folder without ZIP or managed-root renaming and preserves exact bytes", async () => {
    const f = await fixture(), original = [...f.files].map(([path, bytes]) => [path, [...bytes]]);
    const report = value(await importBackupDirectory(f.dependencies, ` ${selected}/ `, context()));
    expect(report.root).toBe(destination);
    expect(report.manifest.workspaceId).toBe("directory-workspace");
    expect(f.vault.files.get(`${destination}/notes/book.md`)).toEqual(f.note);
    expect(f.vault.files.get(`${destination}/backup-manifest.json`)).toEqual(f.manifest);
    expect(f.vault.files.get("ob-ebook/notes/live.md")).toEqual(encoder.encode("live asset must not change"));
    expect([...f.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(original);
    expect(f.calls.every(call => call.path === selected || call.path.startsWith(`${selected}/`))).toBe(true);
    expect(f.vault.calls.every(call => call.path === destination || call.path.startsWith(`${destination}/`))).toBe(true);
    expect(value(await verifyBackupPackage(f.vault, destination, context())).manifestSha256).toBe(report.manifestSha256);
  });

  it.each(["", ".", "../backup", "/tmp/backup", "C:/backup", "Backups\\copy", ".trash/copy", ".obsidian/copy", ".git/copy", "ob-ebook", "ob-ebook/notes", "Backups/ob-ebook-staging-restore-a", "ob-ebook-preservation-a"])("refuses protected or escaping source %j before I/O", async path => {
    const f = await fixture();
    expect(captureBackupDirectoryPath(path)).toBeUndefined();
    expect((await importBackupDirectory(f.dependencies, path, context())).ok).toBe(false);
    expect(f.calls).toHaveLength(0); expect(f.vault.calls).toHaveLength(0);
  });

  it("reports unknown children without reading or traversing them and creates no destination", async () => {
    const f = await fixture();
    f.dirs.add(`${selected}/unknown`);
    f.files.set(`${selected}/unknown/private.md`, encoder.encode("not authorized"));
    expect((await importBackupDirectory(f.dependencies, selected, context())).ok).toBe(false);
    expect(f.calls.some(call => call.path.includes("/unknown"))).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("rejects an adapter listing outside the exact selected directory", async () => {
    const f = await fixture();
    f.source.list = async () => ({ files: ["elsewhere/private.md"], folders: [] });
    expect((await importBackupDirectory(f.dependencies, selected, context())).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
    expect(f.calls.every(call => call.path.startsWith(`${selected}/`) || call.path === selected)).toBe(true);
  });

  it("rejects corrupt source bytes before creating a copy", async () => {
    const f = await fixture();
    f.files.set(`${selected}/notes/book.md`, encoder.encode("changed"));
    expect((await importBackupDirectory(f.dependencies, selected, context())).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it.each(["oversize-manifest", "special-kind"] as const)("rejects %s before reading bytes or creating a destination", async mode => {
    const f = await fixture(), stat = f.source.stat.bind(f.source);
    f.source.stat = async path => path.endsWith("/backup-manifest.json")
      ? { type: mode === "special-kind" ? "symlink" as any : "file", size: 2 * 1024 * 1024 + 1, ctime: 0, mtime: 0 }
      : stat(path);
    expect((await importBackupDirectory(f.dependencies, selected, context())).ok).toBe(false);
    expect(f.calls.some(call => call.method === "readBinary")).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("does not reuse an occupied destination", async () => {
    const f = await fixture();
    f.vault.dirs.add(destination);
    expect(await importBackupDirectory(f.dependencies, selected, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(f.vault)).toHaveLength(0);
  });

  it("retains a partial copy if the source changes during copying without publishing a manifest", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path.endsWith("/notes/book.md")) f.files.set(`${selected}/notes/book.md`, encoder.encode("source changed outside the importer"));
    };
    expect(await importBackupDirectory(f.dependencies, selected, context())).toMatchObject({ ok: false, error: { code: "partial", cause: { root: destination } } });
    expect(f.vault.files.get(`${destination}/notes/book.md`)).toEqual(f.note);
    expect(f.vault.files.has(`${destination}/backup-manifest.json`)).toBe(false);
    expect(f.vault.calls.some(call => ["delete", "rename", "write", "cleanup"].includes(call.method))).toBe(false);
  });

  it.each(["error", "abort"] as const)("settles a manifest dispatch after late %s without replaying", async mode => {
    const f = await fixture(), controller = new AbortController();
    f.vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path.endsWith("/backup-manifest.json")) {
        if (mode === "abort") controller.abort();
        else return createDomainError("failed", { message: "late host error after create" });
      }
    };
    expect((await importBackupDirectory(f.dependencies, selected, context(controller.signal))).ok).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.endsWith("/backup-manifest.json"))).toHaveLength(1);
    expect(f.vault.files.get(`${destination}/backup-manifest.json`)).toEqual(f.manifest);
  });

  it("rejects pre-cancelled imports without reading source or destination", async () => {
    const f = await fixture(), controller = new AbortController(); controller.abort();
    expect(await importBackupDirectory(f.dependencies, selected, context(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.calls).toHaveLength(0); expect(f.vault.calls).toHaveLength(0);
  });
});
