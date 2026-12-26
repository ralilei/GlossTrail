import { expect, it, vi } from "vitest";
import { sha256Hex } from "../src/data/source-bytes";
import {
  findVaultSourceRecoveryCandidates, readVaultSourceRecoveryCandidate,
  type VaultSourceRecoveryFile, type VaultSourceRecoveryVault,
} from "../src/data/vault-source-recovery-candidates";

interface FakeFile extends VaultSourceRecoveryFile {
  readonly stat: { size: number; ctime: number; mtime: number };
  bytes: Uint8Array;
}
class FakeVault implements VaultSourceRecoveryVault<FakeFile> {
  readonly configDir = ".obsidian";
  readonly files = new Map<string, FakeFile>();
  readonly reads: string[] = [];
  getFiles() { return [...this.files.values()]; }
  getAbstractFileByPath(path: string) { return this.files.get(path) ?? null; }
  async readBinary(file: FakeFile) {
    this.reads.push(file.path);
    return file.bytes.slice().buffer;
  }
  add(path: string, bytes: Uint8Array, mtime = 1) {
    const file: FakeFile = { path, bytes: bytes.slice(), stat: { size: bytes.length, ctime: 1, mtime } };
    this.files.set(path, file);
    return file;
  }
}

const targetBytes = new Uint8Array([11, 24, 37, 48]);
const context = async (vault: FakeVault) => ({ vault, workspaceRoot: "active", books: [
  { source: { path: "library/registered.epub", byteSize: targetBytes.length, sha256: await sha256Hex(targetBytes) } },
], expectedSource: { byteSize: targetBytes.length, sha256: await sha256Hex(targetBytes) }, isCurrent: () => true });

it("finds active-book bytes outside registered and technical Vault paths without changing candidates", async () => {
  const vault = new FakeVault();
  const source = vault.add("Incoming/original.epub", targetBytes);
  vault.add("Incoming/duplicate.EPUB", targetBytes);
  vault.add("Incoming/not-the-same.epub", new Uint8Array([1, 2, 3, 4]));
  vault.add("active/library/registered.epub", targetBytes);
  vault.add("active/library/unregistered.epub", targetBytes);
  vault.add("foreign/workspace/workspace.json", new Uint8Array([0]));
  vault.add("foreign/library/other-workspace.epub", targetBytes);
  vault.add(".obsidian/plugins/plugin/original.epub", targetBytes);
  vault.add("Notes/.trash/original.epub", targetBytes);
  vault.add("source/.git/original.epub", targetBytes);
  vault.add("ob-ebook/workspace/books/technical.epub", targetBytes);
  vault.add("custom/workspace/artifacts/ob-ebook-staging-import-00000000-0000-0000-0000-000000000000/library/technical.epub", targetBytes);

  const candidates = await findVaultSourceRecoveryCandidates(await context(vault));
  const candidatePaths = candidates.map(candidate => candidate.path);
  expect(candidatePaths).toHaveLength(3);
  expect(candidatePaths).toEqual(expect.arrayContaining(["Incoming/duplicate.EPUB", "Incoming/original.epub", "active/library/unregistered.epub"]));
  expect([...vault.reads].sort()).toEqual(["Incoming/duplicate.EPUB", "Incoming/not-the-same.epub", "Incoming/original.epub", "active/library/unregistered.epub"].sort());
  expect(source.bytes).toEqual(targetBytes);
  expect(vault.files.get("Incoming/original.epub")?.bytes).toEqual(targetBytes);
});

it("keeps unregistered EPUBs in the active default workspace library eligible", async () => {
  const vault = new FakeVault();
  vault.add("ob-ebook/library/unregistered.epub", targetBytes);
  vault.add("ob-ebook/workspace/states/technical.epub", targetBytes);
  const base = await context(vault), request = { ...base, workspaceRoot: "ob-ebook", books: [
    { source: { path: "library/registered.epub", byteSize: targetBytes.length, sha256: base.expectedSource.sha256 } },
  ] };
  expect(await findVaultSourceRecoveryCandidates(request)).toEqual([
    { path: "ob-ebook/library/unregistered.epub", byteSize: targetBytes.length, sha256: base.expectedSource.sha256 },
  ]);
});

it("rechecks a selected path and bytes before handing it to the existing restore flow", async () => {
  const vault = new FakeVault(), path = "Inbox/edition.epub";
  const file = vault.add(path, targetBytes);
  const request = await context(vault);
  const candidates = await findVaultSourceRecoveryCandidates(request);
  expect(candidates).toEqual([{ path, byteSize: targetBytes.length, sha256: request.expectedSource.sha256 }]);
  expect(await readVaultSourceRecoveryCandidate(request, path)).toEqual(targetBytes);
  expect(file.bytes).toEqual(targetBytes);

  file.bytes = new Uint8Array([8, 7, 6, 5]);
  file.stat.mtime++;
  await expect(readVaultSourceRecoveryCandidate(request, path)).rejects.toThrow(/changed|verify/i);
  expect(vault.files.get(path)).toBe(file);
});

it("rejects a re-read if the SDK object changes despite the same path, timestamps and bytes", async () => {
  const vault = new FakeVault(), path = "Inbox/same.epub";
  const original = vault.add(path, targetBytes), request = await context(vault);
  const read = vi.spyOn(vault, "readBinary").mockImplementationOnce(async file => {
    expect(file).toBe(original);
    const replacement = vault.add(path, targetBytes);
    expect(replacement.stat).toEqual(original.stat);
    expect(replacement.bytes).toEqual(original.bytes);
    expect(replacement).not.toBe(original);
    return file.bytes.slice().buffer;
  });
  await expect(readVaultSourceRecoveryCandidate(request, path)).rejects.toThrow("The Vault EPUB changed. Search again before restoring it.");
  expect(read).toHaveBeenCalledOnce();
});

it("fails closed if the Vault index changes during the exact-match scan", async () => {
  const vault = new FakeVault();
  vault.add("Inbox/edition.epub", targetBytes);
  const read = vi.spyOn(vault, "readBinary").mockImplementation(async file => {
    const bytes = file.bytes.slice().buffer;
    vault.add("Inbox/new-match.epub", targetBytes);
    return bytes;
  });
  await expect(findVaultSourceRecoveryCandidates(await context(vault))).rejects.toThrow(/changed|verify/i);
  expect(read).toHaveBeenCalledOnce();
});
