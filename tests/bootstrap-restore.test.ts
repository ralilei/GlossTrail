import { describe, expect, it } from "vitest";
import { activateStagedRestoreNew, continueRestoreActivation, inspectRestoreActivations, previewRestoreActivationContinuation,
  restoreBackupSourceNew, settleRestoreActivation, stageRestoreNew } from "../src/data/backup-restore";
import { openBackupVaultSource } from "../src/data/backup-source";
import { BOOTSTRAP_ROLES, bootstrapBytes, bootstrapHash } from "../src/data/bootstrap-publication";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupManifest } from "../src/data/reader-data-contracts";
import { BootstrapVault } from "./helpers/bootstrap-vault";
const activationId = "123e4567-e89b-12d3-a456-426614174092", stageId = "123e4567-e89b-12d3-a456-426614174091";
const evidence = `ob-ebook/workspace/artifacts/ob-ebook-restore-activation-${activationId}`;
const ctx = (signal = new AbortController().signal): OperationContext => ({ operationId: "restore-bootstrap-test", generation: 0, signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
async function fixture(staged = false, full = false) {
  const vault = new BootstrapVault(), root = "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174090";
  const marker = bootstrapBytes({ kind: "ob-ebook-workspace", schemaVersion: 1, dataModel: "ob-ebook-v3", workspaceId: "original", createdAt: "2026-11-06T00:00:00.000Z" });
  const manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, dataModel: "ob-ebook-v3", backupId: "123e4567-e89b-12d3-a456-426614174090",
    workspaceId: "original", createdAt: "2026-11-06T00:00:00.000Z", profile: "workspace", sourceIncluded: false,
    files: [{ path: "workspace/workspace.json", kind: "marker", bytes: marker.length, sha256: await bootstrapHash(marker) }] };
  vault.dirs.add(root); vault.dirs.add(`${root}/workspace`);
  vault.files.set(`${root}/workspace/workspace.json`, marker);
  const payload = new Map<string, Uint8Array>([["workspace/workspace.json", marker]]);
  if (full) {
    manifest.profile = "full"; manifest.sourceIncluded = true;
    const bytes = bootstrapBytes("original source fixture bytes"), timestamp = "2026-11-06T00:00:00.000Z";
    payload.set("library/a.epub", bytes);
    payload.set("workspace/books/a.json", bootstrapBytes({ kind: "ob-ebook-book", schemaVersion: 1, bookId: "a", revision: 8,
      metadata: { title: "Original", authors: [], format: "epub" }, source: { path: "library/a.epub", byteSize: bytes.length, sha256: await bootstrapHash(bytes) },
      note: { path: "notes/a.md", format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp }));
    payload.set("workspace/states/a.json", bootstrapBytes({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "a", revision: 9 }));
    for (const [path, raw] of payload) {
      if (path === "workspace/workspace.json") continue;
      const parts = path.split("/");
      for (let end = 1; end < parts.length; end++) vault.dirs.add(`${root}/${parts.slice(0, end).join("/")}`);
      vault.files.set(`${root}/${path}`, raw);
      manifest.files.push({ path, kind: path.startsWith("library/") ? "source" : path.startsWith("workspace/books/") ? "workspace" : "state", bytes: raw.length, sha256: await bootstrapHash(raw) });
    }
  }
  const manifestRaw = bootstrapBytes(manifest), manifestSha256 = await bootstrapHash(manifestRaw);
  vault.files.set(`${root}/backup-manifest.json`, manifestRaw);
  const source = value(await openBackupVaultSource(vault, root, ctx()));
  const deps = { vault, newActivationId: () => activationId, newRestoreId: () => stageId };
  const stage = staged ? value(await stageRestoreNew(deps, { root, manifestSha256 }, ctx())) : undefined;
  const run = (context = ctx()) => stage ? activateStagedRestoreNew(deps, { root: stage.root, manifestSha256 }, context)
    : restoreBackupSourceNew(deps, source, manifestSha256, context);
  return { vault, root, source, deps, stage, manifestSha256, payload, run };
}
const renames = (vault: BootstrapVault) => vault.calls.filter(call => call.method === "rename");

describe("restore finite role publication", () => {
  it.each([false, true])("%s: both entries publish five roles with marker last and do not consume original input", async staged => {
    const f = await fixture(staged), result = value(await f.run());
    expect(result.workspaceId).toBe("original");
    expect(result.evidenceRoot).toBe(evidence);
    expect(renames(f.vault).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
    expect(f.vault.files.has(`${f.root}/backup-manifest.json`)).toBe(true);
    if (f.stage) expect(f.vault.files.has(`${f.stage.root}/backup-manifest.json`)).toBe(true);
    const intent = JSON.parse(new TextDecoder().decode(f.vault.files.get(`${evidence}/activation.json`)));
    expect(intent.version).toBe(3);
    expect(value(await inspectRestoreActivations(f.vault, ctx())).blocked).toBe(false);
  });

  it.each([false, true])("%s: complete source/Book/state bytes and revisions survive both entry points", async staged => {
    const f = await fixture(staged, true), restored = value(await f.run());
    expect(restored.manifest.profile).toBe("full");
    for (const [path, bytes] of f.payload) {
      expect([...f.vault.files.get(`ob-ebook/${path}`)!]).toEqual([...bytes]);
      expect([...f.vault.files.get(`${f.root}/${path}`)!]).toEqual([...bytes]);
      if (f.stage) expect([...f.vault.files.get(`${f.stage.root}/${path}`)!]).toEqual([...bytes]);
    }
    expect(renames(f.vault).map(call => call.next)).toEqual(BOOTSTRAP_ROLES.map(role => `ob-ebook/${role}`));
  });

  it.each([false, true])("%s: a pending P1 duty blocks both restore entries before candidate writes", async staged => {
    const f = await fixture(staged), root = "ob-ebook/workspace/artifacts/ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174090";
    f.vault.dirs.add(root); f.vault.dirs.add(`${root}/candidate`); f.vault.files.set(`${root}/candidate/book.json`, bootstrapBytes("unsettled"));
    f.vault.calls.length = 0;
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete"].includes(call.method))).toHaveLength(0);
  });

  it("same-byte candidate member replacement after restore preview cannot be adopted by continue", async () => {
    const f = await fixture(false, true); let failed = false;
    f.vault.hook = (call, phase) => { if (!failed && call.method === "rename" && phase === "after") { failed = true; return createDomainError("failed"); } };
    expect(await f.run()).toMatchObject({ ok: false }); f.vault.hook = undefined;
    const preview = value(await previewRestoreActivationContinuation(f.deps, { root: evidence, manifestSha256: f.manifestSha256 }, ctx()));
    const root = JSON.parse(new TextDecoder().decode(f.vault.files.get(`${evidence}/activation.json`))).candidateRoot;
    f.vault.replaceSdkObject(`${root}/workspace/books/a.json`);
    const before = renames(f.vault).length;
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(renames(f.vault)).toHaveLength(before);
  });

  it.each(["backup-manifest.json", "marker.json"] as const)("stops continuation at the next role boundary when %s changes", async name => {
    const f = await fixture(true, true);
    f.vault.hook = (call, phase) => call.method === "rename" && phase === "after" ? createDomainError("failed") : undefined;
    expect(await f.run()).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined;
    const preview = value(await previewRestoreActivationContinuation(f.deps, { root: evidence, manifestSha256: f.manifestSha256 }, ctx()));
    const path = `${evidence}/${name}`, before = renames(f.vault).length;
    const bytes = f.vault.files.get(path)!;
    // An edit can retain the indexed SDK object; its byte guard is independent of that witness.
    f.vault.hook = (call, phase) => { if (call.method === "rename" && phase === "after") bytes[0] = 0; };
    const continued = await continueRestoreActivation(f.deps, preview.previewId, ctx());
    expect(renames(f.vault)).toHaveLength(before + 1);
    expect(continued).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.get(path)![0]).toBe(0);
    expect(f.vault.files.has("ob-ebook/workspace/workspace.json")).toBe(false);
    expect(f.vault.files.has(`${evidence}/settled.json`)).toBe(false);
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx())).toMatchObject({ ok: false });
    expect(renames(f.vault)).toHaveLength(before + 1);
    for (const [name, bytes] of f.payload) {
      expect([...f.vault.files.get(`${f.root}/${name}`)!]).toEqual([...bytes]);
      expect([...f.vault.files.get(`${f.stage!.root}/${name}`)!]).toEqual([...bytes]);
    }
  });

  it("invalid provenance never advertises an explicit continuation action", async () => {
    const f = await fixture(); let failed = false;
    f.vault.hook = (call, phase) => { if (!failed && call.method === "rename" && phase === "after") { failed = true; return createDomainError("failed"); } };
    expect(await f.run()).toMatchObject({ ok: false }); f.vault.hook = undefined;
    f.vault.files.delete(`${evidence}/backup-manifest.json`);
    expect(value(await inspectRestoreActivations(f.vault, ctx())).records).toMatchObject([{ status: "pending", continuable: false }]);
  });

  for (let boundary = 0; boundary < 5; boundary++) it.each(["before", "after-error", "after-throw", "after-abort"] as const)(`boundary ${boundary} %s stops successors; settle never publishes`, async fault => {
    const f = await fixture(), controller = new AbortController(); let count = 0;
    f.vault.hook = (call, phase) => {
      if (call.method !== "rename" || phase !== (fault === "before" ? "before" : "after") || count++ !== boundary) return;
      if (fault === "after-abort") { controller.abort(); return; }
      if (fault === "after-throw") throw Error("fixture late throw");
      return createDomainError("failed");
    };
    const result = await f.run(ctx(controller.signal));
    expect(renames(f.vault)).toHaveLength(boundary + 1);
    f.vault.hook = undefined;
    if (boundary === 4 && fault !== "before") {
      expect(result).toMatchObject({ ok: true, value: { activated: true } });
      return;
    }
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(value(await inspectRestoreActivations(f.vault, ctx())).records).toMatchObject([{ status: "pending", continuable: true }]);
    const before = renames(f.vault).length;
    expect(await settleRestoreActivation(f.deps, { root: evidence, manifestSha256: f.manifestSha256 }, ctx())).toMatchObject({ ok: false });
    expect(renames(f.vault)).toHaveLength(before);
    // Original stage/source is no longer available. The new intent and fixed provenance suffice.
    for (const path of [...f.vault.files.keys()]) if (path.startsWith(`${f.root}/`)) f.vault.files.delete(path);
    const preview = value(await previewRestoreActivationContinuation(f.deps, { root: evidence, manifestSha256: f.manifestSha256 }, ctx()));
    expect(preview.operationId).toBe(activationId);
    const completed = value(await continueRestoreActivation(f.deps, preview.previewId, ctx()));
    expect(completed.workspaceId).toBe("original");
    expect(await continueRestoreActivation(f.deps, preview.previewId, ctx())).toMatchObject({ ok: false });
  });
});
