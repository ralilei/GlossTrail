// @vitest-environment node
import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { BACKUP_TRANSFER_LIMITS, exportBackupArchive, importBackupArchive as importBuffer, importBackupArchiveSource } from "../src/data/backup-transfer";
import { okResult } from "../src/data/contracts";
import { verifyBackupPackage } from "../src/data/backup-package";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import { backupRootName } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const timestamp = "2026-10-29T10:00:00.000Z";
const backupId = "123e4567-e89b-12d3-a456-426614174090";
const importId = "223e4567-e89b-12d3-a456-426614174090";
const bookId = "123e4567-e89b-12d3-a456-426614174000";
const root = `ob-ebook-backup-${backupId}`;
const destination = backupRootName(importId, timestamp)!;
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "transfer-test", generation: 0, signal });
const raw = (value: unknown) => encoder.encode(JSON.stringify(value, null, 2));
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join(""); }
function dependencies(vault: G3MemoryVault, id = importId) { return { vault, newImportId: () => id, now: () => timestamp }; }
function snapshot(vault: G3MemoryVault) { return [...vault.files].map(([path, bytes]) => [path, [...bytes]]); }
function protectedContents(vault: G3MemoryVault, original: ReturnType<typeof snapshot>) {
  for (const [path, bytes] of original) expect([...vault.files.get(path as string)!]).toEqual(bytes);
  expect(vault.calls.every(call => !["delete", "cleanup", "rename", "write"].includes(call.method))).toBe(true);
}
async function fixture(profile: BackupProfile = "full", title = "Original 中文") {
  const members = new Map<string, Uint8Array>();
  const source = encoder.encode("Synthetic source bytes, never executed.\r\n中文");
  const sourceHash = await hash(source);
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 1,
    metadata: { title, authors: ["Writer"], format: "epub" },
    source: { path: "library/source.epub", sha256: sourceHash, byteSize: source.length },
    note: { path: "notes/笔记.md", format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp };
  members.set(book.note.path, encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n\r\n# ${title}\r\n﻿ é é user bytes\r\n`));
  if (profile !== "knowledge") {
    members.set(`workspace/books/${bookId}.json`, raw(book));
    members.set(`workspace/states/${bookId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 }));
    members.set("workspace/workspace.json", raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "transfer-workspace", createdAt: timestamp }));
  }
  if (profile === "full") members.set(book.source.path, source);
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: timestamp,
    workspaceId: "transfer-workspace", profile, dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: [] };
  async function refresh() {
    manifest.files = await Promise.all([...members].filter(([path]) => path !== "backup-manifest.json").map(async ([path, bytes]) => ({
      path, kind: (path.startsWith("notes/") ? "note" : path.startsWith("library/") ? "source" : path.includes("/books/") ? "workspace" : path.includes("/states/") ? "state" : "marker") as BackupManifest["files"][number]["kind"],
      bytes: bytes.length, sha256: await hash(bytes),
    })));
    members.set("backup-manifest.json", raw(manifest));
  }
  await refresh();
  async function archive(wrapper = "", compression: "STORE" | "DEFLATE" = "DEFLATE", streamFiles = false, folders = false) {
    const zip = new JSZip();
    for (const [path, bytes] of members) zip.file(`${wrapper}${path}`, bytes, { createFolders: folders });
    return zip.generateAsync({ type: "uint8array", compression, streamFiles });
  }
  function install(vault = new G3MemoryVault(), selected = root) {
    vault.dirs.add(selected);
    for (const [path, bytes] of members) {
      const parts = path.split("/");
      for (let end = 1; end < parts.length; end++) vault.dirs.add(`${selected}/${parts.slice(0, end).join("/")}`);
      vault.files.set(`${selected}/${path}`, bytes.slice());
    }
    return vault;
  }
  return { members, manifest, refresh, archive, install };
}

// Classic ZIP records preserve adversarial duplicate/raw names; JSZip.file would collapse them.
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
interface RawMember { name: string; bytes: Uint8Array; compressed?: Uint8Array; size?: number; crc?: number; flags?: number; method?: number; attributes?: number; made?: number; extra?: Uint8Array }
function rawZip(members: RawMember[]) {
  const locals: Uint8Array[] = [], centrals: Uint8Array[] = [];
  let offset = 0;
  for (const member of members) {
    const name = encoder.encode(member.name), compressed = member.compressed ?? member.bytes, extra = member.extra ?? new Uint8Array();
    const crc = member.crc ?? crc32(member.bytes), size = member.size ?? member.bytes.length;
    const local = new Uint8Array(30 + name.length + extra.length + compressed.length), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, member.flags ?? 0x800, true); l.setUint16(8, member.method ?? 0, true);
    l.setUint32(14, crc, true); l.setUint32(18, compressed.length, true); l.setUint32(22, size, true); l.setUint16(26, name.length, true); l.setUint16(28, extra.length, true);
    local.set(name, 30); local.set(extra, 30 + name.length); local.set(compressed, 30 + name.length + extra.length);
    const central = new Uint8Array(46 + name.length + extra.length), c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, member.made ?? 20, true); c.setUint16(6, 20, true); c.setUint16(8, member.flags ?? 0x800, true); c.setUint16(10, member.method ?? 0, true);
    c.setUint32(16, crc, true); c.setUint32(20, compressed.length, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true); c.setUint16(30, extra.length, true);
    c.setUint32(38, member.attributes ?? 0, true); c.setUint32(42, offset, true); central.set(name, 46); central.set(extra, 46 + name.length);
    locals.push(local); centrals.push(central); offset += local.length;
  }
  const length = offset + centrals.reduce((sum, part) => sum + part.length, 0) + 22;
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of [...locals, ...centrals]) { bytes.set(part, at); at += part.length; }
  const e = new DataView(bytes.buffer, at);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, members.length, true); e.setUint16(10, members.length, true);
  e.setUint32(12, at - offset, true); e.setUint32(16, offset, true);
  return bytes;
}
function rawMembers(f: Awaited<ReturnType<typeof fixture>>): RawMember[] { return [...f.members].map(([name, bytes]) => ({ name, bytes })); }

// Independently generated with Python 3.12.3 zipfile and system 7z, not JSZip.
// Each archive contains the same knowledge package, one wrapper and explicit empty directories.
// Python ZipFile.testzip() accepted all four; unzip -Z -v recognized the 0x7875 UID/GID field.
// Keep the wires embedded so the regression does not require Python/7z on other test hosts.
const externalZipFixtures = {
  "Python default DEFLATE directories": "UEsDBBQAAAAIAPSCXV0AAAAAAgAAAAAAAAAQAAAAZXh0ZXJuYWwtYmFja3VwLwMAUEsDBBQAAAAIAPSCXV0AAAAAAgAAAAAAAAAWAAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzLwMAUEsDBBQAAAAIAPSCXV2fpf6ZjQAAAKUAAAAhAAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzL2V4dGVybmFsLm1kHY27DsIwEAR7S/4HS9SH4sQ4kJ6Cio7ejo/klOSMHCMeX49DObvaHQCQYiIOnYoe0Mc4weLSFOKL4U8cM0qx9iMu7oZppcid0lJs5aXMdN2gOdgW8HjyoOvQgCsMprZWG92aqqqkgM0jxU6d3xkTu1l96XGnuVxfEw20Jf6TcVWpeIjVk/vR8YBhL8UPUEsDBBQAAAAIAPSCXV03UFB4IQEAANABAAAkAAAAZXh0ZXJuYWwtYmFja3VwL2JhY2t1cC1tYW5pZmVzdC5qc29uVY/NTsMwEITvfYooZ1y8jmMnvXHkwA1xAHFY22taJY0r26Wgqu9OfqAVkrXSznye0Z5XRVH6EPeYy01RBsPIhNAxg7Y7Hsq7m/1CMe3CMFIwqwvx6KZvICqStdKMmtYwEK5iOO5MCqVAgpa85UuWjYSZ3MPcJrhQDDgT7TPwDZ/emnP+uqCnELt0QEtLR444JE+RXfUFO8Tgdz1NSDeEU0/u49dxmPEpOOr/XfZZLW4KxzhmD7Y/OpoaPPaJloPHvDQqb+NSFOd5Tk2Yt1PUEDKle/rKFAfs13s3B85ItxvcH3JTzXee80DVVy1tUdRqYklDRbr2RgOgqBxwbklbVTVeO0scfC15o52qgLBRXoAxmitQskbU0pZz5GWc76vLD1BLAQIUAxQAAAAIAPSCXV0AAAAAAgAAAAAAAAAQAAAAAAAAAAAAEAD9QQAAAABleHRlcm5hbC1iYWNrdXAvUEsBAhQDFAAAAAgA9IJdXQAAAAACAAAAAAAAABYAAAAAAAAAAAAQAP1BMAAAAGV4dGVybmFsLWJhY2t1cC9ub3Rlcy9QSwECFAMUAAAACAD0gl1dn6X+mY0AAAClAAAAIQAAAAAAAAAAAAAAtIFmAAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzL2V4dGVybmFsLm1kUEsBAhQDFAAAAAgA9IJdXTdQUHghAQAA0AEAACQAAAAAAAAAAAAAALSBMgEAAGV4dGVybmFsLWJhY2t1cC9iYWNrdXAtbWFuaWZlc3QuanNvblBLBQYAAAAABAAEACMBAACVAgAAAAA=",
  "Python Unix directories without DOS flag": "UEsDBBQAAAAAAABQXV0AAAAAAAAAAAAAAAAQAAAAZXh0ZXJuYWwtYmFja3VwL1BLAwQUAAAAAAAAUF1dAAAAAAAAAAAAAAAAFgAAAGV4dGVybmFsLWJhY2t1cC9ub3Rlcy9QSwMEFAAAAAgA9IJdXZ+l/pmNAAAApQAAACEAAABleHRlcm5hbC1iYWNrdXAvbm90ZXMvZXh0ZXJuYWwubWQdjbsOwjAQBHtL/gdL1IfixDiQnoKKjt6Oj+SU5IwcIx5fj0M5u9odAJBiIg6dih7QxzjB4tIU4ovhTxwzSrH2Iy7uhmmlyJ3SUmzlpcx03aA52BbwePKg69CAKwymtlYb3ZqqqqSAzSPFTp3fGRO7WX3pcae5XF8TDbQl/pNxVal4iNWT+9HxgGEvxQ9QSwMEFAAAAAgA9IJdXTdQUHghAQAA0AEAACQAAABleHRlcm5hbC1iYWNrdXAvYmFja3VwLW1hbmlmZXN0Lmpzb25Vj81OwzAQhO99iihnXLyOYye9ceTADXEAcVjba1oljSvbpaCq705+oBWStdLOfJ7RnldFUfoQ95jLTVEGw8iE0DGDtjseyrub/UIx7cIwUjCrC/Hopm8gKpK10oya1jAQrmI47kwKpUCClrzlS5aNhJncw9wmuFAMOBPtM/ANn96ac/66oKcQu3RAS0tHjjgkT5Fd9QU7xOB3PU1IN4RTT+7j13GY8Sk46v9d9lktbgrHOGYPtj86mho89omWg8e8NCpv41IU53lOTZi3U9QQMqV7+soUB+zXezcHzki3G9wfclPNd57zQNVXLW1R1GpiSUNFuvZGA6CoHHBuSVtVNV47Sxx8LXmjnaqAsFFegDGaK1CyRtTSlnPkZZzvq8sPUEsBAhQDFAAAAAAAAFBdXQAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAO1BAAAAAGV4dGVybmFsLWJhY2t1cC9QSwECFAMUAAAAAAAAUF1dAAAAAAAAAAAAAAAAFgAAAAAAAAAAAAAA7UEuAAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzL1BLAQIUAxQAAAAIAPSCXV2fpf6ZjQAAAKUAAAAhAAAAAAAAAAAAAAC0gWIAAABleHRlcm5hbC1iYWNrdXAvbm90ZXMvZXh0ZXJuYWwubWRQSwECFAMUAAAACAD0gl1dN1BQeCEBAADQAQAAJAAAAAAAAAAAAAAAtIEuAQAAZXh0ZXJuYWwtYmFja3VwL2JhY2t1cC1tYW5pZmVzdC5qc29uUEsFBgAAAAAEAAQAIwEAAJECAAAAAA==",
  "7z ordinary Unix backup with timestamp metadata": "UEsDBBQAAAAAAPWCXV0AAAAAAAAAAAAAAAAQAAAAZXh0ZXJuYWwtYmFja3VwL1BLAwQUAAAACAD1gl1dN1BQeCIBAADQAQAAJAAAAGV4dGVybmFsLWJhY2t1cC9iYWNrdXAtbWFuaWZlc3QuanNvblWQMW/DIBCF9/wKy3NJOWyDk61jh25Vh1YdDjiayI6JwGlaRfnvBTtNFISQeO+79wSnRVGUzocdjuW6KL1mpL3vmEbTHfblw81+oxC3fkgUTOpMPNs8BqKiupGKUbvSDIStGKY7q4WUUIOq+YrPWSYQjmSfpjbBhWTAmVi9Al/zvJec8/cZPfrQxT0amjvGgEN0FNhVn7F98G7bU0a6wR97sl8Xx+KIL95Sf/ey72p2oz+ElD2Y/mApNzjsI01WzotJ+VgUaZ2mMzfhuMlRgx8pPtLPSGHAfrmzKfCCdNvB/iM3Vf+mgfxxsrlqcYOikZklBRWpxmkFgKKywLkhZWTVOmUNcXBNzVtlZQWErXQCtFZcgqwbRFWbcoo8p/Nzcf4DUEsDBBQAAAAAAPWCXV0AAAAAAAAAAAAAAAAWAAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzL1BLAwQUAAAACAD1gl1dn6X+mY0AAAClAAAAIQAAAGV4dGVybmFsLWJhY2t1cC9ub3Rlcy9leHRlcm5hbC5tZB2NOw6DMBBEe0u+g6XUG2FwIKFPkSpdehtvYAWsI+Mon9Nj6ObNSPMAQIqR2LcqOEAXwgizjaMPH4adOCSUYukGnO0D40KBW6Wl2Mabz7Gs0JzqBvB8caBLX4HNDKasa210Y4qikGL3SHFQ12/CyHZSf3o9acrX90g9bY37JVxUzB5i9eZusNyjP0qxAlBLAQI/AxQAAAAAAPWCXV0AAAAAAAAAAAAAAAAQACQAAAAAAAAAEID9QQAAAABleHRlcm5hbC1iYWNrdXAvCgAgAAAAAAABABgAyLeCzn5n3QEAAAAAAAAAAAAAAAAAAAAAUEsBAj8DFAAAAAgA9YJdXTdQUHgiAQAA0AEAACQAJAAAAAAAAAAggLSBLgAAAGV4dGVybmFsLWJhY2t1cC9iYWNrdXAtbWFuaWZlc3QuanNvbgoAIAAAAAAAAQAYAMi3gs5+Z90BAAAAAAAAAAAAAAAAAAAAAFBLAQI/AxQAAAAAAPWCXV0AAAAAAAAAAAAAAAAWACQAAAAAAAAAEID9QZIBAABleHRlcm5hbC1iYWNrdXAvbm90ZXMvCgAgAAAAAAABABgAyLeCzn5n3QEAAAAAAAAAAAAAAAAAAAAAUEsBAj8DFAAAAAgA9YJdXZ+l/pmNAAAApQAAACEAJAAAAAAAAAAggLSBxgEAAGV4dGVybmFsLWJhY2t1cC9ub3Rlcy9leHRlcm5hbC5tZAoAIAAAAAAAAQAYAMi3gs5+Z90BAAAAAAAAAAAAAAAAAAAAAFBLBQYAAAAABAAEALMBAACSAgAAAAA=",
  "Python Unix UID-GID metadata": "UEsDBBQAAAAAAABQXV0AAAAAAAAAAAAAAAAQAA8AZXh0ZXJuYWwtYmFja3VwL3V4CwABBOgDAAAE6AMAAFBLAwQUAAAAAAAAUF1dAAAAAAAAAAAAAAAAFgAPAGV4dGVybmFsLWJhY2t1cC9ub3Rlcy91eAsAAQToAwAABOgDAABQSwMEFAAAAAgA9IJdXZ+l/pmNAAAApQAAACEADwBleHRlcm5hbC1iYWNrdXAvbm90ZXMvZXh0ZXJuYWwubWR1eAsAAQToAwAABOgDAAAdjbsOwjAQBHtL/gdL1IfixDiQnoKKjt6Oj+SU5IwcIx5fj0M5u9odAJBiIg6dih7QxzjB4tIU4ovhTxwzSrH2Iy7uhmmlyJ3SUmzlpcx03aA52BbwePKg69CAKwymtlYb3ZqqqqSAzSPFTp3fGRO7WX3pcae5XF8TDbQl/pNxVal4iNWT+9HxgGEvxQ9QSwMEFAAAAAgA9IJdXTdQUHghAQAA0AEAACQADwBleHRlcm5hbC1iYWNrdXAvYmFja3VwLW1hbmlmZXN0Lmpzb251eAsAAQToAwAABOgDAABVj81OwzAQhO99iihnXLyOYye9ceTADXEAcVjba1oljSvbpaCq705+oBWStdLOfJ7RnldFUfoQ95jLTVEGw8iE0DGDtjseyrub/UIx7cIwUjCrC/Hopm8gKpK10oya1jAQrmI47kwKpUCClrzlS5aNhJncw9wmuFAMOBPtM/ANn96ac/66oKcQu3RAS0tHjjgkT5Fd9QU7xOB3PU1IN4RTT+7j13GY8Sk46v9d9lktbgrHOGYPtj86mho89omWg8e8NCpv41IU53lOTZi3U9QQMqV7+soUB+zXezcHzki3G9wfclPNd57zQNVXLW1R1GpiSUNFuvZGA6CoHHBuSVtVNV47Sxx8LXmjnaqAsFFegDGaK1CyRtTSlnPkZZzvq8sPUEsBAhQDFAAAAAAAAFBdXQAAAAAAAAAAAAAAABAADwAAAAAAAAAAAO1BAAAAAGV4dGVybmFsLWJhY2t1cC91eAsAAQToAwAABOgDAABQSwECFAMUAAAAAAAAUF1dAAAAAAAAAAAAAAAAFgAPAAAAAAAAAAAA7UE9AAAAZXh0ZXJuYWwtYmFja3VwL25vdGVzL3V4CwABBOgDAAAE6AMAAFBLAQIUAxQAAAAIAPSCXV2fpf6ZjQAAAKUAAAAhAA8AAAAAAAAAAAC0gYAAAABleHRlcm5hbC1iYWNrdXAvbm90ZXMvZXh0ZXJuYWwubWR1eAsAAQToAwAABOgDAABQSwECFAMUAAAACAD0gl1dN1BQeCEBAADQAQAAJAAPAAAAAAAAAAAAtIFbAQAAZXh0ZXJuYWwtYmFja3VwL2JhY2t1cC1tYW5pZmVzdC5qc29udXgLAAEE6AMAAAToAwAAUEsFBgAAAAAEAAQAXwEAAM0CAAAAAA==",
};
const fromBase64 = (text: string) => Uint8Array.from(atob(text), character => character.charCodeAt(0));

describe.each(["buffer", "range"] as const)("ZIP input via %s", transfer => {
const importBackupArchive: typeof importBuffer = transfer === "buffer" ? importBuffer : (dependencies, bytes, context, progress) =>
  importBackupArchiveSource(dependencies, { size: bytes.length,
    read: async (offset, length, operation) => okResult(operation.operationId, bytes.slice(offset, offset + length)),
  }, context, progress);

describe("external compressors compatibility", () => {
  it("allows explicit statistics directories only when a full manifest names their contents", async () => {
    const f = await fixture(), vault = new G3MemoryVault();
    const path = "workspace/artifacts/ob-ebook-reading-stats/auto-v1/founders/proposal-phone.json";
    const wire = raw({ format: "ob-ebook-stats-v1", workspaceId: f.manifest.workspaceId, payload: { schemaVersion: 1,
      groupId: "auto-v1", ownerDeviceId: "phone", revision: 0, createdOn: "2026-10-29",
      goal: { currentGoalMinutes: 30, revision: 0, changes: [{ date: "2026-10-29", minutes: 30 }] } } });
    f.members.set(path, wire); f.manifest.files.push({ path, kind: "reading-stats", bytes: wire.length, sha256: await hash(wire) });
    f.members.set("backup-manifest.json", raw(f.manifest));
    const bytes = await f.archive("", "STORE", false, true);
    value(await importBackupArchive(dependencies(vault), bytes, context()));
    expect(vault.files.get(`${destination}/${path}`)).toEqual(wire);
    const zip = await JSZip.loadAsync(bytes); zip.folder("workspace/artifacts/unrelated");
    expect((await importBackupArchive(dependencies(new G3MemoryVault()), await zip.generateAsync({ type: "uint8array" }), context())).ok).toBe(false);
  });
  it.each(Object.entries(externalZipFixtures))("imports %s with original manifest-authorized bytes", async (_label, base64) => {
    const vault = new G3MemoryVault(), input = fromBase64(base64), original = input.slice();
    const report = value(await importBackupArchive(dependencies(vault), input, context()));
    const note = encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n\r\n# External zipfile\r\nOriginal bytes remain unchanged.\r\n`);
    expect(report).toMatchObject({ kind: "backup-verified", root: destination, manifest: { workspaceId: "transfer-workspace", profile: "knowledge", files: [{ path: "notes/external.md", bytes: note.length, sha256: await hash(note) }] } });
    expect(vault.files.get(`${destination}/notes/external.md`)).toEqual(note);
    const originalManifest = raw({ format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: timestamp,
      workspaceId: "transfer-workspace", profile: "knowledge", dataModel: "ob-ebook-v3", sourceIncluded: false,
      files: [{ path: "notes/external.md", kind: "note", bytes: note.length, sha256: await hash(note) }] });
    expect(vault.files.get(`${destination}/backup-manifest.json`)).toEqual(originalManifest);
    expect(await hash(originalManifest)).toBe(report.manifestSha256);
    expect(input).toEqual(original);
    expect([...vault.files.keys()].sort()).toEqual([`${destination}/backup-manifest.json`, `${destination}/notes/external.md`]);
  });

  it.each([{ wire: [3, 0] }, { wire: [1, 0, 0, 255, 255] }])("accepts an attested empty DEFLATE block $wire without a DOS directory bit", async ({ wire }) => {
    const f = await fixture(), vault = new G3MemoryVault();
    const directory: RawMember = { name: "notes/", bytes: new Uint8Array(), compressed: Uint8Array.from(wire), method: 8, made: 0x0314, attributes: 0o40755 << 16 };
    expect((await importBackupArchive(dependencies(vault), rawZip([...rawMembers(f), directory]), context())).ok).toBe(true);
  });

  it.each([
    "symlink-dir", "device-dir", "regular-mode-with-slash", "directory-mode-without-slash",
    "DOS-directory-without-slash", "volume-label", "no-directory-type", "nonempty-directory",
    "hidden-DEFLATE-payload", "hidden-STORE-payload", "corrupt-empty-DEFLATE", "empty-DEFLATE-trailer", "directory-CRC",
  ])("still rejects %s before any Vault I/O", async mode => {
    const f = await fixture(), vault = new G3MemoryVault();
    const directory: RawMember = { name: "notes/", bytes: new Uint8Array(), made: 0x0314, attributes: 0o40755 << 16 };
    if (mode === "symlink-dir") directory.attributes = (0o120777 << 16) | 0x10;
    if (mode === "device-dir") directory.attributes = (0o20666 << 16) | 0x10;
    if (mode === "regular-mode-with-slash") directory.attributes = (0o100644 << 16) | 0x10;
    if (mode === "directory-mode-without-slash") directory.name = "notes/not-a-directory.md";
    if (mode === "DOS-directory-without-slash") { directory.name = "notes/not-a-directory.md"; directory.made = 20; directory.attributes = 0x10; }
    if (mode === "volume-label") directory.attributes = (0o40755 << 16) | 0x18;
    if (mode === "no-directory-type") directory.attributes = 0;
    if (mode === "nonempty-directory") directory.bytes = encoder.encode("hidden");
    if (mode === "hidden-DEFLATE-payload") { directory.method = 8; directory.compressed = Uint8Array.from([0x73, 0x04, 0]); }
    if (mode === "hidden-STORE-payload") directory.compressed = encoder.encode("hidden");
    if (mode === "corrupt-empty-DEFLATE") { directory.method = 8; directory.compressed = Uint8Array.from([255, 255]); }
    if (mode === "empty-DEFLATE-trailer") { directory.method = 8; directory.compressed = Uint8Array.from([3, 0, 99]); }
    if (mode === "directory-CRC") directory.crc = 1;
    const result = await importBackupArchive(dependencies(vault), rawZip([...rawMembers(f), directory]), context());
    expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls).toHaveLength(0);
  });

  it("does not let JSZip discard a corrupt zero-length regular member's compressed payload", async () => {
    const f = await fixture(), vault = new G3MemoryVault();
    const empty: RawMember = { name: "notes/empty.md", bytes: new Uint8Array(), compressed: Uint8Array.from([255, 255]), method: 8 };
    expect(await importBackupArchive(dependencies(vault), rawZip([...rawMembers(f), empty]), context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls).toHaveLength(0);
  });

  it.each([
    "NTFS-short", "NTFS-reserved", "NTFS-unknown-tag", "NTFS-wrong-tag-size",
    "Unix-version", "Unix-zero-uid", "Unix-wide-uid", "Unix-missing-gid", "Unix-zero-gid", "Unix-wide-gid", "Unix-trailer",
    "duplicate-extra", "unknown-extra",
  ])("rejects %s metadata rather than broadly ignoring extras", async mode => {
    const f = await fixture(), vault = new G3MemoryVault(), entries = rawMembers(f);
    const field = (id: number, payload: Uint8Array) => {
      const result = new Uint8Array(4 + payload.length), view = new DataView(result.buffer);
      view.setUint16(0, id, true); view.setUint16(2, payload.length, true); result.set(payload, 4); return result;
    };
    if (mode.startsWith("NTFS")) {
      const payload = new Uint8Array(mode === "NTFS-short" ? 31 : 32), view = new DataView(payload.buffer);
      view.setUint16(4, mode === "NTFS-unknown-tag" ? 2 : 1, true); view.setUint16(6, mode === "NTFS-wrong-tag-size" ? 23 : 24, true);
      if (mode === "NTFS-reserved") payload[0] = 1;
      entries[0].extra = field(0x000a, payload);
    } else if (mode === "duplicate-extra") {
      const valid = field(0x7875, Uint8Array.from([1, 1, 0, 1, 0]));
      entries[0].extra = Uint8Array.from([...valid, ...valid]);
    } else if (mode === "unknown-extra") entries[0].extra = field(0xdead, new Uint8Array());
    else {
      const payloads: Record<string, number[]> = {
        "Unix-version": [2, 1, 0, 1, 0], "Unix-zero-uid": [1, 0, 1, 0, 0],
        "Unix-wide-uid": [1, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
        "Unix-missing-gid": [1, 4, 0, 0, 0], "Unix-zero-gid": [1, 1, 0, 0, 0],
        "Unix-wide-gid": [1, 1, 0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0], "Unix-trailer": [1, 1, 0, 1, 0, 99],
      };
      entries[0].extra = field(0x7875, Uint8Array.from(payloads[mode]));
    }
    expect(await importBackupArchive(dependencies(vault), rawZip(entries), context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls).toHaveLength(0);
  });
});

describe("backup ZIP transfer isolation and roundtrip", () => {
  it.each(["knowledge", "workspace", "full"] as const)("imports %s with unchanged manifest, book/workspace identity and bytes", async profile => {
    const f = await fixture(profile), vault = f.install();
    vault.dirs.add("ob-ebook"); vault.files.set("ob-ebook/notes/live.md", encoder.encode("live user asset"));
    const before = snapshot(vault), input = await f.archive(), original = input.slice();
    const report = value(await importBackupArchive(dependencies(vault), input, context()));
    expect(report).toMatchObject({ kind: "backup-verified", root: destination, manifest: f.manifest, inventory: { canPackage: true } });
    for (const [path, bytes] of f.members) expect(vault.files.get(`${report.root}/${path}`)).toEqual(bytes);
    expect(input).toEqual(original); protectedContents(vault, before);
    expect(vault.calls.every(call => call.path === destination || call.path.startsWith(`${destination}/`))).toBe(true);
    expect(value(await verifyBackupPackage(vault, report.root, context())).manifestSha256).toBe(report.manifestSha256);
  });

  it.each([false, true])("accepts exactly one arbitrary wrapper and explicit directories (descriptors=%s)", async descriptors => {
    const f = await fixture(), vault = new G3MemoryVault();
    const report = value(await importBackupArchive(dependencies(vault), await f.archive("exported elsewhere/", "DEFLATE", descriptors, true), context()));
    expect(report.root).toBe(destination);
    expect([...vault.files.keys()].every(path => !path.includes("exported elsewhere"))).toBe(true);
  });

  it("imports two distinct selected packages without reusing an existing backup/live root", async () => {
    const first = await fixture(), second = await fixture("full", "Different package"), vault = first.install();
    vault.files.set("ob-ebook/notes/live.md", encoder.encode("live"));
    const before = snapshot(vault);
    const one = value(await importBackupArchive(dependencies(vault), await first.archive(), context()));
    const two = value(await importBackupArchive(dependencies(vault, "323e4567-e89b-12d3-a456-426614174090"), await second.archive(), context()));
    expect(one.root).not.toBe(two.root); expect(one.manifestSha256).not.toBe(two.manifestSha256);
    expect(one.manifest.backupId).toBe(two.manifest.backupId);
    protectedContents(vault, before);
    const beforeConflict = snapshot(vault);
    expect(await importBackupArchive(dependencies(vault), await second.archive(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(snapshot(vault)).toEqual(beforeConflict);
  });

  it.each([root, "ob-ebook-backup-2026-10-29_10-00-00-000Z--123e4567", "GlossTrail-backup-2026-10-29_10-00-00-000Z--123e4567"])(
    "exports only the selected backup and fresh-imports original raw bytes and identities (%s)", async root => {
      const f = await fixture(), vault = f.install(new G3MemoryVault(), root);
      vault.files.set("ob-ebook/notes/live.md", encoder.encode("not selected"));
      const before = snapshot(vault), archive = value(await exportBackupArchive(vault, root, context()));
      expect(archive).toMatchObject({ fileName: "GlossTrail-backup-2026-10-29_10-00-00-000Z--123e4567.zip", root, manifestSha256: await hash(f.members.get("backup-manifest.json")!) });
      expect(archive.bytes.length).toBeLessThanOrEqual(BACKUP_TRANSFER_LIMITS.maxArchiveBytes);
      expect(Object.keys((await JSZip.loadAsync(archive.bytes)).files).sort()).toEqual([...f.members.keys()].sort());
      expect(vault.calls.every(call => ["list", "read"].includes(call.method) && (call.path === root || call.path.startsWith(`${root}/`)))).toBe(true);
      expect(snapshot(vault)).toEqual(before);
      const fresh = new G3MemoryVault();
      const restored = value(await importBackupArchive(dependencies(fresh), archive.bytes, context()));
      expect(restored.manifest).toEqual(f.manifest); expect(restored.manifestSha256).toBe(archive.manifestSha256);
      for (const [path, bytes] of f.members) expect(fresh.files.get(`${restored.root}/${path}`)).toEqual(bytes);
    },
  );

  it("accepts an empty knowledge package without inventing workspace identity or directories", async () => {
    const f = await fixture("knowledge"), vault = new G3MemoryVault();
    f.members.delete("notes/笔记.md"); await f.refresh();
    const report = value(await importBackupArchive(dependencies(vault), await f.archive(), context()));
    expect(report.manifest.files).toEqual([]); expect(report.manifest.workspaceId).toBe(f.manifest.workspaceId);
    expect([...vault.dirs]).toEqual([destination]);
    expect([...vault.files.keys()]).toEqual([`${destination}/backup-manifest.json`]);
  });

  it("owns buffer input or rejects a range source mutated across asynchronous work", async () => {
    const f = await fixture(), input = await f.archive(), vault = new G3MemoryVault();
    vault.hook = (call, phase) => { if (call.method === "exists" && phase === "after") input.fill(0); };
    expect((await importBackupArchive(dependencies(vault), input, context())).ok).toBe(transfer === "buffer");
    if (transfer === "range") expect(vault.files.has(`${destination}/backup-manifest.json`)).toBe(false);
  });
});

describe("untrusted ZIP boundary", () => {
  it.each(["../escape", "/absolute", "C:/absolute", "notes\\escape.md", "notes/a\u0000.md", "notes/a\u202e.md", "notes/a?.md", "notes/a. ", "notes/CON.md", "notes/../escape.md", "notes//escape.md"])("rejects raw unsafe name %j before Vault I/O", async name => {
    const f = await fixture(), vault = new G3MemoryVault();
    const input = rawZip([...rawMembers(f), { name, bytes: encoder.encode("bad") }]);
    expect((await importBackupArchive(dependencies(vault), input, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["duplicate", "case", "nfc", "fold", "parent", "file-parent", "two-roots", "nested", "extra-file", "extra-dir"])("rejects %s without dispatching a Vault mutation", async mode => {
    const f = await fixture(), vault = new G3MemoryVault(), entries = rawMembers(f);
    if (mode === "duplicate") entries.push({ ...entries[0] });
    if (mode === "case") entries.push({ ...entries[0], name: entries[0].name.toUpperCase() });
    if (mode === "nfc" || mode === "fold") {
      for (const name of mode === "nfc" ? ["notes/é.md", "notes/é.md"] : ["notes/ß.md", "notes/SS.md"]) entries.push({ name, bytes: new Uint8Array() });
    }
    if (mode === "parent") entries.push({ name: "Notes/new.md", bytes: new Uint8Array() });
    if (mode === "file-parent") entries.push({ name: "notes", bytes: new Uint8Array() });
    if (mode === "two-roots") entries.push({ name: "wrapper/backup-manifest.json", bytes: f.members.get("backup-manifest.json")! });
    if (mode === "nested") for (const entry of entries) entry.name = `wrapper/nested/${entry.name}`;
    if (mode === "extra-file") entries.push({ name: "notes/unknown.md", bytes: new Uint8Array() });
    if (mode === "extra-dir") entries.push({ name: "private/", bytes: new Uint8Array(), attributes: 0x10 });
    expect((await importBackupArchive(dependencies(vault), rawZip(entries), context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["encryption", "method", "symlink", "device", "local-name", "local-size", "disk", "zip64", "hidden", "trailing", "truncated", "crc", "count"])("rejects %s ZIP input", async mode => {
    const f = await fixture(), vault = new G3MemoryVault(), entries = rawMembers(f);
    if (mode === "encryption") entries[0].flags = 0x801;
    if (mode === "method") entries[0].method = 99;
    if (mode === "symlink" || mode === "device") { entries[0].made = 0x0314; entries[0].attributes = (mode === "symlink" ? 0xa000 : 0x2000) << 16; }
    if (mode === "crc") entries.find(entry => entry.name === "backup-manifest.json")!.crc = 1;
    let bytes = rawZip(entries), view = new DataView(bytes.buffer), end = bytes.length - 22;
    if (mode === "local-name") bytes[30] ^= 1;
    if (mode === "local-size") view.setUint32(22, 123, true);
    if (mode === "disk") view.setUint16(end + 4, 1, true);
    if (mode === "zip64") view.setUint16(end + 10, 65535, true);
    if (mode === "count") { view.setUint16(end + 8, 4097, true); view.setUint16(end + 10, 4097, true); }
    if (mode === "hidden") { const changed = new Uint8Array(bytes.length + 1); changed.set(bytes, 1); bytes = changed; }
    if (mode === "trailing") bytes = new Uint8Array([...bytes, 0]);
    if (mode === "truncated") bytes = bytes.slice(0, -4);
    expect((await importBackupArchive(dependencies(vault), bytes, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it("rejects a member CRC mismatch even when its content matches the manifest hash", async () => {
    const f = await fixture(), vault = new G3MemoryVault(), entries = rawMembers(f);
    entries.find(entry => entry.name === "library/source.epub")!.crc = 1;
    const result = await importBackupArchive(dependencies(vault), rawZip(entries), context());
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { root: destination, error: { code: "security-rejected" } } } });
    expect(vault.files.has(`${destination}/library/source.epub`)).toBe(false);
    expect(vault.files.has(`${destination}/backup-manifest.json`)).toBe(false);
  });

  it("enforces compressed input, member, manifest and cumulative declared byte ceilings before I/O", async () => {
    const f = await fixture(), vault = new G3MemoryVault();
    expect((await importBackupArchive(dependencies(vault), new Uint8Array(BACKUP_TRANSFER_LIMITS.maxArchiveBytes + 1), context())).ok).toBe(false);
    const entry = rawMembers(f)[0];
    for (const members of [
      [{ ...entry, size: BACKUP_TRANSFER_LIMITS.maxMemberBytes + 1 }],
      [{ name: "backup-manifest.json", bytes: new Uint8Array(), size: BACKUP_TRANSFER_LIMITS.maxManifestBytes + 1 }],
      Array.from({ length: 5 }, (_, i) => ({ name: `notes/${i}.md`, bytes: new Uint8Array(), compressed: new Uint8Array(), method: 8, size: BACKUP_TRANSFER_LIMITS.maxMemberBytes })),
    ]) expect((await importBackupArchive(dependencies(vault), rawZip(members), context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it("rejects lying expanded sizes through the bounded stream without accumulating bomb output", async () => {
    const vault = new G3MemoryVault(), expanded = new Uint8Array(8 * 1024 * 1024);
    const zip = new JSZip(); zip.file("backup-manifest.json", expanded);
    const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }), view = new DataView(bytes.buffer);
    const central = view.getUint32(bytes.length - 22 + 16, true);
    view.setUint32(22, 1, true); view.setUint32(central + 24, 1, true);
    expect((await importBackupArchive(dependencies(vault), bytes, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["hash", "schema", "identity", "missing", "invalid-manifest", "corrupt-deflate"])("does not report success for %s discrepancies", async mode => {
    const f = await fixture(), vault = new G3MemoryVault();
    if (mode === "hash") { const changed = f.members.get("library/source.epub")!.slice(); changed[0] ^= 1; f.members.set("library/source.epub", changed); }
    if (mode === "schema" || mode === "identity") {
      const path = `workspace/books/${bookId}.json`, book = JSON.parse(decoder.decode(f.members.get(path)!));
      if (mode === "schema") book.schemaVersion = 999; else book.bookId = "different-book";
      f.members.set(path, raw(book)); await f.refresh();
    }
    if (mode === "missing") f.members.delete("library/source.epub");
    if (mode === "invalid-manifest") f.members.set("backup-manifest.json", raw({ ...f.manifest, profile: "invalid" }));
    let bytes = await f.archive();
    if (mode === "corrupt-deflate") {
      const entries = rawMembers(f), manifest = entries.find(entry => entry.name === "backup-manifest.json")!;
      manifest.compressed = new Uint8Array([255, 255, 255]); manifest.method = 8; bytes = rawZip(entries);
    }
    expect((await importBackupArchive(dependencies(vault), bytes, context())).ok).toBe(false);
    expect(vault.calls.every(call => !["delete", "write", "cleanup"].includes(call.method))).toBe(true);
  });
});

describe("dispatch settlement and cancellation", () => {
  it("rejects pre-cancelled and invalid contexts without I/O", async () => {
    const f = await fixture(), bytes = await f.archive(), vault = new G3MemoryVault(), controller = new AbortController();
    controller.abort();
    expect(await importBackupArchive(dependencies(vault), bytes, context(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await exportBackupArchive(vault, root, context(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect((await importBackupArchive(dependencies(vault), bytes, { ...context(), generation: -1 })).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["read", "create", "mkdir", "late-create", "late-manifest", "readback-corrupt", "cancel-before-create", "cancel-after-create"])("retains only new output for %s, never replays/cleans a dispatch", async mode => {
    const f = await fixture(), vault = f.install(), before = snapshot(vault), controller = new AbortController();
    let injected = false;
    vault.hook = (call, phase) => {
      if (!call.path.startsWith(destination) || injected) return;
      const selected = mode === "read" ? call.method === "read" && phase === "before"
        : mode === "mkdir" ? call.method === "mkdir" && phase === "before"
        : mode === "late-manifest" ? call.method === "create" && call.path.endsWith("backup-manifest.json") && phase === "after"
        : mode === "readback-corrupt" ? call.method === "create" && phase === "after"
        : call.method === "create" && phase === (mode === "create" || mode === "cancel-before-create" ? "before" : "after");
      if (!selected) return;
      injected = true;
      if (mode.startsWith("cancel")) { controller.abort(); return; }
      if (mode === "readback-corrupt") { vault.files.set(call.path, encoder.encode("corrupt readback")); return; }
      return createDomainError("failed", { message: "injected host failure" });
    };
    const result = await importBackupArchive(dependencies(vault), await f.archive(), context(controller.signal));
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "backup-transfer-interrupted", root: destination } } });
    expect(injected).toBe(true); protectedContents(vault, before);
    const creates = vault.calls.filter(call => call.method === "create").map(call => call.path);
    expect(new Set(creates).size).toBe(creates.length);
    if (mode === "late-manifest") expect(vault.files.has(`${destination}/backup-manifest.json`)).toBe(true);
    if (mode === "cancel-after-create") expect(vault.calls.at(-1)?.method).toBe("create");
  });

  it("waits for a late create to settle, retains its bytes and dispatches nothing after cancellation", async () => {
    const f = await fixture(), vault = new G3MemoryVault(), controller = new AbortController();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vault.hook = async (call, phase) => {
      if (call.method === "create" && phase === "after") { entered(); await gate; }
    };
    let settled = false;
    const pending = importBackupArchive(dependencies(vault), await f.archive(), context(controller.signal)).then(result => { settled = true; return result; });
    await ready; controller.abort(); await Promise.resolve(); expect(settled).toBe(false);
    release();
    expect(await pending).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.calls.at(-1)?.method).toBe("create"); expect(vault.files.size).toBe(1);
  });

  it("stops before create when a progress observer cancels, and ignores observer exceptions", async () => {
    const f = await fixture(), vault = new G3MemoryVault(), controller = new AbortController();
    expect(await importBackupArchive(dependencies(vault), await f.archive(), context(controller.signal), progress => {
      if (progress.phase === "copying") controller.abort();
      throw new Error("UI observer is not an I/O participant");
    })).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(vault.calls.some(call => call.method === "create")).toBe(false);
  });

  it("does not overwrite a root arriving between exists and mkdir", async () => {
    const f = await fixture(), vault = new G3MemoryVault();
    vault.hook = (call, phase) => {
      if (call.method === "exists" && phase === "after") {
        vault.dirs.add(destination); vault.files.set(`${destination}/backup-manifest.json`, encoder.encode("racing writer"));
      }
    };
    expect(await importBackupArchive(dependencies(vault), await f.archive(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(decoder.decode(vault.files.get(`${destination}/backup-manifest.json`))).toBe("racing writer");
    expect(vault.calls.filter(call => call.method === "create")).toHaveLength(0);
  });
});

describe("export fresh verification and source consistency", () => {
  it("rejects live/arbitrary roots before dispatch and invalid source backups without writes", async () => {
    const f = await fixture(), vault = f.install();
    for (const path of ["ob-ebook", "arbitrary", `${root}/nested`, "../escape"]) expect((await exportBackupArchive(vault, path, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
    vault.files.set(`${root}/library/source.epub`, encoder.encode("corruption"));
    expect((await exportBackupArchive(vault, root, context())).ok).toBe(false);
    expect(vault.calls.every(call => ["read", "list"].includes(call.method))).toBe(true);
  });

  it.each(["member", "manifest", "extra"])("rejects %s changes after initial verification rather than returning stale bytes", async mode => {
    const f = await fixture(), vault = f.install();
    let changed = false;
    const result = await exportBackupArchive(vault, root, context(), progress => {
      if (progress.phase !== "copying" || progress.completed !== 1 || changed) return;
      changed = true;
      if (mode === "member") vault.files.set(`${root}/notes/笔记.md`, encoder.encode("changed"));
      if (mode === "manifest") vault.files.set(`${root}/backup-manifest.json`, raw({ ...f.manifest, workspaceId: "other-workspace" }));
      if (mode === "extra") vault.files.set(`${root}/notes/extra.md`, encoder.encode("extra"));
    });
    expect(changed).toBe(true); expect(result.ok).toBe(false);
    expect(vault.calls.every(call => ["read", "list"].includes(call.method))).toBe(true);
  });

  it("rejects oversize source metadata before attempting member reads", async () => {
    const f = await fixture(), vault = f.install();
    f.manifest.files[0].bytes = BACKUP_TRANSFER_LIMITS.maxMemberBytes + 1;
    vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest));
    expect((await exportBackupArchive(vault, root, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(1);
  });

  it("checks export cancellation after a dispatched source read without further I/O", async () => {
    const f = await fixture(), vault = f.install(), controller = new AbortController();
    vault.hook = (call, phase) => { if (call.method === "read" && phase === "after") controller.abort(); };
    expect(await exportBackupArchive(vault, root, context(controller.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.calls).toHaveLength(1);
  });
});
});
