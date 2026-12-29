import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { type OperationContext, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { readerDataCommandForIntent, type RestoreNewRequest } from "../src/data/reader-data-contracts";
import { isRestoreStageRoot, isV3ManagedPath, V3_ARTIFACTS, V3_MARKER, V3_ROOT, validateV3PhysicalPath } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { decodeEpubLocatorV3 } from "../src/data/v3-models";
import { createG4RuntimeFixture } from "./helpers/g4-runtime-fixtures";

const restoreId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const root = `${V3_ARTIFACTS}/ob-ebook-staging-restore-${restoreId}`;
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result)); return result.value; }
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }

async function fixture() {
  const f = await createG4RuntimeFixture("normal", 3);
  const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication,
    vaultAdapter: f.vault, newRestoreId: () => restoreId });
  const backup = value(await service.createBackup!({ profile: "full" }, context()));
  const preview = value(await service.previewRestoreNew!(backup.root, context()));
  const request = { root: preview.root, manifestSha256: preview.manifestSha256 };
  f.vault.calls.length = 0;
  return { ...f, service, backup, request };
}

describe("G5 isolated restore-new orchestration", () => {
  it("keeps active writes and subscriptions admissible while serializing maintenance", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const subscribed = value(f.service.subscribeBook!(f.bookId, () => undefined, context()));
    value(f.service.startExternalFileEvents!(context()));
    const before = f.vault.files.get(`${V3_ROOT}/workspace/books/${f.bookId}.json`)!.slice();
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && phase === "before" && call.method === "create" && call.path.startsWith(`${root}/`)) {
        held = true; entered.resolve(); await release.promise;
      }
    };
    const staged = f.service.stageRestoreNew!(f.request, context());
    await entered.promise;
    expect(await f.service.stageRestoreNew!(f.request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    const changed = value(await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: f.annotationId, expectedRevision: f.book.revision, color: "green" }), context()));
    expect(changed).toMatchObject({ kind: "color-updated" });
    const state = value(await f.store.readState(f.bookId, context()));
    const decoded = decodeEpubLocatorV3(f.book.annotations[0].locator);
    if (!decoded.ok) throw new Error("invalid fixture locator");
    const point = structuredClone(decoded.value);
    point.payload.range.end = point.payload.range.start;
    point.payload.quote.exact = "";
    const saved = value(await f.service.saveReadingState(f.bookId, { payload: { expectedRevision: state.revision,
      expectedSnapshot: state, expectedSource: f.book.source, reason: "page", resume: { locator: point, progress: 0.5 } } }, context()));
    expect(saved.resume?.progress).toBe(0.5);
    release.resolve();
    const result = value(await staged);
    expect(result).toMatchObject({ kind: "restore-staged", root, activated: false, identityPolicy: "pending" });
    expect(result.activationBlockers).toContain("awaiting-explicit-activation");
    expect(f.vault.files.get(`${root}/workspace/books/${f.bookId}.json`)).toEqual(before);
    expect(f.vault.files.get(`${V3_ROOT}/workspace/books/${f.bookId}.json`)).not.toEqual(before);
    subscribed();
    expect((await f.service.createBackup!({ profile: "full" }, context())).ok).toBe(true);
  });

  it("does not let staging overlap a backup capture or join its drain set", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && phase === "before" && call.method === "read" && call.path === V3_MARKER) {
        held = true; entered.resolve(); await release.promise;
      }
    };
    const creating = f.service.createBackup!({ profile: "full" }, context());
    await entered.promise;
    expect(await f.service.stageRestoreNew!(f.request, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    release.resolve(); value(await creating);
    expect((await f.service.stageRestoreNew!(f.request, context())).ok).toBe(true);
  });

  it.each(["abort", "dispose", "throw"])("settles retained staging and releases maintenance after %s", async (mode) => {
    const f = await fixture(), controller = new AbortController(), entered = deferred(), release = deferred();
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && phase === "after" && call.method === "create" && call.path.startsWith(`${root}/`)) {
        held = true; entered.resolve(); await release.promise;
        if (mode === "throw") throw new Error("controlled restore copy failure");
      }
    };
    const staged = f.service.stageRestoreNew!(f.request, { ...context(), signal: controller.signal });
    await entered.promise;
    const accepted = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: f.annotationId, expectedRevision: f.book.revision, color: "blue" }), context());
    if (mode === "dispose") f.service.dispose!(); else if (mode === "abort") controller.abort();
    release.resolve();
    expect(await staged).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "restore-new-interrupted", root } } });
    expect((await accepted).ok).toBe(true);
    expect(f.vault.dirs.has(root)).toBe(true);
    expect(f.vault.files.has(`${root}/backup-manifest.json`)).toBe(false);
    f.vault.hook = undefined;
    if (mode !== "dispose") expect((await f.service.createBackup!({ profile: "full" }, context())).ok).toBe(true);
  });

  it("bridges real service progress without allowing observers to break asset operations", async () => {
    const f = await fixture(), phases: string[] = [];
    const progress = (event: { phase: string }) => { phases.push(event.phase); throw new Error("view observer failure"); };
    const created = value(await f.service.createBackup!({ profile: "full" }, context(), progress));
    expect(phases[0]).toBe("waiting"); expect(phases).toContain("copying"); expect(phases).toContain("settling");
    phases.length = 0;
    value(await f.service.verifyBackup!(created.root, context(), progress));
    expect(phases).toContain("verifying");
    phases.length = 0;
    const preview = value(await f.service.previewRestoreNew!(created.root, context(), progress));
    expect(phases.length).toBeGreaterThan(0);
    phases.length = 0;
    const staged = value(await f.service.stageRestoreNew!({ root: preview.root, manifestSha256: preview.manifestSha256 }, context(), progress));
    expect(phases).toContain("copying"); expect(phases).toContain("settling");
    phases.length = 0;
    expect(value(await f.service.verifyStagedRestoreNew!(staged.root, context(), progress)).activated).toBe(false);
    expect(phases).toContain("locators");
  });

  it("captures the confirmed request, host identity restriction and context before caller mutation", async () => {
    const f = await fixture(), entered = deferred(), release = deferred(), ctx = context();
    const request = { ...f.request, expectedWorkspaceId: f.backup.manifest.workspaceId }, expectedId = ctx.operationId;
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && phase === "before" && call.method === "read") { held = true; entered.resolve(); await release.promise; }
    };
    const operation = f.service.stageRestoreNew!(request, ctx);
    await entered.promise;
    request.root = "legacy/foreign"; request.manifestSha256 = "0".repeat(64); request.expectedWorkspaceId = "other-workspace"; ctx.operationId = "mutated"; ctx.bookId = "foreign";
    release.resolve();
    expect(await operation).toMatchObject({ ok: true, operationId: expectedId, value: { root, activated: false } });
    expect(f.vault.calls.some((call) => call.path.includes("legacy") || call.context.operationId === "mutated")).toBe(false);
  });

  it("verifies staged data with a fresh uninitialized service and no source package or active root", async () => {
    const f = await fixture(), staged = value(await f.service.stageRestoreNew!(f.request, context()));
    for (const path of [...f.vault.files.keys()]) if (!path.startsWith(`${root}/`)) f.vault.files.delete(path);
    for (const path of [...f.vault.dirs]) if (path !== root && !path.startsWith(`${root}/`)) f.vault.dirs.delete(path);
    const store = new V3WorkspaceStore(f.vault), initialize = vi.spyOn(store, "validateOrInitialize");
    const fresh = createV3ReaderDataService({ workspaceStore: store, publicationService: f.publication, vaultAdapter: f.vault });
    f.vault.calls.length = 0;
    expect(await fresh.verifyStagedRestoreNew!(root, context())).toMatchObject({ ok: true, value: { root, manifestSha256: staged.manifestSha256, activated: false } });
    expect(initialize).not.toHaveBeenCalled();
    expect(f.vault.calls.every((call) => ["read", "list", "exists"].includes(call.method) && (call.path === root || call.path.startsWith(`${root}/`)))).toBe(true);
    expect((await fresh.previewRestoreNew!(f.backup.root, context())).ok).toBe(false);
  });

  it("forwards the host stage restriction without gaining authority or leaving maintenance busy", async () => {
    const f = await fixture(), before = [...f.vault.files].map(([path, bytes]) => [path, [...bytes]]), dirs = [...f.vault.dirs];
    for (const expectedWorkspaceId of ["other-workspace", "../invalid"]) {
      expect(await f.service.stageRestoreNew!({ ...f.request, expectedWorkspaceId }, context()))
        .toMatchObject({ ok: false, error: { code: expectedWorkspaceId === "other-workspace" ? "conflict" : "security-rejected" } });
      expect(f.vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup", "empty-rmdir"].includes(call.method))).toEqual([]);
      expect([...f.vault.files].map(([path, bytes]) => [path, [...bytes]])).toEqual(before);
      expect([...f.vault.dirs]).toEqual(dirs);
    }
    expect(await f.service.stageRestoreNew!({ ...f.request, expectedWorkspaceId: f.backup.manifest.workspaceId }, context()))
      .toMatchObject({ ok: true, value: { kind: "restore-staged" } });
  });

  it("rejects malformed and book-scoped requests before I/O", async () => {
    const f = await fixture();
    for (const request of [{ ...f.request, extra: true }, { ...f.request, root: root }, { ...f.request, manifestSha256: "wrong" }]) {
      expect((await f.service.stageRestoreNew!(request as RestoreNewRequest, context())).ok).toBe(false);
    }
    expect((await f.service.stageRestoreNew!(f.request, { ...context(), bookId: f.bookId })).ok).toBe(false);
    expect(f.vault.calls).toHaveLength(0);
  });

  it("keeps restored snapshots outside native overwrite/move/delete/cleanup and legacy writers", async () => {
    const host = { modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn(), getAbstractFileByPath: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault), ctx = context();
    expect((await adapter.write(`${root}/workspace/workspace.json`, new Uint8Array([1]), ctx)).ok).toBe(false);
    expect((await adapter.rename(root, V3_ROOT, ctx)).ok).toBe(false);
    expect((await adapter.rename(V3_ROOT, root, ctx)).ok).toBe(false);
    expect((await adapter.delete(root, ctx)).ok).toBe(false);
    expect((await adapter.removeEmptyTemporaryDirectory(root, ctx)).ok).toBe(false);
    for (const method of Object.values(host)) expect(method).not.toHaveBeenCalled();
  });

  it("grants only precise restore staging layout, without old/copy/import or cleanup authority", () => {
    expect(isRestoreStageRoot(root)).toBe(true); expect(isV3ManagedPath(`${root}/notes/a.md`)).toBe(true);
    for (const path of [root, `${root}/backup-manifest.json`, `${root}/workspace/workspace.json`, `${root}/notes/a.md`]) expect(validateV3PhysicalPath(path)).toBeNull();
    for (const path of [`${root}/backup-manifest.json/x`, `${root}/workspace/books/a.json.old`, `${root}/workspace/states/a 1.json`,
      `${root}/workspace/import.json`, `${root}/unknown`, `${root}/../ob-ebook`, "ob-ebook-staging-restore-not-a-uuid/notes/a.md"]) expect(validateV3PhysicalPath(path)).not.toBeNull();
  });
});
