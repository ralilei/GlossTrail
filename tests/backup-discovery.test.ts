import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { Vault } from "obsidian";
import type { VaultAdapter, VaultEntry } from "../src/data/adapter-contracts";
import { discoverBackupPackages } from "../src/data/backup-discovery";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupManifest } from "../src/data/reader-data-contracts";
import { backupRootName, V3_ARTIFACTS } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const backupId = "aaaaaaaa-1234-4234-8234-123456789abc", timestamp = "2026-10-26T12:34:56.789Z";
const root = backupRootName(backupId, timestamp)!, legacy = `ob-ebook-backup-${backupId}`;
const stage = `ob-ebook-staging-restore-${backupId}`;
const context = (): OperationContext => ({ operationId: "discovery", generation: 3, signal: new AbortController().signal });
const encoder = new TextEncoder();
function manifest(profile: BackupManifest["profile"] = "full"): BackupManifest {
  return { format: "ob-ebook-backup", formatVersion: 1, backupId, createdAt: timestamp, workspaceId: "workspace-id", profile,
    dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: profile === "knowledge" ? []
      : [{ path: "workspace/workspace.json", kind: "marker", bytes: 100, sha256: "a".repeat(64) }] };
}
function fixture() {
  const vault = new G3MemoryVault();
  for (const path of [root, legacy, stage]) vault.dirs.add(path);
  for (const path of [root, legacy, stage]) vault.files.set(`${path}/backup-manifest.json`, encoder.encode(JSON.stringify(manifest())));
  vault.dirs.add("ob-ebook"); vault.dirs.add("legacy");
  vault.files.set("ob-ebook/workspace/workspace.json", encoder.encode("active bytes must never be read"));
  vault.files.set("legacy/book.epub", encoder.encode("legacy source"));
  return vault;
}
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
function assertMetadataOnly(vault: G3MemoryVault, additionalRoots: readonly string[] = []) {
  expect(vault.calls.every(call => call.method === "backup-roots"
    || (call.method === "read" && [root, legacy, stage, ...additionalRoots].some(path => call.path === `${path}/backup-manifest.json`)))).toBe(true);
}

describe("backup selector read-only metadata discovery", () => {
  it("returns both historical backup names, the branded name and stages without reading package members", async () => {
    const vault = fixture();
    const legacyTime = "ob-ebook-backup-2026-10-26_12-34-56-789Z--aaaaaaaa";
    vault.dirs.add(legacyTime);
    const manifestPath = `${legacyTime}/backup-manifest.json`;
    vault.files.set(manifestPath, encoder.encode(JSON.stringify(manifest())));
    const before = [...vault.files].map(([path, bytes]) => [path, [...bytes]]);
    const choices = value(await discoverBackupPackages(vault, context()));
    expect(choices).toEqual([
      { root, kind: "backup", status: "unverified", manifest: manifest() },
      { root: legacy, kind: "backup", status: "unverified", manifest: manifest() },
      { root: stage, kind: "restore", status: "unverified", manifest: manifest() },
      { root: legacyTime, kind: "backup", status: "unverified", manifest: manifest() },
    ]);
    // No declared package member exists: discovery must not claim healthy or perform full verification.
    expect([...vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
    expect(vault.calls.some(call => call.method === "read" && call.path === manifestPath)).toBe(true);
    assertMetadataOnly(vault, [legacyTime]);
  });

  it("keeps absent, malformed and partial metadata visible without adopting or trusting it", async () => {
    const vault = fixture(); vault.files.delete(`${root}/backup-manifest.json`);
    vault.files.set(`${legacy}/backup-manifest.json`, encoder.encode("{bad json"));
    vault.files.set(`${stage}/backup-manifest.json`, encoder.encode(JSON.stringify({ ...manifest(), sourceIncluded: false })));
    const choices = value(await discoverBackupPackages(vault, context()));
    expect(choices.map(item => item.status)).toEqual(["incomplete", "invalid", "invalid"]);
    expect(choices.every(item => item.manifest === undefined && !!item.message)).toBe(true);
    assertMetadataOnly(vault);
  });

  it("accepts knowledge backup metadata but rejects knowledge restore-stage metadata", async () => {
    const vault = fixture();
    for (const path of [root, stage]) vault.files.set(`${path}/backup-manifest.json`, encoder.encode(JSON.stringify(manifest("knowledge"))));
    const choices = value(await discoverBackupPackages(vault, context()));
    expect(choices.find(item => item.root === root)).toMatchObject({ status: "unverified", manifest: { profile: "knowledge" } });
    expect(choices.find(item => item.root === stage)).toMatchObject({ status: "invalid" });
    expect(choices.find(item => item.root === stage)?.manifest).toBeUndefined();
    assertMetadataOnly(vault);
  });

  it("shows root-file collisions as invalid and never tries to enter them", async () => {
    const vault = fixture(); vault.dirs.delete(root); vault.files.set(root, encoder.encode("foreign file"));
    expect(value(await discoverBackupPackages(vault, context())).find(item => item.root === root)).toMatchObject({ status: "invalid" });
    expect(vault.calls.some(call => call.method === "read" && call.path.startsWith(`${root}/`))).toBe(false);
  });

  it("reports unsupported discovery honestly instead of an empty healthy list", async () => {
    const vault: VaultAdapter = fixture(); vault.listBackupRoots = undefined;
    expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });

  it.each(["error", "throw", "wrong-operation", "partial"])("does not hide listing %s as a successful empty list", async mode => {
    const vault = fixture();
    vi.spyOn(vault, "listBackupRoots").mockImplementation(async ctx => {
      if (mode === "throw") throw new Error("host failed");
      if (mode === "wrong-operation") return okResult("forged-operation", []);
      return errorResult(ctx.operationId, createDomainError(mode === "partial" ? "partial" : "failed"));
    });
    expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false });
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["error", "throw", "cancel"])("does not downgrade metadata I/O %s to incomplete or healthy", async mode => {
    const vault = fixture(), controller = new AbortController(), ctx = { ...context(), signal: controller.signal };
    vault.hook = (call, phase) => {
      if (call.method !== "read" || phase !== "before") return;
      if (mode === "cancel") { controller.abort(); return; }
      if (mode === "throw") throw new Error("host failed");
      return createDomainError("failed");
    };
    expect(await discoverBackupPackages(vault, ctx)).toMatchObject({ ok: false, error: { code: mode === "cancel" ? "cancelled" : "failed" } });
    expect(vault.calls.filter(call => call.method === "read")).toHaveLength(1);
    assertMetadataOnly(vault);
  });

  it("rejects pre-abort without any listing", async () => {
    const vault = fixture();
    expect(await discoverBackupPackages(vault, { ...context(), signal: AbortSignal.abort() })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(vault.calls).toHaveLength(0);
  });

  it.each([
    [{ path: "ob-ebook", kind: "folder" }], [{ path: "legacy", kind: "folder" }],
    [{ path: `${root}/notes`, kind: "folder" }], [{ path: `../${root}`, kind: "folder" }],
    [{ path: root.replace("10-26", "02-30"), kind: "folder" }], [{ path: `${stage}\n`, kind: "folder" }],
    [{ path: root, kind: "symlink" }], [{ path: root, kind: "folder" }, { path: root, kind: "file" }],
    [{ path: legacy, kind: "folder" }, { path: legacy.toUpperCase(), kind: "folder" }],
    [{ path: root, kind: "folder", size: -1 }],
  ].map(entries => [entries]))("rejects malicious or colliding port entries before reading manifests: %j", async entry => {
    const vault = fixture();
    vi.spyOn(vault, "listBackupRoots").mockResolvedValue(okResult("discovery", entry as VaultEntry[]));
    expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(vault.calls).toHaveLength(0);
  });

  it("rejects getters, sparse arrays and inherited entry authority without executing getters", async () => {
    const getter = vi.fn(() => root), vault = fixture();
    const accessor = Object.defineProperty({ kind: "folder" }, "path", { enumerable: true, get: getter });
    for (const entries of [[accessor], new Array(1), [Object.create({ path: root, kind: "folder" })],
      Object.defineProperty([], "0", { enumerable: true, get: getter })]) {
      vi.spyOn(vault, "listBackupRoots").mockResolvedValue(okResult("discovery", entries as VaultEntry[]));
      expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    }
    expect(getter).not.toHaveBeenCalled(); expect(vault.calls).toHaveLength(0);
  });

  it("bounds an oversized selector explicitly, with no silent truncation or metadata reads", async () => {
    const vault = fixture();
    vi.spyOn(vault, "listBackupRoots").mockResolvedValue(okResult("discovery", Array.from({ length: 201 }, () => ({ path: root, kind: "folder" as const }))));
    expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false, error: { code: "partial",
      cause: { kind: "backup-discovery-truncated", limit: 200, total: 201, inspected: 0 } } });
    expect(vault.calls).toHaveLength(0);
  });

  it("keeps the root rejection before optional metadata validation and does not inspect earlier manifest candidates", async () => {
    const vault = fixture();
    vi.spyOn(vault, "listBackupRoots").mockResolvedValue(okResult("discovery", [
      { path: root, kind: "folder" }, { path: "outside/synthetic", kind: "folder", size: -1 },
    ]));
    expect(await discoverBackupPackages(vault, context())).toMatchObject({
      ok: false, error: { code: "security-rejected", message: "backup discovery returned an unauthorized path or kind" },
    });
    expect(vault.calls).toHaveLength(0);
  });

  it("distinguishes a provider's rejected Result from a thrown value with the same domain shape", async () => {
    const vault = fixture(), error = createDomainError("conflict", { message: "provider conflict" });
    const provider = vi.spyOn(vault, "listBackupRoots");
    provider.mockResolvedValueOnce(errorResult("discovery", error));
    provider.mockRejectedValueOnce(error);
    expect(await discoverBackupPackages(vault, context())).toEqual(errorResult("discovery", error));
    expect(await discoverBackupPackages(vault, context())).toMatchObject({
      ok: false, error: { code: "failed", message: "Backup folder discovery failed", cause: error },
    });
    expect(vault.calls).toHaveLength(0);
  });

  it("captures caller context before yielding and refuses provider mutation", async () => {
    const vault = fixture(), ctx = context();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const provider = vi.spyOn(vault, "listBackupRoots").mockImplementation(async owned => {
      await gate; return okResult(owned.operationId, [{ path: root, kind: "folder" }]);
    });
    const pending = discoverBackupPackages(vault, ctx); ctx.operationId = "mutated"; ctx.signal = AbortSignal.abort(); release();
    expect(await pending).toMatchObject({ ok: true, operationId: "discovery" });
    provider.mockImplementation(async owned => { owned.generation++; return okResult(owned.operationId, []); });
    expect(await discoverBackupPackages(vault, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });
});

describe("native backup root name capability", () => {
  it("filters exact backup and restore names at getRoot children without exposing legacy or descendants", async () => {
    const folder = (path: string) => ({ path, children: [] });
    const host = { getRoot: vi.fn(() => ({ children: [folder(root), folder(legacy), folder(stage), folder("ob-ebook"), folder("legacy"),
      folder(`${root}/notes`), folder(root.replace("10-26", "02-30")), folder(`ob-ebook-staging-import-${backupId}`),
      { path: `ob-ebook-backup-bbbbbbbb-1234-4234-8234-123456789abc`, stat: {}, extension: "" }] })),
      getAbstractFileByPath: vi.fn(() => null), readBinary: vi.fn(), createBinary: vi.fn(), createFolder: vi.fn(), modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    expect(value(await adapter.listBackupRoots(context()))).toEqual([{ path: root, kind: "folder" }, { path: legacy, kind: "folder" },
      { path: stage, kind: "folder" }, { path: "ob-ebook-backup-bbbbbbbb-1234-4234-8234-123456789abc", kind: "file" }]);
    expect(host.getRoot).toHaveBeenCalledTimes(1);
    expect(host.getAbstractFileByPath).toHaveBeenCalledExactlyOnceWith(V3_ARTIFACTS);
    for (const [name, method] of Object.entries(host)) if (!["getRoot", "getAbstractFileByPath"].includes(name)) expect(method).not.toHaveBeenCalled();
  });

  it("returns local port DTOs when native children belong to another browser realm", async () => {
    const options = { url: "https://backup-host.test", runScripts: "outside-only" as const };
    const hostRealm = new JSDOM("<!doctype html>", options);
    try {
      const children = hostRealm.window.JSON.parse(JSON.stringify([{ path: root, children: [] }, { path: "legacy", children: [] }]));
      expect(Object.getPrototypeOf(children)).not.toBe(Array.prototype);
      const host = { getRoot: () => ({ children }),
        getAbstractFileByPath: vi.fn((path: string) => path === V3_ARTIFACTS ? null : ({ path, stat: {}, extension: "json" })),
        readBinary: vi.fn(async () => encoder.encode(JSON.stringify(manifest())).buffer) };
      const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
      const entries = value(await adapter.listBackupRoots(context()));
      expect(Object.getPrototypeOf(entries)).toBe(Array.prototype);
      expect(Object.getPrototypeOf(entries[0])).toBe(Object.prototype);
      expect(entries).toEqual([{ path: root, kind: "folder" }]);
      expect(value(await discoverBackupPackages(adapter, context()))).toEqual([
        { root, kind: "backup", status: "unverified", manifest: manifest() },
      ]);
      expect(host.getAbstractFileByPath.mock.calls).toEqual([[V3_ARTIFACTS], [V3_ARTIFACTS], [`${root}/backup-manifest.json`]]);
      expect(host.readBinary).toHaveBeenCalledOnce();
    } finally { hostRealm.window.close(); }
  });

  it("reports thrown native listing and unknown native kinds as failures", async () => {
    for (const host of [{ getRoot: () => { throw new Error("unavailable"); } }, { getRoot: () => ({ children: [{ path: root }] }) }]) {
      expect(await new ObsidianVaultAdapter(host as unknown as Vault).listBackupRoots(context())).toMatchObject({ ok: false, error: { code: "failed" } });
    }
  });
});
