// @vitest-environment node
import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { BACKUP_TRANSFER_LIMITS, exportBackupArchive } from "../src/data/backup-transfer";
import type { BackupManifest } from "../src/data/reader-data-contracts";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const enc = new TextEncoder(), raw = (value: unknown) => enc.encode(JSON.stringify(value, null, 2));
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join(""); }

it("does not reserve each temporary member's 22-byte EOCD twice at the exact 64MiB legacy boundary", async () => {
  const vault = new G3MemoryVault(), backupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", root = `ob-ebook-backup-${backupId}`;
  const time = "2026-11-02T00:00:00.000Z", workspaceId = "boundary-workspace";
  // Two views share one 32MiB fixture allocation. No random or whole-ZIP input buffer is needed.
  const source = new Uint8Array(BACKUP_TRANSFER_LIMITS.maxMemberBytes), members = new Map<string, Uint8Array>();
  members.set("workspace/workspace.json", raw({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId, createdAt: time }));
  async function book(i: number, bytes: Uint8Array) {
    const bookId = `12345678-1234-4234-8234-123456789ab${i}`;
    members.set(`library/${i}.epub`, bytes);
    members.set(`notes/${i}.md`, enc.encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n\n# Boundary\n`));
    members.set(`workspace/books/${bookId}.json`, raw({ kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 1,
      metadata: { title: "Boundary", authors: [], format: "epub" }, source: { path: `library/${i}.epub`, sha256: await hash(bytes), byteSize: bytes.length },
      note: { path: `notes/${i}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: time, updatedAt: time }));
    members.set(`workspace/states/${bookId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 }));
  }
  await book(0, source); await book(1, source);
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: time,
    workspaceId, profile: "full", dataModel: "ob-ebook-v3", sourceIncluded: true, files: [] };
  async function refresh() {
    manifest.files = [];
    for (const [path, bytes] of members) manifest.files.push({ path, bytes: bytes.length, sha256: await hash(bytes),
      kind: path.startsWith("library/") ? "source" : path.startsWith("notes/") ? "note" : path.includes("/books/") ? "workspace" : path.includes("/states/") ? "state" : "marker" });
    return raw(manifest);
  }
  let manifestBytes = await refresh();
  const wireLength = () => [...members, ["backup-manifest.json", manifestBytes] as const]
    .reduce((sum, [path, bytes]) => sum + bytes.length + 76 + 2 * enc.encode(path).length, 22);
  const excess = wireLength() - BACKUP_TRANSFER_LIMITS.maxArchiveBytes;
  await book(1, source.subarray(0, source.length - excess)); manifestBytes = await refresh();
  expect(wireLength()).toBe(BACKUP_TRANSFER_LIMITS.maxArchiveBytes);
  members.set("backup-manifest.json", manifestBytes); vault.dirs.add(root);
  for (const [path, bytes] of members) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) vault.dirs.add(`${root}/${parts.slice(0, end).join("/")}`);
    vault.files.set(`${root}/${path}`, bytes);
  }
  // Force the existing encoder's supported STORE mode for exact, predictable wire sizing.
  // We still execute its real streaming encoder, strict parser and all production package checks.
  const original = JSZip.prototype.generateInternalStream;
  const encoder = vi.spyOn(JSZip.prototype, "generateInternalStream").mockImplementation(function (this: JSZip, options) {
    this.forEach((_path, file) => { (file as unknown as { options: { compression: string } }).options.compression = "STORE"; });
    return original.call(this, { ...options, compression: "STORE" });
  });
  try {
    const result = await exportBackupArchive(vault, root, { operationId: "exact-boundary", generation: 0, signal: new AbortController().signal });
    expect(result.ok, result.ok ? undefined : JSON.stringify(result.error)).toBe(true);
    if (!result.ok) return;
    expect(result.value.bytes.length).toBe(BACKUP_TRANSFER_LIMITS.maxArchiveBytes);
    const end = new DataView(result.value.bytes.buffer, result.value.bytes.length - 22);
    expect(end.getUint32(0, true)).toBe(0x06054b50);
    expect(end.getUint16(10, true)).toBe(members.size);
    expect(vault.calls.every(call => ["read", "list"].includes(call.method))).toBe(true);
  } finally { encoder.mockRestore(); }
}, 120000);
